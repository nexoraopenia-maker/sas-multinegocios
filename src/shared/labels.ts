/** Enlace a la pantalla de etiquetas con las copias precargadas: ?v=variante:copias,… */
export const MAX_COPIES = 500;

export function labelsHref(lines: { variantId: string; quantity: number }[]) {
  const copies = new Map<string, number>();
  for (const l of lines) copies.set(l.variantId, (copies.get(l.variantId) ?? 0) + l.quantity);
  const list = [...copies].filter(([, q]) => q > 0).map(([id, q]) => `${id}:${Math.min(MAX_COPIES, Math.ceil(q))}`);
  return `/app/etiquetas?v=${list.join(',')}`;
}

export function parseLabelsParam(param: string): Record<string, number> {
  return Object.fromEntries(param.split(',').flatMap((part) => {
    const [id, q] = part.split(':');
    const copies = Number(q);
    return id && Number.isInteger(copies) && copies > 0 ? [[id, Math.min(MAX_COPIES, copies)]] : [];
  }));
}

export interface LabelLot { code: string; expiresAt: string | null }

/**
 * Lote que se imprime en la etiqueta: el que vence primero con existencias en la sucursal (el que se vende primero).
 * Sin lotes con existencias, o si el producto no controla vencimiento, la etiqueta no lleva lote.
 */
export function labelLot(
  lots: { id: string; variantId: string; code: string; expiresAt: string | null }[],
  balances: { branchId: string; variantId: string; lotId: string | null; quantity: number }[],
  branchId: string, variantId: string,
): LabelLot | null {
  const byId = new Map(lots.filter((l) => l.variantId === variantId).map((l) => [l.id, l]));
  const live = balances.filter((b) => b.branchId === branchId && b.variantId === variantId && b.lotId && b.quantity > 0)
    .map((b) => byId.get(b.lotId!)).filter((l): l is NonNullable<typeof l> => !!l)
    .sort((a, b) => (a.expiresAt ?? '9999-12-31').localeCompare(b.expiresAt ?? '9999-12-31') || a.code.localeCompare(b.code));
  return live[0] ? { code: live[0].code, expiresAt: live[0].expiresAt } : null;
}

const dmy = (iso: string) => iso.split('-').reverse().join('/');
/** Texto de la etiqueta: «Lote L1 · Vence 31/03/2027» (solo lo que exista). */
export const lotLine = (lot: LabelLot | null) => (lot ? [`Lote ${lot.code}`, lot.expiresAt ? `Vence ${dmy(lot.expiresAt)}` : ''].filter(Boolean).join(' · ') : '');

export const LABEL_CSV_HEADER = ['Producto', 'Marca', 'SKU', 'Código de barras', 'Precio', 'Lote', 'Vence', 'Copias'] as const;
