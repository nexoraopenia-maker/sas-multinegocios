/**
 * Firma XMLDSig «enveloped» del comprobante con el certificado del negocio. La firma va dentro de
 * ext:ExtensionContent, cubre todo el documento (URI vacía) y usa C14N 1.0.
 * Por defecto RSA-SHA1, que es lo que usan las constancias de SUNAT y las bibliotecas de referencia en Perú;
 * SUNAT_SIGNATURE_ALGORITHM=sha256 cambia a RSA-SHA256.
 */
import { DOMParser } from '@xmldom/xmldom';
import { SignedXml } from 'xml-crypto';

const C14N = 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315';
const ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature';
const ALGORITHMS = {
  sha1: { signature: 'http://www.w3.org/2000/09/xmldsig#rsa-sha1', digest: 'http://www.w3.org/2000/09/xmldsig#sha1' },
  sha256: { signature: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256', digest: 'http://www.w3.org/2001/04/xmlenc#sha256' },
} as const;

export interface SignedResult { xml: string; hash: string }

export function signXml(xml: string, key: { privateKeyPem: string; certificatePem: string }, algorithm = process.env.SUNAT_SIGNATURE_ALGORITHM): SignedResult {
  const { signature, digest } = ALGORITHMS[algorithm?.toLowerCase() === 'sha256' ? 'sha256' : 'sha1'];
  const signer = new SignedXml({ privateKey: key.privateKeyPem, publicCert: key.certificatePem, signatureAlgorithm: signature, canonicalizationAlgorithm: C14N });
  signer.addReference({ xpath: '/*', uri: '', isEmptyUri: true, digestAlgorithm: digest, transforms: [ENVELOPED, C14N] });
  signer.computeSignature(xml, {
    prefix: 'ds', attrs: { Id: 'SignatureSP' }, existingPrefixes: { ds: 'http://www.w3.org/2000/09/xmldsig#' },
    location: { reference: "//*[local-name(.)='ExtensionContent']", action: 'append' },
  });
  const signed = signer.getSignedXml();
  // El «hash» del comprobante es el DigestValue de la firma.
  const hash = /<ds:DigestValue>([^<]+)<\/ds:DigestValue>/.exec(signed)?.[1];
  if (!hash) throw new Error('No se pudo firmar el XML');
  return { xml: signed, hash };
}

/** Verifica la firma de un XML con el certificado indicado (comprobación interna y pruebas). */
export function verifySignature(xml: string, certificatePem: string): boolean {
  const node = new DOMParser().parseFromString(xml, 'text/xml').getElementsByTagNameNS('http://www.w3.org/2000/09/xmldsig#', 'Signature')[0];
  if (!node) return false;
  const verifier = new SignedXml({ publicCert: certificatePem, getCertFromKeyInfo: () => null });
  verifier.loadSignature(node as unknown as Node);
  try { return verifier.checkSignature(xml); } catch { return false; }
}
