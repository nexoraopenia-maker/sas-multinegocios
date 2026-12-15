-- Dirección del cliente (p. ej. domicilio fiscal de la empresa a la que se factura). Tabla aparte: si falta
-- (despliegue antes que la migración), la aplicación sigue vendiendo y solo omite la dirección.
CREATE TABLE "CustomerAddress" (
    "tenantId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    CONSTRAINT "CustomerAddress_pkey" PRIMARY KEY ("tenantId", "customerId")
);
ALTER TABLE "CustomerAddress" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CustomerAddress" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "CustomerAddress" USING ("tenantId" = app_tenant()) WITH CHECK ("tenantId" = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON "CustomerAddress" TO saas_app;

-- Para revertir: DROP TABLE "CustomerAddress";
