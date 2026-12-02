import ExcelJS from 'exceljs';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatch } from '@/server/api/http';
import { routes } from '@/server/api/routes';
import { authenticate } from '@/server/auth';
import { disconnect, withTenant } from '@/server/db';
import { saveProduct } from '@/server/domain/catalog';
import { importProducts, importTemplate } from '@/server/domain/import';
import { buildSnapshot } from '@/server/domain/queries';
import { updateFeatures } from '@/server/platform';
import { parseFeatures } from '@/shared/features';
import { MODULE_DEFS, pageEnabled, type ModuleKey } from '@/shared/modules';
import { BUSINESS_ROLES, permissionsFor, ROLE_LABELS } from '@/shared/permissions';
import { allocateFifo, applyAllocations, creditAvailable, installmentState, nextDueInstallment, overdueSummary, splitInstallments } from '@/shared/credit';
import { missingForWholesale, priceFor, wholesaleApplies } from '@/shared/pricing';
import { addDays, nextExpiry, todayISO } from '@/shared/stock';
import { getSettings, saveBranch, saveSettings } from '@/server/domain/admin';
import { makeBusiness, makeProduct, makeRegister, makeUser, must, run, stockOf, type Business } from './helpers';

describe('roles operativos', () => {
  it('existen caja, almacén y reponedor, con etiqueta', () => {
    for (const r of ['ADMIN', 'CASHIER', 'WAREHOUSE', 'RESTOCKER'] as const) { expect(BUSINESS_ROLES).toContain(r); expect(ROLE_LABELS[r]).toBeTruthy(); }
    expect(ROLE_LABELS.RESTOCKER).toBe('Reponedor');
  });

  it('el reponedor consulta, repone y pide mermas, pero no toca caja, SUNAT, precios, costos ni aprobaciones', () => {
    const p = new Set(permissionsFor('RESTOCKER'));
    for (const ok of ['catalog.view', 'alerts.view', 'transfer.request', 'transfer.operate', 'stock.adjust.request']) expect(p.has(ok as never), ok).toBe(true);
    for (const no of ['cash.operate', 'cash.review', 'settings.manage', 'prices.manage', 'cost.view', 'stock.adjust.approve', 'transfer.approve', 'pos.sell', 'stock.in', 'users.manage', 'reports.view', 'credit.collect', 'finance.view']) {
      expect(p.has(no as never), no).toBe(false);
    }
  });

  it('caja cobra y administra su caja; almacén recibe mercadería pero no vende', () => {
    const c = new Set(permissionsFor('CASHIER'));
    expect(['pos.sell', 'cash.operate', 'credit.collect', 'credit.sell'].every((x) => c.has(x as never))).toBe(true);
    expect(['stock.in', 'prices.manage', 'settings.manage', 'sale.void'].some((x) => c.has(x as never))).toBe(false);
    const w = new Set(permissionsFor('WAREHOUSE'));
    expect(['stock.in', 'catalog.manage', 'transfer.operate'].every((x) => w.has(x as never))).toBe(true);
    expect(['pos.sell', 'cash.operate', 'settings.manage', 'stock.adjust.approve'].some((x) => w.has(x as never))).toBe(false);
  });
});

describe('roles aplicados en el servidor', () => {
  let a: Business, v: string;
  beforeAll(async () => { a = await makeBusiness(); v = await makeProduct(a); });
  afterAll(disconnect);

  it('el reponedor no puede abrir caja, vender, ingresar mercadería ni aprobar; sí pedir una merma', async () => {
    const r = (await makeUser(a.admin, 'RESTOCKER', [a.main, a.second])).ctx!;
    const key = randomUUID();
    for (const [type, payload] of [
      ['cash.open', { cashSessionId: randomUUID(), branchId: a.main, openingAmount: 0 }],
      ['stock.in', { branchId: a.main, items: [{ variantId: v, quantity: 1 }] }],
      ['adjustment.review', { adjustmentId: randomUUID(), approve: true }],
      ['transfer.review', { transferId: randomUUID(), approve: true }],
    ] as const) {
      const res = await run(r, key, type, payload).catch((e: Error) => ({ status: 'THROWN', error: e.message }));
      expect(res.status, type).not.toBe('APPLIED');
    }
    const ok = await run(r, key, 'adjustment.request', { adjustmentId: randomUUID(), branchId: a.main, kind: 'WASTE', reason: 'Empaque dañado', items: [{ variantId: v, delta: -1 }] });
    expect(ok.status).toBe('APPLIED');
  });

  it('el reponedor y el almacén no ven costos; la configuración fiscal queda cerrada', async () => {
    const r = (await makeUser(a.admin, 'RESTOCKER', [a.main])).ctx!;
    expect((await buildSnapshot(r, a.main, randomUUID())).variants.every((x) => x.cost === null)).toBe(true);
    const req = (path: string, token: string) => dispatch(routes, new NextRequest(`http://localhost/api/${path}`, { headers: { cookie: `sid=${token}` } }), path.split('/'));
    await updateFeatures(a.root, a.tenantId, { ...parseFeatures({}), sunat: true });
    const restocker = await makeUser(a.admin, 'RESTOCKER', [a.main]);
    const denied = await req('sunat', restocker.token);
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { code: string }).code).not.toBe('FEATURE_DISABLED');
    expect((await req('users', restocker.token)).status).toBe(403);
    expect((await req('sunat', a.adminAuth.token)).status).toBe(200);
  });

  it('el administrador puede crear usuarios con los roles nuevos y solo caja/vendedor reciben extras', async () => {
    const c = await makeUser(a.admin, 'CASHIER', [a.main], ['pos.discount']);
    expect(c.ctx!.permissions.has('pos.discount')).toBe(true);
    const w = await makeUser(a.admin, 'WAREHOUSE', [a.main], ['pos.discount']);
    expect(w.ctx!.permissions.has('pos.discount')).toBe(false);
  });
});

describe('productos comestibles: lote y vencimiento opcionales', () => {
  let a: Business;
  beforeAll(async () => { a = await makeBusiness(); });

  it('un producto sin vencimiento recibe stock sin lote ni fecha, y uno con lote lo conserva', async () => {
    const plain = await makeProduct(a, { stock: 5 });
    const snap = await buildSnapshot(a.admin, a.main, randomUUID());
    expect(snap.lots.filter((l) => l.variantId === plain)).toHaveLength(0);
    await must(a.admin, randomUUID(), 'stock.in', { branchId: a.main, items: [{ variantId: plain, quantity: 3, lotCode: 'L-001', expiresAt: addDays(todayISO(), 10) }] });
    const after = await buildSnapshot(a.admin, a.main, randomUUID());
    const lot = after.lots.find((l) => l.variantId === plain)!;
    expect(lot.code).toBe('L-001');
    expect(nextExpiry(after.lots, after.balances, a.main, plain)?.days).toBe(10);
  });

  it('un producto que controla vencimiento exige la fecha', async () => {
    const v = await makeProduct(a, { categoryId: a.food, tracksExpiry: true, stock: 0 });
    const bad = await run(a.admin, randomUUID(), 'stock.in', { branchId: a.main, items: [{ variantId: v, quantity: 1 }] });
    expect(bad.status).toBe('REJECTED');
  });

  it('nextExpiry marca vencidos con días negativos', () => {
    const lots = [{ id: 'l1', variantId: 'v', expiresAt: addDays(todayISO(), -2) }];
    expect(nextExpiry(lots, [{ branchId: 'b', variantId: 'v', lotId: 'l1', quantity: 1 }], 'b', 'v')?.days).toBe(-2);
    expect(nextExpiry(lots, [{ branchId: 'b', variantId: 'v', lotId: 'l1', quantity: 0 }], 'b', 'v')).toBeNull();
  });
});

