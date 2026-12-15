import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticate } from '@/server/auth';
import { disconnect, optional, withPlatform, withTenant } from '@/server/db';
import { readAddresses, saveSunat } from '@/server/domain/admin';
import { buildSnapshot, saleDetail } from '@/server/domain/queries';
import { lookupDocument } from '@/server/domain/ruc';
import { updateFeatures } from '@/server/platform';
import { applyLookupAnswer, buyerPayload, EMPTY_STATE, pickBuyer, typeDocument } from '@/shared/buyer';
import { parseFeatures } from '@/shared/features';
import { receiptBuyer, receiptHeader, type SaleFiscal } from '@/shared/receipt';
import { makeCertificate } from './certificates';
import { makeBusiness, makeProduct, makeRegister, must, type Business } from './helpers';

const RUC = '20100070970';
const BUYER = '20131312955';
const issuer = { ruc: RUC, legalName: 'Importadora Andina S.A.C.', address: 'Av. Industrial 123, Ate, Lima' };
const fiscal = (over: Partial<SaleFiscal> = {}): SaleFiscal => ({
  docType: '01', series: 'F001', number: 1, issueDate: '2026-12-14', buyerDocType: '6', buyerDocNumber: BUYER, buyerName: 'Acme SAC',
  taxable: 100, igv: 18, total: 118, hash: null, status: 'ACCEPTED', annulled: false, test: null, issuer, ...over,
});

describe('encabezado del comprobante: emisor', () => {
  const base = { electronic: true, businessName: 'Andina Repuestos', taxId: '', issuer, branch: 'Principal', branchAddress: 'Jr. Comercio 45, Lima', phone: '987654321' };

  it('electrónico: razón social, RUC y domicilio fiscal rotulados; nombre comercial solo si es distinto', () => {
    expect(receiptHeader(base)).toEqual({
      name: 'Andina Repuestos', legalName: 'Importadora Andina S.A.C.', commercialName: 'Andina Repuestos', ruc: RUC,
      fiscalAddress: 'Av. Industrial 123, Ate, Lima', branch: 'Principal', branchAddress: 'Jr. Comercio 45, Lima', phone: '987654321',
    });
    expect(receiptHeader({ ...base, businessName: 'IMPORTADORA ANDINA S.A.C.' })).toMatchObject({ commercialName: '', name: 'Importadora Andina S.A.C.' });
  });

  it('si el local está en el domicilio fiscal no repite la dirección', () => {
    expect(receiptHeader({ ...base, branchAddress: ' av. industrial 123, ate, lima ' }).branchAddress).toBe('');
  });

  it('interno: el nombre del negocio, sin razón social ni domicilio fiscal; su RUC viene de la configuración', () => {
    expect(receiptHeader({ ...base, electronic: false, issuer: null, taxId: '20555555551' })).toMatchObject({ name: 'Andina Repuestos', legalName: '', commercialName: '', fiscalAddress: '', ruc: '20555555551', branchAddress: 'Jr. Comercio 45, Lima' });
  });

  it('datos vacíos, nulos o con espacios nunca se imprimen como undefined ni null', () => {
    const dirty = { electronic: true, businessName: '  ', taxId: undefined as unknown as string, issuer: { ruc: undefined, legalName: null, address: '   ' } as unknown as SaleFiscal['issuer'], branch: undefined as unknown as string, branchAddress: null as unknown as string, phone: undefined };
    const header = receiptHeader(dirty);
    expect(header).toEqual({ name: '', legalName: '', commercialName: '', ruc: '', fiscalAddress: '', branch: '', branchAddress: '', phone: '' });
    expect(JSON.stringify(header)).not.toMatch(/undefined|null/);
    // Electrónico sin razón social del emisor: se usa el nombre del negocio.
    expect(receiptHeader({ ...base, issuer: { ruc: RUC, legalName: '', address: '' } })).toMatchObject({ legalName: 'Andina Repuestos', commercialName: '', fiscalAddress: '' });
  });
});

