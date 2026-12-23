import { z } from 'zod';
import { attributeDefSchema, validateAttributes, type AttributeDef, offersOptionalExpiry } from '@/shared/attributes';
import { internalBarcode, internalSku } from '@/shared/codes';
import { audit } from '../audit';
import { need, needBranch, needModule, type Ctx } from '../context';
import { lock, optional, withTenant, type Tx } from '../db';
import { AppError, conflict, notFound } from '../errors';
import { addMovements } from './stock';

export const categoryInput = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1).max(60),
  tracksExpiry: z.boolean().default(false),
  /** Aplicar el control de vencimiento de la categoría a todos sus productos, aunque no haya cambiado. */
  applyExpiry: z.boolean().optional(),
  attributes: z.array(attributeDefSchema).max(30),
});

export async function saveCategory(ctx: Ctx, input: z.infer<typeof categoryInput>) {
  need(ctx, 'catalog.manage');
  if (new Set(input.attributes.map((a) => a.key)).size !== input.attributes.length) throw new AppError('Hay atributos repetidos');
  return withTenant(ctx.tenantId, async (tx) => {
    const same = await tx.category.findFirst({ where: { tenantId: ctx.tenantId, name: { equals: input.name, mode: 'insensitive' } } });
    if (same && same.id !== input.id) throw conflict('Ya existe una categoría con ese nombre');
    const data = { name: input.name, tracksExpiry: input.tracksExpiry, attributes: input.attributes };
    if (input.id) {
      const found = await tx.category.findFirst({ where: { tenantId: ctx.tenantId, id: input.id } });
      if (!found) throw notFound('Categoría');
      await tx.category.update({ where: { id: found.id }, data });
      // Activar el control de vencimiento en la categoría lo aplica a sus productos; desactivarlo también.
      // `applyExpiry` permite alinear productos que quedaron distintos de su categoría.
      if (found.tracksExpiry !== input.tracksExpiry || input.applyExpiry) {
        await tx.product.updateMany({ where: { tenantId: ctx.tenantId, categoryId: found.id }, data: { tracksExpiry: input.tracksExpiry } });
      }
      return { id: found.id };
    }
    const created = await tx.category.create({ data: { ...data, tenantId: ctx.tenantId } });
    return { id: created.id };
  });
}

const money = z.number().min(0).max(10_000_000).multipleOf(0.01);
export const variantInput = z.object({
  id: z.string().optional(),
  sku: z.string().trim().max(60).default(''),
  barcode: z.string().trim().max(60).default(''),
  attributes: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
  price: money,
  cost: money.optional(),
  /** Precio por mayor/caja y cantidad mínima. Solo con el módulo `wholesale`. */
  wholesalePrice: money.nullable().optional(),
  wholesaleMinQty: z.number().positive().max(1_000_000).multipleOf(0.001).nullable().optional(),
  minStock: z.number().min(0).max(1_000_000).multipleOf(0.001).default(0),
  active: z.boolean().default(true),
  initialStock: z.number().min(0).max(1_000_000).multipleOf(0.001).optional(),
  lotCode: z.string().trim().max(60).optional(),
  expiresAt: z.string().date().optional(),
});
export const productInput = z.object({
  id: z.string().optional(),
  categoryId: z.string(),
  name: z.string().trim().min(1).max(150),
  brand: z.string().trim().max(80).default(''),
  description: z.string().trim().max(1000).default(''),
  tracksExpiry: z.boolean().default(false),
  /** Días de aviso propios de este producto (1–365). `null` = usar el valor del negocio; ausente = no se toca. Solo con control de vencimiento. */
  expiryAlertDays: z.number().int().min(1).max(365).nullable().optional(),
  attributes: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
  active: z.boolean().default(true),
  /** Sucursal donde se registra el stock inicial. */
  branchId: z.string().optional(),
  variants: z.array(variantInput).min(1).max(200),
});
export type ProductInput = z.infer<typeof productInput>;

async function nextValue(tx: Tx, tenantId: string, key: string) {
  const row = await tx.counter.upsert({
    where: { tenantId_key: { tenantId, key } }, create: { tenantId, key, value: 1 }, update: { value: { increment: 1 } },
  });
  return row.value;
}

