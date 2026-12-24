/**
 * Datos de un RUC (11 dígitos) o DNI (8 dígitos) para llenar el cobro: primero los clientes registrados del negocio y,
 * si no, un servicio de consulta opcional. SUNAT y RENIEC no ofrecen una API pública gratuita y estable: la URL, el
 * token y el formato son del proveedor que se contrate (RUC_LOOKUP_URL / DNI_LOOKUP_URL). Es una ayuda: sin servicio,
 * con error o con tiempo agotado, los datos se escriben a mano y la venta sigue igual.
 */
import { lookupEnabled } from '@/shared/buyer';
import { isValidDni, isValidRuc } from '@/shared/fiscal-docs';
import { need, type Ctx } from '../context';
import { withTenant } from '../db';
import { AppError } from '../errors';

export interface LookupInfo {
  source: 'customer' | 'service' | 'none';
  /** Cliente registrado, si la fuente es `customer`. */
  id?: string;
  docNumber: string; name: string; phone: string; email: string;
  /** Dirección y estado del contribuyente, si el servicio los devolvió. */
  address: string; status: string;
  message: string;
  /** Motivo técnico del fallo (solo si la fuente es `none`); sirve para mostrar el diagnóstico correcto. */
  code?: LookupCode;
  /** Qué debe revisar el administrador (solo lo recibe quien puede configurar el negocio). */
  hint?: string;
}
export type LookupCode = 'NOT_CONFIGURED' | 'BAD_URL' | 'TOKEN_REJECTED' | 'QUOTA' | 'NOT_FOUND' | 'NO_DATA' | 'TIMEOUT' | 'UNAVAILABLE' | 'RATE_LIMITED';
/** Nombre anterior, usado por pruebas y llamadas existentes. */
export type RucInfo = LookupInfo;

type Kind = 'RUC' | 'DNI';
type Found = { name: string; address: string; status: string };

const norm = (key: string) => key.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
/** Texto comparable: sin tildes, mayúsculas ni signos, conservando los espacios. */
const norm2 = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const clean = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
const real = (v: string) => (v && v !== '-' && v !== '--' ? v.slice(0, 200) : '');

/** Objetos donde el proveedor puede poner los datos: la raíz y sus envoltorios habituales. */
function layers(body: Record<string, unknown>): Record<string, unknown>[] {
  const out = [body];
  for (const wrapper of ['data', 'result', 'datos', 'resultado', 'response']) {
    const inner = body[wrapper];
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) out.unshift(inner as Record<string, unknown>);
  }
  return out;
}

/** Primer valor no vacío entre los nombres indicados (sin distinguir mayúsculas, tildes ni guiones). */
function pick(objects: Record<string, unknown>[], names: string[]) {
  for (const o of objects) {
    const byName = new Map(Object.entries(o).map(([k, v]) => [norm(k), v]));
    for (const n of names) {
      const v = real(clean(byName.get(n)));
      if (v) return v;
    }
  }
  return '';
}

/**
 * Entiende los formatos habituales de estos servicios: campos en la raíz o dentro de `data`/`result`, con o sin
 * `success`. Devuelve null si indica fallo, si es de otro número o si no trae un nombre.
 */
export function parseLookupResponse(body: unknown, number: string, kind: Kind): Found | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const root = body as Record<string, unknown>;
  if (root.success === false || root.ok === false || root.status === false || root.error) return null;
  const objects = layers(root);
  // Solo cuentan los valores con forma de DNI o RUC: «numero» suele ser el de la calle y «documento», el tipo.
  // Basta que uno coincida (un RUC de persona natural trae además su DNI).
  const returned = ['ruc', 'dni', 'numerodocumento', 'numdocumento', 'documento', 'numero', 'nrodocumento']
    .map((key) => pick(objects, [key])).filter((v) => /^(\d{8}|\d{11})$/.test(v));
  if (returned.length && !returned.includes(number)) return null;

  let name = '';
  if (kind === 'RUC') {
    name = pick(objects, ['razonsocial', 'nombreorazonsocial', 'nombrerazonsocial', 'razon', 'denominacion', 'nombre']);
  } else {
    const full = pick(objects, ['nombrecompleto', 'fullname', 'nombresyapellidos', 'nombreyapellidos', 'apellidosynombres']);
    const first = pick(objects, ['nombres', 'prenombres', 'nombre', 'name']);
    const father = pick(objects, ['apellidopaterno', 'apepaterno', 'paterno', 'primerapellido', 'apellidop']);
    const mother = pick(objects, ['apellidomaterno', 'apematerno', 'materno', 'segundoapellido', 'apellidom']);
    // Algunos proveedores ponen el nombre completo en «nombre»: no se le repiten los apellidos.
    const complete = !!father && ` ${norm2(first)} `.includes(` ${norm2(father)} `);
    name = full || (first && !complete && (father || mother) ? [first, father, mother].filter(Boolean).join(' ') : first);
  }
  if (!name) return null;
  return {
    name: name.slice(0, 120),
    address: pick(objects, ['direccioncompleta', 'direccion', 'direccionfiscal', 'domiciliofiscal', 'address']),
    status: [pick(objects, ['estado', 'estadocontribuyente']), pick(objects, ['condicion', 'condiciondomicilio'])].filter(Boolean).join(' · '),
  };
}
/** Nombre anterior (solo RUC). */
export const parseRucResponse = (body: unknown, ruc: string) => parseLookupResponse(body, ruc, 'RUC');

