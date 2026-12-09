/** Arma el contenido de un comprobante o nota a partir de lo guardado, para firmarlo o enviarlo. */
import { fiscalAmounts } from '@/shared/fiscal-docs';
import type { Ctx } from '../context';
import type { Tx } from '../db';
import { AppError } from '../errors';
import type { InvoiceDocument } from '../sunat/provider';
import { day, loadIssuer } from './fiscal-common';

/** Hora de Perú (HH:mm:ss) de un instante. */
const limaTime = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Lima', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(d);

export async function buildPayload(tx: Tx, ctx: Ctx, docId: string): Promise<InvoiceDocument> {
  const doc = await tx.electronicDocument.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id: docId } });
  const { issuer, environment } = await loadIssuer(tx, ctx);
  const sale = await tx.sale.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id: doc.saleId } });

  let source: { sku: string; description: string; quantity: number; total: number; unitPrice: number }[];
  let note: InvoiceDocument['note'];
  let payment: InvoiceDocument['payment'] = { type: 'Contado' };
  if (doc.docType === '07') {
    const original = await tx.electronicDocument.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id: doc.refDocumentId! } });
    note = { reasonCode: doc.reasonCode ?? '01', reasonText: doc.reasonText, refId: `${original.series}-${original.number}`, refType: original.docType === '01' ? '01' : '03' };
    source = (doc.lines as { sku: string; description: string; quantity: number; total: number }[]).map((l) => ({ ...l, unitPrice: l.total / l.quantity }));
  } else {
    const items = await tx.saleItem.findMany({ where: { tenantId: ctx.tenantId, saleId: doc.saleId }, orderBy: { id: 'asc' } });
    const variants = await tx.variant.findMany({ where: { tenantId: ctx.tenantId, id: { in: items.map((i) => i.variantId) } }, select: { id: true, sku: true } });
    source = items.map((i) => ({ sku: variants.find((v) => v.id === i.variantId)?.sku ?? '', description: i.description, quantity: Number(i.quantity), total: Number(i.total), unitPrice: Number(i.unitPrice) }));
    const owed = doc.docType === '01' ? await tx.receivable.findFirst({ where: { tenantId: ctx.tenantId, saleId: doc.saleId } }) : null;
    if (owed) {
      const installments = await tx.receivableInstallment.findMany({ where: { tenantId: ctx.tenantId, receivableId: owed.id }, orderBy: { number: 'asc' } });
      if (!installments.length || installments.some((i) => !i.dueDate)) throw new AppError('La factura al crédito no tiene fechas de cuota: no se puede declarar.');
      payment = { type: 'Credito', amount: Number(owed.principal), installments: installments.map((i) => ({ amount: Number(i.amount), dueDate: day(i.dueDate!) })) };
    }
  }
  const amounts = fiscalAmounts(source.map((i) => ({ quantity: i.quantity, total: i.total })));

  return {
    idempotencyKey: `${ctx.tenantId}:${doc.series}-${doc.number}`, environment, issuer,
    type: doc.docType === '07' ? '07' : doc.docType === '01' ? '01' : '03', series: doc.series!, number: doc.number!,
    issueDate: day(doc.issueDate ?? sale.occurredAt), issueTime: limaTime(doc.docType === '07' ? doc.createdAt : sale.occurredAt), currency: doc.currency,
    buyer: { docType: doc.buyerDocType, docNumber: doc.buyerDocNumber, name: doc.buyerName || 'CLIENTES VARIOS' },
    items: source.map((i, k) => ({
      sku: i.sku, description: i.description, quantity: i.quantity, unitPrice: i.unitPrice, total: i.total,
      taxable: amounts.lines[k].taxable, igv: amounts.lines[k].igv, unitValue: amounts.lines[k].unitValue, unitPriceWithTax: amounts.lines[k].unitPrice,
    })),
    totals: { taxable: amounts.taxable, igv: amounts.igv, total: amounts.total },
    payment,
    ...(note ? { note } : {}),
  };
}
