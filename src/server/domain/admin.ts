import { sniffMime } from '@/shared/purchase';
import { z } from 'zod';
import { BUSINESS_ROLES, GRANTABLE } from '@/shared/permissions';
import { audit } from '../audit';
import { need, needFeature, type Ctx } from '../context';
import { lock, withTenant } from '../db';
import { AppError, conflict, isUniqueViolation, notFound } from '../errors';
import { assertPasswordPolicy, hashPassword } from '../password';
import { readSettings } from './queries';
import { fiscalStatus } from '@/shared/fiscal';
import { isValidRuc, SERIES_PATTERN } from '@/shared/fiscal-docs';
import { todayISO } from '@/shared/stock';
import { assertUsableCertificate, loadCertificate, publicInfo } from '../sunat/certificate';
import { decryptSecret, encryptSecret } from '../sunat/crypto';
import { chooseProvider } from '../sunat/provider';
import { loadFiscalFacts } from './fiscal';

export const settingsInput = z.object({
  legalName: z.string().trim().max(150), taxId: z.string().trim().max(15), ticketFooter: z.string().trim().max(200),
  expiryDaysAhead: z.number().int().min(1).max(365),
  alertExpiredEnabled: z.boolean(), alertExpiringEnabled: z.boolean(), alertLowStockEnabled: z.boolean(),
  maxSellerDiscountPct: z.number().min(0).max(100),
  /** Mora en ventas al crédito: avisar o bloquear (salvo autorización). */
  creditOverdueMode: z.enum(['WARN', 'BLOCK']),
  labelFormat: z.object({
    widthMm: z.number().min(20).max(150), heightMm: z.number().min(10).max(150), columns: z.number().int().min(1).max(8),
    symbol: z.enum(['code128', 'ean13', 'qrcode']), showName: z.boolean(), showPrice: z.boolean(), showSku: z.boolean(),
  }),
});

export const getSettings = (ctx: Ctx) => withTenant(ctx.tenantId, (tx) => readSettings(tx, ctx));

export async function saveSettings(ctx: Ctx, input: z.infer<typeof settingsInput>) {
  need(ctx, 'settings.manage');
  return withTenant(ctx.tenantId, async (tx) => {
    await tx.tenantSettings.update({ where: { tenantId: ctx.tenantId }, data: input });
    await audit(tx, ctx, 'settings.update', 'TenantSettings', ctx.tenantId, input);
    return readSettings(tx, ctx);
  });
}

export const logoInput = z.object({ logo: z.string().max(200_000, 'El logo es demasiado grande') });

/** Sin la migración (o sin logo) devuelve ''. */
export const readLogo = (ctx: Ctx) =>
  withTenant(ctx.tenantId, async (tx) => (await tx.businessLogo.findUnique({ where: { tenantId: ctx.tenantId } }))?.data ?? '').catch(() => '');

/** Guarda o quita ('') el logo. Solo imágenes PNG, JPG o WEBP cuyo contenido coincide. */
export async function saveLogo(ctx: Ctx, input: z.infer<typeof logoInput>) {
  need(ctx, 'settings.manage');
  if (input.logo) {
    const found = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(input.logo);
    if (!found || sniffMime(Buffer.from(found[2], 'base64')) !== found[1]) throw new AppError('El logo debe ser una imagen PNG, JPG o WEBP');
  }
  return withTenant(ctx.tenantId, async (tx) => {
    if (input.logo) await tx.businessLogo.upsert({ where: { tenantId: ctx.tenantId }, create: { tenantId: ctx.tenantId, data: input.logo }, update: { data: input.logo } });
    else await tx.businessLogo.deleteMany({ where: { tenantId: ctx.tenantId } });
    await audit(tx, ctx, 'settings.logo', 'TenantSettings', ctx.tenantId, { removed: !input.logo, size: input.logo.length });
    return { logo: input.logo };
  });
}

