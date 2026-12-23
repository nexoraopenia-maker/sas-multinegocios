/**
 * Filtros combinados del catálogo (inventario y punto de venta): marca, categoría y estado de vencimiento.
 * Reglas puras: el índice de vencimientos se arma una sola vez por pantalla (un recorrido de saldos y lotes), de modo
 * que filtrar cientos o miles de variantes no repite búsquedas por cada fila.
 */
import { daysUntil, fold } from './catalog-display';
import type { Snapshot } from './snapshot';
import { expiryDaysFor } from './snapshot';
import { todayISO } from './stock';

export type ExpiryState = 'ok' | 'soon' | 'expired';
export const EXPIRY_STATES: Record<ExpiryState, string> = { ok: 'Vigente', soon: 'Por vencer', expired: 'Vencido' };

/** Valor del filtro de marca para los productos sin marca. */
export const BRAND_NONE = '__none';

export interface ExpiryInfo { state: ExpiryState; expiresAt: string; days: number }

type ExpiryView = Pick<Snapshot, 'lots' | 'balances' | 'products' | 'variants' | 'settings'> & Partial<Pick<Snapshot, 'expiryAlerts'>>;

/**
 * Lote con existencias que vence primero de cada variante de la sucursal (solo productos que controlan vencimiento) y
 * su estado: vencido, por vencer (dentro de los días de aviso del producto o del negocio) o vigente.
 * Las variantes sin lotes con fecha no aparecen: no hay nada que clasificar.
 */
export function buildExpiryIndex(view: ExpiryView, branchId: string, today = todayISO()): Map<string, ExpiryInfo> {
  const lotDate = new Map(view.lots.filter((l) => l.expiresAt).map((l) => [l.id, l.expiresAt as string]));
  const productOf = new Map(view.variants.map((v) => [v.id, v.productId]));
  const tracked = new Map(view.products.filter((p) => p.tracksExpiry).map((p) => [p.id, p]));
  const earliest = new Map<string, string>();
  for (const b of view.balances) {
    if (b.branchId !== branchId || !b.lotId || b.quantity <= 0) continue;
    const date = lotDate.get(b.lotId);
    const productId = productOf.get(b.variantId);
    if (!date || !productId || !tracked.has(productId)) continue;
    const current = earliest.get(b.variantId);
    if (!current || date < current) earliest.set(b.variantId, date);
  }
  const out = new Map<string, ExpiryInfo>();
  for (const [variantId, expiresAt] of earliest) {
    const days = daysUntil(expiresAt, today);
    const ahead = expiryDaysFor(view, productOf.get(variantId)!);
    out.set(variantId, { state: days < 0 ? 'expired' : days <= ahead ? 'soon' : 'ok', expiresAt, days });
  }
  return out;
}

const proper = (label: string) => label !== label.toLowerCase() && label !== label.toUpperCase();

export interface BrandOption { key: string; label: string; count: number }

/**
 * Marcas ya usadas en el negocio para sugerir y filtrar. «Dior», «dior » y «DIOR» son la misma marca (se muestra la
 * grafía más usada); marcas distintas nunca se funden. Los productos sin marca se cuentan aparte (`BRAND_NONE`).
 */
export function brandOptions(products: { brand: string | null | undefined }[]): { brands: BrandOption[]; withoutBrand: number } {
  const groups = new Map<string, { spellings: Map<string, number>; count: number }>();
  let withoutBrand = 0;
  for (const p of products) {
    const label = (p.brand ?? '').trim().replace(/\s+/g, ' ');
    if (!label) { withoutBrand++; continue; }
    const key = fold(label);
    const g = groups.get(key) ?? { spellings: new Map(), count: 0 };
    g.spellings.set(label, (g.spellings.get(label) ?? 0) + 1);
    g.count++;
    groups.set(key, g);
  }
  const brands = [...groups].map(([key, g]) => ({
    key, count: g.count,
    // La grafía más usada; a igualdad, la «bien escrita» (Dior antes que dior o DIOR) y luego el orden alfabético.
    label: [...g.spellings].sort((a, b) => b[1] - a[1] || Number(proper(b[0])) - Number(proper(a[0])) || a[0].localeCompare(b[0]))[0][0],
  })).sort((a, b) => a.label.localeCompare(b.label, 'es'));
  return { brands, withoutBrand };
}

export interface CatalogFilter { brand: string; category: string; expiry: '' | ExpiryState }
export const NO_FILTER: CatalogFilter = { brand: '', category: '', expiry: '' };
export const hasFilter = (f: CatalogFilter) => !!(f.brand || f.category || f.expiry);

interface Filterable { product: { brand: string | null | undefined; categoryId: string }; variant: { id: string } }

/** ¿El artículo cumple todos los filtros activos? Filtro vacío = sin restricción. */
export function matchesFilter(item: Filterable, f: CatalogFilter, index: Map<string, ExpiryInfo>): boolean {
  if (f.category && item.product.categoryId !== f.category) return false;
  if (f.brand) {
    const brand = fold((item.product.brand ?? '').replace(/\s+/g, ' '));
    if (f.brand === BRAND_NONE ? brand !== '' : brand !== f.brand) return false;
  }
  if (f.expiry && index.get(item.variant.id)?.state !== f.expiry) return false;
  return true;
}

export const filterByCatalog = <T extends Filterable>(items: T[], f: CatalogFilter, index: Map<string, ExpiryInfo>): T[] =>
  hasFilter(f) ? items.filter((i) => matchesFilter(i, f, index)) : items;

/**
 * Etiqueta de rotación para el cajero: solo lotes por vencer con existencias. Es una sugerencia visual (vender primero
 * esto); no cambia precios ni aplica descuentos.
 */
export function rotationHint(info: ExpiryInfo | undefined): { text: string; title: string } | null {
  if (info?.state !== 'soon') return null;
  return { text: 'Rotación sugerida', title: 'Próximo a vencer: conviene venderlo primero. No cambia el precio ni aplica descuentos.' };
}
