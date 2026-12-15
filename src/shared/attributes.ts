import { z } from 'zod';

export const attributeDefSchema = z.object({
  key: z.string().regex(/^[a-z0-9_]{1,30}$/, 'Usa minúsculas, números y guion bajo'),
  label: z.string().min(1).max(40),
  type: z.enum(['text', 'number', 'select']),
  options: z.array(z.string().min(1).max(60)).max(100).default([]),
  required: z.boolean().default(false),
  /** true: varía entre variantes (talla, color). false: describe al producto (material). */
  perVariant: z.boolean().default(true),
  /** Valor inicial al crear un producto (p. ej. «Por kg» en una pollería). */
  default: z.string().max(60).optional(),
});
export type AttributeDef = z.infer<typeof attributeDefSchema>;
export type AttributeValues = Record<string, string | number>;

/** Valida los valores contra la definición de la categoría (JSONB validado, sin cambiar el esquema). */
export function validateAttributes(defs: AttributeDef[], values: Record<string, unknown>, perVariant: boolean) {
  const out: AttributeValues = {};
  const errors: string[] = [];
  const scope = defs.filter((d) => d.perVariant === perVariant);
  for (const key of Object.keys(values)) {
    if (!scope.some((d) => d.key === key) && values[key] !== '' && values[key] != null) {
      errors.push(`Atributo desconocido: ${key}`);
    }
  }
  for (const def of scope) {
    const raw = values[def.key];
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      if (def.required) errors.push(`Falta "${def.label}"`);
      continue;
    }
    if (def.type === 'number') {
      const n = Number(String(raw).replace(',', '.'));
      if (!Number.isFinite(n)) errors.push(`"${def.label}" debe ser un número`);
      else out[def.key] = n;
    } else {
      const s = String(raw).trim().slice(0, 120);
      if (def.type === 'select' && !def.options.includes(s)) {
        errors.push(`"${def.label}" debe ser: ${def.options.join(', ')}`);
      } else out[def.key] = s;
    }
  }
  return { values: out, errors };
}

const attr = (key: string, label: string, extra: Partial<AttributeDef> = {}): AttributeDef =>
  ({ key, label, type: 'text', options: [], required: false, perVariant: true, ...extra });

export const BUSINESS_TYPES = {
  joyeria: 'Joyería', ropa: 'Ropa', zapatillas: 'Zapatillas', comercio: 'Comercio general', mixta: 'Tienda mixta', autopartes: 'Autopartes y repuestos', perfumeria: 'Perfumería y boutique',
  cuidado_personal: 'Cuidado personal y belleza', polleria: 'Pollería y carnes', panaderia: 'Panadería y pastelería', ferreteria: 'Ferretería y construcción',
  bodega: 'Bodega y minimarket', botica: 'Botica y farmacia', libreria: 'Librería y útiles', electronica: 'Electrónica y accesorios',
} as const;
export type BusinessType = keyof typeof BUSINESS_TYPES;

type CategoryTemplate = { name: string; tracksExpiry: boolean; attributes: AttributeDef[] };

