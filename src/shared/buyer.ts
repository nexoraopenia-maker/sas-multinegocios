/** Datos del cliente en el cobro: autocompletado por RUC o DNI sin pisar lo que se escribe a mano. */
import { isValidDni, isValidRuc } from './fiscal-docs';

/** Documento completo y válido: RUC de 11 dígitos o DNI de 8. */
export const isLookupDocument = (doc: string) => isValidRuc(doc.trim()) || isValidDni(doc.trim());

/** `address` es la dirección o domicilio fiscal del cliente; puede faltar en copias antiguas. */
export interface BuyerForm { id: string; name: string; docNumber: string; phone: string; email: string; address?: string }
export const EMPTY_BUYER: BuyerForm = { id: '', name: '', docNumber: '', phone: '', email: '', address: '' };
export const asBuyer = (c: BuyerForm): BuyerForm => ({ id: c.id, name: c.name, docNumber: c.docNumber, phone: c.phone, email: c.email, address: c.address ?? '' });
const addressOf = (c: { address?: string }) => (c.address ?? '').trim();

export interface BuyerState {
  form: BuyerForm;
  /** Cliente registrado del que salen los datos (null = comprador nuevo). */
  record: BuyerForm | null;
  /** Última razón social y dirección puestas por la consulta: se pueden reemplazar; lo escrito a mano, no. */
  autoName: string;
  autoAddress: string;
}
export const EMPTY_STATE: BuyerState = { form: EMPTY_BUYER, record: null, autoName: '', autoAddress: '' };

/** Al elegir un cliente frecuente se copian sus datos (editables); al volver a «Nuevo» se limpian. */
export function pickBuyer(state: BuyerState, customer: BuyerForm | undefined): BuyerState {
  if (customer) return { form: asBuyer(customer), record: asBuyer(customer), autoName: '', autoAddress: '' };
  return state.record ? EMPTY_STATE : { ...state, form: { ...state.form, id: '' } };
}

/** Al teclear el RUC o DNI del comprador: primero los clientes registrados. */
export function typeDocument(state: BuyerState, docNumber: string, customers: BuyerForm[]): BuyerState {
  const doc = docNumber.trim();
  const known = isLookupDocument(doc) ? customers.find((c) => c.docNumber.trim() === doc) : undefined;
  if (known) return pickBuyer(state, known);
  const { form, record, autoName, autoAddress } = state;
  // A un cliente que no tenía documento se le completa.
  if (record && !record.docNumber.trim()) return { ...state, form: { ...form, docNumber } };
  // Es otro comprador: no se arrastran los datos del anterior ni lo autocompletado.
  if (record) return { form: { ...EMPTY_BUYER, docNumber }, record: null, autoName: '', autoAddress: '' };
  return {
    form: { ...form, docNumber, name: autoName && form.name === autoName ? '' : form.name, address: autoAddress && form.address === autoAddress ? '' : form.address ?? '' },
    record: null, autoName: '', autoAddress: '',
  };
}

export interface RucAnswer { source: 'customer' | 'service' | 'none'; id?: string; docNumber: string; name: string; phone: string; email: string; address?: string }

/** Aplica la respuesta de la consulta si sigue siendo el documento escrito. */
export function applyLookupAnswer(state: BuyerState, answer: RucAnswer): BuyerState {
  const { form, autoName, autoAddress } = state;
  if (answer.docNumber !== form.docNumber.trim() || state.record) return state;
  const typedName = form.name.trim() && form.name !== autoName ? form.name : '';
  const typedAddress = addressOf(form) && form.address !== autoAddress ? form.address ?? '' : '';
  if (answer.source === 'customer' && answer.id) {
    const record = { id: answer.id, name: answer.name, docNumber: answer.docNumber, phone: answer.phone, email: answer.email, address: answer.address ?? '' };
    return {
      form: { ...record, name: typedName || record.name, phone: form.phone || record.phone, email: form.email || record.email, address: typedAddress || record.address },
      record, autoName: '', autoAddress: '',
    };
  }
  if (answer.source === 'service') {
    const name = typedName || answer.name;
    const address = typedAddress || (answer.address ?? '');
    if (name === form.name && address === (form.address ?? '')) return state;
    return { ...state, form: { ...form, name, address }, autoName: typedName ? autoName : answer.name, autoAddress: typedAddress ? autoAddress : address };
  }
  return state;
}

/**
 * Qué se envía con la venta: un cliente nuevo, una corrección del registrado o solo su referencia.
 * Con `allowUpdate` falso nunca se corrige una ficha existente.
 */
export function buyerPayload(state: BuyerState, newId: () => string, allowUpdate: boolean): { customer: (BuyerForm & { address: string }) | null; customerId: string | null; shown: BuyerForm | null } {
  const { form, record } = state;
  const name = form.name.trim();
  const address = addressOf(form);
  if (form.id) {
    const edited = allowUpdate && !!record && (['name', 'docNumber', 'phone', 'email'] as const).some((k) => form[k].trim() !== record[k].trim()) || (allowUpdate && !!record && address !== addressOf(record));
    if (!edited) return { customer: null, customerId: form.id, shown: record ?? form };
    const customer = { ...form, name: name || record!.name, address };
    return { customer, customerId: null, shown: customer };
  }
  if (!name) return { customer: null, customerId: null, shown: null };
  const customer = { ...form, id: newId(), name, address };
  return { customer, customerId: null, shown: customer };
}

/** Nombres anteriores. */
export const typeInvoiceDocument = typeDocument;
export const applyRucAnswer = applyLookupAnswer;

/** El autocompletado por RUC/DNI lo habilita la función SUNAT o el módulo «Consulta de RUC / DNI» que activa el SuperAdmin. */
export const lookupEnabled = (features: { sunat: boolean; modules: { buyerLookup: boolean } }) => features.sunat || features.modules.buyerLookup;
