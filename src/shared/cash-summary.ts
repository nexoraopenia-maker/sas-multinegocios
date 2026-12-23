/**
 * Resumen de cierre de caja: esperado, contado y diferencia por medio de pago, pagos mixtos y abonos.
 * Reglas puras (se usan al cerrar, en el detalle del turno y en las pruebas).
 */
import { round2 } from './money';

export const RECONCILE_METHODS = ['CASH', 'YAPE', 'PLIN', 'CARD', 'TRANSFER'] as const;
export type ReconcileMethod = (typeof RECONCILE_METHODS)[number];
const TOLERANCE = 0.005;

export type ReconcileStatus = 'ok' | 'short' | 'over' | 'pending';
export interface MethodReconciliation { method: ReconcileMethod; expected: number; counted: number | null; difference: number | null; status: ReconcileStatus }

/**
 * Esperado vs contado por medio de pago. Diferencia = contado − esperado: negativa = falta dinero, positiva = sobra.
 * Sin conteo (caja abierta) las filas quedan «pendiente». La diferencia total es la suma de las diferencias por medio.
 */
export function reconcile(expected: Record<string, number> | null | undefined, counted: Record<string, number> | null | undefined) {
  const methods: MethodReconciliation[] = RECONCILE_METHODS.map((method) => {
    const e = round2(expected?.[method] ?? 0);
    if (!counted) return { method, expected: e, counted: null, difference: null, status: 'pending' as const };
    const c = round2(counted[method] ?? 0);
    const d = round2(c - e);
    return { method, expected: e, counted: c, difference: d, status: Math.abs(d) <= TOLERANCE ? 'ok' as const : d < 0 ? 'short' as const : 'over' as const };
  });
  const difference = counted ? round2(methods.reduce((s, m) => s + (m.difference ?? 0), 0)) : null;
  return { methods, difference, mismatched: methods.filter((m) => m.status === 'short' || m.status === 'over').map((m) => m.method) };
}

export interface PaymentRow { saleId: string; method: string; amount: number; collection: boolean }
export interface PaymentSummary {
  /** Ventas con cobro en el turno (sin contar abonos de crédito). */
  sales: number;
  /** Cobrado por medio, ventas y abonos juntos (vales incluidos). */
  byMethod: Record<string, { count: number; total: number }>;
  /** Ventas pagadas con dos o más medios distintos. */
  mixed: { count: number; total: number };
  /** Abonos posteriores de ventas al crédito. */
  collections: { count: number; total: number };
}

export function summarizePayments(rows: PaymentRow[]): PaymentSummary {
  const byMethod: PaymentSummary['byMethod'] = {};
  const sales = new Map<string, { methods: Set<string>; total: number }>();
  const collections = { count: 0, total: 0 };
  for (const p of rows) {
    const m = (byMethod[p.method] ??= { count: 0, total: 0 });
    m.count++; m.total = round2(m.total + p.amount);
    if (p.collection) { collections.count++; collections.total = round2(collections.total + p.amount); continue; }
    // Los reembolsos (importes negativos) restan al medio, pero no son ventas ni pagos mixtos.
    if (p.amount <= 0) continue;
    const s = sales.get(p.saleId) ?? { methods: new Set<string>(), total: 0 };
    s.methods.add(p.method); s.total = round2(s.total + p.amount);
    sales.set(p.saleId, s);
  }
  const mixed = [...sales.values()].filter((s) => s.methods.size > 1);
  return { sales: sales.size, byMethod, mixed: { count: mixed.length, total: round2(mixed.reduce((t, s) => t + s.total, 0)) }, collections };
}

export interface PendingDocument { label: string; type: string; status: string }
export const PENDING_FISCAL = ['QUEUED', 'SENDING', 'IN_BATCH', 'ERROR'] as const;
export const FISCAL_STATUS_LABELS: Record<string, string> = { QUEUED: 'En cola', SENDING: 'Enviando', IN_BATCH: 'En resumen, esperando la constancia', ERROR: 'Con error (se reintenta)', REJECTED: 'Rechazado' };

export interface CashSummary {
  sessionId: string; closed: boolean;
  methods: MethodReconciliation[]; difference: number | null;
  payments: PaymentSummary;
  sales: { count: number; total: number; voided: { count: number; total: number } };
  /** Comprobantes electrónicos del turno que aún no tienen resultado definitivo (o fueron rechazados). */
  pendingDocuments: PendingDocument[];
}
