import ExcelJS from 'exceljs';
import http from 'node:http';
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
import { saveSunat } from '@/server/domain/admin';
import { dispatchPending, listDocuments, sendDocument } from '@/server/domain/fiscal-emit';
import { listOrders, moveOrder, saveOrder } from '@/server/domain/imports';
import { chooseProvider } from '@/server/sunat/provider';
import { isValidDni, isValidRuc, resolveBuyer, splitIgv } from '@/shared/fiscal-docs';
import { allocateLandedCost, canMoveTo, isValidDua, totalExpenses, type ImportStatus } from '@/shared/imports';
import { makeBusiness, makeProduct, makeRegister, makeUser, must, run, stockOf, TEST_CERTIFICATE, TEST_CERTIFICATE_PASSWORD, type Business } from './helpers';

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

describe('comprobantes electrónicos: validaciones y numeración', () => {
  it('valida RUC con dígito verificador y DNI', () => {
    expect(isValidRuc('20100070970')).toBe(true);
    expect(isValidRuc('20123456789')).toBe(false); // dígito verificador incorrecto
    expect(isValidRuc('30100070970')).toBe(false); // prefijo no válido
    expect(isValidRuc('2010007097')).toBe(false);
    expect(isValidDni('12345678')).toBe(true);
    expect(isValidDni('1234567')).toBe(false);
  });

  it('identifica al comprador: factura exige RUC; boleta desde S/ 700 exige documento', () => {
    expect(resolveBuyer('FACTURA', 100, { name: 'X', docNumber: '12345678' })).toMatchObject({ ok: false });
    expect(resolveBuyer('FACTURA', 100, null)).toMatchObject({ ok: false });
    expect(resolveBuyer('FACTURA', 100, { name: 'Acme', docNumber: '20100070970' })).toMatchObject({ ok: true, buyer: { docType: '6' } });
    expect(resolveBuyer('BOLETA', 699.99, null)).toMatchObject({ ok: true, buyer: { docType: '0', name: 'CLIENTES VARIOS' } });
    expect(resolveBuyer('BOLETA', 700, null)).toMatchObject({ ok: false });
    expect(resolveBuyer('BOLETA', 700, { name: 'Ana', docNumber: '12345678' })).toMatchObject({ ok: true, buyer: { docType: '1' } });
    expect(resolveBuyer('BOLETA', 50, { name: 'Ana', docNumber: '1234' })).toMatchObject({ ok: false });
  });

  it('separa la base imponible y el IGV (los precios incluyen IGV)', () => {
    expect(splitIgv(118)).toEqual({ taxable: 100, igv: 18, total: 118 });
    const s = splitIgv(50);
    expect(s.taxable + s.igv).toBeCloseTo(50, 2);
  });
});

