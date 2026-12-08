/**
 * Anulación y corrección de comprobantes electrónicos sin borrar historial:
 *  - aún sin enviar: se descarta (VOIDED);
 *  - aceptado y dentro del plazo: Comunicación de Baja (facturas) o Resumen Diario con estado «anulado» (boletas);
 *  - fuera de plazo, devoluciones o correcciones: Nota de Crédito (registro nuevo enlazado al original).
 * El stock lo revierte la anulación o devolución de la VENTA (kárdex); estos documentos no lo vuelven a mover.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { fiscalAmounts, formatDocNumber } from '@/shared/fiscal-docs';
import { receiptNumber } from '@/shared/codes';
import { money, round2 } from '@/shared/money';
import { todayISO } from '@/shared/stock';
import { audit } from '../audit';
import type { Ctx } from '../context';
import { lock, withTenant, type Tx } from '../db';
import { AppError, conflict, isUniqueViolation, notFound } from '../errors';
import { chooseProvider } from '../sunat/provider';
import { ACCEPTED, day, dbDate, needFiscalAdmin, nextNumber, seriesFor, sendLock, supportBlock } from './fiscal-common';
import { notice } from './stock';

/** Plazo para anular por baja: 7 días calendario desde el día siguiente a la aceptación (orientación de SUNAT). */
export const VOID_WINDOW_DAYS = 7;

type Doc = Awaited<ReturnType<Tx['electronicDocument']['findFirstOrThrow']>>;
interface NoteLine { sku: string; description: string; quantity: number; total: number }

export function withinVoidWindow(doc: { acceptedAt: Date | null; issueDate: Date | null; createdAt: Date }, today = todayISO()) {
  // Sin aceptación aún, se cuenta desde la emisión.
  const from = doc.acceptedAt ? todayISO(doc.acceptedAt) : day(doc.issueDate ?? doc.createdAt);
  return Math.round((Date.parse(today) - Date.parse(from)) / 86_400_000) <= VOID_WINDOW_DAYS;
}

/** Crea (una sola vez por origen) la nota de crédito de un comprobante. Queda en cola para enviarse. */
export async function createCreditNote(tx: Tx, ctx: Ctx, original: Doc, input: { originKey: string; reasonCode: string; reasonText: string; lines?: NoteLine[] }) {
  const existing = await tx.electronicDocument.findFirst({ where: { tenantId: ctx.tenantId, originKey: input.originKey }, select: { id: true, series: true, number: true } });
  if (existing) return existing;
  let lines = input.lines;
  if (!lines) {
    // Nota por el total: las líneas del comprobante original.
    const items = await tx.saleItem.findMany({ where: { tenantId: ctx.tenantId, saleId: original.saleId }, orderBy: { id: 'asc' } });
    const variants = await tx.variant.findMany({ where: { tenantId: ctx.tenantId, id: { in: items.map((i) => i.variantId) } }, select: { id: true, sku: true } });
    lines = items.map((i) => ({ sku: variants.find((v) => v.id === i.variantId)?.sku ?? '', description: i.description, quantity: Number(i.quantity), total: Number(i.total) }));
  }
  lines = lines.filter((l) => l.total > 0);
  if (!lines.length) throw new AppError('La nota de crédito no tiene importe');
  const amounts = fiscalAmounts(lines);
  const series = await seriesFor(tx, ctx, original.docType === '01' ? 'NOTA_FACTURA' : 'NOTA_BOLETA');
  const number = await nextNumber(tx, ctx, series);
  return tx.electronicDocument.create({
    data: {
      tenantId: ctx.tenantId, saleId: original.saleId, branchId: original.branchId, docType: '07', originKey: input.originKey, series, number,
      refDocumentId: original.id, reasonCode: input.reasonCode, reasonText: input.reasonText.slice(0, 250), lines: lines as unknown as object[],
      issueDate: dbDate(todayISO()), buyerDocType: original.buyerDocType, buyerDocNumber: original.buyerDocNumber, buyerName: original.buyerName,
      taxable: amounts.taxable, igv: amounts.igv, total: amounts.total, detail: 'Nota de crédito en cola',
    },
    select: { id: true, series: true, number: true },
  });
}

const originalOfSale = (tx: Tx, ctx: Ctx, saleId: string) =>
  tx.electronicDocument.findFirst({ where: { tenantId: ctx.tenantId, saleId, docType: { in: ['01', '03'] } }, select: { id: true } });

/** Notas vigentes (ni rechazadas ni descartadas) de un comprobante. */
const liveNotes = (tx: Tx, ctx: Ctx, documentId: string) =>
  tx.electronicDocument.findMany({ where: { tenantId: ctx.tenantId, refDocumentId: documentId, status: { notIn: ['REJECTED', 'VOIDED'] } }, select: { total: true, status: true } });

