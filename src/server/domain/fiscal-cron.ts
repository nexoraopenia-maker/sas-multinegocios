/**
 * Tarea programada de envío a SUNAT (cron de Cloudflare, ver cloudflare/worker.ts; en Vercel, vercel.json). Solo procesa negocios activos, con la función habilitada y que
 * activaron «Envío automático». Segura ante ejecuciones repetidas o simultáneas: candado por negocio, además de los
 * candados e idempotencia de cada comprobante y resumen.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { parseFeatures, type Features } from '@/shared/features';
import type { Ctx } from '../context';
import { withPlatform, withTenant } from '../db';
import { AppError } from '../errors';
import { dispatchPending } from './fiscal-emit';

const LEASE_MS = 5 * 60_000;
/** Por debajo del límite de la función (maxDuration = 60 s): lo que no alcance queda para la siguiente ejecución. */
const BUDGET_MS = 50_000;

/** Quien dispara la tarea envía «Authorization: Bearer <CRON_SECRET>». Sin un secreto suficiente, la tarea queda desactivada. */
export function assertCronSecret(header: string | null, secret = process.env.CRON_SECRET) {
  if (!secret || secret.length < 16) throw new AppError('Tarea programada desactivada: define CRON_SECRET (mínimo 16 caracteres).', 503, 'CRON_DISABLED');
  const digest = (v: string) => createHash('sha256').update(v).digest();
  if (!timingSafeEqual(digest(header ?? ''), digest(`Bearer ${secret}`))) throw new AppError('No autorizado', 401, 'UNAUTHENTICATED');
}

/** Identidad de la tarea: solo el permiso necesario para enviar, y queda así en la auditoría. */
const systemCtx = (tenantId: string, features: Features): Ctx => ({
  tenantId, userId: 'cron', name: 'Envío automático', email: 'cron@sistema', role: 'ADMIN', permissions: new Set(['settings.manage']), branchIds: [], features,
});

export async function runSunatCron(budgetMs = BUDGET_MS) {
  const deadline = Date.now() + budgetMs;
  const tenants = await withPlatform((tx) => tx.tenant.findMany({ where: { status: 'ACTIVE' }, select: { id: true, features: true } }));
  const queue: { id: string; features: Features; last: number }[] = [];
  for (const t of tenants) {
    const features = parseFeatures(t.features);
    if (!features.sunat) continue;
    const config = await withTenant(t.id, (tx) => tx.sunatConfig.findUnique({ where: { tenantId: t.id }, select: { autoSend: true, lastCronAt: true } }));
    if (config?.autoSend) queue.push({ id: t.id, features, last: config.lastCronAt?.getTime() ?? 0 });
  }
  // Primero quien lleva más tiempo sin ejecutarse.
  queue.sort((a, b) => a.last - b.last);

  const summary = { tenants: 0, locked: 0, documents: 0, batches: 0, errors: 0, deferred: 0 };
  for (const t of queue) {
    if (Date.now() > deadline - 2000) { summary.deferred++; continue; }
    const now = new Date();
    const lease = await withTenant(t.id, (tx) => tx.sunatConfig.updateMany({
      where: { tenantId: t.id, autoSend: true, OR: [{ cronLockUntil: null }, { cronLockUntil: { lt: now } }] },
      data: { cronLockUntil: new Date(now.getTime() + LEASE_MS) },
    }));
    if (lease.count !== 1) { summary.locked++; continue; }
    let result = '';
    try {
      const r = await dispatchPending(systemCtx(t.id, t.features), 100, { includeToday: false, budgetMs: deadline - Date.now() });
      const errors = [...r.results, ...r.batches].filter((x) => x.status === 'ERROR' || x.status === 'REJECTED').length;
      summary.tenants++;
      summary.documents += r.results.length;
      summary.batches += r.batches.length;
      summary.errors += errors;
      result = !r.providerReady ? r.providerNote : `Comprobantes: ${r.results.length} · resúmenes y bajas: ${r.batches.length} · con error: ${errors}`;
    } catch (e) {
      console.error(e);
      summary.errors++;
      result = 'La ejecución falló; se reintentará en la siguiente.';
    } finally {
      await withTenant(t.id, (tx) => tx.sunatConfig.updateMany({ where: { tenantId: t.id }, data: { cronLockUntil: null, lastCronAt: new Date(), lastCronResult: result.slice(0, 300) } }));
    }
  }
  return summary;
}
