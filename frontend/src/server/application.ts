import { airflowHealth } from "./airflow.ts";
import { ensureOrigin, requireUser } from "./auth.ts";
import { getConfig, type User } from "./config.ts";
import { HttpError, json, readRequestJson, record as isRecord } from "./http.ts";
import { loadUploadLimits } from "./upload-limits.ts";

type Access = "session" | "reports" | "read" | "upload" | "intake-health";
type Config = ReturnType<typeof getConfig>;
type Method = "GET" | "POST";

export interface ParameterSchema {
  type?: string;
  format?: string;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  anyOf?: ParameterSchema[];
  default?: unknown;
}

export interface ApiParameter {
  name: string;
  in: string;
  required?: boolean;
  description?: string;
  schema?: ParameterSchema;
}

interface SchemaOperation {
  summary?: string;
  description?: string;
  parameters?: ApiParameter[];
  responses?: Record<string, { description?: string }>;
}

type OpenApi = { paths: Record<string, Record<string, SchemaOperation>> };

interface Operation {
  method: Method;
  path: string;
  title: string;
  access: Access;
  outcome: string;
  sample: unknown;
  health?: boolean;
}

const PARTNER_FILES = "/api/v1/partner/files";
const SAMPLE_ID = "0123456789abcdef0123456789abcdef";
const SAMPLE_PERIOD = { from: "2026-01-01", to: "2026-01-02" };
const PERIOD_UPLOAD_PROBE = "?from=2000-01-01&to=2000-01-02&limit=1";
const FILE_METADATA = { file_id: SAMPLE_ID, filename: "calls.csv", state: "processed", rows_read: 1, accepted: 1, rejected: 0, corrected: 0 };
const ATTEMPT = { attempt_id: 1, accepted: 1, rejected: 0, corrected: 0 };
const CALL = { call_id: "call-1", subscriber_id: "subscriber-1", duration_sec: 60, cost: "1.20" };
const FILE_REPORT = { ...ATTEMPT, added: 1, corrected: 0, subscriber_summary: [], reasons: {}, rejections: [] };
const MAX_JSON_BYTES = 16 * 1024;
const MULTIPART_OVERHEAD = 64 * 1024;
const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "trace"]);