describe('precio por mayor / menor', () => {
  const v = { price: 10, wholesalePrice: 8, wholesaleMinQty: 12 };
  it('la regla compartida aplica el precio por mayor solo desde la cantidad mínima', () => {
    expect(priceFor(v, 11, 'WHOLESALE')).toBe(10);
    expect(priceFor(v, 12, 'WHOLESALE')).toBe(8);
    expect(priceFor(v, 50, 'RETAIL')).toBe(10);
    expect(wholesaleApplies({ price: 10 }, 99)).toBe(false);
    expect(missingForWholesale(v, 5)).toBe(7);
    expect(missingForWholesale(v, 12)).toBe(0);
  });

  describe('en el servidor', () => {
    let a: Business, variantId: string, reg: Awaited<ReturnType<typeof makeRegister>>, cashier: Awaited<ReturnType<typeof makeUser>>;
    const features = (wholesale: boolean) => updateFeatures(a.root, a.tenantId, { ...parseFeatures({}), modules: { ...parseFeatures({}).modules, wholesale } });
    const reload = async () => (await authenticate(cashier.token)).ctx!;
    beforeAll(async () => {
      a = await makeBusiness();
      variantId = await makeProduct(a, { price: 10, stock: 100 });
      cashier = await makeUser(a.admin, 'CASHIER', [a.main]);
      reg = await makeRegister(cashier.ctx!, a.main);
    });
    afterAll(disconnect);

    const setWholesale = async (price: number | null, min?: number) => {
      const current = (await withTenant(a.tenantId, (tx) => tx.variant.findFirstOrThrow({ where: { id: variantId } })));
      const prod = await withTenant(a.tenantId, (tx) => tx.product.findFirstOrThrow({ where: { id: current.productId } }));
      return saveProduct((await authenticate(a.adminAuth.token)).ctx!, {
        id: prod.id, categoryId: prod.categoryId, name: prod.name, brand: '', description: '', tracksExpiry: false, attributes: {}, active: true,
        variants: [{ id: variantId, sku: current.sku, barcode: current.barcode, attributes: {}, price: 10, minStock: 0, active: true, wholesalePrice: price, wholesaleMinQty: min }],
      });
    };

    it('con el módulo apagado no se puede fijar ni usar el precio por mayor', async () => {
      await expect(setWholesale(8, 12)).rejects.toMatchObject({ code: 'FEATURE_DISABLED' });
      const r = await run(await reload(), reg.deviceKey, 'sale.create', reg.sale(variantId, 12, 8));
      expect(r.status).toBe('REJECTED');
      expect((await buildSnapshot(a.admin, a.main, randomUUID())).variants.find((x) => x.id === variantId)!.wholesalePrice).toBeNull();
    });

    it('con el módulo activo: se guarda, llega al dispositivo y se vende a precio por mayor desde la cantidad mínima', async () => {
      await features(true);
      await setWholesale(8, 12);
      const snap = await buildSnapshot((await authenticate(cashier.token)).ctx!, a.main, randomUUID());
      expect(snap.variants.find((x) => x.id === variantId)).toMatchObject({ wholesalePrice: 8, wholesaleMinQty: 12 });
      const ctx = await reload();
      expect((await run(ctx, reg.deviceKey, 'sale.create', reg.sale(variantId, 12, 8))).status).toBe('APPLIED');
      const short = await run(ctx, reg.deviceKey, 'sale.create', reg.sale(variantId, 5, 8));
      expect(short.status).toBe('REJECTED');
      expect((await run(ctx, reg.deviceKey, 'sale.create', reg.sale(variantId, 5, 10))).status).toBe('APPLIED');
    });

    it('el precio por mayor no puede superar al unitario y requiere permiso de precios', async () => {
      await expect(setWholesale(12, 12)).rejects.toThrow(/no puede superar/);
      const warehouse = (await makeUser(a.admin, 'WAREHOUSE', [a.main])).ctx!;
      const current = await withTenant(a.tenantId, (tx) => tx.variant.findFirstOrThrow({ where: { id: variantId }, include: { product: true } }));
      await expect(saveProduct(warehouse, {
        id: current.productId, categoryId: current.product.categoryId, name: current.product.name, brand: '', description: '', tracksExpiry: false, attributes: {}, active: true,
        variants: [{ id: variantId, sku: current.sku, barcode: current.barcode, attributes: {}, price: 10, minStock: 0, active: true, wholesalePrice: 5, wholesaleMinQty: 1 }],
      })).rejects.toMatchObject({ status: 403 });
    });

    it('apagar el módulo no impide editar el producto, pero el precio por mayor deja de ofrecerse', async () => {
      await features(false);
      await expect(setWholesale(undefined as unknown as null)).resolves.toBeTruthy();
      const snap = await buildSnapshot(a.admin, a.main, randomUUID());
      expect(snap.variants.find((x) => x.id === variantId)!.wholesalePrice).toBeNull();
    });
  });
});

