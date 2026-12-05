/** Genera certificados .pfx desechables para las pruebas: no se guarda ninguna clave en el repositorio. */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import forge from 'node-forge';

export interface TestCertificate { base64: string; password: string; certificatePem: string }

export function makeCertificate(over: { ruc?: string | null; password?: string; from?: number; days?: number; algorithm?: '3des' | 'aes256'; name?: string } = {}): TestCertificate {
  const { ruc = '20100070970', password = 'clave-de-juguete', from = -1, days = 400, algorithm = 'aes256', name = 'EMPRESA DE PRUEBA SAC' } = over;
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'pkcs1', format: 'pem' }, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } });
  const key = forge.pki.privateKeyFromPem(privateKey);
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.setRsaPublicKey(key.n, key.e);
  cert.serialNumber = `01${randomBytes(8).toString('hex')}`;
  cert.validity.notBefore = new Date(Date.now() + from * 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + days * 86_400_000);
  const subject = [{ name: 'countryName', value: 'PE' }, { name: 'organizationName', value: name }, ...(ruc ? [{ shortName: 'OU', value: ruc }] : []), { name: 'commonName', value: name }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.sign(key, forge.md.sha256.create());
  const p12 = forge.pkcs12.toPkcs12Asn1(key, [cert], password, { algorithm });
  return { base64: Buffer.from(forge.asn1.toDer(p12).getBytes(), 'binary').toString('base64'), password, certificatePem: forge.pki.certificateToPem(cert) };
}
