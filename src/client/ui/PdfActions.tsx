'use client';
import { useEffect, useState } from 'react';
import { errorText, saveBlob } from '@/client/api';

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
}

/**
 * «Descargar PDF» y «Enviar PDF». El archivo se prepara al mostrar los botones para que, al tocar «Enviar», el
 * navegador permita compartirlo (la hoja de compartir debe abrirse en el mismo toque). Donde no se puede compartir
 * archivos, se descarga y se ofrece abrir WhatsApp o el correo para adjuntarlo.
 */
export function PdfActions({ name, load, loadKey, message, phone = '', email = '' }: Props) {
  const [ready, setReady] = useState<{ key: string; file: File | null; error: string } | null>(null);
  const [attach, setAttach] = useState(false);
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

  const share = async () => {
    if (!file) return;
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name, text: message }); return; }
      catch (e) { if ((e as Error).name === 'AbortError') return; }
    }
    saveBlob(file, name);
    setAttach(true);
  };
  const to = phone.replace(/\D/g, '');
  const offline = typeof navigator !== 'undefined' && !navigator.onLine;

  return (
    <div className="stack no-print">
      <div className="row">
        <button type="button" className="btn primary" disabled={!file} onClick={() => void share()}>📤 Enviar PDF</button>
        <button type="button" className="btn" disabled={!file} onClick={() => file && saveBlob(file, name)}>⬇️ Descargar PDF</button>
        {!current && <span className="muted">Preparando PDF…</span>}
      </div>
      {current?.error && <p className="msg error row between"><span>{current.error}</span><button type="button" className="btn" onClick={() => setAttempt(attempt + 1)}>Reintentar</button></p>}
      {attach && (
        <div className="msg info stack" role="status">
          <span>Se descargó <b>{name}</b>. Ábrelo desde aquí y <b>adjunta el archivo</b> en el chat o el correo:</span>
          {offline ? <span>Sin conexión: envíalo cuando vuelvas a tener internet.</span> : (
            <span className="row">
              <a className="btn" href={`https://wa.me/${to.length === 9 ? `51${to}` : to}?text=${encodeURIComponent(message)}`} target="_blank" rel="noreferrer">Abrir WhatsApp</a>
              <a className="btn" href={`mailto:${email}?subject=${encodeURIComponent(name.replace(/\.pdf$/, ''))}&body=${encodeURIComponent(message)}`}>Abrir correo</a>
            </span>
          )}
        </div>
      )}
    </div>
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
