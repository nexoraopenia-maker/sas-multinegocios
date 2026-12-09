/**
 * Datos de un RUC para llenar la factura: primero los clientes registrados del negocio y, si no, un servicio de
 * consulta opcional (RUC_LOOKUP_URL). SUNAT no ofrece una API oficial: la URL y el token son del proveedor que se elija.
 * Nunca bloquea la venta: sin servicio o con error, los datos se escriben a mano.
 */
import { isValidRuc } from '@/shared/fiscal-docs';
import { need, needFeature, type Ctx } from '../context';
import { withTenant } from '../db';
import { AppError } from '../errors';

export interface RucInfo {
  source: 'customer' | 'service' | 'none';
  /** Cliente registrado, si la fuente es `customer`. */
  id?: string;
  docNumber: string; name: string; phone: string; email: string;
  /** Solo informativos (el comprobante aún no guarda dirección del cliente). */
  address: string; status: string;
  message: string;
}

const text = (data: Record<string, unknown>, keys: string[]) => {
  for (const k of keys) {
    const v = data[k];
    if (typeof v === 'string' && v.trim() && v.trim() !== '-') return v.trim().slice(0, 200);
  }
  return '';
};

/** Admite los formatos habituales de estos servicios: campos en la raíz o dentro de `data`. */
export function parseRucResponse(body: unknown, ruc: string): { name: string; address: string; status: string } | null {
  if (!body || typeof body !== 'object') return null;
  const root = body as Record<string, unknown>;
  if (root.success === false) return null;
  const data = (root.data && typeof root.data === 'object' ? root.data : root) as Record<string, unknown>;
  const returned = text(data, ['ruc', 'numeroDocumento', 'numero_documento', 'numero']);
  if (returned && returned !== ruc) return null;
  const name = text(data, ['razonSocial', 'razon_social', 'nombre_o_razon_social', 'nombreORazonSocial', 'nombre']);
  if (!name) return null;
  return {
    name: name.slice(0, 120),
    address: text(data, ['direccion_completa', 'direccionCompleta', 'direccion', 'direccionFiscal', 'direccion_fiscal', 'domicilioFiscal', 'domicilio_fiscal']),
    status: [text(data, ['estado', 'estadoContribuyente']), text(data, ['condicion', 'condicionDomicilio'])].filter(Boolean).join(' · '),
  };
}

const cache = new Map<string, { at: number; value: { name: string; address: string; status: string } }>();
const CACHE_MS = 10 * 60_000;

function serviceUrl(ruc: string): URL | null {
  const template = process.env.RUC_LOOKUP_URL?.trim();
  if (!template || !template.includes('{ruc}')) return null;
  try {
    const url = new URL(template.replaceAll('{ruc}', ruc));
    const local = process.env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(url.hostname);
    return url.protocol === 'https:' || (url.protocol === 'http:' && local) ? url : null;
  } catch {
    return null;
  }
}

export async function lookupRuc(ctx: Ctx, ruc: string): Promise<RucInfo> {
  need(ctx, 'pos.sell');
  needFeature(ctx, 'sunat');
  if (!isValidRuc(ruc)) throw new AppError('El RUC no es válido');
  const empty = { docNumber: ruc, name: '', phone: '', email: '', address: '', status: '' };

  const customer = await withTenant(ctx.tenantId, (tx) => tx.customer.findFirst({ where: { tenantId: ctx.tenantId, docNumber: ruc }, orderBy: { createdAt: 'desc' } }));
  if (customer) return { ...empty, source: 'customer', id: customer.id, name: customer.name, phone: customer.phone, email: customer.email, message: '' };

  const none = (message: string): RucInfo => ({ ...empty, source: 'none', message });
  const known = cache.get(ruc);
  if (known && Date.now() - known.at < CACHE_MS) return { ...empty, ...known.value, source: 'service', message: '' };
  const url = serviceUrl(ruc);
  if (!url) return none('No hay consulta automática de RUC: escribe la razón social.');
  try {
    const token = process.env.RUC_LOOKUP_TOKEN?.trim();
    const res = await fetch(url, { headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(6000), redirect: 'error' });
    if (res.status === 404 || res.status === 422) return none('El servicio no encontró ese RUC: escribe la razón social.');
    if (!res.ok) {
      console.error('Consulta RUC:', res.status);
      return none('No se pudo consultar el RUC: escribe la razón social.');
    }
    const found = parseRucResponse(await res.json(), ruc);
    if (!found) return none('El servicio no devolvió datos de ese RUC: escribe la razón social.');
    cache.set(ruc, { at: Date.now(), value: found });
    return { ...empty, ...found, source: 'service', message: '' };
  } catch (e) {
    console.error('Consulta RUC:', e instanceof Error ? e.message : e);
    return none('No se pudo consultar el RUC: escribe la razón social.');
  }
}
