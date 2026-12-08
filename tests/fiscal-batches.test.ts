import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatch } from '@/server/api/http';
import { routes } from '@/server/api/routes';
import { authenticate } from '@/server/auth';
import { disconnect, withTenant } from '@/server/db';
import { saveSunat } from '@/server/domain/admin';
import { requestCorrection, withinVoidWindow } from '@/server/domain/fiscal-annul';
import { batchFile, listBatches, sendThenPoll } from '@/server/domain/fiscal-batches';
import { assertCronSecret, runSunatCron } from '@/server/domain/fiscal-cron';
import { dispatchPending, listDocuments } from '@/server/domain/fiscal-emit';
import { updateFeatures } from '@/server/platform';
import { buildSummaryXml, buildVoidedXml } from '@/server/sunat/batches';
import { loadCertificate } from '@/server/sunat/certificate';
import type { InvoiceDocument, SummaryBatch, VoidedBatch } from '@/server/sunat/provider';
import { signXml, verifySignature } from '@/server/sunat/sign';
import { buildCreditNoteXml } from '@/server/sunat/ubl';
import { unzip, zipSingle } from '@/server/sunat/zip';
import { startSupport } from '@/server/support';
import { parseFeatures } from '@/shared/features';
import { annulmentLabel } from '@/shared/fiscal-docs';
import { addDays, todayISO } from '@/shared/stock';
import { makeCertificate, type TestCertificate } from './certificates';
import { makeBusiness, makeProduct, makeRegister, makeUser, must, stockOf, type Business } from './helpers';

const RUC = '20100070970';
const BUYER = '20131312955';
const ISSUER = { ruc: RUC, legalName: 'Importadora & Cía SAC' };

