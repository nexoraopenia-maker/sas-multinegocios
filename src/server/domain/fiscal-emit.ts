/**
 * Tubería de comprobantes electrónicos: encolar al vender (sin contactar a nadie), firmar y enviar después, y registrar
 * la constancia. La venta, la caja y la cola sin conexión nunca dependen del envío.
 *  - Facturas y sus notas: envío individual (sendBill).
 *  - Boletas y sus notas: Resumen Diario (fiscal-batches.ts), salvo que el proveedor no admita resúmenes (PSE).
 */
import { z } from 'zod';
import { audit } from '../audit';
import type { Ctx } from '../context';
import { lock, withTenant, type Tx } from '../db';
import { AppError, conflict, notFound } from '../errors';
import { FISCAL_DOCS, fiscalStatus, type FiscalDoc } from '@/shared/fiscal';
import { fiscalAmounts, formatDocNumber, resolveBuyer } from '@/shared/fiscal-docs';
import { receiptNumber } from '@/shared/codes';
import { todayISO } from '@/shared/stock';
import { chooseProvider, ProviderDuplicate, ProviderRejectedXml, ProviderUnavailable, type InvoiceDocument, type ProviderResult, type Submission } from '../sunat/provider';
import { buildCreditNoteXml, buildInvoiceXml, sunatFileName } from '../sunat/ubl';
import { createSummaries, createVoided, processOpenBatches, sendThenPoll, type BatchOutcome } from './fiscal-batches';
import { ACCEPTED, afterResult, day, dbDate, FINAL, loadIssuer, needFiscalAdmin, nextNumber, RETRY_MINUTES, SENDING_TIMEOUT_MS, sendLock, seriesFor, supportBlock } from './fiscal-common';
import { loadFiscalFacts } from './fiscal';
import { notice } from './stock';

export { RETRY_MINUTES };

/**
 * Encola el comprobante electrónico de una venta: valida los datos, asigna serie y correlativo y guarda los importes.
 * Se llama con las líneas (y la cuenta por cobrar) ya guardadas. Si algo falla devuelve el motivo y la venta sigue
 * como comprobante interno, sin consumir número.
 */
export async function queueElectronicDocument(tx: Tx, ctx: Ctx, input: {
  sale: { id: string; branchId: string; total: number; occurredAt: Date }; fiscalDoc: FiscalDoc; customer: { name: string; docNumber: string } | null;
}): Promise<{ ok: true; id: string; label: string } | { ok: false; reason: string }> {
  const status = fiscalStatus(await loadFiscalFacts(tx, ctx));
  if (!status.ready) return { ok: false, reason: status.message };
  const buyer = resolveBuyer(input.fiscalDoc, input.sale.total, input.customer);
  if (!buyer.ok) return buyer;
  const items = await tx.saleItem.findMany({ where: { tenantId: ctx.tenantId, saleId: input.sale.id }, select: { quantity: true, total: true } });
  if (!items.length || items.some((i) => Number(i.total) <= 0)) {
    return { ok: false, reason: 'Hay productos con importe cero (regalo o descuento total), que este sistema aún no declara a SUNAT.' };
  }
  const issueDate = todayISO(input.sale.occurredAt);
  if (input.fiscalDoc === 'FACTURA') {
    const owed = await tx.receivable.findFirst({ where: { tenantId: ctx.tenantId, saleId: input.sale.id } });
    if (owed && (!owed.dueDate || day(owed.dueDate) <= issueDate)) {
      return { ok: false, reason: 'La factura al crédito requiere una fecha de vencimiento posterior a la emisión.' };
    }
  }
  const series = await seriesFor(tx, ctx, input.fiscalDoc);
  const number = await nextNumber(tx, ctx, series);
  const amounts = fiscalAmounts(items.map((i) => ({ quantity: Number(i.quantity), total: Number(i.total) })));
  const doc = await tx.electronicDocument.create({
    data: {
      tenantId: ctx.tenantId, saleId: input.sale.id, branchId: input.sale.branchId, docType: FISCAL_DOCS[input.fiscalDoc].code, series, number, originKey: `sale:${input.sale.id}`,
      issueDate: new Date(`${issueDate}T00:00:00Z`), buyerDocType: buyer.buyer.docType, buyerDocNumber: buyer.buyer.docNumber, buyerName: buyer.buyer.name,
      taxable: amounts.taxable, igv: amounts.igv, total: amounts.total, detail: 'En cola para enviar a SUNAT',
    },
    select: { id: true },
  });
  return { ok: true, id: doc.id, label: formatDocNumber(series, number) };
}

