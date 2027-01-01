/**
 * PDF de comprobantes (boleta, factura, nota de crédito e interno), en A4 o ticket de 80 mm. Un solo generador para el
 * dispositivo (funciona sin conexión) y el servidor. No consulta nada: recibe datos que ya pasaron por los permisos.
 * La condición tributaria, el emisor y el cliente salen de las mismas reglas que la pantalla (`receipt.ts`).
 */
import bwip from 'bwip-js/generic';
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFImage, type PDFPage } from 'pdf-lib';
import { amountInWords } from './amount-words';
import { receiptNumber } from './codes';
import { formatDocNumber, IGV_RATE } from './fiscal-docs';
import { money } from './money';
import { PAYMENT_LABELS } from './operations';
import { receiptBuyer, receiptHeader, receiptModel, receiptPhone, sunatStatusText, type PdfFormat, type ReceiptData, type ReceiptHeader, type SaleFiscal } from './receipt';
import type { SettingsDto } from './snapshot';

/** Contenido de un comprobante, ya resuelto a textos: lo que se dibuja en cualquiera de los dos formatos. */
export interface PrintDocument {
  header: ReceiptHeader;
  title: string;
  number: string;
  /** Aviso destacado (anulado, sin valor…). */
  flags: string[];
  meta: [string, string][];
  items: { quantity: number; description: string; detail: string; unitPrice: number | null; total: number }[];
  totals: [string, string, boolean?][];
  inWords: string;
  payments: [string, string][];
  qr: string | null;
  hash: string;
  conditions: string[];
  footer: string;
  total: number;
  currency: string;
}

type Settings = Pick<SettingsDto, 'legalName' | 'taxId' | 'ticketFooter' | 'currency'>;

