/**
 * El PDF solo admite PNG y JPEG. Los logos guardados en WEBP (la app los reducía así cuando el PNG pesaba mucho) se
 * convierten al dibujar, sin tocar lo guardado y sin pedir que se vuelvan a subir.
 */
export async function pdfSafeLogo(logo: string, tenantId: string): Promise<string> {
  const webp = /^data:image\/webp;base64,(.+)$/.exec(logo);
  if (!webp) return logo;
  try {
    // Carga bajo demanda: es un módulo nativo y solo hace falta con un logo WEBP.
    const sharp = (await import('sharp')).default;
    const png = await sharp(Buffer.from(webp[1], 'base64'), { limitInputPixels: 4_000_000 }).png().toBuffer();
    return `data:image/png;base64,${png.toString('base64')}`;
  } catch (e) {
    // El comprobante se entrega igual; queda constancia de por qué salió sin logo.
    console.warn(`Logo WEBP sin convertir (negocio ${tenantId}): ${e instanceof Error ? e.message : e}`);
    return '';
  }
}