const operations: Record<string, Operation> = {
  "partner-upload-health": { method: "GET", path: "/api/v1/partner/upload/health", title: "Готовность приёма файлов",
    access: "intake-health", health: true, outcome: "Общий статус приёма файлов для вашего партнёра.", sample: { ready: true } },
  "api-health": { method: "GET", path: "/health/api", title: "API health", access: "reports", health: true,
    outcome: "Доступность HTTP-сервиса FastAPI.", sample: { ready: true } },
  health: { method: "GET", path: "/health", title: "Oracle health", access: "reports", health: true,
    outcome: "Результат проверки соединения с Oracle.", sample: { ready: 1 } },
  "airflow-health": { method: "GET", path: "/api/v2/monitor/health", title: "Airflow health", access: "reports",
    health: true, outcome: "Доступность Airflow API, базы метаданных, планировщика, обработчика DAG и partner_charges.",
    sample: { ready: true, api: true, metadatabase: true, scheduler: true, dag_processor: true, partner_charges: true } },
  "phones-best-installment": { method: "GET", path: "/api/v1/phones/best-installment",
    title: "Лучшая рассрочка", access: "reports", outcome: "Модель с минимальным первоначальным взносом.",
    sample: { phone_id: 1, initial_payment: "19.90", color_count: 2 } },
  "usage-daily": { method: "GET", path: "/api/v1/usage/files/daily",
    title: "Суточная статистика файлов", access: "reports", outcome: "Суточные показатели по файлам.",
    sample: [{ filename: "usage.csv", unique_subscribers: 100 }] },
  "table-prefix-count": { method: "GET", path: "/api/v1/tables/prefix-count",
    title: "Таблицы с префиксами DS и REF", access: "reports", outcome: "Количество таблиц по префиксам.",
    sample: { ds: 1, ref: 1, total: 2, message: "DS=1; REF=1" } },
  "calls-summary": { method: "POST", path: "/api/v1/calls/summary",
    title: "Сводка по CSV", access: "session", outcome: "Сводка по абонентам и отчёт валидации CSV.",
    sample: { subscriber_summary: [{ subscriber_id: "subscriber-1", successful_calls: 1 }], quality: { rejected: 0 } } },
  "partner-upload": { method: "POST", path: PARTNER_FILES,
    title: "Загрузка файла партнёра", access: "upload", outcome: "Запрос принят, назначен идентификатор файла.",
    sample: { file_id: SAMPLE_ID, state: "pending", upload_complete: true } },
  "partner-files": { method: "GET", path: PARTNER_FILES,
    title: "Файлы партнёра", access: "read", outcome: "Список зарегистрированных файлов за период.",
    sample: [FILE_METADATA] },
  "partner-available-days": { method: "GET", path: "/api/v1/partner/available-days",
    title: "Дни с данными", access: "read", outcome: "Даты Europe/Minsk, на которые приходится хотя бы одна запись отчёта.",
    sample: [SAMPLE_PERIOD.from] },
  "partner-file": { method: "GET", path: PARTNER_FILES + "/{file_id}",
    title: "Карточка файла", access: "read", outcome: "Метаданные файла и попытки обработки.",
    sample: { ...FILE_METADATA, attempts: [ATTEMPT] } },
  "partner-file-reports": { method: "GET", path: "/api/v1/partner/file-reports",
    title: "Отчёты по файлам за период", access: "read", outcome: "Последние отчёты за период или подробный отчёт по указанному файлу.",
    sample: [ATTEMPT] },
  "partner-file-report": { method: "GET", path: PARTNER_FILES + "/{file_id}/report",
    title: "Отчёт о качестве файла", access: "read", outcome: "Сводка, причины и отклонённые строки выбранной попытки.",
    sample: FILE_REPORT },
  "partner-file-records": { method: "GET", path: PARTNER_FILES + "/{file_id}/records",
    title: "Принятые записи файла", access: "read", outcome: "Успешные записи выбранной попытки обработки.",
    sample: [CALL] },
  "partner-file-history": { method: "GET", path: PARTNER_FILES + "/{file_id}/history",
    title: "История начислений по файлу", access: "read", outcome: "Новые начисления и корректировки выбранной попытки.",
    sample: [{ line_number: 2, call_id: "call-1", kind: "corrected",
      previous_values: { cost: "1.00" }, new_values: { cost: "1.20" } }] },
  "partner-calls": { method: "GET", path: "/api/v1/partner/calls",
    title: "Принятые звонки", access: "read", outcome: "Успешные звонки партнёра за период.",
    sample: [CALL] },
  "partner-mart": { method: "GET", path: "/api/v1/partner/mart",
    title: "Витрина звонков", access: "read", outcome: "Актуальные звонки партнёра за выбранный период.",
    sample: [{ ...CALL, source_file: SAMPLE_ID }] },
  "partner-history": { method: "GET", path: "/api/v1/partner/history",
    title: "История корректировок", access: "read", outcome: "Значения до и после, дата корректировки и дата звонка.",
    sample: [{ call_id: "call-1", previous_values: { cost: "1.00" }, new_values: { cost: "1.20" } }] },
};

function permits(access: Access, user: User) {
  const has = (permission: User["permissions"][number]) => user.permissions.includes(permission);
  switch (access) {
    case "session": return true;
    case "reports": return has("reports.read_all");
    case "read": return has("reports.read_all") || (!!user.partnerId && has("partner.read"));
    case "upload": return has("partner.upload_all") || (!!user.partnerId && has("partner.upload"));
    case "intake-health": return !!user.partnerId && has("partner.upload");
  }
}

function permissionName(access: Access) {
  const names: Record<Access, string> = {
    session: "Вход в систему",
    reports: "Доступ ко всем отчётам",
    read: "Чтение данных своего партнёра или доступ ко всем отчётам",
    upload: "Загрузка файлов партнёра",
    "intake-health": "Право загрузки файлов своего партнёра",
  };
  return names[access];
}

