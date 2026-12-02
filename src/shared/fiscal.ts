import { todayISO } from './stock';

/** Datos del negocio que determinan si puede emitir boletas y facturas electrónicas. */
export interface FiscalFacts { enabled: boolean; configured: boolean; certificate: boolean; expiresAt: string | null }
export type FiscalState = 'DISABLED' | 'NOT_CONFIGURED' | 'NO_CERTIFICATE' | 'NO_EXPIRY' | 'EXPIRED' | 'READY';
export interface FiscalStatus { state: FiscalState; ready: boolean; message: string; daysLeft: number | null }

export const NO_FISCAL: FiscalFacts = { enabled: false, configured: false, certificate: false, expiresAt: null };
export const FISCAL_DOCS = { BOLETA: { label: 'Boleta electrónica', code: '03' }, FACTURA: { label: 'Factura electrónica', code: '01' } } as const;
export type FiscalDoc = keyof typeof FISCAL_DOCS;

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/**
 * Una boleta o factura electrónica solo se puede emitir con la función activada por el SuperAdmin Y un
 * certificado digital cargado y vigente. La vigencia es el último día en que el certificado sirve.
 */
export function fiscalStatus(f: FiscalFacts, today = todayISO()): FiscalStatus {
  const blocked = (state: FiscalState, message: string): FiscalStatus => ({ state, ready: false, message, daysLeft: null });
  if (!f.enabled) return blocked('DISABLED', 'La facturación electrónica no está habilitada para tu cuenta.');
  if (!f.configured) return blocked('NOT_CONFIGURED', 'Falta configurar el RUC, el usuario SOL y el certificado digital (Configuración → SUNAT).');
  if (!f.certificate) return blocked('NO_CERTIFICATE', 'Falta cargar el certificado digital.');
  if (!f.expiresAt) return blocked('NO_EXPIRY', 'Registra la fecha de vencimiento del certificado digital para poder emitir.');
  if (f.expiresAt < today) return blocked('EXPIRED', `El certificado digital venció el ${f.expiresAt}. Renuévalo para emitir.`);
  const daysLeft = daysBetween(today, f.expiresAt);
  return { state: 'READY', ready: true, daysLeft, message: daysLeft <= 30 ? `El certificado digital vence en ${daysLeft} día(s): renuévalo pronto.` : 'Certificado digital vigente.' };
}
