/**
 * Lectura del certificado digital .pfx/.p12 (PKCS#12) del negocio: clave privada, certificado, titular, RUC y vigencia.
 * Se usa node-forge porque Node no permite extraer la clave privada de un PKCS#12. La clave nunca sale del servidor
 * ni se guarda descifrada: se abre en memoria solo para validar y firmar.
 */
import { X509Certificate } from 'node:crypto';
import forge from 'node-forge';
import { isValidRuc } from '@/shared/fiscal-docs';
import { todayISO } from '@/shared/stock';
import { AppError } from '../errors';

const bad = (message: string) => new AppError(message, 400, 'BAD_CERTIFICATE');

export interface CertificateInfo {
  /** Titular tal como figura en el certificado (CN). */
  holder: string;
  subject: string;
  issuer: string;
  serial: string;
  /** RUC encontrado en el titular (SUNAT exige que esté en el campo OU); null si no figura. */
  ruc: string | null;
  notBefore: Date;
  notAfter: Date;
  /** Último día de vigencia en hora de Perú (AAAA-MM-DD). */
  expiresAt: string;
}

export interface LoadedCertificate extends CertificateInfo {
  privateKeyPem: string;
  certificatePem: string;
}

const field = (dn: string, name: string) => dn.split('\n').filter((l) => l.startsWith(`${name}=`)).map((l) => l.slice(name.length + 1));

/** Busca el RUC primero en OU (donde SUNAT lo exige) y luego en otros campos habituales del titular. */
export function rucFromSubject(subject: string): string | null {
  for (const name of ['OU', 'organizationIdentifier', 'serialNumber', 'CN', 'O']) {
    for (const value of field(subject, name)) {
      const found = (value.match(/\d+/g) ?? []).find(isValidRuc);
      if (found) return found;
    }
  }
  return null;
}

export function loadCertificate(base64: string, password: string): LoadedCertificate {
  const raw = Buffer.from(base64, 'base64');
  // Un PKCS#12 es una secuencia ASN.1 DER: empieza con 0x30.
  if (raw.length < 100 || raw[0] !== 0x30) throw bad('El archivo no parece un certificado .pfx o .p12.');

  let p12: forge.pkcs12.Pkcs12Pfx;
  try {
    p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(raw.toString('binary')), false, password);
  } catch (e) {
    const detail = e instanceof Error ? e.message : '';
    if (/mac could not be verified|invalid password|bad decrypt|decrypt/i.test(detail)) throw bad('La contraseña del certificado no es correcta.');
    throw bad('El certificado no es válido o está dañado.');
  }

  const bags = (type: string) => p12.getBags({ bagType: type })[type] ?? [];
  const key = [...bags(forge.pki.oids.pkcs8ShroudedKeyBag), ...bags(forge.pki.oids.keyBag)].map((b) => b.key).find(Boolean) as forge.pki.rsa.PrivateKey | undefined;
  if (!key) throw bad('El archivo no contiene una clave privada RSA: exporta el certificado incluyendo la clave privada.');
  // De la cadena incluida, el certificado del titular es el que corresponde a la clave privada.
  const cert = bags(forge.pki.oids.certBag).map((b) => b.cert).find((c) => c && (c.publicKey as forge.pki.rsa.PublicKey).n?.equals(key.n));
  if (!cert) throw bad('El archivo no contiene el certificado que corresponde a la clave privada.');

  const certificatePem = forge.pki.certificateToPem(cert);
  const x509 = new X509Certificate(certificatePem);
  const bits = x509.publicKey.asymmetricKeyDetails?.modulusLength ?? 0;
  if (bits < 1024) throw bad('La clave del certificado es demasiado corta (mínimo 1024 bits).');
  const notBefore = new Date(x509.validFrom);
  const notAfter = new Date(x509.validTo);
  return {
    holder: field(x509.subject, 'CN')[0] ?? field(x509.subject, 'O')[0] ?? '',
    subject: x509.subject.split('\n').join(', '),
    issuer: field(x509.issuer, 'CN')[0] ?? field(x509.issuer, 'O')[0] ?? '',
    serial: x509.serialNumber,
    ruc: rucFromSubject(x509.subject),
    notBefore,
    notAfter,
    expiresAt: todayISO(notAfter),
    privateKeyPem: forge.pki.privateKeyToPem(key),
    certificatePem,
  };
}

/** Datos del certificado sin la clave privada (lo único que puede salir hacia el navegador). */
export function publicInfo(c: LoadedCertificate) {
  return { holder: c.holder, issuer: c.issuer, serial: c.serial, ruc: c.ruc, validFrom: todayISO(c.notBefore), expiresAt: c.expiresAt };
}

/** Comprueba que el certificado esté vigente ahora y corresponda al RUC emisor. Devuelve avisos no bloqueantes. */
export function assertUsableCertificate(c: CertificateInfo, ruc: string, now = new Date()): string[] {
  if (c.notAfter.getTime() < now.getTime()) throw bad(`El certificado ya venció (${c.expiresAt}): carga uno vigente.`);
  if (c.notBefore.getTime() > now.getTime()) throw bad(`El certificado todavía no está vigente (rige desde ${todayISO(c.notBefore)}).`);
  if (c.ruc && c.ruc !== ruc) throw bad(`El certificado pertenece al RUC ${c.ruc}, distinto del RUC emisor ${ruc}.`);
  const warnings: string[] = [];
  if (!c.ruc) warnings.push('El certificado no indica un RUC en su titular. SUNAT lo exige en el campo OU: confírmalo con quien te lo emitió.');
  const days = Math.floor((c.notAfter.getTime() - now.getTime()) / 86_400_000);
  if (days <= 30) warnings.push(`El certificado vence en ${days} día(s): renuévalo pronto.`);
  return warnings;
}
