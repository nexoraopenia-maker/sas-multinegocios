# Decisiones

Fecha de construcción: 2026-11-26. Las fases se ejecutaron seguidas; aquí se resume cada una.

## Generales

- La especificación del proyecto es `CLAUDEsas.md` (no se renombró). Del `CLAUDE.md` de la carpeta personal, que describe otro proyecto, se aplicaron solo las reglas de seguridad; su mención a Supabase no aplica: aquí se usa **Neon** con RLS.
- Interfaz, mensajes y documentación en español. Moneda PEN, zona horaria America/Lima.
- **Dependencias** y su motivo: `next`, `react`, `typescript` (stack); `prisma`, `@prisma/client`, `@prisma/adapter-pg`, `pg` (ORM sobre TCP, compatible con el pooler de Neon y con PostgreSQL local); `zod` (validación compartida); `@anthropic-ai/sdk` (agente); `exceljs` (plantilla, importación y exportación Excel); `pdf-lib` (PDF sin binarios); `bwip-js` (códigos de barras y QR, también sin red); `@zxing/browser` y `@zxing/library` (cámara donde no existe `BarcodeDetector`, p. ej. iOS). Desarrollo: `vitest`, `tsx`, `eslint`.
- Sin librerías para sesiones, contraseñas (scrypt de Node), IndexedDB, service worker ni estilos (CSS propio): menos superficie.
- `npm audit` reporta avisos transitivos en `effect` (usado por la CLI de Prisma al leer nuestra configuración) y `uuid` (dentro de `exceljs`, sin pasar el búfer afectado). No se aplicó `--force` porque retrocede versiones mayores. Revisar al actualizar.
- **Render no se usa.**

## Fase 1 · Fundamentos

- **Aislamiento en dos capas:** cada consulta filtra por `tenantId` y además RLS (`FORCE`) en la base. La app usa el rol `saas_app` sin `BYPASSRLS` y verifica esto al arrancar. `app.tenant_id` se fija por transacción desde la sesión del servidor.
- El contexto de plataforma (`app.platform`) solo abre `Tenant`, usuarios, sesiones, auditoría, respaldos, precios y consumo de IA; **no** las tablas de negocio.
- Claves foráneas compuestas `(tenantId, id)` en las relaciones principales; las referencias opcionales (lote, cliente) se validan en el servidor.
- Sesiones propias en base de datos (token aleatorio, se guarda su hash), cookie `httpOnly` `SameSite=Lax`; 7 días para negocios (jornadas sin red), 8 h para SuperAdmin. Límite: 5 fallos por correo y 30 por IP en 15 min (la IP viene de `x-forwarded-for`, fiable en Vercel).
- CSRF: se exige mismo origen en peticiones que modifican datos.
- RBAC por permisos (`src/shared/permissions.ts`); una sola ruta API con tabla de rutas que centraliza autenticación y estado de cuenta.
- La app de negocio es **estática y cliente** (`/app/*`): el HTML no contiene datos, por eso puede guardarse sin riesgo para uso sin red. El SuperAdmin es renderizado en servidor y nunca se cachea.

## Fase 2 · SuperAdmin

- Sin planes: `Tenant.features` (JSON validado) con interruptores y límites; solo la plataforma puede escribirlo (RLS).
- Alta atómica: cuenta, administrador, sucursal, ajustes y categorías según rubro.
- Eliminación lógica con confirmación y respaldo previo (JSON gzip en la base, descargable). No incluye contraseñas ni secretos SUNAT. No se implementó restauración automática.
- Auditoría de solo inserción.

## Fase 3 · Inventario

- Atributos dinámicos: definición en `Category.attributes`, valores en JSONB de producto o variante, validados en servidor. No requiere cambios de esquema.
- Códigos generados: EAN-13 interno con prefijo `2` y SKU `CAT-000001`.
- **Kárdex inmutable** (`StockMovement`, sin UPDATE ni DELETE para la app). `StockBalance` es un saldo derivado que mantiene un trigger.
- El vencimiento se controla por producto; la categoría fija el valor inicial y, al cambiarlo, se aplica a sus productos.
- Costo promedio ponderado al ingresar mercadería con costo.
- Importación todo-o-nada con validación previa; máximo 2000 filas y 4 MB.
- Crear o editar productos y categorías requiere conexión (evita conflictos de códigos).

## Fase 4 · Punto de venta

- Toda mutación de stock, ventas y caja es una **operación** con UUID; con o sin red pasa por el mismo código del servidor.
- Venta exige caja abierta en la interfaz. Si una venta offline llega sin caja válida, se registra y se marca: una venta ocurrida no se pierde.
- Precios: sin permiso de precios se acepta el vigente, o uno anterior reemplazado hace menos de 60 días (venta offline), y se avisa. Límite conocido: un vendedor con un cliente modificado podría usar un precio reciente anterior; quedará en avisos.
- El descuento del vendedor se limita (configurable) en dispositivo y servidor.
- Se registra en caja lo que queda (el vuelto se descuenta). Arqueo ciego: el vendedor no ve lo esperado antes de contar.
- Devoluciones proporcionales a lo cobrado, al lote de origen; “no vendible” genera merma. Cambios = devolución con vale + venta nueva.
- Ticket: el alto de página se estima según las líneas (CSS no permite alto automático).

## Fase 5 · Multisucursal

- Flujo solicitud → aprobación (supervisor de origen) → envío → recepción. El stock sale al enviar y entra al recibir; lo no recibido queda como merma en destino, con aviso.
- Otras sucursales se consultan en solo lectura. Sin la función activa, la cuenta opera una sola sede.
- La aprobación requiere conexión.

## Fase 6 · Alertas

- Una única función (`computeAlerts`) para dispositivo y servidor. Alerta efectiva = habilitada por el SuperAdmin **y** por el administrador.
- Bajo stock: cantidad ≤ mínimo, por sucursal, solo productos con mínimo > 0. Vencimiento: solo productos que lo controlan y lotes con existencias.

## Fase 7 · Offline-first

- IndexedDB: copia por usuario y sucursal, cola de operaciones y correlativo. Service worker propio; precarga todas las pantallas y archivos tras cada build.
- **Idempotencia:** `SyncOperation (tenantId, id)` guardada en la misma transacción que los efectos, con hash del contenido. Reenviar devuelve el mismo resultado; la misma clave con otros datos se rechaza.
- **Conflictos:** las operaciones se aplican en orden de envío por dispositivo. El stock es suma de movimientos, así que los de varios equipos se combinan. `occurredAt` es la hora del dispositivo, corregida si está en el futuro o tiene más de 45 días. Stock negativo → se acepta y avisa al supervisor. Operación inválida → `REJECTED`, sin efectos parciales, con aviso que conserva los datos. Conteos: se concilian contra el saldo a la hora del conteo.
- Errores inesperados no marcan rechazo: se reintenta.
- Numeración: serie por dispositivo y sucursal (`T01-01`) asignada por el servidor; requiere conexión la primera vez. Una venta rechazada deja un salto de correlativo.
- Cada usuario envía solo sus propias operaciones, desde su sesión.
- Límites: la descarga es completa (no incremental), adecuada para catálogos de unos pocos miles de variantes; para volúmenes mayores habrá que sincronizar por cambios. Los datos locales no están cifrados.

## Fase 8 · Agente de IA

- API Messages de Claude con ciclo propio, para verificar el límite antes de cada llamada. Modelo `claude-haiku-5-5` por defecto (`AI_MODEL`), esfuerzo `low`: es el que más consultas permite dentro del tope de 1 USD por cuenta (ajuste del 2026-11-26; antes `claude-opus-5-5`).
- Cuatro herramientas de solo lectura sin parámetro de negocio, ejecutadas en transacciones `READ ONLY` bajo RLS. No exponen costos.
- **Límite:** antes de llamar se reserva el costo del peor caso (con bloqueo por negocio) y se recorta `max_tokens` a lo disponible; luego se liquida el consumo real. El conteo previo de tokens es una estimación (se añade margen).
- **Sin reintento con otro modelo** (ajuste del 2026-11-26) y sin reintentos del SDK: cada llamada usa un solo modelo y tiene una sola reserva. Si el servicio falla o rechaza la consulta, el usuario recibe un mensaje para volver a intentarlo.
- La entrada se limita a 90 000 tokens por llamada, porque `claude-haiku-5-5` tiene un precio mayor desde 100 000.
- No usar `claude-haiku-4-5` en `AI_MODEL`: no admite el parámetro de esfuerzo empleado.

## Fase 9 · Reportes y cierre

- Nueve reportes con un formato común; exportación en servidor a Excel y PDF; textos protegidos contra fórmulas.
- Pruebas contra PostgreSQL real con las migraciones y el rol restringido.

## Fase 10 · QR de comprobantes y SUNAT

- El QR peruano trae RUC, tipo, serie, número, IGV, total y fecha, **no el detalle**: precarga el documento y evita ingresarlo dos veces.
- SUNAT quedó **preparada** en esta fase (ver «Pipeline de emisión electrónica» más abajo para lo implementado después): activación por cuenta, configuración y certificado cifrados (AES-256-GCM), cola `ElectronicDocument` e interfaz `InvoiceProvider`. Falta generar el XML UBL, firmarlo, enviarlo a SUNAT/OSE, notas de crédito y reintentos.

## Cuenta de demostración (2026-11-27)

- `scripts/seed-demo.ts` (`npm run db:seed:demo`) usa `createAccount`, `saveProductTx` y `processOperation`: mismas validaciones, rol `saas_app` y RLS. Sin cambios de esquema ni de autenticación.
- Idempotente: los productos se reconocen por su SKU `DEMO-…`; no actualiza lo existente. Solo opera sobre el negocio llamado «Tienda Demo» cuyo administrador tiene el correo indicado.
- Sin contraseña por defecto: se toma `DEMO_ADMIN_PASSWORD` o se genera una al azar; el cambio al primer ingreso es obligatorio. Exige un SuperAdmin que ya haya cambiado la suya (queda como autor en la auditoría).
- No crea ventas ni abre caja. Las fechas de vencimiento son relativas al día de creación: con el tiempo, los productos «por vencer» pasan a vencidos.

## Escaneo de comprobantes, panel ERP y accesos rápidos (2026-11-27)

