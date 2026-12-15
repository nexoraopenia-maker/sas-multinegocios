import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatch } from '@/server/api/http';
import { routes } from '@/server/api/routes';
import { authenticate } from '@/server/auth';
import { disconnect, withTenant } from '@/server/db';
import { lookupRuc, parseRucResponse } from '@/server/domain/ruc';
import { applyRucAnswer, buyerPayload, EMPTY_STATE, pickBuyer, typeInvoiceDocument } from '@/shared/buyer';
import { makeBusiness, makeProduct, makeRegister, makeUser, must, type Business } from './helpers';

const ACME = '20131312955';
const OTHER = '20100070970';
const record = { id: 'c1', name: 'Acme SAC', docNumber: ACME, phone: '987654321', email: 'pagos@acme.test' };

describe('formulario del cliente en la factura', () => {
  it('el RUC de un cliente registrado trae sus datos; cambiarlo no arrastra los del anterior', () => {
    const found = typeInvoiceDocument(EMPTY_STATE, ACME, [record]);
    expect(found.form).toEqual({ ...record, address: '' });
    expect(typeInvoiceDocument(found, OTHER, [record])).toEqual({ form: { id: '', name: '', docNumber: OTHER, phone: '', email: '', address: '' }, record: null, autoName: '', autoAddress: '' });
    expect(pickBuyer(found, undefined)).toEqual(EMPTY_STATE);
    // A un cliente sin documento se le completa, sin perder su ficha.
    const noDoc = pickBuyer(EMPTY_STATE, { ...record, docNumber: '' });
    expect(typeInvoiceDocument(noDoc, OTHER, []).form).toMatchObject({ id: 'c1', name: 'Acme SAC', docNumber: OTHER });
  });

  it('la consulta rellena la razón social sin pisar lo escrito a mano', () => {
    const typed = typeInvoiceDocument(EMPTY_STATE, ACME, []);
    const answer = { source: 'service' as const, docNumber: ACME, name: 'ACME S.A.C.', phone: '', email: '' };
    const filled = applyRucAnswer(typed, answer);
    expect(filled).toMatchObject({ form: { name: 'ACME S.A.C.' }, autoName: 'ACME S.A.C.' });
    // Al cambiar de RUC, la razón social autocompletada se borra.
    expect(typeInvoiceDocument(filled, OTHER, []).form.name).toBe('');
    const manual = { ...typed, form: { ...typed.form, name: 'Mi nombre' } };
    expect(applyRucAnswer(manual, answer).form.name).toBe('Mi nombre');
    // Una respuesta atrasada de otro RUC se ignora.
    expect(applyRucAnswer(typed, { ...answer, docNumber: OTHER })).toBe(typed);
    expect(applyRucAnswer(typed, { ...answer, source: 'customer', id: 'c9', name: 'Registrado', phone: '1234567' }).form).toMatchObject({ id: 'c9', name: 'Registrado', phone: '1234567' });
  });

  it('envía referencia, corrección o cliente nuevo según lo que cambió', () => {
    const picked = pickBuyer(EMPTY_STATE, record);
    expect(buyerPayload(picked, () => 'n', true)).toMatchObject({ customer: null, customerId: 'c1' });
    const edited = { ...picked, form: { ...picked.form, name: 'Acme Perú SAC' } };
    expect(buyerPayload(edited, () => 'n', true)).toMatchObject({ customer: { id: 'c1', name: 'Acme Perú SAC' }, customerId: null });
    // Boleta y comprobante interno no modifican la ficha.
    expect(buyerPayload(edited, () => 'n', false)).toMatchObject({ customer: null, customerId: 'c1' });
    expect(buyerPayload({ ...EMPTY_STATE, form: { ...EMPTY_STATE.form, name: ' Nueva ', docNumber: OTHER } }, () => 'n', true).customer).toMatchObject({ id: 'n', name: 'Nueva' });
    expect(buyerPayload(EMPTY_STATE, () => 'n', true)).toEqual({ customer: null, customerId: null, shown: null });
  });

  it('entiende los formatos habituales del servicio y descarta lo que no sirve', () => {
    expect(parseRucResponse({ razonSocial: 'ACME', numeroDocumento: ACME, direccion: 'AV. 1', estado: 'ACTIVO', condicion: 'HABIDO' }, ACME)).toEqual({ name: 'ACME', address: 'AV. 1', status: 'ACTIVO · HABIDO' });
    expect(parseRucResponse({ success: true, data: { nombre_o_razon_social: 'ACME', ruc: ACME, direccion: '-', direccion_completa: 'AV. 2 - LIMA' } }, ACME)).toEqual({ name: 'ACME', address: 'AV. 2 - LIMA', status: '' });
    for (const bad of [null, 'x', {}, { success: false, razonSocial: 'ACME' }, { razonSocial: 'Otra', ruc: OTHER }]) expect(parseRucResponse(bad, ACME)).toBeNull();
  });
});

