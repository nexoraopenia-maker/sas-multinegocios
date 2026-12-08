/**
 * XML UBL 2.1 de factura (01), boleta (03) y nota de crédito (07) según la estructura que usa SUNAT.
 * Alcance: ventas internas gravadas con IGV (18 %, incluido en el precio), unidad NIU, soles; contado y crédito con cuotas.
 * No cubre exoneradas/inafectas/gratuitas, detracciones, percepciones, anticipos ni notas de débito.
 * El Resumen Diario y la Comunicación de Baja están en `batches.ts`.
 */
import { amountInWords } from '@/shared/amount-words';
import { IGV_RATE } from '@/shared/fiscal-docs';
import type { InvoiceDocument } from './provider';

// Quita caracteres que XML 1.0 no admite y escapa los reservados.
export const xmlText = (value: string) => value
  .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const money = (n: number) => n.toFixed(2);
/** Hasta 10 decimales, sin ceros sobrantes (mínimo 2). */
const precise = (n: number) => n.toFixed(10).replace(/(\.\d{2}\d*?)0+$/, '$1');

export const taxScheme = '<cac:TaxScheme><cbc:ID>1000</cbc:ID><cbc:Name>IGV</cbc:Name><cbc:TaxTypeCode>VAT</cbc:TaxTypeCode></cac:TaxScheme>';
/** Tasa del IGV: SUNAT la exige en cada línea, junto al tributo 1000 (error 2992 si falta). Va antes de TaxScheme. */
export const igvPercent = `<cbc:Percent>${(IGV_RATE * 100).toFixed(2)}</cbc:Percent>`;
export const EMPTY_EXTENSIONS = '<ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent></ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions>';
export const COMMON_NAMESPACES = ' xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"'
  + ' xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"'
  + ' xmlns:ds="http://www.w3.org/2000/09/xmldsig#"'
  + ' xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2"';

/** Referencia a la firma del emisor (la firma XMLDSig va en las extensiones). */
export const signatureBlock = (issuer: { ruc: string; legalName: string }) =>
  `<cac:Signature><cbc:ID>SIGN${issuer.ruc}</cbc:ID><cac:SignatoryParty><cac:PartyIdentification><cbc:ID>${issuer.ruc}</cbc:ID></cac:PartyIdentification>`
  + `<cac:PartyName><cbc:Name>${xmlText(issuer.legalName)}</cbc:Name></cac:PartyName></cac:SignatoryParty>`
  + '<cac:DigitalSignatureAttachment><cac:ExternalReference><cbc:URI>#SignatureSP</cbc:URI></cac:ExternalReference></cac:DigitalSignatureAttachment></cac:Signature>';

/** Identificador del XML y del archivo: RUC-TIPO-SERIE-NÚMERO. */
export const sunatFileName = (doc: InvoiceDocument) => `${doc.issuer.ruc}-${doc.type}-${doc.series}-${doc.number}`;

const amountTag = (currency: string) => (tag: string, n: number) => `<cbc:${tag} currencyID="${currency}">${money(n)}</cbc:${tag}>`;

function parties(doc: InvoiceDocument): string {
  const { issuer, buyer } = doc;
  // Boleta sin documento (menor a S/ 700): tipo y número «-».
  const buyerType = buyer.docType === '0' ? '-' : buyer.docType;
  const address = [
    '<cac:RegistrationAddress>',
    issuer.ubigeo ? `<cbc:ID>${xmlText(issuer.ubigeo)}</cbc:ID>` : '',
    '<cbc:AddressTypeCode>0000</cbc:AddressTypeCode>',
    issuer.address ? `<cac:AddressLine><cbc:Line>${xmlText(issuer.address)}</cbc:Line></cac:AddressLine>` : '',
    '<cac:Country><cbc:IdentificationCode>PE</cbc:IdentificationCode></cac:Country>',
    '</cac:RegistrationAddress>',
  ].join('');
  return `<cac:AccountingSupplierParty><cac:Party><cac:PartyIdentification><cbc:ID schemeID="6">${issuer.ruc}</cbc:ID></cac:PartyIdentification>`
    + `<cac:PartyLegalEntity><cbc:RegistrationName>${xmlText(issuer.legalName)}</cbc:RegistrationName>${address}</cac:PartyLegalEntity>`
    + `${issuer.email ? `<cac:Contact><cbc:ElectronicMail>${xmlText(issuer.email)}</cbc:ElectronicMail></cac:Contact>` : ''}</cac:Party></cac:AccountingSupplierParty>`
    + `<cac:AccountingCustomerParty><cac:Party><cac:PartyIdentification><cbc:ID schemeID="${buyerType}">${xmlText(buyer.docNumber || '-')}</cbc:ID></cac:PartyIdentification>`
    + `<cac:PartyLegalEntity><cbc:RegistrationName>${xmlText(buyer.name)}</cbc:RegistrationName></cac:PartyLegalEntity></cac:Party></cac:AccountingCustomerParty>`;
}

const totalsBlock = (doc: InvoiceDocument) => {
  const amount = amountTag(doc.currency);
  return `<cac:TaxTotal>${amount('TaxAmount', doc.totals.igv)}<cac:TaxSubtotal>${amount('TaxableAmount', doc.totals.taxable)}${amount('TaxAmount', doc.totals.igv)}<cac:TaxCategory>${taxScheme}</cac:TaxCategory></cac:TaxSubtotal></cac:TaxTotal>`;
};

