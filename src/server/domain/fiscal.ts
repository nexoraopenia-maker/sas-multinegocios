import type { SaleFiscal } from '@/shared/receipt';
import { chooseProvider } from '../sunat/provider';
import { fiscalStatus, type FiscalFacts } from '@/shared/fiscal';
import type { Ctx } from '../context';
import type { Tx } from '../db';
import { AppError } from '../errors';

/** Lee si el negocio puede emitir comprobantes electrónicos. Nunca devuelve secretos. */
export async function loadFiscalFacts(tx: Tx, ctx: Ctx): Promise<FiscalFacts> {
  const config = await tx.sunatConfig.findUnique({ where: { tenantId: ctx.tenantId }, select: { certificateEnc: true, certificateExpiresAt: true } });
  return {
    enabled: ctx.features.sunat, configured: !!config, certificate: !!config?.certificateEnc,
    expiresAt: config?.certificateExpiresAt ? config.certificateExpiresAt.toISOString().slice(0, 10) : null,
  };
}

/** Punto de control para cualquier emisión fiscal (también la futura): sin certificado vigente, no se emite. */
export async function assertFiscalReady(tx: Tx, ctx: Ctx) {
  const status = fiscalStatus(await loadFiscalFacts(tx, ctx));
  if (!status.ready) throw new AppError(status.message, 409, 'FISCAL_BLOCKED');
  return status;
}

/** Datos del comprobante electrónico de una venta para imprimirlo (sin XML, CDR ni secretos). null = solo interno. */
export async function saleFiscal(tx: Tx, ctx: Ctx, saleId: string): Promise<SaleFiscal | null> {
  const doc = await tx.electronicDocument.findFirst({
    where: { tenantId: ctx.tenantId, saleId, docType: { in: ['01', '03'] } },
    select: { docType: true, series: true, number: true, issueDate: true, buyerDocType: true, buyerDocNumber: true, buyerName: true, taxable: true, igv: true, total: true, hash: true, status: true, annulment: true, simulated: true, providerMode: true, environment: true },
  });
  if (!doc?.series || !doc.number || !doc.issueDate) return null;
  const [config, settings] = [
    await tx.sunatConfig.findUnique({ where: { tenantId: ctx.tenantId }, select: { ruc: true, legalName: true, address: true, environment: true } }),
    await tx.tenantSettings.findUnique({ where: { tenantId: ctx.tenantId }, select: { legalName: true } }),
  ];
  let payment: SaleFiscal['payment'];
  if (doc.docType === '01') {
    const owed = await tx.receivable.findFirst({ where: { tenantId: ctx.tenantId, saleId }, select: { id: true } });
    payment = owed
      ? { type: 'Crédito', installments: (await tx.receivableInstallment.findMany({ where: { tenantId: ctx.tenantId, receivableId: owed.id }, orderBy: { number: 'asc' } })).map((i) => ({ amount: Number(i.amount), dueDate: i.dueDate?.toISOString().slice(0, 10) ?? null })) }
      : { type: 'Contado' };
  }
  const simulated = doc.simulated || (doc.providerMode ?? chooseProvider().provider?.mode) === 'simulation';
  return {
    docType: doc.docType, series: doc.series, number: doc.number, issueDate: doc.issueDate.toISOString().slice(0, 10),
    buyerDocType: doc.buyerDocType, buyerDocNumber: doc.buyerDocNumber, buyerName: doc.buyerName,
    taxable: Number(doc.taxable), igv: Number(doc.igv), total: Number(doc.total), hash: doc.hash, status: doc.status, annulled: doc.annulment === 'DONE',
    test: simulated ? 'SIMULATION' : (doc.environment ?? config?.environment) === 'PRODUCCION' ? null : 'BETA',
    issuer: { ruc: config?.ruc ?? '', legalName: config?.legalName || settings?.legalName || '', address: config?.address ?? '' },
    ...(payment ? { payment } : {}),
  };
}
