/**
 * Resumen Diario de boletas (y de sus notas y anulaciones) y Comunicación de Baja. Son envíos asíncronos: se genera y
 * firma el XML una sola vez, se envía, SUNAT devuelve un ticket y la constancia se consulta después.
 */
import { randomUUID } from 'node:crypto';
import { fiscalStatus } from '@/shared/fiscal';
import { todayISO } from '@/shared/stock';
import { audit } from '../audit';
import type { Ctx } from '../context';
import { lock, withTenant, type Tx } from '../db';
import { AppError, notFound } from '../errors';
import { buildSummaryXml, buildVoidedXml } from '../sunat/batches';
import { chooseProvider, ProviderRejectedXml, ProviderUnavailable, type Batch, type ProviderResult } from '../sunat/provider';
import { ACCEPTED, afterResult, day, dbDate, loadIssuer, needFiscalAdmin, RETRY_MINUTES, SENDING_TIMEOUT_MS, sendLock, supportBlock } from './fiscal-common';
import { loadFiscalFacts } from './fiscal';
import { withinVoidWindow, createCreditNote } from './fiscal-annul';
import { buildPayload } from './fiscal-payload';
import { buildCreditNoteXml, buildInvoiceXml, sunatFileName } from '../sunat/ubl';
import { notice } from './stock';

/** Máximo de líneas por resumen o baja. */
const MAX_LINES = 500;
const POLL_AFTER_MS = 2 * 60_000;

type Doc = Awaited<ReturnType<Tx['electronicDocument']['findFirstOrThrow']>>;
export interface BatchOutcome { id: string; name: string; status: string; detail: string }

const originalsOf = async (tx: Tx, ctx: Ctx, docs: Doc[]) => {
  const ids = docs.map((d) => d.refDocumentId).filter((x): x is string => !!x);
  return new Map((await tx.electronicDocument.findMany({ where: { tenantId: ctx.tenantId, id: { in: ids } } })).map((d) => [d.id, d]));
};

/** Una nota solo se declara cuando su comprobante está aceptado; si este no llegará, la nota se descarta. */
async function readyNotes(tx: Tx, ctx: Ctx, docs: Doc[]) {
  const originals = await originalsOf(tx, ctx, docs);
  const ready: { doc: Doc; original?: Doc }[] = [];
  for (const doc of docs) {
    if (doc.docType !== '07') { ready.push({ doc }); continue; }
    const original = originals.get(doc.refDocumentId ?? '');
    if (original && ACCEPTED.includes(original.status)) ready.push({ doc, original });
    else if (!original || original.status === 'REJECTED' || original.status === 'VOIDED') {
      await tx.electronicDocument.update({ where: { id: doc.id }, data: { status: 'VOIDED', detail: 'No se envía: el comprobante original no fue aceptado.', nextAttemptAt: null } });
    }
  }
  return ready;
}

/** Boletas y notas de boletas (familia «B»): lo que va por Resumen Diario. */
const boletaFamily = { OR: [{ docType: '03' }, { docType: '07', series: { startsWith: 'B' } }] };

async function nextName(tx: Tx, ctx: Ctx, prefix: 'RC' | 'RA', today: string) {
  const stamp = today.replaceAll('-', '');
  const key = `sunat:${prefix}:${stamp}`;
  const row = await tx.counter.upsert({ where: { tenantId_key: { tenantId: ctx.tenantId, key } }, create: { tenantId: ctx.tenantId, key, value: 1 }, update: { value: { increment: 1 } } });
  return `${prefix}-${stamp}-${row.value}`;
}

interface Candidate { doc: Doc; action: 'ADD' | 'VOID'; original?: Doc }

