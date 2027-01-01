# Guía de despliegue (Neon + Vercel)

> El despliegue en producción es **Vercel** (sección 3). Cloudflare Workers está **en pausa**: su guía queda al final para retomarlo.

## 1. Base de datos en Neon

1. Crea un proyecto en Neon (elige una región cercana a la de tus funciones en Vercel).
2. Del panel **Connect** copia dos cadenas de conexión del usuario propietario:
   - la **directa** (sin `-pooler`) → `DIRECT_URL`;
   - la **agrupada** (con `-pooler`) → base para `DATABASE_URL`.
3. En `DATABASE_URL` cambia el usuario a `saas_app` y pon una contraseña nueva y larga (inventada por ti; codifica en URL los caracteres especiales).

> La aplicación **debe** conectarse como `saas_app`. El propietario de Neon puede saltarse Row Level Security; si se usa en `DATABASE_URL`, la aplicación se niega a funcionar.

## Entornos y seguridad: `.env.local`, pruebas y producción

**`.env.local` es para desarrollo: apúntalo a una base local** (o a una rama de Neon solo para desarrollar). `npm run dev`, `npm start` y los scripts lo leen solos; si contiene las cadenas de producción, cada venta de prueba queda escrita en la cuenta real.

| Archivo o variable | Para qué | Base |
|---|---|---|
| `.env.local` → `DATABASE_URL`, `DIRECT_URL` | Desarrollo | Local o rama de desarrollo |
| `.env.local` → `TEST_DATABASE_URL`, `TEST_DIRECT_URL` | `npm test` (**borra el esquema**) | Local, con `test` en el nombre |
| `~/sas-produccion.env` (**fuera del repositorio**) | Migraciones y altas en producción | Producción |
| Panel de Vercel | La aplicación publicada | Producción (`DATABASE_URL`, sin `DIRECT_URL`) |

**Bloqueo de bases remotas.** Migrar (`db:migrate`, `prisma migrate …`, `db push`), `db:role`, `superadmin:create`, `db:seed:demo` y `npm test` se detienen si la base **no es local**, y muestran el servidor. Para continuar hay que escribirlo delante del comando, en la terminal (en un archivo `.env` se ignora):

```bash
CONFIRM_REMOTE_DB=ep-xxxx.region.aws.neon.tech npm run db:migrate
```

El servidor de `DIRECT_URL` (migraciones, `db:role`) y el de `DATABASE_URL` (`superadmin:create`, semilla) suelen ser distintos: usa el que indique el mensaje. El bloqueo no protege `npm run dev` ni `npm start`, que solo **avisan** al arrancar si la base es remota, ni herramientas externas (`psql`, consola de Neon).

Base local para desarrollo (PostgreSQL instalado):

```bash
createdb saas_dev && createdb saas_test
cp .env.example .env.local   # DATABASE_URL=postgresql://saas_app:CLAVE@localhost:5432/saas_dev y DIRECT_URL con tu usuario propietario
npm run db:migrate && npm run db:role && npm run superadmin:create
```

## 2. Inicializar la base de producción (desde tu computadora)

Crea `~/sas-produccion.env` (`chmod 600`) con `DATABASE_URL`, `DIRECT_URL`, `SUPERADMIN_EMAIL` y `SUPERADMIN_PASSWORD` de producción, **entre comillas**. Los paréntesis hacen que esas variables duren solo ese comando:

```bash
npm install
(set -a; . ~/sas-produccion.env; set +a; CONFIRM_REMOTE_DB=<servidor directo>  npm run db:migrate)
(set -a; . ~/sas-produccion.env; set +a; CONFIRM_REMOTE_DB=<servidor directo>  npm run db:role)
(set -a; . ~/sas-produccion.env; set +a; CONFIRM_REMOTE_DB=<servidor agrupado> npm run superadmin:create)
```

Borra `SUPERADMIN_PASSWORD` del archivo al terminar. Crea el rol `saas_app` con estos comandos, no desde la consola de Neon: los roles creados en la consola pueden omitir RLS.

