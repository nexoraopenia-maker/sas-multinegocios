import { describe, expect, it } from 'vitest';
import { IDLE_REFRESH_MS, SYNC_TICK_MS, syncDue, type SyncState } from '@/shared/sync-policy';

const now = 1_800_000_000_000;
const idle: SyncState = { now, pulledAt: now - 60_000, pending: 0, changedAt: 0, failed: false };

describe('cuándo sincronizar sin que el usuario lo pida', () => {
  it('en reposo no descarga hasta los 5 minutos', () => {
    expect(IDLE_REFRESH_MS).toBe(300_000);
    expect(SYNC_TICK_MS).toBeLessThan(IDLE_REFRESH_MS);
    expect(syncDue(idle)).toBe(false);
    expect(syncDue({ ...idle, pulledAt: now - IDLE_REFRESH_MS + 1 })).toBe(false);
    expect(syncDue({ ...idle, pulledAt: now - IDLE_REFRESH_MS })).toBe(true);
  });

  it('lo pendiente, un fallo anterior, un cambio propio o no tener datos no esperan', () => {
    expect(syncDue({ ...idle, pending: 1 })).toBe(true);
    expect(syncDue({ ...idle, failed: true })).toBe(true);
    expect(syncDue({ ...idle, pulledAt: null })).toBe(true);
    expect(syncDue({ ...idle, changedAt: now - 1_000 })).toBe(true);
    // Un cambio anterior a la última descarga ya está incluido.
    expect(syncDue({ ...idle, changedAt: now - 120_000 })).toBe(false);
  });

  it('si el reloj del equipo retrocede, no se queda sin actualizar', () => {
    expect(syncDue({ ...idle, pulledAt: now + 60_000 })).toBe(true);
  });
});