const T: Record<string, CategoryTemplate> = {
  joyas: { name: 'Joyas', tracksExpiry: false, attributes: [
    attr('material', 'Material', { perVariant: false }), attr('kilates', 'Kilates', { type: 'select', options: ['9k', '14k', '18k', '24k', '925'] }),
    attr('peso_g', 'Peso (g)', { type: 'number' }), attr('talla', 'Talla')] },
  ropa: { name: 'Ropa', tracksExpiry: false, attributes: [attr('talla', 'Talla'), attr('color', 'Color'), attr('material', 'Material', { perVariant: false })] },
  zapatillas: { name: 'Zapatillas', tracksExpiry: false, attributes: [attr('talla', 'Talla'), attr('color', 'Color'), attr('modelo', 'Modelo')] },
  general: { name: 'General', tracksExpiry: false, attributes: [attr('presentacion', 'Presentación')] },
  alimentos: { name: 'Alimentos y bebidas', tracksExpiry: true, attributes: [attr('presentacion', 'Presentación'), attr('sabor', 'Sabor')] },
  repuestos: { name: 'Repuestos', tracksExpiry: false, attributes: [
    attr('numero_parte', 'N.º de parte (OEM)'), attr('vehiculo', 'Vehículo compatible', { perVariant: false }), attr('posicion', 'Posición / lado')] },
  // Perfumería: concentración y presentación distinguen cada variante; género y familia describen al producto.
  perfumes: { name: 'Perfumes', tracksExpiry: false, attributes: [
    attr('concentracion', 'Concentración', { type: 'select', options: ['Parfum', 'EDP', 'EDT', 'EDC', 'Body Mist'] }),
    attr('presentacion', 'Presentación', { type: 'select', options: ['10 ml', '30 ml', '50 ml', '75 ml', '80 ml', '100 ml', '125 ml', '200 ml', '250 ml'] }),
    attr('genero', 'Género', { type: 'select', options: ['Mujer', 'Hombre', 'Unisex'], perVariant: false }),
    attr('familia_olfativa', 'Familia olfativa', { type: 'select', options: ['Cítrica', 'Floral', 'Frutal', 'Amaderada', 'Oriental', 'Fresca', 'Gourmand', 'Aromática'], perVariant: false })] },
  cosmetica: { name: 'Cosmética y cuidado personal', tracksExpiry: false, attributes: [
    attr('presentacion', 'Presentación'), attr('tono', 'Tono / aroma'), attr('genero', 'Género', { type: 'select', options: ['Mujer', 'Hombre', 'Unisex'], perVariant: false })] },
  // Sin vencimiento de partida: cada negocio lo activa en la categoría o el producto si lo necesita.
  fluidos: { name: 'Lubricantes y fluidos', tracksExpiry: false, attributes: [attr('presentacion', 'Presentación'), attr('especificacion', 'Especificación / viscosidad')] },
};


/** Venta por peso: el producto lleva el atributo «Venta» en «Por kg» y el punto de venta pide el peso en kilos. */
export const WEIGHT_ATTRIBUTE = 'venta';
export const BY_WEIGHT = 'Por kg';
const sale = (initial: 'Por kg' | 'Por unidad') => attr(WEIGHT_ATTRIBUTE, 'Venta', { type: 'select', options: ['Por unidad', BY_WEIGHT], perVariant: false, default: initial });
export const soldByWeight = (attributes: Record<string, string | number> | null | undefined) => String(attributes?.[WEIGHT_ATTRIBUTE] ?? '') === BY_WEIGHT;

/** Valores iniciales de los atributos de la categoría (los que declaran `default`). */
export function attributeDefaults(defs: AttributeDef[], perVariant: boolean): Record<string, string> {
  return Object.fromEntries(defs.filter((d) => d.perVariant === perVariant && d.default && (d.type !== 'select' || d.options.includes(d.default))).map((d) => [d.key, d.default as string]));
}

