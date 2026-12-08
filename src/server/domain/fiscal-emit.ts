/**
 * Tubería de comprobantes electrónicos: encolar al vender (sin contactar a nadie), firmar y enviar después, y registrar
 * la constancia. La venta, la caja y la cola sin conexión nunca dependen del envío.
 */
import { z } from 'zod';
import { audit } from '../audit';
import { need, needFeature, type Ctx } from '../context';
import { lock, withTenant, type Tx } from '../db';
import { AppError, conflict, notFound } from '../errors';
import { FISCAL_DOCS, fiscalStatus, type FiscalDoc } from '@/shared/fiscal';
import { DEFAULT_SERIES, fiscalAmounts, formatDocNumber, resolveBuyer } from '@/shared/fiscal-docs';
import { receiptNumber } from '@/shared/codes';
import { todayISO } from '@/shared/stock';
import { assertUsableCertificate, loadCertificate } from '../sunat/certificate';
import { decryptSecret } from '../sunat/crypto';
import { chooseProvider, ProviderDuplicate, ProviderRejectedXml, ProviderUnavailable, type InvoiceDocument, type ProviderResult, type Submission } from '../sunat/provider';
import { signXml } from '../sunat/sign';
import { buildInvoiceXml, sunatFileName } from '../sunat/ubl';
import { loadFiscalFacts } from './fiscal';
import { notice } from './stock';

/** Esperas entre reintentos (minutos); tras agotarlas queda en ERROR para reintento manual. */
export const RETRY_MINUTES = [1, 5, 15, 60, 180, 360, 360, 360];
const SENDING_TIMEOUT_MS = 5 * 60_000;
const FINAL = ['ACCEPTED', 'ACCEPTED_OBS', 'REJECTED', 'VOIDED'];
const ACCEPTED = ['ACCEPTED', 'ACCEPTED_OBS'];

const sendLock = (ctx: Ctx, id: string) => `fiscal-send:${ctx.tenantId}:${id}`;
const day = (d: Date) => d.toISOString().slice(0, 10);

/** Correlativo siguiente de una serie (sin saltos entre comprobantes encolados). */
async function nextNumber(tx: Tx, ctx: Ctx, series: string) {
  await lock(tx, `fiscal-number:${ctx.tenantId}:${series}`);
  const key = `sunat:${series}`;
  const row = await tx.counter.upsert({ where: { tenantId_key: { tenantId: ctx.tenantId, key } }, create: { tenantId: ctx.tenantId, key, value: 1 }, update: { value: { increment: 1 } } });
  return row.value;
}

async function seriesFor(tx: Tx, ctx: Ctx, doc: FiscalDoc) {
  const c = await tx.sunatConfig.findUnique({ where: { tenantId: ctx.tenantId }, select: { boletaSeries: true, facturaSeries: true } });
  return doc === 'FACTURA' ? c?.facturaSeries ?? DEFAULT_SERIES.FACTURA : c?.boletaSeries ?? DEFAULT_SERIES.BOLETA;
}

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
      tenantId: ctx.tenantId, saleId: input.sale.id, branchId: input.sale.branchId, docType: FISCAL_DOCS[input.fiscalDoc].code, series, number,
      issueDate: new Date(`${issueDate}T00:00:00Z`), buyerDocType: buyer.buyer.docType, buyerDocNumber: buyer.buyer.docNumber, buyerName: buyer.buyer.name,
      taxable: amounts.taxable, igv: amounts.igv, total: amounts.total, detail: 'En cola para enviar a SUNAT',
    },
    select: { id: true },
  });
  return { ok: true, id: doc.id, label: formatDocNumber(series, number) };
}

/**
 * Al anular o devolver una venta: lo que nunca se envió deja de enviarse; lo que SUNAT ya tiene (o pudo recibir)
 * exige un trámite que este sistema no hace (nota de crédito o comunicación de baja) y se avisa al supervisor.
 */
