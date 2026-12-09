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
    if (!name) return { ok: false, reason: 'La factura requiere la razón social del cliente.' };
    return { ok: true, buyer: { docType: '6', docNumber: number, name } };
  }
  if (!number) {
    if (total >= BOLETA_ID_THRESHOLD) return { ok: false, reason: `Las boletas desde S/ ${BOLETA_ID_THRESHOLD} requieren el DNI o RUC del cliente.` };
    return { ok: true, buyer: { docType: '0', docNumber: '', name: 'CLIENTES VARIOS' } };
  }
  if (isValidDni(number)) return { ok: true, buyer: { docType: '1', docNumber: number, name: name || 'CLIENTE' } };
  if (isValidRuc(number)) return { ok: true, buyer: { docType: '6', docNumber: number, name: name || 'CLIENTE' } };
  return { ok: false, reason: 'El documento del cliente no es un DNI (8 dígitos) ni un RUC válido.' };
}

/**
 * Por qué no se podrá emitir la factura ('' = se puede). El POS lo comprueba ANTES de cobrar, con las mismas reglas
 * del servidor: así una venta no termina como comprobante interno por un dato que se podía corregir.
 */
export function invoiceProblem(input: { customer: { name: string; docNumber: string } | null; lineTotals: number[]; creditDueDate: string | null; today: string }): string {
  const buyer = resolveBuyer('FACTURA', 0, input.customer);
  if (!buyer.ok) return buyer.reason;
  if (input.lineTotals.some((t) => t <= 0)) return 'La factura no admite productos con importe cero: quita el regalo o el descuento total.';
  if (input.creditDueDate !== null && input.creditDueDate <= input.today) return 'La factura al crédito necesita un vencimiento posterior a hoy.';
  return '';
}

/** Los precios incluyen IGV: base imponible = total / 1.18 y IGV = diferencia. */
export function splitIgv(total: number): { taxable: number; igv: number; total: number } {
  const taxable = r2(total / (1 + IGV_RATE));
  return { taxable, igv: r2(total - taxable), total: r2(total) };
}

const r10 = (n: number) => Math.round(n * 1e10) / 1e10;

export interface FiscalLine { quantity: number; total: number; taxable: number; igv: number; unitValue: number; unitPrice: number }

/**
 * Importes por línea y del comprobante. `total` es lo cobrado en la línea (ya con descuento e IGV);
 * el comprobante suma las líneas para que cabecera y detalle cuadren al céntimo.
 */
export function fiscalAmounts(items: { quantity: number; total: number }[]): { lines: FiscalLine[]; taxable: number; igv: number; total: number } {
  const lines = items.map((i) => {
    const { taxable, igv, total } = splitIgv(i.total);
    return { quantity: i.quantity, total, taxable, igv, unitValue: r10(taxable / i.quantity), unitPrice: r10(total / i.quantity) };
  });
  return { lines, taxable: r2(lines.reduce((s, l) => s + l.taxable, 0)), igv: r2(lines.reduce((s, l) => s + l.igv, 0)), total: r2(lines.reduce((s, l) => s + l.total, 0)) };
}

export const DOC_TYPE_LABELS: Record<string, string> = { '01': 'Factura', '03': 'Boleta', '07': 'Nota de crédito' };
const ANNULMENT_KINDS: Record<string, string> = { BAJA: 'comunicación de baja', RESUMEN: 'resumen diario', NOTA_CREDITO: 'nota de crédito' };

/** Texto del estado de anulación de un comprobante ('' si no tiene). */
export function annulmentLabel(state: string, kind: string | null): string {
  const by = kind ? ` (${ANNULMENT_KINDS[kind] ?? kind})` : '';
  return state === 'PENDING' ? `Anulación pendiente${by}` : state === 'SENT' ? `Anulación enviada${by}` : state === 'DONE' ? `ANULADO${by}` : state === 'FAILED' ? `Anulación rechazada${by}` : '';
}

export const formatDocNumber = (series: string, number: number) => `${series}-${String(number).padStart(8, '0')}`;

export const DOC_STATUS_LABELS: Record<string, string> = {
  QUEUED: 'Pendiente', SENDING: 'Enviando', IN_BATCH: 'En resumen · pendiente de CDR', PENDING: 'Pendiente de CDR', ACCEPTED: 'Aceptado', ACCEPTED_OBS: 'Observado', REJECTED: 'Rechazado', ERROR: 'Error', VOIDED: 'No enviado', SENT: 'Enviado',
};
