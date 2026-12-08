/**
 * Proveedor de emisión electrónica. El modo se elige por entorno (SUNAT_MODE):
 *  - off (por defecto): no se envía nada; los comprobantes quedan en cola. Es lo seguro hasta configurar un envío.
 *  - simulation: genera y firma el XML y responde «aceptado» sin contactar a nadie. NO tiene valor tributario.
 *    En producción exige además SUNAT_ALLOW_SIMULATION=true.
 *  - sunat: genera el XML UBL 2.1, lo firma con el .pfx del negocio y lo envía a SUNAT (SOAP sendBill). El entorno
 *    Beta o Producción lo elige cada negocio en su configuración; enviar a Producción exige SUNAT_ALLOW_PRODUCTION=true.
 *  - http: envía el comprobante estructurado (JSON) a un PSE/OSE por HTTPS (SUNAT_HTTP_URL, SUNAT_HTTP_TOKEN).
 *    El contrato es genérico (ver DECISIONES.md) y debe ajustarse al proveedor elegido; el PSE firma y envía.
 * Antes de enviar, el flujo (domain/fiscal-emit.ts) llama a assertFiscalReady: sin certificado vigente no se emite.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ProviderDuplicate, ProviderUnavailable, type ProviderResult } from './errors';
import { getStatus, getStatusCdr, sendBill, sendSummary, SUNAT_ENDPOINTS, type SolCredentials } from './soap';

export { ProviderDuplicate, ProviderRejectedXml, ProviderUnavailable, type ProviderResult } from './errors';

export interface InvoiceDocument {
  /** Estable entre reintentos: el proveedor debe devolver el mismo resultado para la misma clave. */
  idempotencyKey: string;
  environment: 'BETA' | 'PRODUCCION';
  issuer: { ruc: string; legalName: string; address: string; ubigeo: string; email: string };
  type: '01' | '03' | '07';
  series: string;
  number: number;
  issueDate: string;
  issueTime: string;
  currency: string;
  buyer: { docType: string; docNumber: string; name: string };
  items: {
    sku: string; description: string; quantity: number; unitPrice: number; total: number;
    /** Base imponible, IGV, valor unitario sin IGV y precio unitario cobrado (con descuento e IGV). */
    taxable: number; igv: number; unitValue: number; unitPriceWithTax: number;
  }[];
  totals: { taxable: number; igv: number; total: number };
  /** Forma de pago (obligatoria en facturas). */
  payment: { type: 'Contado' } | { type: 'Credito'; amount: number; installments: { amount: number; dueDate: string }[] };
  /** Solo notas de crédito: motivo (catálogo 09) y comprobante que modifica. */
  note?: { reasonCode: string; reasonText: string; refId: string; refType: '01' | '03' };
}

interface BatchHeader {
  idempotencyKey: string;
  environment: 'BETA' | 'PRODUCCION';
  issuer: { ruc: string; legalName: string };
  /** RC-AAAAMMDD-N o RA-AAAAMMDD-N. */
  name: string;
  issueDate: string;
  referenceDate: string;
  currency: string;
}
export interface SummaryBatch extends BatchHeader {
  kind: 'SUMMARY';
  lines: {
    type: '03' | '07'; id: string; buyer: { docType: string; docNumber: string }; action: 'ADD' | 'VOID';
    total: number; taxable: number; igv: number; ref?: { id: string; type: '03' };
  }[];
}
export interface VoidedBatch extends BatchHeader {
  kind: 'VOID';
  lines: { type: '01' | '07'; series: string; number: number; reason: string }[];
}
export type Batch = SummaryBatch | VoidedBatch;

export interface Submission {
  /** XML firmado por este sistema (modos que firman). */
  signed?: { name: string; xml: string; hash: string };
  sol?: SolCredentials;
}