describe('datos del cliente en el comprobante', () => {
  it('factura: razón social, RUC y dirección fiscal', () => {
    expect(receiptBuyer(fiscal(), { name: 'Otro nombre', address: ' Av. Cliente 9, Lima ' })).toEqual({ nameLabel: 'Razón social', name: 'Acme SAC', docLabel: 'RUC', doc: BUYER, address: 'Av. Cliente 9, Lima' });
  });

  it('boleta con DNI y dirección; sin cliente sale «CLIENTES VARIOS» sin dirección', () => {
    const boleta = fiscal({ docType: '03', buyerDocType: '1', buyerDocNumber: '45678912', buyerName: 'Juan Pérez' });
    expect(receiptBuyer(boleta, { address: 'Calle 1' })).toMatchObject({ nameLabel: 'Cliente', docLabel: 'DNI', address: 'Calle 1' });
    expect(receiptBuyer(fiscal({ docType: '03', buyerDocType: '0', buyerDocNumber: '', buyerName: '' }), { address: 'Calle 1' })).toMatchObject({ name: 'CLIENTES VARIOS', doc: '', address: '' });
    expect(receiptBuyer(null, null)).toEqual({ nameLabel: 'Cliente', name: 'CLIENTES VARIOS', docLabel: 'Doc.', doc: '', address: '' });
    expect(receiptBuyer(undefined, { name: 'Ana', docNumber: undefined, address: undefined })).toMatchObject({ name: 'Ana', doc: '', address: '' });
  });
});

describe('dirección en el formulario del cobro', () => {
  const record = { id: 'c1', name: 'Acme SAC', docNumber: BUYER, phone: '', email: '', address: 'Av. Registrada 1' };

  it('la consulta rellena la dirección sin pisar la escrita a mano y se limpia al cambiar de documento', () => {
    const typed = typeDocument(EMPTY_STATE, BUYER, []);
    const answer = { source: 'service' as const, docNumber: BUYER, name: 'ACME DEL SERVICIO SAC', phone: '', email: '', address: 'AV. SERVICIO 123' };
    const filled = applyLookupAnswer(typed, answer);
    expect(filled.form).toMatchObject({ name: 'ACME DEL SERVICIO SAC', address: 'AV. SERVICIO 123' });
    expect(typeDocument(filled, '20100070970', []).form).toMatchObject({ name: '', address: '' });
    const manual = { ...typed, form: { ...typed.form, address: 'Mi dirección' } };
    expect(applyLookupAnswer(manual, answer).form).toMatchObject({ name: 'ACME DEL SERVICIO SAC', address: 'Mi dirección' });
    expect(applyLookupAnswer(typed, { ...answer, address: undefined }).form.address).toBe('');
  });

  it('un cliente registrado trae su dirección y corregirla actualiza la ficha', () => {
    const picked = pickBuyer(EMPTY_STATE, record);
    expect(picked.form.address).toBe('Av. Registrada 1');
    expect(buyerPayload(picked, () => 'n', true)).toMatchObject({ customer: null, customerId: 'c1' });
    const edited = { ...picked, form: { ...picked.form, address: 'Av. Nueva 2' } };
    expect(buyerPayload(edited, () => 'n', true)).toMatchObject({ customer: { id: 'c1', address: 'Av. Nueva 2' }, customerId: null });
    expect(buyerPayload(edited, () => 'n', false)).toMatchObject({ customer: null, customerId: 'c1' });
    expect(buyerPayload({ ...EMPTY_STATE, form: { ...EMPTY_STATE.form, name: 'Nuevo' } }, () => 'n', true).customer).toMatchObject({ id: 'n', address: '' });
  });
});

