/**
 * Cuándo sincronizar por cuenta propia. Cada descarga del catálogo gasta CPU del servidor, así que en reposo se hace
 * cada 5 minutos y nunca con la pestaña oculta. Lo pendiente por enviar, un cambio hecho en este equipo o un intento
 * fallido no esperan. «Sincronizar», enviar una operación y recuperar la conexión sincronizan siempre (no pasan por aquí).
 */
/** Cada cuánto se comprueba si toca (no cada cuánto se descarga). */
export const SYNC_TICK_MS = 30_000;
/** Antigüedad máxima de los datos sin ningún otro motivo para sincronizar. */
export const IDLE_REFRESH_MS = 5 * 60_000;

export interface SyncState {
  now: number;
  /** Cuándo empezó la última descarga correcta (reloj de este equipo); null = nunca. */
  pulledAt: number | null;
  /** Operaciones sin enviar. */
  pending: number;
  /** Cuándo se cambió algo en el servidor desde este navegador; 0 = nunca. */
  changedAt: number;
  /** El último intento falló (sin red o error del servidor). */
  failed: boolean;
}

export function syncDue({ now, pulledAt, pending, changedAt, failed }: SyncState): boolean {
  if (pulledAt === null || pending > 0 || failed || changedAt >= pulledAt) return true;
  // Un reloj que retrocedió dejaría datos «del futuro»: se trata como vencido.
  return now - pulledAt >= IDLE_REFRESH_MS || now < pulledAt;
}
