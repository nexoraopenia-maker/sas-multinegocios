'use client';
import { useEffect, useState } from 'react';
import { api } from '@/client/api';
import type { FiscalStatus } from '@/shared/fiscal';
import { Field, Notice, useAction, useLoad } from './kit';

interface CertificateDto { holder: string; issuer: string; serial: string; ruc: string | null; validFrom: string; expiresAt: string }
interface SunatDto {
  configured: boolean; ruc: string; solUser: string; environment: 'BETA' | 'PRODUCCION'; boletaSeries: string; facturaSeries: string;
  legalName: string; defaultLegalName: string; address: string; ubigeo: string; contactEmail: string; suggestedEmail: string; queued: number;
  facturaCreditSeries: string; boletaCreditSeries: string; autoSend: boolean; lastCronAt: string | null; lastCronResult: string; cronReady: boolean;
  certificate: CertificateDto | null; certificateError: string; delivery: { mode: 'off' | 'simulation' | 'sunat' | 'http'; note: string }; fiscal: FiscalStatus;
}
const DELIVERY: Record<SunatDto['delivery']['mode'], string> = {
  off: 'Envío desactivado en el servidor: los comprobantes quedan en cola.',
  simulation: 'Modo simulación: se firma el XML pero nada se envía. Sin valor tributario.',
  sunat: 'Envío directo a SUNAT con tu certificado.',
  http: 'Envío a través de un proveedor (PSE/OSE).',
};
const EMPTY = { ruc: '', legalName: '', address: '', ubigeo: '', contactEmail: '', solUser: '', solPassword: '', certificateBase64: '', certificatePassword: '', environment: 'BETA', boletaSeries: 'B001', facturaSeries: 'F001', boletaCreditSeries: 'BC01', facturaCreditSeries: 'FC01', autoSend: false };

function CertificateCard({ title, c }: { title: string; c: CertificateDto }) {
  return (
    <div className="card" role="status">
      <b>{title}</b>
      <small>Titular: {c.holder || 'sin nombre'} · RUC {c.ruc ?? 'no indicado'}</small>
      <small>Emitido por {c.issuer || 'desconocido'} · vigente del {c.validFrom} al {c.expiresAt}</small>
    </div>
  );
}

