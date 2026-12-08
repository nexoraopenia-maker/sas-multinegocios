# Guía de despliegue (Neon + Vercel)

## 1. Base de datos en Neon

1. Crea un proyecto en Neon (elige una región cercana a la de tus funciones en Vercel).
2. Del panel **Connect** copia dos cadenas de conexión del usuario propietario:
   - la **directa** (sin `-pooler`) → `DIRECT_URL`;
   - la **agrupada** (con `-pooler`) → base para `DATABASE_URL`.
3. En `DATABASE_URL` cambia el usuario a `saas_app` y pon una contraseña nueva y larga (inventada por ti; codifica en URL los caracteres especiales).

> La aplicación **debe** conectarse como `saas_app`. El propietario de Neon puede saltarse Row Level Security; si se usa en `DATABASE_URL`, la aplicación se niega a funcionar.

## 2. Inicializar la base (desde tu computadora)

```bash
npm install
cp .env.example .env.local     # DATABASE_URL, DIRECT_URL, SUPERADMIN_EMAIL, SUPERADMIN_PASSWORD
npm run db:migrate
npm run db:role
npm run superadmin:create
```

Borra `SUPERADMIN_PASSWORD` de `.env.local` al terminar. Crea el rol `saas_app` con estos comandos, no desde la consola de Neon: los roles creados en la consola pueden omitir RLS.

## 3. Vercel

1. Sube el proyecto a un repositorio privado e impórtalo en Vercel (framework: Next.js). Comando de build: `npm run build` (ya genera Prisma y el service worker).
2. Variables de entorno (entorno **Production**; usa otra base o rama de Neon para **Preview**):

| Variable | Obligatoria | Uso |
|---|---|---|
| `DATABASE_URL` | Sí | Conexión de la app (rol `saas_app`, con pooler) |
| `ANTHROPIC_API_KEY` | Solo asistente de stock | Clave de la API de Claude |
| `OPENAI_API_KEY` | Solo escaneo de comprobantes | Clave de la API de OpenAI |
| `AI_MODEL` | No | Si es de Claude: asistente de stock (por defecto `claude-haiku-5-5`). Si es de OpenAI: escaneo |
| `OPENAI_MODEL` | Ver nota | Modelo de OpenAI para el escaneo; necesario si `AI_MODEL` es de Claude |

Para el escaneo, además: activa *Agente de IA* en la cuenta y agrega en SuperAdmin → *Modelos de IA* el precio del modelo de OpenAI, escrito exactamente igual que en la variable. El modelo debe aceptar imágenes, PDF y salida estructurada.
| `DATA_ENCRYPTION_KEY` | Solo SUNAT | `openssl rand -base64 32`. Si se pierde, hay que volver a cargar certificados |

`DIRECT_URL` no hace falta en Vercel: las migraciones se ejecutan aparte.

3. Despliega y entra a `/login`. Cambia la contraseña del SuperAdmin y crea la primera cuenta.

## 4. Actualizaciones

> Esta versión añade las migraciones `20261128000000_purchase_scan`, `20261201000000_sunat_certificate_expiry` `20261202000000_food_importer` (roles, precio por mayor y cuentas por cobrar) y `20261203000000_credit_limit_wholesale_history` (cupo de crédito, cuotas e historial del precio por mayor) y `20261204000000_installments_restock` (cuotas con estado, modo de mora y registro de reposición) `20261205000000_fiscal_pipeline_imports` (numeración y estados de comprobantes electrónicos, series y órdenes de importación) `20261206000000_sunat_direct_signing` (datos del emisor, XML firmado y constancia CDR) `20261207000000_sunat_contact_email` (correo fiscal del emisor) y `20261208000000_support_mode` (modo soporte del SuperAdmin). Aplícalas **antes** de desplegar el código.

1. Aplica primero las migraciones nuevas: `npm run db:migrate` (con `DIRECT_URL` de producción).
2. Despliega. Los dispositivos descargan la versión nueva al recargar con conexión.

Nunca edites una migración ya aplicada: crea otra. Si una migración futura modifica **datos** de tablas de negocio y tu propietario no omite RLS, deberá fijar `app.tenant_id` o desactivar RLS temporalmente dentro de la propia migración. Las tablas de negocio nuevas necesitan su política RLS y sus `GRANT` (ver la migración `*_rls`).

## 5. Render