- **Dos proveedores de IA:** el escaneo usa OpenAI (pedido del usuario) con el SDK oficial `openai`, única dependencia nueva; el asistente de stock sigue con Claude. Cada uno toma `AI_MODEL` solo si es de su proveedor; `OPENAI_MODEL` permite tener ambos. No se fija un modelo de OpenAI por defecto ni se siembra su precio.
- **Mismo control de consumo:** activación `aiAgent`, límite por cuenta con reserva previa, sin reintentos ni cambio de modelo, tope de 90 000 tokens de entrada y 12 000 de salida. Se pide `store: false`. El conteo previo usa el endpoint de tokens de OpenAI.
- **La IA solo propone:** devuelve un borrador con esquema estricto, sin herramientas. El emparejamiento con el catálogo se hace en el dispositivo (el catálogo no se envía a OpenAI): código exacto o parecido de nombre; ante empate no elige.
- **Confirmación:** es la operación `stock.in` de siempre, con `scanId`; marca el respaldo en la misma transacción que el kárdex. Los productos nuevos se crean justo antes con la API de catálogo (no es atómico con el ingreso: si este falla, quedan creados y la línea apunta a ellos).
- **Esquema:** nueva tabla `PurchaseScan` (migración `20261128000000_purchase_scan`), con RLS; la aplicación no puede borrarla ni cambiar el archivo. El respaldo se guarda en la base (máximo 4 MB por archivo, límite de Vercel): vigilar el tamaño en Neon; si crece, pasar a almacenamiento de objetos. Los borradores no confirmados también se conservan.
- **Duplicados:** por huella del archivo (reutiliza el borrador sin volver a consumir) y por RUC, tipo, serie y número, normalizados igual que el QR de SUNAT. Sin comprobante solo protege la huella.
- **Panel:** `GET /api/dashboard` con permiso `reports.view`; importes de costo solo con `cost.view`. Ventas netas como en Reportes. Margen y valorización usan costo registrado. Gráfico propio en CSS, sin librerías.
- Las pruebas borran las variables de IA para no depender de `.env.local`.

## Módulos por negocio y certificado digital (2026-12-01)

- **Módulos solo del SuperAdmin:** `Tenant.features.modules` (JSON, sin cambio de esquema; solo la plataforma lo escribe por RLS). Catálogo en `src/shared/modules.ts`: `pos`, `cash`, `stockIn`, `adjustments`, `kardex`, `reports`, `bulkImport`, `dashboard`, `purchaseScan`. Se suman a las funciones que ya existían (`multiBranch`, `aiAgent`, `sunat`, alertas).
- **Valores por defecto:** los módulos que ya existían nacen **activos** (las cuentas actuales no cambian). Los de la entrega anterior, `dashboard` y `purchaseScan`, y todo módulo futuro nacen **apagados**. Consecuencia: el panel de indicadores y el escaneo de comprobantes ya no aparecen hasta que el SuperAdmin los active; el escaneo exige además `aiAgent` y el precio del modelo. La semilla demo activa el panel.
- **Control en servidor y en interfaz:** `needModule` en la tabla de rutas (`module` por ruta, comprobado en `dispatch`, junto con la autenticación y el estado de la cuenta) y en el registro de operaciones de `sync.ts` (una operación de un módulo apagado queda `REJECTED` con aviso, sin efectos). La interfaz oculta menú, páginas y botones con la misma definición. Los permisos de rol siguen aplicándose además del módulo.
- **Sin módulo de caja** el punto de venta no exige caja abierta y el servidor no avisa por ventas sin caja.
- **Etiquetas** y categorías/productos no son módulos: no tienen operación de servidor que proteger (las etiquetas se generan en el dispositivo con datos del catálogo) y siguen el permiso `catalog.manage`.
- **Auditoría:** `account.features` registra cada módulo cambiado como `modules.<clave>`.
- **Certificado digital:** `SunatConfig.certificateExpiresAt` (migración `20261201000000_sunat_certificate_expiry`). Una boleta o factura solo se emite con la función `sunat` activa, configuración completa y certificado vigente (`fiscalStatus`, un único cálculo para servidor y dispositivo). Al guardar se comprueba que el archivo sea un PKCS#12 y que la contraseña lo abra; **la fecha de vencimiento la declara quien lo carga**, porque leerla del .pfx exigiría una librería adicional. Un .pfx con cifrado antiguo que Node no abre se acepta sin verificar contraseña.
- **Cambio de comportamiento:** antes toda venta de una cuenta con SUNAT y datos guardados se encolaba como boleta. Ahora solo se encola lo que el cajero pide (`fiscalDoc`: boleta o factura) y solo con certificado vigente; la factura exige RUC de 11 dígitos del cliente. Si no se puede, **la venta ya ocurrida se conserva como comprobante interno** y se avisa al supervisor (`FISCAL_BLOCKED`); la interfaz lo evita de antemano cuando hay conexión. Pendiente para la fase de emisión: identificación obligatoria del cliente en boletas desde S/ 700 y el envío real, que debe llamar a `assertFiscalReady`.
- Un certificado de prueba autofirmado (sin valor) vive en `tests/fixtures/` con una contraseña de juguete; `.env.example` queda protegido por `tests/env-example.test.ts` para que no se versionen claves.


## Perfil semi importadora de comestibles (2026-12-02)

- **Roles:** se añaden `CASHIER` (Caja), `WAREHOUSE` (Almacén) y `RESTOCKER` (Reponedor) al enum `Role`; `ADMIN`, `SUPERVISOR` y `SELLER` no cambian. `admin` ≙ `ADMIN`. Migración `20261202000000_food_importer` (los valores de enum no se pueden quitar al revertir).
  - **Reponedor:** consulta y escanea (`catalog.view`), ve alertas, **pide** reposición (`transfer.request`, `transfer.operate`: traslado bodega → tienda, que aprueba el supervisor) y mermas (`stock.adjust.request`, aprueba el supervisor). Sin caja, SUNAT, precios, costos (el servidor no se los envía), ingreso de mercadería, reportes ni aprobaciones. La reposición interna requiere el módulo multisucursal: la bodega se modela como una sucursal. No existe aún el concepto de «ubicación» (bodega/góndola) dentro de una misma sucursal.
  - **Caja:** vende y maneja su caja, ventas a crédito y cobros. **Almacén:** ingresa mercadería, crea productos y traslada; no vende ni toca caja. Vendedor y Caja admiten permisos extra por usuario (`GRANTABLE`); el resto no.
  - Permisos nuevos: `credit.sell`, `credit.collect`, `finance.view`, `imports.manage` (el administrador los tiene todos; el supervisor, los de crédito).
- **Lote y vencimiento opcionales:** el servidor ya los aceptaba para cualquier producto; ahora el ingreso los ofrece también a productos sin control de vencimiento (opcionales) y el inventario muestra el vencimiento más próximo con etiqueta «Vencido» o «Vence en N d» (días de anticipación configurables). Los productos con control de vencimiento siguen exigiendo la fecha. Las alertas del panel solo consideran productos que controlan vencimiento (sin cambio).
- **Precio por mayor / caja (módulo `wholesale`, apagado):** `Variant.wholesalePrice` y `wholesaleMinQty` (precio unitario por mayor y cantidad mínima, p. ej. 12 = caja). Regla única en `src/shared/pricing.ts`. El POS tiene el modo Menor / Mayor y el botón «+ Caja»; en modo Mayor cada línea usa el precio por mayor al llegar a la cantidad mínima. El servidor acepta ese precio solo con el módulo activo y al alcanzar el mínimo; si no, aplica la regla de precios de siempre (`PRICE_NOT_ALLOWED`). Fijarlo exige el módulo y `prices.manage`, y no puede superar el precio unitario. Con el módulo apagado el dispositivo no recibe esos precios y editar un producto no los toca. No se registra historial del precio por mayor ni existe columna en la importación masiva.
- **Crédito y cuentas por cobrar (módulo `credit`, apagado):** nueva tabla `Receivable` (RLS, solo `SELECT/INSERT/UPDATE`; incluida en el respaldo) y `Payment.collection`. Una venta al crédito (`sale.create` con `credit`) exige cliente y permiso `credit.sell`, y el pago entregado debe ser menor que el total; lo que falta queda como saldo. Los abonos son la operación `credit.pay` (idempotente, también sin conexión) y crean un `Payment` con `collection = true`: el efectivo entra a la caja abierta y cuadra en el cierre. Anular la venta cierra la cuenta (y devuelve los abonos); **no se permite devolver mientras haya saldo abierto**. Sin límite de crédito por cliente ni intereses (pendiente). La regla fiscal no cambia: Boleta o Factura siguen dependiendo del certificado vigente; no se modelan cuotas para facturas al crédito.
- **Finanzas / ERP (módulo `finance`) e Importaciones / Aduanas (módulo `imports`), apagados:** control completo (SuperAdmin, `403 FEATURE_DISABLED`, menú y páginas ocultos). Finanzas muestra deuda por cobrar, antigüedad (al día, 1–30, 31–60, +60), cobranza de 30 días y mayores deudores (`finance.view`, solo administrador). **Importaciones es solo el acceso: aún no tiene funciones** (órdenes de importación, costos de aduana y DUA quedan pendientes); la página lo dice.
- `features.modules` se genera desde `MODULE_DEFS`: un módulo nuevo ya no puede olvidarse en el esquema.

## Cupo de crédito, mayor en importación y reposición (2026-12-02)

- **Cupo por cliente (módulo `credit`):** `Customer.creditLimit` (null = sin tope, 0 = sin crédito). Al registrar una venta al crédito el servidor suma la deuda abierta del cliente (con bloqueo por cliente, para que dos cajas no lo superen a la vez) más el saldo financiado de la venta; el pago entregado a cuenta no cuenta. Si supera el cupo: la venta se **rechaza** (`CREDIT_LIMIT`, mensaje con cupo, deuda e importe), salvo que quien vende tenga `credit.override` (administrador y supervisor): entonces se acepta y queda un aviso `CREDIT_LIMIT` para el supervisor. Fijar o quitar el cupo (`POST customers/credit-limit`, requiere conexión) exige `credit.override` y queda en auditoría (`credit.limit`). El dispositivo avisa antes con sus datos, pero decide el servidor. Clientes creados en la venta nacen sin tope. El cupo solo se envía al dispositivo con el módulo activo. La mora tiene su propio ajuste (ver «Mora, abonos FIFO…» más abajo).
- **Cuotas simples:** `Receivable.installments` (1–12), `principal` (monto financiado) y `dueDate` = vencimiento de la primera cuota; las demás vencen cada 30 días. La cuota pendiente se deduce de lo abonado (`src/shared/credit.ts`), igual en dispositivo y servidor; los abonos se asignan por cuota (ver más abajo) y no hay intereses. La antigüedad en Finanzas usa el vencimiento de la cuota pendiente.
- **Precio por mayor en la importación:** columnas opcionales `precio_mayor` y `cantidad_minima_mayor` (sin mínimo = desde 1). La plantilla las incluye solo con el módulo `wholesale`; los archivos anteriores siguen funcionando. Con el módulo apagado, usarlas rechaza la fila. Solo aplican a productos nuevos: una fila de un código que ya existe con precio por mayor se rechaza (se cambia desde la ficha).
- **Historial del precio por mayor:** tabla `WholesalePriceHistory` (RLS, solo `SELECT/INSERT`, en el respaldo) con precio y mínimo (precio `null` = se quitó) más auditoría `wholesale.change`; se escribe en un único punto (`saveProductTx`), así que cubre ficha de producto e importación. Sin cambios no duplica.
- **Reposición del reponedor:** nueva pantalla `/app/reposicion` (sin módulo propio: solo reúne `transfer.request` y `adjustment.request`, que ya estaban controlados). Lista lo que el piso de venta tiene en o bajo su mínimo, muestra el stock de la bodega elegida, sugiere hasta 2× el mínimo (sin pasar lo disponible), permite agregar otros productos escaneando y crea una solicitud de traslado «Reposición de piso de venta»; incluye «Reportar merma» (queda pendiente hasta que el supervisor apruebe). Sigue el flujo solicitud → aprobación → envío → recepción. **Sigue sin haber ubicaciones dentro de una sucursal:** bodega y tienda se modelan como sucursales (requiere multisucursal); con una sola sucursal la pantalla lo explica y solo ofrece mermas. Se descartó añadir ubicaciones por ahora (cambia kárdex, saldos, ventas y sincronización).
- **Precios ocultos al reponedor:** nuevo permiso `prices.view` (todos los roles salvo reponedor). Sin él, el servidor envía precio 0 y sin precio por mayor en la sincronización (no basta ocultar columnas), y la interfaz no muestra precios. Costos ya estaban restringidos por `cost.view`. Caja, SUNAT y aprobaciones siguen fuera de su alcance.

