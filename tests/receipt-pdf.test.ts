import { randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { NextRequest } from 'next/server';
import { PDFDocument } from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatch } from '@/server/api/http';
import { routes } from '@/server/api/routes';
import { authenticate } from '@/server/auth';
import { disconnect, withTenant } from '@/server/db';
import { saveLogo, savePhone, saveSunat } from '@/server/domain/admin';
import { requestCorrection } from '@/server/domain/fiscal-annul';
import { updateFeatures } from '@/server/platform';
import { parseFeatures } from '@/shared/features';
import { defaultFormat, pdfFileName, sunatStatusText, type ReceiptData, type SaleFiscal } from '@/shared/receipt';
import { creditNoteDocument, renderPdf, saleDocument, type CreditNoteData } from '@/shared/receipt-pdf';
import { makeCertificate } from './certificates';
import { makeBusiness, makeProduct, makeRegister, makeUser, must, type Business } from './helpers';

const RUC = '20100070970';
const BUYER = '20131312955';
const issuer = { ruc: RUC, legalName: 'Importadora Andina S.A.C.', address: 'Av. Industrial 123, Ate, Lima' };
const settings = { legalName: 'Andina Repuestos', taxId: RUC, ticketFooter: 'Gracias por su compra', currency: 'PEN' };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const fiscal = (over: Partial<SaleFiscal> = {}): SaleFiscal => ({
  docType: '01', series: 'F001', number: 4, issueDate: '2026-12-31', buyerDocType: '6', buyerDocNumber: BUYER, buyerName: 'Acme SAC',
  taxable: 100, igv: 18, total: 118, hash: 'abc123hash=', status: 'ACCEPTED', annulled: false, test: null, issuer, ...over,
});
const sale = (over: Partial<ReceiptData> = {}): ReceiptData => ({
  series: 'T01-01', number: 7, occurredAt: '2026-12-31T20:05:00.000Z', user: 'Ana', branch: 'Principal', branchAddress: 'Jr. Comercio 45',
  customer: { name: 'Acme SAC', docNumber: BUYER, phone: '', email: '', address: 'Av. Cliente 9' },
  items: [{ description: 'Filtro de aceite', brand: 'Bosch', quantity: 2, unitPrice: 59, discount: 0, total: 118 }],
  subtotal: 118, discount: 0, total: 118, payments: [{ method: 'CASH', amount: 118 }], fiscal: fiscal(), ...over,
});

/** Texto dibujado en cada página: pdf-lib comprime los contenidos y escribe el texto en hexadecimal WinAnsi. */
async function read(bytes: Uint8Array) {
  const pdf = await PDFDocument.load(bytes);
  const latin = new TextDecoder('windows-1252');
  const raw = Buffer.from(bytes);
  let text = '';
  for (let at = raw.indexOf('stream\n'); at >= 0; at = raw.indexOf('stream\n', at + 7)) {
    if (raw.subarray(at - 3, at).toString() === 'end') continue;
    const end = raw.indexOf('endstream', at);
    let content: string;
    try { content = inflateSync(raw.subarray(at + 7, end)).toString('latin1'); } catch { continue; }
    for (const [, hex] of content.matchAll(/<([0-9A-Fa-f]*)> Tj/g)) text += `${latin.decode(Buffer.from(hex, 'hex'))}\n`;
  }
  return { text, pages: pdf.getPageCount(), size: pdf.getPage(0).getSize(), title: pdf.getTitle() };
}
const render = async (data: ReceiptData, format: 'a4' | 'ticket', logo?: string) => read(await renderPdf(saleDocument({ data, settings }), format, logo));

