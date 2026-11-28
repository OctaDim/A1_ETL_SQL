import { useState, type Ref } from "react";
import { acceptanceRateTone, formatAcceptanceRate } from "../report-metrics";
import { formatTime } from "./calendar";
import { ChargeComparison, type ChargeSnapshot } from "./charge-comparison";
import { BrowserError } from "./client";
import { AttentionValue, ErrorNotice, Icon, Modal, Notice, Pager, RejectedCount, Status, Table, Timing, statusLabel, type Column } from "./components";
import { useOperation } from "./query";
import { useI18n } from "./i18n";
import { ReportExportActions } from "./report-export-actions";
import type { Locale, Translate } from "./translations";

export const PAGE_SIZE = 20;

type Money = string;

export type FileRow = {
  file_id: string; filename: string; received_at: string; state: string; byte_count: number;
  upload_complete: boolean | number; latest_attempt: number | null; rejected?: number; corrected?: number;
  rows_read?: number | null; accepted?: number | null;
};

export type AttemptRow = {
  attempt_id: number; file_id: string; mode_name: string; state: string;
  rows_read: number; accepted: number; rejected: number; changed: number; corrected?: number;
  file_error: string | null; duplicate_of: string | null; created: string;
};

type FileDetails = FileRow & { attempts: AttemptRow[] };
type Subscriber = { subscriber_id: string; successful_calls: number; duration_sec: number; cost: Money };
type Rejection = { line_number: number; call_id: string | null; reason: string };

export function FileStatus({ state, rejected = 0, corrected = 0 }: {
  state: string; rejected?: number; corrected?: number;
}) {
  return <span className="file-status">
    <Status value={state} />
    {state === "processed" && rejected > 0 && <Status value="record_errors" />}
    {corrected > 0 && <Status value="record_corrections" />}
  </span>;
}

export type CallRow = {
  line_number: number; call_id: string; subscriber_id: string; start_time: string;
  duration_sec: number; cost: Money; status?: string; file_id?: string;
};

const reasonLabels: Record<string, string> = {
  invalid_header: "Некорректный заголовок CSV",
  truncated_row: "Неполная строка",
  record_too_large: "Превышен допустимый размер записи CSV",
  invalid_csv_syntax: "Некорректный синтаксис CSV",
  invalid_utf8: "Некорректная кодировка UTF-8",
  invalid_column_count: "Некорректное число столбцов",
  missing_call_id: "Нет ID вызова",
  invalid_call_id: "Некорректный ID вызова",
  missing_subscriber_id: "Нет ID абонента",
  invalid_subscriber_id: "Некорректный ID абонента",
  invalid_start_time: "Некорректное время вызова",
  missing_duration_sec: "Нет длительности",
  invalid_duration_sec: "Некорректная длительность",
  negative_duration_sec: "Отрицательная длительность",
  missing_cost: "Нет суммы начисления",
  invalid_cost: "Некорректная сумма начисления",
  negative_cost: "Отрицательная сумма начисления",
  invalid_status: "Некорректный статус",
  duplicate_call_id: "Повторяющийся ID вызова",
};

function describeReason(reason: string, t: Translate) {
  return Object.hasOwn(reasonLabels, reason) ? t(reasonLabels[reason]) : reason;
}

export function callColumns(t: Translate, locale: Locale): Column<CallRow>[] {
  return [
    { label: t("Вызов"), sort: (row) => row.call_id, cell: (row) => <code>{row.call_id}</code> },
    { label: t("Абонент"), sort: (row) => row.subscriber_id, cell: (row) => <code>{row.subscriber_id}</code> },
    { label: t("Начало"), sort: (row) => Date.parse(row.start_time), cell: (row) => formatTime(row.start_time, locale) },
    { label: t("Секунды"), numeric: true, sort: (row) => row.duration_sec, cell: (row) => row.duration_sec },
    { label: t("Начисление"), numeric: true, sort: (row) => Number(row.cost), cell: (row) => row.cost },
  ];
}

type Report = AttemptRow & {
  added: number; corrected: number;
  subscriber_summary: Subscriber[]; rejections: Rejection[]; reasons: Record<string, number>;
};

type ChangeKind = "created" | "corrected";
type ChargeChange = {
  line_number: number; call_id: string; changed_at: string; kind: ChangeKind;
  previous_values: ChargeSnapshot | null; new_values: ChargeSnapshot;
};

function chargeChangeLabel(kind: ChangeKind, t: Translate) {
  return t(kind === "created" ? "Добавлено" : "Скорректировано");
}