**No se necesita.** La sincronización la inicia cada dispositivo y no hay tareas programadas ni procesos persistentes. Se reevaluará al implementar el envío a SUNAT (cola con reintentos).

## 6. Respaldos

- **Base completa:** configura la restauración a un punto en el tiempo (PITR) de Neon según tu plan. Es el respaldo para recuperación ante desastres.
- **Por cuenta:** SuperAdmin → cuenta → *Generar respaldo* (JSON comprimido, sin contraseñas ni secretos SUNAT; se genera solo antes de eliminar). Es una copia de exportación: **no hay importador automático**.

## 7. Verificación después de desplegar

- [ ] Instalar la PWA en un celular y en la computadora de caja.
- [ ] Abrir la app, activar el modo avión, recargar, hacer una venta y comprobar que se sincroniza al reconectar.
- [ ] Escanear con la cámara (requiere HTTPS) en Android e iPhone.
- [ ] Imprimir un ticket en la impresora térmica y una hoja de etiquetas; ajustar márgenes en el diálogo de impresión.
- [ ] Si activas el escaneo: probar con una foto y un PDF reales, comparar el borrador con el comprobante y revisar el consumo.
- [ ] Si activas el agente: hacer una consulta real y revisar el consumo en SuperAdmin. Confirmar los precios en *Modelos de IA*.

## 8. Pruebas automáticas

Define `TEST_DATABASE_URL` y `TEST_DIRECT_URL` apuntando a una base cuyo nombre contenga `test` (**se borra en cada ejecución**) y ejecuta `npm test`.


## Envío de comprobantes electrónicos
Por defecto (`SUNAT_MODE=off`) nada se envía: las boletas y facturas quedan en cola. El certificado `.pfx`, su contraseña y la clave SOL de cada negocio se cargan en **Configuración → SUNAT** (no van en variables de entorno); se guardan cifrados con `DATA_ENCRYPTION_KEY`, que no debe cambiarse ni perderse.

**Envío directo a SUNAT:**
1. En Vercel define `SUNAT_MODE=sunat`.
2. El negocio configura RUC, razón social, usuario SOL secundario y certificado, con entorno **Beta** y series de prueba. En Beta SUNAT usa el usuario `MODDATOS` y la clave `MODDATOS`.
3. Emite una boleta y una factura de prueba y envíalas desde *Comprobantes SUNAT*. Revisa el CDR y las observaciones. Si SUNAT rechaza la firma, prueba `SUNAT_SIGNATURE_ALGORITHM=sha256`.
4. Para Producción: registra el certificado en SOL, crea el usuario SOL secundario con el perfil de envío, cambia a series definitivas y entorno Producción, y define `SUNAT_ALLOW_PRODUCTION=true`.

**Por un PSE/OSE:** `SUNAT_MODE=http`, `SUNAT_HTTP_URL` (HTTPS) y `SUNAT_HTTP_TOKEN`; adapta el contrato descrito en `DECISIONES.md`. `SUNAT_MODE=simulation` sirve solo para pruebas y no tiene valor tributario (en producción exige `SUNAT_ALLOW_SIMULATION=true`). El despacho es manual (`/app/comprobantes`).

## Variables de entorno en Vercel (facturación electrónica)
| Variable | Valor | Nota |
|---|---|---|
| `DATABASE_URL` | cadena del rol `saas_app` | ya existente |
| `DATA_ENCRYPTION_KEY` | 32 bytes en base64 | **obligatoria** para guardar certificado y clave SOL; no cambiarla ni perderla |
| `SUNAT_MODE` | `off` (por defecto), `sunat`, `http` o `simulation` | `sunat` para enviar con el certificado del negocio |
| `SUNAT_ALLOW_PRODUCTION` | `true` solo cuando vayas a emitir en serio | sin ella, Producción queda bloqueado aunque el negocio lo elija |
| `SUNAT_SIGNATURE_ALGORITHM` | `sha1` (por defecto) o `sha256` | cámbialo solo si Beta rechaza la firma |
| `SUNAT_HTTP_URL`, `SUNAT_HTTP_TOKEN` | solo con `SUNAT_MODE=http` | PSE/OSE |
| `SUNAT_ALLOW_SIMULATION` | vacía | la simulación no tiene valor tributario |
No definas `SUNAT_SOAP_URL` ni `SUNAT_CONSULT_URL` en Vercel: existen solo para pruebas locales y se rechazan en producción.
