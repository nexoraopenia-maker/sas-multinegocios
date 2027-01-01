import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';
import { assertSafeDbTarget, prismaWriteCommand } from './src/shared/db-target';

// Se lee antes de cargar los .env: la confirmación solo vale escrita en la terminal.
const confirmed = process.env.CONFIRM_REMOTE_DB;

for (const file of ['.env.local', '.env']) if (existsSync(file)) process.loadEnvFile(file);

// Migrar, reiniciar o sembrar una base que no es local exige confirmarlo. `prisma generate` (build) no se ve afectado.
const command = prismaWriteCommand(process.argv);
if (command) assertSafeDbTarget(process.env.DIRECT_URL, command, confirmed);

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // Las migraciones usan el rol propietario (DIRECT_URL). La app usa DATABASE_URL con un rol sujeto a RLS.
  datasource: { url: process.env.DIRECT_URL ?? 'postgresql://sin-configurar@localhost:5432/sin-configurar' },
});