describe('PDF: contenido y formatos', () => {
  it('factura A4: emisor, numeración, estado, cliente, detalle, totales y leyendas', async () => {
    const pdf = await render(sale(), 'a4', PNG);
    for (const expected of [
      'Andina Repuestos', 'Razón social: Importadora Andina S.A.C.', `RUC ${RUC}`, 'Domicilio fiscal: Av. Industrial 123, Ate, Lima',
      'FACTURA ELECTRÓNICA', 'F001-00000004', '31/12/2026 15:05', 'Soles (PEN)', 'Aceptada por SUNAT', 'Acme SAC', BUYER, 'Av. Cliente 9',
      'Filtro de aceite', 'Marca: Bosch', '59.00', 'Subtotal', 'IGV (18%)', 'TOTAL', 'Resumen: abc123hash=', 'Representación impresa de la FACTURA ELECTRÓNICA.',
    ]) expect(pdf.text).toContain(expected);
    expect(pdf.size.width).toBeCloseTo(595.28, 1);
    expect(pdf.size.height).toBeCloseTo(841.89, 1);
    expect(pdf.title).toBe('FACTURA ELECTRÓNICA F001-00000004');
  });

  it('ticket de 80 mm: mismo contenido y alto según las líneas', async () => {
    const boleta = sale({ fiscal: fiscal({ docType: '03', series: 'B001', buyerDocType: '1', buyerDocNumber: '45678912', buyerName: 'Juan Pérez', status: 'QUEUED', hash: null }) });
    const short = await render(boleta, 'ticket');
    expect(short.size.width).toBeCloseTo(226.77, 1);
    expect(short.pages).toBe(1);
    for (const expected of ['BOLETA DE VENTA ELECTRÓNICA', 'B001-00000004', 'Pendiente de envío a SUNAT', 'DNI: 45678912', 'Gracias por su compra']) expect(short.text).toContain(expected);
    const long = await render({ ...boleta, items: Array.from({ length: 40 }, (_, i) => ({ description: `Repuesto ${i}`, quantity: 1, unitPrice: 1, discount: 0, total: 1 })) }, 'ticket');
    expect(long.pages).toBe(1);
    expect(long.size.height).toBeGreaterThan(short.size.height + 500);
  });

  it('A4 con muchas líneas pasa de página, repite los títulos y numera', async () => {
    const pdf = await render(sale({ items: Array.from({ length: 90 }, (_, i) => ({ description: `Repuesto ${i}`, quantity: 1, unitPrice: 1, discount: 0, total: 1 })) }), 'a4');
    expect(pdf.pages).toBeGreaterThan(1);
    expect(pdf.text.match(/^Descripción$/gm)!.length).toBe(pdf.pages);
    expect(pdf.text).toContain('Repuesto 89');
  });

  it('comprobante interno: sin valor tributario, sin IGV ni estado SUNAT ni razón social', async () => {
    const pdf = await render(sale({ fiscal: null, status: 'VOIDED' }), 'ticket');
    for (const expected of ['COMPROBANTE INTERNO', 'T01-01-000007', 'VENTA ANULADA', 'Documento sin valor tributario.']) expect(pdf.text).toContain(expected);
    expect(pdf.text).not.toMatch(/IGV|Estado SUNAT|Razón social|undefined|null/);
  });

  it('emojis y otros alfabetos no rompen el PDF; un logo dañado o no admitido se omite', async () => {
    const data = sale({ items: [{ description: 'Llave 🔧 中文 ñandú', quantity: 1, unitPrice: 118, discount: 0, total: 118 }] });
    for (const logo of ['data:image/png;base64,AAAA', 'data:image/webp;base64,AAAA', undefined]) {
      expect((await render(data, 'a4', logo)).text).toContain('Llave ? ?? ñandú');
    }
  });

  it('nota de crédito: comprobante que modifica, motivo y estado', async () => {
    const note: CreditNoteData = {
      series: 'FC01', number: 2, issueDate: '2026-12-31', createdAt: '2026-12-31T20:05:00.000Z', status: 'QUEUED', test: 'BETA', issuer,
      buyerDocType: '6', buyerDocNumber: BUYER, buyerName: 'Acme SAC', reference: 'F001-00000004', reason: 'Devolución por ítem',
      lines: [{ description: 'Filtro de aceite', quantity: 1, total: 59 }], taxable: 50, igv: 9, total: 59, hash: null,
    };
    const pdf = await read(await renderPdf(creditNoteDocument({ note, settings }), 'a4'));
    for (const expected of ['NOTA DE CRÉDITO ELECTRÓNICA', 'FC01-00000002', 'F001-00000004', 'Devolución por ítem', 'PRUEBA EN SUNAT BETA', 'Pendiente de envío a SUNAT', '59.00']) expect(pdf.text).toContain(expected);
  });

  it('nombre de archivo, formato por defecto y texto del estado', () => {
    expect(pdfFileName('F001-00000004')).toBe('F001-00000004.pdf');
    expect(pdfFileName('../T01 01"x')).toBe('_T01_01_x.pdf');
    expect([defaultFormat('01'), defaultFormat('07'), defaultFormat('03'), defaultFormat(undefined)]).toEqual(['a4', 'a4', 'ticket', 'ticket']);
    expect(sunatStatusText('ACCEPTED')).toBe('Aceptada por SUNAT');
    expect(sunatStatusText('ERROR')).toBe('Pendiente de envío a SUNAT');
    expect(sunatStatusText('ACCEPTED', true)).toBe('Anulada ante SUNAT');
  });
});

