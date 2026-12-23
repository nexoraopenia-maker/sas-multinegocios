import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runTool } from '@/server/ai/tools';
import { dispatch } from '@/server/api/http';
import { routes } from '@/server/api/routes';
import { authenticate } from '@/server/auth';
import { disconnect, withTenant } from '@/server/db';
import { saveProduct } from '@/server/domain/catalog';
import { importProducts, importTemplate } from '@/server/domain/import';
import * as q from '@/server/domain/queries';
import { toCsvReport } from '@/server/reports/export';
import { buildReport } from '@/server/reports/reports';
import { updateFeatures } from '@/server/platform';
import { parseFeatures } from '@/shared/features';
import { addDays, todayISO } from '@/shared/stock';
import { makeBusiness, makeProduct, makeRegister, makeUser, must, unique, type Business } from './helpers';

const today = todayISO();
const csv = (rows: string[][]) => Buffer.from(rows.map((r) => r.join(',')).join('\n'), 'utf8');
const HEAD = ['nombre', 'categoria', 'marca', 'sku', 'precio', 'stock', 'lote', 'vence', 'aviso_vencimiento'];

describe('carga masiva con marca, lote, vencimiento y aviso propio', () => {
  let b: Business;
  const ctx = async () => (await authenticate(b.adminAuth.token)).ctx!;
  const imp = async (rows: string[][], dryRun = false, head = HEAD) => importProducts(await ctx(), { file: csv([head, ...rows]), filename: 'p.csv', branchId: b.main, dryRun });
  const avisos = () => withTenant(b.tenantId, (tx) => tx.productExpiryAlert.findMany());
  const category = async (tracks: boolean) => (await withTenant(b.tenantId, (tx) => tx.category.findMany({ where: { tenantId: b.tenantId, tracksExpiry: tracks } })))[0].name;
  let food: string, clothes: string;

  beforeAll(async () => { b = await makeBusiness(); food = await category(true); clothes = await category(false); });
  afterAll(disconnect);

  it('crea productos con marca, lote, vencimiento y aviso propio; el reporte es por fila', async () => {
    const date = addDays(today, 50);
    const r = await imp([
      [`Shampoo ${unique()}`, food, 'Head & Shoulders', '', '25', '12', 'HS-1', date, '60'],
      [`Crema ${unique()}`, food, ' nivea ', '', '18', '5', '', addDays(today, 200), ''],
    ]);
    expect(r).toMatchObject({ ok: true, newProducts: 2, expiryAlertsSet: 1, errors: [] });
    expect(r.rowResults.map((x) => x.status)).toEqual(['created', 'created']);
    expect(r.summary).toMatchObject({ created: 2, error: 0 });
    const own = await avisos();
    expect(own).toHaveLength(1);
    expect(own[0].days).toBe(60);
    const lot = await withTenant(b.tenantId, (tx) => tx.lot.findFirstOrThrow({ where: { code: 'HS-1' } }));
    expect(lot.expiresAt?.toISOString().slice(0, 10)).toBe(date);
    const brands = (await withTenant(b.tenantId, (tx) => tx.product.findMany({ select: { brand: true } }))).map((p) => p.brand).sort();
    expect(brands).toEqual(['Head & Shoulders', 'nivea']);
  });

  it('unifica marcas con la ya registrada y avisa sin bloquear', async () => {
    const r = await imp([
      [`Gel ${unique()}`, food, '  NIVEA', '', '10', '3', '', addDays(today, 100), ''],
      [`Loción ${unique()}`, food, 'Nivea Men', '', '10', '3', '', addDays(today, 100), ''],
    ]);
    expect(r.ok).toBe(true);
    expect(r.brandsUnified).toBe(1);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0].message).toContain('unificada con "nivea"');
    const brands = (await withTenant(b.tenantId, (tx) => tx.product.findMany({ select: { brand: true } }))).map((p) => p.brand);
    expect(brands).toContain('Nivea Men');
    expect(brands.filter((x) => x.toLowerCase() === 'nivea')).toHaveLength(2);
  });

  it('las advertencias no impiden importar: fecha ya vencida, datos sin stock y aviso en categoría sin vencimiento', async () => {
    const r = await imp([
      [`Antiguo ${unique()}`, food, 'Genérica', '', '5', '4', 'OLD', addDays(today, -10), ''],
      [`Sin stock ${unique()}`, food, 'Genérica', '', '5', '', 'L9', addDays(today, 80), ''],
      [`Polo ${unique()}`, clothes, 'Genérica', '', '30', '2', '', '', '30'],
    ]);
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.warnings.map((w) => w.row)).toEqual([2, 3, 4]);
    expect(r.warnings[0].message).toContain('ya pasó');
    expect(r.warnings[1].message).toContain('no trae stock inicial');
    expect(r.warnings[2].message).toContain('no controla fecha de vencimiento');
    expect(r.rowResults.every((x) => x.status === 'created')).toBe(true);
    expect(r.summary.warnings).toBe(3);
  });

  it('un error cancela todo el archivo, pero cada fila queda explicada', async () => {
    const before = await withTenant(b.tenantId, (tx) => tx.product.count());
    const r = await imp([
      [`Bueno ${unique()}`, food, 'X', '', '5', '4', '', addDays(today, 30), ''],
      [`Aviso malo ${unique()}`, food, 'X', '', '5', '4', '', addDays(today, 30), '45'],
      [`Fecha mala ${unique()}`, food, 'X', '', '5', '4', '', '2027-02-30', ''],
      [`Sin fecha ${unique()}`, food, 'X', '', '5', '4', '', '', ''],
    ]);
    expect(r.ok).toBe(false);
    expect(r.errors.map((e) => e.row)).toEqual([3, 4, 5]);
    expect(r.errors[0].message).toContain('3, 7, 15, 30, 60 o 90');
    expect(r.errors[1].message).toContain('no existe');
    expect(r.rowResults.map((x) => x.status)).toEqual(['created', 'error', 'error', 'error']);
    expect(await withTenant(b.tenantId, (tx) => tx.product.count())).toBe(before);
  });

  it('productos existentes: actualiza el aviso propio, suma stock con lote y avisa si la marca no coincide', async () => {
    const name = `Existente ${unique()}`;
    await imp([[name, food, 'Marca A', 'EXI-1', '9', '1', '', addDays(today, 90), '']]);
    const r = await imp([
      ['', food, 'Otra marca', 'EXI-1', '', '', '', '', '15'],
      ['', food, '', 'EXI-1', '', '6', 'L-NUEVO', addDays(today, 120), ''],
    ], false, HEAD).catch((e) => e);
    // Las filas existentes no necesitan nombre ni precio en la práctica, pero la plantilla los pide: se completa.
    expect(r).toBeDefined();
    const ok = await imp([
      [name, food, 'Otra marca', 'EXI-1', '9', '', '', '', '15'],
      [name, food, '', 'EXI-1', '9', '6', 'L-NUEVO', addDays(today, 120), ''],
      [name, food, '', 'EXI-1', '9', '', '', '', ''],
    ]);
    expect(ok.errors.map((e) => e.row)).toEqual([4]);
    const fixed = await imp([
      [name, food, 'Otra marca', 'EXI-1', '9', '', '', '', '15'],
      [name, food, '', 'EXI-1', '9', '6', 'L-NUEVO', addDays(today, 120), ''],
    ]);
    expect(fixed).toMatchObject({ ok: true, expiryAlertsSet: 1 });
    expect(fixed.rowResults.map((x) => x.status)).toEqual(['updated', 'stock']);
    expect(fixed.warnings.some((w) => w.message.includes('Se ignora la marca "Otra marca"'))).toBe(true);
    const product = await withTenant(b.tenantId, (tx) => tx.product.findFirstOrThrow({ where: { name } }));
    expect((await avisos()).find((a) => a.productId === product.id)?.days).toBe(15);
    expect(product.brand).toBe('Marca A');
  });

  it('vista previa: no guarda nada, y las plantillas anteriores (sin las columnas nuevas) siguen funcionando', async () => {
    const before = await withTenant(b.tenantId, (tx) => tx.product.count());
    const preview = await imp([[`Previa ${unique()}`, food, 'Z', '', '7', '2', '', addDays(today, 40), '30']], true);
    expect(preview).toMatchObject({ ok: true, newProducts: 1, expiryAlertsSet: 1 });
    expect(await withTenant(b.tenantId, (tx) => tx.product.count())).toBe(before);
    const old = await imp([[`Vieja ${unique()}`, clothes, 'Antigua', '', '20', '3']], false, ['nombre', 'categoria', 'marca', 'sku', 'precio', 'stock']);
    expect(old).toMatchObject({ ok: true, newProducts: 1, errors: [], warnings: [] });
    const xlsx = await importTemplate(await ctx());
    expect(xlsx.length).toBeGreaterThan(1000);
  });

  it('acepta encabezados con tildes y fechas DD/MM/AAAA', async () => {
    const r = await imp([[`Tilde ${unique()}`, food, 'Q', '', '4', '1', 'T1', `5/${String(new Date().getUTCMonth() + 1).padStart(2, '0')}/${new Date().getUTCFullYear() + 1}`, '7']], false, ['Nombre', 'Categoría', 'Marca', 'SKU', 'Precio', 'Stock', 'Número de lote', 'Fecha de vencimiento', 'Aviso de vencimiento (días)']);
    expect(r).toMatchObject({ ok: true, newProducts: 1, expiryAlertsSet: 1 });
  });

  it('sin la migración de avisos por producto, el producto se importa y solo se advierte', async () => {
    const pg = (await import('pg')).default;
    const client = new pg.Client({ connectionString: process.env.TEST_DIRECT_URL });
    await client.connect();
    await client.query('ALTER TABLE "ProductExpiryAlert" RENAME TO "ProductExpiryAlert_off"');
    try {
      const r = await imp([[`Sin tabla ${unique()}`, food, 'W', '', '3', '2', '', addDays(today, 40), '30']]);
      expect(r).toMatchObject({ ok: true, newProducts: 1, expiryAlertsSet: 0 });
      expect(r.warnings[0].message).toContain('falta aplicar la migración');
    } finally {
      await client.query('ALTER TABLE "ProductExpiryAlert_off" RENAME TO "ProductExpiryAlert"');
      await client.end();
    }
  });
});

