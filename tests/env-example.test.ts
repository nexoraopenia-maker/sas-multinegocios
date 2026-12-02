import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** .env.example se versiona: solo puede traer plantillas, nunca valores reales. */
describe('.env.example', () => {
  const lines = readFileSync('.env.example', 'utf8').split('\n').filter((l) => /^[A-Z_]+=/.test(l));
  const value = (l: string) => l.slice(l.indexOf('=') + 1).replace(/^"|"$/g, '');

  it('no contiene claves de API ni tokens', () => {
    expect(lines.join('\n')).not.toMatch(/sk-[A-Za-z0-9_-]{16,}|sk-ant-|eyJ[A-Za-z0-9_-]{20,}/);
  });
  it('deja vacías las variables secretas', () => {
    for (const l of lines.filter((x) => /(API_KEY|PASSWORD|SECRET|TOKEN|ENCRYPTION_KEY)=/.test(x))) {
      expect(value(l), l.split('=')[0]).toBe('');
    }
  });
  it('usa contraseñas de ejemplo en las cadenas de conexión', () => {
    for (const l of lines.filter((x) => /^(DATABASE_URL|DIRECT_URL)=/.test(x))) expect(value(l)).toMatch(/CONTRASENA|xxxx/);
  });
});
