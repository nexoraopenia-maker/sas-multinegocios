'use client';
import { useState } from 'react';
import { api } from '@/client/api';
import { useStore } from '@/client/store';
import { Field, Notice, useAction } from '@/client/ui/kit';
import { ScanButton } from '@/client/ui/Scanner';
import { attributeDefaults, defaultCategory, type AttributeDef } from '@/shared/attributes';
import { EXPIRY_DAY_PRESETS, fold } from '@/shared/catalog-display';
import { matchCode } from '@/shared/scan';
import { nextExpiry } from '@/shared/stock';
import type { Snapshot } from '@/shared/snapshot';

type Values = Record<string, string>;
interface VariantForm { id?: string; sku: string; barcode: string; attributes: Values; price: string; wholesalePrice: string; wholesaleMinQty: string; cost: string; minStock: string; active: boolean; initialStock: string; expiresAt: string; lotCode: string }
const empty = (): VariantForm => ({ sku: '', barcode: '', attributes: {}, price: '', wholesalePrice: '', wholesaleMinQty: '', cost: '', minStock: '0', active: true, initialStock: '', expiresAt: '', lotCode: '' });
const n = (v: string) => Number(v.replace(',', '.'));
const text = (a: Record<string, string | number>) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, String(v)]));

/** Lotes con existencias de una variante ya guardada (solo lectura): nuevos lotes se registran en Ingreso. */
function ExistingLots({ view, branchId, variantId }: { view: Snapshot; branchId: string; variantId: string }) {
  const rows = view.balances.filter((b) => b.branchId === branchId && b.variantId === variantId && b.lotId && b.quantity > 0)
    .map((b) => ({ lot: view.lots.find((l) => l.id === b.lotId), quantity: b.quantity })).filter((r) => r.lot);
  const next = nextExpiry(view.lots, view.balances, branchId, variantId);
  return (
    <div className="field">
      <span>Lotes en esta sucursal</span>
      <small>{rows.length
        ? `${rows.map((r) => `${r.lot!.code}${r.lot!.expiresAt ? ` (vence ${r.lot!.expiresAt})` : ''}: ${r.quantity}`).join(' · ')}${next ? ` · Próximo: ${next.expiresAt}` : ''}`
        : 'Sin lotes con existencias.'}</small>
      <small>Para agregar stock con otra fecha o lote usa Ingreso de mercadería.</small>
    </div>
  );
}

function AttributeInput({ def, value, onChange }: { def: AttributeDef; value: string; onChange: (v: string) => void }) {
  return (
    <Field label={`${def.label}${def.required ? ' *' : ''}`}>
      {def.type === 'select'
        ? <select value={value} required={def.required} onChange={(e) => onChange(e.target.value)}><option value="">—</option>{def.options.map((o) => <option key={o}>{o}</option>)}</select>
        : <input inputMode={def.type === 'number' ? 'decimal' : 'text'} required={def.required} value={value} onChange={(e) => onChange(e.target.value)} />}
    </Field>
  );
}

/**
 * Formulario de producto (nuevo o existente), en página o en modal. Editar y eliminar productos existentes es solo del
 * Administrador (`product.edit`); el servidor lo exige igual.
 */