/** Genera un código que no choque con los ingresados manualmente. */
async function freshCode(tx: Tx, tenantId: string, field: 'sku' | 'barcode', make: (n: number) => string, reserved: Set<string>) {
  for (let i = 0; i < 1000; i++) {
    const code = make(await nextValue(tx, tenantId, field));
    if (!reserved.has(code) && !(await tx.variant.findFirst({ where: { tenantId, [field]: code }, select: { id: true } }))) return code;
  }
  throw new AppError('No se pudo generar un código único');
}

export type ExpiryAlertResult = 'saved' | 'unchanged' | 'unavailable';

/**
 * Fija (o quita con `null`) el aviso de vencimiento propio de un producto. Va dentro de `optional`: si aún no se
 * aplicó la migración devuelve `unavailable` y el producto sigue con el valor del negocio, sin romper nada.
 */
export async function setExpiryAlertDaysTx(tx: Tx, ctx: Ctx, productId: string, name: string, days: number | null): Promise<ExpiryAlertResult> {
  return optional<ExpiryAlertResult>(tx, async () => {
    const key = { tenantId: ctx.tenantId, productId };
    const current = (await tx.productExpiryAlert.findUnique({ where: { tenantId_productId: key } }))?.days ?? null;
    if (current === days) return 'unchanged';
    if (days === null) await tx.productExpiryAlert.deleteMany({ where: key });
    else await tx.productExpiryAlert.upsert({ where: { tenantId_productId: key }, create: { ...key, days }, update: { days } });
    await audit(tx, ctx, 'product.expiry_alert', 'Product', productId, { from: current, to: days, name });
    return 'saved';
  }, 'unavailable');
}

/** Guarda los días de aviso propios del producto. Sin control de vencimiento no hay override (se quita el que hubiera). */
async function saveExpiryAlertDays(tx: Tx, ctx: Ctx, productId: string, input: ProductInput, wasTracking: boolean) {
  const touched = input.expiryAlertDays !== undefined || (wasTracking && !input.tracksExpiry);
  if (!touched) return;
  await setExpiryAlertDaysTx(tx, ctx, productId, input.name, input.tracksExpiry ? input.expiryAlertDays ?? null : null);
}

