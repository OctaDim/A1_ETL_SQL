import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from "react";
import { BrowserError, execute, partnerLabel, uploadPartnerFile, type AppResult, type UploadReceipt } from "./client";
import { AttentionValue, ErrorNotice, FilePicker, Icon, Modal, Notice, Table, Timing, statusLabel } from "./components";
import { FileStatus, type FileRow } from "./file-detail";
import { useI18n } from "./i18n";
import { useEndpoint } from "./query";
import type { Locale, Translate } from "./translations";

const STATUS_POLL_MS = 4000;
type FileChange = (file: FileRow, registered: boolean) => void;
type UploadLimits = {
  maxFileBytes: number;
  maxConcurrentUploads: number;
  maxConcurrentLargeUploads: number;
  largeFileThresholdBytes: number;
};

function formatByteLimit(bytes: number, locale: Locale, t: Translate) {
  const units = [[1024 ** 3, "ГиБ"], [1024 ** 2, "МиБ"], [1024, "КиБ"], [1, "Б"]] as const;
  const [factor, unit] = units.find(([size]) => bytes % size === 0) ?? units[3];
  return new Intl.NumberFormat(locale).format(bytes / factor) + " " + t(unit);
}

type UploadRow = {
  id: number;
  filename: string;
  size: number;
  sent: number;
  started: boolean;
  receipt?: AppResult<UploadReceipt>;
  file?: FileRow;
  error?: Error;
};

function processingState(receipt: UploadReceipt, file?: FileRow) {
  return file?.state ?? (receipt.state === "queued" ? "awaiting_registration" : receipt.state);
}

function uploadStatusLabel(row: UploadRow, t: Translate) {
  if (row.error) return t("Ошибка");
  if (row.receipt) return statusLabel(processingState(row.receipt.data, row.file), t);
  if (!row.started) return t("В очереди на отправку");
  return row.sent >= row.size ? t("Ожидает подтверждения") : t("Отправляется");
}

function transferPercent(row: UploadRow) {
  if (row.receipt && row.receipt.data.upload_complete !== false) return 100;
  return row.size ? Math.min(100, Math.floor(row.sent * 100 / row.size)) : 0;
}

