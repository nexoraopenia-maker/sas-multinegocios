/**
 * Módulos que SOLO el SuperAdmin habilita o quita por negocio (Tenant.features.modules).
 * Se aplican en la interfaz (menús, botones, páginas) y en el servidor (rutas y operaciones).
 * Los módulos nuevos se declaran con `on: false`: nacen desactivados hasta que el SuperAdmin los active.
 */
export const MODULE_DEFS = {
  pos: { label: 'Punto de venta y ventas', hint: 'Vender, anular, devolver y listado de ventas', on: true },
  cash: { label: 'Caja', hint: 'Apertura, movimientos, arqueo y cierre. Sin caja, el punto de venta no la exige', on: true },
  stockIn: { label: 'Ingreso de mercadería', hint: 'Ingresos manuales, por QR y consulta de comprobantes de compra', on: true },
  adjustments: { label: 'Ajustes y conteo físico', hint: 'Ajustes, mermas y conteos con aprobación', on: true },
  kardex: { label: 'Kárdex', hint: 'Historial de movimientos de stock', on: true },
  reports: { label: 'Reportes', hint: 'Reportes y exportación a Excel y PDF', on: true },
  bulkImport: { label: 'Carga masiva de productos', hint: 'Importación desde Excel o CSV', on: true },
  dashboard: { label: 'Panel de indicadores', hint: 'Ventas, margen, valorización, compras y movimientos en Inicio', on: false },
  wholesale: { label: 'Precio por mayor / caja', hint: 'Segundo precio por producto y venta al por mayor en el punto de venta', on: false },
  credit: { label: 'Ventas al crédito y cuentas por cobrar', hint: 'Venta con saldo pendiente por cliente, abonos y vencimientos', on: false },
  finance: { label: 'Finanzas / ERP', hint: 'Resumen financiero: cuentas por cobrar, antigüedad de deuda y cobranza', on: false },
  imports: { label: 'Importaciones / Aduanas', hint: 'Módulo de importaciones (en preparación): solo se habilita su acceso', on: false },
  restock: { label: 'Reposición a góndola (sede única)', hint: 'Checklist de reposición al piso de venta sin necesidad de una segunda sucursal', on: false },
  audit: { label: 'Auditoría de cambios', hint: 'El administrador consulta anulaciones, cambios de precio, ingresos, ajustes y módulos de su negocio', on: false },
  buyerLookup: { label: 'Consulta automática de RUC / DNI', hint: 'Autocompleta razón social, nombre y dirección al cobrar. Las cuentas con SUNAT activa ya la tienen; requiere el proveedor configurado en el servidor', on: false },
  purchaseScan: { label: 'Escaneo de comprobantes con IA', hint: 'Requiere también el agente de IA activo y su precio configurado', on: false },
  mailReceipts: { label: 'Envío de comprobantes por correo', hint: 'Manda el PDF adjunto al correo del cliente. Requiere el servicio de correo configurado en el servidor', on: false },
} as const satisfies Record<string, { label: string; hint: string; on: boolean }>;

export type ModuleKey = keyof typeof MODULE_DEFS;
export const MODULE_KEYS = Object.keys(MODULE_DEFS) as ModuleKey[];
export type Modules = Record<ModuleKey, boolean>;

export const MODULE_DISABLED_MESSAGE = 'Este módulo no está habilitado para tu cuenta. Solo el proveedor puede activarlo.';

/** Páginas de la aplicación que dependen de un módulo o de una función de la cuenta. */
export const PAGE_GATES: Record<string, ModuleKey | 'multiBranch' | 'aiAgent' | 'sunat'> = {
  '/app/pos': 'pos', '/app/ventas': 'pos', '/app/caja': 'cash', '/app/ingreso': 'stockIn', '/app/ajustes': 'adjustments',
  '/app/kardex': 'kardex', '/app/reportes': 'reports', '/app/importar': 'bulkImport', '/app/traslados': 'multiBranch', '/app/agente': 'aiAgent',
  '/app/creditos': 'credit', '/app/finanzas': 'finance', '/app/importaciones': 'imports', '/app/comprobantes': 'sunat', '/app/auditoria': 'audit',
};

export function pageEnabled(path: string, features: { modules: Modules; multiBranch: boolean; aiAgent: boolean; sunat: boolean }) {
  const gate = PAGE_GATES[path.replace(/\/$/, '')];
  if (!gate) return true;
  return gate === 'multiBranch' || gate === 'aiAgent' || gate === 'sunat' ? features[gate] : features.modules[gate];
}
