import { Fragment, useState, type FormEvent, type Ref } from "react";
import { apiDateRange, formatTime, TIME_ZONE, type DateRange } from "./calendar";
import { postJson, requestJson } from "./client";
import { AttentionValue, ErrorNotice, Icon, Modal, Notice, Pager, Status, Table, statusAttention, statusLabel, type AttentionTone } from "./components";
import { DateFilter } from "./date-picker";
import { PAGE_SIZE } from "./file-detail";
import { useEndpoint } from "./query";
import { useDetailSelection } from "./use-detail-selection";
import { useI18n } from "./i18n";
import { translateDiagnostic, type Translate } from "./translations";

type Run = {
  id: string; state: string; startDate: string | null; endDate: string | null;
  duration: number | null; runType: string | null;
};
type Task = {
  id: string; state: string | null; tryNumber: number; startDate: string | null; endDate: string | null;
  duration: number | null;
};

function durationLabel(seconds: number | null, t: Translate) {
  if (seconds === null || !Number.isFinite(seconds)) return "—";
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return (hours ? hours + " " + t("ч") + " " : "") + (minutes ? minutes + " " + t("мин") + " " : "") + (total % 60) + " " + t("с");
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
  const { t } = useI18n();
  if (type !== "manual" && type !== "scheduled") return "—";
  const manual = type === "manual";
  const title = manual ? t("Ручной запуск") : t("Запуск по расписанию");
  return <span className="run-mode" data-mode={type}
    data-ui-hint={manual ? t("Этот запуск был создан вручную.") : t("Этот запуск был создан автоматически по расписанию.")}>
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
      strokeLinecap="round" strokeLinejoin="round">
      {manual
        ? <path d="M8 15V6.5a1.5 1.5 0 0 1 3 0V10 4.5a1.5 1.5 0 0 1 3 0V10 6a1.5 1.5 0 0 1 3 0v5V8.5a1.5 1.5 0 0 1 3 0V15c0 4-2.7 6.5-6.5 6.5h-1c-2.2 0-3.5-.8-4.8-2.2l-3.5-3.8a1.6 1.6 0 0 1 2.4-2.2Z" />
        : <><circle cx={12} cy={12} r={9.5} /><path d="M12 6.5V12l3.5 2" /></>}
    </svg>
    <span className="sr-only">{title}</span>
  </span>;
}

function runTypeLabel(type: Run["runType"], t: Translate) {
  return type === "manual" ? t("Ручной") : type === "scheduled" ? t("По расписанию") : type;
}

export function AirflowPanel({ active, read, trigger }: {
  active: boolean; read: boolean; trigger: boolean;
}) {
  const { locale, t } = useI18n();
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
        <div><h2 id="airflow-runs-heading">{t("Запуски Airflow")}</h2><code className="context-code">partner_charges</code></div>
        {read && <button className="button secondary small" type="button" onClick={refreshHistory} data-ui-hint={t("Обновляет список запусков Airflow за выбранный период.")}>
          <Icon name="refresh" />{t("Обновить список")}
        </button>}
      </div>
      {trigger && <ProcessingActions onStart={() => setConfirm(true)} />}
      {created && <Notice tone="success"><strong>{t("Запуск создан")}</strong> <code>{created.id}</code>
        <button className="button secondary small" type="button"
          onClick={(event) => setSelection(created.id, event.currentTarget)} data-ui-hint={t("Переходит к состоянию и шагам только что созданного запуска.")}>{t("Открыть статус")}</button>
      </Notice>}
      {read && <div>
        <DateFilter key={range ? "period" : "all"} value={range ?? { from: "", to: "" }}
          scope={{ report: "airflow", revision }} onChange={changePeriod}
          hint={t("По времени начала запуска. Обе даты входят в период.")}>
          {range && <button className="button secondary" type="button" onClick={() => changePeriod()} data-ui-hint={t("Снимает ограничение по датам начала запусков Airflow.")}>
            {t("За всё время")}
          </button>}
        </DateFilter>
        {history.loading && <Notice>{t("Загружаем историю запусков…")}</Notice>}
        <ErrorNotice error={history.error} onRetry={refreshHistory} />
        {history.value && <>
          <Table label={t("История запусков Airflow")} rows={history.value.runs} rowKey={(row) => row.id}
            rowClassName={() => "airflow-run-row"}
            selectedKey={selected ?? undefined} empty={range ? t("За выбранный период запусков нет.") : t("Запусков пока нет.")}
            columns={[
              { label: t("ID запуска"), sort: (row) => row.id, cell: (row) => (
                <button type="button" className="text-button id" aria-pressed={selected === row.id} data-ui-hint={t("Открывает сведения о запуске, его шагах и попытках.")}
                  onClick={(event) => setSelection(row.id, event.currentTarget)}>
                  <code>{row.id}</code><Icon name="chevron" />
                </button>
              ) },
              { label: t("Статус"), sort: (row) => statusLabel(row.state, t), cell: (row) => <Status value={row.state} /> },
              { label: t("Начало"), sort: (row) => Date.parse(row.startDate ?? ""), cell: (row) => formatTime(row.startDate, locale) },
              { label: t("Длительность"), sort: runDuration, cell: (row) => durationLabel(runDuration(row), t) },
              { label: t("Режим"), sort: (row) => runTypeLabel(row.runType, t), cell: (row) => <RunMode type={row.runType} /> },
              { label: t("Тип"), sort: (row) => runTypeLabel(row.runType, t), cell: (row) => runTypeLabel(row.runType, t) },
            ]} />
          <Pager size={PAGE_SIZE} offset={offset} count={history.value.runs.length} onChange={(next) => {
            setOffset(next); setSelection(undefined);
          }} />
        </>}
      </div>}
    </section>
    {active && selected && <RunDetail key={selected} id={selected} read={read}
      created={selected === created?.id ? created : undefined} headingRef={headingRef} onClose={close} />}
    <Modal open={confirm} title={t("Запустить обработку очереди?")} onClose={() => setConfirm(false)}>
      <p>{t("Airflow создаст запуск partner_charges в режиме resume.")}</p>
      <ErrorNotice error={error} />
      <div className="dialog-actions">
        <button type="button" className="button secondary" onClick={() => setConfirm(false)} data-ui-hint={t("Закрывает подтверждение. Запуск Airflow не создаётся.")}>{t("Отмена")}</button>
        <button type="button" className="button primary" disabled={running} onClick={() => void start()} data-ui-hint={t("Создаёт запуск DAG partner_charges для обработки очереди файлов.")}>
          <Icon name="run" />{running ? t("Запускаем…") : t("Подтвердить запуск")}
        </button>
      </div>
    </Modal>
  </div>;
}