export async function onSaleReversed(tx: Tx, ctx: Ctx, sale: { id: string; branchId: string; series: string; number: number }, kind: 'void' | 'return') {
  const found = await tx.electronicDocument.findFirst({ where: { tenantId: ctx.tenantId, saleId: sale.id }, select: { id: true } });
  if (!found) return;
  await lock(tx, sendLock(ctx, found.id));
  const doc = await tx.electronicDocument.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id: found.id } });
  if (doc.status === 'REJECTED' || doc.status === 'VOIDED') return;
  const mayExist = ACCEPTED.includes(doc.status) || doc.status === 'SENDING' || doc.status === 'SENT' || (doc.attempts > 0 && doc.xmlLocked);
  if (!mayExist && kind === 'void') {
    await tx.electronicDocument.update({ where: { id: doc.id }, data: { status: 'VOIDED', detail: 'No se envió: la venta fue anulada.', nextAttemptAt: null } });
    return;
  }
  const label = doc.series && doc.number ? formatDocNumber(doc.series, doc.number) : 'sin numerar';
  const action = !mayExist ? 'Aún no se envió: se enviará por el importe original; la devolución requerirá una nota de crédito.'
    : kind === 'void' ? 'Requiere comunicación de baja o nota de crédito en SUNAT (trámite manual).' : 'Requiere una nota de crédito en SUNAT (trámite manual).';
  await notice(tx, ctx.tenantId, 'FISCAL_REVERSAL', `Venta ${receiptNumber(sale.series, sale.number)} ${kind === 'void' ? 'anulada' : 'con devolución'}, comprobante ${label}. ${action}`, sale.branchId, { saleId: sale.id, documentId: doc.id });
}

export interface SendOutcome { id: string; status: string; detail: string; sent: boolean }

/** Hora de Perú (HH:mm:ss) de un instante. */
const limaTime = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Lima', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(d);

export async function buildPayload(tx: Tx, ctx: Ctx, docId: string): Promise<InvoiceDocument> {
  const doc = await tx.electronicDocument.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id: docId } });
  const config = await tx.sunatConfig.findUniqueOrThrow({ where: { tenantId: ctx.tenantId } });
  const settings = await tx.tenantSettings.findUniqueOrThrow({ where: { tenantId: ctx.tenantId } });
  const items = await tx.saleItem.findMany({ where: { tenantId: ctx.tenantId, saleId: doc.saleId }, orderBy: { id: 'asc' } });
  const variants = await tx.variant.findMany({ where: { tenantId: ctx.tenantId, id: { in: items.map((i) => i.variantId) } }, select: { id: true, sku: true } });
  const sale = await tx.sale.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id: doc.saleId } });
  const amounts = fiscalAmounts(items.map((i) => ({ quantity: Number(i.quantity), total: Number(i.total) })));

  let payment: InvoiceDocument['payment'] = { type: 'Contado' };
  const owed = doc.docType === '01' ? await tx.receivable.findFirst({ where: { tenantId: ctx.tenantId, saleId: doc.saleId } }) : null;
  if (owed) {
    const installments = await tx.receivableInstallment.findMany({ where: { tenantId: ctx.tenantId, receivableId: owed.id }, orderBy: { number: 'asc' } });
    if (!installments.length || installments.some((i) => !i.dueDate)) throw new AppError('La factura al crédito no tiene fechas de cuota: no se puede declarar.');
    payment = { type: 'Credito', amount: Number(owed.principal), installments: installments.map((i) => ({ amount: Number(i.amount), dueDate: day(i.dueDate!) })) };
  }

  return {
    idempotencyKey: `${ctx.tenantId}:${doc.series}-${doc.number}`, environment: config.environment === 'PRODUCCION' ? 'PRODUCCION' : 'BETA',
    issuer: { ruc: config.ruc, legalName: (config.legalName || settings.legalName).trim(), address: config.address, ubigeo: config.ubigeo, email: config.contactEmail },
    type: doc.docType === '01' ? '01' : '03', series: doc.series!, number: doc.number!,
    issueDate: day(doc.issueDate ?? sale.occurredAt), issueTime: limaTime(sale.occurredAt), currency: doc.currency,
    buyer: { docType: doc.buyerDocType, docNumber: doc.buyerDocNumber, name: doc.buyerName || 'CLIENTES VARIOS' },
    items: items.map((i, k) => ({
      sku: variants.find((v) => v.id === i.variantId)?.sku ?? '', description: i.description, quantity: Number(i.quantity), unitPrice: Number(i.unitPrice), total: Number(i.total),
      taxable: amounts.lines[k].taxable, igv: amounts.lines[k].igv, unitValue: amounts.lines[k].unitValue, unitPriceWithTax: amounts.lines[k].unitPrice,
    })),
    totals: { taxable: amounts.taxable, igv: amounts.igv, total: amounts.total },
    payment,
  };
}

