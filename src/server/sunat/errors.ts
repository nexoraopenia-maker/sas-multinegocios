/** Resultado y fallos de un envío, comunes a todos los proveedores. */
export interface ProviderResult {
  outcome: 'ACCEPTED' | 'ACCEPTED_OBS' | 'REJECTED';
  cdrCode: string; cdrMessage: string; observations: string[]; ticket?: string; hash?: string; simulated: boolean;
  /** Constancia de recepción (ZIP en base64), cuando el proveedor la entrega. */
  cdrZip?: string;
}

/** Resultado desconocido o fallo transitorio (red, 5xx, SUNAT 0100-0999): se reintenta el MISMO XML y número. */
export class ProviderUnavailable extends Error {}

/** El XML no fue recibido por su formato o datos (SUNAT 1000-1999): hay que corregir y volver a generarlo. */
export class ProviderRejectedXml extends Error {}

/** El número ya está registrado y no se pudo recuperar la constancia: requiere revisión manual. */
export class ProviderDuplicate extends Error {}