export const phoneInput = z.object({
  /** Vacío = teléfono general del negocio. */
  branchId: z.string().max(64).default(''),
  phone: z.string().trim().max(30).regex(/^[0-9+()\/ -]*$/, 'Usa solo números, espacios y los signos + ( ) - /')
    .refine((v) => v === '' || v.replace(/\D/g, '').length >= 6, 'El teléfono necesita al menos 6 dígitos'),
});

/** Teléfonos configurados por sucursal ('' = negocio). Sin la migración devuelve {}. */
export const readPhones = (ctx: Ctx): Promise<Record<string, string>> =>
  withTenant(ctx.tenantId, async (tx) => Object.fromEntries((await tx.contactPhone.findMany({ where: { tenantId: ctx.tenantId } })).map((p) => [p.branchId, p.phone])))
    .catch(() => ({}));

/** Direcciones de los clientes, por id de cliente. Sin la migración devuelve {}. */
export const readAddresses = (ctx: Ctx): Promise<Record<string, string>> =>
  withTenant(ctx.tenantId, async (tx) => Object.fromEntries((await tx.customerAddress.findMany({ where: { tenantId: ctx.tenantId } })).map((a) => [a.customerId, a.address])))
    .catch(() => ({}));

/** Días de aviso de vencimiento propios de cada producto, por id. Sin la migración devuelve {}. */
export const readExpiryAlerts = (ctx: Ctx): Promise<Record<string, number>> =>
  withTenant(ctx.tenantId, async (tx) => Object.fromEntries((await tx.productExpiryAlert.findMany({ where: { tenantId: ctx.tenantId } })).map((a) => [a.productId, a.days])))
    .catch(() => ({}));

/** Guarda o quita ('') el teléfono del negocio o de una sucursal. */
export async function savePhone(ctx: Ctx, input: z.infer<typeof phoneInput>) {
  need(ctx, 'settings.manage');
  const { branchId, phone } = input;
  return withTenant(ctx.tenantId, async (tx) => {
    if (branchId && !(await tx.branch.findFirst({ where: { tenantId: ctx.tenantId, id: branchId }, select: { id: true } }))) throw notFound('Sucursal');
    const key = { tenantId: ctx.tenantId, branchId };
    if (phone) await tx.contactPhone.upsert({ where: { tenantId_branchId: key }, create: { ...key, phone }, update: { phone } });
    else await tx.contactPhone.deleteMany({ where: key });
    await audit(tx, ctx, 'settings.phone', 'TenantSettings', ctx.tenantId, { branchId, phone });
    return { branchId, phone };
  });
}

export const branchInput = z.object({
  id: z.string().optional(),
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{2,6}$/, 'Código de 2 a 6 letras o números'),
  name: z.string().trim().min(1).max(80), address: z.string().trim().max(200).default(''), active: z.boolean().default(true),
});

export async function listBranches(ctx: Ctx) {
  need(ctx, 'branches.manage');
  return withTenant(ctx.tenantId, (tx) => tx.branch.findMany({ where: { tenantId: ctx.tenantId }, orderBy: { code: 'asc' } }));
}

export async function saveBranch(ctx: Ctx, input: z.infer<typeof branchInput>) {
  need(ctx, 'branches.manage');
  return withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, `branches:${ctx.tenantId}`);
    const current = input.id ? await tx.branch.findFirst({ where: { tenantId: ctx.tenantId, id: input.id } }) : null;
    if (input.id && !current) throw notFound('Sucursal');
    const activeOthers = await tx.branch.count({ where: { tenantId: ctx.tenantId, active: true, ...(current ? { id: { not: current.id } } : {}) } });
    const limit = ctx.features.multiBranch ? ctx.features.maxBranches : 1;
    if (input.active && !current?.active && activeOthers >= limit) throw new AppError(`Tu cuenta permite ${limit} sucursal(es) activa(s)`, 403, 'LIMIT_REACHED');
    if (!input.active && activeOthers === 0) throw new AppError('Debe quedar al menos una sucursal activa');
    const { id: _id, ...data } = input;
    void _id;
    try {
      // El código forma parte de las series ya emitidas: no se cambia.
      const row = current
        ? await tx.branch.update({ where: { id: current.id }, data: { name: data.name, address: data.address, active: data.active } })
        : await tx.branch.create({ data: { ...data, tenantId: ctx.tenantId } });
      await audit(tx, ctx, current ? 'branch.update' : 'branch.create', 'Branch', row.id, data);
      return row;
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('Ya existe una sucursal con ese código');
      throw e;
    }
  });
}

