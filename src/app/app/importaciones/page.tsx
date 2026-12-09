'use client';
import { offersOptionalExpiry } from '@/shared/attributes';
import { useState } from 'react';
import { api } from '@/client/api';
import { useStore } from '@/client/store';
import { Empty, Field, Modal, Notice, Page, useAction, useLoad } from '@/client/ui/kit';
import { ProductPicker, useItems } from '@/client/ui/products';
import { money } from '@/shared/money';
import { allocateLandedCost, IMPORT_CURRENCIES, IMPORT_STATUS_LABELS, nextStatuses, totalExpenses, type ImportStatus } from '@/shared/imports';

interface OrderItem { id: string; variantId: string; quantity: number; unitFob: number; landedUnitCost: number | null }
interface Order {
  id: string; branchId: string; reference: string; supplierName: string; supplierCountry: string; supplierDoc: string; dua: string | null; status: ImportStatus;
  currency: string; exchangeRate: number; freight: number; insurance: number; duties: number; otherCosts: number; etaDate: string | null; notes: string; receivedAt: string | null; items: OrderItem[];
}
interface Draft {
  id?: string; supplierName: string; supplierCountry: string; supplierDoc: string; dua: string; currency: string; exchangeRate: string; freight: string; insurance: string; duties: string; otherCosts: string;
  etaDate: string; notes: string; items: { variantId: string; quantity: string; unitFob: string }[];
}
const n = (v: string) => Number(v.replace(',', '.')) || 0;
const blank = (): Draft => ({ supplierName: '', supplierCountry: '', supplierDoc: '', dua: '', currency: 'USD', exchangeRate: '3.75', freight: '', insurance: '', duties: '', otherCosts: '', etaDate: '', notes: '', items: [] });
const tone = (s: ImportStatus) => (s === 'RECEIVED' ? 'ok' : s === 'CANCELLED' ? 'danger' : s === 'NATIONALIZED' ? 'warn' : 'info');

