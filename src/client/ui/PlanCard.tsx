'use client';
import { useStore } from '@/client/store';
import { planSummary } from '@/shared/plan';

/** Qué incluye la cuenta: funciones, módulos y límites. Solo lectura; los cambios los hace el proveedor. */
export function PlanCard() {
  const { user } = useStore();
  const plan = planSummary(user.features);
  const row = (l: { key: string; label: string; hint: string; on: boolean }) => (
    <li key={l.key}><span className={`tag ${l.on ? 'ok' : ''}`}>{l.on ? 'Activo' : 'No incluido'}</span> <b>{l.label}</b><small>{l.hint}</small></li>
  );
  return (
    <section className="card stack">
      <h2>Tu cuenta: funciones y módulos</h2>
      <p className="muted">{plan.modulesOn} de {plan.modulesTotal} módulos activos. Cada función se habilita por cuenta; si necesitas activar otra, pídesela a tu proveedor.</p>
      <details open>
        <summary>Funciones</summary>
        <ul className="plain">{plan.functions.map(row)}</ul>
        <p className="muted">{plan.limits.map((l) => `${l.label}: ${l.value}`).join(' · ')}</p>
      </details>
      <details>
        <summary>Módulos ({plan.modulesOn} activos)</summary>
        <ul className="plain">{plan.modules.map(row)}</ul>
      </details>
    </section>
  );
}
