import { NextResponse } from 'next/server';
import { z } from 'zod';
import { operationSchema } from '@/shared/operations';
import { MAX_SCAN_BYTES } from '@/shared/purchase';
import { REPORTS, type ReportType } from '@/shared/reports';
import { askAgent } from '../ai/agent';
import { scanPurchase } from '../ai/purchase-scan';
import { changePassword, login, logout, SESSION_COOKIE, toSessionUser } from '../auth';
import { endSupport } from '../support';
import { withTenant } from '../db';
import { need } from '../context';
import { AppError, notFound } from '../errors';
import * as admin from '../domain/admin';
import { categoryInput, deleteProduct, productInput, saveCategory, saveProduct } from '../domain/catalog';
import { importProducts, importTemplate } from '../domain/import';
import { checkPurchase, purchaseFile } from '../domain/purchases';
import * as q from '../domain/queries';
import { emailDocument, emailSale, mailInput, mailStatus } from '../domain/receipt-mail';
import { documentPdf, salePdf } from '../domain/receipt-pdf';
import { processOperation, registerDevice, type OpResult } from '../domain/sync';
import { correctionInput, requestCorrection } from '../domain/fiscal-annul';
import { batchFile, listBatches, sendThenPoll } from '../domain/fiscal-batches';
import { assertCronSecret, runSunatCron } from '../domain/fiscal-cron';
import { lookupDocument } from '../domain/ruc';
import { dispatchPending, documentFile, listDocuments, sendDocument } from '../domain/fiscal-emit';
import { importOrderInput, listOrders, moveInput, moveOrder, saveOrder } from '../domain/imports';
import { creditLimitInput, financeSummary, importsStatus, setCreditLimit } from '../domain/credit';
import { dashboard } from '../reports/dashboard';
import { toCsvReport, toPdf, toXlsx } from '../reports/export';
import { buildReport } from '../reports/reports';
import { body, clientIp, type Route } from './http';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const file = (data: Buffer, type: string, name: string) =>
  new Response(new Uint8Array(data), { headers: { 'Content-Type': type, 'Content-Disposition': `attachment; filename="${name}"` } });

const date = z.string().date().optional();
/** Formato del PDF de un comprobante; sin indicarlo, A4 para facturas y notas y ticket para el resto. */
const pdfQuery = z.object({ format: z.enum(['a4', 'ticket']).optional() });
const range = z.object({ branchId: z.string().optional(), from: date, to: date, variantId: z.string().optional() });