describe('ventas al crédito y cuentas por cobrar', () => {
  let a: Business, v: string, reg: Awaited<ReturnType<typeof makeRegister>>;
  const customer = () => ({ id: randomUUID(), name: 'Bodega Los Andes', docNumber: '20123456789' });
  const credit = (on: boolean) => updateFeatures(a.root, a.tenantId, { ...parseFeatures({}), modules: { ...parseFeatures({}).modules, credit: on } });
  const ctx = async () => (await authenticate(a.adminAuth.token)).ctx!;
  const creditSale = (qty: number, paid: number, extra: object = {}) => ({
    ...reg.sale(v, qty, 10), payments: paid ? [{ method: 'YAPE' as const, amount: paid, reference: 'op-1' }] : [], customer: customer(),
    credit: { dueDate: addDays(todayISO(), 15) }, ...extra,
  });
  beforeAll(async () => { a = await makeBusiness(); v = await makeProduct(a, { price: 10, stock: 500 }); reg = await makeRegister(a.admin, a.main); });
  afterAll(disconnect);

  it('con el módulo apagado se rechaza la venta al crédito y el cobro', async () => {
    const r = await run(await ctx(), reg.deviceKey, 'sale.create', creditSale(10, 0));
    expect(r.status).toBe('REJECTED');
    expect(r.error).toMatch(/módulo/i);
    expect((await run(await ctx(), reg.deviceKey, 'credit.pay', { paymentId: randomUUID(), saleId: randomUUID(), method: 'CASH', amount: 1, cashSessionId: reg.cashSessionId })).status).toBe('REJECTED');
    expect(parseFeatures({}).modules.credit).toBe(false);
  });

  it('crea la cuenta por cobrar, mueve stock y registra abonos hasta saldarla', async () => {
    await credit(true);
    const before = await withTenant(a.tenantId, (tx) => tx.stockBalance.aggregate({ where: { tenantId: a.tenantId, variantId: v }, _sum: { quantity: true } }));
    const sale = creditSale(10, 30);
    const r = await must(await ctx(), reg.deviceKey, 'sale.create', sale);
    expect(r.result).toMatchObject({ total: 100, creditBalance: 70 });
    const after = await withTenant(a.tenantId, (tx) => tx.stockBalance.aggregate({ where: { tenantId: a.tenantId, variantId: v }, _sum: { quantity: true } }));
    expect(Number(before._sum.quantity) - Number(after._sum.quantity)).toBe(10);
    expect(await withTenant(a.tenantId, (tx) => tx.receivable.findFirst({ where: { saleId: sale.saleId } }))).toMatchObject({ status: 'OPEN' });

    const pay = async (amount: number, method = 'CASH') => run(await ctx(), reg.deviceKey, 'credit.pay', { paymentId: randomUUID(), saleId: sale.saleId, method, amount, reference: '', cashSessionId: reg.cashSessionId });
    const c = await ctx();
    expect((await run(c, reg.deviceKey, 'credit.pay', { paymentId: randomUUID(), saleId: sale.saleId, method: 'CASH', amount: 100, cashSessionId: reg.cashSessionId })).status).toBe('REJECTED');
    expect((await pay(20)).result).toMatchObject({ balance: 50, status: 'OPEN' });
    const last = await pay(50, 'PLIN');
    expect(last.result).toMatchObject({ balance: 0, status: 'PAID' });
    expect((await pay(1)).status).toBe('REJECTED');
    // El abono en efectivo entra a la caja.
    const cash = await withTenant(a.tenantId, (tx) => tx.payment.aggregate({ where: { tenantId: a.tenantId, cashSessionId: reg.cashSessionId, collection: true, method: 'CASH' }, _sum: { amount: true } }));
    expect(Number(cash._sum.amount)).toBe(20);
  });

  it('una operación de cobro repetida no duplica el abono (idempotencia)', async () => {
    const sale = creditSale(5, 0);
    await must(await ctx(), reg.deviceKey, 'sale.create', sale);
    const body = { paymentId: randomUUID(), saleId: sale.saleId, method: 'YAPE', amount: 10, reference: 'x' };
    const id = randomUUID();
    const { processOperation } = await import('@/server/domain/sync');
    const op = { id, type: 'credit.pay' as const, clientTime: new Date().toISOString(), payload: body };
    await processOperation(await ctx(), reg.deviceKey, op);
    expect((await processOperation(await ctx(), reg.deviceKey, op)).duplicate).toBe(true);
    expect(Number((await withTenant(a.tenantId, (tx) => tx.receivable.findFirstOrThrow({ where: { saleId: sale.saleId } }))).balance)).toBe(40);
  });

  it('reglas de la venta al crédito: cliente obligatorio, pago que no cubra el total, y permiso', async () => {
    const noCustomer = await run(await ctx(), reg.deviceKey, 'sale.create', creditSale(1, 0, { customer: null }));
    expect(noCustomer.error).toMatch(/cliente/i);
    const full = await run(await ctx(), reg.deviceKey, 'sale.create', creditSale(1, 10));
    expect(full.error).toMatch(/contado/i);
    const restocker = (await makeUser(a.admin, 'RESTOCKER', [a.main])).ctx!;
    expect((await run(restocker, reg.deviceKey, 'credit.pay', { paymentId: randomUUID(), saleId: randomUUID(), method: 'YAPE', amount: 1 })).status).not.toBe('APPLIED');
    const seller = (await makeUser(a.admin, 'SELLER', [a.main])).ctx!;
    await expect(run(seller, reg.deviceKey, 'sale.create', creditSale(1, 0))).resolves.toMatchObject({ status: 'REJECTED' });
  });

  it('contado sigue exigiendo que los pagos cubran el total', async () => {
    const r = await run(await ctx(), reg.deviceKey, 'sale.create', { ...reg.sale(v, 2, 10), payments: [{ method: 'CASH', amount: 5, reference: '' }] });
    expect(r.status).toBe('REJECTED');
  });

  it('anular una venta al crédito cierra su cuenta; devolver con saldo abierto se bloquea', async () => {
    const open = creditSale(2, 0);
    await must(await ctx(), reg.deviceKey, 'sale.create', open);
    const item = await withTenant(a.tenantId, (tx) => tx.saleItem.findFirstOrThrow({ where: { saleId: open.saleId } }));
    const ret = await run(await ctx(), reg.deviceKey, 'sale.return', { returnId: randomUUID(), saleId: open.saleId, reason: 'Prueba', refundMethod: 'CASH', cashSessionId: reg.cashSessionId, items: [{ saleItemId: item.id, quantity: 1 }] });
    expect(ret.status).toBe('REJECTED');
    expect(ret.error).toMatch(/saldo por cobrar/);
    await must(await ctx(), reg.deviceKey, 'sale.void', { saleId: open.saleId, reason: 'Error de cliente', cashSessionId: reg.cashSessionId });
    expect(await withTenant(a.tenantId, (tx) => tx.receivable.findFirstOrThrow({ where: { saleId: open.saleId } }))).toMatchObject({ status: 'VOIDED' });
  });

  it('las cuentas por cobrar no cruzan entre negocios y llegan al dispositivo solo con el módulo', async () => {
    const snap = await buildSnapshot(await ctx(), a.main, randomUUID());
    expect(snap.receivables!.length).toBeGreaterThan(0);
    const other = await makeBusiness();
    await updateFeatures(other.root, other.tenantId, { ...parseFeatures({}), modules: { ...parseFeatures({}).modules, credit: true } });
    const otherSnap = await buildSnapshot((await authenticate(other.adminAuth.token)).ctx!, other.main, randomUUID());
    expect(otherSnap.receivables).toEqual([]);
    expect(await withTenant(other.tenantId, (tx) => tx.receivable.count())).toBe(0);
    await credit(false);
    expect((await buildSnapshot(await ctx(), a.main, randomUUID())).receivables).toBeUndefined();
  });
});

describe('módulos Finanzas / ERP e Importaciones / Aduanas', () => {
  let a: Business;
  const set = (over: Partial<Record<ModuleKey, boolean>>) => updateFeatures(a.root, a.tenantId, { ...parseFeatures({}), modules: { ...parseFeatures({}).modules, ...over } });
  const call = async (path: string, token: string) => {
    const res = await dispatch(routes, new NextRequest(`http://localhost/api/${path}`, { headers: { cookie: `sid=${token}` } }), path.split('/'));
    return { status: res.status, code: res.status >= 400 ? ((await res.json()) as { code: string }).code : '' };
  };
  beforeAll(async () => { a = await makeBusiness(); });

  it('nacen apagados y están declarados con su etiqueta', () => {
    for (const k of ['finance', 'imports', 'credit', 'wholesale'] as const) { expect(MODULE_DEFS[k].on, k).toBe(false); expect(parseFeatures({}).modules[k]).toBe(false); }
  });

  it('apagados: 403 FEATURE_DISABLED en el servidor y páginas ocultas', async () => {
    expect(await call('finance/summary', a.adminAuth.token)).toEqual({ status: 403, code: 'FEATURE_DISABLED' });
    expect(await call('imports/status', a.adminAuth.token)).toEqual({ status: 403, code: 'FEATURE_DISABLED' });
    const f = (await authenticate(a.adminAuth.token)).ctx!.features;
    expect(pageEnabled('/app/finanzas', f)).toBe(false);
    expect(pageEnabled('/app/importaciones', f)).toBe(false);
    expect(pageEnabled('/app/creditos', f)).toBe(false);
  });

  it('solo el SuperAdmin los habilita, y el permiso de rol sigue aplicando', async () => {
    await set({ finance: true, imports: true });
    expect((await call('finance/summary', a.adminAuth.token)).status).toBe(200);
    expect((await call('imports/status', a.adminAuth.token)).status).toBe(200);
    const supervisor = await makeUser(a.admin, 'SUPERVISOR', [a.main]);
    expect((await call('finance/summary', supervisor.token)).status).toBe(403);
    expect((await authenticate(a.adminAuth.token)).ctx!.features.modules.finance).toBe(true);
    const f = (await authenticate(a.adminAuth.token)).ctx!.features;
    expect(pageEnabled('/app/finanzas', f)).toBe(true);
  });

  it('Finanzas resume deuda por cobrar, antigüedad y cobranza', async () => {
    await set({ finance: true, credit: true, imports: true });
    const v = await makeProduct(a, { price: 10, stock: 100 });
    const reg = await makeRegister(a.admin, a.main);
    const ctx = (await authenticate(a.adminAuth.token)).ctx!;
    const sale = { ...reg.sale(v, 10, 10), payments: [], customer: { id: randomUUID(), name: 'Cliente A', docNumber: '' }, credit: { dueDate: todayISO() } };
    await must(ctx, reg.deviceKey, 'sale.create', sale);
    await must(ctx, reg.deviceKey, 'credit.pay', { paymentId: randomUUID(), saleId: sale.saleId, method: 'CASH', amount: 40, cashSessionId: reg.cashSessionId });
    const { financeSummary } = await import('@/server/domain/credit');
    const s = await financeSummary(ctx);
    expect(s).toMatchObject({ totalReceivable: 60, openCount: 1, collectedLast30Days: 40 });
    expect(s.aging.current).toBe(60);
    expect(s.topDebtors[0]).toMatchObject({ name: 'Cliente A', balance: 60 });
  });
});