const kindOf = (number: string): Kind | null => (isValidRuc(number) ? 'RUC' : isValidDni(number) ? 'DNI' : null);

// --- Lectura de la configuración: tolera los errores habituales al pegar valores en .env o en el panel del hosting ---

/**
 * Limpia un valor de variable de entorno: espacios, saltos de línea, BOM, comillas pegadas (rectas o tipográficas),
 * un `NOMBRE=` repetido al inicio y, en los tokens, un prefijo `Bearer `. Devuelve además qué se corrigió.
 */
export function cleanEnvValue(raw: string | undefined, opts: { name?: string; token?: boolean } = {}): { value: string; notes: string[] } {
  const notes: string[] = [];
  let v = (raw ?? '').replace(/^﻿/, '').trim();
  if (opts.name && v.toUpperCase().startsWith(`${opts.name.toUpperCase()}=`)) { v = v.slice(opts.name.length + 1).trim(); notes.push(`se quitó «${opts.name}=» repetido al inicio`); }
  const quotes = /^["'“”‘’`](.*)["'“”‘’`]$/s;
  for (let m = quotes.exec(v); m; m = quotes.exec(v)) { v = m[1].trim(); if (!notes.some((n) => n.includes('comillas'))) notes.push('se quitaron comillas pegadas'); }
  if (/\s/.test(v)) { v = v.replace(/\s+/g, ''); notes.push('se quitaron espacios o saltos de línea internos'); }
  if (opts.token && /^bearer/i.test(v)) { v = v.replace(/^bearer:?/i, ''); notes.push('se quitó el prefijo «Bearer»'); }
  return { value: v, notes };
}

const envName = (kind: Kind, part: 'URL' | 'TOKEN') => `${kind}_LOOKUP_${part}`;
const urlOf = (kind: Kind) => cleanEnvValue(process.env[envName(kind, 'URL')], { name: envName(kind, 'URL') });
const PLACEHOLDER = /\{(ruc|dni|numero|number)\}/;
const PLACEHOLDER_ALL = /\{(ruc|dni|numero|number)\}/g;

/** La URL final solo si es HTTPS (o localhost fuera de producción) y trae el marcador del número. */
function serviceUrl(template: string, number: string, token: string): URL | null {
  if (!template || !PLACEHOLDER.test(template)) return null;
  try {
    const url = new URL(template.replace(PLACEHOLDER_ALL, number).replaceAll('{token}', encodeURIComponent(token)));
    const local = process.env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(url.hostname);
    return url.protocol === 'https:' || (url.protocol === 'http:' && local) ? url : null;
  } catch {
    return null;
  }
}

/**
 * Token del servicio. El del DNI es el suyo o, solo si la URL es del mismo servidor, el del RUC: nunca se envía una
 * credencial a un servidor distinto del que se configuró para ella.
 */
function tokenOf(kind: Kind): { value: string; source: 'own' | 'ruc' | 'none'; notes: string[] } {
  const own = cleanEnvValue(process.env[envName(kind, 'TOKEN')], { name: envName(kind, 'TOKEN'), token: true });
  if (own.value) return { value: own.value, source: 'own', notes: own.notes };
  if (kind === 'RUC') return { value: '', source: 'none', notes: [] };
  try {
    const ruc = new URL(urlOf('RUC').value.replace(PLACEHOLDER_ALL, '0'));
    const dni = new URL(urlOf('DNI').value.replace(PLACEHOLDER_ALL, '0'));
    const shared = cleanEnvValue(process.env.RUC_LOOKUP_TOKEN, { name: 'RUC_LOOKUP_TOKEN', token: true });
    return ruc.origin === dni.origin && shared.value ? { value: shared.value, source: 'ruc', notes: shared.notes } : { value: '', source: 'none', notes: [] };
  } catch {
    return { value: '', source: 'none', notes: [] };
  }
}

export interface LookupDiagnosis {
  kind: Kind; configured: boolean; host: string; tokenSet: boolean;
  tokenIn: 'header' | 'query' | 'none'; tokenSource: 'own' | 'ruc' | 'none';
  /** Lo que impide consultar. */
  problems: string[];
  /** Correcciones aplicadas automáticamente al leer los valores. */
  corrected: string[];
}

/** Estado de la configuración de una consulta, sin exponer secretos (solo si hay token, no su valor). */
export function diagnoseConfig(kind: Kind): LookupDiagnosis {
  const url = urlOf(kind);
  const token = tokenOf(kind);
  const problems: string[] = [];
  let host = '';
  if (!url.value) problems.push(`Falta ${envName(kind, 'URL')} en las variables de entorno del servidor.`);
  else if (!PLACEHOLDER.test(url.value)) problems.push(`${envName(kind, 'URL')} debe llevar el marcador del número, por ejemplo {${kind.toLowerCase()}} (https://…/${kind.toLowerCase()}/{${kind.toLowerCase()}}).`);
  else {
    const built = serviceUrl(url.value, kind === 'RUC' ? '20131312955' : '12345678', token.value);
    if (!built) problems.push(`${envName(kind, 'URL')} no es una dirección HTTPS válida.`);
    else host = built.host;
  }
  if (url.value && !token.value && !url.value.includes('{token}')) problems.push(`No hay token: define ${envName(kind, 'TOKEN')} (si el proveedor lo exige, responderá «rechazó la credencial»).`);
  return {
    kind, configured: problems.every((p) => p.startsWith('No hay token')) && !!host, host, tokenSet: !!token.value,
    tokenIn: !token.value ? 'none' : url.value.includes('{token}') ? 'query' : 'header', tokenSource: token.source,
    problems, corrected: [...url.notes.map((n) => `URL: ${n}`), ...token.notes.map((n) => `Token: ${n}`)],
  };
}

// --- Consulta al proveedor ---
const TIMEOUT_MS = 8000;
type Provider = { ok: true; found: Found } | { ok: false; code: LookupCode; detail: string };

const TOKEN_WORDS = /token|credencial|unauthor|no autorizado|api[ _-]?key|forbidden|suscripci/i;
const QUOTA_WORDS = /l[ií]mite|cuota|exced|saldo|cr[eé]ditos?|quota|rate|plan|consultas/i;

/** Una consulta al proveedor configurado, sin caché ni límites. Nunca lanza: devuelve el motivo del fallo. */
async function queryProvider(kind: Kind, number: string): Promise<Provider> {
  const cfg = diagnoseConfig(kind);
  const template = urlOf(kind).value;
  if (!template) return { ok: false, code: 'NOT_CONFIGURED', detail: cfg.problems[0] ?? 'sin configurar' };
  const token = tokenOf(kind).value;
  const url = serviceUrl(template, number, token);
  if (!url) return { ok: false, code: 'BAD_URL', detail: cfg.problems[0] ?? 'URL no válida' };
  try {
    const headers: Record<string, string> = { Accept: 'application/json', ...(token && !template.includes('{token}') ? { Authorization: `Bearer ${token}` } : {}) };
    // 'manual' y no 'error': Cloudflare Workers no admite redirect: 'error' (lanza TypeError). No se sigue ninguna redirección,
    // así el token nunca viaja a otro servidor.
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) return { ok: false, code: 'UNAVAILABLE', detail: `redirección HTTP ${res.status}` };
    const body: unknown = await res.json().catch(() => null);
    const said = body && typeof body === 'object' ? String((body as Record<string, unknown>).message ?? (body as Record<string, unknown>).error ?? '') : '';
    if (res.status === 401 || res.status === 403) return { ok: false, code: 'TOKEN_REJECTED', detail: `HTTP ${res.status}${said ? ` · ${said.slice(0, 80)}` : ''}` };
    if (res.status === 402 || res.status === 429) return { ok: false, code: 'QUOTA', detail: `HTTP ${res.status}${said ? ` · ${said.slice(0, 80)}` : ''}` };
    if (res.status === 404 || res.status === 422) return { ok: false, code: 'NOT_FOUND', detail: `HTTP ${res.status}` };
    if (!res.ok) return { ok: false, code: 'UNAVAILABLE', detail: `HTTP ${res.status}` };
    const found = parseLookupResponse(body, number, kind);
    if (found) return { ok: true, found };
    // Algunos proveedores responden 200 con {success:false, message}: el mensaje dice si es la credencial o la cuota.
    if (TOKEN_WORDS.test(said)) return { ok: false, code: 'TOKEN_REJECTED', detail: said.slice(0, 80) };
    if (QUOTA_WORDS.test(said)) return { ok: false, code: 'QUOTA', detail: said.slice(0, 80) };
    return { ok: false, code: 'NO_DATA', detail: said.slice(0, 80) || 'respuesta sin nombre' };
  } catch (e) {
    const name = e instanceof Error ? e.name : 'error';
    return { ok: false, code: name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'UNAVAILABLE', detail: name };
  }
}

