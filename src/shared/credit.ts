/**
 * Cuotas de una cuenta por cobrar. La primera vence en `firstDue`; las demás, cada 30 días.
 * Los abonos se asignan a la cuota pendiente más antigua primero (FIFO por vencimiento).
 * Una sola implementación para el dispositivo (sin conexión) y el servidor.
 */
import { addDays, todayISO } from './stock';

export const MAX_INSTALLMENTS = 12;
export const INSTALLMENT_DAYS = 30;

const r2 = (n: number) => Math.round(n * 100) / 100;

export interface Installment { number: number; dueDate: string | null; amount: number; paid: number }
export type InstallmentState = 'PAID' | 'PARTIAL' | 'OVERDUE' | 'PENDING';
export const INSTALLMENT_LABELS: Record<InstallmentState, string> = { PAID: 'Pagada', PARTIAL: 'Parcial', OVERDUE: 'Vencida', PENDING: 'Pendiente' };

/** Importe de cada cuota (la última absorbe el redondeo). */
export function installmentAmount(principal: number, installments: number): number {
  return r2(principal / Math.max(1, installments));
}

export function splitInstallments(principal: number, count: number, firstDue: string | null): Installment[] {
  const n = Math.max(1, Math.min(MAX_INSTALLMENTS, count));
  const base = installmentAmount(principal, n);
  return Array.from({ length: n }, (_, i) => ({
    number: i + 1, dueDate: firstDue ? addDays(firstDue, i * INSTALLMENT_DAYS) : null, paid: 0,
    amount: i === n - 1 ? r2(principal - base * (n - 1)) : base,
  }));
}

export const remaining = (i: Installment) => r2(Math.max(0, i.amount - i.paid));

/** Pagada si está cubierta; parcial si tiene abonos; vencida si ya pasó su fecha y debe algo. */
export function installmentState(i: Installment, today = todayISO()): InstallmentState {
  if (remaining(i) <= 0.004) return 'PAID';
  if (i.dueDate && i.dueDate < today) return 'OVERDUE';
  return i.paid > 0.004 ? 'PARTIAL' : 'PENDING';
}

/** Orden FIFO: por vencimiento (sin fecha al final) y luego por número. */
export const fifoOrder = (a: Installment, b: Installment) =>
  (a.dueDate ?? '9999-12-31').localeCompare(b.dueDate ?? '9999-12-31') || a.number - b.number;

/** Reparte un abono entre las cuotas pendientes más antiguas. `rest` > 0 = sobrante (no debería ocurrir). */
export function allocateFifo(schedule: Installment[], amount: number): { allocations: { number: number; amount: number }[]; rest: number } {
  let left = r2(amount);
  const allocations: { number: number; amount: number }[] = [];
  for (const i of [...schedule].sort(fifoOrder)) {
    if (left <= 0) break;
    const take = Math.min(left, remaining(i));
    if (take <= 0) continue;
    allocations.push({ number: i.number, amount: r2(take) });
    left = r2(left - take);
  }
  return { allocations, rest: left };
}

/** Aplica la asignación a una copia del cronograma. */
export function applyAllocations(schedule: Installment[], allocations: { number: number; amount: number }[]): Installment[] {
  return schedule.map((i) => ({ ...i, paid: r2(i.paid + (allocations.find((a) => a.number === i.number)?.amount ?? 0)) }));
}

/** Próxima cuota por pagar (la más antigua con saldo). */
export const nextDueInstallment = (schedule: Installment[]) => [...schedule].sort(fifoOrder).find((i) => remaining(i) > 0.004) ?? null;

/** Cuotas vencidas con saldo y lo que suman. */
export function overdueSummary(schedule: Installment[], today = todayISO()) {
  const late = schedule.filter((i) => installmentState(i, today) === 'OVERDUE');
  return { count: late.length, amount: r2(late.reduce((s, i) => s + remaining(i), 0)) };
}

/** Cupo disponible: null = sin tope. */
export function creditAvailable(limit: number | null | undefined, owed: number): number | null {
  return limit == null ? null : r2(limit - owed);
}