function ProcessingStatus({ result, file, partnerId, onFileChange }: {
  result: AppResult<UploadReceipt>; file?: FileRow; partnerId?: string; onFileChange?: FileChange;
}) {
  const { t } = useI18n();
  const { file_id: fileId, upload_complete: complete } = result.data;
  const mayRead = Boolean(onFileChange);
  const publish = useEffectEvent((current: FileRow, registered: boolean) => onFileChange?.(current, registered));

  useEffect(() => {
    if (!mayRead) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let previousState: string | undefined;

    async function refresh() {
      try {
        const { data } = await execute<FileRow>("partner-file", { params: { file_id: fileId, limit: "1" }, partnerId, signal });
        if (signal.aborted) return;
        if (data.state !== previousState) {
          const registered = previousState === undefined;
          previousState = data.state;
          publish(data, registered);
        }
        if (data.state !== "pending") return;
      } catch (error) {
        if (error instanceof BrowserError && (error.status === 401 || error.status === 403)) return;
      }
      if (!signal.aborted) timer = window.setTimeout(refresh, STATUS_POLL_MS);
    }

    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [fileId, mayRead, partnerId]);

  const uploadComplete = file?.upload_complete ?? complete;
  const partial = uploadComplete === false || uploadComplete === 0;
  return <div className="actions">
    <strong>{partial ? t("Принята часть файла") : t("Файл принят")}</strong>
    <FileStatus state={processingState(result.data, file)}
      rejected={file?.rejected} corrected={file?.corrected} />
    <AttentionValue tone={partial ? "warning" : undefined}>HTTP {result.status}</AttentionValue>
    <Timing milliseconds={result.db_elapsed_ms} />
  </div>;
}

function ReceiptStatus({ row, partnerId, onFileChange }: { row: UploadRow; partnerId?: string; onFileChange?: FileChange }) {
  const { t } = useI18n();
  if (row.error) return <ErrorNotice error={row.error} />;
  if (row.receipt) return <ProcessingStatus result={row.receipt} file={row.file} partnerId={partnerId} onFileChange={onFileChange} />;
  return uploadStatusLabel(row, t);
}

export function UploadForm({ partnerId, uploadPartners, choosePartner, demo, onFileChange, onOpenReport }: {
  partnerId?: string;
  uploadPartners?: string[];
  choosePartner?: (partnerId: string) => void;
  demo: boolean;
  onFileChange?: FileChange;
  onOpenReport?: (receipt: UploadReceipt, opener: HTMLButtonElement) => void;
}) {
  const { locale, t } = useI18n();
  const { value: limits, error: limitsError } = useEndpoint<UploadLimits>("upload-limits");
  const [rows, setRows] = useState<UploadRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [missingFields, setMissingFields] = useState<string[]>([]);
  const [inputRevision, setInputRevision] = useState(0);
  const batch = useRef<AbortController | null>(null);
  const nextRowId = useRef(0);

  useEffect(() => () => batch.current?.abort(), []);

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (batch.current) return;
    const input = event.currentTarget.elements.namedItem("file");
    const files = input instanceof HTMLInputElement ? Array.from(input.files ?? []) : [];
    const missing: string[] = [];
    if (choosePartner && !partnerId) missing.push("Партнёр для загрузки");
    if (files.length === 0) missing.push("Файлы для ETL");
    if (missing.length > 0) {
      setMissingFields(missing);
      return;
    }

    const controller = new AbortController();
    batch.current = controller;
    const { signal } = controller;
    const entries = files.map((file) => ({ file, id: nextRowId.current++ }));
    setBusy(true);
    setRows((previous) => [
      ...entries.map(({ file, id }) => ({ id, filename: file.name, size: file.size, sent: 0, started: false })),
      ...previous,
    ]);
    setInputRevision((current) => current + 1);

    function update(id: number, fields: Partial<UploadRow>) {
      if (!signal.aborted) setRows((previous) => previous.map((row) => row.id === id ? { ...row, ...fields } : row));
    }

    try {
      for (const { id, file } of entries) {
        if (signal.aborted) return;
        update(id, { started: true });
        try {
          const receipt = await uploadPartnerFile(file, {
            partnerId, signal, onProgress: (sent) => update(id, { sent }),
          });
          update(id, { receipt });
        } catch (error) {
          update(id, { error: error instanceof Error ? error : new Error("Загрузить файл не удалось.") });
        }
      }
    } finally {
      batch.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }

  return <section className="surface upload-panel">
    <div className="surface-head"><h2>{t("Новая загрузка")}</h2></div>
    <form className="upload-form" noValidate onSubmit={(event) => void upload(event)}>
      {choosePartner && <label>{t("Партнёр для загрузки")}<select value={partnerId ?? ""} data-ui-hint={t("Выберите партнёра, от имени которого будут зарегистрированы файлы.")} required disabled={busy}
        onChange={(event) => { setRows([]); choosePartner(event.target.value); }}>
        <option value="">{t("Выберите партнёра")}</option>
        {uploadPartners?.map((id) => <option value={id} key={id}>{partnerLabel(id, demo)}</option>)}
      </select></label>}
      <FilePicker key={inputRevision} label={t("Файлы для ETL")} name="file" required multiple disabled={busy} />
      <button className="button primary" type="submit" aria-busy={busy} data-ui-hint={t("Отправляет выбранные файлы по очереди. Формат и строки проверит ETL после приёма.")}>
        <Icon name="upload" />{busy ? t("Отправляем…") : t("Загрузить файлы")}
      </button>
    </form>
    <Modal open={missingFields.length > 0} title={t("Заполните обязательные поля")} onClose={() => setMissingFields([])}>
      <Notice tone="warning">
        <ul className="upload-missing-fields">{missingFields.map((field) => <li key={field}>{t(field)}</li>)}</ul>
      </Notice>
      <div className="dialog-actions">
        <button type="button" className="button secondary" onClick={() => setMissingFields([])} data-ui-hint={t("Закрывает предупреждение, сохраняя выбранные поля формы.")}>{t("Закрыть")}</button>
      </div>
    </Modal>
    <p className="hint">
      {t("Файлы отправляются по порядку. ETL проверит формат и содержимое после приёма.")}
      {limitsError && <><br />{t("Не удалось получить текущие лимиты загрузки.")}</>}
    </p>
    {limits && <Notice tone="warning">
      {t("Для каждого партнёра размер одного файла — до {size}. Общий лимит одновременных загрузок на процесс сервиса — {total}. Из этих слотов файлы от {threshold} или с неизвестным размером могут занять до {large}.", {
        size: formatByteLimit(limits.maxFileBytes, locale, t),
        total: limits.maxConcurrentUploads,
        large: limits.maxConcurrentLargeUploads,
        threshold: formatByteLimit(limits.largeFileThresholdBytes, locale, t),
      })}
    </Notice>}
    {rows.length > 0 && <div className="upload-results">
      <Table label={t("Результаты загрузки")} rows={rows} rowKey={(row) => row.id} columns={[
        { label: t("Файл"), sort: (row) => row.filename, cell: (row) => <>
          <span className="upload-filename">{row.filename}</span>
          {row.receipt && <code className="file-id">{row.receipt.data.file_id}</code>}
        </> },
        { label: t("Передача"), sort: transferPercent, cell: (row) => {
          const percent = transferPercent(row);
          return <div className="upload-progress">
            <progress value={percent} data-ui-hint={t("Доля переданных байтов текущего файла. Статус его обработки показан отдельно.")} max={100} aria-label={t("Передача файла {filename}", { filename: row.filename })} /><span>{percent}%</span>
          </div>;
        } },
        { label: t("Результат"), sort: (row) => uploadStatusLabel(row, t), cell: (row) => (
          <ReceiptStatus row={row} partnerId={partnerId} onFileChange={onFileChange && ((file, registered) => {
            setRows((current) => current.map((entry) => entry.id === row.id ? { ...entry, file } : entry));
            onFileChange(file, registered);
          })} />
        ) },
        ...(onOpenReport ? [{ label: t("Отчёт"), cell: ({ receipt }: UploadRow) => receipt && (
          <button type="button" className="button small secondary"
            onClick={(event) => onOpenReport(receipt.data, event.currentTarget)} data-ui-hint={t("Открывает статус, попытки и результаты обработки этого файла.")}>{t("Отчет по файлу")}</button>
        ) }] : []),
      ]} />
    </div>}
  </section>;
}
