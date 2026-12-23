'use client';
import { useEffect, useMemo, useState } from 'react';
import { useStore } from '@/client/store';
import { Empty, Modal, Notice, Page, useQueryParam } from '@/client/ui/kit';
import { ProductForm } from '@/client/ui/ProductForm';
import { CatalogFilterBar, findItems, ItemTitle, matchItem, rankItems, RotationTag, stockOf, useCatalogFilter, useItems } from '@/client/ui/products';
import { ScanButton } from '@/client/ui/Scanner';
import { filterByCatalog } from '@/shared/catalog-filters';
import { availableFilters, filterVariants, isStockFilter, STOCK_FILTERS, type StockFilter } from '@/shared/inventory-filters';
import { money } from '@/shared/money';
import { alertSwitches, expiryDaysFor } from '@/shared/snapshot';
import { nextExpiry } from '@/shared/stock';

export default function Inventory() {
  const { view, branchId, can, user } = useStore();
  const { items } = useItems();
  const [query, setQuery] = useState('');
  const { filter: catalog, setFilter: setCatalog, index: expiryIndex } = useCatalogFilter(view, branchId);
  // Edición en una ventana: el inventario no se recarga ni se pierde la búsqueda.
  const [editing, setEditing] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const s = view!;
  const others = s.branches.filter((b) => b.id !== branchId);
  const [filter, setFilter] = useState<StockFilter>('all');
  const filterParam = useQueryParam('f');
  const switches = alertSwitches(user.features, s.settings);
  const filters = availableFilters(switches, can('alerts.view'));
  useEffect(() => { if (filterParam && isStockFilter(filterParam)) setFilter(filterParam); }, [filterParam]);
  const applied = filters.includes(filter) ? filter : 'all';
  const matching = useMemo(() => filterVariants(s, branchId, applied, alertSwitches(user.features, s.settings)), [s, branchId, applied, user.features]);
  // Un código o SKU exacto muestra solo ese producto; lo demás es búsqueda por palabras.
  const exact = matchItem(items, query);
  const found = exact.kind === 'barcode' || exact.kind === 'sku' ? [exact.item] : exact.kind === 'ambiguous' ? exact.items : rankItems(findItems(items, query), query);
  const scan = (code: string) => {
    setQuery(code);
    const m = matchItem(items, code);
    if (m.kind === 'none') return { ok: false, text: `No hay ningún producto con el código o SKU ${code}` };
    return { ok: true, text: m.kind === 'ambiguous' ? `${m.items.length} coincidencias` : `✓ ${m.item.label}` };
  };
  const rows = filterByCatalog(found, catalog, expiryIndex).filter((i) => !matching || matching.has(i.variant.id));

  return (
    <Page title="Inventario" actions={can('catalog.manage') && (<>
      <a className="btn primary" href="/app/producto">+ Producto</a>{user.features.modules.bulkImport && <a className="btn" href="/app/importar">Carga masiva</a>}<a className="btn" href="/app/categorias">Categorías</a>
    </>)}>
      {done && <Notice message={{ kind: 'ok', text: done }} />}
      <div className="row nowrap">
        <input type="search" className="grow" placeholder="Buscar por nombre, marca, SKU, código, presentación…" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Buscar" />
        <ScanButton onCode={scan} onSearch={setQuery} />
      </div>
      <CatalogFilterBar view={s} filter={catalog} onChange={setCatalog} showExpiry={(switches.expired || switches.expiring) && s.products.some((p) => p.tracksExpiry) ? { expired: switches.expired, expiring: switches.expiring } : false} />
      <div className="tabs" role="group" aria-label="Filtros rápidos">
        {filters.map((f) => <button key={f} type="button" className="btn" aria-pressed={applied === f} onClick={() => setFilter(f)}>{STOCK_FILTERS[f]}</button>)}
        <span className="muted">{rows.length} resultado(s)</span>
      </div>
      {others.length > 0 && <p className="muted">El stock de otras sucursales es solo de consulta.</p>}
      <div className="table-wrap"><table>
        <thead><tr><th>Producto</th><th>Códigos</th>{can('prices.view') && <th className="num">Precio</th>}<th className="num">Stock aquí</th>{others.map((b) => <th key={b.id} className="num">{b.name}</th>)}{can('product.edit') && <th />}</tr></thead>
        <tbody>{rows.slice(0, 300).map((i) => {
          const here = stockOf(s, branchId, i.variant.id);
          const exp = i.product.tracksExpiry ? nextExpiry(s.lots, s.balances, branchId, i.variant.id) : null;
          return (
            <tr key={i.variant.id} className={i.variant.active && i.product.active ? '' : 'dim'}>
              <td><ItemTitle item={i} /><small>{i.category}{!i.product.active || !i.variant.active ? ' · inactivo' : ''}</small>
                {exp && (exp.days < 0 ? <span className="tag danger">Vencido {exp.expiresAt}</span> : switches.expiring && exp.days <= expiryDaysFor(s, i.product.id) ? <span className="tag warn">Vence en {exp.days} d ({exp.expiresAt})</span> : <small>Vence {exp.expiresAt}</small>)}
                {switches.expiring && <RotationTag info={expiryIndex.get(i.variant.id)} />}</td>
              <td>{i.variant.sku}<small><a href={`/app/kardex?v=${i.variant.id}`}>{i.variant.barcode}</a></small></td>
              {can('prices.view') && <td className="num">{money(i.variant.price)}{i.variant.wholesalePrice != null && <small>Mayor {money(i.variant.wholesalePrice)} desde {i.variant.wholesaleMinQty ?? 1}</small>}</td>}
              <td className={`num ${i.variant.minStock > 0 && here <= i.variant.minStock ? 'warn-text' : ''}`}><b>{here}</b></td>
              {others.map((b) => <td key={b.id} className="num muted">{stockOf(s, b.id, i.variant.id)}</td>)}
              {can('product.edit') && <td><button type="button" className="btn" aria-label={`Editar ${i.label}`} onClick={() => { setDone(null); setEditing(i.product.id); }}>Editar</button></td>}
            </tr>
          );
        })}</tbody>
      </table>
        {!rows.length && <Empty>{items.length ? 'Ningún producto coincide con la búsqueda y el filtro.' : 'Aún no hay productos.'}</Empty>}
        {rows.length > 300 && <p className="muted">Mostrando 300 de {rows.length}. Afina la búsqueda.</p>}
      </div>
      {editing && can('product.edit') && (
        <Modal wide title="Editar producto" onClose={() => setEditing(null)}>
          <ProductForm id={editing} view={s}
            onSaved={() => { setEditing(null); setDone('Producto guardado.'); }}
            onDeleted={(name) => { setEditing(null); setDone(`Producto «${name}» eliminado.`); }} />
        </Modal>
      )}
    </Page>
  );
}
