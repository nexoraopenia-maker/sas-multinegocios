import http from 'node:http';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dispatch } from '@/server/api/http';
import { routes } from '@/server/api/routes';
import { authenticate } from '@/server/auth';
import { disconnect, withTenant } from '@/server/db';
import { lookupDocument, parseLookupResponse, resetLookupState } from '@/server/domain/ruc';
import { applyLookupAnswer, EMPTY_STATE, isLookupDocument, typeDocument } from '@/shared/buyer';
import { makeBusiness, type Business } from './helpers';

const DNI = '45678912';
const RUC = '20131312955';
const KEYS = ['RUC_LOOKUP_URL', 'RUC_LOOKUP_TOKEN', 'DNI_LOOKUP_URL', 'DNI_LOOKUP_TOKEN'];

describe('formatos de respuesta del servicio de consulta', () => {
  it('RUC: razón social, dirección y estado en la raíz o dentro de data/result', () => {
    expect(parseLookupResponse({ razonSocial: 'ACME SAC', numeroDocumento: RUC, direccion: 'AV. 1', estado: 'ACTIVO', condicion: 'HABIDO' }, RUC, 'RUC')).toEqual({ name: 'ACME SAC', address: 'AV. 1', status: 'ACTIVO · HABIDO' });
    expect(parseLookupResponse({ success: true, result: { razon_social: 'ACME SAC', ruc: RUC, direccion_completa: 'AV. 2' } }, RUC, 'RUC')).toMatchObject({ name: 'ACME SAC', address: 'AV. 2' });
    expect(parseLookupResponse({ data: { 'Nombre o Razón Social': 'ACME SAC' } }, RUC, 'RUC')?.name).toBe('ACME SAC');
  });

  it('DNI: arma el nombre con nombres y apellidos, o usa el nombre completo si lo trae', () => {
    const parts = { success: true, result: { dni: DNI, nombres: 'JUAN CARLOS', apellido_paterno: 'PEREZ', apellido_materno: 'GOMEZ' } };
    expect(parseLookupResponse(parts, DNI, 'DNI')?.name).toBe('JUAN CARLOS PEREZ GOMEZ');
    expect(parseLookupResponse({ data: { numero: DNI, nombres: 'ANA', apellidoPaterno: 'RUIZ', apellidoMaterno: '' } }, DNI, 'DNI')?.name).toBe('ANA RUIZ');
    expect(parseLookupResponse({ data: { numeroDocumento: DNI, nombreCompleto: 'LUIS TORRES DIAZ', nombres: 'LUIS' } }, DNI, 'DNI')?.name).toBe('LUIS TORRES DIAZ');
    expect(parseLookupResponse({ nombre: 'MARIA SOLIS' }, DNI, 'DNI')?.name).toBe('MARIA SOLIS');
  });

  it('no descarta una respuesta válida por claves ambiguas ni repite apellidos', () => {
    // «numero» es el de la calle y «documento» el tipo: no son el número consultado.
    expect(parseLookupResponse({ result: { razon_social: 'ACME SAC', numero: '123', documento: 'RUC' } }, RUC, 'RUC')?.name).toBe('ACME SAC');
    // Un RUC de persona natural trae además el DNI.
    expect(parseLookupResponse({ result: { dni: DNI, numeroDocumento: RUC, razonSocial: 'PEREZ JUAN' } }, RUC, 'RUC')?.name).toBe('PEREZ JUAN');
    expect(parseLookupResponse({ result: { nombre: 'PÉREZ GOMEZ JUAN', apellido_paterno: 'Perez', apellido_materno: 'GOMEZ' } }, DNI, 'DNI')?.name).toBe('PÉREZ GOMEZ JUAN');
    expect(parseLookupResponse({ result: { nombres: 'ROSA', apellido_paterno: 'ROS', apellido_materno: 'DIAZ' } }, DNI, 'DNI')?.name).toBe('ROSA ROS DIAZ');
  });

  it('descarta fallos, otro número, respuestas vacías o con otra forma', () => {
    for (const bad of [null, 'x', [], {}, { success: false, result: { nombres: 'A', apellido_paterno: 'B' } }, { error: 'No encontrado' }, { result: { dni: '11111111', nombres: 'OTRO' } }, { result: { direccion: 'AV. 1' } }]) {
      expect(parseLookupResponse(bad, DNI, 'DNI')).toBeNull();
    }
    expect(parseLookupResponse({ razonSocial: 'ACME' }, DNI, 'DNI')).toBeNull();
  });
});

