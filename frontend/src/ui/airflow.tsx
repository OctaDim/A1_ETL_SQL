import { Fragment, useState, type FormEvent, type Ref } from "react";
import { apiDateRange, formatTime, TIME_ZONE, type DateRange } from "./calendar";
import { postJson, requestJson } from "./client";
import { AttentionValue, ErrorNotice, Icon, Modal, Notice, Pager, Status, Table, statusAttention, type AttentionTone } from "./components";
import { DateFilter } from "./date-picker";
import { PAGE_SIZE } from "./file-detail";
import { useEndpoint } from "./query";
import { useDetailSelection } from "./use-detail-selection";

type Run = {
  id: string; state: string; startDate: string | null; endDate: string | null;
  duration: number | null; runType: string | null;
};
type Task = {
  id: string; state: string | null; tryNumber: number; startDate: string | null; endDate: string | null;
  duration: number | null;
};

function durationLabel(seconds: number | null) {
  if (seconds === null || !Number.isFinite(seconds)) return "—";
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return (hours ? hours + " ч " : "") + (minutes ? minutes + " мин " : "") + (total % 60) + " с";
}

function runDuration(run: Run) {
  if (run.duration !== null) return run.duration;
  if (!run.startDate) return null;
  const end = run.endDate ? Date.parse(run.endDate) : Date.now();
  return (end - Date.parse(run.startDate)) / 1000;
}

const runPath = (id: string) => "airflow/runs/" + encodeURIComponent(id);

function logAttention(message: string): AttentionTone | undefined {
  if (message.startsWith("Ошибка ") || message.endsWith("с ошибкой.")) return "error";
  if (message === "Airflow запланировал повтор шага.") return "warning";
}

function RunMode({ type }: { type: Run["runType"] }) {
  if (type !== "manual" && type !== "scheduled") return "—";
  const manual = type === "manual";
  const title = manual ? "Ручной запуск" : "Запуск по расписанию";
  return <span className="run-mode" title={title}>
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
      strokeLinecap="round" strokeLinejoin="round">
      {manual
        ? <path d="M8 15V6.5a1.5 1.5 0 0 1 3 0V10 4.5a1.5 1.5 0 0 1 3 0V10 6a1.5 1.5 0 0 1 3 0v5V8.5a1.5 1.5 0 0 1 3 0V15c0 4-2.7 6.5-6.5 6.5h-1c-2.2 0-3.5-.8-4.8-2.2l-3.5-3.8a1.6 1.6 0 0 1 2.4-2.2Z" />
        : <><circle cx={12} cy={12} r={9.5} /><path d="M12 6.5V12l3.5 2" /></>}
    </svg>
    <span className="sr-only">{title}</span>
  </span>;
}

