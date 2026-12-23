import { describe, expect, it } from 'vitest';
import { auditActor, describeAudit, AUDIT_ACTIONS } from '@/shared/audit-view';
import { PENDING_FISCAL, reconcile, summarizePayments } from '@/shared/cash-summary';
import { BRAND_NONE, brandOptions, buildExpiryIndex, filterByCatalog, matchesFilter, NO_FILTER, rotationHint } from '@/shared/catalog-filters';
import { csvRow, safeCell, toCsv } from '@/shared/csv';
import { expiryQuery, type ExpiryQueryVariant } from '@/shared/expiry-query';
import { AVISO_DAYS, brandRegistry, normalizeBrand, normalizeHeader, parseAvisoDays, parseImportDate } from '@/shared/import-rules';
import { labelLot, lotLine } from '@/shared/labels';
import { onboardingDone, onboardingSteps } from '@/shared/onboarding';
import { planSummary } from '@/shared/plan';
import { suggestRestock } from '@/shared/restock-suggest';
import { parseFeatures } from '@/shared/features';
import { addDays } from '@/shared/stock';

const today = '2026-12-23';
const at = (days: number) => addDays(today, days);

describe('CSV y celdas seguras (CSV injection)', () => {
  it('neutraliza textos que parecen fórmula, con o sin espacios previos', () => {
    for (const bad of ['=SUMA(A1)', '+1+1', '-2+3', '@cmd', '\t=1', ' =HYPERLINK("x")', '\r=1']) expect(safeCell(bad), bad).toBe(`'${bad}`);
    for (const ok of ['Dior', 'Polo -M', '1=1', 'a+b', '']) expect(safeCell(ok), ok).toBe(ok);
  });
  it('los números (incluidos negativos) y vacíos no se tocan', () => {
    expect(safeCell(-5.5)).toBe(-5.5);
    expect(safeCell(0)).toBe(0);
    expect(safeCell(undefined)).toBe('');
    expect(safeCell(null)).toBe('');
    expect(safeCell(Number.NaN)).toBe('');
    expect(safeCell(true)).toBe('Sí');
  });
  it('escapa comas, comillas y saltos de línea, y antepone BOM', () => {
    expect(csvRow(['a,b', 'dice "hola"', 'l1\nl2', 3, '=1+1'])).toBe('"a,b","dice ""hola""","l1\nl2",3,\'=1+1');
    const csv = toCsv([['x', 'y'], ['1', '2']]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toBe('\uFEFFx,y\r\n1,2\r\n');
  });
});

describe('reglas de la carga masiva', () => {
  it('normaliza encabezados con tildes, mayúsculas y sinónimos; no toca attr:', () => {
    expect(normalizeHeader(' Categoría ')).toBe('categoria');
    expect(normalizeHeader('Fecha de vencimiento')).toBe('vence');
    expect(normalizeHeader('Aviso de vencimiento (días)')).toBe('aviso_vencimiento');
    expect(normalizeHeader('Número de Lote')).toBe('lote');
    expect(normalizeHeader('Código de barras')).toBe('codigo_barras');
    expect(normalizeHeader('attr:Talla_X')).toBe('attr:talla_x');
    expect(['nombre', 'precio', 'marca', 'stock_minimo', 'precio_mayor'].map(normalizeHeader)).toEqual(['nombre', 'precio', 'marca', 'stock_minimo', 'precio_mayor']);
  });
  it('valida fechas: formatos admitidos, calendario real y rango', () => {
    expect(parseImportDate('2027-03-05')).toEqual({ ok: true, value: '2027-03-05' });
    expect(parseImportDate('5/3/2027')).toEqual({ ok: true, value: '2027-03-05' });
    expect(parseImportDate('31-12-2027')).toEqual({ ok: true, value: '2027-12-31' });
    expect(parseImportDate('')).toEqual({ ok: true, value: null });
    for (const bad of ['2027-02-30', '31/04/2027', 'mañana', '2027/03/05', '1999-01-01', '2101-01-01']) expect(parseImportDate(bad).ok, bad).toBe(false);
  });
  it('días de aviso: solo 3, 7, 15, 30, 60, 90 o vacío (heredar)', () => {
    expect([...AVISO_DAYS]).toEqual([3, 7, 15, 30, 60, 90]);
    expect(parseAvisoDays('')).toEqual({ ok: true, value: null });
    expect(parseAvisoDays('30')).toEqual({ ok: true, value: 30 });
    expect(parseAvisoDays('15 días')).toEqual({ ok: true, value: 15 });
    for (const bad of ['0', '5', '100', '-7', '7.5', 'abc', '30d30']) expect(parseAvisoDays(bad).ok, bad).toBe(false);
  });
  it('unifica marcas que difieren solo en espacios, mayúsculas o tildes, sin fundir marcas distintas', () => {
    const registry = brandRegistry([{ brand: 'Dior' }, { brand: 'Dior' }, { brand: 'Lancôme' }]);
    expect(normalizeBrand('  dior ', registry)).toEqual({ brand: 'Dior', unified: true });
    expect(normalizeBrand('DIOR', registry)).toEqual({ brand: 'Dior', unified: true });
    expect(normalizeBrand('Lancome', registry)).toEqual({ brand: 'Lancôme', unified: true });
    expect(normalizeBrand('Dior', registry)).toEqual({ brand: 'Dior', unified: false });
    // Distintas: no se funden.
    expect(normalizeBrand('Diorella', registry)).toEqual({ brand: 'Diorella', unified: false });
    expect(normalizeBrand('Dior Homme', registry)).toEqual({ brand: 'Dior Homme', unified: false });
    // La primera grafía nueva del archivo queda como la marca de las siguientes.
    expect(normalizeBrand('Nivea  Men', registry)).toMatchObject({ brand: 'Nivea Men' });
    expect(normalizeBrand('nivea men', registry)).toEqual({ brand: 'Nivea Men', unified: true });
    expect(normalizeBrand('', registry)).toEqual({ brand: '', unified: false });
    expect(normalizeBrand('x'.repeat(81), registry)).toMatchObject({ error: expect.stringContaining('80') });
  });
});

describe('filtros del catálogo y rotación', () => {
  const products = [
    { id: 'p1', categoryId: 'c1', brand: 'Dior', tracksExpiry: true }, { id: 'p2', categoryId: 'c1', brand: ' dior ', tracksExpiry: true },
    { id: 'p3', categoryId: 'c2', brand: '', tracksExpiry: true }, { id: 'p4', categoryId: 'c2', brand: 'Nivea', tracksExpiry: false },
  ];
  const variants = products.map((p) => ({ id: `v-${p.id}`, productId: p.id }));
  const lots = [{ id: 'l1', variantId: 'v-p1', code: 'A', expiresAt: at(-3) }, { id: 'l2', variantId: 'v-p2', code: 'B', expiresAt: at(20) }, { id: 'l3', variantId: 'v-p3', code: 'C', expiresAt: at(200) }, { id: 'l4', variantId: 'v-p4', code: 'D', expiresAt: at(1) }];
  const balances = lots.map((l) => ({ branchId: 'b', variantId: l.variantId, lotId: l.id, quantity: 4 }));
  const view = { products, variants, lots, balances, settings: { expiryDaysAhead: 30 } } as unknown as Parameters<typeof buildExpiryIndex>[0];
  const index = buildExpiryIndex(view, 'b', today);
  const items = products.map((p) => ({ product: p, variant: { id: `v-${p.id}` } }));

  it('clasifica vencido, por vencer y vigente; ignora productos sin control de vencimiento', () => {
    expect(index.get('v-p1')?.state).toBe('expired');
    expect(index.get('v-p2')?.state).toBe('soon');
    expect(index.get('v-p3')?.state).toBe('ok');
    expect(index.has('v-p4')).toBe(false);
  });
  it('usa el aviso propio del producto y el lote que vence primero con existencias', () => {
    const own = buildExpiryIndex({ ...view, expiryAlerts: { p3: 365, p2: 7 } } as typeof view, 'b', today);
    expect(own.get('v-p3')?.state).toBe('soon');
    expect(own.get('v-p2')?.state).toBe('ok');
    const two = buildExpiryIndex({ ...view, lots: [...lots, { id: 'l5', variantId: 'v-p3', code: 'E', expiresAt: at(2) }], balances: [...balances, { branchId: 'b', variantId: 'v-p3', lotId: 'l5', quantity: 1 }] } as typeof view, 'b', today);
    expect(two.get('v-p3')).toMatchObject({ state: 'soon', expiresAt: at(2) });
    // Lote agotado o de otra sucursal no cuenta.
    expect(buildExpiryIndex({ ...view, balances: [{ ...balances[0], quantity: 0 }] } as typeof view, 'b', today).has('v-p1')).toBe(false);
    expect(buildExpiryIndex(view, 'otra', today).size).toBe(0);
  });
  it('combina marca, categoría y vencimiento; «Dior» y « dior » son la misma marca', () => {
    const { brands, withoutBrand } = brandOptions(products);
    expect(brands.map((b) => [b.label, b.count])).toEqual([['Dior', 2], ['Nivea', 1]]);
    expect(withoutBrand).toBe(1);
    const dior = brands[0].key;
    expect(filterByCatalog(items, { ...NO_FILTER, brand: dior }, index).map((i) => i.product.id)).toEqual(['p1', 'p2']);
    expect(filterByCatalog(items, { ...NO_FILTER, brand: dior, expiry: 'soon' }, index).map((i) => i.product.id)).toEqual(['p2']);
    expect(filterByCatalog(items, { ...NO_FILTER, brand: BRAND_NONE }, index).map((i) => i.product.id)).toEqual(['p3']);
    expect(filterByCatalog(items, { brand: '', category: 'c2', expiry: 'ok' }, index).map((i) => i.product.id)).toEqual(['p3']);
    expect(filterByCatalog(items, NO_FILTER, index)).toBe(items);
    expect(matchesFilter(items[3], { ...NO_FILTER, expiry: 'expired' }, index)).toBe(false);
  });
  it('la etiqueta de rotación solo aparece para lotes por vencer y no cambia nada más', () => {
    expect(rotationHint(index.get('v-p2'))?.text).toBe('Rotación sugerida');
    expect(rotationHint(index.get('v-p1'))).toBeNull();
    expect(rotationHint(index.get('v-p3'))).toBeNull();
    expect(rotationHint(undefined)).toBeNull();
  });
  it('mantiene el rendimiento con miles de variantes', () => {
    const many = Array.from({ length: 3000 }, (_, i) => ({ id: `p${i}`, categoryId: `c${i % 10}`, brand: `Marca ${i % 40}`, tracksExpiry: true }));
    const big = {
      products: many, variants: many.map((p) => ({ id: `v${p.id}`, productId: p.id })),
      lots: many.map((p, i) => ({ id: `l${i}`, variantId: `v${p.id}`, code: `L${i}`, expiresAt: at((i % 90) - 20) })),
      balances: many.map((p, i) => ({ branchId: 'b', variantId: `v${p.id}`, lotId: `l${i}`, quantity: 1 })), settings: { expiryDaysAhead: 30 },
    } as unknown as Parameters<typeof buildExpiryIndex>[0];
    const t0 = performance.now();
    const idx = buildExpiryIndex(big, 'b', today);
    const rows = many.map((p) => ({ product: p, variant: { id: `v${p.id}` } }));
    const found = filterByCatalog(rows, { brand: 'marca 3', category: 'c3', expiry: 'soon' }, idx);
    expect(performance.now() - t0).toBeLessThan(1500);
    expect(idx.size).toBe(3000);
    expect(found.length).toBeGreaterThan(0);
  });
});

describe('consulta de vencimientos del asistente', () => {
  const variants: ExpiryQueryVariant[] = [
    { id: 'v1', productId: 'p1', label: 'Shampoo', sku: 'S1', minStock: 0, tracksExpiry: true, active: true },
    { id: 'v2', productId: 'p2', label: 'Crema', sku: 'S2', minStock: 0, tracksExpiry: true, active: true },
    { id: 'v3', productId: 'p3', label: 'Jabón', sku: 'S3', minStock: 0, tracksExpiry: true, active: true },
  ];
  const lots = [{ id: 'l1', variantId: 'v1', code: 'A', expiresAt: at(45) }, { id: 'l2', variantId: 'v2', code: 'B', expiresAt: at(20) }, { id: 'l3', variantId: 'v3', code: 'C', expiresAt: at(-2) }];
  const balances = lots.map((l) => ({ branchId: 'b', variantId: l.variantId, lotId: l.id, quantity: 3 }));
  const base = { variants, balances, lots, branchIds: ['b'], today, dias: 0, estado: 'por_vencer' as const, switches: { expired: true, expiring: true, lowStock: true, daysAhead: 30 } };

  it('usa el aviso propio, luego el del negocio, y muestra el origen', () => {
    const r = expiryQuery({ ...base, ownDays: { p1: 60 } });
    expect(r.items.map((i) => [i.sku, i.diasAviso, i.origenAviso, i.diasRestantes])).toEqual([['S2', 30, 'negocio', 20], ['S1', 60, 'producto', 45]]);
    expect(r.resumen).toEqual({ vencidos: 1, porVencer: 2 });
    expect(r.total).toBe(2);
  });
  it('un aviso propio más corto que el del negocio excluye lo que ya no corresponde', () => {
    const r = expiryQuery({ ...base, ownDays: { p2: 7 } });
    expect(r.items.map((i) => i.sku)).toEqual([]);
  });
  it('el rango pedido explícitamente manda sobre el aviso propio', () => {
    const r = expiryQuery({ ...base, dias: 10, ownDays: { p1: 60, p2: 90 } });
    expect(r.items).toEqual([]);
    const wide = expiryQuery({ ...base, dias: 50, ownDays: { p2: 3 } });
    expect(wide.items.map((i) => [i.sku, i.origenAviso, i.diasAviso])).toEqual([['S2', 'consulta', 50], ['S1', 'consulta', 50]]);
  });
  it('lista los vencidos con su desglose y respeta los interruptores de la cuenta', () => {
    const exp = expiryQuery({ ...base, estado: 'vencidos', ownDays: {} });
    expect(exp.items.map((i) => [i.sku, i.diasRestantes])).toEqual([['S3', -2]]);
    expect(exp.resumen).toEqual({ vencidos: 1, porVencer: 1 });
    const off = expiryQuery({ ...base, ownDays: {}, switches: { ...base.switches, expiring: false } });
    expect(off).toMatchObject({ activa: false, total: 0, items: [], resumen: { vencidos: 1 } });
    expect(off.mensaje).toContain('desactivada');
    expect(off.resumen).not.toHaveProperty('porVencer');
    const offExpired = expiryQuery({ ...base, estado: 'vencidos', ownDays: {}, switches: { ...base.switches, expired: false } });
    expect(offExpired).toMatchObject({ activa: false, items: [] });
  });
});

describe('cuadre de caja', () => {
  it('calcula esperado, contado y diferencia por medio, con estados', () => {
    const r = reconcile({ CASH: 150, YAPE: 40, PLIN: 0, CARD: 80, TRANSFER: 0 }, { CASH: 148.5, YAPE: 40, CARD: 90 });
    expect(r.methods.map((m) => [m.method, m.difference, m.status])).toEqual([['CASH', -1.5, 'short'], ['YAPE', 0, 'ok'], ['PLIN', 0, 'ok'], ['CARD', 10, 'over'], ['TRANSFER', 0, 'ok']]);
    expect(r.difference).toBe(8.5);
    expect(r.mismatched).toEqual(['CASH', 'CARD']);
  });
  it('sin conteo (caja abierta) queda pendiente y sin diferencia', () => {
    const r = reconcile({ CASH: 100 }, null);
    expect(r.difference).toBeNull();
    expect(r.methods.every((m) => m.status === 'pending' && m.counted === null)).toBe(true);
    expect(r.methods[0].expected).toBe(100);
  });
  it('separa pagos mixtos, abonos y reembolsos', () => {
    const s = summarizePayments([
      { saleId: 'a', method: 'CASH', amount: 30, collection: false }, { saleId: 'a', method: 'YAPE', amount: 20, collection: false },
      { saleId: 'b', method: 'CARD', amount: 100, collection: false },
      { saleId: 'c', method: 'CASH', amount: 25, collection: false }, { saleId: 'c', method: 'CASH', amount: 5, collection: false },
      { saleId: 'd', method: 'CASH', amount: 40, collection: true },
      { saleId: 'e', method: 'CASH', amount: -15, collection: false },
    ]);
    expect(s.sales).toBe(3);
    expect(s.mixed).toEqual({ count: 1, total: 50 });
    expect(s.collections).toEqual({ count: 1, total: 40 });
    expect(s.byMethod.CASH).toEqual({ count: 5, total: 85 });
    expect([...PENDING_FISCAL]).toEqual(['QUEUED', 'SENDING', 'IN_BATCH', 'ERROR']);
  });
});

describe('reposición sugerida', () => {
  const v = (id: string, min: number, tracks = true) => ({ id, productId: `p-${id}`, minStock: min, tracksExpiry: tracks });
  const bal = (branchId: string, variantId: string, lotId: string | null, quantity: number) => ({ branchId, variantId, lotId, quantity });
  const lots = [
    { id: 'old', variantId: 'a', expiresAt: at(-5) }, { id: 'soon', variantId: 'b', expiresAt: at(10) }, { id: 'far', variantId: 'b', expiresAt: at(300) },
    { id: 'src-old', variantId: 'a', expiresAt: at(-1) }, { id: 'src-ok', variantId: 'a', expiresAt: at(100) },
  ];
  const input = {
    variants: [v('a', 6), v('b', 5), v('c', 4, false), v('d', 0), v('e', 3)],
    balances: [bal('tienda', 'a', 'old', 4), bal('tienda', 'b', 'soon', 4), bal('tienda', 'b', 'far', 3), bal('tienda', 'c', null, 4), bal('tienda', 'd', null, 0),
      bal('bodega', 'a', 'src-old', 50), bal('bodega', 'a', 'src-ok', 5), bal('bodega', 'c', null, 100), bal('bodega', 'e', null, 9), bal('bodega', 'b', null, 10)],
    lots, branchId: 'tienda', sourceBranchId: 'bodega' as string | undefined, daysFor: () => 30, today,
  };
  it('el stock vencido no cuenta como disponible, ni aquí ni en el origen', () => {
    const r = suggestRestock(input);
    const a = r.find((x) => x.variantId === 'a')!;
    expect(a).toMatchObject({ here: 4, expired: 4, usable: 0, reasons: ['expired'], there: 5, thereKnown: true });
    // Pide hasta 2× el mínimo (12), pero solo hay 5 vendibles en la bodega (los 50 vencidos no se ofrecen).
    expect(a.suggest).toBe(5);
  });
  it('detecta agotados, bajos y los que quedarán bajo el mínimo al vencer lo próximo', () => {
    const r = suggestRestock(input);
    expect(r.map((x) => [x.variantId, x.reasons[0]])).toEqual([['e', 'out'], ['a', 'expired'], ['c', 'low'], ['b', 'projected']]);
    expect(r.find((x) => x.variantId === 'b')).toMatchObject({ usable: 7, expiring: 4, suggest: 3 });
    expect(r.find((x) => x.variantId === 'c')).toMatchObject({ suggest: 4, there: 100 });
    // Sin mínimo configurado no se sugiere nada.
    expect(r.some((x) => x.variantId === 'd')).toBe(false);
  });
  it('sede única: sin origen no limita la sugerencia', () => {
    const r = suggestRestock({ ...input, sourceBranchId: undefined });
    expect(r.find((x) => x.variantId === 'c')).toMatchObject({ thereKnown: false, suggest: 4 });
    expect(r.find((x) => x.variantId === 'a')?.suggest).toBe(12);
  });
  it('respeta el aviso propio de cada producto', () => {
    const short = suggestRestock({ ...input, daysFor: (p) => (p === 'p-b' ? 5 : 30) });
    expect(short.some((x) => x.variantId === 'b')).toBe(false);
  });
});

describe('etiquetas, auditoría, puesta en marcha y plan', () => {
  it('el lote de la etiqueta es el que vence primero con existencias', () => {
    const lots = [{ id: '1', variantId: 'v', code: 'B', expiresAt: '2027-05-01' }, { id: '2', variantId: 'v', code: 'A', expiresAt: '2027-02-01' }, { id: '3', variantId: 'v', code: 'Z', expiresAt: '2026-01-01' }];
    const balances = [{ branchId: 'b', variantId: 'v', lotId: '1', quantity: 2 }, { branchId: 'b', variantId: 'v', lotId: '2', quantity: 1 }, { branchId: 'b', variantId: 'v', lotId: '3', quantity: 0 }];
    expect(labelLot(lots, balances, 'b', 'v')).toEqual({ code: 'A', expiresAt: '2027-02-01' });
    expect(lotLine(labelLot(lots, balances, 'b', 'v'))).toBe('Lote A · Vence 01/02/2027');
    expect(labelLot(lots, balances, 'otra', 'v')).toBeNull();
    expect(lotLine(null)).toBe('');
  });
  it('la auditoría solo describe campos conocidos y no expone correos del proveedor ni del soporte', () => {
    expect(describeAudit('sale.void', { reason: 'Error', total: 120, secreto: 'x' })).toBe('Motivo: Error · Total S/ 120.00');
    expect(describeAudit('price.change', { sku: 'S1', from: 10, to: 12, token: 'abc' })).toBe('S1: 10 → 12');
    expect(describeAudit('account.features', { 'modules.audit': true, aiAgent: false, support: true })).toBe('audit: activado · aiAgent: desactivado');
    expect(describeAudit('stock.in', { lines: 2, units: 10, lots: [{ code: 'L1', expiresAt: '2027-01-01' }] })).toContain('Lotes: L1 (vence 2027-01-01)');
    expect(describeAudit('desconocida', { a: 1 })).toBe('');
    expect(describeAudit('sale.void', null)).toBe('');
    expect(auditActor('root@saas.test', true, false)).toBe('Proveedor del sistema');
    expect(auditActor('root@saas.test (soporte)', false, false)).toBe('Soporte del proveedor');
    expect(auditActor('ana@tienda.test', false, true)).toBe('Soporte del proveedor');
    expect(auditActor('ana@tienda.test', false, false)).toBe('ana@tienda.test');
    expect(Object.keys(AUDIT_ACTIONS)).not.toContain('support.start');
  });
  it('la puesta en marcha se completa con datos reales y se adapta al rubro', () => {
    const empty = onboardingSteps('perfumeria', { legalName: '', taxId: '', categories: 0, products: 0, sales: null });
    expect(empty.map((s) => s.done)).toEqual([false, false, false, false]);
    expect(empty.find((s) => s.key === 'product')?.detail).toContain('perfume');
    const done = onboardingSteps('mixta', { legalName: 'Tienda SAC', taxId: '20131312955', categories: 3, products: 2, sales: 1 });
    expect(onboardingDone(done)).toBe(true);
    expect(onboardingDone(onboardingSteps('mixta', { legalName: 'x', taxId: 'y', categories: 1, products: 1, sales: null }))).toBe(false);
  });
  it('el plan resume funciones, módulos y límites de la cuenta', () => {
    const p = planSummary(parseFeatures({ sunat: true, aiAgent: true, aiLimitValue: 2, maxUsers: 3 }));
    expect(p.functions.find((f) => f.key === 'sunat')?.on).toBe(true);
    expect(p.modules.find((m) => m.key === 'audit')?.on).toBe(false);
    expect(p.modulesOn).toBeLessThan(p.modulesTotal);
    expect(p.limits.map((l) => l.value)).toContain('US$ 2');
    expect(p.limits.map((l) => l.value)).toContain('3');
    expect(planSummary(parseFeatures({})).limits.some((l) => l.label.includes('asistente'))).toBe(false);
  });
});