export interface SendOutcome { id: string; status: string; detail: string; sent: boolean }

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

const isBoletaFamily = (d: { docType: string; series: string | null }) => d.docType === '03' || (d.docType === '07' && !!d.series?.startsWith('B'));

/** Completa una fila de versiones anteriores: serie, correlativo, fecha de emisión e importes. */
async function ensureNumbered(tx: Tx, ctx: Ctx, doc: { id: string; docType: string; saleId: string }) {
  const series = await seriesFor(tx, ctx, doc.docType === '01' ? 'FACTURA' : 'BOLETA');
  const sale = await tx.sale.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id: doc.saleId }, include: { items: true } });
  const { taxable, igv, total } = fiscalAmounts(sale.items.map((i) => ({ quantity: Number(i.quantity), total: Number(i.total) })));
  return tx.electronicDocument.update({
    where: { id: doc.id },
    data: { series, number: await nextNumber(tx, ctx, series), issueDate: dbDate(todayISO(sale.occurredAt)), taxable, igv, total },
  });
}

/**
 * Envía un comprobante. Seguro ante repeticiones: uno ya aceptado o rechazado no se vuelve a enviar, el número no
 * cambia entre intentos y, si no se supo el resultado, se reenvía exactamente el mismo XML firmado.
 */
export async function sendDocument(ctx: Ctx, docId: string): Promise<SendOutcome> {
  needFiscalAdmin(ctx);
  const provider = chooseProvider().provider;
  if (provider?.batches) {
    const found = await withTenant(ctx.tenantId, async (tx) => {
      const doc = await tx.electronicDocument.findFirst({ where: { tenantId: ctx.tenantId, id: docId } });
      if (!doc) throw notFound('Comprobante');
      return doc.series === null ? ensureNumbered(tx, ctx, doc) : doc;
    });
    if (isBoletaFamily(found)) return sendThroughSummary(ctx, found);
  }
  return sendSingle(ctx, docId);
}

const outcomeOf = (ctx: Ctx, id: string, sent: boolean) => withTenant(ctx.tenantId, async (tx) => {
  const d = await tx.electronicDocument.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id } });
  return { id, status: d.status, detail: d.detail, sent } satisfies SendOutcome;
});

/** Una boleta (o su nota) se informa en un Resumen Diario, aunque sea ella sola. */
async function sendThroughSummary(ctx: Ctx, doc: { id: string; status: string; detail: string; batchId: string | null }): Promise<SendOutcome> {
  if (FINAL.includes(doc.status)) return { id: doc.id, status: doc.status, detail: doc.detail, sent: false };
  if (doc.batchId) {
    await sendThenPoll(ctx, doc.batchId);
    return outcomeOf(ctx, doc.id, true);
  }
  const created = await createSummaries(ctx, { includeToday: true, only: [doc.id] });
  if (created.blocked) {
    await withTenant(ctx.tenantId, (tx) => tx.electronicDocument.updateMany({ where: { tenantId: ctx.tenantId, id: doc.id }, data: { detail: created.blocked } }));
    return outcomeOf(ctx, doc.id, false);
  }
  for (const id of created.ids) await sendThenPoll(ctx, id);
  const result = await outcomeOf(ctx, doc.id, false);
  return { ...result, sent: ACCEPTED.includes(result.status) || result.status === 'REJECTED' || result.status === 'IN_BATCH' };
}

