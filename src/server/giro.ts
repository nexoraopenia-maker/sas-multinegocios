/**
 * Decide el rubro de un negocio: el elegido por el SuperAdmin o, si escribe el giro en texto libre, el que reconocen las
 * palabras clave y, cuando estas no bastan y hay una clave de IA configurada, un modelo de Claude. Sin IA o ante cualquier
 * fallo se usa la mejor opción por palabras clave o, si no hay ninguna, comercio general: nunca bloquea el alta.
 */
import Anthropic from '@anthropic-ai/sdk';
import { BUSINESS_TYPES, type BusinessType } from '@/shared/attributes';
import { classifyGiro } from '@/shared/giro';
import { AppError } from './errors';

export const BUSINESS_KEYS = Object.keys(BUSINESS_TYPES) as BusinessType[];
export const isBusinessType = (v: string): v is BusinessType => Object.hasOwn(BUSINESS_TYPES, v);

export interface GiroResolution {
  type: BusinessType;
  source: 'chosen' | 'keywords' | 'ai' | 'fallback';
  matched: string[];
}

/** Pregunta a un modelo cuál de los rubros corresponde; devuelve su respuesta en bruto o null. */
export type GiroAsk = (activity: string) => Promise<string | null>;

/** Respaldo con Claude: solo si hay ANTHROPIC_API_KEY. Respuesta mínima, una sola llamada, sin reintentos. */
export const askClaude: GiroAsk = async (activity) => {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  const model = process.env.AI_MODEL?.startsWith('claude') ? process.env.AI_MODEL : 'claude-haiku-5-5';
  try {
    const client = new Anthropic({ maxRetries: 0, timeout: 8000 });
    const res = await client.messages.create({
      model, max_tokens: 30,
      system: `Clasificas el giro de un negocio peruano. Responde SOLO con una de estas claves, sin explicación: ${BUSINESS_KEYS.map((k) => `${k} (${BUSINESS_TYPES[k]})`).join(', ')}. Si ninguna encaja, responde comercio.`,
      messages: [{ role: 'user', content: activity.slice(0, 200) }],
    });
    return res.content.map((b) => (b.type === 'text' ? b.text : '')).join(' ');
  } catch (e) {
    console.error('Clasificación de giro con IA omitida:', e instanceof Error ? e.name : 'error');
    return null;
  }
};

/** Solo se acepta una clave de la lista: lo que diga el modelo nunca llega más lejos. */
export function parseAiKey(answer: string | null): BusinessType | null {
  const words = (answer ?? '').toLowerCase().replace(/[^a-z_\s]/g, ' ').split(/\s+/);
  return words.find(isBusinessType) ?? null;
}

export async function resolveGiro(input: { activity?: string; businessType?: string }, ask: GiroAsk | null = askClaude): Promise<GiroResolution> {
  const activity = (input.activity ?? '').trim();
  const chosen = (input.businessType ?? '').trim();
  if (chosen && chosen !== 'auto') {
    if (!isBusinessType(chosen)) throw new AppError('Rubro no válido');
    return { type: chosen, source: 'chosen', matched: [] };
  }
  if (!activity) throw new AppError('Elige un rubro o escribe el giro del negocio');
  const guess = classifyGiro(activity);
  if (guess.confidence === 'high') return { type: guess.type, source: 'keywords', matched: guess.matched };
  const key = ask ? parseAiKey(await ask(activity).catch(() => null)) : null;
  if (key) return { type: key, source: 'ai', matched: [] };
  return guess.confidence === 'low' ? { type: guess.type, source: 'keywords', matched: guess.matched } : { type: 'comercio', source: 'fallback', matched: [] };
}
