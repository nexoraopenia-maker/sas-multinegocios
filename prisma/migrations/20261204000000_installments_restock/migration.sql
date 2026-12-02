-- Modo de mora en ventas al crédito: WARN (avisa) o BLOCK (solo con autorización).
ALTER TABLE "TenantSettings" ADD COLUMN "creditOverdueMode" TEXT NOT NULL DEFAULT 'WARN';

-- Cuotas con estado propio para asignar abonos (FIFO por vencimiento).
CREATE TABLE "ReceivableInstallment" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "receivableId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "dueDate" DATE,
    "amount" DECIMAL(12,2) NOT NULL,
    "paid" DECIMAL(12,2) NOT NULL DEFAULT 0,
    CONSTRAINT "ReceivableInstallment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ReceivableInstallment_tenantId_receivableId_number_key" ON "ReceivableInstallment"("tenantId", "receivableId", "number");
CREATE INDEX "ReceivableInstallment_tenantId_receivableId_idx" ON "ReceivableInstallment"("tenantId", "receivableId");
ALTER TABLE "ReceivableInstallment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ReceivableInstallment" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ReceivableInstallment" USING ("tenantId" = app_tenant()) WITH CHECK ("tenantId" = app_tenant());
GRANT SELECT, INSERT, UPDATE ON "ReceivableInstallment" TO saas_app;

-- Cuentas existentes: se reparten en sus cuotas (la última absorbe el redondeo) y lo ya abonado se asigna en orden.
INSERT INTO "ReceivableInstallment" ("id", "tenantId", "receivableId", "number", "dueDate", "amount", "paid")
SELECT gen_random_uuid()::text, r."tenantId", r."id", g.n,
       CASE WHEN r."dueDate" IS NULL THEN NULL ELSE r."dueDate" + ((g.n - 1) * 30) END,
       a.amount,
       LEAST(a.amount, GREATEST(0, (r."principal" - r."balance") - a.base * (g.n - 1)))
FROM "Receivable" r
CROSS JOIN LATERAL generate_series(1, r."installments") AS g(n)
CROSS JOIN LATERAL (
  SELECT ROUND(r."principal" / r."installments", 2) AS base,
         CASE WHEN g.n = r."installments" THEN r."principal" - ROUND(r."principal" / r."installments", 2) * (r."installments" - 1)
              ELSE ROUND(r."principal" / r."installments", 2) END AS amount
) a;

-- Reposición a góndola dentro de una sucursal.
CREATE TABLE "RestockLog" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "restockId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "quantity" DECIMAL(12,3) NOT NULL,
    "userId" TEXT NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RestockLog_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "RestockLog_tenantId_branchId_createdAt_idx" ON "RestockLog"("tenantId", "branchId", "createdAt");
CREATE INDEX "RestockLog_tenantId_restockId_idx" ON "RestockLog"("tenantId", "restockId");
ALTER TABLE "RestockLog" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RestockLog" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "RestockLog" USING ("tenantId" = app_tenant()) WITH CHECK ("tenantId" = app_tenant());
GRANT SELECT, INSERT ON "RestockLog" TO saas_app;

-- Para revertir: DROP TABLE "RestockLog"; DROP TABLE "ReceivableInstallment"; ALTER TABLE "TenantSettings" DROP COLUMN "creditOverdueMode";
