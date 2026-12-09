import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatch } from '@/server/api/http';
import { routes } from '@/server/api/routes';
import { authenticate } from '@/server/auth';
import { disconnect, withPlatform, withTenant } from '@/server/db';
import { deleteProduct, saveProduct, type ProductInput } from '@/server/domain/catalog';
import { startSupport } from '@/server/support';
import { GRANTABLE, PERMISSIONS, ROLE_PERMISSIONS, SUPPORT_PERMISSIONS } from '@/shared/permissions';
import { addDays, todayISO } from '@/shared/stock';
import { makeBusiness, makeProduct, makeRegister, makeUser, must, run, type Business } from './helpers';

const post = async (token: string | null, path: string, body: object = {}) => {
  const res = await dispatch(routes, new NextRequest(`http://localhost/api/${path}`, {
    method: 'POST', headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json', ...(token ? { cookie: `sid=${token}` } : {}) }, body: JSON.stringify(body),
  }), path.split('/'));
  return { status: res.status, json: (await res.json().catch(() => ({}))) as { error?: string } };
};

describe('editar y eliminar productos', () => {
  let b: Business, other: Business;
  const admin = async () => (await authenticate(b.adminAuth.token)).ctx!;
  const exists = (id: string) => withTenant(b.tenantId, async (tx) => ({
    product: await tx.product.count({ where: { id } }), variants: await tx.variant.count({ where: { productId: id } }),
  }));
  /** Producto sin ninguna operación: stock 0 y sin ventas. */
  const clean = async (over: Partial<ProductInput> = {}) => {
    const name = `Pieza ${randomUUID().slice(0, 6)}`;
    const saved = await saveProduct(await admin(), {
      categoryId: b.clothes, name, brand: 'Bosch', description: '', tracksExpiry: false, attributes: {}, active: true,
      variants: [{ sku: '', barcode: '', attributes: {}, price: 20, minStock: 0, active: true }], ...over,
    });
    return { id: saved.id, name, variantId: saved.variantIds[0] };
  };
  const input = (id: string, over: Partial<ProductInput> = {}): ProductInput => ({
    id, categoryId: b.clothes, name: 'Nuevo nombre', brand: 'Marca Nueva', description: '', tracksExpiry: false, attributes: {}, active: true,
    variants: [{ sku: '', barcode: '', attributes: {}, price: 20, minStock: 0, active: true }], ...over,
  });

  beforeAll(async () => { b = await makeBusiness({ multiBranch: true }); other = await makeBusiness(); });
  afterAll(disconnect);

  it('el permiso es solo del Administrador: ningún otro rol, ninguna concesión por usuario ni el soporte', () => {
    expect(PERMISSIONS).toContain('product.edit');
    for (const [role, list] of Object.entries(ROLE_PERMISSIONS)) expect(list.includes('product.edit'), role).toBe(role === 'ADMIN');
    expect(GRANTABLE).not.toContain('product.edit');
    expect(SUPPORT_PERMISSIONS).not.toContain('product.edit');
  });

  it('el administrador corrige nombre, marca y datos; los demás roles reciben 403 aunque puedan crear', async () => {
    const p = await clean();
    await saveProduct(await admin(), input(p.id, { variants: [{ id: p.variantId, sku: 'SKU-CORREGIDO', barcode: '', attributes: {}, price: 20, minStock: 0, active: true }] }));
    const saved = await withTenant(b.tenantId, (tx) => tx.product.findUniqueOrThrow({ where: { id: p.id }, include: { variants: true } }));
    expect(saved).toMatchObject({ name: 'Nuevo nombre', brand: 'Marca Nueva' });
    expect(saved.variants[0].sku).toBe('SKU-CORREGIDO');

    for (const role of ['SUPERVISOR', 'WAREHOUSE', 'SELLER', 'CASHIER', 'RESTOCKER'] as const) {
      const ctx = (await makeUser(await admin(), role, [b.main])).ctx!;
      await expect(saveProduct(ctx, input(p.id)), `editar como ${role}`).rejects.toMatchObject({ status: 403 });
      await expect(deleteProduct(ctx, p.id), `eliminar como ${role}`).rejects.toMatchObject({ status: 403 });
    }
    expect(await exists(p.id)).toEqual({ product: 1, variants: 1 });
    // Crear productos nuevos sigue como antes para quien tiene catalog.manage.
    const warehouse = (await makeUser(await admin(), 'WAREHOUSE', [b.main])).ctx!;
    await expect(saveProduct(warehouse, { ...input(p.id), id: undefined, name: 'Creado por almacén' })).resolves.toMatchObject({ id: expect.any(String) });
  });

  it('la API responde 403 a otros roles y al soporte, 401 sin sesión y 200 al administrador', async () => {
    const p = await clean();
    const supervisor = await makeUser(await admin(), 'SUPERVISOR', [b.main]);
    const seller = await makeUser(await admin(), 'SELLER', [b.main]);
    for (const token of [supervisor.token, seller.token]) {
      for (const [path, body] of [[`catalog/products/${p.id}/delete`, {}], ['catalog/products', input(p.id)]] as const) {
        const denied = await post(token, path, body);
        expect(denied.status).toBe(403);
        expect(denied.json.error).toContain('permiso');
      }
    }
    expect((await post(null, `catalog/products/${p.id}/delete`)).status).toBe(401);
    expect((await post(supervisor.token, 'catalog/products', { ...input(p.id), id: undefined, name: 'Nuevo por supervisor' })).status).toBe(200);
    expect(await exists(p.id)).toEqual({ product: 1, variants: 1 });
    expect((await post(b.adminAuth.token, 'catalog/products', input(p.id))).status).toBe(200);
    expect((await post(b.adminAuth.token, `catalog/products/${p.id}/delete`)).status).toBe(200);
    expect(await exists(p.id)).toEqual({ product: 0, variants: 0 });
    const withHistory = await makeProduct(b, { stock: 4 });
    const owner = (await withTenant(b.tenantId, (tx) => tx.variant.findUniqueOrThrow({ where: { id: withHistory } }))).productId;
    const refused = await post(b.adminAuth.token, `catalog/products/${owner}/delete`);
    expect(refused.status).toBe(409);
    expect(refused.json.error).toContain('ya tiene historial');
  });

  it('el modo soporte no puede editar ni eliminar', async () => {
    const p = await clean();
    await startSupport(b.root, b.root.token, b.tenantId);
    const support = (await authenticate(b.root.token)).ctx!;
    await expect(saveProduct(support, input(p.id))).rejects.toMatchObject({ status: 403 });
    await expect(deleteProduct(support, p.id)).rejects.toMatchObject({ status: 403 });
    expect(await exists(p.id)).toEqual({ product: 1, variants: 1 });
  });

  it('sin historial se elimina con todas sus variantes y queda auditado', async () => {
    const p = await clean({ variants: [
      { sku: '', barcode: '', attributes: {}, price: 20, minStock: 0, active: true },
      { sku: '', barcode: '', attributes: {}, price: 25, minStock: 0, active: true },
    ] });
    expect(await exists(p.id)).toEqual({ product: 1, variants: 2 });
    expect(await deleteProduct(await admin(), p.id)).toMatchObject({ id: p.id, variants: 2 });
    expect(await exists(p.id)).toEqual({ product: 0, variants: 0 });
    const audit = await withPlatform((tx) => tx.auditLog.findFirst({ where: { tenantId: b.tenantId, action: 'product.delete', entityId: p.id } }));
    expect(audit?.data).toMatchObject({ name: p.name, brand: 'Bosch' });
    await expect(deleteProduct(await admin(), p.id)).rejects.toMatchObject({ status: 404 });
  });

  describe('con historial no se elimina nada', () => {
    const blocked = async (p: { id: string; name: string }, parts: RegExp) => {
      const failed = await deleteProduct(await admin(), p.id).catch((e) => e);
      expect(failed).toMatchObject({ status: 409 });
      expect(failed.message).toMatch(new RegExp(`No se puede eliminar «${p.name}»`));
      expect(failed.message).toMatch(parts);
      expect(failed.message).toMatch(/desactívalo/);
      expect((await exists(p.id)).product).toBe(1);
    };

    it('stock inicial, compras e ingresos (kárdex)', async () => {
      const initial = await clean({ branchId: b.main, variants: [{ sku: '', barcode: '', attributes: {}, price: 20, minStock: 0, active: true, initialStock: 5 }] });
      await blocked(initial, /1 movimiento de kárdex/);
      const entered = await clean();
      await must(await admin(), randomUUID(), 'stock.in', { branchId: b.main, reason: 'Compra', initial: false, items: [{ variantId: entered.variantId, quantity: 3 }] });
      await blocked(entered, /1 movimiento de kárdex/);
    });

    it('ventas y sus comprobantes', async () => {
      const v = await makeProduct(b, { stock: 10, price: 50 });
      const product = await withTenant(b.tenantId, (tx) => tx.variant.findUniqueOrThrow({ where: { id: v }, include: { product: true } }));
      const register = await makeRegister(await admin(), b.main);
      const sale = register.sale(v, 1, 50);
      await must(await admin(), register.deviceKey, 'sale.create', sale);
      await withTenant(b.tenantId, (tx) => tx.electronicDocument.create({ data: { tenantId: b.tenantId, saleId: sale.saleId, docType: '03', originKey: `sale:${sale.saleId}` } }));
      await blocked({ id: product.productId, name: product.product.name }, /1 venta; 1 comprobante electrónico; 2 movimientos de kárdex/);
    });

    it('traslados y ajustes solicitados', async () => {
      const t = await clean();
      await must(await admin(), randomUUID(), 'transfer.request', { transferId: randomUUID(), fromBranchId: b.main, toBranchId: b.second, items: [{ variantId: t.variantId, quantity: 2 }] });
      await blocked(t, /1 traslado/);
      const a = await clean();
      await must(await admin(), randomUUID(), 'adjustment.request', { adjustmentId: randomUUID(), branchId: b.main, kind: 'ADJUSTMENT', reason: 'Conteo', items: [{ variantId: a.variantId, delta: -1 }] });
      await blocked(a, /1 ajuste de stock/);
    });

    it('si una variante tiene historial, no se borra ninguna del producto', async () => {
      const p = await clean({ variants: [
        { sku: '', barcode: '', attributes: {}, price: 20, minStock: 0, active: true },
        { sku: '', barcode: '', attributes: {}, price: 25, minStock: 0, active: true },
      ] });
      const second = (await withTenant(b.tenantId, (tx) => tx.variant.findMany({ where: { productId: p.id }, orderBy: { price: 'desc' } })))[0];
      await run(await admin(), randomUUID(), 'stock.in', { branchId: b.main, reason: 'Compra', initial: false, items: [{ variantId: second.id, quantity: 1, expiresAt: addDays(todayISO(), 30) }] });
      await blocked(p, /1 movimiento de kárdex/);
      expect(await exists(p.id)).toEqual({ product: 1, variants: 2 });
    });

    it('un producto con historial sí se puede renombrar y desactivar', async () => {
      const p = await clean({ branchId: b.main, variants: [{ sku: '', barcode: '', attributes: {}, price: 20, minStock: 0, active: true, initialStock: 2 }] });
      const variant = await withTenant(b.tenantId, (tx) => tx.variant.findFirstOrThrow({ where: { productId: p.id } }));
      await saveProduct(await admin(), input(p.id, { name: 'Renombrado', active: false, variants: [{ id: variant.id, sku: variant.sku, barcode: variant.barcode, attributes: {}, price: 20, minStock: 0, active: false }] }));
      expect(await withTenant(b.tenantId, (tx) => tx.product.findUniqueOrThrow({ where: { id: p.id } }))).toMatchObject({ name: 'Renombrado', active: false });
    });
  });

  it('un negocio no puede ver ni eliminar productos de otro', async () => {
    const p = await clean();
    await expect(deleteProduct(other.admin, p.id)).rejects.toMatchObject({ status: 404 });
    expect(await exists(p.id)).toEqual({ product: 1, variants: 1 });
  });
});
