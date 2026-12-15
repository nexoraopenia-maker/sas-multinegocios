import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticate } from '@/server/auth';
import { disconnect } from '@/server/db';
import { saveCategory, saveProduct } from '@/server/domain/catalog';
import { buildSnapshot } from '@/server/domain/queries';
import { setBusinessType } from '@/server/platform';
import { BUSINESS_TYPES, categoryTemplates, validateAttributes } from '@/shared/attributes';
import { brandText, codeTail, fold, lookalikeIds, matchRank, stockLevel, traitValues } from '@/shared/catalog-display';
import { makeBusiness, unique, type Business } from './helpers';

describe('presentación del catálogo: marca, atributos y existencias', () => {
  it('la marca vacía, nula o con espacios se muestra como «Sin marca»; nunca undefined ni null', () => {
    expect(brandText('  Dior ')).toBe('Dior');
    for (const empty of ['', '   ', null, undefined]) expect(brandText(empty)).toBe('Sin marca');
  });

  it('los atributos de la variante se muestran como valores legibles, sin vacíos ni undefined', () => {
    expect(traitValues({ concentracion: 'EDP', presentacion: '100 ml' })).toEqual(['EDP', '100 ml']);
    expect(traitValues({ peso_g: 3.2, color: '  ' })).toEqual(['3.2']);
    expect(traitValues(null)).toEqual([]);
    expect(traitValues(undefined)).toEqual([]);
  });

  it('nivel de stock: sin stock, bajo (solo si hay mínimo) o normal', () => {
    expect(stockLevel(0, 2)).toBe('out');
    expect(stockLevel(-3, 0)).toBe('out');
    expect(stockLevel(2, 2)).toBe('low');
    expect(stockLevel(1, 2)).toBe('low');
    expect(stockLevel(3, 2)).toBe('ok');
    expect(stockLevel(1, 0)).toBe('ok'); // sin mínimo configurado no hay alerta
  });

  it('ordena primero lo que empieza con lo escrito, sin excluir nada', () => {
    const words = fold('Dior sau').split(/\s+/);
    expect(matchRank(words, 'Sauvage', 'Dior')).toBe(0);
    expect(matchRank(['sau'], 'Eau Sauvage', 'Dior')).toBe(1);
    expect(matchRank(['lubricante'], 'Aceite', null)).toBe(1);
    expect(matchRank([], 'x', '')).toBe(1);
    expect(matchRank(['ace'], 'Áceite motor', undefined)).toBe(0); // sin distinguir tildes
  });

  it('marca como parecidos solo los artículos con mismo nombre, marca y atributos', () => {
    const items = [
      { id: 'a', name: 'Lubricante 20W-50', brand: 'Shell', traits: ['1 L'] },
      { id: 'b', name: 'lubricante 20w-50', brand: ' SHELL ', traits: ['1 l'] },
      { id: 'c', name: 'Lubricante 20W-50', brand: 'Shell', traits: ['4 L'] },
      { id: 'd', name: 'Lubricante 20W-50', brand: 'Mobil', traits: ['1 L'] },
      { id: 'e', name: 'Lubricante 20W-50', brand: null, traits: ['1 L'] },
    ];
    expect([...lookalikeIds(items)].sort()).toEqual(['a', 'b']);
    expect(lookalikeIds([])).toEqual(new Set());
  });

  it('el final del código distingue sin saturar la fila', () => {
    expect(codeTail('2000000000123')).toBe('…000123');
    expect(codeTail('ABC')).toBe('ABC');
  });
});

describe('rubro de perfumería y boutique', () => {
  it('existe como rubro y trae categorías con atributos opcionales de perfumería', () => {
    expect(BUSINESS_TYPES.perfumeria).toBe('Perfumería y boutique');
    const names = categoryTemplates('perfumeria').map((c) => c.name);
    expect(names).toEqual(['Perfumes', 'Cosmética y cuidado personal', 'Ropa', 'General']);
    const perfumes = categoryTemplates('perfumeria')[0];
    expect(perfumes.tracksExpiry).toBe(false);
    const keys = perfumes.attributes.map((a) => `${a.key}:${a.perVariant ? 'variante' : 'producto'}`);
    expect(keys).toEqual(['concentracion:variante', 'presentacion:variante', 'genero:producto', 'familia_olfativa:producto']);
    expect(perfumes.attributes.find((a) => a.key === 'concentracion')!.options).toEqual(['Parfum', 'EDP', 'EDT', 'EDC', 'Body Mist']);
    // Ningún atributo es obligatorio: otros rubros y productos sin estos datos siguen funcionando.
    expect(perfumes.attributes.some((a) => a.required)).toBe(false);
  });

  it('los demás rubros no cambian', () => {
    expect(categoryTemplates('ropa').map((c) => c.name)).toEqual(['Ropa', 'General']);
    expect(categoryTemplates('autopartes').map((c) => c.name)).toEqual(['Repuestos', 'Lubricantes y fluidos', 'General']);
    expect(categoryTemplates('mixta').map((c) => c.name)).toEqual(['Ropa', 'Alimentos y bebidas', 'General']);
  });

  it('valida concentración y presentación, y acepta un perfume sin esos datos', () => {
    const defs = categoryTemplates('perfumeria')[0].attributes;
    expect(validateAttributes(defs, { concentracion: 'EDP', presentacion: '100 ml' }, true)).toMatchObject({ values: { concentracion: 'EDP', presentacion: '100 ml' }, errors: [] });
    expect(validateAttributes(defs, { concentracion: 'Colonia' }, true).errors[0]).toMatch(/Concentración/);
    expect(validateAttributes(defs, {}, true)).toEqual({ values: {}, errors: [] });
    expect(validateAttributes(defs, { genero: 'Unisex', familia_olfativa: 'Floral' }, false).errors).toEqual([]);
  });
});