describe('XML de nota de crédito, resumen diario y baja', () => {
  const cert = makeCertificate();
  const key = loadCertificate(cert.base64, cert.password);
  const summary: SummaryBatch = {
    kind: 'SUMMARY', idempotencyKey: 'x', environment: 'BETA', issuer: ISSUER, name: 'RC-20261207-1', issueDate: '2026-12-07', referenceDate: '2026-12-06', currency: 'PEN',
    lines: [
      { type: '03', id: 'B001-1', buyer: { docType: '0', docNumber: '' }, action: 'ADD', total: 118, taxable: 100, igv: 18 },
      { type: '03', id: 'B001-2', buyer: { docType: '1', docNumber: '12345678' }, action: 'VOID', total: 59, taxable: 50, igv: 9 },
      { type: '07', id: 'BC01-1', buyer: { docType: '0', docNumber: '' }, action: 'ADD', total: 11.8, taxable: 10, igv: 1.8, ref: { id: 'B001-1', type: '03' } },
    ],
  };
  const voided: VoidedBatch = {
    kind: 'VOID', idempotencyKey: 'x', environment: 'BETA', issuer: ISSUER, name: 'RA-20261207-1', issueDate: '2026-12-07', referenceDate: '2026-12-05', currency: 'PEN',
    lines: [{ type: '01', series: 'F001', number: 7, reason: 'Error <en> el pedido' }],
  };

  it('resumen: altas, anulaciones (estado 3) y notas con su referencia, firmado', () => {
    const xml = buildSummaryXml(summary);
    expect(xml).toContain('<cbc:ID>RC-20261207-1</cbc:ID><cbc:ReferenceDate>2026-12-06</cbc:ReferenceDate><cbc:IssueDate>2026-12-07</cbc:IssueDate>');
    expect(xml.match(/<sac:SummaryDocumentsLine>/g)).toHaveLength(3);
    // Cada línea declara la tasa junto al tributo 1000 (sin ella SUNAT responde 2992).
    expect(xml.match(/<cac:TaxCategory><cbc:Percent>18\.00<\/cbc:Percent><cac:TaxScheme><cbc:ID>1000</g)).toHaveLength(3);
    expect(xml.match(/<cbc:ConditionCode>3<\/cbc:ConditionCode>/g)).toHaveLength(1);
    expect(xml.match(/<cbc:ConditionCode>1<\/cbc:ConditionCode>/g)).toHaveLength(2);
    expect(xml).toContain('<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>B001-1</cbc:ID>');
    expect(xml.match(/<cac:AccountingCustomerParty>/g)).toHaveLength(1); // solo la línea con documento
    expect(xml).toContain('Importadora &amp; Cía SAC');
    const signed = signXml(xml, key);
    expect(verifySignature(signed.xml, key.certificatePem)).toBe(true);
    expect(verifySignature(signed.xml.replace('118.00', '18.00'), key.certificatePem)).toBe(false);
  });

  it('comunicación de baja: serie, número y motivo escapado, firmada', () => {
    const xml = buildVoidedXml(voided);
    expect(xml).toContain('<sac:DocumentSerialID>F001</sac:DocumentSerialID><sac:DocumentNumberID>7</sac:DocumentNumberID>');
    expect(xml).toContain('<sac:VoidReasonDescription>Error &lt;en&gt; el pedido</sac:VoidReasonDescription>');
    expect(verifySignature(signXml(xml, key).xml, key.certificatePem)).toBe(true);
  });

  it('nota de crédito: motivo, comprobante que modifica y líneas, firmada', () => {
    const doc: InvoiceDocument = {
      idempotencyKey: 'x', environment: 'BETA', issuer: { ...ISSUER, address: '', ubigeo: '', email: '' }, type: '07', series: 'FC01', number: 1, issueDate: '2026-12-07', issueTime: '10:00:00', currency: 'PEN',
      buyer: { docType: '6', docNumber: BUYER, name: 'Cliente' }, payment: { type: 'Contado' },
      note: { reasonCode: '07', reasonText: 'Devolución por ítem', refId: 'F001-1', refType: '01' },
      items: [{ sku: 'A', description: 'Galleta', quantity: 1, unitPrice: 59, total: 59, taxable: 50, igv: 9, unitValue: 50, unitPriceWithTax: 59 }],
      totals: { taxable: 50, igv: 9, total: 59 },
    };
    const xml = buildCreditNoteXml(doc);
    expect(xml).toContain('<cac:DiscrepancyResponse><cbc:ReferenceID>F001-1</cbc:ReferenceID><cbc:ResponseCode>07</cbc:ResponseCode>');
    expect(xml).toContain('<cbc:DocumentTypeCode>01</cbc:DocumentTypeCode></cac:InvoiceDocumentReference>');
    expect(xml).toContain('<cac:CreditNoteLine><cbc:ID>1</cbc:ID><cbc:CreditedQuantity unitCode="NIU">1</cbc:CreditedQuantity>');
    expect(xml).not.toContain('PaymentTerms');
    expect(xml).toContain('<cac:TaxCategory><cbc:Percent>18.00</cbc:Percent><cbc:TaxExemptionReasonCode>10</cbc:TaxExemptionReasonCode>');
    expect(verifySignature(signXml(xml, key).xml, key.certificatePem)).toBe(true);
  });

  it('el plazo de baja es de 7 días desde la aceptación', () => {
    const at = (days: number) => ({ acceptedAt: new Date(`${addDays(todayISO(), -days)}T15:00:00Z`), issueDate: null, createdAt: new Date() });
    expect(withinVoidWindow(at(0))).toBe(true);
    expect(withinVoidWindow(at(7))).toBe(true);
    expect(withinVoidWindow(at(8))).toBe(false);
    expect(annulmentLabel('PENDING', 'BAJA')).toContain('comunicación de baja');
    expect(annulmentLabel('NONE', null)).toBe('');
  });
});