function ProcessingActions({ onStart }: { onStart: () => void }) {
  const { t } = useI18n();
  const path = "airflow/schedule";
  const title = t("Назначить время обработки Airflow");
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
      <button type="button" className="button primary" onClick={onStart} data-ui-hint={t("Открывает подтверждение внеочередной обработки файлов в очереди Airflow.")}>
        <Icon name="run" />{t("Запустить обработку файлов сейчас")}
      </button>
      <button type="button" className="button secondary" onClick={edit} data-ui-hint={t("Открывает настройку времени ежедневной обработки по Europe/Minsk.")}>
        <Icon name="clock" />{title}
      </button>
    </div>
    {saved && <Notice tone="success">{t("Сохранено {time} ({zone}). Airflow применит время при обновлении DAG.", { time: saved, zone: TIME_ZONE })}</Notice>}
    <Modal open={open} title={title} onClose={() => { if (!saving) setOpen(false); }}>
      <form className="dialog-form" onSubmit={(event) => void save(event)}>
        <p>{t("Обработка запускается ежедневно по времени {zone}.", { zone: TIME_ZONE })}</p>
        {schedule.loading && <Notice>{t("Загружаем расписание…")}</Notice>}
        <ErrorNotice error={schedule.error} />
        <label>{t("Время")}<input type="time" data-ui-hint={t("Задаёт время ежедневного запуска DAG по Europe/Minsk.")} required value={time} disabled={schedule.loading || saving}
          onChange={(event) => setDraft(event.target.value)} /></label>
        <ErrorNotice error={error} />
        <div className="dialog-actions">
          <button type="button" className="button secondary" disabled={saving} onClick={() => setOpen(false)} data-ui-hint={t("Закрывает настройки расписания без сохранения.")}>{t("Отмена")}</button>
          <button type="submit" className="button primary" data-ui-hint={t("Сохраняет новое время ежедневной обработки в Airflow.")} disabled={!time || saving || schedule.loading}>
            {saving ? t("Сохраняем…") : t("Сохранить")}
          </button>
        </div>
      </form>
    </Modal>
  </div>;
}