const when = (iso: string) => new Date(iso).toLocaleString('es-PE', { timeZone: 'America/Lima', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).replace(',', '');
const day = (iso: string) => iso.split('-').reverse().join('/');
const currencyName = (code: string) => (code === 'PEN' ? 'Soles (PEN)' : code);

export function saleDocument(input: { data: ReceiptData; settings: Settings; phones?: Record<string, string>; branchId?: string }): PrintDocument {
  const { data, settings } = input;
  const model = receiptModel(data.fiscal);
  const fiscal = model.electronic ? data.fiscal! : null;
  const header = receiptHeader({ electronic: !!fiscal, businessName: settings.legalName, taxId: settings.taxId, issuer: fiscal?.issuer, branch: data.branch, branchAddress: data.branchAddress, phone: receiptPhone(input.phones, input.branchId ?? '') });
  const buyer = receiptBuyer(fiscal, data.customer);
  const number = fiscal ? formatDocNumber(fiscal.series, fiscal.number) : receiptNumber(data.series, data.number);
  const meta: [string, string][] = [
    ['Fecha y hora de emisión', when(data.occurredAt)],
    ['Moneda', currencyName(settings.currency)],
    ...(fiscal ? [['Estado SUNAT', sunatStatusText(fiscal.status, fiscal.annulled)] as [string, string]] : []),
    [buyer.nameLabel, buyer.name],
    ...(buyer.doc ? [[buyer.docLabel, buyer.doc] as [string, string]] : []),
    ...(buyer.address ? [[fiscal?.docType === '01' ? 'Dirección fiscal' : 'Dirección', buyer.address] as [string, string]] : []),
    ...(fiscal?.payment ? [['Forma de pago', fiscal.payment.type] as [string, string]] : []),
    ...(fiscal?.payment?.type === 'Crédito' ? fiscal.payment.installments.map((c, i): [string, string] => [`Cuota ${i + 1}${c.dueDate ? ` · ${day(c.dueDate)}` : ''}`, money(c.amount)]) : []),
    ...(fiscal ? [['Venta', receiptNumber(data.series, data.number)] as [string, string]] : []),
    ...(data.user?.trim() ? [['Atendido por', data.user] as [string, string]] : []),
  ];
  return {
    header, title: model.title, number,
    flags: data.status === 'VOIDED' ? ['VENTA ANULADA'] : [],
    meta,
    items: data.items.map((i) => {
      const brand = (i.brand ?? '').trim();
      const notes = [brand && !i.description.toLowerCase().includes(brand.toLowerCase()) ? `Marca: ${brand}` : '', i.discount > 0 ? `Descuento: ${money(i.discount)}` : ''];
      return { quantity: i.quantity, description: i.description, detail: notes.filter(Boolean).join(' · '), unitPrice: i.unitPrice, total: i.total };
    }),
    totals: [
      ['Subtotal', money(data.subtotal)],
      ...(data.discount > 0 ? [['Descuento', `-${money(data.discount)}`] as [string, string]] : []),
      ...(fiscal ? [['Op. gravada', money(fiscal.taxable)], [`IGV (${Math.round(IGV_RATE * 100)}%)`, money(fiscal.igv)]] as [string, string][] : []),
      ['TOTAL', money(data.total), true],
    ],
    inWords: amountInWords(data.total, settings.currency),
    payments: [
      ...data.payments.map((p): [string, string] => [PAYMENT_LABELS[p.method], money(p.amount)]),
      ...(data.credit ? [[`A crédito, saldo${data.credit.dueDate ? ` (vence ${day(data.credit.dueDate)})` : ''}`, money(data.credit.balance)] as [string, string]] : []),
      ...(data.change ? [['Vuelto', money(data.change)] as [string, string]] : []),
    ],
    qr: model.qr, hash: fiscal?.hash ?? '', conditions: model.conditions, footer: settings.ticketFooter?.trim() ?? '', total: data.total, currency: settings.currency,
  };
}

export interface CreditNoteData {
  series: string; number: number; issueDate: string; createdAt: string; status: string; test: SaleFiscal['test'];
  issuer: SaleFiscal['issuer']; buyerDocType: string; buyerDocNumber: string; buyerName: string; address?: string;
  /** Comprobante que modifica y motivo. */
  reference: string; reason: string;
  lines: { description: string; quantity: number; total: number }[];
  taxable: number; igv: number; total: number; hash: string | null;
}

export function creditNoteDocument(input: { note: CreditNoteData; settings: Settings; phone?: string }): PrintDocument {
  const { note, settings } = input;
  const header = receiptHeader({ electronic: true, businessName: settings.legalName, taxId: settings.taxId, issuer: note.issuer, branch: '', phone: input.phone });
  const number = formatDocNumber(note.series, note.number);
  const accepted = note.status === 'ACCEPTED' || note.status === 'ACCEPTED_OBS';
  const rejected = note.status === 'REJECTED';
  const doc = note.buyerDocNumber?.trim();
  return {
    header, title: 'NOTA DE CRÉDITO ELECTRÓNICA', number, flags: [],
    meta: [
      ['Fecha y hora de emisión', `${day(note.issueDate)} ${when(note.createdAt).split(' ')[1] ?? ''}`.trim()],
      ['Moneda', currencyName(settings.currency)],
      ['Estado SUNAT', sunatStatusText(note.status)],
      ['Modifica', note.reference],
      ['Motivo', note.reason],
      ['Cliente', note.buyerName || 'CLIENTES VARIOS'],
      ...(doc ? [[doc.length === 11 ? 'RUC' : doc.length === 8 ? 'DNI' : 'Doc.', doc] as [string, string]] : []),
      ...(note.address?.trim() ? [['Dirección', note.address.trim()] as [string, string]] : []),
    ],
    items: note.lines.map((l) => ({ quantity: l.quantity, description: l.description, detail: '', unitPrice: l.quantity > 0 ? l.total / l.quantity : null, total: l.total })),
    totals: [['Op. gravada', money(note.taxable)], [`IGV (${Math.round(IGV_RATE * 100)}%)`, money(note.igv)], ['TOTAL', money(note.total), true]],
    inWords: amountInWords(note.total, settings.currency), payments: [],
    qr: rejected ? null : [note.issuer.ruc, '07', note.series, note.number, note.igv.toFixed(2), note.total.toFixed(2), note.issueDate, note.buyerDocType === '0' ? '-' : note.buyerDocType, doc || '-', ''].join('|'),
    hash: note.hash ?? '',
    conditions: rejected ? ['RECHAZADO POR SUNAT: sin valor tributario.'] : [
      ...(note.test === 'SIMULATION' ? ['SIMULACIÓN: sin valor tributario.'] : note.test === 'BETA' ? ['PRUEBA EN SUNAT BETA: sin valor tributario.'] : []),
      'Representación impresa de la NOTA DE CRÉDITO ELECTRÓNICA.',
      ...(accepted ? [] : ['Pendiente de envío a SUNAT.']),
    ],
    footer: settings.ticketFooter?.trim() ?? '', total: note.total, currency: settings.currency,
  };
}

// ───────────────────────── Dibujo ─────────────────────────

const MM = 72 / 25.4;
const A4 = { width: 595.28, height: 841.89, margin: 36 };
const TICKET = { width: 80 * MM, margin: 4 * MM };
const INK = rgb(0.08, 0.08, 0.1), GREY = rgb(0.4, 0.4, 0.45), RED = rgb(0.72, 0.1, 0.1), LINE = rgb(0.75, 0.75, 0.78);

interface Fonts { regular: PDFFont; bold: PDFFont; charset: Set<number> }
type Draw = (page: PDFPage, height: number) => void;

/** Acumula el dibujo por páginas, midiendo desde arriba; el alto del ticket se conoce al terminar. */
class Layout {
  pages: Draw[][] = [[]];
  y: number;
  constructor(readonly fonts: Fonts, readonly width: number, readonly margin: number, readonly pageHeight: number | null) { this.y = margin; }
  get inner() { return this.width - this.margin * 2; }
  add(draw: Draw) { this.pages[this.pages.length - 1].push(draw); }
  /** Pasa de página si no entra (solo A4). */
  room(height: number, onBreak?: () => void) {
    if (this.pageHeight && this.y + height > this.pageHeight - this.margin) { this.pages.push([]); this.y = this.margin; onBreak?.(); }
  }
  /** Las fuentes estándar solo admiten WinAnsi: lo que no exista (emojis, otros alfabetos) se reemplaza. */
  clean(text: string) {
    return [...text.replace(/[\s\u00a0\u202f]+/g, ' ')].map((ch) => (this.fonts.charset.has(ch.codePointAt(0)!) ? ch : '?')).join('');
  }
  wrap(text: string, size: number, maxWidth: number, font: PDFFont): string[] {
    const lines: string[] = [];
    let line = '';
    for (let word of this.clean(text).split(' ').filter(Boolean)) {
      while (font.widthOfTextAtSize(word, size) > maxWidth && word.length > 1) {
        let cut = word.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(word.slice(0, cut), size) > maxWidth) cut--;
        if (line) { lines.push(line); line = ''; }
        lines.push(word.slice(0, cut));
        word = word.slice(cut);
      }
      const next = line ? `${line} ${word}` : word;
      if (line && font.widthOfTextAtSize(next, size) > maxWidth) { lines.push(line); line = word; } else line = next;
    }
    if (line) lines.push(line);
    return lines;
  }
  /** Texto en una posición fija (no mueve el cursor). `top` es la parte alta del renglón. */
  put(text: string, x: number, top: number, size: number, o: { bold?: boolean; align?: 'left' | 'right' | 'center'; width?: number; color?: typeof INK } = {}) {
    const font = o.bold ? this.fonts.bold : this.fonts.regular;
    const value = this.clean(text);
    const w = font.widthOfTextAtSize(value, size);
    const left = o.align === 'right' ? x + (o.width ?? 0) - w : o.align === 'center' ? x + ((o.width ?? 0) - w) / 2 : x;
    this.add((page, height) => page.drawText(value, { x: left, y: height - top - size, size, font, color: o.color ?? INK }));
  }
  /** Párrafo con ajuste de línea que avanza el cursor. */
  paragraph(text: string, size: number, o: { x?: number; width?: number; bold?: boolean; align?: 'left' | 'right' | 'center'; color?: typeof INK } = {}) {
    const width = o.width ?? this.inner;
    for (const line of this.wrap(text, size, width, o.bold ? this.fonts.bold : this.fonts.regular)) {
      this.room(size * 1.3);
      this.put(line, o.x ?? this.margin, this.y, size, { ...o, width });
      this.y += size * 1.3;
    }
  }
  rule(gap = 4) {
    const y = this.y + gap;
    this.add((page, height) => page.drawLine({ start: { x: this.margin, y: height - y }, end: { x: this.width - this.margin, y: height - y }, thickness: 0.6, color: LINE }));
    this.y = y + gap;
  }
  qr(text: string, x: number, top: number, size: number) {
    const [{ pixs, pixx }] = bwip.raw('qrcode', text, {}) as unknown as [{ pixs: number[]; pixx: number }];
    const cell = size / pixx;
    // Un solapamiento mínimo evita las rayas blancas que algunos visores dejan entre módulos vecinos.
    const dot = cell + 0.15;
    this.add((page, height) => pixs.forEach((on, i) => {
      if (on) page.drawRectangle({ x: x + (i % pixx) * cell, y: height - top - (Math.floor(i / pixx) + 1) * cell, width: dot, height: dot, color: rgb(0, 0, 0) });
    }));
  }
  image(image: PDFImage, x: number, top: number, w: number, h: number) {
    this.add((page, height) => page.drawImage(image, { x, y: height - top - h, width: w, height: h }));
  }
}

