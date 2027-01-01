'use client';
import { useEffect, useState } from 'react';
import { api, errorText, saveBlob } from '@/client/api';
import { shareFile } from '@/client/share';
import { useStore } from '@/client/store';
import type { PdfFormat } from '@/shared/receipt';

interface Props {
  name: string;
  /** Genera o descarga el PDF. Se vuelve a llamar cuando cambia `loadKey`. */
  load: () => Promise<Blob>;
  loadKey: string;
  /** Mensaje breve que acompaña al archivo. */
  message: string;
  /** Celular (solo dígitos) y correo del cliente, si se conocen. */
  phone?: string;
  email?: string;
  /** Ruta de envío por correo desde el servidor. Solo se ofrece con el módulo activo y el servicio configurado. */
  mail?: { path: string; format: PdfFormat };
}

/**
 * «Descargar PDF» y «Enviar PDF». El archivo se prepara al mostrar los botones para que, al tocar «Enviar», el
 * navegador permita compartirlo (la hoja de compartir debe abrirse en el mismo toque). Donde no se puede compartir
 * archivos, se descarga y se ofrece abrir WhatsApp o el correo para adjuntarlo.
 */
export function PdfActions({ name, load, loadKey, message, phone = '', email = '', mail }: Props) {
  const [ready, setReady] = useState<{ key: string; file: File | null; error: string } | null>(null);
  const [attach, setAttach] = useState<{ key: string; failed: boolean } | null>(null);
  const [sharing, setSharing] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const key = `${loadKey}#${attempt}`;
  useEffect(() => {
    let live = true;
    load().then(
      (blob) => { if (live) setReady({ key, file: new File([blob], name, { type: 'application/pdf' }), error: '' }); },
      (e) => { if (live) setReady({ key, file: null, error: errorText(e) }); },
    );
    return () => { live = false; };
    // `load` cambia en cada render: lo que decide regenerar es `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const current = ready?.key === key ? ready : null;
  const file = current?.file ?? null;

  const share = () => {
    if (!file || sharing) return;
    setSharing(true);
    // `shareFile` llama a la hoja de compartir en este mismo toque.
    void shareFile(navigator, file, message).then((outcome) => {
      if (outcome === 'shared') setAttach(null);
      // Sin hoja de compartir: el archivo queda descargado y se explica cómo adjuntarlo. Cancelar no hace nada.
      if (outcome === 'unsupported' || outcome === 'failed') { saveBlob(file, name); setAttach({ key, failed: outcome === 'failed' }); }
    }).finally(() => setSharing(false));
  };
  const to = phone.replace(/\D/g, '');
  const offline = typeof navigator !== 'undefined' && !navigator.onLine;

  return (
    <div className="stack no-print">
      <div className="row">
        <button type="button" className="btn primary" disabled={!file || sharing} onClick={share}>📤 Enviar PDF</button>
        <button type="button" className="btn" disabled={!file} onClick={() => file && saveBlob(file, name)}>⬇️ Descargar PDF</button>
        {!current && <span className="muted">Preparando PDF…</span>}
      </div>
      {current?.error && <p className="msg error row between"><span>{current.error}</span><button type="button" className="btn" onClick={() => setAttempt(attempt + 1)}>Reintentar</button></p>}
      {attach?.key === key && (
        <div className="msg info stack" role="status">
          <span>{attach.failed ? 'No se pudo abrir la hoja de compartir. ' : ''}Se descargó <b>{name}</b>. Ábrelo desde aquí y <b>adjunta el archivo</b> en el chat o el correo:</span>
          {offline ? <span>Sin conexión: envíalo cuando vuelvas a tener internet.</span> : (
            <span className="row">
              <a className="btn" href={`https://wa.me/${to.length === 9 ? `51${to}` : to}?text=${encodeURIComponent(message)}`} target="_blank" rel="noreferrer">Abrir WhatsApp</a>
              <a className="btn" href={`mailto:${email}?subject=${encodeURIComponent(name.replace(/\.pdf$/, ''))}&body=${encodeURIComponent(message)}`}>Abrir correo</a>
            </span>
          )}
        </div>
      )}
      {mail && <MailForm path={mail.path} format={mail.format} email={email} />}
    </div>
  );
}

/** «Enviar por correo» con el PDF adjunto, desde el servidor. Invisible si la cuenta o el servidor no lo tienen. */
function MailForm({ path, format, email }: { path: string; format: PdfFormat; email: string }) {
  const { user } = useStore();
  const allowed = !!user.features.modules.mailReceipts;
  const [enabled, setEnabled] = useState(false);
  const [to, setTo] = useState(email);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!allowed) return;
    let live = true;
    api<{ enabled: boolean }>('mail').then((r) => { if (live) setEnabled(r.enabled); }, () => {});
    return () => { live = false; };
  }, [allowed]);
  if (!allowed || !enabled) return null;

  const send = async () => {
    setBusy(true); setResult(null);
    try {
      await api(path, { body: { to, format } });
      setResult({ ok: true, text: `Correo enviado a ${to}.` });
    } catch (e) {
      setResult({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <div className="row">
        <input className="grow" type="email" required aria-label="Correo del cliente" placeholder="correo@cliente.com" value={to} onChange={(e) => setTo(e.target.value)} />
        <button type="submit" className="btn" disabled={busy}>{busy ? 'Enviando…' : '✉️ Enviar por correo'}</button>
      </div>
      {result && <p className={`msg ${result.ok ? 'ok' : 'error'}`} role="status">{result.text}</p>}
    </form>
  );
}

/** pdf-lib solo admite PNG y JPG: un logo WEBP se convierte en el dispositivo antes de generar el PDF. */
export async function pdfLogo(logo: string | undefined): Promise<string | undefined> {
  if (!logo?.startsWith('data:image/webp')) return logo;
  try {
    const image = await createImageBitmap(await (await fetch(logo)).blob());
    const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height });
    canvas.getContext('2d')!.drawImage(image, 0, 0);
    return canvas.toDataURL('image/png');
  } catch {
    return undefined; // Sin logo antes que sin comprobante.
  }
}
