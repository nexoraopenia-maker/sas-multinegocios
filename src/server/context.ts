import type { Features } from '@/shared/features';
import type { Permission, Role } from '@/shared/permissions';
import { MODULE_DISABLED_MESSAGE, type ModuleKey } from '@/shared/modules';
import { AppError, forbidden } from './errors';

/** Identidad y alcance de quien actúa, construidos en el servidor a partir de la sesión. */
export interface Ctx {
  tenantId: string;
  userId: string;
  name: string;
  email: string;
  role: Role;
  permissions: Set<Permission>;
  branchIds: string[];
  features: Features;
  /** Rubro del negocio (ausente en tareas del sistema). */
  businessType?: string;
  /** Sesión de soporte del SuperAdmin: identifica a quien actúa. Todo lo que se audita queda marcado. */
  support?: { actorId: string; actorEmail: string; startedAt: string; expiresAt: string };
}

export function need(ctx: Ctx, permission: Permission) {
  if (!ctx.permissions.has(permission)) throw forbidden();
}

export function needBranch(ctx: Ctx, branchId: string) {
  if (!ctx.branchIds.includes(branchId)) throw forbidden('No tienes acceso a esa sucursal');
}

export function needFeature(ctx: Ctx, feature: 'multiBranch' | 'aiAgent' | 'sunat') {
  if (!ctx.features[feature]) throw new AppError('Esta función no está habilitada para tu cuenta', 403, 'FEATURE_DISABLED');
}

/** El SuperAdmin habilita cada módulo por negocio: sin él, ni la interfaz ni el servidor lo permiten. */
export function needModule(ctx: Ctx, ...modules: ModuleKey[]) {
  if (modules.some((m) => !ctx.features.modules[m])) throw new AppError(MODULE_DISABLED_MESSAGE, 403, 'FEATURE_DISABLED');
}
