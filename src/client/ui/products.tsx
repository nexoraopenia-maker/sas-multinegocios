'use client';
import { useMemo, useRef, useState } from 'react';
import { round3 } from '@/shared/money';
import { cleanScan, looksLikeBarcode, matchCode } from '@/shared/scan';
import { variantLabel, type ProductDto, type Snapshot, type VariantDto } from '@/shared/snapshot';
import { useStore } from '../store';
import { ScanButton, type ScanFeedback } from './Scanner';

export interface Item { variant: VariantDto; product: ProductDto; label: string; search: string }

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

export function buildItems(view: Snapshot): Item[] {
  const products = new Map(view.products.map((p) => [p.id, p]));
  return view.variants.flatMap((variant) => {
    const product = products.get(variant.productId);
    if (!product) return [];
    const label = variantLabel(product, variant);
    return [{ variant, product, label, search: fold([label, product.brand, variant.sku, variant.barcode, ...Object.values(product.attributes ?? {})].join(' ')) }];
  });
}

export function useItems() {
  const { view } = useStore();
  const items = useMemo(() => (view ? buildItems(view) : []), [view]);
  const byId = useMemo(() => new Map(items.map((i) => [i.variant.id, i])), [items]);
  return { items, byId };
}

/** Marca visible (distingue artículos iguales) y datos propios del producto, p. ej. el vehículo compatible. */
export const brandOf = (item: Item) => item.product.brand.trim() || 'Sin marca';
export const detailOf = (item: Item) => Object.values(item.product.attributes ?? {}).join(' · ');

export const stockOf = (view: Snapshot, branchId: string, variantId: string) =>
  round3(view.balances.filter((b) => b.branchId === branchId && b.variantId === variantId).reduce((s, b) => s + b.quantity, 0));

export function findItems(items: Item[], query: string) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  return items.filter((i) => words.every((w) => i.search.includes(w)));
}

/** Coincidencia por código de barras o SKU (sin distinguir espacios ni mayúsculas; UPC-A = EAN-13 con 0). */
export const matchItem = (items: Item[], code: string) => matchCode(items, code, (i) => i.variant);

export const findByCode = (items: Item[], code: string) => {
  const m = matchItem(items, code);
  return m.kind === 'barcode' || m.kind === 'sku' ? m.item : undefined;
};

/** Búsqueda manual, lector físico (escribe y pulsa Enter) o cámara. */
export function ProductPicker({ onPick, onlyActive = true, autoFocus = false }: { onPick: (item: Item) => void; onlyActive?: boolean; autoFocus?: boolean }) {
  const { view, branchId, can } = useStore();
  const { items } = useItems();
  const [query, setQuery] = useState('');
  const [missing, setMissing] = useState('');
  const pool = onlyActive ? items.filter((i) => i.variant.active && i.product.active) : items;
  const results = query.trim() ? findItems(pool, query).slice(0, 12) : [];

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
      </div>
      {missing && <p className="msg error">{missing}</p>}
      {results.length > 0 && view && (
        <ul className="results">
          {results.map((i) => (
            <li key={i.variant.id}>
              <button type="button" onClick={() => pick(i)}>
                <span>
                  <b>{i.label}</b>
                  <small><span className="tag brand-tag">{brandOf(i)}</span> SKU {i.variant.sku}</small>
                  {detailOf(i) && <small>{detailOf(i)}</small>}
                </span>
                <span className="end">{can('prices.view') && <b>S/ {i.variant.price.toFixed(2)}</b>}<small>Stock: {stockOf(view, branchId, i.variant.id)}</small></span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