async function sendSingle(ctx: Ctx, docId: string): Promise<SendOutcome> {
  const choice = chooseProvider();

  // Fase 1: reservar el envío y firmar (transacción corta; la llamada de red va fuera).
  const prepared = await withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, sendLock(ctx, docId));
    let doc = await tx.electronicDocument.findFirst({ where: { tenantId: ctx.tenantId, id: docId } });
    if (!doc) throw notFound('Comprobante');
    const skip = (status: string, detail: string) => ({ skip: { id: docId, status, detail, sent: false } satisfies SendOutcome });
    if (FINAL.includes(doc.status) || doc.status === 'IN_BATCH') return skip(doc.status, doc.detail);
    if (doc.status === 'SENDING' && doc.lastAttemptAt && Date.now() - doc.lastAttemptAt.getTime() < SENDING_TIMEOUT_MS) throw conflict('El comprobante se está enviando');
    const block = async (reason: string) => {
      await tx.electronicDocument.update({ where: { id: docId }, data: { detail: reason } });
      return skip(doc!.status, reason);
    };

    if (doc.docType === '07') {
      const original = await tx.electronicDocument.findFirst({ where: { tenantId: ctx.tenantId, id: doc.refDocumentId ?? '' }, select: { status: true } });
      if (!original || original.status === 'REJECTED' || original.status === 'VOIDED') {
        await tx.electronicDocument.update({ where: { id: doc.id }, data: { status: 'VOIDED', detail: 'No se envía: el comprobante original no fue aceptado.', nextAttemptAt: null } });
        return skip('VOIDED', 'No se envía: el comprobante original no fue aceptado.');
      }
      if (!ACCEPTED.includes(original.status)) return block('Se enviará cuando el comprobante original esté aceptado.');
    } else {
      const sale = await tx.sale.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id: doc.saleId }, select: { status: true } });
      // Venta anulada que nunca salió: no se declara. Si pudo haber llegado, se aclara reenviando lo mismo y luego se anula.
      if (sale.status === 'VOIDED' && !(doc.attempts > 0 && doc.xmlLocked)) {
        await tx.electronicDocument.update({ where: { id: doc.id }, data: { status: 'VOIDED', detail: 'No se envió: la venta fue anulada.', nextAttemptAt: null } });
        return skip('VOIDED', 'No se envió: la venta fue anulada.');
      }
    }

    const environment = (await tx.sunatConfig.findUnique({ where: { tenantId: ctx.tenantId }, select: { environment: true } }))?.environment === 'PRODUCCION' ? 'PRODUCCION' as const : 'BETA' as const;
    const facts = fiscalStatus(await loadFiscalFacts(tx, ctx));
    const blockedBy = !facts.ready ? facts.message : !choice.provider ? choice.reason : choice.provider.blocked?.(environment) || supportBlock(ctx, environment);
    if (blockedBy) return block(blockedBy);

    if (doc.series === null || doc.number === null) doc = await ensureNumbered(tx, ctx, doc);

    const provider = choice.provider!;
    const submission: Submission = {};
    let payload: InvoiceDocument;
    try {
      payload = await buildPayload(tx, ctx, doc.id);
      if (provider.signs) {
        const loaded = await loadIssuer(tx, ctx);
        // Si pudo haber llegado a SUNAT, se reenvían los mismos bytes; si no, se genera con los datos actuales.
        submission.signed = doc.xmlLocked && doc.xml && doc.xmlName && doc.hash
          ? { name: doc.xmlName, xml: doc.xml, hash: doc.hash }
          : loaded.sign(sunatFileName(payload), payload.type === '07' ? buildCreditNoteXml(payload) : buildInvoiceXml(payload));
        if (provider.mode === 'sunat') submission.sol = loaded.sol();
      }
    } catch (e) {
      if (!(e instanceof AppError)) console.error(e);
      return block(e instanceof AppError ? e.message : 'No se pudo generar o firmar el XML. Revisa el certificado.');
    }

    await tx.electronicDocument.update({
      where: { id: doc.id },
      data: {
        status: 'SENDING', attempts: { increment: 1 }, lastAttemptAt: new Date(), providerMode: provider.mode, environment, xmlLocked: true,
        taxable: payload.totals.taxable, igv: payload.totals.igv, total: payload.totals.total,
        ...(submission.signed ? { xml: submission.signed.xml, xmlName: submission.signed.name, hash: submission.signed.hash } : {}),
      },
    });
    return { payload, submission, attempts: doc.attempts + 1, label: formatDocNumber(doc.series!, doc.number!) };
  });
  if ('skip' in prepared) return prepared.skip!;

  // Fase 2: llamada al proveedor.
  let result: ProviderResult | null = null;
  let failure: unknown = null;
  try {
    result = await choice.provider!.send(prepared.payload, prepared.submission);
  } catch (e) {
    failure = e;
    if (!(e instanceof ProviderUnavailable || e instanceof ProviderRejectedXml || e instanceof ProviderDuplicate)) console.error(e);
  }

  // Fase 3: registrar el resultado.
  return withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, sendLock(ctx, docId));
    const { label, attempts } = prepared;
    if (!result) {
      const known = failure instanceof ProviderUnavailable || failure instanceof ProviderRejectedXml || failure instanceof ProviderDuplicate;
      const detail = known ? (failure as Error).message : `Error inesperado al enviar: ${failure instanceof Error ? failure.message : 'desconocido'}`;
      // Formato rechazado o número duplicado no se arreglan reintentando solos.
      const manual = failure instanceof ProviderRejectedXml || failure instanceof ProviderDuplicate;
      const wait = manual ? undefined : RETRY_MINUTES[attempts - 1];
      await tx.electronicDocument.update({
        where: { id: docId },
        data: { status: 'ERROR', detail, nextAttemptAt: wait ? new Date(Date.now() + wait * 60_000) : null, ...(failure instanceof ProviderRejectedXml ? { xmlLocked: false } : {}) },
      });
      if (!wait) await notice(tx, ctx.tenantId, 'FISCAL_ERROR', `El comprobante ${label} no se envió y requiere revisión: ${detail}`, null, { documentId: docId });
      return { id: docId, status: 'ERROR', detail, sent: false };
    }
    const detail = result.cdrMessage || (result.outcome === 'REJECTED' ? 'Rechazado por el proveedor' : 'Aceptado');
    await tx.electronicDocument.update({
      where: { id: docId },
      data: {
        status: result.outcome, detail, cdrCode: result.cdrCode, cdrMessage: result.cdrMessage, observations: result.observations, ticket: result.ticket ?? null,
        ...(result.hash ? { hash: result.hash } : {}), cdr: result.cdrZip ?? null, simulated: result.simulated, nextAttemptAt: null,
        acceptedAt: result.outcome === 'REJECTED' ? null : new Date(),
      },
    });
    await audit(tx, ctx, 'fiscal.send', 'ElectronicDocument', docId, { label, outcome: result.outcome, cdrCode: result.cdrCode, simulated: result.simulated, environment: prepared.payload.environment, attempts });
    await afterResult(tx, ctx, docId, result.outcome !== 'REJECTED');
    if (result.outcome === 'REJECTED') {
      await notice(tx, ctx.tenantId, 'FISCAL_REJECTED', `El comprobante ${label} fue rechazado: ${detail}`, null, { documentId: docId });
    }
    return { id: docId, status: result.outcome, detail, sent: true };
  });
}