## Mora, abonos FIFO, mayor masivo y reposición en sede única (2026-12-02)

- **Cuotas con estado propio:** `ReceivableInstallment` (RLS, `SELECT/INSERT/UPDATE`, en el respaldo) guarda monto y abonado de cada cuota; el estado se **calcula** (`Pagada`, `Parcial`, `Vencida` si ya pasó su fecha y debe algo, `Pendiente`) con `src/shared/credit.ts`, igual en dispositivo y servidor. La migración reparte las cuentas existentes en sus cuotas (la última absorbe el redondeo) y asigna lo ya abonado en orden; se probó con una cuenta de 3 cuotas parcialmente pagada.
- **Abonos FIFO:** `credit.pay` reparte el abono entre las cuotas con saldo, de la que vence primero a la última (sin fecha al final, desempate por número), dentro de la cuenta elegida. El reparto queda en la auditoría (`credit.pay`) y en el resultado; el efectivo sigue entrando a la caja abierta. La antigüedad de Finanzas se mide por cuota. No se reparte entre cuentas distintas del mismo cliente (se abona a la cuenta elegida).
- **Mora (`TenantSettings.creditOverdueMode`):** `WARN` (por defecto) permite vender al crédito a un cliente con cuotas vencidas, devuelve `creditWarning` y deja un aviso `CREDIT_OVERDUE` al supervisor; `BLOCK` rechaza (`CREDIT_OVERDUE`) salvo a quien tenga `credit.override` (administrador y supervisor), que además deja el aviso. La contado nunca se bloquea. Solo el administrador (`settings.manage`) cambia el modo, desde Configuración y solo con el módulo `credit` activo. El POS muestra antes de confirmar la deuda actual, el cupo disponible y la mora del cliente elegido; el servidor decide.
- **Mayor masivo en existentes:** con sku o código de barras existente, `precio_mayor` y `cantidad_minima_mayor` **actualizan** ese precio (módulo `wholesale` y `prices.manage`; historial y auditoría solo si cambió; el precio unitario no se toca; `precio_mayor` 0 lo quita) y la fila puede traer además stock. El informe separa productos creados, precios por mayor actualizados y sin cambios; la validación previa no guarda nada. Todo o nada, como antes.
- **Reposición en sede única (módulo `restock`, apagado):** operación `restock.log` (permiso `restock.log`: administrador, supervisor, almacén y reponedor; idempotente y utilizable sin conexión) que registra en `RestockLog` y auditoría qué productos se repusieron desde el almacén interno al piso de venta, **sin mover stock** (es la misma sucursal). `/app/reposicion` muestra el checklist solo si la cuenta tiene una única sucursal y el módulo activo; con dos o más sucursales sigue el flujo de traslado. Los repuestos de las últimas 24 h llegan al dispositivo (solo con el módulo) y se marcan «repuesto hoy». No hay ubicaciones ni stock por ubicación dentro de una sucursal. El reponedor sigue recibiendo precio 0, sin costos ni precio por mayor.

## Pipeline de emisión electrónica e Importaciones (2026-12-02)

### Emisión (Boleta y Factura)
> Actualizado el 2026-12-05: el XML, la firma y el envío directo ya existen (ver «Envío directo a SUNAT»). Actualizado el 2026-12-07: ya hay tarea programada, resumen diario, bajas y notas de crédito (ver «Envío automático, anulación y notas de crédito» al final).

