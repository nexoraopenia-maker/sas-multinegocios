/**
 * PDF de un comprobante en el servidor. Los permisos son los mismos que para verlo en pantalla:
 *  - Ventas: permiso de venta, sucursal propia y, sin permiso de reportes, solo las ventas propias (`saleDetail`).
 *  - Comprobantes SUNAT (incluye notas de crédito): quien administra la facturación del negocio.
 * Todo se lee con el `tenantId` de la sesión: un id de otro negocio responde «no encontrado».
 */
import { defaultFormat, pdfFileName, receiptPhone, type PdfFormat, type ReceiptData, type SaleFiscal } from '@/shared/receipt';
import { creditNoteDocument, renderPdf, saleDocument, type PrintDocument } from '@/shared/receipt-pdf';
import { formatDocNumber } from '@/shared/fiscal-docs';
import type { Ctx } from '../context';
import { optional, withTenant } from '../db';
import { conflict, notFound } from '../errors';
import { pdfSafeLogo } from '../images';
import { readLogo, readPhones } from './admin';
import { needFiscalAdmin } from './fiscal-common';
import { loadSale, readSettings, saleDetail } from './queries';

type Sale = Awaited<ReturnType<typeof saleDetail>>;

async function business(ctx: Ctx) {
  // Fuera de la transacción: si faltara la tabla del logo o del teléfono, el PDF sale sin ellos.
  const [logo, phones] = [await readLogo(ctx), await readPhones(ctx)];
  const settings = await withTenant(ctx.tenantId, (tx) => readSettings(tx, ctx));
  return { logo: await pdfSafeLogo(logo, ctx.tenantId), phones, settings };
}

async function saleAsDocument(ctx: Ctx, sale: Sale, extra: Awaited<ReturnType<typeof business>>): Promise<PrintDocument> {
  const branch = await withTenant(ctx.tenantId, (tx) => tx.branch.findFirst({ where: { tenantId: ctx.tenantId, id: sale.branchId }, select: { name: true, address: true } }));
  const data: ReceiptData = { ...sale, branch: branch?.name ?? '', branchAddress: branch?.address };
  return saleDocument({ data, settings: extra.settings, phones: extra.phones, branchId: sale.branchId });
}

const output = async (doc: PrintDocument, docType: string | undefined, format: PdfFormat | undefined, logo: string) => ({
  name: pdfFileName(doc.number), data: Buffer.from(await renderPdf(doc, format ?? defaultFormat(docType), logo)),
  /** Para el asunto de un envío por correo. */
  title: doc.title, number: doc.number, business: doc.header.commercialName || doc.header.legalName || doc.header.name,
});

export async function salePdf(ctx: Ctx, saleId: string, format?: PdfFormat) {
  const sale = await saleDetail(ctx, saleId);
  const extra = await business(ctx);
  return output(await saleAsDocument(ctx, sale, extra), sale.fiscal?.docType, format, extra.logo);
}

export async function documentPdf(ctx: Ctx, docId: string, format?: PdfFormat) {
  needFiscalAdmin(ctx);
  const doc = await withTenant(ctx.tenantId, (tx) => tx.electronicDocument.findFirst({ where: { tenantId: ctx.tenantId, id: docId }, omit: { xml: true, cdr: true } }));
  if (!doc?.series || !doc.number) throw notFound('Comprobante');
  // Nunca llegó a declararse: imprimirlo con su número fiscal daría a entender que existe ante SUNAT.
  if (doc.status === 'VOIDED') throw conflict('Este comprobante no se envió a SUNAT porque la venta se anuló. El comprobante interno se descarga desde Ventas.');
  const extra = await business(ctx);

  if (doc.docType !== '07') {
    const sale = await withTenant(ctx.tenantId, async (tx) => {
      const s = await tx.sale.findFirst({ where: { tenantId: ctx.tenantId, id: doc.saleId }, include: { items: true, payments: true } });
      if (!s) throw notFound('Venta');
      return loadSale(tx, ctx, s);
    });
    return output(await saleAsDocument(ctx, sale, extra), doc.docType, format, extra.logo);
  }

  const note = await withTenant(ctx.tenantId, async (tx) => {
    const ref = doc.refDocumentId ? await tx.electronicDocument.findFirst({ where: { tenantId: ctx.tenantId, id: doc.refDocumentId }, select: { series: true, number: true } }) : null;
    const config = await tx.sunatConfig.findUnique({ where: { tenantId: ctx.tenantId }, select: { ruc: true, legalName: true, address: true, environment: true } });
    const sale = await tx.sale.findFirst({ where: { tenantId: ctx.tenantId, id: doc.saleId }, select: { customerId: true } });
    const customerId = sale?.customerId;
    const address = customerId ? await optional(tx, async () => (await tx.customerAddress.findUnique({ where: { tenantId_customerId: { tenantId: ctx.tenantId, customerId } } }))?.address ?? '', '') : '';
    const simulated = doc.simulated || doc.providerMode === 'simulation';
    const test: SaleFiscal['test'] = simulated ? 'SIMULATION' : (doc.environment ?? config?.environment) === 'PRODUCCION' ? null : 'BETA';
    return {
      series: doc.series!, number: doc.number!, issueDate: (doc.issueDate ?? doc.createdAt).toISOString().slice(0, 10), createdAt: doc.createdAt.toISOString(),
      status: doc.status, test, issuer: { ruc: config?.ruc ?? '', legalName: config?.legalName || extra.settings.legalName, address: config?.address ?? '' },
      buyerDocType: doc.buyerDocType, buyerDocNumber: doc.buyerDocNumber, buyerName: doc.buyerName, address,
      reference: ref?.series && ref.number ? formatDocNumber(ref.series, ref.number) : '', reason: doc.reasonText,
      lines: ((doc.lines ?? []) as unknown as { description: string; quantity: number; total: number }[]),
      taxable: Number(doc.taxable), igv: Number(doc.igv), total: Number(doc.total), hash: doc.hash,
    };
  });
  return output(creditNoteDocument({ note, settings: extra.settings, phone: receiptPhone(extra.phones, '') }), '07', format, extra.logo);
}
