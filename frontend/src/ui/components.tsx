import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { type DateRange, TIME_ZONE } from "./calendar";
import { BrowserError } from "./client";

type IconName = "files" | "report" | "pipeline" | "api" | "key" | "upload" | "run" | "clock" | "out" | "chevron" | "refresh" | "arrow";

const iconSymbols: Record<IconName, string> = {
  files: "▤", report: "▥", pipeline: "⇄", api: "‹›", key: "⌑", upload: "↑", run: "▷", clock: "◷",
  out: "↗", chevron: "›", refresh: "↻", arrow: "→",
};

export function Icon({ name, className }: { name: IconName; className?: string }) {
  return <span className={["icon", className].filter(Boolean).join(" ")} aria-hidden="true">{iconSymbols[name]}</span>;
}

export function Tabs<T extends string>({ tabs, value, onChange }: {
  tabs: { id: T; label: string; icon: IconName }[];
  value: T;
  onChange: (next: T) => void;
}) {
  function handleKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const steps: Record<string, number> = {
      ArrowLeft: (index + tabs.length - 1) % tabs.length,
      ArrowRight: (index + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    };
    if (!(event.key in steps)) return;
    event.preventDefault();
    const items = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    items?.item(steps[event.key])?.focus();
  }

  return <div className="workspace-tabs" role="tablist" aria-label="Рабочие разделы">
    {tabs.map(({ id, label, icon }, index) => (
      <button key={id} type="button" id={"tab-" + id} role="tab" aria-selected={id === value}
        aria-controls={"panel-" + id} tabIndex={id === value ? 0 : -1}
        onKeyDown={(event) => handleKey(event, index)} onClick={() => onChange(id)}>
        <Icon name={icon} />{label}
      </button>
    ))}
  </div>;
}

const statuses: Record<string, [label: string, tone: string]> = {
  pending: ["Ожидает обработки", "amber"],
  queued: ["В очереди", "amber"],
  scheduled: ["Запланировано", "amber"],
  running: ["Выполняется", "blue"],
  up_for_retry: ["Ждёт повтора", "amber"],
  up_for_reschedule: ["Переназначено", "amber"],
  deferred: ["Отложено", "amber"],
  processed: ["Обработан", "green"],
  success: ["Успешно", "green"],
  completed: ["Завершено", "green"],
  partial: ["Обработан частично", "amber"],
  duplicate: ["Дубликат", "slate"],
  skipped: ["Пропущено", "slate"],
  removed: ["Удалено", "slate"],
  invalid: ["Ошибка в файле", "red"],
  failed: ["Ошибка", "red"],
  upstream_failed: ["Ошибка предыдущего шага", "red"],
};

export function Status({ value }: { value?: string | null }) {
  const [label, tone] = value ? (statuses[value] ?? [value, "slate"]) : ["Без статуса", "slate"];
  return <span className={"status status-" + tone}><span className="status-dot" aria-hidden="true" />{label}</span>;
}

export type AttentionTone = "error" | "warning";

export function statusAttention(value?: string | null): AttentionTone | undefined {
  if (value && statuses[value]?.[1] === "red") return "error";
  if (value === "partial" || value === "up_for_retry") return "warning";
}

export function AttentionValue({ tone, children }: { tone?: AttentionTone; children: ReactNode }) {
  return tone ? <strong className={"attention-value attention-" + tone}>{children}</strong> : <>{children}</>;
}

export function RejectedCount({ value }: { value: number }) {
  return <AttentionValue tone={value > 0 ? "error" : undefined}>{value}</AttentionValue>;
}

export function Notice({ children, tone = "neutral" }: {
  children: ReactNode; tone?: "neutral" | "error" | "success" | "warning";
}) {
  return <div className={"notice notice-" + tone} role={tone === "error" ? "alert" : "status"}>{children}</div>;
}

export function Timing({ milliseconds }: { milliseconds?: number | null }) {
  if (milliseconds === undefined) return null;
  return <span className="timing">
    {milliseconds === null ? "Замер Oracle отсутствует" : <>Oracle DB - <strong>{milliseconds}</strong> мс</>}
  </span>;
}

export type Column<Row> = { label: string; cell: (row: Row) => ReactNode; numeric?: boolean };
const VISIBLE_TABLE_ROWS = 5;

