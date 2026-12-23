/**
 * Auditoría de cambios sensibles para el administrador del negocio. Solo se muestran acciones de una lista, con un
 * resumen armado campo por campo: nunca se devuelve el JSON crudo (podría traer datos que no corresponden a esta vista).
 */
import { money } from './money';

export const AUDIT_ACTIONS: Record<string, string> = {
  'sale.void': 'Venta anulada', 'sale.return': 'Devolución de venta',
  'price.change': 'Cambio de precio', 'wholesale.change': 'Cambio de precio por mayor',
  'product.create': 'Producto creado', 'product.update': 'Producto editado', 'product.delete': 'Producto eliminado', 'product.expiry_alert': 'Aviso de vencimiento del producto',
  'stock.in': 'Ingreso de mercadería', 'adjustment.approve': 'Ajuste de stock aprobado', 'adjustment.reject': 'Ajuste de stock rechazado',
  'transfer.approve': 'Traslado aprobado', 'transfer.reject': 'Traslado rechazado', 'cash.close': 'Cierre de caja', 'credit.limit': 'Cupo de crédito',
  'account.features': 'Módulos y funciones de la cuenta', 'user.create': 'Usuario creado', 'user.update': 'Usuario modificado',
};
export const AUDIT_ACTION_KEYS = Object.keys(AUDIT_ACTIONS);

type Data = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const num = (v: unknown) => (typeof v === 'number' ? v : null);
const val = (v: unknown) => (v === null || v === undefined ? '—' : typeof v === 'boolean' ? (v ? 'sí' : 'no') : String(v));

/** Texto corto de lo que pasó, solo con campos conocidos de cada acción. */
export function describeAudit(action: string, raw: unknown): string {
  const d: Data = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Data) : {};
  switch (action) {
    case 'sale.void': return [str(d.reason) && `Motivo: ${str(d.reason)}`, num(d.total) !== null && `Total ${money(num(d.total)!)}`].filter(Boolean).join(' · ');
    case 'sale.return': return [str(d.reason) && `Motivo: ${str(d.reason)}`, num(d.total) !== null && `Total ${money(num(d.total)!)}`].filter(Boolean).join(' · ');
    case 'price.change': return `${str(d.sku)}: ${val(d.from)} → ${val(d.to)}`;
    case 'wholesale.change': return `${str(d.sku)}: ${val(d.from)} → ${val(d.to)}${num(d.minQty) !== null ? ` (desde ${d.minQty})` : ''}`;
    case 'product.create': return [str(d.name), str(d.brand) && `marca ${str(d.brand)}`, num(d.variants) !== null && `${d.variants} variante(s)`, num(d.initialUnits) ? `stock inicial ${d.initialUnits}` : ''].filter(Boolean).join(' · ');
    case 'product.update': return [str(d.name), ...(Array.isArray(d.changes) ? (d.changes as unknown[]).filter((c): c is string => typeof c === 'string') : [])].filter(Boolean).join(' · ');
    case 'product.delete': return [str(d.name), str(d.brand) && `marca ${str(d.brand)}`].filter(Boolean).join(' · ');
    case 'product.expiry_alert': return `${str(d.name)}: aviso ${d.from === null ? 'del negocio' : `${val(d.from)} d`} → ${d.to === null ? 'del negocio' : `${val(d.to)} d`}`;
    case 'stock.in': return [num(d.lines) !== null && `${d.lines} línea(s)`, num(d.units) !== null && `${d.units} unidades`, str(d.reason) && `Motivo: ${str(d.reason)}`,
      Array.isArray(d.lots) && d.lots.length ? `Lotes: ${(d.lots as Data[]).slice(0, 5).map((l) => `${str(l.code)}${str(l.expiresAt) ? ` (vence ${str(l.expiresAt)})` : ''}`).join(', ')}${d.lots.length > 5 ? '…' : ''}` : ''].filter(Boolean).join(' · ');
    case 'adjustment.approve': case 'adjustment.reject': return [str(d.kind)].filter(Boolean).join(' · ');
    case 'cash.close': return [num(d.difference) !== null && `Diferencia ${money(num(d.difference)!)}`, Array.isArray(d.mismatched) && d.mismatched.length ? `Con diferencia: ${d.mismatched.join(', ')}` : ''].filter(Boolean).join(' · ');
    case 'credit.limit': return `${str(d.name)}: ${val(d.from)} → ${val(d.to)}`;
    case 'account.features': return Object.entries(d).filter(([k]) => k !== 'support').map(([k, v]) => `${k.replace(/^modules\./, '')}: ${v ? 'activado' : 'desactivado'}`).join(' · ');
    case 'user.create': case 'user.update': return [str(d.email), str(d.role) && `rol ${str(d.role)}`, d.active === false && 'inactivo'].filter(Boolean).join(' · ');
    default: return '';
  }
}

/** Quién figura como autor: el proveedor y el soporte no exponen su correo al negocio. */
export function auditActor(email: string, platform: boolean, support: boolean): string {
  if (platform) return 'Proveedor del sistema';
  if (support || /\(soporte\)$/.test(email)) return 'Soporte del proveedor';
  return email;
}

export interface AuditEntry { id: string; at: string; action: string; label: string; actor: string; summary: string; entity: string; entityId: string | null }
