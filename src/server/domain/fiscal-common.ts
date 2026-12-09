/** Piezas compartidas por el envío individual, los resúmenes y las anulaciones de comprobantes electrónicos. */
import { DEFAULT_SERIES } from '@/shared/fiscal-docs';
import { need, needFeature, type Ctx } from '../context';
import { lock, type Tx } from '../db';
import { AppError } from '../errors';
import { assertUsableCertificate, loadCertificate } from '../sunat/certificate';
import { decryptSecret } from '../sunat/crypto';
import type { Submission } from '../sunat/provider';
import { signXml } from '../sunat/sign';
import { notice } from './stock';

/** Esperas entre reintentos (minutos); tras agotarlas queda en ERROR para reintento manual. */
export const RETRY_MINUTES = [1, 5, 15, 60, 180, 360, 360, 360];
export const SENDING_TIMEOUT_MS = 5 * 60_000;
export const ACCEPTED = ['ACCEPTED', 'ACCEPTED_OBS'];
export const FINAL = ['ACCEPTED', 'ACCEPTED_OBS', 'REJECTED', 'VOIDED'];

export const sendLock = (ctx: Ctx, id: string) => `fiscal-send:${ctx.tenantId}:${id}`;
export const day = (d: Date) => d.toISOString().slice(0, 10);
export const dbDate = (iso: string) => new Date(`${iso}T00:00:00Z`);

export function needFiscalAdmin(ctx: Ctx) {
  need(ctx, 'settings.manage');
  needFeature(ctx, 'sunat');
}

/** En soporte se prueba en Beta: lo que se declare en Producción le corresponde al propio negocio. */
export const supportBlock = (ctx: Ctx, environment: string) =>
  ctx.support && environment === 'PRODUCCION' ? 'En modo soporte no se envían comprobantes a Producción: lo hace el propio negocio.' : '';

/** Correlativo siguiente de una serie (sin saltos entre comprobantes encolados). */
export async function nextNumber(tx: Tx, ctx: Ctx, series: string) {
  await lock(tx, `fiscal-number:${ctx.tenantId}:${series}`);
  const key = `sunat:${series}`;
  const row = await tx.counter.upsert({ where: { tenantId_key: { tenantId: ctx.tenantId, key } }, create: { tenantId: ctx.tenantId, key, value: 1 }, update: { value: { increment: 1 } } });
  return row.value;
}

export type SeriesKind = 'FACTURA' | 'BOLETA' | 'NOTA_FACTURA' | 'NOTA_BOLETA';

/** Serie configurada por el emisor para cada tipo de comprobante. */
export async function seriesFor(tx: Tx, ctx: Ctx, kind: SeriesKind) {
  if (kind === 'FACTURA' || kind === 'BOLETA') {
    const c = await tx.sunatConfig.findUnique({ where: { tenantId: ctx.tenantId }, select: { boletaSeries: true, facturaSeries: true } });
    return kind === 'FACTURA' ? c?.facturaSeries ?? DEFAULT_SERIES.FACTURA : c?.boletaSeries ?? DEFAULT_SERIES.BOLETA;
  }
  const c = await tx.sunatConfig.findUnique({ where: { tenantId: ctx.tenantId }, select: { boletaCreditSeries: true, facturaCreditSeries: true } });
  return kind === 'NOTA_FACTURA' ? c?.facturaCreditSeries ?? 'FC01' : c?.boletaCreditSeries ?? 'BC01';
}

/** Datos del emisor y firma con el certificado guardado, comprobando vigencia y RUC. */
export async function loadIssuer(tx: Tx, ctx: Ctx) {
  const config = await tx.sunatConfig.findUniqueOrThrow({ where: { tenantId: ctx.tenantId } });
  const settings = await tx.tenantSettings.findUniqueOrThrow({ where: { tenantId: ctx.tenantId } });
  const environment = config.environment === 'PRODUCCION' ? 'PRODUCCION' as const : 'BETA' as const;
  // Abrir el .pfx es costoso: una sola vez por carga, aunque se firmen cientos de documentos.
  let certificate: ReturnType<typeof loadCertificate> | null = null;
  return {
    config, environment,
    issuer: { ruc: config.ruc, legalName: (config.legalName || settings.legalName).trim(), address: config.address, ubigeo: config.ubigeo, email: config.contactEmail },
    sign(name: string, xml: string) {
      if (!this.issuer.legalName) throw new AppError('Completa la razón social del emisor (Configuración → SUNAT).');
      if (!certificate) {
        certificate = loadCertificate(decryptSecret(config.certificateEnc), decryptSecret(config.certPasswordEnc));
        assertUsableCertificate(certificate, config.ruc);
      }
      return { name, ...signXml(xml, certificate) };
    },
    sol: (): NonNullable<Submission['sol']> => ({ username: `${config.ruc}${config.solUser}`, password: decryptSecret(config.solPasswordEnc) }),
  };
}

/** Efectos de que SUNAT acepte o rechace un comprobante sobre los documentos relacionados (nada se borra). */
export async function afterResult(tx: Tx, ctx: Ctx, documentId: string, accepted: boolean) {
  const doc = await tx.electronicDocument.findFirstOrThrow({ where: { tenantId: ctx.tenantId, id: documentId } });
  if (doc.docType === '07') {
    const original = doc.refDocumentId ? await tx.electronicDocument.findFirst({ where: { tenantId: ctx.tenantId, id: doc.refDocumentId } }) : null;
    // La nota emitida para anular (origen «void:») cierra la anulación del original.
    if (original?.annulmentKind === 'NOTA_CREDITO' && original.annulment !== 'DONE' && doc.originKey?.startsWith('void:')) {
      await tx.electronicDocument.update({ where: { id: original.id }, data: { annulment: accepted ? 'DONE' : 'FAILED', annulmentAt: new Date() } });
    }
    return;
  }
  if (accepted) {
    // Venta anulada mientras se enviaba (o antes de esta versión): una vez aceptado, queda por anular.
    const sale = await tx.sale.findFirst({ where: { tenantId: ctx.tenantId, id: doc.saleId }, select: { status: true, voidReason: true } });
    if (sale?.status === 'VOIDED' && doc.annulment === 'NONE') {
      await tx.electronicDocument.update({ where: { id: doc.id }, data: { annulment: 'PENDING', annulmentKind: doc.docType === '01' ? 'BAJA' : 'RESUMEN', annulmentReason: (sale.voidReason ?? 'Venta anulada').slice(0, 100) } });
    }
    return;
  }
  // Un comprobante rechazado no existe para SUNAT: no hay nada que anular ni nota que enviar.
  await tx.electronicDocument.update({ where: { id: doc.id }, data: { annulment: 'NONE', annulmentKind: null } });
  const notes = await tx.electronicDocument.updateMany({
    where: { tenantId: ctx.tenantId, refDocumentId: doc.id, status: { in: ['QUEUED', 'ERROR'] }, batchId: null },
    data: { status: 'VOIDED', detail: 'No se envía: el comprobante original fue rechazado.', nextAttemptAt: null },
  });
  if (notes.count) await notice(tx, ctx.tenantId, 'FISCAL_REVERSAL', `Se descartaron ${notes.count} nota(s) de crédito: el comprobante original fue rechazado.`, null, { documentId: doc.id });
}