const SKIN = ['Normal', 'Seca', 'Grasa', 'Mixta', 'Sensible', 'Todo tipo'];
const NEW_TEMPLATES: Record<string, CategoryTemplate> = {
  facial: { name: 'Cuidado facial', tracksExpiry: true, attributes: [attr('presentacion', 'Presentación'), attr('tipo_piel', 'Tipo de piel', { type: 'select', options: SKIN, perVariant: false })] },
  corporal: { name: 'Cuidado corporal', tracksExpiry: true, attributes: [attr('presentacion', 'Presentación'), attr('aroma', 'Aroma')] },
  capilar: { name: 'Cuidado capilar', tracksExpiry: true, attributes: [attr('presentacion', 'Presentación'), attr('tipo_cabello', 'Tipo de cabello', { type: 'select', options: ['Normal', 'Seco', 'Graso', 'Teñido', 'Rizado', 'Todo tipo'], perVariant: false })] },
  higiene: { name: 'Higiene personal', tracksExpiry: true, attributes: [attr('presentacion', 'Presentación')] },
  fragancias: { name: 'Fragancias', tracksExpiry: false, attributes: [] },
  polloEntero: { name: 'Pollo entero', tracksExpiry: true, attributes: [sale('Por kg')] },
  presas: { name: 'Presas y cortes', tracksExpiry: true, attributes: [sale('Por kg'), attr('corte', 'Corte', { perVariant: false })] },
  menudencia: { name: 'Menudencia', tracksExpiry: true, attributes: [sale('Por kg')] },
  congelados: { name: 'Congelados', tracksExpiry: true, attributes: [sale('Por unidad'), attr('presentacion', 'Presentación')] },
  embutidos: { name: 'Embutidos', tracksExpiry: true, attributes: [sale('Por kg'), attr('presentacion', 'Presentación')] },
  panes: { name: 'Panes del día', tracksExpiry: true, attributes: [sale('Por unidad')] },
  pasteleria: { name: 'Pastelería', tracksExpiry: true, attributes: [sale('Por unidad'), attr('sabor', 'Sabor')] },
  tortas: { name: 'Tortas', tracksExpiry: true, attributes: [attr('tamano', 'Tamaño / porciones'), attr('sabor', 'Sabor')] },
  bebidas: { name: 'Bebidas', tracksExpiry: true, attributes: [attr('presentacion', 'Presentación')] },
  insumos: { name: 'Insumos', tracksExpiry: true, attributes: [sale('Por kg')] },
  herramientas: { name: 'Herramientas', tracksExpiry: false, attributes: [attr('medida', 'Medida'), attr('material', 'Material', { perVariant: false })] },
  construccion: { name: 'Materiales de construcción', tracksExpiry: false, attributes: [attr('medida', 'Medida'), sale('Por unidad')] },
  pinturas: { name: 'Pinturas y acabados', tracksExpiry: false, attributes: [attr('presentacion', 'Presentación'), attr('color', 'Color')] },
  electricidad: { name: 'Electricidad', tracksExpiry: false, attributes: [attr('medida', 'Medida')] },
  gasfiteria: { name: 'Gasfitería', tracksExpiry: false, attributes: [attr('medida', 'Medida'), attr('material', 'Material', { perVariant: false })] },
  tornilleria: { name: 'Tornillería y fijación', tracksExpiry: false, attributes: [attr('medida', 'Medida'), sale('Por unidad')] },
  abarrotes: { name: 'Abarrotes', tracksExpiry: true, attributes: [attr('presentacion', 'Presentación'), sale('Por unidad')] },
  lacteos: { name: 'Lácteos y huevos', tracksExpiry: true, attributes: [attr('presentacion', 'Presentación')] },
  snacks: { name: 'Snacks y golosinas', tracksExpiry: true, attributes: [attr('presentacion', 'Presentación'), attr('sabor', 'Sabor')] },
  limpieza: { name: 'Limpieza y hogar', tracksExpiry: false, attributes: [attr('presentacion', 'Presentación')] },
  medicamentos: { name: 'Medicamentos', tracksExpiry: true, attributes: [attr('presentacion', 'Presentación'), attr('concentracion', 'Concentración'), attr('receta', 'Requiere receta', { type: 'select', options: ['Sí', 'No'], perVariant: false })] },
  genericos: { name: 'Genéricos', tracksExpiry: true, attributes: [attr('presentacion', 'Presentación'), attr('concentracion', 'Concentración')] },
  bebe: { name: 'Bebé y maternidad', tracksExpiry: true, attributes: [attr('presentacion', 'Presentación')] },
  suplementos: { name: 'Suplementos y vitaminas', tracksExpiry: true, attributes: [attr('presentacion', 'Presentación'), attr('sabor', 'Sabor')] },
  utiles: { name: 'Útiles escolares', tracksExpiry: false, attributes: [attr('presentacion', 'Presentación'), attr('color', 'Color')] },
  papel: { name: 'Cuadernos y papel', tracksExpiry: false, attributes: [attr('formato', 'Formato'), attr('hojas', 'Hojas', { type: 'number' })] },
  libros: { name: 'Libros', tracksExpiry: false, attributes: [attr('autor', 'Autor', { perVariant: false }), attr('editorial', 'Editorial', { perVariant: false })] },
  arte: { name: 'Arte y manualidades', tracksExpiry: false, attributes: [attr('presentacion', 'Presentación'), attr('color', 'Color')] },
  oficina: { name: 'Oficina', tracksExpiry: false, attributes: [attr('presentacion', 'Presentación')] },
  celulares: { name: 'Celulares y tablets', tracksExpiry: false, attributes: [attr('modelo', 'Modelo'), attr('color', 'Color'), attr('capacidad', 'Capacidad')] },
  accesorios: { name: 'Accesorios', tracksExpiry: false, attributes: [attr('modelo', 'Modelo'), attr('color', 'Color')] },
  audio: { name: 'Audio', tracksExpiry: false, attributes: [attr('modelo', 'Modelo'), attr('color', 'Color')] },
  computo: { name: 'Cómputo', tracksExpiry: false, attributes: [attr('modelo', 'Modelo'), attr('capacidad', 'Capacidad')] },
  relojes: { name: 'Relojes y wearables', tracksExpiry: false, attributes: [attr('modelo', 'Modelo'), attr('color', 'Color')] },
};
// Las fragancias de un negocio de cuidado personal usan los atributos de perfumería.
NEW_TEMPLATES.fragancias.attributes = T.perfumes.attributes;
const N = NEW_TEMPLATES;

