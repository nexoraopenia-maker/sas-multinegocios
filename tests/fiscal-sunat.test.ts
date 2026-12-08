import { execFileSync } from 'node:child_process';
import { createHash, createVerify, randomUUID, X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatch } from '@/server/api/http';
import { routes } from '@/server/api/routes';
import { authenticate } from '@/server/auth';
import { disconnect, withTenant } from '@/server/db';
import { getSunat, inspectCertificate, saveSunat } from '@/server/domain/admin';
import { dispatchPending, documentFile, listDocuments, RETRY_MINUTES, sendDocument } from '@/server/domain/fiscal-emit';
import { updateFeatures } from '@/server/platform';
import { assertUsableCertificate, loadCertificate, rucFromSubject } from '@/server/sunat/certificate';
import { chooseProvider, type InvoiceDocument } from '@/server/sunat/provider';
import { signXml, verifySignature } from '@/server/sunat/sign';
import { faultCode, parseCdr } from '@/server/sunat/soap';
import { buildInvoiceXml, sunatFileName } from '@/server/sunat/ubl';
import { crc32, unzip, zipSingle } from '@/server/sunat/zip';
import { amountInWords } from '@/shared/amount-words';
import { parseFeatures } from '@/shared/features';
import { fiscalAmounts } from '@/shared/fiscal-docs';
import { addDays, todayISO } from '@/shared/stock';
import { makeCertificate, type TestCertificate } from './certificates';
import { makeBusiness, makeProduct, makeRegister, makeUser, must, TEST_CERTIFICATE, TEST_CERTIFICATE_PASSWORD, type Business } from './helpers';

const RUC = '20100070970';
const OTHER_RUC = '20131312955';

const document = (over: Partial<InvoiceDocument> = {}, items = [{ quantity: 2, total: 118 }]): InvoiceDocument => {
  const a = fiscalAmounts(items);
  return {
    idempotencyKey: 't:F001-7', environment: 'BETA', issuer: { ruc: RUC, legalName: 'Importadora Ñandú & Hijos S.A.C.', address: 'Av. Perú 123 <Int. 4>', ubigeo: '150101', email: 'facturacion@empresa.pe' },
    type: '01', series: 'F001', number: 7, issueDate: '2026-12-05', issueTime: '10:30:00', currency: 'PEN',
    buyer: { docType: '6', docNumber: OTHER_RUC, name: 'Cliente "Mayorista" S.A.' },
    items: items.map((it, i) => ({ sku: `SKU-${i}`, description: 'Chocolate 70 % & almendras <caja>', quantity: it.quantity, unitPrice: it.total / it.quantity, total: it.total, taxable: a.lines[i].taxable, igv: a.lines[i].igv, unitValue: a.lines[i].unitValue, unitPriceWithTax: a.lines[i].unitPrice })),
    totals: { taxable: a.taxable, igv: a.igv, total: a.total }, payment: { type: 'Contado' }, ...over,
  };
};