/** Genera, firma y guarda un resumen o baja y deja sus documentos esperando. */
async function createBatch(tx: Tx, ctx: Ctx, kind: 'SUMMARY' | 'VOID', referenceDate: string, group: Candidate[], mode: string) {
  const { issuer, environment, sign } = await loadIssuer(tx, ctx).then((s) => ({ issuer: s.issuer, environment: s.environment, sign: s.sign.bind(s) }));
  const today = todayISO();
  const name = await nextName(tx, ctx, kind === 'SUMMARY' ? 'RC' : 'RA', today);
  const head = { idempotencyKey: `${ctx.tenantId}:${name}`, environment, issuer: { ruc: issuer.ruc, legalName: issuer.legalName }, name, issueDate: today, referenceDate, currency: 'PEN' };
  const batch: Batch = kind === 'SUMMARY'
    ? {
        ...head, kind,
        lines: group.map(({ doc, action, original }) => ({
          type: doc.docType === '07' ? '07' as const : '03' as const, id: `${doc.series}-${doc.number}`, action,
          buyer: { docType: doc.buyerDocType, docNumber: doc.buyerDocNumber }, total: Number(doc.total), taxable: Number(doc.taxable), igv: Number(doc.igv),
          ...(original ? { ref: { id: `${original.series}-${original.number}`, type: '03' as const } } : {}),
        })),
      }
    : { ...head, kind, lines: group.map(({ doc }) => ({ type: doc.docType === '07' ? '07' as const : '01' as const, series: doc.series!, number: doc.number!, reason: doc.annulmentReason || 'Anulación de la operación' })) };
  const signed = sign(`${issuer.ruc}-${name}`, batch.kind === 'SUMMARY' ? buildSummaryXml(batch) : buildVoidedXml(batch));
  const row = await tx.electronicBatch.create({
    data: {
      id: randomUUID(), tenantId: ctx.tenantId, kind, name, referenceDate: dbDate(referenceDate), issueDate: dbDate(today), environment, providerMode: mode,
      xml: signed.xml, hash: signed.hash, detail: 'Generado, pendiente de envío',
    },
    select: { id: true },
  });
  await tx.electronicBatchLine.createMany({ data: group.map((g, i) => ({ tenantId: ctx.tenantId, batchId: row.id, documentId: g.doc.id, action: g.action, line: i + 1 })) });
  for (const { doc, action } of group) {
    // Cada boleta y su nota conservan su propio XML firmado (y su hash para la representación impresa).
    let own = {};
    if (action === 'ADD') {
      try {
        const payload = await buildPayload(tx, ctx, doc.id);
        const file = sign(sunatFileName(payload), payload.type === '07' ? buildCreditNoteXml(payload) : buildInvoiceXml(payload));
        own = { xml: file.xml, xmlName: file.name, hash: file.hash };
      } catch (e) {
        // No impide informar la boleta en el resumen.
        if (!(e instanceof AppError)) throw e;
      }
    }
    await tx.electronicDocument.update({
      where: { id: doc.id },
      data: action === 'ADD'
        ? { ...own, status: 'IN_BATCH', batchId: row.id, environment, providerMode: mode, detail: `En ${name}`, nextAttemptAt: null, attempts: { increment: 1 }, lastAttemptAt: new Date() }
        : { annulment: 'SENT', batchId: row.id },
    });
  }
  return row.id;
}

function chunks<T>(list: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
}

/** Por qué no se puede generar un resumen o baja ahora ('' = se puede). */
async function blockedReason(tx: Tx, ctx: Ctx) {
  const choice = chooseProvider();
  const facts = fiscalStatus(await loadFiscalFacts(tx, ctx));
  if (!facts.ready) return facts.message;
  if (!choice.provider) return choice.reason;
  if (!choice.provider.batches) return 'El proveedor configurado no admite resúmenes ni comunicaciones de baja: hazlo en su portal.';
  const config = await tx.sunatConfig.findUniqueOrThrow({ where: { tenantId: ctx.tenantId }, select: { environment: true } });
  const environment = config.environment === 'PRODUCCION' ? 'PRODUCCION' : 'BETA';
  return choice.provider.blocked?.(environment) || supportBlock(ctx, environment);
}

