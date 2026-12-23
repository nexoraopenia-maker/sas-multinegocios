'use client';
import { useState } from 'react';
import { api, download } from '@/client/api';
import { useStore } from '@/client/store';
import { Field, Notice, Page, useAction } from '@/client/ui/kit';
import { ROW_STATUS_LABELS, type RowResult, type RowStatus } from '@/shared/import-rules';

type Report = {
  ok: boolean; rows: number; newProducts: number; newVariants: number; stockLines: number; wholesaleUpdated: number; wholesaleUnchanged: number;
  expiryAlertsSet?: number; brandsUnified?: number;
  errors: { row: number; message: string }[]; warnings?: { row: number; message: string }[]; rowResults?: RowResult[];
  summary?: Record<RowStatus, number> & { warnings: number };
};
const TONE: Record<RowStatus, string> = { created: 'ok', updated: 'ok', stock: 'ok', unchanged: '', error: 'danger' };

export default function Import() {
  const { branchId, view, sync } = useStore();
  const [file, setFile] = useState<File | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [allRows, setAllRows] = useState(false);
  const { busy, message, run } = useAction();
  const send = (dryRun: boolean) => run(async () => {
    const form = new FormData();
    form.set('file', file!); form.set('branchId', branchId); form.set('dryRun', String(dryRun));
    const r = await api<Report>('catalog/import', { form, timeout: 120_000 });
    setReport(dryRun || !r.ok ? r : null);
    if (!dryRun && r.ok) { setFile(null); await sync(); return `Importación completa: ${r.newProducts} productos, ${r.newVariants} variantes, ${r.stockLines} ingresos de stock${r.wholesaleUpdated ? `, ${r.wholesaleUpdated} precios por mayor actualizados` : ''}.`; }
  });
  return (
    <Page title="Carga masiva" actions={<><a className="btn" href="/app/inventario">Volver</a><button className="btn" onClick={() => void run(() => download('catalog/import-template', 'plantilla-productos.xlsx'))}>⬇️ Plantilla Excel</button></>}>
      <div className="card stack narrow">
        <p>El stock se cargará en <b>{view!.branches.find((b) => b.id === branchId)?.name}</b>. Primero se valida; si hay errores no se guarda nada.</p>
        <Field label="Archivo .xlsx o .csv (máx. 4 MB)"><input type="file" accept=".xlsx,.csv" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setReport(null); setAllRows(false); }} /></Field>
        <button className="btn primary" disabled={!file || busy} onClick={() => send(true)}>{busy ? 'Procesando…' : 'Validar archivo'}</button>
        <Notice message={message} />
      </div>
      {report && (
        <div className="card stack">
          <ul>
            <li><b>{report.rows}</b> filas</li>
            <li><b>{report.newProducts}</b> productos creados ({report.newVariants} variantes)</li>
            <li><b>{report.wholesaleUpdated}</b> productos existentes con precio por mayor actualizado{report.wholesaleUnchanged > 0 && ` · ${report.wholesaleUnchanged} sin cambios`}</li>
            <li><b>{report.stockLines}</b> líneas con stock</li>
            {!!report.expiryAlertsSet && <li><b>{report.expiryAlertsSet}</b> productos con aviso de vencimiento propio</li>}
            {!!report.brandsUnified && <li><b>{report.brandsUnified}</b> marcas unificadas con una ya registrada</li>}
            {report.summary && <li>Filas: {(['created', 'updated', 'stock', 'unchanged', 'error'] as RowStatus[]).filter((k) => report.summary![k]).map((k) => `${report.summary![k]} ${ROW_STATUS_LABELS[k].toLowerCase()}`).join(' · ')}{report.summary.warnings > 0 && ` · ${report.summary.warnings} advertencia(s)`}</li>}
          </ul>
          {!!report.warnings?.length && <p className="msg info">Las advertencias no impiden importar: revísalas antes de confirmar.</p>}
          {report.ok ? <><p className="msg ok">El archivo es válido. Esta es una vista previa: todavía no se guardó nada.</p><button className="btn primary" disabled={busy} onClick={() => send(false)}>Importar ahora</button></> : (
            <p className="msg error">Hay errores: no se guardó nada. Corrígelos en el archivo y vuelve a validarlo.</p>
          )}
          {report.rowResults && (() => {
            const shown = allRows ? report.rowResults : report.rowResults.filter((r) => r.status === 'error' || r.warnings.length);
            return (
              <>
                <label className="check"><input type="checkbox" checked={allRows} onChange={(e) => setAllRows(e.target.checked)} /> Mostrar todas las filas ({report.rowResults.length})</label>
                {shown.length > 0 && <div className="table-wrap"><table>
                  <thead><tr><th>Fila</th><th>Resultado</th><th>Detalle</th></tr></thead>
                  <tbody>{shown.map((r) => <tr key={r.row}><td>{r.row}</td><td><span className={`tag ${TONE[r.status]}`}>{ROW_STATUS_LABELS[r.status]}</span></td><td>{r.message}{r.warnings.map((w, i) => <small key={i} className="warn-text">⚠ {w}</small>)}</td></tr>)}</tbody>
                </table></div>}
              </>
            );
          })()}
          {!report.rowResults && !report.ok && <div className="table-wrap"><table><thead><tr><th>Fila</th><th>Error</th></tr></thead><tbody>{report.errors.map((e, i) => <tr key={i}><td>{e.row}</td><td>{e.message}</td></tr>)}</tbody></table></div>}
        </div>
      )}
    </Page>
  );
}
