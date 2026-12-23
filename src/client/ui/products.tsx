'use client';
import { useMemo, useRef, useState } from 'react';
import { brandText, codeTail, expiryNotice, fold, lookalikeIds, matchRank, stockLevel, traitValues } from '@/shared/catalog-display';
import { BRAND_NONE, brandOptions, buildExpiryIndex, EXPIRY_STATES, filterByCatalog, hasFilter, NO_FILTER, rotationHint, type CatalogFilter, type ExpiryInfo, type ExpiryState } from '@/shared/catalog-filters';
import { round3 } from '@/shared/money';
import { nextExpiry, todayISO } from '@/shared/stock';
import { cleanScan, looksLikeBarcode, matchCode } from '@/shared/scan';
import { alertSwitches, expiryDaysFor, variantLabel, type ProductDto, type Snapshot, type VariantDto } from '@/shared/snapshot';
import { useStore } from '../store';
import { ScanButton, type ScanFeedback } from './Scanner';

export interface Item { variant: VariantDto; product: ProductDto; label: string; search: string; /** Nombre de la categoría (también se busca por ella). */ category: string }

export function buildItems(view: Snapshot): Item[] {
  const products = new Map(view.products.map((p) => [p.id, p]));
  const categories = new Map(view.categories.map((c) => [c.id, c.name]));
  return view.variants.flatMap((variant) => {
    const product = products.get(variant.productId);
    if (!product) return [];
    const label = variantLabel(product, variant);
    const category = categories.get(product.categoryId) ?? '';
    return [{ variant, product, label, category, search: fold([label, product.brand, category, variant.sku, variant.barcode, ...Object.values(product.attributes ?? {})].join(' ')) }];
  });
}

export function useItems() {
  const { view } = useStore();
  const items = useMemo(() => (view ? buildItems(view) : []), [view]);
  const byId = useMemo(() => new Map(items.map((i) => [i.variant.id, i])), [items]);
  return { items, byId };
}

/** Marca visible (distingue artículos iguales) y datos propios del producto, p. ej. el vehículo compatible. */
export const brandOf = (item: Item) => brandText(item.product.brand);
export const detailOf = (item: Item) => traitValues(item.product.attributes).join(' · ');
/** Atributos de la variante (concentración, presentación, talla…), en el orden de la categoría. */
export const traitsOf = (item: Item) => traitValues(item.variant.attributes);

/** Nombre, marca y atributos de la variante: lo mínimo para distinguir un artículo de otro. */
export function ItemTitle({ item }: { item: Item }) {
  const brand = (item.product.brand ?? '').trim();
  return (
    <span className="item-title">
      <b>{item.product.name}</b>
      <span className={`tag brand-tag${brand ? '' : ' none'}`}>{brandOf(item)}</span>
      {traitsOf(item).map((t, k) => <span key={k} className="chip">{t}</span>)}
    </span>
  );
}

/** Aviso de vencimiento: «Vencido hace N d» o «Vence en N d»; nada si el lote está lejos de vencer. */
export function ExpiryTag({ expiresAt, daysAhead, show = { expired: true, soon: true } }: { expiresAt: string | null | undefined; daysAhead: number; show?: { expired: boolean; soon: boolean } }) {
  const notice = expiryNotice(expiresAt, todayISO(), daysAhead);
  return notice && (notice.level === 'expired' ? show.expired : show.soon) ? <span className={`tag expiry ${notice.level === 'expired' ? 'danger' : 'warn'}`}>{notice.text}</span> : null;
}

/** Sugerencia visual «Rotación sugerida» para lotes por vencer. No cambia precios ni aplica descuentos. */
export function RotationTag({ info }: { info?: ExpiryInfo }) {
  const hint = rotationHint(info);
  return hint ? <span className="tag warn rotation" title={hint.title}>{hint.text}</span> : null;
}

/** Filtros de catálogo listos para usar: índice de vencimientos (una vez por pantalla) y marcas del negocio. */
export function useCatalogFilter(view: Snapshot | null, branchId: string) {
  const [filter, setFilter] = useState<CatalogFilter>(NO_FILTER);
  const index = useMemo(() => (view ? buildExpiryIndex(view, branchId) : new Map<string, ExpiryInfo>()), [view, branchId]);
  return { filter, setFilter, index };
}