describe('PDF: rutas y autorización', () => {
  let b: Business, register: Awaited<ReturnType<typeof makeRegister>>, variant: string, saleId: string, facturaId: string;
  const admin = async () => (await authenticate(b.adminAuth.token)).ctx!;
  const get = async (path: string, token?: string) => {
    const [pathname] = path.split('?');
    const res = await dispatch(routes, new NextRequest(`http://localhost/api/${path}`, { headers: token ? { cookie: `sid=${token}` } : {} }), pathname.split('/'));
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { status: res.status, type: res.headers.get('content-type'), disposition: res.headers.get('content-disposition'), cache: res.headers.get('cache-control'), bytes };
  };
  const documentsOf = (id: string) => withTenant(b.tenantId, (tx) => tx.electronicDocument.findMany({ where: { tenantId: b.tenantId, saleId: id }, orderBy: { createdAt: 'asc' } }));

  beforeAll(async () => {
    b = await makeBusiness({ sunat: true });
    const cert = makeCertificate();
    await saveSunat(await admin(), { ruc: RUC, solUser: 'MODDATOS', solPassword: 'clave-sol-de-prueba', certificateBase64: cert.base64, certificatePassword: cert.password, environment: 'BETA', legalName: 'Importadora SAC', address: issuer.address });
    await saveLogo(await admin(), { logo: PNG });
    await savePhone(await admin(), { branchId: '', phone: '987654321' });
    variant = await makeProduct(b, { brand: 'Bosch' });
    register = await makeRegister(await admin(), b.main);
    const factura = register.sale(variant, 2, 50, { fiscalDoc: 'FACTURA', customer: { id: randomUUID(), name: 'Acme SAC', docNumber: BUYER, phone: '', email: '', address: 'Av. Cliente 9' } });
    await must(await admin(), register.deviceKey, 'sale.create', factura);
    saleId = factura.saleId;
    facturaId = (await documentsOf(saleId))[0].id;
  });
  afterAll(disconnect);

  it('venta y comprobante SUNAT: PDF adjunto con el número como nombre', async () => {
    for (const path of [`sales/${saleId}/pdf`, `sunat/documents/${facturaId}/pdf`]) {
      const res = await get(path, b.adminAuth.token);
      expect(res).toMatchObject({ status: 200, type: 'application/pdf', disposition: 'attachment; filename="F001-00000001.pdf"', cache: 'no-store' });
      const pdf = await read(res.bytes);
      for (const expected of ['FACTURA ELECTRÓNICA', `RUC ${RUC}`, 'Importadora SAC', 'Marca: Bosch', 'Tel.: 987654321', 'Acme SAC', 'Av. Cliente 9']) expect(pdf.text).toContain(expected);
      expect(pdf.size.width).toBeCloseTo(595.28, 1);
    }
    expect((await read((await get(`sales/${saleId}/pdf?format=ticket`, b.adminAuth.token)).bytes)).size.width).toBeCloseTo(226.77, 1);
    expect((await get(`sales/${saleId}/pdf?format=carta`, b.adminAuth.token)).status).toBe(400);
  });

  it('sin sesión, otro negocio y un id inexistente no obtienen nada', async () => {
    const other = await makeBusiness({ sunat: true });
    for (const path of [`sales/${saleId}/pdf`, `sunat/documents/${facturaId}/pdf`]) {
      expect((await get(path)).status).toBe(401);
      const foreign = await get(path, other.adminAuth.token);
      expect(foreign.status).toBe(404);
      expect(foreign.type).toContain('application/json');
    }
    expect((await get(`sales/${randomUUID()}/pdf`, b.adminAuth.token)).status).toBe(404);
  });

  it('un vendedor solo descarga sus ventas, en su sucursal, y no entra a Comprobantes SUNAT', async () => {
    const seller = await makeUser(await admin(), 'SELLER', [b.main]);
    expect((await get(`sales/${saleId}/pdf`, seller.token)).status).toBe(403);
    const own = await makeRegister(seller.ctx!, b.main);
    const mine = own.sale(variant, 1, 50);
    await must(seller.ctx!, own.deviceKey, 'sale.create', mine);
    const res = await get(`sales/${mine.saleId}/pdf`, seller.token);
    expect(res.status).toBe(200);
    expect((await read(res.bytes)).text).toContain('COMPROBANTE INTERNO');
    expect((await get(`sunat/documents/${facturaId}/pdf`, seller.token)).status).toBe(403);
    const elsewhere = await makeUser(await admin(), 'SELLER', [b.second]);
    expect((await get(`sales/${mine.saleId}/pdf`, elsewhere.token)).status).toBe(403);
  });

  it('la nota de crédito se descarga desde Comprobantes', async () => {
    await withTenant(b.tenantId, (tx) => tx.electronicDocument.update({ where: { id: facturaId }, data: { status: 'ACCEPTED', acceptedAt: new Date() } }));
    await requestCorrection(await admin(), facturaId, { type: 'CREDIT', requestId: randomUUID(), reason: 'Precio mal calculado', amount: 10 });
    const note = (await documentsOf(saleId)).find((d) => d.docType === '07')!;
    const res = await get(`sunat/documents/${note.id}/pdf`, b.adminAuth.token);
    expect(res).toMatchObject({ status: 200, disposition: 'attachment; filename="FC01-00000001.pdf"' });
    const pdf = await read(res.bytes);
    for (const expected of ['NOTA DE CRÉDITO ELECTRÓNICA', 'F001-00000001', 'Precio mal calculado', 'Acme SAC', 'Av. Cliente 9', '10.00']) expect(pdf.text).toContain(expected);
  });

  it('un comprobante que nunca se declaró no se imprime con número fiscal', async () => {
    const sold = register.sale(variant, 1, 50, { fiscalDoc: 'BOLETA' });
    await must(await admin(), register.deviceKey, 'sale.create', sold);
    await must(await admin(), register.deviceKey, 'sale.void', { saleId: sold.saleId, reason: 'Cliente desiste', cashSessionId: register.cashSessionId });
    const [doc] = await documentsOf(sold.saleId);
    expect(doc.status).toBe('VOIDED');
    expect((await get(`sunat/documents/${doc.id}/pdf`, b.adminAuth.token)).status).toBe(409);
    const text = (await read((await get(`sales/${sold.saleId}/pdf`, b.adminAuth.token)).bytes)).text;
    expect(text).toContain('COMPROBANTE INTERNO');
    expect(text).toContain('VENTA ANULADA');
  });

  it('con la función o el módulo apagados las rutas rechazan', async () => {
    await updateFeatures(b.root, b.tenantId, parseFeatures({ sunat: false }));
    expect((await get(`sunat/documents/${facturaId}/pdf`, b.adminAuth.token)).status).toBe(403);
    await updateFeatures(b.root, b.tenantId, parseFeatures({ sunat: true, modules: { pos: false } }));
    expect((await get(`sales/${saleId}/pdf`, b.adminAuth.token)).status).toBe(403);
  });
});
