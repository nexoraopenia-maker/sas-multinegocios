/**
 * Estado de la cuenta para mostrarlo con claridad al administrador y al SuperAdmin. No hay planes rígidos: se resume lo
 * que el SuperAdmin habilitó (funciones, módulos y límites) de esa cuenta.
 */
import { FEATURE_LABELS, type Features } from './features';
import { MODULE_DEFS, MODULE_KEYS } from './modules';

export interface PlanLine { key: string; label: string; hint: string; on: boolean }

const FUNCTIONS = ['alertExpiry', 'alertLowStock', 'multiBranch', 'aiAgent', 'sunat'] as const;
const FUNCTION_HINTS: Record<(typeof FUNCTIONS)[number], string> = {
  alertExpiry: 'Productos vencidos y por vencer en Inicio, Inventario y Vender',
  alertLowStock: 'Productos bajo su stock mínimo',
  multiBranch: 'Varias sucursales, stock entre sedes y traslados',
  aiAgent: 'Asistente de consulta de stock con límite de consumo',
  sunat: 'Boletas y facturas electrónicas con certificado digital (los comprobantes internos no lo necesitan)',
};

export function planSummary(features: Features) {
  const functions: PlanLine[] = FUNCTIONS.map((k) => ({ key: k, label: FEATURE_LABELS[k], hint: FUNCTION_HINTS[k], on: features[k] }));
  const modules: PlanLine[] = MODULE_KEYS.map((k) => ({ key: k, label: MODULE_DEFS[k].label, hint: MODULE_DEFS[k].hint, on: features.modules[k] }));
  const limits = [
    { label: FEATURE_LABELS.maxBranches, value: String(features.maxBranches) },
    { label: FEATURE_LABELS.maxUsers, value: String(features.maxUsers) },
    ...(features.aiAgent ? [{ label: 'Límite de consumo del asistente', value: features.aiLimitType === 'USD' ? `US$ ${features.aiLimitValue}` : `${features.aiLimitValue} tokens` }] : []),
  ];
  return { functions, modules, limits, modulesOn: modules.filter((m) => m.on).length, modulesTotal: modules.length };
}
