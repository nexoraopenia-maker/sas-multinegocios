import { z } from 'zod';
import { allocateLandedCost, canMoveTo, IMPORT_CURRENCIES, IMPORT_STATUSES, isValidDua, type ImportStatus } from '@/shared/imports';
import { audit } from '../audit';
import { need, needBranch, needModule, type Ctx } from '../context';
import { lock, withTenant, type Tx } from '../db';
import { AppError, conflict, notFound } from '../errors';
import { stockIn } from './inventory-ops';
import type { Handler } from './types';

const money = z.number().min(0).max(100_000_000).multipleOf(0.01);
export const importOrderInput = z.object({
  id: z.string().optional(),
  branchId: z.string(),
  supplierName: z.string().trim().min(1).max(120),
  supplierCountry: z.string().trim().max(60).default(''),
  supplierDoc: z.string().trim().max(40).default(''),
  dua: z.string().trim().max(30).nullish(),
  currency: z.enum(IMPORT_CURRENCIES).default('USD'),
  exchangeRate: z.number().positive().max(1000).multipleOf(0.000001).default(1),
  freight: money.default(0), insurance: money.default(0), duties: money.default(0), otherCosts: money.default(0),
  etaDate: z.string().date().nullish(),
  notes: z.string().trim().max(500).default(''),
  items: z.array(z.object({ variantId: z.string(), quantity: z.number().positive().max(10_000_000).multipleOf(0.001), unitFob: z.number().min(0).max(100_000_000).multipleOf(0.0001) })).min(1).max(300),
});

function guard(ctx: Ctx) {
  need(ctx, 'imports.manage');
  needModule(ctx, 'imports');
}

const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
type OrderRow = Awaited<ReturnType<Tx['importOrder']['findFirstOrThrow']>>;
const dto = (o: OrderRow, items: { id: string; variantId: string; quantity: unknown; unitFob: unknown; landedUnitCost: unknown }[]) => ({
  id: o.id, branchId: o.branchId, reference: o.reference, supplierName: o.supplierName, supplierCountry: o.supplierCountry, supplierDoc: o.supplierDoc, dua: o.dua,
  status: o.status as ImportStatus, currency: o.currency, exchangeRate: Number(o.exchangeRate), freight: Number(o.freight), insurance: Number(o.insurance), duties: Number(o.duties),
  otherCosts: Number(o.otherCosts), etaDate: day(o.etaDate), notes: o.notes, receivedAt: o.receivedAt?.toISOString() ?? null, createdAt: o.createdAt.toISOString(),
  items: items.map((i) => ({ id: i.id, variantId: i.variantId, quantity: Number(i.quantity), unitFob: Number(i.unitFob), landedUnitCost: i.landedUnitCost == null ? null : Number(i.landedUnitCost) })),
});

export async function listOrders(ctx: Ctx) {
  guard(ctx);
  return withTenant(ctx.tenantId, async (tx) => {
    const orders = await tx.importOrder.findMany({ where: { tenantId: ctx.tenantId, branchId: { in: ctx.branchIds } }, orderBy: { createdAt: 'desc' }, take: 200 });
    const items = await tx.importOrderItem.findMany({ where: { tenantId: ctx.tenantId, orderId: { in: orders.map((o) => o.id) } } });
    return orders.map((o) => dto(o, items.filter((i) => i.orderId === o.id)));
  });
}

async function loadOrder(tx: Tx, ctx: Ctx, id: string) {
  const order = await tx.importOrder.findFirst({ where: { tenantId: ctx.tenantId, id } });
  if (!order) throw notFound('Orden de importación');
  needBranch(ctx, order.branchId);
  return order;
}

