/** Compartir un archivo con la hoja del sistema (Web Share). Sin dependencias del DOM: se prueba con un navegador falso. */

export type ShareOutcome =
  | 'shared'
  /** La persona cerró la hoja sin enviar: no se hace nada más. */
  | 'cancelled'
  /** Ya hay una hoja de compartir abierta (doble toque). */
  | 'busy'
  /** El equipo o navegador no comparte archivos. */
  | 'unsupported'
  /** El intento falló (permiso, activación perdida, la app de destino…). */
  | 'failed';

export interface ShareNavigator {
  canShare?: (data: { files: File[] }) => boolean;
  share?: (data: { files: File[]; title: string; text: string }) => Promise<void>;
}

export async function shareFile(nav: ShareNavigator, file: File, text: string): Promise<ShareOutcome> {
  try {
    if (!nav.share || !nav.canShare?.({ files: [file] })) return 'unsupported';
    // Debe llamarse en el mismo toque: nada de `await` antes de esta línea.
    await nav.share({ files: [file], title: file.name, text });
    return 'shared';
  } catch (e) {
    const name = (e as { name?: string }).name;
    if (name === 'AbortError') return 'cancelled';
    if (name === 'InvalidStateError') return 'busy';
    return 'failed';
  }
}