function ChangeMetric({ label, count, highlight = false, show }: {
  label: string; count: number; highlight?: boolean; show: () => void;
}) {
  const { t } = useI18n();
  return <div className={highlight && count > 0 ? "metric-action metric-info" : "metric-action"}>
    <dt><button type="button" className="metric-open" data-ui-hint={t("Открывает список начислений, из которых рассчитан этот показатель, и показывает отличия до и после.")} aria-haspopup="dialog" onClick={show}>{label}</button></dt>
    <dd>{count}</dd>
  </div>;
}

function FileChanges({ id, attemptId, partnerId, kind }: {
  id: string; attemptId: number; partnerId?: string; kind: ChangeKind;
}) {
  const { locale, t } = useI18n();
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const changes = useOperation<ChargeChange[]>("partner-file-history", {
    file_id: id, attempt_id: String(attemptId), kind, limit: String(PAGE_SIZE), offset: String(offset),
  }, { partnerId, revision });

  return <>
    <p className="hint">{t("ID обработки") + " "}{attemptId}</p>
    {changes.loading && <Notice>{t("Загружаем историю начислений…")}</Notice>}
    <ErrorNotice error={changes.error} onRetry={() => setRevision((current) => current + 1)} />
    {changes.value && <>
      <Timing milliseconds={changes.value.db_elapsed_ms} />
      <Table label={t("Изменения начислений")} rows={changes.value.data} rowKey={(row) => row.line_number}
        empty={kind === "created" ? t("В этой попытке новых начислений нет.") : t("В этой попытке корректировок нет.")}
        columns={[
          { label: t("Вызов"), sort: (row) => row.call_id, cell: (row) => <code>{row.call_id}</code> },
          { label: t("Операция"), sort: (row) => chargeChangeLabel(row.kind, t), cell: (row) => chargeChangeLabel(row.kind, t) },
          { label: t("Время изменения"), sort: (row) => Date.parse(row.changed_at), cell: (row) => formatTime(row.changed_at, locale) },
          { label: t("До"), numeric: true, sort: (row) => Number(row.previous_values?.cost ?? NaN), cell: (row) => row.previous_values?.cost ?? "—" },
          { label: t("После"), numeric: true, sort: (row) => Number(row.new_values.cost ?? NaN), cell: (row) => row.new_values.cost ?? "—" },
          { label: t("Значения"), cell: (row) => <ChargeComparison before={row.previous_values} after={row.new_values} /> },
        ]} />
      <Pager offset={offset} size={PAGE_SIZE} count={changes.value.data.length} onChange={setOffset} />
    </>}
  </>;
}

