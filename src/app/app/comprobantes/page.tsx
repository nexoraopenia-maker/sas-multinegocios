'use client';
import { useState } from 'react';
import { api, download, fetchFile } from '@/client/api';
import { useStore } from '@/client/store';
import { Empty, Field, Modal, Notice, Page, useAction, useLoad, when } from '@/client/ui/kit';
import { PdfActions } from '@/client/ui/PdfActions';
import { annulmentLabel, DOC_STATUS_LABELS, DOC_TYPE_LABELS } from '@/shared/fiscal-docs';
import { money } from '@/shared/money';
import { defaultFormat, pdfFileName, type PdfFormat } from '@/shared/receipt';

interface Doc {
  id: string; label: string; docType: string; status: string; detail: string; buyerName: string; buyerDocNumber: string; total: number; attempts: number;
  simulated: boolean; cdrCode: string | null; observations: string[]; nextAttemptAt: string | null; createdAt: string; sale: string;
  environment: string | null; hash: string | null; hasXml: boolean; hasCdr: boolean; canSend: boolean; saleVoided: boolean;
  refLabel: string | null; reasonText: string; annulment: string; annulmentKind: string | null; canCredit: boolean; canAnnul: boolean; available: number;
}
interface Batch {
  id: string; kind: 'SUMMARY' | 'VOID'; name: string; referenceDate: string; status: string; ticket: string | null; detail: string; attempts: number;
  environment: string | null; simulated: boolean; documents: number; hasCdr: boolean; createdAt: string; canRetry: boolean;
}
interface Config { autoSend: boolean; cronReady: boolean; lastCronAt: string | null; lastCronResult: string }
interface Dispatch { processed: number; sent: number; providerReady: boolean; providerNote: string }
type Correction = { doc: Doc; type: 'ANNUL' | 'CREDIT'; requestId: string };

const tone = (s: string) => (s === 'ACCEPTED' ? 'ok' : s === 'ACCEPTED_OBS' || s === 'ERROR' ? 'warn' : s === 'REJECTED' || s === 'VOIDED' ? 'danger' : 'info');

