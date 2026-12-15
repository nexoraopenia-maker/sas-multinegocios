'use server';
import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { logout, SESSION_COOKIE } from '@/server/auth';
import { AppError } from '@/server/errors';
import * as platform from '@/server/platform';
import { testLookup } from '@/server/domain/ruc';
import { startSupport } from '@/server/support';
import { BUSINESS_TYPES } from '@/shared/attributes';
import { featuresSchema } from '@/shared/features';
import { MODULE_KEYS } from '@/shared/modules';
import { requireSuper } from './session';

export type ActionState = { ok?: string; error?: string };

async function guard(fn: (actor: Awaited<ReturnType<typeof requireSuper>>) => Promise<string>): Promise<ActionState> {
  const actor = await requireSuper();
  try {
    const ok = await fn(actor);
    revalidatePath('/super', 'layout');
    return { ok };
  } catch (e) {
    if (e instanceof z.ZodError) return { error: e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
    if (e instanceof AppError) return { error: e.message };
    console.error(e);
    return { error: 'No se pudo completar la acción' };
  }
}
const text = (f: FormData, k: string) => String(f.get(k) ?? '');

const SOURCES = { chosen: 'rubro elegido', keywords: 'reconocido por palabras clave', ai: 'reconocido con IA', fallback: 'sin coincidencias: comercio general' } as const;
const describeGiro = (g: { type: keyof typeof BUSINESS_TYPES; source: keyof typeof SOURCES; matched: string[] }) =>
  `${BUSINESS_TYPES[g.type]} (${SOURCES[g.source]}${g.matched.length ? `: ${g.matched.join(', ')}` : ''})`;

export async function createAccountAction(_: ActionState, f: FormData) {
  return guard(async (actor) => {
    const { giro } = await platform.createAccount(actor, Object.fromEntries(['businessName', 'businessType', 'activity', 'adminName', 'email', 'password'].map((k) => [k, text(f, k)])) as never);
    return `Cuenta creada para ${text(f, 'email')}. Rubro: ${describeGiro(giro)}. Categorías: ${giro.categories.join(', ')}. Deberá cambiar la contraseña al ingresar.`;
  });
}

export async function statusAction(_: ActionState, f: FormData) {
  return guard(async (actor) => {
    const status = z.enum(['ACTIVE', 'SUSPENDED']).parse(text(f, 'status'));
    await platform.setAccountStatus(actor, text(f, 'tenantId'), status);
    return status === 'ACTIVE' ? 'Cuenta reactivada' : 'Cuenta suspendida y sesiones cerradas';
  });
}

export async function featuresAction(_: ActionState, f: FormData) {
  return guard(async (actor) => {
    const flag = (k: string) => f.get(k) === 'on';
    await platform.updateFeatures(actor, text(f, 'tenantId'), featuresSchema.parse({
      alertExpiry: flag('alertExpiry'), alertLowStock: flag('alertLowStock'), multiBranch: flag('multiBranch'), aiAgent: flag('aiAgent'), sunat: flag('sunat'),
      modules: Object.fromEntries(MODULE_KEYS.map((k) => [k, flag(`module_${k}`)])),
      aiLimitType: text(f, 'aiLimitType'), aiLimitValue: Number(text(f, 'aiLimitValue')), maxBranches: Number(text(f, 'maxBranches')), maxUsers: Number(text(f, 'maxUsers')),
    }));
    return 'Funciones y límites actualizados';
  });
}

export async function businessTypeAction(_: ActionState, f: FormData) {
  return guard(async (actor) => {
    const flag = (k: string) => f.get(k) === 'on';
    const r = await platform.setBusinessType(actor, text(f, 'tenantId'), {
      businessType: text(f, 'businessType'), activity: text(f, 'activity'), addCategories: flag('addCategories'),
      replaceEmptyCategories: flag('replaceEmptyCategories'), applyDefaults: flag('applyDefaults'),
    });
    return `Rubro: ${describeGiro(r.giro)}. Categorías agregadas: ${r.added}; eliminadas (sin productos): ${r.removed}.`;
  });
}

export async function resetAiAction(_: ActionState, f: FormData) {
  return guard(async (actor) => { await platform.resetAiUsage(actor, text(f, 'tenantId')); return 'Consumo de IA reiniciado'; });
}

export async function passwordAction(_: ActionState, f: FormData) {
  return guard(async (actor) => { await platform.resetUserPassword(actor, text(f, 'userId'), text(f, 'password')); return 'Contraseña restablecida; se pedirá cambiarla'; });
}

export async function backupAction(_: ActionState, f: FormData) {
  return guard(async (actor) => { await platform.createBackup(actor, text(f, 'tenantId')); return 'Respaldo generado'; });
}

export async function deleteAction(_: ActionState, f: FormData) {
  return guard(async (actor) => { await platform.deleteAccount(actor, text(f, 'tenantId'), text(f, 'confirmation')); return 'Cuenta eliminada. El respaldo quedó guardado.'; });
}

export async function priceAction(_: ActionState, f: FormData) {
  return guard(async (actor) => {
    await platform.saveModelPrice(actor, { model: text(f, 'model'), inputPerMTok: Number(text(f, 'inputPerMTok')), outputPerMTok: Number(text(f, 'outputPerMTok')) });
    return 'Precio guardado';
  });
}

/** «Entrar como soporte»: la sesión del SuperAdmin pasa a actuar dentro de ese negocio (activo), con constancia en auditoría. */
export async function supportAction(_: ActionState, f: FormData): Promise<ActionState> {
  const actor = await requireSuper();
  try {
    const r = await startSupport(actor, (await cookies()).get(SESSION_COOKIE)?.value ?? '', text(f, 'tenantId'));
    return { ok: `Modo soporte activo en ${r.tenantName}` };
  } catch (e) {
    if (e instanceof AppError) return { error: e.message };
    console.error(e);
    return { error: 'No se pudo entrar en modo soporte' };
  }
}

export async function logoutAction() {
  const jar = await cookies();
  await logout(jar.get(SESSION_COOKIE)?.value);
  jar.delete(SESSION_COOKIE);
  redirect('/login');
}

/** Prueba real de la consulta de RUC o DNI. El nombre de una persona (DNI) se muestra enmascarado. */
export async function testLookupAction(_: ActionState, f: FormData): Promise<ActionState> {
  await requireSuper();
  const number = text(f, 'number').trim();
  const kind = number.length === 11 ? 'RUC' : 'DNI';
  const r = await testLookup(kind, number);
  if (!r.ok) return { error: [r.message, r.detail].filter(Boolean).join(' · ') };
  const mask = (name: string) => name.split(/\s+/).map((w) => `${w.slice(0, 1)}***`).join(' ');
  const name = kind === 'DNI' ? mask(r.found!.name) : r.found!.name;
  return { ok: `${kind} ${number}: ${name}${r.found!.address ? ` · ${r.found!.address}` : ''}${r.found!.status ? ` · ${r.found!.status}` : ''}` };
}