## 3. Vercel

1. Sube el proyecto a un repositorio privado e impórtalo en Vercel (framework: Next.js). El build es `npm run build:next` (genera Prisma y el service worker); lo fija `vercel.json`, así que no pongas otro comando en el panel. **No uses `npm run build`**: es el de Cloudflare.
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

`DIRECT_URL`, `SUPERADMIN_EMAIL` y `SUPERADMIN_PASSWORD` **no van en Vercel**: la aplicación no las usa y dan acceso completo. Las migraciones y el alta del SuperAdmin se ejecutan desde tu computadora. Las variables de SUNAT, de la tarea programada y de la consulta RUC/DNI están en sus secciones, más abajo.

3. Despliega y entra a `/login`. Cambia la contraseña del SuperAdmin y crea la primera cuenta.

**Región:** `vercel.json` ejecuta las funciones en `cle1` (Cleveland), la misma zona que la base de Neon (`us-east-2`): cada petición hace varias consultas seguidas. Si la base cambia de región, cambia también este valor.

**Publicar y volver atrás:** `git push` a `main` despliega producción. Si algo falla, en Vercel usa *Instant Rollback* al despliegue anterior (no revierte migraciones).

**Cambiar de dirección** (p. ej. desde `*.workers.dev`): los datos sin conexión se guardan por dirección. Antes de cambiar, cada equipo abre la anterior, espera «En línea» sin pendientes, y luego entra por la nueva (y vuelve a instalar la app).

## 4. Actualizaciones

> Esta versión añade las migraciones `20261128000000_purchase_scan`, `20261201000000_sunat_certificate_expiry` `20261202000000_food_importer` (roles, precio por mayor y cuentas por cobrar) y `20261203000000_credit_limit_wholesale_history` (cupo de crédito, cuotas e historial del precio por mayor) y `20261204000000_installments_restock` (cuotas con estado, modo de mora y registro de reposición) `20261205000000_fiscal_pipeline_imports` (numeración y estados de comprobantes electrónicos, series y órdenes de importación) `20261206000000_sunat_direct_signing` (datos del emisor, XML firmado y constancia CDR) `20261207000000_sunat_contact_email` (correo fiscal del emisor) `20261208000000_support_mode` (modo soporte del SuperAdmin) y `20261209000000_sunat_cron_annulment` (envío automático, notas de crédito, resumen diario y bajas). Aplícalas **antes** de desplegar el código: sin ella fallan las ventas con boleta o factura. Después, `20261210000000_business_logo` (logo del comprobante): sin ella la app funciona, pero no se puede subir el logo ni generar respaldos de cuenta. Igual con `20261211000000_contact_phone` (teléfono de la boleta) y `20261212000000_customer_address` (dirección del cliente en el comprobante): sin ellas la app vende con normalidad, pero no guarda esos datos. Igual con `20261213000000_product_expiry_alert` (días de aviso de vencimiento por producto): sin ella el formulario guarda el producto y las alertas usan los días del negocio, pero no se guarda el aviso propio.

1. Aplica primero las migraciones nuevas con `DIRECT_URL` de producción y la confirmación (ver «Entornos y seguridad»): `CONFIRM_REMOTE_DB=<servidor> npm run db:migrate`.
2. Despliega. Los dispositivos descargan la versión nueva al recargar con conexión.

Nunca edites una migración ya aplicada: crea otra. Si una migración futura modifica **datos** de tablas de negocio y tu propietario no omite RLS, deberá fijar `app.tenant_id` o desactivar RLS temporalmente dentro de la propia migración. Las tablas de negocio nuevas necesitan su política RLS y sus `GRANT` (ver la migración `*_rls`).

## 5. Render

**No se necesita.** La sincronización la inicia cada dispositivo y la única tarea programada (envío a SUNAT) usa Vercel Cron; no hay procesos persistentes.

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

