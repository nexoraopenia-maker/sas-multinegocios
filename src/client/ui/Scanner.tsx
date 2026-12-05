'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { cameraConstraints, cameraProblem, cleanScan, createRepeatGuard, isPlausibleScan, type CameraProblem } from '@/shared/scan';
import { Modal } from './kit';

type Detector = { detect(source: HTMLVideoElement | ImageBitmap): Promise<{ rawValue: string; format: string }[]> };
type DetectorClass = { new (o: { formats: string[] }): Detector; getSupportedFormats(): Promise<string[]> };
const FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'code_93', 'itf', 'qr_code'];
const CAMERA_KEY = 'scanner.camera';

/** Resultado que ve quien escanea: si el código sirvió y qué pasó. */
export interface ScanFeedback { ok: boolean; text: string }

async function nativeDetector(): Promise<Detector | null> {
  const Native = (window as unknown as { BarcodeDetector?: DetectorClass }).BarcodeDetector;
  if (!Native) return null;
  try {
    const supported = await Native.getSupportedFormats();
    return supported.includes('ean_13') ? new Native({ formats: FORMATS.filter((f) => supported.includes(f)) }) : null;
  } catch { return null; }
}

/** ZXing con los formatos de comercio y búsqueda exhaustiva (necesaria para códigos 1D pequeños). */
async function zxingReader() {
  const [{ BrowserMultiFormatReader }, { BarcodeFormat, DecodeHintType }] = await Promise.all([import('@zxing/browser'), import('@zxing/library')]);
  const hints = new Map<number, unknown>([
    [DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.EAN_13, BarcodeFormat.EAN_8, BarcodeFormat.UPC_A, BarcodeFormat.UPC_E, BarcodeFormat.CODE_128, BarcodeFormat.CODE_39, BarcodeFormat.CODE_93, BarcodeFormat.ITF, BarcodeFormat.QR_CODE]],
    [DecodeHintType.TRY_HARDER, true],
  ]);
  const reader = new BrowserMultiFormatReader(hints, { delayBetweenScanAttempts: 120, delayBetweenScanSuccess: 300 });
  return { reader, formatName: (n: number) => String(BarcodeFormat[n] ?? '') };
}

/** Lee códigos de la imagen en vivo: detector del navegador si existe; si no, o si falla, ZXing. */
async function startDecoding(video: HTMLVideoElement, stream: MediaStream, emit: (code: string, format: string) => void): Promise<() => void> {
  let stopped = false;
  let stopZxing = () => {};
  const startZxing = async () => {
    const { reader, formatName } = await zxingReader();
    if (stopped) return;
    const controls = await reader.decodeFromStream(stream, video, (result) => { if (result && !stopped) emit(result.getText(), formatName(result.getBarcodeFormat())); });
    stopZxing = () => controls.stop();
    if (stopped) stopZxing();
  };
  const detector = await nativeDetector();
  if (!detector) await startZxing();
  else {
    let failures = 0;
    const loop = async () => {
      if (stopped) return;
      try {
        const [found] = await detector.detect(video);
        failures = 0;
        if (found && !stopped) emit(found.rawValue, found.format);
      } catch {
        // Algunos equipos anuncian el detector pero no lo ejecutan: se cambia a ZXing.
        if (++failures >= 8) return void startZxing().catch(() => {});
      }
      setTimeout(loop, 150);
    };
    void loop();
  }
  return () => { stopped = true; stopZxing(); };
}

/** Lee el código de una foto: sirve sin cámara en vivo (sin HTTPS o sin permiso) y con etiquetas difíciles. */
async function decodePhoto(file: File): Promise<string | null> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const detector = await nativeDetector();
  if (detector) {
    const found = await detector.detect(await createImageBitmap(canvas)).catch(() => []);
    if (found[0]) return found[0].rawValue;
  }
  const { reader } = await zxingReader();
  try { return reader.decodeFromCanvas(canvas).getText(); } catch { return null; }
}

type Status = { state: 'starting' | 'scanning' } | { state: CameraProblem; message: string };
const savedCamera = () => { try { return localStorage.getItem(CAMERA_KEY) ?? ''; } catch { return ''; } };

