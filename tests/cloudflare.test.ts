import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clientIp } from '@/server/api/http';
import { resetLookupState, testLookup } from '@/server/domain/ruc';

/** Compatibilidad con Cloudflare Workers: lo que solo fallaría ya desplegado. */

const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? (e.name === 'generated' ? [] : sources(join(dir, e.name))) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []));

describe('compatibilidad con Cloudflare Workers', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); resetLookupState(); });

  it("ningún fetch usa redirect: 'error' (Workers lanza TypeError)", () => {
    const bad = sources('src').filter((f) => /redirect:\s*'error'/.test(readFileSync(f, 'utf8').replace(/\/\/.*$/gm, '')));
    expect(bad).toEqual([]);
  });

  it('la consulta RUC no sigue redirecciones: el token no llega a otro servidor', async () => {
    const hits: string[] = [];
    const server = http.createServer((req, res) => {
      hits.push(req.url!);
      res.writeHead(302, { Location: '/otro' }).end();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      vi.stubEnv('RUC_LOOKUP_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}/ruc/{ruc}`);
      vi.stubEnv('RUC_LOOKUP_TOKEN', 'token-de-juguete');
      const result = JSON.stringify(await testLookup('RUC', '20131312955'));
      expect(hits).toEqual(['/ruc/20131312955']);
      expect(result).toContain('UNAVAILABLE');
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it('en Workers el límite de intentos usa cf-connecting-ip; fuera de Workers no se cree esa cabecera', () => {
    const headers = new Headers({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1, 203.0.113.7' });
    expect(clientIp(headers)).toBe('198.51.100.1');
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    expect(clientIp(headers)).toBe('203.0.113.7');
    expect(clientIp(new Headers())).toBe('local');
  });

  it('bloquea publicar un Worker con variables incrustadas y nunca muestra sus valores', () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-env-'));
    const check = (production: object | null, command?: string) => {
      const file = join(dir, `${Math.random().toString(36).slice(2)}.mjs`);
      if (production) writeFileSync(file, `export const production = ${JSON.stringify(production)};\nexport const development = {};\n`);
      const env = { ...process.env, WRANGLER_COMMAND: command };
      if (!command) delete env.WRANGLER_COMMAND;
      const r = spawnSync(process.execPath, ['scripts/check-worker-env.mjs', file], { env, encoding: 'utf8' });
      return { status: r.status, out: r.stdout + r.stderr };
    };
    try {
      const secret = { DIRECT_URL: 'valor-de-juguete-que-no-debe-verse', AI_MODEL: '' };
      for (const command of ['deploy', 'versions upload', undefined]) {
        const r = check(secret, command);
        expect(r.status, String(command)).toBe(1);
        expect(r.out).toContain('DIRECT_URL');
        expect(r.out).not.toContain('valor-de-juguete');
      }
      expect(check(secret, 'dev').status).toBe(0);
      expect(check({}, 'deploy').status).toBe(0);
      expect(check({ AI_MODEL: '' }, 'deploy').status).toBe(0);
      expect(check(null, 'deploy').status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('copia las pantallas estáticas de la app (nunca el SuperAdmin) y falla si una dejó de ser estática', () => {
    const dir = mkdtempSync(join(tmpdir(), 'static-pages-'));
    const put = (path: string, text = 'x') => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
    const run = () => spawnSync(process.execPath, ['scripts/static-pages.mjs', dir], { encoding: 'utf8' });
    try {
      put('src/app/app/page.tsx'); put('src/app/app/pos/page.tsx'); put('src/app/super/page.tsx');
      put('.next/server/app/app.html', 'inicio'); put('.next/server/app/app/pos.html', 'vender'); put('.next/server/app/login.html');
      put('.next/server/app/manifest.webmanifest.body', '{}'); put('.next/server/app/super.html'); put('.open-next/assets/sw.js');
      expect(run().status).toBe(0);
      const assets = join(dir, '.open-next/assets');
      expect(readFileSync(join(assets, 'app.html'), 'utf8')).toBe('inicio');
      expect(readFileSync(join(assets, 'app/pos.html'), 'utf8')).toBe('vender');
      expect(existsSync(join(assets, 'login.html'))).toBe(true);
      expect(existsSync(join(assets, 'manifest.webmanifest'))).toBe(true);
      expect(existsSync(join(assets, 'super.html'))).toBe(false);
      put('src/app/app/caja/page.tsx');
      const r = run();
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('app/caja.html');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
