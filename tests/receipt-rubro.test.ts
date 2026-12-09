import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticate, toSessionUser } from '@/server/auth';
import { disconnect, withPlatform, withTenant } from '@/server/db';
import { phoneInput, readLogo, readPhones, saveLogo, savePhone, saveSunat } from '@/server/domain/admin';
import { saveCategory, saveProduct } from '@/server/domain/catalog';
import { dispatchPending } from '@/server/domain/fiscal-emit';
import { buildSnapshot, saleDetail } from '@/server/domain/queries';
import { createBackup, setBusinessType } from '@/server/platform';
import { buildReport } from '@/server/reports/reports';
import { BUSINESS_TYPES, categoryTemplates, defaultCategory, offersOptionalExpiry } from '@/shared/attributes';
import { receiptModel, receiptPhone, type SaleFiscal } from '@/shared/receipt';
import { addDays, todayISO } from '@/shared/stock';
import { makeCertificate } from './certificates';
import { makeBusiness, makeProduct, makeRegister, makeUser, must, run, type Business } from './helpers';

const RUC = '20100070970';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('representación impresa según la condición tributaria', () => {
  const fiscal: SaleFiscal = {
    docType: '03', series: 'B001', number: 7, issueDate: '2026-12-09', buyerDocType: '0', buyerDocNumber: '', buyerName: 'CLIENTES VARIOS',
    taxable: 100, igv: 18, total: 118, hash: 'abc=', status: 'ACCEPTED', annulled: false, test: null, issuer: { ruc: RUC, legalName: 'Emisor SAC', address: 'Av. 1' },
  };

  it('sin comprobante electrónico es interno, sin QR y sin valor tributario', () => {
    for (const none of [null, undefined, { ...fiscal, status: 'VOIDED' }]) {
      expect(receiptModel(none)).toMatchObject({ electronic: false, title: 'COMPROBANTE INTERNO', qr: null });
      expect(receiptModel(none).conditions[0]).toContain('sin valor tributario');
    }
  });

  it('electrónico: título, QR y texto según estado, prueba, anulación o rechazo', () => {
    const ok = receiptModel(fiscal);
    expect(ok.title).toBe('BOLETA DE VENTA ELECTRÓNICA');
    expect(ok.qr).toBe(`${RUC}|03|B001|7|18.00|118.00|2026-12-09|-|-|`);
    expect(ok.conditions).toEqual(['Representación impresa de la BOLETA DE VENTA ELECTRÓNICA.']);
    expect(receiptModel({ ...fiscal, status: 'QUEUED', hash: null }).conditions).toContain('Pendiente de envío a SUNAT.');
    expect(receiptModel({ ...fiscal, test: 'BETA' }).conditions[0]).toContain('BETA: sin valor tributario');
    expect(receiptModel({ ...fiscal, test: 'SIMULATION' }).conditions[0]).toContain('SIMULACIÓN');
    expect(receiptModel({ ...fiscal, annulled: true }).conditions[0]).toBe('COMPROBANTE ANULADO.');
    expect(receiptModel({ ...fiscal, status: 'REJECTED' })).toMatchObject({ qr: null, conditions: ['RECHAZADO POR SUNAT: sin valor tributario.'] });
    expect(receiptModel({ ...fiscal, docType: '01', buyerDocType: '6', buyerDocNumber: '20131312955' })).toMatchObject({ title: 'FACTURA ELECTRÓNICA' });
  });

  it('el teléfono sale solo en la boleta: primero el de la sucursal y, si no tiene, el del negocio', () => {
    const phones = { '': '987 654 321', s2: '(01) 234-5678' };
    expect(receiptPhone(fiscal, phones, 's1')).toBe('987 654 321');
    expect(receiptPhone(fiscal, phones, 's2')).toBe('(01) 234-5678');
    expect(receiptPhone({ ...fiscal, status: 'QUEUED' }, phones, 's1')).toBe('987 654 321');
    // Factura, comprobante interno y venta sin teléfono configurado no cambian.
    for (const other of [{ ...fiscal, docType: '01' }, { ...fiscal, status: 'VOIDED' }, null, undefined]) expect(receiptPhone(other, phones, 's2')).toBe('');
    expect(receiptPhone(fiscal, {}, 's1')).toBe('');
    expect(receiptPhone(fiscal, undefined, 's1')).toBe('');
  });
});

