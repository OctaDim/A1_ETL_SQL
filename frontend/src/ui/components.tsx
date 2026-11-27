import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { BrowserError } from "./client";
import { columnHints, statusHints } from "./hint-glossary";
import { useI18n } from "./i18n";
import { sortTableRows, type SortDirection, type SortValue } from "./table-sorting";
import { translateDiagnostic, type Translate } from "./translations";

type IconName = "files" | "report" | "pipeline" | "api" | "key" | "upload" | "run" | "clock" | "out" | "chevron" | "refresh" | "arrow";

const iconSymbols: Record<IconName, string> = {
  files: "▤", report: "▥", pipeline: "⇄", api: "‹›", key: "⌑", upload: "↑", run: "▷", clock: "◷",
  out: "↗", chevron: "›", refresh: "↻", arrow: "→",
};

export function Icon({ name, className }: { name: IconName; className?: string }) {
  return <span className={["icon", className].filter(Boolean).join(" ")} aria-hidden="true">{iconSymbols[name]}</span>;
}

export function Tabs<T extends string>({ tabs, value, onChange }: {
  tabs: { id: T; label: string; icon: IconName; hint: string }[];
  value: T;
  onChange: (next: T) => void;
}) {
  const { t } = useI18n();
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

  return <div className="workspace-tabs" role="tablist" aria-label={t("Рабочие разделы")}>
    {tabs.map(({ id, label, icon, hint }, index) => (
      <button key={id} type="button" id={"tab-" + id} role="tab" aria-selected={id === value}
        aria-controls={"panel-" + id} data-ui-hint={hint} tabIndex={id === value ? 0 : -1}
        onKeyDown={(event) => handleKey(event, index)} onClick={() => onChange(id)}>
        <Icon name={icon} />{label}
      </button>
    ))}
  </div>;
}

const statuses: Record<string, [label: string, tone: string]> = {
  awaiting_registration: ["Ожидает регистрации", "amber"],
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
  invalid: ["Ошибка файла", "red"],
  record_errors: ["Ошибки записей", "red"],
  record_corrections: ["Корректировки", "blue"],
  failed: ["Ошибка", "red"],
  upstream_failed: ["Ошибка предыдущего шага", "red"],
};

function statusInfo(value?: string | null) {
  return value && Object.hasOwn(statuses, value) ? statuses[value] : undefined;
}

export function statusLabel(value: string | null | undefined, t: Translate) {
  const known = statusInfo(value);
  return known ? t(known[0]) : value || t("Без статуса");
}