export interface InvoiceProvider {
  mode: 'simulation' | 'sunat' | 'http';
  /** El sistema debe generar y firmar el XML antes de llamar a `send`. */
  signs: boolean;
  /** Motivo por el que no puede enviar a ese entorno (no consume intentos). */
  blocked?(environment: InvoiceDocument['environment']): string;
  send(doc: InvoiceDocument, submission: Submission): Promise<ProviderResult>;
  /** Resúmenes y bajas (asíncronos). Ausente si el proveedor no los admite: las boletas se envían una a una. */
  batches?: {
    send(batch: { name: string; environment: InvoiceDocument['environment'] }, submission: Submission): Promise<string>;
    status(ticket: string, batch: { name: string; environment: InvoiceDocument['environment'] }, submission: Submission): Promise<ProviderResult | 'PENDING'>;
  };
}

export const simulationProvider: InvoiceProvider = {
  mode: 'simulation',
  signs: true,
  batches: {
    async send(batch) { return `SIM-${createHash('sha256').update(batch.name).digest('hex').slice(0, 12)}`; },
    async status(_ticket, batch) { return { outcome: 'ACCEPTED', cdrCode: '0', cdrMessage: `SIMULACIÓN: ${batch.name} sin valor tributario`, observations: [], simulated: true }; },
  },
  async send(doc, submission) {
    const hash = submission.signed?.hash ?? createHash('sha256').update(doc.idempotencyKey).digest('base64');
    return { outcome: 'ACCEPTED', cdrCode: '0', cdrMessage: `SIMULACIÓN: ${doc.series}-${doc.number} sin valor tributario`, observations: [], ticket: `SIM-${hash.slice(0, 10)}`, hash, simulated: true };
  },
};

/** Envío directo a SUNAT. `billUrl` y `consultUrl` solo se sustituyen en desarrollo y pruebas. */
export function sunatProvider(options: { allowProduction: boolean; billUrl?: string; consultUrl?: string; timeoutMs?: number }): InvoiceProvider {
  return {
    mode: 'sunat',
    signs: true,
    blocked: (environment) => (environment === 'PRODUCCION' && !options.allowProduction
      ? 'El envío a SUNAT en producción no está habilitado en este servidor (SUNAT_ALLOW_PRODUCTION=true).' : ''),
    batches: {
      async send(batch, { signed, sol }) {
        if (!signed || !sol) throw new ProviderUnavailable('Falta el XML firmado o las credenciales SOL');
        return sendSummary(options.billUrl ?? SUNAT_ENDPOINTS[batch.environment], sol, signed.name, signed.xml, options.timeoutMs);
      },
      async status(ticket, batch, { sol }) {
        if (!sol) throw new ProviderUnavailable('Faltan las credenciales SOL');
        return getStatus(options.billUrl ?? SUNAT_ENDPOINTS[batch.environment], sol, ticket, batch.name, options.timeoutMs);
      },
    },
    async send(doc, { signed, sol }) {
      if (!signed || !sol) throw new ProviderUnavailable('Falta el XML firmado o las credenciales SOL');
      const url = options.billUrl ?? SUNAT_ENDPOINTS[doc.environment];
      const expected = `${doc.series}-${doc.number}`;
      try {
        return { ...(await sendBill(url, sol, signed.name, signed.xml, expected, options.timeoutMs)), hash: signed.hash };
      } catch (e) {
        // Ya registrado: en producción las facturas permiten recuperar su constancia.
        if (!(e instanceof ProviderDuplicate) || doc.environment !== 'PRODUCCION' || !doc.series.startsWith('F')) throw e;
        const found = await getStatusCdr(options.consultUrl ?? SUNAT_ENDPOINTS.CONSULTA_CDR, sol, { ruc: doc.issuer.ruc, type: doc.type, series: doc.series, number: doc.number }, options.timeoutMs);
        if (!found) throw e;
        return { ...found, hash: signed.hash };
      }
    },
  };
}

