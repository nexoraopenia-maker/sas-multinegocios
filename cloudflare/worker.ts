/**
 * Punto de entrada del Worker. Reenvía todas las peticiones a la aplicación Next.js (OpenNext) y agrega la tarea programada
 * que en Vercel hacía `vercel.json`: el cron de Cloudflare llama a GET /api/cron/sunat con el CRON_SECRET.
 * Los tipos de Cloudflare se declaran aquí mismo para no mezclar @cloudflare/workers-types con los del navegador.
 */
import './quiet-debuglog'; // Primero: antes de que cargue cualquier librería de la aplicación.
// @ts-expect-error: el archivo lo genera `opennextjs-cloudflare build` (npm run build) antes de empaquetar el Worker.
import handler from '../.open-next/worker.js';

interface Fetcher { fetch(request: Request): Promise<Response> }
interface Env {
  WORKER_SELF_REFERENCE: Fetcher;
  CRON_SECRET?: string;
  [binding: string]: unknown;
}
interface ExecutionContext { waitUntil(promise: Promise<unknown>): void }

const worker = {
  fetch: handler.fetch as (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>,

  async scheduled(controller: { cron: string; scheduledTime: number }, env: Env, ctx: ExecutionContext) {
    const secret = env.CRON_SECRET;
    if (!secret || secret.length < 16) {
      console.error('Cron SUNAT omitido: define el secreto CRON_SECRET (mínimo 16 caracteres).');
      return;
    }
    ctx.waitUntil((async () => {
      // La URL solo sirve para enrutar dentro del Worker; no sale a internet.
      const res = await env.WORKER_SELF_REFERENCE.fetch(new Request('https://worker.internal/api/cron/sunat', { headers: { authorization: `Bearer ${secret}` } }));
      // Solo contadores: nunca el cuerpo completo ni el secreto.
      console.log(`Cron SUNAT (${controller.cron}) → HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    })());
  },
};

export default worker;