export async function saveProductTx(tx: Tx, ctx: Ctx, input: ProductInput) {
  const category = await tx.category.findFirst({ where: { tenantId: ctx.tenantId, id: input.categoryId } });
  if (!category) throw notFound('Categoría');
  const defs = category.attributes as unknown as AttributeDef[];
  const own = validateAttributes(defs, input.attributes, false);
  const errors = [...own.errors];
  const variantAttrs = input.variants.map((v, i) => {
    const r = validateAttributes(defs, v.attributes, true);
    errors.push(...r.errors.map((e) => `Variante ${i + 1}: ${e}`));
    return r.values;
  });
  if (errors.length) throw new AppError(errors.join('. '));

  const existing = input.id
    ? await tx.product.findFirst({ where: { tenantId: ctx.tenantId, id: input.id }, include: { variants: true } })
    : null;
  if (input.id && !existing) throw notFound('Producto');
  const data = {
    categoryId: category.id, name: input.name, brand: input.brand, description: input.description,
    tracksExpiry: input.tracksExpiry, attributes: own.values, active: input.active,
  };
  const product = existing
    ? await tx.product.update({ where: { id: existing.id }, data })
    : await tx.product.create({ data: { ...data, tenantId: ctx.tenantId } });

  await saveExpiryAlertDays(tx, ctx, product.id, input, existing?.tracksExpiry ?? false);

  const reservedSku = new Set(input.variants.map((v) => v.sku).filter(Boolean));
  const reservedBar = new Set(input.variants.map((v) => v.barcode).filter(Boolean));
  if (reservedSku.size !== input.variants.filter((v) => v.sku).length || reservedBar.size !== input.variants.filter((v) => v.barcode).length) {
    throw new AppError('Hay códigos repetidos entre las variantes');
  }
  const ids: string[] = [];
  const variantChanges: string[] = [];
  let initialUnits = 0;
  for (const [i, v] of input.variants.entries()) {
    const current = v.id ? existing?.variants.find((x) => x.id === v.id) : undefined;
    if (v.id && !current) throw notFound('Variante');
    const sku = v.sku || current?.sku || (await freshCode(tx, ctx.tenantId, 'sku', (n) => internalSku(category.name, n), reservedSku));
    const barcode = v.barcode || current?.barcode || (await freshCode(tx, ctx.tenantId, 'barcode', internalBarcode, reservedBar));
    const clash = await tx.variant.findFirst({
      where: { tenantId: ctx.tenantId, OR: [{ sku }, { barcode }], ...(current ? { id: { not: current.id } } : {}) },
    });
    if (clash) throw conflict(`El código ${clash.sku === sku ? sku : barcode} ya está en uso`);
    const priceChanged = current && Number(current.price) !== v.price;
    if (priceChanged) need(ctx, 'prices.manage');
    // El precio por mayor lo habilita el SuperAdmin (módulo) y lo fija quien puede cambiar precios.
    const wholesale = v.wholesalePrice ? { wholesalePrice: v.wholesalePrice, wholesaleMinQty: v.wholesaleMinQty ?? 1 } : { wholesalePrice: null, wholesaleMinQty: null };
    // `undefined` = no se toca (p. ej. módulo apagado); `null` o 0 = quitar el precio por mayor.
    const touched = v.wholesalePrice !== undefined;
    const wholesaleChanged = touched && (Number(current?.wholesalePrice ?? 0) !== Number(wholesale.wholesalePrice ?? 0) || Number(current?.wholesaleMinQty ?? 0) !== Number(wholesale.wholesaleMinQty ?? 0));
    if (wholesaleChanged) {
      needModule(ctx, 'wholesale');
      need(ctx, 'prices.manage');
      if (wholesale.wholesalePrice !== null && wholesale.wholesalePrice > v.price) throw new AppError('El precio por mayor no puede superar el precio unitario');
    }
    if (current) {
      if (Number(current.minStock) !== v.minStock) variantChanges.push(`${sku}: stock mínimo ${Number(current.minStock)} → ${v.minStock}`);
      if (current.active !== v.active) variantChanges.push(`${sku}: ${v.active ? 'activada' : 'desactivada'}`);
      if (current.sku !== sku || current.barcode !== barcode) variantChanges.push(`${sku}: cambió el código`);
    }
    const row = { sku, barcode, attributes: variantAttrs[i], price: v.price, ...(wholesaleChanged ? wholesale : {}), minStock: v.minStock, active: v.active, ...(v.cost !== undefined ? { cost: v.cost } : {}) };
    const saved = current
      ? await tx.variant.update({ where: { id: current.id }, data: row })
      : await tx.variant.create({ data: { ...row, tenantId: ctx.tenantId, productId: product.id } });
    ids.push(saved.id);
    if (wholesaleChanged) {
      await tx.wholesalePriceHistory.create({ data: { tenantId: ctx.tenantId, variantId: saved.id, price: wholesale.wholesalePrice, minQty: wholesale.wholesaleMinQty, changedBy: ctx.userId } });
      await audit(tx, ctx, 'wholesale.change', 'Variant', saved.id, { from: current?.wholesalePrice == null ? null : Number(current.wholesalePrice), to: wholesale.wholesalePrice, minQty: wholesale.wholesaleMinQty, sku });
    }
    if (!current || priceChanged) {
      await tx.priceHistory.create({ data: { tenantId: ctx.tenantId, variantId: saved.id, price: v.price, changedBy: ctx.userId } });
    }
    if (priceChanged) await audit(tx, ctx, 'price.change', 'Variant', saved.id, { from: Number(current.price), to: v.price, sku });

    if (!current && v.initialStock) {
      need(ctx, 'stock.in');
      if (!input.branchId) throw new AppError('Indica la sucursal del stock inicial');
      needBranch(ctx, input.branchId);
      let lotId: string | null = null;
      if (input.tracksExpiry && !v.expiresAt) throw new AppError('Indica la fecha de vencimiento del stock inicial');
      const expiresAt = input.tracksExpiry || offersOptionalExpiry(ctx.businessType) ? v.expiresAt : undefined;
      if (expiresAt || v.lotCode) {
        const lot = await tx.lot.create({
          data: { tenantId: ctx.tenantId, variantId: saved.id, code: v.lotCode || `V-${expiresAt}`, expiresAt: expiresAt ? new Date(`${expiresAt}T00:00:00Z`) : null },
        });
        lotId = lot.id;
      }
      initialUnits += v.initialStock;
      await addMovements(tx, ctx, [{
        branchId: input.branchId, variantId: saved.id, lotId, type: 'INITIAL', quantity: v.initialStock,
        unitCost: v.cost ?? 0, reason: 'Stock inicial', refType: 'product', refId: product.id, occurredAt: new Date(),
      }]);
    }
  }
  if (!existing) {
    await audit(tx, ctx, 'product.create', 'Product', product.id, { name: input.name, brand: input.brand, category: category.name, variants: ids.length, initialUnits });
  } else {
    const changes = [
      existing.name !== input.name && `nombre: ${existing.name} → ${input.name}`,
      existing.brand !== input.brand && `marca: ${existing.brand || '—'} → ${input.brand || '—'}`,
      existing.categoryId !== category.id && `categoría → ${category.name}`,
      existing.tracksExpiry !== input.tracksExpiry && `control de vencimiento: ${input.tracksExpiry ? 'activado' : 'desactivado'}`,
      existing.active !== input.active && `producto ${input.active ? 'activado' : 'desactivado'}`,
      ...variantChanges,
    ].filter((c): c is string => !!c);
    if (changes.length) await audit(tx, ctx, 'product.update', 'Product', product.id, { name: input.name, changes });
  }
  return { id: product.id, variantIds: ids };
}