const hand = (kind: Kind) => (kind === 'RUC' ? 'escribe la razón social' : 'escribe el nombre');
/** Texto para quien cobra: qué pasó y que puede escribirlo a mano. */
export function lookupMessage(code: LookupCode, kind: Kind): string {
  switch (code) {
    case 'NOT_CONFIGURED': case 'BAD_URL': return `No hay consulta automática de ${kind}: ${hand(kind)}.`;
    case 'NOT_FOUND': return `El servicio no encontró ese ${kind}: ${hand(kind)}.`;
    case 'NO_DATA': return `El servicio no devolvió datos de ese ${kind}: ${hand(kind)}.`;
    case 'TOKEN_REJECTED': return `El servicio de consulta rechazó la credencial del sistema: ${hand(kind)}.`;
    case 'QUOTA': return `El servicio de consulta alcanzó su límite de uso: ${hand(kind)}.`;
    case 'RATE_LIMITED': return `Demasiadas consultas seguidas: ${hand(kind)}.`;
    default: return `No se pudo consultar el ${kind}: ${hand(kind)}.`;
  }
}
/** Qué revisar, para el administrador (el servidor solo lo envía a quien puede configurar el negocio). */
function adminHint(code: LookupCode, kind: Kind, detail: string): string {
  const url = envName(kind, 'URL'), token = envName(kind, 'TOKEN');
  switch (code) {
    case 'NOT_CONFIGURED': return `Pide al proveedor del sistema definir ${url} y ${token} en el servidor.`;
    case 'BAD_URL': return `${url} no es válida: ${detail}`;
    case 'TOKEN_REJECTED': return `El proveedor rechazó ${token} (${detail}). Revisa que no tenga comillas ni espacios, que no haya vencido y que esté configurado en el entorno de producción del hosting.`;
    case 'QUOTA': return `Se agotó el plan o la cuota del proveedor (${detail}).`;
    case 'TIMEOUT': return 'El proveedor tardó más de 8 segundos en responder.';
    case 'UNAVAILABLE': return `El proveedor no respondió correctamente (${detail}).`;
    case 'NOT_FOUND': return `El proveedor no tiene ese ${kind} (${detail}).`;
    case 'NO_DATA': return `La respuesta no trae un nombre reconocible (${detail}). Si el proveedor es nuevo, hay que adaptar el lector de campos.`;
    default: return '';
  }
}

