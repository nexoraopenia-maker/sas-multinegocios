/**
 * CSV y celdas de hoja de cálculo seguras. Un texto que empieza con = + - @ (o tabulación / retorno) lo interpretan
 * Excel y similares como fórmula («CSV injection»): se antepone un apóstrofo para que se lea como texto.
 * Los números (incluidos los negativos) no son texto y no se tocan.
 */
export const FORMULA_START = /^[\s]*[=+\-@\t\r]/;

export type Cell = string | number | boolean | null | undefined;

/** Valor seguro para una celda: los textos que parecen fórmula se neutralizan. */
export function safeCell(value: Cell): string | number {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? value : '';
  if (typeof value === 'boolean') return value ? 'Sí' : 'No';
  return FORMULA_START.test(value) ? `'${value}` : value;
}

const quote = (text: string) => (/[",;\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);

/** Una fila CSV (separada por comas, con comillas y saltos de línea escapados). */
export const csvRow = (cells: Cell[]) => cells.map((c) => quote(String(safeCell(c)))).join(',');

/** Archivo CSV completo con BOM UTF-8 (Excel respeta así tildes y ñ) y saltos de línea CRLF. */
export const toCsv = (rows: Cell[][]) => `\uFEFF${rows.map(csvRow).join('\r\n')}\r\n`;
