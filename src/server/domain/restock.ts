import { audit } from '../audit';
import { needBranch } from '../context';
import { notFound } from '../errors';
import { getVariants } from './stock';
import type { Handler } from './types';

/**
 * Reposición a góndola dentro de una misma sucursal (almacén interno → piso de venta).
 * No mueve stock (sigue siendo la misma sucursal): deja un registro auditado de quién repuso qué.
 */
export const logRestock: Handler<'restock.log'> = async (tx, ctx, p, meta) => {
  needBranch(ctx, p.branchId);
  const variants = await getVariants(tx, ctx, p.items.map((i) => i.variantId));
  for (const i of p.items) if (!variants.has(i.variantId)) throw notFound('Producto');
  await tx.restockLog.createMany({
    data: p.items.map((i) => ({
      tenantId: ctx.tenantId, restockId: p.restockId, branchId: p.branchId, variantId: i.variantId, quantity: i.quantity, userId: ctx.userId, note: p.note, createdAt: meta.time,
    })),
  });
  await audit(tx, ctx, 'restock.log', 'RestockLog', p.restockId, { branchId: p.branchId, note: p.note, items: p.items.map((i) => ({ variantId: i.variantId, quantity: i.quantity })) });
  return { restockId: p.restockId, lines: p.items.length };
};
