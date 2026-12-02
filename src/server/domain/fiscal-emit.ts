import { z } from 'zod';
import { audit } from '../audit';
import { need, needFeature, type Ctx } from '../context';
import { lock, withTenant, type Tx } from '../db';
import { AppError, conflict, notFound } from '../errors';
import { FISCAL_DOCS, type FiscalDoc } from '@/shared/fiscal';
import { DEFAULT_SERIES, formatDocNumber, resolveBuyer, splitIgv } from '@/shared/fiscal-docs';
import { receiptNumber } from '@/shared/codes';
import { todayISO } from '@/shared/stock';
import { chooseProvider, ProviderUnavailable, type InvoiceDocument, type ProviderResult } from '../sunat/provider';
import { loadFiscalFacts } from './fiscal';
import { fiscalStatus } from '@/shared/fiscal';
import { notice } from './stock';

/** Esperas entre reintentos (minutos); tras agotarlas queda en ERROR para reintento manual. */
export const RETRY_MINUTES = [1, 5, 15, 60, 180, 360, 360, 360];
const SENDING_TIMEOUT_MS = 5 * 60_000;
const FINAL = ['ACCEPTED', 'ACCEPTED_OBS', 'REJECTED'];

/** Correlativo siguiente de una serie (sin saltos entre comprobantes encolados). */
async function nextNumber(tx: Tx, ctx: Ctx, series: string) {
  await lock(tx, `fiscal-number:${ctx.tenantId}:${series}`);
  const key = `sunat:${series}`;
  const row = await tx.counter.upsert({ where: { tenantId_key: { tenantId: ctx.tenantId, key } }, create: { tenantId: ctx.tenantId, key, value: 1 }, update: { value: { increment: 1 } } });
  return row.value;
}

async function seriesFor(tx: Tx, ctx: Ctx, doc: FiscalDoc) {
  const c = await tx.sunatConfig.findUnique({ where: { tenantId: ctx.tenantId } });
  return doc === 'FACTURA' ? c?.facturaSeries ?? DEFAULT_SERIES.FACTURA : c?.boletaSeries ?? DEFAULT_SERIES.BOLETA;
}

/**
 * Encola el comprobante electrónico de una venta: valida al comprador, asigna serie y correlativo y guarda los importes.
 * No contacta a SUNAT. Si algo falla devuelve el motivo y la venta sigue como comprobante interno.
 */
export async function queueElectronicDocument(tx: Tx, ctx: Ctx, input: {
  sale: { id: string; branchId: string; total: number; occurredAt: Date }; fiscalDoc: FiscalDoc; customer: { name: string; docNumber: string } | null;
}): Promise<{ ok: true; id: string; label: string } | { ok: false; reason: string }> {
  const status = fiscalStatus(await loadFiscalFacts(tx, ctx));
  if (!status.ready) return { ok: false, reason: status.message };
  const buyer = resolveBuyer(input.fiscalDoc, input.sale.total, input.customer);
  if (!buyer.ok) return buyer;
  const series = await seriesFor(tx, ctx, input.fiscalDoc);
  const number = await nextNumber(tx, ctx, series);
  const totals = splitIgv(input.sale.total);
  const doc = await tx.electronicDocument.create({
    data: {
      tenantId: ctx.tenantId, saleId: input.sale.id, branchId: input.sale.branchId, docType: FISCAL_DOCS[input.fiscalDoc].code, series, number,
      issueDate: new Date(`${todayISO(input.sale.occurredAt)}T00:00:00Z`), buyerDocType: buyer.buyer.docType, buyerDocNumber: buyer.buyer.docNumber, buyerName: buyer.buyer.name,
      taxable: totals.taxable, igv: totals.igv, total: totals.total, detail: 'En cola para enviar a SUNAT',
    },
  });
  return { ok: true, id: doc.id, label: formatDocNumber(series, number) };
}

export interface SendOutcome { id: string; status: string; detail: string; sent: boolean }

