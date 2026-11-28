import { useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { calendarMonth, displayDate, MAX_REPORT_END, minskDay, monthStart, monthTitle, moveMonth, parseDateInput, TIME_ZONE, type DateRange } from "./calendar";
import { Notice } from "./components";
import { useEndpoint, useOperation } from "./query";
import { useI18n } from "./i18n";

export type CalendarReport = "files" | "attempts" | "calls" | "mart" | "history";
export type CalendarScope = { report: "airflow"; revision?: number } | {
  report: CalendarReport;
  partnerId?: string;
  filters?: Record<string, string>;
  revision?: number;
};

const weekdays = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const daySteps: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

function placeCalendar(input: HTMLInputElement, popup: HTMLElement) {
  const anchor = input.getBoundingClientRect();
  const margin = 8;
  const below = anchor.bottom + 4;
  const above = anchor.top - popup.offsetHeight - 4;
  const left = Math.min(anchor.left, window.innerWidth - popup.offsetWidth - margin);
  const top = below + popup.offsetHeight + margin <= window.innerHeight || above < margin ? below : above;
  popup.style.left = Math.max(margin, left) + "px";
  popup.style.top = Math.max(margin, Math.min(top, window.innerHeight - popup.offsetHeight - margin)) + "px";
}

export function DatePicker({ id, name, label, initial, max = "9999-12-31", required, description, getScope }: {
  id: string; name: string; label: string; initial: string; max?: string; required?: boolean; description?: string;
  getScope?: () => CalendarScope | undefined;
}) {
  const { locale, t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [value, setValue] = useState(initial);
  const [draft, setDraft] = useState<string>();
  const text = draft ?? displayDate(value, locale);
  const parsed = parseDateInput(text);
  const selected = parsed && parsed <= max ? parsed : "";
  const format = t("ДД-ММ-ГГГГ");
  const validation = !text.trim() ? (required ? t("Укажите дату.") : "")
    : !parsed ? t("Введите корректную дату в формате {format}.", { format })
      : parsed > max ? t("Введите дату не позднее {max}.", { max: displayDate(max, locale) }) : "";
  const [month, setMonth] = useState(() => monthStart(initial));
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<CalendarScope>();
  const [activeDay, setActiveDay] = useState("");
  const { dates, leading, to } = calendarMonth(month);
  const previous = moveMonth(month, -1);
  const next = moveMonth(month, 1);
  const partnerScope = scope?.report === "airflow" ? undefined : scope;
  const partnerDays = useOperation<string[]>("partner-available-days",
    { ...partnerScope?.filters, from: month, to, report: partnerScope?.report ?? "" },
    { partnerId: partnerScope?.partnerId, enabled: open && partnerScope !== undefined, revision: partnerScope?.revision });
  const runDays = useEndpoint<string[]>("airflow/run-days?" + new URLSearchParams({ from: month, to }),
    { enabled: open && scope?.report === "airflow", revision: scope?.revision });
  const days = scope?.report === "airflow" ? runDays : partnerDays;
  const available = new Set(scope?.report === "airflow" ? runDays.value : partnerDays.value?.data);
  const focusDay = dates.includes(activeDay) ? activeDay : dates[0];
  const today = minskDay();

  useLayoutEffect(() => input.current?.setCustomValidity(validation), [validation]);

  useLayoutEffect(() => {
    const field = input.current;
    const calendar = popup.current;
    if (!open || !field || !calendar) return;
    const place = () => placeCalendar(field, calendar);
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, month, days.loading, locale]);

  function show() {
    const field = input.current;
    const calendar = popup.current;
    if (!field || !calendar || calendar.matches(":popover-open")) return;
    setScope(getScope?.());
    setMonth(monthStart(selected));
    setActiveDay(selected);
    calendar.showPopover();
    placeCalendar(field, calendar);
  }

  function moveDay(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const step = daySteps[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const buttons = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(".calendar-day");
    buttons?.item(Math.max(0, Math.min(dates.length - 1, index + step)))?.focus();
  }

  return <>
    <div className="calendar-input">
      <input type="hidden" name={name} value={selected} />
      <input ref={input} id={id} type="text" data-date-field={name} required={required} value={text}
        data-ui-hint={description ?? t("Введите дату в указанном формате или откройте календарь нажатием на поле.")}
        placeholder={format} autoComplete="off" spellCheck={false} maxLength={10}
        aria-haspopup="dialog" aria-controls={id + "-calendar"} aria-expanded={open}
        onClick={show} onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          if (selected || !text.trim()) {
            setValue(selected);
            setDraft(undefined);
          }
        }}
        onKeyDown={(event) => { if (event.altKey && event.key === "ArrowDown") { event.preventDefault(); show(); } }} />
    </div>
    <div ref={popup} id={id + "-calendar"} popover="auto" role="dialog" aria-label={t("Календарь — {label}", { label })}
      className="calendar-popover" onToggle={(event) => setOpen(event.newState === "open")}>
      <div className="calendar-month">
        <button type="button" className="button small secondary" aria-label={t("Предыдущий месяц")} disabled={!previous} data-ui-hint={t("Показывает предыдущий месяц календаря.")}
          onClick={() => { if (previous) setMonth(previous); }}>‹</button>
        <strong aria-live="polite">{monthTitle(month, locale)}</strong>
        <button type="button" className="button small secondary" aria-label={t("Следующий месяц")} disabled={!next} data-ui-hint={t("Показывает следующий месяц календаря.")}
          onClick={() => { if (next) setMonth(next); }}>›</button>
      </div>
      <div className="calendar-days" role="group" aria-label={t("Дни месяца")}>
        {weekdays.map((day) => <span className="calendar-weekday" key={day}>{t(day)}</span>)}
        {Array.from({ length: leading }, (_, index) => <span key={index} aria-hidden="true" />)}
        {dates.map((day, index) => <button key={day} type="button" disabled={day > max} className={"calendar-day" + (available.has(day) ? " has-data" : "")}
          aria-label={available.has(day) ? t("{date}, есть данные", { date: displayDate(day, locale) }) : displayDate(day, locale)}
          data-ui-hint={t(day > max ? "Эта дата недоступна для выбора." : available.has(day) ? "Выбирает дату. За этот день есть данные." : "Выбирает дату для поля календаря.")}
          aria-current={day === today ? "date" : undefined} aria-pressed={day === selected}
          tabIndex={day === focusDay ? 0 : -1} onFocus={() => setActiveDay(day)}
          onKeyDown={(event) => moveDay(event, index)} onClick={() => {
            setValue(day); setDraft(undefined); popup.current?.hidePopover(); input.current?.focus();
          }}>
          {index + 1}
        </button>)}
      </div>
      <p className="calendar-legend hint" role="status">
        {!scope ? t("Укажите параметры отчёта, чтобы увидеть дни с данными.")
          : days.loading ? t("Проверяем наличие данных…")
            : days.error ? t("Подсветка дней пока недоступна.")
              : available.size ? <><span className="calendar-swatch" aria-hidden="true" />{t("День с данными")}</>
                : t("За этот месяц данных нет.")}
      </p>
    </div>
  </>;
}

export function DateFilter({ value, scope, onChange, hint, beforeDates, children }: {
  value: DateRange; scope: CalendarScope;
  onChange: (next: DateRange, data: FormData) => void;
  hint?: string; beforeDates?: ReactNode; children?: ReactNode;
}) {
  const { t } = useI18n();
  const id = useId();
  const [error, setError] = useState("");
  const periodHint = <p className="hint period-hint" id={id}>{TIME_ZONE} · {hint ?? t("Обе даты входят в период.")}</p>;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const from = String(data.get("from") ?? "");
    const to = String(data.get("to") ?? "");
    if (to < from) {
      setError("Дата окончания не может быть раньше даты начала.");
      return;
    }
    setError("");
    onChange({ from, to }, data);
  }

  return <div className="filter">
    <form className={beforeDates ? "toolbar report-period-filter" : "toolbar"} onSubmit={submit} aria-describedby={id}>
      {beforeDates}
      <div className="date-field date-field-from">
        <label htmlFor={id + "-from"} data-ui-hint={t("Первый день периода. В отчёт войдут данные за этот день.")}>{t("С")}</label>
        <DatePicker id={id + "-from"} name="from" label={t("С")} initial={value.from} max={MAX_REPORT_END} required
          description={t("Первый день периода. В отчёт войдут данные за этот день.")} getScope={() => scope} />
      </div>
      <div className="date-field">
        <label htmlFor={id + "-to"} data-ui-hint={t("Последний день периода. В отчёт войдут данные за весь этот день.")}>{t("По")}</label>
        <DatePicker id={id + "-to"} name="to" label={t("По")} initial={value.to} max={MAX_REPORT_END} required
          description={t("Последний день периода. В отчёт войдут данные за весь этот день.")} getScope={() => scope} />
      </div>
      {children}
      <button className="button secondary" type="submit" data-ui-hint={t("Применяет выбранный период и остальные поля фильтра к отчёту.")}>{t("Применить")}</button>
      {beforeDates && periodHint}
    </form>
    {!beforeDates && periodHint}
    {error && <Notice tone="error">{t(error)}</Notice>}
  </div>;
}