/**
 * Agrupa por fecha de emisión lo pendiente de boletas (altas, notas y anulaciones). La tarea programada deja el día en
 * curso para mañana; el envío manual lo incluye. `only` limita a ciertos documentos.
 */
export async function createSummaries(ctx: Ctx, options: { includeToday: boolean; only?: string[] }): Promise<{ ids: string[]; blocked: string }> {
  return withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, `fiscal-batch:${ctx.tenantId}`);
    const blocked = await blockedReason(tx, ctx);
    if (blocked) return { ids: [], blocked };
    const scope = options.only ? { id: { in: options.only } } : {};
    const until = options.includeToday ? todayISO() : todayISO(new Date(Date.now() - 24 * 3600_000));
    const adds = await tx.electronicDocument.findMany({
      where: {
        tenantId: ctx.tenantId, batchId: null, issueDate: { lte: dbDate(until) }, series: { not: null },
        AND: [boletaFamily, scope, { OR: [{ status: 'QUEUED' }, { status: 'ERROR', ...(options.only ? {} : { nextAttemptAt: { lte: new Date() } }) }] }],
      },
      orderBy: [{ issueDate: 'asc' }, { number: 'asc' }], take: 2000,
    });
    // Una venta anulada que SUNAT no tiene (nunca salió o su resumen fue rechazado) no se declara.
    const voided = new Set((await tx.sale.findMany({ where: { tenantId: ctx.tenantId, status: 'VOIDED', id: { in: adds.map((d) => d.saleId) } }, select: { id: true } })).map((s) => s.id));
    const skipped = adds.filter((d) => d.docType !== '07' && voided.has(d.saleId) && !(d.status === 'ERROR' && d.xmlLocked));
    if (skipped.length) {
      await tx.electronicDocument.updateMany({
        where: { tenantId: ctx.tenantId, id: { in: skipped.map((d) => d.id) } },
        data: { status: 'VOIDED', annulment: 'NONE', annulmentKind: null, detail: 'No se envió: la venta fue anulada.', nextAttemptAt: null },
      });
    }
    const voids = await tx.electronicDocument.findMany({
      where: { tenantId: ctx.tenantId, batchId: null, annulment: 'PENDING', annulmentKind: 'RESUMEN', status: { in: ACCEPTED }, AND: [boletaFamily, scope] },
      orderBy: [{ issueDate: 'asc' }, { number: 'asc' }], take: 500,
    });
    const candidates: Candidate[] = (await readyNotes(tx, ctx, adds.filter((d) => !skipped.includes(d)))).map((x) => ({ ...x, action: 'ADD' as const }));
    for (const doc of voids) {
      if (withinVoidWindow(doc)) candidates.push({ doc, action: 'VOID', original: doc.refDocumentId ? (await originalsOf(tx, ctx, [doc])).get(doc.refDocumentId) : undefined });
      else await escalateToCreditNote(tx, ctx, doc);
    }
    const groups = new Map<string, Candidate[]>();
    for (const c of candidates) {
      // Los documentos de un resumen rechazado viajan solos, para que uno defectuoso no arrastre a los demás.
      const key = `${day(c.doc.issueDate!)}|${c.action}|${c.doc.solo ? c.doc.id : ''}`;
      groups.set(key, [...(groups.get(key) ?? []), c]);
    }
    const mode = chooseProvider().provider!.mode;
    const ids: string[] = [];
    for (const [key, group] of groups) {
      for (const part of chunks(group, MAX_LINES)) ids.push(await createBatch(tx, ctx, 'SUMMARY', key.split('|')[0], part, mode));
    }
    return { ids, blocked: '' };
  }, { timeout: 60_000 });
}

