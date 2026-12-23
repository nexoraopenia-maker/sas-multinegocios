'use client';
import { usePathname } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { computeAlerts } from '@/shared/alerts';
import { MODULE_DISABLED_MESSAGE, pageEnabled, type ModuleKey } from '@/shared/modules';
import type { Permission } from '@/shared/permissions';
import { ROLE_LABELS } from '@/shared/permissions';
import { alertSwitches } from '@/shared/snapshot';
import { api, OfflineError } from '../api';
import { clearLocalBusinessData, StoreProvider, useStore } from '../store';
import { buildItems } from './products';

type NavItem = { href: string; label: string; icon: string; show?: Permission[]; feature?: 'multiBranch' | 'aiAgent' | 'sunat'; module?: ModuleKey };
const NAV: NavItem[] = [
  { href: '/app', label: 'Inicio', icon: '🏠' },
  { href: '/app/pos', label: 'Vender', icon: '🛒', show: ['pos.sell'], module: 'pos' },
  { href: '/app/ventas', label: 'Ventas', icon: '🧾', show: ['pos.sell'], module: 'pos' },
  { href: '/app/caja', label: 'Caja', icon: '💵', show: ['cash.operate'], module: 'cash' },
  { href: '/app/creditos', label: 'Cuentas por cobrar', icon: '🤝', show: ['credit.collect'], module: 'credit' },
  { href: '/app/inventario', label: 'Inventario', icon: '📦', show: ['catalog.view'] },
  { href: '/app/ingreso', label: 'Ingreso', icon: '📥', show: ['stock.in'], module: 'stockIn' },
  { href: '/app/ajustes', label: 'Ajustes y conteo', icon: '⚖️', show: ['stock.adjust.request', 'stock.adjust.approve'], module: 'adjustments' },
  { href: '/app/reposicion', label: 'Reposición', icon: '🧺', show: ['transfer.request', 'stock.adjust.request'] },
  { href: '/app/traslados', label: 'Traslados', icon: '🚚', show: ['transfer.request', 'transfer.approve', 'transfer.operate'], feature: 'multiBranch' },
  { href: '/app/kardex', label: 'Kárdex', icon: '📒', show: ['catalog.view'], module: 'kardex' },
  { href: '/app/etiquetas', label: 'Etiquetas', icon: '🏷️', show: ['catalog.manage'] },
  { href: '/app/comprobantes', label: 'Comprobantes SUNAT', icon: '📨', show: ['settings.manage'], feature: 'sunat' },
  { href: '/app/finanzas', label: 'Finanzas', icon: '💼', show: ['finance.view'], module: 'finance' },
  { href: '/app/importaciones', label: 'Importaciones', icon: '🚢', show: ['imports.manage'], module: 'imports' },
  { href: '/app/avisos', label: 'Avisos', icon: '🔔', show: ['notices.review'] },
  { href: '/app/reportes', label: 'Reportes', icon: '📊', show: ['reports.view'], module: 'reports' },
  { href: '/app/auditoria', label: 'Auditoría', icon: '🔍', show: ['audit.view'], module: 'audit' },
  { href: '/app/agente', label: 'Asistente IA', icon: '🤖', show: ['agent.use'], feature: 'aiAgent' },
  { href: '/app/config', label: 'Configuración', icon: '⚙️', show: ['settings.manage'] },
];

function SyncBadge() {
  const { online, syncing, outbox, authNeeded } = useStore();
  const pending = outbox.filter((i) => i.status === 'PENDING').length;
  const rejected = outbox.filter((i) => i.status === 'REJECTED').length;
  const [state, text] = authNeeded ? ['error', 'Sesión vencida']
    : !online ? ['offline', pending ? `Sin conexión · ${pending} pendientes` : 'Sin conexión']
      : syncing ? ['syncing', 'Sincronizando…']
        : rejected ? ['error', `${rejected} rechazadas`]
          : pending ? ['pending', `${pending} pendientes`] : ['online', 'En línea'];
  return <a href="/app/sync" className={`status ${state}`} role="status"><i aria-hidden />{text}</a>;
}

/** Banner fijo del modo soporte: deja claro en qué negocio se actúa y permite volver al panel SuperAdmin. */
function SupportBanner({ tenantName, actorEmail, expiresAt }: { tenantName: string; actorEmail: string; expiresAt: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  // El contenido se desplaza según la altura real del banner (en celulares ocupa varias líneas).
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const apply = () => document.documentElement.style.setProperty('--support-h', `${el.offsetHeight}px`);
    apply();
    const watch = new ResizeObserver(apply);
    watch.observe(el);
    return () => { watch.disconnect(); document.documentElement.style.removeProperty('--support-h'); };
  }, []);
  const until = new Date(expiresAt).toLocaleTimeString('es-PE', { timeZone: 'America/Lima', hour: '2-digit', minute: '2-digit' });
  const exit = async () => {
    setBusy(true); setError('');
    try {
      await api('support/exit', { body: {} });
      await clearLocalBusinessData();
      location.href = '/super';
    } catch (e) {
      setBusy(false);
      setError(e instanceof OfflineError ? 'Sin conexión: no se puede salir de soporte ahora.' : 'No se pudo salir de soporte. Inténtalo de nuevo.');
    }
  };
  return (
    <div ref={box} className="support-banner no-print" role="status" aria-live="polite">
      <span><b>Modo Soporte</b> · estás en <b>{tenantName}</b> como {actorEmail} · termina a las {until}</span>
      {error && <span className="support-error">{error}</span>}
      <button type="button" className="btn" disabled={busy} onClick={() => void exit()}>{busy ? 'Saliendo…' : 'Salir de soporte'}</button>
    </div>
  );
}

