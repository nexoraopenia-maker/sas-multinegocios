# Manual de usuario

## Para todos

**Ingresar:** abre la dirección del sistema, escribe tu correo y contraseña. La primera vez te pedirá crear una contraseña nueva (mínimo 10 caracteres, con letras y números). Tras 5 intentos fallidos hay que esperar 15 minutos.

**Instalar como app:** en Chrome/Edge, menú → *Instalar aplicación*; en iPhone/iPad, Safari → *Compartir* → *Agregar a inicio*.

**Estado de conexión (arriba a la derecha):**

| Indicador | Significado |
|---|---|
| En línea | Todo sincronizado |
| Sincronizando | Enviando o descargando datos |
| N pendientes | Hay operaciones guardadas en este equipo por enviar |
| Sin conexión | Puedes seguir trabajando |
| N rechazadas | El servidor no aceptó alguna operación: tócalo para ver el motivo |

**Actualización de datos:** tus ventas y cambios se envían al momento. Lo que hacen otras cajas (stock, precios, permisos) llega solo en un máximo de 5 minutos; para verlo ya, toca el indicador de conexión → **Sincronizar**, o recarga la página.

**Trabajar sin internet**
- Antes, ingresa al menos una vez con conexión en ese equipo y esa sucursal.
- Funciona: vender, abrir y cerrar caja, ingresar mercadería, solicitar ajustes y conteos, pedir, enviar y recibir traslados, ver inventario y alertas.
- Necesita internet: iniciar sesión, crear o editar productos, carga masiva, aprobar, anular, devolver, usar vales, reportes, kárdex, asistente IA, enviar por WhatsApp o correo.
- **No borres los datos del navegador ni uses modo incógnito** si hay pendientes: se perderían.
- La sesión dura 7 días; conéctate al menos una vez dentro de ese plazo.

## Vendedor

1. **Caja → Abrir caja** con el efectivo inicial.
2. **Vender:** escanea con el lector, usa *Cámara*, o busca por nombre. Ajusta cantidades y descuentos (hay un máximo).
3. **Cobrar:** elige efectivo, Yape, Plin, tarjeta, transferencia o vale. Con *Pago mixto* combinas medios. En efectivo, anota lo recibido y se calcula el vuelto.
4. **Confirmar venta** e imprime (ticket o A4) o envía el **PDF** (ver *Comprobantes en PDF*).
5. En productos con vencimiento, el sistema toma primero el lote que vence antes; puedes elegir otro.
6. **Caja → Arqueo y cierre:** cuenta el dinero y anota el total de cada medio. La diferencia se muestra al cerrar.

Devoluciones y anulaciones las hace un supervisor.

## Supervisor

Todo lo del vendedor, además:
- **Devoluciones y anulaciones:** *Ventas* → toca el comprobante → *Devolución o cambio* o *Anular venta*. Marca *Dañado* si el producto no vuelve a la venta. Para un **cambio**: devuelve con reembolso *Vale* y cobra la venta nueva con ese código. Para devolver efectivo debe haber una caja abierta.
- **Ajustes, mermas y conteo:** crea solicitudes o **apruébalas/recházalas**. El stock cambia solo al aprobar. En un conteo, la diferencia se calcula contra el stock que había a la hora en que se contó.
- **Traslados:** (1) la sucursal que necesita **solicita**; (2) el supervisor de origen **aprueba**; (3) origen **registra el envío**; (4) destino **confirma la recepción**. Si llega menos, se registra el faltante y se genera un aviso.
- **Avisos:** revisa stock negativo, ventas por revisar, operaciones rechazadas, diferencias de caja y de traslados. Márcalos como resueltos.
- **Caja:** revisa los cierres y márcalos como revisados.
- **Inventario:** crea productos, carga masiva, etiquetas (cambiar precios de productos existentes es del administrador).
- **Reportes:** consulta y exporta a Excel o PDF.

## Administrador / Dueño

