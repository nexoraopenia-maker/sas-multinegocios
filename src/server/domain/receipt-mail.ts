/**
 * Envío del PDF de un comprobante al correo del cliente. Los permisos sobre el comprobante son los del PDF
 * (`salePdf` / `documentPdf`); además exige el módulo (en la tabla de rutas), el servicio configurado y no estar en
 * modo soporte. Cada envío queda auditado y hay un tope por negocio.
 */
import { z } from 'zod';
import { audit } from '../audit';
import type { Ctx } from '../context';
import { lock, withTenant } from '../db';
import { AppError } from '../errors';
import { mailProvider } from '../mail/provider';
import { documentPdf, salePdf } from './receipt-pdf';

export const MAIL_PER_HOUR = 100;
export const mailInput = z.object({ to: z.string().trim().max(120).email('Escribe un correo válido'), format: z.enum(['a4', 'ticket']).optional() });
type MailInput = z.infer<typeof mailInput>;

export const mailStatus = (ctx: Ctx) => ({ enabled: !ctx.support && !!mailProvider() });

export const emailSale = (ctx: Ctx, saleId: string, input: MailInput) => deliver(ctx, () => salePdf(ctx, saleId, input.format), 'Sale', saleId, input.to);
export const emailDocument = (ctx: Ctx, docId: string, input: MailInput) => deliver(ctx, () => documentPdf(ctx, docId, input.format), 'ElectronicDocument', docId, input.to);

async function deliver(ctx: Ctx, render: () => ReturnType<typeof salePdf>, entity: string, id: string, to: string) {
  // El soporte asiste la configuración: no envía documentos de los clientes a ninguna dirección.
  if (ctx.support) throw new AppError('En modo soporte no se envían correos a los clientes del negocio.', 403, 'SUPPORT_RESTRICTED');
  const provider = mailProvider();
  if (!provider) throw new AppError('El envío por correo no está configurado.', 409, 'MAIL_NOT_CONFIGURED');
  const pdf = await render();
  // La constancia va antes del envío (cuenta también los intentos) y el candado evita pasar el tope en paralelo.
  await withTenant(ctx.tenantId, async (tx) => {
    await lock(tx, `mail:${ctx.tenantId}`);
    const sent = await tx.auditLog.count({ where: { tenantId: ctx.tenantId, action: 'receipt.email', createdAt: { gte: new Date(Date.now() - 3_600_000) } } });
    if (sent >= MAIL_PER_HOUR) throw new AppError('Se alcanzó el límite de correos por hora. Inténtalo más tarde o descarga el PDF.', 429, 'MAIL_LIMIT');
    await audit(tx, ctx, 'receipt.email', entity, id, { to, number: pdf.number });
  });
  await provider.send({
    to, subject: `${pdf.title} ${pdf.number} – ${pdf.business}`,
    text: `Hola,\n\nAdjuntamos tu ${pdf.title.toLowerCase()} ${pdf.number} en PDF.\n\n${pdf.business}`,
    attachment: { filename: pdf.name, content: pdf.data },
  });
  return { ok: true };
}
