// Tras `opennextjs-cloudflare build`: copia las pantallas ya generadas como HTML fijo a los archivos estáticos del
// Worker (.open-next/assets). Cloudflare las sirve directo, sin ejecutar el Worker: no gastan CPU ni al instalar la
// app (el service worker las pide todas de golpe) ni al navegar. Las cabeceras de seguridad las pone public/_headers.
//   node scripts/static-pages.mjs [carpeta-del-proyecto]
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)));
const walk = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])) : []);

// Las mismas que precarga el service worker (scripts/build-sw.mjs): las de la app del negocio y el inicio de sesión.
// El SuperAdmin se genera en cada petición y nunca va aquí.
const appDir = join(root, 'src/app/app');
const pages = walk(appDir).filter((f) => f.endsWith(`${sep}page.tsx`)).map((f) => ['app', ...relative(appDir, f).split(sep).slice(0, -1)].join('/'));
const files = [...[...pages, 'login'].map((p) => [`${p}.html`, `${p}.html`]), ['manifest.webmanifest.body', 'manifest.webmanifest']];

const from = join(root, '.next/server/app');
const to = join(root, '.open-next/assets');
const missing = files.filter(([source]) => !existsSync(join(from, source))).map(([source]) => source);
if (!pages.length || !existsSync(to) || missing.length) {
  console.error(`✘ Pantallas estáticas: ${missing.length ? `no se generaron como HTML fijo: ${missing.join(', ')}. La app del negocio debe ser estática (sin datos en el servidor).` : 'no hay una compilación de Cloudflare que completar.'}`);
  process.exit(1);
}
for (const [source, target] of files) {
  mkdirSync(dirname(join(to, target)), { recursive: true });
  copyFileSync(join(from, source), join(to, target));
}
console.log(`Pantallas estáticas: ${files.length} archivos se sirven sin ejecutar el Worker.`);