Define `TEST_DATABASE_URL` y `TEST_DIRECT_URL` apuntando a una base cuyo nombre contenga `test` (**se borra en cada ejecución**) y ejecuta `npm test`. Si esa base no es local (una rama de Neon aparte), confirma su servidor: `CONFIRM_REMOTE_DB=<servidor> npm test`.


## Envío de comprobantes electrónicos
Por defecto (`SUNAT_MODE=off`) nada se envía: las boletas y facturas quedan en cola. El certificado `.pfx`, su contraseña y la clave SOL de cada negocio se cargan en **Configuración → SUNAT** (no van en variables de entorno); se guardan cifrados con `DATA_ENCRYPTION_KEY`, que no debe cambiarse ni perderse.

**Envío directo a SUNAT:**
1. En Vercel define `SUNAT_MODE=sunat`.
2. El negocio configura RUC, razón social, usuario SOL secundario y certificado, con entorno **Beta** y series de prueba. En Beta SUNAT usa el usuario `MODDATOS` y la clave `MODDATOS`.
3. Emite una boleta y una factura de prueba y envíalas desde *Comprobantes SUNAT*. Revisa el CDR y las observaciones. Si SUNAT rechaza la firma, prueba `SUNAT_SIGNATURE_ALGORITHM=sha256`.
4. Para Producción: registra el certificado en SOL, crea el usuario SOL secundario con el perfil de envío, cambia a series definitivas y entorno Producción, y define `SUNAT_ALLOW_PRODUCTION=true`.

**Por un PSE/OSE:** `SUNAT_MODE=http`, `SUNAT_HTTP_URL` (HTTPS) y `SUNAT_HTTP_TOKEN`; adapta el contrato descrito en `DECISIONES.md`. `SUNAT_MODE=simulation` sirve solo para pruebas y no tiene valor tributario (en producción exige `SUNAT_ALLOW_SIMULATION=true`). El despacho es manual (`/app/comprobantes`) o automático (abajo). Un PSE no recibe resúmenes ni bajas: se hacen en su portal.

## Envío de comprobantes por correo (opcional)
Apagado mientras no se cumplan **las dos** condiciones; sin ellas no aparece ningún botón.
1. En Vercel, entorno **Production**: `MAIL_HTTP_URL=https://api.resend.com/emails`, `MAIL_HTTP_TOKEN` (clave del proveedor) y `MAIL_FROM` (p. ej. `Mi tienda <comprobantes@tudominio.pe>`, de un dominio verificado allí). Vuelve a desplegar.
2. SuperAdmin → cuenta → módulo *Envío de comprobantes por correo*.

El cuerpo sigue el formato de Resend; otro proveedor necesitaría adaptar `src/server/mail/provider.ts`. **Aún no se ha probado contra un proveedor real.** Tope: 100 envíos por negocio y hora; cada uno queda auditado (`receipt.email`). En modo soporte no se envían.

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
| `CRON_SECRET` | `openssl rand -hex 24` | sin ella (o con menos de 16 caracteres) el envío automático queda desactivado |
| `RUC_LOOKUP_URL`, `RUC_LOOKUP_TOKEN` | URL HTTPS del proveedor con `{ruc}` y su token | opcionales: autocompletan la razón social; sin ellas solo clientes registrados |
| `DNI_LOOKUP_URL`, `DNI_LOOKUP_TOKEN` | URL HTTPS del proveedor con `{dni}` y su token | opcionales: autocompletan el nombre por DNI. Si es el mismo servidor que el RUC, el token del RUC se reutiliza |

No definas `SUNAT_SOAP_URL` ni `SUNAT_CONSULT_URL` en Vercel: existen solo para pruebas locales y se rechazan en producción.

