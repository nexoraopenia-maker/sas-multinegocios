/**
 * Modo soporte: el SuperAdmin actúa dentro de un negocio activo para asistirlo (p. ej. configurar SUNAT) sin su contraseña.
 * La marca vive en la fila de la sesión del servidor: el negocio no viene del cliente, caduca y se puede cerrar en cualquier momento.
 */
import { createHash } from 'node:crypto';
import { audit } from './audit';
import type { AuthInfo } from './auth';
import { withPlatform } from './db';
import { AppError, notFound } from './errors';
import { assertSuper } from './platform';

/** Duración máxima de una sesión de soporte; después hay que volver a entrar. */
export const SUPPORT_MS = 2 * 3600_000;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export async function startSupport(actor: AuthInfo, token: string, tenantId: string) {
  assertSuper(actor);
  return withPlatform(async (tx) => {
    const tenant = await tx.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || tenant.status === 'DELETED') throw notFound('Negocio');
    if (tenant.status !== 'ACTIVE') throw new AppError('Solo se entra como soporte a cuentas activas. Reactiva la cuenta primero.', 409, 'ACCOUNT_NOT_ACTIVE');
    const session = await tx.session.findUnique({ where: { tokenHash: hash(token) } });
    if (!session || session.userId !== actor.userId) throw new AppError('Inicia sesión para continuar', 401, 'UNAUTHENTICATED');
    // Cambiar de negocio cierra antes el anterior: nunca hay dos a la vez.
    if (session.supportTenantId && session.supportTenantId !== tenant.id) {
      await audit(tx, { tenantId: session.supportTenantId, userId: actor.userId, email: actor.email }, 'support.end', 'Tenant', session.supportTenantId, { reason: 'switch', startedAt: session.supportStartedAt?.toISOString() });
    }
    const now = new Date();
    const expiresAt = new Date(Math.min(now.getTime() + SUPPORT_MS, session.expiresAt.getTime()));
    await tx.session.update({ where: { id: session.id }, data: { supportTenantId: tenant.id, supportStartedAt: now, supportExpiresAt: expiresAt } });
    await audit(tx, { tenantId: tenant.id, userId: actor.userId, email: actor.email }, 'support.start', 'Tenant', tenant.id, { tenantName: tenant.name, expiresAt: expiresAt.toISOString() });
    return { tenantId: tenant.id, tenantName: tenant.name, expiresAt };
  });
}

/** Sale del modo soporte y vuelve al panel SuperAdmin con la misma sesión. */
export async function endSupport(token: string, auth: AuthInfo) {
  return withPlatform(async (tx) => {
    const session = await tx.session.findUnique({ where: { tokenHash: hash(token) } });
    if (!session || session.userId !== auth.userId || !session.supportTenantId) return { ended: false };
    const closed = await tx.session.updateMany({ where: { id: session.id, supportTenantId: session.supportTenantId }, data: { supportTenantId: null, supportStartedAt: null, supportExpiresAt: null } });
    if (closed.count === 1) {
      const minutes = session.supportStartedAt ? Math.round((Date.now() - session.supportStartedAt.getTime()) / 60_000) : null;
      await audit(tx, { tenantId: session.supportTenantId, userId: auth.userId, email: auth.email }, 'support.end', 'Tenant', session.supportTenantId, { reason: 'manual', minutes });
    }
    return { ended: closed.count === 1 };
  });
}