Todo lo anterior, además:
- **Configuración → Negocio:** nombre, RUC (opcional), pie de comprobante, descuento máximo del vendedor, días de aviso de vencimiento, qué alertas mostrar y formato de etiquetas.
- **Configuración → Sucursales:** el código (p. ej. `T02`) aparece en los comprobantes y no se puede cambiar.
- **Configuración → Usuarios:** crea usuarios con contraseña temporal, asigna rol y sucursales. A un vendedor puedes darle permisos extra (ingresar mercadería, traslados, ajustes, descuentos sin límite).
- **Categorías:** define atributos propios (talla, color, kilates, peso…) y si la categoría controla vencimiento.
- **Productos:** si dejas vacíos el SKU y el código de barras, se generan. El *stock mínimo* activa la alerta de bajo stock.
- **Carga masiva:** *Inventario → Carga masiva* → descarga la plantilla → valida → importa. Si hay un error, no se guarda nada.
- **Ingreso con QR:** en *Ingreso*, escanea el QR de la factura o boleta del proveedor. Se llenan RUC, número y total, y se impide registrarla dos veces. Los productos se agregan a mano o escaneando (el QR no trae el detalle).
- **Panel de inicio:** tarjetas de vencidos, por vencer y bajo stock; toca una para ver el listado.
- **Asistente IA** (si está activado): pregunta en lenguaje natural; solo consulta. Cada pregunta se responde por separado. Al agotar el límite se bloquea y aparece un aviso.
- **Panel de inicio** (con permiso de reportes): ventas de hoy y del periodo (7, 30 o 90 días), margen e inventario aproximados (con permiso de costos), ventas por día, ingresos recientes y movimientos. Necesita conexión; las alertas funcionan sin ella.
- **Escanear comprobante** (Ingreso → *Escanear con IA*; requiere el agente activado, permiso de ingreso e internet):
  1. Toma una foto o sube un JPG, PNG, WEBP o PDF (máximo 4 MB y 10 páginas).
  2. Revisa el borrador: datos del comprobante, producto de cada línea (los marcados «Sugerido» se deben verificar), cantidad, costo, lote y vencimiento. Puedes crear productos nuevos (con permiso de catálogo) u omitir líneas.
  3. Revisa si los costos incluyen IGV y pulsa *Confirmar ingreso*. Recién entonces cambia el inventario.
  4. Genera las etiquetas desde el aviso de confirmación.
  - Un comprobante ya ingresado (mismo RUC, tipo, serie y número) o un archivo ya usado se bloquea. El archivo original queda guardado como respaldo.
  - Cada lectura consume del mismo límite de IA que el asistente.
- **Módulos y botones:** cada negocio ve solo lo que el SuperAdmin le habilitó (ventas, caja, ingreso, ajustes, kárdex, reportes, carga masiva, panel de indicadores y escaneo con IA, además de traslados, asistente y SUNAT). Lo apagado desaparece del menú y el servidor lo rechaza aunque se escriba la dirección. Ni el administrador del negocio puede activarlo: se pide al proveedor.
- **Boleta y factura electrónicas:** al cobrar aparece *Comprobante* si tu cuenta tiene SUNAT. Requieren un certificado digital **vigente** (Configuración → SUNAT: archivo y contraseña). Sin él, las opciones aparecen deshabilitadas con el motivo y la venta sigue como comprobante interno; en caja y en inventario todo funciona igual. La factura necesita el RUC del cliente. El envío y las anulaciones se explican en *Comprobantes SUNAT*, más abajo.
- **Accesos rápidos:** abrir caja desde Vender, montos rápidos de apertura, crear sucursal desde Traslados, filtros de stock en Inventario y botones de reposición en las alertas.
- **SUNAT** (si está activado): las boletas y facturas se envían desde *Comprobantes SUNAT*.

## SuperAdmin (dueño del sistema)

- **Cuentas:** métricas globales y estado de sincronización de cada negocio.
- **Nueva cuenta:** nombre, rubro, correo (p. ej. `paul@admin.pe`) y contraseña inicial. Se crean la sucursal *Principal* y categorías según el rubro.
- **Dentro de una cuenta:**
  - *Módulos:* casillas por cuenta para habilitar o quitar funciones del negocio; los marcados «nuevo» nacen apagados.
  - *Funciones y límites:* alertas, multisucursal, agente IA (límite en US$ —1 por defecto— o en tokens), SUNAT, máximo de sucursales y usuarios. No hay planes.
  - *Consumo de IA:* detalle por consulta; *Reiniciar consumo* empieza de cero.
  - *Usuarios:* restablecer contraseñas.
  - *Estado:* suspender (corta las sesiones) o reactivar; generar y descargar respaldos; eliminar (pide escribir el nombre, respalda antes y no borra físicamente).
- **Modelos de IA:** precio por millón de tokens. Mantenlo actualizado: el límite en dólares depende de él.
- **Auditoría:** historial de tus acciones y de cambios sensibles.