export default function Documents() {
  const { online, lastSync } = useStore();
  const docs = useLoad(() => api<Doc[]>('sunat/documents'), [lastSync]);
  const batches = useLoad(() => api<Batch[]>('sunat/batches'), [lastSync]);
  const config = useLoad(() => api<Config>('sunat'), [lastSync]);
  const [correction, setCorrection] = useState<Correction | null>(null);
  const [pdfDoc, setPdfDoc] = useState<Doc | null>(null);
  const [format, setFormat] = useState<PdfFormat>('a4');
  const [form, setForm] = useState({ reason: '', amount: '' });
  const { busy, message, run } = useAction();
  const reload = () => { docs.reload(); batches.reload(); config.reload(); };
  const pending = (docs.data?.filter((d) => d.canSend || d.annulment === 'PENDING').length ?? 0) + (batches.data?.filter((b) => b.canRetry).length ?? 0);
  const file = (path: string, name: string) => run(() => download(path, name));
  const open = (doc: Doc, type: Correction['type']) => { setForm({ reason: '', amount: '' }); setCorrection({ doc, type, requestId: crypto.randomUUID() }); };

  return (
    <Page title="Comprobantes SUNAT" actions={<button className="btn primary" disabled={busy || !online || !pending} onClick={() => run(async () => {
      const r = await api<Dispatch>('sunat/dispatch', { body: {} });
      reload();
      return r.providerReady ? `Procesados ${r.processed}, enviados ${r.sent}` : `No se envió: ${r.providerNote}`;
    })}>Enviar pendientes ({pending})</button>}>
      <Notice message={message} />
      {!online && <p className="msg info">El envío requiere conexión. Las boletas y facturas se siguen encolando al sincronizar.</p>}
      {config.data && (
        <p className="msg info">
          Envío automático: <b>{config.data.autoSend ? 'activado' : 'desactivado'}</b> (<a href="/app/config">Configuración → SUNAT</a>).
          {config.data.autoSend && !config.data.cronReady && ' El servidor aún no tiene configurada la tarea programada (CRON_SECRET).'}
          {config.data.lastCronAt && ` Última ejecución ${when(config.data.lastCronAt)}: ${config.data.lastCronResult}`}
        </p>
      )}
      {docs.error && <p className="msg info">{docs.error}</p>}
      {docs.data?.map((d) => (
        <div key={d.id} className="card row between" data-doc={d.label}>
          <span className="grow roomy">
            <b>{d.label}</b> <span className="tag">{DOC_TYPE_LABELS[d.docType] ?? d.docType}</span> <span className={`tag ${tone(d.status)}`}>{DOC_STATUS_LABELS[d.status] ?? d.status}</span>
            {d.annulment !== 'NONE' && <span className={`tag ${d.annulment === 'DONE' ? 'danger' : 'warn'}`}>{annulmentLabel(d.annulment, d.annulmentKind)}</span>}
            {d.simulated && <span className="tag danger">SIMULADO · sin valor tributario</span>}
            {d.environment === 'BETA' && <span className="tag danger">BETA · sin valor tributario</span>}
            <small>{d.buyerName}{d.buyerDocNumber && ` · ${d.buyerDocNumber}`} · venta {d.sale}{d.saleVoided && ' (anulada)'} · {when(d.createdAt)}</small>
            {d.refLabel && <small>Modifica {d.refLabel}: {d.reasonText}</small>}
            <small>{d.detail}{d.cdrCode ? ` (CDR ${d.cdrCode})` : ''}{d.attempts > 0 && ` · ${d.attempts} intento(s)`}{d.nextAttemptAt && ` · próximo intento ${when(d.nextAttemptAt)}`}</small>
            {d.observations.map((o, i) => <small key={i} className="warn-text">Observación: {o}</small>)}
            {d.hash && d.hasXml && <small>Hash: {d.hash}</small>}
          </span>
          <b>{d.docType === '07' ? '−' : ''}{money(d.total)}</b>
          {d.label !== 'Sin numerar' && d.status !== 'VOIDED' && <button className="btn" disabled={!online} onClick={() => { setFormat(defaultFormat(d.docType)); setPdfDoc(d); }}>PDF</button>}
          {d.hasXml && <button className="btn ghost" disabled={busy || !online} onClick={() => file(`sunat/documents/${d.id}/xml`, `${d.label}.xml`)}>XML</button>}
          {d.hasCdr && <button className="btn ghost" disabled={busy || !online} onClick={() => file(`sunat/documents/${d.id}/cdr`, `R-${d.label}.zip`)}>CDR</button>}
          {d.canCredit && <button className="btn" disabled={busy || !online} onClick={() => open(d, 'CREDIT')}>Nota de crédito</button>}
          {d.canAnnul && <button className="btn danger" disabled={busy || !online} onClick={() => open(d, 'ANNUL')}>{d.annulment === 'FAILED' ? 'Anular con nota' : 'Anular en SUNAT'}</button>}
          {d.canSend && (
            <button className="btn" disabled={busy || !online} onClick={() => run(async () => {
              const r = await api<{ status: string; detail: string }>(`sunat/documents/${d.id}/send`, { body: {} });
              reload();
              return `${DOC_STATUS_LABELS[r.status] ?? r.status}: ${r.detail}`;
            })}>{d.status === 'QUEUED' ? 'Enviar' : 'Reintentar'}</button>
          )}
        </div>
      ))}
      {docs.data && !docs.data.length && <Empty>Aún no hay boletas ni facturas electrónicas.</Empty>}

      {!!batches.data?.length && <h2>Resúmenes diarios y bajas</h2>}
      {batches.data?.map((b) => (
        <div key={b.id} className="card row between" data-batch={b.name}>
          <span className="grow roomy">
            <b>{b.name}</b> <span className="tag">{b.kind === 'VOID' ? 'Comunicación de baja' : 'Resumen diario'}</span> <span className={`tag ${tone(b.status)}`}>{DOC_STATUS_LABELS[b.status] ?? b.status}</span>
            {b.simulated && <span className="tag danger">SIMULADO</span>}
            {b.environment === 'BETA' && <span className="tag danger">BETA</span>}
            <small>Comprobantes del {b.referenceDate}: {b.documents} · {b.ticket ? `ticket ${b.ticket}` : 'sin ticket'} · {when(b.createdAt)}</small>
            <small>{b.detail}</small>
          </span>
          <button className="btn ghost" disabled={busy || !online} onClick={() => file(`sunat/batches/${b.id}/xml`, `${b.name}.xml`)}>XML</button>
          {b.hasCdr && <button className="btn ghost" disabled={busy || !online} onClick={() => file(`sunat/batches/${b.id}/cdr`, `R-${b.name}.zip`)}>CDR</button>}
          {b.canRetry && <button className="btn" disabled={busy || !online} onClick={() => run(async () => {
            const r = await api<{ status: string; detail: string }>(`sunat/batches/${b.id}/retry`, { body: {} });
            reload();
            return `${DOC_STATUS_LABELS[r.status] ?? r.status}: ${r.detail}`;
          })}>{b.status === 'PENDING' ? 'Consultar' : 'Reintentar'}</button>}
        </div>
      ))}

      {pdfDoc && (
        <Modal title={`${DOC_TYPE_LABELS[pdfDoc.docType] ?? 'Comprobante'} ${pdfDoc.label}`} onClose={() => setPdfDoc(null)}>
          <p>{pdfDoc.buyerName}{pdfDoc.buyerDocNumber && ` · ${pdfDoc.buyerDocNumber}`} · <b>{money(pdfDoc.total)}</b> · {DOC_STATUS_LABELS[pdfDoc.status] ?? pdfDoc.status}</p>
          <Field label="Formato"><select value={format} onChange={(e) => setFormat(e.target.value as PdfFormat)}><option value="a4">A4</option><option value="ticket">Ticket 80 mm</option></select></Field>
          <PdfActions name={pdfFileName(pdfDoc.label)} load={() => fetchFile(`sunat/documents/${pdfDoc.id}/pdf?format=${format}`)} loadKey={`${pdfDoc.id}:${format}:${pdfDoc.status}`}
            message={`Hola, te envío el comprobante ${pdfDoc.label} por ${money(pdfDoc.total)}.`}
            mail={{ path: `sunat/documents/${pdfDoc.id}/email`, format }} />
        </Modal>
      )}

      {correction && (
        <Modal title={correction.type === 'CREDIT' ? `Nota de crédito de ${correction.doc.label}` : `Anular ${correction.doc.label} en SUNAT`} onClose={() => setCorrection(null)}>
          {correction.type === 'CREDIT' ? (
            <>
              <p className="muted">Disminuye el valor del comprobante sin devolver mercadería ni dinero en este sistema. Para devoluciones usa «Ventas»: la nota se genera sola.</p>
              <Field label={`Importe con IGV (máx. ${money(correction.doc.available)})`}><input inputMode="decimal" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></Field>
            </>
          ) : <p className="muted">La venta ya está anulada. Se declarará la anulación a SUNAT; el comprobante original se conserva.</p>}
          <Field label="Motivo"><input value={form.reason} maxLength={100} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></Field>
          <Notice message={message} />
          <button className="btn primary big" disabled={busy} onClick={() => run(async () => {
            const body = correction.type === 'ANNUL'
              ? { type: 'ANNUL' as const, reason: form.reason }
              : { type: 'CREDIT' as const, requestId: correction.requestId, amount: Math.round(Number(form.amount.replace(',', '.')) * 100) / 100, reason: form.reason };
            const r = await api<{ detail: string }>(`sunat/documents/${correction.doc.id}/correction`, { body });
            setCorrection(null); reload();
            return r.detail;
          })}>{busy ? 'Registrando…' : 'Confirmar'}</button>
        </Modal>
      )}
    </Page>
  );
}