async function embedLogo(pdf: PDFDocument, logo: string | undefined): Promise<PDFImage | null> {
  const match = /^data:image\/(png|jpe?g);base64,(.+)$/.exec(logo ?? '');
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[2]), (c) => c.charCodeAt(0));
    return match[1] === 'png' ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes);
  } catch {
    return null; // Un logo dañado no impide entregar el comprobante.
  }
}

const fit = (image: PDFImage, maxW: number, maxH: number) => {
  const scale = Math.min(maxW / image.width, maxH / image.height, 1);
  return { w: image.width * scale, h: image.height * scale };
};

const issuerLines = (h: ReceiptHeader): [string, boolean][] => [
  ...(h.commercialName ? [[h.commercialName, true] as [string, boolean]] : []),
  h.legalName ? [`Razón social: ${h.legalName}`, !h.commercialName] : [h.name, true],
  ...(h.ruc ? [[`RUC: ${h.ruc}`, false] as [string, boolean]] : []),
  ...(h.fiscalAddress ? [[`Domicilio fiscal: ${h.fiscalAddress}`, false] as [string, boolean]] : []),
  ...(h.branch ? [[`Sucursal: ${h.branch}`, false] as [string, boolean]] : []),
  ...(h.branchAddress ? [[`${h.fiscalAddress ? 'Dirección del local' : 'Dirección'}: ${h.branchAddress}`, false] as [string, boolean]] : []),
  ...(h.phone ? [[`Tel.: ${h.phone}`, false] as [string, boolean]] : []),
];

