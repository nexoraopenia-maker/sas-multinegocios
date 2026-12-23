import ExcelJS from 'exceljs';
import { randomUUID } from 'node:crypto';
import { offersOptionalExpiry, type AttributeDef } from '@/shared/attributes';
import { AVISO_DAYS, brandRegistry, normalizeBrand, normalizeHeader, parseAvisoDays, parseImportDate, type RowResult, type RowStatus } from '@/shared/import-rules';
import { todayISO } from '@/shared/stock';
import { need, needBranch, type Ctx } from '../context';
import { lock, withTenant } from '../db';
import { AppError } from '../errors';
import { saveProductTx, setExpiryAlertDaysTx, updateWholesaleTx, variantInput, productInput } from './catalog';
import { stockIn } from './inventory-ops';

export const IMPORT_COLUMNS = ['nombre', 'categoria', 'marca', 'sku', 'codigo_barras', 'precio', 'costo', 'stock_minimo', 'stock', 'lote', 'vence', 'aviso_vencimiento'] as const;
/** Opcionales: las plantillas anteriores, sin estas columnas, siguen funcionando. Requieren el módulo `wholesale`. */
export const WHOLESALE_COLUMNS = ['precio_mayor', 'cantidad_minima_mayor'] as const;
const MAX_ROWS = 2000;