export const userInput = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1).max(80),
  email: z.string().trim().toLowerCase().email().max(120),
  role: z.enum(BUSINESS_ROLES),
  branchIds: z.array(z.string()).max(500),
  extraPermissions: z.array(z.enum(GRANTABLE as [string, ...string[]])).default([]),
  active: z.boolean().default(true),
  /** Contraseña temporal: obligatoria al crear; al editar, la restablece. */
  password: z.string().optional(),
});

export async function listUsers(ctx: Ctx) {
  need(ctx, 'users.manage');
  return withTenant(ctx.tenantId, async (tx) => {
    const users = await tx.user.findMany({ where: { tenantId: ctx.tenantId }, orderBy: { name: 'asc' } });
    const links = await tx.userBranch.findMany({ where: { tenantId: ctx.tenantId } });
    return users.map((u) => ({
      id: u.id, name: u.name, email: u.email, role: u.role, active: u.active, extraPermissions: u.extraPermissions,
      mustChangePassword: u.mustChangePassword, branchIds: links.filter((l) => l.userId === u.id).map((l) => l.branchId),
    }));
  });
}

export async function saveUser(ctx: Ctx, input: z.infer<typeof userInput>) {
  need(ctx, 'users.manage');
  if (input.password) assertPasswordPolicy(input.password);
  const passwordHash = input.password ? await hashPassword(input.password) : null;
  return withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, `users:${ctx.tenantId}`);
    const current = input.id ? await tx.user.findFirst({ where: { tenantId: ctx.tenantId, id: input.id } }) : null;
    if (input.id && !current) throw notFound('Usuario');
    if (!current && !passwordHash) throw new AppError('Indica una contraseña temporal');
    if (current?.id === ctx.userId && (!input.active || input.role !== current.role)) throw new AppError('No puedes desactivarte ni cambiar tu propio rol');
    if (input.active && !current?.active) {
      const count = await tx.user.count({ where: { tenantId: ctx.tenantId, active: true } });
      if (count >= ctx.features.maxUsers) throw new AppError(`Tu cuenta permite ${ctx.features.maxUsers} usuarios activos`, 403, 'LIMIT_REACHED');
    }
    const validBranches = await tx.branch.count({ where: { tenantId: ctx.tenantId, id: { in: input.branchIds } } });
    if (validBranches !== new Set(input.branchIds).size) throw notFound('Sucursal');
    if (input.role !== 'ADMIN' && !input.branchIds.length) throw new AppError('Asigna al menos una sucursal');
    const data = {
      name: input.name, email: input.email, role: input.role, active: input.active,
      extraPermissions: input.role === 'SELLER' || input.role === 'CASHIER' ? input.extraPermissions : [],
      ...(passwordHash ? { passwordHash, mustChangePassword: true } : {}),
    };
    let userId: string;
    try {
      userId = current
        ? (await tx.user.update({ where: { id: current.id }, data })).id
        : (await tx.user.create({ data: { ...data, passwordHash: passwordHash!, tenantId: ctx.tenantId } })).id;
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('Ese correo ya está registrado');
      throw e;
    }
    await tx.userBranch.deleteMany({ where: { tenantId: ctx.tenantId, userId } });
    if (input.branchIds.length) {
      await tx.userBranch.createMany({ data: [...new Set(input.branchIds)].map((branchId) => ({ tenantId: ctx.tenantId, userId, branchId })) });
    }
    if (current && (passwordHash || !input.active) && current.id !== ctx.userId) await tx.session.deleteMany({ where: { tenantId: ctx.tenantId, userId } });
    await audit(tx, ctx, current ? 'user.update' : 'user.create', 'User', userId, { email: input.email, role: input.role, active: input.active, passwordReset: !!passwordHash });
    return { id: userId };
  });
}