describe('datos del comprobante y logo', () => {
  let b: Business, v: string;
  const admin = async () => (await authenticate(b.adminAuth.token)).ctx!;

  beforeAll(async () => {
    b = await makeBusiness({ sunat: true });
    v = await makeProduct(b, { stock: 50, price: 59 });
    const cert = makeCertificate();
    await saveSunat(await admin(), { ruc: RUC, solUser: 'MODDATOS', solPassword: 'clave-de-prueba', certificateBase64: cert.base64, certificatePassword: cert.password, environment: 'BETA', legalName: 'Emisor SAC', address: 'Av. Lima 123' });
  });
  afterAll(() => { delete process.env.SUNAT_MODE; });

  it('la venta devuelve los datos de la boleta y, al enviarse en el resumen, queda con su XML y hash', async () => {
    const register = await makeRegister(await admin(), b.main);
    const sale = register.sale(v, 2, 59, { fiscalDoc: 'BOLETA' });
    const result = await must(await admin(), register.deviceKey, 'sale.create', sale);
    const before = (result.result as { fiscalDocument: SaleFiscal }).fiscalDocument;
    expect(before).toMatchObject({ docType: '03', series: 'B001', taxable: 100, igv: 18, total: 118, status: 'QUEUED', hash: null, test: 'BETA', issuer: { ruc: RUC, legalName: 'Emisor SAC', address: 'Av. Lima 123' } });

    process.env.SUNAT_MODE = 'simulation';
    await dispatchPending(await admin());
    const after = (await saleDetail(await admin(), sale.saleId)).fiscal!;
    expect(after).toMatchObject({ status: 'ACCEPTED', test: 'SIMULATION' });
    expect(after.hash).toBeTruthy();
    const doc = await withTenant(b.tenantId, (tx) => tx.electronicDocument.findFirstOrThrow({ where: { saleId: sale.saleId } }));
    expect(doc.xmlName).toBe(`${RUC}-03-B001-${doc.number}`);
    expect(doc.xml).toContain('<Invoice ');

    const internal = register.sale(v, 1, 59);
    await must(await admin(), register.deviceKey, 'sale.create', internal);
    expect((await saleDetail(await admin(), internal.saleId)).fiscal).toBeNull();
  });

  it('el teléfono del negocio y de la sucursal se validan, viajan en la sincronización y no cruzan entre negocios', async () => {
    expect(await readPhones(await admin())).toEqual({});
    await savePhone(await admin(), { branchId: '', phone: '987 654 321' });
    await savePhone(await admin(), { branchId: b.second, phone: '(01) 234-5678' });
    const expected = { '': '987 654 321', [b.second]: '(01) 234-5678' };
    expect((await buildSnapshot(await admin(), b.main, randomUUID())).phones).toEqual(expected);
    expect(await createBackup(b.root, b.tenantId)).toBeTruthy();

    const other = await makeBusiness();
    expect(await readPhones(other.admin)).toEqual({});
    await expect(savePhone(other.admin, { branchId: b.second, phone: '999999999' })).rejects.toMatchObject({ status: 404 });
    const seller = (await makeUser(await admin(), 'SELLER', [b.main])).ctx!;
    await expect(savePhone(seller, { branchId: '', phone: '999999999' })).rejects.toMatchObject({ status: 403 });
    for (const bad of ['12345', 'llámame', '<b>987654321</b>', '9'.repeat(31)]) expect(phoneInput.safeParse({ phone: bad }).success, bad).toBe(false);
    expect(phoneInput.parse({ phone: ' +51 987-654-321 ' })).toEqual({ branchId: '', phone: '+51 987-654-321' });

    await savePhone(await admin(), { branchId: b.second, phone: '' });
    await savePhone(await admin(), { branchId: '', phone: '' });
    expect(await readPhones(await admin())).toEqual({});
  });

  it('el logo se guarda, viaja en la sincronización, se respalda y no cruza entre negocios', async () => {
    expect(await readLogo(await admin())).toBe('');
    await saveLogo(await admin(), { logo: PNG });
    expect((await buildSnapshot(await admin(), b.main, randomUUID())).logo).toBe(PNG);
    const other = await makeBusiness();
    expect(await readLogo(other.admin)).toBe('');
    expect(await createBackup(b.root, b.tenantId)).toBeTruthy();
    const seller = (await makeUser(await admin(), 'SELLER', [b.main])).ctx!;
    await expect(saveLogo(seller, { logo: '' })).rejects.toMatchObject({ status: 403 });
    for (const bad of ['data:image/svg+xml;base64,PHN2Zz4=', 'https://ejemplo.test/logo.png', 'data:image/png;base64,aG9sYQ==', 'data:image/jpeg;base64,' + PNG.split(',')[1]]) {
      await expect(saveLogo(await admin(), { logo: bad })).rejects.toThrow('PNG, JPG o WEBP');
    }
    await saveLogo(await admin(), { logo: '' });
    expect(await readLogo(await admin())).toBe('');
  });
});

