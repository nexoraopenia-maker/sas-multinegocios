import { dbHost, isLocalDb } from '@/shared/db-target';

/** Aviso al arrancar en una computadora con la base de otro entorno: lo que se pruebe allí queda escrito de verdad. */
export function register() {
  const url = process.env.DATABASE_URL;
  const hosted = process.env.VERCEL || (typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers');
  if (process.env.NEXT_RUNTIME !== 'nodejs' || hosted || !url || isLocalDb(url)) return;
  console.warn(`\n⚠️  ATENCIÓN: esta aplicación está usando una base REMOTA (${dbHost(url)}).\n   Lo que vendas, borres o pruebes aquí se escribe en ella. Para pruebas usa una base local (docs/DESPLIEGUE.md).\n`);
}