function RunDetail({ id, read, created, onClose, headingRef }: {
  id: string; read: boolean; created?: Run; onClose: () => void; headingRef: Ref<HTMLHeadingElement>;
}) {
  const { locale, t } = useI18n();
  const [task, setTask] = useState<Task>();
  const run = useEndpoint<Run>(runPath(id), { pollMs: 4000 });
  const tasks = useEndpoint<{ tasks: Task[] }>(runPath(id) + "/tasks", { enabled: read, pollMs: 4000 });
  const current = run.value ?? created;
  return <section className="surface" aria-label={t("Сведения о запуске")}>
    <div className="surface-head detail-head">
      <div><h2 ref={headingRef} tabIndex={-1} className="detail-anchor">{t("Сведения о запуске")}</h2>
        <code className="file-id">{id}</code></div>
      <button type="button" className="button small secondary" onClick={onClose} data-ui-hint={t("Закрывает сведения о запуске и возвращает в список Airflow.")}>{t("Закрыть")}</button>
    </div>
    {run.loading && !current && <Notice>{t("Получаем статус запуска…")}</Notice>}
    <ErrorNotice error={run.error} />
    {current && <div className="detail-meta">
      <Status value={current.state} />
      {read && <>
        <span>{t("Начало") + " "}{formatTime(current.startDate, locale)}</span>
        <span>{t("Окончание") + " "}{formatTime(current.endDate, locale)}</span>
        <span>{t("Длительность") + " "}{durationLabel(runDuration(current), t)}</span>
      </>}
    </div>}
    {read && <>
      <h3>{t("Шаги DAG")}</h3>
      {tasks.loading && <Notice>{t("Загружаем шаги…")}</Notice>}
      <ErrorNotice error={tasks.error} />
      {tasks.value && <Table label={t("Шаги DAG")} rows={tasks.value.tasks} rowKey={(row) => row.id}
        empty={t("Airflow ещё не создал шаги для запуска.")}
        columns={[
          { label: t("Шаг"), sort: (row) => row.id, cell: (row) => <button type="button" className="text-button"
            aria-pressed={task?.id === row.id} data-ui-hint={t("Показывает попытки этого шага и доступные журналы.")} onClick={() => setTask(row)}>{row.id}<Icon name="chevron" /></button> },
          { label: t("Статус"), sort: (row) => row.state && statusLabel(row.state, t), cell: (row) => <Status value={row.state} /> },
          { label: t("Попытка"), numeric: true, sort: (row) => row.tryNumber || undefined, cell: (row) => (
            <AttentionValue tone={row.tryNumber ? statusAttention(row.state) : undefined}>{row.tryNumber || "—"}</AttentionValue>
          ) },
          { label: t("Начало"), sort: (row) => Date.parse(row.startDate ?? ""), cell: (row) => formatTime(row.startDate, locale) },
          { label: t("Длительность"), sort: (row) => row.duration, cell: (row) => durationLabel(row.duration, t) },
        ]} />}
      {task && <TaskDetail key={task.id} runId={id} task={task} />}
    </>}
  </section>;
}

function TaskDetail({ runId, task }: { runId: string; task: Task }) {
  const { locale, t } = useI18n();
  const base = runPath(runId) + "/tasks/" + encodeURIComponent(task.id);
  const [revision, setRevision] = useState(0);
  const tries = useEndpoint<{ tries: Task[] }>(base + "/tries", { revision });
  const [number, setNumber] = useState<number>();
  const logs = useEndpoint<{ messages: string[] }>(base + "/logs?tryNumber=" + (number ?? 1), {
    enabled: number !== undefined, revision,
  });
  return <div className="file-report">
    <div className="surface-head subsection-head">
      <h3>{t("Попытки шага {task}", { task: task.id })}</h3>
      <button type="button" className="button small secondary" onClick={() => setRevision((value) => value + 1)} data-ui-hint={t("Повторно запрашивает попытки шага и журнал выбранной попытки.")}>
        {t("Обновить попытки и журнал")}
      </button>
    </div>
    {tries.loading && <Notice>{t("Загружаем попытки…")}</Notice>}
    <ErrorNotice error={tries.error} />
    {tries.value && <Table label={t("Попытки шага {task}", { task: task.id })} rows={tries.value.tries} rowKey={(row) => row.tryNumber}
      empty={t("Airflow ещё не записал попытки.")}
      columns={[
        { label: t("Попытка"), sort: (row) => row.tryNumber, cell: (row) => <AttentionValue tone={statusAttention(row.state)}>{row.tryNumber}</AttentionValue> },
        { label: t("Статус"), sort: (row) => row.state && statusLabel(row.state, t), cell: (row) => <Status value={row.state} /> },
        { label: t("Начало"), sort: (row) => Date.parse(row.startDate ?? ""), cell: (row) => formatTime(row.startDate, locale) },
        { label: t("Длительность"), sort: (row) => row.duration, cell: (row) => durationLabel(row.duration, t) },
        { label: t("Журнал"), cell: (row) => (
          <button type="button" className="text-button" disabled={!row.tryNumber} data-ui-hint={t("Открывает доступные события и ошибки выбранной попытки шага.")}
            aria-pressed={number === row.tryNumber} onClick={() => setNumber(row.tryNumber)}>{t("Открыть журнал")}</button>
        ) },
      ]} />}
    {number !== undefined && <div className="task-log">
      <h3>{t("Журнал попытки") + " "}{number}</h3>
      {logs.loading && <Notice>{t("Загружаем журнал…")}</Notice>}
      <ErrorNotice error={logs.error} />
      {logs.value && (logs.value.messages.length
        ? <pre tabIndex={0} className="payload" aria-label={t("Журнал Airflow")}>
          {logs.value.messages.map((message, index) => <Fragment key={message}>
            {index > 0 && "\n"}<AttentionValue tone={logAttention(message)}>{translateDiagnostic(t, message)}</AttentionValue>
          </Fragment>)}
        </pre>
        : <Notice>{t("Технических сообщений пока нет.")}</Notice>)}
    </div>}
  </div>;
}
