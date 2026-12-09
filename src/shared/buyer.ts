/** Datos del cliente en el cobro: autocompletado por RUC o DNI sin pisar lo que se escribe a mano. */
import { isValidDni, isValidRuc } from './fiscal-docs';

/** Documento completo y válido: RUC de 11 dígitos o DNI de 8. */
export const isLookupDocument = (doc: string) => isValidRuc(doc.trim()) || isValidDni(doc.trim());

export interface BuyerForm { id: string; name: string; docNumber: string; phone: string; email: string }
export const EMPTY_BUYER: BuyerForm = { id: '', name: '', docNumber: '', phone: '', email: '' };
export const asBuyer = (c: BuyerForm): BuyerForm => ({ id: c.id, name: c.name, docNumber: c.docNumber, phone: c.phone, email: c.email });

export interface BuyerState {
  form: BuyerForm;
  /** Cliente registrado del que salen los datos (null = comprador nuevo). */
  record: BuyerForm | null;
  /** Última razón social puesta por la consulta: se puede reemplazar; la escrita a mano, no. */
  autoName: string;
}
export const EMPTY_STATE: BuyerState = { form: EMPTY_BUYER, record: null, autoName: '' };

/** Al elegir un cliente frecuente se copian sus datos (editables); al volver a «Nuevo» se limpian. */
export function pickBuyer(state: BuyerState, customer: BuyerForm | undefined): BuyerState {
  if (customer) return { form: asBuyer(customer), record: asBuyer(customer), autoName: '' };
  return state.record ? EMPTY_STATE : { ...state, form: { ...state.form, id: '' } };
}

/** Al teclear el RUC o DNI del comprador: primero los clientes registrados. */
export function typeDocument(state: BuyerState, docNumber: string, customers: BuyerForm[]): BuyerState {
  const doc = docNumber.trim();
  const known = isLookupDocument(doc) ? customers.find((c) => c.docNumber.trim() === doc) : undefined;
  if (known) return pickBuyer(state, known);
  const { form, record, autoName } = state;
  // A un cliente que no tenía documento se le completa.
  if (record && !record.docNumber.trim()) return { ...state, form: { ...form, docNumber } };
  // Es otro comprador: no se arrastran los datos del anterior ni una razón social autocompletada.
  if (record) return { form: { ...EMPTY_BUYER, docNumber }, record: null, autoName: '' };
  return { form: { ...form, docNumber, name: autoName && form.name === autoName ? '' : form.name }, record: null, autoName: '' };
}

export interface RucAnswer { source: 'customer' | 'service' | 'none'; id?: string; docNumber: string; name: string; phone: string; email: string }

/** Aplica la respuesta de la consulta si sigue siendo el documento escrito. */
export function applyLookupAnswer(state: BuyerState, answer: RucAnswer): BuyerState {
  const { form, autoName } = state;
  if (answer.docNumber !== form.docNumber.trim() || state.record) return state;
  const typed = form.name.trim() && form.name !== autoName ? form.name : '';
  if (answer.source === 'customer' && answer.id) {
    const record = { id: answer.id, name: answer.name, docNumber: answer.docNumber, phone: answer.phone, email: answer.email };
    return { form: { ...record, name: typed || record.name, phone: form.phone || record.phone, email: form.email || record.email }, record, autoName: '' };
  }
  if (answer.source === 'service' && !typed) return { ...state, form: { ...form, name: answer.name }, autoName: answer.name };
  return state;
}

/**
 * Qué se envía con la venta: un cliente nuevo, una corrección del registrado o solo su referencia.
 * Con `allowUpdate` falso nunca se corrige una ficha existente.
 */
export function buyerPayload(state: BuyerState, newId: () => string, allowUpdate: boolean): { customer: BuyerForm | null; customerId: string | null; shown: BuyerForm | null } {
  const { form, record } = state;
  const name = form.name.trim();
  if (form.id) {
    const edited = allowUpdate && !!record && (['name', 'docNumber', 'phone', 'email'] as const).some((k) => form[k].trim() !== record[k].trim());
    if (!edited) return { customer: null, customerId: form.id, shown: record ?? form };
    const customer = { ...form, name: name || record.name };
    return { customer, customerId: null, shown: customer };
  }
  if (!name) return { customer: null, customerId: null, shown: null };
  const customer = { ...form, id: newId(), name };
  return { customer, customerId: null, shown: customer };
}

/** Nombres anteriores. */
export const typeInvoiceDocument = typeDocument;
export const applyRucAnswer = applyLookupAnswer;
