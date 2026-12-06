-- Correo de contacto fiscal del emisor. Aditiva: las configuraciones existentes quedan intactas (correo vacío).
ALTER TABLE "SunatConfig" ADD COLUMN "contactEmail" TEXT NOT NULL DEFAULT '';

-- Para revertir: ALTER TABLE "SunatConfig" DROP COLUMN "contactEmail";