export async function saveProduct(ctx: Ctx, input: ProductInput) {
  need(ctx, 'catalog.manage');
  // Corregir un producto existente es del Administrador; cualquier otro rol con catalog.manage solo puede crear.
  if (input.id) need(ctx, 'product.edit');
  return withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, `catalog:${ctx.tenantId}`);
    return saveProductTx(tx, ctx, input);
  }, { timeout: 60_000 });
}

/**
 * Cambia el precio por mayor de una variante existente (carga masiva). Exige el módulo `wholesale` y `prices.manage`;
 * registra historial y auditoría solo si algo cambió. Devuelve si hubo cambio.
 */
export async function updateWholesaleTx(tx: Tx, ctx: Ctx, variantId: string, price: number | null, minQty: number | null): Promise<'updated' | 'unchanged'> {
  needModule(ctx, 'wholesale');
  need(ctx, 'prices.manage');
  const v = await tx.variant.findFirst({ where: { tenantId: ctx.tenantId, id: variantId } });
  if (!v) throw notFound('Variante');
  const next = price ? { wholesalePrice: price, wholesaleMinQty: minQty ?? 1 } : { wholesalePrice: null, wholesaleMinQty: null };
  if (next.wholesalePrice !== null && next.wholesalePrice > Number(v.price)) throw new AppError('El precio por mayor no puede superar el precio unitario');
  if (Number(v.wholesalePrice ?? 0) === Number(next.wholesalePrice ?? 0) && Number(v.wholesaleMinQty ?? 0) === Number(next.wholesaleMinQty ?? 0)) return 'unchanged';
  await tx.variant.update({ where: { id: v.id }, data: next });
  await tx.wholesalePriceHistory.create({ data: { tenantId: ctx.tenantId, variantId: v.id, price: next.wholesalePrice, minQty: next.wholesaleMinQty, changedBy: ctx.userId } });
  await audit(tx, ctx, 'wholesale.change', 'Variant', v.id, { from: v.wholesalePrice === null ? null : Number(v.wholesalePrice), to: next.wholesalePrice, minQty: next.wholesaleMinQty, sku: v.sku, source: 'import' });
  return 'updated';
}

