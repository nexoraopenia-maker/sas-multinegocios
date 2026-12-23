export type Role = 'SUPERADMIN' | 'ADMIN' | 'SUPERVISOR' | 'SELLER' | 'CASHIER' | 'WAREHOUSE' | 'RESTOCKER';
export type BusinessRole = Exclude<Role, 'SUPERADMIN'>;

/**
 * `product.edit` (editar y eliminar productos existentes) es solo del Administrador: no está en ningún otro rol,
 * no se concede por usuario (GRANTABLE) ni en modo soporte. Crear productos sigue con `catalog.manage`.
 */
export const PERMISSIONS = [
  'settings.manage', 'branches.manage', 'users.manage', 'prices.manage',
  'catalog.view', 'catalog.manage', 'product.edit', 'cost.view',
  'stock.in', 'stock.adjust.request', 'stock.adjust.approve',
  'transfer.request', 'transfer.approve', 'transfer.operate',
  'pos.sell', 'pos.discount', 'sale.void', 'sale.return',
  'cash.operate', 'cash.review',
  'reports.view', 'alerts.view', 'agent.use', 'notices.review',
  'credit.sell', 'credit.collect', 'credit.override', 'finance.view', 'imports.manage', 'prices.view', 'restock.log', 'audit.view',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const SELLER: Permission[] = ['catalog.view', 'prices.view', 'pos.sell', 'cash.operate', 'alerts.view', 'agent.use'];

const SUPERVISOR: Permission[] = [
  ...SELLER, 'catalog.manage', 'cost.view', 'stock.in', 'stock.adjust.request', 'stock.adjust.approve',
  'transfer.request', 'transfer.approve', 'transfer.operate', 'pos.discount', 'sale.void', 'sale.return',
  'cash.review', 'reports.view', 'notices.review', 'credit.sell', 'credit.collect', 'credit.override', 'restock.log',
];

/** Caja: cobra, maneja su caja y las cuentas por cobrar. No toca inventario, precios ni configuración. */
const CASHIER: Permission[] = [...SELLER, 'credit.sell', 'credit.collect'];

/** Almacén: recibe mercadería, crea productos y mueve stock entre sedes (con aprobación del supervisor). */
const WAREHOUSE: Permission[] = [
  'catalog.view', 'prices.view', 'catalog.manage', 'cost.view', 'stock.in', 'stock.adjust.request',
  'transfer.request', 'transfer.operate', 'alerts.view', 'agent.use', 'restock.log',
];

/**
 * Reponedor (góndola): consulta, escanea y ve stock; pide reposición (traslado bodega → tienda) y mermas.
 * Todo requiere aprobación del supervisor. Sin caja, sin SUNAT, sin precios ni costos, sin aprobar ajustes.
 */
const RESTOCKER: Permission[] = ['catalog.view', 'alerts.view', 'agent.use', 'stock.adjust.request', 'transfer.request', 'transfer.operate', 'restock.log'];

export const ROLE_PERMISSIONS: Record<BusinessRole, readonly Permission[]> = {
  ADMIN: PERMISSIONS,
  SUPERVISOR,
  SELLER,
  CASHIER,
  WAREHOUSE,
  RESTOCKER,
};

/** Roles que el administrador puede asignar a los usuarios del negocio. */
export const BUSINESS_ROLES = ['ADMIN', 'SUPERVISOR', 'CASHIER', 'SELLER', 'WAREHOUSE', 'RESTOCKER'] as const satisfies readonly BusinessRole[];

/** Permisos que el administrador puede conceder individualmente a un vendedor. */
export const GRANTABLE: Permission[] = [
  'stock.in', 'stock.adjust.request', 'transfer.request', 'transfer.operate', 'pos.discount', 'credit.sell',
];

export function permissionsFor(role: Role, extra: string[] = []): Permission[] {
  if (role === 'SUPERADMIN') return [];
  const set = new Set<Permission>(ROLE_PERMISSIONS[role]);
  for (const p of extra) if ((GRANTABLE as string[]).includes(p)) set.add(p as Permission);
  return [...set];
}

/**
 * Lo que puede hacer el SuperAdmin dentro de un negocio en modo soporte: configurar (negocio, sucursales, SUNAT) y consultar.
 * No vende, no maneja caja ni stock, no crea ni cambia usuarios (no se deja una puerta de acceso) y no ve costos.
 */
export const SUPPORT_PERMISSIONS: readonly Permission[] = ['settings.manage', 'branches.manage', 'catalog.view', 'alerts.view', 'reports.view'];

export const ROLE_LABELS: Record<Role, string> = {
  SUPERADMIN: 'SuperAdmin', ADMIN: 'Administrador', SUPERVISOR: 'Supervisor', SELLER: 'Vendedor', CASHIER: 'Caja', WAREHOUSE: 'Almacén', RESTOCKER: 'Reponedor',
};