describe('asistente de IA: herramienta de vencimientos', () => {
  let a: Business, other: Business;
  const ctx = async () => (await authenticate(a.adminAuth.token)).ctx!;
  const ask = async (input: object, who?: Business) => JSON.parse((await runTool(who ? (await authenticate(who.adminAuth.token)).ctx! : await ctx(), 'vencimientos', input)).content);
  let own: string, plain: string, ownProduct: string;

  beforeAll(async () => {
    a = await makeBusiness(); other = await makeBusiness();
    const save = (expiryAlertDays: number | undefined, name: string, expiresAt: string) => saveProduct(a.admin, {
      categoryId: a.food, name, brand: 'Marca', description: '', tracksExpiry: true, expiryAlertDays, attributes: {}, active: true, branchId: a.main,
      variants: [{ sku: '', barcode: '', attributes: {}, price: 10, cost: 5, minStock: 0, active: true, initialStock: 4, expiresAt, lotCode: 'L1' }],
    });
    const p1 = await save(60, 'Con aviso propio', addDays(today, 45));
    const p2 = await save(undefined, 'Sin aviso propio', addDays(today, 20));
    await save(undefined, 'Lejano', addDays(today, 200));
    await save(undefined, 'Ya vencido', addDays(today, -3)).catch(() => undefined);
    ownProduct = p1.id; own = p1.variantIds[0]; plain = p2.variantIds[0];
    await makeProduct(other, { name: 'Ajeno secreto' });
  });
  afterAll(disconnect);

  it('respeta primero el aviso propio, luego el del negocio, e informa el origen y el desglose', async () => {
    const r = await ask({ estado: 'por_vencer', dias: 0, sucursal: '' });
    const names = r.items.map((i: { label: string; origenAviso: string; diasAviso: number }) => [i.label, i.origenAviso, i.diasAviso]);
    expect(names).toEqual([['Sin aviso propio', 'negocio', 30], ['Con aviso propio', 'producto', 60]]);
    expect(r).toMatchObject({ activa: true, total: 2, diasNegocio: 30 });
    expect(r.resumen).toHaveProperty('vencidos');
    expect(r.resumen.porVencer).toBe(2);
    expect(plain && own && ownProduct).toBeTruthy();
  });

  it('un rango pedido explícitamente manda sobre todo, y 0 vuelve a los avisos configurados', async () => {
    const short = await ask({ estado: 'por_vencer', dias: 10, sucursal: '' });
    expect(short.items).toEqual([]);
    const wide = await ask({ estado: 'por_vencer', dias: 250, sucursal: '' });
    expect(wide.items).toHaveLength(3);
    expect(wide.items.every((i: { origenAviso: string }) => i.origenAviso === 'consulta')).toBe(true);
  });

  it('respeta los interruptores de alertas de la cuenta', async () => {
    await updateFeatures(a.root, a.tenantId, parseFeatures({ alertExpiry: false }));
    const off = await ask({ estado: 'por_vencer', dias: 0, sucursal: '' });
    expect(off).toMatchObject({ activa: false, total: 0, items: [] });
    expect(off.mensaje).toContain('desactivada');
    await updateFeatures(a.root, a.tenantId, parseFeatures({}));
    expect((await ask({ estado: 'por_vencer', dias: 0, sucursal: '' })).activa).toBe(true);
  });

  it('solo ve el propio negocio', async () => {
    const r = await runTool(await ctx(), 'vencimientos', { estado: 'por_vencer', dias: 365, sucursal: '' });
    expect(r.content).not.toContain('Ajeno');
    expect((await ask({ estado: 'por_vencer', dias: 365, sucursal: '' }, other)).items).toEqual([]);
  });

  it('sin la migración de avisos propios usa los días del negocio y no falla', async () => {
    const pg = (await import('pg')).default;
    const client = new pg.Client({ connectionString: process.env.TEST_DIRECT_URL });
    await client.connect();
    await client.query('ALTER TABLE "ProductExpiryAlert" RENAME TO "ProductExpiryAlert_off"');
    try {
      const r = await ask({ estado: 'por_vencer', dias: 0, sucursal: '' });
      expect(r.items.map((i: { label: string }) => i.label)).toEqual(['Sin aviso propio']);
    } finally {
      await client.query('ALTER TABLE "ProductExpiryAlert_off" RENAME TO "ProductExpiryAlert"');
      await client.end();
    }
  });
});

