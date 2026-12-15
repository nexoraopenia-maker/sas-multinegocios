import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticate } from '@/server/auth';
import { disconnect, withTenant } from '@/server/db';
import { deleteProduct, productInput, saveProduct } from '@/server/domain/catalog';
import { buildSnapshot } from '@/server/domain/queries';
import { computeAlerts } from '@/shared/alerts';
import { alertSwitches, expiryDaysFor, variantLabel } from '@/shared/snapshot';
import { addDays, todayISO } from '@/shared/stock';
import { makeBusiness, unique, type Business } from './helpers';

const today = todayISO();

describe('aviso de vencimiento por producto (cálculo)', () => {
  const base = { branchId: 'b', lotId: 'l1', quantity: 5 };
  const input = (expiryDays?: number | null) => ({
    variants: [{ id: 'v', label: 'Shampoo', sku: 'S', minStock: 0, tracksExpiry: true, active: true, expiryDays }],
    balances: [{ ...base, variantId: 'v' }], lots: [{ id: 'l1', variantId: 'v', code: 'L', expiresAt: addDays(today, 45) }],
    branchIds: ['b'], switches: { expired: true, expiring: true, lowStock: false, daysAhead: 30 }, today,
  });

  it('sin aviso propio manda el del negocio; con aviso propio, el del producto (más o menos días)', () => {
    expect(computeAlerts(input()).expiring).toHaveLength(0);
    expect(computeAlerts(input(null)).expiring).toHaveLength(0);
    expect(computeAlerts(input(60)).expiring).toHaveLength(1);
    expect(computeAlerts(input(45)).expiring).toHaveLength(1);
    expect(computeAlerts(input(44)).expiring).toHaveLength(0);
    // Más estricto que el negocio: un lote que el negocio avisaría deja de avisarse.
    const near = { ...input(7), lots: [{ id: 'l1', variantId: 'v', code: 'L', expiresAt: addDays(today, 20) }] };
    expect(computeAlerts(near).expiring).toHaveLength(0);
    expect(computeAlerts({ ...near, variants: [{ ...near.variants[0], expiryDays: undefined }] }).expiring).toHaveLength(1);
  });

  it('un lote vencido sigue vencido y los interruptores de la cuenta mandan', () => {
    const lots = [{ id: 'l1', variantId: 'v', code: 'L', expiresAt: addDays(today, -1) }];
    expect(computeAlerts({ ...input(7), lots }).expired).toHaveLength(1);
    expect(computeAlerts({ ...input(60), switches: { expired: true, expiring: false, lowStock: false, daysAhead: 30 } }).expiring).toHaveLength(0);
  });

  it('expiryDaysFor usa el aviso del producto o el del negocio', () => {
    const view = { settings: { expiryDaysAhead: 30 }, expiryAlerts: { p1: 7 } };
    expect(expiryDaysFor(view, 'p1')).toBe(7);
    expect(expiryDaysFor(view, 'p2')).toBe(30);
    expect(expiryDaysFor({ settings: view.settings }, 'p1')).toBe(30);
  });
});