describe('cupo de crédito por cliente y cuotas', () => {
  let a: Business, v: string, reg: Awaited<ReturnType<typeof makeRegister>>, customerId: string;
  const features = (over: object = {}) => updateFeatures(a.root, a.tenantId, { ...parseFeatures({}), modules: { ...parseFeatures({}).modules, credit: true, ...over } });
  const admin = async () => (await authenticate(a.adminAuth.token)).ctx!;
  const sale = (qty: number, extra: object = {}) => ({
    ...reg.sale(v, qty, 10), payments: [], customerId, credit: { dueDate: addDays(todayISO(), 10), installments: 1 }, ...extra,
  });
  beforeAll(async () => {
    a = await makeBusiness();
    await features();
    v = await makeProduct(a, { price: 10, stock: 1000 });
    reg = await makeRegister(await admin(), a.main);
    customerId = randomUUID();
    await must(await admin(), reg.deviceKey, 'sale.create', { ...reg.sale(v, 1, 10), customer: { id: customerId, name: 'Minimarket Sol' } });
  });
  afterAll(disconnect);

  it('sin cupo definido no hay tope; el cupo lo fija solo quien autoriza y con el módulo', async () => {
    expect((await run(await admin(), reg.deviceKey, 'sale.create', sale(50))).status).toBe('APPLIED'); // deuda 500
    const { setCreditLimit } = await import('@/server/domain/credit');
    const cashier = (await makeUser(a.admin, 'CASHIER', [a.main])).ctx!;
    await expect(setCreditLimit(cashier, { customerId, creditLimit: 100 })).rejects.toMatchObject({ status: 403 });
    await expect(setCreditLimit(await admin(), { customerId: randomUUID(), creditLimit: 100 })).rejects.toMatchObject({ status: 404 });
    await features({ credit: false });
    await expect(setCreditLimit(await admin(), { customerId, creditLimit: 100 })).rejects.toMatchObject({ code: 'FEATURE_DISABLED' });
    await features();
  });

  it('la caja no puede superar el cupo (deuda abierta + venta); el supervisor sí, con aviso', async () => {
    const { setCreditLimit } = await import('@/server/domain/credit');
    await setCreditLimit(await admin(), { customerId, creditLimit: 700 });
    const cashier = (await makeUser(a.admin, 'CASHIER', [a.main])).ctx!;
    const cashierReg = await makeRegister(cashier, a.main);
    const sell = (ctx: typeof cashier, r: typeof cashierReg, qty: number) => run(ctx, r.deviceKey, 'sale.create', { ...r.sale(v, qty, 10), payments: [], customerId, credit: { installments: 1 } });
    expect((await sell(cashier, cashierReg, 20)).status).toBe('APPLIED'); // 500 + 200 = 700, justo en el cupo
    const over = await sell(cashier, cashierReg, 1);
    expect(over.status).toBe('REJECTED');
    expect(over.error).toMatch(/cupo/i);
    const owed = () => withTenant(a.tenantId, async (tx) => Number((await tx.receivable.aggregate({ where: { tenantId: a.tenantId, customerId, status: 'OPEN' }, _sum: { balance: true } }))._sum.balance));
    expect(await owed()).toBe(700);
    // Un pago a cuenta cuenta para el cupo: solo se suma lo financiado.
    expect((await run(cashier, cashierReg.deviceKey, 'sale.create', { ...cashierReg.sale(v, 1, 10), payments: [{ method: 'CASH', amount: 4, reference: '' }], customerId, credit: { installments: 1 } })).status).toBe('REJECTED');
    // El supervisor puede exceder y queda un aviso.
    const supervisor = (await makeUser(a.admin, 'SUPERVISOR', [a.main])).ctx!;
    const supReg = await makeRegister(supervisor, a.main);
    expect((await sell(supervisor, supReg, 5)).status).toBe('APPLIED');
    expect(await owed()).toBe(750);
    const notices = await withTenant(a.tenantId, (tx) => tx.supervisorNotice.findMany({ where: { tenantId: a.tenantId, type: 'CREDIT_LIMIT' } }));
    expect(notices).toHaveLength(1);
    // Con cupo 0 no hay crédito para la caja; quitar el cupo (null) lo libera.
    await setCreditLimit(await admin(), { customerId, creditLimit: 0 });
    expect((await sell(cashier, cashierReg, 1)).status).toBe('REJECTED');
    await setCreditLimit(await admin(), { customerId, creditLimit: null });
    expect((await sell(cashier, cashierReg, 1)).status).toBe('APPLIED');
  });

  it('el cupo es por cliente y por negocio: otro cliente no se ve afectado', async () => {
    const other = randomUUID();
    const r = await run(await admin(), reg.deviceKey, 'sale.create', { ...reg.sale(v, 1, 10), payments: [], customer: { id: other, name: 'Otro' }, credit: { installments: 1 } });
    expect(r.status).toBe('APPLIED');
    expect(await withTenant(a.tenantId, (tx) => tx.customer.findFirstOrThrow({ where: { id: other } }))).toMatchObject({ creditLimit: null });
  });

  it('las cuotas se guardan y la próxima cuota vence cada 30 días', async () => {
    const s = sale(3, { credit: { dueDate: addDays(todayISO(), 5), installments: 3 } }); // 30 en 3 cuotas de 10
    await must(await admin(), reg.deviceKey, 'sale.create', s);
    expect(await withTenant(a.tenantId, (tx) => tx.receivable.findFirstOrThrow({ where: { saleId: s.saleId } }))).toMatchObject({ installments: 3 });
    expect((await run(await admin(), reg.deviceKey, 'sale.create', sale(1, { credit: { installments: 13 } }))).status).toBe('REJECTED');
    const first = addDays(todayISO(), 5);
    const plan = splitInstallments(30, 3, first);
    expect(plan.map((i) => [i.amount, i.dueDate])).toEqual([[10, first], [10, addDays(first, 30)], [10, addDays(first, 60)]]);
    expect(splitInstallments(10, 3, null).map((i) => i.amount)).toEqual([3.33, 3.33, 3.34]); // la última absorbe el redondeo
    expect(nextDueInstallment(applyAllocations(plan, [{ number: 1, amount: 10 }]))?.number).toBe(2);
    expect(creditAvailable(null, 50)).toBeNull();
    expect(creditAvailable(100, 30)).toBe(70);
  });

  it('el cupo llega al dispositivo solo con el módulo de crédito', async () => {
    const snap = await buildSnapshot(await admin(), a.main, randomUUID());
    expect(snap.customers.some((c) => 'creditLimit' in c)).toBe(true);
    await features({ credit: false });
    expect((await buildSnapshot(await admin(), a.main, randomUUID())).customers.some((c) => 'creditLimit' in c)).toBe(false);
    await features();
  });
});