Un equipo sin conexión se entera de una suspensión la próxima vez que se conecta.


## Roles, mayor/menor y crédito

- **Roles:** Administrador, Supervisor, Caja, Vendedor, Almacén y Reponedor. El reponedor consulta, escanea y pide reposición o mermas (las aprueba el supervisor); no tiene acceso a caja, SUNAT, precios ni costos.
- **Precio por mayor / caja** (lo habilita el SuperAdmin): en la ficha del producto fija el precio por mayor y la cantidad mínima. En Vender elige *Menor* o *Mayor / caja*; «+ Caja» suma la cantidad mínima.
- **Venta al crédito** (lo habilita el SuperAdmin): en el cobro elige *Crédito*, indica el cliente, la fecha de vencimiento y, si lo hay, lo entregado a cuenta. Los cobros se registran en *Cuentas por cobrar*; el efectivo entra a la caja abierta.
- **Finanzas** e **Importaciones** aparecen solo si el SuperAdmin los activa. Importaciones aún no incluye funciones.
- **Cupo de crédito:** en *Cuentas por cobrar* el administrador o supervisor fija el cupo de cada cliente (vacío = sin tope, 0 = sin crédito). Superarlo solo lo autoriza un supervisor. En el cobro puedes dividir el crédito en hasta 12 cuotas (cada 30 días).
- **Importación:** la plantilla incluye `precio_mayor` y `cantidad_minima_mayor` si tu cuenta tiene el precio por mayor; los archivos anteriores siguen sirviendo.
- **Reposición:** el reponedor usa *Reposición* para pedir a la bodega lo que está bajo su mínimo y reportar mermas; no ve precios ni costos.
- **Mora y abonos:** en Configuración → Crédito eliges si un cliente con cuotas vencidas solo genera un aviso o si se bloquean sus nuevas ventas al crédito (un supervisor puede autorizar). Cada abono paga primero la cuota más antigua; verás cada cuota como pagada, parcial, vencida o pendiente.
- **Importación de precios por mayor:** con un SKU o código existente, `precio_mayor` y `cantidad_minima_mayor` actualizan el precio de ese producto; la vista previa te dice cuántos productos se crean y cuántos precios cambian antes de guardar.
- **Reposición con una sola sucursal:** si el SuperAdmin habilita la reposición a góndola, el reponedor marca en un checklist lo que repuso al piso de venta; queda registrado sin mover stock.
- **Comprobantes SUNAT:** en *Comprobantes SUNAT* ves el estado de cada boleta o factura (en cola, aceptada, con observaciones, rechazada, error) y puedes enviar los pendientes o reintentar. Un comprobante aceptado o rechazado no se reenvía. Si el envío no está activado en el servidor, quedan en cola y la pantalla lo indica. Desde S/ 700 la boleta necesita el DNI o RUC del cliente.
- **Importaciones / Aduanas** (lo habilita el SuperAdmin): crea la orden con proveedor, DAM/DUA, FOB y gastos en soles; avanza el embarque hasta «Nacionalizado» y recíbela en almacén: el costo de cada producto incluye su parte de flete, seguro y derechos.
- **Certificado digital:** en Configuración → SUNAT elige tu archivo `.pfx`, escribe su contraseña y pulsa *Probar certificado* para ver titular, RUC y vigencia antes de guardar. Para cambiar otros datos no hace falta volver a cargarlo.
- **XML y constancia:** en *Comprobantes SUNAT* descarga el XML firmado y el CDR de cada comprobante y consérvalos. «BETA» o «SIMULADO» significan que no tiene valor tributario.
- **Escáner:** la cámara lee códigos de barras y QR. Si no lee, usa *Tomar foto del código* o escribe el código o el SKU. La cámara en vivo requiere `https://`.
- **Si no ves la pestaña SUNAT** en Configuración, la función no está activada para tu cuenta: pide al proveedor (SuperAdmin) que la active; aparecerá tras sincronizar o recargar. El correo de contacto fiscal se sugiere con el tuyo y se guarda al pulsar Guardar.

