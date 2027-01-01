export class ApiError extends Error {
  constructor(message: string, public status: number, public code: string) { super(message); }
}
export class OfflineError extends Error {
  constructor() { super('Sin conexión. Esta acción requiere internet.'); }
}

const CHANGED_KEY = 'datos-cambiados';
/** Última vez que este navegador cambió algo en el servidor: la próxima sincronización no espera al intervalo de reposo. */
export const changedAt = () => Number(localStorage.getItem(CHANGED_KEY) ?? 0);

export async function api<T = unknown>(path: string, options: { body?: unknown; form?: FormData; timeout?: number } = {}): Promise<T> {
  const post = options.body !== undefined || options.form !== undefined;
  let res: Response;
  try {
    res = await fetch(`/api/${path}`, {
      method: post ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store',
      headers: options.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: options.form ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
      signal: AbortSignal.timeout(options.timeout ?? 45_000),
    });
  } catch {
    throw new OfflineError();
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error ?? `Error ${res.status}`, res.status, data.code ?? 'ERROR');
  if (post && !path.startsWith('sync/') && !path.startsWith('auth/')) localStorage.setItem(CHANGED_KEY, String(Date.now()));
  return data as T;
}

/** Archivo de la API (PDF, Excel, XML…) sin descargarlo todavía. */
export async function fetchFile(path: string): Promise<Blob> {
  let res: Response;
  try { res = await fetch(`/api/${path}`, { credentials: 'same-origin' }); } catch { throw new OfflineError(); }
  if (!res.ok) throw new ApiError((await res.json().catch(() => ({}))).error ?? 'No se pudo descargar', res.status, 'ERROR');
  return res.blob();
}

/** Guarda en el equipo un archivo ya obtenido. */
export function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  Object.assign(document.createElement('a'), { href: url, download: filename }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function download(path: string, filename: string) {
  saveBlob(await fetchFile(path), filename);
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Ocurrió un error');
