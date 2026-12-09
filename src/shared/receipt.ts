/** Qué dice el comprobante impreso según su condición tributaria. Lo usan la pantalla y las pruebas. */

export interface SaleFiscal {
  /** 01 factura | 03 boleta */
  docType: string;
  series: string; number: number; issueDate: string;
  buyerDocType: string; buyerDocNumber: string; buyerName: string;
  taxable: number; igv: number; total: number;
  /** Valor resumen de la firma; existe una vez generado el XML para su envío. */
  hash: string | null;
  status: string; annulled: boolean;
  /** Pruebas en SUNAT Beta o envío simulado: no tiene valor tributario. */
  test: 'BETA' | 'SIMULATION' | null;
  issuer: { ruc: string; legalName: string; address: string };
  /** Forma de pago declarada en la factura (las boletas no la llevan). */
  payment?: { type: 'Contado' } | { type: 'Crédito'; installments: { amount: number; dueDate: string | null }[] };
}

export interface ReceiptModel {
  electronic: boolean;
  title: string;
  /** Lo que debe quedar claro al pie: representación impresa, prueba, rechazo o falta de valor tributario. */
  conditions: string[];
  qr: string | null;
}

const TITLES: Record<string, string> = { '01': 'FACTURA ELECTRÓNICA', '03': 'BOLETA DE VENTA ELECTRÓNICA' };

export function receiptModel(fiscal: SaleFiscal | null | undefined): ReceiptModel {
  // Un comprobante que nunca se declaró (venta anulada antes de enviarse) se imprime como interno.
  if (!fiscal || fiscal.status === 'VOIDED') {
    return { electronic: false, title: 'COMPROBANTE INTERNO', conditions: ['Documento sin valor tributario. No es boleta ni factura.'], qr: null };
  }
  const title = TITLES[fiscal.docType] ?? 'COMPROBANTE ELECTRÓNICO';
  if (fiscal.status === 'REJECTED') return { electronic: true, title, conditions: ['RECHAZADO POR SUNAT: sin valor tributario.'], qr: null };
  const accepted = fiscal.status === 'ACCEPTED' || fiscal.status === 'ACCEPTED_OBS';
  const conditions = [
    ...(fiscal.annulled ? ['COMPROBANTE ANULADO.'] : []),
    ...(fiscal.test === 'SIMULATION' ? ['SIMULACIÓN: sin valor tributario.'] : fiscal.test === 'BETA' ? ['PRUEBA EN SUNAT BETA: sin valor tributario.'] : []),
    `Representación impresa de la ${title}.`,
    ...(accepted ? [] : ['Pendiente de envío a SUNAT.']),
  ];
  // Contenido del QR de la representación impresa: RUC|tipo|serie|número|IGV|total|fecha|tipo y número del adquirente|
  const qr = [
    fiscal.issuer.ruc, fiscal.docType, fiscal.series, fiscal.number, fiscal.igv.toFixed(2), fiscal.total.toFixed(2), fiscal.issueDate,
    fiscal.buyerDocType === '0' ? '-' : fiscal.buyerDocType, fiscal.buyerDocNumber || '-', '',
  ].join('|');
  return { electronic: true, title, conditions, qr };
}

/**
 * Teléfono que se imprime: solo en la boleta electrónica. El de la sucursal de la venta tiene prioridad sobre el
 * general del negocio. '' = no se muestra (factura, comprobante interno o sin teléfono configurado).
 */
export function receiptPhone(fiscal: SaleFiscal | null | undefined, phones: Record<string, string> | undefined, branchId: string): string {
  if (!receiptModel(fiscal).electronic || fiscal!.docType !== '03') return '';
  return phones?.[branchId] || phones?.[''] || '';
}
