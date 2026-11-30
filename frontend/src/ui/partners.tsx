import { useState } from "react";
import { acceptanceRate, acceptanceRateTone, formatAcceptanceRate } from "../report-metrics";
import { apiDateRange, defaultReportDateRange, formatTime, minskDay } from "./calendar";
import { ChargeComparison, type ChargeSnapshot } from "./charge-comparison";
import { can, partnerLabel, type Params, type PartnerChoices, type User } from "./client";
import { AttentionValue, ErrorNotice, Icon, Notice, Pager, RejectedCount, Status, Table, Timing, statusLabel, type Column } from "./components";
import { DateFilter } from "./date-picker";
import { callColumns, FileDetail, FileStatus, PAGE_SIZE, type AttemptRow, type CallRow, type FileRow } from "./file-detail";
import { UploadForm } from "./partner-upload-form";
import { useEndpoint, useOperation } from "./query";
import { useDetailSelection } from "./use-detail-selection";
import { useI18n } from "./i18n";
import { ReportExportActions } from "./report-export-actions";
import type { Locale, Translate } from "./translations";

type SelectFile = (id: string, opener: HTMLButtonElement) => void;

function fileColumns(t: Translate, locale: Locale, onSelect: SelectFile, selected?: string | null): Column<FileRow>[] {
  return [
    { label: t("Файл"), sort: (row) => row.filename, cell: (row) => <button type="button" className="text-button file-link" data-ui-hint={t("Открывает отчёт по этому файлу с попытками, принятыми записями и причинами отклонений.")}
      aria-pressed={selected === undefined ? undefined : selected === row.file_id}
      onClick={(event) => onSelect(row.file_id, event.currentTarget)}>
      {row.filename}<Icon name="chevron" />
    </button> },
    { label: t("Получен"), sort: (row) => Date.parse(row.received_at), cell: (row) => <time dateTime={row.received_at}>{formatTime(row.received_at, locale)}</time> },
    { label: t("Статус"), sort: (row) => statusLabel(row.state, t), cell: (row) => <FileStatus state={row.state} rejected={row.rejected} corrected={row.corrected} /> },
    { label: t("ID последней обработки"), numeric: true, sort: (row) => row.latest_attempt, cell: (row) => row.latest_attempt ?? "—" },
    { label: t("Прочитано/Принято"), numeric: true, sort: (row) => acceptanceRate(row.accepted, row.rows_read), cell: ({ accepted, rows_read, state }) => {
      const value = formatAcceptanceRate(accepted, rows_read, locale);
      const tone = acceptanceRateTone(accepted, rows_read, state);
      return tone === "warning"
        ? <Status value="partial" label={value} decorated={false} />
        : <AttentionValue tone={tone}>{value}</AttentionValue>;
    } },
    { label: t("Размер, Б"), numeric: true, sort: (row) => row.byte_count, cell: (row) => row.byte_count },
  ];
}

export function Partners({ user, demo, active }: { user: User; demo: boolean; active: boolean }) {
  const { locale, t } = useI18n();
  const [range, setRange] = useState(defaultReportDateRange);
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const { selection: selected, setSelection, headingRef, close } = useDetailSelection();
  const [queuedFile, setQueuedFile] = useState<string>();
  const [chosen, setChosen] = useState("");
  const uploadAll = can(user, "partner.upload_all");
  const partners = useEndpoint<PartnerChoices>("partners", { enabled: active && uploadAll });
  const partnerId = uploadAll ? chosen || undefined : undefined;
  const mayRead = can(user, "partner.read") || Boolean(partnerId && can(user, "reports.read_all"));
  const files = useOperation<FileRow[]>("partner-files", {
    ...apiDateRange(range), order: "newest", limit: String(PAGE_SIZE), offset: String(offset),
  }, { partnerId, revision, enabled: active && mayRead, keepDataOnRefresh: true, keepDataOnPageChange: true });

  return <div className="workspace-grid">
    <ErrorNotice error={partners.error} />
    {(can(user, "partner.upload") || uploadAll) && <UploadForm partnerId={partnerId} demo={demo}
      uploadPartners={partners.value?.uploadPartners} choosePartner={uploadAll ? (id) => {
        setChosen(id);
        setOffset(0);
        setSelection(undefined);
        setQueuedFile(undefined);
      } : undefined} onFileChange={mayRead ? (file, registered) => {
        const receivedDay = minskDay(new Date(file.received_at));
        if (receivedDay < range.from || receivedDay > range.to) return;
        if (registered) setOffset(0);
        setRevision((current) => current + 1);
      } : undefined} onOpenReport={mayRead ? (receipt, opener) => {
        setQueuedFile(receipt.state === "queued" ? receipt.file_id : undefined);
        setSelection(receipt.file_id, opener);
      } : undefined} />}
    {mayRead && <section className="surface">
      <div className="surface-head">
        <div><h2>{t("Загрузки партнёра")}</h2><code className="context-code">{partnerLabel(user.partnerId ?? partnerId, demo)}</code></div>
        <div className="actions"><Timing milliseconds={files.value?.db_elapsed_ms} />
          <button className="button secondary small" type="button" onClick={() => setRevision((value) => value + 1)} data-ui-hint={t("Загружает актуальные строки отчёта с теми же фильтрами и сохраняет положение экрана.")}>
            <Icon name="refresh" />{t("Обновить список")}
          </button>
          <ReportExportActions scope={{ kind: "files", ...apiDateRange(range), partnerId }} />
        </div>
      </div>
      <DateFilter value={range} scope={{ report: "files", partnerId, revision }}
        onChange={(next) => { setRange(next); setOffset(0); }} />
      {files.loading && <Notice>{t("Загружаем файлы партнёра…")}</Notice>}
      <ErrorNotice error={files.error} onRetry={() => setRevision((value) => value + 1)} />
      {files.value && <>
        <Table label={t("Загрузки партнёра")} className="partner-file-list" rows={files.value.data} rowKey={(row) => row.file_id}
          selectedKey={selected ?? undefined} columns={fileColumns(t, locale, setSelection, selected ?? null)} />
        <Pager size={PAGE_SIZE} offset={offset} count={files.value.data.length} onChange={setOffset} />
      </>}
    </section>}
    {active && mayRead && selected && <FileDetail key={selected} id={selected} partnerId={partnerId} headingRef={headingRef}
      onClose={close} received={selected === queuedFile} />}
  </div>;
}