function serviceUrl(base: string, path: string) {
  return new URL(path.slice(1), base.endsWith("/") ? base : base + "/");
}

const serviceFailure = () => new HttpError(502, "Приложение API недоступно или вернуло неожиданный ответ.");

async function requestApplication(config: Config, path: string, init: RequestInit = {}) {
  try {
    return await fetch(serviceUrl(config.apiBase, path), {
      ...init, redirect: "error", cache: "no-store", signal: init.signal ?? AbortSignal.timeout(30_000),
    });
  } catch {
    throw serviceFailure();
  }
}

async function readOpenApi(config: Config): Promise<OpenApi> {
  const response = await requestApplication(config, "/openapi.json");
  if (!response.ok) {
    await response.body?.cancel();
    throw serviceFailure();
  }
  const data: unknown = await response.json().catch(() => { throw serviceFailure(); });
  if (!isRecord(data) || !isRecord(data.paths)) throw serviceFailure();
  return data as unknown as OpenApi;
}

let schemaCache: { base: string; expires: number; schema: Promise<OpenApi> } | undefined;

function openApi(config: Config) {
  if (schemaCache?.base === config.apiBase && Date.now() < schemaCache.expires) return schemaCache.schema;
  const schema = readOpenApi(config).catch((error: unknown) => {
    if (schemaCache?.schema === schema) schemaCache = undefined;
    throw error;
  });
  schemaCache = { base: config.apiBase, expires: Date.now() + 30_000, schema };
  return schema;
}

function exampleFor(id: string, operation: Operation, parameters: ApiParameter[], user: User) {
  const url = '"$A1_FRONTEND_URL/api/bff/app/' + id + '"';
  const origin = ' -H "Origin: $A1_FRONTEND_URL"';
  const cookies = " -b session.cookies";
  if (id === "calls-summary") return 'curl' + cookies + origin + ' -F "file=@calls.csv" ' + url;
  if (id === "partner-upload") {
    const target = user?.permissions.includes("partner.upload_all") ? ' -H "X-A1-Upload-Partner: supplier"' : "";
    return "curl" + cookies + origin + ' -H "Content-Type: application/octet-stream"'
      + target + ' -H "X-Filename-UTF8: calls.csv" --data-binary @calls.csv ' + url;
  }
  const params: Record<string, string> = {};
  if (id === "partner-available-days") params.report = "files";
  for (const parameter of parameters) {
    if (parameter.in === "path" && parameter.name === "file_id") params.file_id = SAMPLE_ID;
    if (parameter.in === "query" && parameter.required && Object.hasOwn(SAMPLE_PERIOD, parameter.name)) {
      params[parameter.name] = SAMPLE_PERIOD[parameter.name as keyof typeof SAMPLE_PERIOD];
    }
  }
  const partnerId = operation.access === "read" && user?.permissions.includes("reports.read_all") ? "supplier" : undefined;
  return 'curl' + cookies + origin + ' -H "Content-Type: application/json" --data '
    + "'" + JSON.stringify({ params, partnerId }) + "' " + url;
}

const cataloguePriority = ["calls-summary", "phones-best-installment", "usage-daily", "table-prefix-count"];

function catalogueRank(id: string) {
  const index = cataloguePriority.indexOf(id);
  return index >= 0 ? index : cataloguePriority.length + (operations[id]?.health ? 0 : 1);
}

