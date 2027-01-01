/**
 * En Workers no hay módulos nativos: este reemplazo evita empaquetar `sharp`. Al usarlo falla y quien lo llama
 * (`pdfSafeLogo`) entrega el PDF sin el logo WEBP, avisándolo en el registro.
 */
export default function sharp(): never {
  throw new Error('sharp no está disponible en Cloudflare Workers');
}
