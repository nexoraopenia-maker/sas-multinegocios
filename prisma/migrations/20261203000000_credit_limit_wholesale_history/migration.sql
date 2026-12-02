-- Cupo de crédito por cliente (null = sin tope).
ALTER TABLE "Customer" ADD COLUMN "creditLimit" DECIMAL(12,2);

-- Cuotas simples: monto financiado, número de cuotas y vencimiento de la primera.
ALTER TABLE "Receivable" ADD COLUMN "principal" DECIMAL(12,2) NOT NULL DEFAULT 0;
ALTER TABLE "Receivable" ADD COLUMN "installments" INTEGER NOT NULL DEFAULT 1;
UPDATE "Receivable" SET "principal" = "total";

-- Historial del precio por mayor.
CREATE TABLE "WholesalePriceHistory" (
    "id" BIGSERIAL NOT NULL,
    "tenantId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "price" DECIMAL(12,2),
    "minQty" DECIMAL(12,3),
    "changedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WholesalePriceHistory_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "WholesalePriceHistory_tenantId_variantId_createdAt_idx" ON "WholesalePriceHistory"("tenantId", "variantId", "createdAt");
ALTER TABLE "WholesalePriceHistory" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WholesalePriceHistory" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "WholesalePriceHistory" USING ("tenantId" = app_tenant()) WITH CHECK ("tenantId" = app_tenant());
GRANT SELECT, INSERT ON "WholesalePriceHistory" TO saas_app;
GRANT USAGE, SELECT ON SEQUENCE "WholesalePriceHistory_id_seq" TO saas_app;

-- Para revertir: DROP TABLE "WholesalePriceHistory"; ALTER TABLE "Receivable" DROP COLUMN "principal", DROP COLUMN "installments";
-- ALTER TABLE "Customer" DROP COLUMN "creditLimit";
