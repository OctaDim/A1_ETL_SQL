import { useId, useRef, useState, type FormEvent } from "react";
import { apiDateRange, defaultReportDateRange } from "./calendar";
import { can, execute, partnerLabel, type AppResult, type Params, type PartnerChoices, type User } from "./client";
import { AttentionValue, ErrorNotice, FilePicker, Icon, Notice, Timing } from "./components";
import { DatePicker, type CalendarReport, type CalendarScope } from "./date-picker";
import { JsonValues } from "./json-values";
import { useEndpoint } from "./query";
import { useI18n } from "./i18n";

type ParameterSchema = {
  type?: string; format?: string; default?: unknown; minimum?: number; maximum?: number;
  maxLength?: number; enum?: unknown[]; anyOf?: ParameterSchema[];
};
type Parameter = {
  name: string; in: string; required?: boolean; description?: string; schema?: ParameterSchema;
};
type Operation = {
  id: string; method: string; path: string; title: string; description?: string;
  parameters: Parameter[]; body: "file" | null; responses: { status: string; description: string; example?: unknown }[];
  permission: string; example: string; allowed: boolean; health: boolean;
};

const names: Record<string, string> = {
  "phones-best-installment": "Телефон с лучшей рассрочкой",
  "usage-daily": "Суточный отчёт по использованию",
  "table-prefix-count": "Количество таблиц по префиксам",
  "calls-summary": "Сводка по CSV",
  "partner-upload": "Загрузить файл партнёра",
  "partner-files": "Загрузки партнёра",
  "partner-file": "Карточка файла",
  "partner-file-reports": "Отчёты по файлам",
  "partner-file-report": "Отчёт о качестве файла",
  "partner-file-records": "Принятые записи файла",
  "partner-file-history": "История начислений по файлу",
  "partner-calls": "Успешные записи партнёра",
  "partner-mart": "Витрина начислений",
  "partner-history": "История корректировок",
};

const permissions: Record<string, string> = {
  public: "Вход не требуется",
  session: "Действующая сессия",
  "partner.upload": "Загрузка от партнёра",
  "partner.upload_all": "Загрузка от имени выбранного партнёра",
  "partner.read": "Чтение отчётов партнёра",
  "reports.read_all": "Доступ оператора к отчётам",
  unavailable: "Задайте политику доступа к операции",
};

const periodReports: Record<string, CalendarReport> = {
  "partner-files": "files",
  "partner-file-reports": "attempts",
  "partner-calls": "calls",
  "partner-mart": "mart",
  "partner-history": "history",
};

export function Catalog({ user, demo, onLogin }: { user: User | null; demo: boolean; onLogin: () => void }) {
  const { t } = useI18n();
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const catalog = useEndpoint<{ operations: Operation[]; degraded: boolean }>("catalog", { revision });
  const operations = catalog.value?.operations ?? [];
  const needle = query.trim().toLowerCase();
  const visible = operations.filter((item) =>
    [item.method, item.path, t(names[item.id] ?? item.title), names[item.id] ?? item.title].join(" ").toLowerCase().includes(needle));
  const active = visible.find((item) => item.id === selected) ?? visible[0];

  if (catalog.loading) return <Notice>{t("Получаем каталог из OpenAPI…")}</Notice>;
  if (catalog.error) return <ErrorNotice error={catalog.error} onRetry={() => setRevision((value) => value + 1)} />;
  return <div className="catalog-layout">
    <aside className="surface catalog-index">
      <div className="surface-head"><h2>{t("Операции")}<span className="index-count">{operations.length}</span></h2></div>
      {catalog.value?.degraded && <Notice tone="warning">{t("Схема API недоступна. Доступны проверки готовности.")}
        <button className="button secondary small" type="button" onClick={() => setRevision((value) => value + 1)} data-ui-hint={t("Заново загружает список операций из OpenAPI.")}>{t("Обновить")}</button>
      </Notice>}
      <label className="catalog-search">{t("Поиск по методу, пути или названию")}
        <input type="search" value={query} data-ui-hint={t("Фильтрует каталог по названию, HTTP-методу или пути эндпойнта.")} onChange={(event) => setQuery(event.target.value)} placeholder={t("Например, /health")} />
      </label>
      {visible.length === 0 && <Notice>{t("Операции не найдены.")}</Notice>}
      <ul className="operation-list">
        {visible.map((item) => <li key={item.id}>
          <button type="button" className="operation-item" aria-pressed={active?.id === item.id} data-ui-hint={t("Открывает описание, параметры, примеры и форму запроса выбранного эндпойнта.")}
            onClick={() => setSelected(item.id)}>
            <span className={"method method-" + item.method.toLowerCase()}>{item.method}</span>
            <span><strong>{t(names[item.id] ?? item.title)}</strong><code>{item.path}</code></span>
          </button>
        </li>)}
      </ul>
    </aside>
    {active && <OperationView key={active.id} operation={active} user={user} demo={demo} onLogin={onLogin} />}
  </div>;
}