/** Genera y firma el XML con el certificado guardado del negocio, comprobando vigencia y RUC. */
async function signForTenant(tx: Tx, ctx: Ctx, payload: InvoiceDocument) {
  const config = await tx.sunatConfig.findUniqueOrThrow({ where: { tenantId: ctx.tenantId } });
  if (!payload.issuer.legalName) throw new AppError('Completa la razón social del emisor (Configuración → SUNAT).');
  const certificate = loadCertificate(decryptSecret(config.certificateEnc), decryptSecret(config.certPasswordEnc));
  assertUsableCertificate(certificate, config.ruc);
  const signed = signXml(buildInvoiceXml(payload), certificate);
  return { name: sunatFileName(payload), ...signed };
}

/**
 * Envía un comprobante. Seguro ante repeticiones: uno ya aceptado o rechazado no se vuelve a enviar, el número no
 * cambia entre intentos y, si no se supo el resultado, se reenvía exactamente el mismo XML firmado.
 */
export async function sendDocument(ctx: Ctx, docId: string): Promise<SendOutcome> {
  need(ctx, 'settings.manage');
  needFeature(ctx, 'sunat');
  const choice = chooseProvider();

  // Fase 1: reservar el envío y firmar (transacción corta; la llamada de red va fuera).
  const prepared = await withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, sendLock(ctx, docId));
    let doc = await tx.electronicDocument.findFirst({ where: { tenantId: ctx.tenantId, id: docId } });
    if (!doc) throw notFound('Comprobante');
    const skip = (status: string, detail: string) => ({ skip: { id: docId, status, detail, sent: false } satisfies SendOutcome });
    if (FINAL.includes(doc.status)) return skip(doc.status, doc.detail);
    if (doc.status === 'SENDING' && doc.lastAttemptAt && Date.now() - doc.lastAttemptAt.getTime() < SENDING_TIMEOUT_MS) throw conflict('El comprobante se está enviando');

    const sale = await tx.sale.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id: doc.saleId }, select: { status: true } });
    if (sale.status === 'VOIDED') {
      const unknown = doc.attempts > 0 && doc.xmlLocked;
      const status = unknown ? 'ERROR' : 'VOIDED';
      const detail = unknown ? 'La venta se anuló y no se sabe si el envío anterior llegó: verifícalo en SUNAT.' : 'No se envió: la venta fue anulada.';
      await tx.electronicDocument.update({ where: { id: doc.id }, data: { status, detail, nextAttemptAt: null } });
      return skip(status, detail);
    }

    const environment = (await tx.sunatConfig.findUnique({ where: { tenantId: ctx.tenantId } }))?.environment === 'PRODUCCION' ? 'PRODUCCION' as const : 'BETA' as const;
    const facts = fiscalStatus(await loadFiscalFacts(tx, ctx));
    const blockedBy = !facts.ready ? facts.message : !choice.provider ? choice.reason : choice.provider.blocked?.(environment) ?? '';
    const block = async (reason: string) => {
      await tx.electronicDocument.update({ where: { id: docId }, data: { detail: reason } });
      return skip(doc!.status, reason);
    };
    if (blockedBy) return block(blockedBy);
    // En soporte se prueba en Beta: emitir comprobantes reales en nombre del negocio le corresponde al propio negocio.
    if (ctx.support && environment === 'PRODUCCION') return block('En modo soporte no se envían comprobantes a Producción: lo hace el propio negocio.');

    if (doc.series === null || doc.number === null) {
      // Fila de una versión anterior: se numera ahora.
      const series = await seriesFor(tx, ctx, doc.docType === '01' ? 'FACTURA' : 'BOLETA');
      doc = await tx.electronicDocument.update({ where: { id: doc.id }, data: { series, number: await nextNumber(tx, ctx, series) } });
    }

    const provider = choice.provider!;
    const submission: Submission = {};
    let payload: InvoiceDocument;
    try {
      payload = await buildPayload(tx, ctx, doc.id);
      if (provider.signs) {
        // Si pudo haber llegado a SUNAT, se reenvían los mismos bytes; si no, se genera con los datos actuales.
        submission.signed = doc.xmlLocked && doc.xml && doc.xmlName && doc.hash ? { name: doc.xmlName, xml: doc.xml, hash: doc.hash } : await signForTenant(tx, ctx, payload);
      }
      if (provider.mode === 'sunat') {
        const config = await tx.sunatConfig.findUniqueOrThrow({ where: { tenantId: ctx.tenantId } });
        submission.sol = { username: `${config.ruc}${config.solUser}`, password: decryptSecret(config.solPasswordEnc) };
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
    if (result.outcome === 'REJECTED') {
      await notice(tx, ctx.tenantId, 'FISCAL_REJECTED', `El comprobante ${label} fue rechazado: ${detail}`, null, { documentId: docId });
    }
    return { id: docId, status: result.outcome, detail, sent: true };
  });
}

