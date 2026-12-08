import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatch } from '@/server/api/http';
import { routes } from '@/server/api/routes';
import { authenticate, logout, toSessionUser } from '@/server/auth';
import { disconnect, withPlatform, withTenant } from '@/server/db';
import { listBranches, listUsers, saveSunat } from '@/server/domain/admin';
import { sendDocument } from '@/server/domain/fiscal-emit';
import { buildSnapshot } from '@/server/domain/queries';
import { registerDevice } from '@/server/domain/sync';
import { setAccountStatus } from '@/server/platform';
import { endSupport, startSupport } from '@/server/support';
import { SUPPORT_PERMISSIONS } from '@/shared/permissions';
import { makeCertificate } from './certificates';
import { makeBusiness, makeProduct, makeRegister, must, run, type Business } from './helpers';

const RUC = '20100070970';

const supportRows = (tenantId: string) => withPlatform((tx) => tx.auditLog.findMany({ where: { tenantId, action: { startsWith: 'support.' } }, orderBy: { id: 'asc' }, select: { action: true, actorEmail: true, data: true } }));
const auditRows = (tenantId: string, action: string) => withPlatform((tx) => tx.auditLog.findMany({ where: { tenantId, action }, orderBy: { id: 'asc' }, select: { action: true, actorEmail: true, data: true } }));
const call = async (token: string, method: 'GET' | 'POST', path: string, body?: object) => {
  const req = new NextRequest(`http://localhost/api/${path}`, { method, headers: { cookie: `sid=${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const res = await dispatch(routes, req, path.split('/'));
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
};
const enter = (b: Business, tenantId = b.tenantId) => startSupport(b.root, b.root.token, tenantId);
const support = async (b: Business) => (await authenticate(b.root.token));

describe('modo soporte del SuperAdmin', () => {
  let a: Business, c: Business;
  beforeAll(async () => { a = await makeBusiness({ sunat: true }); c = await makeBusiness({ sunat: true }); });
  afterAll(disconnect);

  it('solo el SuperAdmin entra, y solo a negocios activos que existen', async () => {
    await expect(startSupport(a.adminAuth, a.adminAuth.token, a.tenantId)).rejects.toMatchObject({ status: 403 });
    await expect(enter(a, randomUUID())).rejects.toMatchObject({ status: 404 });
    await setAccountStatus(c.root, c.tenantId, 'SUSPENDED');
    await expect(enter(c)).rejects.toMatchObject({ code: 'ACCOUNT_NOT_ACTIVE' });
    await setAccountStatus(c.root, c.tenantId, 'ACTIVE');
    // Sin haber entrado, el SuperAdmin no tiene contexto de negocio.
    expect((await support(a)).ctx).toBeNull();
    expect((await support(a)).support).toBeNull();
  });

  it('la sesión pasa a actuar en el negocio con permisos acotados y marcada como soporte', async () => {
    const started = await enter(a);
    expect(started).toMatchObject({ tenantId: a.tenantId });
    expect(started.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(2 * 3600_000);
    const auth = await support(a);
    const ctx = auth.ctx!;
    expect(ctx).toMatchObject({ tenantId: a.tenantId, email: a.root.email, support: { actorEmail: a.root.email } });
    expect(ctx.name).toContain('(soporte)');
    expect([...ctx.permissions].sort()).toEqual([...SUPPORT_PERMISSIONS].sort());
    expect(ctx.branchIds.sort()).toEqual([a.main, a.second].sort());
    expect(auth.tenantName).toBeTruthy();
    expect(toSessionUser(auth).support).toMatchObject({ actorEmail: a.root.email });
    expect(toSessionUser(await authenticate(a.adminAuth.token)).support).toBeUndefined();

    // Lo que no le corresponde queda cerrado en el servidor.
    await expect(listUsers(ctx)).rejects.toMatchObject({ status: 403 });
    await expect(registerDevice(ctx, { deviceKey: randomUUID(), branchId: a.main, name: 'x' })).rejects.toMatchObject({ code: 'SUPPORT_RESTRICTED' });
    const v = await makeProduct(a, { stock: 5 });
    expect((await run(ctx, randomUUID(), 'sale.create', { saleId: randomUUID(), branchId: a.main, series: 'X', number: 1, items: [{ variantId: v, quantity: 1, unitPrice: 50, discount: 0 }], payments: [] })).status).not.toBe('APPLIED');
    expect((await run(ctx, randomUUID(), 'stock.in', { branchId: a.main, items: [{ variantId: v, quantity: 1 }] })).status).not.toBe('APPLIED');
    expect((await call(a.root.token, 'GET', 'users')).status).toBe(403);
    expect((await call(a.root.token, 'GET', 'sunat')).status).toBe(200);
    // Puede consultar, sin costos.
    expect((await buildSnapshot(ctx, a.main, randomUUID())).variants.every((x) => x.cost === null)).toBe(true);
    // Un negocio sin soporte no ve lo que el soporte no puede ver: su administrador conserva todo.
    expect((await listUsers((await authenticate(a.adminAuth.token)).ctx!)).length).toBeGreaterThan(0);
  });

  it('no mezcla negocios: al cambiar de cuenta se cierra la anterior', async () => {
    await enter(a);
    await enter(a, c.tenantId); // el mismo SuperAdmin pasa a otro negocio
    const ctx = (await support(a)).ctx!;
    expect(ctx.tenantId).toBe(c.tenantId);
    expect((await listBranches(ctx)).map((x) => x.id).sort()).toEqual([c.main, c.second].sort());
    expect((await buildSnapshot(ctx, c.main, randomUUID())).branches.some((x) => x.id === a.main)).toBe(false);
    await expect(buildSnapshot(ctx, a.main, randomUUID())).rejects.toMatchObject({ status: 403 });
    const rowsA = await supportRows(a.tenantId);
    expect(rowsA.at(-1)).toMatchObject({ action: 'support.end', data: { reason: 'switch' } });
    expect((await supportRows(c.tenantId)).at(-1)).toMatchObject({ action: 'support.start', actorEmail: a.root.email });
    // Con soporte en c, a ya no es accesible por esta sesión.
    expect((await call(a.root.token, 'GET', 'branches')).json).toSatisfy((rows: unknown) => JSON.stringify(rows).includes(c.main) && !JSON.stringify(rows).includes(a.main));
    await endSupport(a.root.token, await support(a));
  });

  it('salir devuelve al SuperAdmin con la misma sesión y deja constancia una sola vez', async () => {
    await enter(a);
    const before = (await supportRows(a.tenantId)).length;
    expect((await endSupport(a.root.token, await support(a)))).toEqual({ ended: true });
    const auth = await support(a);
    expect(auth.ctx).toBeNull();
    expect(auth.role).toBe('SUPERADMIN');
    expect(await endSupport(a.root.token, auth)).toEqual({ ended: false });
    const rows = await supportRows(a.tenantId);
    expect(rows.length).toBe(before + 1);
    expect(rows.at(-1)).toMatchObject({ action: 'support.end', actorEmail: a.root.email, data: { reason: 'manual', minutes: expect.any(Number) } });
    // Por la API: sin soporte no hace nada; con soporte sale.
    expect((await call(a.adminAuth.token, 'POST', 'support/exit')).json).toEqual({ ended: false });
    await enter(a);
    expect((await call(a.root.token, 'POST', 'support/exit')).json).toEqual({ ended: true });
    expect((await support(a)).ctx).toBeNull();
  });

  it('caduca sola, con una única constancia aunque lleguen peticiones en paralelo', async () => {
    await enter(a);
    await withPlatform((tx) => tx.session.updateMany({ where: { userId: a.root.userId }, data: { supportExpiresAt: new Date(Date.now() - 1000) } }));
    const [x, y] = await Promise.all([authenticate(a.root.token), authenticate(a.root.token)]);
    expect([x.ctx, y.ctx]).toEqual([null, null]);
    const expired = (await supportRows(a.tenantId)).filter((r) => (r.data as { reason?: string } | null)?.reason === 'expired');
    expect(expired).toHaveLength(1);
    expect((await call(a.root.token, 'GET', 'sunat')).status).toBe(403);
  });

  it('si la cuenta se suspende durante el soporte, se cierra el soporte', async () => {
    await enter(c);
    await setAccountStatus(c.root, c.tenantId, 'SUSPENDED');
    expect((await support(c)).ctx).toBeNull();
    expect((await supportRows(c.tenantId)).at(-1)).toMatchObject({ action: 'support.end', data: { reason: 'account-inactive' } });
    await setAccountStatus(c.root, c.tenantId, 'ACTIVE');
  });

  it('una sesión de negocio ignora la marca de soporte aunque estuviera escrita', async () => {
    await withPlatform((tx) => tx.session.updateMany({ where: { userId: a.adminAuth.userId }, data: { supportTenantId: c.tenantId, supportStartedAt: new Date(), supportExpiresAt: new Date(Date.now() + 3600_000) } }));
    const auth = await authenticate(a.adminAuth.token);
    expect(auth.ctx).toMatchObject({ tenantId: a.tenantId });
    expect(auth.support).toBeNull();
    expect(auth.ctx!.support).toBeUndefined();
  });

  it('registra lo que hace el soporte, antes de hacerlo y sin guardar claves', async () => {
    await enter(a);
    const ctx = (await support(a)).ctx!;
    const cert = makeCertificate();
    const input = { ruc: RUC, solUser: 'MODDATOS', solPassword: 'clave-sol-soporte', certificateBase64: cert.base64, certificatePassword: cert.password, environment: 'BETA' as const, legalName: 'Negocio SAC' };

    // Por la API: una escritura y una lectura sensible, con constancia; una lectura común, sin ella.
    expect((await call(a.root.token, 'POST', 'sunat/certificate/inspect', { certificateBase64: cert.base64, certificatePassword: 'incorrecta', ruc: RUC })).status).toBe(400);
    expect((await call(a.root.token, 'GET', 'sunat')).status).toBe(200);
    expect((await call(a.root.token, 'GET', 'inventory/kardex')).status).toBe(200);
    const actions = await auditRows(a.tenantId, 'support.action');
    expect(actions.at(-1)).toMatchObject({ actorEmail: `${a.root.email} (soporte)`, data: { method: 'POST', path: 'sunat/certificate/inspect', support: true } });
    expect((await auditRows(a.tenantId, 'support.view')).at(-1)).toMatchObject({ data: { path: 'sunat' } });
    expect((await auditRows(a.tenantId, 'support.view')).some((r) => (r.data as { path: string }).path === 'inventory/kardex')).toBe(false);

    // Lo que el dominio ya audita queda marcado como soporte.
    await saveSunat(ctx, input);
    const configured = await auditRows(a.tenantId, 'sunat.configure');
    expect(configured.at(-1)).toMatchObject({ actorEmail: `${a.root.email} (soporte)`, data: { support: true, ruc: RUC } });
    const everything = JSON.stringify(await withPlatform((tx) => tx.auditLog.findMany({ where: { tenantId: a.tenantId }, select: { data: true, actorEmail: true } })));
    for (const secret of ['clave-sol-soporte', cert.password, 'incorrecta', cert.base64.slice(0, 60)]) expect(everything).not.toContain(secret);
    // Una acción del propio administrador no se marca como soporte.
    await saveSunat((await authenticate(a.adminAuth.token)).ctx!, { ruc: RUC, solUser: 'MODDATOS', environment: 'BETA' });
    expect((await auditRows(a.tenantId, 'sunat.configure')).at(-1)).toMatchObject({ actorEmail: a.admin.email, data: { ruc: RUC } });
    expect((await auditRows(a.tenantId, 'sunat.configure')).at(-1)!.data).not.toHaveProperty('support');
    await endSupport(a.root.token, await support(a));
  });

  it('configura SUNAT sin pedir el .pfx ni la clave otra vez y sin exponer valores cifrados', async () => {
    await enter(a);
    const ctx = (await support(a)).ctx!;
    const before = await withTenant(a.tenantId, (tx) => tx.sunatConfig.findUniqueOrThrow({ where: { tenantId: a.tenantId } }));
    await saveSunat(ctx, { ruc: RUC, solUser: 'MODDATOS', environment: 'BETA', boletaSeries: 'B009', contactEmail: 'fiscal@negocio.pe' });
    const after = await withTenant(a.tenantId, (tx) => tx.sunatConfig.findUniqueOrThrow({ where: { tenantId: a.tenantId } }));
    expect(after).toMatchObject({ boletaSeries: 'B009', contactEmail: 'fiscal@negocio.pe', certificateEnc: before.certificateEnc, solPasswordEnc: before.solPasswordEnc, certPasswordEnc: before.certPasswordEnc });
    const view = JSON.stringify((await call(a.root.token, 'GET', 'sunat')).json);
    for (const secret of [before.certificateEnc.slice(0, 30), before.solPasswordEnc.slice(0, 30), 'clave-sol-soporte', 'PRIVATE KEY']) expect(view).not.toContain(secret);
    await endSupport(a.root.token, await support(a));
  });

  it('en soporte se prueba en Beta: Producción y su envío los confirma el propio negocio', async () => {
    await enter(a);
    const ctx = (await support(a)).ctx!;
    await expect(saveSunat(ctx, { ruc: RUC, solUser: 'MODDATOS', environment: 'PRODUCCION' })).rejects.toMatchObject({ code: 'SUPPORT_RESTRICTED' });
    expect((await withTenant(a.tenantId, (tx) => tx.sunatConfig.findUniqueOrThrow({ where: { tenantId: a.tenantId } }))).environment).toBe('BETA');
    await endSupport(a.root.token, await support(a));

    // El administrador del negocio sí puede elegir Producción; el soporte puede seguir editando otros datos.
    const owner = (await authenticate(a.adminAuth.token)).ctx!;
    await saveSunat(owner, { ruc: RUC, solUser: 'MODDATOS', environment: 'PRODUCCION' });
    await enter(a);
    const again = (await support(a)).ctx!;
    await saveSunat(again, { ruc: RUC, solUser: 'MODDATOS', environment: 'PRODUCCION', facturaSeries: 'F009' });

    process.env.SUNAT_MODE = 'simulation';
    try {
      const v = await makeProduct(a, { stock: 20 });
      const reg = await makeRegister(owner, a.main);
      const sale = reg.sale(v, 1, 50, { fiscalDoc: 'BOLETA' });
      await must(owner, reg.deviceKey, 'sale.create', sale);
      const doc = await withTenant(a.tenantId, (tx) => tx.electronicDocument.findFirstOrThrow({ where: { saleId: sale.saleId } }));
      expect(await sendDocument(again, doc.id)).toMatchObject({ status: 'QUEUED', sent: false, detail: expect.stringContaining('soporte') });
      expect(await withTenant(a.tenantId, (tx) => tx.electronicDocument.findFirstOrThrow({ where: { id: doc.id } }))).toMatchObject({ attempts: 0, status: 'QUEUED' });
      expect(await sendDocument(owner, doc.id)).toMatchObject({ status: 'ACCEPTED', sent: true });
    } finally { delete process.env.SUNAT_MODE; }
    await endSupport(a.root.token, await support(a));
  });

  it('la contraseña del SuperAdmin no se cambia desde un negocio y cerrar sesión cierra el soporte', async () => {
    const d = await makeBusiness({ sunat: true });
    await enter(d);
    const r = await call(d.root.token, 'POST', 'auth/change-password', { current: 'x', next: 'y' });
    expect(r.status).toBe(403);
    expect(r.json.code).toBe('SUPPORT_RESTRICTED');
    await logout(d.root.token);
    expect((await supportRows(d.tenantId)).at(-1)).toMatchObject({ action: 'support.end', data: { reason: 'logout' } });
    await expect(authenticate(d.root.token)).rejects.toMatchObject({ status: 401 });
  });
});