type MartRow = CallRow & { id: number; status: string; source_file: string };
type HistoryRow = {
  id: number; call_id: string; start_time: string; edited: string | null; created: string;
  source_file: string; previous_values: ChargeSnapshot | null; new_values: ChargeSnapshot;
};

const views = {
  files: { operation: "partner-files", title: "Файлы" },
  attempts: { operation: "partner-file-reports", title: "Попытки и качество" },
  calls: { operation: "partner-calls", title: "Успешные записи" },
  mart: { operation: "partner-mart", title: "Витрина начислений" },
  history: { operation: "partner-history", title: "История корректировок" },
};

type View = keyof typeof views;
const reportHints: Record<View, string> = {
  "files": "Показывает файлы партнёра, время приёма, статус и результаты последней попытки.",
  "attempts": "Показывает попытки обработки и количество прочитанных, принятых и отклонённых строк.",
  "calls": "Показывает успешные записи с возможностью фильтра по абоненту.",
  "mart": "Показывает текущие начисления в витрине партнёра.",
  "history": "Показывает изменения начислений с датами звонка, корректировки и значениями до и после."
};
type ReportRow = FileRow | AttemptRow | CallRow | MartRow | HistoryRow;

function reportTable(t: Translate, locale: Locale, view: View, rows: ReportRow[], onSelect: SelectFile, selected: string | null) {
  const label = t(views[view].title);
  switch (view) {
    case "files":
      return <Table key={view} label={label} className="partner-file-list" rows={rows as FileRow[]} rowKey={(row) => row.file_id}
        selectedKey={selected ?? undefined} columns={fileColumns(t, locale, onSelect, selected)} />;
    case "attempts":
      return <Table key={view} label={label} rows={rows as AttemptRow[]} rowKey={(row) => row.attempt_id} columns={[
        { label: t("Файл"), sort: (row) => row.file_id, cell: (row) => <button type="button" className="text-button"
          onClick={(event) => onSelect(row.file_id, event.currentTarget)} data-ui-hint={t("Открывает подробный отчёт по этому файлу.")}>
          <code className="id">{row.file_id}</code><Icon name="chevron" />
        </button> },
        { label: t("ID обработки"), sort: (row) => row.attempt_id, cell: (row) => row.attempt_id },
        { label: t("Статус"), sort: (row) => statusLabel(row.state, t), cell: (row) => <FileStatus state={row.state} rejected={row.rejected} corrected={row.corrected} /> },
        { label: t("Прочитано"), numeric: true, sort: (row) => row.rows_read, cell: (row) => row.rows_read },
        { label: t("Принято"), numeric: true, sort: (row) => row.accepted, cell: (row) => row.accepted },
        { label: t("Отклонено"), numeric: true, sort: (row) => row.rejected, cell: (row) => <RejectedCount value={row.rejected} /> },
      ]} />;
    case "calls":
      return <Table key={view} label={label} rows={rows as CallRow[]} rowKey={(row) => String(row.file_id) + ":" + row.line_number}
        columns={[...callColumns(t, locale), { label: t("Файл"), cell: (row) => row.file_id ? (
          <button type="button" className="text-button" data-ui-hint={t("Открывает отчёт по исходному файлу этой записи.")} onClick={(event) => {
            if (row.file_id) onSelect(row.file_id, event.currentTarget);
          }}>{t("Отчет по файлу")}</button>
        ) : "—" }]} />;
    case "mart":
      return <Table key={view} label={label} rows={rows as MartRow[]} rowKey={(row) => row.id} columns={[
        ...callColumns(t, locale), { label: t("Статус"), sort: (row) => statusLabel(row.status, t), cell: (row) => <Status value={row.status} /> },
        { label: t("Файл"), cell: (row) => <button type="button" className="text-button"
          onClick={(event) => onSelect(row.source_file, event.currentTarget)} data-ui-hint={t("Открывает отчёт по исходному файлу этой записи.")}>{t("Отчет по файлу")}</button> },
      ]} />;
    case "history":
      return <Table key={view} label={label} rows={rows as HistoryRow[]} rowKey={(row) => row.id} columns={[
        { label: t("Вызов"), sort: (row) => row.call_id, cell: (row) => <code>{row.call_id}</code> },
        { label: t("Дата звонка"), sort: (row) => Date.parse(row.start_time), cell: (row) => formatTime(row.start_time, locale) },
        { label: t("Дата изменения"), sort: (row) => Date.parse(row.edited ?? row.created), cell: (row) => formatTime(row.edited ?? row.created, locale) },
        { label: t("Корректировка"), cell: (row) => <ChargeComparison label={t("Показать изменения")}
          before={row.previous_values} after={row.new_values} /> },
        { label: t("Файл"), cell: (row) => <button type="button" className="text-button"
          onClick={(event) => onSelect(row.source_file, event.currentTarget)} data-ui-hint={t("Открывает отчёт по исходному файлу этой записи.")}>{t("Отчет по файлу")}</button> },
      ]} />;
  }
}