const count = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/** Todo lo que impide eliminar un producto: historial que quedaría sin su producto. Vacío = se puede eliminar. */
export async function productHistory(tx: Tx, ctx: Ctx, variantIds: string[]): Promise<string[]> {
  const where = { tenantId: ctx.tenantId, variantId: { in: variantIds } };
  const [movements, saleItems, transfers, imports, restocks] = await Promise.all([
    tx.stockMovement.count({ where }), tx.saleItem.findMany({ where, select: { saleId: true } }), tx.transferItem.count({ where }),
    tx.importOrderItem.count({ where }), tx.restockLog.count({ where }),
  ]);
  // Los ajustes guardan sus líneas en JSON.
  let adjustments = 0;
  for (const variantId of variantIds) {
    const [row] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "Adjustment" WHERE "tenantId" = ${ctx.tenantId} AND items @> ${JSON.stringify([{ variantId }])}::jsonb`;
    adjustments += row.n;
  }
  const sales = [...new Set(saleItems.map((i) => i.saleId))];
  const documents = sales.length ? await tx.electronicDocument.count({ where: { tenantId: ctx.tenantId, saleId: { in: sales } } }) : 0;
  return [
    sales.length && count(sales.length, 'venta', 'ventas'),
    documents && count(documents, 'comprobante electrónico', 'comprobantes electrónicos'),
    movements && count(movements, 'movimiento de kárdex', 'movimientos de kárdex'),
    transfers && count(transfers, 'traslado', 'traslados'),
    adjustments && count(adjustments, 'ajuste de stock', 'ajustes de stock'),
    imports && count(imports, 'orden de importación', 'órdenes de importación'),
    restocks && count(restocks, 'reposición', 'reposiciones'),
  ].filter((x): x is string => !!x);
}

/**
 * Elimina un producto con todas sus variantes, solo si nunca tuvo ventas, comprobantes, compras ni movimientos.
 * Con historial se rechaza (409): el kárdex y los comprobantes no pueden quedar apuntando a un producto inexistente.
 * Solo el Administrador. El historial de precios del propio producto queda (es de solo inserción).
 */
export async function deleteProduct(ctx: Ctx, productId: string) {
  need(ctx, 'catalog.manage');
  need(ctx, 'product.edit');
  return withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, `catalog:${ctx.tenantId}`);
    // Mientras se comprueba el historial no puede entrar una venta ni un movimiento de ninguna sucursal.
    const branches = await tx.branch.findMany({ where: { tenantId: ctx.tenantId }, select: { id: true }, orderBy: { id: 'asc' } });
    for (const b of branches) await lock(tx, `branch:${ctx.tenantId}:${b.id}`);
    const product = await tx.product.findFirst({ where: { tenantId: ctx.tenantId, id: productId }, include: { variants: true } });
    if (!product) throw notFound('Producto');
    const ids = product.variants.map((v) => v.id);
    const history = await productHistory(tx, ctx, ids);
    if (history.length) {
      throw conflict(`No se puede eliminar «${product.name}»: ya tiene historial (${history.join('; ')}). Corrige su nombre o desactívalo para que no aparezca en las ventas.`);
    }
    await tx.lot.deleteMany({ where: { tenantId: ctx.tenantId, variantId: { in: ids } } });
    await tx.stockBalance.deleteMany({ where: { tenantId: ctx.tenantId, variantId: { in: ids } } });
    await tx.variant.deleteMany({ where: { tenantId: ctx.tenantId, id: { in: ids } } });
    await optional(tx, () => tx.productExpiryAlert.deleteMany({ where: { tenantId: ctx.tenantId, productId: product.id } }), undefined);
    await tx.product.delete({ where: { id: product.id } });
    await audit(tx, ctx, 'product.delete', 'Product', product.id, {
      name: product.name, brand: product.brand, categoryId: product.categoryId, variants: product.variants.map((v) => ({ sku: v.sku, barcode: v.barcode, price: Number(v.price) })),
    });
    return { id: product.id, variants: ids.length };
  }, { timeout: 60_000 });
}
