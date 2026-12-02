-- Roles operativos: caja, almacén y reponedor.
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'CASHIER';
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'WAREHOUSE';
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'RESTOCKER';

-- Precio por mayor / caja (opcional; solo se usa con el módulo `wholesale`).
ALTER TABLE "Variant" ADD COLUMN "wholesalePrice" DECIMAL(12,2);
ALTER TABLE "Variant" ADD COLUMN "wholesaleMinQty" DECIMAL(12,3);

-- Abonos a cuentas por cobrar.
ALTER TABLE "Payment" ADD COLUMN "collection" BOOLEAN NOT NULL DEFAULT false;

-- Cuentas por cobrar (ventas al crédito).
CREATE TABLE "Receivable" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "total" DECIMAL(12,2) NOT NULL,
    "balance" DECIMAL(12,2) NOT NULL,
    "dueDate" DATE,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Receivable_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Receivable_tenantId_id_key" ON "Receivable"("tenantId", "id");
CREATE UNIQUE INDEX "Receivable_tenantId_saleId_key" ON "Receivable"("tenantId", "saleId");
CREATE INDEX "Receivable_tenantId_status_dueDate_idx" ON "Receivable"("tenantId", "status", "dueDate");
CREATE INDEX "Receivable_tenantId_customerId_idx" ON "Receivable"("tenantId", "customerId");

ALTER TABLE "Receivable" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Receivable" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Receivable" USING ("tenantId" = app_tenant()) WITH CHECK ("tenantId" = app_tenant());
GRANT SELECT, INSERT, UPDATE ON "Receivable" TO saas_app;

-- Para revertir: DROP TABLE "Receivable"; ALTER TABLE "Payment" DROP COLUMN "collection";
-- ALTER TABLE "Variant" DROP COLUMN "wholesalePrice", DROP COLUMN "wholesaleMinQty"; (los valores de enum no se quitan)