function ParameterInput({ parameter, getScope }: { parameter: Parameter; getScope?: () => CalendarScope | undefined }) {
  const { t } = useI18n();
  const id = useId();
  const schema = parameter.schema?.anyOf?.find(({ type }) => type !== "null") ?? parameter.schema;
  const values = schema?.enum ?? (schema?.type === "boolean" ? [true, false] : null);
  const defaults = apiDateRange(defaultReportDateRange());
  const defaultValue = parameter.name === "from" ? defaults.from : parameter.name === "to" ? defaults.to :
    typeof schema?.default === "string" || typeof schema?.default === "number" || typeof schema?.default === "boolean" ?
      String(schema.default) : "";
  const type = schema?.format === "date" ? "date" :
    schema?.type === "integer" || schema?.type === "number" ? "number" : "text";
  const label = <span><code>{parameter.name}</code>{parameter.required && <span className="required">{" " + t("обязателен")}</span>}</span>;
  if (type === "date") return <div className="catalog-date-field">
    <label htmlFor={id}>{label}</label>
    <DatePicker id={id} name={parameter.name} label={parameter.name} initial={defaultValue}
      required={parameter.required} description={parameter.description && t(parameter.description)} getScope={getScope} />
    {parameter.description && <small>{t(parameter.description)}</small>}
  </div>;
  return <label>
    {label}
    {values ? <select data-ui-hint={parameter.description ? t(parameter.description) : t("Выберите одно из допустимых значений параметра API.")} name={parameter.name} required={parameter.required} defaultValue={defaultValue}>
      <option value="">{t("Выберите значение")}</option>
      {values.map((value) => <option key={String(value)} value={String(value)}>{String(value)}</option>)}
    </select> : <input data-ui-hint={parameter.description ? t(parameter.description) : t("Задаёт значение параметра, которое будет передано в запросе API.")} name={parameter.name} type={type} required={parameter.required}
      defaultValue={defaultValue} min={type === "number" ? schema?.minimum : undefined} maxLength={schema?.maxLength}
      max={type === "number" ? schema?.maximum : undefined}
      step={schema?.type === "number" ? "any" : undefined} />}
    {parameter.description && <small>{t(parameter.description)}</small>}
  </label>;
}