describe('emisión electrónica: proveedor, reintentos y estados', () => {
  let b: Business, v: string, register: Awaited<ReturnType<typeof makeRegister>>;
  const ctx = async () => (await authenticate(b.adminAuth.token)).ctx!;
  const cert = (over: object = {}) => ({
    ruc: '20100070970', solUser: 'USUARIO', solPassword: 'clave-sol-de-prueba', certificateBase64: TEST_CERTIFICATE, certificatePassword: TEST_CERTIFICATE_PASSWORD,
    certificateExpiresAt: addDays(todayISO(), 365), environment: 'BETA' as const, ...over,
  });
  const sell = async (extra: object = {}, price = 50) => {
    const sale = register.sale(v, 1, price, { fiscalDoc: 'BOLETA', ...extra });
    return { sale, result: (await must(await ctx(), register.deviceKey, 'sale.create', sale)).result as { fiscal: string; fiscalReason: string } };
  };
  const doc = (saleId: string) => withTenant(b.tenantId, (tx) => tx.electronicDocument.findFirstOrThrow({ where: { saleId } }));
  const env = (vars: Record<string, string | undefined>) => { for (const [k, val] of Object.entries(vars)) { if (val === undefined) delete process.env[k]; else process.env[k] = val; } };
  const saved = { ...process.env };
  beforeAll(async () => {
    b = await makeBusiness({ sunat: true });
    v = await makeProduct(b, { stock: 200, price: 50 });
    await saveSunat(await ctx(), cert());
    register = await makeRegister(await ctx(), b.main);
  });
  afterAll(() => { for (const k of ['SUNAT_MODE', 'SUNAT_HTTP_URL', 'SUNAT_HTTP_TOKEN', 'SUNAT_ALLOW_SIMULATION']) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  it('asigna serie y correlativo sin repetir, con series configurables; guarda comprador e importes', async () => {
    const a = await sell();
    const c = await sell();
    const f = await sell({ fiscalDoc: 'FACTURA', customer: { id: randomUUID(), name: 'Acme SAC', docNumber: '20100070970' } });
    const [da, dc, df] = await Promise.all([doc(a.sale.saleId), doc(c.sale.saleId), doc(f.sale.saleId)]);
    expect([da.series, da.number, dc.series, dc.number, df.series, df.number]).toEqual(['B001', 1, 'B001', 2, 'F001', 1]);
    expect(df).toMatchObject({ buyerDocType: '6', buyerDocNumber: '20100070970', status: 'QUEUED' });
    expect([Number(da.taxable), Number(da.igv), Number(da.total)]).toEqual([42.37, 7.63, 50]);
    expect(da).toMatchObject({ buyerDocType: '0', buyerName: 'CLIENTES VARIOS' });
    await saveSunat(await ctx(), cert({ boletaSeries: 'B002' }));
    const next = await sell();
    expect(await doc(next.sale.saleId)).toMatchObject({ series: 'B002', number: 1 });
  });

  it('boleta desde S/ 700 sin documento queda como comprobante interno con aviso', async () => {
    const r = await sell({}, 700);
    expect(r.result).toMatchObject({ fiscal: 'BLOCKED', fiscalReason: expect.stringContaining('700') });
    expect(await withTenant(b.tenantId, (tx) => tx.electronicDocument.count({ where: { saleId: r.sale.saleId } }))).toBe(0);
    expect((await sell({ customer: { id: randomUUID(), name: 'Ana', docNumber: '12345678' } }, 700)).result.fiscal).toBe('QUEUED');
  });

  it('elige el proveedor por entorno: apagado por defecto, simulación y HTTP con sus resguardos', () => {
    expect(chooseProvider({}).provider).toBeNull();
    expect(chooseProvider({ SUNAT_MODE: 'off' })).toMatchObject({ provider: null, reason: expect.stringContaining('SUNAT_MODE=off') });
    expect(chooseProvider({ SUNAT_MODE: 'simulation' }).provider?.mode).toBe('simulation');
    expect(chooseProvider({ SUNAT_MODE: 'simulation', NODE_ENV: 'production' }).provider).toBeNull();
    expect(chooseProvider({ SUNAT_MODE: 'simulation', NODE_ENV: 'production', SUNAT_ALLOW_SIMULATION: 'true' }).provider?.mode).toBe('simulation');
    expect(chooseProvider({ SUNAT_MODE: 'http', SUNAT_HTTP_URL: 'https://pse.example/api' }).provider).toBeNull(); // sin token
    expect(chooseProvider({ SUNAT_MODE: 'http', SUNAT_HTTP_URL: 'http://pse.example/api', SUNAT_HTTP_TOKEN: 't' }).provider).toBeNull(); // sin HTTPS
    expect(chooseProvider({ SUNAT_MODE: 'http', SUNAT_HTTP_URL: 'http://localhost:9/x', SUNAT_HTTP_TOKEN: 't', NODE_ENV: 'production' }).provider).toBeNull();
    expect(chooseProvider({ SUNAT_MODE: 'http', SUNAT_HTTP_URL: 'https://pse.example/api', SUNAT_HTTP_TOKEN: 't' }).provider?.mode).toBe('http');
  });

  it('con el envío apagado el comprobante queda en cola, sin intentos ni cambios', async () => {
    env({ SUNAT_MODE: undefined });
    const { sale } = await sell();
    const d = await doc(sale.saleId);
    const r = await sendDocument(await ctx(), d.id);
    expect(r).toMatchObject({ status: 'QUEUED', sent: false, detail: expect.stringContaining('SUNAT_MODE=off') });
    expect(await doc(sale.saleId)).toMatchObject({ status: 'QUEUED', attempts: 0 });
    expect((await dispatchPending(await ctx())).providerReady).toBe(false);
  });

  it('simulación: acepta marcando «sin valor tributario» y reenviar no duplica', async () => {
    env({ SUNAT_MODE: 'simulation' });
    const { sale } = await sell();
    const d = await doc(sale.saleId);
    const first = await sendDocument(await ctx(), d.id);
    expect(first).toMatchObject({ status: 'ACCEPTED', sent: true });
    const after = await doc(sale.saleId);
    expect(after).toMatchObject({ simulated: true, providerMode: 'simulation', attempts: 1, cdrCode: '0' });
    expect(after.cdrMessage).toContain('sin valor tributario');
    const again = await sendDocument(await ctx(), d.id);
    expect(again).toMatchObject({ status: 'ACCEPTED', sent: false });
    expect((await doc(sale.saleId)).attempts).toBe(1);
    expect(await withTenant(b.tenantId, (tx) => tx.auditLog.count({ where: { tenantId: b.tenantId, action: 'fiscal.send', entityId: d.id } }))).toBe(1);
  });

  it('un certificado vencido o la función apagada bloquean el envío sin perder el comprobante', async () => {
    env({ SUNAT_MODE: 'simulation' });
    const { sale } = await sell();
    const d = await doc(sale.saleId);
    const setExpiry = (date: Date) => withTenant(b.tenantId, (tx) => tx.sunatConfig.updateMany({ data: { certificateExpiresAt: date } }));
    await setExpiry(new Date(`${addDays(todayISO(), -1)}T00:00:00Z`));
    expect(await sendDocument(await ctx(), d.id)).toMatchObject({ status: 'QUEUED', sent: false, detail: expect.stringContaining('venció') });
    expect((await doc(sale.saleId)).attempts).toBe(0);
    await setExpiry(new Date(`${addDays(todayISO(), 365)}T00:00:00Z`));
    expect((await sendDocument(await ctx(), d.id)).status).toBe('ACCEPTED');
  });

  describe('proveedor HTTP', () => {
    let server: http.Server, url: string;
    const calls: { key: string | undefined; auth: string | undefined; body: { series: string; number: number; totals: { total: number } } }[] = [];
    let respond: (res: http.ServerResponse) => void = (res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ accepted: true, cdrCode: '0', cdrMessage: 'La Boleta ha sido aceptada', ticket: 'T-1', hash: 'abc' })); };
    beforeAll(async () => {
      server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => { calls.push({ key: req.headers['idempotency-key'] as string, auth: req.headers.authorization, body: JSON.parse(raw) }); respond(res); });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      url = `http://127.0.0.1:${(server.address() as { port: number }).port}/send`;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));
    const ok = (extra: object = {}) => (res: http.ServerResponse) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ accepted: true, cdrCode: '0', cdrMessage: 'Aceptada', ...extra })); };
    const useHttp = () => env({ SUNAT_MODE: 'http', SUNAT_HTTP_URL: url, SUNAT_HTTP_TOKEN: 'token-de-prueba', NODE_ENV: 'test' });

    it('envía el comprobante estructurado con idempotencia y token, y guarda el CDR', async () => {
      useHttp(); calls.length = 0; respond = ok({ ticket: 'T-9', hash: 'h9' });
      const { sale } = await sell();
      const d = await doc(sale.saleId);
      expect(await sendDocument(await ctx(), d.id)).toMatchObject({ status: 'ACCEPTED', sent: true });
      expect(calls).toHaveLength(1);
      expect(calls[0].auth).toBe('Bearer token-de-prueba');
      expect(calls[0].key).toBe(`${b.tenantId}:${d.series}-${d.number}`);
      expect(calls[0].body).toMatchObject({ type: '03', series: d.series, number: d.number, issuer: { ruc: '20100070970' }, totals: { total: 50 } });
      expect(await doc(sale.saleId)).toMatchObject({ simulated: false, providerMode: 'http', ticket: 'T-9', hash: 'h9', cdrMessage: 'Aceptada' });
    });

    it('un fallo del proveedor deja el comprobante en ERROR y el reintento conserva número y clave', async () => {
      useHttp(); calls.length = 0;
      respond = (res) => { res.writeHead(503); res.end('caído'); };
      const { sale } = await sell();
      const d = await doc(sale.saleId);
      const fail = await sendDocument(await ctx(), d.id);
      expect(fail).toMatchObject({ status: 'ERROR', sent: false });
      const errored = await doc(sale.saleId);
      expect(errored).toMatchObject({ status: 'ERROR', attempts: 1, series: d.series, number: d.number });
      expect(errored.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
      // Aún no toca reintentar: el despacho automático lo omite; el manual sí lo envía.
      expect((await dispatchPending(await ctx())).results.some((r) => r.id === d.id)).toBe(false);
      respond = ok({ observations: ['4252 - El comprobante fue enviado fuera del plazo'] });
      expect(await sendDocument(await ctx(), d.id)).toMatchObject({ status: 'ACCEPTED_OBS', sent: true });
      const key = `${b.tenantId}:${d.series}-${d.number}`;
      expect(calls.filter((c) => c.key === key)).toHaveLength(2); // dos intentos, siempre con la misma clave y número
      expect(await doc(sale.saleId)).toMatchObject({ attempts: 2, number: d.number, nextAttemptAt: null });
      expect((await doc(sale.saleId)).observations).toEqual(['4252 - El comprobante fue enviado fuera del plazo']);
    });

    it('el despacho automático reintenta lo vencido; credenciales o respuestas inválidas no se dan por aceptadas', async () => {
      useHttp();
      respond = (res) => { res.writeHead(401); res.end('{}'); };
      const { sale } = await sell();
      const d = await doc(sale.saleId);
      expect(await sendDocument(await ctx(), d.id)).toMatchObject({ status: 'ERROR', detail: expect.stringContaining('credenciales') });
      respond = (res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('no es json'); };
      await withTenant(b.tenantId, (tx) => tx.electronicDocument.update({ where: { id: d.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } }));
      expect(await sendDocument(await ctx(), d.id)).toMatchObject({ status: 'ERROR', detail: expect.stringContaining('no válida') });
      respond = ok();
      await withTenant(b.tenantId, (tx) => tx.electronicDocument.update({ where: { id: d.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } }));
      const batch = await dispatchPending(await ctx());
      expect(batch.results.find((r) => r.id === d.id)).toMatchObject({ status: 'ACCEPTED', sent: true });
    });

    it('un rechazo es definitivo: no se reenvía y avisa al supervisor', async () => {
      useHttp(); calls.length = 0;
      respond = (res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ accepted: false, cdrCode: '2335', cdrMessage: 'El documento electrónico ingresado ha sido alterado' })); };
      const { sale } = await sell();
      const d = await doc(sale.saleId);
      expect(await sendDocument(await ctx(), d.id)).toMatchObject({ status: 'REJECTED', sent: true });
      expect(await sendDocument(await ctx(), d.id)).toMatchObject({ status: 'REJECTED', sent: false });
      expect(calls).toHaveLength(1);
      expect(await withTenant(b.tenantId, (tx) => tx.supervisorNotice.count({ where: { tenantId: b.tenantId, type: 'FISCAL_REJECTED' } }))).toBe(1);
      expect(await withTenant(b.tenantId, (tx) => tx.sale.findFirstOrThrow({ where: { id: sale.saleId } }))).toMatchObject({ status: 'COMPLETED' });
    });

    it('envíos simultáneos del mismo comprobante llaman al proveedor una sola vez', async () => {
      useHttp(); calls.length = 0;
      respond = (res) => setTimeout(() => ok()(res), 250);
      const { sale } = await sell();
      const d = await doc(sale.saleId);
      const results = await Promise.allSettled([sendDocument(await ctx(), d.id), sendDocument(await ctx(), d.id)]);
      expect(calls).toHaveLength(1);
      expect(results.filter((r) => r.status === 'fulfilled' && (r.value as { sent: boolean }).sent)).toHaveLength(1);
      expect((await doc(sale.saleId)).status).toBe('ACCEPTED');
    });
  });

  it('solo quien administra la configuración envía, y cada negocio ve solo sus comprobantes', async () => {
    env({ SUNAT_MODE: 'simulation' });
    const { sale } = await sell();
    const d = await doc(sale.saleId);
    const seller = (await makeUser(b.admin, 'SELLER', [b.main])).ctx!;
    await expect(sendDocument(seller, d.id)).rejects.toMatchObject({ status: 403 });
    await expect(listDocuments(seller)).rejects.toMatchObject({ status: 403 });
    const other = await makeBusiness({ sunat: true });
    await expect(sendDocument(other.admin, d.id)).rejects.toMatchObject({ status: 404 });
    expect(await listDocuments(other.admin)).toEqual([]);
    expect((await listDocuments(await ctx())).some((x) => x.id === d.id)).toBe(true);
  });

  it('sin la función fiscal no hay envío ni listado (403 FEATURE_DISABLED)', async () => {
    const off = await makeBusiness();
    await expect(listDocuments(off.admin)).rejects.toMatchObject({ code: 'FEATURE_DISABLED' });
    expect(parseFeatures({}).sunat).toBe(false);
  });
});

