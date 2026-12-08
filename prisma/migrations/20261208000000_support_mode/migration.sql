-- Modo soporte del SuperAdmin: marca en la propia sesión el negocio asistido y su caducidad.
-- Aditiva: las sesiones existentes quedan sin soporte. Session ya admite UPDATE para saas_app.
ALTER TABLE "Session"
  ADD COLUMN "supportTenantId" TEXT,
  ADD COLUMN "supportStartedAt" TIMESTAMP(3),
  ADD COLUMN "supportExpiresAt" TIMESTAMP(3);

-- Para revertir: ALTER TABLE "Session" DROP COLUMN "supportTenantId", DROP COLUMN "supportStartedAt", DROP COLUMN "supportExpiresAt";