- **Alcance real:** queda construida y probada la **tubería** de emisión: validación del comprador, serie y correlativo, importes, cola, envío por un proveedor configurable, estados, constancia (CDR), observaciones y reintentos seguros. **No se implementó** la generación del XML UBL 2.1, su firma con el `.pfx` del negocio ni el envío SOAP directo a SUNAT: exigirían librerías de firma XML y de lectura de PKCS#12 (no listadas) y no pueden probarse sin credenciales de SUNAT. Hasta entonces, el envío real depende de un **PSE/OSE por HTTP** que genera, firma y envía el comprobante. Con el proveedor apagado, todo queda en cola.
- **Modo por entorno (`SUNAT_MODE`):** `off` (por defecto; no envía, el comprobante sigue en cola y lo dice), `simulation` (respuesta falsa «aceptado», marcada `SIMULADO · sin valor tributario`; en producción exige `SUNAT_ALLOW_SIMULATION=true`) y `http` (`SUNAT_HTTP_URL` HTTPS y `SUNAT_HTTP_TOKEN`; `http://localhost` solo fuera de producción). Se lee en cada envío.
- **Contrato HTTP (genérico, hay que adaptarlo al PSE elegido):** `POST` JSON con `Authorization: Bearer` y `Idempotency-Key = <tenant>:<serie>-<número>`; cuerpo: emisor, tipo (01/03), serie, número, fecha, moneda, comprador, ítems y totales. Respuesta 200: `{accepted, cdrCode?, cdrMessage?, observations?[], ticket?, hash?}`. `accepted:false` → rechazado; `accepted:true` con observaciones → aceptado con observaciones. Red, tiempo agotado (20 s), 429, 5xx, 401/403 o respuesta no válida → error **reintentable**, nunca aceptado. El proveedor debe devolver el mismo resultado para la misma clave.
- **Numeración:** serie y correlativo se asignan **al encolar** (con bloqueo y contador por serie, sin saltos entre encolados; un rechazo consume su número). Series configurables por negocio (`SunatConfig.boletaSeries` B###, `facturaSeries` F###; por defecto B001 y F001). Las filas de versiones anteriores sin número se numeran al enviar.
- **Validaciones:** RUC con prefijo y dígito verificador (también el del emisor al configurar); factura exige RUC válido; boleta con documento indicado exige DNI de 8 dígitos o RUC válido y **desde S/ 700 exige documento** (cierra el pendiente anotado el 2026-12-01); sin documento y menor a S/ 700 va como «CLIENTES VARIOS». Si falla, la venta queda como comprobante interno y se avisa (`FISCAL_BLOCKED`), igual que antes. Los precios incluyen IGV (18 % fijo): base = total / 1,18. No se modelan exoneraciones ni otras monedas.
- **Estados y reintentos (`ElectronicDocument`):** `QUEUED → SENDING → ACCEPTED | ACCEPTED_OBS | REJECTED | ERROR`. El envío es en tres fases (reservar en una transacción corta, llamar al proveedor **fuera** de la transacción, registrar el resultado). Aceptado o rechazado es **definitivo** y no se reenvía; `SENDING` con más de 5 min se considera caído y se puede reintentar; dos envíos simultáneos llaman al proveedor una sola vez. `ERROR` reintenta con espera creciente (1, 5, 15 min, 1, 3 y 6 h; luego solo manual) conservando número y clave de idempotencia, así que un reintento no duplica el comprobante. Cada intento y resultado se audita (`fiscal.send`); un rechazo avisa al supervisor (`FISCAL_REJECTED`).
- **Bloqueos intactos:** antes de encolar y antes de cada envío se comprueba `fiscalStatus`: sin función activada por el SuperAdmin, sin configuración o sin certificado vigente no se emite ni se envía (el comprobante queda en cola con el motivo) y la venta interna, la caja, el inventario y la cola sin conexión no se afectan. El `.pfx` se sigue validando al cargarlo y su vencimiento lo declara quien lo carga.
- **Interfaz:** `/app/comprobantes` (solo con la función `sunat` activa y permiso de configuración): lista con estado, CDR, observaciones, intentos y próximo reintento; «Enviar pendientes» y reintento por comprobante (requieren conexión). **No hay disparador automático** (cron): el despacho es manual hasta decidir dónde correrlo (Vercel Cron o similar). No hay notas de crédito/débito ni comunicación de baja: una venta anulada con comprobante aceptado necesita un trámite manual.
- **Variables nuevas:** `SUNAT_MODE`, `SUNAT_HTTP_URL`, `SUNAT_HTTP_TOKEN`, `SUNAT_ALLOW_SIMULATION` (vacías en `.env.example`).

### Importaciones / Aduanas (módulo `imports`, apagado)
- **Control:** rutas `imports/*` con `module: 'imports'` (403 `FEATURE_DISABLED` apagado), operación `import.receive` con el mismo módulo y permiso `imports.manage` (solo administrador por defecto), página `/app/importaciones` oculta con el módulo apagado. Reponedor, almacén, caja y supervisor reciben 403; ningún dato de importación, DUA ni gasto viaja en la sincronización del dispositivo.
- **Modelo:** `ImportOrder` (proveedor, país, factura del proveedor, **DAM/DUA**, estado, moneda y tipo de cambio, flete, seguro, derechos y otros gastos en soles, fecha estimada) e `ImportOrderItem` (producto, cantidad, FOB unitario en la moneda de la orden, costo puesto en almacén calculado al recibir). Referencia correlativa `IMP-000001`. RLS; incluidas en el respaldo. El DAM/DUA se valida solo como código (6–30 letras, números y guiones), sin consultar a la aduana.
- **Embarque:** `Pedido → En tránsito → Llegó a puerto → Nacionalizado → Recibido` (solo hacia delante; cancelable antes de recibir). **Nacionalizado exige DAM/DUA.** Una orden recibida o cancelada no se edita.
- **Prorrateo:** los gastos se reparten entre las líneas en proporción a su **valor FOB en soles** (`src/shared/imports.ts`, igual en pantalla y servidor; la última línea absorbe el redondeo). Costo unitario en almacén = (FOB en soles + gasto prorrateado) / cantidad.
- **Recepción:** solo con la orden nacionalizada, **una vez** (`import.receive`, requiere conexión, idempotente): registra el ingreso por el mismo camino que `stock.in` (kárdex, lotes y vencimiento; un producto que controla vencimiento exige su fecha) con ese costo, que alimenta el costo promedio. Todo ocurre en una transacción: si falla, la orden sigue nacionalizada y sin stock. No se modela IGV de importación (crédito fiscal), pagos al proveedor ni recepciones parciales.

## Envío directo a SUNAT con el certificado del negocio (2026-12-05)

### Dependencias nuevas
- `node-forge`: Node no permite extraer la clave privada de un PKCS#12 (.pfx); además abre los cifrados antiguos (RC2/3DES) que OpenSSL 3 rechaza. Probado con archivos de OpenSSL 3 (AES-256, MAC SHA-256) y `-legacy`.
- `xml-crypto` y `@xmldom/xmldom` (la versión 0.8 que usa xml-crypto): firma XMLDSig y lectura de las respuestas de SUNAT. El ZIP del envío se escribe a mano (`src/server/sunat/zip.ts`, sobre `zlib`). Ninguna añade avisos de `npm audit`.

### Certificado y datos del emisor (Configuración → SUNAT)
- La vigencia, el titular y el **RUC** se leen del propio certificado (SUNAT exige el RUC en el campo `OU`; se buscan también otros campos habituales). RUC distinto del emisor, vencido o aún no vigente → se rechaza; sin RUC → se acepta con aviso. La fecha declarada a mano ya no existe en el formulario; si la API la recibe, solo puede **acortar** la vigencia. Reemplaza lo decidido el 2026-12-01 (fecha declarada y .pfx antiguo aceptado sin verificar).
- «Probar certificado» (`POST sunat/certificate/inspect`) lo abre sin guardar nada. Al editar se conservan certificado y clave SOL si no se vuelven a escribir; cambiar el RUC exige que el certificado guardado corresponda. El .pfx, su contraseña y la clave SOL siguen cifrados (AES-256-GCM); la clave privada solo existe en memoria al validar o firmar y nunca se envía al navegador ni a la auditoría.
- Nuevos datos del emisor: razón social (vacía = la del negocio), domicilio fiscal y ubigeo.

### XML y firma
- UBL 2.1 para factura (01) y boleta (03) (`src/server/sunat/ubl.ts`): estructura tomada de la biblioteca de referencia peruana Greenter; los tres casos (contado, crédito con cuotas y boleta sin documento) **validan contra el XSD oficial UBL 2.1 de OASIS**. La factura declara forma de pago `Contado` o `Credito` con `Cuota001…`; una factura al crédito exige vencimiento posterior a la emisión (si no, queda como comprobante interno). Boleta sin documento: tipo y número `-`.
- Importes: lo cobrado por línea (con descuento) se separa en base e IGV; **la cabecera suma las líneas**. Una línea de importe cero (regalo o descuento total) no se declara: la venta queda como comprobante interno y no consume número.
- Firma enveloped en `ext:ExtensionContent`, URI vacía, C14N 1.0, **RSA-SHA1/SHA1 por defecto** (lo que usan las constancias de SUNAT del manual y Greenter); `SUNAT_SIGNATURE_ALGORITHM=sha256` cambia a SHA-256. Verificada en pruebas con xml-crypto y, de forma independiente, canonicalizando con `xmllint`.

### Envío (`SUNAT_MODE=sunat`)
- SOAP `sendBill` con ZIP `RUC-TIPO-SERIE-NÚMERO`, usuario = RUC + usuario SOL secundario (manual del programador de SUNAT). Beta: `e-beta.sunat.gob.pe/ol-ti-itcpfegem-beta/billService` (usuario `MODDATOS`, clave `MODDATOS`, no exige registrar el certificado). Producción: `e-factura.sunat.gob.pe/ol-ti-itcpfegem/billService`; antes hay que **registrar el certificado en SOL**.
- El entorno lo elige cada negocio; **enviar a Producción exige además `SUNAT_ALLOW_PRODUCTION=true`** en el servidor. `off` sigue siendo el valor por defecto; `simulation` ahora también firma el XML; `http` (PSE) no cambia, salvo campos nuevos en el JSON (`issuer.address/ubigeo`, `issueTime`, base e IGV por línea, `payment`). `SUNAT_SOAP_URL`/`SUNAT_CONSULT_URL` existen solo para un servidor local de pruebas (se rechazan en producción).
- Respuestas: CDR con código 0 → aceptado (con observaciones si trae notas); 4000+ → observado; 2000-3999 (CDR o *fault*) → rechazado; *fault* 1000-1999 (formato) → error sin reintento automático, y al reintentar se regenera el XML; 0100-0999, red, 5xx o respuesta ilegible → reintentable. 1032/1033 (número ya registrado): en producción y serie F se recupera la constancia con `getStatusCdr`; en boletas o Beta queda para revisión manual (SUNAT solo permite consultar series F). El significado de 1032/1033 no figura en el manual: se tomó de la práctica habitual.
- **Idempotencia:** el XML firmado se guarda antes de enviar; si el resultado es desconocido, se reenvían **los mismos bytes**. Se guardan XML, hash (DigestValue), CDR (ZIP), código, observaciones y entorno, y se pueden descargar desde Comprobantes (el emisor debe conservarlos).
- **Correcciones a la tubería del 2026-12-02:** (1) una venta anulada antes de enviarse ya no se envía (estado `VOIDED`); anular o devolver una venta que SUNAT ya tiene avisa al supervisor (`FISCAL_REVERSAL`); (2) los comprobantes con reintentos agotados ya no se vuelven a tomar en «Enviar pendientes» (solo reintento manual); (3) un envío que quedó a medias (`SENDING` de más de 5 min) ahora se recupera desde la pantalla.

### Pendiente
> El resumen diario, la comunicación de baja, las notas de crédito y el despacho automático se implementaron el 2026-12-07.
- **No probado contra SUNAT real** (ni Beta): exige credenciales y certificado del negocio. Probar en Beta antes de Producción.
- Resumen diario de boletas, comunicación de baja, notas de crédito/débito, plazos de envío, despacho automático (cron), exoneradas/inafectas/gratuitas, detracciones, percepciones, unidades distintas de NIU, moneda extranjera, representación impresa con QR y hash.
- Las boletas y facturas aceptadas en Beta o en simulación son definitivas en este sistema: usar series de prueba distintas de las de producción.

## Lector de cámara y búsqueda por código (2026-12-05)
- **Causas corregidas:** no se pedía resolución (muchos equipos daban 640×480) y ZXing iba sin búsqueda exhaustiva; el aviso de «no existe» quedaba detrás del escáner; un código mantenido delante sumaba una unidad cada 1,8 s; UPC-A y su EAN-13 no coincidían; en el buscador, un código inexistente contenido en otro seleccionaba ese otro producto.
- Cámara trasera a 1920×1080 ideal, enfoque continuo y linterna si el equipo los ofrece, selector de cámara (se recuerda), `BarcodeDetector` nativo con paso a ZXing si falta o falla, ITF para cajas (mínimo 12 dígitos). Estados visibles: pidiendo permiso, escaneando, detectado, sin cámara, sin permiso, ocupada, conexión no segura; siempre con foto del código y entrada manual.
- Coincidencia (`src/shared/scan.ts`): código de barras exacto, luego SKU, luego equivalencias UPC/EAN/GTIN con indicador 0; sin distinguir espacios ni mayúsculas. Un GTIN-14 de caja (indicador 1-8) **no** se iguala a la unidad. Ante varias coincidencias no se elige.
- Probado en Chrome con una cámara simulada que muestra un EAN-13 (detector nativo y ZXing). **Falta probar en teléfonos reales** (en especial iPhone) con etiquetas impresas y productos.

## Panel SUNAT: correo fiscal y datos del emisor (2026-12-06)
- **Visibilidad:** la pestaña SUNAT de Configuración aparece cuando el SuperAdmin activa «Facturación electrónica SUNAT» para la cuenta (regla del proyecto: sin función activa no se muestra ni el servidor la atiende, `403`). El negocio la ve en su siguiente sincronización o al recargar, sin cerrar sesión. Se corrigió el texto del SuperAdmin, que aún decía «emisión aún no implementada».
- **Correo de contacto fiscal** (`SunatConfig.contactEmail`, migración aditiva `20261207000000_sunat_contact_email`, vacío por defecto: no altera configuraciones existentes). Va en el XML (`cac:Contact`) si está cargado. Si no hay uno guardado, el formulario **sugiere** el del administrador de la cuenta, pero solo se guarda al pulsar Guardar; guardar sin indicar correo conserva el existente. Se guarda en minúsculas y se valida el formato.
- **Validaciones en el dominio** (no solo en la API): RUC de 11 dígitos con dígito verificador y razón social obligatoria (la indicada o, si no hay, la del negocio). No se tocan registros existentes: una configuración previa con datos incompletos sigue funcionando y solo se exige al volver a guardarla.
- **Despliegue sin depender del orden:** `loadFiscalFacts`, la lectura de series y el alta del comprobante usan columnas explícitas, de modo que **sincronizar, vender y vender con boleta siguen funcionando aunque la base aún no tenga la migración nueva** (verificado con el esquema anterior). Solo la pantalla SUNAT necesita la migración.

## Modo soporte: «Entrar como soporte» del SuperAdmin (2026-12-06)
- **Qué es:** el SuperAdmin entra a un negocio **activo** desde Cuentas (botón «Soporte», también en la ficha) para asistirlo —p. ej. cargar el .pfx y la clave SOL y probar en Beta— sin conocer la contraseña del cliente. No se crea ningún usuario ni se toca la contraseña de nadie.
- **Cómo se implementa:** la marca vive en la **fila de la sesión del servidor** (`Session.supportTenantId`, `supportStartedAt`, `supportExpiresAt`; migración aditiva `20261208000000_support_mode`, sin tocar la `20261207000000`). `authenticate` solo la respeta si el usuario es SuperAdmin; el negocio nunca viene del cliente, así que no se puede apuntar a otro editando la petición. Una sola cookie: salir de soporte limpia la marca y devuelve al panel con la misma sesión.
- **Límites:** caduca a las **2 h** (o antes si vence la sesión del SuperAdmin); si la cuenta se suspende o elimina durante el soporte, se cierra sola; cambiar de negocio cierra antes el anterior (nunca hay dos a la vez); cerrar sesión también cierra el soporte.
- **Permisos acotados** (`SUPPORT_PERMISSIONS`): configuración del negocio, sucursales, SUNAT y consulta (inventario, kárdex, reportes, alertas). **No** vende, no maneja caja ni stock, no crea ni cambia usuarios (no se deja una puerta de acceso) y no ve costos. No registra dispositivos (no consume series de comprobantes del cliente). No cambia la contraseña del SuperAdmin desde un negocio.
- **SUNAT en soporte:** puede cargar certificado, usuario y clave SOL, probar el certificado y editar el resto **sin volver a subir el .pfx ni la clave** (igual que el negocio). **No activa Producción** ni envía comprobantes a Producción: eso lo confirma el propio negocio; si el negocio ya está en Producción, el soporte puede seguir editando otros datos. `SUNAT_ALLOW_PRODUCTION` y la migración `20261207000000` no se tocaron.
- **Auditoría:** `support.start` y `support.end` (con motivo: manual, cambio de cuenta, cierre de sesión, caducidad o cuenta inactiva) quedan en la auditoría del negocio y del SuperAdmin; todo lo que el dominio ya audita (p. ej. `sunat.configure`) se marca automáticamente con `support: true` y el autor «correo (soporte)»; además cada **escritura** (`support.action`) y cada lectura de datos sensibles (`support.view`: SUNAT, configuración, usuarios, sucursales, reportes, compras) se registra **antes** de ejecutarse —no puede haber una acción sin constancia— guardando solo método y ruta, nunca el cuerpo (puede traer claves o certificados). Las lecturas comunes no se registran.
- **Interfaz:** banner fijo «Modo Soporte · estás en <negocio> como <correo> · termina a las <hora>» con «Salir de soporte» (su altura reserva el espacio también en celular); menú acotado, sin «Cerrar sesión», sin pestaña Usuarios ni «Cambiar mi contraseña». Al salir se borran del navegador los datos descargados del negocio (IndexedDB), para no dejar copias ni mezclar cuentas.
- **Pendiente:** el cliente no ve un historial de accesos de soporte (la auditoría es del SuperAdmin); no hay aviso previo al cliente ni consentimiento explícito; los registros solo se leen en `/super/auditoria`.

## Envío automático, anulación y notas de crédito (2026-12-07)

### Esquema (migración `20261209000000_sunat_cron_annulment`)
- `ElectronicDocument` admite el tipo `07` y deja de ser único por venta: la unicidad es por **origen** (`originKey`: `sale:`, `return:`, `void:`, `manual:`), que hace idempotente cada creación. Guarda la nota (referencia, motivo, líneas) y la anulación (`NONE → PENDING → SENT → DONE | FAILED`).
- Tablas nuevas `ElectronicBatch` y `ElectronicBatchLine` (RLS, sin `DELETE`, en el respaldo). `SunatConfig`: series de notas (`FC01`, `BC01`), `autoSend` (apagado) y estado de la tarea.
- **Aplicar antes que el código:** al encolar se escribe `originKey`.

### Envío
- **Facturas y sus notas:** `sendBill`. **Boletas y sus notas:** Resumen Diario (`sendSummary` → ticket → `getStatus`); *Enviar* en una boleta genera un resumen de una línea. Con proveedor PSE (`http`) todo va individual y no hay resúmenes ni bajas.
- El XML de un resumen o baja se firma una sola vez; si no se sabe si llegó se reenvían **los mismos bytes**, nunca se genera otro. Un resumen rechazado con varias líneas libera sus documentos para informarlos **por separado** (uno defectuoso no arrastra a los demás). Un resumen generado para un entorno no se envía si el emisor cambió a otro.

### Tarea programada
- `GET /api/cron/sunat`, público en la tabla de rutas pero exige `CRON_SECRET` (comparación en tiempo constante; sin secreto de 16+ caracteres responde 503). La respuesta solo trae contadores.
- Candado por negocio (`cronLockUntil`, 5 min) además de los candados e idempotencia de cada documento. Identidad `cron@sistema` con un único permiso, visible en auditoría. Respeta función del SuperAdmin, estado de la cuenta, entorno del negocio y `SUNAT_ALLOW_PRODUCTION` (sin cambios).
- El `autoSend` nace apagado. En soporte no se activa con Producción ni se registran correcciones en Producción.
- Una vez al día en `vercel.json` por el límite del plan Hobby. Las boletas del día quedan para el resumen del día siguiente.

### Anulación y corrección
- La **venta** es la que mueve stock, caja y crédito (anulación o devolución); los documentos fiscales nunca mueven inventario.
- Anulación: sin enviar → `VOIDED`; aceptado dentro de **7 días calendario desde la aceptación** → baja (factura) o resumen con estado 3 (boleta); fuera de plazo, baja rechazada o con notas previas → nota de crédito (por el total, o **solo por el saldo** con motivo 09). Devolución → nota 06 (total) o 07 (por ítem). Corrección manual de importe → nota 09, con tope en lo que queda por acreditar.
- Una nota solo se envía cuando su comprobante está aceptado y se descarta si este es rechazado.
- Errores en los datos del comprador: anular y volver a vender (no se emite el motivo 02).

### Corrección incidental
- La validación de vencimiento del crédito comparaba con la fecha UTC y, desde las 7 p. m. de Lima, rechazaba un vencimiento del mismo día.

### Fuentes y límites
- Plazo de baja: https://orientacion.sunat.gob.pe/3529-operatividad. Estructura de resumen y baja: plantillas de Greenter. Crons: documentación de Vercel.
- La factura, la boleta y la nota de crédito **validan contra el XSD oficial UBL 2.1**. El resumen y la baja usan esquemas propios de SUNAT que **no se validaron**; nada se ha probado contra SUNAT real.
- Pendiente: series por sucursal (hoy son por emisor), nota de débito, disparo automático al vender, aviso de plazos por vencer, representación impresa con QR, exoneradas/inafectas, moneda extranjera.

## Comprobante impreso, marca en el POS, errores de IA y rubro autopartes (2026-12-08)

### Comprobante
- La condición tributaria se decide en un solo lugar (`src/shared/receipt.ts`): interno (sin IGV ni QR), electrónico, pendiente, Beta, simulación, anulado o rechazado. La venta devuelve los datos fiscales (sin XML ni secretos) y *Ventas* los vuelve a leer.
- QR generado en el dispositivo: `RUC|tipo|serie|número|IGV|total|fecha|tipo doc|número doc|`.
- Cada boleta (y su nota) que va en un Resumen Diario guarda ahora su XML firmado y su hash. Antes de enviarse no hay hash.
- **Logo:** tabla `BusinessLogo` (migración `20261210000000_business_logo`, RLS, en el respaldo), data URL de hasta 200 000 caracteres, reducido en el navegador; se valida el contenido real y no se admite SVG. Tabla aparte para que sincronizar y vender no dependan de la migración.
- La referencia visual pedida («segunda imagen») no se recibió: se usó el formato habitual de ticket.

### Errores del escaneo con IA
- `aiFailure` separa saldo, clave, límite por minuto, modelo, tamaño y servicio caído, con la acción a tomar; el error técnico solo queda en el registro del servidor. Se mantiene la regla de no reintentar ni cambiar de modelo.
- Si el conteo previo de tokens no está disponible para el modelo (400/404/405/501), se reserva el peor caso (90 000) y se intenta la lectura.

### Rubro autopartes
- Rubro nuevo `autopartes` (categorías Repuestos, Lubricantes y fluidos, General; ninguna controla vencimiento). El SuperAdmin puede cambiar el rubro de una cuenta (auditado; no toca productos ni categorías existentes).
- Solo en autopartes: no se ofrecen lote ni vencimiento opcionales donde no hay control, el servidor ignora fechas sueltas (no crean lotes vencidos ni chocan), el producto nuevo preselecciona una categoría sin vencimiento y el reporte de vencidos considera solo productos con control. Los demás rubros no cambian.
- Cambio para todos: la categoría puede aplicar su ajuste de vencimiento a todos sus productos, y el escaneo indica a la IA que no confunda el vencimiento de pago con la caducidad.

## Factura en el punto de venta (2026-12-09)
- La emisión de facturas ya existía de extremo a extremo; faltaba evitar que una venta cobrada terminara como comprobante interno por datos corregibles. `invoiceProblem` (compartida) aplica en el POS las mismas reglas del servidor antes de cobrar: RUC con dígito verificador, razón social, líneas con importe y vencimiento futuro al crédito. El servidor sigue validando por su cuenta.
- La razón social es obligatoria también en el servidor (antes caía en «CLIENTE»). La boleta no cambia.
- La representación impresa y la reimpresión muestran la forma de pago (contado o cuotas), igual que el XML. *Ventas* muestra el comprobante electrónico de cada venta. Sin cambios de esquema.
- ~~No se pide dirección del adquirente~~ Reemplazado el 2026-12-14: ver «Datos fiscales en el comprobante».

## Teléfono en la boleta (2026-12-09)
- No existía teléfono del negocio ni de la sucursal (solo el del cliente). Tabla `ContactPhone` (migración `20261211000000_contact_phone`, RLS, en el respaldo; `branchId` vacío = negocio), aparte como el logo para no depender del orden de despliegue.
- Se imprime en boletas, facturas y comprobantes internos (`receiptPhone`; al principio solo en la boleta), con prioridad para el de la sucursal de la venta. La reimpresión usa el valor vigente, igual que logo y dirección.

## Autocompletado por RUC (2026-12-09)
- Orden: clientes del dispositivo, clientes del negocio en el servidor (la copia local solo trae los 500 más recientes) y un servicio externo **opcional** (`RUC_LOOKUP_URL` con `{ruc}`, `RUC_LOOKUP_TOKEN`). SUNAT no tiene API oficial; no se eligió proveedor ni se probó ninguno real. Se aceptan los formatos habituales (`razonSocial` o `nombre_o_razon_social`, en la raíz o en `data`). Caché de 10 min, 6 s de espera; si falla, se escribe a mano.
- Al proveedor solo se envía el RUC. Requiere permiso de venta y facturación habilitada.
- La consulta no pisa lo escrito a mano. El estado del contribuyente es informativo; la dirección que devuelve ahora sí se usa (ver «Datos fiscales en el comprobante», 2026-12-14).
- Al cobrar con factura se pueden corregir nombre, celular y correo del cliente (auditado `customer.update`). El documento de una ficha solo se completa si faltaba: otro RUC crea otro cliente.

## Editar y eliminar productos (2026-12-09)
- Permiso nuevo `product.edit`, solo del Administrador (no está en otros roles, no se concede por usuario ni en soporte). Editar un producto existente exige `catalog.manage` **y** `product.edit`; crear productos sigue solo con `catalog.manage`. **Cambio de comportamiento:** supervisor y almacén ya no pueden corregir productos existentes (sí crearlos).
- `POST catalog/products/:id/delete` elimina el producto con sus variantes solo si ninguna tiene ventas (ni sus comprobantes), movimientos de kárdex (incluido el stock inicial), traslados, ajustes, órdenes de importación ni reposiciones; si no, 409 con el detalle. Las referencias a variantes no tienen clave foránea en la base, así que la comprobación es explícita y ocurre bajo el candado del catálogo y el de todas las sucursales, para que no entre una venta en medio.
- El historial de precios (`PriceHistory`, `WholesalePriceHistory`) es de solo inserción: sus filas del producto eliminado permanecen sin producto. Queda auditoría `product.delete`.
- Una venta guardada sin conexión que incluya un producto eliminado después se rechaza al sincronizar, con aviso que conserva sus datos.
- El formulario de producto es un componente compartido (`ProductForm`): página `/app/producto` y ventana de edición del inventario.

## Consulta de RUC y DNI con cualquier proveedor (2026-12-09)
- Revisado el repositorio público `CodigoArtico/consulta-gratis-ruc-sunat-y-dni-reniec-codart-api`: es una aplicación Laravel sin datos propios que reenvía a `api-codart.cgrt.org/api/v1/consultas/{sunat/ruc|reniec/dni}/{número}` con `Authorization: Bearer` y devuelve `{success, result}` sin documentar los campos de `result`. Su sitio no publica documentación, términos, operador ni forma de obtener un token, y el repositorio expone un token ajeno en el código. **No se usa ese servicio ni ese token** y no se copió nada de él.
- El sistema no depende de un proveedor: `RUC_LOOKUP_URL` y `DNI_LOOKUP_URL` son plantillas HTTPS (`{ruc}`, `{dni}`, `{numero}`, `{token}`). El parser es tolerante: busca los campos en la raíz o en `data`/`result`, sin distinguir mayúsculas ni guiones, arma el nombre del DNI con nombres y apellidos y descarta respuestas de otro número. Los nombres de campo de cada proveedor **no están verificados**: hay que probar con el elegido.
- El token del DNI nunca viaja a un servidor distinto del configurado para él. Resiliencia: 6 s de espera, sin redirecciones, caché de 10 min, corte de 1 min tras 3 fallos seguidos y tope de 30 consultas por negocio y minuto. Cualquier fallo devuelve un aviso para escribir a mano; la venta no depende de la consulta.
- El DNI es dato personal: solo se envía el número al proveedor y no se guarda su respuesta (solo en memoria 10 min); el nombre se guarda en la ficha del cliente cuando se registra la venta.
- Con SUNAT habilitado, el autocompletado y la corrección de la ficha funcionan en factura, boleta y comprobante interno; lo escrito a mano no se pisa.

## Datos fiscales en el comprobante (2026-12-14)
- **Emisor:** razón social, RUC y domicilio fiscal se imprimen **rotulados** en boletas y facturas electrónicas (`receiptHeader`, `src/shared/receipt.ts`). El nombre comercial solo aparece si difiere de la razón social; el local se imprime aparte y no repite el domicilio fiscal. La razón social viene de Configuración → SUNAT y, si falta, del nombre del negocio; sin domicilio fiscal configurado la línea se omite. El comprobante interno no es tributario: muestra el nombre del negocio y no inventa razón social ni domicilio fiscal.
- **Cliente:** razón social (factura) o nombre, documento y **dirección**. La dirección es nueva: tabla `CustomerAddress` (migración `20261212000000_customer_address`, RLS, en el respaldo), aparte como el logo y el teléfono. Se escribe en el cobro, se autocompleta con la consulta de RUC/DNI y con el cliente registrado, y corregirla al cobrar la actualiza (auditado `customer.update`). Se imprime la vigente, también al reimprimir; **no va en el XML** (SUNAT no la exige al adquirente y así lo ya enviado no cambia).
- **Datos vacíos:** todo texto pasa por una sola normalización (sin `undefined`, `null` ni espacios), las líneas sin valor no se imprimen y sin cliente sale «CLIENTES VARIOS» sin dirección.
- **Tolerancia a la migración:** guardar o leer la dirección va dentro de `optional()` (un `SAVEPOINT`): si falta la tabla se omite solo ese paso y la venta se registra igual. Verificado con la tabla renombrada.

## Buscador del POS y rubro de perfumería (2026-12-15)
- **Qué ya existía:** `Product.brand` (opcional) y su visualización en el buscador y el carrito desde la entrega del 2026-12-08, pero como una etiqueta pequeña y, sin marca, «Sin marca». No había nada que distinguiera artículos con el mismo nombre y marca, el buscador cortaba en 12 resultados sin avisar y el inventario no mostraba la marca.
- **Sin cambios de esquema ni migración.** La marca, los atributos por variante (JSONB validado) y el stock mínimo ya existían; la perfumería usa los atributos dinámicos de siempre.
- **Presentación (`src/shared/catalog-display.ts`, reglas puras y probadas; componentes en `src/client/ui/products.tsx`):** `ItemTitle` (nombre + marca + atributos de la variante como etiquetas: «Sauvage · Dior · 100 ml · EDP») se usa en buscador, carrito e inventario; `StockTag` colorea «Sin stock», «Bajo · N» (≤ mínimo, solo si hay mínimo) y «Stock N», con el stock de la sucursal activa. Los artículos que se ven idénticos (mismo nombre, marca y atributos) muestran además el final de su código de barras. Una marca vacía, nula o con espacios sale como «Sin marca» (nunca `undefined`).
- **Búsqueda:** ahora también por nombre de categoría; las coincidencias cuyo nombre o marca empieza con lo escrito van primero (solo ordena, no excluye) y el límite sube a 20 con un aviso «Mostrando N de M» cuando hay más. Los filtros del inventario, la búsqueda por código/SKU, el lector y la cámara no cambian.
- **Formulario de producto:** la marca sugiere las ya registradas (`datalist`, evita «Dior» / «dior») y avisa, sin bloquear, si ya existe un producto con el mismo nombre y marca (probablemente falte una variante). El servidor no prohíbe duplicados: solo SKU y código de barras son únicos.
- **Rubro nuevo `perfumeria` («Perfumería y boutique»):** categorías iniciales Perfumes, Cosmética y cuidado personal, Ropa y General. Perfumes: concentración (Parfum, EDP, EDT, EDC, Body Mist) y presentación (10 a 250 ml) **por variante**; género y familia olfativa **por producto**. Todo opcional; sin vencimiento de partida. El rubro solo fija categorías iniciales: los negocios existentes pueden pedirle al SuperAdmin cambiar el rubro (con «agregar categorías») o crear la categoría ellos mismos. Las opciones son listas cerradas para que los datos queden consistentes; el negocio las edita en Categorías.
- **Demo:** `npm run db:seed:demo` agrega 9 variantes de 6 perfumes (marcas reales como nombres de ejemplo; un mismo perfume con varias concentraciones y presentaciones; una variante agotada y una con stock bajo) a la cuenta «Tienda Demo». Sigue siendo idempotente por SKU (`DEMO-PER-…`): en una demo ya creada, repetirlo solo añade lo que falta. Las alertas de bajo stock de la demo incluyen ahora `DEMO-PER-ACQ-EDT100` y `DEMO-PER-GGI-EDP50`.
- **Interfaz:** se afinaron la alineación del formulario de producto y el resumen «Cliente» del cobro. El comprobante impreso no cambió: su descripción de línea sigue siendo nombre y atributos, sin marca.

## Consulta RUC/DNI diagnosticable, modo camaleón y vencimientos (2026-12-15)

### Consulta de RUC y DNI (`src/server/domain/ruc.ts`)
- **Hallazgo:** contra apisperu.com el lector de campos ya funcionaba (probado con el RUC público de SUNAT: razón social, dirección y estado; el token como `Bearer` y como `?token=` responden igual). Lo que fallaba en producción eran causas de configuración que el sistema no explicaba: variables ausentes o con comillas pegadas en Vercel, token rechazado, cuentas sin la función SUNAT (la consulta no se intentaba y no avisaba) y un mensaje único «No se pudo consultar».
- **Lectura tolerante de las variables (`cleanEnvValue`):** quita comillas rectas o tipográficas, espacios y saltos de línea internos, BOM, un `NOMBRE=` repetido y el prefijo `Bearer ` del token. Se mantiene la regla de no enviar un token a un servidor distinto del configurado para él.
- **Motivos de fallo (`LookupCode`):** no configurada, URL inválida, token rechazado (HTTP 401/403 o un 200 con `success:false` que lo dice), cuota agotada (402/429 o mensaje de límite), no encontrado, sin datos, tiempo agotado (ahora 8 s) y servicio caído. Cada uno tiene su mensaje para quien cobra («… escribe la razón social») y, **solo si el usuario puede configurar el negocio**, una `hint` técnica (qué variable revisar); la pista nunca contiene el token. Un token rechazado o una cuota agotada también activan la pausa de 1 minuto tras 3 fallos, y la pausa conserva el motivo. El cobro siempre permite escribir a mano.
- **Quién puede consultar:** función SUNAT **o** el módulo nuevo `buyerLookup` («Consulta automática de RUC / DNI», apagado por defecto, lo activa el SuperAdmin). Las cuentas con SUNAT siguen igual. Sin ninguna de las dos, el servidor responde 403 y el cobro lo dice en lugar de quedarse callado. Permiso `pos.sell` sin cambios; el `tenantId` sale de la sesión.
- **Diagnóstico para el SuperAdmin:** `/super/consulta` muestra por cada servicio el servidor, si hay token y dónde se envía (sin exponerlo), los problemas y las correcciones automáticas, y «Probar ahora» hace una consulta real sin caché ni límites. Un nombre de DNI se muestra enmascarado.

### Modo camaleón: giro en texto libre (`src/shared/giro.ts`, `src/server/giro.ts`)
- **Alta y edición:** el formulario acepta el giro en texto libre y/o un rubro base (por defecto «Detectar según el giro escrito»). Si se elige un rubro, ese manda; si solo hay texto, se clasifica.
- **Clasificación:** palabras clave y sinónimos con puntaje (frases 3, palabras 2, ambiguas 1; prefijos con `*`, el resto por palabra completa para que «pan» no coincida con «paneles»). Con un resultado claro no se usa IA. Si no es claro y hay `ANTHROPIC_API_KEY`, se pregunta a Claude (modelo `AI_MODEL` si es de Claude o `claude-haiku-5-5`, una llamada de 30 tokens, 8 s, sin reintentos) y **solo se acepta una clave de la lista de rubros**. Sin IA, con error o con respuesta inválida se usa la mejor opción por palabras clave o, si no hay ninguna, comercio general: nunca bloquea el alta. Esta llamada no consume el límite de IA de ningún negocio (aún no existe el negocio); es del proveedor.
- **Rubros nuevos:** cuidado personal, pollería y carnes, panadería y pastelería, ferretería, bodega y minimarket, botica y farmacia, librería y útiles, electrónica y accesorios (se suman a los siete anteriores). Cada uno crea **solo** sus categorías (p. ej. cuidado personal: Cuidado facial, corporal, capilar, Higiene personal y Fragancias; pollería: Pollo entero, Presas y cortes, Menudencia, Congelados y Embutidos).
- **Capacidades por giro, sin cambio de esquema:** `tracksExpiry` por categoría (pollería, panadería, cuidado personal, botica y alimentos lo traen activo; ropa, calzado, joyería, ferretería, librería y electrónica no lo exigen) y días de aviso recomendados (`EXPIRY_DAYS`: 3 en pollería y panadería, 30 en bodega, 90 en cuidado personal, botica y perfumería; 30 por defecto). **Venta por peso:** atributo de producto «Venta» (`Por unidad` / `Por kg`) con **valor inicial** de la categoría (`AttributeDef.default`, opcional, compatible con las categorías existentes); el POS pide el peso en kg con pasos de 0,1 y precio por kg. Las cantidades ya admitían tres decimales.
- **Cambiar el giro de una cuenta (`setBusinessType`):** opciones independientes: agregar las categorías que falten, **reemplazar** (eliminar las categorías sin productos que no pertenecen al rubro nuevo; las que tienen productos se conservan siempre) y aplicar los días de aviso del rubro. Nunca toca productos. El resultado informa cuántas categorías se agregaron y eliminaron y cómo se reconoció el giro. Auditoría `account.create` / `account.business_type` con el texto escrito, el origen (elegido, palabras clave, IA o respaldo) y las palabras que decidieron.
- **El texto libre no se guarda en una columna** (evita una migración que dejaría sin login a quien despliegue el código antes que la migración): queda en la auditoría y el rubro resultante en `Tenant.businessType`. **Sin migraciones en esta entrega.**

### Vencimientos
- Ya existían: control por producto o categoría, lotes con fecha, FEFO, alertas en Inicio e Inventario y su activación por el SuperAdmin y por el negocio. Se agregó: lista de **días de aviso** en Configuración (3, 7, 15, 30, 60 y 90; si la cuenta tiene otro valor se conserva), días restantes y fecha en las alertas de Inicio, aviso «Vence en N d» o «Vencido hace N d» en el buscador y en cada línea del POS (y un resumen en el cobro; es una **advertencia, no bloquea la venta**), y un contador de vencidos y por vencer en el menú «Inicio» (calculado en el dispositivo, también sin conexión). Todo respeta los interruptores de alertas de la cuenta y solo aplica a productos que controlan vencimiento.

## Fecha, lote y aviso de vencimiento en el formulario de producto (2026-12-15)
- **Qué ya existía:** fecha y lote del stock inicial (solo visibles con una cantidad escrita y no explicaban por qué desaparecían), control por producto/categoría, alertas y días de aviso **del negocio** (Configuración). **Qué faltaba:** aviso propio por producto, y que se viera claro que la fecha va con el stock.
- **Aviso propio (`ProductExpiryAlert`, migración `20261213000000_product_expiry_alert`):** tabla aparte (`tenantId`, `productId`, `days` 1–365; RLS, `SELECT/INSERT/UPDATE/DELETE`, en el respaldo), como logo, teléfono y dirección del cliente: si falta la migración, guardar productos, vender y sincronizar siguen funcionando (`optional()` al guardar; la lectura devuelve `{}`) y solo no se guarda el aviso propio. Verificado en `tests/product-expiry.test.ts` renombrando la tabla. Sin fila = se usa `TenantSettings.expiryDaysAhead`. Se descartó una columna en `Product`: `Prisma` lee todas las columnas y desplegar antes de migrar rompería ventas y sincronización.
- **API:** `expiryAlertDays` en `catalog/products`: número 1–365 = aviso propio; `null` = usar el del negocio; ausente = no se toca. Solo con `tracksExpiry`; si el producto deja de controlar vencimiento se quita el aviso propio. Cada cambio se audita (`product.expiry_alert`, con valor anterior y nuevo). Eliminar el producto borra su aviso. La importación masiva no lo toca.
- **Una sola regla en servidor y dispositivo:** `AlertVariant.expiryDays` (`computeAlerts`) y `expiryDaysFor(view, productId)` (`Snapshot.expiryAlerts`, por id de producto). La usan Inicio (alertas y etiqueta), contador del menú, filtros del inventario, etiqueta del inventario, buscador y líneas del POS. Todo respeta los interruptores de alertas de la cuenta y funciona sin conexión.
- **Límite conocido:** la herramienta «vencimientos» del asistente de IA sigue usando los días del negocio (o los que pida la consulta): es de solo lectura dentro de una transacción `READ ONLY`, y una tabla ausente abortaría la consulta.
- **Formulario:** con «Controla fecha de vencimiento» aparece «Avisar antes de vencer» (por defecto «Como el negocio (N días)»; 3, 7, 15, 30, 60, 90 o el valor propio ya guardado). En variantes nuevas, **Vence** y **Lote** se ven siempre (con permiso de ingreso); Vence es obligatoria solo con stock inicial, y una fecha o lote sin stock **se rechaza con un mensaje** en lugar de descartarse. En un producto existente se listan sus lotes con existencias (solo lectura): agregar stock con otra fecha se hace en Ingreso.
- **Demo:** Head & Shoulders «Shampoo anticaspa» (375 y 700 ml, categoría Cuidado capilar) con aviso propio de 60 días: el lote de 375 ml vence en 45 días y figura «por vencer» aunque el negocio avise con 30. En una demo ya creada, `npm run db:seed:demo` lo agrega (idempotente por SKU `DEMO-HYS-…`) y también su aviso.

## Operación, caja, auditoría, reportes y puesta en marcha (2026-12-23)
**Sin migraciones nuevas** (la tabla `ProductExpiryAlert` de la entrega anterior sigue siendo opcional). Todo lo nuevo es código y reglas puras en `src/shared/`.

### Asistente de IA y vencimientos (`src/shared/expiry-query.ts`)
- La herramienta `vencimientos` aplica, en este orden: **1)** el rango que el usuario pide de forma explícita en su pregunta (`dias` > 0, vale para todos los productos), **2)** el aviso propio del producto, **3)** los días del negocio. Cada fila informa `diasAviso` y su `origenAviso` (`consulta`, `producto` o `negocio`) y `diasRestantes`.
- Devuelve el **desglose** (`resumen`: vencidos y por vencer) de las alertas activas. **Respeta los interruptores de la cuenta**: si «vencidos» o «por vencer» están apagados (por el proveedor o por el negocio) responde `activa: false` con un mensaje y no lista nada. `bajo_stock` no cambia.
- Los avisos propios se leen **antes** de abrir la transacción `READ ONLY` (`readExpiryAlerts`, que devuelve `{}` si falta la tabla): sin la migración usa los días del negocio y no falla. Sigue sin recibir `tenantId` del modelo.