export function ReportBrowser({ active, demo }: { active: boolean; demo: boolean }) {
  const { locale, t } = useI18n();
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
    <section className="surface partner-file-reports">
      <div className="surface-head"><h2>{t("Отчёты по файлам партнёров")}</h2><div className="actions">
        <Timing milliseconds={report.value?.db_elapsed_ms} />
        <button className="button secondary small" type="button" onClick={() => setRevision((value) => value + 1)} data-ui-hint={t("Загружает актуальные строки отчёта с теми же фильтрами и сохраняет положение экрана.")}>
          <Icon name="refresh" />{t("Обновить список")}
        </button>
        {view === "files" && <ReportExportActions scope={{ kind: "files", ...apiDateRange(range), partnerId }}
          disabled={!partnerId} />}
      </div></div>
      {partners.loading && <Notice>{t("Загружаем список партнёров…")}</Notice>}
      <ErrorNotice error={partners.error} />
      {partners.value && partners.value.partners.length === 0 && <Notice>{t("Партнёры не настроены.")}</Notice>}
      {partnerId && <>
        <DateFilter key={view} value={range} scope={{
          report: view, partnerId, revision, filters: field && draftFilter.trim() ? { [field]: draftFilter.trim() } : undefined,
        }} beforeDates={
          <label className="report-partner">{t("Партнёр")}<select value={partnerId} data-ui-hint={t("Ограничивает отчёт и календарь данными выбранного партнёра.")} onChange={(event) => {
            setChosen(event.target.value); setOffset(0); setSelection(undefined);
          }}>
            {partners.value?.partners.map((id) => <option value={id} key={id}>{partnerLabel(id, demo)}</option>)}
          </select></label>
        } hint={view === "history" ? t("По дате изменения. Обе даты входят в период.") : undefined} onChange={(next, data) => {
          setRange(next); setFilter(String(data.get("reportFilter") ?? "").trim());
          setOffset(0); setSelection(undefined);
        }}>
          {field && <label>{field === "call_id" ? t("ID вызова (необязательно)") : t("ID абонента")}
            <input type="search" name="reportFilter" data-ui-hint={t("Уточняет выборку по идентификатору, указанному в подписи поля.")} value={draftFilter}
              onChange={(event) => setDraftFilter(event.target.value)} maxLength={128} />
          </label>}
        </DateFilter>
        <fieldset className="report-choices">
          <legend>{t("Вид отчёта")}</legend>
          <div className="actions">
            {(Object.keys(views) as View[]).map((item) => <button key={item} type="button" className="button secondary small"
              aria-pressed={item === view} data-ui-hint={t(reportHints[item])} onClick={() => selectReport(item)}>{t(views[item].title)}</button>)}
          </div>
        </fieldset>
        {report.loading && <Notice>{t("Загружаем отчёт…")}</Notice>}
        <ErrorNotice error={report.error} onRetry={() => setRevision((value) => value + 1)} />
        {report.value && <>
          {reportTable(t, locale, view, report.value.data, setSelection, selected)}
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
