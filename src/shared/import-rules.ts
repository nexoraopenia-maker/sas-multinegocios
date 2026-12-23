/**
 * Reglas puras de la carga masiva (Excel / CSV): encabezados, fechas, días de aviso y marcas. Sin acceso a la base de
 * datos, para probarlas aparte; el servidor las aplica fila por fila.
 */
import { brandOptions } from './catalog-filters';
import { fold } from './catalog-display';

/** Días de aviso admitidos en la carga masiva (vacío = el aviso del negocio). */
export const AVISO_DAYS = [3, 7, 15, 30, 60, 90] as const;
export const MAX_BRAND_LENGTH = 80;

/** Sinónimos de encabezados: la plantilla anterior y las variantes que suele escribir la gente. */
const HEADER_ALIASES: Record<string, string> = {
  nombre_del_producto: 'nombre', producto: 'nombre', categoría: 'categoria',
  codigo: 'codigo_barras', codigo_de_barras: 'codigo_barras', cod_barras: 'codigo_barras',
  stock_inicial: 'stock', cantidad: 'stock', stock_minimo: 'stock_minimo', minimo: 'stock_minimo',
  numero_de_lote: 'lote', nro_lote: 'lote', n_lote: 'lote',
  fecha_vencimiento: 'vence', fecha_de_vencimiento: 'vence', vencimiento: 'vence', caducidad: 'vence', fecha_vence: 'vence',
  aviso_de_vencimiento: 'aviso_vencimiento', aviso_dias: 'aviso_vencimiento', avisar_dias: 'aviso_vencimiento', aviso: 'aviso_vencimiento',
  aviso_de_vencimiento_dias: 'aviso_vencimiento', aviso_vencimiento_dias: 'aviso_vencimiento',
};

/** Encabezado normalizado: sin tildes ni mayúsculas y con guiones bajos. Las columnas `attr:` solo se pasan a minúsculas. */
export function normalizeHeader(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith('attr:')) return trimmed;
  const key = fold(raw).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return HEADER_ALIASES[key] ?? key;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** AAAA-MM-DD, DD/MM/AAAA o DD-MM-AAAA; la fecha debe existir en el calendario. */
export function parseImportDate(text: string, field = 'vence'): Parsed<string | null> {
  const t = text.trim();
  if (!t) return { ok: true, value: null };
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t);
  const dmy = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(t);
  const [y, m, d] = iso ? [iso[1], iso[2], iso[3]] : dmy ? [dmy[3], dmy[2], dmy[1]] : [];
  if (!y) return { ok: false, error: `${field} debe tener formato AAAA-MM-DD (por ejemplo 2027-03-31) o DD/MM/AAAA` };
  const year = Number(y), month = Number(m), day = Number(d);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return { ok: false, error: `${field}: la fecha ${t} no existe` };
  if (year < 2000 || year > 2100) return { ok: false, error: `${field}: el año ${year} está fuera de rango` };
  return { ok: true, value: `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` };
}

/** Días de aviso: vacío = heredar (null); solo 3, 7, 15, 30, 60 o 90. */
export function parseAvisoDays(text: string): Parsed<number | null> {
  const t = text.trim().replace(/\s*d[ií]as?$/i, '');
  if (!t) return { ok: true, value: null };
  const n = /^\d+$/.test(t) ? Number(t) : NaN;
  if (!(AVISO_DAYS as readonly number[]).includes(n)) return { ok: false, error: `aviso_vencimiento debe ser ${AVISO_DAYS.slice(0, -1).join(', ')} o ${AVISO_DAYS.at(-1)} días (o vacío para usar el aviso del negocio)` };
  return { ok: true, value: n };
}

/** Marcas ya vistas (las del negocio y las de las filas anteriores del archivo), por clave sin tildes ni mayúsculas. */
export type BrandRegistry = Map<string, string>;

export const brandRegistry = (products: { brand: string | null | undefined }[]): BrandRegistry =>
  new Map(brandOptions(products).brands.map((b) => [b.key, b.label]));

export const cleanBrand = (raw: string) => raw.replace(/\s+/g, ' ').trim();

/**
 * Marca normalizada: espacios sobrantes fuera y, si ya existe una igual salvo mayúsculas, tildes o espacios («dior »,
 * «DIOR»), se usa la grafía registrada. Marcas distintas («Dior» / «Diorella») nunca se funden.
 * `unified` indica que se cambió respecto de lo escrito (para avisarlo en el reporte).
 */
export function normalizeBrand(raw: string, registry: BrandRegistry): { brand: string; unified: boolean } | { error: string } {
  const typed = cleanBrand(raw);
  if (!typed) return { brand: '', unified: false };
  if (typed.length > MAX_BRAND_LENGTH) return { error: `La marca supera ${MAX_BRAND_LENGTH} caracteres` };
  const key = fold(typed);
  const known = registry.get(key);
  if (known) return { brand: known, unified: known !== raw.trim() };
  registry.set(key, typed);
  return { brand: typed, unified: typed !== raw.trim() };
}

export type RowStatus = 'created' | 'updated' | 'stock' | 'unchanged' | 'error';
export const ROW_STATUS_LABELS: Record<RowStatus, string> = { created: 'Creado', updated: 'Actualizado', stock: 'Stock sumado', unchanged: 'Sin cambios', error: 'Error' };
export interface RowResult { row: number; status: RowStatus; message: string; warnings: string[] }
