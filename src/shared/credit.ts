/** Cuotas simples de una cuenta por cobrar: la primera vence en `firstDue`, las demás cada 30 días. */
import { addDays } from './stock';

export const MAX_INSTALLMENTS = 12;
export const INSTALLMENT_DAYS = 30;

export interface InstallmentFacts { principal: number; installments: number; balance: number; firstDue: string | null }

/** Importe de cada cuota (la última absorbe el redondeo). */
export function installmentAmount(principal: number, installments: number): number {
  return Math.round((principal / Math.max(1, installments)) * 100) / 100;
}

/** Próxima cuota por pagar y su vencimiento; null si no hay fecha. */
export function nextInstallment(f: InstallmentFacts): { index: number; due: string | null; amount: number } {
  const n = Math.max(1, f.installments);
  const each = f.principal / n;
  const paid = Math.max(0, f.principal - f.balance);
  const done = each > 0 ? Math.min(n - 1, Math.floor((paid + 0.005) / each)) : 0;
  return { index: done + 1, due: f.firstDue ? addDays(f.firstDue, done * INSTALLMENT_DAYS) : null, amount: installmentAmount(f.principal, n) };
}

/** Cupo disponible: null = sin tope. */
export function creditAvailable(limit: number | null | undefined, owed: number): number | null {
  return limit == null ? null : Math.round((limit - owed) * 100) / 100;
}
