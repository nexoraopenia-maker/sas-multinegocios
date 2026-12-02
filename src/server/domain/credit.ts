import { z } from 'zod';
import { money, round2 } from '@/shared/money';
import { audit } from '../audit';
import { need, needBranch, needModule, type Ctx } from '../context';
import { lock, withTenant, type Tx } from '../db';
import { AppError, conflict, notFound } from '../errors';
import { receiptNumber } from '@/shared/codes';
import { allocateFifo, installmentState, overdueSummary, remaining, splitInstallments, type Installment } from '@/shared/credit';
import { todayISO, addDays } from '@/shared/stock';
import type { Handler } from './types';

const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/** Crea las cuotas de una cuenta nueva. */
export async function createSchedule(tx: Tx, ctx: Ctx, receivableId: string, principal: number, count: number, firstDue: string | null) {
  const rows = splitInstallments(principal, count, firstDue);
  await tx.receivableInstallment.createMany({
    data: rows.map((i) => ({ tenantId: ctx.tenantId, receivableId, number: i.number, dueDate: i.dueDate ? new Date(`${i.dueDate}T00:00:00Z`) : null, amount: i.amount })),
  });
  return rows;
}

/** Cronogramas de varias cuentas, por id de cuenta. */
export async function loadSchedules(tx: Tx, ctx: Ctx, receivableIds: string[]) {
  const rows = await tx.receivableInstallment.findMany({ where: { tenantId: ctx.tenantId, receivableId: { in: receivableIds } }, orderBy: { number: 'asc' } });
  const out = new Map<string, (Installment & { id: string })[]>();
  for (const r of rows) {
    const list = out.get(r.receivableId) ?? [];
    list.push({ id: r.id, number: r.number, dueDate: day(r.dueDate), amount: Number(r.amount), paid: Number(r.paid) });
    out.set(r.receivableId, list);
  }
  return out;
}

/** Cuotas vencidas y con saldo de un cliente, sumando todas sus cuentas abiertas. */
export async function customerOverdue(tx: Tx, ctx: Ctx, customerId: string, today = todayISO()) {
  const open = await tx.receivable.findMany({ where: { tenantId: ctx.tenantId, customerId, status: 'OPEN' }, select: { id: true } });
  const schedules = await loadSchedules(tx, ctx, open.map((r) => r.id));
  return [...schedules.values()].reduce((acc, sch) => {
    const o = overdueSummary(sch, today);
    return { count: acc.count + o.count, amount: round2(acc.amount + o.amount) };
  }, { count: 0, amount: 0 });
}

/** Abono a una cuenta por cobrar. El efectivo entra a la caja abierta, así que cuadra en el cierre. */
export const payCredit: Handler<'credit.pay'> = async (tx, ctx, p, meta) => {
  const sale = await tx.sale.findFirst({ where: { tenantId: ctx.tenantId, id: p.saleId } });
  if (!sale) throw notFound('Venta');
  needBranch(ctx, sale.branchId);
  await lock(tx, `branch:${ctx.tenantId}:${sale.branchId}`);
  const owed = await tx.receivable.findFirst({ where: { tenantId: ctx.tenantId, saleId: sale.id } });
  if (!owed) throw notFound('Cuenta por cobrar');
  if (owed.status !== 'OPEN') throw conflict('Esta cuenta ya está saldada o anulada');
  const balance = Number(owed.balance);
  if (p.amount > balance + 0.001) throw new AppError(`El abono (${money(p.amount)}) supera el saldo (${money(balance)})`);

  let cashSessionId: string | null = null;
  if (p.cashSessionId) {
    const session = await tx.cashSession.findFirst({ where: { tenantId: ctx.tenantId, id: p.cashSessionId, branchId: sale.branchId, closedAt: null } });
    if (!session) throw new AppError('La caja indicada no está abierta en esta sucursal');
    cashSessionId = session.id;
  } else if (p.method === 'CASH' && ctx.features.modules.cash) throw new AppError('Abre la caja para recibir efectivo');

  await tx.payment.create({
    data: {
      id: p.paymentId, tenantId: ctx.tenantId, saleId: sale.id, method: p.method, amount: p.amount, reference: p.reference || 'Abono',
      cashSessionId, collection: true, occurredAt: meta.time,
    },
  });
  // Se asigna a las cuotas pendientes más antiguas primero.
  const schedule = (await loadSchedules(tx, ctx, [owed.id])).get(owed.id) ?? [];
  const { allocations } = allocateFifo(schedule, p.amount);
  for (const a of allocations) {
    const row = schedule.find((i) => i.number === a.number)!;
    await tx.receivableInstallment.update({ where: { id: row.id }, data: { paid: { increment: a.amount } } });
  }
  const left = round2(balance - p.amount);
  await tx.receivable.update({ where: { id: owed.id }, data: { balance: left, status: left <= 0.004 ? 'PAID' : 'OPEN' } });
  await audit(tx, ctx, 'credit.pay', 'Receivable', owed.id, { amount: p.amount, method: p.method, balance: left, receipt: receiptNumber(sale.series, sale.number), allocations });
  return { receivableId: owed.id, balance: left, status: left <= 0.004 ? 'PAID' : 'OPEN', allocations };
};