/** Anula con nota de crédito: por el total o, si ya hay otras notas, solo por el saldo. Nunca se acredita de más. */
async function annulWithNote(tx: Tx, ctx: Ctx, doc: Doc, reason: string, originKey: string): Promise<string> {
  const notes = await liveNotes(tx, ctx, doc.id);
  const remaining = round2(Number(doc.total) - notes.reduce((sum, n) => sum + Number(n.total), 0));
  const mark = { annulmentKind: 'NOTA_CREDITO', annulmentReason: reason.slice(0, 100) };
  if (notes.length && remaining <= 0) {
    const done = notes.every((n) => ACCEPTED.includes(n.status));
    await tx.electronicDocument.update({ where: { id: doc.id }, data: { ...mark, annulment: done ? 'DONE' : 'FAILED', annulmentAt: new Date() } });
    return done ? 'El comprobante ya está acreditado por completo.' : 'Ya hay notas por el total: envíalas y vuelve a anular si alguna es rechazada.';
  }
  const note = await createCreditNote(tx, ctx, doc, {
    originKey, reasonText: reason,
    ...(notes.length ? { reasonCode: '09', lines: [{ sku: '', description: reason, quantity: 1, total: remaining }] } : { reasonCode: '01' }),
  });
  await tx.electronicDocument.update({ where: { id: doc.id }, data: { ...mark, annulment: 'PENDING' } });
  return `Se anula con la nota de crédito ${formatDocNumber(note.series!, note.number!)}.`;
}

/** Decide cómo anular un comprobante que SUNAT tiene (o puede tener). Devuelve la explicación. */
async function annul(tx: Tx, ctx: Ctx, doc: Doc, reason: string): Promise<string> {
  // Las notas que nunca salieron se descartan: la anulación las reemplaza.
  await tx.electronicDocument.updateMany({
    where: { tenantId: ctx.tenantId, refDocumentId: doc.id, status: 'QUEUED', attempts: 0, batchId: null },
    data: { status: 'VOIDED', detail: 'No se envía: la venta fue anulada.', nextAttemptAt: null },
  });
  const credited = (await liveNotes(tx, ctx, doc.id)).length > 0;
  if (credited) return annulWithNote(tx, ctx, doc, reason, `void:${doc.saleId}`);
  if (ACCEPTED.includes(doc.status) && !withinVoidWindow(doc)) {
    return `Pasaron más de ${VOID_WINDOW_DAYS} días. ${await annulWithNote(tx, ctx, doc, reason, `void:${doc.saleId}`)}`;
  }
  const kind = doc.docType === '01' ? 'BAJA' : 'RESUMEN';
  const provider = chooseProvider().provider;
  const portal = provider && !provider.batches ? 'Tu proveedor no admite bajas ni resúmenes desde aquí: anúlalo en su portal.' : '';
  await tx.electronicDocument.update({ where: { id: doc.id }, data: { annulment: 'PENDING', annulmentKind: kind, annulmentReason: reason.slice(0, 100), ...(portal ? { detail: portal } : {}) } });
  if (portal) return portal;
  const when = ACCEPTED.includes(doc.status) ? '' : ' cuando SUNAT lo acepte';
  return kind === 'BAJA' ? `Se enviará su Comunicación de Baja${when}.` : `Se informará como anulado en el Resumen Diario${when}.`;
}

/**
 * Al anular o devolver una venta con comprobante electrónico. Se llama dentro de la transacción de la operación,
 * después de revertir stock y pagos: la venta nunca depende de SUNAT.
 */
export async function onSaleReversed(
  tx: Tx, ctx: Ctx,
  sale: { id: string; branchId: string; series: string; number: number },
  change: { kind: 'void'; reason: string } | { kind: 'return'; returnId: string; reason: string; full: boolean; lines: { variantId: string; description: string; quantity: number; amount: number }[] },
) {
  const found = await originalOfSale(tx, ctx, sale.id);
  if (!found) return;
  await lock(tx, sendLock(ctx, found.id));
  const doc = await tx.electronicDocument.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id: found.id } });
  if (doc.status === 'REJECTED' || doc.status === 'VOIDED') return;
  const neverSent = (doc.status === 'QUEUED' || doc.status === 'ERROR') && !(doc.attempts > 0 && doc.xmlLocked) && !doc.batchId;
  const label = doc.series && doc.number ? formatDocNumber(doc.series, doc.number) : 'sin numerar';
  const tell = (text: string) => notice(tx, ctx.tenantId, 'FISCAL_REVERSAL', `Venta ${receiptNumber(sale.series, sale.number)} ${change.kind === 'void' ? 'anulada' : 'con devolución'}, comprobante ${label}. ${text}`, sale.branchId, { saleId: sale.id, documentId: doc.id });

  if (change.kind === 'void') {
    if (neverSent) {
      await tx.electronicDocument.update({ where: { id: doc.id }, data: { status: 'VOIDED', detail: 'No se envió: la venta fue anulada.', nextAttemptAt: null } });
      return;
    }
    await tell(await annul(tx, ctx, doc, change.reason));
    return;
  }
  const skus = await tx.variant.findMany({ where: { tenantId: ctx.tenantId, id: { in: change.lines.map((l) => l.variantId) } }, select: { id: true, sku: true } });
  const lines = change.lines.map((l) => ({ sku: skus.find((v) => v.id === l.variantId)?.sku ?? '', description: l.description, quantity: l.quantity, total: l.amount }));
  if (!lines.some((l) => l.total > 0)) return;
  const note = await createCreditNote(tx, ctx, doc, { originKey: `return:${change.returnId}`, reasonCode: change.full ? '06' : '07', reasonText: change.reason, lines });
  await tell(`Se generó la nota de crédito ${formatDocNumber(note.series!, note.number!)}${ACCEPTED.includes(doc.status) ? '' : '; se enviará cuando el comprobante esté aceptado'}.`);
}

