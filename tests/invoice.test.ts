import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticate } from '@/server/auth';
import { disconnect, withTenant } from '@/server/db';
import { saveSunat } from '@/server/domain/admin';
import { dispatchPending, documentFile } from '@/server/domain/fiscal-emit';
import { listSales, saleDetail } from '@/server/domain/queries';
import { setBusinessType, updateFeatures } from '@/server/platform';
import { parseFeatures } from '@/shared/features';
import { invoiceProblem, resolveBuyer } from '@/shared/fiscal-docs';
import { receiptModel, type SaleFiscal } from '@/shared/receipt';
import { addDays, todayISO } from '@/shared/stock';
import { makeCertificate } from './certificates';
import { makeBusiness, makeProduct, makeRegister, must, type Business } from './helpers';

const RUC = '20100070970';
const BUYER = '20131312955';

describe('factura: comprobación antes de cobrar', () => {
  const ok = { customer: { name: 'Acme SAC', docNumber: BUYER }, lineTotals: [118], creditDueDate: null, today: '2026-12-09' };

  it('pide RUC válido, razón social, líneas con importe y vencimiento futuro', () => {
    expect(invoiceProblem(ok)).toBe('');
    for (const docNumber of ['', '12345678', '20131312954', '2013131295']) {
      expect(invoiceProblem({ ...ok, customer: { name: 'Acme', docNumber } }), docNumber).toContain('RUC válido');
    }
    expect(invoiceProblem({ ...ok, customer: null })).toContain('RUC válido');
    expect(invoiceProblem({ ...ok, customer: { name: '   ', docNumber: BUYER } })).toContain('razón social');
    expect(invoiceProblem({ ...ok, lineTotals: [118, 0] })).toContain('importe cero');
    expect(invoiceProblem({ ...ok, creditDueDate: '2026-12-09' })).toContain('posterior a hoy');
    expect(invoiceProblem({ ...ok, creditDueDate: '' })).toContain('posterior a hoy');
    expect(invoiceProblem({ ...ok, creditDueDate: '2026-12-24' })).toBe('');
  });

  it('no cambia las reglas de la boleta', () => {
    expect(resolveBuyer('BOLETA', 50, null)).toMatchObject({ ok: true, buyer: { docType: '0', name: 'CLIENTES VARIOS' } });
    expect(resolveBuyer('BOLETA', 50, { name: '', docNumber: '12345678' })).toMatchObject({ ok: true, buyer: { docType: '1', name: 'CLIENTE' } });
  });
});

describe('factura desde el punto de venta hasta la constancia (simulación)', () => {
  let b: Business, v: string;
  const admin = async () => (await authenticate(b.adminAuth.token)).ctx!;
  const customer = (name = 'Acme SAC', docNumber = BUYER) => ({ customer: { id: randomUUID(), name, docNumber, phone: '', email: '' } });
  const sell = async (extra: object, quantity = 2) => {
    const register = await makeRegister(await admin(), b.main);
    const sale = register.sale(v, quantity, 59, extra);
    const result = (await must(await admin(), register.deviceKey, 'sale.create', sale)).result as { fiscal: string; fiscalReason: string; fiscalDocument: SaleFiscal | null };
    return { saleId: sale.saleId, ...result };
  };
  const listed = async (saleId: string) => (await listSales(await admin(), { from: todayISO(), to: todayISO(), branchId: b.main })).find((s) => s.id === saleId)!;

  beforeAll(async () => {
    b = await makeBusiness();
    await updateFeatures(b.root, b.tenantId, parseFeatures({ sunat: true, modules: { credit: true } }));
    await setBusinessType(b.root, b.tenantId, { businessType: 'autopartes', addCategories: true });
    v = await makeProduct(b, { stock: 100, price: 59 });
    const cert = makeCertificate();
    await saveSunat(await admin(), { ruc: RUC, solUser: 'MODDATOS', solPassword: 'clave-de-prueba', certificateBase64: cert.base64, certificatePassword: cert.password, environment: 'BETA', legalName: 'Repuestos SAC' });
  });
  afterAll(async () => { delete process.env.SUNAT_MODE; await disconnect(); });

  it('registra F001 con comprador, gravada e IGV; se envía y conserva el hash para reimprimir (autopartes)', async () => {
    const sale = await sell({ fiscalDoc: 'FACTURA', ...customer() });
    expect(sale.fiscal).toBe('QUEUED');
    expect(sale.fiscalDocument).toMatchObject({
      docType: '01', series: 'F001', number: 1, buyerDocType: '6', buyerDocNumber: BUYER, buyerName: 'Acme SAC',
      taxable: 100, igv: 18, total: 118, status: 'QUEUED', hash: null, test: 'BETA', payment: { type: 'Contado' },
    });
    expect(receiptModel(sale.fiscalDocument).qr).toBe(`${RUC}|01|F001|1|18.00|118.00|${todayISO()}|6|${BUYER}|`);
    expect((await listed(sale.saleId)).document).toBe('Factura F001-00000001');

    process.env.SUNAT_MODE = 'simulation';
    await dispatchPending(await admin());
    delete process.env.SUNAT_MODE;
    const reprint = (await saleDetail(await admin(), sale.saleId)).fiscal!;
    expect(reprint).toMatchObject({ status: 'ACCEPTED', test: 'SIMULATION' });
    expect(reprint.hash).toBeTruthy();
    expect(receiptModel(reprint).conditions).not.toContain('Pendiente de envío a SUNAT.');
    const doc = await withTenant(b.tenantId, (tx) => tx.electronicDocument.findFirstOrThrow({ where: { saleId: sale.saleId } }));
    const xml = (await documentFile(await admin(), doc.id, 'xml')).data.toString();
    expect(xml).toContain('>01</cbc:InvoiceTypeCode>');
    expect(xml).toContain('<cbc:PaymentMeansID>Contado</cbc:PaymentMeansID>');
  });

  it('al crédito declara las cuotas y las muestra también al reimprimir', async () => {
    const due = addDays(todayISO(), 15);
    const sale = await sell({ fiscalDoc: 'FACTURA', ...customer('Taller Norte EIRL', RUC), payments: [], credit: { dueDate: due, installments: 2 } });
    const expected = { type: 'Crédito', installments: [{ amount: 59, dueDate: due }, { amount: 59, dueDate: addDays(due, 30) }] };
    expect(sale.fiscalDocument!.payment).toEqual(expected);
    expect((await saleDetail(await admin(), sale.saleId)).fiscal!.payment).toEqual(expected);
  });

  it('boleta y comprobante interno siguen igual', async () => {
    const boleta = await sell({ fiscalDoc: 'BOLETA' }, 1);
    expect(boleta.fiscalDocument).toMatchObject({ docType: '03', series: 'B001', buyerName: 'CLIENTES VARIOS' });
    expect(boleta.fiscalDocument!.payment).toBeUndefined();
    expect((await listed(boleta.saleId)).document).toBe('Boleta B001-00000001');
    const internal = await sell({}, 1);
    expect(internal).toMatchObject({ fiscal: 'NONE', fiscalDocument: null });
    expect((await listed(internal.saleId)).document).toBeNull();
  });

  it('con un RUC errado el servidor mantiene su protección: venta interna sin consumir número', async () => {
    const bad = await sell({ fiscalDoc: 'FACTURA', ...customer('Acme SAC', '20131312954') });
    expect(bad).toMatchObject({ fiscal: 'BLOCKED', fiscalDocument: null, fiscalReason: expect.stringContaining('RUC válido') });
    expect((await sell({ fiscalDoc: 'FACTURA', ...customer() })).fiscalDocument!.number).toBe(3);
  });
});