### Carga masiva (`src/shared/import-rules.ts`, `src/server/domain/import.ts`)
- Columnas **opcionales y retrocompatibles**: `marca`, `lote`, `vence` (ya existían) y `aviso_vencimiento`. Los encabezados se normalizan (sin tildes, mayúsculas ni espacios) y admiten sinónimos («Fecha de vencimiento», «Número de lote», «Aviso de vencimiento (días)»…); las columnas `attr:` no se tocan. Las plantillas anteriores siguen funcionando.
- Fechas: `AAAA-MM-DD`, `DD/MM/AAAA` o `DD-MM-AAAA`, con calendario real y años 2000–2100. Aviso: solo **3, 7, 15, 30, 60 o 90**; vacío = hereda el del negocio (en un producto existente, vacío **no cambia nada**). Solo aplica a categorías con control de vencimiento.
- **Marca:** se limpian espacios y se unifica con la ya registrada si solo difiere en mayúsculas, tildes o espacios («dior », «DIOR» → «Dior»). Marcas distintas («Dior», «Diorella», «Dior Homme») nunca se funden. La primera grafía nueva del archivo queda como la de las filas siguientes. En un producto existente la marca **no se cambia** por esta vía (se avisa).
- **Errores vs advertencias:** una advertencia (marca unificada, fecha ya vencida, lote o fecha sin stock, aviso en categoría sin vencimiento, marcas o avisos distintos entre filas del mismo producto, falta la migración de avisos) **no impide importar**. Un **error en cualquier fila sigue cancelando todo el archivo** (decisión de la fase 3: todo o nada, sin importaciones a medias que dejen el catálogo inconsistente), pero cada fila queda explicada. El reporte trae `rowResults` por fila (`created`, `updated`, `stock`, `unchanged`, `error`), `warnings`, `summary` y los campos anteriores sin cambios.