## Modo soporte (SuperAdmin)
1. En **Cuentas** pulsa **🛠️ Soporte** en la fila del negocio (solo cuentas activas), o en su ficha.
2. Se abre la aplicación del negocio con un banner fijo «Modo Soporte». Desde ahí puedes configurar SUNAT (certificado, clave SOL, series, Beta), el negocio y las sucursales. No puedes vender, mover stock, ni gestionar usuarios, y en Producción solo puede operar el propio negocio.
3. Pulsa **Salir de soporte** para volver al panel (el soporte también termina solo a las 2 horas, al cerrar sesión o si se suspende la cuenta).
4. **Auditoría** muestra `support.start`, `support.end`, `support.action` y `support.view`, con tu correo y la marca «(soporte)».

## Envío, anulación y corrección de comprobantes electrónicos
- **Envío:** pulsa *Enviar pendientes*, o marca *Configuración → SUNAT → Envío automático* para que se envíen cada mañana. Las facturas van una por una; las boletas se agrupan en un **Resumen Diario** (`RC-…`), que primero queda «pendiente de CDR» y luego aceptado o rechazado.
- **Estados:** Pendiente, Enviando, En resumen, Aceptado, Observado (aceptado con notas), Rechazado, Error (se reintenta o requiere revisión) y No enviado. El motivo aparece debajo de cada comprobante.
- **Anular:** anula la venta en *Ventas* (devuelve stock y dinero). Si el comprobante aún no salió, no se declara. Si SUNAT ya lo aceptó hace 7 días o menos, se envía la **Comunicación de Baja** (factura) o se informa como anulado en el Resumen Diario (boleta). Pasado ese plazo, o si ya tenía notas, se emite una **Nota de Crédito**.
- **Devolver:** registra la devolución en *Ventas*; la nota de crédito por lo devuelto se genera sola.
- **Corregir el importe sin devolución** (p. ej. un descuento posterior): botón *Nota de crédito* del comprobante. No mueve stock ni caja.
- **Error en los datos del cliente:** anula la venta y vuelve a registrarla con los datos correctos.
- Nada se borra: el comprobante original, sus notas, resúmenes, XML y constancias quedan guardados.

## Comprobante impreso, logo, búsqueda y rubro
- **Logo:** *Configuración → Negocio → Logo del comprobante* (PNG, JPG o WEBP; se reduce solo). Sin logo se imprime el nombre del negocio.
- **Comprobante:** si es boleta o factura electrónica muestra su número fiscal, RUC, IGV, QR y la leyenda de representación impresa; el valor resumen (hash) aparece al reimprimirlo después del envío. Si dice «COMPROBANTE INTERNO», «SIMULACIÓN» o «BETA», no tiene valor tributario. Una venta hecha sin conexión se imprime como interna; la electrónica se reimprime desde *Ventas* tras sincronizar.
- **Búsqueda al vender:** cada resultado muestra nombre, marca, precio, SKU, stock y datos del producto (p. ej. vehículo compatible).
- **Autopartes:** no se piden ni se guardan vencimientos salvo en productos con «Controla fecha de vencimiento». Si algunos quedaron marcados por error: *Categorías → Editar → Aplicar este ajuste de vencimiento a todos sus productos*.
- **Escaneo con IA:** si falla, el mensaje dice la causa (saldo, clave, modelo, límite) y siempre puedes registrar el ingreso a mano.

## Comprobantes en PDF

- **Dónde:** al terminar la venta, en *Ventas* (toca el comprobante) y en *Comprobantes SUNAT* (botón **PDF**, también para notas de crédito).
- **📤 Enviar PDF:** en celulares y tablets abre la hoja de compartir con el archivo adjunto; elige WhatsApp, correo u otra app y el contacto. Si el equipo no permite compartir archivos (muchas computadoras), el PDF se **descarga** y aparecen *Abrir WhatsApp* y *Abrir correo*: ahí tienes que **adjuntar el archivo descargado** (un enlace no puede adjuntarlo solo).
- **⬇️ Descargar PDF:** guarda el archivo con el número del comprobante, p. ej. `F001-00000004.pdf`.
- **Formato:** A4 (por defecto en facturas y notas) o ticket de 80 mm (por defecto en boletas y comprobantes internos); se cambia en la lista de formato.
- **✉️ Enviar por correo:** manda el PDF adjunto desde el sistema. Solo aparece si el proveedor activó el módulo y configuró el servicio de correo; necesita conexión y que la venta ya esté sincronizada.
- *WhatsApp (solo texto)* y *Correo (solo texto)* siguen disponibles para mandar un resumen sin archivo.
- En el punto de venta y en una venta ya abierta el PDF se genera en el equipo (funciona sin conexión, aunque enviarlo necesita internet). *Comprobantes SUNAT* necesita conexión.
- El PDF refleja el estado del momento («Pendiente de envío a SUNAT», «Aceptada por SUNAT», anulado…). Tras el envío vuelve a generarlo desde *Ventas* para incluir el valor resumen.