export async function saveOrder(ctx: Ctx, input: z.infer<typeof importOrderInput>) {
  guard(ctx);
  needBranch(ctx, input.branchId);
  if (input.dua && !isValidDua(input.dua)) throw new AppError('El número de DAM/DUA solo admite letras, números y guiones (6 a 30 caracteres)');
  if (new Set(input.items.map((i) => i.variantId)).size !== input.items.length) throw new AppError('Hay productos repetidos en la orden');
  const rate = input.currency === 'PEN' ? 1 : input.exchangeRate;
  return withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, `imports:${ctx.tenantId}`);
    const found = await tx.variant.count({ where: { tenantId: ctx.tenantId, id: { in: input.items.map((i) => i.variantId) } } });
    if (found !== input.items.length) throw notFound('Producto');
    const data = {
      branchId: input.branchId, supplierName: input.supplierName, supplierCountry: input.supplierCountry, supplierDoc: input.supplierDoc, dua: input.dua || null,
      currency: input.currency, exchangeRate: rate, freight: input.freight, insurance: input.insurance, duties: input.duties, otherCosts: input.otherCosts,
      etaDate: input.etaDate ? new Date(`${input.etaDate}T00:00:00Z`) : null, notes: input.notes,
    };
    let orderId: string;
    if (input.id) {
      const current = await loadOrder(tx, ctx, input.id);
      if (['RECEIVED', 'CANCELLED'].includes(current.status)) throw conflict('La orden ya está cerrada y no se puede editar');
      await tx.importOrder.update({ where: { id: current.id }, data });
      await tx.importOrderItem.deleteMany({ where: { tenantId: ctx.tenantId, orderId: current.id } });
      orderId = current.id;
    } else {
      const counter = await tx.counter.upsert({ where: { tenantId_key: { tenantId: ctx.tenantId, key: 'import' } }, create: { tenantId: ctx.tenantId, key: 'import', value: 1 }, update: { value: { increment: 1 } } });
      orderId = (await tx.importOrder.create({ data: { ...data, tenantId: ctx.tenantId, reference: `IMP-${String(counter.value).padStart(6, '0')}`, createdBy: ctx.userId } })).id;
    }
    await tx.importOrderItem.createMany({ data: input.items.map((i) => ({ tenantId: ctx.tenantId, orderId, variantId: i.variantId, quantity: i.quantity, unitFob: i.unitFob })) });
    await audit(tx, ctx, input.id ? 'import.update' : 'import.create', 'ImportOrder', orderId, { supplier: input.supplierName, currency: input.currency, items: input.items.length });
    const order = await tx.importOrder.findFirstOrThrow({ where: { id: orderId } });
    return dto(order, await tx.importOrderItem.findMany({ where: { tenantId: ctx.tenantId, orderId } }));
  });
}

export const moveInput = z.object({ status: z.enum(IMPORT_STATUSES) });

/** Avanza el embarque: pedido → tránsito → puerto → nacionalizado (exige DAM/DUA). «Recibido» solo con el ingreso a almacén. */
export async function moveOrder(ctx: Ctx, id: string, to: ImportStatus) {
  guard(ctx);
  return withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, `import:${ctx.tenantId}:${id}`);
    const order = await loadOrder(tx, ctx, id);
    if (!canMoveTo(order.status as ImportStatus, to)) throw conflict(`No se puede pasar de «${order.status}» a «${to}»`);
    if (to === 'NATIONALIZED' && !order.dua) throw new AppError('Registra el número de DAM/DUA antes de marcar la orden como nacionalizada');
    await tx.importOrder.update({ where: { id }, data: { status: to } });
    await audit(tx, ctx, 'import.status', 'ImportOrder', id, { from: order.status, to, reference: order.reference });
    return { id, status: to };
  });
}

/**
 * Ingresa a almacén una orden nacionalizada: prorratea flete, seguro, derechos y otros gastos según el valor FOB de cada línea
 * y registra el ingreso (kárdex y costo promedio) con ese costo puesto en almacén. Una orden solo se recibe una vez.
 */
export const receiveImport: Handler<'import.receive'> = async (tx, ctx, p, meta) => {
  await lock(tx, `import:${ctx.tenantId}:${p.orderId}`);
  const order = await loadOrder(tx, ctx, p.orderId);
  needBranch(ctx, p.branchId);
  if (order.status === 'RECEIVED') throw conflict('Esta orden ya fue recibida');
  if (order.status !== 'NATIONALIZED') throw new AppError('Solo se recibe una orden nacionalizada (con su DAM/DUA)');
  const items = await tx.importOrderItem.findMany({ where: { tenantId: ctx.tenantId, orderId: order.id }, orderBy: { id: 'asc' } });
  if (!items.length) throw new AppError('La orden no tiene productos');
  const landed = allocateLandedCost(
    items.map((i) => ({ variantId: i.variantId, quantity: Number(i.quantity), unitFob: Number(i.unitFob) })), Number(order.exchangeRate),
    { freight: Number(order.freight), insurance: Number(order.insurance), duties: Number(order.duties), otherCosts: Number(order.otherCosts) },
  );
  for (const [i, line] of landed.entries()) {
    await tx.importOrderItem.update({ where: { id: items[i].id }, data: { landedUnitCost: line.landedUnit } });
  }
  await stockIn(tx, ctx, {
    branchId: p.branchId, reason: `Importación ${order.reference}`, initial: false, scanId: null, document: null,
    items: landed.map((l) => {
      const lot = p.lots.find((x) => x.variantId === l.variantId);
      return { variantId: l.variantId, quantity: l.quantity, unitCost: l.landedUnit, lotCode: lot?.lotCode ?? null, expiresAt: lot?.expiresAt ?? null };
    }),
  }, meta);
  await tx.importOrder.update({ where: { id: order.id }, data: { status: 'RECEIVED', receivedAt: meta.time, receivedBy: ctx.userId, branchId: p.branchId } });
  await audit(tx, ctx, 'import.receive', 'ImportOrder', order.id, { reference: order.reference, lines: landed.length, expenses: landed.reduce((s, l) => s + l.expenseShare, 0) });
  return { orderId: order.id, reference: order.reference, lines: landed.map((l) => ({ variantId: l.variantId, landedUnit: l.landedUnit })) };
};
