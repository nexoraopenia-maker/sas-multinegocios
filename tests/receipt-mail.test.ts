import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { dispatch } from '@/server/api/http';
import { routes } from '@/server/api/routes';
import { authenticate } from '@/server/auth';
import { disconnect, withTenant } from '@/server/db';
import { saveLogo } from '@/server/domain/admin';
import { MAIL_PER_HOUR } from '@/server/domain/receipt-mail';
import { salePdf } from '@/server/domain/receipt-pdf';
import { pdfSafeLogo } from '@/server/images';
import { mailProvider } from '@/server/mail/provider';
import { startSupport } from '@/server/support';
import { updateFeatures } from '@/server/platform';
import { parseFeatures } from '@/shared/features';
import { makeBusiness, makeProduct, makeRegister, makeUser, must, type Business } from './helpers';

const CONFIG = { MAIL_HTTP_URL: 'https://correo.example.invalid/emails', MAIL_HTTP_TOKEN: 'token-de-juguete', MAIL_FROM: 'Tienda <ventas@example.invalid>' };

describe('proveedor de correo', () => {
  it('apagado salvo con las tres variables y HTTPS', () => {
    expect(mailProvider({})).toBeNull();
    for (const key of Object.keys(CONFIG)) expect(mailProvider({ ...CONFIG, [key]: '  ' }), key).toBeNull();
    expect(mailProvider({ ...CONFIG, MAIL_HTTP_URL: 'http://correo.example.invalid' })).toBeNull();
    expect(mailProvider({ ...CONFIG, MAIL_HTTP_URL: 'no es url' })).toBeNull();
    expect(mailProvider({ ...CONFIG, MAIL_HTTP_URL: 'http://localhost:9', NODE_ENV: 'production' })).toBeNull();
    expect(mailProvider(CONFIG)).not.toBeNull();
  });
});