const certificateFile = z.string().min(100).max(200_000);
const ruc = z.string().regex(/^\d{11}$/, 'RUC de 11 dígitos').refine(isValidRuc, 'El RUC no es válido (dígito verificador)');

export const sunatInput = z.object({
  ruc, solUser: z.string().trim().min(1).max(30),
  /** Vacíos al editar: se conserva lo guardado. La primera vez son obligatorios. */
  solPassword: z.string().max(60).optional(),
  certificateBase64: certificateFile.optional(),
  certificatePassword: z.string().max(100).optional(),
  /** Opcional: la vigencia se lee del certificado; si se indica una fecha anterior, se usa esa. */
  certificateExpiresAt: z.string().date('Fecha de vencimiento no válida').optional(),
  environment: z.enum(['BETA', 'PRODUCCION']),
  boletaSeries: z.string().trim().toUpperCase().regex(SERIES_PATTERN.BOLETA, 'La serie de boletas empieza con B y tiene 4 caracteres (p. ej. B001)').optional(),
  facturaSeries: z.string().trim().toUpperCase().regex(SERIES_PATTERN.FACTURA, 'La serie de facturas empieza con F y tiene 4 caracteres (p. ej. F001)').optional(),
  legalName: z.string().trim().max(150).optional(),
  address: z.string().trim().max(200).optional(),
  ubigeo: z.string().trim().regex(/^(\d{6})?$/, 'El ubigeo tiene 6 dígitos').optional(),
  facturaCreditSeries: z.string().trim().toUpperCase().regex(SERIES_PATTERN.FACTURA, 'La serie de notas de facturas empieza con F y tiene 4 caracteres (p. ej. FC01)').optional(),
  boletaCreditSeries: z.string().trim().toUpperCase().regex(SERIES_PATTERN.BOLETA, 'La serie de notas de boletas empieza con B y tiene 4 caracteres (p. ej. BC01)').optional(),
  /** Envío automático por la tarea programada. */
  autoSend: z.boolean().optional(),
  /** Correo de contacto fiscal; vacío conserva el guardado. */
  contactEmail: z.union([z.literal(''), z.string().trim().toLowerCase().email('El correo de contacto no es válido').max(120)]).optional(),
});

export const inspectCertificateInput = z.object({ certificateBase64: certificateFile, certificatePassword: z.string().max(100), ruc: z.string().max(11).default('') });

/** Abre el certificado sin guardar nada: titular, RUC, vigencia y avisos para decidir antes de configurar. */
export async function inspectCertificate(ctx: Ctx, input: z.infer<typeof inspectCertificateInput>) {
  need(ctx, 'settings.manage');
  needFeature(ctx, 'sunat');
  const certificate = loadCertificate(input.certificateBase64, input.certificatePassword);
  const warnings = assertUsableCertificate(certificate, isValidRuc(input.ruc) ? input.ruc : certificate.ruc ?? '');
  return { certificate: publicInfo(certificate), warnings };
}

/** Datos del certificado guardado (nunca la clave ni el archivo). */
function storedCertificate(c: { certificateEnc: string; certPasswordEnc: string }) {
  try {
    return { certificate: loadCertificate(decryptSecret(c.certificateEnc), decryptSecret(c.certPasswordEnc)), error: '' };
  } catch (e) {
    return { certificate: null, error: e instanceof AppError ? e.message : 'No se pudo abrir el certificado guardado: vuelve a cargarlo.' };
  }
}