export function Status({ value, label, decorated = true }: { value?: string | null; label?: string; decorated?: boolean }) {
  const { t } = useI18n();
  const text = label ?? statusLabel(value, t);
  const tone = statusInfo(value)?.[1] ?? "slate";
  return <span className={"status status-" + tone} data-status={value ?? undefined} data-undecorated={!decorated || undefined}
    data-ui-hint={decorated && value && Object.hasOwn(statusHints, value) ? t(statusHints[value]) : undefined}>
    {decorated && <span className="status-dot" aria-hidden="true" />}{text}
  </span>;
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

export function FilePicker({ label, name, multiple, required, disabled }: {
  label: ReactNode; name: string; multiple?: boolean; required?: boolean; disabled?: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  const [names, setNames] = useState<string[]>([]);
  const prompt = t(multiple ? "Выбрать файлы" : "Выбрать файл");
  const selection = names.length === 0 ? t(multiple ? "Файлы не выбраны" : "Файл не выбран")
    : names.length === 1 ? names[0] : t("Файлов выбрано: {count}", { count: names.length });

  return <div className="file-picker">
    <label id={id + "-label"} htmlFor={id}>{label}</label>
    <input className="sr-only" id={id} name={name} type="file" multiple={multiple} required={required} disabled={disabled}
      aria-labelledby={id + "-label"} data-ui-hint={t("Открывает выбор файлов на вашем устройстве.")} aria-describedby={id + "-selection"}
      onChange={(event) => setNames(Array.from(event.currentTarget.files ?? [], ({ name }) => name))} />
    <label className="file-picker-control" data-ui-hint={t("Открывает выбор файлов на вашем устройстве.")} htmlFor={id}>
      <span className="button secondary small" aria-hidden="true">{prompt}</span>
      <span id={id + "-selection"} className="file-picker-selection" data-ui-hint={names.length === 1
        ? t("Выбран файл «{filename}». Нажмите, чтобы изменить выбор.", { filename: names[0] }) : undefined}>{selection}</span>
    </label>
  </div>;
}

export function Notice({ children, tone = "neutral" }: {
  children: ReactNode; tone?: "neutral" | "error" | "success" | "warning";
}) {
  return <div className={"notice notice-" + tone} role={tone === "error" ? "alert" : "status"}>{children}</div>;
}

export function Timing({ milliseconds }: { milliseconds?: number | null }) {
  const { t } = useI18n();
  if (milliseconds === undefined) return null;
  return <span className="timing" data-ui-hint={t("Время выполнения запроса в Oracle в миллисекундах. Прочерк или сообщение означает, что измерение недоступно.")}>
    {milliseconds === null ? t("Замер Oracle отсутствует") : <>Oracle DB - <strong>{milliseconds}</strong>{" " + t("мс")}</>}
  </span>;
}

export type Column<Row> = { label: string; cell: (row: Row) => ReactNode; numeric?: boolean; sort?: (row: Row) => SortValue };
const VISIBLE_TABLE_ROWS = 5;

function SortIcon({ direction }: { direction?: SortDirection }) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
    stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    {direction !== "descending" && <path d={direction ? "M8 12V4m-3 3 3-3 3 3" : "M5 12V4m-2 2 2-2 2 2"} />}
    {direction !== "ascending" && <path d={direction ? "M8 4v8m-3-3 3 3 3-3" : "M11 4v8m-2-2 2 2 2-2"} />}
  </svg>;
}

export function Table<Row>({ rows, columns, rowKey, rowClassName, className, label, selectedKey, empty = "Записей за выбранный период нет." }: {
  rows: Row[];
  columns: Column<Row>[];
  rowKey: (row: Row) => string | number;
  rowClassName?: (row: Row) => string | undefined;
  className?: string;
  label: string;
  selectedKey?: string | number;
  empty?: string;
}) {
  const { locale, t } = useI18n();
  const scrollPort = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const [order, setOrder] = useState<{ index: number; direction: SortDirection }>();
  const localizedHints = useMemo(() => new Map(Object.entries(columnHints).map(([column, description]) => [t(column), t(description)])), [t]);
  const direction = order?.direction;
  const sortValue = order && columns[order.index]?.sort;
  const displayedRows = useMemo(() => sortValue && direction ? sortTableRows(rows, sortValue, direction, locale) : rows,
    [rows, sortValue, direction, locale]);

  function cycleSort(index: number) {
    setOrder((current) => {
      if (current?.index !== index) return { index, direction: "descending" };
      return current.direction === "descending" ? { index, direction: "ascending" } : undefined;
    });
  }

  useLayoutEffect(() => {
    const viewport = scrollPort.current;
    const table = tableRef.current;
    if (!viewport || !table) return;
    if (displayedRows.length <= VISIBLE_TABLE_ROWS) {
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
  }, [displayedRows]);

  if (displayedRows.length === 0) return <Notice>{t(empty)}</Notice>;
  return <div ref={scrollPort} className="table-scroll" tabIndex={0} role="region" aria-label={label}>
    <table ref={tableRef} className={className}>
      <caption className="sr-only">{label}</caption>
      <thead><tr>{columns.map(({ label, numeric, sort }, index) => {
        const current = sort && order?.index === index ? direction : undefined;
        const action = t(current === "descending" ? "Сортировать «{column}» по возрастанию" : current === "ascending"
          ? "Сбросить сортировку «{column}»" : "Сортировать «{column}» по убыванию", { column: label });
        return <th key={index} scope="col" className={numeric ? "numeric" : undefined} data-ui-hint={localizedHints.get(label)}
          aria-label={sort ? label : undefined} aria-sort={current}>
          {sort ? <span className="table-heading">{label}<button type="button" className="table-sort-button"
            aria-label={action}
            data-ui-hint={t("{action}. Действует на текущей странице. Порядок сменяется с убывания на возрастание, затем сбрасывается.", { action })}
            onClick={() => cycleSort(index)}><SortIcon direction={current} /></button></span> : label}
        </th>;
      })}</tr></thead>
      <tbody>{displayedRows.map((row) => <tr key={rowKey(row)} className={rowClassName?.(row)}
        data-selected={rowKey(row) === selectedKey || undefined}>
        {columns.map(({ label, numeric, cell }, index) => (
          <td key={index} className={numeric ? "numeric" : undefined} data-ui-hint={localizedHints.get(label)}>{cell(row)}</td>
        ))}
      </tr>)}</tbody>
    </table>
  </div>;
}

export function Pager({ offset, size, count, onChange }: {
  offset: number; size: number; count: number; onChange: (offset: number) => void;
}) {
  const { t } = useI18n();
  if (!offset && count < size) return null;
  return <div className="pager" role="group" aria-label={t("Страницы результатов")}>
    <span>{count > 0 ? t("Строки {from}–{to}", { from: offset + 1, to: offset + count }) : t("Нет строк на странице")}</span>
    <button className="button small secondary" type="button" disabled={!offset} data-ui-hint={t("Показывает предыдущую страницу результатов с текущими фильтрами.")}
      onClick={() => onChange(Math.max(0, offset - size))}>{t("Назад")}</button>
    <button className="button small secondary" type="button" disabled={count < size} data-ui-hint={t("Показывает следующую страницу результатов с текущими фильтрами.")}
      onClick={() => onChange(offset + size)}>{t("Далее")}</button>
  </div>;
}

export function Modal({ open, title, onClose, className, children }: {
  open: boolean; title: string; onClose: () => void; className?: string; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return <dialog ref={ref} className={className} aria-labelledby={titleId} onCancel={(event) => {
    event.preventDefault();
    onClose();
  }}>
    <h2 id={titleId}>{title}</h2>
    {open && children}
  </dialog>;
}

export function ErrorNotice({ error, onRetry }: { error?: Error; onRetry?: () => void }) {
  const { t } = useI18n();
  if (!error) return null;
  return <Notice tone="error">
    {error instanceof BrowserError && <AttentionValue tone="error">HTTP {error.status}</AttentionValue>}
    <span>{translateDiagnostic(t, error.message)}</span>
    {onRetry && <button className="button small secondary" type="button" onClick={onRetry} data-ui-hint={t("Повторяет запрос, при котором возникла ошибка.")}>{t("Повторить")}</button>}
  </Notice>;
}
