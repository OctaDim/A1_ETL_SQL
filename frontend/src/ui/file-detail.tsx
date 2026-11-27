import { useState, type Ref } from "react";
import { formatTime } from "./calendar";
import { BrowserError } from "./client";
import { AttentionValue, ErrorNotice, Modal, Notice, Pager, RejectedCount, Status, Table, Timing, type Column } from "./components";
import { JsonValues } from "./json-values";
import { useOperation } from "./query";

export const PAGE_SIZE = 20;

type Money = string;

export type FileRow = {
  file_id: string; filename: string; received_at: string; state: string; byte_count: number;
  upload_complete: boolean | number; latest_attempt: number | null; rejected?: number;
};

export type AttemptRow = {
  attempt_id: number; file_id: string; mode_name: string; state: string;
  rows_read: number; accepted: number; rejected: number; changed: number;
  file_error: string | null; duplicate_of: string | null; created: string;
};

type FileDetails = FileRow & { attempts: AttemptRow[] };
type Subscriber = { subscriber_id: string; successful_calls: number; duration_sec: number; cost: Money };
type Rejection = { line_number: number; call_id: string | null; reason: string };

export function FileStatus({ state, rejected = 0 }: { state: string; rejected?: number }) {
  return <span className="file-status">
    <Status value={state} />
    {state === "processed" && rejected > 0 && <Status value="record_errors" />}
  </span>;
}

export type CallRow = {
  line_number: number; call_id: string; subscriber_id: string; start_time: string;
  duration_sec: number; cost: Money; status?: string; file_id?: string;
};