/** Resumen financiero (módulo Finanzas): deuda por cobrar, antigüedad y cobranza reciente. Solo lectura. */
export async function financeSummary(ctx: Ctx, branchId?: string) {
  need(ctx, 'finance.view');
  needModule(ctx, 'finance');
  const branchIds = branchId ? (needBranch(ctx, branchId), [branchId]) : ctx.branchIds;
  return withTenant(ctx.tenantId, async (tx) => {
    const today = todayISO();
    const open = await tx.receivable.findMany({ where: { tenantId: ctx.tenantId, status: 'OPEN', branchId: { in: branchIds } } });
    const customers = await tx.customer.findMany({ where: { tenantId: ctx.tenantId, id: { in: open.map((r) => r.customerId) } }, select: { id: true, name: true } });
    const aging = { current: 0, d1_30: 0, d31_60: 0, d61plus: 0 };
    const byCustomer = new Map<string, number>();
    const schedules = await loadSchedules(tx, ctx, open.map((r) => r.id));
    for (const r of open) {
      byCustomer.set(r.customerId, round2((byCustomer.get(r.customerId) ?? 0) + Number(r.balance)));
      // La antigüedad se mide por cuota: cada cuota con saldo cae en su tramo.
      for (const i of schedules.get(r.id) ?? []) {
        const owedNow = remaining(i);
        if (owedNow <= 0.004) continue;
        const late = i.dueDate && installmentState(i, today) === 'OVERDUE' ? Math.floor((Date.parse(today) - Date.parse(i.dueDate)) / 86400_000) : 0;
        if (late <= 0) aging.current = round2(aging.current + owedNow);
        else if (late <= 30) aging.d1_30 = round2(aging.d1_30 + owedNow);
        else if (late <= 60) aging.d31_60 = round2(aging.d31_60 + owedNow);
        else aging.d61plus = round2(aging.d61plus + owedNow);
      }
    }
    const since = new Date(`${addDays(today, -30)}T00:00:00-05:00`);
    const collected = await tx.payment.aggregate({
      where: { tenantId: ctx.tenantId, collection: true, occurredAt: { gte: since }, sale: { branchId: { in: branchIds } } }, _sum: { amount: true },
    });
    return {
      totalReceivable: round2(open.reduce((s, r) => s + Number(r.balance), 0)), openCount: open.length, aging,
      collectedLast30Days: round2(Number(collected._sum.amount ?? 0)),
      topDebtors: [...byCustomer].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([id, balance]) => ({ customerId: id, name: customers.find((c) => c.id === id)?.name ?? '', balance })),
    };
  });
}

/** Módulo Importaciones / Aduanas: por ahora solo confirma que el acceso está habilitado. */
export async function importsStatus(ctx: Ctx) {
  need(ctx, 'imports.manage');
  needModule(ctx, 'imports');
  return { enabled: true, ready: false, message: 'El módulo está habilitado. Sus funciones (órdenes de importación, costos de aduana, DUA) aún no están implementadas.' };
}

export const creditLimitInput = z.object({ customerId: z.string(), creditLimit: z.number().min(0).max(10_000_000).multipleOf(0.01).nullable() });

/** Fija o quita (null) el cupo de crédito de un cliente. Solo quien puede autorizar excesos. */
export async function setCreditLimit(ctx: Ctx, input: z.infer<typeof creditLimitInput>) {
  need(ctx, 'credit.override');
  needModule(ctx, 'credit');
  return withTenant(ctx.tenantId, async (tx) => {
    const c = await tx.customer.findFirst({ where: { tenantId: ctx.tenantId, id: input.customerId } });
    if (!c) throw notFound('Cliente');
    await tx.customer.update({ where: { id: c.id }, data: { creditLimit: input.creditLimit } });
    await audit(tx, ctx, 'credit.limit', 'Customer', c.id, { from: c.creditLimit === null ? null : Number(c.creditLimit), to: input.creditLimit, name: c.name });
    return { customerId: c.id, creditLimit: input.creditLimit };
  });
}