describe('aviso de vencimiento por producto (servidor)', () => {
  let b: Business, other: Business;
  const admin = async () => (await authenticate(b.adminAuth.token)).ctx!;
  const days = (tenantId: string) => withTenant(tenantId, (tx) => tx.productExpiryAlert.findMany());
  const save = async (over: Record<string, unknown> = {}) => saveProduct(await admin(), {
    categoryId: b.food, name: `Shampoo ${unique()}`, brand: 'Head & Shoulders', description: '', tracksExpiry: true, attributes: {}, active: true, branchId: b.main,
    variants: [{ sku: '', barcode: '', attributes: {}, price: 25, cost: 16, minStock: 2, active: true, initialStock: 12, expiresAt: addDays(today, 45), lotCode: 'HS-1' }],
    ...over,
  } as Parameters<typeof saveProduct>[1]);
  const snapshot = async () => buildSnapshot(await admin(), b.main, randomUUID());
  const alertsOf = (s: Awaited<ReturnType<typeof snapshot>>, daysAhead = 30) => computeAlerts({
    variants: s.variants.map((v) => { const p = s.products.find((x) => x.id === v.productId)!; return { id: v.id, label: variantLabel(p, v), sku: v.sku, minStock: v.minStock, tracksExpiry: p.tracksExpiry, active: true, expiryDays: s.expiryAlerts?.[p.id] }; }),
    balances: s.balances, lots: s.lots, branchIds: [b.main], switches: { expired: true, expiring: true, lowStock: false, daysAhead }, today,
  });

  beforeAll(async () => { b = await makeBusiness(); other = await makeBusiness(); });
  afterAll(disconnect);

  it('crear con fecha, lote y aviso propio: el lote existe, el aviso se guarda y la alerta aparece', async () => {
    const { id, variantIds } = await save({ expiryAlertDays: 60 });
    expect(await days(b.tenantId)).toEqual([{ tenantId: b.tenantId, productId: id, days: 60 }]);
    const lot = await withTenant(b.tenantId, (tx) => tx.lot.findFirstOrThrow({ where: { variantId: variantIds[0] } }));
    expect(lot.code).toBe('HS-1');
    const s = await snapshot();
    expect(s.expiryAlerts?.[id]).toBe(60);
    expect(alertSwitches({ ...(await admin()).features }, s.settings).daysAhead).toBe(30);
    expect(alertsOf(s).expiring.map((a) => a.sku)).toEqual([s.variants.find((v) => v.id === variantIds[0])!.sku]);
    // La misma fecha sin aviso propio no avisa con los 30 días del negocio.
    const plain = await save();
    const s2 = await snapshot();
    expect(s2.expiryAlerts?.[plain.id]).toBeUndefined();
    expect(alertsOf(s2).expiring).toHaveLength(1);
  });

  it('editar: cambiar, quitar (null) y no tocar (ausente)', async () => {
    const { id, variantIds } = await save({ expiryAlertDays: 15 });
    const edit = async (over: Record<string, unknown>) => saveProduct(await admin(), {
      id, categoryId: b.food, name: 'Shampoo editado', brand: 'Head & Shoulders', description: '', tracksExpiry: true, attributes: {}, active: true,
      variants: [{ id: variantIds[0], sku: '', barcode: '', attributes: {}, price: 25, minStock: 2, active: true }], ...over,
    } as Parameters<typeof saveProduct>[1]);
    const current = async () => (await days(b.tenantId)).find((r) => r.productId === id)?.days ?? null;
    expect(await current()).toBe(15);
    await edit({ expiryAlertDays: 90 }); expect(await current()).toBe(90);
    await edit({}); expect(await current()).toBe(90);
    await edit({ expiryAlertDays: null }); expect(await current()).toBeNull();
    await edit({ expiryAlertDays: 7 }); expect(await current()).toBe(7);
    // Dejar de controlar el vencimiento quita también el aviso propio.
    await edit({ tracksExpiry: false }); expect(await current()).toBeNull();
    const log = await withTenant(b.tenantId, (tx) => tx.auditLog.findMany({ where: { action: 'product.expiry_alert', entityId: id }, orderBy: { id: 'asc' } }));
    expect(log.map((l) => (l.data as { to: number | null }).to)).toEqual([15, 90, null, 7, null]);
  });

  it('valida el rango y exige la fecha del stock inicial cuando el producto controla vencimiento', async () => {
    // El rango lo valida el esquema de la ruta.
    const parse = (days: unknown) => productInput.safeParse({ categoryId: b.food, name: 'X', tracksExpiry: true, expiryAlertDays: days, variants: [{ price: 1 }] }).success;
    expect([parse(0), parse(366), parse(1.5), parse('7')]).toEqual([false, false, false, false]);
    expect([parse(1), parse(365), parse(null), parse(undefined)]).toEqual([true, true, true, true]);
    await expect(save({ variants: [{ sku: '', barcode: '', attributes: {}, price: 25, cost: 16, minStock: 0, active: true, initialStock: 5 }] })).rejects.toThrow(/fecha de vencimiento/);
  });

  it('sin control de vencimiento no se guarda aviso propio y el producto funciona como siempre', async () => {
    const { id } = await save({ tracksExpiry: false, expiryAlertDays: 30, variants: [{ sku: '', barcode: '', attributes: {}, price: 10, minStock: 0, active: true, initialStock: 3 }] });
    expect((await days(b.tenantId)).some((r) => r.productId === id)).toBe(false);
    expect((await snapshot()).expiryAlerts?.[id]).toBeUndefined();
  });

  it('aislamiento: el aviso de un negocio no aparece en otro', async () => {
    const { id } = await save({ expiryAlertDays: 20 });
    expect((await days(other.tenantId)).length).toBe(0);
    expect((await buildSnapshot((await authenticate(other.adminAuth.token)).ctx!, other.main, randomUUID())).expiryAlerts).toEqual({});
    expect(await withTenant(other.tenantId, (tx) => tx.productExpiryAlert.count({ where: { productId: id } }))).toBe(0);
  });

  it('eliminar un producto sin historial quita su aviso', async () => {
    const saved = await saveProduct(await admin(), {
      categoryId: b.food, name: `Crema ${unique()}`, brand: '', description: '', tracksExpiry: true, expiryAlertDays: 45, attributes: {}, active: true,
      variants: [{ sku: '', barcode: '', attributes: {}, price: 9, minStock: 0, active: true }],
    } as Parameters<typeof saveProduct>[1]);
    expect((await days(b.tenantId)).some((r) => r.productId === saved.id)).toBe(true);
    await deleteProduct(await admin(), saved.id);
    expect((await days(b.tenantId)).some((r) => r.productId === saved.id)).toBe(false);
  });

  it('sin la migración aplicada: el producto se guarda y la sincronización sigue con el valor del negocio', async () => {
    const client = new pg.Client({ connectionString: process.env.TEST_DIRECT_URL });
    await client.connect();
    await client.query('ALTER TABLE "ProductExpiryAlert" RENAME TO "ProductExpiryAlert_off"');
    try {
      const saved = await save({ expiryAlertDays: 60 });
      expect(saved.variantIds).toHaveLength(1);
      expect((await snapshot()).expiryAlerts).toEqual({});
    } finally {
      await client.query('ALTER TABLE "ProductExpiryAlert_off" RENAME TO "ProductExpiryAlert"');
      await client.end();
    }
  });
});