function FileReport({ id, attemptId, partnerId, revision }: {
  id: string; attemptId?: number; partnerId?: string; revision: number;
}) {
  const { locale, t } = useI18n();
  const [summaryOffset, setSummaryOffset] = useState(0);
  const [rejectionOffset, setRejectionOffset] = useState(0);
  const [recordOffset, setRecordOffset] = useState(0);
  const [changeSelection, setChangeSelection] = useState<{ attemptId: number; kind: ChangeKind }>();
  const base = { file_id: id, ...(attemptId === undefined ? {} : { attempt_id: String(attemptId) }) };
  const report = useOperation<Report>("partner-file-report", {
    ...base, limit: String(PAGE_SIZE), summary_offset: String(summaryOffset), rejection_offset: String(rejectionOffset),
  }, { partnerId, revision, keepDataOnRefresh: true });
  const records = useOperation<CallRow[]>("partner-file-records", {
    ...base, limit: String(PAGE_SIZE), offset: String(recordOffset),
  }, { partnerId, revision, keepDataOnRefresh: true });
  const result = report.value?.data;
  const rateTone = result && acceptanceRateTone(result.accepted, result.rows_read, result.state);
  const rate = result && formatAcceptanceRate(result.accepted, result.rows_read, locale);

  return <div className="file-report">
    {report.loading && <Notice>{t("Загружаем отчёт о качестве…")}</Notice>}
    <ErrorNotice error={report.error} />
    {result && <>
      <div className="surface-head subsection-head">
        <h3>{t("Качество данных")}</h3><Timing milliseconds={report.value?.db_elapsed_ms} />
      </div>
      <dl className="metrics">
        <div data-ui-hint={t("Количество строк данных, прочитанных в выбранной попытке обработки.")}><dt>{t("Прочитано строк")}</dt><dd>{result.rows_read}</dd></div>
        <div data-ui-hint={t("Количество строк, успешно прошедших проверку в выбранной попытке.")}><dt>{t("Принято")}</dt><dd>{result.accepted}</dd></div>
        <div className={rateTone ? "metric-" + rateTone : undefined} data-ui-hint={t("Доля принятых строк среди прочитанных. Когда ни одной строки не прочитано, показывается прочерк.")}>
          <dt>{t("Прочитано/Принято")}</dt>
          <dd>{rate}</dd>
        </div>
        <div className={result.rejected > 0 ? "metric-error" : undefined} data-ui-hint={t("Количество строк, отклонённых при проверке. Причины показаны ниже в отчёте.")}><dt>{t("Отклонено")}</dt><dd>{result.rejected}</dd></div>
        <ChangeMetric label={t("Добавлено начислений")} count={result.added}
          show={() => setChangeSelection({ attemptId: result.attempt_id, kind: "created" })} />
        <ChangeMetric label={t("Скорректировано начислений")} count={result.corrected} highlight
          show={() => setChangeSelection({ attemptId: result.attempt_id, kind: "corrected" })} />
      </dl>
      {result.file_error && <Notice tone="error"><strong>{t("Ошибка файла")}</strong> {describeReason(result.file_error, t)}</Notice>}
      {result.duplicate_of && <Notice>{t("Повтор файла") + " "}<code>{result.duplicate_of}</code></Notice>}
      {Object.keys(result.reasons).length > 0 && <ul className="reason-list" aria-label={t("Причины отклонений")}>
        {Object.entries(result.reasons).map(([reason, count]) => <li key={reason}>
          <AttentionValue tone="error">{describeReason(reason, t)}</AttentionValue><RejectedCount value={count} />
        </li>)}
      </ul>}
      <h3>{t("Отклонённые строки")}</h3>
      <Table label={t("Отклонённые строки")} rows={result.rejections} empty={t("Отклонённых строк нет.")}
        rowKey={(row) => String(row.line_number) + ":" + row.reason}
        columns={[
          { label: t("Строка"), sort: (row) => row.line_number, cell: (row) => <AttentionValue tone="error">{row.line_number}</AttentionValue> },
          { label: t("Вызов"), sort: (row) => row.call_id, cell: (row) => <code>{row.call_id ?? "—"}</code> },
          { label: t("Причина"), sort: (row) => describeReason(row.reason, t), cell: (row) => <AttentionValue tone="error">{describeReason(row.reason, t)}</AttentionValue> },
        ]} />
      <Pager offset={rejectionOffset} size={PAGE_SIZE} count={result.rejections.length} onChange={setRejectionOffset} />
      <h3>{t("Сводка по абонентам")}</h3>
      <Table label={t("Сводка по абонентам")} rows={result.subscriber_summary} empty={t("Успешных вызовов нет.")}
        rowKey={(row) => row.subscriber_id}
        columns={[
          { label: t("Абонент"), sort: (row) => row.subscriber_id, cell: (row) => <code>{row.subscriber_id}</code> },
          { label: t("Вызовы"), numeric: true, sort: (row) => row.successful_calls, cell: (row) => row.successful_calls },
          { label: t("Секунды"), numeric: true, sort: (row) => row.duration_sec, cell: (row) => row.duration_sec },
          { label: t("Начисление"), numeric: true, sort: (row) => Number(row.cost), cell: (row) => row.cost },
        ]} />
      <Pager offset={summaryOffset} size={PAGE_SIZE} count={result.subscriber_summary.length} onChange={setSummaryOffset} />
    </>}
    <div className="surface-head subsection-head">
      <h3>{t("Принятые записи")}</h3><Timing milliseconds={records.value?.db_elapsed_ms} />
    </div>
    {records.loading && <Notice>{t("Загружаем принятые записи…")}</Notice>}
    <ErrorNotice error={records.error} />
    {records.value && <>
      <Table label={t("Принятые записи")} rows={records.value.data} rowKey={(row) => row.line_number}
        columns={[{ label: t("Строка"), sort: (row) => row.line_number, cell: (row) => row.line_number }, ...callColumns(t, locale)]}
        empty={t("Принятых записей нет.")} />
      <Pager offset={recordOffset} size={PAGE_SIZE} count={records.value.data.length} onChange={setRecordOffset} />
    </>}
    <Modal open={changeSelection !== undefined}
      title={changeSelection?.kind === "corrected" ? t("Скорректированные начисления") : t("Добавленные начисления")}
      className="file-changes-dialog" onClose={() => setChangeSelection(undefined)}>
      {changeSelection && <FileChanges id={id} partnerId={partnerId} {...changeSelection} />}
      <div className="dialog-actions">
        <button type="button" className="button secondary" onClick={() => setChangeSelection(undefined)} data-ui-hint={t("Закрывает историю изменений и возвращает к отчёту по файлу.")}>{t("Закрыть")}</button>
      </div>
    </Modal>
  </div>;
}