/** Comunicación de Baja de facturas (y sus notas) aceptadas, dentro del plazo. */
export async function createVoided(ctx: Ctx): Promise<{ ids: string[]; blocked: string }> {
  return withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, `fiscal-batch:${ctx.tenantId}`);
    const pending = await tx.electronicDocument.findMany({
      where: { tenantId: ctx.tenantId, batchId: null, annulment: 'PENDING', annulmentKind: 'BAJA', status: { in: ACCEPTED } },
      orderBy: [{ issueDate: 'asc' }, { number: 'asc' }], take: 500,
    });
    if (!pending.length) return { ids: [], blocked: '' };
    const blocked = await blockedReason(tx, ctx);
    if (blocked) {
      await tx.electronicDocument.updateMany({ where: { tenantId: ctx.tenantId, id: { in: pending.map((d) => d.id) } }, data: { detail: blocked } });
      return { ids: [], blocked };
    }
    const groups = new Map<string, Candidate[]>();
    for (const doc of pending) {
      if (!withinVoidWindow(doc)) { await escalateToCreditNote(tx, ctx, doc); continue; }
      // Una baja rechazada junto a otras se repite sola.
      const key = `${day(doc.issueDate!)}|${doc.solo ? doc.id : ''}`;
      groups.set(key, [...(groups.get(key) ?? []), { doc, action: 'VOID' }]);
    }
    const mode = chooseProvider().provider!.mode;
    const ids: string[] = [];
    for (const [key, group] of groups) for (const part of chunks(group, MAX_LINES)) ids.push(await createBatch(tx, ctx, 'VOID', key.split('|')[0], part, mode));
    return { ids, blocked: '' };
  }, { timeout: 60_000 });
}

/** La anulación que ya no cabe en el plazo se resuelve con una nota de crédito. */
async function escalateToCreditNote(tx: Tx, ctx: Ctx, doc: Doc) {
  await createCreditNote(tx, ctx, doc, { originKey: `void:${doc.saleId}`, reasonCode: '01', reasonText: doc.annulmentReason || 'Anulación de la operación' });
  await tx.electronicDocument.update({ where: { id: doc.id }, data: { annulmentKind: 'NOTA_CREDITO', detail: 'Plazo de baja vencido: se anula con nota de crédito.' } });
  await notice(tx, ctx.tenantId, 'FISCAL_REVERSAL', `El plazo de baja de ${doc.series}-${doc.number} venció: se generó una nota de crédito.`, doc.branchId, { documentId: doc.id });
}

/** Libera los documentos de un envío que SUNAT no registró o rechazó. */
async function releaseLines(tx: Tx, ctx: Ctx, batchId: string, reason: string) {
  const lines = await tx.electronicBatchLine.findMany({ where: { tenantId: ctx.tenantId, batchId } });
  for (const line of lines) {
    const alone = lines.length === 1;
    if (line.action === 'ADD') {
      await tx.electronicDocument.update({
        where: { id: line.documentId },
        data: alone ? { status: 'REJECTED', batchId: null, detail: reason } : { status: 'QUEUED', batchId: null, solo: true, detail: `${reason} Se informará por separado.` },
      });
      if (alone) await afterResult(tx, ctx, line.documentId, false);
    } else {
      await tx.electronicDocument.update({ where: { id: line.documentId }, data: { annulment: alone ? 'FAILED' : 'PENDING', batchId: null, solo: !alone, detail: reason } });
    }
  }
}