### Filtros, etiquetas y rotación (`src/shared/catalog-filters.ts`, `src/shared/labels.ts`)
- Marca, categoría y estado de vencimiento (vigente, por vencer, vencido) en **Inventario** y en el buscador del **POS** (botón «Filtros») y de Etiquetas. El estado se calcula con un **índice por sucursal armado una sola vez** (un recorrido de saldos y lotes) en lugar de buscar por fila; con 3 000 variantes se arma y filtra en milisegundos. Usa el aviso propio del producto o el del negocio y solo se ofrece si hay alertas de vencimiento activas. Las marcas sugeridas salen del propio catálogo (misma marca con distinta grafía = una sola opción).
- **Rotación sugerida:** etiqueta visual para lotes por vencer, no bloquea ni cambia precios ni aplica descuentos (cualquier descuento sigue siendo una decisión explícita del cajero).
- **Etiquetas:** pueden llevar marca y «Lote … · Vence …» (el lote que vence primero con existencias en la sucursal; solo productos con control de vencimiento) y se pueden descargar como CSV con las mismas columnas. Son opciones de la impresión, no cambian la configuración del negocio.

### Caja y conciliación (`src/shared/cash-summary.ts`, `GET cash/:id/summary`)
- Resumen por turno: esperado, contado y **diferencia por medio de pago** (efectivo, Yape, Plin, tarjeta, transferencia; negativa = falta), estado (cuadra, falta, sobra, sin contar), ventas y total, **anuladas**, **pagos mixtos** (ventas pagadas con dos o más medios), abonos de crédito, vales aplicados y **comprobantes electrónicos pendientes o rechazados** del turno (`QUEUED`, `SENDING`, `IN_BATCH`, `ERROR`, `REJECTED`). Los reembolsos restan al medio pero no cuentan como ventas ni como mixtos.
- **Arqueo ciego intacto:** una caja abierta solo la resume quien tiene `cash.review`; una cerrada, su dueño o quien revisa. Otro negocio recibe 404. El cierre usa la misma función (`reconcile`) para la diferencia y el aviso al supervisor, y su resultado ahora incluye el detalle por medio.