export default function Imports() {
  const { branchId, online, sync } = useStore();
  const { data, error, reload } = useLoad(() => api<Order[]>('imports/orders'), []);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [receiving, setReceiving] = useState<Order | null>(null);
  const { busy, message, run } = useAction();
  const { byId } = useItems();

  const toDraft = (o: Order): Draft => ({
    id: o.id, supplierName: o.supplierName, supplierCountry: o.supplierCountry, supplierDoc: o.supplierDoc, dua: o.dua ?? '', currency: o.currency, exchangeRate: String(o.exchangeRate),
    freight: String(o.freight || ''), insurance: String(o.insurance || ''), duties: String(o.duties || ''), otherCosts: String(o.otherCosts || ''), etaDate: o.etaDate ?? '', notes: o.notes,
    items: o.items.map((i) => ({ variantId: i.variantId, quantity: String(i.quantity), unitFob: String(i.unitFob) })),
  });
  const preview = (d: { currency: string; exchangeRate: string; freight: string; insurance: string; duties: string; otherCosts: string; items: { variantId: string; quantity: string; unitFob: string }[] }) =>
    allocateLandedCost(d.items.map((i) => ({ variantId: i.variantId, quantity: n(i.quantity), unitFob: n(i.unitFob) })), d.currency === 'PEN' ? 1 : n(d.exchangeRate),
      { freight: n(d.freight), insurance: n(d.insurance), duties: n(d.duties), otherCosts: n(d.otherCosts) });

  return (
    <Page title="Importaciones / Aduanas" actions={<button className="btn primary" onClick={() => setDraft(blank())}>+ Orden de importación</button>}>
      <Notice message={message} />
      {error && <p className="msg info">{error}</p>}
      {!online && <p className="msg info">Las órdenes de importación requieren conexión.</p>}
      {data?.map((o) => {
        const lines = preview({ ...toDraft(o) });
        const fob = lines.reduce((s, l) => s + l.fobPen, 0);
        return (
          <details key={o.id} className="card" open={!['RECEIVED', 'CANCELLED'].includes(o.status)}>
            <summary><b>{o.reference}</b> · {o.supplierName}{o.supplierCountry && ` (${o.supplierCountry})`} <span className={`tag ${tone(o.status)}`}>{IMPORT_STATUS_LABELS[o.status]}</span>{o.dua && <span className="tag">DAM/DUA {o.dua}</span>}</summary>
            <p>FOB {money(fob)} · gastos {money(totalExpenses(o))} · puesto en almacén {money(lines.reduce((s, l) => s + l.landedTotal, 0))}{o.etaDate && ` · llegada ${o.etaDate}`}</p>
            <div className="table-wrap"><table>
              <thead><tr><th>Producto</th><th className="num">Cant.</th><th className="num">FOB {o.currency}</th><th className="num">Gastos prorrateados</th><th className="num">Costo unit. almacén</th></tr></thead>
              <tbody>{o.items.map((i, k) => (
                <tr key={i.id}><td>{byId.get(i.variantId)?.label ?? i.variantId}</td><td className="num">{i.quantity}</td><td className="num">{i.unitFob.toFixed(4)}</td><td className="num">{money(lines[k].expenseShare)}</td>
                  <td className="num"><b>{(i.landedUnitCost ?? lines[k].landedUnit).toFixed(2)}</b></td></tr>
              ))}</tbody>
            </table></div>
            <div className="row">
              {!['RECEIVED', 'CANCELLED'].includes(o.status) && <button className="btn" onClick={() => setDraft(toDraft(o))}>Editar</button>}
              {nextStatuses(o.status).filter((s) => s !== 'CANCELLED').map((s) => (
                <button key={s} className="btn primary" disabled={busy || !online} onClick={() => run(async () => { await api(`imports/orders/${o.id}/status`, { body: { status: s } }); reload(); return `Orden ${o.reference}: ${IMPORT_STATUS_LABELS[s]}`; })}>Marcar «{IMPORT_STATUS_LABELS[s]}»</button>
              ))}
              {o.status === 'NATIONALIZED' && <button className="btn primary" disabled={busy || !online} onClick={() => setReceiving(o)}>Recibir en almacén</button>}
              {nextStatuses(o.status).includes('CANCELLED') && <button className="btn ghost" disabled={busy || !online} onClick={() => run(async () => { await api(`imports/orders/${o.id}/status`, { body: { status: 'CANCELLED' } }); reload(); return 'Orden cancelada'; })}>Cancelar orden</button>}
            </div>
          </details>
        );
      })}
      {data && !data.length && <Empty>Aún no hay órdenes de importación.</Empty>}

      {draft && (
        <Modal title={draft.id ? 'Editar orden' : 'Nueva orden de importación'} onClose={() => setDraft(null)}>
          <div className="grid2">
            <Field label="Proveedor del exterior *"><input value={draft.supplierName} onChange={(e) => setDraft({ ...draft, supplierName: e.target.value })} /></Field>
            <Field label="País"><input value={draft.supplierCountry} onChange={(e) => setDraft({ ...draft, supplierCountry: e.target.value })} /></Field>
            <Field label="N.º de factura del proveedor"><input value={draft.supplierDoc} onChange={(e) => setDraft({ ...draft, supplierDoc: e.target.value })} /></Field>
            <Field label="N.º de DAM/DUA" hint="Obligatorio para marcar «Nacionalizado»"><input value={draft.dua} onChange={(e) => setDraft({ ...draft, dua: e.target.value })} /></Field>
            <Field label="Moneda del FOB"><select value={draft.currency} onChange={(e) => setDraft({ ...draft, currency: e.target.value })}>{IMPORT_CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></Field>
            {draft.currency !== 'PEN' && <Field label="Tipo de cambio a soles"><input inputMode="decimal" value={draft.exchangeRate} onChange={(e) => setDraft({ ...draft, exchangeRate: e.target.value })} /></Field>}
            <Field label="Llegada estimada"><input type="date" value={draft.etaDate} onChange={(e) => setDraft({ ...draft, etaDate: e.target.value })} /></Field>
          </div>
          <h3>Gastos en soles (se prorratean por valor FOB)</h3>
          <div className="grid2">
            <Field label="Flete"><input inputMode="decimal" value={draft.freight} onChange={(e) => setDraft({ ...draft, freight: e.target.value })} /></Field>
            <Field label="Seguro"><input inputMode="decimal" value={draft.insurance} onChange={(e) => setDraft({ ...draft, insurance: e.target.value })} /></Field>
            <Field label="Derechos de aduana y tributos"><input inputMode="decimal" value={draft.duties} onChange={(e) => setDraft({ ...draft, duties: e.target.value })} /></Field>
            <Field label="Otros (agente, almacenaje, transporte)"><input inputMode="decimal" value={draft.otherCosts} onChange={(e) => setDraft({ ...draft, otherCosts: e.target.value })} /></Field>
          </div>
          <ProductPicker onlyActive={false} onPick={(i) => setDraft((d) => d && (d.items.some((x) => x.variantId === i.variant.id) ? d : { ...d, items: [...d.items, { variantId: i.variant.id, quantity: '1', unitFob: '' }] }))} />
          {draft.items.length > 0 && (() => {
            const lines = preview(draft);
            return (
              <div className="table-wrap"><table>
                <thead><tr><th>Producto</th><th className="num">Cant.</th><th className="num">FOB unit.</th><th className="num">Gastos</th><th className="num">Costo unit. almacén</th><th /></tr></thead>
                <tbody>{draft.items.map((it, k) => (
                  <tr key={it.variantId}>
                    <td>{byId.get(it.variantId)?.label}</td>
                    <td className="num"><input className="qty" inputMode="decimal" aria-label="Cantidad" value={it.quantity} onChange={(e) => setDraft({ ...draft, items: draft.items.map((x, j) => (j === k ? { ...x, quantity: e.target.value } : x)) })} /></td>
                    <td className="num"><input className="qty" inputMode="decimal" aria-label="FOB unitario" value={it.unitFob} onChange={(e) => setDraft({ ...draft, items: draft.items.map((x, j) => (j === k ? { ...x, unitFob: e.target.value } : x)) })} /></td>
                    <td className="num">{money(lines[k].expenseShare)}</td><td className="num"><b>{lines[k].landedUnit.toFixed(2)}</b></td>
                    <td><button className="btn ghost" aria-label="Quitar" onClick={() => setDraft({ ...draft, items: draft.items.filter((_, j) => j !== k) })}>✕</button></td>
                  </tr>
                ))}</tbody>
              </table></div>
            );
          })()}
          <Field label="Notas"><input value={draft.notes} onChange={(e) => setDraft({ ...draft, notes: e.target.value })} /></Field>
          <Notice message={message} />
          <button className="btn primary big" disabled={busy || !online} onClick={() => run(async () => {
            if (!draft.supplierName.trim()) throw new Error('Indica el proveedor.');
            if (!draft.items.length || draft.items.some((i) => n(i.quantity) <= 0 || n(i.unitFob) < 0 || i.unitFob === '')) throw new Error('Cada producto necesita cantidad y precio FOB.');
            await api('imports/orders', { body: {
              id: draft.id, branchId, supplierName: draft.supplierName, supplierCountry: draft.supplierCountry, supplierDoc: draft.supplierDoc, dua: draft.dua || null,
              currency: draft.currency, exchangeRate: draft.currency === 'PEN' ? 1 : n(draft.exchangeRate), freight: n(draft.freight), insurance: n(draft.insurance), duties: n(draft.duties), otherCosts: n(draft.otherCosts),
              etaDate: draft.etaDate || null, notes: draft.notes, items: draft.items.map((i) => ({ variantId: i.variantId, quantity: n(i.quantity), unitFob: n(i.unitFob) })),
            } });
            setDraft(null); reload(); return 'Orden guardada';
          })}>{busy ? 'Guardando…' : 'Guardar orden'}</button>
        </Modal>
      )}

      {receiving && <ReceiveModal order={receiving} onClose={() => setReceiving(null)} onDone={() => { setReceiving(null); reload(); void sync(); }} />}
    </Page>
  );
}

function ReceiveModal({ order, onClose, onDone }: { order: Order; onClose: () => void; onDone: () => void }) {
  const { view, branchId, submitOnline, user } = useStore();
  const { byId } = useItems();
  const [lots, setLots] = useState<Record<string, { lotCode: string; expiresAt: string }>>({});
  const { busy, message, run } = useAction();
  const s = view!;
  const lines = allocateLandedCost(order.items.map((i) => ({ variantId: i.variantId, quantity: i.quantity, unitFob: i.unitFob })), order.exchangeRate, order);
  return (
    <Modal title={`Recibir ${order.reference} en ${s.branches.find((b) => b.id === branchId)?.name}`} onClose={onClose}>
      <p className="muted">Se ingresa el stock con el costo puesto en almacén. Los productos que controlan vencimiento necesitan su fecha.</p>
      {order.items.map((i, k) => {
        const item = byId.get(i.variantId);
        return (
          <div key={i.id} className="card stack">
            <b>{item?.label}</b>
            <small>{i.quantity} unidades · costo unitario en almacén {lines[k].landedUnit.toFixed(2)}</small>
            <div className="grid2">
              {(item?.product.tracksExpiry || offersOptionalExpiry(user.businessType)) && <Field label={item?.product.tracksExpiry ? 'Vence *' : 'Vence (opcional)'}><input type="date" value={lots[i.variantId]?.expiresAt ?? ''} onChange={(e) => setLots({ ...lots, [i.variantId]: { lotCode: lots[i.variantId]?.lotCode ?? '', expiresAt: e.target.value } })} /></Field>}
              <Field label="Lote (opcional)"><input value={lots[i.variantId]?.lotCode ?? ''} onChange={(e) => setLots({ ...lots, [i.variantId]: { expiresAt: lots[i.variantId]?.expiresAt ?? '', lotCode: e.target.value } })} /></Field>
            </div>
          </div>
        );
      })}
      <Notice message={message} />
      <button className="btn primary big" disabled={busy} onClick={() => run(async () => {
        await submitOnline('import.receive', {
          orderId: order.id, branchId,
          lots: Object.entries(lots).filter(([, l]) => l.expiresAt || l.lotCode).map(([variantId, l]) => ({ variantId, lotCode: l.lotCode || null, expiresAt: l.expiresAt || null })),
        });
        onDone();
        return 'Importación recibida en almacén';
      })}>{busy ? 'Registrando…' : 'Ingresar al almacén'}</button>
    </Modal>
  );
}