async function buildPayload(tx: Tx, ctx: Ctx, docId: string): Promise<{ payload: InvoiceDocument; label: string }> {
  const doc = await tx.electronicDocument.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id: docId } });
  const config = await tx.sunatConfig.findUniqueOrThrow({ where: { tenantId: ctx.tenantId } });
  const settings = await tx.tenantSettings.findUniqueOrThrow({ where: { tenantId: ctx.tenantId } });
  const items = await tx.saleItem.findMany({ where: { tenantId: ctx.tenantId, saleId: doc.saleId } });
  const sale = await tx.sale.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id: doc.saleId } });
  const label = formatDocNumber(doc.series!, doc.number!);
  return {
    label,
    payload: {
      idempotencyKey: `${ctx.tenantId}:${doc.series}-${doc.number}`, environment: config.environment === 'PRODUCCION' ? 'PRODUCCION' : 'BETA',
      issuer: { ruc: config.ruc, legalName: settings.legalName }, type: doc.docType === '01' ? '01' : '03', series: doc.series!, number: doc.number!,
      issueDate: (doc.issueDate ?? sale.occurredAt).toISOString().slice(0, 10), currency: doc.currency,
      buyer: { docType: doc.buyerDocType, docNumber: doc.buyerDocNumber, name: doc.buyerName },
      items: items.map((i) => ({ description: i.description, quantity: Number(i.quantity), unitPrice: Number(i.unitPrice), total: Number(i.total) })),
      totals: { taxable: Number(doc.taxable), igv: Number(doc.igv), total: Number(doc.total) },
    },
  };
}

/**
 * Envía un comprobante. Seguro ante repeticiones: uno ya aceptado o rechazado no se vuelve a enviar, el número
 * no cambia entre intentos y el proveedor recibe siempre la misma clave de idempotencia.
 */
export async function sendDocument(ctx: Ctx, docId: string): Promise<SendOutcome> {
  need(ctx, 'settings.manage');
  needFeature(ctx, 'sunat');
  const choice = chooseProvider();

  // Fase 1: reservar el envío (transacción corta; la llamada de red va fuera).
  const prepared = await withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, `fiscal-send:${ctx.tenantId}:${docId}`);
    const doc = await tx.electronicDocument.findFirst({ where: { tenantId: ctx.tenantId, id: docId } });
    if (!doc) throw notFound('Comprobante');
    if (FINAL.includes(doc.status)) return { skip: { id: doc.id, status: doc.status, detail: doc.detail, sent: false } as SendOutcome };
    if (doc.status === 'SENDING' && doc.lastAttemptAt && Date.now() - doc.lastAttemptAt.getTime() < SENDING_TIMEOUT_MS) throw conflict('El comprobante se está enviando');
    const facts = fiscalStatus(await loadFiscalFacts(tx, ctx));
    const blocked = !facts.ready ? facts.message : !choice.provider ? choice.reason : '';
    if (blocked) {
      await tx.electronicDocument.update({ where: { id: doc.id }, data: { detail: blocked } });
      return { skip: { id: doc.id, status: doc.status, detail: blocked, sent: false } as SendOutcome };
    }
    if (doc.series === null || doc.number === null) {
      // Fila de una versión anterior: se numera ahora.
      const series = await seriesFor(tx, ctx, doc.docType === '01' ? 'FACTURA' : 'BOLETA');
      await tx.electronicDocument.update({ where: { id: doc.id }, data: { series, number: await nextNumber(tx, ctx, series) } });
    }
    await tx.electronicDocument.update({ where: { id: doc.id }, data: { status: 'SENDING', attempts: { increment: 1 }, lastAttemptAt: new Date(), providerMode: choice.provider!.mode } });
    return { built: await buildPayload(tx, ctx, doc.id), attempts: doc.attempts + 1 };
  });
  if ('skip' in prepared) return prepared.skip as SendOutcome;

  // Fase 2: llamada al proveedor.
  let result: ProviderResult | null = null;
  let failure = '';
  try {
    result = await choice.provider!.send(prepared.built.payload);
  } catch (e) {
    failure = e instanceof ProviderUnavailable ? e.message : `Error inesperado al enviar: ${e instanceof Error ? e.message : 'desconocido'}`;
  }

  // Fase 3: registrar el resultado.
  return withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, `fiscal-send:${ctx.tenantId}:${docId}`);
    const label = prepared.built.label;
    if (!result) {
      const wait = RETRY_MINUTES[prepared.attempts - 1];
      await tx.electronicDocument.update({
        where: { id: docId },
        data: { status: 'ERROR', detail: failure, nextAttemptAt: wait ? new Date(Date.now() + wait * 60_000) : null },
      });
      return { id: docId, status: 'ERROR', detail: failure, sent: false };
    }
    const detail = result.simulated ? `${result.cdrMessage}` : result.cdrMessage || (result.outcome === 'REJECTED' ? 'Rechazado por el proveedor' : 'Aceptado');
    await tx.electronicDocument.update({
      where: { id: docId },
      data: {
        status: result.outcome, detail, cdrCode: result.cdrCode, cdrMessage: result.cdrMessage, observations: result.observations, ticket: result.ticket ?? null,
        hash: result.hash ?? null, simulated: result.simulated, nextAttemptAt: null, acceptedAt: result.outcome === 'REJECTED' ? null : new Date(),
      },
    });
    await audit(tx, ctx, 'fiscal.send', 'ElectronicDocument', docId, { label, outcome: result.outcome, cdrCode: result.cdrCode, simulated: result.simulated, attempts: prepared.attempts });
    if (result.outcome === 'REJECTED') {
      await notice(tx, ctx.tenantId, 'FISCAL_REJECTED', `El comprobante ${label} fue rechazado: ${detail}`, null, { documentId: docId });
    }
    return { id: docId, status: result.outcome, detail, sent: true };
  });
}

