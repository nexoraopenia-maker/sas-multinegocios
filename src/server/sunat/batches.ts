/**
 * Resumen Diario de boletas (RC, UBL 2.0 de SUNAT) y Comunicación de Baja (RA). Estructura tomada de las plantillas de
 * Greenter. Se envían con sendSummary (asíncrono): SUNAT devuelve un ticket y luego la constancia con getStatus.
 */
import type { SummaryBatch, VoidedBatch } from './provider';
import { COMMON_NAMESPACES, EMPTY_EXTENSIONS, igvPercent, money, signatureBlock, taxScheme, xmlText } from './ubl';

const SAC = ' xmlns:sac="urn:sunat:names:specification:ubl:peru:schema:xsd:SunatAggregateComponents-1"';

const header = (batch: SummaryBatch | VoidedBatch, customization: string) =>
  `<cbc:UBLVersionID>2.0</cbc:UBLVersionID><cbc:CustomizationID>${customization}</cbc:CustomizationID><cbc:ID>${batch.name}</cbc:ID>`
  + `<cbc:ReferenceDate>${batch.referenceDate}</cbc:ReferenceDate><cbc:IssueDate>${batch.issueDate}</cbc:IssueDate>`
  + signatureBlock(batch.issuer)
  + `<cac:AccountingSupplierParty><cbc:CustomerAssignedAccountID>${batch.issuer.ruc}</cbc:CustomerAssignedAccountID><cbc:AdditionalAccountID>6</cbc:AdditionalAccountID>`
  + `<cac:Party><cac:PartyLegalEntity><cbc:RegistrationName>${xmlText(batch.issuer.legalName)}</cbc:RegistrationName></cac:PartyLegalEntity></cac:Party></cac:AccountingSupplierParty>`;

export function buildSummaryXml(batch: SummaryBatch): string {
  const amount = (tag: string, n: number, ns = 'cbc') => `<${ns}:${tag} currencyID="${batch.currency}">${money(n)}</${ns}:${tag}>`;
  const lines = batch.lines.map((l, i) => [
    '<sac:SummaryDocumentsLine>',
    `<cbc:LineID>${i + 1}</cbc:LineID><cbc:DocumentTypeCode>${l.type}</cbc:DocumentTypeCode><cbc:ID>${l.id}</cbc:ID>`,
    l.buyer.docNumber ? `<cac:AccountingCustomerParty><cbc:CustomerAssignedAccountID>${xmlText(l.buyer.docNumber)}</cbc:CustomerAssignedAccountID><cbc:AdditionalAccountID>${l.buyer.docType}</cbc:AdditionalAccountID></cac:AccountingCustomerParty>` : '',
    l.ref ? `<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${l.ref.id}</cbc:ID><cbc:DocumentTypeCode>${l.ref.type}</cbc:DocumentTypeCode></cac:InvoiceDocumentReference></cac:BillingReference>` : '',
    // 1 = informar; 3 = anulado.
    `<cac:Status><cbc:ConditionCode>${l.action === 'VOID' ? 3 : 1}</cbc:ConditionCode></cac:Status>`,
    amount('TotalAmount', l.total, 'sac'),
    `<sac:BillingPayment>${amount('PaidAmount', l.taxable)}<cbc:InstructionID>01</cbc:InstructionID></sac:BillingPayment>`,
    `<cac:TaxTotal>${amount('TaxAmount', l.igv)}<cac:TaxSubtotal>${amount('TaxAmount', l.igv)}<cac:TaxCategory>${igvPercent}${taxScheme}</cac:TaxCategory></cac:TaxSubtotal></cac:TaxTotal>`,
    '</sac:SummaryDocumentsLine>',
  ].join(''));
  return `<?xml version="1.0" encoding="UTF-8"?><SummaryDocuments xmlns="urn:sunat:names:specification:ubl:peru:schema:xsd:SummaryDocuments-1"${COMMON_NAMESPACES}${SAC}>`
    + EMPTY_EXTENSIONS + header(batch, '1.1') + lines.join('') + '</SummaryDocuments>';
}

export function buildVoidedXml(batch: VoidedBatch): string {
  const lines = batch.lines.map((l, i) =>
    `<sac:VoidedDocumentsLine><cbc:LineID>${i + 1}</cbc:LineID><cbc:DocumentTypeCode>${l.type}</cbc:DocumentTypeCode>`
    + `<sac:DocumentSerialID>${l.series}</sac:DocumentSerialID><sac:DocumentNumberID>${l.number}</sac:DocumentNumberID>`
    + `<sac:VoidReasonDescription>${xmlText(l.reason.slice(0, 100))}</sac:VoidReasonDescription></sac:VoidedDocumentsLine>`);
  return `<?xml version="1.0" encoding="UTF-8"?><VoidedDocuments xmlns="urn:sunat:names:specification:ubl:peru:schema:xsd:VoidedDocuments-1"${COMMON_NAMESPACES}${SAC}>`
    + EMPTY_EXTENSIONS + header(batch, '1.0') + lines.join('') + '</VoidedDocuments>';
}
