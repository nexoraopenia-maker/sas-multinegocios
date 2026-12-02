/** Órdenes de importación: estados, validaciones y prorrateo del costo puesto en almacén. */
const r2 = (n: number) => Math.round(n * 100) / 100;
const r4 = (n: number) => Math.round(n * 10000) / 10000;

export const IMPORT_STATUSES = ['ORDERED', 'IN_TRANSIT', 'ARRIVED', 'NATIONALIZED', 'RECEIVED', 'CANCELLED'] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];
export const IMPORT_STATUS_LABELS: Record<ImportStatus, string> = {
  ORDERED: 'Pedido', IN_TRANSIT: 'En tránsito', ARRIVED: 'Llegó a puerto', NATIONALIZED: 'Nacionalizado', RECEIVED: 'Recibido en almacén', CANCELLED: 'Cancelado',
};
export const IMPORT_CURRENCIES = ['USD', 'EUR', 'CNY', 'PEN'] as const;

/** Camino hacia delante; «Recibido» solo se alcanza al ingresar la mercadería. */
const NEXT: Record<ImportStatus, ImportStatus[]> = {
  ORDERED: ['IN_TRANSIT', 'CANCELLED'], IN_TRANSIT: ['ARRIVED', 'CANCELLED'], ARRIVED: ['NATIONALIZED', 'CANCELLED'],
  NATIONALIZED: ['CANCELLED'], RECEIVED: [], CANCELLED: [],
};
export const canMoveTo = (from: ImportStatus, to: ImportStatus) => NEXT[from].includes(to);
export const nextStatuses = (from: ImportStatus) => NEXT[from];

/** Código de DAM/DUA: letras, números y guiones (p. ej. 118-2026-10-123456). */
export const isValidDua = (dua: string) => /^[0-9A-Za-z-]{6,30}$/.test(dua);

export interface CostLine { variantId: string; quantity: number; unitFob: number }
export interface Expenses { freight: number; insurance: number; duties: number; otherCosts: number }
export interface LandedLine { variantId: string; quantity: number; fobPen: number; expenseShare: number; landedTotal: number; landedUnit: number }

export const totalExpenses = (e: Expenses) => r2(e.freight + e.insurance + e.duties + e.otherCosts);

/**
 * Prorratea los gastos (flete, seguro, derechos, otros; en soles) entre las líneas en proporción a su valor FOB en soles.
 * La última línea absorbe el redondeo para que la suma de gastos repartidos sea exacta.
 */
export function allocateLandedCost(lines: CostLine[], rate: number, expenses: Expenses): LandedLine[] {
  const fob = lines.map((l) => r2(l.quantity * l.unitFob * rate));
  const base = fob.reduce((s, x) => s + x, 0);
  const total = totalExpenses(expenses);
  let given = 0;
  return lines.map((l, i) => {
    const last = i === lines.length - 1;
    const share = last ? r2(total - given) : base > 0 ? r2((total * fob[i]) / base) : r2(total / lines.length);
    given = r2(given + share);
    const landedTotal = r2(fob[i] + share);
    return { variantId: l.variantId, quantity: l.quantity, fobPen: fob[i], expenseShare: share, landedTotal, landedUnit: l.quantity > 0 ? r4(landedTotal / l.quantity) : 0 };
  });
}