describe('logo WEBP en el PDF', () => {
  it('se convierte a PNG; PNG y JPEG no se tocan; uno dañado se omite y queda avisado', async () => {
    const webp = await sharp({ create: { width: 40, height: 20, channels: 4, background: { r: 200, g: 10, b: 10, alpha: 0.5 } } }).webp().toBuffer();
    const png = await pdfSafeLogo(`data:image/webp;base64,${webp.toString('base64')}`, 't');
    expect(png.startsWith('data:image/png;base64,')).toBe(true);
    expect((await sharp(Buffer.from(png.split(',')[1], 'base64')).metadata()).width).toBe(40);
    for (const same of ['', 'data:image/png;base64,AAAA', 'data:image/jpeg;base64,AAAA']) expect(await pdfSafeLogo(same, 't')).toBe(same);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await pdfSafeLogo('data:image/webp;base64,AAAA', 't')).toBe('');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('PDF y correo desde el servidor', () => {
  let b: Business, register: Awaited<ReturnType<typeof makeRegister>>, variant: string, saleId: string;
  const admin = async () => (await authenticate(b.adminAuth.token)).ctx!;
  const call = async (path: string, token: string, body?: object) => {
    const res = await dispatch(routes, new NextRequest(`http://localhost/api/${path}`, { headers: { cookie: `sid=${token}` }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) }), path.split('/'));
    return { status: res.status, json: await res.json() as { enabled?: boolean; ok?: boolean; code?: string; error?: string } };
  };
  const modules = (mailReceipts: boolean) => updateFeatures(b.root, b.tenantId, parseFeatures({ modules: { mailReceipts } }));
  const configure = () => { for (const [k, v] of Object.entries(CONFIG)) vi.stubEnv(k, v); };
  const provider = (status = 200) => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ id: 'x' }), { status }));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  };
  const audits = () => withTenant(b.tenantId, (tx) => tx.auditLog.findMany({ where: { tenantId: b.tenantId, action: 'receipt.email' } }));

  beforeAll(async () => {
    b = await makeBusiness();
    variant = await makeProduct(b);
    register = await makeRegister(await admin(), b.main);
    const sale = register.sale(variant, 1, 50);
    await must(await admin(), register.deviceKey, 'sale.create', sale);
    saleId = sale.saleId;
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(disconnect);

  it('un logo WEBP ya guardado aparece en el PDF sin volver a subirlo', async () => {
    const webp = await sharp({ create: { width: 30, height: 30, channels: 3, background: '#336699' } }).webp().toBuffer();
    const without = (await salePdf(await admin(), saleId)).data;
    await saveLogo(await admin(), { logo: `data:image/webp;base64,${webp.toString('base64')}` });
    const withLogo = (await salePdf(await admin(), saleId)).data;
    const images = (pdf: Buffer) => pdf.toString('latin1').split('/Subtype /Image').length - 1;
    expect(images(without)).toBe(0);
    expect(images(withLogo)).toBeGreaterThan(0);
  });

  it('nace apagado: sin el módulo las rutas rechazan aunque el servidor lo tenga configurado', async () => {
    configure();
    const fetch = provider();
    expect((await call('mail', b.adminAuth.token)).status).toBe(403);
    expect((await call(`sales/${saleId}/email`, b.adminAuth.token, { to: 'ana@example.invalid' })).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('con el módulo pero sin configuración no se ofrece ni se envía', async () => {
    await modules(true);
    const fetch = provider();
    expect((await call('mail', b.adminAuth.token)).json).toEqual({ enabled: false });
    expect(await call(`sales/${saleId}/email`, b.adminAuth.token, { to: 'ana@example.invalid' })).toMatchObject({ status: 409, json: { code: 'MAIL_NOT_CONFIGURED' } });
    expect(fetch).not.toHaveBeenCalled();
    expect(await audits()).toHaveLength(0);
  });

  it('envía el PDF adjunto con el número como nombre y lo audita', async () => {
    configure();
    const fetch = provider();
    expect((await call('mail', b.adminAuth.token)).json).toEqual({ enabled: true });
    expect((await call(`sales/${saleId}/email`, b.adminAuth.token, { to: 'ana@example.invalid' })).status).toBe(200);
    const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe(CONFIG.MAIL_HTTP_URL);
    expect(init.redirect).toBe('manual');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer token-de-juguete');
    const sent = JSON.parse(init.body as string);
    expect(sent).toMatchObject({ from: CONFIG.MAIL_FROM, to: ['ana@example.invalid'] });
    expect(sent.attachments[0].filename).toMatch(/^T\d+-\d+-\d+\.pdf$/);
    expect(Buffer.from(sent.attachments[0].content, 'base64').subarray(0, 5).toString()).toBe('%PDF-');
    expect((await audits())[0]).toMatchObject({ entityId: saleId, data: { to: 'ana@example.invalid' } });
  });

  it('correo mal escrito, venta ajena o proveedor caído no dan por enviado', async () => {
    configure();
    const fetch = provider();
    for (const to of ['', 'sin-arroba', 'a@b.pe, otro@b.pe']) expect((await call(`sales/${saleId}/email`, b.adminAuth.token, { to })).status, to).toBe(400);
    const seller = await makeUser(await admin(), 'SELLER', [b.main]);
    expect((await call(`sales/${saleId}/email`, seller.token, { to: 'ana@example.invalid' })).status).toBe(403);
    const other = await makeBusiness({ modules: { ...parseFeatures({}).modules, mailReceipts: true } });
    expect((await call(`sales/${saleId}/email`, other.adminAuth.token, { to: 'ana@example.invalid' })).status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const status of [401, 500, 302]) {
      provider(status);
      const res = await call(`sales/${saleId}/email`, b.adminAuth.token, { to: 'ana@example.invalid' });
      expect(res, String(status)).toMatchObject({ status: 502, json: { code: 'MAIL_FAILED' } });
      expect(res.json.error).not.toContain('token');
    }
  });

  it('el soporte no envía correos a los clientes del negocio', async () => {
    configure();
    const fetch = provider();
    await startSupport(b.root, b.root.token, b.tenantId);
    const root = await authenticate(b.root.token);
    expect(root.ctx?.support).toBeTruthy();
    expect((await call('mail', b.root.token)).json).toEqual({ enabled: false });
    expect((await call(`sales/${randomUUID()}/email`, b.root.token, { to: 'ana@example.invalid' })).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('tiene un tope por hora y por negocio', async () => {
    configure();
    const fetch = provider();
    const already = (await audits()).length;
    await withTenant(b.tenantId, (tx) => tx.auditLog.createMany({ data: Array.from({ length: MAIL_PER_HOUR - already }, () => ({ tenantId: b.tenantId, actorEmail: 'x', action: 'receipt.email', entity: 'Sale' })) }));
    expect(await call(`sales/${saleId}/email`, b.adminAuth.token, { to: 'ana@example.invalid' })).toMatchObject({ status: 429, json: { code: 'MAIL_LIMIT' } });
    expect(fetch).not.toHaveBeenCalled();
  });
});
