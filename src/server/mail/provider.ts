/**
 * Envío de correo por una API HTTP. Está APAGADO salvo que las tres variables estén definidas; sin ellas la aplicación se
 * comporta como siempre. El cuerpo sigue el formato documentado por Resend (`POST /emails` con `from`, `to`, `subject`,
 * `text` y `attachments: [{ filename, content }]` en base64); otro proveedor necesitaría adaptar `send`.
 */
import { AppError } from '../errors';

export interface MailMessage { to: string; subject: string; text: string; attachment: { filename: string; content: Buffer } }
export interface MailProvider { send(message: MailMessage): Promise<void> }

const TIMEOUT_MS = 15_000;

/** null = no configurado (o configurado de forma insegura): nadie ve ni puede usar el envío. */
export function mailProvider(env: Record<string, string | undefined> = process.env): MailProvider | null {
  const [endpoint, token, from] = [env.MAIL_HTTP_URL?.trim(), env.MAIL_HTTP_TOKEN?.trim(), env.MAIL_FROM?.trim()];
  if (!endpoint || !token || !from) return null;
  let url: URL;
  try { url = new URL(endpoint); } catch { return null; }
  // El token y el comprobante solo viajan cifrados (http://localhost, para pruebas fuera de producción).
  const local = ['localhost', '127.0.0.1'].includes(url.hostname) && env.NODE_ENV !== 'production';
  if (url.protocol !== 'https:' && !local) return null;

  return {
    async send(message) {
      const failed = () => new AppError('No se pudo enviar el correo. Inténtalo de nuevo o descarga el PDF y adjúntalo.', 502, 'MAIL_FAILED');
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'manual',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from, to: [message.to], subject: message.subject, text: message.text,
            attachments: [{ filename: message.attachment.filename, content: message.attachment.content.toString('base64') }],
          }),
        });
      } catch (e) {
        console.warn(`Correo sin enviar: ${e instanceof Error ? e.name : 'error de red'}`);
        throw failed();
      }
      if (!res.ok) {
        // Solo el estado: la respuesta puede repetir direcciones.
        console.warn(`Correo rechazado por el proveedor: HTTP ${res.status}`);
        throw failed();
      }
    },
  };
}