describe('autocompletado por DNI o RUC en el formulario', () => {
  const registered = { id: 'c1', name: 'Juan Pérez', docNumber: DNI, phone: '987654321', email: '' };
  const answer = { source: 'service' as const, docNumber: DNI, name: 'JUAN CARLOS PEREZ GOMEZ', phone: '', email: '' };

  it('reconoce RUC y DNI completos y nada más', () => {
    for (const ok of [DNI, RUC, ` ${DNI} `]) expect(isLookupDocument(ok), ok).toBe(true);
    for (const bad of ['', '1234567', '123456789', '20131312954', 'abcdefgh']) expect(isLookupDocument(bad), bad).toBe(false);
  });

  it('un DNI registrado trae sus datos y el nombre escrito a mano no se pisa con la consulta', () => {
    expect(typeDocument(EMPTY_STATE, DNI, [registered]).form).toEqual({ ...registered, address: '' });
    const typed = { ...typeDocument(EMPTY_STATE, DNI, []), form: { ...EMPTY_STATE.form, docNumber: DNI, name: 'Juanito' } };
    expect(applyLookupAnswer(typed, answer).form.name).toBe('Juanito');
    const filled = applyLookupAnswer(typeDocument(EMPTY_STATE, DNI, []), answer);
    expect(filled.form.name).toBe('JUAN CARLOS PEREZ GOMEZ');
    // Si luego cambia el documento, el nombre autocompletado no queda como si fuera del nuevo.
    expect(typeDocument(filled, '45678913', []).form.name).toBe('');
  });
});