describe('módulo Importaciones / Aduanas: órdenes y costo puesto en almacén', () => {
  const expenses = { freight: 300, insurance: 60, duties: 240, otherCosts: 100 };
  it('prorratea los gastos por valor FOB y la suma cuadra al céntimo', () => {
    const lines = allocateLandedCost([
      { variantId: 'a', quantity: 100, unitFob: 2 }, { variantId: 'b', quantity: 50, unitFob: 4 }, { variantId: 'c', quantity: 10, unitFob: 10 },
    ], 3.75, expenses);
    expect(lines.map((l) => l.fobPen)).toEqual([750, 750, 375]);
    expect(lines.reduce((s, l) => s + l.expenseShare, 0)).toBeCloseTo(totalExpenses(expenses), 2);
    expect(lines[0].expenseShare).toBeCloseTo(280, 2); // 700 × 750 / 1875
    expect(lines[0].landedUnit).toBeCloseTo((750 + 280) / 100, 3);
    // Sin valor FOB, se reparte en partes iguales.
    expect(allocateLandedCost([{ variantId: 'a', quantity: 1, unitFob: 0 }, { variantId: 'b', quantity: 1, unitFob: 0 }], 1, { freight: 10, insurance: 0, duties: 0, otherCosts: 0 }).map((l) => l.expenseShare)).toEqual([5, 5]);
  });

  it('el embarque solo avanza hacia delante y «recibido» no es manual', () => {
    expect(canMoveTo('ORDERED', 'IN_TRANSIT')).toBe(true);
    expect(canMoveTo('ORDERED', 'NATIONALIZED')).toBe(false);
    expect(canMoveTo('ARRIVED', 'IN_TRANSIT')).toBe(false);
    expect(canMoveTo('NATIONALIZED', 'RECEIVED')).toBe(false);
    expect(canMoveTo('RECEIVED', 'CANCELLED')).toBe(false);
    expect(isValidDua('118-2026-10-123456')).toBe(true);
    expect(isValidDua('12')).toBe(false);
    expect(isValidDua('DUA 1')).toBe(false);
  });

  describe('en el servidor', () => {
    let a: Business, v1: string, v2: string, expiring: string;
    const modules = (on: boolean) => updateFeatures(a.root, a.tenantId, { ...parseFeatures({}), modules: { ...parseFeatures({}).modules, imports: on } });
    const admin = async () => (await authenticate(a.adminAuth.token)).ctx!;
    const get = async (path: string, token: string) => {
      const res = await dispatch(routes, new NextRequest(`http://localhost/api/${path}`, { headers: { cookie: `sid=${token}` } }), path.split('/'));
      return { status: res.status, body: res.status >= 400 ? ((await res.json()) as { code: string }) : null };
    };
    const order = (over: object = {}) => ({
      branchId: a.main, supplierName: 'Shenzhen Foods Co.', supplierCountry: 'China', supplierDoc: 'INV-2026-001', dua: null, currency: 'USD' as const, exchangeRate: 3.75,
      ...expenses, etaDate: addDays(todayISO(), 20), notes: '', items: [{ variantId: v1, quantity: 100, unitFob: 2 }, { variantId: v2, quantity: 50, unitFob: 4 }], ...over,
    });
    const advance = async (id: string, steps: ImportStatus[]) => { for (const s of steps) await moveOrder(await admin(), id, s); };
    beforeAll(async () => {
      a = await makeBusiness();
      v1 = await makeProduct(a, { stock: 0, price: 9 });
      v2 = await makeProduct(a, { stock: 0, price: 20 });
      expiring = await makeProduct(a, { categoryId: a.food, tracksExpiry: true, stock: 0 });
    });
    afterAll(disconnect);

    it('apagado por defecto: 403 FEATURE_DISABLED en el servidor y página oculta', async () => {
      for (const path of ['imports/orders', 'imports/status']) expect(await get(path, a.adminAuth.token)).toMatchObject({ status: 403, body: { code: 'FEATURE_DISABLED' } });
      await expect(saveOrder(await admin(), order())).rejects.toMatchObject({ code: 'FEATURE_DISABLED' });
      expect(pageEnabled('/app/importaciones', (await admin()).features)).toBe(false);
    });

    it('flujo completo: crear, avanzar, nacionalizar con DUA y recibir con costo prorrateado', async () => {
      await modules(true);
      const created = await saveOrder(await admin(), order());
      expect(created).toMatchObject({ reference: 'IMP-000001', status: 'ORDERED', dua: null });
      await expect(moveOrder(await admin(), created.id, 'NATIONALIZED')).rejects.toMatchObject({ status: 409 });
      await advance(created.id, ['IN_TRANSIT', 'ARRIVED']);
      await expect(moveOrder(await admin(), created.id, 'NATIONALIZED')).rejects.toThrow(/DAM\/DUA/);
      await expect(saveOrder(await admin(), order({ id: created.id, dua: 'X' }))).rejects.toThrow(/DAM\/DUA/);
      await saveOrder(await admin(), order({ id: created.id, dua: '118-2026-10-123456' }));
      await advance(created.id, ['NATIONALIZED']);
      const recv = { orderId: created.id, branchId: a.main, lots: [] };
      // Receta: FOB 2×100×3.75 = 750 y 4×50×3.75 = 750; gastos 700 → 350 + 350.
      const r = await must(await admin(), randomUUID(), 'import.receive', recv);
      expect(r.result).toMatchObject({ reference: 'IMP-000001' });
      expect(await stockOf(a.tenantId, a.main, v1)).toBe(100);
      expect(await stockOf(a.tenantId, a.main, v2)).toBe(50);
      const variants = await withTenant(a.tenantId, (tx) => tx.variant.findMany({ where: { id: { in: [v1, v2] } } }));
      expect(Number(variants.find((x) => x.id === v1)!.cost)).toBe(11); // (750 + 350) / 100
      expect(Number(variants.find((x) => x.id === v2)!.cost)).toBe(22); // (750 + 350) / 50
      expect(await withTenant(a.tenantId, (tx) => tx.importOrder.findFirstOrThrow({ where: { id: created.id } }))).toMatchObject({ status: 'RECEIVED' });
      const items = await withTenant(a.tenantId, (tx) => tx.importOrderItem.findMany({ where: { orderId: created.id } }));
      expect(items.map((i) => Number(i.landedUnitCost)).sort()).toEqual([11, 22]);
      const mov = await withTenant(a.tenantId, (tx) => tx.stockMovement.findFirst({ where: { variantId: v1, type: 'PURCHASE' } }));
      expect(mov?.reason).toBe('Importación IMP-000001');
      // Recibir de nuevo se rechaza sin cambiar el stock; la misma operación repetida es idempotente.
      const again = await run(await admin(), randomUUID(), 'import.receive', recv);
      expect(again.status).toBe('REJECTED');
      expect(await stockOf(a.tenantId, a.main, v1)).toBe(100);
      await expect(saveOrder(await admin(), order({ id: created.id }))).rejects.toMatchObject({ status: 409 });
    });

    it('no se recibe antes de nacionalizar; un producto con vencimiento exige su fecha y nada queda a medias', async () => {
      const o = await saveOrder(await admin(), order({ dua: '118-2026-10-000777', items: [{ variantId: expiring, quantity: 10, unitFob: 1 }] }));
      expect((await run(await admin(), randomUUID(), 'import.receive', { orderId: o.id, branchId: a.main })).status).toBe('REJECTED');
      await advance(o.id, ['IN_TRANSIT', 'ARRIVED', 'NATIONALIZED']);
      const noDate = await run(await admin(), randomUUID(), 'import.receive', { orderId: o.id, branchId: a.main });
      expect(noDate).toMatchObject({ status: 'REJECTED', error: expect.stringContaining('vencimiento') });
      expect(await stockOf(a.tenantId, a.main, expiring)).toBe(0);
      expect(await withTenant(a.tenantId, (tx) => tx.importOrder.findFirstOrThrow({ where: { id: o.id } }))).toMatchObject({ status: 'NATIONALIZED' });
      await must(await admin(), randomUUID(), 'import.receive', { orderId: o.id, branchId: a.main, lots: [{ variantId: expiring, lotCode: 'LT-1', expiresAt: addDays(todayISO(), 200) }] });
      expect(await stockOf(a.tenantId, a.main, expiring)).toBe(10);
    });

    it('una orden cancelada no se recibe y no se puede reabrir', async () => {
      const o = await saveOrder(await admin(), order());
      await moveOrder(await admin(), o.id, 'CANCELLED');
      await expect(moveOrder(await admin(), o.id, 'IN_TRANSIT')).rejects.toMatchObject({ status: 409 });
      expect((await run(await admin(), randomUUID(), 'import.receive', { orderId: o.id, branchId: a.main })).status).toBe('REJECTED');
    });

    it('reponedor, almacén, caja y supervisor no ven costos de importación ni DUA; otros negocios tampoco', async () => {
      for (const role of ['RESTOCKER', 'WAREHOUSE', 'CASHIER', 'SUPERVISOR'] as const) {
        const u = await makeUser(a.admin, role, [a.main, a.second]);
        expect(await get('imports/orders', u.token), role).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
        await expect(listOrders(u.ctx!)).rejects.toMatchObject({ status: 403 });
        const op = await run(u.ctx!, randomUUID(), 'import.receive', { orderId: randomUUID(), branchId: a.main });
        expect(op.status, role).not.toBe('APPLIED');
      }
      const restocker = (await makeUser(a.admin, 'RESTOCKER', [a.main])).ctx!;
      const snap = JSON.stringify(await buildSnapshot(restocker, a.main, randomUUID()));
      expect(snap).not.toMatch(/118-2026-10-123456|Shenzhen|IMP-0000|unitFob|landedUnitCost|duties|freight/);
      const mine = await listOrders(await admin());
      expect(mine.length).toBeGreaterThan(0);
      const other = await makeBusiness();
      await updateFeatures(other.root, other.tenantId, { ...parseFeatures({}), modules: { ...parseFeatures({}).modules, imports: true } });
      const otherAdmin = (await authenticate(other.adminAuth.token)).ctx!;
      expect(await listOrders(otherAdmin)).toEqual([]);
      await expect(moveOrder(otherAdmin, mine[0].id, 'CANCELLED')).rejects.toMatchObject({ status: 404 });
    });

    it('al apagar el módulo, el servidor vuelve a rechazarlo', async () => {
      await modules(false);
      expect(await get('imports/orders', a.adminAuth.token)).toMatchObject({ status: 403, body: { code: 'FEATURE_DISABLED' } });
      expect((await run(await admin(), randomUUID(), 'import.receive', { orderId: randomUUID(), branchId: a.main })).error).toMatch(/módulo/i);
    });
  });
});