const headersOf = async (xlsx: Buffer) => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsx as unknown as ArrayBuffer);
  return (wb.worksheets[0].getRow(1).values as unknown[]).map(String);
};

describe('precio por mayor en carga masiva e historial', () => {
  let a: Business;
  const wholesale = (on: boolean) => updateFeatures(a.root, a.tenantId, { ...parseFeatures({}), modules: { ...parseFeatures({}).modules, wholesale: on } });
  const admin = async () => (await authenticate(a.adminAuth.token)).ctx!;
  const csv = (rows: string[]) => Buffer.from(`nombre,categoria,precio,precio_mayor,cantidad_minima_mayor,stock\n${rows.join('\n')}\n`);
  const imp = async (text: Buffer, dryRun = false) => importProducts(await admin(), { file: text, filename: 'p.csv', branchId: a.main, dryRun });
  beforeAll(async () => { a = await makeBusiness(); });
  afterAll(disconnect);

  it('una plantilla anterior, sin las columnas nuevas, sigue funcionando con el módulo apagado', async () => {
    const old = Buffer.from('nombre,categoria,precio,stock\nGalleta clásica,Ropa,1.50,24\n');
    expect((await imp(old)).ok).toBe(true);
    const template = await importTemplate(await admin());
    expect(await headersOf(template)).not.toContain('precio_mayor');
  });

  it('con el módulo apagado, usar las columnas nuevas se rechaza fila por fila', async () => {
    const r = await imp(csv(['Atún lata,Ropa,5,4.2,12,10']));
    expect(r.ok).toBe(false);
    expect(r.errors[0].message).toMatch(/módulo/i);
  });

  it('con el módulo activo se importa el precio por mayor y queda en el historial', async () => {
    await wholesale(true);
    const r = await imp(csv(['Atún lata,Ropa,5,4.2,12,10', 'Arroz 1kg,Ropa,4,3.5,,20']));
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    const rows = await withTenant(a.tenantId, (tx) => tx.variant.findMany({ where: { tenantId: a.tenantId, wholesalePrice: { not: null } }, include: { product: true } }));
    const byName = Object.fromEntries(rows.map((x) => [x.product.name, x]));
    expect(Number(byName['Atún lata'].wholesalePrice)).toBe(4.2);
    expect(Number(byName['Atún lata'].wholesaleMinQty)).toBe(12);
    expect(Number(byName['Arroz 1kg'].wholesaleMinQty)).toBe(1); // sin mínimo = desde 1
    const history = await withTenant(a.tenantId, (tx) => tx.wholesalePriceHistory.findMany({ where: { tenantId: a.tenantId } }));
    expect(history).toHaveLength(2);
    expect(Number(history.find((h) => h.variantId === byName['Atún lata'].id)!.price)).toBe(4.2);
    expect(await headersOf(await importTemplate(await admin()))).toEqual(expect.arrayContaining(['precio_mayor', 'cantidad_minima_mayor']));
  });

  it('valida precio por mayor mayor al unitario y mínimo sin precio; un código existente se actualiza', async () => {
    expect((await imp(csv(['Aceite,Ropa,10,12,6,5']), true)).errors[0].message).toMatch(/no puede superar/);
    expect((await imp(csv(['Sal,Ropa,2,,12,5']), true)).errors[0].message).toMatch(/requiere precio_mayor/);
    const existing = await withTenant(a.tenantId, (tx) => tx.variant.findFirstOrThrow({ where: { tenantId: a.tenantId, product: { name: 'Atún lata' } } }));
    const dup = Buffer.from(`nombre,categoria,precio,sku,precio_mayor,stock\nAtún lata,Ropa,5,${existing.sku},3,5\n`);
    // Un código existente ya no se rechaza: actualiza su precio por mayor (ver el bloque de actualización masiva).
    expect(await imp(dup, true)).toMatchObject({ ok: true, wholesaleUpdated: 1 });
  });

  it('cambiar o quitar el precio por mayor desde el producto agrega al historial y a la auditoría', async () => {
    const v = await withTenant(a.tenantId, (tx) => tx.variant.findFirstOrThrow({ where: { tenantId: a.tenantId, product: { name: 'Arroz 1kg' } }, include: { product: true } }));
    const save = async (wholesalePrice: number | null) => saveProduct(await admin(), {
      id: v.productId, categoryId: v.product.categoryId, name: v.product.name, brand: '', description: '', tracksExpiry: false, attributes: {}, active: true,
      variants: [{ id: v.id, sku: v.sku, barcode: v.barcode, attributes: {}, price: 4, minStock: 0, active: true, wholesalePrice, wholesaleMinQty: 6 }],
    });
    await save(3.2);
    await save(3.2); // sin cambios: no duplica
    await save(null);
    const history = await withTenant(a.tenantId, (tx) => tx.wholesalePriceHistory.findMany({ where: { tenantId: a.tenantId, variantId: v.id }, orderBy: { id: 'asc' } }));
    expect(history.map((h) => (h.price === null ? null : Number(h.price)))).toEqual([3.5, 3.2, null]);
    const audits = await withTenant(a.tenantId, (tx) => tx.auditLog.count({ where: { tenantId: a.tenantId, action: 'wholesale.change', entityId: v.id } }));
    expect(audits).toBe(3);
  });

  it('el historial no cruza entre negocios', async () => {
    const other = await makeBusiness();
    expect(await withTenant(other.tenantId, (tx) => tx.wholesalePriceHistory.count())).toBe(0);
  });
});