### Reposición sugerida (`src/shared/restock-suggest.ts`)
- Cruza el **stock vendible** (sin lotes vencidos) con el mínimo y los lotes por vencer: motivos *agotado*, *solo queda stock vencido*, *en o bajo el mínimo* y *quedará bajo el mínimo al vencer lo próximo*. La sugerencia es hasta 2× el mínimo, sin pasar lo **vendible** del origen (los lotes vencidos de la bodega no se ofrecen). Respeta la sucursal activa; sin origen (sede única) no limita. Es una base de cálculo: el pedido sigue el flujo de traslados con aprobación.

### Auditoría de cambios sensibles (módulo `audit`, apagado)
- Nuevos eventos: `product.create`, `product.update` (campos y variantes cambiados) y `stock.in` (líneas, unidades y **lotes nuevos con su vencimiento**). Ya existían: `sale.void`, `sale.return`, `price.change`, `wholesale.change`, `product.delete`, `product.expiry_alert`, ajustes, cierre de caja y `account.features` (activación de módulos). **No existe edición de lotes** en el sistema: un lote se crea al ingresar y no se modifica; su alta queda en `stock.in`.
- Módulo `audit` (apagado por defecto, lo habilita el SuperAdmin) y permiso `audit.view` **solo del administrador**: `GET audit` y `/app/auditoria`. Solo muestra acciones de una lista, con un resumen armado campo por campo (`describeAudit`): **nunca el JSON crudo**. El proveedor aparece como «Proveedor del sistema» y el soporte como «Soporte del proveedor» (sin correos). Las acciones de soporte, SUNAT y sesión no se listan.

### Reportes y exportaciones (`src/shared/csv.ts`)
- Formato **CSV** en todos los reportes (`?format=csv`; BOM UTF-8, CRLF, comillas escapadas) y reportes nuevos: **ventas por categoría (rubro)**, **ventas por marca** (marcas que solo difieren en mayúsculas/tildes se suman bajo la grafía más vendida), **kárdex del periodo** (hasta 20 000 movimientos, con marca, lote y vencimiento) e **inventario por lote y vencimiento** (estado vencido / por vencer / vigente con el aviso propio o el del negocio). «Mermas y vencidos» suma la columna Marca.
- **Anti inyección de fórmulas:** una sola función (`safeCell`) para CSV y Excel: un texto que empieza (también tras espacios) con `=`, `+`, `-`, `@`, tabulación o retorno lleva un apóstrofo delante. Los números, incluidos los negativos, no se tocan.

