/**
 * En Workers, `util.debuglog` está SIEMPRE activo (no respeta NODE_DEBUG). Las librerías de streams que usa exceljs
 * (readable-stream) volcarían en los registros del Worker el contenido de los archivos Excel subidos o generados
 * (productos, nombres, precios). Se desactiva antes de cargar la aplicación. Debe importarse el primero.
 */
import util from 'node:util';

util.debuglog = (() => Object.assign(() => {}, { enabled: false })) as unknown as typeof util.debuglog;
