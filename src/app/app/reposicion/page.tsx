'use client';
import { useState } from 'react';
import { useStore } from '@/client/store';
import { Empty, Field, Notice, Page, useAction } from '@/client/ui/kit';
import { ProductPicker, stockOf, useItems } from '@/client/ui/products';
import { round3 } from '@/shared/money';
import { RESTOCK_REASON_LABELS, suggestRestock } from '@/shared/restock-suggest';
import { expiryDaysFor } from '@/shared/snapshot';
import { todayISO } from '@/shared/stock';

const n = (v: string) => Number(v.replace(',', '.')) || 0;
const REASONS = ['Vencido', 'Dañado o roto', 'Perdido', 'Otro'];

/** Reposición rápida hacia el piso de venta y reporte de mermas, sin precios, costos ni caja. */
export default function Restock() {
  const { view, branchId, submit, can, user } = useStore();
  const { items, byId } = useItems();
  const s = view!;
  const others = s.branches.filter((b) => b.id !== branchId);
  const [from, setFrom] = useState('');
  const source = from || others[0]?.id || '';
  const [lines, setLines] = useState<Record<string, string>>({});
  const [waste, setWaste] = useState({ variantId: '', quantity: '1', reason: REASONS[0] });
  const request = useAction();
  const loss = useAction();
  const name = (id: string) => s.branches.find((b) => b.id === id)?.name ?? '';
  const canRequest = can('transfer.request') && user.features.multiBranch;
  // Sede única: checklist de reposición a góndola (almacén interno → piso de venta), sin segunda sucursal.
  const canChecklist = others.length === 0 && user.features.modules.restock && can('restock.log');
  const [done, setDone] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const checklist = useAction();
  const today = todayISO();
  const restockedToday = new Set((s.restocked ?? []).filter((r) => r.branchId === branchId && todayISO(new Date(r.at)) === today).map((r) => r.variantId));
  const canWaste = can('stock.adjust.request') && user.features.modules.adjustments;

  // Reposición sugerida: stock vendible (sin vencidos) contra el mínimo, con lo próximo a vencer y lo que hay en el origen.
  const needed = suggestRestock({
    variants: items.filter((i) => i.variant.active && i.product.active).map((i) => ({ id: i.variant.id, productId: i.product.id, minStock: i.variant.minStock, tracksExpiry: i.product.tracksExpiry })),
    balances: s.balances, lots: s.lots, branchId, sourceBranchId: source || undefined, daysFor: (productId) => expiryDaysFor(s, productId),
  }).flatMap((r) => { const item = byId.get(r.variantId); return item ? [{ ...item, ...r }] : []; });

  const reasonTags = (i: (typeof needed)[number]) => (
    <span className="row">{i.reasons.map((r) => <span key={r} className={`tag ${r === 'low' || r === 'projected' ? 'warn' : 'danger'}`}>{RESTOCK_REASON_LABELS[r]}</span>)}
      {i.expiring > 0 && <span className="tag warn" title="Lotes dentro de sus días de aviso de vencimiento">{i.expiring} por vencer</span>}</span>
  );
  const fill = () => setLines(Object.fromEntries(needed.filter((i) => i.suggest > 0).map((i) => [i.variant.id, String(i.suggest)])));

  return (
    <Page title="Reposición" actions={<a className="btn" href="/app/traslados">Ver traslados</a>}>
      {canRequest ? (
        others.length === 0 ? (
          <div className="msg info row between">
            <span>Para reponer desde una bodega, la bodega debe existir como sucursal.</span>
            {can('branches.manage') && <a className="btn primary" href="/app/config?tab=branches&nueva=1">+ Crear bodega</a>}
          </div>
        ) : (
          <section className="card stack">
            <h2>Reponer {name(branchId)}</h2>
            <Field label="Sacar de"><select value={source} onChange={(e) => { setFrom(e.target.value); setLines({}); }}>{others.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></Field>
            <div className="row between">
              <b>{needed.length} producto(s) por reponer</b>
              {needed.some((i) => i.suggest > 0) && <button className="btn" onClick={fill}>Pedir lo sugerido</button>}
            </div>
            {needed.slice(0, 40).map((i) => (
              <div key={i.variant.id} className="row between">
                <span className="grow">{i.label}<small>Aquí {i.here}{i.expired > 0 ? ` (${i.expired} vencido)` : ''} (mínimo {i.variant.minStock}) · en {name(source)}: {i.there}{i.there <= 0 ? ' · sin stock vendible' : ''}</small>{reasonTags(i)}</span>
                <input className="qty" inputMode="decimal" aria-label={`Cantidad de ${i.label}`} value={lines[i.variant.id] ?? ''} placeholder={String(i.suggest || 0)}
                  onChange={(e) => setLines({ ...lines, [i.variant.id]: e.target.value })} />
              </div>
            ))}
            {!needed.length && <Empty>Nada por reponer. Escanea un producto para pedirlo igual.</Empty>}
            <ProductPicker onPick={(i) => setLines({ ...lines, [i.variant.id]: lines[i.variant.id] ?? '1' })} />
            {Object.keys(lines).filter((id) => !needed.some((x) => x.variant.id === id)).map((id) => (
              <div key={id} className="row between"><span className="grow">{byId.get(id)?.label}<small>En {name(source)}: {stockOf(s, source, id)}</small></span>
                <input className="qty" inputMode="decimal" aria-label="Cantidad" value={lines[id]} onChange={(e) => setLines({ ...lines, [id]: e.target.value })} />
                <button className="btn ghost" aria-label="Quitar" onClick={() => { const next = { ...lines }; delete next[id]; setLines(next); }}>✕</button></div>
            ))}
            <Notice message={request.message} />
            <button className="btn primary big" disabled={request.busy || !Object.values(lines).some((q) => n(q) > 0)} onClick={() => request.run(async () => {
              const list = Object.entries(lines).filter(([, q]) => n(q) > 0).map(([variantId, q]) => ({ variantId, quantity: n(q) }));
              const r = await submit('transfer.request', { transferId: crypto.randomUUID(), fromBranchId: source, toBranchId: branchId, notes: 'Reposición de piso de venta', items: list });
              setLines({});
              return r.state === 'queued' ? 'Pedido guardado; se enviará con conexión.' : 'Pedido enviado. El supervisor lo aprueba y, cuando llegue, confirma la recepción en Traslados.';
            })}>Pedir reposición</button>
          </section>
        )
      ) : (
        <p className="msg info">{user.features.multiBranch ? 'Tu usuario no puede pedir reposición.' : 'La reposición entre bodega y tienda requiere la función multisucursal.'}</p>
      )}

      {others.length === 0 && canRequest && !canChecklist && <p className="msg info">Con una sola sucursal, la reposición a góndola se registra con el checklist; pide al proveedor que lo habilite.</p>}
      {canChecklist && (
        <section className="card stack">
          <h2>Checklist de reposición a góndola</h2>
          <p className="muted">Marca lo que repusiste desde el almacén al piso de venta. No cambia el stock (es la misma sucursal): queda registrado quién repuso y cuánto.</p>
          {needed.map((i) => {
            const already = restockedToday.has(i.variant.id);
            const qty = done[i.variant.id];
            return (
              <div key={i.variant.id} className="row between">
                <label className="check grow">
                  <input type="checkbox" disabled={already} checked={qty !== undefined} onChange={(e) => {
                    const next = { ...done };
                    if (e.target.checked) next[i.variant.id] = String(Math.max(1, round3(i.variant.minStock * 2 - i.usable))); else delete next[i.variant.id];
                    setDone(next);
                  }} />
                  <span>{i.label}<small>Aquí {i.here}{i.expired > 0 ? ` (${i.expired} vencido)` : ''} (mínimo {i.variant.minStock}){already ? ' · repuesto hoy ✓' : ''}</small>{reasonTags(i)}</span>
                </label>
                {qty !== undefined && <input className="qty" inputMode="decimal" aria-label={`Cantidad repuesta de ${i.label}`} value={qty} onChange={(e) => setDone({ ...done, [i.variant.id]: e.target.value })} />}
              </div>
            );
          })}
          {!needed.length && <Empty>Nada bajo el mínimo en el piso de venta.</Empty>}
          <ProductPicker onPick={(i) => setDone({ ...done, [i.variant.id]: done[i.variant.id] ?? '1' })} />
          {Object.keys(done).filter((id) => !needed.some((x) => x.variant.id === id)).map((id) => (
            <div key={id} className="row between"><span className="grow">{byId.get(id)?.label}</span>
              <input className="qty" inputMode="decimal" aria-label="Cantidad repuesta" value={done[id]} onChange={(e) => setDone({ ...done, [id]: e.target.value })} />
              <button className="btn ghost" aria-label="Quitar" onClick={() => { const next = { ...done }; delete next[id]; setDone(next); }}>✕</button></div>
          ))}
          <Field label="Nota (opcional)"><input value={note} onChange={(e) => setNote(e.target.value)} /></Field>
          <Notice message={checklist.message} />
          <button className="btn primary big" disabled={checklist.busy || !Object.values(done).some((q) => n(q) > 0)} onClick={() => checklist.run(async () => {
            const list = Object.entries(done).filter(([, q]) => n(q) > 0).map(([variantId, q]) => ({ variantId, quantity: n(q) }));
            const r = await submit('restock.log', { restockId: crypto.randomUUID(), branchId, note, items: list });
            setDone({}); setNote('');
            return r.state === 'queued' ? 'Reposición guardada; se registrará con conexión.' : `Reposición registrada (${list.length} producto(s))`;
          })}>Registrar reposición</button>
        </section>
      )}

      {canWaste && (
        <section className="card stack">
          <h2>Reportar merma</h2>
          <p className="muted">Queda pendiente hasta que un supervisor la apruebe; el stock no cambia antes.</p>
          <ProductPicker onPick={(i) => setWaste({ ...waste, variantId: i.variant.id })} />
          {waste.variantId && (
            <div className="row nowrap end-align">
              <span className="grow"><b>{byId.get(waste.variantId)?.label}</b><small>Stock aquí: {stockOf(s, branchId, waste.variantId)}</small></span>
              <input className="qty" inputMode="decimal" aria-label="Cantidad" value={waste.quantity} onChange={(e) => setWaste({ ...waste, quantity: e.target.value })} />
              <select aria-label="Motivo" value={waste.reason} onChange={(e) => setWaste({ ...waste, reason: e.target.value })}>{REASONS.map((r) => <option key={r}>{r}</option>)}</select>
            </div>
          )}
          <Notice message={loss.message} />
          <button className="btn" disabled={loss.busy || !waste.variantId} onClick={() => loss.run(async () => {
            const q = n(waste.quantity);
            if (q <= 0) throw new Error('Indica la cantidad.');
            const r = await submit('adjustment.request', { adjustmentId: crypto.randomUUID(), branchId, kind: 'WASTE', reason: waste.reason, items: [{ variantId: waste.variantId, delta: -q }] });
            setWaste({ variantId: '', quantity: '1', reason: REASONS[0] });
            return r.state === 'queued' ? 'Merma guardada; se enviará con conexión.' : 'Merma enviada al supervisor';
          })}>Enviar merma</button>
        </section>
      )}
    </Page>
  );
}