export async function getSunat(ctx: Ctx) {
  need(ctx, 'settings.manage');
  needFeature(ctx, 'sunat');
  return withTenant(ctx.tenantId, async (tx) => {
    const c = await tx.sunatConfig.findUnique({ where: { tenantId: ctx.tenantId } });
    const queued = await tx.electronicDocument.count({ where: { tenantId: ctx.tenantId, status: { in: ['QUEUED', 'ERROR'] } } });
    const settings = await tx.tenantSettings.findUniqueOrThrow({ where: { tenantId: ctx.tenantId } });
    const stored = c ? storedCertificate(c) : null;
    const choice = chooseProvider();
    const environment = c?.environment === 'PRODUCCION' ? 'PRODUCCION' : 'BETA';
    return {
      configured: !!c, ruc: c?.ruc ?? '', solUser: c?.solUser ?? '', environment, boletaSeries: c?.boletaSeries ?? 'B001', facturaSeries: c?.facturaSeries ?? 'F001',
      legalName: c?.legalName ?? '', defaultLegalName: settings.legalName, address: c?.address ?? '', ubigeo: c?.ubigeo ?? '', queued,
      // Si aún no hay correo fiscal, se sugiere el de quien administra la cuenta (no se guarda hasta confirmar).
      contactEmail: c?.contactEmail ?? '', suggestedEmail: ctx.email,
      facturaCreditSeries: c?.facturaCreditSeries ?? 'FC01', boletaCreditSeries: c?.boletaCreditSeries ?? 'BC01',
      autoSend: c?.autoSend ?? false, lastCronAt: c?.lastCronAt?.toISOString() ?? null, lastCronResult: c?.lastCronResult ?? '',
      cronReady: (process.env.CRON_SECRET ?? '').length >= 16,
      certificateExpiresAt: c?.certificateExpiresAt?.toISOString().slice(0, 10) ?? '',
      certificate: stored?.certificate ? publicInfo(stored.certificate) : null, certificateError: stored?.error ?? '',
      delivery: choice.provider
        ? { mode: choice.provider.mode, note: choice.provider.blocked?.(environment) ?? '' }
        : { mode: 'off' as const, note: choice.reason },
      fiscal: fiscalStatus(await loadFiscalFacts(tx, ctx)),
    };
  });
}