export function ProductForm({ id, view, onSaved, onDeleted }: { id: string | null; view: Snapshot; onSaved: (id: string) => void; onDeleted?: (name: string) => void }) {
  const { branchId, can, online, sync, user } = useStore();
  const existing = view.products.find((p) => p.id === id);
  const [form, setForm] = useState(() => ({
    categoryId: existing?.categoryId ?? defaultCategory(view.categories, user.businessType)?.id ?? '', name: existing?.name ?? '', brand: existing?.brand ?? '', description: existing?.description ?? '',
    tracksExpiry: existing?.tracksExpiry ?? defaultCategory(view.categories, user.businessType)?.tracksExpiry ?? false, active: existing?.active ?? true,
    // '' = usa los días de aviso del negocio (Configuración); un número = aviso propio de este producto.
    expiryAlertDays: existing && view.expiryAlerts?.[existing.id] ? String(view.expiryAlerts[existing.id]) : '',
    // Producto nuevo: los atributos que la categoría trae con valor inicial (p. ej. «Venta: Por kg»).
    attributes: existing ? text(existing.attributes ?? {}) : attributeDefaults(defaultCategory(view.categories, user.businessType)?.attributes ?? [], false),
  }));
  const [variants, setVariants] = useState<VariantForm[]>(() => existing
    ? view.variants.filter((v) => v.productId === id).map((v) => ({ ...empty(), id: v.id, sku: v.sku, barcode: v.barcode, attributes: text(v.attributes), price: String(v.price), wholesalePrice: v.wholesalePrice == null ? '' : String(v.wholesalePrice), wholesaleMinQty: v.wholesaleMinQty == null ? '' : String(v.wholesaleMinQty), cost: v.cost === null ? '' : String(v.cost), minStock: String(v.minStock), active: v.active }))
    : [{ ...empty(), attributes: attributeDefaults(defaultCategory(view.categories, user.businessType)?.attributes ?? [], true) }]);
  const { busy, message, run } = useAction();
  const [confirming, setConfirming] = useState(false);
  const category = view.categories.find((c) => c.id === form.categoryId);
  const productDefs = category?.attributes.filter((a) => !a.perVariant) ?? [];
  const variantDefs = category?.attributes.filter((a) => a.perVariant) ?? [];
  // Marcas ya usadas: se sugieren al escribir para no repetirlas con otra grafía («Dior» / «dior»).
  const brands = [...new Map(view.products.map((p) => [fold(p.brand), p.brand.trim()] as const).filter(([k]) => k)).values()].sort((a, b) => a.localeCompare(b));
  // Aviso (no bloquea): ya hay un producto con el mismo nombre y marca; quizá solo falta añadirle una variante.
  const sameName = !id && form.name.trim() ? view.products.find((p) => fold(p.name) === fold(form.name) && fold(p.brand) === fold(form.brand)) : undefined;
  const patch = (i: number, p: Partial<VariantForm>) => setVariants((old) => old.map((v, j) => (j === i ? { ...v, ...p } : v)));
  const pick = (values: Values, defs: AttributeDef[]) => Object.fromEntries(defs.map((d) => [d.key, values[d.key] ?? '']).filter(([, v]) => v !== ''));

  // Al escanear el código de un producto se avisa si ya lo usa otra variante (el servidor también lo impide).
  const scanBarcode = (i: number, code: string) => {
    const others = view.variants.filter((x) => x.id !== variants[i].id);
    const used = matchCode(others, code, (x) => x);
    const clash = used.kind === 'ambiguous' ? used.items[0] : used.kind === 'none' ? null : used.item;
    if (clash || variants.some((x, j) => j !== i && x.barcode === code)) {
      const name = clash && view.products.find((p) => p.id === clash.productId)?.name;
      return { ok: false, text: `El código ${code} ya está en uso${name ? ` por ${name}` : ' en otra variante'}.` };
    }
    patch(i, { barcode: code });
    return { ok: true, text: `Código ${code}` };
  };

  const businessDays = view.settings.expiryDaysAhead;
  const ownDays = form.expiryAlertDays === '' ? null : Number(form.expiryAlertDays);
  const dayOptions = [...new Set<number>([...EXPIRY_DAY_PRESETS, ...(ownDays ? [ownDays] : [])])].sort((a, b) => a - b);

  const save = () => run(async () => {
    // Una fecha o lote solo se guardan junto con el stock inicial: se avisa en lugar de descartarlos en silencio.
    const orphan = form.tracksExpiry && variants.findIndex((v) => !v.id && n(v.initialStock || '0') <= 0 && (v.expiresAt || v.lotCode));
    if (orphan !== false && orphan >= 0) throw new Error(`Variante ${orphan + 1}: la fecha de vencimiento y el lote van con el stock inicial. Indica la cantidad, o déjalos vacíos y registra el ingreso después.`);
    const { expiryAlertDays: _days, ...product } = form;
    const r = await api<{ id: string }>('catalog/products', { body: {
      ...product, id: id ?? undefined,
      // Ausente = no se toca; null = usar el valor del negocio.
      ...(form.tracksExpiry || (id && view.expiryAlerts?.[id]) ? { expiryAlertDays: form.tracksExpiry ? ownDays : null } : {}), branchId, attributes: pick(form.attributes, productDefs),
      variants: variants.map((v) => ({
        id: v.id, sku: v.sku, barcode: v.barcode, attributes: pick(v.attributes, variantDefs), price: n(v.price),
        cost: v.cost === '' ? undefined : n(v.cost), minStock: n(v.minStock || '0'), active: v.active,
        // Solo con el módulo de precio por mayor; si está apagado no se envía nada.
        ...(user.features.modules.wholesale && can('prices.manage') ? { wholesalePrice: v.wholesalePrice === '' ? null : n(v.wholesalePrice), wholesaleMinQty: v.wholesalePrice === '' ? null : n(v.wholesaleMinQty || '1') } : {}),
        ...(!v.id && n(v.initialStock) > 0 ? { initialStock: n(v.initialStock), expiresAt: v.expiresAt || undefined, lotCode: v.lotCode || undefined } : {}),
      })),
    } });
    await sync();
    onSaved(r.id);
    return 'Producto guardado';
  });

  const remove = () => run(async () => {
    await api(`catalog/products/${id}/delete`, { body: {} });
    await sync();
    onDeleted?.(existing?.name ?? '');
    return 'Producto eliminado';
  });

  if (id && !can('product.edit')) return <p className="msg info">Solo el administrador del negocio puede editar o eliminar productos.</p>;

  return (
    <>
      {!online && <p className="msg info">Crear, editar o eliminar productos requiere conexión.</p>}
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <div className="card grid3 top">
          <Field label="Categoría"><select value={form.categoryId} onChange={(e) => {
            const c = view.categories.find((x) => x.id === e.target.value);
            // En un producto nuevo, los valores iniciales siguen a la categoría; en uno existente se conservan.
            if (!id) { setForm({ ...form, categoryId: e.target.value, tracksExpiry: c?.tracksExpiry ?? false, attributes: attributeDefaults(c?.attributes ?? [], false) }); setVariants((old) => old.map((v) => (v.id ? v : { ...v, attributes: attributeDefaults(c?.attributes ?? [], true) }))); return; }
            setForm({ ...form, categoryId: e.target.value, tracksExpiry: c?.tracksExpiry ?? false });
          }}>{view.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
          <Field label="Nombre *"><input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
          <Field label="Marca"><input list="product-brands" maxLength={80} value={form.brand} onChange={(e) => setForm({ ...form, brand: e.target.value })} /></Field>
          <datalist id="product-brands">{brands.map((b) => <option key={b} value={b} />)}</datalist>
          {productDefs.map((d) => <AttributeInput key={d.key} def={d} value={form.attributes[d.key] ?? ''} onChange={(v) => setForm({ ...form, attributes: { ...form.attributes, [d.key]: v } })} />)}
          <Field label="Descripción"><input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
          <label className="check"><input type="checkbox" checked={form.tracksExpiry} onChange={(e) => setForm({ ...form, tracksExpiry: e.target.checked })} /> Controla fecha de vencimiento</label>
          {form.tracksExpiry && (
            <Field label="Avisar antes de vencer" hint="Aparece en Inicio, Inventario y Vender">
              <select value={form.expiryAlertDays} onChange={(e) => setForm({ ...form, expiryAlertDays: e.target.value })}>
                <option value="">Como el negocio ({businessDays} días)</option>
                {dayOptions.map((d) => <option key={d} value={d}>{d} días antes</option>)}
              </select>
            </Field>
          )}
          <label className="check"><input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} /> Activo</label>
        </div>
        {sameName && <p className="msg info" role="status">Ya existe «{sameName.name}»{sameName.brand.trim() ? ` de ${sameName.brand.trim()}` : ''}. Si es otra presentación o concentración, edítalo y agrega una variante en lugar de crear un producto repetido.</p>}
        <h2>Variantes</h2>
        {variants.map((v, i) => (
          <div className="card stack" key={v.id ?? `n${i}`}>
            <div className="grid3 top">
              {variantDefs.map((d) => <AttributeInput key={d.key} def={d} value={v.attributes[d.key] ?? ''} onChange={(x) => patch(i, { attributes: { ...v.attributes, [d.key]: x } })} />)}
              <Field label="Precio de venta *"><input required inputMode="decimal" readOnly={!!v.id && !can('prices.manage')} value={v.price} onChange={(e) => patch(i, { price: e.target.value })} /></Field>
              {user.features.modules.wholesale && <>
                <Field label="Precio por mayor / caja" hint="Opcional, por unidad"><input inputMode="decimal" readOnly={!can('prices.manage')} value={v.wholesalePrice} onChange={(e) => patch(i, { wholesalePrice: e.target.value })} /></Field>
                <Field label="Cantidad mínima por mayor" hint="Ej. 12 = caja"><input inputMode="decimal" readOnly={!can('prices.manage')} value={v.wholesaleMinQty} placeholder="1" onChange={(e) => patch(i, { wholesaleMinQty: e.target.value })} /></Field>
              </>}
              <Field label="Costo"><input inputMode="decimal" value={v.cost} onChange={(e) => patch(i, { cost: e.target.value })} /></Field>
              <Field label="Stock mínimo"><input inputMode="decimal" value={v.minStock} onChange={(e) => patch(i, { minStock: e.target.value })} /></Field>
              <Field label="SKU" hint="Vacío: se genera"><input value={v.sku} onChange={(e) => patch(i, { sku: e.target.value })} /></Field>
              <Field label="Código de barras / QR" hint="Vacío: se genera"><span className="row nowrap"><input className="grow" value={v.barcode} onChange={(e) => patch(i, { barcode: e.target.value })} /><ScanButton label="" manualLabel="Código de barras" onCode={(code) => scanBarcode(i, code)} /></span></Field>
              {!v.id && can('stock.in') && <Field label="Stock inicial (sucursal actual)"><input inputMode="decimal" value={v.initialStock} onChange={(e) => patch(i, { initialStock: e.target.value })} /></Field>}
              {!v.id && form.tracksExpiry && can('stock.in') && <>
                <Field label={n(v.initialStock) > 0 ? 'Vence *' : 'Vence'} hint={n(v.initialStock) > 0 ? undefined : 'Obligatoria si indicas stock inicial'}><input type="date" required={n(v.initialStock) > 0} value={v.expiresAt} onChange={(e) => patch(i, { expiresAt: e.target.value })} /></Field>
                <Field label="Lote" hint="Opcional"><input value={v.lotCode} maxLength={60} onChange={(e) => patch(i, { lotCode: e.target.value })} /></Field>
              </>}
              {!!v.id && form.tracksExpiry && <ExistingLots view={view} branchId={branchId} variantId={v.id} />}
            </div>
            <div className="row between"><label className="check"><input type="checkbox" checked={v.active} onChange={(e) => patch(i, { active: e.target.checked })} /> Variante activa</label>
              {!v.id && variants.length > 1 && <button type="button" className="btn ghost" onClick={() => setVariants(variants.filter((_, j) => j !== i))}>Quitar</button>}</div>
          </div>
        ))}
        <div className="row">
          <button type="button" className="btn" onClick={() => setVariants([...variants, { ...empty(), attributes: attributeDefaults(variantDefs, true), price: variants.at(-1)?.price ?? '', cost: variants.at(-1)?.cost ?? '' }])}>+ Variante</button>
          <button className="btn primary" disabled={busy || !online}>Guardar producto</button>
        </div>
        <Notice message={message} />
      </form>
      {id && can('product.edit') && (
        <section className="card stack danger-zone">
          <h2>Eliminar producto</h2>
          <p className="muted">Solo se puede eliminar si nunca tuvo ventas, comprobantes, compras ni movimientos de stock. Si ya tiene historial, corrige su nombre o desactívalo.</p>
          {!confirming
            ? <button type="button" className="btn danger" disabled={busy || !online} onClick={() => setConfirming(true)}>Eliminar producto</button>
            : (
              <div className="msg error stack" role="alertdialog" aria-label="Confirmar eliminación">
                <span>¿Eliminar «{existing?.name}» y sus {variants.length} variante(s)? Esta acción no se puede deshacer.</span>
                <span className="row">
                  <button type="button" className="btn danger" disabled={busy} onClick={() => { setConfirming(false); void remove(); }}>Sí, eliminar</button>
                  <button type="button" className="btn" onClick={() => setConfirming(false)}>Cancelar</button>
                </span>
              </div>
            )}
        </section>
      )}
    </>
  );
}
