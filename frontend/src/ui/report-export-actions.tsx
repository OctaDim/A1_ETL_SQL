import { useId, useRef, useState } from "react";
import { reportFilename, type ReportScope } from "../report-scope";
import { BrowserError, postJson, requestJson } from "./client";
import { ErrorNotice, Modal, Notice } from "./components";
import { useI18n } from "./i18n";

type Preview = { available: false; missing: ("smtp" | "email")[] } | { available: true; confirmation: string };
type Format = "pdf" | "csv";
type SavePicker = (options: {
  suggestedName: string; types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<FileSystemFileHandle>;
type EmailDialog =
  | { step: "loading" }
  | { step: "confirm"; confirmation: string }
  | { step: "unavailable"; missing: ("smtp" | "email")[] }
  | { step: "sent" }
  | { step: "error"; error: Error };

function DiskIcon() {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 3h11l5 5v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" />
    <path d="M7 3v6h9V3M7 21v-8h10v8" />
  </svg>;
}

function MailIcon() {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <path d="m3.5 7 8.5 6 8.5-6" />
  </svg>;
}

export function ReportExportActions({ scope, disabled }: { scope: ReportScope; disabled?: boolean }) {
  const { locale, t } = useI18n();
  const exportId = useId();
  const exportPopup = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [downloadError, setDownloadError] = useState<Error>();
  const [browserDownload, setBrowserDownload] = useState<Format>();
  const [email, setEmail] = useState<EmailDialog>();
  const data = { locale, scope };
  const exportLabel = t(scope.kind === "files" ? "Выгрузить список" : "Выгрузить отчет");

  async function download(action: Format, useBrowser = false) {
    setDownloadError(undefined);
    const picker = (window as Window & { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
    if (!useBrowser && !picker) {
      setBrowserDownload(action);
      return;
    }
    setBusy(true);
    try {
      const suggestedName = reportFilename(scope) + "." + action;
      let destination: FileSystemFileHandle | undefined;
      if (!useBrowser && picker) {
        try {
          destination = await picker.call(window, {
            suggestedName,
            types: [{ description: action.toUpperCase(), accept: { [action === "pdf" ? "application/pdf" : "text/csv"]: ["." + action] } }],
          });
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") return;
          if (error instanceof DOMException && error.name === "SecurityError") {
            setBrowserDownload(action);
            return;
          }
          throw error;
        }
      }
      const response = await fetch("/api/bff/report-export", { ...postJson({ ...data, action }), cache: "no-store" });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new BrowserError(response.status, payload?.error ?? "Не удалось выгрузить отчёт.");
      }
      const blob = await response.blob();
      if (destination) {
        const file = await destination.createWritable();
        try {
          await file.write(blob);
          await file.close();
        } catch (error) {
          await file.abort().catch(() => {});
          throw error;
        }
        return;
      }
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = suggestedName;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      setDownloadError(error as Error);
    } finally {
      setBusy(false);
    }
  }

  async function preview() {
    setEmail({ step: "loading" });
    try {
      const result = await requestJson<Preview>("report-export", postJson({ ...data, action: "email-preview" }));
      setEmail(result.available ? { step: "confirm", confirmation: result.confirmation } : {
        step: "unavailable", missing: result.missing,
      });
    } catch (error) {
      setEmail({ step: "error", error: error as Error });
    }
  }

  async function send(confirmation: string) {
    setBusy(true);
    try {
      await requestJson("report-export", postJson({ action: "email-send", confirmation }));
      setEmail({ step: "sent" });
    } catch (error) {
      setEmail({ step: "error", error: error as Error });
    } finally {
      setBusy(false);
    }
  }

  const dismissible = email?.step !== "loading" && !busy;
  const missing = email?.step === "unavailable" ? email.missing : [];

  function choose(action: Format | "email") {
    exportPopup.current?.hidePopover();
    if (action === "email") void preview();
    else void download(action);
  }

  return <>
    <button className="button secondary small" type="button" disabled={disabled || busy} popoverTarget={exportId} data-ui-hint={t("Открывает варианты выгрузки в PDF, CSV и по электронной почте.")}>
      {exportLabel}
      <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor"
        strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="m2.5 4.5 3.5 3.5 3.5-3.5" />
      </svg>
    </button>
    <div ref={exportPopup} id={exportId} popover="auto" className="report-export-popover" role="group" aria-label={exportLabel}>
      <button className="button small" type="button" disabled={disabled || busy} onClick={() => choose("pdf")} data-ui-hint={t("Подготавливает PDF и предлагает выбрать место сохранения.")}><DiskIcon />PDF</button>
      <button className="button small" type="button" disabled={disabled || busy} onClick={() => choose("csv")} data-ui-hint={t("Подготавливает CSV для анализа и предлагает выбрать место сохранения.")}><DiskIcon />CSV</button>
      <button className="button small" type="button" aria-haspopup="dialog" disabled={disabled || busy}
        onClick={() => choose("email")} data-ui-hint={t("Проверяет настройки SMTP и адрес партнёра перед подтверждением отправки.")}><MailIcon />E-MAIL</button>
    </div>
    <ErrorNotice error={downloadError} />
    <Modal title={t("Выбор места сохранения")} open={browserDownload !== undefined} onClose={() => setBrowserDownload(undefined)}>
      <p>{t("Включите в настройках браузера запрос места сохранения для каждого файла. Затем нажмите «Скачать».")}</p>
      <div className="dialog-actions">
        <button type="button" className="button secondary" onClick={() => setBrowserDownload(undefined)} data-ui-hint={t("Закрывает диалог без скачивания.")}>{t("Отмена")}</button>
        <button type="button" className="button primary" data-ui-hint={t("Скачивает подготовленный файл через настройки загрузок браузера.")} onClick={() => {
          if (browserDownload) void download(browserDownload, true);
          setBrowserDownload(undefined);
        }}>{t("Скачать")}</button>
      </div>
    </Modal>
    <Modal title={t("Отправка отчёта по E-mail")} open={email !== undefined}
      onClose={() => { if (dismissible) setEmail(undefined); }}>
      {email?.step === "loading" && <Notice>{t("Проверяем настройки отправки…")}</Notice>}
      {email?.step === "unavailable" && <Notice>{t(missing.length === 2
        ? "Отправка невозможна. SMTP-сервер и e-mail партнёра не заданы в конфигурации."
        : missing.includes("smtp") ? "Отправка невозможна. SMTP-сервер не задан в конфигурации."
          : "Отправка невозможна. E-mail партнёра не задан в конфигурации.")}</Notice>}
      {email?.step === "confirm" && <p>{t(scope.kind === "files"
        ? "Список файлов будет отправлен на настроенный e-mail партнёра во вложении CSV."
        : "Отчёт по файлу будет отправлен на настроенный e-mail партнёра во вложениях CSV и PDF.")}</p>}
      {email?.step === "error" && <ErrorNotice error={email.error} />}
      {email?.step === "sent" && <Notice tone="success">{t("SMTP принял письмо к отправке.")}</Notice>}
      <div className="dialog-actions">
        <button type="button" className="button secondary" disabled={!dismissible} onClick={() => setEmail(undefined)} data-ui-hint={t("Закрывает окно. Для начала отправки требуется отдельное подтверждение.")}>
          {t(email?.step === "confirm" ? "Отмена" : "Закрыть")}
        </button>
        {email?.step === "confirm" && <button type="button" className="button primary" disabled={busy}
          onClick={() => send(email.confirmation)} data-ui-hint={t("Отправляет отчёт вложением на настроенный адрес партнёра.")}>{t(busy ? "Отправляем…" : "Подтвердить отправку")}</button>}
      </div>
    </Modal>
  </>;
}
