// Bloquea publicar un Worker que lleve variables de .env incrustadas. Lo ejecuta wrangler antes de `deploy` y
// `versions upload` (wrangler.jsonc → build.command), así que cubre también `npm run deploy` y opennextjs-cloudflare.
//
// Por qué: al compilar, OpenNext copia TODO lo que haya en .env, .env.local, etc. a .open-next/cloudflare/next-env.mjs y eso
// viaja dentro del Worker (incluida DIRECT_URL, que omite RLS). En Cloudflare (Workers Builds) no hay archivos .env, así
// que pasa. En local (`wrangler dev`, `npm run preview`) no se publica nada y no se bloquea.
// Límite: `--remote` (dev o preview) sí sube el código a Cloudflare y aquí llega como `dev`, así que no se detiene. No usarlo.
// Solo muestra NOMBRES de variables, nunca valores.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const command = process.env.WRANGLER_COMMAND;
if (command === 'dev' || command === 'types') process.exit(0);

const fail = (message) => {
  console.error(`\n✘ Publicación bloqueada: ${message}\n`);
  process.exit(1);
};

const file = resolve(process.argv[2] ?? '.open-next/cloudflare/next-env.mjs');
if (!existsSync(file)) fail('no hay una compilación que revisar. Ejecuta antes `npm run build`.');

const modes = await import(pathToFileURL(file).href);
const embedded = [...new Set(Object.values(modes).flatMap((vars) => Object.entries(vars ?? {}).filter(([, v]) => String(v ?? '') !== '').map(([k]) => k)))];
if (embedded.length) {
  fail(`la compilación lleva ${embedded.length} variable(s) de archivos .env dentro del Worker: ${embedded.join(', ')}.
  Publica con git push a main (Cloudflare compila sin archivos .env). Ver docs/DESPLIEGUE.md → «Cloudflare Workers».`);
}
