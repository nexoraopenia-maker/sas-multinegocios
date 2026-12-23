'use client';
import { useState } from 'react';
import { api } from '@/client/api';
import { useStore } from '@/client/store';
import { Empty, Field, Page, useLoad, when } from '@/client/ui/kit';
import { AUDIT_ACTIONS, type AuditEntry } from '@/shared/audit-view';
import { addDays, todayISO } from '@/shared/stock';

/** Cambios sensibles del negocio: anulaciones, precios, productos, ingresos, ajustes, cierres de caja y módulos. */
export default function Audit() {
  const { lastSync } = useStore();
  const [action, setAction] = useState('');
  const [from, setFrom] = useState(addDays(todayISO(), -30));
  const [to, setTo] = useState(todayISO());
  const { data, error } = useLoad(() => api<AuditEntry[]>(`audit?from=${from}&to=${to}${action ? `&action=${encodeURIComponent(action)}` : ''}`), [from, to, action, lastSync]);
  return (
    <Page title="Auditoría de cambios">
      <div className="card grid3">
        <Field label="Acción"><select value={action} onChange={(e) => setAction(e.target.value)}><option value="">Todas</option>{Object.entries(AUDIT_ACTIONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
        <Field label="Desde"><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
        <Field label="Hasta"><input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
      </div>
      {error && <p className="msg info">{error}</p>}
      {data && (
        <div className="table-wrap"><table>
          <thead><tr><th>Fecha</th><th>Acción</th><th>Detalle</th><th>Quién</th></tr></thead>
          <tbody>{data.map((e) => <tr key={e.id}><td>{when(e.at)}</td><td>{e.label}</td><td>{e.summary || '—'}</td><td>{e.actor}</td></tr>)}</tbody>
        </table>{!data.length && <Empty>Sin cambios registrados en este periodo.</Empty>}{data.length >= 500 && <p className="muted">Se muestran los 500 más recientes. Acota las fechas o la acción.</p>}</div>
      )}
    </Page>
  );
}
