-- Tarea programada, notas de crédito, resumen diario y comunicación de baja.
ALTER TABLE "SunatConfig"
  ADD COLUMN "facturaCreditSeries" TEXT NOT NULL DEFAULT 'FC01',
  ADD COLUMN "boletaCreditSeries" TEXT NOT NULL DEFAULT 'BC01',
  ADD COLUMN "autoSend" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "cronLockUntil" TIMESTAMP(3),
  ADD COLUMN "lastCronAt" TIMESTAMP(3),
  ADD COLUMN "lastCronResult" TEXT NOT NULL DEFAULT '';

ALTER TABLE "ElectronicDocument"
  ADD COLUMN "originKey" TEXT,
  ADD COLUMN "refDocumentId" TEXT,
  ADD COLUMN "reasonCode" TEXT,
  ADD COLUMN "reasonText" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "lines" JSONB,
  ADD COLUMN "annulment" TEXT NOT NULL DEFAULT 'NONE',
  ADD COLUMN "annulmentKind" TEXT,
  ADD COLUMN "annulmentReason" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "annulmentAt" TIMESTAMP(3),
  ADD COLUMN "batchId" TEXT,
  ADD COLUMN "solo" BOOLEAN NOT NULL DEFAULT false;
-- Los comprobantes existentes son el de su venta.
UPDATE "ElectronicDocument" SET "originKey" = 'sale:' || "saleId";
-- Una venta puede tener su comprobante y sus notas de crédito: la unicidad pasa a ser por origen.
DROP INDEX "ElectronicDocument_tenantId_saleId_key";
CREATE UNIQUE INDEX "ElectronicDocument_tenantId_originKey_key" ON "ElectronicDocument"("tenantId", "originKey");
CREATE INDEX "ElectronicDocument_tenantId_saleId_idx" ON "ElectronicDocument"("tenantId", "saleId");
CREATE INDEX "ElectronicDocument_tenantId_annulment_idx" ON "ElectronicDocument"("tenantId", "annulment");

CREATE TABLE "ElectronicBatch" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "referenceDate" DATE NOT NULL,
    "issueDate" DATE NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "ticket" TEXT,
    "detail" TEXT NOT NULL DEFAULT '',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastAttemptAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3),
    "cdrCode" TEXT,
    "cdrMessage" TEXT,
    "observations" JSONB NOT NULL DEFAULT '[]',
    "environment" TEXT NOT NULL,
    "providerMode" TEXT NOT NULL,
    "simulated" BOOLEAN NOT NULL DEFAULT false,
    "xml" TEXT NOT NULL,
    "hash" TEXT NOT NULL DEFAULT '',
    "cdr" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ElectronicBatch_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ElectronicBatch_tenantId_id_key" ON "ElectronicBatch"("tenantId", "id");
CREATE UNIQUE INDEX "ElectronicBatch_tenantId_name_key" ON "ElectronicBatch"("tenantId", "name");
CREATE INDEX "ElectronicBatch_tenantId_status_idx" ON "ElectronicBatch"("tenantId", "status");

CREATE TABLE "ElectronicBatchLine" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "line" INTEGER NOT NULL,
    CONSTRAINT "ElectronicBatchLine_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ElectronicBatchLine_tenantId_batchId_documentId_key" ON "ElectronicBatchLine"("tenantId", "batchId", "documentId");
CREATE INDEX "ElectronicBatchLine_tenantId_documentId_idx" ON "ElectronicBatchLine"("tenantId", "documentId");

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ElectronicBatch', 'ElectronicBatchLine'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING ("tenantId" = app_tenant()) WITH CHECK ("tenantId" = app_tenant())', t);
  END LOOP;
END $$;
-- Sin DELETE: el historial de envíos no se borra.
GRANT SELECT, INSERT, UPDATE ON "ElectronicBatch" TO saas_app;
GRANT SELECT, INSERT ON "ElectronicBatchLine" TO saas_app;

-- Para revertir (solo si no hay notas de crédito): DROP TABLE "ElectronicBatchLine"; DROP TABLE "ElectronicBatch";
-- quitar las columnas nuevas y volver a crear el índice único ("tenantId", "saleId").