/** Marca, categoría y estado de vencimiento. El estado solo se ofrece si alguna alerta de vencimiento está activa. */
export function CatalogFilterBar({ view, filter, onChange, showExpiry, categories = true }: {
  view: Snapshot; filter: CatalogFilter; onChange: (f: CatalogFilter) => void; showExpiry: { expired: boolean; expiring: boolean } | false; categories?: boolean;
}) {
  const { brands, withoutBrand } = brandOptions(view.products);
  const states = (Object.keys(EXPIRY_STATES) as ExpiryState[]).filter((k) => (k === 'expired' ? showExpiry && showExpiry.expired : k === 'soon' ? showExpiry && showExpiry.expiring : !!showExpiry));
  return (
    <div className="row filter-bar" role="group" aria-label="Filtros del catálogo">
      <select value={filter.brand} onChange={(e) => onChange({ ...filter, brand: e.target.value })} aria-label="Marca">
        <option value="">Todas las marcas</option>
        {brands.map((b) => <option key={b.key} value={b.key}>{b.label} ({b.count})</option>)}
        {withoutBrand > 0 && <option value={BRAND_NONE}>Sin marca ({withoutBrand})</option>}
      </select>
      {categories && <select value={filter.category} onChange={(e) => onChange({ ...filter, category: e.target.value })} aria-label="Categoría filtro">
        <option value="">Todas las categorías</option>{view.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>}
      {showExpiry && states.length > 0 && <select value={filter.expiry} onChange={(e) => onChange({ ...filter, expiry: e.target.value as CatalogFilter['expiry'] })} aria-label="Estado de vencimiento">
        <option value="">Cualquier vencimiento</option>{states.map((k) => <option key={k} value={k}>{EXPIRY_STATES[k]}</option>)}
      </select>}
      {hasFilter(filter) && <button type="button" className="btn ghost" onClick={() => onChange(NO_FILTER)}>Quitar filtros</button>}
    </div>
  );
}

/** Lote que vence primero con existencias en la sucursal, solo para productos que controlan vencimiento. */
export const expiryOf = (view: Snapshot, branchId: string, item: Item) => (item.product.tracksExpiry ? nextExpiry(view.lots, view.balances, branchId, item.variant.id)?.expiresAt ?? null : null);

/** Existencias con color: sin stock, bajo el mínimo o normal. */
export function StockTag({ stock, min }: { stock: number; min: number }) {
  const level = stockLevel(stock, min);
  return <span className={`tag stock ${level === 'out' ? 'danger' : level === 'low' ? 'warn' : 'ok'}`}>{level === 'out' ? 'Sin stock' : level === 'low' ? `Bajo · ${stock}` : `Stock ${stock}`}</span>;
}

export const stockOf = (view: Snapshot, branchId: string, variantId: string) =>
  round3(view.balances.filter((b) => b.branchId === branchId && b.variantId === variantId).reduce((s, b) => s + b.quantity, 0));

export function findItems(items: Item[], query: string) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  return items.filter((i) => words.every((w) => i.search.includes(w)));
}

/** Coincidencias que empiezan con lo escrito (por nombre o marca) primero; el resto conserva su orden. */
export function rankItems(found: Item[], query: string) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  return found.map((i, k) => ({ i, k, r: matchRank(words, i.product.name, i.product.brand) })).sort((a, b) => a.r - b.r || a.k - b.k).map((x) => x.i);
}

/** Máximo de filas que muestra el buscador antes de pedir una búsqueda más precisa. */
export const MAX_RESULTS = 20;

/** Coincidencia por código de barras o SKU (sin distinguir espacios ni mayúsculas; UPC-A = EAN-13 con 0). */
export const matchItem = (items: Item[], code: string) => matchCode(items, code, (i) => i.variant);

export const findByCode = (items: Item[], code: string) => {
  const m = matchItem(items, code);
  return m.kind === 'barcode' || m.kind === 'sku' ? m.item : undefined;
};