function CameraView({ onCode }: { onCode: (code: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const track = useRef<MediaStreamTrack | null>(null);
  const callback = useRef(onCode);
  const [status, setStatus] = useState<Status>({ state: 'starting' });
  const [cameras, setCameras] = useState<{ id: string; label: string }[]>([]);
  const [camera, setCamera] = useState(savedCamera);
  const [attempt, setAttempt] = useState(0);
  const [torch, setTorch] = useState<boolean | null>(null);
  const [flash, setFlash] = useState(false);
  const [guard] = useState(() => createRepeatGuard());
  useEffect(() => { callback.current = onCode; }, [onCode]);

  useEffect(() => {
    let cancelled = false;
    let stream: MediaStream | null = null;
    let stopDecoding = () => {};
    let flashTimer: ReturnType<typeof setTimeout> | undefined;
    const release = () => { stopDecoding(); stream?.getTracks().forEach((t) => t.stop()); track.current = null; };
    const emit = (raw: string, format: string) => {
      const code = cleanScan(raw);
      if (!isPlausibleScan(code, format) || !guard(code)) return;
      navigator.vibrate?.(60);
      setFlash(true);
      clearTimeout(flashTimer);
      flashTimer = setTimeout(() => setFlash(false), 700);
      callback.current(code);
    };
    const env = { secure: window.isSecureContext, hasMediaDevices: !!navigator.mediaDevices?.getUserMedia };
    (async () => {
      setStatus({ state: 'starting' });
      setTorch(null);
      if (!env.secure || !env.hasMediaDevices) return setStatus({ state: cameraProblem('', env).problem, message: cameraProblem('', env).message });
      try {
        stream = await navigator.mediaDevices.getUserMedia(cameraConstraints(camera || undefined));
      } catch (e) {
        // La cámara recordada ya no está: se vuelve a la trasera por defecto.
        if (!camera || !['OverconstrainedError', 'NotFoundError'].includes((e as Error).name)) throw e;
        stream = await navigator.mediaDevices.getUserMedia(cameraConstraints());
      }
      if (cancelled || !video.current) return release();
      video.current.srcObject = stream;
      await video.current.play();
      track.current = stream.getVideoTracks()[0] ?? null;
      const capabilities = (track.current?.getCapabilities?.() ?? {}) as { torch?: boolean; focusMode?: string[] };
      if (capabilities.focusMode?.includes('continuous')) void track.current!.applyConstraints({ advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet] }).catch(() => {});
      if (capabilities.torch) setTorch(false);
      const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput' && d.deviceId);
      setCameras(devices.map((d, i) => ({ id: d.deviceId, label: d.label || `Cámara ${i + 1}` })));
      stopDecoding = await startDecoding(video.current, stream, emit);
      if (cancelled) return release();
      setStatus({ state: 'scanning' });
    })().catch((e) => {
      release();
      if (cancelled) return;
      const { problem, message } = cameraProblem(e instanceof Error ? e.name : '', env);
      setStatus({ state: problem, message });
    });
    return () => { cancelled = true; clearTimeout(flashTimer); release(); };
  }, [camera, attempt, guard]);

  const choose = (id: string) => {
    try { localStorage.setItem(CAMERA_KEY, id); } catch { /* sin almacenamiento: solo dura esta vez */ }
    setCamera(id);
  };
  const toggleTorch = async () => {
    const next = !torch;
    await track.current?.applyConstraints({ advanced: [{ torch: next } as MediaTrackConstraintSet] }).then(() => setTorch(next)).catch(() => setTorch(null));
  };
  const failed = status.state !== 'starting' && status.state !== 'scanning';
  const active = cameras.find((c) => c.id === camera)?.id ?? '';

  return (
    <div className="stack">
      <div className={`scan-frame ${flash ? 'hit' : ''}`} hidden={failed}>
        <video ref={video} className="camera" muted playsInline />
      </div>
      <p className={`msg ${failed ? 'error' : flash ? 'ok' : 'info'}`} role="status" aria-live="polite" data-camera={status.state}>
        {'message' in status ? status.message : status.state === 'starting' ? 'Pidiendo permiso para usar la cámara…' : flash ? 'Código detectado' : 'Escaneando… acerca el código y mantenlo dentro de la imagen.'}
      </p>
      {(failed && status.state !== 'insecure' && status.state !== 'unsupported') && <button type="button" className="btn" onClick={() => setAttempt((a) => a + 1)}>Reintentar cámara</button>}
      {!failed && (cameras.length > 1 || torch !== null) && (
        <div className="row">
          {cameras.length > 1 && (
            <select aria-label="Cámara" value={active} onChange={(e) => choose(e.target.value)}>
              <option value="">Trasera (automática)</option>
              {cameras.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
            </select>
          )}
          {torch !== null && <button type="button" className="btn" aria-pressed={torch} onClick={() => void toggleTorch()}>🔦 Linterna</button>}
        </div>
      )}
    </div>
  );
}

/**
 * Botón de escaneo: cámara en vivo, foto y entrada manual (para SKU que no son un código impreso).
 * `onCode` puede devolver qué pasó; `onSearch` ofrece seguir buscando a mano cuando no hubo coincidencia.
 */
export function ScanButton({ onCode, onSearch, label = 'Cámara', keepOpen = false, manualLabel = 'Código de barras o SKU' }: {
  onCode: (code: string) => ScanFeedback | void; onSearch?: (code: string) => void; label?: string; keepOpen?: boolean; manualLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [manual, setManual] = useState('');
  const [result, setResult] = useState<(ScanFeedback & { code: string }) | null>(null);
  const [reading, setReading] = useState(false);

  const handle = useCallback((raw: string) => {
    const code = cleanScan(raw);
    if (!code) return;
    const feedback = onCode(code) ?? { ok: true, text: `Leído: ${code}` };
    setResult({ ...feedback, code });
    setManual('');
    if (!keepOpen && feedback.ok) setOpen(false);
  }, [onCode, keepOpen]);

  const photo = async (file?: File) => {
    if (!file) return;
    setReading(true);
    try {
      const code = await decodePhoto(file);
      if (code) handle(code);
      else setResult({ ok: false, code: '', text: 'No se reconoció ningún código en la foto. Acércate, enfoca y evita reflejos.' });
    } catch { setResult({ ok: false, code: '', text: 'No se pudo leer esa imagen.' }); } finally { setReading(false); }
  };

  return (
    <>
      <button type="button" className="btn" aria-label={label || 'Escanear con la cámara'} onClick={() => { setOpen(true); setResult(null); setManual(''); }}>📷 {label}</button>
      {open && (
        <Modal title="Escanear código" onClose={() => setOpen(false)}>
          <CameraView onCode={handle} />
          {result && <p className={`msg ${result.ok ? 'ok' : 'error'}`} role={result.ok ? 'status' : 'alert'}>{result.text}</p>}
          {result && !result.ok && result.code && onSearch && <button type="button" className="btn" onClick={() => { setOpen(false); onSearch(result.code); }}>Buscar «{result.code}» manualmente</button>}
          {keepOpen && !result && <p className="muted">Puedes escanear varios seguidos.</p>}
          <div className="row nowrap">
            <input className="grow" value={manual} aria-label={manualLabel} placeholder={`¿No lee? Escribe: ${manualLabel.toLowerCase()}`}
              onChange={(e) => setManual(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handle(manual); } }} />
            <button type="button" className="btn" disabled={!cleanScan(manual)} onClick={() => handle(manual)}>Usar</button>
          </div>
          <label className="btn">
            {reading ? 'Leyendo foto…' : '🖼️ Tomar foto del código'}
            <input type="file" accept="image/*" capture="environment" hidden disabled={reading} onChange={(e) => { void photo(e.target.files?.[0]); e.target.value = ''; }} />
          </label>
          <button type="button" className="btn primary" onClick={() => setOpen(false)}>Listo</button>
        </Modal>
      )}
    </>
  );
}