### Puesta en marcha y estado de la cuenta
- **Checklist descartable** en Inicio (solo administrador): datos del negocio, categorías, primer producto y venta de prueba, con texto adaptado al rubro. Se calcula con datos del dispositivo; la venta de prueba la consulta `GET onboarding` (sin conexión queda pendiente). «Ocultar» se guarda en este dispositivo (`localStorage`, por usuario y negocio); se oculta solo al completarlo. No se muestra en modo soporte.
- **Estado de la cuenta:** tarjeta «Tu cuenta: funciones y módulos» en Configuración → Negocio (solo lectura: lo activo, lo no incluido y los límites) y resumen «Estado de la cuenta» en la ficha del SuperAdmin (usuarios activos vs. máximo, módulos activos, funciones y límites). Sigue sin haber planes: es el resumen de los interruptores de la cuenta (`src/shared/plan.ts`).

## Despliegue en Cloudflare Workers (2026-12-24)
Pedido del usuario: desplegar en Cloudflare Workers en lugar de Vercel. **Sin cambios de esquema ni de reglas de negocio.** La configuración de Vercel se conserva (`vercel.json` fija `npm run build:next`).

- **Por qué fallaba:** no existía configuración de Workers (`wrangler deploy` → «Missing entry-point») y `next build` produce un servidor de Node, no un Worker. Además, el adaptador exige Next ≥ 16.5.2 y el proyecto usaba 16.4.6.
- **Adaptador:** `@opennextjs/cloudflare` (+ `wrangler`, solo desarrollo); Next y `eslint-config-next` suben a 16.5.3. `npm run build` pasa a ser la compilación para Cloudflare; la de Node es `npm run build:next` (`scripts/build-next.mjs`).
- **Prisma:** Workers no permite compilar WebAssembly desde bytes. Un segundo generador (`runtime = "workerd"`, `src/generated/prisma-workerd`) se usa solo en la compilación de Cloudflare (alias en `next.config.ts`); pruebas, scripts y `next dev` siguen con el cliente de Node.
- **Tamaño del Worker:** el cargador de wasm de Turbopack hacía que Next trazara todo el proyecto y entraran herramientas de desarrollo (20 MB comprimidos). `outputFileTracingExcludes` (solo en esa compilación) lo deja en unos 5 MB. **Exige Workers Paid.** Si se agrega una dependencia de desarrollo pesada, revisar con `npx wrangler deploy --dry-run` desde una copia limpia sin archivos `.env` (en otra carpeta el bloqueo lo detiene).
- **Conexiones:** Workers no permite reutilizar sockets entre peticiones: en Workers hay un cliente Prisma **por petición** (cerrado con `after`), con Hyperdrive opcional (`src/server/db.ts`). En Node sigue un pool por proceso. RLS y `withTenant` no cambian.
- **Diferencias del runtime corregidas:** `fetch` con `redirect: 'error'` lanza en Workers (habría roto SUNAT directo y la consulta RUC/DNI) → `'manual'` y se rechaza el 3xx. `util.debuglog` está siempre activo (exceljs volcaba el contenido de los Excel en los registros) → se desactiva en `cloudflare/quiet-debuglog.ts`. El límite de intentos de inicio de sesión usa `cf-connecting-ip` (no falseable). Cabeceras de archivos estáticos en `public/_headers`.
- **Sin publicar variables incrustadas:** una compilación local mete los archivos `.env*` dentro del Worker (`next-env.mjs`). `scripts/check-worker-env.mjs`, como `build.command` de wrangler, detiene `deploy` y `versions upload` si hay alguna (falla cerrado; `dev` y `types` pasan). Límite: `--remote` sube código y no se detecta, así que no se usa. Se publica con Workers Builds (`git push`).
- **Cron:** `cloudflare/worker.ts` atiende el disparador `scheduled` y llama a `/api/cron/sunat` con `CRON_SECRET`.
- **Verificado** en el runtime real en local (`npm run preview`, PostgreSQL local): inicio de sesión, RLS y operaciones, SuperAdmin (alta, funciones, respaldo), certificado, firma y envío **simulado** de boleta, importación, Excel/PDF/CSV, cron y 90 peticiones simultáneas sin errores. **No probado:** un despliegue real, Neon con TLS desde Workers, Hyperdrive, SUNAT real, la consulta RUC/DNI contra el proveedor desde Workers, las llamadas de IA ni el consumo de CPU de importaciones grandes (el límite por defecto es 30 s).

## Menos CPU y menos espera en Workers (2026-12-24)
Tras un error 1102 de un cliente (límite de recursos: peticiones cortadas a los 10 ms de CPU, patrón del plan gratuito). **Ninguna de estas medidas deja las peticiones con base de datos por debajo de 10 ms: hace falta Workers Paid.** Medido en local: inicio de sesión ≈ 128 ms de CPU, `sync/pull` ≈ 42 ms, crear el cliente de Prisma ≈ 7 ms por petición. La memoria no era el problema.
- **Smart Placement:** la espera venía sobre todo de la distancia a la base (mediana 1,7 s con 55 ms de CPU). Sin medir aún en producción.
- **Pantallas como archivos estáticos:** `scripts/static-pages.mjs` (parte de `npm run build`). El SuperAdmin no se copia.
- **Sincronización (`syncDue`):** antes, cada 30 s y en cada cambio de pantalla se descargaba todo. Ahora: al abrir la pestaña o recargar, al reconectar, con «Sincronizar», tras enviar una operación, si hay pendientes o falló el último intento, si este navegador cambió algo (`api()` anota cada POST correcto) y, en reposo, cada 5 minutos y solo con la pestaña visible. El modo soporte sigue cada 30 s (comprueba su caducidad). **Cambio de comportamiento:** lo hecho en otro equipo (stock, precios, funciones habilitadas) tarda hasta 5 minutos en verse; el servidor sigue validando cada petición al momento.
- **Pendiente:** compartir el cliente de Prisma entre peticiones (con conexiones por petición). No se hace hasta probarlo en Workers.

## Vuelta a Vercel; Cloudflare Workers en pausa (2026-12-24)
Decisión del usuario tras los cortes por límite de CPU en Workers (error 1102, plan sin pago) y reactivar **Vercel Pro**. **Sin cambios de esquema ni de datos.**
- **Producción:** Vercel, con `npm run build:next` (`vercel.json`). Las funciones pasan de `iad1` a **`cle1`**, la zona de la base (`us-east-2`). Efecto sin medir.
- **Cloudflare se conserva inactivo** (no se revierte): `wrangler.jsonc` (incluido Smart Placement), `cloudflare/`, `open-next.config.ts`, `scripts/static-pages.mjs`, `scripts/check-worker-env.mjs` y los scripts `build`, `preview` y `deploy`. Vercel los ignora. El repositorio debe quedar desconectado de Workers Builds y sin cron allí.
- **Sigue valiendo en Vercel:** la sincronización espaciada (`syncDue`), Next 16.5.3, `fetch` con `redirect: 'manual'` y el generador de Prisma extra (solo se usa al compilar para Cloudflare).
- **Verificado antes de publicar:** `npm ci` y `npm run build:next` en Node 26 (el del proyecto en Vercel), pruebas y un recorrido local con `next start`. El despliegue en Vercel, pendiente.

## Comprobantes en PDF (2027-01-01)
Un cliente reportó que al compartir una boleta o factura solo salía texto: los botones de WhatsApp y correo eran enlaces con un resumen. **Sin cambios de esquema ni librerías nuevas** (`pdf-lib` y `bwip-js` ya estaban).

- **Un solo generador** (`src/shared/receipt-pdf.ts`), A4 o ticket de 80 mm, con las mismas reglas de emisor, cliente y condición tributaria que la pantalla. No consulta nada: recibe datos que ya pasaron por los permisos.
- **En el dispositivo** para el punto de venta y el historial (se carga bajo demanda, queda en la caché del service worker y funciona sin conexión). **En el servidor** para `GET sales/:id/pdf` (mismos permisos que ver la venta: sucursal y, sin reportes, solo las propias) y `GET sunat/documents/:id/pdf` (quien administra la facturación). El negocio sale de la sesión; otro negocio recibe 404.
- Un comprobante anulado antes de enviarse (`VOIDED`) no se imprime con número fiscal: el servidor responde 409 y se descarga como interno desde Ventas.
- **Compartir:** Web Share con el archivo, preparado antes del toque porque el navegador exige activación del usuario. Sin soporte, descarga y enlaces a WhatsApp o correo para adjuntarlo a mano. No existe servicio de correo, así que no se envía desde el servidor.
- **Sin módulo nuevo:** es parte del comprobante que ya controlan `pos` y `sunat` (como la exportación CSV en reportes).
- **Límites:** fuentes estándar (WinAnsi): emojis u otros alfabetos salen como «?». El PDF solo admite logo PNG o JPEG: un WEBP ya guardado se convierte al dibujar (ver abajo). La nota de crédito en PDF solo está en Comprobantes SUNAT. La marca del producto se toma del catálogo actual.

## Cierre de riesgos del PDF, bases remotas y correo (2027-01-01)
**Sin cambios de esquema.**

### Logo WEBP
- `pdfSafeLogo` (`src/server/images.ts`) lo convierte a PNG al generar el PDF en el servidor; el dispositivo ya lo hacía con canvas. No se reescribe lo guardado. Si la conversión falla, el PDF sale sin logo y queda un aviso en el registro.
- **Dependencia declarada:** `sharp` (Apache-2.0), que ya venía como opcional de Next. En la compilación para Cloudflare se sustituye por `cloudflare/no-sharp.ts` (es nativo): allí el logo WEBP se omitiría.

### Compartir
- `shareFile` (`src/client/share.ts`) distingue enviado, cancelado (`AbortError`, no hace nada), doble toque (`InvalidStateError`), sin soporte y fallo. Solo los dos últimos descargan el PDF y explican cómo adjuntarlo.

### Bases remotas
- `src/shared/db-target.ts`: toda base no local exige `CONFIRM_REMOTE_DB=<servidor>` escrito en la terminal (se lee antes de cargar los `.env`) para migraciones y escrituras de la CLI de Prisma (`prisma.config.ts`), `db:role`, `superadmin:create`, la semilla demo y las pruebas. `prisma generate` y el build no cambian. `npm run dev`/`start` solo avisan (`src/instrumentation.ts`).
- **Cambio de comportamiento:** migrar producción ahora pide esa confirmación. Las pruebas fijan además `DIRECT_URL` a la base de pruebas.

### Correo con el PDF adjunto
- **Doble llave:** módulo `mailReceipts` (nace apagado) y `MAIL_HTTP_URL`, `MAIL_HTTP_TOKEN`, `MAIL_FROM`. Sin ambas no hay botón ni envío.
- Rutas `GET mail`, `POST sales/:id/email` y `POST sunat/documents/:id/email`: permisos iguales a los del PDF, que se genera en el servidor. Prohibido en modo soporte. Auditoría `receipt.email` antes de enviar (con el destinatario) y tope de 100 por negocio y hora. Sin reintentos ni cola: es una acción en línea.
- Formato de Resend, sin librería; **no probado contra un proveedor real**.
