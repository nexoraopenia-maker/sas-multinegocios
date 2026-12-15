-- Días de aviso de vencimiento propios de un producto. Sin fila = se usa el valor del negocio (TenantSettings.expiryDaysAhead).
-- Tabla aparte: si falta (despliegue antes que la migración), la aplicación sigue vendiendo y sincronizando con el valor del negocio.
CREATE TABLE "ProductExpiryAlert" (
    "tenantId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "days" INTEGER NOT NULL,
    CONSTRAINT "ProductExpiryAlert_pkey" PRIMARY KEY ("tenantId", "productId"),
    CONSTRAINT "ProductExpiryAlert_days_check" CHECK ("days" BETWEEN 1 AND 365)
);
ALTER TABLE "ProductExpiryAlert" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ProductExpiryAlert" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ProductExpiryAlert" USING ("tenantId" = app_tenant()) WITH CHECK ("tenantId" = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON "ProductExpiryAlert" TO saas_app;

-- Para revertir: DROP TABLE "ProductExpiryAlert";