export function buildCatalogue(spec: OpenApi, user: User) {
  const paths = { ...spec.paths };
  for (const operation of Object.values(operations).filter(({ health }) => health)) {
    paths[operation.path] = { get: { ...paths[operation.path]?.get, responses: {
      "200": { description: "Сервис готов" },
      "503": { description: "Сервис недоступен" },
    } } };
  }
  return Object.entries(paths).flatMap(([path, methods]) =>
    Object.entries(methods).filter(([method, schema]) => HTTP_METHODS.has(method) && isRecord(schema))
      .map(([method, schema]) => {
        const upperMethod = method.toUpperCase();
        const known = Object.entries(operations).find(([, operation]) =>
          operation.path === path && operation.method === upperMethod);
        const [id, operation] = known ?? [];
        const parameters = [...(schema.parameters ?? [])];
        const responses = Object.entries(schema.responses ?? {}).map(([status, value]) => ({
          status,
          description: operation && status.startsWith("2") ? operation.outcome : value.description ?? "Ответ API",
          example: operation && status.startsWith("2")
            ? { data: operation.sample, db_elapsed_ms: id === "calls-summary" || (operation.health && id !== "health") ? null : 0 }
            : operation?.health && status === "503" ? { data: { ready: false }, db_elapsed_ms: null } : undefined,
        }));
        if (id === "partner-upload") {
          parameters.push({
            name: "X-Filename", in: "header", required: false, schema: { type: "string" },
            description: "Имя исходного файла. BFF заполняет заголовок по выбранному файлу.",
          }, {
            name: "X-Filename-UTF8", in: "header", required: false, schema: { type: "string" },
            description: "Процентно-кодированное имя для UTF-8. BFF передаёт его автоматически.",
          });
          responses.push({
            status: "202", description: "Принят неполный файл или отложена регистрация.",
            example: { data: { file_id: SAMPLE_ID, state: "queued" }, db_elapsed_ms: null },
          });
        }
        if (operation?.method === "POST") {
          responses.push({ status: "413", description: "Превышен допустимый размер файла.", example: undefined });
        }
        if (operation) {
          responses.push({ status: "401", description: "Требуется вход в веб-интерфейс.", example: undefined });
          if (operation.access !== "session") {
            responses.push({ status: "403", description: "Недостаточно прав.", example: undefined });
          }
        }
        return {
          id: id ?? "openapi-" + method + "-" + encodeURIComponent(path),
          method: upperMethod,
          path,
          title: operation?.title ?? schema.summary ?? path,
          description: schema.description ?? operation?.outcome,
          parameters,
          body: operation?.method === "POST" ? "file" : null,
          health: operation?.health === true,
          responses,
          permission: operation ? permissionName(operation.access) : "Требуется настройка прав",
          example: operation && id ? exampleFor(id, operation, parameters, user) : upperMethod + " " + path,
          allowed: !!operation && permits(operation.access, user),
        };
      })
  ).filter(({ id, allowed }) => allowed || (!user.partnerId && id.startsWith("openapi-")))
    .sort((left, right) => catalogueRank(left.id) - catalogueRank(right.id));
}

export async function applicationCatalogue(request: Request) {
  const config = getConfig();
  const user = await requireUser(request);
  const spec = await openApi(config).catch(() => null);
  return json({ operations: buildCatalogue(spec ?? { paths: {} }, user), degraded: !spec });
}

function lengthGuard(request: Request, max: number) {
  const length = request.headers.get("content-length");
  if (length !== null && Number(length) > max) throw new HttpError(413, "Превышен допустимый размер запроса.");
}

