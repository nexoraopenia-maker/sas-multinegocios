/**
 * Guardarraíl para no escribir por accidente en una base remota (la de producción) desde la computadora.
 * Regla: cualquier base que no sea local exige repetir su servidor en `CONFIRM_REMOTE_DB`, escrito en la terminal para
 * ese comando. Sin dependencias: lo usan los scripts, la configuración de Prisma, las pruebas y el arranque local.
 */

/** Servidor al que se conectaría de verdad: `?host=` tiene prioridad sobre el de la URL. '' = no se pudo leer. */
export function dbHost(url: string): string {
  try {
    const u = new URL(url);
    return (u.searchParams.get('host') || u.hostname || 'localhost').toLowerCase();
  } catch {
    return '';
  }
}

export function isLocalDb(url: string): boolean {
  const host = dbHost(url);
  // Una ruta es un socket de esta computadora.
  return ['localhost', '::1', '[::1]'].includes(host) || /^127(\.\d{1,3}){3}$/.test(host) || host.startsWith('/') || host.startsWith('%2f');
}

/**
 * Lanza si `url` es remota y no se confirmó su servidor. `confirmed` debe leerse de la terminal ANTES de cargar los
 * archivos .env: si no, una confirmación guardada en .env.local desactivaría la protección para siempre.
 */
export function assertSafeDbTarget(url: string | undefined, action: string, confirmed: string | undefined): void {
  if (!url || isLocalDb(url)) return;
  const host = dbHost(url);
  if (host && confirmed?.trim().toLowerCase() === host) return;
  // Solo el servidor: el mensaje nunca incluye usuario ni contraseña.
  throw new Error(
    `Bloqueado: «${action}» actuaría sobre una base que no es local (${host || 'URL no reconocida'}).\n` +
    (host ? `Si es lo que quieres, repite el comando con la confirmación delante:\n  CONFIRM_REMOTE_DB=${host} <comando>\n` : '') +
    'Si no, apunta la variable a una base local (ver docs/DESPLIEGUE.md, «Entornos y seguridad»).',
  );
}

/** Subcomandos de la CLI de Prisma que modifican la base. `generate`, `status` o `diff` no se tocan. */
export function prismaWriteCommand(argv: string[]): string | null {
  const words = argv.slice(2).filter((a) => !a.startsWith('-'));
  const writes: Record<string, string[]> = { migrate: ['dev', 'reset', 'deploy', 'resolve'], db: ['push', 'execute', 'seed'] };
  const at = words.findIndex((w, i) => writes[w]?.includes(words[i + 1]));
  return at < 0 ? null : `prisma ${words[at]} ${words[at + 1]}`;
}