/** Configuración de facturación electrónica del negocio: emisor, usuario SOL, certificado .pfx, series y entorno. */
export function SunatSettings() {
  const { data, error, reload } = useLoad(() => api<SunatDto>('sunat'), []);
  const [f, setF] = useState(EMPTY);
  const [fileKey, setFileKey] = useState(0);
  const [preview, setPreview] = useState<{ certificate: CertificateDto; warnings: string[] } | null>(null);
  const { busy, message, run } = useAction();

  useEffect(() => {
    if (!data) return;
    // Sin correo fiscal guardado se sugiere el de quien administra la cuenta; no se guarda hasta que se confirme.
    if (!data.configured) return setF((old) => ({ ...old, contactEmail: old.contactEmail || data.suggestedEmail }));
    setF((old) => ({ ...old, ruc: data.ruc, legalName: data.legalName, contactEmail: data.contactEmail || data.suggestedEmail, address: data.address, ubigeo: data.ubigeo, solUser: data.solUser, environment: data.environment, boletaSeries: data.boletaSeries, facturaSeries: data.facturaSeries, boletaCreditSeries: data.boletaCreditSeries, facturaCreditSeries: data.facturaCreditSeries, autoSend: data.autoSend }));
  }, [data]);

  const set = (patch: Partial<typeof EMPTY>) => setF((old) => ({ ...old, ...patch }));
  const readFile = async (file?: File) => {
    setPreview(null);
    if (!file) return set({ certificateBase64: '' });
    const url = await new Promise<string>((resolve) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.readAsDataURL(file); });
    set({ certificateBase64: url.split(',')[1] ?? '' });
  };
  const configured = !!data?.configured;

  return (
    <form className="card stack narrow" onSubmit={(e) => { e.preventDefault(); void run(async () => {
      const { solPassword, certificateBase64, certificatePassword, ...rest } = f;
      const r = await api<{ warnings: string[] }>('sunat', { body: {
        ...rest, ...(solPassword ? { solPassword } : {}), ...(certificateBase64 ? { certificateBase64, certificatePassword } : {}),
      } });
      set({ solPassword: '', certificateBase64: '', certificatePassword: '' });
      setFileKey((k) => k + 1); setPreview(null); reload();
      return ['Datos guardados de forma cifrada.', ...r.warnings].join(' ');
    }); }}>
      <p className="msg info">Solo las ventas con boleta o factura elegidas, y con certificado vigente, se encolan. El envío y su estado están en <a href="/app/comprobantes">Comprobantes SUNAT</a>.</p>
      {error && <p className="msg info">{error}</p>}
      {data && (
        <>
          <p className={`msg ${data.fiscal.ready && (data.fiscal.daysLeft ?? 99) > 30 ? 'ok' : 'error'}`} role="status"><b>Estado para emitir:</b> {data.fiscal.message}</p>
          <p className="msg info"><b>Envío:</b> {DELIVERY[data.delivery.mode]} {data.delivery.note}{configured && ` · ${data.queued} pendiente(s)`}</p>
          {data.certificate && <CertificateCard title="Certificado guardado" c={data.certificate} />}
          {data.certificateError && <p className="msg error">{data.certificateError}</p>}
        </>
      )}

      <h3>Emisor</h3>
      <Field label="RUC"><input required inputMode="numeric" pattern="\d{11}" value={f.ruc} onChange={(e) => set({ ruc: e.target.value })} /></Field>
      <Field label="Razón social" hint="Tal como figura en la ficha RUC. Vacía: se usa el nombre del negocio"><input required={!data?.defaultLegalName} value={f.legalName} placeholder={data?.defaultLegalName} onChange={(e) => set({ legalName: e.target.value })} /></Field>
      <Field label="Correo de contacto fiscal" hint={data?.contactEmail ? 'Va en el XML del emisor' : 'Sugerido: el tuyo. Se guarda al pulsar Guardar'}><input type="email" autoComplete="off" value={f.contactEmail} onChange={(e) => set({ contactEmail: e.target.value })} /></Field>
      <Field label="Domicilio fiscal"><input value={f.address} onChange={(e) => set({ address: e.target.value })} /></Field>
      <Field label="Ubigeo" hint="6 dígitos (opcional)"><input inputMode="numeric" pattern="\d{6}" value={f.ubigeo} onChange={(e) => set({ ubigeo: e.target.value })} /></Field>

      <h3>Usuario SOL secundario</h3>
      <Field label="Usuario SOL"><input required autoComplete="off" value={f.solUser} onChange={(e) => set({ solUser: e.target.value })} /></Field>
      <Field label="Clave SOL" hint={configured ? 'Déjala vacía para conservar la guardada' : undefined}><input type="password" required={!configured} autoComplete="new-password" value={f.solPassword} onChange={(e) => set({ solPassword: e.target.value })} /></Field>

      <h3>Certificado digital</h3>
      <Field label={configured ? 'Reemplazar certificado (.pfx / .p12)' : 'Certificado digital (.pfx / .p12)'} hint={configured ? 'Opcional: solo si vas a cambiarlo' : 'Con su clave privada. Se guarda cifrado'}>
        <input key={fileKey} type="file" accept=".pfx,.p12" required={!configured} onChange={(e) => void readFile(e.target.files?.[0])} />
      </Field>
      <Field label="Contraseña del certificado"><input type="password" autoComplete="new-password" value={f.certificatePassword} onChange={(e) => { setPreview(null); set({ certificatePassword: e.target.value }); }} /></Field>
      <button type="button" className="btn" disabled={busy || !f.certificateBase64} onClick={() => run(async () => {
        setPreview(null);
        setPreview(await api('sunat/certificate/inspect', { body: { certificateBase64: f.certificateBase64, certificatePassword: f.certificatePassword, ruc: f.ruc } }));
        return 'El certificado se abrió correctamente. Aún no se ha guardado.';
      })}>Probar certificado</button>
      {preview && <><CertificateCard title="Certificado elegido (sin guardar)" c={preview.certificate} />{preview.warnings.map((w) => <p key={w} className="msg info">{w}</p>)}</>}

      <h3>Comprobantes</h3>
      <div className="grid2">
        <Field label="Serie de boletas" hint="B + 3 caracteres"><input required pattern="B[A-Za-z0-9]{3}" value={f.boletaSeries} onChange={(e) => set({ boletaSeries: e.target.value.toUpperCase() })} /></Field>
        <Field label="Serie de facturas" hint="F + 3 caracteres"><input required pattern="F[A-Za-z0-9]{3}" value={f.facturaSeries} onChange={(e) => set({ facturaSeries: e.target.value.toUpperCase() })} /></Field>
      </div>
      <div className="grid2">
        <Field label="Serie de notas de boletas" hint="B + 3 caracteres, distinta de la de boletas"><input required pattern="B[A-Za-z0-9]{3}" value={f.boletaCreditSeries} onChange={(e) => set({ boletaCreditSeries: e.target.value.toUpperCase() })} /></Field>
        <Field label="Serie de notas de facturas" hint="F + 3 caracteres, distinta de la de facturas"><input required pattern="F[A-Za-z0-9]{3}" value={f.facturaCreditSeries} onChange={(e) => set({ facturaCreditSeries: e.target.value.toUpperCase() })} /></Field>
      </div>
      <label className="check">
        <input type="checkbox" checked={f.autoSend} onChange={(e) => set({ autoSend: e.target.checked })} />
        <span>Envío automático<small>La tarea programada del servidor envía facturas, resúmenes de boletas y bajas. Sin activarlo, solo se envía con «Enviar pendientes».{data && !data.cronReady && ' La tarea aún no está configurada en el servidor.'}</small></span>
      </label>
      <Field label="Entorno de SUNAT" hint="Usa series distintas para las pruebas y para producción">
        <select value={f.environment} onChange={(e) => set({ environment: e.target.value })}>
          <option value="BETA">Beta (pruebas / homologación) · sin valor tributario</option>
          <option value="PRODUCCION">Producción · comprobantes reales</option>
        </select>
      </Field>
      <Notice message={message} />
      <button className="btn primary" disabled={busy}>Guardar</button>
    </form>
  );
}