async function boundedBody(request: Request, max: number) {
  lengthGuard(request, max);
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > max) {
          await reader.cancel();
          throw new HttpError(413, "Превышен допустимый размер запроса.");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function invalidInput() {
  return new HttpError(422, "Проверьте параметры запроса.");
}

export function prepareParameters(path: string, declarations: ApiParameter[], values: unknown) {
  if (!isRecord(values)) throw invalidInput();
  const supported = declarations.filter(({ in: location }) => location === "path" || location === "query");
  const allowed = new Set(supported.map(({ name }) => name));
  if (Object.keys(values).some((key) => !allowed.has(key))) throw invalidInput();
  const query = new URLSearchParams();
  for (const parameter of supported) {
    const value = Object.hasOwn(values, parameter.name) ? values[parameter.name] : undefined;
    if (value === undefined || value === "") {
      if (parameter.required) throw invalidInput();
      continue;
    }
    if (typeof value !== "string" || value.length > 512) throw invalidInput();
    const schema = parameter.schema?.anyOf?.find(({ type }) => type !== "null") ?? parameter.schema;
    if (schema?.type === "integer") {
      const numeric = Number(value);
      if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(numeric)
        || (schema.minimum !== undefined && numeric < schema.minimum)
        || (schema.maximum !== undefined && numeric > schema.maximum)) throw invalidInput();
    }
    if (schema?.format === "date") {
      const date = new Date(value);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.valueOf())
        || date.toISOString().slice(0, 10) !== value) throw invalidInput();
    }
    if (schema?.pattern && !new RegExp(schema.pattern, "u").test(value)) throw invalidInput();
    if (schema?.maxLength !== undefined && Array.from(value).length > schema.maxLength) throw invalidInput();
    if (parameter.in === "path") path = path.replace("{" + parameter.name + "}", encodeURIComponent(value));
    else query.set(parameter.name, value);
  }
  if (path.includes("{")) throw invalidInput();
  const from = query.get("from");
  const to = query.get("to");
  if (from && to && from >= to) throw invalidInput();
  return query.size > 0 ? path + "?" + query.toString() : path;
}

async function readJsonRequest(request: Request): Promise<{ params: unknown; partnerId?: string }> {
  lengthGuard(request, MAX_JSON_BYTES);
  const data = await readRequestJson(request, MAX_JSON_BYTES);
  if (!isRecord(data) || Object.keys(data).some((key) => key !== "params" && key !== "partnerId")
    || (data.partnerId !== undefined && typeof data.partnerId !== "string")) throw invalidInput();
  return { params: data.params ?? {}, partnerId: data.partnerId as string | undefined };
}

async function readFileRequest(request: Request, access: Access) {
  const type = request.headers.get("content-type");
  if (!type?.toLowerCase().startsWith("multipart/form-data;")) {
    throw new HttpError(422, "Выберите файл.");
  }
  const limits = loadUploadLimits();
  const limit = Math.min(limits.upload_max_bytes,
    access === "upload" ? limits.multipart_upload_max_bytes : limits.summary_max_bytes);
  if (limit > Number.MAX_SAFE_INTEGER - MULTIPART_OVERHEAD) throw serviceFailure();
  const body = await boundedBody(request, limit + MULTIPART_OVERHEAD);
  const form = await new Response(body, { headers: { "content-type": type } }).formData().catch(() => {
    throw new HttpError(422, "Не удалось прочитать файл.");
  });
  const files = form.getAll("file");
  const file = files[0];
  if (files.length !== 1 || !(file instanceof File)) throw new HttpError(422, "Выберите файл.");
  if (file.size > limit) throw new HttpError(413, "Превышен допустимый размер файла.");
  const selected = form.get("partnerId");
  if (selected !== null && typeof selected !== "string") throw invalidInput();
  return { file, partnerId: selected ?? undefined };
}

function setFilename(headers: Headers, source: string): void {
  const name = Array.from(source).slice(0, 255).join("").trim() || "upload";
  if (/^[ -~]+$/.test(name)) {
    headers.set("x-filename", name);
  } else {
    headers.set("x-filename", "upload");
    headers.set("x-filename-utf8", encodeURIComponent(name.toWellFormed()));
  }
}

function relayUpload(request: Request, headers: Headers, limit: number): BodyInit {
  const length = request.headers.get("content-length");
  if (length !== null) {
    lengthGuard(request, limit);
    headers.set("content-length", length);
  }
  const encoded = request.headers.get("x-filename-utf8") ?? "upload";
  if (encoded.length > 4096) throw invalidInput();
  let filename: string;
  try {
    filename = decodeURIComponent(encoded);
  } catch {
    throw invalidInput();
  }
  setFilename(headers, filename);
  if (!request.body) return new Blob();

  let remaining = limit + 1;
  // The extra byte lets FastAPI reject an oversized chunked upload instead of keeping it as partial.
  return request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const size = Math.min(remaining, chunk.byteLength);
      if (size) controller.enqueue(chunk.subarray(0, size));
      remaining -= size;
      if (!remaining) controller.terminate();
    },
  }));
}

