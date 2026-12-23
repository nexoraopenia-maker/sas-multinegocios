/**
 * Reposición sugerida: cruza el stock vendible de la sucursal activa con su mínimo y con sus lotes próximos a vencer o
 * vencidos. El stock vencido no cuenta como disponible (ni aquí ni en el origen del traslado). Es una base de cálculo:
 * no mueve stock; el pedido sigue el flujo de traslados con aprobación.
 */
import { daysUntil } from './catalog-display';
import { round3 } from './money';
import { todayISO } from './stock';

export type RestockReason = 'out' | 'expired' | 'low' | 'projected';
export const RESTOCK_REASON_LABELS: Record<RestockReason, string> = {
  out: 'Agotado', expired: 'Solo queda stock vencido', low: 'En o bajo el mínimo', projected: 'Quedará bajo el mínimo al vencer lo próximo',
};
/** Orden de atención: lo agotado primero. */
const PRIORITY: Record<RestockReason, number> = { out: 0, expired: 1, low: 2, projected: 3 };

export interface RestockVariant { id: string; productId: string; minStock: number; tracksExpiry: boolean }
export interface RestockSuggestion {
  variantId: string; reasons: RestockReason[];
  /** Existencias de la sucursal, de las cuales vendibles (sin vencidos), vencidas y en lotes por vencer. */
  here: number; usable: number; expired: number; expiring: number;
  /** Vendible en el origen del traslado (0 si no hay origen). */
  there: number; thereKnown: boolean;
  /** Cantidad sugerida: hasta 2× el mínimo, sin pasar lo disponible en el origen. */
  suggest: number;
}

interface Bal { branchId: string; variantId: string; lotId: string | null; quantity: number }
interface Lot { id: string; variantId: string; expiresAt: string | null }

function split(balances: Bal[], lots: Map<string, Lot>, tracked: Set<string>, branchId: string, today: string, daysFor: (variantId: string) => number) {
  const out = new Map<string, { total: number; expired: number; expiring: number }>();
  for (const b of balances) {
    if (b.branchId !== branchId || b.quantity <= 0) continue;
    const row = out.get(b.variantId) ?? { total: 0, expired: 0, expiring: 0 };
    row.total = round3(row.total + b.quantity);
    const date = b.lotId && tracked.has(b.variantId) ? lots.get(b.lotId)?.expiresAt : null;
    if (date) {
      const days = daysUntil(date, today);
      if (days < 0) row.expired = round3(row.expired + b.quantity);
      else if (days <= daysFor(b.variantId)) row.expiring = round3(row.expiring + b.quantity);
    }
    out.set(b.variantId, row);
  }
  return out;
}

export function suggestRestock(input: {
  variants: RestockVariant[]; balances: Bal[]; lots: Lot[]; branchId: string; sourceBranchId?: string;
  /** Días de aviso por producto (el propio o el del negocio). */
  daysFor: (productId: string) => number; today?: string;
}): RestockSuggestion[] {
  const today = input.today ?? todayISO();
  const lots = new Map(input.lots.map((l) => [l.id, l]));
  const tracked = new Set(input.variants.filter((v) => v.tracksExpiry).map((v) => v.id));
  const product = new Map(input.variants.map((v) => [v.id, v.productId]));
  const daysFor = (variantId: string) => input.daysFor(product.get(variantId) ?? '');
  const here = split(input.balances, lots, tracked, input.branchId, today, daysFor);
  const there = input.sourceBranchId ? split(input.balances, lots, tracked, input.sourceBranchId, today, daysFor) : null;
  const out: RestockSuggestion[] = [];
  for (const v of input.variants) {
    if (v.minStock <= 0) continue;
    const h = here.get(v.id) ?? { total: 0, expired: 0, expiring: 0 };
    const usable = round3(h.total - h.expired);
    const reasons: RestockReason[] = [];
    if (usable <= 0) reasons.push(h.total > 0 ? 'expired' : 'out');
    else if (usable <= v.minStock) reasons.push('low');
    else if (round3(usable - h.expiring) <= v.minStock) reasons.push('projected');
    if (!reasons.length) continue;
    const t = there?.get(v.id);
    const available = t ? round3(t.total - t.expired) : 0;
    const need = Math.max(0, round3(v.minStock * 2 - usable));
    out.push({
      variantId: v.id, reasons, here: h.total, usable, expired: h.expired, expiring: h.expiring,
      there: available, thereKnown: !!there, suggest: there ? Math.min(available, need) : need,
    });
  }
  return out.sort((a, b) => PRIORITY[a.reasons[0]] - PRIORITY[b.reasons[0]] || a.usable - b.usable);
}
