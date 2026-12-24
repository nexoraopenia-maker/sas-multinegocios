/** ¿Se ejecuta en Cloudflare Workers? (Node, Vercel y las pruebas devuelven false.) */
export const isWorkers = () => typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';

export interface CloudflareContext { env: Record<string, unknown>; ctx: { waitUntil(promise: Promise<unknown>): void } }

/**
 * Contexto de la petición actual en Cloudflare (bindings, secretos y `ctx`). El Worker de OpenNext lo publica en este símbolo
 * global por petición; se lee directo para no importar `@opennextjs/cloudflare` (arrastraría herramientas de compilación al
 * paquete del servidor). Devuelve undefined fuera de Workers.
 */
export const cloudflareContext = (): CloudflareContext | undefined =>
  (globalThis as unknown as Record<symbol, CloudflareContext | undefined>)[Symbol.for('__cloudflare-context__')];
