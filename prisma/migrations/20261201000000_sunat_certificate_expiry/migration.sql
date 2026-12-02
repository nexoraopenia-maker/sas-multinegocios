-- Último día de vigencia del certificado digital. Sin esta fecha el negocio no puede emitir boletas ni facturas.
ALTER TABLE "SunatConfig" ADD COLUMN "certificateExpiresAt" DATE;

-- Para revertir: ALTER TABLE "SunatConfig" DROP COLUMN "certificateExpiresAt";