export function Table<Row>({ rows, columns, rowKey, label, selectedKey, empty = "Записей за выбранный период нет." }: {
  rows: Row[];
  columns: Column<Row>[];
  rowKey: (row: Row) => string | number;
  label: string;
  selectedKey?: string | number;
  empty?: string;
}) {
  const scrollPort = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);

  useLayoutEffect(() => {
    const viewport = scrollPort.current;
    const table = tableRef.current;
    if (!viewport || !table) return;
    if (rows.length <= VISIBLE_TABLE_ROWS) {
      viewport.style.removeProperty("--table-window-height");
      return;
    }
    const visibleRows = Array.from(table.tBodies[0].rows).slice(0, VISIBLE_TABLE_ROWS);
    const lastVisibleRow = visibleRows[VISIBLE_TABLE_ROWS - 1];
    const measure = () => {
      const content = lastVisibleRow.getBoundingClientRect().bottom - table.getBoundingClientRect().top;
      if (!content) return;
      const chrome = viewport.offsetHeight - viewport.clientHeight;
      viewport.style.setProperty("--table-window-height", `${Math.floor(content + chrome)}px`);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(table);
    for (const row of visibleRows) observer.observe(row);
    measure();
    return () => observer.disconnect();
  }, [rows]);

  if (rows.length === 0) return <Notice>{empty}</Notice>;
  return <div ref={scrollPort} className="table-scroll" tabIndex={0} role="region" aria-label={label}>
    <table ref={tableRef}>
      <caption className="sr-only">{label}</caption>
      <thead><tr>{columns.map(({ label, numeric }) => (
        <th key={label} scope="col" className={numeric ? "numeric" : undefined}>{label}</th>
      ))}</tr></thead>
      <tbody>{rows.map((row) => <tr key={rowKey(row)} data-selected={rowKey(row) === selectedKey || undefined}>
        {columns.map(({ label, numeric, cell }) => (
          <td key={label} className={numeric ? "numeric" : undefined}>{cell(row)}</td>
        ))}
      </tr>)}</tbody>
    </table>
  </div>;
}

export function Pager({ offset, size, count, onChange }: {
  offset: number; size: number; count: number; onChange: (offset: number) => void;
}) {
  if (!offset && count < size) return null;
  return <div className="pager" role="group" aria-label="Страницы результатов">
    <span>{count > 0 ? "Строки " + (offset + 1) + "–" + (offset + count) : "Нет строк на странице"}</span>
    <button className="button small secondary" type="button" disabled={!offset}
      onClick={() => onChange(Math.max(0, offset - size))}>Назад</button>
    <button className="button small secondary" type="button" disabled={count < size}
      onClick={() => onChange(offset + size)}>Далее</button>
  </div>;
}

export function DateFilter({ value, onChange, children }: {
  value: DateRange;
  onChange: (next: DateRange, data: FormData) => void;
  children?: ReactNode;
}) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState("");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (draft.to <= draft.from) {
      setError("Конец периода должен быть позже начала.");
      return;
    }
    setError("");
    onChange(draft, new FormData(event.currentTarget));
  }
  return <div className="filter">
    <form className="toolbar" onSubmit={submit} aria-describedby={id}>
      <label className="date-field"><span>С</span><input type="date" required name="from" value={draft.from}
        onChange={(event) => setDraft({ ...draft, from: event.target.value })} /></label>
      <label className="date-field"><span>До</span><input type="date" required name="to" value={draft.to}
        onChange={(event) => setDraft({ ...draft, to: event.target.value })} /></label>
      {children}
      <button className="button secondary" type="submit">Применить</button>
    </form>
    <p className="hint" id={id}>{TIME_ZONE} · Дата окончания не входит в период.</p>
    {error && <Notice tone="error">{error}</Notice>}
  </div>;
}

export function Modal({ open, title, onClose, children }: {
  open: boolean; title: string; onClose: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return <dialog ref={ref} aria-labelledby={titleId} onCancel={(event) => {
    event.preventDefault();
    onClose();
  }}>
    <h2 id={titleId}>{title}</h2>
    {open && children}
  </dialog>;
}

export function ErrorNotice({ error, onRetry }: { error?: Error; onRetry?: () => void }) {
  if (!error) return null;
  return <Notice tone="error">
    {error instanceof BrowserError && <AttentionValue tone="error">HTTP {error.status}</AttentionValue>}
    <span>{error.message}</span>
    {onRetry && <button className="button small secondary" type="button" onClick={onRetry}>Повторить</button>}
  </Notice>;
}


export function DetailHeading({ children, focusOnMount = true }: { children: ReactNode; focusOnMount?: boolean }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!focusOnMount) return;
    const previous = document.activeElement;
    heading.current?.focus();
    return () => {
      if (document.activeElement === document.body && previous instanceof HTMLElement && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [focusOnMount]);
  return <h2 ref={heading} tabIndex={-1}>{children}</h2>;
}
