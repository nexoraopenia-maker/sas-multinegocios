'use client';
import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '@/client/api';
import { useStore } from '@/client/store';
import { Field, Modal, Notice, Page, useAction } from '@/client/ui/kit';
import { expiryOf, ItemTitle, ProductPicker, StockTag, stockOf, useItems, type Item } from '@/client/ui/products';
import { Receipt, type ReceiptData } from '@/client/ui/Receipt';
import { offersOptionalExpiry, soldByWeight } from '@/shared/attributes';
import { expiryNotice } from '@/shared/catalog-display';
import { applyLookupAnswer, buyerPayload, EMPTY_STATE, isLookupDocument, lookupEnabled, pickBuyer, typeDocument, type BuyerForm, type BuyerState, type RucAnswer } from '@/shared/buyer';
import type { SaleFiscal } from '@/shared/receipt';
import { FISCAL_DOCS, fiscalStatus, NO_FISCAL, type FiscalDoc } from '@/shared/fiscal';
import { invoiceProblem, isValidRuc } from '@/shared/fiscal-docs';
import { money, round2, round3, saleTotals } from '@/shared/money';
import { PAYMENT_LABELS, type PaymentMethodT } from '@/shared/operations';
import { creditAvailable, INSTALLMENT_DAYS, installmentAmount, MAX_INSTALLMENTS, overdueSummary } from '@/shared/credit';
import { missingForWholesale, priceFor, wholesaleApplies, type PriceTier } from '@/shared/pricing';
import { alertSwitches, expiryDaysFor } from '@/shared/snapshot';
import { addDays, allocateFefo, todayISO } from '@/shared/stock';

interface Line { variantId: string; quantity: string; price: string; discount: string; lotId: string; /** El precio lo fijó una persona con permiso; no se recalcula por mayor/menor. */ manual?: boolean }
interface Pay { method: PaymentMethodT; amount: string; reference: string }
const n = (v: string) => Number(v.replace(',', '.')) || 0;