## Factura electrónica al vender
1. En *Cobrar*, elige **Factura electrónica** (requiere SUNAT habilitado, configurado y certificado vigente).
2. Se abren los *Datos de la factura*: **RUC** y **razón social**. Si el RUC es de un cliente registrado se rellenan razón social, celular y correo; si no, se consulta el servicio de RUC o DNI (si está configurado; también al escribir un DNI en boleta o comprobante interno). Todo se puede corregir a mano, y las correcciones quedan en la ficha del cliente. Un RUC mal escrito, un producto en S/ 0 o un crédito sin vencimiento futuro se avisan antes de cobrar.
3. La factura queda numerada (serie F001 o la que configures) y pendiente de envío: se envía desde *Comprobantes SUNAT* o con el envío automático. *Ventas* muestra su número y permite reimprimirla (tras el envío incluye el valor resumen).
- Sin conexión se imprime como comprobante interno; la factura se genera al sincronizar y se reimprime desde *Ventas*.
- No se puede convertir en factura una venta ya registrada: anúlala y vuelve a venderla.
- **Teléfono en los comprobantes:** *Configuración → Negocio → Teléfono en los comprobantes*. Puedes poner uno general y, si hay varias sucursales, uno propio para cada una. Sale en boletas, facturas y comprobantes internos. Al reimprimir se usa el número configurado en ese momento.

## Editar y eliminar productos (solo Administrador)
- En *Inventario*, el botón **Editar** de cada producto abre una ventana con todos sus datos (nombre, marca, categoría, SKU, códigos, precios, variantes). Al guardar, la ventana se cierra y el inventario sigue con tu búsqueda.
- Dentro de esa ventana está **Eliminar producto**, con confirmación. Solo se elimina si nunca tuvo ventas, comprobantes, compras ni movimientos de stock (incluido el stock inicial). Si ya tiene historial, el sistema lo explica: corrige su nombre o desactívalo para que no aparezca en las ventas.
- Los demás roles (supervisor, almacén, caja, vendedor, reponedor) y el modo soporte no ven estas acciones y el servidor las rechaza. Crear productos nuevos sigue como antes.

## Datos fiscales en boletas y facturas
- **Emisor:** el comprobante electrónico imprime «Razón social», «RUC» y «Domicilio fiscal» del negocio. Se toman de *Configuración → SUNAT* (razón social y domicilio fiscal); si no cargaste la razón social se usa el nombre del negocio, y si no cargaste el domicilio fiscal esa línea no aparece.
- **Cliente:** razón social o nombre, RUC o DNI y **dirección**. En *Cobrar*, el campo *Dirección* (en factura, *Dirección fiscal*) se rellena solo al consultar el RUC o al elegir un cliente registrado, y puedes corregirlo; queda guardado en su ficha.
- El comprobante interno no es boleta ni factura: no lleva domicilio fiscal. La dirección impresa es la vigente al imprimir.

## Buscar productos con marca y presentación
- Al buscar en **Vender** o en **Inventario**, cada resultado muestra el **nombre, la marca** (azul; «Sin marca» si no se registró) y la **concentración, presentación, talla…** de la variante, además del SKU, la categoría, el precio y el **stock** (verde normal, ámbar bajo el mínimo, rojo sin stock). Se busca por nombre, marca, categoría, SKU, código de barras o cualquier atributo («dior edp 100»).
- Si dos artículos son idénticos en nombre, marca y atributos, se muestra el final del código de barras para distinguirlos. Si aparece «Mostrando 20 de N», escribe la marca o la presentación.
- **Perfumería y boutique:** el SuperAdmin puede asignar ese rubro a una cuenta (Cuentas → rubro, con «agregar categorías»). La categoría Perfumes pide concentración (EDP, EDT, Parfum, EDC, Body Mist) y presentación (30 ml, 50 ml, 100 ml…) por variante, y género y familia olfativa por producto; ninguno es obligatorio. Para ofrecer otras opciones, edita la categoría en **Categorías**.
- Al crear un producto, la marca sugiere las ya usadas y se avisa si ya existe uno con el mismo nombre y marca: en ese caso agrega una variante en lugar de duplicarlo.