async function applyResult(tx: Tx, ctx: Ctx, batchId: string, result: ProviderResult) {
  const batch = await tx.electronicBatch.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id: batchId } });
  const detail = result.cdrMessage || (result.outcome === 'REJECTED' ? 'Rechazado' : 'Aceptado');
  await tx.electronicBatch.update({
    where: { id: batch.id },
    data: { status: result.outcome, detail, cdrCode: result.cdrCode, cdrMessage: result.cdrMessage, observations: result.observations, cdr: result.cdrZip ?? null, simulated: result.simulated, nextAttemptAt: null },
  });
  await audit(tx, ctx, 'fiscal.batch', 'ElectronicBatch', batch.id, { name: batch.name, outcome: result.outcome, cdrCode: result.cdrCode, simulated: result.simulated, environment: batch.environment });
  if (result.outcome === 'REJECTED') {
    await releaseLines(tx, ctx, batch.id, `${batch.name} rechazado: ${detail}.`);
    await notice(tx, ctx.tenantId, 'FISCAL_REJECTED', `${batch.name} fue rechazado: ${detail}`, null, { batchId: batch.id });
    return;
  }
  const lines = await tx.electronicBatchLine.findMany({ where: { tenantId: ctx.tenantId, batchId } });
  for (const line of lines) {
    await tx.electronicDocument.update({
      where: { id: line.documentId },
      data: line.action === 'ADD'
        ? {
            status: result.outcome, batchId: null, detail: `Aceptado en ${batch.name}`, cdrCode: result.cdrCode, cdrMessage: result.cdrMessage, observations: result.observations,
            ticket: batch.ticket, simulated: result.simulated, acceptedAt: new Date(), nextAttemptAt: null,
          }
        : { annulment: 'DONE', annulmentAt: new Date(), batchId: null, detail: `Anulado en ${batch.name}` },
    });
    if (line.action === 'ADD') {
      await audit(tx, ctx, 'fiscal.send', 'ElectronicDocument', line.documentId, { via: batch.name, outcome: result.outcome, simulated: result.simulated, environment: batch.environment });
      await afterResult(tx, ctx, line.documentId, true);
    }
  }
}

/** Envía un resumen o baja (o reintenta el mismo XML). No hace nada si ya tiene ticket o resultado. */
export async function sendBatch(ctx: Ctx, batchId: string): Promise<BatchOutcome> {
  needFiscalAdmin(ctx);
  const choice = chooseProvider();
  const prepared = await withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, sendLock(ctx, batchId));
    const batch = await tx.electronicBatch.findFirst({ where: { tenantId: ctx.tenantId, id: batchId } });
    if (!batch) throw notFound('Resumen');
    const same = (status: string, detail: string) => ({ skip: { id: batch.id, name: batch.name, status, detail } });
    const stale = batch.status === 'SENDING' && (!batch.lastAttemptAt || Date.now() - batch.lastAttemptAt.getTime() >= SENDING_TIMEOUT_MS);
    if (!(batch.status === 'QUEUED' || batch.status === 'ERROR' || stale)) return same(batch.status, batch.detail);
    const loaded = await loadIssuer(tx, ctx);
    // Se respeta el entorno con el que se generó: si el negocio cambió de entorno, no se envía.
    const mismatch = loaded.environment !== batch.environment ? `Se generó para ${batch.environment} y ahora el emisor usa ${loaded.environment}.` : '';
    const blocked = (await blockedReason(tx, ctx)) || mismatch;
    if (blocked) {
      await tx.electronicBatch.update({ where: { id: batch.id }, data: { detail: blocked } });
      return same(batch.status, blocked);
    }
    await tx.electronicBatch.update({ where: { id: batch.id }, data: { status: 'SENDING', attempts: { increment: 1 }, lastAttemptAt: new Date(), providerMode: choice.provider!.mode } });
    return {
      name: batch.name, attempts: batch.attempts + 1, environment: batch.environment as 'BETA' | 'PRODUCCION',
      submission: { signed: { name: `${loaded.issuer.ruc}-${batch.name}`, xml: batch.xml, hash: batch.hash }, sol: choice.provider!.mode === 'sunat' ? loaded.sol() : undefined },
    };
  });
  if ('skip' in prepared) return prepared.skip!;

  let ticket = '';
  let failure: unknown = null;
  try {
    ticket = await choice.provider!.batches!.send({ name: prepared.name, environment: prepared.environment }, prepared.submission);
  } catch (e) {
    failure = e;
    if (!(e instanceof ProviderUnavailable || e instanceof ProviderRejectedXml)) console.error(e);
  }

  return withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, sendLock(ctx, batchId));
    const { name, attempts } = prepared;
    if (!failure) {
      await tx.electronicBatch.update({ where: { id: batchId }, data: { status: 'PENDING', ticket, detail: `Ticket ${ticket}: esperando la constancia`, nextAttemptAt: new Date() } });
      return { id: batchId, name, status: 'PENDING', detail: `Ticket ${ticket}` };
    }
    const detail = failure instanceof Error ? failure.message : 'Error al enviar';
    if (failure instanceof ProviderRejectedXml && attempts === 1) {
      // SUNAT no lo registró: se liberan los documentos para un envío nuevo.
      await tx.electronicBatch.update({ where: { id: batchId }, data: { status: 'REJECTED', detail, nextAttemptAt: null } });
      await releaseLines(tx, ctx, batchId, `${name} no fue admitido: ${detail}.`);
      await notice(tx, ctx.tenantId, 'FISCAL_ERROR', `${name} no fue admitido por SUNAT: ${detail}`, null, { batchId });
      return { id: batchId, name, status: 'REJECTED', detail };
    }
    // Resultado desconocido (o rechazo tras un envío anterior que quizá llegó): no se genera otro, para no duplicar.
    const manual = failure instanceof ProviderRejectedXml;
    const wait = manual ? undefined : RETRY_MINUTES[attempts - 1];
    await tx.electronicBatch.update({ where: { id: batchId }, data: { status: 'ERROR', detail, nextAttemptAt: wait ? new Date(Date.now() + wait * 60_000) : null } });
    if (!wait) await notice(tx, ctx.tenantId, 'FISCAL_ERROR', `${name} requiere revisión en SUNAT: ${detail}`, null, { batchId });
    return { id: batchId, name, status: 'ERROR', detail };
  });
}

