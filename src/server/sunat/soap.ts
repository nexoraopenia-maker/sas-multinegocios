/**
 * Cliente de los servicios SOAP de SUNAT para facturas y boletas (Manual del programador, SEE del contribuyente):
 * sendBill (envío síncrono: ZIP con el XML → ZIP con la constancia CDR) y getStatusCdr (consulta de CDR, solo producción
 * y series que empiezan con «F»). Autenticación WS-Security: usuario = RUC + usuario SOL secundario.
 */
import { DOMParser } from '@xmldom/xmldom';
import { ProviderDuplicate, ProviderRejectedXml, ProviderUnavailable, type ProviderResult } from './errors';
import { unzip, zipSingle } from './zip';
import { xmlText } from './ubl';

export const SUNAT_ENDPOINTS = {
  BETA: 'https://e-beta.sunat.gob.pe/ol-ti-itcpfegem-beta/billService',
  PRODUCCION: 'https://e-factura.sunat.gob.pe/ol-ti-itcpfegem/billService',
  CONSULTA_CDR: 'https://e-factura.sunat.gob.pe/ol-it-wsconscpegem/billConsultService',
} as const;

export interface SolCredentials { username: string; password: string }

const parse = (text: string) => new DOMParser({ errorHandler: () => undefined }).parseFromString(text, 'text/xml');

type Doc = ReturnType<typeof parse>;
type El = ReturnType<Doc['getElementsByTagName']>[number];

/** Primer descendiente por nombre local, sin depender de los prefijos que use el servidor. */
function find(root: Doc | El, name: string): El | undefined {
  const all = root.getElementsByTagName('*');
  for (let i = 0; i < all.length; i++) if ((all[i].localName ?? all[i].nodeName.split(':').pop()) === name) return all[i];
  return undefined;
}
const textOf = (root: Doc | El, name: string) => find(root, name)?.textContent?.trim() ?? '';
const children = (root: El, name: string) => Array.from(root.childNodes as unknown as ArrayLike<El>).filter((n) => n.nodeType === 1 && n.localName === name);

/** El código viene en faultcode («soap-env:Client.0102») o, a veces, al inicio de faultstring. */
export function faultCode(faultcode: string, faultstring: string): number | null {
  const m = /\.(\d{3,4})$/.exec(faultcode) ?? /^\s*(\d{3,4})\b/.exec(faultstring) ?? /^\s*(\d{3,4})\s*$/.exec(faultcode);
  return m ? Number(m[1]) : null;
}

async function call(url: string, action: string, sol: SolCredentials, body: string, timeoutMs: number): Promise<Doc> {
  const envelope = '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ser="http://service.sunat.gob.pe"'
    + ' xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">'
    + `<soapenv:Header><wsse:Security><wsse:UsernameToken><wsse:Username>${xmlText(sol.username)}</wsse:Username><wsse:Password>${xmlText(sol.password)}</wsse:Password></wsse:UsernameToken></wsse:Security></soapenv:Header>`
    + `<soapenv:Body>${body}</soapenv:Body></soapenv:Envelope>`;
  let res: Response;
  let text: string;
  try {
    // 'manual' y no 'error': Cloudflare Workers no admite redirect: 'error' (lanza TypeError). Igual no se sigue ninguna redirección.
    res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(timeoutMs), redirect: 'manual', headers: { 'Content-Type': 'text/xml;charset=UTF-8', SOAPAction: action }, body: envelope });
    text = await res.text();
  } catch (e) {
    throw new ProviderUnavailable(`Sin respuesta de SUNAT: ${e instanceof Error ? e.message : 'error de red'}`);
  }
  if (res.status >= 300 && res.status < 400) throw new ProviderUnavailable(`SUNAT respondió con una redirección (HTTP ${res.status}); no se sigue`);
  const doc = parse(text);
  const fault = find(doc, 'Fault');
  if (fault) {
    const message = textOf(fault, 'faultstring') || 'Error sin descripción';
    const code = faultCode(textOf(fault, 'faultcode'), message);
    const detail = `SUNAT${code === null ? '' : ` ${String(code).padStart(4, '0')}`}: ${message}`.slice(0, 500);
    // 1032 / 1033: el número ya está registrado (p. ej. se perdió la respuesta de un envío anterior).
    if (code === 1032 || code === 1033) throw new ProviderDuplicate(detail);
    if (code !== null && code >= 2000 && code < 4000) throw new RejectedByFault(String(code), detail);
    if (code !== null && code >= 1000 && code < 2000) throw new ProviderRejectedXml(detail);
    // 0100-0999 (excepciones propias de SUNAT, incluida la autenticación) o sin código: reintentable.
    throw new ProviderUnavailable(detail);
  }
  if (!res.ok) throw new ProviderUnavailable(`SUNAT respondió HTTP ${res.status}`);
  return doc;
}