export default function Pos() {
  const { view, branchId, device, user, can, submit, nextNumber, online } = useStore();
  const { byId } = useItems();
  const s = view!;
  /** Sin el módulo de caja, vender no exige una caja abierta. */
  const cashRequired = user.features.modules.cash;
  // Boleta y factura electrónicas dependen de la función (SuperAdmin) y de un certificado digital vigente.
  const [fiscalDoc, setFiscalDoc] = useState<FiscalDoc | ''>('');
  const fiscal = fiscalStatus({ ...(s.fiscal ?? NO_FISCAL), enabled: user.features.sunat });
  const m = user.features.modules;
  const [tier, setTier] = useState<PriceTier>('RETAIL');
  const [onCredit, setOnCredit] = useState(false);
  const [dueDate, setDueDate] = useState('');
  const [installments, setInstallments] = useState(1);
  const [cart, setCart] = useState<Line[]>([]);
  const [paying, setPaying] = useState(false);
  const [payments, setPayments] = useState<Pay[]>([]);
  const [buyer, setBuyer] = useState<BuyerState>(EMPTY_STATE);
  const customer = buyer.form;
  const setCustomer = (form: BuyerForm) => setBuyer((old) => ({ ...old, form }));
  /** Respuesta de la consulta de RUC; solo vale mientras coincida con lo escrito. */
  const [ruc, setRuc] = useState<(RucAnswer & { address: string; status: string; message: string; hint?: string }) | null>(null);
  const [receipt, setReceipt] = useState<ReceiptData | null>(null);
  const { busy, message, setMessage, run } = useAction();

  /** Precio vigente de la línea: menor o por mayor según el modo y la cantidad (salvo precio fijado a mano). */
  const unit = (l: Line) => {
    const v = byId.get(l.variantId)?.variant;
    if (l.manual || !v || !m.wholesale) return n(l.price);
    return priceFor(v, n(l.quantity), tier);
  };
  const totals = saleTotals(cart.map((l) => ({ quantity: n(l.quantity), unitPrice: unit(l), discount: n(l.discount) })));
  const paid = round2(payments.reduce((sum, p) => sum + n(p.amount), 0));
  const cashPaid = round2(payments.filter((p) => p.method === 'CASH').reduce((sum, p) => sum + n(p.amount), 0));
  const change = onCredit ? 0 : round2(Math.max(0, paid - totals.total));
  const missing = onCredit ? round2(Math.max(0, paid - totals.total)) : round2(totals.total - paid);
  /** Resumen del cliente elegido para vender al crédito: deuda, cupo disponible y mora. */
  const pickedCustomer = s.customers.find((c) => c.id === customer.id);
  const creditInfo = (() => {
    if (!onCredit || !pickedCustomer) return null;
    const mine = (s.receivables ?? []).filter((r) => r.customerId === pickedCustomer.id);
    const owed = round2(mine.reduce((sum, r) => sum + r.balance, 0));
    const late = mine.reduce((acc, r) => { const o = overdueSummary(r.schedule); return { count: acc.count + o.count, amount: round2(acc.amount + o.amount) }; }, { count: 0, amount: 0 });
    return { owed, late, limit: pickedCustomer.creditLimit ?? null, available: creditAvailable(pickedCustomer.creditLimit, owed) };
  })();
  // Avisos de vencimiento de lo que se está vendiendo (solo si las alertas de vencimiento están activas).
  const sw = alertSwitches(user.features, s.settings);
  const expiryOfLine = (l: Line) => {
    const item = byId.get(l.variantId);
    if (!item || !item.product.tracksExpiry || (!sw.expired && !sw.expiring)) return null;
    const date = l.lotId ? s.lots.find((x) => x.id === l.lotId)?.expiresAt ?? null : expiryOf(s, branchId, item);
    const notice = expiryNotice(date, todayISO(), expiryDaysFor(s, item.product.id));
    return notice && (notice.level === 'expired' ? sw.expired : sw.expiring) ? { ...notice, date } : null;
  };
  const expiryWarnings = cart.map(expiryOfLine).filter((x) => x !== null);
  const expiredInCart = expiryWarnings.filter((x) => x.level === 'expired').length;
  const creditBalance = onCredit ? round2(Math.max(0, totals.total - paid)) : 0;
  // Factura: se valida antes de cobrar. Boleta y comprobante interno no cambian.
  const invoice = fiscalDoc === 'FACTURA';
  const invoiceError = invoice
    ? invoiceProblem({ customer, lineTotals: totals.lines, creditDueDate: onCredit ? dueDate : null, today: todayISO() })
    : '';
  const typedDoc = customer.docNumber.trim();
  const docKind = typedDoc.length === 11 ? 'RUC' : 'DNI';
  const byHand = invoice ? 'la razón social' : 'el nombre';
  // RUC o DNI completo de alguien que no es un cliente de este dispositivo: se consulta al servidor (solo ayuda).
  const canLookup = lookupEnabled(user.features);
  const needsLookup = paying && canLookup && !buyer.record && isLookupDocument(typedDoc);
  const answer = needsLookup && ruc?.docNumber === typedDoc ? ruc : null;
  useEffect(() => {
    if (!needsLookup || !online) return;
    let stale = false;
    const timer = setTimeout(() => {
      api<RucAnswer & { address: string; status: string; message: string; hint?: string }>(`buyer/${typedDoc}`, { timeout: 10_000 })
        .then((r) => { if (!stale) { setRuc(r); setBuyer((old) => applyLookupAnswer(old, r)); } })
        .catch((e) => { if (!stale) setRuc({ source: 'none', docNumber: typedDoc, name: '', phone: '', email: '', address: '', status: '', message: e instanceof ApiError ? `${e.message} (escribe ${byHand}).` : `No se pudo consultar el documento: escribe ${byHand}.` }); });
    }, 250);
    return () => { stale = true; clearTimeout(timer); };
    // byHand solo cambia el texto del aviso.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsLookup, typedDoc, online]);
  const setDocument = (docNumber: string) => setBuyer((old) => typeDocument(old, docNumber, s.customers));
  const documentField = (
    <Field key="doc" label={invoice ? 'RUC *' : 'Documento (DNI o RUC)'}><input inputMode="numeric" maxLength={11} value={customer.docNumber} onChange={(e) => { setMessage(null); setDocument(e.target.value); }} /></Field>
  );
  const nameField = (
    <Field key="name" label={invoice ? 'Razón social *' : 'Nombre'}><input value={customer.name} onChange={(e) => { setMessage(null); setCustomer({ ...customer, name: e.target.value }); }} /></Field>
  );

  const add = (item: Item) => {
    setMessage(null);
    setCart((old) => {
      const i = old.findIndex((l) => l.variantId === item.variant.id && !l.lotId);
      if (i >= 0) return old.map((l, j) => (j === i ? { ...l, quantity: String(n(l.quantity) + 1) } : l));
      return [...old, { variantId: item.variant.id, quantity: '1', price: item.variant.price.toFixed(2), discount: '', lotId: '' }];
    });
  };
  const addBox = (i: number) => {
    const v = byId.get(cart[i].variantId)?.variant;
    const box = v?.wholesaleMinQty ?? 1;
    setCart((old) => old.map((l, j) => (j === i ? { ...l, quantity: String(n(l.quantity) + box) } : l)));
  };
  const edit = (i: number, patch: Partial<Line>) => setCart((old) => old.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  const lotsFor = useMemo(() => (variantId: string) => s.balances
    .filter((b) => b.branchId === branchId && b.variantId === variantId && b.lotId && b.quantity > 0)
    .map((b) => ({ ...s.lots.find((l) => l.id === b.lotId)!, quantity: b.quantity }))
    .filter((l) => l.id), [s, branchId]);

  const checkout = () => {
    if (cart.some((l) => n(l.quantity) <= 0)) return setMessage({ kind: 'error', text: 'Revisa las cantidades.' });
    const maxPct = s.settings.maxSellerDiscountPct;
    if (!can('pos.discount') && cart.some((l) => n(l.discount) > round2((n(l.quantity) * unit(l) * maxPct) / 100) + 0.01)) {
      return setMessage({ kind: 'error', text: `Tu descuento máximo es ${maxPct}% por producto.` });
    }
    if (cart.some((l) => n(l.discount) > round2(n(l.quantity) * unit(l)))) return setMessage({ kind: 'error', text: 'Un descuento supera el importe.' });
    setPayments([{ method: 'CASH', amount: totals.total.toFixed(2), reference: '' }]);
    setPaying(true);
  };

  const confirmSale = () => run(async () => {
    if (cashRequired && !s.cashSession) throw new Error('Abre la caja antes de vender.');
    const picked = s.customers.find((c) => c.id === customer.id);
    if (onCredit) {
      if (!picked && !customer.name.trim()) throw new Error('La venta al crédito requiere un cliente: ábrelo en «Cliente».');
      if (creditBalance < 0.01) throw new Error('El pago cubre el total: cambia a contado.');
      if (payments.some((x) => x.method === 'VOUCHER')) throw new Error('No se combina un vale con una venta al crédito.');
      // Aviso previo con los datos del dispositivo; el servidor es quien decide.
      const limit = picked?.creditLimit;
      if (creditInfo && creditInfo.late.count > 0 && s.settings.creditOverdueMode === 'BLOCK' && !can('credit.override')) {
        throw new Error(`${picked!.name} tiene ${creditInfo.late.count} cuota(s) vencida(s) por ${money(creditInfo.late.amount)}. Las ventas al crédito están bloqueadas: pide autorización a un supervisor.`);
      }
      if (picked && limit != null && !can('credit.override')) {
        const owed = round2((s.receivables ?? []).filter((r) => r.customerId === picked.id).reduce((sum, r) => sum + r.balance, 0));
        if (round2(owed + creditBalance) > limit + 0.001) throw new Error(`Supera el cupo de crédito de ${picked.name}: cupo ${money(limit)}, deuda ${money(owed)}. Pide autorización a un supervisor.`);
      }
    }
    if (missing > 0) throw new Error(onCredit ? 'La entrega a cuenta supera el total.' : `Falta cobrar ${money(missing)}.`);
    if (fiscalDoc && !fiscal.ready) throw new Error(`${fiscal.message} Elige comprobante interno.`);
    if (invoiceError) throw new Error(invoiceError);
    if (change > cashPaid) throw new Error('Solo el efectivo puede exceder el total (vuelto).');
    for (const p of payments.filter((x) => x.method === 'VOUCHER')) {
      if (!online) throw new Error('Los vales solo se pueden usar con conexión.');
      const v = await api<{ balance: number }>(`vouchers/${encodeURIComponent(p.reference)}`);
      if (v.balance < n(p.amount)) throw new Error(`El vale solo tiene ${money(v.balance)}.`);
    }
    // El vuelto se descuenta del efectivo: se registra lo que realmente queda en caja.
    let toReturn = change;
    const applied = payments.map((p) => {
      let amount = round2(n(p.amount));
      if (p.method === 'CASH' && toReturn > 0) { const t = Math.min(toReturn, amount); amount = round2(amount - t); toReturn = round2(toReturn - t); }
      return { method: p.method, amount, reference: p.reference.trim() };
    }).filter((p) => p.amount > 0);

    const number = await nextNumber();
    const items = cart.map((l) => ({ variantId: l.variantId, quantity: n(l.quantity), unitPrice: round2(unit(l)), discount: round2(n(l.discount)), lotId: l.lotId || null }));
    const buyerData = buyerPayload(buyer, () => crypto.randomUUID(), true);
    const saleId = crypto.randomUUID();
    const outcome = await submit('sale.create', {
      saleId, branchId, series: device!.series, number, cashSessionId: s.cashSession?.id ?? null,
      customer: buyerData.customer, customerId: buyerData.customerId, items, payments: applied, fiscalDoc: fiscalDoc || null,
      credit: onCredit ? { dueDate: dueDate || null, installments } : null,
    });
    const result = outcome.result as { fiscal?: string; fiscalReason?: string; fiscalDocument?: SaleFiscal | null; creditWarning?: string } | undefined;
    if (result?.creditWarning) setMessage({ kind: 'info', text: `Aviso: ${result.creditWarning}` });
    const fiscalNote = !fiscalDoc ? undefined
      : outcome.state === 'queued' ? 'El comprobante electrónico se validará al sincronizar; si no hay certificado vigente, quedará como comprobante interno.'
        : result?.fiscal === 'QUEUED' ? `${FISCAL_DOCS[fiscalDoc].label} registrada, pendiente de envío a SUNAT.`
          : `No se emitió el comprobante electrónico: ${result?.fiscalReason ?? 'revisa la configuración'}. Se registró como comprobante interno.`;
    const branch = s.branches.find((b) => b.id === branchId);
    setReceipt({
      // Sin conexión la venta aún no existe en el servidor: no se puede enviar por correo desde allí.
      id: outcome.state === 'queued' ? undefined : saleId,
      series: device!.series, number, occurredAt: new Date().toISOString(), user: user.name, branch: branch?.name ?? '', branchAddress: branch?.address, fiscal: result?.fiscalDocument,
      customer: buyerData.shown, subtotal: totals.subtotal, discount: totals.discount, total: totals.total, payments: applied, change,
      items: items.map((i, k) => ({ ...i, description: byId.get(i.variantId)!.label, brand: byId.get(i.variantId)!.product.brand, total: totals.lines[k] })), pending: outcome.state === 'queued', fiscalNote,
      credit: onCredit ? { balance: creditBalance, dueDate: dueDate || null } : undefined,
    });
    setCart([]); setPaying(false); setFiscalDoc(''); setOnCredit(false); setDueDate(''); setInstallments(1); setBuyer(EMPTY_STATE); setRuc(null);
  });

  if (!device) return <Page title="Vender"><p className="msg info">Conéctate una vez para asignar a este dispositivo su serie de comprobantes.</p></Page>;

  return (
    <Page title="Vender" actions={<span className="muted">Serie {device.series}</span>}>
      {cashRequired && !s.cashSession && (
        <div className="msg info row between">
          <span>La caja está cerrada. {can('cash.operate') ? 'Ábrela para vender.' : 'Pide que la abran para vender.'}</span>
          {can('cash.operate') && <a className="btn primary" href="/app/caja?abrir=1">💵 Abrir caja</a>}
        </div>
      )}
      <div className="pos">
        <section className="stack">
          {m.wholesale && (
            <div className="tabs" role="group" aria-label="Tipo de venta">
              <button type="button" className="btn" aria-pressed={tier === 'RETAIL'} onClick={() => setTier('RETAIL')}>Menor</button>
              <button type="button" className="btn" aria-pressed={tier === 'WHOLESALE'} onClick={() => setTier('WHOLESALE')}>Mayor / caja</button>
            </div>
          )}
          <ProductPicker onPick={add} autoFocus filters />
          {!cart.length && <p className="empty">Escanea o busca un producto para empezar.</p>}
          <ul className="cart">
            {cart.map((l, i) => {
              const item = byId.get(l.variantId);
              if (!item) return null;
              // En autopartes solo se eligen lotes de productos que controlan vencimiento.
              const lots = item.product.tracksExpiry || offersOptionalExpiry(user.businessType) ? lotsFor(l.variantId) : [];
              const suggested = lots.length ? allocateFefo(lots.map((x) => ({ lotId: x.id, expiresAt: x.expiresAt, quantity: x.quantity })), n(l.quantity)) : [];
              const stock = stockOf(s, branchId, l.variantId);
              // Venta por peso: se pide el peso en kilos, con pasos de 0,1 kg.
              const weight = soldByWeight(item.product.attributes);
              const step = weight ? 0.1 : 1;
              const warning = expiryOfLine(l);
              return (
                <li key={`${l.variantId}-${i}`} className="card">
                  <div className="row between"><span className="cart-head"><ItemTitle item={item} /><small>SKU {item.variant.sku}{can('prices.view') ? ` · ${money(unit(l))} ${weight ? 'por kg' : 'c/u'}` : ''}</small></span><button className="btn ghost" onClick={() => setCart(cart.filter((_, j) => j !== i))} aria-label={`Quitar ${item.label}`}>✕</button></div>
                  <div className="line-grid">
                    <Field label={weight ? 'Peso (kg)' : 'Cantidad'}>
                      <span className="stepper">
                        <button type="button" className="btn" aria-label="Menos" onClick={() => edit(i, { quantity: String(Math.max(step, round3(n(l.quantity) - step))) })}>−</button>
                        <input inputMode="decimal" value={l.quantity} onChange={(e) => edit(i, { quantity: e.target.value })} />
                        <button type="button" className="btn" aria-label="Más" onClick={() => edit(i, { quantity: String(round3(n(l.quantity) + step)) })}>+</button>
                      </span>
                    </Field>
                    <Field label={m.wholesale && wholesaleApplies(item.variant, n(l.quantity)) && tier === 'WHOLESALE' && !l.manual ? 'Precio (mayor)' : weight ? 'Precio por kg' : 'Precio'}><input inputMode="decimal" value={l.manual ? l.price : unit(l).toFixed(2)} readOnly={!can('prices.manage')} onChange={(e) => edit(i, { price: e.target.value, manual: true })} /></Field>
                    <Field label="Descuento S/"><input inputMode="decimal" value={l.discount} placeholder="0.00" onChange={(e) => edit(i, { discount: e.target.value })} /></Field>
                    <Field label="Importe"><output>{money(totals.lines[i])}</output></Field>
                  </div>
                  {m.wholesale && item.variant.wholesalePrice != null && (
                    <div className="row">
                      <button type="button" className="btn" onClick={() => addBox(i)}>+ Caja ({item.variant.wholesaleMinQty ?? 1})</button>
                      {tier === 'WHOLESALE' && missingForWholesale(item.variant, n(l.quantity)) > 0 && <small className="warn-text">Faltan {missingForWholesale(item.variant, n(l.quantity))} para el precio por mayor ({money(item.variant.wholesalePrice)})</small>}
                    </div>
                  )}
                  {lots.length > 0 && (
                    <Field label="Lote">
                      <select value={l.lotId} onChange={(e) => edit(i, { lotId: e.target.value })}>
                        <option value="">Automático (vence primero): {suggested.map((a) => lots.find((x) => x.id === a.lotId)?.code ?? 'sin lote').join(', ')}</option>
                        {lots.filter((x) => !x.id.startsWith('local:')).map((x) => <option key={x.id} value={x.id}>{x.code} · vence {x.expiresAt ?? '—'} · {x.quantity}</option>)}
                      </select>
                    </Field>
                  )}
                  {warning && <p className={`msg ${warning.level === 'expired' ? 'error' : 'info'}`} role="status">{warning.level === 'expired' ? '⚠ ' : ''}{warning.text}: {warning.level === 'expired' ? 'revisa este producto antes de venderlo' : 'conviene venderlo primero'}.</p>}
                  {n(l.quantity) > stock ? <small className="warn-text">Stock en esta sucursal: {stock}</small> : <StockTag stock={stock} min={item.variant.minStock} />}
                </li>
              );
            })}
          </ul>
        </section>
        <aside className="card checkout">
          <dl><div><dt>Subtotal</dt><dd>{money(totals.subtotal)}</dd></div><div><dt>Descuento</dt><dd>{money(totals.discount)}</dd></div><div className="total"><dt>Total</dt><dd>{money(totals.total)}</dd></div></dl>
          {expiryWarnings.length > 0 && <p className={`msg ${expiredInCart ? 'error' : 'info'}`} role="status">{expiredInCart ? `${expiredInCart} producto(s) vencido(s) en la venta` : `${expiryWarnings.length} producto(s) por vencer en la venta`}.</p>}
          <button className="btn primary big" disabled={!cart.length || (cashRequired && !s.cashSession)} onClick={checkout}>Cobrar</button>
          {!paying && <Notice message={message} />}
        </aside>
      </div>

      {paying && (
        <Modal title={`Cobrar ${money(totals.total)}`} onClose={() => setPaying(false)}>
          {payments.map((p, i) => {
            const set = (patch: Partial<Pay>) => setPayments(payments.map((x, j) => (j === i ? { ...x, ...patch } : x)));
            return (
              <div className="row nowrap end-align" key={i}>
                <Field label="Medio"><select value={p.method} onChange={(e) => set({ method: e.target.value as PaymentMethodT, reference: '' })}>{Object.entries(PAYMENT_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
                <Field label={p.method === 'CASH' ? 'Recibido' : 'Monto'}><input inputMode="decimal" value={p.amount} onChange={(e) => set({ amount: e.target.value })} /></Field>
                {p.method !== 'CASH' && <Field label={p.method === 'VOUCHER' ? 'Código de vale' : 'N.º operación'}><input value={p.reference} onChange={(e) => set({ reference: e.target.value })} /></Field>}
                {payments.length > 1 && <button type="button" className="btn ghost" aria-label="Quitar pago" onClick={() => setPayments(payments.filter((_, j) => j !== i))}>✕</button>}
              </div>
            );
          })}
          {m.credit && can('credit.sell') && (
            <div className="stack">
              <Field label="Condición de pago">
                <select value={onCredit ? 'CREDIT' : 'CASH'} onChange={(e) => {
                  const credit = e.target.value === 'CREDIT';
                  setOnCredit(credit);
                  setPayments(credit ? [{ method: 'CASH', amount: '0', reference: '' }] : [{ method: 'CASH', amount: totals.total.toFixed(2), reference: '' }]);
                  setDueDate(credit ? addDays(todayISO(), 15) : '');
                }}>
                  <option value="CASH">Contado (efectivo, Yape, Plin…)</option>
                  <option value="CREDIT">Crédito (cuenta por cobrar)</option>
                </select>
              </Field>
              {onCredit && (
                <>
                  <div className="grid2">
                    <Field label={installments > 1 ? 'Vence la 1.ª cuota' : 'Vence el'}><input type="date" min={todayISO()} value={dueDate} onChange={(e) => setDueDate(e.target.value)} /></Field>
                    <Field label="Cuotas" hint={installments > 1 ? `${installments} de ${money(installmentAmount(creditBalance, installments))}, cada ${INSTALLMENT_DAYS} días` : undefined}>
                      <select value={installments} onChange={(e) => setInstallments(Number(e.target.value))}>{Array.from({ length: MAX_INSTALLMENTS }, (_, i) => i + 1).map((k) => <option key={k} value={k}>{k === 1 ? '1 (pago único)' : k}</option>)}</select>
                    </Field>
                  </div>
                  <p className="msg info">Se cobra ahora solo lo que ingreses arriba como entrega a cuenta; el resto queda como deuda del cliente. El cliente es obligatorio.</p>
                </>
              )}
            </div>
          )}
          {user.features.sunat && (
            <div className="stack">
              <Field label="Comprobante">
                <select value={fiscalDoc} onChange={(e) => setFiscalDoc(e.target.value as FiscalDoc | '')}>
                  <option value="">Comprobante interno (nota de venta)</option>
                  {(Object.keys(FISCAL_DOCS) as FiscalDoc[]).map((k) => <option key={k} value={k} disabled={!fiscal.ready}>{FISCAL_DOCS[k].label}</option>)}
                </select>
              </Field>
              {!fiscal.ready && <p className="msg info">{fiscal.message} La venta se registrará como comprobante interno.</p>}
              {fiscal.ready && fiscal.daysLeft !== null && fiscal.daysLeft <= 30 && <p className="msg info">{fiscal.message}</p>}
            </div>
          )}
          <button type="button" className="btn" onClick={() => setPayments([...payments, { method: 'YAPE', amount: Math.max(0, missing).toFixed(2), reference: '' }])}>+ Pago mixto</button>
          <p className="big-text">{onCredit ? `Saldo a crédito ${money(creditBalance)}` : missing > 0 ? `Falta ${money(missing)}` : `Vuelto ${money(change)}`}</p>
          {onCredit && (
            <div className={`msg ${creditInfo && (creditInfo.late.count > 0 || (creditInfo.available !== null && creditInfo.available < creditBalance)) ? 'error' : 'info'}`} role="status">
              {creditInfo ? (
                <>
                  <b>{pickedCustomer!.name}</b> · deuda actual {money(creditInfo.owed)} · {creditInfo.limit === null ? 'sin cupo definido' : `cupo ${money(creditInfo.limit)}, disponible ${money(creditInfo.available ?? 0)}`}
                  {creditInfo.available !== null && creditInfo.available < creditBalance && <><br />Esta venta (saldo {money(creditBalance)}) supera el cupo disponible.</>}
                  {creditInfo.late.count > 0 && <><br />Tiene {creditInfo.late.count} cuota(s) vencida(s) por {money(creditInfo.late.amount)}. {s.settings.creditOverdueMode === 'BLOCK' ? 'Las nuevas ventas al crédito requieren autorización.' : 'Se registrará un aviso al supervisor.'}</>}
                </>
              ) : 'Elige un cliente en «Cliente» para ver su cupo y deuda (un cliente nuevo empieza sin deuda ni cupo).'}
            </div>
          )}
          <details open={invoice || onCredit || undefined}>
            <summary>{invoice ? 'Datos de la factura (obligatorio)' : onCredit ? 'Cliente (obligatorio)' : 'Cliente (opcional)'}</summary>
            <Field label="Cliente frecuente"><select value={customer.id} onChange={(e) => { setMessage(null); setBuyer((old) => pickBuyer(old, s.customers.find((c) => c.id === e.target.value))); }}><option value="">— Nuevo o sin cliente —</option>{buyer.record && !pickedCustomer && <option value={buyer.record.id}>{buyer.record.name} {buyer.record.docNumber}</option>}{s.customers.map((c) => <option key={c.id} value={c.id}>{c.name} {c.docNumber}</option>)}</select></Field>
            {/* Los datos del cliente elegido se muestran y se pueden corregir. */}
            <div className="grid2">
              {invoice ? [documentField, nameField] : [nameField, documentField]}
              <Field label="Celular"><input inputMode="tel" value={customer.phone} onChange={(e) => setCustomer({ ...customer, phone: e.target.value })} /></Field>
              <Field label="Correo"><input type="email" value={customer.email} onChange={(e) => setCustomer({ ...customer, email: e.target.value })} /></Field>
              <Field label={invoice ? 'Dirección fiscal' : 'Dirección'}><input maxLength={200} value={customer.address ?? ''} onChange={(e) => setCustomer({ ...customer, address: e.target.value })} /></Field>
            </div>
            {paying && !canLookup && !buyer.record && isLookupDocument(typedDoc) && <p className="muted" role="status">La consulta automática de {docKind} no está activada para tu cuenta: {byHand === 'la razón social' ? 'escribe la razón social' : 'escribe el nombre'}.</p>}
            {needsLookup && !answer && <p className="muted" role="status">{online ? `Consultando el ${docKind}…` : `Sin conexión: escribe ${byHand}.`}</p>}
            {answer?.source === 'none' && <p className="msg info" role="status">{answer.message}{answer.hint && <small>{answer.hint}</small>}</p>}
            {answer?.source === 'service' && answer.status && <p className="muted">{<span className={/ACTIVO/i.test(answer.status) && !/NO HABIDO/i.test(answer.status) ? '' : 'warn-text'}>SUNAT: {answer.status}</span>}</p>}
            {buyer.record && <p className="muted">Cliente registrado: si corriges sus datos aquí, se actualizan.</p>}
            {invoiceError && <p className="msg info" role="status">{invoiceError}</p>}
          </details>
          <Notice message={message} />
          <button className="btn primary big" disabled={busy || missing > 0} onClick={confirmSale}>{busy ? 'Registrando…' : 'Confirmar venta'}</button>
        </Modal>
      )}
      {receipt && (
        <Modal title="Venta registrada" onClose={() => setReceipt(null)}>
          {receipt.pending && <p className="msg info no-print">Guardada en este dispositivo. Se enviará cuando haya conexión.</p>}
          <Receipt data={receipt} settings={s.settings} logo={s.logo} phones={s.phones} branchId={branchId} />
          <button className="btn primary big no-print" onClick={() => setReceipt(null)}>Nueva venta</button>
        </Modal>
      )}
    </Page>
  );
}