function partnerSelection(config: Config, user: User, access: Access, selected?: string) {
  if (access !== "read" && access !== "upload") return undefined;
  const acrossPartners = user?.permissions.includes(access === "read" ? "reports.read_all" : "partner.upload_all");
  const partner = acrossPartners ? selected : user?.partnerId;
  if (!acrossPartners && selected && selected !== partner) {
    throw new HttpError(403, "Доступ к этому партнёру запрещён.");
  }
  if (!partner || !Object.hasOwn(config.partners, partner)) {
    throw new HttpError(422, "Выберите партнёра из списка.");
  }
  const { readToken, uploadToken } = config.partners[partner];
  const token = access === "upload" ? uploadToken : readToken;
  if (!token) throw new HttpError(403, "Операция недоступна для выбранного партнёра.");
  return { partner, token, readToken };
}

async function checkHealth(config: Config, user: User, request: Request, id: string, operation: Operation) {
  const { params, partnerId } = await readJsonRequest(request);
  prepareParameters(operation.path, [], params);
  const scope = operation.access === "intake-health" ? partnerSelection(config, user, "upload", partnerId) : undefined;
  if (id === "airflow-health") {
    const data = await airflowHealth();
    return json({ data, db_elapsed_ms: null }, data.ready ? 200 : 503);
  }
  const response = await requestApplication(config, operation.path, {
    headers: scope && partnerHeaders(scope.partner, scope.token),
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  if (response && (!scope || response.headers.get("x-a1-partner") === scope.partner)) {
    const payload: unknown = await response.json().catch(() => null);
    if (response.ok && isRecord(payload) && isRecord(payload.data)) {
      if (id === "health" && payload.data.ready === 1) {
        const elapsed = typeof payload.db_elapsed_ms === "number" ? payload.db_elapsed_ms : null;
        return json({ data: { ready: 1 }, db_elapsed_ms: elapsed });
      }
      if (payload.data.ready === true) return json({ data: { ready: true }, db_elapsed_ms: null });
    }
  } else {
    await response?.body?.cancel();
  }
  return json({ data: { ready: false }, db_elapsed_ms: null }, 503);
}

function partnerHeaders(partner: string, token: string) {
  return { authorization: "Bearer " + token, "x-a1-expected-partner": partner };
}

async function verifyUploadTarget(config: Config, scope: { partner: string; readToken: string }) {
  const response = await requestApplication(config, PARTNER_FILES + PERIOD_UPLOAD_PROBE, {
    headers: partnerHeaders(scope.partner, scope.readToken),
  });
  const verified = response.ok && response.headers.get("x-a1-partner") === scope.partner;
  await response.body?.cancel();
  if (!verified) throw new HttpError(502, "API не подтвердил область загрузки.");
}

const apiErrors: Record<number, string> = {
  400: "API отклонил запрос.",
  401: "API не подтвердил учётные данные.",
  403: "API отклонил доступ.",
  404: "Запись не найдена.",
  409: "Запрос конфликтует с текущим состоянием.",
  413: "Превышен допустимый размер файла.",
  422: "API отклонил параметры запроса.",
  429: "Слишком много запросов. Повторите позже.",
  503: "API временно недоступен.",
  507: "В каталоге приёма недостаточно места.",
};

async function readApplicationResponse(response: Response, partner?: string) {
  if (!response.ok) {
    await response.body?.cancel();
    const message = apiErrors[response.status];
    throw message ? new HttpError(response.status, message) : serviceFailure();
  }
  if (partner && response.headers.get("x-a1-partner") !== partner) {
    await response.body?.cancel();
    throw serviceFailure();
  }
  const payload: unknown = await response.json().catch(() => { throw serviceFailure(); });
  if (!isRecord(payload) || !Object.hasOwn(payload, "data")) throw serviceFailure();
  return payload;
}

type ExportRead = "partner-files" | "partner-file" | "partner-file-report" | "partner-file-records";

export function partnerExportReader(user: User, selected?: string) {
  const config = getConfig();
  if (!permits("read", user)) throw new HttpError(403, "Недостаточно прав для выполнения запроса.");
  const scope = partnerSelection(config, user, "read", selected);
  if (!scope) throw serviceFailure();
  return {
    partner: scope.partner,
    async read<T>(id: ExportRead, params: Record<string, string>): Promise<T> {
      const { path } = operations[id];
      const schema = (await openApi(config)).paths[path]?.get;
      if (!schema) throw serviceFailure();
      const response = await requestApplication(config, prepareParameters(path, schema.parameters ?? [], params), {
        headers: partnerHeaders(scope.partner, scope.token),
      });
      return (await readApplicationResponse(response, scope.partner)).data as T;
    },
  };
}

let activeUploads = 0;
let activeLargeUploads = 0;

export async function applicationOperation(request: Request, id: string) {
  if (!Object.hasOwn(operations, id)) throw new HttpError(404, "Операция недоступна.");
  const operation = operations[id];
  const config = getConfig();
  const user = await requireUser(request);
  if (!permits(operation.access, user)) throw new HttpError(403, "Недостаточно прав для выполнения запроса.");
  ensureOrigin(request);
  if (operation.health) return checkHealth(config, user, request, id, operation);

  if (operation.access !== "upload") return submitOperation(request, operation, config, user);
  const limits = loadUploadLimits();
  const length = request.headers.get("content-length");
  if (length !== null && !/^\d{1,16}$/.test(length)) throw invalidInput();
  // For multipart, a small request body guarantees that the contained file is also small.
  const large = length === null || Number(length) >= limits.upload_large_threshold_bytes;
  if (activeUploads >= limits.upload_parallelism || (large && activeLargeUploads >= limits.upload_large_parallelism)) {
    throw new HttpError(429, apiErrors[429]);
  }
  activeUploads++;
  if (large) activeLargeUploads++;
  try {
    return await submitOperation(request, operation, config, user, limits);
  } finally {
    activeUploads--;
    if (large) activeLargeUploads--;
  }
}

async function submitOperation(request: Request, operation: Operation, config: Config, user: User,
  uploadLimits?: ReturnType<typeof loadUploadLimits>) {
  const headers = new Headers({ accept: "application/json" });
  let path = operation.path;
  let body: BodyInit | undefined;
  let selected: string | undefined;
  const stream = operation.access === "upload" &&
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/octet-stream";
  if (operation.method === "GET") {
    const input = await readJsonRequest(request);
    const schema = (await openApi(config)).paths[path]?.get;
    if (!schema) throw serviceFailure();
    path = prepareParameters(path, schema.parameters ?? [], input.params);
    selected = input.partnerId;
  } else {
    headers.set("content-type", operation.access === "upload" ? "application/octet-stream" : "text/csv");
    if (stream) {
      selected = request.headers.get("x-a1-upload-partner") ?? undefined;
    } else {
      const input = await readFileRequest(request, operation.access);
      body = input.file;
      selected = input.partnerId;
      if (operation.access === "upload") setFilename(headers, input.file.name);
    }
  }

  const scope = partnerSelection(config, user, operation.access, selected);
  if (scope) {
    if (operation.access === "upload") await verifyUploadTarget(config, scope);
    for (const [name, value] of Object.entries(partnerHeaders(scope.partner, scope.token))) headers.set(name, value);
  }
  if (stream && uploadLimits) body = relayUpload(request, headers, uploadLimits.upload_max_bytes);
  const signal = uploadLimits ? AbortSignal.timeout(uploadLimits.upload_timeout_seconds * 1000) : undefined;
  const init = { method: operation.method, headers, body, signal, ...(stream ? { duplex: "half" } : {}) };
  const response = await requestApplication(config, path, init);
  return json(await readApplicationResponse(response, scope?.partner), response.status);
}