## Envío automático (Vercel Cron)
- `vercel.json` programa `GET /api/cron/sunat` **una vez al día** a las 11:00 UTC (06:00 en Lima). Vercel añade `Authorization: Bearer <CRON_SECRET>` y solo ejecuta crons en el entorno **Production**.
- Solo procesa negocios activos, con SUNAT habilitado y con *Configuración → SUNAT → Envío automático* marcado (apagado por defecto).
- Envía las facturas y sus notas, agrupa las boletas **de días anteriores** en el Resumen Diario, envía las bajas pendientes y consulta los tickets abiertos. Lo que no alcance en la ejecución (límite de 60 s) queda para la siguiente.
- Con el plan Hobby solo se permite una ejecución diaria (una frecuencia mayor hace fallar el despliegue). Con Pro puedes cambiar la programación a `*/15 * * * *` para que las constancias y reintentos no esperen un día.
- Un ticket que SUNAT aún procesa se consulta en la siguiente ejecución o con *Consultar* en *Comprobantes SUNAT*. Los plazos tributarios de envío son responsabilidad del emisor: revisa la pantalla.

## Prueba en Beta antes de Producción
1. Aplica la migración `20261209000000_sunat_cron_annulment` y despliega con `SUNAT_MODE=sunat`, `DATA_ENCRYPTION_KEY` y `CRON_SECRET`. Deja `SUNAT_ALLOW_PRODUCTION` sin definir.
2. En el negocio: *Configuración → SUNAT*, entorno **Beta**, usuario SOL `MODDATOS`, clave `MODDATOS`, certificado vigente y **series de prueba** (p. ej. `F999`, `B999`, `FC99`, `BC99`): lo aceptado en Beta queda como definitivo en el sistema y esos números no se reutilizan.
3. **Factura:** vende con factura → *Enviar* → `Aceptado`; descarga XML y CDR.
4. **Boleta:** vende con boleta → *Enviar pendientes* → aparece `RC-AAAAMMDD-N` con ticket y luego `Aceptado` (si queda pendiente, *Consultar*).
5. **Bajas:** anula en *Ventas* una factura y una boleta aceptadas → *Enviar pendientes* → `RA-…` para la factura y un `RC-…` con estado de baja para la boleta.
6. **Notas de crédito:** devuelve parte de una venta facturada y otra con boleta; crea además una nota por importe desde *Comprobantes SUNAT*. Envía y revisa los CDR.
7. **Tarea programada:** marca *Envío automático*, deja una factura en cola y ejecuta, desde una terminal donde `CRON_SECRET` esté cargada:
   `curl -H "Authorization: Bearer $CRON_SECRET" https://<tu-app>/api/cron/sunat`
   Debe responder con los contadores; sin la cabecera responde 401. La pantalla muestra la última ejecución.
8. Revisa observaciones y rechazos antes de seguir. El resumen diario y la baja son lo que más conviene comprobar aquí.
9. **Producción:** registra el certificado en SOL, usa el usuario SOL secundario real, cambia a las series definitivas (también las de notas) y entorno Producción, y define `SUNAT_ALLOW_PRODUCTION=true`. Emite primero un comprobante de bajo importe y verifícalo en SOL.

### Consulta de RUC y DNI en Vercel (2026-12-15)
- **Sin migraciones nuevas.** Solo código. (Sigue pendiente de aplicar, si aún no se hizo, `20261212000000_customer_address`.)
- Variables en Vercel → Settings → Environment Variables, entorno **Production** (y Preview si se usa): `RUC_LOOKUP_URL`, `RUC_LOOKUP_TOKEN`, `DNI_LOOKUP_URL`, `DNI_LOOKUP_TOKEN`. Pega los valores **sin comillas** ni saltos de línea; las URL llevan `{ruc}` / `{dni}`. Tras guardarlas hay que **volver a desplegar**.
- Verifica en `/super/consulta` (estado y «Probar consulta» con el RUC público 20131312955). Cada negocio necesita la función SUNAT o el módulo «Consulta automática de RUC / DNI».