describe('cron, resumen diario, bajas y notas (SUNAT simulado localmente)', () => {
  let b: Business, v: string, cert: TestCertificate, server: http.Server, url: string;
  let register: Awaited<ReturnType<typeof makeRegister>>;
  const calls: { action: string; fileName: string; xml: string }[] = [];
  const tickets = new Map<string, string>();
  const NS = 'xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"';
  const cdr = (id: string, code = '0', description = 'Aceptado') => zipSingle(`R-${RUC}-${id}.xml`, Buffer.from(
    `<?xml version="1.0"?><ar:ApplicationResponse xmlns:ar="urn:oasis:names:specification:ubl:schema:xsd:ApplicationResponse-2" ${NS}><cac:DocumentResponse><cac:Response><cbc:ReferenceID>${id}</cbc:ReferenceID><cbc:ResponseCode>${code}</cbc:ResponseCode><cbc:Description>${description}</cbc:Description></cac:Response><cac:DocumentReference><cbc:ID>${id}</cbc:ID></cac:DocumentReference></cac:DocumentResponse></ar:ApplicationResponse>`)).toString('base64');
  const soap = (inner: string) => `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>${inner}</s:Body></s:Envelope>`;
  /** Comportamiento configurable del servidor simulado. */
  const behaviour = {
    summaryDown: false,
    status: (_name: string): { code: number; cdrCode?: string } => ({ code: 0, cdrCode: '0' }),
    bill: (): string => '0',
  };
  const reset = () => { behaviour.summaryDown = false; behaviour.status = () => ({ code: 0, cdrCode: '0' }); behaviour.bill = () => '0'; };

  const admin = async () => (await authenticate(b.adminAuth.token)).ctx!;
  const configure = async (over: object = {}) => saveSunat(await admin(), {
    ruc: RUC, solUser: 'MODDATOS', solPassword: 'clave-sol-de-prueba', certificateBase64: cert.base64, certificatePassword: cert.password, environment: 'BETA', legalName: 'Importadora SAC', autoSend: false, ...over,
  });
  const factura = () => ({ fiscalDoc: 'FACTURA', customer: { id: randomUUID(), name: 'Acme SAC', docNumber: BUYER, phone: '', email: '' } });
  const sell = async (kind: 'BOLETA' | 'FACTURA' = 'BOLETA', quantity = 2) => {
    const sale = register.sale(v, quantity, 50, kind === 'FACTURA' ? factura() : { fiscalDoc: 'BOLETA' });
    await must(await admin(), register.deviceKey, 'sale.create', sale);
    return sale.saleId;
  };
  const docs = (saleId: string) => withTenant(b.tenantId, (tx) => tx.electronicDocument.findMany({ where: { saleId }, orderBy: { createdAt: 'asc' } }));
  const original = async (saleId: string) => (await docs(saleId))[0];
  const note = async (saleId: string) => (await docs(saleId)).find((d) => d.docType === '07')!;
  const batches = () => withTenant(b.tenantId, (tx) => tx.electronicBatch.findMany({ orderBy: { createdAt: 'asc' } }));
  const lastBatch = async () => (await batches()).at(-1)!;
  const run = async () => dispatchPending(await admin(), 100);
  const voidSale = async (saleId: string) => must(await admin(), register.deviceKey, 'sale.void', { saleId, reason: 'Cliente desiste', cashSessionId: register.cashSessionId });
  const giveBack = async (saleId: string, quantity: number) => {
    const item = await withTenant(b.tenantId, (tx) => tx.saleItem.findFirstOrThrow({ where: { saleId } }));
    await must(await admin(), register.deviceKey, 'sale.return', { returnId: randomUUID(), saleId, reason: 'Empaque dañado', refundMethod: 'CASH', cashSessionId: register.cashSessionId, items: [{ saleItemId: item.id, quantity }] });
  };
  const age = (documentId: string, days: number) => withTenant(b.tenantId, (tx) => tx.electronicDocument.update({ where: { id: documentId }, data: { acceptedAt: new Date(Date.now() - days * 86_400_000), issueDate: new Date(`${addDays(todayISO(), -days)}T00:00:00Z`) } }));

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const pick = (tag: string) => new RegExp(`<(?:\\w+:)?${tag}>([^<]*)<`).exec(raw)?.[1] ?? '';
        const action = String(req.headers.soapaction);
        const content = pick('contentFile');
        const xml = content ? unzip(Buffer.from(content, 'base64'))[0].data.toString('utf8') : '';
        const fileName = pick('fileName');
        calls.push({ action, fileName, xml });
        const send = (status: number, body: string) => { res.writeHead(status, { 'Content-Type': 'text/xml' }); res.end(body); };
        if (action === 'urn:sendSummary') {
          if (behaviour.summaryDown) return send(503, 'caído');
          const ticket = `${Date.now()}${tickets.size}`;
          tickets.set(ticket, fileName.replace(`${RUC}-`, '').replace('.zip', ''));
          return send(200, soap(`<br:sendSummaryResponse xmlns:br="http://service.sunat.gob.pe"><ticket>${ticket}</ticket></br:sendSummaryResponse>`));
        }
        if (action === 'urn:getStatus') {
          const name = tickets.get(pick('ticket'))!;
          const r = behaviour.status(name);
          const file = r.code === 98 ? '' : `<content>${cdr(name, r.cdrCode ?? '0', r.cdrCode && r.cdrCode !== '0' ? 'Error en el resumen' : 'Aceptado')}</content>`;
          return send(200, soap(`<br:getStatusResponse xmlns:br="http://service.sunat.gob.pe"><status><statusCode>${r.code}</statusCode>${file}</status></br:getStatusResponse>`));
        }
        const id = /<cbc:ID>([BF][A-Z0-9]{3}-\d+)<\/cbc:ID>/.exec(xml)![1];
        const code = behaviour.bill();
        return send(200, soap(`<br:sendBillResponse xmlns:br="http://service.sunat.gob.pe"><applicationResponse>${cdr(id, code, code === '0' ? 'Aceptado' : 'Rechazado')}</applicationResponse></br:sendBillResponse>`));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/billService`;
    b = await makeBusiness({ sunat: true });
    v = await makeProduct(b, { stock: 1000, price: 50 });
    cert = makeCertificate();
    await configure();
    register = await makeRegister(await admin(), b.main);
    Object.assign(process.env, { SUNAT_MODE: 'sunat', SUNAT_SOAP_URL: url });
  });
  afterAll(async () => {
    for (const k of ['SUNAT_MODE', 'SUNAT_SOAP_URL', 'SUNAT_ALLOW_PRODUCTION', 'CRON_SECRET']) delete process.env[k];
    await new Promise<void>((r) => server.close(() => r()));
    await disconnect();
  });

  describe('resumen diario de boletas', () => {
    it('agrupa las boletas en un resumen, guarda el ticket y espera la constancia', async () => {
      reset(); calls.length = 0;
      const a = await sell();
      const c = await sell();
      behaviour.status = () => ({ code: 98 });
      await run();
      expect(calls.filter((x) => x.action === 'urn:sendBill')).toHaveLength(0); // las boletas no van una a una
      const sent = calls.find((x) => x.action === 'urn:sendSummary')!;
      expect(sent.fileName).toMatch(new RegExp(`^${RUC}-RC-${todayISO().replaceAll('-', '')}-1\\.zip$`));
      expect(sent.xml.match(/<sac:SummaryDocumentsLine>/g)).toHaveLength(2);
      const batch = await lastBatch();
      expect(batch).toMatchObject({ kind: 'SUMMARY', status: 'PENDING', environment: 'BETA' });
      expect(batch.ticket).toBeTruthy();
      expect(await original(a)).toMatchObject({ status: 'IN_BATCH', batchId: batch.id });

      behaviour.status = () => ({ code: 0, cdrCode: '0' });
      await run();
      expect(calls.filter((x) => x.action === 'urn:sendSummary')).toHaveLength(1); // no se genera otro mientras espera
      for (const sale of [a, c]) expect(await original(sale)).toMatchObject({ status: 'ACCEPTED', batchId: null, cdrCode: '0' });
      expect(await lastBatch()).toMatchObject({ status: 'ACCEPTED', cdrCode: '0' });
      const files = await listBatches(await admin());
      expect(files[0]).toMatchObject({ documents: 2, hasCdr: true, canRetry: false });
      expect(unzip((await batchFile(await admin(), batch.id, 'cdr')).data)[0].name).toMatch(/^R-/);
      expect((await batchFile(await admin(), batch.id, 'xml')).data.toString()).toContain('SummaryDocuments');
    });

    it('si el resumen se rechaza, sus boletas se informan por separado y solo cae la defectuosa', async () => {
      reset(); calls.length = 0;
      const a = await sell();
      const c = await sell();
      behaviour.status = () => ({ code: 99, cdrCode: '2335' });
      await run();
      for (const sale of [a, c]) expect(await original(sale)).toMatchObject({ status: 'QUEUED', solo: true, batchId: null });
      const bad = `${(await original(a)).series}-${(await original(a)).number}`;
      behaviour.status = (name) => (calls.find((x) => x.fileName === `${RUC}-${name}.zip`)!.xml.includes(`<cbc:ID>${bad}</cbc:ID>`) ? { code: 99, cdrCode: '2335' } : { code: 0, cdrCode: '0' });
      await run();
      expect(await original(a)).toMatchObject({ status: 'REJECTED' });
      expect(await original(c)).toMatchObject({ status: 'ACCEPTED' });
    });

    it('si no se supo si llegó, reenvía exactamente el mismo resumen sin crear otro', async () => {
      reset(); calls.length = 0;
      const a = await sell();
      behaviour.summaryDown = true;
      await run();
      const batch = await lastBatch();
      expect(batch).toMatchObject({ status: 'ERROR', ticket: null });
      expect(batch.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
      const count = (await batches()).length;
      behaviour.summaryDown = false;
      await sendThenPoll(await admin(), batch.id);
      expect((await batches()).length).toBe(count);
      const sends = calls.filter((x) => x.action === 'urn:sendSummary');
      expect(sends).toHaveLength(2);
      expect(sends[0].xml).toBe(sends[1].xml);
      expect(await original(a)).toMatchObject({ status: 'ACCEPTED' });
    });
  });

  describe('anulación y corrección sin borrar historial', () => {
    it('boleta aceptada: anular la venta devuelve stock una vez y la informa anulada (estado 3)', async () => {
      reset();
      const sale = await sell('BOLETA', 3);
      await run();
      const stock = await stockOf(b.tenantId, b.main, v);
      await voidSale(sale);
      expect(await stockOf(b.tenantId, b.main, v)).toBe(stock + 3);
      expect(await original(sale)).toMatchObject({ status: 'ACCEPTED', annulment: 'PENDING', annulmentKind: 'RESUMEN' });
      calls.length = 0;
      await run();
      expect(calls.find((x) => x.action === 'urn:sendSummary')!.xml).toContain('<cbc:ConditionCode>3</cbc:ConditionCode>');
      expect(await original(sale)).toMatchObject({ status: 'ACCEPTED', annulment: 'DONE' });
      expect(await stockOf(b.tenantId, b.main, v)).toBe(stock + 3); // la baja no vuelve a mover inventario
      expect(await docs(sale)).toHaveLength(1);
    });

    it('factura aceptada dentro del plazo: Comunicación de Baja con su ticket', async () => {
      reset();
      const sale = await sell('FACTURA');
      await run();
      expect(await original(sale)).toMatchObject({ status: 'ACCEPTED' });
      await voidSale(sale);
      calls.length = 0;
      behaviour.status = () => ({ code: 98 });
      await run();
      const sent = calls.find((x) => x.action === 'urn:sendSummary')!;
      expect(sent.fileName).toContain(`-RA-${todayISO().replaceAll('-', '')}-`);
      expect(sent.xml).toContain('<sac:VoidReasonDescription>Cliente desiste</sac:VoidReasonDescription>');
      expect(await original(sale)).toMatchObject({ annulment: 'SENT' });
      behaviour.status = () => ({ code: 0, cdrCode: '0' });
      await run();
      expect(await original(sale)).toMatchObject({ status: 'ACCEPTED', annulment: 'DONE', annulmentKind: 'BAJA' });
      expect(await lastBatch()).toMatchObject({ kind: 'VOID', status: 'ACCEPTED' });
    });

    it('una baja rechazada queda marcada y se puede anular con nota de crédito', async () => {
      reset();
      const sale = await sell('FACTURA');
      await run();
      await voidSale(sale);
      behaviour.status = () => ({ code: 99, cdrCode: '2375' });
      await run();
      expect(await original(sale)).toMatchObject({ status: 'ACCEPTED', annulment: 'FAILED' });
      reset();
      const d = await original(sale);
      expect((await listDocuments(await admin())).find((x) => x.id === d.id)!.canAnnul).toBe(true);
      await requestCorrection(await admin(), d.id, { type: 'ANNUL', reason: 'Anular con nota' });
      await run();
      expect(await note(sale)).toMatchObject({ status: 'ACCEPTED', reasonCode: '01' });
      expect(await original(sale)).toMatchObject({ annulment: 'DONE', annulmentKind: 'NOTA_CREDITO' });
    });

    it('fuera del plazo se anula con nota de crédito por el total, sin tocar el original', async () => {
      reset();
      const sale = await sell('FACTURA');
      await run();
      const d = await original(sale);
      await age(d.id, 10);
      await voidSale(sale);
      expect(await note(sale)).toMatchObject({ docType: '07', series: 'FC01', reasonCode: '01', refDocumentId: d.id, status: 'QUEUED' });
      expect(Number((await note(sale)).total)).toBe(100);
      calls.length = 0;
      await run();
      expect(calls.find((x) => x.action === 'urn:sendBill')!.xml).toContain('<CreditNote ');
      expect(await original(sale)).toMatchObject({ status: 'ACCEPTED', annulment: 'DONE', annulmentKind: 'NOTA_CREDITO' });
      expect(await docs(sale)).toHaveLength(2);
    });

    it('devoluciones: nota de crédito por lo devuelto, parcial y luego el resto, sin duplicar stock', async () => {
      reset();
      const sale = await sell('FACTURA', 3);
      await run();
      const stock = await stockOf(b.tenantId, b.main, v);
      await giveBack(sale, 1);
      expect(await stockOf(b.tenantId, b.main, v)).toBe(stock + 1);
      expect(await note(sale)).toMatchObject({ reasonCode: '07', status: 'QUEUED' });
      expect(Number((await note(sale)).total)).toBe(50);
      await run();
      await giveBack(sale, 2);
      const notes = (await docs(sale)).filter((d) => d.docType === '07');
      expect(notes).toHaveLength(2);
      expect(notes[1]).toMatchObject({ reasonCode: '06', number: notes[0].number! + 1 }); // con esta se completa la devolución total
      await run();
      expect((await docs(sale)).map((d) => d.status)).toEqual(['ACCEPTED', 'ACCEPTED', 'ACCEPTED']);
      expect(await stockOf(b.tenantId, b.main, v)).toBe(stock + 3);
      expect((await listDocuments(await admin())).find((x) => x.id === notes[0].refDocumentId)!).toMatchObject({ canCredit: false, available: 0 });
    });

    it('nota de una boleta: viaja en el resumen con la referencia', async () => {
      reset();
      const sale = await sell('BOLETA', 2);
      await run();
      await giveBack(sale, 1);
      calls.length = 0;
      await run();
      const xml = calls.find((x) => x.action === 'urn:sendSummary')!.xml;
      const d = await original(sale);
      expect(xml).toContain('<cbc:DocumentTypeCode>07</cbc:DocumentTypeCode>');
      expect(xml).toContain(`<cac:InvoiceDocumentReference><cbc:ID>${d.series}-${d.number}</cbc:ID>`);
      expect(await note(sale)).toMatchObject({ series: 'BC01', status: 'ACCEPTED' });
    });

    it('una nota espera a que su comprobante sea aceptado y se descarta si este es rechazado', async () => {
      reset();
      const sale = await sell('FACTURA', 2);
      behaviour.bill = () => '2335';
      await giveBack(sale, 1); // devuelta antes de enviar
      expect((await note(sale)).status).toBe('QUEUED');
      calls.length = 0;
      await run();
      expect(await original(sale)).toMatchObject({ status: 'REJECTED' });
      await run();
      expect((await note(sale)).status).toBe('VOIDED');
      expect(calls.filter((x) => x.xml.includes('<CreditNote '))).toHaveLength(0);
    });

    it('anular antes de enviar no declara nada', async () => {
      reset();
      const sale = await sell('BOLETA');
      await voidSale(sale);
      calls.length = 0;
      await run();
      expect(await original(sale)).toMatchObject({ status: 'VOIDED', annulment: 'NONE' });
      expect(calls).toHaveLength(0);
    });

    it('nota manual por importe: con tope, una sola vez por solicitud y sin mover stock', async () => {
      reset();
      const sale = await sell('FACTURA', 2);
      const d = await original(sale);
      await expect(requestCorrection(await admin(), d.id, { type: 'CREDIT', requestId: randomUUID(), amount: 10, reason: 'Descuento' })).rejects.toMatchObject({ status: 409 });
      await run();
      await expect(requestCorrection(await admin(), d.id, { type: 'ANNUL', reason: 'Sin anular venta' })).rejects.toThrow(/Anula primero la venta/);
      await expect(requestCorrection(await admin(), d.id, { type: 'CREDIT', requestId: randomUUID(), amount: 100.01, reason: 'Exceso' })).rejects.toThrow(/no puede superar/);
      const stock = await stockOf(b.tenantId, b.main, v);
      const requestId = randomUUID();
      await requestCorrection(await admin(), d.id, { type: 'CREDIT', requestId, amount: 30, reason: 'Descuento posterior' });
      await requestCorrection(await admin(), d.id, { type: 'CREDIT', requestId, amount: 30, reason: 'Descuento posterior' }); // doble clic
      expect((await docs(sale)).filter((x) => x.docType === '07')).toHaveLength(1);
      await expect(requestCorrection(await admin(), d.id, { type: 'CREDIT', requestId: randomUUID(), amount: 71, reason: 'Otra' })).rejects.toThrow(/no puede superar/);
      expect(await stockOf(b.tenantId, b.main, v)).toBe(stock);
      await run();
      expect(await note(sale)).toMatchObject({ reasonCode: '09', status: 'ACCEPTED' });
    });
  });

  describe('casos borde de anulación y de filas anteriores', () => {
    it('anular una venta con nota previa acredita solo el saldo, nunca de más', async () => {
      reset();
      const sale = await sell('FACTURA', 2);
      await run();
      const d = await original(sale);
      await requestCorrection(await admin(), d.id, { type: 'CREDIT', requestId: randomUUID(), amount: 30, reason: 'Descuento' });
      await run();
      await voidSale(sale);
      const notes = (await docs(sale)).filter((x) => x.docType === '07');
      expect(notes.map((n) => Number(n.total))).toEqual([30, 70]);
      await run();
      expect(await original(sale)).toMatchObject({ annulment: 'DONE', annulmentKind: 'NOTA_CREDITO' });
    });

    it('una nota que nunca salió se descarta y la venta se anula por baja', async () => {
      reset();
      const sale = await sell('FACTURA', 2);
      await run();
      await requestCorrection(await admin(), (await original(sale)).id, { type: 'CREDIT', requestId: randomUUID(), amount: 30, reason: 'Descuento' });
      await voidSale(sale);
      expect((await note(sale)).status).toBe('VOIDED');
      expect(await original(sale)).toMatchObject({ annulment: 'PENDING', annulmentKind: 'BAJA' });
      await run();
      expect(await original(sale)).toMatchObject({ annulment: 'DONE' });
    });

    it('si una baja de varias facturas se rechaza, se repiten por separado', async () => {
      reset();
      const a = await sell('FACTURA');
      const c = await sell('FACTURA');
      await run();
      await voidSale(a);
      await voidSale(c);
      behaviour.status = () => ({ code: 99, cdrCode: '2375' });
      await run();
      for (const sale of [a, c]) expect(await original(sale)).toMatchObject({ annulment: 'PENDING', solo: true });
      reset();
      calls.length = 0;
      await run();
      const sent = calls.filter((x) => x.action === 'urn:sendSummary');
      expect(sent).toHaveLength(2);
      for (const x of sent) expect(x.xml.match(/<sac:VoidedDocumentsLine>/g)).toHaveLength(1);
      for (const sale of [a, c]) expect(await original(sale)).toMatchObject({ annulment: 'DONE' });
    });

    it('una boleta antigua sin numerar entra al resumen con sus importes; si su venta se anuló, no se declara', async () => {
      reset();
      const alive = await sell('BOLETA', 2);
      const gone = await sell('BOLETA', 1);
      await voidSale(gone);
      await withTenant(b.tenantId, (tx) => tx.electronicDocument.updateMany({
        where: { saleId: { in: [alive, gone] } }, data: { status: 'QUEUED', series: null, number: null, issueDate: null, taxable: 0, igv: 0, total: 0 },
      }));
      calls.length = 0;
      await run();
      expect(await original(alive)).toMatchObject({ status: 'ACCEPTED', series: 'B001' });
      expect(Number((await original(alive)).total)).toBe(100);
      expect(await original(gone)).toMatchObject({ status: 'VOIDED' });
      expect(calls.find((x) => x.action === 'urn:sendSummary')!.xml.match(/<sac:SummaryDocumentsLine>/g)).toHaveLength(1);
    });
  });

  describe('tarea programada', () => {
    const secret = 'secreto-de-prueba-0123456789';

    it('exige el secreto', async () => {
      expect(() => assertCronSecret('Bearer x', undefined)).toThrow(/CRON_SECRET/);
      expect(() => assertCronSecret('Bearer corto', 'corto')).toThrow(/CRON_SECRET/);
      expect(() => assertCronSecret(null, secret)).toThrow('No autorizado');
      expect(() => assertCronSecret(`Bearer ${secret}x`, secret)).toThrow('No autorizado');
      expect(() => assertCronSecret(`Bearer ${secret}`, secret)).not.toThrow();
      const call = async (authorization?: string) => {
        const res = await dispatch(routes, new NextRequest('http://localhost/api/cron/sunat', { headers: authorization ? { authorization } : {} }), ['cron', 'sunat']);
        return { status: res.status, text: await res.text() };
      };
      delete process.env.CRON_SECRET;
      expect((await call(`Bearer ${secret}`)).status).toBe(503);
      process.env.CRON_SECRET = secret;
      expect((await call()).status).toBe(401);
      expect((await call('Bearer otro-secreto-cualquiera-000')).status).toBe(401);
      const ok = await call(`Bearer ${secret}`);
      expect(ok.status).toBe(200);
      expect(ok.text).not.toContain(secret);
      expect(ok.text).not.toContain(b.tenantId);
    });

    it('solo procesa negocios que activaron el envío automático y deja el día en curso para mañana', async () => {
      reset();
      const today = await sell('BOLETA');
      const invoice = await sell('FACTURA');
      const old = await sell('BOLETA');
      await withTenant(b.tenantId, (tx) => tx.electronicDocument.updateMany({ where: { saleId: old }, data: { issueDate: new Date(`${addDays(todayISO(), -1)}T00:00:00Z`) } }));
      calls.length = 0;
      await runSunatCron();
      expect(calls).toHaveLength(0);
      await configure({ autoSend: true });
      const summary = await runSunatCron();
      expect(summary.tenants).toBeGreaterThanOrEqual(1);
      expect(await original(invoice)).toMatchObject({ status: 'ACCEPTED' });
      expect(await original(old)).toMatchObject({ status: 'ACCEPTED' });
      expect(await original(today)).toMatchObject({ status: 'QUEUED' });
      const config = await withTenant(b.tenantId, (tx) => tx.sunatConfig.findUniqueOrThrow({ where: { tenantId: b.tenantId } }));
      expect(config).toMatchObject({ cronLockUntil: null });
      expect(config.lastCronResult).toContain('Comprobantes: 1');
      const audit = await withTenant(b.tenantId, (tx) => tx.auditLog.findFirst({ where: { tenantId: b.tenantId, action: 'fiscal.send', actorEmail: 'cron@sistema' } }));
      expect(audit).toBeTruthy();
    });

    it('dos ejecuciones a la vez no duplican envíos y un candado vigente se respeta', async () => {
      reset();
      const invoice = await sell('FACTURA');
      calls.length = 0;
      await Promise.all([runSunatCron(), runSunatCron()]);
      const d = await original(invoice);
      expect(calls.filter((x) => x.fileName === `${RUC}-01-${d.series}-${d.number}.zip`)).toHaveLength(1);
      const next = await sell('FACTURA');
      await withTenant(b.tenantId, (tx) => tx.sunatConfig.update({ where: { tenantId: b.tenantId }, data: { cronLockUntil: new Date(Date.now() + 60_000) } }));
      expect((await runSunatCron()).locked).toBeGreaterThanOrEqual(1);
      expect(await original(next)).toMatchObject({ status: 'QUEUED' });
      await withTenant(b.tenantId, (tx) => tx.sunatConfig.update({ where: { tenantId: b.tenantId }, data: { cronLockUntil: null, autoSend: false } }));
    });

    it('con la función apagada por el SuperAdmin no envía nada', async () => {
      reset();
      await configure({ autoSend: true });
      await sell('FACTURA');
      await updateFeatures(b.root, b.tenantId, parseFeatures({ sunat: false }));
      calls.length = 0;
      await runSunatCron();
      expect(calls).toHaveLength(0);
      await updateFeatures(b.root, b.tenantId, parseFeatures({ sunat: true }));
      await configure({ autoSend: false });
    });
  });

  describe('entorno, soporte y aislamiento', () => {
    it('un resumen generado para Beta no se envía si el emisor pasa a Producción', async () => {
      reset();
      await sell('BOLETA');
      behaviour.summaryDown = true;
      await run();
      const batch = await lastBatch();
      behaviour.summaryDown = false;
      await configure({ environment: 'PRODUCCION' });
      process.env.SUNAT_ALLOW_PRODUCTION = 'true';
      calls.length = 0;
      expect(await sendThenPoll(await admin(), batch.id)).toMatchObject({ status: 'ERROR', detail: expect.stringContaining('BETA') });
      expect(calls).toHaveLength(0);
      delete process.env.SUNAT_ALLOW_PRODUCTION;
      await configure({ environment: 'BETA' });
      expect(await sendThenPoll(await admin(), batch.id)).toMatchObject({ status: 'ACCEPTED' });
    });

    it('en soporte no se activa el envío automático ni se corrige en Producción', async () => {
      reset();
      const sale = await sell('FACTURA');
      await run();
      const d = await original(sale);
      await configure({ environment: 'PRODUCCION' });
      await startSupport(b.root, b.root.token, b.tenantId);
      const support = (await authenticate(b.root.token)).ctx!;
      await expect(saveSunat(support, { ruc: RUC, solUser: 'MODDATOS', environment: 'PRODUCCION', autoSend: true })).rejects.toMatchObject({ code: 'SUPPORT_RESTRICTED' });
      await expect(requestCorrection(support, d.id, { type: 'CREDIT', requestId: randomUUID(), amount: 1, reason: 'Prueba' })).rejects.toMatchObject({ code: 'SUPPORT_RESTRICTED' });
      await configure({ environment: 'BETA' });
    });

    it('otro negocio o un vendedor no ven ni corrigen estos documentos', async () => {
      const d = (await listDocuments(await admin()))[0];
      const batch = await lastBatch();
      const other = await makeBusiness({ sunat: true });
      expect(await listBatches(other.admin)).toEqual([]);
      await expect(batchFile(other.admin, batch.id, 'xml')).rejects.toMatchObject({ status: 404 });
      await expect(requestCorrection(other.admin, d.id, { type: 'ANNUL', reason: 'Ajeno' })).rejects.toMatchObject({ status: 404 });
      await expect(sendThenPoll(other.admin, batch.id)).rejects.toMatchObject({ status: 404 });
      const seller = (await makeUser(b.admin, 'SELLER', [b.main])).ctx!;
      await expect(listBatches(seller)).rejects.toMatchObject({ status: 403 });
      await expect(requestCorrection(seller, d.id, { type: 'ANNUL', reason: 'Vendedor' })).rejects.toMatchObject({ status: 403 });
    });

    it('las series de notas deben ser distintas de las de sus comprobantes', async () => {
      await expect(configure({ facturaCreditSeries: 'F001' })).rejects.toThrow(/serie distinta/);
    });
  });
});
