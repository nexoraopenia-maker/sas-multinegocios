import { diagnoseConfig, type LookupDiagnosis } from '@/server/domain/ruc';
import { ActionForm } from '../ActionForm';
import { testLookupAction } from '../actions';
import { requireSuper } from '../session';

function Status({ d }: { d: LookupDiagnosis }) {
  const bad = d.problems.filter((p) => !p.startsWith('No hay token'));
  const warn = d.problems.filter((p) => p.startsWith('No hay token'));
  return (
    <section className="card stack">
      <h2>{d.kind === 'RUC' ? 'Consulta de RUC (SUNAT)' : 'Consulta de DNI (RENIEC)'} <span className={`tag ${bad.length ? 'danger' : warn.length ? 'warn' : 'ok'}`}>{bad.length ? 'No configurada' : warn.length ? 'Sin token' : 'Configurada'}</span></h2>
      <dl className="stack">
        <div><dt>Servidor</dt><dd>{d.host || '—'}</dd></div>
        <div><dt>Token</dt><dd>{d.tokenSet ? `definido (${d.tokenSource === 'ruc' ? 'el del RUC, mismo servidor' : 'propio'}) · se envía ${d.tokenIn === 'query' ? 'en la URL' : 'en el encabezado Authorization: Bearer'}` : 'no definido'}</dd></div>
      </dl>
      {d.problems.map((p) => <p key={p} className="msg error" role="alert">{p}</p>)}
      {d.corrected.length > 0 && <p className="msg info">Se corrigieron automáticamente: {d.corrected.join('; ')}. Conviene dejar los valores limpios en las variables de entorno.</p>}
    </section>
  );
}

export default async function Lookup() {
  await requireSuper();
  const kinds = ['RUC', 'DNI'] as const;
  return (
    <>
      <h1>Consulta de RUC y DNI</h1>
      <p className="muted">Configuración leída del servidor (nunca se muestran los tokens). Las variables son <b>RUC_LOOKUP_URL</b>, <b>RUC_LOOKUP_TOKEN</b>, <b>DNI_LOOKUP_URL</b> y <b>DNI_LOOKUP_TOKEN</b>; las URL llevan <code>{'{ruc}'}</code> o <code>{'{dni}'}</code>. Un negocio la usa si tiene SUNAT activa o el módulo «Consulta automática de RUC / DNI».</p>
      <div className="cards wide">
        {kinds.map((k) => <Status key={k} d={diagnoseConfig(k)} />)}
        <section className="card stack">
          <h2>Probar ahora</h2>
          <p className="muted">Hace una consulta real al proveedor, sin caché ni límites, y dice qué falla si no responde. No se guarda nada. Para una prueba sin datos personales usa el RUC público 20131312955.</p>
          <ActionForm action={testLookupAction} submit="Probar consulta">
            <label className="field"><span>RUC (11 dígitos) o DNI (8 dígitos)</span><input name="number" inputMode="numeric" maxLength={11} required defaultValue="20131312955" /></label>
          </ActionForm>
        </section>
      </div>
    </>
  );
}