/** Procesa los comprobantes en cola o con error cuyo próximo intento ya llegó. */
export async function dispatchPending(ctx: Ctx, limit = 20) {
  need(ctx, 'settings.manage');
  needFeature(ctx, 'sunat');
  const ids = await withTenant(ctx.tenantId, (tx) => tx.electronicDocument.findMany({
    where: { tenantId: ctx.tenantId, status: { in: ['QUEUED', 'ERROR'] }, OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }] },
    orderBy: { createdAt: 'asc' }, take: Math.min(limit, 100), select: { id: true },
  }));
  const results: SendOutcome[] = [];
  for (const { id } of ids) {
    try { results.push(await sendDocument(ctx, id)); } catch (e) {
      if (!(e instanceof AppError)) throw e;
      results.push({ id, status: 'ERROR', detail: e.message, sent: false });
    }
  }
  const mode = chooseProvider();
  return { processed: results.length, sent: results.filter((r) => r.sent).length, results, providerReady: !!mode.provider, providerNote: mode.provider ? mode.provider.mode : mode.reason };
}

export const documentIdInput = z.object({ id: z.string() });

export async function listDocuments(ctx: Ctx) {
  need(ctx, 'settings.manage');
  needFeature(ctx, 'sunat');
  return withTenant(ctx.tenantId, async (tx) => {
    const docs = await tx.electronicDocument.findMany({ where: { tenantId: ctx.tenantId }, orderBy: { createdAt: 'desc' }, take: 200 });
    const sales = await tx.sale.findMany({ where: { tenantId: ctx.tenantId, id: { in: docs.map((d) => d.saleId) } }, select: { id: true, series: true, number: true } });
    return docs.map((d) => {
      const sale = sales.find((s) => s.id === d.saleId);
      return {
        id: d.id, label: d.series && d.number ? formatDocNumber(d.series, d.number) : 'Sin numerar', docType: d.docType, status: d.status, detail: d.detail,
        buyerName: d.buyerName, buyerDocNumber: d.buyerDocNumber, total: Number(d.total), attempts: d.attempts, simulated: d.simulated,
        cdrCode: d.cdrCode, observations: d.observations as string[], nextAttemptAt: d.nextAttemptAt?.toISOString() ?? null, createdAt: d.createdAt.toISOString(),
        sale: sale ? receiptNumber(sale.series, sale.number) : '',
      };
    });
  });
}
