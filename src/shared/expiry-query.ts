/**
 * Consulta de vencimientos (asistente de IA): una sola regla para qué días de aviso se aplican y qué se informa.
 *
 * Prioridad de los días de aviso para «por vencer»:
 *   1. Un rango pedido de forma explícita en la pregunta (`dias` > 0): vale para todos los productos.
 *   2. El aviso propio del producto, si lo tiene.
 *   3. Los días configurados del negocio.
 * Los interruptores de alertas de la cuenta mandan: si «vencidos» o «por vencer» están apagados no se informan.
 */
import { computeAlerts, type AlertBalance, type AlertLot, type AlertSwitches, type AlertVariant, type ExpiryAlert } from './alerts';
import { daysUntil } from './catalog-display';
import { todayISO } from './stock';

export type ExpiryState = 'vencidos' | 'por_vencer';
export interface ExpiryQueryVariant extends AlertVariant { productId: string }

export interface ExpiryQueryRow extends Omit<ExpiryAlert, 'variantId'> {
  diasRestantes: number;
  /** Días de aviso aplicados a este producto y de dónde salen. */
  diasAviso: number;
  origenAviso: 'consulta' | 'producto' | 'negocio';
}
export interface ExpiryQueryResult {
  estado: ExpiryState;
  /** false = el negocio (o el proveedor) apagó esta alerta: no se informa. */
  activa: boolean;
  mensaje?: string;
  diasNegocio: number;
  /** Desglose, solo de las alertas activas. */
  resumen: { vencidos?: number; porVencer?: number };
  total: number;
  items: (ExpiryQueryRow & { variantId: string })[];
}

export function expiryQuery(input: {
  variants: ExpiryQueryVariant[]; balances: AlertBalance[]; lots: AlertLot[]; branchIds: string[];
  switches: AlertSwitches; ownDays: Record<string, number>; estado: ExpiryState; dias: number; today?: string;
}): ExpiryQueryResult {
  const today = input.today ?? todayISO();
  const explicit = input.dias > 0 ? input.dias : 0;
  const apply = (v: ExpiryQueryVariant) => ({ ...v, expiryDays: explicit || input.ownDays[v.productId] || null });
  const alerts = computeAlerts({
    variants: input.variants.map(apply), balances: input.balances, lots: input.lots, branchIds: input.branchIds, today,
    switches: { expired: true, expiring: true, lowStock: false, daysAhead: input.switches.daysAhead },
  });
  const on = { vencidos: input.switches.expired, por_vencer: input.switches.expiring };
  const resumen = { ...(on.vencidos ? { vencidos: alerts.expired.length } : {}), ...(on.por_vencer ? { porVencer: alerts.expiring.length } : {}) };
  const base = { estado: input.estado, diasNegocio: input.switches.daysAhead, resumen };
  if (!on[input.estado]) {
    return { ...base, activa: false, total: 0, items: [], mensaje: `La alerta de productos ${input.estado === 'vencidos' ? 'vencidos' : 'por vencer'} está desactivada en esta cuenta.` };
  }
  const byVariant = new Map(input.variants.map((v) => [v.id, v]));
  const list = input.estado === 'vencidos' ? alerts.expired : alerts.expiring;
  return {
    ...base, activa: true, total: list.length,
    items: list.map((a) => {
      const own = input.ownDays[byVariant.get(a.variantId)?.productId ?? ''];
      return {
        variantId: a.variantId, label: a.label, sku: a.sku, branchId: a.branchId, lotCode: a.lotCode, expiresAt: a.expiresAt, quantity: a.quantity,
        diasRestantes: daysUntil(a.expiresAt, today), diasAviso: explicit || own || input.switches.daysAhead,
        origenAviso: explicit ? 'consulta' : own ? 'producto' : 'negocio',
      };
    }),
  };
}