describe('servicio de consulta de RUC y DNI en el servidor', () => {
  let b: Business, server: http.Server, port: number;
  const seen: { url: string; auth?: string }[] = [];
  const admin = async () => (await authenticate(b.adminAuth.token)).ctx!;
  const base = (host: string) => `http://${host}:${port}`;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push({ url: req.url!, auth: req.headers.authorization });
      const n = req.url!.split(/[/?=&]/).filter((x) => /^\d{8,11}$/.test(x)).pop() ?? '';
      res.setHeader('Content-Type', 'application/json');
      if (n.startsWith('9')) { res.writeHead(500); return res.end('error'); }
      if (n === '11111111') { res.writeHead(404); return res.end('{}'); }
      if (n === '22222222') return res.end(JSON.stringify({ success: false, message: 'No existe' }));
      if (n === '33333333') return res.end('esto no es json');
      if (n.length === 8) return res.end(JSON.stringify({ success: true, result: { dni: n, nombres: 'JUAN CARLOS', apellido_paterno: 'PEREZ', apellido_materno: 'GOMEZ' } }));
      res.end(JSON.stringify({ razonSocial: 'ACME DEL SERVICIO SAC', numeroDocumento: n }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
    b = await makeBusiness({ sunat: true });
  });
  beforeEach(() => {
    seen.length = 0;
    resetLookupState();
    for (const k of KEYS) delete process.env[k];
  });
  afterAll(async () => {
    for (const k of KEYS) delete process.env[k];
    await new Promise<void>((r) => server.close(() => r()));
    await disconnect();
  });

  it('sin servicio configurado avisa qué escribir y no consulta nada', async () => {
    expect(await lookupDocument(await admin(), DNI)).toMatchObject({ source: 'none', message: 'No hay consulta automática de DNI: escribe el nombre.' });
    expect(await lookupDocument(await admin(), RUC)).toMatchObject({ source: 'none', message: expect.stringContaining('escribe la razón social') });
    expect(seen).toHaveLength(0);
  });

  it('consulta DNI y RUC con sus URLs, compone el nombre y reutiliza la respuesta', async () => {
    Object.assign(process.env, { RUC_LOOKUP_URL: `${base('127.0.0.1')}/sunat/ruc/{ruc}`, DNI_LOOKUP_URL: `${base('127.0.0.1')}/reniec/dni/{dni}`, RUC_LOOKUP_TOKEN: 'token-propio' });
    expect(await lookupDocument(await admin(), DNI)).toMatchObject({ source: 'service', name: 'JUAN CARLOS PEREZ GOMEZ' });
    expect(await lookupDocument(await admin(), RUC)).toMatchObject({ source: 'service', name: 'ACME DEL SERVICIO SAC' });
    await lookupDocument(await admin(), DNI);
    expect(seen.map((s) => s.url)).toEqual([`/reniec/dni/${DNI}`, `/sunat/ruc/${RUC}`]);
  });

  it('un DNI de un cliente registrado se resuelve sin salir a internet', async () => {
    Object.assign(process.env, { DNI_LOOKUP_URL: `${base('127.0.0.1')}/reniec/dni/{dni}` });
    await withTenant(b.tenantId, (tx) => tx.customer.create({ data: { tenantId: b.tenantId, name: 'Juan Pérez', docNumber: '55555555', phone: '987654321' } }));
    expect(await lookupDocument(await admin(), '55555555')).toMatchObject({ source: 'customer', name: 'Juan Pérez', phone: '987654321' });
    expect(seen).toHaveLength(0);
  });

  it('el token del RUC solo viaja a su mismo servidor; {token} va en la URL si el proveedor lo pide', async () => {
    Object.assign(process.env, { RUC_LOOKUP_URL: `${base('127.0.0.1')}/ruc/{ruc}`, RUC_LOOKUP_TOKEN: 'secreto-ruc', DNI_LOOKUP_URL: `${base('localhost')}/dni/{dni}` });
    await lookupDocument(await admin(), '12345678');
    expect(seen.at(-1)).toEqual({ url: '/dni/12345678', auth: undefined });
    await lookupDocument(await admin(), RUC);
    expect(seen.at(-1)!.auth).toBe('Bearer secreto-ruc');
    // Mismo servidor: el DNI puede reutilizar el token del RUC.
    resetLookupState();
    process.env.DNI_LOOKUP_URL = `${base('127.0.0.1')}/dni/{numero}`;
    await lookupDocument(await admin(), '12345679');
    expect(seen.at(-1)!.auth).toBe('Bearer secreto-ruc');
    // Token propio del DNI, colocado en la URL.
    resetLookupState();
    Object.assign(process.env, { DNI_LOOKUP_URL: `${base('localhost')}/q?numero={dni}&t={token}`, DNI_LOOKUP_TOKEN: 'token dni/1' });
    await lookupDocument(await admin(), '12345680');
    expect(seen.at(-1)).toEqual({ url: '/q?numero=12345680&t=token%20dni%2F1', auth: undefined });
  });

  it('rechaza URLs inseguras o sin marcador de número', async () => {
    for (const url of ['http://api.proveedor.test/dni/{dni}', 'ftp://x.test/{dni}', `${base('127.0.0.1')}/dni/fijo`, 'no es una url {dni}']) {
      process.env.DNI_LOOKUP_URL = url;
      expect((await lookupDocument(await admin(), '12345678')).source, url).toBe('none');
    }
    expect(seen).toHaveLength(0);
  });

  it('errores, 404 y respuestas raras nunca bloquean: devuelven un aviso para escribir a mano', async () => {
    Object.assign(process.env, { DNI_LOOKUP_URL: `${base('127.0.0.1')}/dni/{dni}` });
    expect(await lookupDocument(await admin(), '11111111')).toMatchObject({ source: 'none', message: expect.stringContaining('no encontró ese DNI') });
    for (const n of ['22222222', '33333333']) expect(await lookupDocument(await admin(), n)).toMatchObject({ source: 'none', message: expect.stringContaining('no devolvió datos') });
    process.env.DNI_LOOKUP_URL = 'http://127.0.0.1:9/dni/{dni}';
    expect(await lookupDocument(await admin(), '12345678')).toMatchObject({ source: 'none', message: 'No se pudo consultar el DNI: escribe el nombre.' });
  });

  it('si el servicio falla seguido, deja de llamarlo un minuto y se recupera', async () => {
    Object.assign(process.env, { DNI_LOOKUP_URL: `${base('127.0.0.1')}/dni/{dni}` });
    for (const n of ['90000001', '90000002', '90000003']) expect((await lookupDocument(await admin(), n)).message).toContain('No se pudo consultar');
    const calls = seen.length;
    expect((await lookupDocument(await admin(), '12345678')).message).toContain('no responde por ahora');
    expect(seen).toHaveLength(calls);
    resetLookupState();
    expect((await lookupDocument(await admin(), '12345678')).source).toBe('service');
  });

  it('limita las consultas por negocio y minuto para cuidar la cuota', async () => {
    Object.assign(process.env, { DNI_LOOKUP_URL: `${base('127.0.0.1')}/dni/{dni}` });
    const results = [];
    for (let i = 0; i < 31; i++) results.push(await lookupDocument(await admin(), String(60000000 + i)));
    expect(results.slice(0, 30).every((r) => r.source === 'service')).toBe(true);
    expect(results[30]).toMatchObject({ source: 'none', message: expect.stringContaining('Demasiadas consultas') });
  });

  it('las rutas piden sesión: la nueva y la anterior', async () => {
    for (const path of [`buyer/${DNI}`, `ruc/${RUC}`]) {
      const res = await dispatch(routes, new NextRequest(`http://localhost/api/${path}`), path.split('/'));
      expect(res.status, path).toBe(401);
    }
  });
});
