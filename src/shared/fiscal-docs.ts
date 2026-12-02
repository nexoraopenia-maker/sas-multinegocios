/** Reglas de comprobantes electrónicos (boleta y factura) compartidas por servidor y dispositivo. */
import type { FiscalDoc } from './fiscal';

export const IGV_RATE = 0.18;
/** Desde este total (S/), la boleta exige identificar al comprador. */
export const BOLETA_ID_THRESHOLD = 700;
export const SERIES_PATTERN = { BOLETA: /^B[A-Z0-9]{3}$/, FACTURA: /^F[A-Z0-9]{3}$/ } as const;
export const DEFAULT_SERIES = { BOLETA: 'B001', FACTURA: 'F001' } as const;

const r2 = (n: number) => Math.round(n * 100) / 100;

/** RUC peruano: 11 dígitos, prefijo conocido y dígito verificador (módulo 11). */
export function isValidRuc(ruc: string): boolean {
  if (!/^\d{11}$/.test(ruc) || !/^(10|15|16|17|20)/.test(ruc)) return false;
  const weights = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  const sum = weights.reduce((s, w, i) => s + w * Number(ruc[i]), 0);
  const digit = (11 - (sum % 11)) % 10;
  return digit === Number(ruc[10]);
}

export const isValidDni = (dni: string) => /^\d{8}$/.test(dni);

export type BuyerDocType = '6' | '1' | '0';
export interface Buyer { docType: BuyerDocType; docNumber: string; name: string }

/**
 * Identifica al comprador y valida su documento según el tipo de comprobante.
 * Factura: RUC válido. Boleta: DNI o RUC válido si se indica; obligatorio desde S/ 700.
 */
export function resolveBuyer(doc: FiscalDoc, total: number, customer: { name: string; docNumber: string } | null): { ok: true; buyer: Buyer } | { ok: false; reason: string } {
  const number = (customer?.docNumber ?? '').replace(/\s/g, '');
  const name = (customer?.name ?? '').trim();
  if (doc === 'FACTURA') {
    if (!isValidRuc(number)) return { ok: false, reason: 'La factura requiere un RUC válido del cliente (11 dígitos con dígito verificador).' };
    return { ok: true, buyer: { docType: '6', docNumber: number, name: name || 'CLIENTE' } };
  }
  if (!number) {
    if (total >= BOLETA_ID_THRESHOLD) return { ok: false, reason: `Las boletas desde S/ ${BOLETA_ID_THRESHOLD} requieren el DNI o RUC del cliente.` };
    return { ok: true, buyer: { docType: '0', docNumber: '', name: 'CLIENTES VARIOS' } };
  }
  if (isValidDni(number)) return { ok: true, buyer: { docType: '1', docNumber: number, name: name || 'CLIENTE' } };
  if (isValidRuc(number)) return { ok: true, buyer: { docType: '6', docNumber: number, name: name || 'CLIENTE' } };
  return { ok: false, reason: 'El documento del cliente no es un DNI (8 dígitos) ni un RUC válido.' };
}

/** Los precios incluyen IGV: base imponible = total / 1.18 y IGV = diferencia. */
export function splitIgv(total: number): { taxable: number; igv: number; total: number } {
  const taxable = r2(total / (1 + IGV_RATE));
  return { taxable, igv: r2(total - taxable), total: r2(total) };
}

export const formatDocNumber = (series: string, number: number) => `${series}-${String(number).padStart(8, '0')}`;

export const DOC_STATUS_LABELS: Record<string, string> = {
  QUEUED: 'En cola', SENDING: 'Enviando', ACCEPTED: 'Aceptado', ACCEPTED_OBS: 'Aceptado con observaciones', REJECTED: 'Rechazado', ERROR: 'Error: se reintentará', SENT: 'Enviado',
};