/**
 * Procesa todo lo pendiente de un negocio: tickets abiertos, comprobantes individuales, resúmenes y bajas.
 * La tarea programada usa `includeToday: false` para dejar las boletas del día en curso para el siguiente resumen.
 */
export async function dispatchPending(ctx: Ctx, limit = 20, options: { includeToday?: boolean; budgetMs?: number } = {}) {
  needFiscalAdmin(ctx);
  const deadline = Date.now() + (options.budgetMs ?? 45_000);
  const withBatches = !!chooseProvider().provider?.batches;
  const batches: BatchOutcome[] = [];
  let blocked = '';
  if (withBatches) {
    batches.push(...await processOpenBatches(ctx, deadline));
    // Boletas de versiones anteriores sin numerar: se completan para que entren en un resumen.
    await withTenant(ctx.tenantId, async (tx) => {
      const legacy = await tx.electronicDocument.findMany({ where: { tenantId: ctx.tenantId, docType: '03', series: null, status: 'QUEUED' }, orderBy: { createdAt: 'asc' }, take: 100 });
      for (const doc of legacy) await ensureNumbered(tx, ctx, doc);
    });
  }

  const ids = await withTenant(ctx.tenantId, (tx) => tx.electronicDocument.findMany({
    where: {
      tenantId: ctx.tenantId, batchId: null,
      OR: [
        { status: 'QUEUED' },
        // Sin fecha de próximo intento = agotado o requiere revisión: solo reintento manual.
        { status: 'ERROR', nextAttemptAt: { lte: new Date() } },
        { status: 'SENDING', lastAttemptAt: { lt: new Date(Date.now() - SENDING_TIMEOUT_MS) } },
      ],
      // Con resúmenes disponibles, las boletas y sus notas no van una a una.
      ...(withBatches ? { NOT: { OR: [{ docType: '03' }, { docType: '07', series: { startsWith: 'B' } }] } } : {}),
    },
    orderBy: { createdAt: 'asc' }, take: Math.min(limit, 100), select: { id: true },
  }));
  const results: SendOutcome[] = [];
  for (const { id } of ids) {
    if (Date.now() > deadline) break;
    try { results.push(await sendDocument(ctx, id)); } catch (e) {
      if (!(e instanceof AppError)) throw e;
      results.push({ id, status: 'ERROR', detail: e.message, sent: false });
    }
  }

  if (withBatches && Date.now() <= deadline) {
    // Las bajas se generan después de enviar: así incluyen lo que se acaba de aceptar.
    for (const create of [() => createSummaries(ctx, { includeToday: options.includeToday ?? true }), () => createVoided(ctx)]) {
      const created = await create();
      blocked ||= created.blocked;
      for (const id of created.ids) if (Date.now() <= deadline) batches.push(await sendThenPoll(ctx, id));
    }
  }
  const mode = chooseProvider();
  return {
    processed: results.length + batches.length, sent: results.filter((r) => r.sent).length + batches.filter((b) => b.status !== 'ERROR' && b.status !== 'QUEUED').length,
    results, batches, providerReady: !!mode.provider, providerNote: mode.provider ? blocked || mode.provider.mode : mode.reason,
  };
}