describe('rubro autopartes y vencimientos', () => {
  let parts: Business, mixed: Business, repuestos: string;
  const ctxOf = async (x: Business) => (await authenticate(x.adminAuth.token)).ctx!;
  const product = async (x: Business, categoryId: string, over: { tracksExpiry?: boolean; expiresAt?: string; stock?: number } = {}) =>
    (await saveProduct(await ctxOf(x), {
      categoryId, name: `Pieza ${randomUUID().slice(0, 6)}`, brand: 'Bosch', description: '', tracksExpiry: over.tracksExpiry ?? false, attributes: {}, active: true, branchId: x.main,
      variants: [{ sku: '', barcode: '', attributes: {}, price: 20, minStock: 0, active: true, initialStock: over.stock, expiresAt: over.expiresAt }],
    })).variantIds[0];
  const lots = (x: Business, variantId: string) => withTenant(x.tenantId, (tx) => tx.lot.findMany({ where: { variantId } }));
  const entry = async (x: Business, variantId: string, over: { expiresAt?: string; lotCode?: string } = {}) =>
    run(await ctxOf(x), randomUUID(), 'stock.in', { branchId: x.main, reason: 'Compra', initial: false, items: [{ variantId, quantity: 1, ...over }] });

  beforeAll(async () => {
    parts = await makeBusiness();
    mixed = await makeBusiness();
    await setBusinessType(parts.root, parts.tenantId, { businessType: 'autopartes', addCategories: true });
    repuestos = (await withTenant(parts.tenantId, (tx) => tx.category.findFirstOrThrow({ where: { tenantId: parts.tenantId, name: 'Repuestos' } }))).id;
  });
  afterAll(async () => { await disconnect(); });

  it('es un rubro nuevo sin vencimiento de partida y no cambia las plantillas de los demás', async () => {
    expect(BUSINESS_TYPES.autopartes).toBeTruthy();
    expect(categoryTemplates('autopartes').every((c) => !c.tracksExpiry)).toBe(true);
    expect(categoryTemplates('zapatillas').map((c) => c.name)).toEqual(['Zapatillas', 'General']);
    expect(categoryTemplates('joyeria').map((c) => c.name)).toEqual(['Joyas', 'General']);
    const list = [{ name: 'Alimentos', tracksExpiry: true }, { name: 'Repuestos', tracksExpiry: false }];
    expect(defaultCategory(list, 'autopartes')!.name).toBe('Repuestos');
    expect(defaultCategory(list, 'comercio')!.name).toBe('Alimentos');
    expect([offersOptionalExpiry('autopartes'), offersOptionalExpiry('zapatillas'), offersOptionalExpiry(undefined)]).toEqual([false, true, true]);
    expect(toSessionUser(await authenticate(parts.adminAuth.token)).businessType).toBe('autopartes');
    // Volver a aplicar el rubro no duplica categorías y queda en auditoría.
    expect(await setBusinessType(parts.root, parts.tenantId, { businessType: 'autopartes', addCategories: true })).toEqual({ added: 0 });
    expect(await withPlatform((tx) => tx.auditLog.count({ where: { tenantId: parts.tenantId, action: 'account.business_type' } }))).toBe(2);
    await expect(setBusinessType(parts.adminAuth, parts.tenantId, { businessType: 'ropa', addCategories: false })).rejects.toMatchObject({ status: 403 });
  });

  it('en autopartes una fecha suelta no crea lotes vencidos ni bloquea el ingreso', async () => {
    const past = addDays(todayISO(), -30);
    const v = await product(parts, repuestos, { stock: 3, expiresAt: past });
    expect(await lots(parts, v)).toEqual([]);
    expect((await entry(parts, v, { expiresAt: past })).status).toBe('APPLIED');
    expect((await entry(parts, v, { expiresAt: past, lotCode: 'L1' })).status).toBe('APPLIED');
    // El mismo lote con otra fecha ya no choca, porque la fecha no se guarda.
    expect((await entry(parts, v, { expiresAt: addDays(todayISO(), 90), lotCode: 'L1' })).status).toBe('APPLIED');
    expect((await lots(parts, v)).map((l) => [l.code, l.expiresAt])).toEqual([['L1', null]]);
  });

  it('si el negocio activa el control en autopartes, la fecha se exige y se guarda', async () => {
    const v = await product(parts, repuestos, { tracksExpiry: true });
    expect((await entry(parts, v)).status).toBe('REJECTED');
    expect((await entry(parts, v, { expiresAt: addDays(todayISO(), 60) })).status).toBe('APPLIED');
    expect((await lots(parts, v))[0].expiresAt).toBeTruthy();
  });

  it('los demás rubros conservan la fecha opcional y su reporte de vencidos', async () => {
    const past = addDays(todayISO(), -5);
    const v = await product(mixed, mixed.clothes, { stock: 2, expiresAt: past });
    expect((await lots(mixed, v))[0].expiresAt).toBeTruthy();
    const range = { from: todayISO(), to: todayISO() };
    const expired = async (x: Business) => (await buildReport(await ctxOf(x), 'waste_expired', range)).rows.filter((r) => r.type === 'Vencido en stock');
    expect(await expired(mixed)).toHaveLength(1);
    // Al pasar a autopartes, un lote antiguo de un producto sin control deja de contarse como vencido.
    await setBusinessType(mixed.root, mixed.tenantId, { businessType: 'autopartes', addCategories: false });
    expect(await expired(mixed)).toHaveLength(0);
  });

  it('se puede aplicar el ajuste de la categoría a productos que quedaron distintos', async () => {
    await product(parts, repuestos, { tracksExpiry: true });
    const flagged = () => withTenant(parts.tenantId, (tx) => tx.product.count({ where: { categoryId: repuestos, tracksExpiry: true } }));
    const category = { id: repuestos, name: 'Repuestos', tracksExpiry: false, attributes: [] };
    await saveCategory(await ctxOf(parts), category);
    expect(await flagged()).toBeGreaterThan(0);
    await saveCategory(await ctxOf(parts), { ...category, applyExpiry: true });
    expect(await flagged()).toBe(0);
  });
});