describe('dirección del cliente en el servidor', () => {
  let b: Business, other: Business, v: string;
  const admin = async () => (await authenticate(b.adminAuth.token)).ctx!;
  const customer = (over: object = {}) => ({ id: randomUUID(), name: 'Acme SAC', docNumber: BUYER, phone: '', email: '', address: 'Av. Cliente 9, Lima', ...over });
  const sell = async (extra: object) => {
    const register = await makeRegister(await admin(), b.main);
    const sale = register.sale(v, 1, 50, extra);
    await must(await admin(), register.deviceKey, 'sale.create', sale);
    return sale.saleId;
  };
  const rows = () => withTenant(b.tenantId, (tx) => tx.customerAddress.findMany());

  beforeAll(async () => {
    b = await makeBusiness({ sunat: true });
    other = await makeBusiness({ sunat: true });
    await updateFeatures(b.root, b.tenantId, parseFeatures({ sunat: true }));
    v = await makeProduct(b, { stock: 50, price: 59 });
    const cert = makeCertificate();
    await saveSunat(await admin(), { ruc: RUC, solUser: 'MODDATOS', solPassword: 'clave-de-prueba', certificateBase64: cert.base64, certificatePassword: cert.password, environment: 'BETA', legalName: 'Importadora Andina S.A.C.', address: 'Av. Industrial 123, Ate, Lima' });
  });
  afterAll(disconnect);

  it('la factura guarda la dirección del cliente y se ve en la reimpresión, la sincronización y la consulta', async () => {
    const c = customer();
    const saleId = await sell({ fiscalDoc: 'FACTURA', customer: c });
    expect(await rows()).toEqual([{ tenantId: b.tenantId, customerId: c.id, address: 'Av. Cliente 9, Lima' }]);
    const detail = await saleDetail(await admin(), saleId);
    expect(detail.customer).toMatchObject({ name: 'Acme SAC', address: 'Av. Cliente 9, Lima' });
    expect(detail.fiscal?.issuer).toMatchObject({ legalName: 'Importadora Andina S.A.C.', address: 'Av. Industrial 123, Ate, Lima' });
    expect((await buildSnapshot(await admin(), b.main, randomUUID())).customers.find((x) => x.id === c.id)?.address).toBe('Av. Cliente 9, Lima');
    expect(await lookupDocument(await admin(), BUYER)).toMatchObject({ source: 'customer', address: 'Av. Cliente 9, Lima' });
  });

  it('una corrección al cobrar actualiza la dirección con auditoría; sin dirección no se crea ni se borra nada', async () => {
    const c = customer({ docNumber: '20600000007', address: 'Av. Vieja 1' });
    await sell({ customer: c });
    await sell({ customer: { ...c, address: 'Av. Nueva 2' } });
    expect((await readAddresses(await admin()))[c.id]).toBe('Av. Nueva 2');
    await sell({ customer: { ...c, address: '' } });
    expect((await readAddresses(await admin()))[c.id]).toBe('Av. Nueva 2');
    const audit = await withPlatform((tx) => tx.auditLog.findFirst({ where: { tenantId: b.tenantId, action: 'customer.update', entityId: c.id } }));
    expect(audit?.data).toMatchObject({ changes: { address: 'Av. Nueva 2' } });
    const without = customer({ docNumber: '20600000015', name: 'Sin dirección SAC', address: '' });
    await sell({ customer: without });
    expect((await readAddresses(await admin()))[without.id]).toBeUndefined();
  });

  it('la dirección de un negocio no se ve en otro', async () => {
    expect(await readAddresses(other.admin)).toEqual({});
    expect((await lookupDocument(other.admin, BUYER)).source).toBe('none');
    expect((await buildSnapshot(other.admin, other.main, randomUUID())).customers).toEqual([]);
  });

  it('un paso accesorio que falla no tumba la venta ni la transacción', async () => {
    const result = await withTenant(b.tenantId, async (tx) => {
      const failed = await optional(tx, async () => { await tx.$executeRawUnsafe('SELECT * FROM "TablaQueNoExiste"'); return 'hecho'; }, 'omitido');
      const stillWorks = await tx.branch.count({ where: { tenantId: b.tenantId } });
      return { failed, stillWorks, kept: await optional(tx, async () => 'ok', 'omitido') };
    });
    expect(result).toEqual({ failed: 'omitido', stillWorks: 2, kept: 'ok' });
  });
});