const hasXmllint = (() => { try { execFileSync('xmllint', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

/** Comprobación independiente de xml-crypto: canonicaliza con xmllint y verifica resumen y firma con node:crypto. */
function verifyWithXmllint(xml: string, certificatePem: string) {
  const dir = mkdtempSync(join(tmpdir(), 'firma-'));
  const c14n = (content: string) => { const f = join(dir, 'x.xml'); writeFileSync(f, content); return execFileSync('xmllint', ['--c14n', f]); };
  try {
    const signature = /<ds:Signature[ >][\s\S]*<\/ds:Signature>/.exec(xml)![0];
    const digest = /<ds:DigestValue>([^<]+)</.exec(signature)![1];
    const method = /rsa-sha256/.test(signature) ? 'sha256' : 'sha1';
    const digestOk = createHash(method).update(c14n(xml.replace(signature, ''))).digest('base64') === digest;
    // SignedInfo se canonicaliza con los espacios de nombres heredados de la raíz.
    const namespaces = /<Invoice ([^>]+)>/.exec(xml)![1];
    const signedInfo = /<ds:SignedInfo>[\s\S]*<\/ds:SignedInfo>/.exec(signature)![0].replace('<ds:SignedInfo>', `<ds:SignedInfo ${namespaces}>`);
    const value = /<ds:SignatureValue>([^<]+)</.exec(signature)![1];
    const verifier = createVerify(`RSA-${method.toUpperCase()}`);
    verifier.update(c14n(signedInfo));
    return { digestOk, signatureOk: verifier.verify(new X509Certificate(certificatePem).publicKey, value, 'base64') };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const NS = 'xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"';
const cdr = (id: string, code = '0', description = 'Aceptado', notes: string[] = []) => zipSingle(`R-${RUC}-03-${id}.xml`, Buffer.from(
  `<?xml version="1.0" encoding="UTF-8"?><ar:ApplicationResponse xmlns:ar="urn:oasis:names:specification:ubl:schema:xsd:ApplicationResponse-2" ${NS}>`
  + notes.map((n) => `<cbc:Note>${n}</cbc:Note>`).join('')
  + `<cac:DocumentResponse><cac:Response><cbc:ReferenceID>${id}</cbc:ReferenceID><cbc:ResponseCode>${code}</cbc:ResponseCode><cbc:Description>${description}</cbc:Description></cac:Response>`
  + `<cac:DocumentReference><cbc:ID>${id}</cbc:ID></cac:DocumentReference></cac:DocumentResponse></ar:ApplicationResponse>`));

describe('certificado digital .pfx', () => {
  it('lee titular, RUC del campo OU y vigencia, con cifrado moderno o 3DES', () => {
    for (const algorithm of ['aes256', '3des'] as const) {
      const c = makeCertificate({ algorithm, days: 100 });
      const info = loadCertificate(c.base64, c.password);
      expect(info).toMatchObject({ holder: 'EMPRESA DE PRUEBA SAC', ruc: RUC, expiresAt: todayISO(info.notAfter) });
      expect(info.privateKeyPem).toContain('PRIVATE KEY');
      expect(new X509Certificate(info.certificatePem).verify(new X509Certificate(info.certificatePem).publicKey)).toBe(true);
    }
    // El certificado de prueba antiguo, sin RUC, también se abre.
    expect(loadCertificate(TEST_CERTIFICATE, TEST_CERTIFICATE_PASSWORD)).toMatchObject({ ruc: null, holder: 'Prueba Local' });
  });

  it('rechaza archivos que no son certificados y contraseñas erróneas', () => {
    const c = makeCertificate();
    expect(() => loadCertificate(Buffer.alloc(300, 7).toString('base64'), 'x')).toThrow('no parece un certificado');
    expect(() => loadCertificate(Buffer.concat([Buffer.from([0x30]), Buffer.alloc(300, 9)]).toString('base64'), 'x')).toThrow('no es válido');
    expect(() => loadCertificate(c.base64, 'otra')).toThrow('contraseña del certificado');
  });

  it('comprueba vigencia y RUC emisor; sin RUC o por vencer avisa sin bloquear', () => {
    const load = (over: Parameters<typeof makeCertificate>[0]) => { const c = makeCertificate(over); return loadCertificate(c.base64, c.password); };
    expect(() => assertUsableCertificate(load({ from: -40, days: -1 }), RUC)).toThrow('ya venció');
    expect(() => assertUsableCertificate(load({ from: 5 }), RUC)).toThrow('todavía no está vigente');
    expect(() => assertUsableCertificate(load({ ruc: OTHER_RUC }), RUC)).toThrow(`pertenece al RUC ${OTHER_RUC}`);
    expect(assertUsableCertificate(load({}), RUC)).toEqual([]);
    expect(assertUsableCertificate(load({ ruc: null }), RUC)[0]).toContain('campo OU');
    expect(assertUsableCertificate(load({ days: 10 }), RUC)[0]).toContain('vence en');
    expect(rucFromSubject(`CN=X ${OTHER_RUC}\nOU=${RUC}`)).toBe(RUC);
    expect(rucFromSubject(`organizationIdentifier=NTRPE-${RUC}`)).toBe(RUC);
    expect(rucFromSubject('serialNumber=12345678901')).toBeNull(); // dígito verificador inválido
  });
});

describe('XML UBL 2.1 y firma', () => {
  it('escribe importes en letras', () => {
    expect(amountInWords(0.5)).toBe('SON CERO CON 50/100 SOLES');
    expect(amountInWords(118)).toBe('SON CIENTO DIECIOCHO CON 00/100 SOLES');
    expect(amountInWords(21001.05)).toBe('SON VEINTIÚN MIL UNO CON 05/100 SOLES');
    expect(amountInWords(1_000_100)).toBe('SON UN MILLÓN CIEN CON 00/100 SOLES');
  });

  it('cuadra cabecera y líneas al céntimo', () => {
    const a = fiscalAmounts([{ quantity: 3, total: 10 }, { quantity: 1, total: 0.1 }, { quantity: 7, total: 33.33 }]);
    expect(a.total).toBe(43.43);
    expect(a.lines.reduce((s, l) => s + l.taxable + l.igv, 0)).toBeCloseTo(a.total, 2);
    expect(a.taxable + a.igv).toBeCloseTo(a.total, 2);
  });

  it('arma factura y boleta con los datos obligatorios y escapa el texto', () => {
    const factura = buildInvoiceXml(document());
    expect(factura).toContain('<cbc:UBLVersionID>2.1</cbc:UBLVersionID>');
    expect(factura).toContain('<cbc:ID>F001-7</cbc:ID>');
    expect(factura).toContain('<cbc:InvoiceTypeCode listID="0101">01</cbc:InvoiceTypeCode>');
    expect(factura).toContain(`<cbc:ID schemeID="6">${OTHER_RUC}</cbc:ID>`);
    expect(factura).toContain('<cbc:PayableAmount currencyID="PEN">118.00</cbc:PayableAmount>');
    expect(factura).toContain('<cbc:PaymentMeansID>Contado</cbc:PaymentMeansID>');
    expect(factura).toContain('Importadora Ñandú &amp; Hijos S.A.C.');
    expect(factura).toContain('almendras &lt;caja&gt;');
    expect(factura).toContain('<cac:Contact><cbc:ElectronicMail>facturacion@empresa.pe</cbc:ElectronicMail></cac:Contact>');
    expect(factura).not.toContain('<Int. 4>');
    expect(sunatFileName(document())).toBe(`${RUC}-01-F001-7`);

    expect(buildInvoiceXml(document({ issuer: { ruc: RUC, legalName: 'X', address: '', ubigeo: '', email: '' } }))).not.toContain('cac:Contact');
    const boleta = buildInvoiceXml(document({ type: '03', series: 'B001', buyer: { docType: '0', docNumber: '', name: 'CLIENTES VARIOS' } }));
    expect(boleta).toContain('<cbc:ID schemeID="-">-</cbc:ID>');
    expect(boleta).not.toContain('PaymentTerms');

    const credito = buildInvoiceXml(document({ payment: { type: 'Credito', amount: 100, installments: [{ amount: 50, dueDate: '2027-01-05' }, { amount: 50, dueDate: '2027-02-04' }] } }));
    expect(credito).toContain('<cbc:PaymentMeansID>Credito</cbc:PaymentMeansID><cbc:Amount currencyID="PEN">100.00</cbc:Amount>');
    expect(credito).toContain('<cbc:PaymentMeansID>Cuota002</cbc:PaymentMeansID><cbc:Amount currencyID="PEN">50.00</cbc:Amount><cbc:PaymentDueDate>2027-02-04</cbc:PaymentDueDate>');
  });

  it('firma dentro de ExtensionContent y detecta cualquier alteración', () => {
    const c = makeCertificate();
    const key = loadCertificate(c.base64, c.password);
    for (const algorithm of ['sha1', 'sha256']) {
      const signed = signXml(buildInvoiceXml(document()), key, algorithm);
      expect(signed.xml).toMatch(/<ext:ExtensionContent><ds:Signature Id="SignatureSP"[^>]*>/);
      expect(signed.xml).toContain('<ds:X509Certificate>');
      expect(signed.xml).toContain(algorithm === 'sha1' ? 'xmldsig#rsa-sha1' : 'xmldsig-more#rsa-sha256');
      expect(signed.xml).not.toContain('PRIVATE');
      expect(verifySignature(signed.xml, key.certificatePem)).toBe(true);
      expect(verifySignature(signed.xml.replace('118.00', '18.00'), key.certificatePem)).toBe(false);
      const other = makeCertificate();
      expect(verifySignature(signed.xml, loadCertificate(other.base64, other.password).certificatePem)).toBe(false);
    }
  });

  it.skipIf(!hasXmllint)('la firma la confirma una canonicalización independiente (xmllint)', () => {
    const c = makeCertificate();
    const key = loadCertificate(c.base64, c.password);
    for (const algorithm of ['sha1', 'sha256']) {
      const { xml } = signXml(buildInvoiceXml(document()), key, algorithm);
      expect(verifyWithXmllint(xml, key.certificatePem)).toEqual({ digestOk: true, signatureOk: true });
    }
  });
});

describe('ZIP y constancia (CDR)', () => {
  it('comprime y recupera el archivo', () => {
    const data = Buffer.from('<x>áé</x>'.repeat(200));
    expect(unzip(zipSingle('a.xml', data))).toEqual([{ name: 'a.xml', data }]);
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    expect(() => unzip(Buffer.from('no es un zip, solo texto de relleno'))).toThrow('ZIP no válido');
  });

  it('interpreta aceptado, observado, rechazado y descarta constancias ajenas', () => {
    expect(parseCdr(cdr('B001-5'), 'B001-5')).toMatchObject({ outcome: 'ACCEPTED', cdrCode: '0', simulated: false });
    expect(parseCdr(cdr('B001-00000005'), 'B001-5').outcome).toBe('ACCEPTED');
    expect(parseCdr(cdr('B001-5', '0', 'Aceptado', ['4252 - Dato observado']), 'B001-5')).toMatchObject({ outcome: 'ACCEPTED_OBS', observations: ['4252 - Dato observado'] });
    expect(parseCdr(cdr('B001-5', '2335', 'Documento alterado'), 'B001-5')).toMatchObject({ outcome: 'REJECTED', cdrCode: '2335' });
    expect(() => parseCdr(cdr('B001-6'), 'B001-5')).toThrow('corresponde a B001-6');
    expect(() => parseCdr(zipSingle('otro.txt', Buffer.from('x')), 'B001-5')).toThrow('no se pudo leer');
  });

  it('extrae el código de un fallo SOAP', () => {
    expect(faultCode('soap-env:Client.0102', 'Usuario o contraseña incorrectos')).toBe(102);
    expect(faultCode('soap-env:Server', '0109 - El sistema no puede responder')).toBe(109);
    expect(faultCode('soap-env:Client', '2335')).toBe(2335);
    expect(faultCode('soap-env:Server', 'Error interno')).toBeNull();
  });
});

describe('configuración del certificado desde el panel del negocio', () => {
  let b: Business, cert: TestCertificate;
  const admin = async () => (await authenticate(b.adminAuth.token)).ctx!;
  const input = (over: object = {}) => ({
    ruc: RUC, solUser: 'FACTURA1', solPassword: 'clave-sol-secreta', certificateBase64: cert.base64, certificatePassword: cert.password, environment: 'BETA' as const, ...over,
  });
  const row = () => withTenant(b.tenantId, (tx) => tx.sunatConfig.findUniqueOrThrow({ where: { tenantId: b.tenantId } }));
  beforeAll(async () => { b = await makeBusiness({ sunat: true }); cert = makeCertificate({ days: 200 }); });

  it('probar el certificado no guarda nada y exige función y permiso', async () => {
    const r = await inspectCertificate(await admin(), { certificateBase64: cert.base64, certificatePassword: cert.password, ruc: RUC });
    expect(r).toMatchObject({ certificate: { ruc: RUC, holder: 'EMPRESA DE PRUEBA SAC' }, warnings: [] });
    expect(JSON.stringify(r)).not.toContain('PRIVATE');
    expect(await withTenant(b.tenantId, (tx) => tx.sunatConfig.count())).toBe(0);
    await expect(inspectCertificate(await admin(), { certificateBase64: cert.base64, certificatePassword: cert.password, ruc: OTHER_RUC })).rejects.toThrow('pertenece al RUC');
    const seller = (await makeUser(b.admin, 'SELLER', [b.main])).ctx!;
    await expect(inspectCertificate(seller, { certificateBase64: cert.base64, certificatePassword: cert.password, ruc: RUC })).rejects.toMatchObject({ status: 403 });
    const off = await makeBusiness();
    await expect(inspectCertificate(off.admin, { certificateBase64: cert.base64, certificatePassword: cert.password, ruc: RUC })).rejects.toMatchObject({ code: 'FEATURE_DISABLED' });
  });

  it('la primera vez exige certificado y clave SOL; la vigencia sale del propio certificado', async () => {
    await expect(saveSunat(await admin(), input({ certificateBase64: undefined }))).rejects.toThrow('Carga el certificado');
    await expect(saveSunat(await admin(), input({ solPassword: undefined }))).rejects.toThrow('clave SOL');
    await expect(saveSunat(await admin(), input({ ruc: OTHER_RUC }))).rejects.toThrow('pertenece al RUC');
    expect(await saveSunat(await admin(), input({ legalName: 'Importadora SAC', ubigeo: '150101' }))).toEqual({ ok: true, warnings: [] });
    const expected = loadCertificate(cert.base64, cert.password).expiresAt;
    expect((await row()).certificateExpiresAt!.toISOString().slice(0, 10)).toBe(expected);
    // Una fecha declarada posterior no alarga la vigencia real; una anterior sí la acorta.
    await saveSunat(await admin(), input({ certificateExpiresAt: addDays(todayISO(), 900) }));
    expect((await row()).certificateExpiresAt!.toISOString().slice(0, 10)).toBe(expected);
    await saveSunat(await admin(), input({ certificateExpiresAt: addDays(todayISO(), 30) }));
    expect((await row()).certificateExpiresAt!.toISOString().slice(0, 10)).toBe(addDays(todayISO(), 30));
  });

  it('valida los datos básicos del emisor y no inventa un correo: sugiere el del administrador sin guardarlo', async () => {
    const other = await makeBusiness({ sunat: true });
    const ctx = (await authenticate(other.adminAuth.token)).ctx!;
    const c = makeCertificate();
    const base = { ruc: RUC, solUser: 'F1', solPassword: 'x-clave', certificateBase64: c.base64, certificatePassword: c.password, environment: 'BETA' as const };
    await expect(saveSunat(ctx, { ...base, ruc: '20123456789' })).rejects.toMatchObject({ code: 'BAD_RUC' });
    await expect(saveSunat(ctx, { ...base, ruc: '2010007097' })).rejects.toMatchObject({ code: 'BAD_RUC' });
    await expect(saveSunat(ctx, { ...base, contactEmail: 'sin-arroba' })).rejects.toMatchObject({ code: 'BAD_EMAIL' });
    expect(await withTenant(other.tenantId, (tx) => tx.sunatConfig.count())).toBe(0);
    expect(await getSunat(ctx)).toMatchObject({ configured: false, contactEmail: '', suggestedEmail: ctx.email });
    // Sin razón social propia ni del negocio no se puede configurar.
    await withTenant(other.tenantId, (tx) => tx.tenantSettings.update({ where: { tenantId: other.tenantId }, data: { legalName: '' } }));
    await expect(saveSunat(ctx, base)).rejects.toMatchObject({ code: 'BAD_LEGAL_NAME' });
    await saveSunat(ctx, { ...base, legalName: 'Importadora Norte SAC' });
    expect(await getSunat(ctx)).toMatchObject({ configured: true, legalName: 'Importadora Norte SAC', contactEmail: '' });
    // Guardar sin indicar correo conserva el existente (vacío aquí); con correo lo guarda en minúsculas y no se borra al editar otros campos.
    await saveSunat(ctx, { ruc: RUC, solUser: 'F1', environment: 'BETA', contactEmail: 'Contacto@Norte.PE' });
    expect((await getSunat(ctx)).contactEmail).toBe('contacto@norte.pe');
    await saveSunat(ctx, { ruc: RUC, solUser: 'F2', environment: 'BETA' });
    expect(await getSunat(ctx)).toMatchObject({ contactEmail: 'contacto@norte.pe', solUser: 'F2' });
  });

  it('editar sin volver a cargar conserva certificado y clave; no se devuelven secretos', async () => {
    await saveSunat(await admin(), input());
    const before = await row();
    await saveSunat(await admin(), { ruc: RUC, solUser: 'FACTURA2', environment: 'PRODUCCION', facturaSeries: 'F002' });
    const after = await row();
    expect(after).toMatchObject({ solUser: 'FACTURA2', environment: 'PRODUCCION', facturaSeries: 'F002', certificateEnc: before.certificateEnc, solPasswordEnc: before.solPasswordEnc, legalName: before.legalName });
    await expect(saveSunat(await admin(), { ruc: OTHER_RUC, solUser: 'FACTURA2', environment: 'BETA' })).rejects.toThrow('pertenece al RUC');
    const view = await getSunat(await admin());
    expect(view.certificate).toMatchObject({ ruc: RUC, holder: 'EMPRESA DE PRUEBA SAC' });
    const text = JSON.stringify(view);
    for (const secret of ['clave-sol-secreta', cert.password, cert.base64.slice(0, 60), 'PRIVATE KEY', before.certificateEnc.slice(0, 30)]) expect(text).not.toContain(secret);
    const audit = JSON.stringify(await withTenant(b.tenantId, (tx) => tx.auditLog.findMany({ where: { tenantId: b.tenantId, action: 'sunat.configure' }, select: { data: true } })));
    for (const secret of ['clave-sol-secreta', cert.password, cert.base64.slice(0, 60)]) expect(audit).not.toContain(secret);
    expect(view.delivery).toMatchObject({ mode: 'off' });
  });
});

describe('envío directo a SUNAT (servidor de pruebas local)', () => {
  let b: Business, v: string, cert: TestCertificate, server: http.Server, url: string;
  let register: Awaited<ReturnType<typeof makeRegister>>;
  const calls: { action: string; user: string; password: string; fileName: string; xml: string }[] = [];
  type Reply = (id: string) => { status: number; body: string };
  const soap = (inner: string) => `<soap-env:Envelope xmlns:soap-env="http://schemas.xmlsoap.org/soap/envelope/"><soap-env:Body>${inner}</soap-env:Body></soap-env:Envelope>`;
  const accept = (code = '0', description = 'Aceptado', notes: string[] = []): Reply => (id) => ({ status: 200, body: soap(`<br:sendBillResponse xmlns:br="http://service.sunat.gob.pe"><applicationResponse>${cdr(id, code, description, notes).toString('base64')}</applicationResponse></br:sendBillResponse>`) });
  const fault = (code: string, message: string): Reply => () => ({ status: 500, body: soap(`<soap-env:Fault><faultcode>soap-env:Client.${code}</faultcode><faultstring>${message}</faultstring></soap-env:Fault>`) });
  let reply: Reply = accept();

  const admin = async () => (await authenticate(b.adminAuth.token)).ctx!;
  const configure = async (environment: 'BETA' | 'PRODUCCION' = 'BETA') => saveSunat(await admin(), {
    ruc: RUC, solUser: 'MODDATOS', solPassword: 'clave-sol-secreta', certificateBase64: cert.base64, certificatePassword: cert.password, environment, legalName: 'Importadora SAC', contactEmail: 'fiscal@importadora.pe',
  });
  const sell = async (extra: object = {}, quantity = 1) => {
    // Estas pruebas cubren el envío individual (sendBill): facturas. Las boletas van por Resumen Diario (fiscal-batches.test.ts).
    const sale = register.sale(v, quantity, 50, { ...factura, ...extra });
    const result = (await must(await admin(), register.deviceKey, 'sale.create', sale)).result as { fiscal: string; fiscalReason: string };
    return { sale, result };
  };
  const factura = { fiscalDoc: 'FACTURA', customer: { id: randomUUID(), name: 'Acme SAC', docNumber: OTHER_RUC, phone: '', email: '' } };
  const doc = (saleId: string) => withTenant(b.tenantId, (tx) => tx.electronicDocument.findFirstOrThrow({ where: { saleId, docType: { in: ['01', '03'] } } }));
  const send = async (saleId: string) => sendDocument(await admin(), (await doc(saleId)).id);
  const callsFor = (d: { xmlName: string | null }) => calls.filter((c) => c.fileName === `${d.xmlName}.zip`);

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const pick = (tag: string) => new RegExp(`<(?:\\w+:)?${tag}>([^<]*)<`).exec(raw)?.[1] ?? '';
        const action = String(req.headers.soapaction);
        const zip = pick('contentFile');
        const xml = zip ? unzip(Buffer.from(zip, 'base64'))[0].data.toString('utf8') : '';
        calls.push({ action, user: pick('Username'), password: pick('Password'), fileName: pick('fileName'), xml });
        const id = zip ? /<cbc:ID>([BF][A-Z0-9]{3}-\d+)<\/cbc:ID>/.exec(xml)![1] : `${pick('serieComprobante')}-${pick('numeroComprobante')}`;
        const r = action === 'urn:getStatusCdr'
          ? { status: 200, body: soap(`<ns0:getStatusCdrResponse xmlns:ns0="http://service.sunat.gob.pe"><statusCdr><statusCode>0004</statusCode><content>${cdr(id).toString('base64')}</content><statusMessage>ok</statusMessage></statusCdr></ns0:getStatusCdrResponse>`) }
          : reply(id);
        res.writeHead(r.status, { 'Content-Type': 'text/xml' });
        res.end(r.body);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/billService`;
    b = await makeBusiness({ sunat: true });
    v = await makeProduct(b, { stock: 500, price: 50 });
    cert = makeCertificate();
    await configure();
    register = await makeRegister(await admin(), b.main);
    Object.assign(process.env, { SUNAT_MODE: 'sunat', SUNAT_SOAP_URL: url, SUNAT_CONSULT_URL: url });
  });
  afterAll(async () => {
    for (const k of ['SUNAT_MODE', 'SUNAT_SOAP_URL', 'SUNAT_CONSULT_URL', 'SUNAT_ALLOW_PRODUCTION']) delete process.env[k];
    await new Promise<void>((r) => server.close(() => r()));
    await disconnect();
  });

  it('solo admite direcciones de prueba locales y fuera de producción', () => {
    expect(chooseProvider({ SUNAT_MODE: 'sunat' }).provider?.mode).toBe('sunat');
    expect(chooseProvider({ SUNAT_MODE: 'sunat', SUNAT_SOAP_URL: 'https://otro.example/billService' }).provider).toBeNull();
    expect(chooseProvider({ SUNAT_MODE: 'sunat', SUNAT_SOAP_URL: url, NODE_ENV: 'production' }).provider).toBeNull();
    expect(chooseProvider({ SUNAT_MODE: 'sunat' }).provider?.blocked?.('PRODUCCION')).toContain('SUNAT_ALLOW_PRODUCTION');
    expect(chooseProvider({ SUNAT_MODE: 'sunat', SUNAT_ALLOW_PRODUCTION: 'true' }).provider?.blocked?.('PRODUCCION')).toBe('');
  });

  it('la venta no envía nada; al enviar firma, comprime, autentica y registra CDR y hash', async () => {
    calls.length = 0;
    reply = accept('0', 'La Boleta ha sido aceptada');
    const { sale, result } = await sell({}, 2);
    expect(result.fiscal).toBe('QUEUED');
    expect(calls).toHaveLength(0);
    expect((await doc(sale.saleId)).xml).toBeNull();

    expect(await send(sale.saleId)).toMatchObject({ status: 'ACCEPTED', sent: true });
    const d = await doc(sale.saleId);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ action: 'urn:sendBill', user: `${RUC}MODDATOS`, password: 'clave-sol-secreta', fileName: `${RUC}-01-${d.series}-${d.number}.zip` });
    expect(calls[0].xml).toBe(d.xml);
    expect(d.xml).toContain('<cac:Contact><cbc:ElectronicMail>fiscal@importadora.pe</cbc:ElectronicMail></cac:Contact>');
    expect(verifySignature(calls[0].xml, loadCertificate(cert.base64, cert.password).certificatePem)).toBe(true);
    expect(calls[0].xml).toContain('<cbc:PayableAmount currencyID="PEN">100.00</cbc:PayableAmount>');
    expect(d).toMatchObject({ providerMode: 'sunat', environment: 'BETA', simulated: false, cdrCode: '0', cdrMessage: 'La Boleta ha sido aceptada', attempts: 1 });
    expect(d.hash).toBe(/<ds:DigestValue>([^<]+)</.exec(d.xml!)![1]);
    const xml = await documentFile(await admin(), d.id, 'xml');
    expect(xml).toMatchObject({ name: `${d.xmlName}.xml` });
    const zipped = await documentFile(await admin(), d.id, 'cdr');
    expect(unzip(zipped.data)[0].name).toMatch(/^R-.*\.xml$/);
    const listed = (await listDocuments(await admin())).find((x) => x.id === d.id)!;
    expect(listed).toMatchObject({ environment: 'BETA', hasXml: true, hasCdr: true, canSend: false });
    expect(JSON.stringify(listed)).not.toContain('clave-sol');

    expect(await send(sale.saleId)).toMatchObject({ status: 'ACCEPTED', sent: false });
    expect(calls).toHaveLength(1);
  });

  it('registra observaciones y rechazos', async () => {
    reply = accept('0', 'Aceptado', ['4252 - Observación de prueba']);
    const observed = await sell();
    expect(await send(observed.sale.saleId)).toMatchObject({ status: 'ACCEPTED_OBS' });
    expect((await doc(observed.sale.saleId)).observations).toEqual(['4252 - Observación de prueba']);

    reply = accept('2335', 'El documento electrónico ingresado ha sido alterado');
    const rejected = await sell();
    expect(await send(rejected.sale.saleId)).toMatchObject({ status: 'REJECTED' });
    expect((await doc(rejected.sale.saleId))).toMatchObject({ cdrCode: '2335', acceptedAt: null });

    reply = fault('2800', 'El dato ingresado en el tipo de documento no es válido');
    const byFault = await sell();
    expect(await send(byFault.sale.saleId)).toMatchObject({ status: 'REJECTED' });
    expect((await doc(byFault.sale.saleId)).cdrCode).toBe('2800');
    expect(await withTenant(b.tenantId, (tx) => tx.supervisorNotice.count({ where: { tenantId: b.tenantId, type: 'FISCAL_REJECTED' } }))).toBe(2);
  });

  it('si no se sabe el resultado, reintenta exactamente el mismo XML firmado', async () => {
    calls.length = 0;
    reply = () => ({ status: 503, body: 'mantenimiento' });
    const { sale } = await sell();
    expect(await send(sale.saleId)).toMatchObject({ status: 'ERROR', sent: false });
    const first = await doc(sale.saleId);
    expect(first.xmlLocked).toBe(true);
    expect(first.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
    reply = fault('0102', 'Usuario o contraseña incorrectos');
    expect(await send(sale.saleId)).toMatchObject({ status: 'ERROR', detail: expect.stringContaining('SUNAT 0102') });
    // Aunque cambien los datos del emisor, los bytes pendientes no cambian.
    await withTenant(b.tenantId, (tx) => tx.sunatConfig.update({ where: { tenantId: b.tenantId }, data: { address: 'Otra dirección 999' } }));
    reply = accept();
    expect(await send(sale.saleId)).toMatchObject({ status: 'ACCEPTED' });
    const sent = callsFor(first);
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((c) => c.xml)).size).toBe(1);
    expect(await doc(sale.saleId)).toMatchObject({ number: first.number, hash: first.hash, attempts: 3 });
  });

  it('un error de formato (1000-1999) no se reintenta solo y al reintentar vuelve a generar el XML', async () => {
    calls.length = 0;
    reply = fault('1033', 'El comprobante fue registrado previamente con otros datos');
    const dup = await sell();
    expect(await send(dup.sale.saleId)).toMatchObject({ status: 'ERROR' });
    expect(await doc(dup.sale.saleId)).toMatchObject({ nextAttemptAt: null, xmlLocked: true });

    reply = fault('1001', 'ID del comprobante inválido');
    const { sale } = await sell();
    expect(await send(sale.saleId)).toMatchObject({ status: 'ERROR' });
    const d = await doc(sale.saleId);
    expect(d).toMatchObject({ nextAttemptAt: null, xmlLocked: false });
    calls.length = 0;
    reply = accept();
    // Sin fecha de próximo intento, el despacho automático no los vuelve a tomar.
    const batch = await dispatchPending(await admin(), 100);
    expect(batch.results.some((r) => r.id === d.id)).toBe(false);
    await withTenant(b.tenantId, (tx) => tx.sunatConfig.update({ where: { tenantId: b.tenantId }, data: { address: 'Dirección corregida 1' } }));
    expect(await send(sale.saleId)).toMatchObject({ status: 'ACCEPTED' });
    expect((await doc(sale.saleId)).xml).toContain('Dirección corregida 1');
    expect(await withTenant(b.tenantId, (tx) => tx.supervisorNotice.count({ where: { tenantId: b.tenantId, type: 'FISCAL_ERROR' } }))).toBeGreaterThanOrEqual(2);
  });

  it('agotados los reintentos queda en revisión manual', async () => {
    reply = () => ({ status: 503, body: '' });
    const { sale } = await sell();
    const d = await doc(sale.saleId);
    await withTenant(b.tenantId, (tx) => tx.electronicDocument.update({ where: { id: d.id }, data: { attempts: RETRY_MINUTES.length } }));
    await send(sale.saleId);
    expect(await doc(sale.saleId)).toMatchObject({ status: 'ERROR', nextAttemptAt: null });
    reply = accept();
    expect((await dispatchPending(await admin(), 100)).results.some((r) => r.id === d.id)).toBe(false);
  });

  it('un envío que quedó a medias se recupera con el despacho', async () => {
    reply = accept();
    const { sale } = await sell();
    const d = await doc(sale.saleId);
    await withTenant(b.tenantId, (tx) => tx.electronicDocument.update({ where: { id: d.id }, data: { status: 'SENDING', lastAttemptAt: new Date(Date.now() - 10 * 60_000) } }));
    expect((await listDocuments(await admin())).find((x) => x.id === d.id)!.canSend).toBe(true);
    expect((await dispatchPending(await admin(), 100)).results.find((r) => r.id === d.id)).toMatchObject({ status: 'ACCEPTED' });
  });

  it('producción exige habilitación del servidor; un duplicado de factura recupera su CDR', async () => {
    await configure('PRODUCCION');
    const { sale } = await sell(factura);
    expect(await send(sale.saleId)).toMatchObject({ status: 'QUEUED', sent: false, detail: expect.stringContaining('SUNAT_ALLOW_PRODUCTION') });
    expect(await doc(sale.saleId)).toMatchObject({ attempts: 0, xml: null });
    process.env.SUNAT_ALLOW_PRODUCTION = 'true';
    calls.length = 0;
    reply = fault('1033', 'El comprobante fue registrado previamente');
    expect(await send(sale.saleId)).toMatchObject({ status: 'ACCEPTED', sent: true });
    expect(calls.map((c) => c.action)).toEqual(['urn:sendBill', 'urn:getStatusCdr']);
    expect(await doc(sale.saleId)).toMatchObject({ environment: 'PRODUCCION', cdrCode: '0' });
    delete process.env.SUNAT_ALLOW_PRODUCTION;
    await configure('BETA');
  });

  it('factura al crédito: exige vencimiento posterior y declara las cuotas', async () => {
    await updateFeatures(b.root, b.tenantId, { ...parseFeatures({}), sunat: true, modules: { ...parseFeatures({}).modules, credit: true } });
    const credit = (dueDate: string | null) => ({ ...factura, payments: [{ method: 'CASH' as const, amount: 10, reference: '' }], credit: { dueDate, installments: 2 } });
    const without = await sell(credit(null), 2);
    expect(without.result).toMatchObject({ fiscal: 'BLOCKED', fiscalReason: expect.stringContaining('vencimiento') });
    const { sale, result } = await sell(credit(addDays(todayISO(), 15)), 2);
    expect(result.fiscal).toBe('QUEUED');
    reply = accept();
    await send(sale.saleId);
    const xml = (await doc(sale.saleId)).xml!;
    expect(xml).toContain('<cbc:PaymentMeansID>Credito</cbc:PaymentMeansID><cbc:Amount currencyID="PEN">90.00</cbc:Amount>');
    expect(xml).toContain(`<cbc:Amount currencyID="PEN">45.00</cbc:Amount><cbc:PaymentDueDate>${addDays(todayISO(), 45)}</cbc:PaymentDueDate>`);
  });

  it('una línea regalada no consume correlativo: queda como comprobante interno', async () => {
    const free = register.sale(v, 1, 50, { fiscalDoc: 'BOLETA' });
    free.items = [{ ...free.items[0], discount: 50 }];
    free.payments = [];
    const r = (await must(await admin(), register.deviceKey, 'sale.create', free)).result as { fiscal: string; fiscalReason: string };
    expect(r).toMatchObject({ fiscal: 'BLOCKED', fiscalReason: expect.stringContaining('importe cero') });
  });

  it('anular antes de enviar cancela el comprobante; anular después avisa que requiere baja', async () => {
    calls.length = 0;
    reply = accept();
    const queued = await sell();
    await must(await admin(), register.deviceKey, 'sale.void', { saleId: queued.sale.saleId, reason: 'Error de caja', cashSessionId: register.cashSessionId });
    expect(await doc(queued.sale.saleId)).toMatchObject({ status: 'VOIDED' });
    expect(await send(queued.sale.saleId)).toMatchObject({ status: 'VOIDED', sent: false });
    expect(calls).toHaveLength(0);

    const sent = await sell();
    await send(sent.sale.saleId);
    await must(await admin(), register.deviceKey, 'sale.void', { saleId: sent.sale.saleId, reason: 'Cliente desiste', cashSessionId: register.cashSessionId });
    expect(await doc(sent.sale.saleId)).toMatchObject({ status: 'ACCEPTED' });
    const notices = await withTenant(b.tenantId, (tx) => tx.supervisorNotice.findMany({ where: { tenantId: b.tenantId, type: 'FISCAL_REVERSAL' } }));
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toContain('Comunicación de Baja');
    expect(await doc(sent.sale.saleId)).toMatchObject({ annulment: 'PENDING', annulmentKind: 'BAJA', annulmentReason: 'Cliente desiste' });
  });

  it('una devolución avisa que requiere nota de crédito sin cancelar el comprobante', async () => {
    const { sale } = await sell({}, 2);
    const item = await withTenant(b.tenantId, (tx) => tx.saleItem.findFirstOrThrow({ where: { saleId: sale.saleId } }));
    await must(await admin(), register.deviceKey, 'sale.return', { returnId: randomUUID(), saleId: sale.saleId, reason: 'Empaque dañado', refundMethod: 'CASH', cashSessionId: register.cashSessionId, items: [{ saleItemId: item.id, quantity: 1 }] });
    expect((await doc(sale.saleId)).status).toBe('QUEUED');
    const notices = await withTenant(b.tenantId, (tx) => tx.supervisorNotice.findMany({ where: { tenantId: b.tenantId, type: 'FISCAL_REVERSAL' } }));
    expect(notices.some((n) => n.message.includes('con devolución') && n.message.includes('nota de crédito'))).toBe(true);
  });

  it('otro negocio, un vendedor o la función apagada no acceden a XML ni constancias', async () => {
    reply = accept();
    const { sale } = await sell();
    await send(sale.saleId);
    const d = await doc(sale.saleId);
    const get = async (path: string, token: string) => {
      const res = await dispatch(routes, new NextRequest(`http://localhost/api/${path}`, { headers: { cookie: `sid=${token}` } }), path.split('/'));
      return { status: res.status, type: res.headers.get('content-type') };
    };
    expect(await get(`sunat/documents/${d.id}/xml`, b.adminAuth.token)).toMatchObject({ status: 200, type: 'application/xml' });
    expect(await get(`sunat/documents/${d.id}/cdr`, b.adminAuth.token)).toMatchObject({ status: 200, type: 'application/zip' });
    const seller = await makeUser(b.admin, 'SELLER', [b.main]);
    expect((await get(`sunat/documents/${d.id}/xml`, seller.token)).status).toBe(403);
    const other = await makeBusiness({ sunat: true });
    expect((await get(`sunat/documents/${d.id}/xml`, other.adminAuth.token)).status).toBe(404);
    expect((await get(`sunat/documents/${d.id}/cdr`, other.adminAuth.token)).status).toBe(404);
    await updateFeatures(b.root, b.tenantId, parseFeatures({ sunat: false }));
    expect((await get(`sunat/documents/${d.id}/xml`, b.adminAuth.token)).status).toBe(403);
    await updateFeatures(b.root, b.tenantId, parseFeatures({ sunat: true }));
  });
});
