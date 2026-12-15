/**
 * Datos de un RUC (11 dígitos) o DNI (8 dígitos) para llenar el cobro: primero los clientes registrados del negocio y,
 * si no, un servicio de consulta opcional. SUNAT y RENIEC no ofrecen una API pública gratuita y estable: la URL, el
 * token y el formato son del proveedor que se contrate (RUC_LOOKUP_URL / DNI_LOOKUP_URL). Es una ayuda: sin servicio,
 * con error o con tiempo agotado, los datos se escriben a mano y la venta sigue igual.
 */
import { isValidDni, isValidRuc } from '@/shared/fiscal-docs';
import { need, needFeature, type Ctx } from '../context';
import { withTenant } from '../db';
import { AppError } from '../errors';

export interface LookupInfo {
  source: 'customer' | 'service' | 'none';
  /** Cliente registrado, si la fuente es `customer`. */
  id?: string;
  docNumber: string; name: string; phone: string; email: string;
  /** Solo informativos (el comprobante aún no guarda dirección del cliente). */
  address: string; status: string;
  message: string;
}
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

// --- Resiliencia: caché breve, corte temporal si el servicio falla y tope por negocio ---
const CACHE_MS = 10 * 60_000;
const cache = new Map<string, { at: number; value: Found }>();
const BREAK_AFTER = 3;
const BREAK_MS = 60_000;
const breaker = new Map<Kind, { failures: number; until: number }>();
const PER_MINUTE = 30;
const usage = new Map<string, { at: number; count: number }>();

/** Reinicia el estado en memoria (pruebas). */
export function resetLookupState() { cache.clear(); breaker.clear(); usage.clear(); }

const templateOf = (kind: Kind) => (kind === 'RUC' ? process.env.RUC_LOOKUP_URL : process.env.DNI_LOOKUP_URL)?.trim() ?? '';
const PLACEHOLDER = /\{(ruc|dni|numero|number)\}/g;

/** La URL final solo si es HTTPS (o localhost fuera de producción) y trae el marcador del número. */
function serviceUrl(kind: Kind, number: string, token: string): URL | null {
  const template = templateOf(kind);
  if (!template || !PLACEHOLDER.test(template)) return null;
  PLACEHOLDER.lastIndex = 0;
  try {
    const url = new URL(template.replace(PLACEHOLDER, number).replaceAll('{token}', encodeURIComponent(token)));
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
function tokenOf(kind: Kind): string {
  const own = (kind === 'RUC' ? process.env.RUC_LOOKUP_TOKEN : process.env.DNI_LOOKUP_TOKEN)?.trim();
  if (own) return own;
  if (kind === 'RUC') return '';
  try {
    const ruc = new URL((process.env.RUC_LOOKUP_URL ?? '').replace(PLACEHOLDER, '0'));
    const dni = new URL((process.env.DNI_LOOKUP_URL ?? '').replace(PLACEHOLDER, '0'));
    return ruc.origin === dni.origin ? process.env.RUC_LOOKUP_TOKEN?.trim() ?? '' : '';
  } catch {
    return '';
  }
}

const hand = (kind: Kind) => (kind === 'RUC' ? 'escribe la razón social' : 'escribe el nombre');

export async function lookupDocument(ctx: Ctx, number: string): Promise<LookupInfo> {
  need(ctx, 'pos.sell');
  needFeature(ctx, 'sunat');
  const kind = kindOf(number);
  if (!kind) throw new AppError('Escribe un RUC de 11 dígitos o un DNI de 8 dígitos válido');
  const empty = { docNumber: number, name: '', phone: '', email: '', address: '', status: '' };

  const customer = await withTenant(ctx.tenantId, (tx) => tx.customer.findFirst({ where: { tenantId: ctx.tenantId, docNumber: number }, orderBy: { createdAt: 'desc' } }));
  if (customer) {
    const address = await withTenant(ctx.tenantId, (tx) => tx.customerAddress.findUnique({ where: { tenantId_customerId: { tenantId: ctx.tenantId, customerId: customer.id } } })).then((a) => a?.address ?? '', () => '');
    return { ...empty, source: 'customer', id: customer.id, name: customer.name, phone: customer.phone, email: customer.email, address, message: '' };
  }

  const none = (message: string): LookupInfo => ({ ...empty, source: 'none', message });
  const known = cache.get(`${kind}:${number}`);
  if (known && Date.now() - known.at < CACHE_MS) return { ...empty, ...known.value, source: 'service', message: '' };
  const token = tokenOf(kind);
  const url = serviceUrl(kind, number, token);
  if (!url) return none(`No hay consulta automática de ${kind}: ${hand(kind)}.`);

  // Tope por negocio y minuto: protege la cuota contratada.
  const now = Date.now();
  const mine = usage.get(ctx.tenantId);
  const window = mine && now - mine.at < 60_000 ? mine : { at: now, count: 0 };
  window.count += 1;
  usage.set(ctx.tenantId, window);
  if (window.count > PER_MINUTE) return none(`Demasiadas consultas seguidas: ${hand(kind)}.`);
  const state = breaker.get(kind);
  if (state && state.until > now) return none(`El servicio de consulta no responde por ahora: ${hand(kind)}.`);

  const fail = (reason: string) => {
    const next = { failures: (state?.failures ?? 0) + 1, until: 0 };
    if (next.failures >= BREAK_AFTER) { next.until = now + BREAK_MS; next.failures = 0; }
    breaker.set(kind, next);
    console.error('Consulta de documento:', kind, reason);
    return none(`No se pudo consultar el ${kind}: ${hand(kind)}.`);
  };
  try {
    const usesQueryToken = templateOf(kind).includes('{token}');
    const headers: Record<string, string> = { Accept: 'application/json', ...(token && !usesQueryToken ? { Authorization: `Bearer ${token}` } : {}) };
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(6000), redirect: 'error' });
    if (res.status === 404 || res.status === 422) { breaker.delete(kind); return none(`El servicio no encontró ese ${kind}: ${hand(kind)}.`); }
    if (!res.ok) return fail(`HTTP ${res.status}`);
    const found = parseLookupResponse(await res.json().catch(() => null), number, kind);
    if (!found) { breaker.delete(kind); return none(`El servicio no devolvió datos de ese ${kind}: ${hand(kind)}.`); }
    breaker.delete(kind);
    cache.set(`${kind}:${number}`, { at: now, value: found });
    return { ...empty, ...found, source: 'service', message: '' };
  } catch (e) {
    return fail(e instanceof Error ? e.name : 'error');
  }
}
/** Nombre anterior. */
export const lookupRuc = lookupDocument;
