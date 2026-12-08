import type { Prisma } from '@/generated/prisma/client';
import type { Tx } from './db';

export async function audit(
  tx: Tx,
  // Un Ctx sirve como actor: si trae `support`, la acción queda marcada como realizada en modo soporte.
  actor: { tenantId?: string | null; userId?: string | null; email: string; support?: object | null },
  action: string,
  entity: string,
  entityId?: string,
  data?: unknown,
) {
  const support = !!actor.support;
  const base = data === undefined ? {} : data !== null && typeof data === 'object' && !Array.isArray(data) ? (data as object) : { value: data };
  await tx.auditLog.create({
    data: {
      tenantId: actor.tenantId ?? null, actorId: actor.userId ?? null, actorEmail: support ? `${actor.email} (soporte)` : actor.email,
      action, entity, entityId: entityId ?? null,
      data: (support ? { ...base, support: true } : data === undefined ? undefined : data) as Prisma.InputJsonValue | undefined,
    },
  });
}