/** Procesa los comprobantes en cola, los que ya pueden reintentarse y los envíos que quedaron a medias. */
export async function dispatchPending(ctx: Ctx, limit = 20) {
  need(ctx, 'settings.manage');
  needFeature(ctx, 'sunat');
  const ids = await withTenant(ctx.tenantId, (tx) => tx.electronicDocument.findMany({
    where: {
      tenantId: ctx.tenantId,
      OR: [
        { status: 'QUEUED' },
        // Sin fecha de próximo intento = agotado o requiere revisión: solo reintento manual.
        { status: 'ERROR', nextAttemptAt: { lte: new Date() } },
        { status: 'SENDING', lastAttemptAt: { lt: new Date(Date.now() - SENDING_TIMEOUT_MS) } },
      ],
    },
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
    const docs = await tx.electronicDocument.findMany({ where: { tenantId: ctx.tenantId }, orderBy: { createdAt: 'desc' }, take: 200, omit: { xml: true, cdr: true } });
    const withFiles = await tx.electronicDocument.findMany({ where: { tenantId: ctx.tenantId, id: { in: docs.map((d) => d.id) }, cdr: { not: null } }, select: { id: true } });
    const sales = await tx.sale.findMany({ where: { tenantId: ctx.tenantId, id: { in: docs.map((d) => d.saleId) } }, select: { id: true, series: true, number: true, status: true } });
    return docs.map((d) => {
      const sale = sales.find((s) => s.id === d.saleId);
      const stale = d.status === 'SENDING' && !!d.lastAttemptAt && Date.now() - d.lastAttemptAt.getTime() >= SENDING_TIMEOUT_MS;
      return {
        id: d.id, label: d.series && d.number ? formatDocNumber(d.series, d.number) : 'Sin numerar', docType: d.docType, status: d.status, detail: d.detail,
        buyerName: d.buyerName, buyerDocNumber: d.buyerDocNumber, total: Number(d.total), attempts: d.attempts, simulated: d.simulated,
        cdrCode: d.cdrCode, observations: d.observations as string[], nextAttemptAt: d.nextAttemptAt?.toISOString() ?? null, createdAt: d.createdAt.toISOString(),
        environment: d.providerMode === 'sunat' ? d.environment : null, hash: d.hash, hasXml: !!d.xmlName, hasCdr: withFiles.some((x) => x.id === d.id),
        canSend: d.status === 'QUEUED' || d.status === 'ERROR' || stale, saleVoided: sale?.status === 'VOIDED',
        sale: sale ? receiptNumber(sale.series, sale.number) : '',
      };
    });
  });
}

/** XML firmado o constancia CDR de un comprobante: el emisor debe conservarlos. */
export async function documentFile(ctx: Ctx, docId: string, kind: 'xml' | 'cdr') {
  need(ctx, 'settings.manage');
  needFeature(ctx, 'sunat');
  const doc = await withTenant(ctx.tenantId, (tx) => tx.electronicDocument.findFirst({ where: { tenantId: ctx.tenantId, id: docId } }));
  if (!doc) throw notFound('Comprobante');
  if (kind === 'xml') {
    if (!doc.xml || !doc.xmlName) throw notFound('XML');
    return { name: `${doc.xmlName}.xml`, type: 'application/xml', data: Buffer.from(doc.xml, 'utf8') };
  }
  if (!doc.cdr || !doc.xmlName) throw notFound('Constancia');
  return { name: `R-${doc.xmlName}.zip`, type: 'application/zip', data: Buffer.from(doc.cdr, 'base64') };
}