/** Consulta el ticket de un resumen o baja y, si SUNAT ya terminó, registra la constancia. */
export async function pollBatch(ctx: Ctx, batchId: string): Promise<BatchOutcome> {
  needFiscalAdmin(ctx);
  const choice = chooseProvider();
  const prepared = await withTenant(ctx.tenantId, async (tx) => {
    const batch = await tx.electronicBatch.findFirst({ where: { tenantId: ctx.tenantId, id: batchId } });
    if (!batch) throw notFound('Resumen');
    const same = (detail: string) => ({ skip: { id: batch.id, name: batch.name, status: batch.status, detail } });
    if (batch.status !== 'PENDING' || !batch.ticket) return same(batch.detail);
    if (!choice.provider?.batches || choice.provider.mode !== batch.providerMode) return same('El modo de envío del servidor cambió: no se puede consultar este ticket.');
    const loaded = await loadIssuer(tx, ctx);
    return {
      name: batch.name, ticket: batch.ticket, environment: batch.environment as 'BETA' | 'PRODUCCION',
      submission: { sol: batch.providerMode === 'sunat' ? loaded.sol() : undefined },
    };
  });
  if ('skip' in prepared) return prepared.skip!;

  let result: ProviderResult | 'PENDING';
  try {
    result = await choice.provider!.batches!.status(prepared.ticket, { name: prepared.name, environment: prepared.environment }, prepared.submission);
  } catch (e) {
    if (!(e instanceof ProviderUnavailable)) console.error(e);
    const detail = e instanceof Error ? e.message : 'No se pudo consultar';
    await withTenant(ctx.tenantId, (tx) => tx.electronicBatch.updateMany({ where: { tenantId: ctx.tenantId, id: batchId, status: 'PENDING' }, data: { detail, nextAttemptAt: new Date(Date.now() + POLL_AFTER_MS) } }));
    return { id: batchId, name: prepared.name, status: 'PENDING', detail };
  }
  return withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, sendLock(ctx, batchId));
    const batch = await tx.electronicBatch.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id: batchId } });
    if (batch.status !== 'PENDING') return { id: batch.id, name: batch.name, status: batch.status, detail: batch.detail };
    if (result === 'PENDING') {
      const detail = `Ticket ${batch.ticket}: SUNAT aún lo está procesando`;
      await tx.electronicBatch.update({ where: { id: batch.id }, data: { detail, nextAttemptAt: new Date(Date.now() + POLL_AFTER_MS) } });
      return { id: batch.id, name: batch.name, status: 'PENDING', detail };
    }
    await applyResult(tx, ctx, batch.id, result);
    return { id: batch.id, name: batch.name, status: result.outcome, detail: result.cdrMessage };
  }, { timeout: 60_000 });
}

