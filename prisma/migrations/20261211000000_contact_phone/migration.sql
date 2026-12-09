-- Teléfono que se imprime en la boleta: del negocio (branchId vacío) o propio de una sucursal.
-- Tabla aparte: si falta (despliegue antes que la migración), la aplicación sigue funcionando sin teléfono.
CREATE TABLE "ContactPhone" (
    "tenantId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL DEFAULT '',
    "phone" TEXT NOT NULL,
    CONSTRAINT "ContactPhone_pkey" PRIMARY KEY ("tenantId", "branchId")
);
ALTER TABLE "ContactPhone" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContactPhone" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ContactPhone" USING ("tenantId" = app_tenant()) WITH CHECK ("tenantId" = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON "ContactPhone" TO saas_app;

-- Para revertir: DROP TABLE "ContactPhone";
