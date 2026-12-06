import { fiscalStatus, type FiscalFacts } from '@/shared/fiscal';
import type { Ctx } from '../context';
import type { Tx } from '../db';
import { AppError } from '../errors';

/** Lee si el negocio puede emitir comprobantes electrónicos. Nunca devuelve secretos. */
export async function loadFiscalFacts(tx: Tx, ctx: Ctx): Promise<FiscalFacts> {
  const config = await tx.sunatConfig.findUnique({ where: { tenantId: ctx.tenantId }, select: { certificateEnc: true, certificateExpiresAt: true } });
  return {
    enabled: ctx.features.sunat, configured: !!config, certificate: !!config?.certificateEnc,
    expiresAt: config?.certificateExpiresAt ? config.certificateExpiresAt.toISOString().slice(0, 10) : null,
  };
}

/** Punto de control para cualquier emisión fiscal (también la futura): sin certificado vigente, no se emite. */
export async function assertFiscalReady(tx: Tx, ctx: Ctx) {
  const status = fiscalStatus(await loadFiscalFacts(tx, ctx));
  if (!status.ready) throw new AppError(status.message, 409, 'FISCAL_BLOCKED');
  return status;
}
