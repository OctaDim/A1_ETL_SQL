import { randomUUID } from "node:crypto";
import nodemailer, { type SendMailOptions } from "nodemailer";
import { ensureOrigin, requireUser } from "./auth.ts";
import { getConfig, type Config } from "./config.ts";
import { HttpError, json, readRequestJson, record } from "./http.ts";
import { exportSource, loadReport, readScope } from "./report-data.ts";
import { renderCsv, renderPdf } from "./report-formats.ts";
import { translate, type Locale } from "../ui/translations.ts";
import type { ReportScope } from "../report-scope.ts";

type Confirmation = { login: string; scope: ReportScope; locale: Locale; recipient: string; expires: number };
const confirmations = new Map<string, Confirmation>();
const confirmFor = 5 * 60_000;
const maxConfirmations = 500;

function reportRecipient(config: Config, partner: string): string | undefined {
  const direct = config.partners[partner].reportEmail;
  if (direct) return direct;
  const configured = new Set([...config.users.values()]
    .filter((account) => account.partnerId === partner && account.email)
    .map((account) => account.email!));
  return configured.size === 1 ? configured.values().next().value : undefined;
}

function issueConfirmation(details: Omit<Confirmation, "expires">) {
  const now = Date.now();
  for (const [id, confirmation] of confirmations) {
    if (confirmation.expires <= now) confirmations.delete(id);
  }
  if (confirmations.size >= maxConfirmations) throw new HttpError(429, "Слишком много запросов. Повторите позже.");
  const id = randomUUID();
  confirmations.set(id, { ...details, expires: now + confirmFor });
  return id;
}

async function sendReport(smtp: NonNullable<Config["smtp"]>, confirmation: Confirmation, document: Awaited<ReturnType<typeof loadReport>>) {
  const isFileReport = confirmation.scope.kind === "file";
  const attachments: NonNullable<SendMailOptions["attachments"]> = [
    { filename: document.filename + ".csv", content: renderCsv(document), contentType: "text/csv; charset=utf-8" },
  ];
  if (isFileReport) {
    attachments.push({ filename: document.filename + ".pdf", content: await renderPdf(document), contentType: "application/pdf" });
  }
  const message = isFileReport ? "Отчёт приложен в форматах CSV и PDF." : "Отчёт приложен в формате CSV.";
  const transport = nodemailer.createTransport({
    host: smtp.host, port: smtp.port,
    secure: smtp.security === "implicit", requireTLS: smtp.security === "starttls", ignoreTLS: smtp.security === "none",
    auth: smtp.auth, connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 20_000,
    disableFileAccess: true, disableUrlAccess: true,
  });
  try {
    const outcome = await transport.sendMail({
      from: smtp.from, to: confirmation.recipient, subject: document.title,
      text: document.context + "\n\n" + translate(confirmation.locale, message),
      attachments,
    });
    if (outcome.accepted.length !== 1) throw new Error("Recipient was not accepted");
  } catch {
    throw new HttpError(502, "SMTP не подтвердил отправку письма.");
  }
}

export async function reportExport(request: Request) {
  ensureOrigin(request);
  const user = await requireUser(request);
  const input = await readRequestJson(request);
  if (!record(input)) throw new HttpError(422, "Проверьте параметры выгрузки.");
  const config = getConfig();
  if (input.action === "email-send" && typeof input.confirmation === "string") {
    const confirmation = confirmations.get(input.confirmation);
    if (!confirmation || confirmation.login !== user.login || confirmation.expires <= Date.now()) {
      throw new HttpError(409, "Подтверждение отправки истекло. Откройте окно отправки снова.");
    }
    const source = exportSource(user, confirmation.scope);
    if (!config.smtp || reportRecipient(config, source.partner) !== confirmation.recipient) {
      throw new HttpError(409, "Настройки отправки изменились. Откройте окно отправки снова.");
    }
    confirmations.delete(input.confirmation);
    await sendReport(config.smtp, confirmation, await loadReport(source, confirmation.scope, confirmation.locale));
    return json({ sent: true });
  }

  const scope = readScope(input.scope);
  const locale = input.locale;
  if (locale !== "ru" && locale !== "en") throw new HttpError(422, "Проверьте параметры выгрузки.");
  const source = exportSource(user, scope);
  if (input.action === "email-preview") {
    let confirmedScope = scope;
    if (scope.kind === "file") {
      const file = await source.metadata();
      confirmedScope = { ...scope, attemptId: scope.attemptId ?? file.latest_attempt ?? undefined };
    }
    const recipient = reportRecipient(config, source.partner);
    const missing = [...(!config.smtp ? ["smtp"] : []), ...(!recipient ? ["email"] : [])];
    if (missing.length || !recipient) return json({ available: false, missing });
    const confirmation = issueConfirmation({ login: user.login, recipient, locale, scope: confirmedScope });
    return json({ available: true, confirmation });
  }
  const extension = input.action;
  if (extension !== "pdf" && extension !== "csv") throw new HttpError(422, "Проверьте параметры выгрузки.");
  const document = await loadReport(source, scope, locale);
  const bytes = extension === "pdf" ? await renderPdf(document) : renderCsv(document);
  return new Response(new Uint8Array(bytes), { headers: {
    "Cache-Control": "no-store",
    "Content-Type": extension === "pdf" ? "application/pdf" : "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${document.filename}.${extension}"`,
    "X-Content-Type-Options": "nosniff",
  } });
}
