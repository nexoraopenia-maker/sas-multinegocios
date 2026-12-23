'use client';
import { useMemo, useState } from 'react';
import { useStore } from '@/client/store';
import { Dashboard } from '@/client/ui/Dashboard';
import { Empty, Page } from '@/client/ui/kit';
import { Onboarding } from '@/client/ui/Onboarding';
import { buildItems, ExpiryTag } from '@/client/ui/products';
import { computeAlerts } from '@/shared/alerts';
import { alertSwitches, expiryDaysFor } from '@/shared/snapshot';

type Tab = 'expired' | 'expiring' | 'lowStock';
const INVENTORY_FILTER: Record<Tab, string> = { expired: 'expired', expiring: 'expiring', lowStock: 'low' };

export default function Home() {
  const { view, user, branchId, can } = useStore();
  const [all, setAll] = useState(false);
  const [tab, setTab] = useState<Tab | null>(null);
  const s = view!;
  const switches = alertSwitches(user.features, s.settings);
  const m = user.features.modules;
  const canTransfer = user.features.multiBranch && can('transfer.request') && s.branches.length > 1;

  // Las alertas se calculan en el dispositivo, también sin conexión.
  const alerts = useMemo(() => computeAlerts({
    variants: buildItems(s).map((i) => ({ id: i.variant.id, label: i.label, sku: i.variant.sku, minStock: i.variant.minStock, tracksExpiry: i.product.tracksExpiry, active: i.variant.active && i.product.active, expiryDays: s.expiryAlerts?.[i.product.id] })),
    balances: s.balances, lots: s.lots, branchIds: all ? user.branchIds : [branchId], switches,
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [s, all, branchId, user.branchIds, switches.expired, switches.expiring, switches.lowStock, switches.daysAhead]);

  // Días de aviso de cada variante: los de su producto o, si no los fijó, los del negocio.
  const productOf = useMemo(() => new Map(s.variants.map((v) => [v.id, v.productId])), [s.variants]);
  const daysOf = (variantId: string) => expiryDaysFor(s, productOf.get(variantId) ?? '');
  const ownDays = Object.keys(s.expiryAlerts ?? {}).length > 0;

  const cards: { key: Tab; title: string; tone: string; enabled: boolean }[] = [
    { key: 'expired', title: 'Productos vencidos', tone: 'danger', enabled: switches.expired },
    { key: 'expiring', title: `Por vencer (${switches.daysAhead} días${ownDays ? ' o su aviso propio' : ''})`, tone: 'warn', enabled: switches.expiring },
    { key: 'lowStock', title: 'Bajo stock', tone: 'info', enabled: switches.lowStock },
  ];
  const visible = can('alerts.view') ? cards.filter((c) => c.enabled) : [];
  const branch = (id: string) => s.branches.find((b) => b.id === id)?.name ?? '';

  return (
    <Page title="Inicio" actions={user.branchIds.length > 1 && (
      <label className="check"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Todas mis sucursales</label>
    )}>
      <Onboarding />
      <div className="row">
        {can('pos.sell') && m.pos && <a className="btn primary big" href="/app/pos">🛒 Nueva venta</a>}
        {can('cash.operate') && m.cash && !s.cashSession && <a className="btn big" href="/app/caja?abrir=1">💵 Abrir caja</a>}
        {can('stock.in') && m.stockIn && <a className="btn big" href="/app/ingreso">📥 Ingresar mercadería</a>}
        {can('stock.in') && m.stockIn && m.purchaseScan && user.features.aiAgent && <a className="btn big" href="/app/ingreso?ia=1">🤖 Escanear comprobante</a>}
        {visible.some((c) => c.key === 'lowStock') && <a className="btn big" href="/app/inventario?f=low">📉 Reposición</a>}
        {can('reports.view') && m.reports && <a className="btn big" href="/app/reportes">📊 Reportes</a>}
        {!!s.openNotices && <a className="btn big" href="/app/avisos">🔔 {s.openNotices} avisos para revisar</a>}
      </div>
      <div className="cards">
        {visible.map((c) => (
          <button key={c.key} className={`stat ${alerts[c.key].length ? c.tone : ''}`} aria-pressed={tab === c.key} onClick={() => setTab(tab === c.key ? null : c.key)}>
            <strong>{alerts[c.key].length}</strong><span>{c.title}</span><small>Ver listado</small>
          </button>
        ))}
      </div>
      {!visible.length && <Empty>No hay alertas activadas para tu cuenta.</Empty>}
      {tab && (
        <>
          <div className="row"><a className="btn" href={`/app/inventario?f=${INVENTORY_FILTER[tab]}`}>Ver en inventario (sucursal activa)</a></div>
          <div className="table-wrap">
            {tab === 'lowStock' ? (
              <table><thead><tr><th>Producto</th><th>Sucursal</th><th className="num">Stock</th><th className="num">Mínimo</th><th>Reponer</th></tr></thead>
                <tbody>{alerts.lowStock.map((a) => <tr key={a.variantId + a.branchId}><td><a href={`/app/kardex?v=${a.variantId}`}>{a.label}</a><small>{a.sku}</small></td><td>{branch(a.branchId)}</td><td className="num">{a.quantity}</td><td className="num">{a.minStock}</td>
                  {/* Reponer actúa sobre la sucursal activa. */}
                  <td>{a.branchId !== branchId ? <small>Cambia de sucursal</small> : <span className="row">
                    {can('stock.in') && m.stockIn && <a className="btn" href={`/app/ingreso?v=${a.variantId}`}>Ingresar</a>}
                    {canTransfer && <a className="btn" href={`/app/traslados?v=${a.variantId}`}>Pedir traslado</a>}
                  </span>}</td></tr>)}</tbody>
              </table>
            ) : (
              <table><thead><tr><th>Producto</th><th>Lote</th><th>Vence</th><th>Sucursal</th><th className="num">Cantidad</th></tr></thead>
                <tbody>{alerts[tab].map((a) => <tr key={a.branchId + a.variantId + a.lotCode}><td><a href={`/app/kardex?v=${a.variantId}`}>{a.label}</a><small>{a.sku}</small></td><td>{a.lotCode}</td><td>{a.expiresAt} <ExpiryTag expiresAt={a.expiresAt} daysAhead={daysOf(a.variantId)} /></td><td>{branch(a.branchId)}</td><td className="num">{a.quantity}</td></tr>)}</tbody>
              </table>
            )}
            {!alerts[tab].length && <Empty>Sin productos en esta alerta.</Empty>}
          </div>
        </>
      )}
      {can('reports.view') && m.dashboard && <Dashboard allBranches={all} />}
    </Page>
  );
}