const httpResponse = z.object({
  accepted: z.boolean(), cdrCode: z.string().max(20).optional(), cdrMessage: z.string().max(500).optional(),
  observations: z.array(z.string().max(300)).max(50).optional(), ticket: z.string().max(100).optional(), hash: z.string().max(200).optional(),
});

export function httpProvider(url: string, token: string, timeoutMs = 20_000): InvoiceProvider {
  return {
    mode: 'http',
    signs: false,
    async send(doc) {
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST', signal: AbortSignal.timeout(timeoutMs),
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Idempotency-Key': doc.idempotencyKey },
          body: JSON.stringify(doc),
        });
      } catch (e) {
        throw new ProviderUnavailable(`Sin respuesta del proveedor: ${e instanceof Error ? e.message : 'error de red'}`);
      }
      if (res.status === 401 || res.status === 403) throw new ProviderUnavailable('El proveedor rechazó las credenciales (revisa SUNAT_HTTP_TOKEN).');
      if (res.status === 429 || res.status >= 500) throw new ProviderUnavailable(`El proveedor respondió ${res.status}`);
      const body = httpResponse.safeParse(await res.json().catch(() => null));
      if (!body.success) throw new ProviderUnavailable(`Respuesta del proveedor no válida (HTTP ${res.status})`);
      const r = body.data;
      const observations = r.observations ?? [];
      return {
        outcome: !r.accepted ? 'REJECTED' : observations.length ? 'ACCEPTED_OBS' : 'ACCEPTED',
        cdrCode: r.cdrCode ?? '', cdrMessage: r.cdrMessage ?? '', observations, ticket: r.ticket, hash: r.hash, simulated: false,
      };
    },
  };
}

export type ProviderChoice = { provider: InvoiceProvider } | { provider: null; reason: string };

const parseUrl = (value: string) => { try { return new URL(value); } catch { return null; } };
const isLocal = (url: URL) => ['localhost', '127.0.0.1'].includes(url.hostname);

/** Elige el proveedor según el entorno. Se lee en cada envío para poder cambiarlo sin reiniciar pruebas. */
export function chooseProvider(env: Record<string, string | undefined> = process.env): ProviderChoice {
  const mode = (env.SUNAT_MODE ?? 'off').toLowerCase();
  const production = env.NODE_ENV === 'production';
  if (mode === 'simulation') {
    if (production && env.SUNAT_ALLOW_SIMULATION !== 'true') return { provider: null, reason: 'La simulación está prohibida en producción (SUNAT_ALLOW_SIMULATION).' };
    return { provider: simulationProvider };
  }
  if (mode === 'sunat') {
    // Las direcciones alternativas solo sirven para un servidor de pruebas local, nunca en producción.
    for (const value of [env.SUNAT_SOAP_URL, env.SUNAT_CONSULT_URL]) {
      if (!value) continue;
      const url = parseUrl(value);
      if (!url || !isLocal(url) || production) return { provider: null, reason: 'SUNAT_SOAP_URL y SUNAT_CONSULT_URL solo admiten un servidor local fuera de producción.' };
    }
    return { provider: sunatProvider({ allowProduction: env.SUNAT_ALLOW_PRODUCTION === 'true', billUrl: env.SUNAT_SOAP_URL || undefined, consultUrl: env.SUNAT_CONSULT_URL || undefined }) };
  }
  if (mode === 'http') {
    const url = parseUrl(env.SUNAT_HTTP_URL ?? '');
    const token = env.SUNAT_HTTP_TOKEN ?? '';
    if (!url || !token) return { provider: null, reason: 'Falta SUNAT_HTTP_URL o SUNAT_HTTP_TOKEN para el envío por HTTP.' };
    if (url.protocol !== 'https:' && !(isLocal(url) && !production)) return { provider: null, reason: 'SUNAT_HTTP_URL debe usar HTTPS.' };
    return { provider: httpProvider(env.SUNAT_HTTP_URL!, token) };
  }
  return { provider: null, reason: 'El envío a SUNAT no está activado en este entorno (SUNAT_MODE=off).' };
}
