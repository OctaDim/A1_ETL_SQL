import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from "react";
import { BrowserError, execute, partnerLabel, uploadPartnerFile, type AppResult, type UploadReceipt } from "./client";
import { AttentionValue, ErrorNotice, Icon, Table, Timing } from "./components";
import { FileStatus, type FileRow } from "./file-detail";

const STATUS_POLL_MS = 4000;
type FileChange = (file: FileRow, registered: boolean) => void;

type UploadRow = {
  id: number;
  filename: string;
  size: number;
  sent: number;
  started: boolean;
  receipt?: AppResult<UploadReceipt>;
  error?: Error;
};

function ProcessingStatus({ result, partnerId, onFileChange }: {
  result: AppResult<UploadReceipt>; partnerId?: string; onFileChange?: FileChange;
}) {
  const [file, setFile] = useState<FileRow>();
  const { file_id: fileId, state: initialState, upload_complete: complete } = result.data;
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
          setFile(data);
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
    <strong>{partial ? "Принята часть файла" : "Файл принят"}</strong>
    <FileStatus state={file?.state ?? (initialState === "queued" ? "awaiting_registration" : initialState)}
      rejected={file?.rejected} corrected={file?.corrected} />
    <AttentionValue tone={partial ? "warning" : undefined}>HTTP {result.status}</AttentionValue>
    <Timing milliseconds={result.db_elapsed_ms} />
  </div>;
}

function ReceiptStatus({ row, partnerId, onFileChange }: { row: UploadRow; partnerId?: string; onFileChange?: FileChange }) {
  if (row.error) return <ErrorNotice error={row.error} />;
  if (row.receipt) return <ProcessingStatus result={row.receipt} partnerId={partnerId} onFileChange={onFileChange} />;
  if (!row.started) return "В очереди на отправку";
  return row.sent >= row.size ? "Ожидает подтверждения" : "Отправляется";
}

export function UploadForm({ partnerId, uploadPartners, choosePartner, demo, onFileChange, onOpenReport }: {
  partnerId?: string;
  uploadPartners?: string[];
  choosePartner?: (partnerId: string) => void;
  demo: boolean;
  onFileChange?: FileChange;
  onOpenReport?: (receipt: UploadReceipt, opener: HTMLButtonElement) => void;
}) {
  const [rows, setRows] = useState<UploadRow[]>([]);
  const [busy, setBusy] = useState(false);
  const batch = useRef<AbortController | null>(null);
  const nextRowId = useRef(0);

  useEffect(() => () => batch.current?.abort(), []);

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = event.currentTarget.elements.namedItem("file");
    if (!(input instanceof HTMLInputElement) || batch.current || (choosePartner && !partnerId)) return;
    const files = Array.from(input.files ?? []);
    if (!files.length) return;

    const controller = new AbortController();
    batch.current = controller;
    const { signal } = controller;
    const entries = files.map((file) => ({ file, id: nextRowId.current++ }));
    setBusy(true);
    setRows((previous) => [
      ...entries.map(({ file, id }) => ({ id, filename: file.name, size: file.size, sent: 0, started: false })),
      ...previous,
    ]);
    input.value = "";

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
    <div className="surface-head"><h2>Новая загрузка</h2></div>
    <form className="upload-form" onSubmit={(event) => void upload(event)}>
      {choosePartner && <label>Партнёр для загрузки<select value={partnerId ?? ""} required disabled={busy}
        onChange={(event) => choosePartner(event.target.value)}>
        <option value="">Выберите партнёра</option>
        {uploadPartners?.map((id) => <option value={id} key={id}>{partnerLabel(id, demo)}</option>)}
      </select></label>}
      <label>Файлы для ETL<input type="file" name="file" required multiple disabled={busy} /></label>
      <button className="button primary" type="submit" disabled={busy || Boolean(choosePartner && !partnerId)}>
        <Icon name="upload" />{busy ? "Отправляем…" : "Загрузить файлы"}
      </button>
    </form>
    <p className="hint">Файлы отправляются по порядку. ETL проверит формат и содержимое после приёма.</p>
    {rows.length > 0 && <div className="upload-results">
      <Table label="Результаты загрузки" rows={rows} rowKey={(row) => row.id} columns={[
        { label: "Файл", cell: (row) => <>
          <span className="upload-filename">{row.filename}</span>
          {row.receipt && <code className="file-id">{row.receipt.data.file_id}</code>}
        </> },
        { label: "Передача", cell: (row) => {
          const complete = row.receipt && row.receipt.data.upload_complete !== false;
          const percent = complete ? 100 : row.size ? Math.min(100, Math.floor(row.sent * 100 / row.size)) : 0;
          return <div className="upload-progress">
            <progress value={percent} max={100} aria-label={"Передача файла " + row.filename} /><span>{percent}%</span>
          </div>;
        } },
        { label: "Результат", cell: (row) => <ReceiptStatus row={row} partnerId={partnerId} onFileChange={onFileChange} /> },
        ...(onOpenReport ? [{ label: "Отчёт", cell: ({ receipt }: UploadRow) => receipt && (
          <button type="button" className="button small secondary"
            onClick={(event) => onOpenReport(receipt.data, event.currentTarget)}>Отчет по файлу</button>
        ) }] : []),
      ]} />
    </div>}
  </section>;
}
