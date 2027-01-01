import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { assertSafeDbTarget, dbHost, isLocalDb, prismaWriteCommand } from '@/shared/db-target';

// Dominio reservado que nunca resuelve: aunque el bloqueo fallara, no habría a qué conectarse.
const REMOTE = 'postgresql://propietario:clave-de-juguete@base.example.invalid:5432/neondb';
const HOST = 'base.example.invalid';

describe('guardarraíl de base remota', () => {
  it('reconoce lo local, incluido un socket, y no se deja engañar por ?host=', () => {
    for (const url of ['postgresql://u@localhost:5432/x', 'postgresql://u@127.0.0.1/x', 'postgresql://u@[::1]:5432/x', 'postgresql://u@localhost/x?host=/tmp']) expect(isLocalDb(url), url).toBe(true);
    for (const url of [REMOTE, `postgresql://u@localhost/x?host=${HOST}`, 'postgresql://u@localhost.example.invalid/x', 'postgresql://u@127.0.0.1.example.invalid/x', 'no es una url']) expect(isLocalDb(url), url).toBe(false);
    expect(dbHost(`postgresql://u@localhost/x?host=${HOST.toUpperCase()}`)).toBe(HOST);
  });

  it('exige confirmar el servidor exacto y el mensaje no revela credenciales', () => {
    expect(() => assertSafeDbTarget(REMOTE, 'db:migrate', undefined)).toThrow(`CONFIRM_REMOTE_DB=${HOST}`);
    for (const wrong of ['', 'true', 'otro.example.invalid']) expect(() => assertSafeDbTarget(REMOTE, 'x', wrong)).toThrow('Bloqueado');
    try { assertSafeDbTarget(REMOTE, 'x', undefined); } catch (e) { expect((e as Error).message).not.toMatch(/clave-de-juguete|propietario/); }
    expect(() => assertSafeDbTarget(REMOTE, 'x', HOST.toUpperCase())).not.toThrow();
    expect(() => assertSafeDbTarget('postgresql://u@localhost/x', 'x', undefined)).not.toThrow();
    expect(() => assertSafeDbTarget(undefined, 'x', undefined)).not.toThrow();
  });

  it('distingue los comandos de Prisma que escriben', () => {
    const cmd = (...args: string[]) => prismaWriteCommand(['node', 'prisma', ...args]);
    expect(cmd('migrate', 'deploy')).toBe('prisma migrate deploy');
    expect(cmd('migrate', 'dev', '--name', 'x')).toBe('prisma migrate dev');
    expect(cmd('--schema=a', 'migrate', 'reset', '--force')).toBe('prisma migrate reset');
    expect(cmd('db', 'push')).toBe('prisma db push');
    for (const args of [['generate'], ['migrate', 'status'], ['migrate', 'diff'], ['db', 'pull'], ['validate']]) expect(cmd(...args), args.join(' ')).toBeNull();
  });

  it('los scripts y la CLI de Prisma se detienen antes de tocar una base remota', () => {
    const env = { ...process.env, DATABASE_URL: REMOTE, DIRECT_URL: REMOTE, SUPERADMIN_EMAIL: 'x@example.invalid', SUPERADMIN_PASSWORD: 'Clave-de-juguete-1', CONFIRM_REMOTE_DB: '' };
    const run = (args: string[]) => {
      const r = spawnSync('npx', args, { env, encoding: 'utf8', timeout: 60_000 });
      return { status: r.status, out: r.stdout + r.stderr };
    };
    for (const args of [['tsx', 'scripts/seed-demo.ts'], ['tsx', 'scripts/create-superadmin.ts'], ['tsx', 'scripts/setup-db-role.ts'], ['prisma', 'migrate', 'deploy']]) {
      const r = run(args);
      expect(r.status, args.join(' ')).not.toBe(0);
      expect(r.out, args.join(' ')).toContain('Bloqueado');
      expect(r.out).not.toContain('clave-de-juguete');
    }
  }, 120_000);
});