export async function saveSunat(ctx: Ctx, input: z.infer<typeof sunatInput>) {
  need(ctx, 'settings.manage');
  needFeature(ctx, 'sunat');
  if (input.certificateExpiresAt && input.certificateExpiresAt < todayISO()) throw new AppError('El certificado ya venció: carga uno vigente.', 400, 'BAD_CERTIFICATE');
  const current = await withTenant(ctx.tenantId, (tx) => tx.sunatConfig.findUnique({ where: { tenantId: ctx.tenantId } }));
  // En soporte se configura y se prueba en Beta; pasar a Producción lo decide el propio negocio.
  if (ctx.support && input.environment === 'PRODUCCION' && current?.environment !== 'PRODUCCION') {
    throw new AppError('En modo soporte no se activa Producción: el cambio lo confirma el propio negocio.', 403, 'SUPPORT_RESTRICTED');
  }
  if (ctx.support && input.environment === 'PRODUCCION' && input.autoSend && !current?.autoSend) {
    throw new AppError('En modo soporte no se activa el envío automático a Producción: lo confirma el propio negocio.', 403, 'SUPPORT_RESTRICTED');
  }
  // Datos básicos del emisor, también cuando la llamada no pasa por la API (el RUC lleva dígito verificador).
  if (!isValidRuc(input.ruc)) throw new AppError('El RUC no es válido (11 dígitos con dígito verificador).', 400, 'BAD_RUC');
  if (input.contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.contactEmail)) throw new AppError('El correo de contacto no es válido.', 400, 'BAD_EMAIL');
  if (!current && !input.certificateBase64) throw new AppError('Carga el certificado digital (.pfx) y su contraseña.');
  if (!current && !input.solPassword) throw new AppError('Indica la clave SOL del usuario secundario.');

  let warnings: string[] = [];
  let secrets: { certificateEnc: string; certPasswordEnc: string; certificateExpiresAt: Date } | null = null;
  if (input.certificateBase64) {
    const certificate = loadCertificate(input.certificateBase64, input.certificatePassword ?? '');
    warnings = assertUsableCertificate(certificate, input.ruc);
    const declared = input.certificateExpiresAt;
    const expiresAt = declared && declared < certificate.expiresAt ? declared : certificate.expiresAt;
    secrets = { certificateEnc: encryptSecret(input.certificateBase64), certPasswordEnc: encryptSecret(input.certificatePassword ?? ''), certificateExpiresAt: new Date(`${expiresAt}T00:00:00Z`) };
  } else if (current!.ruc !== input.ruc) {
    // Cambiar de RUC sin cargar otro certificado: el guardado debe corresponder.
    const stored = storedCertificate(current!);
    if (!stored.certificate) throw new AppError(stored.error, 400, 'BAD_CERTIFICATE');
    warnings = assertUsableCertificate(stored.certificate, input.ruc);
  }

  // La razón social es obligatoria: la propia, o la del negocio si no se indica otra.
  const settings = await withTenant(ctx.tenantId, (tx) => tx.tenantSettings.findUniqueOrThrow({ where: { tenantId: ctx.tenantId }, select: { legalName: true } }));
  if (!(input.legalName ?? current?.legalName ?? '').trim() && !settings.legalName.trim()) throw new AppError('Indica la razón social del emisor, tal como figura en la ficha RUC.', 400, 'BAD_LEGAL_NAME');

  const series = {
    boletaSeries: input.boletaSeries ?? current?.boletaSeries ?? 'B001', facturaSeries: input.facturaSeries ?? current?.facturaSeries ?? 'F001',
    boletaCreditSeries: input.boletaCreditSeries ?? current?.boletaCreditSeries ?? 'BC01', facturaCreditSeries: input.facturaCreditSeries ?? current?.facturaCreditSeries ?? 'FC01',
  };
  if (series.boletaSeries === series.boletaCreditSeries || series.facturaSeries === series.facturaCreditSeries) throw new AppError('Las notas de crédito necesitan una serie distinta de la de sus comprobantes.');

  const data = {
    ruc: input.ruc, solUser: input.solUser, environment: input.environment, ...series, autoSend: input.autoSend ?? current?.autoSend ?? false,
    contactEmail: input.contactEmail === undefined ? current?.contactEmail ?? '' : input.contactEmail.trim().toLowerCase(), legalName: input.legalName ?? current?.legalName ?? '', address: input.address ?? current?.address ?? '', ubigeo: input.ubigeo ?? current?.ubigeo ?? '',
    ...(input.solPassword ? { solPasswordEnc: encryptSecret(input.solPassword) } : {}),
    ...(secrets ?? {}),
  };
  await withTenant(ctx.tenantId, async (tx) => {
    if (current) await tx.sunatConfig.update({ where: { tenantId: ctx.tenantId }, data });
    else await tx.sunatConfig.create({ data: { ...data, solPasswordEnc: data.solPasswordEnc!, ...secrets!, tenantId: ctx.tenantId } });
    await audit(tx, ctx, 'sunat.configure', 'SunatConfig', ctx.tenantId, {
      ruc: input.ruc, environment: input.environment, autoSend: data.autoSend, certificateReplaced: !!secrets, solPasswordReplaced: !!input.solPassword,
      certificateExpiresAt: (secrets?.certificateExpiresAt ?? current?.certificateExpiresAt)?.toISOString().slice(0, 10) ?? null,
    });
  });
  return { ok: true, warnings };
}