describe('consulta de RUC en el servidor y correcciones al cobrar', () => {
  let b: Business, v: string, server: http.Server;
  const hits: { url: string; auth: string | undefined }[] = [];
  const admin = async () => (await authenticate(b.adminAuth.token)).ctx!;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push({ url: req.url!, auth: req.headers.authorization });
      const ruc = req.url!.split('/').pop()!;
      if (ruc === '20100047218') { res.writeHead(404); return res.end('{}'); }
      if (ruc === '20100017491') { res.writeHead(500); return res.end('boom'); }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ razonSocial: 'DEL SERVICIO SAC', numeroDocumento: ruc, direccion: 'AV. SERVICIO 123', estado: 'ACTIVO', condicion: 'HABIDO' }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    b = await makeBusiness({ sunat: true });
    v = await makeProduct(b, { stock: 50 });
  });
  afterAll(async () => {
    delete process.env.RUC_LOOKUP_URL; delete process.env.RUC_LOOKUP_TOKEN;
    await new Promise<void>((r) => server.close(() => r()));
    await disconnect();
  });
  const configure = () => Object.assign(process.env, { RUC_LOOKUP_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/ruc/{ruc}`, RUC_LOOKUP_TOKEN: 'token-de-prueba' });

  it('sin servicio configurado solo conoce a los clientes registrados y no bloquea', async () => {
    expect(await lookupRuc(await admin(), ACME)).toMatchObject({ source: 'none', name: '', message: expect.stringContaining('escribe la razón social') });
    await withTenant(b.tenantId, (tx) => tx.customer.create({ data: { tenantId: b.tenantId, name: 'Acme SAC', docNumber: ACME, phone: '987654321' } }));
    expect(await lookupRuc(await admin(), ACME)).toMatchObject({ source: 'customer', name: 'Acme SAC', phone: '987654321' });
  });

  it('con servicio: primero el cliente propio, luego el proveedor, con token y sin repetir llamadas', async () => {
    configure();
    expect((await lookupRuc(await admin(), ACME)).source).toBe('customer');
    expect(hits).toHaveLength(0);
    const found = await lookupRuc(await admin(), OTHER);
    expect(found).toMatchObject({ source: 'service', name: 'DEL SERVICIO SAC', address: 'AV. SERVICIO 123', status: 'ACTIVO · HABIDO' });
    expect(hits).toEqual([{ url: `/ruc/${OTHER}`, auth: 'Bearer token-de-prueba' }]);
    await lookupRuc(await admin(), OTHER);
    expect(hits).toHaveLength(1);
    expect(await lookupRuc(await admin(), '20100047218')).toMatchObject({ source: 'none', message: expect.stringContaining('no encontró') });
    expect(await lookupRuc(await admin(), '20100017491')).toMatchObject({ source: 'none', message: expect.stringContaining('No se pudo') });
    // El cliente de otro negocio no se ve: va al servicio.
    const other = await makeBusiness({ sunat: true });
    expect((await lookupRuc(other.admin, ACME)).source).toBe('service');
  });

  it('exige RUC válido, permiso de venta y facturación habilitada; la ruta pide sesión', async () => {
    await expect(lookupRuc(await admin(), '20131312954')).rejects.toThrow('RUC de 11 dígitos o un DNI');
    const noSunat = await makeBusiness();
    await expect(lookupRuc(noSunat.admin, ACME)).rejects.toMatchObject({ status: 403 });
    const warehouse = (await makeUser(await admin(), 'WAREHOUSE', [b.main])).ctx!;
    await expect(lookupRuc(warehouse, ACME)).rejects.toMatchObject({ status: 403 });
    const res = await dispatch(routes, new NextRequest(`http://localhost/api/ruc/${ACME}`), ['ruc', ACME]);
    expect(res.status).toBe(401);
  });

  it('al cobrar se corrigen nombre y contacto del cliente, pero su documento no se cambia', async () => {
    const register = await makeRegister(await admin(), b.main);
    const id = randomUUID();
    const sale = (customer: object) => register.sale(v, 1, 50, { customer: { id, name: 'Taller', docNumber: '', phone: '', email: '', ...customer } });
    await must(await admin(), register.deviceKey, 'sale.create', sale({}));
    await must(await admin(), register.deviceKey, 'sale.create', sale({ name: 'Taller SAC', docNumber: OTHER, phone: '912345678' }));
    const read = () => withTenant(b.tenantId, (tx) => tx.customer.findUniqueOrThrow({ where: { id } }));
    expect(await read()).toMatchObject({ name: 'Taller SAC', docNumber: OTHER, phone: '912345678' });
    await must(await admin(), register.deviceKey, 'sale.create', sale({ name: 'Taller Dos', docNumber: ACME, phone: '' }));
    expect(await read()).toMatchObject({ name: 'Taller Dos', docNumber: OTHER, phone: '912345678' });
    expect(await withTenant(b.tenantId, (tx) => tx.auditLog.count({ where: { tenantId: b.tenantId, action: 'customer.update' } }))).toBe(2);
  });
});