export function AirflowPanel({ active, read, trigger }: {
  active: boolean; read: boolean; trigger: boolean;
}) {
  const { selection, setSelection, headingRef, close } = useDetailSelection();
  const [created, setCreated] = useState<Run>();
  const [offset, setOffset] = useState(0);
  const [range, setRange] = useState<DateRange>();
  const [revision, setRevision] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [confirmation, setConfirmation] = useState<string>();
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<Error>();
  const historyParams = new URLSearchParams({
    limit: String(PAGE_SIZE), offset: String(offset), ...(range && apiDateRange(range)),
  });
  const historyPath = "airflow/runs?" + historyParams;
  const history = useEndpoint<{ runs: Run[]; total: number }>(historyPath, {
    enabled: active && read, pollMs: 6000, revision, keepDataOnRefresh: true,
  });
  const selected = selection === undefined ? history.value?.runs[0]?.id : selection;
  const refreshHistory = () => setRevision((value) => value + 1);

  function changePeriod(next?: DateRange) {
    setRange(next);
    setOffset(0);
    setSelection(undefined);
  }

  async function start() {
    if (running) return;
    const confirmationId = confirmation ?? crypto.randomUUID();
    setConfirmation(confirmationId);
    setRunning(true);
    setError(undefined);
    try {
      const run = await requestJson<Run>("airflow/runs", postJson({ confirmationId }));
      setConfirmation(undefined);
      setCreated(run);
      setSelection(run.id);
      setOffset(0);
      refreshHistory();
      setConfirm(false);
    } catch (error) {
      setError(error instanceof Error ? error : new Error("Очередь не запущена."));
    } finally {
      setRunning(false);
    }
  }

  return <div className="workspace-grid" hidden={!active}>
    <section className="surface" aria-labelledby="airflow-runs-heading">
      <div className="surface-head">
        <div><h2 id="airflow-runs-heading">Запуски Airflow</h2><code className="context-code">partner_charges</code></div>
        {read && <button className="button secondary small" type="button" onClick={refreshHistory}>
          <Icon name="refresh" />Обновить список
        </button>}
      </div>
      {trigger && <ProcessingActions onStart={() => setConfirm(true)} />}
      {created && <Notice tone="success"><strong>Запуск создан</strong> <code>{created.id}</code>
        <button className="button secondary small" type="button"
          onClick={(event) => setSelection(created.id, event.currentTarget)}>Открыть статус</button>
      </Notice>}
      {read && <div>
        <DateFilter key={range ? "period" : "all"} value={range ?? { from: "", to: "" }}
          scope={{ report: "airflow", revision }} onChange={changePeriod}
          hint="По времени начала запуска. Обе даты входят в период.">
          {range && <button className="button secondary" type="button" onClick={() => changePeriod()}>
            За всё время
          </button>}
        </DateFilter>
        {history.loading && <Notice>Загружаем историю запусков…</Notice>}
        <ErrorNotice error={history.error} onRetry={refreshHistory} />
        {history.value && <>
          <Table label="История запусков Airflow" rows={history.value.runs} rowKey={(row) => row.id}
            rowClassName={(row) => row.runType === "manual" ? "airflow-run-manual" : undefined}
            selectedKey={selected ?? undefined} empty={range ? "За выбранный период запусков нет." : "Запусков пока нет."}
            columns={[
              { label: "ID запуска", cell: (row) => (
                <button type="button" className="text-button id" aria-pressed={selected === row.id}
                  onClick={(event) => setSelection(row.id, event.currentTarget)}>
                  <code>{row.id}</code><Icon name="chevron" />
                </button>
              ) },
              { label: "Статус", cell: (row) => <Status value={row.state} /> },
              { label: "Начало", cell: (row) => formatTime(row.startDate) },
              { label: "Длительность", cell: (row) => durationLabel(runDuration(row)) },
              { label: "Режим", cell: (row) => <RunMode type={row.runType} /> },
              { label: "Тип", cell: (row) => row.runType === "manual" ? "Ручной" : row.runType === "scheduled" ? "По расписанию" : row.runType },
            ]} />
          <Pager size={PAGE_SIZE} offset={offset} count={history.value.runs.length} onChange={(next) => {
            setOffset(next); setSelection(undefined);
          }} />
        </>}
      </div>}
    </section>
    {active && selected && <RunDetail key={selected} id={selected} read={read}
      created={selected === created?.id ? created : undefined} headingRef={headingRef} onClose={close} />}
    <Modal open={confirm} title="Запустить обработку очереди?" onClose={() => setConfirm(false)}>
      <p>Airflow создаст запуск <code>partner_charges</code> в режиме <code>resume</code>.</p>
      <ErrorNotice error={error} />
      <div className="dialog-actions">
        <button type="button" className="button secondary" onClick={() => setConfirm(false)}>Отмена</button>
        <button type="button" className="button primary" disabled={running} onClick={() => void start()}>
          <Icon name="run" />{running ? "Запускаем…" : "Подтвердить запуск"}
        </button>
      </div>
    </Modal>
  </div>;
}

function ProcessingActions({ onStart }: { onStart: () => void }) {
  const path = "airflow/schedule";
  const title = "Назначить время автоматической обработки";
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [draft, setDraft] = useState<string>();
  const [saved, setSaved] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error>();
  const schedule = useEndpoint<{ time: string }>(path, { enabled: open, revision });
  const time = draft ?? schedule.value?.time ?? "";

  function edit() {
    setDraft(undefined);
    setError(undefined);
    setRevision((value) => value + 1);
    setOpen(true);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError(undefined);
    try {
      const result = await requestJson<{ time: string }>(path, { ...postJson({ time }), method: "PATCH" });
      setSaved(result.time);
      setOpen(false);
    } catch (error) {
      setError(error instanceof Error ? error : new Error("Время обработки не сохранено."));
    } finally {
      setSaving(false);
    }
  }

  return <div className="processing-actions">
    <div className="actions">
      <button type="button" className="button primary" onClick={onStart}>
        <Icon name="run" />Запустить обработку файлов сейчас
      </button>
      <button type="button" className="button secondary" onClick={edit}>
        <Icon name="clock" />{title}
      </button>
    </div>
    {saved && <Notice tone="success">Сохранено {saved} ({TIME_ZONE}). Airflow применит время при обновлении DAG.</Notice>}
    <Modal open={open} title={title} onClose={() => { if (!saving) setOpen(false); }}>
      <form className="dialog-form" onSubmit={(event) => void save(event)}>
        <p>Обработка запускается ежедневно по времени {TIME_ZONE}.</p>
        {schedule.loading && <Notice>Загружаем расписание…</Notice>}
        <ErrorNotice error={schedule.error} />
        <label>Время<input type="time" required value={time} disabled={schedule.loading || saving}
          onChange={(event) => setDraft(event.target.value)} /></label>
        <ErrorNotice error={error} />
        <div className="dialog-actions">
          <button type="button" className="button secondary" disabled={saving} onClick={() => setOpen(false)}>Отмена</button>
          <button type="submit" className="button primary" disabled={!time || saving || schedule.loading}>
            {saving ? "Сохраняем…" : "Сохранить"}
          </button>
        </div>
      </form>
    </Modal>
  </div>;
}