describe('reposición del reponedor: nada de precios, costos, caja ni aprobaciones', () => {
  let a: Business, v: string;
  beforeAll(async () => { a = await makeBusiness(); v = await makeProduct(a, { price: 12, stock: 100 }); });
  afterAll(disconnect);

  it('el servidor no le envía precios ni costos, pero sí el stock', async () => {
    const r = (await makeUser(a.admin, 'RESTOCKER', [a.main, a.second])).ctx!;
    const snap = await buildSnapshot(r, a.main, randomUUID());
    const variant = snap.variants.find((x) => x.id === v)!;
    expect(variant).toMatchObject({ price: 0, cost: null, wholesalePrice: null, wholesaleMinQty: null });
    expect(snap.balances.some((b) => b.variantId === v && b.quantity === 100)).toBe(true);
    expect(snap.variants.every((x) => x.cost === null && x.price === 0)).toBe(true);
    const seller = (await makeUser(a.admin, 'SELLER', [a.main])).ctx!;
    expect((await buildSnapshot(seller, a.main, randomUUID())).variants.find((x) => x.id === v)!.price).toBe(12);
    const warehouse = (await makeUser(a.admin, 'WAREHOUSE', [a.main])).ctx!;
    expect((await buildSnapshot(warehouse, a.main, randomUUID())).variants.find((x) => x.id === v)!.price).toBe(12);
  });

  it('flujo completo: pide reposición de bodega a tienda, el supervisor aprueba, bodega envía y la tienda recibe', async () => {
    const restocker = (await makeUser(a.admin, 'RESTOCKER', [a.main, a.second])).ctx!;
    const supervisor = (await makeUser(a.admin, 'SUPERVISOR', [a.main, a.second])).ctx!;
    const key = randomUUID();
    const transferId = randomUUID();
    // Bodega = a.main (tiene el stock); tienda = a.second.
    expect((await run(restocker, key, 'transfer.request', { transferId, fromBranchId: a.main, toBranchId: a.second, notes: 'Reposición de piso de venta', items: [{ variantId: v, quantity: 10 }] })).status).toBe('APPLIED');
    expect((await run(restocker, key, 'transfer.ship', { transferId, items: [{ variantId: v, quantity: 10 }] })).status).toBe('REJECTED'); // sin aprobación
    expect((await run(restocker, key, 'transfer.review', { transferId, approve: true })).status).not.toBe('APPLIED');
    await must(supervisor, key, 'transfer.review', { transferId, approve: true });
    await must(restocker, key, 'transfer.ship', { transferId, items: [{ variantId: v, quantity: 10 }] });
    await must(restocker, key, 'transfer.receive', { transferId, items: [{ variantId: v, quantity: 10 }] });
    expect(await stockOf(a.tenantId, a.second, v)).toBe(10);
    expect(await stockOf(a.tenantId, a.main, v)).toBe(90);
  });

  it('una sucursal ajena no es accesible aunque la nombre', async () => {
    const restocker = (await makeUser(a.admin, 'RESTOCKER', [a.second])).ctx!;
    const r = await run(restocker, randomUUID(), 'transfer.request', { transferId: randomUUID(), fromBranchId: a.main, toBranchId: a.second, notes: '', items: [{ variantId: v, quantity: 1 }] });
    // Puede pedir hacia su sucursal desde otra; pero no operar (enviar) en la que no es suya.
    expect(r.status).toBe('APPLIED');
    const ship = await run(restocker, randomUUID(), 'transfer.ship', { transferId: randomUUID(), items: [{ variantId: v, quantity: 1 }] });
    expect(ship.status).not.toBe('APPLIED');
  });

  it('la merma del reponedor queda pendiente: no mueve stock hasta que el supervisor aprueba', async () => {
    const restocker = (await makeUser(a.admin, 'RESTOCKER', [a.main])).ctx!;
    const supervisor = (await makeUser(a.admin, 'SUPERVISOR', [a.main])).ctx!;
    const before = await stockOf(a.tenantId, a.main, v);
    const adjustmentId = randomUUID();
    await must(restocker, randomUUID(), 'adjustment.request', { adjustmentId, branchId: a.main, kind: 'WASTE', reason: 'Vencido', items: [{ variantId: v, delta: -3 }] });
    expect(await stockOf(a.tenantId, a.main, v)).toBe(before);
    expect((await run(restocker, randomUUID(), 'adjustment.review', { adjustmentId, approve: true })).status).not.toBe('APPLIED');
    await must(supervisor, randomUUID(), 'adjustment.review', { adjustmentId, approve: true });
    expect(await stockOf(a.tenantId, a.main, v)).toBe(before - 3);
  });
});


describe('actualización masiva de precio por mayor en productos existentes', () => {
  let a: Business;
  const admin = async () => (await authenticate(a.adminAuth.token)).ctx!;
  const setModule = (on: boolean) => updateFeatures(a.root, a.tenantId, { ...parseFeatures({}), modules: { ...parseFeatures({}).modules, wholesale: on } });
  const imp = async (text: string, dryRun = false, ctx?: Awaited<ReturnType<typeof admin>>) =>
    importProducts(ctx ?? await admin(), { file: Buffer.from(text), filename: 'p.csv', branchId: a.main, dryRun });
  let sku: [string, string];
  beforeAll(async () => {
    a = await makeBusiness();
    await setModule(true);
    const r = await imp('nombre,categoria,precio,precio_mayor,cantidad_minima_mayor,stock\nFideos,Ropa,5,4.5,10,20\nHarina,Ropa,6,,,20\n');
    expect(r.ok).toBe(true);
    const vs = await withTenant(a.tenantId, (tx) => tx.variant.findMany({ where: { tenantId: a.tenantId }, include: { product: true } }));
    sku = [vs.find((v) => v.product.name === 'Fideos')!.sku, vs.find((v) => v.product.name === 'Harina')!.sku];
  });
  afterAll(disconnect);

  it('actualiza el precio por mayor de un SKU existente, con historial y auditoría, y cuenta creados vs actualizados', async () => {
    const text = `nombre,categoria,precio,sku,precio_mayor,cantidad_minima_mayor\nFideos,Ropa,99,${sku[0]},4,12\nHarina,Ropa,99,${sku[1]},5.2,6\nSémola,Ropa,3,,2.5,4\n`;
    const preview = await imp(text, true);
    expect(preview).toMatchObject({ ok: true, newProducts: 1, wholesaleUpdated: 2, wholesaleUnchanged: 0 });
    // La vista previa no guarda nada.
    expect(await withTenant(a.tenantId, (tx) => tx.wholesalePriceHistory.count({ where: { tenantId: a.tenantId } }))).toBe(1);
    const done = await imp(text);
    expect(done).toMatchObject({ ok: true, newProducts: 1, wholesaleUpdated: 2 });
    const fideos = await withTenant(a.tenantId, (tx) => tx.variant.findFirstOrThrow({ where: { sku: sku[0] } }));
    expect([Number(fideos.wholesalePrice), Number(fideos.wholesaleMinQty), Number(fideos.price)]).toEqual([4, 12, 5]); // el precio unitario no cambia
    const history = await withTenant(a.tenantId, (tx) => tx.wholesalePriceHistory.findMany({ where: { tenantId: a.tenantId, variantId: fideos.id }, orderBy: { id: 'asc' } }));
    expect(history.map((h) => Number(h.price))).toEqual([4.5, 4]);
    const audits = await withTenant(a.tenantId, (tx) => tx.auditLog.count({ where: { tenantId: a.tenantId, action: 'wholesale.change', entityId: fideos.id } }));
    expect(audits).toBe(2);
  });

  it('repetir el mismo archivo no cambia nada ni duplica el historial', async () => {
    const text = `nombre,categoria,precio,sku,precio_mayor,cantidad_minima_mayor\nFideos,Ropa,5,${sku[0]},4,12\n`;
    const before = await withTenant(a.tenantId, (tx) => tx.wholesalePriceHistory.count({ where: { tenantId: a.tenantId } }));
    expect(await imp(text)).toMatchObject({ ok: true, wholesaleUpdated: 0, wholesaleUnchanged: 1 });
    expect(await withTenant(a.tenantId, (tx) => tx.wholesalePriceHistory.count({ where: { tenantId: a.tenantId } }))).toBe(before);
  });

  it('precio_mayor 0 lo quita; una fila con stock y mayor hace ambas cosas', async () => {
    const r = await imp(`nombre,categoria,precio,sku,precio_mayor,stock\nHarina,Ropa,6,${sku[1]},0,5\nFideos,Ropa,5,${sku[0]},3.9,7\n`);
    expect(r).toMatchObject({ ok: true, wholesaleUpdated: 2, stockLines: 1 + 1 });
    const harina = await withTenant(a.tenantId, (tx) => tx.variant.findFirstOrThrow({ where: { sku: sku[1] } }));
    expect(harina.wholesalePrice).toBeNull();
    expect(await stockOf(a.tenantId, a.main, harina.id)).toBe(25);
  });

  it('con errores no se guarda nada: mayor sobre el unitario, mínimo sin precio', async () => {
    const before = await withTenant(a.tenantId, (tx) => tx.wholesalePriceHistory.count({ where: { tenantId: a.tenantId } }));
    const r = await imp(`nombre,categoria,precio,sku,precio_mayor,cantidad_minima_mayor\nFideos,Ropa,5,${sku[0]},3,6\nHarina,Ropa,6,${sku[1]},9,6\n`);
    expect(r.ok).toBe(false);
    expect(r.errors[0].message).toMatch(/no puede superar/);
    expect((await imp(`nombre,categoria,precio,sku,cantidad_minima_mayor\nHarina,Ropa,6,${sku[1]},6\n`)).errors[0].message).toMatch(/requiere precio_mayor/);
    expect(await withTenant(a.tenantId, (tx) => tx.wholesalePriceHistory.count({ where: { tenantId: a.tenantId } }))).toBe(before);
  });

  it('exige el módulo activo y permiso de precios', async () => {
    const text = `nombre,categoria,precio,sku,precio_mayor\nFideos,Ropa,5,${sku[0]},3.5\n`;
    const warehouse = (await makeUser(a.admin, 'WAREHOUSE', [a.main])).ctx!;
    const denied = await imp(text, false, warehouse);
    expect(denied.ok).toBe(false);
    expect(denied.errors[0].message).toMatch(/permiso|autorizad|acceso/i);
    await setModule(false);
    const off = await imp(text);
    expect(off.ok).toBe(false);
    expect(off.errors[0].message).toMatch(/módulo/i);
    // Sin esas columnas, un archivo que solo suma stock sigue funcionando.
    expect((await imp(`nombre,categoria,precio,sku,stock\nFideos,Ropa,5,${sku[0]},1\n`)).ok).toBe(true);
  });
});