export async function importTemplate(ctx: Ctx) {
  need(ctx, 'catalog.manage');
  const categories = await withTenant(ctx.tenantId, (tx) => tx.category.findMany({ where: { tenantId: ctx.tenantId } }));
  const attributeKeys = [...new Set(categories.flatMap((c) => (c.attributes as unknown as AttributeDef[]).map((a) => a.key)))];
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet('Productos');
  const headers = [...IMPORT_COLUMNS, ...(ctx.features.modules.wholesale ? WHOLESALE_COLUMNS : []), ...attributeKeys.map((k) => `attr:${k}`)];
  sheet.addRow(headers).font = { bold: true };
  sheet.columns.forEach((c) => (c.width = 18));
  const help = wb.addWorksheet('Instrucciones');
  [
    ['Obligatorios: nombre, categoria, precio.'],
    ['Filas con el mismo nombre y categoría forman un producto con variantes.'],
    ['Si sku o codigo_barras están vacíos, el sistema los genera.'],
    ['Si sku o codigo_barras ya existen, la fila suma stock a ese producto.'],
    ['precio_mayor y cantidad_minima_mayor (opcionales, solo con el módulo de precio por mayor): precio unitario por mayor y desde cuántas unidades aplica.'],
    ['Con un sku o codigo_barras que ya existe, estas dos columnas ACTUALIZAN el precio por mayor de ese producto (queda en el historial); el precio unitario no cambia. precio_mayor vacío con cantidad_minima_mayor es un error.'],
    ['marca: opcional. Se limpian espacios y mayúsculas repetidas: «dior » y «DIOR» usan la marca ya registrada «Dior». Marcas distintas nunca se funden.'],
    ['lote y vence (AAAA-MM-DD o DD/MM/AAAA): se guardan junto con el stock. Obligatorios con stock en categorías con vencimiento; sin stock se ignoran (aviso).'],
    [`aviso_vencimiento: días antes de vencer para avisar de ESTE producto (${AVISO_DAYS.join(', ')}). Vacío = usa el aviso del negocio. En un producto existente, vacío no cambia nada. Solo aplica a categorías con vencimiento.`],
    ['Los avisos (marca unificada, fecha ya vencida, datos ignorados) NO impiden importar. Un error en cualquier fila sí cancela todo el archivo: no se guarda nada hasta corregirlo.'],
    [`Categorías: ${categories.map((c) => c.name).join(', ')}`],
  ].forEach((r) => help.addRow(r));
  help.getColumn(1).width = 100;
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export function parseCsv(text: string): string[][] {
  const clean = text.replace(/^﻿/, '');
  const first = clean.split(/\r?\n/, 1)[0];
  const sep = (first.match(/;/g)?.length ?? 0) > (first.match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (quoted) {
      if (ch === '"' && clean[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

async function readRows(file: Buffer, filename: string): Promise<string[][]> {
  if (/\.csv$/i.test(filename)) return parseCsv(file.toString('utf8'));
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(file as unknown as ArrayBuffer);
  } catch {
    throw new AppError('No se pudo leer el archivo. Usa la plantilla .xlsx o un .csv');
  }
  const sheet = wb.worksheets[0];
  const rows: string[][] = [];
  sheet?.eachRow({ includeEmpty: false }, (r) => {
    const cells: string[] = [];
    for (let c = 1; c <= sheet.columnCount; c++) {
      const value = r.getCell(c).value;
      cells.push(value instanceof Date ? value.toISOString().slice(0, 10) : r.getCell(c).text.trim());
    }
    rows.push(cells);
  });
  return rows;
}

export interface ImportReport {
  ok: boolean; rows: number; newProducts: number; newVariants: number; stockLines: number;
  /** Productos existentes cuyo precio por mayor cambió. */ wholesaleUpdated: number;
  /** Existentes con el mismo precio por mayor (sin cambio). */ wholesaleUnchanged: number;
  /** Productos con aviso de vencimiento propio fijado o cambiado. */ expiryAlertsSet: number;
  /** Marcas escritas distinto que se unificaron con la ya registrada. */ brandsUnified: number;
  /** Errores: bloquean la importación completa. */ errors: { row: number; message: string }[];
  /** Advertencias: no bloquean. */ warnings: { row: number; message: string }[];
  /** Resultado de cada fila del archivo. */ rowResults: RowResult[];
  summary: Record<RowStatus, number> & { warnings: number };
}

class Rollback extends Error {}

/** Valida e importa en una sola transacción: o entran todas las filas o ninguna. Las advertencias no bloquean. */
export async function importProducts(ctx: Ctx, input: { file: Buffer; filename: string; branchId: string; dryRun: boolean }): Promise<ImportReport> {
  need(ctx, 'catalog.manage');
  need(ctx, 'stock.in');
  needBranch(ctx, input.branchId);
  const raw = await readRows(input.file, input.filename);
  const header = (raw.shift() ?? []).map(normalizeHeader);
  for (const col of ['nombre', 'categoria', 'precio']) if (!header.includes(col)) throw new AppError(`Falta la columna "${col}"`);
  const rows = raw.map((cells, i) => ({ line: i + 2, get: (k: string) => (cells[header.indexOf(k)] ?? '').trim(), empty: cells.every((c) => !c.trim()) })).filter((r) => !r.empty);
  if (!rows.length) throw new AppError('El archivo no tiene filas');
  if (rows.length > MAX_ROWS) throw new AppError(`Máximo ${MAX_ROWS} filas por archivo`);

  const report: ImportReport = {
    ok: false, rows: rows.length, newProducts: 0, newVariants: 0, stockLines: 0, wholesaleUpdated: 0, wholesaleUnchanged: 0, expiryAlertsSet: 0, brandsUnified: 0,
    errors: [], warnings: [], rowResults: [], summary: { created: 0, updated: 0, stock: 0, unchanged: 0, error: 0, warnings: 0 },
  };
  type Row = (typeof rows)[number];
  const today = todayISO();
  const state = new Map<number, { status: RowStatus; message: string }>();
  const notes = new Map<number, string[]>();
  const set = (line: number, status: RowStatus, message = '') => state.set(line, { status, message });
  const warn = (line: number, message: string) => { report.warnings.push({ row: line, message }); notes.set(line, [...(notes.get(line) ?? []), message]); };
  const fail = (line: number, message: string) => { report.errors.push({ row: line, message }); set(line, 'error', message); };

  const num = (text: string, field: string) => {
    if (!text) return undefined;
    const n = Number(text.replace(',', '.'));
    if (!Number.isFinite(n) || n < 0) throw new AppError(`${field} no es un número válido: ${text}`);
    return n;
  };

  const wholesaleOf = (row: Row) => {
    const price = num(row.get('precio_mayor'), 'precio_mayor');
    const minQty = num(row.get('cantidad_minima_mayor'), 'cantidad_minima_mayor');
    if (minQty !== undefined && price === undefined) throw new AppError(`Fila ${row.line}: cantidad_minima_mayor requiere precio_mayor`);
    return price === undefined ? { price: undefined, minQty: undefined } : { price, minQty: minQty || 1 };
  };

  /** Fecha, aviso y lote de una fila, ya validados. */
  const expiryOf = (row: Row) => {
    const date = parseImportDate(row.get('vence'));
    if (!date.ok) throw new AppError(date.error);
    const aviso = parseAvisoDays(row.get('aviso_vencimiento'));
    if (!aviso.ok) throw new AppError(aviso.error);
    return { expiresAt: date.value ?? undefined, aviso: aviso.value, lotCode: row.get('lote') || undefined };
  };

  try {
    await withTenant(ctx.tenantId, async (tx) => {
      await lock(tx, `catalog:${ctx.tenantId}`);
      const categories = await tx.category.findMany({ where: { tenantId: ctx.tenantId } });
      const brands = brandRegistry(await tx.product.findMany({ where: { tenantId: ctx.tenantId }, select: { brand: true } }));
      const stockItems: { variantId: string; quantity: number; unitCost?: number; lotCode?: string; expiresAt?: string }[] = [];
      const groups = new Map<string, { category: (typeof categories)[number]; rows: typeof rows }>();

      for (const row of rows) {
        try {
          const category = categories.find((c) => c.name.toLowerCase() === row.get('categoria').toLowerCase());
          if (!row.get('nombre')) throw new AppError('Falta el nombre');
          if (!category) throw new AppError(`La categoría "${row.get('categoria')}" no existe`);
          const { expiresAt, aviso, lotCode } = expiryOf(row);
          const quantity = num(row.get('stock'), 'stock');
          const or = [...(row.get('sku') ? [{ sku: row.get('sku') }] : []), ...(row.get('codigo_barras') ? [{ barcode: row.get('codigo_barras') }] : [])];
          const existing = or.length ? await tx.variant.findFirst({ where: { tenantId: ctx.tenantId, OR: or }, include: { product: true } }) : null;
          if (existing) {
            const hasWholesale = !!(row.get('precio_mayor') || row.get('cantidad_minima_mayor'));
            let changed = false;
            const typedBrand = row.get('marca').replace(/\s+/g, ' ').trim();
            if (typedBrand && typedBrand.toLowerCase() !== existing.product.brand.trim().toLowerCase()) warn(row.line, `Se ignora la marca "${typedBrand}": el producto ya existe${existing.product.brand.trim() ? ` con la marca "${existing.product.brand.trim()}"` : ' sin marca'} (se cambia desde su ficha).`);
            if (hasWholesale) {
              // Producto existente: se actualiza solo el precio por mayor (el precio unitario no cambia por esta vía).
              const w = wholesaleOf(row);
              const result = await updateWholesaleTx(tx, ctx, existing.id, w.price ?? null, w.minQty ?? null);
              if (result === 'updated') { report.wholesaleUpdated++; changed = true; } else report.wholesaleUnchanged++;
            }
            if (aviso !== null) {
              if (!existing.product.tracksExpiry) warn(row.line, 'Se ignora aviso_vencimiento: este producto no controla fecha de vencimiento.');
              else {
                const r = await setExpiryAlertDaysTx(tx, ctx, existing.product.id, existing.product.name, aviso);
                if (r === 'saved') { report.expiryAlertsSet++; changed = true; }
                else if (r === 'unavailable') warn(row.line, 'No se guardó el aviso propio: falta aplicar la migración de avisos por producto. El producto usa los días del negocio.');
              }
            }
            if (!quantity) {
              if (!hasWholesale && aviso === null) throw new AppError('El código ya existe y la fila no trae stock que sumar');
              if (expiresAt || lotCode) warn(row.line, 'Se ignoran lote y fecha de vencimiento: la fila no trae stock que sumar.');
              set(row.line, changed ? 'updated' : 'unchanged', changed ? 'Producto existente actualizado' : 'Sin cambios');
              continue;
            }
            if (existing.product.tracksExpiry && !expiresAt) throw new AppError('Este producto requiere fecha de vencimiento');
            if (expiresAt && expiresAt < today) warn(row.line, `La fecha de vencimiento ${expiresAt} ya pasó: el lote entrará como vencido.`);
            stockItems.push({ variantId: existing.id, quantity, unitCost: num(row.get('costo'), 'costo'), lotCode, expiresAt });
            set(row.line, 'stock', `Suma ${quantity} al stock${lotCode ? ` (lote ${lotCode})` : ''}`);
            continue;
          }
          const key = `${category.id}|${row.get('nombre').toLowerCase()}`;
          if (!groups.has(key)) groups.set(key, { category, rows: [] });
          groups.get(key)!.rows.push(row);
        } catch (e) {
          if (!(e instanceof AppError)) throw e;
          fail(row.line, e.message);
        }
      }

      for (const { category, rows: group } of groups.values()) {
        const defs = category.attributes as unknown as AttributeDef[];
        const attrs = (row: Row, perVariant: boolean) =>
          Object.fromEntries(defs.filter((d) => d.perVariant === perVariant).map((d) => [d.key, row.get(`attr:${d.key}`)]).filter(([, v]) => v));
        // Un error en una fila posterior del mismo producto se informa en la primera: se indica de cuál es.
        const at = <T>(row: Row, fn: () => T): T => {
          try { return fn(); } catch (e) { throw e instanceof AppError && row !== group[0] ? new AppError(`Fila ${row.line}: ${e.message}`) : e; }
        };
        try {
          const name = group[0].get('nombre');
          if (await tx.product.findFirst({ where: { tenantId: ctx.tenantId, categoryId: category.id, name: { equals: name, mode: 'insensitive' } } })) {
            throw new AppError(`El producto "${name}" ya existe: usa su sku o código de barras para sumar stock`);
          }
          // Marca: la de la primera fila con marca; si otras filas del mismo producto traen otra, se avisa.
          const brandRows = group.filter((r) => r.get('marca'));
          let brand = '';
          if (brandRows.length) {
            const first = normalizeBrand(brandRows[0].get('marca'), brands);
            if ('error' in first) throw new AppError(first.error);
            brand = first.brand;
            if (first.unified) { report.brandsUnified++; warn(brandRows[0].line, `Marca "${brandRows[0].get('marca')}" unificada con "${brand}".`); }
            for (const r of brandRows.slice(1)) {
              const other = normalizeBrand(r.get('marca'), brands);
              if ('error' in other) throw new AppError(other.error);
              if (other.brand !== brand) warn(r.line, `Las filas de "${name}" traen marcas distintas: se usa "${brand}".`);
            }
          }
          // Aviso de vencimiento: el primero indicado; solo tiene sentido en categorías que controlan vencimiento.
          const avisos = group.map((r) => ({ line: r.line, value: at(r, () => expiryOf(r).aviso) })).filter((a) => a.value !== null);
          const aviso = avisos[0]?.value ?? null;
          if (aviso !== null && !category.tracksExpiry) warn(avisos[0].line, `Se ignora aviso_vencimiento: la categoría "${category.name}" no controla fecha de vencimiento.`);
          for (const a of avisos.slice(1)) if (a.value !== aviso) warn(a.line, `Las filas de "${name}" traen avisos distintos: se usa ${aviso} días.`);
          const keepsDates = category.tracksExpiry || offersOptionalExpiry(ctx.businessType);
          const parsed = productInput.safeParse({
            categoryId: category.id, name, brand, tracksExpiry: category.tracksExpiry,
            attributes: attrs(group[0], false), branchId: input.branchId,
            variants: group.map((row) => {
              const price = at(row, () => num(row.get('precio'), 'precio'));
              if (price === undefined) throw new AppError(`Fila ${row.line}: falta el precio`);
              const stock = at(row, () => num(row.get('stock'), 'stock'));
              const { expiresAt, lotCode } = at(row, () => expiryOf(row));
              if (!stock && (expiresAt || lotCode)) warn(row.line, 'Se ignoran lote y fecha de vencimiento: la fila no trae stock inicial.');
              else if (stock && expiresAt && !keepsDates) warn(row.line, 'Se ignora la fecha de vencimiento: este rubro no la usa en categorías sin control de vencimiento.');
              else if (stock && expiresAt && expiresAt < today) warn(row.line, `La fecha de vencimiento ${expiresAt} ya pasó: el lote entrará como vencido.`);
              return variantInput.parse({
                sku: row.get('sku'), barcode: row.get('codigo_barras'), attributes: attrs(row, true), price,
                wholesalePrice: wholesaleOf(row).price, wholesaleMinQty: wholesaleOf(row).minQty,
                cost: num(row.get('costo'), 'costo'), minStock: num(row.get('stock_minimo'), 'stock_minimo') ?? 0,
                initialStock: stock, lotCode, expiresAt,
              });
            }),
          });
          if (!parsed.success) throw new AppError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
          // Los errores de validación ocurren antes de escribir en la base, así que se pueden acumular.
          const saved = await saveProductTx(tx, ctx, parsed.data);
          if (aviso !== null && category.tracksExpiry) {
            const r = await setExpiryAlertDaysTx(tx, ctx, saved.id, name, aviso);
            if (r === 'saved') report.expiryAlertsSet++;
            else if (r === 'unavailable') warn(avisos[0].line, 'No se guardó el aviso propio: falta aplicar la migración de avisos por producto. El producto usa los días del negocio.');
          }
          report.newProducts++;
          report.newVariants += group.length;
          report.stockLines += parsed.data.variants.filter((v) => v.initialStock).length;
          for (const r of group) set(r.line, 'created', `Producto "${name}" creado${brand ? ` · ${brand}` : ''}`);
        } catch (e) {
          if (e instanceof AppError) {
            fail(group[0].line, e.message);
            for (const r of group.slice(1)) set(r.line, 'error', `No se importó: error en la fila ${group[0].line}`);
          } else if (e && typeof e === 'object' && 'issues' in e) {
            const message = 'Valores fuera de rango (revisa precio, costo y stock; máximo 2 decimales en importes)';
            fail(group[0].line, message);
            for (const r of group.slice(1)) set(r.line, 'error', `No se importó: error en la fila ${group[0].line}`);
          } else throw e;
        }
      }

      if (stockItems.length && !report.errors.length) {
        const id = randomUUID();
        await stockIn(tx, ctx, { branchId: input.branchId, reason: 'Ingreso masivo', initial: false, items: stockItems }, { time: new Date(), deviceKey: 'import', opId: id });
      }
      report.stockLines += stockItems.length;
      if (report.errors.length || input.dryRun) throw new Rollback();
    }, { timeout: 120_000 });
    report.ok = true;
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
    report.ok = report.errors.length === 0;
  }
  report.errors.sort((a, b) => a.row - b.row);
  report.warnings.sort((a, b) => a.row - b.row);
  report.rowResults = rows.map((r) => ({ row: r.line, ...(state.get(r.line) ?? { status: 'unchanged' as RowStatus, message: '' }), warnings: notes.get(r.line) ?? [] }));
  for (const r of report.rowResults) report.summary[r.status]++;
  report.summary.warnings = report.warnings.length;
  return report;
}
