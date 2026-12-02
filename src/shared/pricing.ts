/** Precio menor (unitario) y por mayor / caja. Una sola regla para el dispositivo y el servidor. */
export type PriceTier = 'RETAIL' | 'WHOLESALE';

export interface PricedVariant { price: number; wholesalePrice?: number | null; wholesaleMinQty?: number | null }

/** El precio por mayor aplica solo si existe y la cantidad alcanza el mínimo (por defecto 1). */
export function wholesaleApplies(v: PricedVariant, quantity: number): boolean {
  return v.wholesalePrice != null && v.wholesalePrice > 0 && quantity >= (v.wholesaleMinQty ?? 1);
}

export function priceFor(v: PricedVariant, quantity: number, tier: PriceTier): number {
  return tier === 'WHOLESALE' && wholesaleApplies(v, quantity) ? (v.wholesalePrice as number) : v.price;
}

/** Cantidad que falta para llegar al precio por mayor (0 si ya aplica o no existe). */
export function missingForWholesale(v: PricedVariant, quantity: number): number {
  if (v.wholesalePrice == null || v.wholesalePrice <= 0 || wholesaleApplies(v, quantity)) return 0;
  return Math.round(((v.wholesaleMinQty ?? 1) - quantity) * 1000) / 1000;
}