describe('mora: aviso o bloqueo, y abonos FIFO por cuotas', () => {
  let a: Business, v: string, reg: Awaited<ReturnType<typeof makeRegister>>, customerId: string;
  const admin = async () => (await authenticate(a.adminAuth.token)).ctx!;
  const setMode = async (creditOverdueMode: 'WARN' | 'BLOCK') => {
    const { currency: _c, ...cur } = await getSettings(await admin()); void _c;
    await saveSettings(await admin(), { ...cur, creditOverdueMode });
  };
  const credit = (qty: number, installments = 1, extra: object = {}) => ({
    ...reg.sale(v, qty, 10), payments: [], customerId, credit: { dueDate: addDays(todayISO(), 10), installments }, ...extra,
  });
  const scheduleOf = (saleId: string) => withTenant(a.tenantId, async (tx) => {
    const r = await tx.receivable.findFirstOrThrow({ where: { saleId } });
    return (await tx.receivableInstallment.findMany({ where: { receivableId: r.id }, orderBy: { number: 'asc' } })).map((i) => ({ number: i.number, dueDate: i.dueDate!.toISOString().slice(0, 10), amount: Number(i.amount), paid: Number(i.paid) }));
  });
  const makeLate = (saleId: string, days: number) => withTenant(a.tenantId, async (tx) => {
    const r = await tx.receivable.findFirstOrThrow({ where: { saleId } });
    const rows = await tx.receivableInstallment.findMany({ where: { receivableId: r.id }, orderBy: { number: 'asc' } });
    for (const [i, row] of rows.entries()) await tx.receivableInstallment.update({ where: { id: row.id }, data: { dueDate: new Date(`${addDays(todayISO(), -days + i * 30)}T00:00:00Z`) } });
  });
  beforeAll(async () => {
    a = await makeBusiness();
    await updateFeatures(a.root, a.tenantId, { ...parseFeatures({}), modules: { ...parseFeatures({}).modules, credit: true } });
    v = await makeProduct(a, { price: 10, stock: 1000 });
    reg = await makeRegister(await admin(), a.main);
    customerId = randomUUID();
    await must(await admin(), reg.deviceKey, 'sale.create', { ...reg.sale(v, 1, 10), customer: { id: customerId, name: 'Bodega Norte' } });
  });
  afterAll(disconnect);

  it('los abonos se asignan a la cuota pendiente más antigua primero, con su estado', async () => {
    const sale = credit(9, 3); // 90 en 3 cuotas de 30
    await must(await admin(), reg.deviceKey, 'sale.create', sale);
    const pay = async (amount: number) => must(await admin(), reg.deviceKey, 'credit.pay', { paymentId: randomUUID(), saleId: sale.saleId, method: 'CASH', amount, cashSessionId: reg.cashSessionId });
    expect((await pay(10)).result).toMatchObject({ allocations: [{ number: 1, amount: 10 }] });
    expect((await pay(30)).result).toMatchObject({ allocations: [{ number: 1, amount: 20 }, { number: 2, amount: 10 }] });
    const sch = await scheduleOf(sale.saleId);
    expect(sch.map((i) => i.paid)).toEqual([30, 10, 0]);
    expect(sch.map((i) => installmentState(i, todayISO()))).toEqual(['PAID', 'PARTIAL', 'PENDING']);
    // Una cuota vencida se paga antes que las vigentes aunque sea de otra cuenta? (FIFO es por cuenta): la 2.ª se marca vencida.
    await makeLate(sale.saleId, 40); // cuotas vencen hace 40, 10 y dentro de 20 días
    const late = await scheduleOf(sale.saleId);
    expect(late.map((i) => installmentState(i, todayISO()))).toEqual(['PAID', 'OVERDUE', 'PENDING']);
    expect(overdueSummary(late)).toEqual({ count: 1, amount: 20 });
    expect((await pay(40)).result).toMatchObject({ allocations: [{ number: 2, amount: 20 }, { number: 3, amount: 20 }], balance: 10 });
    expect((await pay(10)).result).toMatchObject({ status: 'PAID', balance: 0 });
    expect((await scheduleOf(sale.saleId)).every((i) => i.paid === i.amount)).toBe(true);
    // El efectivo de los abonos sigue entrando a la caja abierta.
    const cash = await withTenant(a.tenantId, (tx) => tx.payment.aggregate({ where: { tenantId: a.tenantId, cashSessionId: reg.cashSessionId, collection: true, saleId: sale.saleId }, _sum: { amount: true } }));
    expect(Number(cash._sum.amount)).toBe(90);
  });

  it('la asignación FIFO es una función pura que respeta el orden de vencimiento, no de número', () => {
    const sch = [
      { number: 1, dueDate: '2026-03-01', amount: 10, paid: 0 },
      { number: 2, dueDate: '2026-01-01', amount: 10, paid: 0 },
    ];
    expect(allocateFifo(sch, 15).allocations).toEqual([{ number: 2, amount: 10 }, { number: 1, amount: 5 }]);
    expect(allocateFifo(sch, 50)).toMatchObject({ rest: 30 });
  });

  it('modo aviso (por defecto): permite vender al crédito con mora, advierte y avisa al supervisor', async () => {
    const seed = credit(3, 2);
    await must(await admin(), reg.deviceKey, 'sale.create', seed);
    await makeLate(seed.saleId, 20);
    const settings = await getSettings(await admin());
    expect(settings.creditOverdueMode).toBe('WARN');
    const r = await must(await admin(), reg.deviceKey, 'sale.create', credit(1));
    expect((r.result as { creditWarning: string }).creditWarning).toMatch(/cuota\(s\) vencida\(s\)/);
    expect(await withTenant(a.tenantId, (tx) => tx.supervisorNotice.count({ where: { tenantId: a.tenantId, type: 'CREDIT_OVERDUE' } }))).toBe(1);
  });

  it('modo bloqueo: la caja no puede, el supervisor autoriza con aviso; al pagar la mora se libera', async () => {
    await setMode('BLOCK');
    const cashier = (await makeUser(a.admin, 'CASHIER', [a.main])).ctx!;
    const cashierReg = await makeRegister(cashier, a.main);
    const sell = (ctx: typeof cashier, r: typeof cashierReg) => run(ctx, r.deviceKey, 'sale.create', { ...r.sale(v, 1, 10), payments: [], customerId, credit: { installments: 1 } });
    const blocked = await sell(cashier, cashierReg);
    expect(blocked.status).toBe('REJECTED');
    expect(blocked.error).toMatch(/bloqueadas/);
    // Contado no se bloquea nunca.
    expect((await run(cashier, cashierReg.deviceKey, 'sale.create', { ...cashierReg.sale(v, 1, 10), customerId })).status).toBe('APPLIED');
    const supervisor = (await makeUser(a.admin, 'SUPERVISOR', [a.main])).ctx!;
    const supReg = await makeRegister(supervisor, a.main);
    const before = await withTenant(a.tenantId, (tx) => tx.supervisorNotice.count({ where: { tenantId: a.tenantId, type: 'CREDIT_OVERDUE' } }));
    expect((await sell(supervisor, supReg)).status).toBe('APPLIED');
    expect(await withTenant(a.tenantId, (tx) => tx.supervisorNotice.count({ where: { tenantId: a.tenantId, type: 'CREDIT_OVERDUE' } }))).toBe(before + 1);
    // Saldar toda la mora libera al cliente.
    const open = await withTenant(a.tenantId, (tx) => tx.receivable.findMany({ where: { tenantId: a.tenantId, customerId, status: 'OPEN' } }));
    for (const r of open) {
      const sch = await withTenant(a.tenantId, (tx) => tx.receivableInstallment.findMany({ where: { receivableId: r.id } }));
      const owedLate = sch.filter((i) => i.dueDate && i.dueDate.toISOString().slice(0, 10) < todayISO()).reduce((s, i) => s + Number(i.amount) - Number(i.paid), 0);
      if (owedLate > 0) await must(await admin(), reg.deviceKey, 'credit.pay', { paymentId: randomUUID(), saleId: r.saleId, method: 'CASH', amount: Math.round(owedLate * 100) / 100, cashSessionId: reg.cashSessionId });
    }
    expect((await sell(cashier, cashierReg)).status).toBe('APPLIED');
  });

  it('solo el administrador cambia el modo de mora', async () => {
    const supervisor = (await makeUser(a.admin, 'SUPERVISOR', [a.main])).ctx!;
    const { currency: _c, ...cur } = await getSettings(supervisor); void _c;
    await expect(saveSettings(supervisor, { ...cur, creditOverdueMode: 'WARN' })).rejects.toMatchObject({ status: 403 });
    await setMode('WARN');
  });

  it('el dispositivo recibe el cronograma de cuotas', async () => {
    const snap = await buildSnapshot(await admin(), a.main, randomUUID());
    expect(snap.settings.creditOverdueMode).toBeTruthy();
    expect(snap.receivables!.every((r) => r.schedule.length === r.installments)).toBe(true);
  });
});

