'use client';
import { useMemo, useState } from 'react';
import bwip from 'bwip-js/browser';
import { amountInWords } from '@/shared/amount-words';
import { receiptNumber } from '@/shared/codes';
import { formatDocNumber, IGV_RATE } from '@/shared/fiscal-docs';
import { money } from '@/shared/money';
import { PAYMENT_LABELS, type PaymentMethodT } from '@/shared/operations';
import { defaultFormat, pdfFileName, receiptBuyer, receiptHeader, receiptModel, receiptPhone, type PdfFormat, type ReceiptData } from '@/shared/receipt';
import type { SettingsDto } from '@/shared/snapshot';
import { PdfActions, pdfLogo } from './PdfActions';

export type { ReceiptData };

const date = (iso: string) => new Date(iso).toLocaleDateString('es-PE', { timeZone: 'America/Lima', day: '2-digit', month: '2-digit', year: 'numeric' });
const time = (iso: string) => new Date(iso).toLocaleTimeString('es-PE', { timeZone: 'America/Lima', hour: '2-digit', minute: '2-digit', hour12: false });

export function Receipt({ data, settings, logo, phones, branchId = '' }: { data: ReceiptData; settings: SettingsDto; logo?: string; phones?: Record<string, string>; branchId?: string }) {
  const [format, setFormat] = useState<PdfFormat>(() => defaultFormat(data.fiscal?.docType));
  const model = receiptModel(data.fiscal);
  const fiscal = model.electronic ? data.fiscal! : null;
  const number = fiscal ? formatDocNumber(fiscal.series, fiscal.number) : receiptNumber(data.series, data.number);
  const head = receiptHeader({ electronic: !!fiscal, businessName: settings.legalName, taxId: settings.taxId, issuer: fiscal?.issuer, branch: data.branch, branchAddress: data.branchAddress, phone: receiptPhone(phones, branchId) });
  const buyer = receiptBuyer(fiscal, data.customer);
  const qr = useMemo(() => {
    if (!model.qr) return '';
    try { return `data:image/svg+xml;utf8,${encodeURIComponent(bwip.toSVG({ bcid: 'qrcode', text: model.qr, scale: 2 }))}`; } catch { return ''; }
  }, [model.qr]);

  const share = encodeURIComponent([
    head.name, ...(head.legalName && head.legalName !== head.name ? [`Razón social: ${head.legalName}`] : []), ...(head.ruc ? [`RUC ${head.ruc}`] : []), `${model.title} ${number}`, `${date(data.occurredAt)} ${time(data.occurredAt)}`,
    ...data.items.map((i) => `${i.quantity} x ${i.description}: ${money(i.total)}`), `TOTAL: ${money(data.total)}`, ...model.conditions, settings.ticketFooter,
  ].filter(Boolean).join('\n'));
  const phone = data.customer?.phone.replace(/\D/g, '') ?? '';
  const offline = typeof navigator !== 'undefined' && !navigator.onLine;
  // CSS no admite alto automático de página: se estima según el contenido del ticket.
  const ticketHeight = 130 + (head.phone ? 5 : 0) + (head.fiscalAddress ? 8 : 0) + (head.legalName ? 5 : 0) + (head.commercialName ? 5 : 0) + (buyer.address ? 8 : 0) + (logo ? 22 : 0) + (qr ? 42 : 0) + (fiscal?.payment?.type === 'Crédito' ? fiscal.payment.installments.length * 5 : 0)
    + data.items.reduce((h, i) => h + 6 + Math.floor(i.description.length / 22) * 4 + (i.discount > 0 ? 4 : 0), 0) + data.payments.length * 5;
  const sharing = (href: string, label: string) => offline
    ? <button type="button" className="btn" disabled title="Requiere conexión">{label} (sin conexión)</button>
    : <a className="btn" href={href} target="_blank" rel="noreferrer">{label}</a>;

  // El generador de PDF (y su librería) solo se carga cuando hace falta; funciona sin conexión.
  const loadPdf = async () => {
    const { renderPdf, saleDocument } = await import('@/shared/receipt-pdf');
    const bytes = await renderPdf(saleDocument({ data, settings, phones, branchId }), format, await pdfLogo(logo));
    return new Blob([bytes as BlobPart], { type: 'application/pdf' });
  };
  const message = `Hola, te envío tu ${model.title.toLowerCase()} ${number} por ${money(data.total)}. ${head.name}`.trim();

  return (
    <div className="stack">
      <style>{format === 'ticket' ? `@page{size:80mm ${ticketHeight}mm;margin:3mm}` : '@page{size:A4;margin:15mm}'}</style>
      <div className="row no-print">
        <select value={format} onChange={(e) => setFormat(e.target.value as 'ticket' | 'a4')} aria-label="Formato"><option value="ticket">Ticket 80 mm</option><option value="a4">A4</option></select>
        <button type="button" className="btn primary" onClick={() => window.print()}>🖨️ Imprimir</button>
        {sharing(`https://wa.me/${phone.length === 9 ? `51${phone}` : phone}?text=${share}`, 'WhatsApp (solo texto)')}
        {sharing(`mailto:${data.customer?.email ?? ''}?subject=${encodeURIComponent(`${model.title} ${number}`)}&body=${share}`, 'Correo (solo texto)')}
      </div>
      <PdfActions name={pdfFileName(number)} load={loadPdf} loadKey={JSON.stringify([data, format, settings, phones, branchId, logo?.length])} message={message} phone={phone} email={data.customer?.email}
        mail={data.id ? { path: `sales/${data.id}/email`, format } : undefined} />
      {data.fiscalNote && <p className="no-print msg info">{data.fiscalNote}</p>}
      <article className={`receipt print-area ${format}`}>
        <header>
          {/* eslint-disable-next-line @next/next/no-img-element -- data URL guardada por el negocio; funciona sin conexión */}
          {logo && <img className="logo" src={logo} alt={`Logo de ${head.name || 'negocio'}`} />}
          {head.commercialName && <b className="brand-name">{head.commercialName}</b>}
          {head.legalName
            ? <div className={head.commercialName ? 'legal-name' : 'brand-name legal-name'}>Razón social: <b>{head.legalName}</b></div>
            : head.name && <b className="brand-name">{head.name}</b>}
          {head.ruc && <div>RUC: {head.ruc}</div>}
          {head.fiscalAddress && <div>Domicilio fiscal: {head.fiscalAddress}</div>}
          {head.branch && <div>Sucursal: {head.branch}</div>}
          {head.branchAddress && <div>{head.fiscalAddress ? 'Dirección del local' : 'Dirección'}: {head.branchAddress}</div>}
          {head.phone && <div className="phone">Tel.: {head.phone}</div>}
        </header>
        <div className="doc-title"><b>{model.title}</b><b>{number}</b></div>
        {data.status === 'VOIDED' && <p className="doc-flag">*** VENTA ANULADA ***</p>}
        <dl className="meta">
          <div><dt>Fecha</dt><dd>{date(data.occurredAt)} {time(data.occurredAt)}</dd></div>
          {data.user?.trim() && <div><dt>Cajero(a)</dt><dd>{data.user}</dd></div>}
          {fiscal && <div><dt>Venta</dt><dd>{receiptNumber(data.series, data.number)}</dd></div>}
          <div><dt>{buyer.nameLabel}</dt><dd>{buyer.name}</dd></div>
          {buyer.doc && <div><dt>{buyer.docLabel}</dt><dd>{buyer.doc}</dd></div>}
          {buyer.address && <div><dt>{fiscal?.docType === '01' ? 'Dirección fiscal' : 'Dirección'}</dt><dd>{buyer.address}</dd></div>}
          {fiscal?.payment && <div><dt>Forma de pago</dt><dd>{fiscal.payment.type}</dd></div>}
          {fiscal?.payment?.type === 'Crédito' && fiscal.payment.installments.map((c, n) => <div key={n}><dt>Cuota {n + 1}{c.dueDate ? ` · ${c.dueDate}` : ''}</dt><dd>{money(c.amount)}</dd></div>)}
        </dl>
        <table><thead><tr><th>Cant.</th><th>Descripción</th><th className="num">P. unit.</th><th className="num">Importe</th></tr></thead>
          <tbody>{data.items.map((i, n) => <tr key={n}><td>{i.quantity}</td><td>{i.description}{i.discount > 0 && <small>Desc. {money(i.discount)}</small>}</td><td className="num">{i.unitPrice.toFixed(2)}</td><td className="num">{i.total.toFixed(2)}</td></tr>)}</tbody>
        </table>
        <dl className="totals">
          <div><dt>Subtotal</dt><dd>{money(data.subtotal)}</dd></div>
          {data.discount > 0 && <div><dt>Descuento</dt><dd>-{money(data.discount)}</dd></div>}
          {fiscal && <div><dt>Op. gravada</dt><dd>{money(fiscal.taxable)}</dd></div>}
          {fiscal && <div><dt>IGV ({Math.round(IGV_RATE * 100)}%)</dt><dd>{money(fiscal.igv)}</dd></div>}
          <div className="total"><dt>TOTAL</dt><dd>{money(data.total)}</dd></div>
        </dl>
        <p className="in-words">{amountInWords(data.total, settings.currency)}</p>
        <dl>
          {data.payments.map((p, n) => <div key={n}><dt>{PAYMENT_LABELS[p.method]}</dt><dd>{money(p.amount)}</dd></div>)}
          {data.credit && <div className="total"><dt>A CRÉDITO · saldo{data.credit.dueDate ? ` (vence ${data.credit.dueDate})` : ''}</dt><dd>{money(data.credit.balance)}</dd></div>}
          {!!data.change && <div><dt>Vuelto</dt><dd>{money(data.change)}</dd></div>}
        </dl>
        <footer>
          {/* eslint-disable-next-line @next/next/no-img-element -- QR generado en el dispositivo */}
          {qr && <img className="qr" src={qr} alt="Código QR del comprobante electrónico" />}
          {fiscal?.hash && <div className="hash">Resumen: {fiscal.hash}</div>}
          {model.conditions.map((c) => <div key={c} className="condition">{c}</div>)}
          {settings.ticketFooter && <div>{settings.ticketFooter}</div>}
        </footer>
      </article>
    </div>
  );
}
