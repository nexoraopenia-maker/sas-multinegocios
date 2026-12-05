/**
 * Lectura de códigos: limpieza de lo que llega de la cámara, la pistola o el teclado, búsqueda por código de barras
 * o SKU y diagnóstico de la cámara. Sin dependencias del navegador, para poder probarlo.
 */

/**
 * Quita lo que no forma parte del código: saltos de línea y caracteres de control (incluido el separador GS de GS1),
 * espacios de los extremos y el identificador de simbología que algunos lectores anteponen («]E0», «]C1»…).
 * Conserva mayúsculas y espacios internos: sirve también para el texto de un QR.
 */
export function cleanScan(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f​-‍﻿]/g, '').trim().replace(/^\][A-Za-z]\d/, '');
}

/** Forma comparable de un código o SKU: sin espacios y en mayúsculas. */
export const normalizeCode = (raw: string) => cleanScan(raw).replace(/\s+/g, '').toUpperCase();

/** ¿Parece un código de barras comercial (EAN, UPC, GTIN)? */
export const looksLikeBarcode = (raw: string) => /^\d{8,14}$/.test(normalizeCode(raw));

/**
 * Escrituras equivalentes del mismo producto: un UPC-A (12) es el EAN-13 con un 0 delante, y un GTIN-14 que empieza
 * en 0 es el EAN-13 de la unidad. Un GTIN-14 con indicador 1-8 identifica otra presentación (p. ej. la caja): no se iguala.
 */
export function barcodeForms(raw: string): string[] {
  const code = normalizeCode(raw);
  if (!/^\d{12,14}$/.test(code)) return [code];
  const gtin = code.padStart(14, '0');
  if (gtin[0] !== '0') return [code];
  const forms = [code, gtin, gtin.slice(1)];
  if (gtin.startsWith('00')) forms.push(gtin.slice(2));
  return [...new Set(forms)];
}

export type CodeMatch<T> = { kind: 'barcode' | 'sku'; item: T } | { kind: 'ambiguous'; items: T[] } | { kind: 'none' };

/**
 * Busca por código de barras exacto, luego por SKU y por último por formas equivalentes del código de barras.
 * Si varias coinciden solo en mayúsculas o espacios, gana la escritura exacta; si no, no se elige por el usuario.
 */
export function matchCode<T>(items: T[], raw: string, read: (item: T) => { barcode: string; sku: string }): CodeMatch<T> {
  const code = normalizeCode(raw);
  if (!code) return { kind: 'none' };
  const forms = new Set(barcodeForms(raw));
  const levels: ['barcode' | 'sku', (v: string) => boolean][] = [
    ['barcode', (v) => normalizeCode(v) === code],
    ['sku', (v) => normalizeCode(v) === code],
    ['barcode', (v) => forms.has(normalizeCode(v))],
  ];
  for (const [kind, test] of levels) {
    const found = items.filter((i) => { const value = read(i)[kind]; return !!value && test(value); });
    if (found.length === 1) return { kind, item: found[0] };
    if (found.length > 1) {
      const exact = found.filter((i) => read(i)[kind] === cleanScan(raw));
      return exact.length === 1 ? { kind, item: exact[0] } : { kind: 'ambiguous', items: found };
    }
  }
  return { kind: 'none' };
}

/**
 * Evita contar varias veces un código que sigue delante de la cámara: vuelve a aceptarse solo después de
 * dejar de verlo durante `quietMs`.
 */
export function createRepeatGuard(quietMs = 1500) {
  const seen = new Map<string, number>();
  return (code: string, now = Date.now()) => {
    const last = seen.get(code);
    seen.set(code, now);
    return last === undefined || now - last > quietMs;
  };
}

/** Descarta lecturas parciales: en ITF una barra cortada produce un número corto distinto del impreso. */
export const isPlausibleScan = (code: string, format: string) => !!cleanScan(code) && (!/itf/i.test(format) || cleanScan(code).length >= 12);

export type CameraProblem = 'insecure' | 'unsupported' | 'denied' | 'no-camera' | 'busy' | 'error';

/** Traduce el fallo al abrir la cámara a algo que el usuario pueda resolver. */
export function cameraProblem(errorName: string, env: { secure: boolean; hasMediaDevices: boolean }): { problem: CameraProblem; message: string } {
  const result = (problem: CameraProblem, message: string) => ({ problem, message });
  if (!env.secure) return result('insecure', 'La cámara solo funciona en una conexión segura (https:// o localhost). Usa «Tomar foto» o escribe el código.');
  if (!env.hasMediaDevices) return result('unsupported', 'Este navegador no permite usar la cámara en vivo. Usa «Tomar foto» o escribe el código.');
  if (errorName === 'NotAllowedError' || errorName === 'SecurityError') return result('denied', 'No hay permiso para usar la cámara. Actívalo en el candado de la barra de direcciones (o en Ajustes del navegador) y vuelve a intentar.');
  if (errorName === 'NotFoundError' || errorName === 'DevicesNotFoundError' || errorName === 'OverconstrainedError') return result('no-camera', 'No se encontró ninguna cámara en este equipo. Usa un lector de códigos o escribe el código.');
  if (errorName === 'NotReadableError' || errorName === 'TrackStartError' || errorName === 'AbortError') return result('busy', 'No se pudo iniciar la cámara: ciérrala en otras aplicaciones o pestañas y vuelve a intentar.');
  return result('error', 'No se pudo iniciar la cámara. Vuelve a intentar o escribe el código.');
}

/** Cámara trasera si existe, con resolución suficiente para códigos pequeños; o la elegida por el usuario. */
export function cameraConstraints(deviceId?: string) {
  return {
    audio: false,
    video: {
      width: { ideal: 1920 }, height: { ideal: 1080 },
      ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: 'environment' } }),
    },
  };
}