### Entrega 2026-12-23 (operación, caja, auditoría y reportes)
- **Sin migraciones nuevas.** Basta desplegar el código. La migración `20261213000000_product_expiry_alert` (avisos por producto) sigue siendo opcional: sin ella, el asistente, la importación, los filtros y los reportes usan los días del negocio y la importación avisa que no pudo guardar el aviso propio.
- Orden recomendado si aún no se aplicó: `npm run db:migrate` (con `DIRECT_URL` de producción) y luego el despliegue.
- La **auditoría** del negocio es el módulo `audit` (apagado): el SuperAdmin lo activa por cuenta. Nada cambia para las cuentas que no lo activen.

## Cloudflare Workers (en pausa desde el 2026-12-24)

> No se usa en producción. Antes de retomarlo: plan Workers Paid, y desactivar el despliegue y el cron de Vercel para no tener dos a la vez. Mientras esté en pausa, mantén el repositorio **desconectado** de Workers Builds y sin cron en Cloudflare.

La app corre en Workers con el adaptador [`@opennextjs/cloudflare`](https://opennext.js.org/cloudflare). Archivos: `wrangler.jsonc`, `open-next.config.ts`, `cloudflare/worker.ts` (entrada y cron).

### Requisitos
- **Plan Workers Paid.** El plan gratuito limita la CPU a 10 ms por petición, que no alcanza ni para verificar una contraseña: Cloudflare tolera excesos sueltos y, cuando son constantes, corta con el **error 1102**. Tras subir de plan, **vuelve a desplegar** (las versiones ya publicadas conservan el límite gratuito). El tamaño no es el problema: el límite es de 64 MiB sin comprimir en ambos planes.
- Base de datos preparada (secciones 1 y 2) y migraciones aplicadas **desde tu computadora** (`npm run db:migrate`): el build de Cloudflare no toca la base.

### Conectar el repositorio (Workers Builds)
En Cloudflare → Workers & Pages → crear desde el repositorio:

| Ajuste | Valor |
|---|---|
| Nombre del Worker | `sas-multinegocios` (debe coincidir con `name` en `wrangler.jsonc`) |
| Build command | `npm run build` |
| Deploy command | `npx wrangler deploy` |
| Non-production branch deploy command | `npx wrangler versions upload` |
| Variables de **build** | Ninguna (la versión de Node la fija `.node-version`) |

### Publicar: solo con `git push` a `main`
**No publiques desde una carpeta que tenga archivos `.env`.** Al compilar, OpenNext copia todo lo que haya en `.env`, `.env.local`, etc. **dentro del Worker**: claves, contraseñas y `DIRECT_URL` (el propietario de la base, que omite RLS). Workers Builds compila desde el repositorio, donde esos archivos no existen.

`scripts/check-worker-env.mjs` (paso `build.command` de `wrangler.jsonc`) detiene `wrangler deploy`, `wrangler versions upload`, `npm run deploy` y `opennextjs-cloudflare deploy|upload` si el paquete lleva alguna variable, y muestra solo sus nombres. No quites ese paso ni publiques con `--config` apuntando a otro archivo sin él.

**No uses `--remote`** (`wrangler dev --remote` o `npm run preview -- --remote`): sube el código, con lo incrustado, a Cloudflare y el bloqueo no lo detecta. La prueba local normal no sube nada.

Si Workers Builds no está disponible y hay que publicar a mano, hazlo desde una copia limpia del commit, sin archivos `.env`:
```bash
git archive HEAD | (mkdir ../publicar && tar -x -C ../publicar)
cd ../publicar && npm ci && npm run build && npx wrangler deploy      # requiere `npx wrangler login`
```
Las variables y secretos del panel se conservan.

Si alguna vez se publicó un Worker con variables incrustadas, cámbialas todas (contraseñas de la base, claves de API y tokens) y vuelve a publicar desde el repositorio.

### Variables y secretos (Settings → Variables and Secrets)
Son de **ejecución**; no van en las variables de build. `keep_vars` en `wrangler.jsonc` conserva las de texto entre despliegues.

**Tipo Secret**

| Nombre | ¿Obligatorio? | Uso |
|---|---|---|
| `DATABASE_URL` | Sí | Rol `saas_app`, host con `-pooler`, `?sslmode=require` |
| `DATA_ENCRYPTION_KEY` | Si hay SUNAT | **La misma que ya se usaba**: con otra no se pueden abrir los certificados guardados |
| `CRON_SECRET` | Si hay envío automático | 16 caracteres o más (`openssl rand -hex 24`) |
| `ANTHROPIC_API_KEY` | Asistente y detección de giro | |
| `OPENAI_API_KEY` | Escaneo de comprobantes | |
| `SUNAT_HTTP_TOKEN` | Solo `SUNAT_MODE=http` | Token del PSE |
| `RUC_LOOKUP_TOKEN`, `DNI_LOOKUP_TOKEN` | Consulta RUC/DNI | |

**Tipo Text**

| Nombre | Por defecto | Uso |
|---|---|---|
| `SUNAT_MODE` | `off` | `off` · `simulation` · `sunat` · `http` |
| `SUNAT_ALLOW_PRODUCTION` | vacío | `true` para enviar a Producción |
| `SUNAT_ALLOW_SIMULATION` | vacío | `true` para permitir simulación en producción |
| `SUNAT_SIGNATURE_ALGORITHM` | `sha1` | o `sha256` |
| `SUNAT_HTTP_URL` | | Solo `SUNAT_MODE=http` |
| `RUC_LOOKUP_URL`, `DNI_LOOKUP_URL` | | Con `{ruc}` / `{dni}`. Si la URL lleva el token escrito, guárdala como Secret |
| `AI_MODEL`, `OPENAI_MODEL` | | Ver sección 3 |

`DIRECT_URL`, `SUPERADMIN_*`, `DEMO_*` y `TEST_*` son solo para scripts locales: **no** se cargan en Cloudflare.

### Probar en local antes de desplegar
```bash
npm install
printf 'DATABASE_URL=postgresql://saas_app:CLAVE@localhost:5432/TU_BASE_DE_DESARROLLO\nCRON_SECRET=un-secreto-local-de-16-o-mas\n' > .dev.vars
npm run preview            # compila y levanta el Worker real en http://localhost:8787
curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=0+11+*+*+*"   # prueba el cron
```
Crea `.dev.vars` **antes** del primer `preview`: sin él, wrangler carga `.env.local`, que puede apuntar a la base real.

### Tarea programada
`triggers.crons` de `wrangler.jsonc` (11:00 UTC = 6:00 en Lima) llama a `/api/cron/sunat` con `CRON_SECRET`. Si el proyecto sigue también en Vercel, desactiva uno de los dos crons.

### Hyperdrive (opcional)
Sin él, cada petición abre su conexión a Neon (funciona, con algo más de latencia). Para reutilizar conexiones, crea la configuración **con `--caching-disabled`** y la conexión directa (sin `-pooler`) de `saas_app`, y descomenta el bloque `hyperdrive` de `wrangler.jsonc`.

### Rendimiento
- **Smart Placement** (`placement.mode = smart` en `wrangler.jsonc`): Cloudflare ejecuta el Worker cerca de la base. Decide solo, después de observar tráfico.
- **Pantallas estáticas:** `npm run build` termina con `scripts/static-pages.mjs`, que copia las pantallas de la app y el inicio de sesión a los archivos estáticos: se sirven sin ejecutar el Worker. El build falla si una deja de ser HTML fijo. **Publica siempre con `npm run build`** (no con `opennextjs-cloudflare build` suelto, que omite ese paso).
- **Sincronización:** en reposo, cada 5 minutos y nunca con la pestaña oculta (`src/shared/sync-policy.ts`).

### Verificación después de desplegar
Además de la sección 7: `/super/consulta` → «Probar consulta» (si usas RUC/DNI), emitir una boleta en **Beta** antes de Producción y revisar Observability en Cloudflare (errores de CPU o de conexión).