function Frame({ children }: { children: ReactNode }) {
  const { user, branchId, setBranch, view, can, logout, authNeeded, syncError } = useStore();
  const path = usePathname();
  const [open, setOpen] = useState(false);
  const items = NAV.filter((n) => (!n.show || n.show.some(can)) && (!n.feature || user.features[n.feature]) && (!n.module || user.features.modules[n.module]));
  const quick = items.slice(0, 4);
  // Notificación de vencimientos (vencidos + por vencer) de la sucursal activa; se calcula en el dispositivo, también sin conexión.
  const canAlerts = can('alerts.view');
  const expiryCount = useMemo(() => {
    if (!view || !canAlerts) return 0;
    const sw = alertSwitches(user.features, view.settings);
    if (!sw.expired && !sw.expiring) return 0;
    const a = computeAlerts({
      variants: buildItems(view).filter((i) => i.product.tracksExpiry).map((i) => ({ id: i.variant.id, label: i.label, sku: i.variant.sku, minStock: 0, tracksExpiry: true, active: i.variant.active && i.product.active, expiryDays: view.expiryAlerts?.[i.product.id] })),
      balances: view.balances, lots: view.lots, branchIds: [branchId], switches: { ...sw, lowStock: false },
    });
    return a.expired.length + a.expiring.length;
  }, [view, canAlerts, branchId, user.features]);
  const link = (n: NavItem) => (
    <a key={n.href} href={n.href} aria-current={path === n.href ? 'page' : undefined}>
      <span aria-hidden>{n.icon}</span>{n.label}
      {n.href === '/app/avisos' && !!view?.openNotices && <em className="count">{view.openNotices}</em>}
      {n.href === '/app' && expiryCount > 0 && <em className="count" title="Productos vencidos o por vencer" aria-label={`${expiryCount} productos vencidos o por vencer`}>{expiryCount}</em>}
    </a>
  );
  return (
    <>
    {user.support && <SupportBanner tenantName={user.tenantName} actorEmail={user.support.actorEmail} expiresAt={user.support.expiresAt} />}
    <div className={`shell ${user.support ? 'has-support' : ''}`}>
      <aside className={`side no-print ${open ? 'open' : ''}`}>
        <div className="brand"><b>{user.tenantName}</b><small>{user.support ? `Soporte · ${user.support.actorEmail}` : `${user.name} · ${ROLE_LABELS[user.role]}`}</small></div>
        <nav>{items.map(link)}</nav>
        {!user.support && <button className="btn ghost" onClick={() => void logout()}>Cerrar sesión</button>}
      </aside>
      {open && <button className="scrim no-print" aria-label="Cerrar menú" onClick={() => setOpen(false)} />}
      <div className="main">
        <header className="top no-print">
          <button className="btn ghost menu" onClick={() => setOpen(true)} aria-label="Menú">☰</button>
          <select value={branchId} onChange={(e) => setBranch(e.target.value)} aria-label="Sucursal activa">
            {user.branchIds.map((id) => <option key={id} value={id}>{view?.branches.find((b) => b.id === id)?.name ?? 'Sucursal'}</option>)}
          </select>
          <SyncBadge />
        </header>
        {authNeeded && <p className="msg error no-print">Tu sesión venció. <a href="/login">Ingresa de nuevo</a> para sincronizar; tus operaciones pendientes se conservan.</p>}
        {syncError && !authNeeded && <p className="msg error no-print">{syncError}</p>}
        <main className="content">
          {!view ? <p className="empty">Descargando datos de la sucursal… La primera vez se necesita conexión.</p>
            : pageEnabled(path, user.features) ? children : <p className="msg info">{MODULE_DISABLED_MESSAGE}</p>}
        </main>
      </div>
      <nav className="bottom no-print">{quick.map(link)}<button onClick={() => setOpen(true)}><span aria-hidden>☰</span>Más</button></nav>
    </div>
    </>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  useEffect(() => {
    if (process.env.NODE_ENV === 'production' && 'serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js');
  }, []);
  return <StoreProvider><Frame>{children}</Frame></StoreProvider>;
}
