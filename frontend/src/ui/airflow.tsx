import { useState } from "react";
import { formatTime } from "./calendar";
import { postJson, requestJson, type Session } from "./client";
import { DetailHeading, ErrorNotice, Icon, Modal, Notice, Pager, Status, Table } from "./components";
import { PAGE_SIZE } from "./file-detail";
import { useEndpoint } from "./query";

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

export function AirflowPanel({ active, read, links, demo, confirm, onConfirmChange }: {
  active: boolean; read: boolean; links: Session["links"]; demo: boolean;
  confirm: boolean; onConfirmChange: (open: boolean) => void;
}) {
  const [selection, setSelection] = useState<string | null>();
  const [created, setCreated] = useState<Run>();
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [confirmation, setConfirmation] = useState<string>();
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<Error>();
  const historyPath = "airflow/runs?limit=" + PAGE_SIZE + "&offset=" + offset;
  const history = useEndpoint<{ runs: Run[]; total: number }>(historyPath, { enabled: active && read, pollMs: 6000, revision });
  const selected = selection === undefined ? history.value?.runs[0]?.id : selection;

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
      setRevision((value) => value + 1);
      onConfirmChange(false);
    } catch (error) {
      setError(error instanceof Error ? error : new Error("Очередь не запущена."));
    } finally {
      setRunning(false);
    }
  }

  return <div className="workspace-grid" hidden={!active}>
    <section className="surface">
      <div className="surface-head">
        <div><h2>Запуски Airflow</h2><code className="context-code">partner_charges</code></div>
        <div className="actions">
          {links && <>
            <a className="button secondary small" href={links.airflow} target="_blank" rel="noreferrer">
              Открыть Airflow<Icon name="out" />
            </a>
            <a className="button secondary small" href={links.dag} target="_blank" rel="noreferrer">
              Открыть DAG<Icon name="out" />
            </a>
            {links.apiDocs && <>
              <a className="button secondary small" href={links.apiDocs.swagger} target="_blank" rel="noreferrer">
                Открыть Swagger<Icon name="out" />
              </a>
              <a className="button secondary small" href={links.apiDocs.redoc} target="_blank" rel="noreferrer">
                Открыть ReDoc<Icon name="out" />
              </a>
            </>}
          </>}
        </div>
      </div>
      {links && <p className="hint">{demo
        ? <>Пароль для входа в Airflow хранится в <code>.local/secrets/airflow-passwords.json</code>.</>
        : "Логин и пароль для Airflow выдаёт администратор установки."}</p>}
      {created && <Notice tone="success"><strong>Запуск создан</strong> <code>{created.id}</code>
        <button className="button secondary small" type="button" onClick={() => setSelection(created.id)}>Открыть статус</button>
      </Notice>}
      {read && <div>
        {history.loading && <Notice>Загружаем историю запусков…</Notice>}
        <ErrorNotice error={history.error} onRetry={() => setRevision((value) => value + 1)} />
        {history.value && <>
          <Table label="История запусков Airflow" rows={history.value.runs} rowKey={(row) => row.id}
            selectedKey={selected ?? undefined} empty="Запусков пока нет."
            columns={[
              { label: "ID запуска", cell: (row) => (
                <button type="button" className="text-button id" aria-pressed={selected === row.id} onClick={() => setSelection(row.id)}>
                  <code>{row.id}</code><Icon name="chevron" />
                </button>
              ) },
              { label: "Статус", cell: (row) => <Status value={row.state} /> },
              { label: "Начало", cell: (row) => formatTime(row.startDate) },
              { label: "Длительность", cell: (row) => durationLabel(runDuration(row)) },
              { label: "Тип", cell: (row) => row.runType === "manual" ? "Ручной" : row.runType === "scheduled" ? "По расписанию" : row.runType },
            ]} />
          <Pager size={PAGE_SIZE} offset={offset} count={history.value.runs.length} onChange={(next) => {
            setOffset(next); setSelection(undefined);
          }} />
        </>}
      </div>}
    </section>
    {active && selected && <RunDetail key={selected} id={selected} read={read}
      created={selected === created?.id ? created : undefined} onClose={() => setSelection(null)} />}
    <Modal open={confirm} title="Запустить обработку очереди?" onClose={() => onConfirmChange(false)}>
      <p>Airflow создаст запуск <code>partner_charges</code> в режиме <code>resume</code>.</p>
      <ErrorNotice error={error} />
      <div className="dialog-actions">
        <button type="button" className="button secondary" onClick={() => onConfirmChange(false)}>Отмена</button>
        <button type="button" className="button primary" disabled={running} onClick={() => void start()}>
          <Icon name="run" />{running ? "Запускаем…" : "Подтвердить запуск"}
        </button>
      </div>
    </Modal>
  </div>;
}

function RunDetail({ id, read, created, onClose }: { id: string; read: boolean; created?: Run; onClose: () => void }) {
  const [task, setTask] = useState<Task>();
  const run = useEndpoint<Run>(runPath(id), { pollMs: 4000 });
  const tasks = useEndpoint<{ tasks: Task[] }>(runPath(id) + "/tasks", { enabled: read, pollMs: 4000 });
  const current = run.value ?? created;
  return <section className="surface" aria-label="Сведения о запуске">
    <div className="surface-head detail-head">
      <div><DetailHeading>Сведения о запуске</DetailHeading><code className="file-id">{id}</code></div>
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
          { label: "Попытка", numeric: true, cell: (row) => row.tryNumber || "—" },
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
        { label: "Попытка", cell: (row) => row.tryNumber },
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
        ? <pre tabIndex={0} className="payload" aria-label="Журнал Airflow">{logs.value.messages.join("\n")}</pre>
        : <Notice>Технических сообщений пока нет.</Notice>)}
    </div>}
  </div>;
}
