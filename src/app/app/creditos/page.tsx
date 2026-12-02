'use client';
import { useState } from 'react';
import { useStore } from '@/client/store';
import { Empty, Field, Modal, Notice, Page, useAction } from '@/client/ui/kit';
import { api } from '@/client/api';
import { allocateFifo, creditAvailable, INSTALLMENT_LABELS, installmentState, nextDueInstallment, overdueSummary, remaining } from '@/shared/credit';
import { money, round2 } from '@/shared/money';
import { PAYMENT_LABELS } from '@/shared/operations';
import type { ReceivableDto } from '@/shared/snapshot';
import { todayISO } from '@/shared/stock';

const METHODS = ['CASH', 'YAPE', 'PLIN', 'CARD', 'TRANSFER'] as const;
const n = (v: string) => Number(v.replace(',', '.')) || 0;

export default function Credits() {
  const { view, submit, can, online, sync } = useStore();
  const s = view!;
  const rows = s.receivables ?? [];
  const [paying, setPaying] = useState<ReceivableDto | null>(null);
  const [form, setForm] = useState({ method: 'CASH' as (typeof METHODS)[number], amount: '', reference: '' });
  const { busy, message, setMessage, run } = useAction();
  const today = todayISO();
  const total = round2(rows.reduce((sum, r) => sum + r.balance, 0));
  const overdue = rows.filter((r) => overdueSummary(r.schedule, today).count > 0);
  const [limit, setLimit] = useState({ customerId: '', amount: '' });
  const owedBy = (id: string) => round2(rows.filter((r) => r.customerId === id).reduce((sum, r) => sum + r.balance, 0));

  const open = (r: ReceivableDto) => { setPaying(r); setForm({ method: 'CASH', amount: r.balance.toFixed(2), reference: '' }); setMessage(null); };

  return (
    <Page title="Cuentas por cobrar">
      <div className="cards">
        <div className="card"><small>Por cobrar</small><b>{money(total)}</b></div>
        <div className="card"><small>Cuentas abiertas</small><b>{rows.length}</b></div>
        <div className="card"><small>Vencidas</small><b className={overdue.length ? 'warn-text' : ''}>{overdue.length}</b></div>
      </div>
      <Notice message={message} />
      {rows.map((r) => {
        const nx = nextDueInstallment(r.schedule);
        const late = overdueSummary(r.schedule, today).count > 0;
        return (
          <div key={r.id} className="card row between">
            <span className="grow"><b>{r.customerName || 'Cliente'}</b> <span className="tag">{r.receipt}</span>{late && <span className="tag danger">Vencida</span>}
              <small>Total {money(r.total)} · próxima: {nx ? `cuota ${nx.number} de ${r.schedule.length}, ${money(remaining(nx))}, vence ${nx.dueDate ?? 'sin fecha'}` : '—'}</small>
              <span className="row">{r.schedule.map((i) => { const st = installmentState(i, today); return <span key={i.number} className={`tag ${st === 'PAID' ? 'ok' : st === 'OVERDUE' ? 'danger' : st === 'PARTIAL' ? 'warn' : ''}`}>{i.number}: {INSTALLMENT_LABELS[st]}{st === 'PARTIAL' || st === 'OVERDUE' ? ` ${money(remaining(i))}` : ''}</span>; })}</span></span>
            <b>{money(r.balance)}</b>
            {can('credit.collect') && <button className="btn primary" onClick={() => open(r)}>Cobrar</button>}
          </div>
        );
      })}
      {!rows.length && <Empty>No hay cuentas por cobrar abiertas.</Empty>}
      {can('credit.override') && (
        <section className="card stack">
          <h2>Cupo de crédito por cliente</h2>
          <p className="muted">Sin cupo definido, el cliente no tiene tope. Con cupo 0 no se le vende al crédito. Superarlo solo lo autoriza un supervisor.</p>
          <div className="row nowrap end-align">
            <Field label="Cliente"><select value={limit.customerId} onChange={(e) => { const c = s.customers.find((x) => x.id === e.target.value); setLimit({ customerId: e.target.value, amount: c?.creditLimit == null ? '' : String(c.creditLimit) }); }}>
              <option value="">— Elige —</option>{s.customers.map((c) => <option key={c.id} value={c.id}>{c.name} {c.docNumber}</option>)}</select></Field>
            <Field label="Cupo S/ (vacío = sin tope)"><input inputMode="decimal" value={limit.amount} onChange={(e) => setLimit({ ...limit, amount: e.target.value })} /></Field>
            <button className="btn primary" disabled={busy || !limit.customerId || !online} title={online ? '' : 'Requiere conexión'} onClick={() => run(async () => {
              await api('customers/credit-limit', { body: { customerId: limit.customerId, creditLimit: limit.amount.trim() === '' ? null : round2(n(limit.amount)) } });
              await sync(); return 'Cupo guardado';
            })}>Guardar</button>
          </div>
          {limit.customerId && (() => { const c = s.customers.find((x) => x.id === limit.customerId); const left = creditAvailable(c?.creditLimit, owedBy(limit.customerId)); return <small>Deuda actual {money(owedBy(limit.customerId))}{left !== null && ` · disponible ${money(left)}`}</small>; })()}
        </section>
      )}
      {paying && (
        <Modal title={`Cobrar a ${paying.customerName || 'cliente'}`} onClose={() => setPaying(null)}>
          <p>Comprobante {paying.receipt} · saldo <b>{money(paying.balance)}</b></p>
          <Field label="Medio"><select value={form.method} onChange={(e) => setForm({ ...form, method: e.target.value as (typeof METHODS)[number] })}>{METHODS.map((m) => <option key={m} value={m}>{PAYMENT_LABELS[m]}</option>)}</select></Field>
          <Field label="Monto"><input inputMode="decimal" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></Field>
          {n(form.amount) > 0 && <p className="muted">Se aplica a las cuotas más antiguas primero: {allocateFifo(paying.schedule, round2(n(form.amount))).allocations.map((a) => `cuota ${a.number} (${money(a.amount)})`).join(', ') || '—'}</p>}
          {form.method !== 'CASH' && <Field label="N.º operación"><input value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} /></Field>}
          {form.method === 'CASH' && s.cashSession === null && <p className="msg info">Para recibir efectivo abre la caja primero.</p>}
          <Notice message={message} />
          <button className="btn primary big" disabled={busy} onClick={() => run(async () => {
            const amount = round2(n(form.amount));
            if (amount <= 0 || amount > paying.balance + 0.001) throw new Error(`Ingresa un monto entre 0.01 y ${money(paying.balance)}.`);
            const r = await submit('credit.pay', { paymentId: crypto.randomUUID(), saleId: paying.saleId, method: form.method, amount, reference: form.reference.trim(), cashSessionId: s.cashSession?.id ?? null });
            setPaying(null);
            return r.state === 'queued' ? 'Cobro guardado; se sincronizará al volver la conexión' : 'Cobro registrado';
          })}>{busy ? 'Registrando…' : 'Registrar cobro'}</button>
        </Modal>
      )}
    </Page>
  );
}
