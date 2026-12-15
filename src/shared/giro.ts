/**
 * Reconocimiento del giro de un negocio a partir de texto libre («venta de pollo», «cuidado personal», «ferretería»…).
 * Mapeo por palabras clave y sinónimos, sin red: sirve de base y de respaldo cuando no hay IA.
 */
import { BUSINESS_TYPES, type BusinessType } from './attributes';

/** Minúsculas, sin tildes ni signos. */
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9ñ]+/g, ' ').trim();

interface Rule {
  /** Palabras: `perfum*` es un prefijo; sin `*` debe coincidir la palabra completa (en singular o plural). Valen 2 puntos. */
  words: string[];
  /** Frases (sin tildes), valen 3 puntos. */
  phrases?: string[];
  /** Palabras ambiguas, valen 1 punto. */
  weak?: string[];
}

const RULES: Record<BusinessType, Rule> = {
  perfumeria: { words: ['perfum*', 'fragancia*', 'colonia', 'esencia*'], phrases: ['agua de colonia'], weak: ['boutique'] },
  cuidado_personal: {
    words: ['cosmetic*', 'belleza', 'maquillaje', 'skincare', 'higiene', 'aseo', 'capilar*', 'peluquer*', 'estetica', 'spa', 'shampoo', 'jabon*', 'crema*', 'dermo*', 'manicur*', 'barberia', 'salon'],
    phrases: ['cuidado personal', 'cuidado corporal', 'cuidado facial', 'productos de belleza'],
  },
  polleria: { words: ['poll*', 'avicola*', 'carniceria*', 'carne*', 'menudencia*', 'embutido*', 'cerdo', 'chancho', 'pavo', 'pescad*', 'marisco*', 'res'], phrases: ['venta de pollo'] },
  panaderia: { words: ['pan', 'panader*', 'pasteler*', 'reposter*', 'torta*', 'bizcocho*', 'galleta*', 'horneado*'], phrases: ['pan y pasteles'] },
  ferreteria: { words: ['ferreter*', 'herramienta*', 'construccion', 'pintura*', 'tornillo*', 'gasfiter*', 'electricidad', 'cemento', 'fierro*', 'bricolaje'], weak: ['materiales'] },
  bodega: { words: ['bodega*', 'minimarket', 'market', 'abarrote*', 'supermercado', 'autoservicio', 'snack*', 'golosina*', 'licor*', 'licoreria*', 'viveres'], phrases: ['tienda de barrio'] },
  botica: { words: ['botica*', 'farmacia*', 'medicina*', 'medicamento*', 'drogueria*', 'farmaceutic*'], weak: ['salud'] },
  libreria: { words: ['libreria*', 'util*', 'papeleria*', 'escolar*', 'cuaderno*', 'libro*', 'imprenta'], weak: ['oficina'] },
  electronica: { words: ['electronic*', 'celular*', 'tecnologia', 'computo', 'computadora*', 'laptop*', 'gadget*', 'telefon*', 'audio'], weak: ['accesorios'] },
  joyeria: { words: ['joyer*', 'joya*', 'oro', 'plata', 'reloj*', 'relojer*', 'bisuteria', 'anillo*', 'pulsera*', 'diamante*'] },
  ropa: { words: ['ropa', 'moda', 'textil*', 'confeccion*', 'vestido*', 'polo*', 'jean*', 'lenceria', 'uniforme*', 'camisa*', 'pantalon*', 'casaca*', 'indumentaria', 'prenda*'], weak: ['boutique'] },
  zapatillas: { words: ['zapat*', 'calzado*', 'sneaker*'] },
  autopartes: { words: ['autopart*', 'repuesto*', 'lubricante*', 'mecanic*', 'taller', 'llanta*', 'neumatico*', 'motor', 'moto*', 'automotriz', 'vehicul*', 'bateria*', 'aceite*'] },
  mixta: { words: ['mixta', 'variado*', 'multirubro', 'bazar'], phrases: ['tienda mixta', 'de todo'] },
  comercio: { words: [], weak: ['comercio', 'tienda', 'negocio', 'general'] },
};

/** Orden de preferencia ante un empate: los rubros más específicos primero. */
const PRIORITY = Object.keys(RULES) as BusinessType[];

const variants = (token: string) => (token.length > 3 ? [token, token.replace(/(es|s)$/, '')] : [token]);
const matches = (token: string, word: string) => (word.endsWith('*') ? token.startsWith(word.slice(0, -1)) : variants(token).includes(word));

export interface GiroGuess {
  type: BusinessType;
  /** high: una opción clara; low: empate o solo palabras ambiguas; none: nada reconocible (se usa comercio general). */
  confidence: 'high' | 'low' | 'none';
  /** Palabras o frases del texto que sirvieron para decidir. */
  matched: string[];
}

export function classifyGiro(activity: string): GiroGuess {
  const text = fold(activity);
  if (!text) return { type: 'comercio', confidence: 'none', matched: [] };
  const tokens = text.split(' ');
  const scored = PRIORITY.map((type) => {
    const rule = RULES[type];
    const matched: string[] = [];
    let score = 0;
    for (const phrase of rule.phrases ?? []) if (` ${text} `.includes(` ${phrase} `)) { score += 3; matched.push(phrase); }
    for (const word of rule.words) { const hit = tokens.find((t) => matches(t, word)); if (hit) { score += 2; matched.push(hit); } }
    for (const word of rule.weak ?? []) { const hit = tokens.find((t) => matches(t, word)); if (hit) { score += 1; matched.push(hit); } }
    return { type, score, matched };
  }).filter((r) => r.score > 0).sort((a, b) => b.score - a.score);
  if (!scored.length) return { type: 'comercio', confidence: 'none', matched: [] };
  const [best, second] = scored;
  const clear = best.score >= 2 && (!second || best.score > second.score);
  return { type: best.type, confidence: clear ? 'high' : 'low', matched: [...new Set(best.matched)] };
}

export const giroLabel = (type: BusinessType) => BUSINESS_TYPES[type];