export const routes: Route[] = [
  // ── Sesión ──
  { method: 'POST', path: 'auth/login', access: 'public', handler: async ({ req }) => {
    const input = await body(req, z.object({ email: z.string().max(120), password: z.string().max(200) }));
    const s = await login(input.email, input.password, clientIp(req.headers));
    const res = NextResponse.json({ role: s.role, mustChangePassword: s.mustChangePassword });
    res.cookies.set(SESSION_COOKIE, s.token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', expires: s.expiresAt });
    return res;
  } },
  { method: 'POST', path: 'auth/logout', access: 'public', handler: async ({ token }) => {
    await logout(token);
    const res = NextResponse.json({ ok: true });
    res.cookies.delete(SESSION_COOKIE);
    return res;
  } },
  { method: 'POST', path: 'auth/change-password', access: 'any', handler: async ({ req, token, auth }) => {
    if (auth.support) throw new AppError('Sal del modo soporte para cambiar tu contraseña de SuperAdmin.', 403, 'SUPPORT_RESTRICTED');
    const input = await body(req, z.object({ current: z.string().max(200), next: z.string().max(200) }));
    await changePassword(token, auth, input.current, input.next);
    return { role: auth.role };
  } },
  // Salir del modo soporte (cualquier sesión válida; sin soporte no hace nada).
  { method: 'POST', path: 'support/exit', access: 'any', handler: async ({ token, auth }) => endSupport(token, auth) },
  { method: 'GET', path: 'auth/me', access: 'any', handler: async ({ auth }) =>
    auth.ctx ? { user: toSessionUser(auth) } : { user: null, role: auth.role, mustChangePassword: auth.mustChangePassword } },

  // ── Sincronización ──
  { method: 'POST', path: 'sync/device', handler: async ({ req, ctx }) =>
    registerDevice(ctx, await body(req, z.object({ deviceKey: z.string().uuid(), branchId: z.string(), name: z.string().max(100) }))) },
  { method: 'POST', path: 'sync/push', handler: async ({ req, ctx }) => {
    const input = await body(req, z.object({ deviceKey: z.string().uuid(), pending: z.number().int().min(0).default(0), operations: z.array(operationSchema).max(50) }));
    const results: OpResult[] = [];
    let interrupted = false;
    // En orden: una venta depende de la apertura de caja que va antes.
    for (const op of input.operations) {
      try {
        results.push(await processOperation(ctx, input.deviceKey, op));
      } catch (e) {
        console.error(e);
        interrupted = true;
        break;
      }
    }
    await withTenant(ctx.tenantId, (tx) => tx.device.updateMany({
      where: { tenantId: ctx.tenantId, deviceKey: input.deviceKey },
      data: { lastSyncAt: new Date(), pendingCount: Math.max(0, input.pending - results.length) },
    }));
    return { results, interrupted };
  } },
  { method: 'GET', path: 'sync/pull', handler: async ({ ctx, query }) => q.buildSnapshot(ctx, query.branchId ?? '', query.deviceKey ?? '') },

  // ── Catálogo e inventario ──
  { method: 'POST', path: 'catalog/categories', handler: async ({ req, ctx }) => saveCategory(ctx, await body(req, categoryInput)) },
  { method: 'POST', path: 'catalog/products/:id/delete', handler: async ({ ctx, params }) => deleteProduct(ctx, params.id) },
  { method: 'POST', path: 'catalog/products', handler: async ({ req, ctx }) => saveProduct(ctx, await body(req, productInput)) },
  { method: 'GET', path: 'catalog/import-template', module: 'bulkImport', handler: async ({ ctx }) => file(await importTemplate(ctx), XLSX, 'plantilla-productos.xlsx') },
  { method: 'POST', path: 'catalog/import', module: 'bulkImport', handler: async ({ req, ctx }) => {
    if (Number(req.headers.get('content-length') ?? 0) > 4_000_000) throw new AppError('El archivo supera 4 MB', 413);
    const form = await req.formData();
    const upload = form.get('file');
    if (!(upload instanceof File) || upload.size > 4_000_000) throw new AppError('Adjunta un archivo .xlsx o .csv de hasta 4 MB');
    return importProducts(ctx, { file: Buffer.from(await upload.arrayBuffer()), filename: upload.name, branchId: String(form.get('branchId')), dryRun: form.get('dryRun') !== 'false' });
  } },
  { method: 'GET', path: 'inventory/kardex', module: 'kardex', handler: async ({ ctx, query }) => q.kardex(ctx, range.parse(query)) },

  // ── Comprobantes de compra ──
  { method: 'POST', path: 'purchases/scan', module: ['stockIn', 'purchaseScan'], handler: async ({ req, ctx }) => {
    const tooBig = new AppError('El archivo debe pesar como máximo 4 MB', 413, 'FILE_TOO_LARGE');
    if (Number(req.headers.get('content-length') ?? 0) > MAX_SCAN_BYTES + 100_000) throw tooBig;
    const form = await req.formData().catch(() => { throw new AppError('Adjunta un archivo'); });
    const upload = form.get('file');
    if (!(upload instanceof File)) throw new AppError('Adjunta un archivo JPG, PNG, WEBP o PDF');
    if (upload.size > MAX_SCAN_BYTES) throw tooBig;
    return scanPurchase(ctx, { branchId: String(form.get('branchId') ?? ''), data: Buffer.from(await upload.arrayBuffer()), fileName: upload.name });
  } },
  { method: 'GET', path: 'purchases/check', module: 'stockIn', handler: async ({ ctx, query }) => {
    const text = z.string().max(20).default('');
    return checkPurchase(ctx, z.object({ supplierRuc: text, docType: text, series: text, number: text }).parse(query));
  } },
  { method: 'GET', path: 'purchases/:id/file', module: 'stockIn', handler: async ({ ctx, params }) => {
    const f = await purchaseFile(ctx, params.id);
    return file(f.data, f.mimeType, encodeURIComponent(f.fileName));
  } },

  // ── Ventas y caja ──
  { method: 'GET', path: 'sales', module: 'pos', handler: async ({ ctx, query }) => q.listSales(ctx, range.parse(query)) },
  { method: 'GET', path: 'sales/:id', module: 'pos', handler: async ({ ctx, params }) => q.saleDetail(ctx, params.id) },
  { method: 'GET', path: 'sales/:id/pdf', module: 'pos', handler: async ({ ctx, params, query }) => { const f = await salePdf(ctx, params.id, pdfQuery.parse(query).format); return file(f.data, 'application/pdf', f.name); } },
  { method: 'GET', path: 'mail', module: 'mailReceipts', handler: async ({ ctx }) => mailStatus(ctx) },
  { method: 'POST', path: 'sales/:id/email', module: ['pos', 'mailReceipts'], handler: async ({ req, ctx, params }) => emailSale(ctx, params.id, await body(req, mailInput)) },
  { method: 'GET', path: 'vouchers/:code', module: 'pos', handler: async ({ ctx, params }) => q.findVoucher(ctx, params.code) },
  { method: 'GET', path: 'cash', module: 'cash', handler: async ({ ctx, query }) => q.cashSessions(ctx, range.parse(query)) },
  { method: 'GET', path: 'cash/:id/summary', module: 'cash', handler: async ({ ctx, params }) => q.cashSummary(ctx, params.id) },
  { method: 'POST', path: 'cash/:id/review', module: 'cash', handler: async ({ ctx, params }) => q.reviewCash(ctx, params.id) },
  { method: 'POST', path: 'customers/credit-limit', module: 'credit', handler: async ({ req, ctx }) => setCreditLimit(ctx, await body(req, creditLimitInput)) },
  { method: 'GET', path: 'finance/summary', module: 'finance', handler: async ({ ctx, query }) => financeSummary(ctx, z.object({ branchId: z.string().optional() }).parse(query).branchId) },
  { method: 'GET', path: 'imports/orders', module: 'imports', handler: async ({ ctx }) => listOrders(ctx) },
  { method: 'POST', path: 'imports/orders', module: 'imports', handler: async ({ req, ctx }) => saveOrder(ctx, await body(req, importOrderInput)) },
  { method: 'POST', path: 'imports/orders/:id/status', module: 'imports', handler: async ({ req, ctx, params }) => moveOrder(ctx, params.id, (await body(req, moveInput)).status) },
  { method: 'GET', path: 'imports/status', module: 'imports', handler: async ({ ctx }) => importsStatus(ctx) },
  { method: 'GET', path: 'notices', handler: async ({ ctx }) => q.listNotices(ctx) },
  { method: 'POST', path: 'notices/:id/resolve', handler: async ({ ctx, params }) => q.resolveNotice(ctx, params.id) },

  // ── Administración del negocio ──
  { method: 'GET', path: 'settings', handler: async ({ ctx }) => admin.getSettings(ctx) },
  { method: 'POST', path: 'settings', handler: async ({ req, ctx }) => admin.saveSettings(ctx, await body(req, admin.settingsInput)) },
  { method: 'GET', path: 'settings/logo', handler: async ({ ctx }) => ({ logo: await admin.readLogo(ctx) }) },
  { method: 'POST', path: 'settings/logo', handler: async ({ req, ctx }) => admin.saveLogo(ctx, await body(req, admin.logoInput)) },
  { method: 'GET', path: 'buyer/:number', module: 'pos', handler: async ({ ctx, params }) => lookupDocument(ctx, params.number) },
  // Ruta anterior: la usan pantallas ya cargadas hasta que se actualicen.
  { method: 'GET', path: 'ruc/:number', module: 'pos', handler: async ({ ctx, params }) => lookupDocument(ctx, params.number) },
  { method: 'POST', path: 'settings/phone', handler: async ({ req, ctx }) => admin.savePhone(ctx, await body(req, admin.phoneInput)) },
  { method: 'GET', path: 'branches', handler: async ({ ctx }) => admin.listBranches(ctx) },
  { method: 'POST', path: 'branches', handler: async ({ req, ctx }) => admin.saveBranch(ctx, await body(req, admin.branchInput)) },
  { method: 'GET', path: 'users', handler: async ({ ctx }) => admin.listUsers(ctx) },
  { method: 'POST', path: 'users', handler: async ({ req, ctx }) => admin.saveUser(ctx, await body(req, admin.userInput)) },
  { method: 'GET', path: 'sunat', handler: async ({ ctx }) => admin.getSunat(ctx) },
  { method: 'POST', path: 'sunat', handler: async ({ req, ctx }) => admin.saveSunat(ctx, await body(req, admin.sunatInput)) },

  { method: 'POST', path: 'sunat/certificate/inspect', handler: async ({ req, ctx }) => admin.inspectCertificate(ctx, await body(req, admin.inspectCertificateInput)) },
  { method: 'GET', path: 'sunat/documents', handler: async ({ ctx }) => listDocuments(ctx) },
  { method: 'GET', path: 'sunat/documents/:id/pdf', handler: async ({ ctx, params, query }) => { const f = await documentPdf(ctx, params.id, pdfQuery.parse(query).format); return file(f.data, 'application/pdf', f.name); } },
  { method: 'POST', path: 'sunat/documents/:id/email', module: 'mailReceipts', handler: async ({ req, ctx, params }) => emailDocument(ctx, params.id, await body(req, mailInput)) },
  { method: 'GET', path: 'sunat/documents/:id/xml', handler: async ({ ctx, params }) => { const f = await documentFile(ctx, params.id, 'xml'); return file(f.data, f.type, f.name); } },
  { method: 'GET', path: 'sunat/documents/:id/cdr', handler: async ({ ctx, params }) => { const f = await documentFile(ctx, params.id, 'cdr'); return file(f.data, f.type, f.name); } },
  { method: 'POST', path: 'sunat/documents/:id/send', handler: async ({ ctx, params }) => sendDocument(ctx, params.id) },
  { method: 'POST', path: 'sunat/dispatch', handler: async ({ ctx }) => dispatchPending(ctx) },
  { method: 'POST', path: 'sunat/documents/:id/correction', handler: async ({ req, ctx, params }) => requestCorrection(ctx, params.id, await body(req, correctionInput)) },
  { method: 'GET', path: 'sunat/batches', handler: async ({ ctx }) => listBatches(ctx) },
  { method: 'POST', path: 'sunat/batches/:id/retry', handler: async ({ ctx, params }) => sendThenPoll(ctx, params.id) },
  { method: 'GET', path: 'sunat/batches/:id/xml', handler: async ({ ctx, params }) => { const f = await batchFile(ctx, params.id, 'xml'); return file(f.data, f.type, f.name); } },
  { method: 'GET', path: 'sunat/batches/:id/cdr', handler: async ({ ctx, params }) => { const f = await batchFile(ctx, params.id, 'cdr'); return file(f.data, f.type, f.name); } },
  // Tarea programada (sin sesión): se autentica con CRON_SECRET.
  { method: 'GET', path: 'cron/sunat', access: 'public', handler: async ({ req }) => { assertCronSecret(req.headers.get('authorization')); return runSunatCron(); } },

  // ── Reportes y agente ──
  { method: 'GET', path: 'dashboard', module: 'dashboard', handler: async ({ ctx, query }) =>
    dashboard(ctx, z.object({ branchId: z.string().optional(), days: z.coerce.number().int().optional() }).parse(query)) },
  { method: 'GET', path: 'reports/:type', module: 'reports', handler: async ({ ctx, params, query }) => {
    if (!(params.type in REPORTS)) throw notFound('Reporte');
    const report = await buildReport(ctx, params.type as ReportType, range.parse(query));
    if (query.format === 'xlsx') return file(await toXlsx(report), XLSX, `${params.type}.xlsx`);
    if (query.format === 'csv') return file(toCsvReport(report), 'text/csv; charset=utf-8', `${params.type}.csv`);
    if (query.format === 'pdf') return file(await toPdf(report), 'application/pdf', `${params.type}.pdf`);
    return report;
  } },
  { method: 'GET', path: 'audit', module: 'audit', handler: async ({ ctx, query }) => q.listAudit(ctx, z.object({ from: date, to: date, action: z.string().max(60).optional() }).parse(query)) },
  // Puesta en marcha: solo cuenta si ya hubo alguna venta (no depende de ningún módulo).
  { method: 'GET', path: 'onboarding', handler: async ({ ctx }) => {
    need(ctx, 'settings.manage');
    return withTenant(ctx.tenantId, async (tx) => ({ sales: (await tx.sale.findFirst({ where: { tenantId: ctx.tenantId }, select: { id: true } })) ? 1 : 0 }), { readOnly: true });
  } },
  { method: 'POST', path: 'agent', handler: async ({ req, ctx }) =>
    askAgent(ctx, (await body(req, z.object({ question: z.string().trim().min(2).max(600) }))).question) },
];
