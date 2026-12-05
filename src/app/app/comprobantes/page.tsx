'use client';
import { api, download } from '@/client/api';
import { useStore } from '@/client/store';
import { Empty, Notice, Page, useAction, useLoad, when } from '@/client/ui/kit';
import { DOC_STATUS_LABELS } from '@/shared/fiscal-docs';
import { money } from '@/shared/money';

interface Doc {
  id: string; label: string; docType: string; status: string; detail: string; buyerName: string; buyerDocNumber: string; total: number; attempts: number;
  simulated: boolean; cdrCode: string | null; observations: string[]; nextAttemptAt: string | null; createdAt: string; sale: string;
  environment: string | null; hash: string | null; hasXml: boolean; hasCdr: boolean; canSend: boolean; saleVoided: boolean;
}
interface Dispatch { processed: number; sent: number; providerReady: boolean; providerNote: string }

export default function Documents() {
  const { online, lastSync } = useStore();
  const { data, error, reload } = useLoad(() => api<Doc[]>('sunat/documents'), [lastSync]);
  const { busy, message, run } = useAction();
  const pending = data?.filter((d) => d.canSend).length ?? 0;
  const tone = (s: string) => (s === 'ACCEPTED' ? 'ok' : s === 'ACCEPTED_OBS' || s === 'ERROR' ? 'warn' : s === 'REJECTED' || s === 'VOIDED' ? 'danger' : 'info');
  return (
    <Page title="Comprobantes SUNAT" actions={<button className="btn primary" disabled={busy || !online || !pending} onClick={() => run(async () => {
      const r = await api<Dispatch>('sunat/dispatch', { body: {} });
      reload();
      return r.providerReady ? `Procesados ${r.processed}, enviados ${r.sent}` : `No se envió: ${r.providerNote}`;
    })}>Enviar pendientes ({pending})</button>}>
      <Notice message={message} />
      {!online && <p className="msg info">El envío requiere conexión. Las boletas y facturas se siguen encolando al sincronizar.</p>}
      {error && <p className="msg info">{error}</p>}
      {data?.map((d) => (
        <div key={d.id} className="card row between">
          <span className="grow">
            <b>{d.label}</b> <span className="tag">{d.docType === '01' ? 'Factura' : 'Boleta'}</span> <span className={`tag ${tone(d.status)}`}>{DOC_STATUS_LABELS[d.status] ?? d.status}</span>
            {d.simulated && <span className="tag danger">SIMULADO · sin valor tributario</span>}
            {d.environment === 'BETA' && <span className="tag danger">BETA · sin valor tributario</span>}
            {d.saleVoided && d.status !== 'VOIDED' && <span className="tag danger">Venta anulada: revisa nota de crédito o baja</span>}
            <small>{d.buyerName}{d.buyerDocNumber && ` · ${d.buyerDocNumber}`} · venta {d.sale} · {when(d.createdAt)}</small>
            <small>{d.detail}{d.cdrCode ? ` (CDR ${d.cdrCode})` : ''}{d.attempts > 0 && ` · ${d.attempts} intento(s)`}{d.nextAttemptAt && ` · próximo intento ${when(d.nextAttemptAt)}`}</small>
            {d.observations.map((o, i) => <small key={i} className="warn-text">Observación: {o}</small>)}
            {d.hash && d.hasXml && <small>Hash: {d.hash}</small>}
          </span>
          <b>{money(d.total)}</b>
          {d.hasXml && <button className="btn ghost" disabled={busy || !online} onClick={() => run(() => download(`sunat/documents/${d.id}/xml`, `${d.label}.xml`))}>XML</button>}
          {d.hasCdr && <button className="btn ghost" disabled={busy || !online} onClick={() => run(() => download(`sunat/documents/${d.id}/cdr`, `R-${d.label}.zip`))}>CDR</button>}
          {d.canSend && (
            <button className="btn" disabled={busy || !online} onClick={() => run(async () => {
              const r = await api<{ status: string; detail: string }>(`sunat/documents/${d.id}/send`, { body: {} });
              reload();
              return `${DOC_STATUS_LABELS[r.status] ?? r.status}: ${r.detail}`;
            })}>{d.status === 'QUEUED' ? 'Enviar' : 'Reintentar'}</button>
          )}
        </div>
      ))}
      {data && !data.length && <Empty>Aún no hay boletas ni facturas electrónicas.</Empty>}
    </Page>
  );
}