const reasonLabels: Record<string, string> = {
  invalid_header: "Некорректный заголовок CSV",
  truncated_row: "Неполная строка",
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

function describeReason(reason: string) {
  return reasonLabels[reason] ?? reason;
}

export const callColumns: Column<CallRow>[] = [
  { label: "Вызов", cell: (row) => <code>{row.call_id}</code> },
  { label: "Абонент", cell: (row) => <code>{row.subscriber_id}</code> },
  { label: "Начало", cell: (row) => formatTime(row.start_time) },
  { label: "Секунды", numeric: true, cell: (row) => row.duration_sec },
  { label: "Начисление", numeric: true, cell: (row) => row.cost },
];

type Report = AttemptRow & {
  added: number; corrected: number;
  subscriber_summary: Subscriber[]; rejections: Rejection[]; reasons: Record<string, number>;
};

type ChangeKind = "created" | "corrected";
type ChargeValues = { cost: Money };
type ChargeChange = {
  line_number: number; call_id: string; changed_at: string; kind: ChangeKind;
  previous_values: ChargeValues | null; new_values: ChargeValues;
};

function ChangeMetric({ label, count, highlight = false, show }: {
  label: string; count: number; highlight?: boolean; show: () => void;
}) {
  return <div className={highlight && count > 0 ? "metric-action metric-info" : "metric-action"}>
    <dt><button type="button" className="metric-open" aria-haspopup="dialog" onClick={show}>{label}</button></dt>
    <dd>{count}</dd>
  </div>;
}

function FileChanges({ id, attemptId, partnerId, kind }: {
  id: string; attemptId: number; partnerId?: string; kind: ChangeKind;
}) {
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const changes = useOperation<ChargeChange[]>("partner-file-history", {
    file_id: id, attempt_id: String(attemptId), kind, limit: String(PAGE_SIZE), offset: String(offset),
  }, { partnerId, revision });

  return <>
    <p className="hint">Попытка № {attemptId}</p>
    {changes.loading && <Notice>Загружаем историю начислений…</Notice>}
    <ErrorNotice error={changes.error} onRetry={() => setRevision((current) => current + 1)} />
    {changes.value && <>
      <Timing milliseconds={changes.value.db_elapsed_ms} />
      <Table label="Изменения начислений" rows={changes.value.data} rowKey={(row) => row.line_number}
        empty={kind === "created" ? "В этой попытке новых начислений нет." : "В этой попытке корректировок нет."}
        columns={[
          { label: "Вызов", cell: (row) => <code>{row.call_id}</code> },
          { label: "Операция", cell: (row) => row.kind === "created" ? "Добавлено" : "Скорректировано" },
          { label: "Время изменения", cell: (row) => formatTime(row.changed_at) },
          { label: "До", numeric: true, cell: (row) => row.previous_values?.cost ?? "—" },
          { label: "После", numeric: true, cell: (row) => row.new_values.cost },
          { label: "Значения", cell: (row) => <details className="inline-details">
            <summary>Показать</summary>
            {row.previous_values && <><p>До изменения</p><pre><JsonValues value={row.previous_values} /></pre></>}
            <p>После изменения</p><pre><JsonValues value={row.new_values} /></pre>
          </details> },
        ]} />
      <Pager offset={offset} size={PAGE_SIZE} count={changes.value.data.length} onChange={setOffset} />
    </>}
  </>;
}

function FileReport({ id, attemptId, partnerId, revision }: {
  id: string; attemptId?: number; partnerId?: string; revision: number;
}) {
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

  return <div className="file-report">
    {report.loading && <Notice>Загружаем отчёт о качестве…</Notice>}
    <ErrorNotice error={report.error} />
    {result && <>
      <div className="surface-head subsection-head">
        <h3>Качество данных</h3><Timing milliseconds={report.value?.db_elapsed_ms} />
      </div>
      <dl className="metrics">
        <div><dt>Прочитано строк</dt><dd>{result.rows_read}</dd></div>
        <div><dt>Принято</dt><dd>{result.accepted}</dd></div>
        <div className={result.rejected > 0 ? "metric-error" : undefined}><dt>Отклонено</dt><dd>{result.rejected}</dd></div>
        <ChangeMetric label="Добавлено начислений" count={result.added}
          show={() => setChangeSelection({ attemptId: result.attempt_id, kind: "created" })} />
        <ChangeMetric label="Скорректировано начислений" count={result.corrected} highlight
          show={() => setChangeSelection({ attemptId: result.attempt_id, kind: "corrected" })} />
      </dl>
      {result.file_error && <Notice tone="error"><strong>Ошибка файла</strong> {describeReason(result.file_error)}</Notice>}
      {result.duplicate_of && <Notice>Повтор файла <code>{result.duplicate_of}</code></Notice>}
      {Object.keys(result.reasons).length > 0 && <ul className="reason-list" aria-label="Причины отклонений">
        {Object.entries(result.reasons).map(([reason, count]) => <li key={reason}>
          <AttentionValue tone="error">{describeReason(reason)}</AttentionValue><RejectedCount value={count} />
        </li>)}
      </ul>}
      <h3>Отклонённые строки</h3>
      <Table label="Отклонённые строки" rows={result.rejections} empty="Отклонённых строк нет."
        rowKey={(row) => String(row.line_number) + ":" + row.reason}
        columns={[
          { label: "Строка", cell: (row) => <AttentionValue tone="error">{row.line_number}</AttentionValue> },
          { label: "Вызов", cell: (row) => <code>{row.call_id ?? "—"}</code> },
          { label: "Причина", cell: (row) => <AttentionValue tone="error">{describeReason(row.reason)}</AttentionValue> },
        ]} />
      <Pager offset={rejectionOffset} size={PAGE_SIZE} count={result.rejections.length} onChange={setRejectionOffset} />
      <h3>Сводка по абонентам</h3>
      <Table label="Сводка по абонентам" rows={result.subscriber_summary} empty="Успешных вызовов нет."
        rowKey={(row) => row.subscriber_id}
        columns={[
          { label: "Абонент", cell: (row) => <code>{row.subscriber_id}</code> },
          { label: "Вызовы", numeric: true, cell: (row) => row.successful_calls },
          { label: "Секунды", numeric: true, cell: (row) => row.duration_sec },
          { label: "Начисление", numeric: true, cell: (row) => row.cost },
        ]} />
      <Pager offset={summaryOffset} size={PAGE_SIZE} count={result.subscriber_summary.length} onChange={setSummaryOffset} />
    </>}
    <div className="surface-head subsection-head">
      <h3>Принятые записи</h3><Timing milliseconds={records.value?.db_elapsed_ms} />
    </div>
    {records.loading && <Notice>Загружаем принятые записи…</Notice>}
    <ErrorNotice error={records.error} />
    {records.value && <>
      <Table label="Принятые записи" rows={records.value.data} rowKey={(row) => row.line_number}
        columns={[{ label: "Строка", cell: (row) => row.line_number }, ...callColumns]}
        empty="Принятых записей нет." />
      <Pager offset={recordOffset} size={PAGE_SIZE} count={records.value.data.length} onChange={setRecordOffset} />
    </>}
    <Modal open={changeSelection !== undefined}
      title={changeSelection?.kind === "corrected" ? "Скорректированные начисления" : "Добавленные начисления"}
      className="file-changes-dialog" onClose={() => setChangeSelection(undefined)}>
      {changeSelection && <FileChanges id={id} partnerId={partnerId} {...changeSelection} />}
      <div className="dialog-actions">
        <button type="button" className="button secondary" onClick={() => setChangeSelection(undefined)}>Закрыть</button>
      </div>
    </Modal>
  </div>;
}

export function FileDetail({ id, partnerId, received, onClose, headingRef }: {
  id: string; partnerId?: string; received?: boolean; onClose: () => void; headingRef: Ref<HTMLHeadingElement>;
}) {
  const [revision, setRevision] = useState(0);
  const [offset, setOffset] = useState(0);
  const [attemptId, setAttemptId] = useState<number>();
  const detail = useOperation<FileDetails>("partner-file", {
    file_id: id, limit: String(PAGE_SIZE), offset: String(offset),
  }, { partnerId, revision, keepDataOnRefresh: true });
  const value = detail.value?.data;
  const waiting = received && detail.error instanceof BrowserError && detail.error.status === 404;
  const retry = () => setRevision((current) => current + 1);

  return <section className="surface file-detail" aria-label="Отчёт по файлу">
    <div className="surface-head detail-head">
      <div><h2 ref={headingRef} tabIndex={-1} className="detail-anchor">{value?.filename ?? "Отчёт по файлу"}</h2>
        <code className="file-id">{id}</code></div>
      <div className="actions">
        <button type="button" className="button secondary small" onClick={retry}>Обновить статус</button>
        <button type="button" className="button secondary small" onClick={onClose}>Закрыть</button>
      </div>
    </div>
    {detail.loading && <Notice>Загружаем файл…</Notice>}
    {waiting ? <Notice>Файл принят. Регистрация в API ещё выполняется.</Notice> : <ErrorNotice error={detail.error} />}
    {value && <>
      <div className="detail-meta">
        <FileStatus state={value.state} rejected={value.rejected} />
        <span>{formatTime(value.received_at)}</span>
        <span>{value.byte_count} Б</span>
        <Timing milliseconds={detail.value?.db_elapsed_ms} />
      </div>
      {(value.upload_complete === false || value.upload_complete === 0) &&
        <Notice tone="warning">{value.state === "partial"
          ? "Загрузка прервалась. Проверка полученной части завершена."
          : "Загрузка прервалась."}</Notice>}
      {value.latest_attempt == null && value.attempts.length === 0 ? <Notice>Файл ожидает обработки ETL.</Notice> : <>
        <h3>Попытки обработки</h3>
        <Table label="Попытки обработки" rows={value.attempts} rowKey={(row) => row.attempt_id}
          empty="На этой странице попыток нет."
          columns={[
            { label: "Попытка", cell: (row) => <button className="text-button" type="button"
              aria-pressed={(attemptId ?? value.latest_attempt) === row.attempt_id}
              onClick={() => setAttemptId(row.attempt_id)}>{"№ " + row.attempt_id}</button> },
            { label: "Создана", cell: (row) => formatTime(row.created) },
            { label: "Режим", cell: (row) => <code>{row.mode_name}</code> },
            { label: "Статус", cell: (row) => <FileStatus state={row.state} rejected={row.rejected} /> },
            { label: "Принято", numeric: true, cell: (row) => row.accepted },
            { label: "Отклонено", numeric: true, cell: (row) => <RejectedCount value={row.rejected} /> },
          ]} />
        <Pager offset={offset} size={PAGE_SIZE} count={value.attempts.length} onChange={setOffset} />
        <FileReport key={attemptId ?? "latest"} id={id} attemptId={attemptId} partnerId={partnerId} revision={revision} />
      </>}
    </>}
  </section>;
}
