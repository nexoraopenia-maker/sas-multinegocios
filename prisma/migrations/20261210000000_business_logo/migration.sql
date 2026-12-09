-- Logo del negocio para el comprobante impreso. Tabla aparte: si falta (despliegue antes que la migración),
-- la aplicación sigue funcionando sin logo.
CREATE TABLE "BusinessLogo" (
    "tenantId" TEXT NOT NULL,
    "data" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BusinessLogo_pkey" PRIMARY KEY ("tenantId")
);
ALTER TABLE "BusinessLogo" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "BusinessLogo" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "BusinessLogo" USING ("tenantId" = app_tenant()) WITH CHECK ("tenantId" = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON "BusinessLogo" TO saas_app;

-- Para revertir: DROP TABLE "BusinessLogo";
