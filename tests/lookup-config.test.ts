import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { authenticate } from '@/server/auth';
import { disconnect } from '@/server/db';
import { cleanEnvValue, diagnoseConfig, lookupDocument, lookupMessage, parseLookupResponse, resetLookupState, testLookup } from '@/server/domain/ruc';
import { lookupEnabled } from '@/shared/buyer';
import { parseFeatures } from '@/shared/features';
import { makeBusiness, makeUser, type Business } from './helpers';

const RUC = '20131312955';
const DNI = '12345678';
const KEYS = ['RUC_LOOKUP_URL', 'RUC_LOOKUP_TOKEN', 'DNI_LOOKUP_URL', 'DNI_LOOKUP_TOKEN'];
const JWT = 'cabecera-falsa.carga-falsa.firma-falsa';

// Respuestas con la forma real de apisperu.com
const apisRuc = (n: string) => ({
  ruc: n, razonSocial: 'SUPERINTENDENCIA NACIONAL DE ADUANAS Y DE ADMINISTRACION TRIBUTARIA - SUNAT', nombreComercial: null, telefonos: [], tipo: null,
  estado: 'ACTIVO', condicion: 'HABIDO', direccion: 'AV. GARCILASO DE LA VEGA NRO. 1472 LIMA ', departamento: 'LIMA', provincia: 'LIMA', distrito: 'LIMA', ubigeo: '150101',
});
const apisDni = (n: string) => ({ success: true, dni: n, nombres: 'JUAN CARLOS', apellidoPaterno: 'PEREZ', apellidoMaterno: 'GOMEZ', codVerifica: 4 });

describe('lectura de las variables de entorno de la consulta', () => {
  it('quita comillas pegadas, espacios, saltos de línea, «Bearer» y un NOMBRE= repetido', () => {
    expect(cleanEnvValue('"https://x.test/ruc/{ruc}"')).toEqual({ value: 'https://x.test/ruc/{ruc}', notes: ['se quitaron comillas pegadas'] });
    expect(cleanEnvValue("  'abc'\n").value).toBe('abc');
    expect(cleanEnvValue('“abc”').value).toBe('abc');
    expect(cleanEnvValue('"\'abc\'"').value).toBe('abc');
    expect(cleanEnvValue('eyJ.abc\n.def').value).toBe('eyJ.abc.def');
    expect(cleanEnvValue('Bearer eyJ.abc.def', { token: true })).toMatchObject({ value: 'eyJ.abc.def', notes: expect.arrayContaining(['se quitó el prefijo «Bearer»']) });
    expect(cleanEnvValue('RUC_LOOKUP_TOKEN=eyJ.abc', { name: 'RUC_LOOKUP_TOKEN' }).value).toBe('eyJ.abc');
    expect(cleanEnvValue('﻿abc').value).toBe('abc');
    expect(cleanEnvValue(undefined)).toEqual({ value: '', notes: [] });
    // Un valor limpio no se toca ni genera avisos.
    expect(cleanEnvValue(JWT, { token: true })).toEqual({ value: JWT, notes: [] });
  });

  it('el JWT con comillas y salto de línea se lee igual que el limpio', () => {
    expect(cleanEnvValue(`"${JWT}"\n`, { token: true }).value).toBe(JWT);
  });
});

describe('formatos de apisperu.com', () => {
  it('RUC: razón social, dirección sin espacios sobrantes y estado', () => {
    expect(parseLookupResponse(apisRuc(RUC), RUC, 'RUC')).toEqual({
      name: 'SUPERINTENDENCIA NACIONAL DE ADUANAS Y DE ADMINISTRACION TRIBUTARIA - SUNAT', address: 'AV. GARCILASO DE LA VEGA NRO. 1472 LIMA', status: 'ACTIVO · HABIDO',
    });
  });
  it('DNI: nombres y apellidos en un solo nombre', () => {
    expect(parseLookupResponse(apisDni(DNI), DNI, 'DNI')).toMatchObject({ name: 'JUAN CARLOS PEREZ GOMEZ' });
  });
  it('descarta la respuesta de otro número y los errores', () => {
    expect(parseLookupResponse(apisRuc('20100070970'), RUC, 'RUC')).toBeNull();
    expect(parseLookupResponse({ success: false, message: 'No se encontraron datos' }, DNI, 'DNI')).toBeNull();
    expect(parseLookupResponse({ status: 'error', message: 'Token not found.' }, RUC, 'RUC')).toBeNull();
  });
});

