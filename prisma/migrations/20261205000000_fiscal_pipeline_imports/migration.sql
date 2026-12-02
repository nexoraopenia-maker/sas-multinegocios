-- Series de comprobantes electrónicos por negocio.
ALTER TABLE "SunatConfig" ADD COLUMN "boletaSeries" TEXT NOT NULL DEFAULT 'B001';
ALTER TABLE "SunatConfig" ADD COLUMN "facturaSeries" TEXT NOT NULL DEFAULT 'F001';

-- Comprobante electrónico: numeración, comprador, importes, estado de envío y constancia (CDR).
ALTER TABLE "ElectronicDocument"
  ADD COLUMN "branchId" TEXT,
  ADD COLUMN "series" TEXT,
  ADD COLUMN "number" INTEGER,
  ADD COLUMN "issueDate" DATE,
  ADD COLUMN "buyerDocType" TEXT NOT NULL DEFAULT '0',
  ADD COLUMN "buyerDocNumber" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "buyerName" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "currency" TEXT NOT NULL DEFAULT 'PEN',
  ADD COLUMN "taxable" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN "igv" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN "total" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lastAttemptAt" TIMESTAMP(3),
  ADD COLUMN "nextAttemptAt" TIMESTAMP(3),
  ADD COLUMN "cdrCode" TEXT,
  ADD COLUMN "cdrMessage" TEXT,
  ADD COLUMN "observations" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "ticket" TEXT,
  ADD COLUMN "hash" TEXT,
  ADD COLUMN "providerMode" TEXT,
  ADD COLUMN "simulated" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "acceptedAt" TIMESTAMP(3),
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
-- series y number nulos en filas anteriores: PostgreSQL permite varios NULL en un índice único.
CREATE UNIQUE INDEX "ElectronicDocument_tenantId_series_number_key" ON "ElectronicDocument"("tenantId", "series", "number");
CREATE INDEX "ElectronicDocument_tenantId_status_nextAttemptAt_idx" ON "ElectronicDocument"("tenantId", "status", "nextAttemptAt");

-- Órdenes de importación (módulo `imports`).
CREATE TABLE "ImportOrder" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "supplierName" TEXT NOT NULL,
    "supplierCountry" TEXT NOT NULL DEFAULT '',
    "supplierDoc" TEXT NOT NULL DEFAULT '',
    "dua" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ORDERED',
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "exchangeRate" DECIMAL(12,6) NOT NULL DEFAULT 1,
    "freight" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "insurance" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "duties" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "otherCosts" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "etaDate" DATE,
    "notes" TEXT NOT NULL DEFAULT '',
    "createdBy" TEXT NOT NULL,
    "receivedBy" TEXT,
    "receivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ImportOrder_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ImportOrder_tenantId_id_key" ON "ImportOrder"("tenantId", "id");
CREATE UNIQUE INDEX "ImportOrder_tenantId_reference_key" ON "ImportOrder"("tenantId", "reference");
CREATE INDEX "ImportOrder_tenantId_status_idx" ON "ImportOrder"("tenantId", "status");

CREATE TABLE "ImportOrderItem" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "quantity" DECIMAL(12,3) NOT NULL,
    "unitFob" DECIMAL(12,4) NOT NULL,
    "landedUnitCost" DECIMAL(12,4),
    CONSTRAINT "ImportOrderItem_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ImportOrderItem_tenantId_orderId_idx" ON "ImportOrderItem"("tenantId", "orderId");

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ImportOrder', 'ImportOrderItem'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING ("tenantId" = app_tenant()) WITH CHECK ("tenantId" = app_tenant())', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON "ImportOrder" TO saas_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "ImportOrderItem" TO saas_app;

-- Para revertir: DROP TABLE "ImportOrderItem"; DROP TABLE "ImportOrder";
-- ALTER TABLE "SunatConfig" DROP COLUMN "boletaSeries", DROP COLUMN "facturaSeries";
-- y quitar las columnas nuevas de "ElectronicDocument" (índices incluidos).