/** Búsqueda manual, lector físico (escribe y pulsa Enter) o cámara. */
export function ProductPicker({ onPick, onlyActive = true, autoFocus = false, filters = false }: { onPick: (item: Item) => void; onlyActive?: boolean; autoFocus?: boolean; /** Ofrece filtros de marca, categoría y vencimiento. */ filters?: boolean }) {
  const { view, branchId, can, user } = useStore();
  const { items } = useItems();
  const sw = view ? alertSwitches(user.features, view.settings) : null;
  const [query, setQuery] = useState('');
  const [missing, setMissing] = useState('');
  const { filter, setFilter, index: expiryIndex } = useCatalogFilter(view, branchId);
  const [open, setOpen] = useState(false);
  const base = onlyActive ? items.filter((i) => i.variant.active && i.product.active) : items;
  // Los filtros acotan la búsqueda (también por código); sin texto, listan lo que cumple los filtros.
  const pool = filters ? filterByCatalog(base, filter, expiryIndex) : base;
  const all = query.trim() ? rankItems(findItems(pool, query), query) : filters && hasFilter(filter) ? pool : [];
  const results = all.slice(0, MAX_RESULTS);
  const similar = lookalikeIds(results.map((i) => ({ id: i.variant.id, name: i.product.name, brand: i.product.brand, traits: traitsOf(i) })));

  const input = useRef<HTMLInputElement>(null);
  const pick = (item: Item) => { onPick(item); setQuery(''); setMissing(''); };
  const byCode = (raw: string): ScanFeedback => {
    const code = cleanScan(raw);
    const match = matchItem(pool, code);
    if (match.kind === 'barcode' || match.kind === 'sku') { pick(match.item); return { ok: true, text: `✓ ${match.item.label} · ${brandOf(match.item)}` }; }
    if (match.kind === 'ambiguous') {
      setQuery(code); setMissing('');
      return { ok: false, text: `Hay ${match.items.length} productos con ${code}: elígelo en la búsqueda.` };
    }
    const inactive = onlyActive && findByCode(items, code);
    const text = inactive ? `${inactive.label} está inactivo.` : `No hay ningún producto con el código o SKU ${code}`;
    setMissing(text); setQuery('');
    return { ok: false, text };
  };
  const search = (code: string) => { setQuery(code); setMissing(''); setTimeout(() => input.current?.focus(), 0); };

  return (
    <div className="picker no-print">
      <div className="row nowrap">
        <input
          ref={input} type="search" className="grow" placeholder="Buscar o escanear producto…" value={query} autoFocus={autoFocus} aria-label="Buscar producto"
          onChange={(e) => { setQuery(e.target.value); setMissing(''); }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            if (!cleanScan(query)) return;
            const match = matchItem(pool, query);
            if (match.kind === 'barcode' || match.kind === 'sku') pick(match.item);
            // Un código de barras que no existe no debe seleccionar otro que solo lo contiene.
            else if (results.length === 1 && !looksLikeBarcode(query)) pick(results[0]);
            else if (!results.length || (match.kind === 'none' && looksLikeBarcode(query))) byCode(query);
          }}
        />
        <ScanButton onCode={byCode} onSearch={search} keepOpen />
        {filters && <button type="button" className="btn" aria-expanded={open} onClick={() => setOpen(!open)}>Filtros{hasFilter(filter) ? ' ●' : ''}</button>}
      </div>
      {filters && open && view && <CatalogFilterBar view={view} filter={filter} onChange={setFilter} showExpiry={sw && (sw.expired || sw.expiring) && view.products.some((p) => p.tracksExpiry) ? { expired: sw.expired, expiring: sw.expiring } : false} />}
      {missing && <p className="msg error">{missing}</p>}
      {results.length > 0 && view && (
        <>
          <ul className="results">
            {results.map((i) => {
              const stock = stockOf(view, branchId, i.variant.id);
              return (
                <li key={i.variant.id}>
                  <button type="button" onClick={() => pick(i)}>
                    <span className="res-main">
                      <ItemTitle item={i} />
                      <ExpiryTag expiresAt={expiryOf(view, branchId, i)} daysAhead={expiryDaysFor(view, i.product.id)} show={{ expired: !!sw?.expired, soon: !!sw?.expiring }} />
                      {sw?.expiring && <RotationTag info={expiryIndex.get(i.variant.id)} />}
                      <small>SKU {i.variant.sku}{i.category ? ` · ${i.category}` : ''}{similar.has(i.variant.id) ? ` · Cód. ${codeTail(i.variant.barcode)}` : ''}</small>
                      {detailOf(i) && <small>{detailOf(i)}</small>}
                    </span>
                    <span className="end">{can('prices.view') && <b>S/ {i.variant.price.toFixed(2)}</b>}<StockTag stock={stock} min={i.variant.minStock} /></span>
                  </button>
                </li>
              );
            })}
          </ul>
          {all.length > results.length && <p className="muted">Mostrando {results.length} de {all.length}: escribe la marca o la presentación para afinar.</p>}
        </>
      )}
    </div>
  );
}
