// Compilación de la aplicación Next.js: cliente de Prisma, `next build` y service worker.
//   node scripts/build-next.mjs                → Node (npm start) y cualquier hosting con Node.
//   node scripts/build-next.mjs --cloudflare   → la usa `opennextjs-cloudflare build` (ver open-next.config.ts).
// Sin shell ni variables de entorno en el comando, para que funcione igual en macOS, Linux y Windows.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cloudflare = process.argv.includes('--cloudflare');
// CLOUDFLARE_BUILD=1 hace que next.config.ts use el cliente de Prisma para Workers (runtime "workerd").
const env = { ...process.env, ...(cloudflare ? { CLOUDFLARE_BUILD: '1' } : {}) };

const steps = [
  ['prisma', ['node_modules/prisma/build/index.js', 'generate']],
  ['next build', ['node_modules/next/dist/bin/next', 'build']],
  ['service worker', ['scripts/build-sw.mjs']],
];
for (const [label, args] of steps) {
  const result = spawnSync(process.execPath, args, { cwd: root, env, stdio: 'inherit' });
  if (result.status !== 0) {
    console.error(`\nFalló el paso «${label}» (código ${result.status ?? result.signal}).`);
    process.exit(result.status ?? 1);
  }
}
