import { defineCloudflareConfig } from '@opennextjs/cloudflare';

/**
 * Adaptador de Next.js para Cloudflare Workers (@opennextjs/cloudflare).
 *
 * - Sin caché incremental, de etiquetas ni cola: la app de negocio es estática y cliente, y todo lo que muestra datos
 *   pasa por /api (dinámico) o por el SuperAdmin (renderizado en servidor, nunca se cachea). Si algún día se usa ISR,
 *   añade aquí un R2 (r2IncrementalCache) y su binding en wrangler.jsonc.
 * - `buildCommand`: OpenNext ejecuta `npm run build` por defecto, y aquí `build` ya es esta compilación (recursión).
 *   Por eso se le indica el paso real: scripts/build-next.mjs --cloudflare.
 */
const config = {
  ...defineCloudflareConfig(),
  buildCommand: 'node scripts/build-next.mjs --cloudflare',
};

export default config;
