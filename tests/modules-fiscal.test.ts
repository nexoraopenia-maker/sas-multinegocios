import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatch } from '@/server/api/http';
import { routes } from '@/server/api/routes';
import { authenticate } from '@/server/auth';
import { disconnect, withPlatform, withTenant } from '@/server/db';
import { saveSunat } from '@/server/domain/admin';
import { assertFiscalReady } from '@/server/domain/fiscal';
import { buildSnapshot } from '@/server/domain/queries';
import { updateFeatures } from '@/server/platform';
import { fiscalStatus, NO_FISCAL } from '@/shared/fiscal';
import { MODULE_DEFS, MODULE_KEYS, pageEnabled, type ModuleKey } from '@/shared/modules';
import { parseFeatures } from '@/shared/features';
import { addDays, todayISO } from '@/shared/stock';
import { makeBusiness, makeProduct, makeRegister, must, run, TEST_CERTIFICATE, TEST_CERTIFICATE_PASSWORD, type Business } from './helpers';

const sunat = (over: object = {}) => ({
  ruc: '20100070970', solUser: 'USUARIO', solPassword: 'clave-sol-de-prueba', certificateBase64: TEST_CERTIFICATE,
  certificatePassword: TEST_CERTIFICATE_PASSWORD, certificateExpiresAt: addDays(todayISO(), 365), environment: 'BETA' as const, ...over,
});

