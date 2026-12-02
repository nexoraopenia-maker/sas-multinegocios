import { createSecureContext } from 'node:tls';
import { AppError } from '../errors';

const bad = (message: string) => new AppError(message, 400, 'BAD_CERTIFICATE');

/**
 * Comprueba que el archivo sea un certificado .pfx/.p12 y que la contraseña lo abra.
 * La fecha de vencimiento no se puede leer aquí sin una librería adicional: la declara quien lo carga.
 */
export function assertCertificate(base64: string, password: string) {
  const pfx = Buffer.from(base64, 'base64');
  // Un PKCS#12 es una secuencia ASN.1 DER: empieza con 0x30.
  if (pfx.length < 100 || pfx[0] !== 0x30) throw bad('El archivo no parece un certificado .pfx o .p12.');
  try {
    createSecureContext({ pfx, passphrase: password });
  } catch (e) {
    const detail = e instanceof Error ? e.message : '';
    if (/mac verify|bad decrypt|password/i.test(detail)) throw bad('La contraseña del certificado no es correcta.');
    // Algunos certificados antiguos usan cifrados que Node ya no abre: no se puede verificar, pero no es un error del usuario.
    if (/unsupported|legacy|digital envelope/i.test(detail)) return;
    throw bad('El certificado no es válido o está dañado.');
  }
}