/** Reintenta envíos pendientes y consulta tickets abiertos. */
export async function processOpenBatches(ctx: Ctx, deadline: number): Promise<BatchOutcome[]> {
  const open = await withTenant(ctx.tenantId, (tx) => tx.electronicBatch.findMany({
    where: {
      tenantId: ctx.tenantId,
      OR: [{ status: 'PENDING' }, { status: 'QUEUED' }, { status: 'ERROR', nextAttemptAt: { lte: new Date() } }, { status: 'SENDING', lastAttemptAt: { lt: new Date(Date.now() - SENDING_TIMEOUT_MS) } }],
    },
    orderBy: { createdAt: 'asc' }, take: 50, select: { id: true, status: true },
  }));
  const out: BatchOutcome[] = [];
  for (const b of open) {
    if (Date.now() > deadline) break;
    out.push(b.status === 'PENDING' ? await pollBatch(ctx, b.id) : await sendThenPoll(ctx, b.id));
  }
  return out;
}

export async function sendThenPoll(ctx: Ctx, batchId: string): Promise<BatchOutcome> {
  const sent = await sendBatch(ctx, batchId);
  return sent.status === 'PENDING' ? pollBatch(ctx, batchId) : sent;
}

export async function listBatches(ctx: Ctx) {
  needFiscalAdmin(ctx);
  return withTenant(ctx.tenantId, async (tx) => {
    const batches = await tx.electronicBatch.findMany({ where: { tenantId: ctx.tenantId }, orderBy: { createdAt: 'desc' }, take: 50, omit: { xml: true, cdr: true } });
    const lines = await tx.electronicBatchLine.findMany({ where: { tenantId: ctx.tenantId, batchId: { in: batches.map((b) => b.id) } } });
    const withCdr = await tx.electronicBatch.findMany({ where: { tenantId: ctx.tenantId, id: { in: batches.map((b) => b.id) }, cdr: { not: null } }, select: { id: true } });
    return batches.map((b) => ({
      id: b.id, kind: b.kind, name: b.name, referenceDate: day(b.referenceDate), status: b.status, ticket: b.ticket, detail: b.detail, attempts: b.attempts,
      environment: b.providerMode === 'sunat' ? b.environment : null, simulated: b.simulated, documents: lines.filter((l) => l.batchId === b.id).length,
      hasCdr: withCdr.some((x) => x.id === b.id), createdAt: b.createdAt.toISOString(), nextAttemptAt: b.nextAttemptAt?.toISOString() ?? null,
      canRetry: b.status === 'ERROR' || b.status === 'QUEUED' || b.status === 'PENDING',
    }));
  });
}

export async function batchFile(ctx: Ctx, batchId: string, kind: 'xml' | 'cdr') {
  needFiscalAdmin(ctx);
  const found = await withTenant(ctx.tenantId, async (tx) => ({
    batch: await tx.electronicBatch.findFirst({ where: { tenantId: ctx.tenantId, id: batchId } }),
    config: await tx.sunatConfig.findUnique({ where: { tenantId: ctx.tenantId }, select: { ruc: true } }),
  }));
  if (!found.batch) throw notFound('Resumen');
  const name = `${found.config?.ruc}-${found.batch.name}`;
  if (kind === 'xml') return { name: `${name}.xml`, type: 'application/xml', data: Buffer.from(found.batch.xml, 'utf8') };
  if (!found.batch.cdr) throw new AppError('Aún no hay constancia', 404, 'NOT_FOUND');
  return { name: `R-${name}.zip`, type: 'application/zip', data: Buffer.from(found.batch.cdr, 'base64') };
}