describe('módulos controlados solo por el SuperAdmin', () => {
  let a: Business, v: string;
  const setModules = (over: Partial<Record<ModuleKey, boolean>>) =>
    updateFeatures(a.root, a.tenantId, { ...parseFeatures({}), modules: { ...parseFeatures({}).modules, ...over } });
  const call = async (method: 'GET' | 'POST', path: string) => {
    const req = new NextRequest(`http://localhost/api/${path}`, { method, headers: { cookie: `sid=${a.adminAuth.token}` } });
    const res = await dispatch(routes, req, path.split('?')[0].split('/'));
    return { status: res.status, code: res.status >= 400 ? ((await res.json()) as { code: string }).code : '' };
  };
  beforeAll(async () => { a = await makeBusiness(); v = await makeProduct(a); });
  afterAll(disconnect);

  it('los módulos existentes nacen activos y los nuevos, apagados', () => {
    const modules = parseFeatures({}).modules;
    expect(Object.fromEntries(MODULE_KEYS.map((k) => [k, modules[k]]))).toEqual(Object.fromEntries(MODULE_KEYS.map((k) => [k, MODULE_DEFS[k].on])));
    expect(modules).toMatchObject({ pos: true, cash: true, reports: true, dashboard: false, purchaseScan: false, buyerLookup: false, audit: false, mailReceipts: false });
    // Cuentas anteriores, sin la clave en su JSON, conservan el comportamiento de siempre.
    expect(parseFeatures({ alertExpiry: true, multiBranch: true }).modules.pos).toBe(true);
  });

  it('el servidor rechaza las rutas de un módulo deshabilitado y las permite al habilitarlo', async () => {
    const guarded: [ModuleKey, 'GET' | 'POST', string][] = [
      ['pos', 'GET', 'sales'], ['cash', 'GET', 'cash'], ['kardex', 'GET', 'inventory/kardex'], ['reports', 'GET', 'reports/valuation'],
      ['bulkImport', 'GET', 'catalog/import-template'], ['stockIn', 'GET', 'purchases/check'], ['dashboard', 'GET', 'dashboard'], ['purchaseScan', 'POST', 'purchases/scan'], ['audit', 'GET', 'audit'],
    ];
    expect(new Set(guarded.map(([m]) => m)).size).toBe(9);
    await setModules({ dashboard: true, purchaseScan: true, audit: true });
    for (const [module, method, path] of guarded) {
      expect((await call(method, path)).code, `${path} habilitado`).not.toBe('FEATURE_DISABLED');
      await setModules({ dashboard: true, purchaseScan: true, audit: true, [module]: false });
      expect(await call(method, path), `${path} sin ${module}`).toEqual({ status: 403, code: 'FEATURE_DISABLED' });
      await setModules({ dashboard: true, purchaseScan: true, audit: true });
    }
    await setModules({});
    expect(await call('GET', 'dashboard')).toEqual({ status: 403, code: 'FEATURE_DISABLED' });
  });

  it('las operaciones de un módulo deshabilitado se rechazan sin efectos', async () => {
    const register = await makeRegister(a.admin, a.main);
    await setModules({ pos: false, stockIn: false, adjustments: false, cash: false });
    const ctx = (await authenticate(a.adminAuth.token)).ctx!;
    const before = await withTenant(a.tenantId, (tx) => tx.sale.count());
    const attempts = [
      run(ctx, register.deviceKey, 'sale.create', register.sale(v)),
      run(ctx, register.deviceKey, 'stock.in', { branchId: a.main, items: [{ variantId: v, quantity: 1 }] }),
      run(ctx, register.deviceKey, 'adjustment.request', { adjustmentId: randomUUID(), branchId: a.main, kind: 'ADJUSTMENT', reason: 'prueba', items: [{ variantId: v, delta: 1 }] }),
      run(ctx, register.deviceKey, 'cash.open', { cashSessionId: randomUUID(), branchId: a.main, openingAmount: 1 }),
    ];
    for (const r of await Promise.all(attempts)) expect(r).toMatchObject({ status: 'REJECTED', error: expect.stringContaining('no está habilitado') });
    expect(await withTenant(a.tenantId, (tx) => tx.sale.count())).toBe(before);
    await setModules({});
    // El contexto se arma en cada petición: tras reactivar, el módulo vuelve a estar disponible de inmediato.
    const again = await run((await authenticate(a.adminAuth.token)).ctx!, register.deviceKey, 'sale.create', register.sale(v));
    expect(again.error ?? again.status).toBe('APPLIED');
  });

  it('solo el SuperAdmin puede cambiar módulos y el cambio queda auditado', async () => {
    await expect(updateFeatures(a.adminAuth, a.tenantId, parseFeatures({}))).rejects.toThrow('permiso');
    const hidden = await withTenant(a.tenantId, (tx) => tx.tenant.updateMany({ where: { id: a.tenantId }, data: { features: { ...parseFeatures({}), modules: { pos: false } } } }));
    expect(hidden.count).toBe(0);
    await setModules({ kardex: false });
    const entry = await withPlatform((tx) => tx.auditLog.findFirst({ where: { tenantId: a.tenantId, action: 'account.features' }, orderBy: { id: 'desc' } }));
    expect(entry?.data).toEqual({ 'modules.kardex': false });
    await setModules({});
  });

  it('sin el módulo de caja, vender no exige caja ni genera avisos', async () => {
    const notices = () => withTenant(a.tenantId, (tx) => tx.supervisorNotice.count({ where: { type: 'PRICE_REVIEW' } }));
    const register = await makeRegister(a.admin, a.main);
    const open = () => ({ ...register.sale(v), cashSessionId: null });
    const before = await notices();
    await must(a.admin, register.deviceKey, 'sale.create', open());
    expect(await notices()).toBe(before + 1);
    await setModules({ cash: false });
    const ctx = (await authenticate(a.adminAuth.token)).ctx!;
    await must(ctx, register.deviceKey, 'sale.create', { ...register.sale(v), cashSessionId: null });
    expect(await notices()).toBe(before + 1);
    await setModules({});
  });

  it('la interfaz oculta las páginas de módulos deshabilitados', () => {
    const features = parseFeatures({ multiBranch: false });
    expect(pageEnabled('/app/pos', features)).toBe(true);
    expect(pageEnabled('/app/traslados', features)).toBe(false);
    expect(pageEnabled('/app/agente', features)).toBe(false);
    expect(pageEnabled('/app/reportes/', { ...features, modules: { ...features.modules, reports: false } })).toBe(false);
    expect(pageEnabled('/app/inventario', { ...features, modules: { ...features.modules, pos: false, stockIn: false } })).toBe(true);
  });
});