describe('diagnóstico y consulta con el proveedor', () => {
  let b: Business, server: http.Server, port: number;
  const seen: { url: string; auth?: string }[] = [];
  const as = async (token: string) => (await authenticate(token)).ctx!;
  const base = `http://127.0.0.1:`;
  const configure = (extra: Record<string, string> = {}) => Object.assign(process.env, {
    RUC_LOOKUP_URL: `${base}${port}/api/v1/ruc/{ruc}`, DNI_LOOKUP_URL: `${base}${port}/api/v1/dni/{dni}`, RUC_LOOKUP_TOKEN: JWT, DNI_LOOKUP_TOKEN: JWT, ...extra,
  });

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push({ url: req.url!, auth: req.headers.authorization });
      const n = req.url!.split('/').pop()!.split('?')[0];
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== `Bearer ${JWT}`) { res.writeHead(401); return res.end(JSON.stringify({ status: 'error', message: 'Token not found.' })); }
      if (n === '40300000') { res.writeHead(403); return res.end('{}'); }
      if (n === '42900000') { res.writeHead(429); return res.end(JSON.stringify({ message: 'Too Many Attempts.' })); }
      if (n === '20000001') return res.end(JSON.stringify({ success: false, message: 'Token inválido o vencido' }));
      if (n === '20000002') return res.end(JSON.stringify({ success: false, message: 'Excediste el límite de consultas de tu plan' }));
      if (n === '11111111') { res.writeHead(404); return res.end('{}'); }
      if (n === '22222222') return res.end(JSON.stringify({ success: false, message: 'No se encontraron resultados' }));
      res.end(JSON.stringify(n.length === 11 ? apisRuc(n) : apisDni(n)));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
    b = await makeBusiness({ sunat: true });
  });
  beforeEach(() => { seen.length = 0; resetLookupState(); for (const k of KEYS) delete process.env[k]; });
  afterAll(async () => { for (const k of KEYS) delete process.env[k]; await new Promise<void>((r) => server.close(() => r())); await disconnect(); });

  it('el diagnóstico dice qué falta sin exponer el token', () => {
    const none = diagnoseConfig('RUC');
    expect(none).toMatchObject({ configured: false, tokenSet: false, host: '' });
    expect(none.problems[0]).toContain('RUC_LOOKUP_URL');
    configure({ RUC_LOOKUP_URL: `"${base}${port}/api/v1/ruc"` });
    expect(diagnoseConfig('RUC').problems[0]).toMatch(/marcador del número/);
    configure({ RUC_LOOKUP_URL: 'http://proveedor.example/ruc/{ruc}' });
    expect(diagnoseConfig('RUC').problems[0]).toMatch(/HTTPS/);
    configure({ RUC_LOOKUP_URL: `"${base}${port}/api/v1/ruc/{ruc}"`, RUC_LOOKUP_TOKEN: `"${JWT}"\n` });
    const ok = diagnoseConfig('RUC');
    expect(ok).toMatchObject({ configured: true, tokenSet: true, tokenIn: 'header', tokenSource: 'own', problems: [] });
    expect(ok.corrected).toEqual(expect.arrayContaining(['URL: se quitaron comillas pegadas', 'Token: se quitaron comillas pegadas']));
    expect(JSON.stringify(ok)).not.toContain(JWT);
    // Sin token: aviso, pero se puede intentar (hay proveedores sin credencial).
    delete process.env.RUC_LOOKUP_TOKEN;
    expect(diagnoseConfig('RUC')).toMatchObject({ configured: true, tokenSet: false, problems: [expect.stringContaining('No hay token')] });
  });

  it('con comillas y salto de línea pegados en las variables, la consulta funciona y envía el token limpio', async () => {
    configure({ RUC_LOOKUP_URL: `"${base}${port}/api/v1/ruc/{ruc}"\n`, RUC_LOOKUP_TOKEN: `"${JWT}"\n` });
    const r = await lookupDocument(await as(b.adminAuth.token), RUC);
    expect(r).toMatchObject({ source: 'service', address: 'AV. GARCILASO DE LA VEGA NRO. 1472 LIMA', status: 'ACTIVO · HABIDO', message: '' });
    expect(r.name).toContain('SUNAT');
    expect(seen).toEqual([{ url: `/api/v1/ruc/${RUC}`, auth: `Bearer ${JWT}` }]);
  });

  it('DNI con el formato de apisperu devuelve el nombre completo', async () => {
    configure();
    expect(await lookupDocument(await as(b.adminAuth.token), DNI)).toMatchObject({ source: 'service', name: 'JUAN CARLOS PEREZ GOMEZ' });
  });

  it('token rechazado (401): mensaje claro para quien cobra y pista técnica solo para el administrador', async () => {
    configure({ RUC_LOOKUP_TOKEN: 'token-viejo' });
    const seller = await makeUser(b.admin, 'SELLER', [b.main]);
    const forSeller = await lookupDocument(seller.ctx!, RUC);
    expect(forSeller).toMatchObject({ source: 'none', code: 'TOKEN_REJECTED', message: lookupMessage('TOKEN_REJECTED', 'RUC') });
    expect(forSeller.message).toContain('escribe la razón social');
    expect(forSeller.hint).toBeUndefined();
    resetLookupState();
    const forAdmin = await lookupDocument(await as(b.adminAuth.token), RUC);
    expect(forAdmin.hint).toMatch(/RUC_LOOKUP_TOKEN/);
    expect(forAdmin.hint).toMatch(/HTTP 401/);
    expect(JSON.stringify(forAdmin)).not.toContain('token-viejo');
  });

  it('distingue cuota agotada, credencial rechazada con HTTP 200, documento inexistente y servicio caído', async () => {
    configure();
    const admin = await as(b.adminAuth.token);
    expect(await lookupDocument(admin, '42900000')).toMatchObject({ source: 'none', code: 'QUOTA' });
    resetLookupState();
    expect(await lookupDocument(admin, '20000001')).toMatchObject({ code: 'TOKEN_REJECTED' });
    resetLookupState();
    expect(await lookupDocument(admin, '20000002')).toMatchObject({ code: 'QUOTA' });
    resetLookupState();
    expect(await lookupDocument(admin, '11111111')).toMatchObject({ code: 'NOT_FOUND', message: expect.stringContaining('no encontró') });
    expect(await lookupDocument(admin, '22222222')).toMatchObject({ code: 'NO_DATA' });
  });

  it('un token rechazado repetido pone la consulta en pausa y la pausa conserva el motivo', async () => {
    configure({ DNI_LOOKUP_TOKEN: 'malo' });
    const admin = await as(b.adminAuth.token);
    for (const n of ['10000001', '10000002', '10000003']) expect(await lookupDocument(admin, n)).toMatchObject({ code: 'TOKEN_REJECTED' });
    const hits = seen.length;
    expect(await lookupDocument(admin, '10000004')).toMatchObject({ code: 'TOKEN_REJECTED', message: expect.stringContaining('rechazó la credencial') });
    expect(seen.length).toBe(hits); // en pausa: ya no llama al proveedor
  });

  it('sin variables avisa que no hay consulta y qué definir (al administrador)', async () => {
    const r = await lookupDocument(await as(b.adminAuth.token), RUC);
    expect(r).toMatchObject({ source: 'none', code: 'NOT_CONFIGURED', message: 'No hay consulta automática de RUC: escribe la razón social.' });
    expect(r.hint).toContain('RUC_LOOKUP_URL');
    expect(seen).toHaveLength(0);
  });

  it('la prueba del SuperAdmin consulta de verdad y explica el fallo', async () => {
    configure();
    expect(await testLookup('RUC', RUC)).toMatchObject({ ok: true, found: { address: expect.stringContaining('GARCILASO') } });
    configure({ RUC_LOOKUP_TOKEN: 'otro' });
    expect(await testLookup('RUC', RUC)).toMatchObject({ ok: false, code: 'TOKEN_REJECTED', detail: expect.stringContaining('RUC_LOOKUP_TOKEN') });
    expect(await testLookup('RUC', '123')).toMatchObject({ ok: false, message: 'Escribe un RUC válido.' });
  });

  it('la consulta la habilita la función SUNAT o el módulo «Consulta de RUC / DNI»', async () => {
    configure();
    const none = await makeBusiness({});
    const onlyModule = await makeBusiness({ modules: { ...parseFeatures({}).modules, buyerLookup: true } });
    expect(lookupEnabled((await as(none.adminAuth.token)).features)).toBe(false);
    await expect(lookupDocument(await as(none.adminAuth.token), RUC)).rejects.toMatchObject({ status: 403, code: 'FEATURE_DISABLED' });
    expect(lookupEnabled((await as(onlyModule.adminAuth.token)).features)).toBe(true);
    expect(await lookupDocument(await as(onlyModule.adminAuth.token), RUC)).toMatchObject({ source: 'service' });
    expect(lookupEnabled((await as(b.adminAuth.token)).features)).toBe(true);
  });
});