/** Días de aviso de vencimiento recomendados por rubro (solo se aplican al crear la cuenta o si el SuperAdmin lo pide). */
export const EXPIRY_DAYS: Partial<Record<keyof typeof BUSINESS_TYPES, number>> = {
  polleria: 3, panaderia: 3, bodega: 30, cuidado_personal: 90, botica: 90, perfumeria: 90,
};
export const DEFAULT_EXPIRY_DAYS = 30;

/** Categorías iniciales según rubro. El negocio puede editarlas o crear otras. */
export function categoryTemplates(type: BusinessType): CategoryTemplate[] {
  switch (type) {
    case 'joyeria': return [T.joyas, T.general];
    case 'ropa': return [T.ropa, T.general];
    case 'zapatillas': return [T.zapatillas, T.general];
    case 'mixta': return [T.ropa, T.alimentos, T.general];
    case 'autopartes': return [T.repuestos, T.fluidos, T.general];
    case 'perfumeria': return [T.perfumes, T.cosmetica, T.ropa, T.general];
    case 'cuidado_personal': return [N.facial, N.corporal, N.capilar, N.higiene, N.fragancias];
    case 'polleria': return [N.polloEntero, N.presas, N.menudencia, N.congelados, N.embutidos];
    case 'panaderia': return [N.panes, N.pasteleria, N.tortas, N.bebidas, N.insumos];
    case 'ferreteria': return [N.herramientas, N.construccion, N.pinturas, N.electricidad, N.gasfiteria, N.tornilleria];
    case 'bodega': return [N.abarrotes, N.bebidas, N.lacteos, N.snacks, N.limpieza];
    case 'botica': return [N.medicamentos, N.genericos, N.higiene, N.bebe, N.suplementos];
    case 'libreria': return [N.utiles, N.papel, N.libros, N.arte, N.oficina];
    case 'electronica': return [N.celulares, N.accesorios, N.audio, N.computo, N.relojes];
    default: return [T.general, T.alimentos];
  }
}

/**
 * Lote y vencimiento opcionales en productos que NO controlan vencimiento. En autopartes no se ofrecen ni se guardan
 * fechas: solo cuentan las de productos con el control activado. Los demás rubros no cambian.
 */
export const offersOptionalExpiry = (businessType?: string) => businessType !== 'autopartes';

/** Categoría preseleccionada en un producto nuevo: en autopartes, una sin vencimiento. */
export function defaultCategory<T extends { tracksExpiry: boolean }>(categories: T[], businessType?: string): T | undefined {
  return (offersOptionalExpiry(businessType) ? undefined : categories.find((c) => !c.tracksExpiry)) ?? categories[0];
}