class RejectedByFault extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** Lee la constancia (R-….xml) y la traduce a un resultado. `expected` es «SERIE-NÚMERO». */
export function parseCdr(cdrZip: Buffer, expected: string): ProviderResult {
  let xml: string;
  try {
    const entry = unzip(cdrZip).find((e) => /(^|\/)R-.*\.xml$/i.test(e.name));
    if (!entry) throw new Error('sin R-*.xml');
    const bytes = entry.data;
    xml = bytes.toString(/encoding=["']ISO-8859-1["']/i.test(bytes.subarray(0, 100).toString('latin1')) ? 'latin1' : 'utf8');
  } catch {
    throw new ProviderUnavailable('La constancia (CDR) devuelta no se pudo leer');
  }
  const doc = parse(xml);
  const response = find(doc, 'DocumentResponse');
  const root = doc.documentElement as unknown as El;
  if (!response || !root) throw new ProviderUnavailable('La constancia (CDR) no tiene la estructura esperada');
  const code = textOf(response, 'ResponseCode');
  const description = textOf(response, 'Description');
  const reference = find(response, 'DocumentReference');
  const id = (reference && textOf(reference, 'ID')) || textOf(response, 'ReferenceID');
  const normalize = (v: string) => v.toUpperCase().replace(/^([A-Z0-9]{4})-0+(?=\d)/, '$1-');
  if (id && normalize(id) !== normalize(expected)) throw new ProviderUnavailable(`La constancia corresponde a ${id}, no a ${expected}`);
  const observations = children(root, 'Note').map((n) => (n.textContent ?? '').trim()).filter(Boolean).slice(0, 50);
  const numeric = Number(code);
  if (code === '' || !Number.isInteger(numeric)) throw new ProviderUnavailable('La constancia (CDR) no indica un código de respuesta');
  const base = { cdrCode: code, cdrMessage: description.slice(0, 500), observations, simulated: false, cdrZip: cdrZip.toString('base64') };
  if (numeric === 0) return { ...base, outcome: observations.length ? 'ACCEPTED_OBS' : 'ACCEPTED' };
  if (numeric >= 4000) return { ...base, outcome: 'ACCEPTED_OBS', observations: [`${code} - ${description}`, ...observations] };
  if (numeric >= 2000) return { ...base, outcome: 'REJECTED' };
  throw new ProviderUnavailable(`SUNAT respondió con el código ${code}: ${description}`);
}

const rejected = (e: RejectedByFault): ProviderResult => ({ outcome: 'REJECTED', cdrCode: e.code, cdrMessage: e.message, observations: [], simulated: false });

export async function sendBill(url: string, sol: SolCredentials, name: string, xml: string, expected: string, timeoutMs = 30_000): Promise<ProviderResult> {
  const zip = zipSingle(`${name}.xml`, Buffer.from(xml, 'utf8')).toString('base64');
  try {
    const doc = await call(url, 'urn:sendBill', sol, `<ser:sendBill><fileName>${name}.zip</fileName><contentFile>${zip}</contentFile></ser:sendBill>`, timeoutMs);
    const content = textOf(doc, 'applicationResponse');
    if (!content) throw new ProviderUnavailable('SUNAT no devolvió la constancia (CDR)');
    return parseCdr(Buffer.from(content, 'base64'), expected);
  } catch (e) {
    if (e instanceof RejectedByFault) return rejected(e);
    throw e;
  }
}

/** Recupera el CDR de un comprobante ya registrado. Devuelve null si SUNAT no entrega constancia. */
export async function getStatusCdr(url: string, sol: SolCredentials, doc: { ruc: string; type: string; series: string; number: number }, timeoutMs = 30_000): Promise<ProviderResult | null> {
  const body = `<ser:getStatusCdr><rucComprobante>${doc.ruc}</rucComprobante><tipoComprobante>${doc.type}</tipoComprobante><serieComprobante>${doc.series}</serieComprobante><numeroComprobante>${doc.number}</numeroComprobante></ser:getStatusCdr>`;
  try {
    const res = await call(url, 'urn:getStatusCdr', sol, body, timeoutMs);
    const status = find(res, 'statusCdr');
    const content = status ? textOf(status, 'content') : '';
    return content ? parseCdr(Buffer.from(content, 'base64'), `${doc.series}-${doc.number}`) : null;
  } catch (e) {
    if (e instanceof RejectedByFault) return null;
    throw e;
  }
}

/** Envío asíncrono (resumen diario o comunicación de baja): SUNAT devuelve un ticket. */
export async function sendSummary(url: string, sol: SolCredentials, name: string, xml: string, timeoutMs = 30_000): Promise<string> {
  const zip = zipSingle(`${name}.xml`, Buffer.from(xml, 'utf8')).toString('base64');
  try {
    const doc = await call(url, 'urn:sendSummary', sol, `<ser:sendSummary><fileName>${name}.zip</fileName><contentFile>${zip}</contentFile></ser:sendSummary>`, timeoutMs);
    const ticket = textOf(doc, 'ticket');
    if (!/^[A-Za-z0-9-]{1,40}$/.test(ticket)) throw new ProviderUnavailable('SUNAT no devolvió un ticket');
    return ticket;
  } catch (e) {
    // Un rechazo en el propio envío no genera ticket: el contenido debe corregirse.
    if (e instanceof RejectedByFault) throw new ProviderRejectedXml(e.message);
    throw e;
  }
}

/** Consulta un ticket. «PENDING» mientras SUNAT lo procesa (statusCode 98); 0 o 99 traen la constancia. */
export async function getStatus(url: string, sol: SolCredentials, ticket: string, expected: string, timeoutMs = 30_000): Promise<ProviderResult | 'PENDING'> {
  try {
    const doc = await call(url, 'urn:getStatus', sol, `<ser:getStatus><ticket>${xmlText(ticket)}</ticket></ser:getStatus>`, timeoutMs);
    const status = find(doc, 'status');
    if (!status) throw new ProviderUnavailable('SUNAT no devolvió el estado del ticket');
    const code = Number(textOf(status, 'statusCode'));
    if (code === 98) return 'PENDING';
    const content = textOf(status, 'content');
    if (!content) throw new ProviderUnavailable(`SUNAT procesó el ticket ${ticket} (código ${code}) sin devolver constancia`);
    const result = parseCdr(Buffer.from(content, 'base64'), expected);
    // 99 = procesado con errores: aunque la constancia no lo indique, no se da por aceptado.
    return code === 99 && result.outcome !== 'REJECTED' ? { ...result, outcome: 'REJECTED' } : result;
  } catch (e) {
    if (e instanceof RejectedByFault) return rejected(e);
    throw e;
  }
}
