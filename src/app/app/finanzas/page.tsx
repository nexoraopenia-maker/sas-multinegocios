'use client';
import { api } from '@/client/api';
import { useStore } from '@/client/store';
import { Empty, Page, useLoad } from '@/client/ui/kit';
import { money } from '@/shared/money';

interface Summary {
  totalReceivable: number; openCount: number; collectedLast30Days: number;
  aging: { current: number; d1_30: number; d31_60: number; d61plus: number };
  topDebtors: { customerId: string; name: string; balance: number }[];
}

export default function Finance() {
  const { branchId, lastSync, online } = useStore();
  const { data, error } = useLoad(() => api<Summary>(`finance/summary?branchId=${branchId}`), [branchId, lastSync]);
  return (
    <Page title="Finanzas">
      {!online && <p className="msg info">Este resumen requiere conexión.</p>}
      {error && <p className="msg info">{error}</p>}
      {data && (
        <>
          <div className="cards">
            <div className="card"><small>Por cobrar</small><b>{money(data.totalReceivable)}</b></div>
            <div className="card"><small>Cuentas abiertas</small><b>{data.openCount}</b></div>
            <div className="card"><small>Cobrado (30 días)</small><b>{money(data.collectedLast30Days)}</b></div>
          </div>
          <h2>Antigüedad de la deuda</h2>
          <div className="table-wrap"><table>
            <thead><tr><th>Al día</th><th>1–30 días</th><th>31–60 días</th><th>Más de 60</th></tr></thead>
            <tbody><tr><td>{money(data.aging.current)}</td><td>{money(data.aging.d1_30)}</td><td>{money(data.aging.d31_60)}</td><td className={data.aging.d61plus ? 'warn-text' : ''}>{money(data.aging.d61plus)}</td></tr></tbody>
          </table></div>
          <h2>Mayores deudores</h2>
          {data.topDebtors.map((d) => <div key={d.customerId} className="card row between"><span>{d.name}</span><b>{money(d.balance)}</b></div>)}
          {!data.topDebtors.length && <Empty>Sin deudas pendientes.</Empty>}
        </>
      )}
    </Page>
  );
}
