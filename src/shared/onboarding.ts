/** Puesta en marcha por rubro: pasos cortos y descartables. Se calculan con datos que el dispositivo ya tiene. */
import { BUSINESS_TYPES } from './attributes';

export interface OnboardingFacts { legalName: string; taxId: string; categories: number; products: number; /** null = aún no se sabe (sin conexión). */ sales: number | null }
export interface OnboardingStep { key: 'fiscal' | 'category' | 'product' | 'sale'; title: string; detail: string; href: string; done: boolean }

const PRODUCT_TIP: Partial<Record<keyof typeof BUSINESS_TYPES, string>> = {
  perfumeria: 'Crea tu primer perfume con marca, concentración y presentación.',
  polleria: 'Crea tu primer producto y elige «Venta: Por kg» si lo vendes por peso.',
  panaderia: 'Crea tu primer producto e indica su fecha de vencimiento al ingresar stock.',
  bodega: 'Crea tu primer producto con su fecha de vencimiento y stock mínimo.',
  botica: 'Crea tu primer producto con lote y fecha de vencimiento.',
  cuidado_personal: 'Crea tu primer producto con marca, lote y fecha de vencimiento.',
  ferreteria: 'Crea tu primer producto con su código de barras o deja que el sistema genere uno.',
  electronica: 'Crea tu primer producto con marca y modelo.',
  autopartes: 'Crea tu primer repuesto con su marca y vehículo compatible.',
};
const CATEGORY_TIP: Partial<Record<keyof typeof BUSINESS_TYPES, string>> = {
  polleria: 'Revisa Pollo entero, Presas y cortes, etc.: ya traen control de vencimiento.',
  perfumeria: 'Revisa Perfumes y Cosmética: usa atributos como concentración y presentación.',
};

export function onboardingSteps(businessType: string | undefined, f: OnboardingFacts): OnboardingStep[] {
  const type = (businessType ?? '') as keyof typeof BUSINESS_TYPES;
  return [
    { key: 'fiscal', title: 'Completa los datos del negocio', detail: 'Razón social y RUC para tus comprobantes. Si solo usas comprobantes internos puedes dejar el RUC para después.', href: '/app/config', done: !!(f.legalName.trim() && f.taxId.trim()) },
    { key: 'category', title: 'Revisa tus categorías', detail: CATEGORY_TIP[type] ?? 'Ajusta las categorías de tu rubro: cada una define atributos (talla, presentación…) y si controla vencimiento.', href: '/app/categorias', done: f.categories > 0 },
    { key: 'product', title: 'Crea tu primer producto', detail: PRODUCT_TIP[type] ?? 'Agrega nombre, precio y stock inicial. El código de barras se genera solo si no lo tienes.', href: '/app/producto', done: f.products > 0 },
    { key: 'sale', title: 'Haz una venta de prueba', detail: 'Abre caja, vende un producto y revisa el comprobante. Luego puedes anularla desde Ventas.', href: '/app/pos', done: (f.sales ?? 0) > 0 },
  ];
}

export const onboardingDone = (steps: OnboardingStep[]) => steps.every((s) => s.done);