describe('reposición dentro de una sola sucursal', () => {
  let a: Business, v: string;
  const modules = (over: object) => updateFeatures(a.root, a.tenantId, { ...parseFeatures({}), modules: { ...parseFeatures({}).modules, ...over } });
  beforeAll(async () => {
    a = await makeBusiness();
    await saveBranch(a.admin, { id: a.second, code: 'T02', name: 'Centro', address: '', active: false }); // queda una sola sucursal activa
    v = await makeProduct(a, { price: 15, stock: 2 });
  });
  afterAll(disconnect);

  it('nace apagado: sin el módulo el servidor rechaza la operación', async () => {
    expect(parseFeatures({}).modules.restock).toBe(false);
    const restocker = (await makeUser(a.admin, 'RESTOCKER', [a.main])).ctx!;
    const r = await run(restocker, randomUUID(), 'restock.log', { restockId: randomUUID(), branchId: a.main, items: [{ variantId: v, quantity: 5 }] });
    expect(r.status).toBe('REJECTED');
    expect(r.error).toMatch(/módulo/i);
  });

  it('con el módulo activo registra la reposición auditada sin mover stock ni exigir otra sucursal', async () => {
    await modules({ restock: true });
    const restocker = (await makeUser(a.admin, 'RESTOCKER', [a.main])).ctx!;
    const restockId = randomUUID();
    const body = { restockId, branchId: a.main, note: 'Pasillo 3', items: [{ variantId: v, quantity: 6 }] };
    const key = randomUUID();
    const opId = randomUUID();
    const { processOperation } = await import('@/server/domain/sync');
    const op = { id: opId, type: 'restock.log' as const, clientTime: new Date().toISOString(), payload: body };
    expect((await processOperation(restocker, key, op)).status).toBe('APPLIED');
    expect((await processOperation(restocker, key, op)).duplicate).toBe(true); // idempotente
    const rows = await withTenant(a.tenantId, (tx) => tx.restockLog.findMany({ where: { tenantId: a.tenantId, restockId } }));
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].quantity)).toBe(6);
    expect(await stockOf(a.tenantId, a.main, v)).toBe(2); // sin cambio de stock
    expect(await withTenant(a.tenantId, (tx) => tx.auditLog.count({ where: { tenantId: a.tenantId, action: 'restock.log', entityId: restockId } }))).toBe(1);
    const snap = await buildSnapshot(restocker, a.main, randomUUID());
    expect(snap.restocked!.some((x) => x.variantId === v && x.quantity === 6)).toBe(true);
  });

  it('el reponedor sigue sin precios ni costos, también con la sede única', async () => {
    const restocker = (await makeUser(a.admin, 'RESTOCKER', [a.main])).ctx!;
    const snap = await buildSnapshot(restocker, a.main, randomUUID());
    expect(snap.variants.every((x) => x.price === 0 && x.cost === null && x.wholesalePrice === null)).toBe(true);
    expect(snap.branches).toHaveLength(1);
  });

  it('quien no tiene el permiso, la sucursal ni un producto válido no puede registrar', async () => {
    const cashier = (await makeUser(a.admin, 'CASHIER', [a.main])).ctx!;
    expect((await run(cashier, randomUUID(), 'restock.log', { restockId: randomUUID(), branchId: a.main, items: [{ variantId: v, quantity: 1 }] })).status).not.toBe('APPLIED');
    const elsewhere = (await makeUser(a.admin, 'RESTOCKER', [a.second])).ctx!;
    expect((await run(elsewhere, randomUUID(), 'restock.log', { restockId: randomUUID(), branchId: a.main, items: [{ variantId: v, quantity: 1 }] })).status).not.toBe('APPLIED');
    const restocker = (await makeUser(a.admin, 'RESTOCKER', [a.main])).ctx!;
    expect((await run(restocker, randomUUID(), 'restock.log', { restockId: randomUUID(), branchId: a.main, items: [{ variantId: randomUUID(), quantity: 1 }] })).status).toBe('REJECTED');
  });

  it('no cruza entre negocios y los datos no se ven sin el módulo', async () => {
    const other = await makeBusiness();
    expect(await withTenant(other.tenantId, (tx) => tx.restockLog.count())).toBe(0);
    await modules({ restock: false });
    const restocker = (await makeUser(a.admin, 'RESTOCKER', [a.main])).ctx!;
    expect((await buildSnapshot(restocker, a.main, randomUUID())).restocked).toBeUndefined();
  });
});
