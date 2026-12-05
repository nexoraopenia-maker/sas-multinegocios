-- Datos del emisor para el XML UBL.
ALTER TABLE "SunatConfig"
  ADD COLUMN "legalName" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "address" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "ubigeo" TEXT NOT NULL DEFAULT '';

-- Envío directo a SUNAT: XML firmado, constancia (CDR) y entorno.
ALTER TABLE "ElectronicDocument"
  ADD COLUMN "environment" TEXT,
  ADD COLUMN "xml" TEXT,
  ADD COLUMN "xmlName" TEXT,
  ADD COLUMN "xmlLocked" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "cdr" TEXT;

-- Las columnas heredan los permisos y la política RLS de sus tablas.
-- Para revertir (se pierden XML y constancias, que el emisor debe conservar):
-- ALTER TABLE "ElectronicDocument" DROP COLUMN "environment", DROP COLUMN "xml", DROP COLUMN "xmlName", DROP COLUMN "xmlLocked", DROP COLUMN "cdr";
-- ALTER TABLE "SunatConfig" DROP COLUMN "legalName", DROP COLUMN "address", DROP COLUMN "ubigeo";
