/**
 * XML UBL 2.1 de factura (01) y boleta (03) según la estructura que usa SUNAT.
 * Alcance: ventas internas gravadas con IGV (18 %, incluido en el precio), unidad NIU, soles; contado y crédito con cuotas.
 * No cubre exoneradas/inafectas/gratuitas, detracciones, percepciones, anticipos, ni notas de crédito/débito.
 */
import { amountInWords } from '@/shared/amount-words';
import type { InvoiceDocument } from './provider';

// Quita caracteres que XML 1.0 no admite y escapa los reservados.
export const xmlText = (value: string) => value
  .replace(/[^\t\n\r -퟿-�\u{10000}-\u{10FFFF}]/gu, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const money = (n: number) => n.toFixed(2);
/** Hasta 10 decimales, sin ceros sobrantes (mínimo 2). */
const precise = (n: number) => n.toFixed(10).replace(/(\.\d{2}\d*?)0+$/, '$1');

const taxScheme = '<cac:TaxScheme><cbc:ID>1000</cbc:ID><cbc:Name>IGV</cbc:Name><cbc:TaxTypeCode>VAT</cbc:TaxTypeCode></cac:TaxScheme>';

/** Identificador del XML y del archivo: RUC-TIPO-SERIE-NÚMERO. */
export const sunatFileName = (doc: InvoiceDocument) => `${doc.issuer.ruc}-${doc.type}-${doc.series}-${doc.number}`;

export function buildInvoiceXml(doc: InvoiceDocument): string {
  const cur = doc.currency;
  const amount = (tag: string, n: number) => `<cbc:${tag} currencyID="${cur}">${money(n)}</cbc:${tag}>`;
  const { issuer, buyer, totals } = doc;
  // Boleta sin documento (menor a S/ 700): tipo y número «-».
  const buyerType = buyer.docType === '0' ? '-' : buyer.docType;
  const buyerNumber = buyer.docNumber || '-';

  const address = [
    '<cac:RegistrationAddress>',
    issuer.ubigeo ? `<cbc:ID>${xmlText(issuer.ubigeo)}</cbc:ID>` : '',
    '<cbc:AddressTypeCode>0000</cbc:AddressTypeCode>',
    issuer.address ? `<cac:AddressLine><cbc:Line>${xmlText(issuer.address)}</cbc:Line></cac:AddressLine>` : '',
    '<cac:Country><cbc:IdentificationCode>PE</cbc:IdentificationCode></cac:Country>',
    '</cac:RegistrationAddress>',
  ].join('');

  // La forma de pago es obligatoria en facturas; las boletas no la llevan.
  const terms = (id: string, extra = '') => `<cac:PaymentTerms><cbc:ID>FormaPago</cbc:ID><cbc:PaymentMeansID>${id}</cbc:PaymentMeansID>${extra}</cac:PaymentTerms>`;
  const payment = doc.type !== '01' ? '' : doc.payment.type === 'Contado' ? terms('Contado') : [
    terms('Credito', amount('Amount', doc.payment.amount)),
    ...doc.payment.installments.map((c, i) => terms(`Cuota${String(i + 1).padStart(3, '0')}`, `${amount('Amount', c.amount)}<cbc:PaymentDueDate>${c.dueDate}</cbc:PaymentDueDate>`)),
  ].join('');

  const lines = doc.items.map((item, i) => [
    '<cac:InvoiceLine>',
    `<cbc:ID>${i + 1}</cbc:ID>`,
    `<cbc:InvoicedQuantity unitCode="NIU">${item.quantity}</cbc:InvoicedQuantity>`,
    amount('LineExtensionAmount', item.taxable),
    `<cac:PricingReference><cac:AlternativeConditionPrice><cbc:PriceAmount currencyID="${cur}">${precise(item.unitPriceWithTax)}</cbc:PriceAmount><cbc:PriceTypeCode>01</cbc:PriceTypeCode></cac:AlternativeConditionPrice></cac:PricingReference>`,
    `<cac:TaxTotal>${amount('TaxAmount', item.igv)}<cac:TaxSubtotal>${amount('TaxableAmount', item.taxable)}${amount('TaxAmount', item.igv)}`,
    `<cac:TaxCategory><cbc:Percent>18.00</cbc:Percent><cbc:TaxExemptionReasonCode>10</cbc:TaxExemptionReasonCode>${taxScheme}</cac:TaxCategory></cac:TaxSubtotal></cac:TaxTotal>`,
    `<cac:Item><cbc:Description>${xmlText(item.description.slice(0, 500))}</cbc:Description>`,
    item.sku ? `<cac:SellersItemIdentification><cbc:ID>${xmlText(item.sku.slice(0, 30))}</cbc:ID></cac:SellersItemIdentification>` : '',
    '</cac:Item>',
    `<cac:Price><cbc:PriceAmount currencyID="${cur}">${precise(item.unitValue)}</cbc:PriceAmount></cac:Price>`,
    '</cac:InvoiceLine>',
  ].join(''));

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"'
      + ' xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"'
      + ' xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"'
      + ' xmlns:ds="http://www.w3.org/2000/09/xmldsig#"'
      + ' xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2">',
    '<ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent></ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions>',
    '<cbc:UBLVersionID>2.1</cbc:UBLVersionID><cbc:CustomizationID>2.0</cbc:CustomizationID>',
    `<cbc:ID>${doc.series}-${doc.number}</cbc:ID>`,
    `<cbc:IssueDate>${doc.issueDate}</cbc:IssueDate><cbc:IssueTime>${doc.issueTime}</cbc:IssueTime>`,
    `<cbc:InvoiceTypeCode listID="0101">${doc.type}</cbc:InvoiceTypeCode>`,
    `<cbc:Note languageLocaleID="1000">${xmlText(amountInWords(totals.total, cur))}</cbc:Note>`,
    `<cbc:DocumentCurrencyCode>${cur}</cbc:DocumentCurrencyCode>`,
    `<cac:Signature><cbc:ID>SIGN${issuer.ruc}</cbc:ID><cac:SignatoryParty><cac:PartyIdentification><cbc:ID>${issuer.ruc}</cbc:ID></cac:PartyIdentification>`,
    `<cac:PartyName><cbc:Name>${xmlText(issuer.legalName)}</cbc:Name></cac:PartyName></cac:SignatoryParty>`,
    '<cac:DigitalSignatureAttachment><cac:ExternalReference><cbc:URI>#SignatureSP</cbc:URI></cac:ExternalReference></cac:DigitalSignatureAttachment></cac:Signature>',
    `<cac:AccountingSupplierParty><cac:Party><cac:PartyIdentification><cbc:ID schemeID="6">${issuer.ruc}</cbc:ID></cac:PartyIdentification>`,
    `<cac:PartyLegalEntity><cbc:RegistrationName>${xmlText(issuer.legalName)}</cbc:RegistrationName>${address}</cac:PartyLegalEntity>${issuer.email ? `<cac:Contact><cbc:ElectronicMail>${xmlText(issuer.email)}</cbc:ElectronicMail></cac:Contact>` : ''}</cac:Party></cac:AccountingSupplierParty>`,
    `<cac:AccountingCustomerParty><cac:Party><cac:PartyIdentification><cbc:ID schemeID="${buyerType}">${xmlText(buyerNumber)}</cbc:ID></cac:PartyIdentification>`,
    `<cac:PartyLegalEntity><cbc:RegistrationName>${xmlText(buyer.name)}</cbc:RegistrationName></cac:PartyLegalEntity></cac:Party></cac:AccountingCustomerParty>`,
    payment,
    `<cac:TaxTotal>${amount('TaxAmount', totals.igv)}<cac:TaxSubtotal>${amount('TaxableAmount', totals.taxable)}${amount('TaxAmount', totals.igv)}<cac:TaxCategory>${taxScheme}</cac:TaxCategory></cac:TaxSubtotal></cac:TaxTotal>`,
    `<cac:LegalMonetaryTotal>${amount('LineExtensionAmount', totals.taxable)}${amount('TaxInclusiveAmount', totals.total)}${amount('PayableAmount', totals.total)}</cac:LegalMonetaryTotal>`,
    ...lines,
    '</Invoice>',
  ].join('');
}
