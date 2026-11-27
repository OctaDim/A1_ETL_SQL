import { useState, type FormEvent } from "react";
import { apiDateRange, defaultReportDateRange, formatTime } from "./calendar";
import { can, execute, partnerLabel, type AppResult, type Params, type PartnerChoices, type User } from "./client";
import { AttentionValue, ErrorNotice, Icon, Notice, Pager, RejectedCount, Status, Table, Timing, type Column } from "./components";
import { DateFilter } from "./date-picker";
import { callColumns, FileDetail, FileStatus, PAGE_SIZE, type AttemptRow, type CallRow, type FileRow } from "./file-detail";
import { JsonValues } from "./json-values";
import { useEndpoint, useOperation } from "./query";
import { useDetailSelection } from "./use-detail-selection";

type UploadReceipt = { file_id: string; state: string; upload_complete?: boolean };

function UploadForm({ onReceived, partnerId, uploadPartners, choosePartner, demo }: {
  onReceived: (receipt: AppResult<UploadReceipt>, filename: string) => void;
  partnerId?: string;
  uploadPartners?: string[];
  choosePartner?: (partnerId: string) => void;
  demo: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error>();

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const file = new FormData(form).get("file");
    if (!(file instanceof File) || !file.name) return;
    setError(undefined);
    setBusy(true);
    try {
      const result = await execute<UploadReceipt>("partner-upload", { file, partnerId });
      onReceived(result, file.name);
      const fileInput = form.elements.namedItem("file");
      if (fileInput instanceof HTMLInputElement) fileInput.value = "";
    } catch (error) {
      setError(error instanceof Error ? error : new Error("Загрузить файл не удалось."));
    } finally {
      setBusy(false);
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
      <label>Файл для ETL<input type="file" name="file" required /></label>
      <button className="button primary" type="submit" disabled={busy || Boolean(choosePartner && !partnerId)}>
        <Icon name="upload" />{busy ? "Отправляем…" : "Загрузить файл"}
      </button>
    </form>
    <p className="hint">ETL проверит формат и содержимое после приёма файла.</p>
    <ErrorNotice error={error} />
  </section>;
}

type SelectFile = (id: string, opener: HTMLButtonElement) => void;

function fileColumns(onSelect: SelectFile, selected?: string | null): Column<FileRow>[] {
  return [
    { label: "Файл", cell: (row) => <button type="button" className="text-button file-link"
      aria-pressed={selected === undefined ? undefined : selected === row.file_id}
      onClick={(event) => onSelect(row.file_id, event.currentTarget)}>
      {row.filename}<Icon name="chevron" />
    </button> },
    { label: "Получен", cell: (row) => formatTime(row.received_at) },
    { label: "Статус", cell: (row) => <FileStatus state={row.state} rejected={row.rejected} /> },
    { label: "ID последней обработки", numeric: true, cell: (row) => row.latest_attempt ?? "—" },
    { label: "Размер, Б", numeric: true, cell: (row) => row.byte_count },
  ];
}

export function Partners({ user, demo }: { user: User; demo: boolean }) {
  const [range, setRange] = useState(defaultReportDateRange);
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const { selection: selected, setSelection, headingRef, close } = useDetailSelection();
  const [receipt, setReceipt] = useState<{ result: AppResult<UploadReceipt>; filename: string }>();
  const [chosen, setChosen] = useState("");
  const uploadAll = can(user, "partner.upload_all");
  const partners = useEndpoint<PartnerChoices>("partners", { enabled: uploadAll });
  const partnerId = uploadAll ? chosen || undefined : undefined;
  const mayRead = can(user, "partner.read") || Boolean(partnerId && can(user, "reports.read_all"));
  const files = useOperation<FileRow[]>("partner-files", {
    ...apiDateRange(range), limit: String(PAGE_SIZE), offset: String(offset),
  }, { partnerId, revision, enabled: mayRead, keepDataOnRefresh: true });

  return <div className="workspace-grid">
    <ErrorNotice error={partners.error} />
    {(can(user, "partner.upload") || uploadAll) && <UploadForm partnerId={partnerId} demo={demo}
      uploadPartners={partners.value?.uploadPartners} choosePartner={uploadAll ? (id) => {
        setChosen(id);
        setOffset(0);
        setSelection(undefined);
        setReceipt(undefined);
      } : undefined} onReceived={(result, filename) => {
      setReceipt({ result, filename });
      setOffset(0);
      setRevision((current) => current + 1);
    }} />}
    {receipt && <Notice tone={receipt.result.data.upload_complete === false ? "warning" : "success"}>
      <div><strong>{receipt.result.data.upload_complete === false ? "Принята часть файла" : "Файл принят"}</strong> <span>{receipt.filename}</span><br />
        ID <code>{receipt.result.data.file_id}</code></div>
      <Status value={receipt.result.data.state} />
      <AttentionValue tone={receipt.result.data.upload_complete === false ? "warning" : undefined}>
        HTTP {receipt.result.status}
      </AttentionValue>
      <Timing milliseconds={receipt.result.db_elapsed_ms} />
      {mayRead && <button className="button small secondary" type="button"
        onClick={(event) => setSelection(receipt.result.data.file_id, event.currentTarget)}>Отчет по файлу</button>}
    </Notice>}
    {mayRead && <section className="surface">
      <div className="surface-head">
        <div><h2>Загрузки партнёра</h2><code className="context-code">{partnerLabel(user.partnerId ?? partnerId, demo)}</code></div>
        <div className="actions"><Timing milliseconds={files.value?.db_elapsed_ms} />
          <button className="button secondary small" type="button" onClick={() => setRevision((value) => value + 1)}>
            <Icon name="refresh" />Обновить список
          </button>
        </div>
      </div>
      <DateFilter value={range} scope={{ report: "files", partnerId, revision }}
        onChange={(next) => { setRange(next); setOffset(0); }} />
      {files.loading && <Notice>Загружаем файлы партнёра…</Notice>}
      <ErrorNotice error={files.error} onRetry={() => setRevision((value) => value + 1)} />
      {files.value && <>
        <Table label="Загрузки партнёра" rows={files.value.data} rowKey={(row) => row.file_id} columns={fileColumns(setSelection)} />
        <Pager size={PAGE_SIZE} offset={offset} count={files.value.data.length} onChange={setOffset} />
      </>}
    </section>}
    {mayRead && selected && <FileDetail key={selected} id={selected} partnerId={partnerId} headingRef={headingRef} onClose={close}
      received={selected === receipt?.result.data.file_id && receipt.result.data.state === "queued"} />}
  </div>;
}

type MartRow = CallRow & { id: number; status: string; source_file: string };
type HistoryRow = {
  id: number; call_id: string; start_time: string; edited: string | null; created: string;
  source_file: string; previous_values: unknown; new_values: unknown;
};

const views = {
  files: { operation: "partner-files", title: "Файлы" },
  attempts: { operation: "partner-file-reports", title: "Попытки и качество" },
  calls: { operation: "partner-calls", title: "Успешные записи" },
  mart: { operation: "partner-mart", title: "Витрина начислений" },
  history: { operation: "partner-history", title: "История корректировок" },
};

type View = keyof typeof views;
type ReportRow = FileRow | AttemptRow | CallRow | MartRow | HistoryRow;

function reportTable(view: View, rows: ReportRow[], onSelect: SelectFile, selected: string | null) {
  const label = views[view].title;
  switch (view) {
    case "files":
      return <Table label={label} rows={rows as FileRow[]} rowKey={(row) => row.file_id}
        selectedKey={selected ?? undefined} columns={fileColumns(onSelect, selected)} />;
    case "attempts":
      return <Table label={label} rows={rows as AttemptRow[]} rowKey={(row) => row.attempt_id} columns={[
        { label: "Файл", cell: (row) => <button type="button" className="text-button"
          onClick={(event) => onSelect(row.file_id, event.currentTarget)}>
          <code className="id">{row.file_id}</code><Icon name="chevron" />
        </button> },
        { label: "Попытка", cell: (row) => row.attempt_id },
        { label: "Статус", cell: (row) => <FileStatus state={row.state} rejected={row.rejected} /> },
        { label: "Прочитано", numeric: true, cell: (row) => row.rows_read },
        { label: "Принято", numeric: true, cell: (row) => row.accepted },
        { label: "Отклонено", numeric: true, cell: (row) => <RejectedCount value={row.rejected} /> },
      ]} />;
    case "calls":
      return <Table label={label} rows={rows as CallRow[]} rowKey={(row) => String(row.file_id) + ":" + row.line_number}
        columns={[...callColumns, { label: "Файл", cell: (row) => row.file_id ? (
          <button type="button" className="text-button" onClick={(event) => {
            if (row.file_id) onSelect(row.file_id, event.currentTarget);
          }}>Отчет по файлу</button>
        ) : "—" }]} />;
    case "mart":
      return <Table label={label} rows={rows as MartRow[]} rowKey={(row) => row.id} columns={[
        ...callColumns, { label: "Статус", cell: (row) => <Status value={row.status} /> },
        { label: "Файл", cell: (row) => <button type="button" className="text-button"
          onClick={(event) => onSelect(row.source_file, event.currentTarget)}>Отчет по файлу</button> },
      ]} />;
    case "history":
      return <Table label={label} rows={rows as HistoryRow[]} rowKey={(row) => row.id} columns={[
        { label: "Вызов", cell: (row) => <code>{row.call_id}</code> },
        { label: "Дата звонка", cell: (row) => formatTime(row.start_time) },
        { label: "Дата изменения", cell: (row) => formatTime(row.edited ?? row.created) },
        { label: "Корректировка", cell: (row) => <details className="inline-details">
          <summary>Показать изменения</summary>
          <p>До изменения</p><pre><JsonValues value={row.previous_values} /></pre>
          <p>После изменения</p><pre><JsonValues value={row.new_values} /></pre>
        </details> },
        { label: "Файл", cell: (row) => <button type="button" className="text-button"
          onClick={(event) => onSelect(row.source_file, event.currentTarget)}>Отчет по файлу</button> },
      ]} />;
  }
}

export function ReportBrowser({ active, demo }: { active: boolean; demo: boolean }) {
  const partners = useEndpoint<{ partners: string[] }>("partners", { enabled: active });
  const [chosen, setChosen] = useState("");
  const partnerId = chosen || partners.value?.partners[0];
  const [view, setView] = useState<View>("files");
  const [range, setRange] = useState(defaultReportDateRange);
  const [filter, setFilter] = useState("");
  const [draftFilter, setDraftFilter] = useState("");
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const { selection, setSelection, headingRef, close } = useDetailSelection();
  const field = view === "calls" || view === "mart" ? "subscriber_id" : view === "history" ? "call_id" : null;
  const params: Params = {
    ...apiDateRange(range), limit: String(PAGE_SIZE), offset: String(offset), ...(field && filter ? { [field]: filter } : {}),
    ...(view === "files" && { order: "newest" }),
  };
  const report = useOperation<ReportRow[]>(views[view].operation, params,
    { partnerId, enabled: active && Boolean(partnerId), revision, keepDataOnRefresh: true });
  const latest = view === "files" ? (report.value?.data as FileRow[] | undefined)?.[0]?.file_id : undefined;
  const selected = selection === undefined ? latest ?? null : selection;

  function selectReport(next: View) {
    if (next === view) return;
    setView(next);
    setFilter("");
    setDraftFilter("");
    setOffset(0);
    setSelection(undefined);
  }

  return <div className="workspace-grid" hidden={!active}>
    <section className="surface">
      <div className="surface-head"><h2>Отчёты по файлам партнёров</h2><div className="actions">
        <Timing milliseconds={report.value?.db_elapsed_ms} />
        <button className="button secondary small" type="button" onClick={() => setRevision((value) => value + 1)}>
          <Icon name="refresh" />Обновить список
        </button>
      </div></div>
      {partners.loading && <Notice>Загружаем список партнёров…</Notice>}
      <ErrorNotice error={partners.error} />
      {partners.value && partners.value.partners.length === 0 && <Notice>Партнёры не настроены.</Notice>}
      {partnerId && <>
        <div className="toolbar report-selectors">
          <label>Партнёр<select value={partnerId} onChange={(event) => {
            setChosen(event.target.value); setOffset(0); setSelection(undefined);
          }}>
            {partners.value?.partners.map((id) => <option value={id} key={id}>{partnerLabel(id, demo)}</option>)}
          </select></label>
          <fieldset className="report-choices">
            <legend>Вид отчёта</legend>
            <div className="actions">
              {(Object.keys(views) as View[]).map((item) => <button key={item} type="button" className="button secondary small"
                aria-pressed={item === view} onClick={() => selectReport(item)}>{views[item].title}</button>)}
            </div>
          </fieldset>
        </div>
        <DateFilter key={view} value={range} scope={{
          report: view, partnerId, revision, filters: field && draftFilter.trim() ? { [field]: draftFilter.trim() } : undefined,
        }} hint={view === "history" ? "По дате изменения. Обе даты входят в период." : undefined} onChange={(next, data) => {
          setRange(next); setFilter(String(data.get("reportFilter") ?? "").trim());
          setOffset(0); setSelection(undefined);
        }}>
          {field && <label>{field === "call_id" ? "ID вызова (необязательно)" : "ID абонента"}
            <input type="search" name="reportFilter" value={draftFilter}
              onChange={(event) => setDraftFilter(event.target.value)} maxLength={128} />
          </label>}
        </DateFilter>
        {report.loading && <Notice>Загружаем отчёт…</Notice>}
        <ErrorNotice error={report.error} onRetry={() => setRevision((value) => value + 1)} />
        {report.value && <>
          {reportTable(view, report.value.data, setSelection, selected)}
          <Pager offset={offset} size={PAGE_SIZE} count={report.value.data.length} onChange={(next) => {
            setOffset(next); setSelection(undefined);
          }} />
        </>}
      </>}
    </section>
    {active && partnerId && selected && <FileDetail key={partnerId + ":" + selected} id={selected} partnerId={partnerId}
      headingRef={headingRef} onClose={close} />}
  </div>;
}