function lines(doc: InvoiceDocument, element: 'InvoiceLine' | 'CreditNoteLine', quantity: 'InvoicedQuantity' | 'CreditedQuantity'): string {
  const amount = amountTag(doc.currency);
  return doc.items.map((item, i) => [
    `<cac:${element}>`,
    `<cbc:ID>${i + 1}</cbc:ID>`,
    `<cbc:${quantity} unitCode="NIU">${item.quantity}</cbc:${quantity}>`,
    amount('LineExtensionAmount', item.taxable),
    `<cac:PricingReference><cac:AlternativeConditionPrice><cbc:PriceAmount currencyID="${doc.currency}">${precise(item.unitPriceWithTax)}</cbc:PriceAmount><cbc:PriceTypeCode>01</cbc:PriceTypeCode></cac:AlternativeConditionPrice></cac:PricingReference>`,
    `<cac:TaxTotal>${amount('TaxAmount', item.igv)}<cac:TaxSubtotal>${amount('TaxableAmount', item.taxable)}${amount('TaxAmount', item.igv)}`,
    `<cac:TaxCategory>${igvPercent}<cbc:TaxExemptionReasonCode>10</cbc:TaxExemptionReasonCode>${taxScheme}</cac:TaxCategory></cac:TaxSubtotal></cac:TaxTotal>`,
    `<cac:Item><cbc:Description>${xmlText(item.description.slice(0, 500))}</cbc:Description>`,
    item.sku ? `<cac:SellersItemIdentification><cbc:ID>${xmlText(item.sku.slice(0, 30))}</cbc:ID></cac:SellersItemIdentification>` : '',
    '</cac:Item>',
    `<cac:Price><cbc:PriceAmount currencyID="${doc.currency}">${precise(item.unitValue)}</cbc:PriceAmount></cac:Price>`,
    `</cac:${element}>`,
  ].join('')).join('');
}

const header = (doc: InvoiceDocument) => `<cbc:UBLVersionID>2.1</cbc:UBLVersionID><cbc:CustomizationID>2.0</cbc:CustomizationID><cbc:ID>${doc.series}-${doc.number}</cbc:ID>`
  + `<cbc:IssueDate>${doc.issueDate}</cbc:IssueDate><cbc:IssueTime>${doc.issueTime}</cbc:IssueTime>`;
const legend = (doc: InvoiceDocument) => `<cbc:Note languageLocaleID="1000">${xmlText(amountInWords(doc.totals.total, doc.currency))}</cbc:Note><cbc:DocumentCurrencyCode>${doc.currency}</cbc:DocumentCurrencyCode>`;

export function buildInvoiceXml(doc: InvoiceDocument): string {
  const amount = amountTag(doc.currency);
  // La forma de pago es obligatoria en facturas; las boletas no la llevan.
  const terms = (id: string, extra = '') => `<cac:PaymentTerms><cbc:ID>FormaPago</cbc:ID><cbc:PaymentMeansID>${id}</cbc:PaymentMeansID>${extra}</cac:PaymentTerms>`;
  const payment = doc.type !== '01' ? '' : doc.payment.type === 'Contado' ? terms('Contado') : [
    terms('Credito', amount('Amount', doc.payment.amount)),
    ...doc.payment.installments.map((c, i) => terms(`Cuota${String(i + 1).padStart(3, '0')}`, `${amount('Amount', c.amount)}<cbc:PaymentDueDate>${c.dueDate}</cbc:PaymentDueDate>`)),
  ].join('');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"${COMMON_NAMESPACES}>`,
    EMPTY_EXTENSIONS,
    header(doc),
    `<cbc:InvoiceTypeCode listID="0101">${doc.type}</cbc:InvoiceTypeCode>`,
    legend(doc),
    signatureBlock(doc.issuer),
    parties(doc),
    payment,
    totalsBlock(doc),
    `<cac:LegalMonetaryTotal>${amount('LineExtensionAmount', doc.totals.taxable)}${amount('TaxInclusiveAmount', doc.totals.total)}${amount('PayableAmount', doc.totals.total)}</cac:LegalMonetaryTotal>`,
    lines(doc, 'InvoiceLine', 'InvoicedQuantity'),
    '</Invoice>',
  ].join('');
}

export function buildCreditNoteXml(doc: InvoiceDocument): string {
  if (!doc.note) throw new Error('La nota de crédito necesita el comprobante que modifica');
  const { reasonCode, reasonText, refId, refType } = doc.note;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<CreditNote xmlns="urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2"${COMMON_NAMESPACES}>`,
    EMPTY_EXTENSIONS,
    header(doc),
    legend(doc),
    `<cac:DiscrepancyResponse><cbc:ReferenceID>${refId}</cbc:ReferenceID><cbc:ResponseCode>${reasonCode}</cbc:ResponseCode><cbc:Description>${xmlText(reasonText.slice(0, 250))}</cbc:Description></cac:DiscrepancyResponse>`,
    `<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${refId}</cbc:ID><cbc:DocumentTypeCode>${refType}</cbc:DocumentTypeCode></cac:InvoiceDocumentReference></cac:BillingReference>`,
    signatureBlock(doc.issuer),
    parties(doc),
    totalsBlock(doc),
    `<cac:LegalMonetaryTotal>${amountTag(doc.currency)('PayableAmount', doc.totals.total)}</cac:LegalMonetaryTotal>`,
    lines(doc, 'CreditNoteLine', 'CreditedQuantity'),
    '</CreditNote>',
  ].join('');
}