function OperationView({ operation, user, demo, onLogin }: {
  operation: Operation; user: User | null; demo: boolean; onLogin: () => void;
}) {
  const { t } = useI18n();
  const [result, setResult] = useState<AppResult<unknown>>();
  const [error, setError] = useState<Error>();
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const binaryUpload = operation.id === "partner-upload";
  const uploadForPartner = binaryUpload && can(user, "partner.upload_all");
  const partnerField = uploadForPartner ? "X-A1-Upload-Partner" : "partnerId";
  const fileField = binaryUpload ? "body" : "file";
  const selectPartner = operation.allowed && (uploadForPartner || (can(user, "reports.read_all") &&
    operation.id.startsWith("partner-") && operation.method.toUpperCase() === "GET"));
  const partners = useEndpoint<PartnerChoices>("partners", { enabled: selectPartner });
  const choices = uploadForPartner ? partners.value?.uploadPartners : partners.value?.partners;
  const fields = operation.parameters.filter((item) => item.in === "path" || item.in === "query");
  const calendarReport = periodReports[operation.id];
  const withCalendar = calendarReport !== undefined || operation.id === "partner-available-days";

  function calendarScope(): CalendarScope | undefined {
    if (!formRef.current) return undefined;
    const form = new FormData(formRef.current);
    const report = calendarReport ?? Object.values(periodReports).find((name) => name === form.get("report"));
    if (!report) return undefined;
    const partnerId = String(form.get(partnerField) ?? "");
    if (selectPartner && !partnerId) return undefined;
    const filters: Params = {};
    for (const name of ["subscriber_id", "call_id", "file_id"]) {
      const value = String(form.get(name) ?? "").trim();
      if (value) filters[name] = value;
    }
    return { report, partnerId: partnerId || undefined, filters };
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!operation.allowed) return;
    const form = new FormData(event.currentTarget);
    const params: Params = {};
    for (const field of fields) {
      const value = form.get(field.name);
      if (typeof value === "string" && value !== "") params[field.name] = value;
    }
    const picked = selectPartner ? form.get(partnerField) : null;
    const file = operation.body === "file" ? form.get(fileField) : null;
    setResult(undefined);
    setError(undefined);
    setBusy(true);
    try {
      setResult(await execute(operation.id, {
        params, partnerId: typeof picked === "string" && picked ? picked : undefined,
        file: file instanceof File ? file : undefined,
        health: operation.health,
      }));
    } catch (error) {
      setError(error instanceof Error ? error : new Error("Запрос не выполнен."));
    } finally {
      setBusy(false);
    }
  }

  return <div className="workspace-grid operation-view">
    <section className="surface">
      <div className="surface-head"><h2>{t(names[operation.id] ?? operation.title)}</h2></div>
      <div className="endpoint-path" data-ui-hint={t("HTTP-метод и путь для запроса к выбранному эндпойнту.")}>
        <span className={"method method-" + operation.method.toLowerCase()}>{operation.method}</span>
        <code>{operation.path}</code>
      </div>
      {operation.description && <p>{t(operation.description)}</p>}
      <p className="hint" data-ui-hint={t("Разрешение, необходимое для выполнения этого запроса.")}><strong>{t("Доступ")}</strong> {t(permissions[uploadForPartner ? "partner.upload_all" : operation.permission] ?? operation.permission)}</p>
      {operation.parameters.length > 0 && <details className="catalog-description">
        <summary data-ui-hint={t("Раскрывает имена, типы и обязательность параметров эндпойнта.")}>{t("Параметры OpenAPI")}</summary>
        <dl>{operation.parameters.map((item) => <div key={item.in + ":" + item.name}>
          <dt><code>{item.name}</code> · {item.in}{item.required ? " · " + t("обязательный") : ""}</dt>
          <dd>{item.description ? t(item.description) : item.schema?.format ?? item.schema?.type ?? "—"}</dd>
        </div>)}</dl>
      </details>}
      <details className="catalog-description">
        <summary data-ui-hint={t("Раскрывает пример запроса к этому эндпойнту.")}>{t("Пример запроса")}</summary><pre className="payload" tabIndex={0}>{operation.example}</pre>
      </details>
      <details className="catalog-description">
        <summary data-ui-hint={t("Раскрывает описания HTTP-статусов и примеры ответов.")}>{t("Ожидаемые ответы")}</summary>
        <dl>{operation.responses.map(({ status, description, example }) => {
          const tone = /^[45](?:\d{2}|XX)$/i.test(status) ? "error" : undefined;
          return <div key={status}>
            <dt><AttentionValue tone={tone}>HTTP {status}</AttentionValue></dt>
            <dd><AttentionValue tone={tone}>{t(description)}</AttentionValue></dd>
            {example != null && <dd><pre className="payload" tabIndex={0}>
              <JsonValues value={example} health={operation.health} />
            </pre></dd>}
          </div>;
        })}</dl>
      </details>
    </section>
    <section className="surface">
      <div className="surface-head"><h2>{t("Выполнить запрос")}</h2></div>
      {operation.allowed ? <form ref={formRef} onSubmit={(event) => void send(event)}>
        <div className="toolbar catalog-fields">
          {fields.map((parameter) => <ParameterInput key={parameter.in + ":" + parameter.name} parameter={parameter}
            getScope={withCalendar ? calendarScope : undefined} />)}
          {selectPartner && <label><code>{partnerField}</code><select name={partnerField} required data-ui-hint={t("Выбирает партнёра, к данным которого будет обращён запрос.")}>
            <option value="">{t("Выберите партнёра")}</option>
            {choices?.map((id) => <option key={id} value={id}>{partnerLabel(id, demo)}</option>)}
          </select></label>}
          {operation.body === "file" && <FilePicker label={<code>{fileField}</code>} name={fileField} required />}
        </div>
        <ErrorNotice error={partners.error} />
        <button type="submit" className="button primary" data-ui-hint={t("Отправляет запрос через сервер с заданными параметрами и показывает HTTP-статус и ответ.")}
          disabled={busy || (selectPartner && !choices?.length)}>
          <Icon name="run" />{busy ? t("Выполняем…") : t("Выполнить запрос")}
        </button>
      </form> : <Notice>{user ? t("У этой сессии нет доступа к операции.") : t("Войдите, чтобы выполнить защищённый запрос.")}
        {!user && <button type="button" className="button secondary small" onClick={onLogin} data-ui-hint={t("Открывает вход, чтобы использовать операции, доступные вашей учётной записи.")}>{t("Войти")}</button>}
      </Notice>}
      <ErrorNotice error={error} />
      {result && <div className="api-result">
        <div className="surface-head subsection-head"><h3>{t("Ответ") + " "}<AttentionValue tone={result.status >= 400 ? "error" : undefined}>
          HTTP {result.status}
        </AttentionValue></h3>
          {(!operation.health || result.db_elapsed_ms !== null) && <Timing milliseconds={result.db_elapsed_ms} />}</div>
        {operation.health && <Notice tone={result.status === 200 ? "success" : "error"}>
          {result.status === 200 ? t("Сервис готов.") : t("Сервис недоступен.")}
        </Notice>}
        <pre className="payload" tabIndex={0} aria-label={t("Тело ответа")} data-ui-hint={t("Данные, которые вернул эндпойнт для этого запроса.")}><JsonValues value={result.data} health={operation.health} /></pre>
      </div>}
    </section>
  </div>;
}
