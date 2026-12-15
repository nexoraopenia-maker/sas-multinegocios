/**
 * Reglas de presentación del catálogo (buscador del POS, carrito, inventario). Puras y sin dependencias del
 * navegador: se usan en el dispositivo y se prueban aparte.
 */

/** Minúsculas y sin tildes, para comparar y buscar. */
export const fold = (s: string | null | undefined) => (s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

/** Marca visible: la escrita o «Sin marca». */
export const NO_BRAND = 'Sin marca';
export const brandText = (brand: string | null | undefined) => (brand ?? '').trim() || NO_BRAND;

/** Valores de los atributos como textos legibles (EDP, 100 ml, Talla M…), sin vacíos. */
export const traitValues = (attributes: Record<string, string | number> | null | undefined): string[] =>
  Object.values(attributes ?? {}).map((v) => String(v).trim()).filter(Boolean);

export type StockLevel = 'out' | 'low' | 'ok';

/** Sin stock, bajo (≤ mínimo configurado, solo si hay mínimo) o normal. */
export function stockLevel(stock: number, minStock: number): StockLevel {
  if (stock <= 0) return 'out';
  if (minStock > 0 && stock <= minStock) return 'low';
  return 'ok';
}

/**
 * Prioridad de un resultado para una búsqueda ya filtrada: 0 si el nombre o la marca empieza con la primera palabra,
 * 1 en otro caso. Solo ordena; nunca excluye resultados.
 */
export function matchRank(words: string[], name: string, brand: string | null | undefined): 0 | 1 {
  const first = words[0];
  if (!first) return 1;
  return fold(name).startsWith(first) || fold(brand).startsWith(first) ? 0 : 1;
}

/**
 * Ids de artículos que se ven iguales (mismo nombre, marca y atributos). Sirven para pedir un dato más (código)
 * en la lista, en lugar de mostrar filas idénticas.
 */
export function lookalikeIds(items: { id: string; name: string; brand: string | null | undefined; traits: string[] }[]): Set<string> {
  const groups = new Map<string, string[]>();
  for (const i of items) {
    const key = [fold(i.name), fold(i.brand), ...i.traits.map(fold)].join('|');
    groups.set(key, [...(groups.get(key) ?? []), i.id]);
  }
  return new Set([...groups.values()].filter((ids) => ids.length > 1).flat());
}

/** Últimos caracteres de un código, para distinguir artículos parecidos sin saturar la fila. */
export const codeTail = (code: string, n = 6) => (code.length > n ? `…${code.slice(-n)}` : code);

/** Opciones habituales de «días de anticipación» para avisar un vencimiento. */
export const EXPIRY_DAY_PRESETS = [3, 7, 15, 30, 60, 90] as const;

/** Días de `today` a `date` (negativo si ya pasó). Ambas en formato AAAA-MM-DD. */
export const daysUntil = (date: string, today: string) => Math.round((Date.parse(date) - Date.parse(today)) / 86400_000);

const dmy = (iso: string) => iso.split('-').reverse().join('/');

export interface ExpiryNotice { level: 'expired' | 'soon'; text: string }

/**
 * Aviso de vencimiento de un lote: «Vencido hace N d», «Vence hoy» o «Vence en N d», con la fecha. Null si el lote
 * está lejos de vencer o no tiene fecha. `daysAhead` es la anticipación configurada por el negocio.
 */
export function expiryNotice(expiresAt: string | null | undefined, today: string, daysAhead: number): ExpiryNotice | null {
  if (!expiresAt) return null;
  const days = daysUntil(expiresAt, today);
  if (days < 0) return { level: 'expired', text: `Vencido hace ${-days} d (${dmy(expiresAt)})` };
  if (days === 0) return { level: 'soon', text: `Vence hoy (${dmy(expiresAt)})` };
  if (days <= daysAhead) return { level: 'soon', text: `Vence en ${days} d (${dmy(expiresAt)})` };
  return null;
}