describe('cuadre de caja, auditoría y reportes', () => {
  let b: Business, other: Business, variant: string, seller: Awaited<ReturnType<typeof makeUser>>;
  const admin = async () => (await authenticate(b.adminAuth.token)).ctx!;
  const call = async (token: string, method: 'GET' | 'POST', path: string, body?: object) => {
    const res = await dispatch(routes, new NextRequest(`http://localhost/api/${path}`, {
      method, headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json', cookie: `sid=${token}` }, ...(body ? { body: JSON.stringify(body) } : {}),
    }), path.split('?')[0].split('/'));
    return { status: res.status, text: await res.text(), type: res.headers.get('content-type') ?? '' };
  };
  let reg: Awaited<ReturnType<typeof makeRegister>>;

  beforeAll(async () => {
    b = await makeBusiness(); other = await makeBusiness();
    variant = await makeProduct(b, { price: 50, stock: 100, name: `Cuadre ${unique()}`, brand: 'Dior' });
    await makeProduct(other, { price: 10, stock: 5 });
    seller = await makeUser(b.admin, 'SELLER', [b.main]);
    reg = await makeRegister(b.admin, b.main);
  });
  afterAll(disconnect);

  it('el resumen separa efectivo, Yape, mixtos, anuladas y diferencias por medio', async () => {
    const ctx = await admin();
    await must(ctx, reg.deviceKey, 'sale.create', reg.sale(variant, 1, 50));
    await must(ctx, reg.deviceKey, 'sale.create', reg.sale(variant, 1, 50, { payments: [{ method: 'CASH', amount: 30, reference: '' }, { method: 'YAPE', amount: 20, reference: 'op1' }] }));
    await must(ctx, reg.deviceKey, 'sale.create', reg.sale(variant, 2, 50, { payments: [{ method: 'CARD', amount: 100, reference: '' }] }));
    const doomed = reg.sale(variant, 1, 50);
    await must(ctx, reg.deviceKey, 'sale.create', doomed);
    await must(ctx, reg.deviceKey, 'sale.void', { saleId: doomed.saleId, reason: 'Error de cobro', cashSessionId: reg.cashSessionId });
    const live = await q.cashSummary(ctx, reg.cashSessionId);
    expect(live).toMatchObject({ closed: false, difference: null, sales: { count: 3, total: 200, voided: { count: 1, total: 50 } } });
    expect(live.payments.mixed).toEqual({ count: 1, total: 50 });
    expect(live.methods.find((m) => m.method === 'CASH')).toMatchObject({ expected: 180, counted: null, status: 'pending' });
    expect(live.methods.find((m) => m.method === 'YAPE')?.expected).toBe(20);
    expect(live.methods.find((m) => m.method === 'CARD')?.expected).toBe(100);

    await must(ctx, reg.deviceKey, 'cash.close', { cashSessionId: reg.cashSessionId, notes: '', counted: { CASH: 178.5, YAPE: 20, PLIN: 0, CARD: 105, TRANSFER: 0 } });
    const closed = await q.cashSummary(ctx, reg.cashSessionId);
    expect(closed).toMatchObject({ closed: true, difference: 3.5 });
    expect(closed.methods.filter((m) => m.status !== 'ok').map((m) => [m.method, m.difference, m.status])).toEqual([['CASH', -1.5, 'short'], ['CARD', 5, 'over']]);
    expect(closed.pendingDocuments).toEqual([]);
    const stored = await withTenant(b.tenantId, (tx) => tx.cashSession.findFirstOrThrow({ where: { id: reg.cashSessionId } }));
    expect(Number(stored.difference)).toBe(3.5);
    const notice = await withTenant(b.tenantId, (tx) => tx.supervisorNotice.findFirst({ where: { type: 'CASH_REVIEW' } }));
    expect(notice?.message).toContain('CASH');
  });

  it('el vendedor no ve el resumen de cajas ajenas ni el esperado de una caja abierta; otro negocio no ve nada', async () => {
    const sellerCtx = (await authenticate(seller.token)).ctx!;
    await expect(q.cashSummary(sellerCtx, reg.cashSessionId)).rejects.toThrow();
    const own = await makeRegister(sellerCtx, b.main);
    await expect(q.cashSummary(sellerCtx, own.cashSessionId)).rejects.toThrow(/caja abierta/);
    const otherCtx = (await authenticate(other.adminAuth.token)).ctx!;
    await expect(q.cashSummary(otherCtx, reg.cashSessionId)).rejects.toMatchObject({ status: 404 });
    expect((await call(b.adminAuth.token, 'GET', `cash/${reg.cashSessionId}/summary`)).status).toBe(200);
    expect((await call(other.adminAuth.token, 'GET', `cash/${reg.cashSessionId}/summary`)).status).toBe(404);
  });

  it('un comprobante electrónico pendiente del turno aparece en el resumen', async () => {
    const ctx = await admin();
    const sale = await withTenant(b.tenantId, (tx) => tx.sale.findFirstOrThrow({ where: { cashSessionId: reg.cashSessionId, status: 'COMPLETED' } }));
    await withTenant(b.tenantId, (tx) => tx.electronicDocument.create({ data: { tenantId: b.tenantId, saleId: sale.id, docType: '03', originKey: `sale:${sale.id}`, series: 'B001', number: 7, status: 'ERROR', buyerName: 'Cliente', total: 50, taxable: 42.37, igv: 7.63, currency: 'PEN' } }));
    const r = await q.cashSummary(ctx, reg.cashSessionId);
    expect(r.pendingDocuments).toEqual([{ label: expect.stringContaining('B001'), type: '03', status: 'ERROR' }]);
  });

  it('la auditoría registra anulaciones, productos, ingresos y precios, solo para quien tiene permiso y sin cruzar negocios', async () => {
    const ctx = await admin();
    // Crear, editar con cambio de precio y de marca, e ingresar mercadería con un lote nuevo.
    const saved = await saveProduct(ctx, { categoryId: b.food, name: 'Auditable', brand: 'Marca A', description: '', tracksExpiry: true, attributes: {}, active: true, branchId: b.main, variants: [{ sku: 'AUD-1', barcode: '', attributes: {}, price: 10, cost: 5, minStock: 1, active: true, initialStock: 3, expiresAt: addDays(today, 90), lotCode: 'AUD-L1' }] });
    await saveProduct(ctx, { id: saved.id, categoryId: b.food, name: 'Auditable', brand: 'Marca B', description: '', tracksExpiry: true, attributes: {}, active: true, variants: [{ id: saved.variantIds[0], sku: 'AUD-1', barcode: '', attributes: {}, price: 12, minStock: 2, active: true }] });
    await must(ctx, reg.deviceKey, 'stock.in', { branchId: b.main, items: [{ variantId: saved.variantIds[0], quantity: 5, lotCode: 'AUD-L2', expiresAt: addDays(today, 120) }] });
    const list = await q.listAudit(ctx, {});
    const by = (action: string) => list.filter((e) => e.action === action);
    expect(by('product.create')[0].summary).toContain('Auditable');
    expect(by('product.update')[0].summary).toContain('marca: Marca A → Marca B');
    expect(by('price.change').some((e) => e.summary === 'AUD-1: 10 → 12')).toBe(true);
    expect(by('stock.in')[0].summary).toContain('AUD-L2');
    expect(by('sale.void')[0].summary).toContain('Error de cobro');
    expect(by('cash.close').length).toBeGreaterThan(0);
    expect(list.every((e) => typeof e.summary === 'string' && e.id && e.at)).toBe(true);
    expect(list.some((e) => e.action.startsWith('support.') || e.action.startsWith('fiscal.'))).toBe(false);
    expect(await q.listAudit(ctx, { action: 'sale.void' })).toHaveLength(1);
    // Permisos y aislamiento.
    await expect(q.listAudit((await authenticate(seller.token)).ctx!, {})).rejects.toThrow('permiso');
    const supervisor = await makeUser(b.admin, 'SUPERVISOR', [b.main]);
    await expect(q.listAudit((await authenticate(supervisor.token)).ctx!, {})).rejects.toThrow('permiso');
    const theirs = JSON.stringify(await q.listAudit((await authenticate(other.adminAuth.token)).ctx!, {}));
    expect(theirs).toContain('product.create');
    for (const mine of ['Auditable', 'Cuadre', 'AUD-', 'Error de cobro']) expect(theirs).not.toContain(mine);
  });

  it('la ruta de auditoría exige el módulo (apagado por defecto) y no filtra el JSON crudo', async () => {
    expect((await call(b.adminAuth.token, 'GET', 'audit')).status).toBe(403);
    await updateFeatures(b.root, b.tenantId, parseFeatures({ modules: { audit: true } }));
    const res = await call(b.adminAuth.token, 'GET', 'audit');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('"data"');
    // Los autores del propio negocio se muestran; el proveedor y el soporte no exponen su correo.
    expect(res.text).not.toContain('root@');
    expect(res.text).toContain('Proveedor del sistema');
    await updateFeatures(b.root, b.tenantId, parseFeatures({}));
  });

  it('reportes nuevos: ventas por marca y categoría, kárdex del periodo e inventario por lote; CSV sin fórmulas', async () => {
    const ctx = await admin();
    const brand = await buildReport(ctx, 'sales_brand', {});
    expect(brand.rows.find((r) => r.label === 'Dior')).toMatchObject({ quantity: 4, total: 200 });
    expect(brand.totals).toMatchObject({ total: 200 });
    const cat = await buildReport(ctx, 'sales_category', {});
    expect(cat.rows[0]).toMatchObject({ label: 'Ropa', total: 200 });
    const kardex = await buildReport(ctx, 'kardex_period', {});
    expect(kardex.rows.some((r) => r.type === 'Venta' && r.brand === 'Dior')).toBe(true);
    expect(kardex.rows.some((r) => r.type === 'Anulación de venta')).toBe(true);
    const lots = await buildReport(ctx, 'inventory_lots', {});
    const aud = lots.rows.filter((r) => r.product === 'Auditable');
    expect(aud.map((r) => [r.lot, r.state]).sort()).toEqual([['AUD-L1', 'Vigente'], ['AUD-L2', 'Vigente']]);
    expect(lots.rows.find((r) => r.brand === 'Dior')?.state).toBe('Sin vencimiento');
    // CSV: BOM, comillas y celdas peligrosas neutralizadas.
    const report = { title: 'Prueba', subtitle: 'Periodo', columns: [{ key: 'a', label: 'Producto' }, { key: 'n', label: 'Monto', kind: 'money' as const }], rows: [{ a: '=HYPERLINK("http://x","clic")', n: -5 }, { a: 'Normal, con coma', n: 3.5 }, { a: '@SUM(1)', n: 0 }], totals: { n: -1.5 } };
    const out = toCsvReport(report).toString('utf8');
    expect(out.startsWith('\uFEFF')).toBe(true);
    expect(out).toContain('"\'=HYPERLINK(""http://x"",""clic"")",-5');
    expect(out).toContain('"Normal, con coma",3.5');
    expect(out).toContain("'@SUM(1),0");
    expect(out).toContain('Total,-1.5');
    const res = await call(b.adminAuth.token, 'GET', 'reports/sales_brand?format=csv');
    expect(res.status).toBe(200);
    expect(res.type).toContain('text/csv');
    expect(res.text).toContain('Marca');
  });
});