describe('boletas y facturas dependen del certificado digital', () => {
  const day = (offset: number) => addDays(todayISO(), offset);

  it('calcula el estado para emitir', () => {
    const ok = { enabled: true, configured: true, certificate: true, expiresAt: day(90) };
    expect(fiscalStatus(ok)).toMatchObject({ state: 'READY', ready: true, daysLeft: 90 });
    expect(fiscalStatus({ ...ok, expiresAt: todayISO() })).toMatchObject({ ready: true, daysLeft: 0 });
    expect(fiscalStatus({ ...ok, expiresAt: day(10) }).message).toContain('vence en 10 día');
    const blocked = (f: object) => fiscalStatus({ ...ok, ...f });
    expect(blocked({ enabled: false })).toMatchObject({ state: 'DISABLED', ready: false });
    expect(blocked({ configured: false })).toMatchObject({ state: 'NOT_CONFIGURED', ready: false });
    expect(blocked({ certificate: false })).toMatchObject({ state: 'NO_CERTIFICATE', ready: false });
    expect(blocked({ expiresAt: null })).toMatchObject({ state: 'NO_EXPIRY', ready: false });
    expect(blocked({ expiresAt: day(-1) })).toMatchObject({ state: 'EXPIRED', ready: false });
    expect(fiscalStatus(NO_FISCAL).ready).toBe(false);
  });

  describe('en el servidor', () => {
    let b: Business, v: string;
    const ctxOf = async () => (await authenticate(b.adminAuth.token)).ctx!;
    const docs = () => withTenant(b.tenantId, (tx) => tx.electronicDocument.findMany({ orderBy: { createdAt: 'asc' } }));
    const blockedNotices = () => withTenant(b.tenantId, (tx) => tx.supervisorNotice.findMany({ where: { type: 'FISCAL_BLOCKED' }, orderBy: { createdAt: 'asc' } }));
    const sell = async (extra: object = {}) => {
      const ctx = await ctxOf();
      const register = await makeRegister(ctx, b.main);
      const sale = register.sale(v, 1, 50, extra);
      return { sale, result: (await must(ctx, register.deviceKey, 'sale.create', sale)).result as { fiscal: string; fiscalReason: string } };
    };
    const buyer = (docNumber: string) => ({ customer: { id: randomUUID(), name: 'Cliente', docNumber, phone: '', email: '' } });
    beforeAll(async () => { b = await makeBusiness({ sunat: true }); v = await makeProduct(b, { stock: 50 }); });

    it('rechaza certificados inválidos y vencidos al configurarlos', async () => {
      const ctx = await ctxOf();
      await expect(saveSunat(ctx, sunat({ certificateBase64: Buffer.alloc(300, 7).toString('base64') }))).rejects.toThrow('no parece un certificado');
      await expect(saveSunat(ctx, sunat({ certificateBase64: Buffer.concat([Buffer.from([0x30]), Buffer.alloc(300, 9)]).toString('base64') }))).rejects.toThrow('no es válido');
      await expect(saveSunat(ctx, sunat({ certificatePassword: 'contraseña-incorrecta' }))).rejects.toThrow('contraseña del certificado');
      await expect(saveSunat(ctx, sunat({ certificateExpiresAt: day(-1) }))).rejects.toThrow('ya venció');
      expect(await withTenant(b.tenantId, (tx) => tx.sunatConfig.count())).toBe(0);
    });

    it('sin configuración, la venta se guarda como comprobante interno y se avisa', async () => {
      const stock = await withTenant(b.tenantId, (tx) => tx.stockBalance.aggregate({ _sum: { quantity: true } }));
      const { sale, result } = await sell({ fiscalDoc: 'BOLETA' });
      expect(result).toMatchObject({ fiscal: 'BLOCKED', fiscalReason: expect.stringContaining('Falta configurar') });
      expect(await docs()).toHaveLength(0);
      expect(await withTenant(b.tenantId, (tx) => tx.sale.findFirst({ where: { id: sale.saleId } }))).toMatchObject({ status: 'COMPLETED' });
      expect(Number((await withTenant(b.tenantId, (tx) => tx.stockBalance.aggregate({ _sum: { quantity: true } })))._sum.quantity)).toBe(Number(stock._sum.quantity) - 1);
      expect((await blockedNotices())[0].message).toContain('comprobante interno');
    });

    it('con certificado vigente encola solo lo que se pidió', async () => {
      await saveSunat(await ctxOf(), sunat());
      expect((await sell()).result.fiscal).toBe('NONE');
      expect(await docs()).toHaveLength(0);
      expect((await sell({ fiscalDoc: 'BOLETA' })).result.fiscal).toBe('QUEUED');
      expect((await sell({ fiscalDoc: 'FACTURA', ...buyer('20100070970') })).result.fiscal).toBe('QUEUED');
      expect((await docs()).map((d) => [d.docType, d.status])).toEqual([['03', 'QUEUED'], ['01', 'QUEUED']]);
      const snapshot = await buildSnapshot(await ctxOf(), b.main, randomUUID());
      expect(fiscalStatus(snapshot.fiscal!).ready).toBe(true);
      expect(JSON.stringify(snapshot.fiscal)).not.toMatch(/Enc|clave|password/i);
    });

    it('una factura sin RUC del cliente queda como comprobante interno', async () => {
      const before = (await docs()).length;
      for (const extra of [{ fiscalDoc: 'FACTURA' }, { fiscalDoc: 'FACTURA', ...buyer('12345678') }]) {
        expect(await sell(extra)).toMatchObject({ result: { fiscal: 'BLOCKED', fiscalReason: expect.stringContaining('RUC válido') } });
      }
      expect(await docs()).toHaveLength(before);
    });

    it('con el certificado vencido o sin fecha, se bloquea la emisión pero no la venta', async () => {
      const before = (await docs()).length;
      const setExpiry = (d: Date | null) => withTenant(b.tenantId, (tx) => tx.sunatConfig.updateMany({ data: { certificateExpiresAt: d } }));
      await setExpiry(new Date(`${day(-1)}T00:00:00Z`));
      expect((await sell({ fiscalDoc: 'BOLETA' })).result).toMatchObject({ fiscal: 'BLOCKED', fiscalReason: expect.stringContaining('venció') });
      await setExpiry(null);
      expect((await sell({ fiscalDoc: 'BOLETA' })).result).toMatchObject({ fiscal: 'BLOCKED', fiscalReason: expect.stringContaining('fecha de vencimiento') });
      expect(await docs()).toHaveLength(before);
      await setExpiry(new Date(`${day(365)}T00:00:00Z`));
    });

    it('si el SuperAdmin apaga la función, no se emite aunque el certificado exista', async () => {
      const before = (await docs()).length;
      await updateFeatures(b.root, b.tenantId, parseFeatures({ sunat: false }));
      expect((await sell({ fiscalDoc: 'BOLETA' })).result).toMatchObject({ fiscal: 'BLOCKED', fiscalReason: expect.stringContaining('no está habilitada') });
      expect(await docs()).toHaveLength(before);
      await expect(saveSunat(await ctxOf(), sunat())).rejects.toThrow('no está habilitada');
    });

    it('el punto de control fiscal lanza un error claro', async () => {
      const check = async () => { const ctx = await ctxOf(); return withTenant(b.tenantId, (tx) => assertFiscalReady(tx, ctx)); };
      await updateFeatures(b.root, b.tenantId, parseFeatures({ sunat: false }));
      await expect(check()).rejects.toMatchObject({ code: 'FISCAL_BLOCKED' });
      await updateFeatures(b.root, b.tenantId, parseFeatures({ sunat: true }));
      await expect(check()).resolves.toMatchObject({ ready: true });
    });
  });
});