function drawTicket(l: Layout, doc: PrintDocument, logo: PDFImage | null) {
  const S = 8, x = l.margin;
  if (logo) { const { w, h } = fit(logo, l.inner * 0.7, 22 * MM); l.image(logo, x + (l.inner - w) / 2, l.y, w, h); l.y += h + 4; }
  for (const [text, bold] of issuerLines(doc.header)) l.paragraph(text, bold ? 9.5 : S, { bold, align: 'center' });
  l.rule();
  l.paragraph(doc.title, 10, { bold: true, align: 'center' });
  l.paragraph(doc.number, 11, { bold: true, align: 'center' });
  for (const flag of doc.flags) l.paragraph(`*** ${flag} ***`, 10, { bold: true, align: 'center', color: RED });
  l.rule();
  for (const [label, value] of doc.meta) l.paragraph(`${label}: ${value}`, S);
  l.rule();
  const amountW = 20 * MM;
  for (const item of doc.items) {
    l.paragraph(item.description, S, { bold: true });
    if (item.detail) l.paragraph(item.detail, 7, { color: GREY });
    l.put(`${item.quantity} x ${item.unitPrice === null ? '' : item.unitPrice.toFixed(2)}`, x, l.y, S);
    l.put(item.total.toFixed(2), x + l.inner - amountW, l.y, S, { align: 'right', width: amountW });
    l.y += S * 1.5;
  }
  l.rule();
  const row = (label: string, value: string, bold = false) => {
    const size = bold ? 11 : S;
    l.put(value, x + l.inner - amountW * 1.4, l.y, size, { bold, align: 'right', width: amountW * 1.4 });
    l.paragraph(label, size, { bold, width: l.inner - amountW * 1.4 - 4 });
  };
  for (const [label, value, bold] of doc.totals) row(label, value, bold);
  l.y += 2;
  l.paragraph(doc.inWords, 7, { color: GREY });
  if (doc.payments.length) { l.rule(); for (const [label, value] of doc.payments) row(label, value); }
  l.rule();
  if (doc.qr) { const size = 30 * MM; l.qr(doc.qr, x + (l.inner - size) / 2, l.y + 2, size); l.y += size + 8; }
  if (doc.hash) l.paragraph(`Resumen: ${doc.hash}`, 7, { align: 'center' });
  for (const c of doc.conditions) l.paragraph(c, 7.5, { align: 'center' });
  if (doc.footer) { l.y += 4; l.paragraph(doc.footer, S, { align: 'center' }); }
}