export const correctionInput = z.discriminatedUnion('type', [
  /** Anular (o reintentar la anulación de) el comprobante de una venta ya anulada. */
  z.object({ type: z.literal('ANNUL'), reason: z.string().trim().min(3, 'Indica el motivo').max(100) }),
  /** Nota de crédito por disminución del valor, sin devolución de mercadería. */
  z.object({ type: z.literal('CREDIT'), requestId: z.string().uuid(), amount: z.number().positive().max(10_000_000).multipleOf(0.01), reason: z.string().trim().min(3, 'Indica el motivo').max(200) }),
]);

export async function requestCorrection(ctx: Ctx, documentId: string, input: z.infer<typeof correctionInput>) {
  needFiscalAdmin(ctx);
  try {
    return await withTenant(ctx.tenantId, async (tx) => {
      await lock(tx, sendLock(ctx, documentId));
      const doc = await tx.electronicDocument.findFirst({ where: { tenantId: ctx.tenantId, id: documentId } });
      if (!doc) throw notFound('Comprobante');
      if (doc.docType === '07') throw new AppError('Una nota de crédito no se corrige con otra: revisa el comprobante original.');
      if (!ACCEPTED.includes(doc.status)) throw conflict('Solo se corrige un comprobante aceptado');
      const config = await tx.sunatConfig.findUniqueOrThrow({ where: { tenantId: ctx.tenantId }, select: { environment: true } });
      const blocked = supportBlock(ctx, config.environment);
      if (blocked) throw new AppError(blocked, 403, 'SUPPORT_RESTRICTED');
      const sale = await tx.sale.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id: doc.saleId }, select: { status: true } });
      let detail: string;
      if (input.type === 'ANNUL') {
        // El stock y el dinero se devuelven anulando la venta; aquí solo se declara a SUNAT.
        if (sale.status !== 'VOIDED') throw conflict('Anula primero la venta en «Ventas»: devuelve stock y dinero, y el comprobante se anula solo.');
        if (doc.annulment === 'DONE' || doc.annulment === 'SENT' || doc.annulment === 'PENDING') throw conflict('La anulación ya está registrada');
        // Si la baja fue rechazada, se anula con nota de crédito.
        detail = doc.annulment === 'FAILED'
          ? await annulWithNote(tx, ctx, doc, input.reason, `void:${doc.saleId}:${randomUUID().slice(0, 8)}`)
          : await annul(tx, ctx, doc, input.reason);
      } else {
        const previous = await tx.electronicDocument.aggregate({ where: { tenantId: ctx.tenantId, refDocumentId: doc.id, status: { notIn: ['REJECTED', 'VOIDED'] } }, _sum: { total: true } });
        const available = round2(Number(doc.total) - Number(previous._sum.total ?? 0));
        if (sale.status === 'VOIDED') throw conflict('La venta está anulada: usa la anulación del comprobante');
        if (input.amount > available + 0.001) throw new AppError(`La nota no puede superar ${money(available)} (lo que queda por acreditar)`);
        const note = await createCreditNote(tx, ctx, doc, {
          originKey: `manual:${input.requestId}`, reasonCode: '09', reasonText: input.reason,
          lines: [{ sku: '', description: input.reason, quantity: 1, total: input.amount }],
        });
        detail = `Nota de crédito ${formatDocNumber(note.series!, note.number!)} en cola.`;
      }
      await audit(tx, ctx, input.type === 'ANNUL' ? 'fiscal.annul' : 'fiscal.credit_note', 'ElectronicDocument', doc.id, { ...input, label: formatDocNumber(doc.series!, doc.number!) });
      return { detail };
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw conflict('Esa corrección ya se registró');
    throw e;
  }
}
