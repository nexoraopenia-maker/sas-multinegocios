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
 * Teléfono que se imprime en cualquier comprobante (boleta, factura e interno). El de la sucursal de la venta tiene
 * prioridad sobre el general del negocio. '' = no hay ninguno configurado.
 */
export function receiptPhone(phones: Record<string, string> | undefined, branchId: string): string {
  return phones?.[branchId] || phones?.[''] || '';
}

/** Texto seguro: nunca «undefined», «null» ni espacios sueltos. */
const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export interface ReceiptHeader {
  /** Primera línea, siempre presente si el negocio tiene nombre. */
  name: string;
  /** Razón social del emisor (solo comprobantes electrónicos). */
  legalName: string;
  /** Nombre comercial, solo si es distinto de la razón social. */
  commercialName: string;
  ruc: string;
  /** Domicilio fiscal del emisor (solo electrónicos con la dirección configurada). */
  fiscalAddress: string;
  branch: string;
  /** Dirección del local, si es distinta del domicilio fiscal. */
  branchAddress: string;
  phone: string;
}

/**
 * Datos del emisor que se imprimen. Electrónico: razón social y domicilio fiscal del emisor, rotulados;
 * interno: el nombre del negocio. Todo dato vacío o repetido se omite.
 */
export function receiptHeader(input: { electronic: boolean; businessName: string; taxId: string; issuer?: SaleFiscal['issuer'] | null; branch: string; branchAddress?: string; phone?: string }): ReceiptHeader {
  const business = text(input.businessName);
  const issuer = input.electronic ? input.issuer : null;
  const legalName = text(issuer?.legalName) || (input.electronic ? business : '');
  const fiscalAddress = text(issuer?.address);
  const branchAddress = text(input.branchAddress);
  return {
    name: input.electronic ? (business && legalName && !same(business, legalName) ? business : legalName) || business : business,
    legalName,
    commercialName: input.electronic && business && legalName && !same(business, legalName) ? business : '',
    ruc: text(issuer?.ruc) || text(input.taxId),
    fiscalAddress,
    branch: text(input.branch),
    branchAddress: branchAddress && !same(branchAddress, fiscalAddress) ? branchAddress : '',
    phone: text(input.phone),
  };
}

export interface ReceiptBuyer { nameLabel: string; name: string; docLabel: string; doc: string; address: string }

/** Datos del cliente tal como se imprimen: en la factura, razón social y RUC; sin cliente, «CLIENTES VARIOS». */
export function receiptBuyer(fiscal: SaleFiscal | null | undefined, customer: { name?: string; docNumber?: string; address?: string } | null | undefined): ReceiptBuyer {
  const doc = text(fiscal ? fiscal.buyerDocNumber : customer?.docNumber);
  const name = text(fiscal ? fiscal.buyerName : customer?.name) || 'CLIENTES VARIOS';
  const known = !!doc || name !== 'CLIENTES VARIOS';
  return {
    nameLabel: fiscal?.docType === '01' ? 'Razón social' : 'Cliente',
    name,
    docLabel: doc.length === 11 ? 'RUC' : doc.length === 8 ? 'DNI' : 'Doc.',
    doc,
    address: known ? text(customer?.address) : '',
  };
}
