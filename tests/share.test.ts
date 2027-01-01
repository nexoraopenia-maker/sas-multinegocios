import { describe, expect, it, vi } from 'vitest';
import { shareFile, type ShareNavigator } from '@/client/share';

const file = new File([new Uint8Array([37, 80, 68, 70])], 'F001-00000004.pdf', { type: 'application/pdf' });
const rejects = (name: string): ShareNavigator => ({ canShare: () => true, share: () => Promise.reject(Object.assign(new Error(name), { name })) });

describe('compartir el PDF con la hoja del sistema', () => {
  it('entrega el archivo PDF con su nombre y el mensaje, en el mismo toque', async () => {
    const share = vi.fn(async () => {});
    const pending = shareFile({ canShare: () => true, share }, file, 'Hola');
    // Sin esperar nada antes: el navegador exige que la hoja se abra durante el toque.
    expect(share).toHaveBeenCalledWith({ files: [file], title: 'F001-00000004.pdf', text: 'Hola' });
    expect(await pending).toBe('shared');
    expect(file.type).toBe('application/pdf');
  });

  it('distingue cancelar, doble toque y fallo real', async () => {
    expect(await shareFile(rejects('AbortError'), file, '')).toBe('cancelled');
    expect(await shareFile(rejects('InvalidStateError'), file, '')).toBe('busy');
    for (const name of ['NotAllowedError', 'DataError', 'TypeError']) expect(await shareFile(rejects(name), file, '')).toBe('failed');
    expect(await shareFile({ canShare: () => { throw new TypeError('x'); }, share: async () => {} }, file, '')).toBe('failed');
  });

  it('sin soporte para archivos no intenta compartir', async () => {
    const share = vi.fn(async () => {});
    expect(await shareFile({}, file, '')).toBe('unsupported');
    expect(await shareFile({ share }, file, '')).toBe('unsupported');
    expect(await shareFile({ share, canShare: () => false }, file, '')).toBe('unsupported');
    expect(share).not.toHaveBeenCalled();
  });
});
