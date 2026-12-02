/**
 * Proveedor de emisión electrónica. El modo se elige por entorno (SUNAT_MODE):
 *  - off (por defecto): no se envía nada; los comprobantes quedan en cola. Es lo seguro hasta configurar un proveedor.
 *  - simulation: responde «aceptado» sin contactar a nadie. Solo para desarrollo y pruebas: NO tiene valor tributario.
 *    En producción exige además SUNAT_ALLOW_SIMULATION=true.
 *  - http: envía el comprobante estructurado (JSON) a un PSE/OSE por HTTPS (SUNAT_HTTP_URL, SUNAT_HTTP_TOKEN).
 *    El contrato es genérico (ver DECISIONES.md) y debe ajustarse al proveedor elegido. El PSE genera el XML UBL, lo firma
 *    y lo envía a SUNAT; este sistema registra la constancia (CDR). La firma directa con el .pfx del negocio y el envío
 *    SOAP a SUNAT NO están implementados.
 * Antes de enviar, el flujo (domain/fiscal-emit.ts) llama a assertFiscalReady: sin certificado vigente no se emite.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';

export interface InvoiceDocument {
  /** Estable entre reintentos: el proveedor debe devolver el mismo resultado para la misma clave. */
  idempotencyKey: string;
  environment: 'BETA' | 'PRODUCCION';
  issuer: { ruc: string; legalName: string };
  type: '01' | '03';
  series: string;
  number: number;
  issueDate: string;
  currency: string;
  buyer: { docType: string; docNumber: string; name: string };
  items: { description: string; quantity: number; unitPrice: number; total: number }[];
  totals: { taxable: number; igv: number; total: number };
}

export interface ProviderResult {
  outcome: 'ACCEPTED' | 'ACCEPTED_OBS' | 'REJECTED';
  cdrCode: string; cdrMessage: string; observations: string[]; ticket?: string; hash?: string; simulated: boolean;
}

/** Fallo transitorio (red, tiempo agotado, 5xx, credenciales): se reintenta con el mismo número. */
export class ProviderUnavailable extends Error {}

export interface InvoiceProvider { mode: 'simulation' | 'http'; send(doc: InvoiceDocument): Promise<ProviderResult> }

export const simulationProvider: InvoiceProvider = {
  mode: 'simulation',
  async send(doc) {
    const hash = createHash('sha256').update(doc.idempotencyKey).digest('base64');
    return { outcome: 'ACCEPTED', cdrCode: '0', cdrMessage: `SIMULACIÓN: ${doc.series}-${doc.number} sin valor tributario`, observations: [], ticket: `SIM-${hash.slice(0, 10)}`, hash, simulated: true };
  },
};

const httpResponse = z.object({
  accepted: z.boolean(), cdrCode: z.string().max(20).optional(), cdrMessage: z.string().max(500).optional(),
  observations: z.array(z.string().max(300)).max(50).optional(), ticket: z.string().max(100).optional(), hash: z.string().max(200).optional(),
});

export function httpProvider(url: string, token: string, timeoutMs = 20_000): InvoiceProvider {
  return {
    mode: 'http',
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

/** Elige el proveedor según el entorno. Se lee en cada envío para poder cambiarlo sin reiniciar pruebas. */
export function chooseProvider(env: Record<string, string | undefined> = process.env): ProviderChoice {
  const mode = (env.SUNAT_MODE ?? 'off').toLowerCase();
  if (mode === 'simulation') {
    if (env.NODE_ENV === 'production' && env.SUNAT_ALLOW_SIMULATION !== 'true') {
      return { provider: null, reason: 'La simulación está prohibida en producción (SUNAT_ALLOW_SIMULATION).' };
    }
    return { provider: simulationProvider };
  }
  if (mode === 'http') {
    const url = env.SUNAT_HTTP_URL ?? '';
    const token = env.SUNAT_HTTP_TOKEN ?? '';
    let parsed: URL | null = null;
    try { parsed = new URL(url); } catch { /* se informa abajo */ }
    if (!parsed || !token) return { provider: null, reason: 'Falta SUNAT_HTTP_URL o SUNAT_HTTP_TOKEN para el envío por HTTP.' };
    const local = ['localhost', '127.0.0.1'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(local && env.NODE_ENV !== 'production')) return { provider: null, reason: 'SUNAT_HTTP_URL debe usar HTTPS.' };
    return { provider: httpProvider(url, token) };
  }
  return { provider: null, reason: 'El envío a SUNAT no está activado en este entorno (SUNAT_MODE=off).' };
}
