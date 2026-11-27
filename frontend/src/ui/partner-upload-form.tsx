import { useEffect, useRef, useState, type FormEvent } from "react";
import { partnerLabel, uploadPartnerFile, type AppResult, type UploadReceipt } from "./client";
import { AttentionValue, ErrorNotice, Icon, Status, Table, Timing } from "./components";

type UploadRow = {
  id: number;
  filename: string;
  size: number;
  sent: number;
  started: boolean;
  receipt?: AppResult<UploadReceipt>;
  error?: Error;
};

function ReceiptStatus({ row }: { row: UploadRow }) {
  if (row.error) return <ErrorNotice error={row.error} />;
  const receipt = row.receipt;
  if (!receipt) {
    if (!row.started) return "В очереди на отправку";
    return row.sent >= row.size ? "Ожидает подтверждения" : "Отправляется";
  }
  const partial = receipt.data.upload_complete === false;
  return <div className="actions">
    <strong>{partial ? "Принята часть файла" : "Файл принят"}</strong>
    <Status value={receipt.data.state} />
    <AttentionValue tone={partial ? "warning" : undefined}>HTTP {receipt.status}</AttentionValue>
    <Timing milliseconds={receipt.db_elapsed_ms} />
  </div>;
}

export function UploadForm({ partnerId, uploadPartners, choosePartner, demo, onReceived, onOpenReport }: {
  partnerId?: string;
  uploadPartners?: string[];
  choosePartner?: (partnerId: string) => void;
  demo: boolean;
  onReceived: () => void;
  onOpenReport?: (receipt: UploadReceipt, opener: HTMLButtonElement) => void;
}) {
  const [rows, setRows] = useState<UploadRow[]>([]);
  const [busy, setBusy] = useState(false);
  const batch = useRef<AbortController | null>(null);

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
    setBusy(true);
    setRows(files.map((file, id) => ({ id, filename: file.name, size: file.size, sent: 0, started: false })));
    input.value = "";

    function update(id: number, fields: Partial<UploadRow>) {
      if (!signal.aborted) setRows((previous) => previous.map((row) => row.id === id ? { ...row, ...fields } : row));
    }

    let received = false;
    try {
      for (const [id, file] of files.entries()) {
        if (signal.aborted) return;
        update(id, { started: true });
        try {
          const receipt = await uploadPartnerFile(file, {
            partnerId, signal, onProgress: (sent) => update(id, { sent }),
          });
          received = true;
          update(id, { receipt });
        } catch (error) {
          update(id, { error: error instanceof Error ? error : new Error("Загрузить файл не удалось.") });
        }
      }
    } finally {
      batch.current = null;
      if (!signal.aborted) {
        if (received) onReceived();
        setBusy(false);
      }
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
        { label: "Результат", cell: (row) => <ReceiptStatus row={row} /> },
        ...(onOpenReport ? [{ label: "Отчёт", cell: ({ receipt }: UploadRow) => receipt && (
          <button type="button" className="button small secondary"
            onClick={(event) => onOpenReport(receipt.data, event.currentTarget)}>Отчет по файлу</button>
        ) }] : []),
      ]} />
    </div>}
  </section>;
}