function RunDetail({ id, read, created, onClose, headingRef }: {
  id: string; read: boolean; created?: Run; onClose: () => void; headingRef: Ref<HTMLHeadingElement>;
}) {
  const [task, setTask] = useState<Task>();
  const run = useEndpoint<Run>(runPath(id), { pollMs: 4000 });
  const tasks = useEndpoint<{ tasks: Task[] }>(runPath(id) + "/tasks", { enabled: read, pollMs: 4000 });
  const current = run.value ?? created;
  return <section className="surface" aria-label="Сведения о запуске">
    <div className="surface-head detail-head">
      <div><h2 ref={headingRef} tabIndex={-1} className="detail-anchor">Сведения о запуске</h2>
        <code className="file-id">{id}</code></div>
      <button type="button" className="button small secondary" onClick={onClose}>Закрыть</button>
    </div>
    {run.loading && !current && <Notice>Получаем статус запуска…</Notice>}
    <ErrorNotice error={run.error} />
    {current && <div className="detail-meta">
      <Status value={current.state} />
      {read && <>
        <span>Начало {formatTime(current.startDate)}</span>
        <span>Окончание {formatTime(current.endDate)}</span>
        <span>Длительность {durationLabel(runDuration(current))}</span>
      </>}
    </div>}
    {read && <>
      <h3>Шаги DAG</h3>
      {tasks.loading && <Notice>Загружаем шаги…</Notice>}
      <ErrorNotice error={tasks.error} />
      {tasks.value && <Table label="Шаги DAG" rows={tasks.value.tasks} rowKey={(row) => row.id}
        empty="Airflow ещё не создал шаги для запуска."
        columns={[
          { label: "Шаг", cell: (row) => <button type="button" className="text-button"
            aria-pressed={task?.id === row.id} onClick={() => setTask(row)}>{row.id}<Icon name="chevron" /></button> },
          { label: "Статус", cell: (row) => <Status value={row.state} /> },
          { label: "Попытка", numeric: true, cell: (row) => (
            <AttentionValue tone={row.tryNumber ? statusAttention(row.state) : undefined}>{row.tryNumber || "—"}</AttentionValue>
          ) },
          { label: "Начало", cell: (row) => formatTime(row.startDate) },
          { label: "Длительность", cell: (row) => durationLabel(row.duration) },
        ]} />}
      {task && <TaskDetail key={task.id} runId={id} task={task} />}
    </>}
  </section>;
}

function TaskDetail({ runId, task }: { runId: string; task: Task }) {
  const base = runPath(runId) + "/tasks/" + encodeURIComponent(task.id);
  const [revision, setRevision] = useState(0);
  const tries = useEndpoint<{ tries: Task[] }>(base + "/tries", { revision });
  const [number, setNumber] = useState<number>();
  const logs = useEndpoint<{ messages: string[] }>(base + "/logs?tryNumber=" + (number ?? 1), {
    enabled: number !== undefined, revision,
  });
  return <div className="file-report">
    <div className="surface-head subsection-head">
      <h3>Попытки шага <code>{task.id}</code></h3>
      <button type="button" className="button small secondary" onClick={() => setRevision((value) => value + 1)}>
        Обновить попытки и журнал
      </button>
    </div>
    {tries.loading && <Notice>Загружаем попытки…</Notice>}
    <ErrorNotice error={tries.error} />
    {tries.value && <Table label={"Попытки шага " + task.id} rows={tries.value.tries} rowKey={(row) => row.tryNumber}
      empty="Airflow ещё не записал попытки."
      columns={[
        { label: "Попытка", cell: (row) => <AttentionValue tone={statusAttention(row.state)}>{row.tryNumber}</AttentionValue> },
        { label: "Статус", cell: (row) => <Status value={row.state} /> },
        { label: "Начало", cell: (row) => formatTime(row.startDate) },
        { label: "Длительность", cell: (row) => durationLabel(row.duration) },
        { label: "Журнал", cell: (row) => (
          <button type="button" className="text-button" disabled={!row.tryNumber}
            aria-pressed={number === row.tryNumber} onClick={() => setNumber(row.tryNumber)}>Открыть журнал</button>
        ) },
      ]} />}
    {number !== undefined && <div className="task-log">
      <h3>Журнал попытки {number}</h3>
      {logs.loading && <Notice>Загружаем журнал…</Notice>}
      <ErrorNotice error={logs.error} />
      {logs.value && (logs.value.messages.length
        ? <pre tabIndex={0} className="payload" aria-label="Журнал Airflow">
          {logs.value.messages.map((message, index) => <Fragment key={message}>
            {index > 0 && "\n"}<AttentionValue tone={logAttention(message)}>{message}</AttentionValue>
          </Fragment>)}
        </pre>
        : <Notice>Технических сообщений пока нет.</Notice>)}
    </div>}
  </div>;
}
