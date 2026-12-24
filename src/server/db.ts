import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '@/generated/prisma/client';
import { cloudflareContext, isWorkers } from './runtime';

export type Tx = Prisma.TransactionClient;

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient; rlsOk?: boolean };

/** Enlace opcional de Hyperdrive (wrangler.jsonc): reutiliza conexiones a la base entre peticiones. */
interface CloudflareEnv { HYPERDRIVE?: { connectionString: string } }

/**
 * Cliente de Prisma.
 * - Node / Vercel / pruebas: uno por proceso, con su pool (como siempre).
 * - Cloudflare Workers: uno POR PETICIÓN. Workers prohíbe usar un socket abierto en una petición desde otra
 *   («Cannot perform I/O on behalf of a different request»), así que un pool global fallaría de forma intermitente.
 *   La conexión sale por Hyperdrive si está enlazado y, si no, por DATABASE_URL. Máximo 5 conexiones (Workers permite 6
 *   abiertas a la vez por petición). Al terminar la petición se cierra el pool (`after`).
 */
const perRequest = new WeakMap<object, PrismaClient>();

async function client(): Promise<PrismaClient> {
  if (!isWorkers()) {
    if (!globalForPrisma.prisma) {
      const connectionString = process.env.DATABASE_URL;
      if (!connectionString) throw new Error('Falta la variable de entorno DATABASE_URL (ver .env.example)');
      globalForPrisma.prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString, max: 5 }) });
    }
    return globalForPrisma.prisma;
  }
  const context = cloudflareContext();
  if (!context) throw new Error('No hay contexto de Cloudflare para esta petición (¿se ejecuta fuera del Worker?)');
  const cached = perRequest.get(context);
  if (cached) return cached;
  const connectionString = (context.env as CloudflareEnv).HYPERDRIVE?.connectionString || process.env.DATABASE_URL;
  if (!connectionString) throw new Error('Falta el secreto DATABASE_URL (o el enlace Hyperdrive) en Cloudflare (ver docs/DESPLIEGUE.md)');
  const created = new PrismaClient({ adapter: new PrismaPg({ connectionString, max: 5 }) });
  perRequest.set(context, created);
  try {
    const { after } = await import('next/server');
    after(() => created.$disconnect());
  } catch {
    // Fuera de una petición de Next (p. ej. tarea programada directa): el runtime cierra los sockets al terminar.
  }
  return created;
}

/** Se niega a operar si el rol de conexión puede saltarse RLS (p. ej. el propietario de Neon). */
async function assertRlsEnforced(db: PrismaClient): Promise<void> {
  if (globalForPrisma.rlsOk) return;
  const rows = await db.$queryRaw<{ bypass: boolean }[]>`SELECT (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname = current_user`;
  if (rows[0]?.bypass) throw new Error('DATABASE_URL usa un rol que omite RLS. Usa el rol "saas_app" (ver docs/DESPLIEGUE.md).');
  globalForPrisma.rlsOk = true;
}

interface TxOptions { timeout?: number; readOnly?: boolean }

async function run<T>(setting: 'app.tenant_id' | 'app.platform', value: string, fn: (tx: Tx) => Promise<T>, opts: TxOptions = {}) {
  const db = await client();
  await assertRlsEnforced(db);
  return db.$transaction(
    async (tx) => {
      if (opts.readOnly) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$executeRaw`SELECT set_config(${setting}, ${value}, true)`;
      return fn(tx);
    },
    { timeout: opts.timeout ?? 20_000, maxWait: 10_000 },
  );
}

/** Transacción aislada a un negocio. El tenantId debe venir SIEMPRE de la sesión del servidor. */
export function withTenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>, opts?: TxOptions) {
  if (!tenantId) throw new Error('tenantId requerido');
  return run('app.tenant_id', tenantId, fn, opts);
}

/** Contexto de plataforma: solo autenticación y SuperAdmin. No da acceso a tablas de negocio. */
export function withPlatform<T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions) {
  return run('app.platform', 'on', fn, opts);
}

/**
 * Ejecuta un paso accesorio (p. ej. guardar o leer la dirección de un cliente) sin poner en riesgo la transacción:
 * si falla —por ejemplo porque aún no se aplicó su migración— se deshace solo ese paso y se devuelve `fallback`.
 */
export async function optional<T>(tx: Tx, step: () => Promise<T>, fallback: T): Promise<T> {
  await tx.$executeRawUnsafe('SAVEPOINT optional_step');
  try {
    const result = await step();
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT optional_step');
    return result;
  } catch (e) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT optional_step');
    console.error('Paso opcional omitido:', e instanceof Error ? e.message.split('\n')[0] : e);
    return fallback;
  }
}

/** Bloqueo asesor hasta el fin de la transacción, para serializar operaciones concurrentes. */
export async function lock(tx: Tx, key: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

export async function disconnect() {
  await globalForPrisma.prisma?.$disconnect();
  globalForPrisma.prisma = undefined;
  globalForPrisma.rlsOk = false;
}