export const documentIdInput = z.object({ id: z.string() });

export async function listDocuments(ctx: Ctx) {
  needFiscalAdmin(ctx);
  return withTenant(ctx.tenantId, async (tx) => {
    const docs = await tx.electronicDocument.findMany({ where: { tenantId: ctx.tenantId }, orderBy: { createdAt: 'desc' }, take: 200, omit: { xml: true, cdr: true } });
    const withFiles = await tx.electronicDocument.findMany({ where: { tenantId: ctx.tenantId, id: { in: docs.map((d) => d.id) }, cdr: { not: null } }, select: { id: true } });
    const sales = await tx.sale.findMany({ where: { tenantId: ctx.tenantId, id: { in: docs.map((d) => d.saleId) } }, select: { id: true, series: true, number: true, status: true } });
    const refs = await tx.electronicDocument.findMany({ where: { tenantId: ctx.tenantId, id: { in: docs.map((d) => d.refDocumentId).filter((x): x is string => !!x) } }, select: { id: true, series: true, number: true } });
    const notes = await tx.electronicDocument.groupBy({ by: ['refDocumentId'], where: { tenantId: ctx.tenantId, refDocumentId: { in: docs.map((d) => d.id) }, status: { notIn: ['REJECTED', 'VOIDED'] } }, _sum: { total: true } });
    return docs.map((d) => {
      const sale = sales.find((s) => s.id === d.saleId);
      const ref = refs.find((r) => r.id === d.refDocumentId);
      const stale = d.status === 'SENDING' && !!d.lastAttemptAt && Date.now() - d.lastAttemptAt.getTime() >= SENDING_TIMEOUT_MS;
      const credited = Number(notes.find((n) => n.refDocumentId === d.id)?._sum.total ?? 0);
      const accepted = ACCEPTED.includes(d.status) && d.docType !== '07';
      return {
        id: d.id, label: d.series && d.number ? formatDocNumber(d.series, d.number) : 'Sin numerar', docType: d.docType, status: d.status, detail: d.detail,
        buyerName: d.buyerName, buyerDocNumber: d.buyerDocNumber, total: Number(d.total), attempts: d.attempts, simulated: d.simulated,
        cdrCode: d.cdrCode, observations: d.observations as string[], nextAttemptAt: d.nextAttemptAt?.toISOString() ?? null, createdAt: d.createdAt.toISOString(),
        environment: d.providerMode === 'sunat' ? d.environment : null, hash: d.hash, hasXml: !!d.xmlName, hasCdr: withFiles.some((x) => x.id === d.id),
        canSend: d.status === 'QUEUED' || d.status === 'ERROR' || stale, saleVoided: sale?.status === 'VOIDED',
        sale: sale ? receiptNumber(sale.series, sale.number) : '',
        refLabel: ref?.series && ref.number ? formatDocNumber(ref.series, ref.number) : null, reasonText: d.reasonText,
        annulment: d.annulment, annulmentKind: d.annulmentKind,
        canCredit: accepted && sale?.status !== 'VOIDED' && d.annulment === 'NONE' && Number(d.total) - credited > 0.004,
        canAnnul: accepted && sale?.status === 'VOIDED' && (d.annulment === 'NONE' || d.annulment === 'FAILED'),
        available: Math.round((Number(d.total) - credited) * 100) / 100,
      };
    });
  });
}

/** XML firmado o constancia CDR de un comprobante: el emisor debe conservarlos. */
export async function documentFile(ctx: Ctx, docId: string, kind: 'xml' | 'cdr') {
  needFiscalAdmin(ctx);
  const doc = await withTenant(ctx.tenantId, (tx) => tx.electronicDocument.findFirst({ where: { tenantId: ctx.tenantId, id: docId } }));
  if (!doc) throw notFound('Comprobante');
  if (kind === 'xml') {
    if (!doc.xml || !doc.xmlName) throw notFound('XML');
    return { name: `${doc.xmlName}.xml`, type: 'application/xml', data: Buffer.from(doc.xml, 'utf8') };
  }
  if (!doc.cdr || !doc.xmlName) throw notFound('Constancia');
  return { name: `R-${doc.xmlName}.zip`, type: 'application/zip', data: Buffer.from(doc.cdr, 'base64') };
}