function drawA4(l: Layout, doc: PrintDocument, logo: PDFImage | null) {
  const S = 9, x = l.margin, boxW = 190, leftW = l.inner - boxW - 16;
  // Cabecera: emisor a la izquierda y recuadro con RUC, tipo y número a la derecha.
  const top = l.y;
  if (logo) { const { w, h } = fit(logo, 150, 60); l.image(logo, x, l.y, w, h); l.y += h + 8; }
  for (const [text, bold] of issuerLines(doc.header)) l.paragraph(text, bold ? 12 : S, { bold, width: leftW });
  const issuerEnd = l.y;
  const boxX = x + l.inner - boxW;
  const title = l.wrap(doc.title, 12, boxW - 16, l.fonts.bold);
  const boxH = 16 + (doc.header.ruc ? 18 : 0) + title.length * 16 + 22;
  l.add((page, height) => page.drawRectangle({ x: boxX, y: height - top - boxH, width: boxW, height: boxH, borderColor: INK, borderWidth: 1.2 }));
  let by = top + 9;
  if (doc.header.ruc) { l.put(`RUC ${doc.header.ruc}`, boxX, by, 12, { bold: true, align: 'center', width: boxW }); by += 18; }
  for (const line of title) { l.put(line, boxX, by, 12, { bold: true, align: 'center', width: boxW }); by += 16; }
  l.put(doc.number, boxX, by + 3, 14, { bold: true, align: 'center', width: boxW });
  l.y = Math.max(issuerEnd, top + boxH) + 6;
  for (const flag of doc.flags) l.paragraph(`*** ${flag} ***`, 14, { bold: true, align: 'center', color: RED });
  l.rule();
  for (const [label, value] of doc.meta) {
    const lines = l.wrap(value, S, l.inner - 150, l.fonts.regular);
    l.room(lines.length * S * 1.35);
    l.put(`${label}:`, x, l.y, S, { bold: true });
    for (const line of lines) { l.put(line, x + 150, l.y, S); l.y += S * 1.35; }
  }
  l.y += 6;
  // Detalle, repitiendo los títulos en cada página.
  const col = { qty: 52, unit: 70, amount: 78 };
  const descW = l.inner - col.qty - col.unit - col.amount - 12;
  const heading = () => {
    const y = l.y;
    l.add((page, height) => page.drawRectangle({ x, y: height - y - 18, width: l.inner, height: 18, color: rgb(0.93, 0.93, 0.95) }));
    l.put('Cant.', x + 4, y + 5, S, { bold: true });
    l.put('Descripción', x + col.qty, y + 5, S, { bold: true });
    l.put('P. unit.', x + col.qty + descW, y + 5, S, { bold: true, align: 'right', width: col.unit });
    l.put('Importe', x + col.qty + descW + col.unit + 8, y + 5, S, { bold: true, align: 'right', width: col.amount });
    l.y = y + 24;
  };
  l.room(48);
  heading();
  for (const item of doc.items) {
    const lines = l.wrap(item.description, S, descW - 6, l.fonts.regular);
    const detail = item.detail ? l.wrap(item.detail, 8, descW - 6, l.fonts.regular) : [];
    l.room(lines.length * S * 1.35 + detail.length * 11 + 6, heading);
    l.put(String(item.quantity), x + 4, l.y, S);
    if (item.unitPrice !== null) l.put(item.unitPrice.toFixed(2), x + col.qty + descW, l.y, S, { align: 'right', width: col.unit });
    l.put(item.total.toFixed(2), x + col.qty + descW + col.unit + 8, l.y, S, { align: 'right', width: col.amount });
    for (const line of lines) { l.put(line, x + col.qty, l.y, S); l.y += S * 1.35; }
    for (const line of detail) { l.put(line, x + col.qty, l.y, 8, { color: GREY }); l.y += 11; }
    l.y += 3;
  }
  l.rule();
  const right = (label: string, value: string, bold = false) => {
    const size = bold ? 12 : S;
    l.room(size * 1.5);
    l.put(label, x + l.inner - 250, l.y, size, { bold, align: 'right', width: 150 });
    l.put(value, x + l.inner - 90, l.y, size, { bold, align: 'right', width: 90 });
    l.y += size * 1.5;
  };
  for (const [label, value, bold] of doc.totals) right(label, value, bold);
  l.paragraph(doc.inWords, S, { color: GREY });
  if (doc.payments.length) { l.y += 4; for (const [label, value] of doc.payments) right(label, value); }
  // Pie: QR y leyendas juntos en la misma página.
  const qrSize = 82;
  l.room(qrSize + 24);
  l.rule(6);
  const footTop = l.y;
  const textX = doc.qr ? x + qrSize + 14 : x;
  const width = l.inner - (textX - x);
  if (doc.qr) l.qr(doc.qr, x, footTop, qrSize);
  if (doc.hash) l.paragraph(`Resumen: ${doc.hash}`, 8, { x: textX, width });
  for (const c of doc.conditions) l.paragraph(c, S, { x: textX, width, bold: true });
  if (doc.footer) { l.y += 4; l.paragraph(doc.footer, S, { x: textX, width }); }
  l.y = Math.max(l.y, footTop + (doc.qr ? qrSize : 0));
}

export async function renderPdf(doc: PrintDocument, format: PdfFormat, logo?: string): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`${doc.title} ${doc.number}`);
  pdf.setAuthor(doc.header.legalName || doc.header.name);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const fonts: Fonts = { regular, bold: await pdf.embedFont(StandardFonts.HelveticaBold), charset: new Set(regular.getCharacterSet()) };
  const image = await embedLogo(pdf, logo);
  const ticket = format === 'ticket';
  const layout = new Layout(fonts, ticket ? TICKET.width : A4.width, ticket ? TICKET.margin : A4.margin, ticket ? null : A4.height);
  (ticket ? drawTicket : drawA4)(layout, doc, image);
  const height = ticket ? layout.y + TICKET.margin : A4.height;
  layout.pages.forEach((draws, i) => {
    const page = pdf.addPage([layout.width, height]);
    for (const draw of draws) draw(page, height);
    if (layout.pages.length > 1) page.drawText(`Página ${i + 1} de ${layout.pages.length}`, { x: layout.width - A4.margin - 60, y: 18, size: 7, font: regular, color: GREY });
  });
  return pdf.save();
}