describe('perfumería con la base real', () => {
  let b: Business;
  beforeAll(async () => {
    b = await makeBusiness();
    await setBusinessType(b.root, b.tenantId, { businessType: 'perfumeria', addCategories: true });
    b.adminAuth = { ...(await authenticate(b.adminAuth.token)), token: b.adminAuth.token };
  });
  afterAll(() => disconnect());

  it('el SuperAdmin cambia el rubro y se crean las categorías que faltan sin tocar las existentes', async () => {
    const snap = await buildSnapshot(b.adminAuth.ctx!, b.main, 'dev');
    const names = snap.categories.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(['Perfumes', 'Cosmética y cuidado personal', 'Ropa', 'General', 'Alimentos y bebidas']));
    expect(names.filter((n) => n === 'Ropa')).toHaveLength(1);
  });

  it('guarda un perfume con varias presentaciones y las devuelve con marca y atributos', async () => {
    const snap = await buildSnapshot(b.adminAuth.ctx!, b.main, 'dev');
    const categoryId = snap.categories.find((c) => c.name === 'Perfumes')!.id;
    const name = `Sauvage ${unique()}`;
    await saveProduct(b.admin, {
      categoryId, name, brand: 'Dior', description: '', tracksExpiry: false, active: true, branchId: b.main,
      attributes: { genero: 'Hombre', familia_olfativa: 'Aromática' },
      variants: [
        { sku: '', barcode: '', attributes: { concentracion: 'EDT', presentacion: '100 ml' }, price: 459, cost: 310, minStock: 2, active: true, initialStock: 6 },
        { sku: '', barcode: '', attributes: { concentracion: 'EDP', presentacion: '50 ml' }, price: 389, cost: 265, minStock: 2, active: true, initialStock: 1 },
      ],
    });
    const after = await buildSnapshot(b.adminAuth.ctx!, b.main, 'dev');
    const product = after.products.find((p) => p.name === name)!;
    expect(product).toMatchObject({ brand: 'Dior', attributes: { genero: 'Hombre', familia_olfativa: 'Aromática' } });
    const variants = after.variants.filter((v) => v.productId === product.id);
    expect(variants.map((v) => v.attributes)).toEqual(expect.arrayContaining([{ concentracion: 'EDT', presentacion: '100 ml' }, { concentracion: 'EDP', presentacion: '50 ml' }]));
    // Cada variante conserva SKU y código propios: se distinguen aunque el nombre y la marca sean iguales.
    expect(new Set(variants.map((v) => v.sku)).size).toBe(2);
    expect(new Set(variants.map((v) => v.barcode)).size).toBe(2);
  });

  it('rechaza una concentración que no figura en la categoría', async () => {
    const snap = await buildSnapshot(b.adminAuth.ctx!, b.main, 'dev');
    const categoryId = snap.categories.find((c) => c.name === 'Perfumes')!.id;
    await expect(saveProduct(b.admin, {
      categoryId, name: `Raro ${unique()}`, brand: 'X', description: '', tracksExpiry: false, active: true, branchId: b.main, attributes: {},
      variants: [{ sku: '', barcode: '', attributes: { concentracion: 'Colonia' }, price: 10, cost: 5, minStock: 0, active: true }],
    })).rejects.toMatchObject({ status: 400 });
  });

  it('un negocio de otro rubro sigue guardando productos sin marca ni atributos de perfume', async () => {
    const other = await makeBusiness();
    const saved = await saveProduct(other.admin, {
      categoryId: other.clothes, name: `Polo ${unique()}`, brand: '', description: '', tracksExpiry: false, active: true, branchId: other.main, attributes: {},
      variants: [{ sku: '', barcode: '', attributes: {}, price: 30, cost: 10, minStock: 0, active: true, initialStock: 3 }],
    });
    expect(saved.variantIds).toHaveLength(1);
    await expect(saveCategory(other.admin, categoryTemplates('perfumeria')[0])).resolves.toBeTruthy();
  });
});