## Consulta automática de RUC y DNI al cobrar
- Al escribir un **RUC (11 dígitos)** o **DNI (8)** en «Cliente» del cobro, se rellenan la razón social o el nombre y la dirección, sin pisar lo que ya escribiste. Siempre puedes escribirlos a mano.
- Si no se completa, el cobro dice por qué: cuenta sin la consulta activada, consulta sin configurar, credencial rechazada, límite del proveedor agotado, documento no encontrado o servicio sin respuesta. El administrador ve además qué revisar.
- **SuperAdmin → Consulta RUC/DNI:** estado de las variables del servidor (sin mostrar tokens) y botón «Probar consulta». Para activarla a un negocio sin SUNAT, marca el módulo «Consulta automática de RUC / DNI» en su ficha.

## Giro del negocio, venta por peso y vencimientos
- **Nueva cuenta (SuperAdmin):** escribe el giro («venta de pollo», «cuidado personal», «panadería»…) y deja «Detectar según el giro escrito», o elige un rubro base (que manda sobre el texto). El sistema crea solo las categorías de ese giro, activa el control de vencimiento donde corresponde y fija los días de aviso recomendados. El mensaje de confirmación dice qué rubro reconoció y qué categorías creó.
- **Cuenta existente:** en su ficha, «Rubro y giro». Puedes agregar las categorías que falten, **reemplazar** (elimina las categorías sin productos que no son del rubro nuevo; nunca las que tienen productos) y aplicar los días de aviso recomendados.
- **Venta por peso:** en pollería, panadería y similares, el producto trae «Venta: Por kg»; en el POS se pide el peso en kg (pasos de 0,1) y el precio es por kg.
- **Vencimientos:** en Configuración elige con cuántos días de anticipación avisar (3, 7, 15, 30, 60 o 90). Verás los días restantes en Inicio, un contador en el menú, y una advertencia en el buscador y en la línea del POS si el producto está por vencer o vencido (no bloquea la venta).

### Fecha, lote y aviso de vencimiento en el producto
1. En **Inventario → Nuevo producto** marca «Controla fecha de vencimiento» (ya viene marcado en categorías como Cuidado capilar).
2. Elige **«Avisar antes de vencer»**: «Como el negocio» (lo de Configuración) o 3, 7, 15, 30, 60 o 90 días solo para ese producto.
3. En cada variante nueva indica **Vence** y, si quieres, **Lote**, junto con el **stock inicial**. Sin stock inicial déjalos vacíos: el sistema avisa si los llenas sin cantidad.
4. Al editar el producto ves sus lotes con existencias. Para agregar stock con otra fecha usa **Ingreso**.
5. El aviso aparece en Inicio (vencidos / por vencer), Inventario y Vender, también sin conexión.

## Filtros, etiquetas, caja, auditoría y reportes (2026-12-23)
- **Filtros:** en Inventario y en Vender (botón «Filtros») elige marca, categoría y estado de vencimiento (vigente, por vencer, vencido). «Rotación sugerida» marca los lotes por vencer: es solo una ayuda, no cambia el precio.
- **Carga masiva:** la plantilla incluye `marca`, `lote`, `vence` y `aviso_vencimiento` (3, 7, 15, 30, 60 o 90 días; vacío = el del negocio). Las advertencias no impiden importar; un error cancela todo el archivo y el reporte dice qué pasó con cada fila.
- **Etiquetas:** pueden incluir marca y lote/vencimiento; también se descargan en CSV.
- **Caja:** en «Resumen» de cada cierre (y en el turno abierto, para quien revisa cajas) ves efectivo, Yape, Plin, tarjeta y transferencia con su diferencia, los pagos mixtos, las anuladas y los comprobantes electrónicos pendientes.
- **Reposición:** muestra lo agotado, lo que solo tiene stock vencido y lo que quedará bajo el mínimo cuando venza lo próximo a vencer.
- **Auditoría** (si tu proveedor la activa): Menú → Auditoría. Anulaciones, cambios de precio, productos, ingresos de mercadería con lotes, ajustes, cierres de caja y módulos.
- **Reportes:** además de Excel y PDF hay CSV, y nuevos reportes de ventas por categoría y por marca, kárdex del periodo e inventario por lote y vencimiento.
- **Puesta en marcha:** en Inicio, un checklist corto para empezar. Puedes ocultarlo. En Configuración → Negocio ves qué funciones y módulos incluye tu cuenta.
