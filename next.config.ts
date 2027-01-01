import type { NextConfig } from 'next';

const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=()' },
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
];

// Compilación para Cloudflare Workers (scripts/build-next.mjs --cloudflare): Workers no permite compilar WebAssembly desde
// bytes, así que se usa el cliente de Prisma generado con runtime "workerd" (prisma/schema.prisma, generador clientWorkerd).
// Mismas clases y tipos; solo cambia cómo se carga el compilador de consultas.
const cloudflare = process.env.CLOUDFLARE_BUILD === '1';
const prismaClient = { '@/generated/prisma/client': './src/generated/prisma-workerd/client' };
// `sharp` es nativo y no corre en Workers (ver cloudflare/no-sharp.ts).
const workerAliases = { ...prismaClient, sharp: './cloudflare/no-sharp.ts' };
// El cargador de WebAssembly de Turbopack hace que Next trace TODO el proyecto (≈65 000 archivos). OpenNext arma con esa
// lista los módulos .wasm del Worker, así que entrarían las herramientas de desarrollo (CLI de Prisma con PGlite,
// wrangler, miniflare…: decenas de MB que nunca se ejecutan) y el Worker superaría el límite de tamaño de Cloudflare.
// Solo debe viajar lo que la app usa en tiempo de ejecución.
const devOnly = [
  'node_modules/prisma/**', 'node_modules/@prisma/dev/**', 'node_modules/@prisma/engines/**', 'node_modules/@prisma/studio-core/**',
  'node_modules/@prisma/fetch-engine/**', 'node_modules/@prisma/get-platform/**', 'node_modules/@electric-sql/**',
  'node_modules/wrangler/**', 'node_modules/miniflare/**', 'node_modules/workerd/**', 'node_modules/@cloudflare/**', 'node_modules/@opennextjs/**',
  'node_modules/esbuild/**', 'node_modules/@esbuild/**', 'node_modules/@aws-sdk/**', 'node_modules/@aws-crypto/**', 'node_modules/@smithy/**',
  'node_modules/typescript/**', 'node_modules/vitest/**', 'node_modules/eslint/**', 'node_modules/@eslint/**', 'node_modules/tsx/**',
  'node_modules/@swc/**', 'node_modules/@ast-grep/**', 'node_modules/effect/**', '.open-next/**', '.wrangler/**', 'tests/**', 'scripts/**',
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  serverExternalPackages: ['exceljs', '@prisma/client', 'pg'],
  ...(cloudflare ? { turbopack: { resolveAlias: workerAliases }, outputFileTracingExcludes: { '*': devOnly } } : {}),
  async headers() {
    return [
      { source: '/:path*', headers: securityHeaders },
      { source: '/sw.js', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
    ];
  },
};

export default nextConfig;