export function FileDetail({ id, partnerId, received, onClose, headingRef }: {
  id: string; partnerId?: string; received?: boolean; onClose: () => void; headingRef: Ref<HTMLHeadingElement>;
}) {
  const { locale, t } = useI18n();
  const [revision, setRevision] = useState(0);
  const [offset, setOffset] = useState(0);
  const [attemptId, setAttemptId] = useState<number>();
  const detail = useOperation<FileDetails>("partner-file", {
    file_id: id, limit: String(PAGE_SIZE), offset: String(offset),
  }, { partnerId, revision, keepDataOnRefresh: true });
  const value = detail.value?.data;
  const waiting = received && detail.error instanceof BrowserError && detail.error.status === 404;
  const retry = () => setRevision((current) => current + 1);

  return <section className="surface file-detail" aria-label={t("Отчёт по файлу")}>
    <div className="surface-head detail-head">
      <div><h2 ref={headingRef} tabIndex={-1} className="detail-anchor">{value?.filename ?? t("Отчёт по файлу")}</h2>
        <code className="file-id">{id}</code></div>
      <div className="actions">
        <button type="button" className="button secondary small" onClick={retry} data-ui-hint={t("Запрашивает текущий статус и данные обработки файла, сохраняя положение экрана.")}>
          <Icon name="refresh" />{t("Обновить статус")}
        </button>
        <button type="button" className="button secondary small" onClick={onClose} data-ui-hint={t("Закрывает отчёт и возвращает фокус к выбранному файлу.")}>{t("Закрыть")}</button>
        <ReportExportActions scope={{ kind: "file", fileId: id, partnerId, attemptId: attemptId ?? value?.latest_attempt ?? undefined }}
          disabled={!value} />
      </div>
    </div>
    {detail.loading && <Notice>{t("Загружаем файл…")}</Notice>}
    {waiting ? <Notice>{t("Файл принят. Регистрация в API ещё выполняется.")}</Notice> : <ErrorNotice error={detail.error} />}
    {value && <>
      <div className="detail-meta">
        <FileStatus state={value.state} rejected={value.rejected} corrected={value.corrected} />
        <span data-ui-hint={t("Дата и время приёма файла сервером.")}>{formatTime(value.received_at, locale)}</span>
        <span data-ui-hint={t("Размер полученного файла в байтах.")}>{value.byte_count}{" " + t("Б")}</span>
        <Timing milliseconds={detail.value?.db_elapsed_ms} />
      </div>
      {(value.upload_complete === false || value.upload_complete === 0) &&
        <Notice tone="warning">{value.state === "partial"
          ? t("Загрузка прервалась. Проверка полученной части завершена.")
          : t("Загрузка прервалась.")}</Notice>}
      {value.latest_attempt == null && value.attempts.length === 0 ? <Notice>{t("Файл ожидает обработки ETL.")}</Notice> : <>
        <h3>{t("Попытки обработки")}</h3>
        <Table label={t("Попытки обработки")} rows={value.attempts} rowKey={(row) => row.attempt_id}
          empty={t("На этой странице попыток нет.")}
          columns={[
            { label: t("ID обработки"), sort: (row) => row.attempt_id, cell: (row) => <button className="text-button" type="button"
              aria-pressed={(attemptId ?? value.latest_attempt) === row.attempt_id}
              onClick={() => setAttemptId(row.attempt_id)} data-ui-hint={t("Показывает качество, принятые и отклонённые записи этой попытки обработки.")}>{row.attempt_id}</button> },
            { label: t("Создана"), sort: (row) => Date.parse(row.created), cell: (row) => formatTime(row.created, locale) },
            { label: t("Режим"), sort: (row) => row.mode_name, cell: (row) => <code>{row.mode_name}</code> },
            { label: t("Статус"), sort: (row) => statusLabel(row.state, t), cell: (row) => <FileStatus state={row.state} rejected={row.rejected} corrected={row.corrected} /> },
            { label: t("Принято"), numeric: true, sort: (row) => row.accepted, cell: (row) => row.accepted },
            { label: t("Отклонено"), numeric: true, sort: (row) => row.rejected, cell: (row) => <RejectedCount value={row.rejected} /> },
          ]} />
        <Pager offset={offset} size={PAGE_SIZE} count={value.attempts.length} onChange={setOffset} />
        <FileReport key={attemptId ?? "latest"} id={id} attemptId={attemptId} partnerId={partnerId} revision={revision} />
      </>}
    </>}
  </section>;
}