// --- Resiliencia: caché breve, corte temporal si el servicio falla y tope por negocio ---
const CACHE_MS = 10 * 60_000;
const cache = new Map<string, { at: number; value: Found }>();
const BREAK_AFTER = 3;
const BREAK_MS = 60_000;
const breaker = new Map<Kind, { failures: number; until: number; code: LookupCode }>();
const PER_MINUTE = 30;
const usage = new Map<string, { at: number; count: number }>();

/** Reinicia el estado en memoria (pruebas). */
export function resetLookupState() { cache.clear(); breaker.clear(); usage.clear(); }

export async function lookupDocument(ctx: Ctx, number: string): Promise<LookupInfo> {
  need(ctx, 'pos.sell');
  if (!lookupEnabled(ctx.features)) throw new AppError('La consulta automática de RUC y DNI no está activada para tu cuenta: escribe los datos a mano.', 403, 'FEATURE_DISABLED');
  const kind = kindOf(number);
  if (!kind) throw new AppError('Escribe un RUC de 11 dígitos o un DNI de 8 dígitos válido');
  const empty = { docNumber: number, name: '', phone: '', email: '', address: '', status: '' };

  const customer = await withTenant(ctx.tenantId, (tx) => tx.customer.findFirst({ where: { tenantId: ctx.tenantId, docNumber: number }, orderBy: { createdAt: 'desc' } }));
  if (customer) {
    const address = await withTenant(ctx.tenantId, (tx) => tx.customerAddress.findUnique({ where: { tenantId_customerId: { tenantId: ctx.tenantId, customerId: customer.id } } })).then((a) => a?.address ?? '', () => '');
    return { ...empty, source: 'customer', id: customer.id, name: customer.name, phone: customer.phone, email: customer.email, address, message: '' };
  }

  const admin = ctx.permissions.has('settings.manage');
  const none = (code: LookupCode, detail = ''): LookupInfo => ({ ...empty, source: 'none', message: lookupMessage(code, kind), code, ...(admin && adminHint(code, kind, detail) ? { hint: adminHint(code, kind, detail) } : {}) });
  const known = cache.get(`${kind}:${number}`);
  if (known && Date.now() - known.at < CACHE_MS) return { ...empty, ...known.value, source: 'service', message: '' };
  const config = diagnoseConfig(kind);
  if (!urlOf(kind).value) return none('NOT_CONFIGURED', config.problems[0]);
  if (!config.host) return none('BAD_URL', config.problems[0]);

  // Tope por negocio y minuto: protege la cuota contratada.
  const now = Date.now();
  const mine = usage.get(ctx.tenantId);
  const window = mine && now - mine.at < 60_000 ? mine : { at: now, count: 0 };
  window.count += 1;
  usage.set(ctx.tenantId, window);
  if (window.count > PER_MINUTE) return none('RATE_LIMITED');
  const state = breaker.get(kind);
  if (state && state.until > now) {
    // Una credencial rechazada o una cuota agotada se explican; lo demás es «no responde por ahora».
    if (state.code === 'TOKEN_REJECTED' || state.code === 'QUOTA') return none(state.code, 'consulta en pausa 1 minuto');
    return { ...none('UNAVAILABLE', 'consulta en pausa 1 minuto'), message: `El servicio de consulta no responde por ahora: ${hand(kind)}.` };
  }

  const result = await queryProvider(kind, number);
  if (result.ok) {
    breaker.delete(kind);
    cache.set(`${kind}:${number}`, { at: now, value: result.found });
    return { ...empty, ...result.found, source: 'service', message: '' };
  }
  // Que no exista el documento no es una falla del servicio; lo demás sí cuenta para el corte temporal.
  if (result.code === 'NOT_FOUND' || result.code === 'NO_DATA') { breaker.delete(kind); return none(result.code, result.detail); }
  const failures = (state?.failures ?? 0) + 1;
  breaker.set(kind, failures >= BREAK_AFTER ? { failures: 0, until: now + BREAK_MS, code: result.code } : { failures, until: 0, code: result.code });
  console.error('Consulta de documento:', kind, result.code, result.detail);
  return none(result.code, result.detail);
}
/** Nombre anterior. */
export const lookupRuc = lookupDocument;

/** Prueba real contra el proveedor (sin caché, corte ni tope) para el panel del SuperAdmin. */
export async function testLookup(kind: Kind, number: string) {
  const valid = kind === 'RUC' ? isValidRuc(number) : isValidDni(number);
  const config = diagnoseConfig(kind);
  if (!valid) return { config, ok: false, code: 'NO_DATA' as LookupCode, message: `Escribe un ${kind} válido.`, detail: '', found: null };
  const r = await queryProvider(kind, number);
  return r.ok
    ? { config, ok: true, code: null, message: 'La consulta funciona.', detail: '', found: r.found }
    : { config, ok: false, code: r.code, message: lookupMessage(r.code, kind), detail: adminHint(r.code, kind, r.detail), found: null };
}
