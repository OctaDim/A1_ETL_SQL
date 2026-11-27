import { createHash, randomUUID } from "node:crypto";
import { link, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { minskDay, minskDayStart, type DateRange } from "../ui/calendar.ts";
import { getConfig, privateDirectory, type User } from "./config.ts";
import { HttpError, record } from "./http.ts";

const dag = "/api/v2/dags/partner_charges";
const runRoute = `${dag}/dagRuns`;
const variablesRoute = "/api/v2/variables";
const timeKey = "partner_charges_processing_time";
const dailyTime = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;
const runPattern = /^[A-Za-z0-9_.:+~-]{1,250}$/;
const taskPattern = /^[A-Za-z0-9_.-]{1,250}$/;
const noncePattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
type Use = "read" | "trigger";
type Cache = { token: string; until: number };
const tokens = new Map<Use, Cache>();

function safePart(value: string, pattern: RegExp): string {
  if (!pattern.test(value) || value === "." || value === "..") throw new HttpError(400, "Некорректный идентификатор.");
  return encodeURIComponent(value);
}

function safeRun(id: string): string {
  return safePart(id, runPattern);
}

function taskUrl(runId: string, taskId: string): string {
  return `${runRoute}/${safeRun(runId)}/taskInstances/${safePart(taskId, taskPattern)}`;
}

function unavailable(): HttpError {
  return new HttpError(502, "Не удалось получить ответ от Airflow.");
}

async function upstream(path: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(getConfig().airflowApiBase + path, {
      ...init, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw unavailable();
  }
}

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw unavailable();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 1024 * 1024) {
        await reader.cancel();
        throw unavailable();
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
  } catch {
    throw unavailable();
  } finally {
    reader.releaseLock();
  }
}

export async function requestAirflowToken(account: { username: string; password: string }): Promise<string> {
  const response = await upstream("/auth/token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(account),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw unavailable();
  }
  const data = await boundedJson(response);
  if (!record(data) || typeof data.access_token !== "string") throw unavailable();
  return data.access_token;
}

async function accessToken(use: Use): Promise<string> {
  const cached = tokens.get(use);
  if (cached && cached.until > Date.now()) return cached.token;
  const token = await requestAirflowToken(getConfig().airflow[use]);
  tokens.set(use, { token, until: Date.now() + 60_000 });
  return token;
}

async function api(path: string, use: Use = "read", body?: unknown,
  method = body === undefined ? "GET" : "POST"): Promise<unknown> {
  const send = async () => upstream(path, {
    method,
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${await accessToken(use)}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let response = await send();
  if (response.status === 401) {
    tokens.delete(use);
    await response.body?.cancel();
    response = await send();
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404) throw new HttpError(404, "Объект Airflow пока недоступен.");
    if (response.status === 409) throw new HttpError(409, "Запуск с этим идентификатором уже существует.");
    throw unavailable();
  }
  return boundedJson(response);
}

function resultObject(data: unknown): Record<string, unknown> {
  if (!record(data)) throw unavailable();
  return data;
}

export async function airflowHealth() {
  const monitor = async () => {
    const response = await upstream("/api/v2/monitor/health");
    if (!response.ok) {
      await response.body?.cancel();
      throw unavailable();
    }
    return resultObject(await boundedJson(response));
  };
  const [status, workflow] = await Promise.allSettled([monitor(), api(dag)]);
  const checks = status.status === "fulfilled" ? status.value : {};
  const healthy = (name: string) => record(checks[name]) && checks[name].status === "healthy";
  const info = workflow.status === "fulfilled" && record(workflow.value) ? workflow.value : {};
  const components = {
    api: status.status === "fulfilled",
    metadatabase: healthy("metadatabase"),
    scheduler: healthy("scheduler"),
    dag_processor: healthy("dag_processor"),
    partner_charges: info.dag_id === "partner_charges" && info.is_paused === false &&
      info.has_import_errors === false && info.is_stale === false,
  };
  return { ready: Object.values(components).every(Boolean), ...components };
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw unavailable();
  return value;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function duration(data: Record<string, unknown>): number | null {
  if (typeof data.duration === "number" && Number.isFinite(data.duration) && data.duration >= 0) {
    return data.duration;
  }
  if (!data.start_date || !data.end_date) return null;
  const seconds = (Date.parse(String(data.end_date)) - Date.parse(String(data.start_date))) / 1000;
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

function run(value: unknown) {
  const data = resultObject(value);
  if (typeof data.dag_run_id !== "string" || !runPattern.test(data.dag_run_id)) throw unavailable();
  return {
    id: data.dag_run_id,
    state: str(data.state),
    startDate: str(data.start_date),
    endDate: str(data.end_date),
    duration: duration(data),
    runType: str(data.run_type),
  };
}

function task(value: unknown) {
  const data = resultObject(value);
  if (typeof data.task_id !== "string" || !taskPattern.test(data.task_id)) throw unavailable();
  return {
    id: data.task_id,
    state: str(data.state),
    tryNumber: typeof data.try_number === "number" ? data.try_number : null,
    startDate: str(data.start_date),
    endDate: str(data.end_date),
    duration: duration(data),
  };
}

function intParam(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null) return fallback;
  const number = Number(value);
  if (!/^\d{1,8}$/.test(value) || number < min || number > max) {
    throw new HttpError(400, "Некорректный параметр Airflow.");
  }
  return number;
}

function validDate(value: string | null): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function runPeriod(query: URLSearchParams): DateRange | undefined {
  const from = query.get("from");
  const to = query.get("to");
  if (from === null && to === null) return;
  if (!validDate(from) || !validDate(to) || from >= to) throw new HttpError(400, "Некорректный период запусков Airflow.");
  return { from, to };
}

function runBounds(period?: DateRange): Record<string, string> {
  return period ? { start_date_gte: minskDayStart(period.from), start_date_lt: minskDayStart(period.to) } : {};
}

async function fetchRuns(limit: number, offset: number, bounds: Record<string, string>) {
  const params = new URLSearchParams({ ...bounds, limit: String(limit), offset: String(offset), order_by: "-run_after" });
  const data = resultObject(await api(`${runRoute}?${params}`));
  const runs = list(data.dag_runs).map(run);
  return { runs, total: typeof data.total_entries === "number" ? data.total_entries : runs.length };
}

export async function listRuns(query: URLSearchParams) {
  const limit = intParam(query.get("limit"), 20, 1, 100);
  const offset = intParam(query.get("offset"), 0, 0, 1_000_000);
  return fetchRuns(limit, offset, runBounds(runPeriod(query)));
}

export async function listRunDays(query: URLSearchParams) {
  const period = runPeriod(query);
  const dayCount = period ? (Date.parse(period.to) - Date.parse(period.from)) / 86_400_000 : 0;
  if (!period || dayCount > 31) throw new HttpError(400, "Запросите дни с запусками в пределах одного месяца.");
  const bounds = runBounds(period);
  const days = new Set<string>();
  const now = new Date();
  for (let offset = 0; days.size < dayCount;) {
    const { runs, total } = await fetchRuns(100, offset, bounds);
    for (const item of runs) {
      const day = minskDay(item.startDate ? new Date(item.startDate) : now);
      if (day >= period.from && day < period.to) days.add(day);
    }
    offset += runs.length;
    if (!runs.length || offset >= total) break;
  }
  return Array.from(days).sort();
}

export async function processingTime() {
  try {
    const { value } = resultObject(await api(`${variablesRoute}/${timeKey}`, "trigger"));
    if (typeof value !== "string" || value.length !== 5 || !dailyTime.test(value)) {
      throw new HttpError(502, "В Airflow сохранено некорректное время обработки.");
    }
    return { time: value };
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return { time: "03:00" };
    throw error;
  }
}

export async function saveProcessingTime(time: unknown) {
  if (typeof time !== "string" || time.length !== 5 || !dailyTime.test(time)) {
    throw new HttpError(400, "Укажите время в формате ЧЧ:ММ.");
  }
  const { create } = resultObject(await api(variablesRoute, "trigger", {
    actions: [{ action: "create", action_on_existence: "overwrite", entities: [{ key: timeKey, value: time }] }],
  }, "PATCH"));
  if (!record(create) || !list(create.success).includes(timeKey) || list(create.errors).length) throw unavailable();
  return { time };
}

export function manualRunId(login: string, confirmationId: string): string {
  if (!noncePattern.test(confirmationId)) throw new HttpError(400, "Требуется идентификатор подтверждения.");
  const digest = createHash("sha256").update(login).update("\0").update(confirmationId.toLowerCase()).digest("hex");
  return "manual__bff_" + digest.slice(0, 32);
}

function ownershipFile(id: string): string {
  const digest = createHash("sha256").update(id).digest("hex");
  return join(privateDirectory(join(getConfig().state, "runs")), digest + ".json");
}

async function owner(id: string): Promise<string | undefined> {
  try {
    const data: unknown = JSON.parse(await readFile(ownershipFile(id), "utf8"));
    return record(data) && typeof data.login === "string" ? data.login : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function triggerRun(user: User, confirmationId: string) {
  const id = manualRunId(user.login, confirmationId);
  const path = ownershipFile(id);
  const draft = path + ".tmp-" + randomUUID();
  await writeFile(draft, JSON.stringify({ login: user.login }), { mode: 0o600, flag: "wx" });
  try {
    await link(draft, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || await owner(id) !== user.login) throw error;
  } finally {
    await unlink(draft);
  }
  let result;
  try {
    result = run(await api(runRoute, "trigger", { dag_run_id: id, logical_date: null, conf: { mode: "resume" } }));
  } catch (error) {
    if (!(error instanceof HttpError) || (error.status !== 409 && error.status !== 502)) throw error;
    try {
      result = run(await api(`${runRoute}/${id}`, "trigger"));
    } catch {
      throw error;
    }
  }
  if (result.id !== id) throw unavailable();
  return result;
}

export async function runDetail(user: User, id: string) {
  const encoded = safeRun(id);
  if (user.permissions.includes("airflow.read")) return run(await api(`${runRoute}/${encoded}`));
  if (!user.permissions.includes("airflow.trigger") || await owner(id) !== user.login) {
    throw new HttpError(403, "У вас нет доступа к этому запуску.");
  }
  return run(await api(`${runRoute}/${encoded}`, "trigger"));
}

export async function tasks(runId: string) {
  const data = resultObject(await api(`${runRoute}/${safeRun(runId)}/taskInstances`));
  return { tasks: list(data.task_instances).map(task) };
}

export async function tries(runId: string, taskId: string) {
  const data = resultObject(await api(taskUrl(runId, taskId) + "/tries"));
  return { tries: list(data.task_instances).map(task) };
}

const eventLabels: Record<string, string> = {
  run_started: "Обработка начата",
  run_finished: "Обработка очереди завершена",
  file_processed: "Файл обработан",
  file_registration_failed: "Ошибка регистрации файла",
  file_processing_failed: "Ошибка обработки файла",
  run_failed: "Ошибка запуска обработки",
};
const knownErrors: Record<string, string> = {
  "Task failed with exception": "Шаг Airflow завершился с ошибкой.",
  "Marking task as FAILED": "Airflow отметил шаг как завершившийся с ошибкой.",
  "Marking task as UP_FOR_RETRY": "Airflow запланировал повтор шага.",
};

function parsedLine(value: string): unknown {
  if (value.length > 4096) return undefined;
  const start = value.indexOf("{");
  if (start < 0) return undefined;
  try {
    return JSON.parse(value.slice(start));
  } catch {
    return undefined;
  }
}

export function logMessage(value: unknown): string | null {
  if (typeof value === "string") return Object.hasOwn(knownErrors, value) ? knownErrors[value] : logMessage(parsedLine(value));
  if (!record(value) || typeof value.event !== "string") return null;
  if (Object.hasOwn(knownErrors, value.event)) return knownErrors[value.event];
  if (!Object.hasOwn(eventLabels, value.event)) {
    const embedded = parsedLine(value.event);
    return record(embedded) && typeof embedded.event === "string" && Object.hasOwn(eventLabels, embedded.event)
      ? logMessage(embedded) : null;
  }
  const label = eventLabels[value.event];
  const code = value.error_code;
  return typeof code === "string" && /^(?:ORA|DPY|DPI)-\d{4,6}$/.test(code) ? `${label} (${code})` : label;
}

export async function logPreview(runId: string, taskId: string, value: string | null) {
  const number = intParam(value, 1, 0, 100000);
  const path = taskUrl(runId, taskId) + `/logs/${number}`;
  const messages: string[] = [];
  const seen = new Set<string>();
  let token = "";
  for (let page = 0; page < 3 && messages.length < 40; page++) {
    const pageData = resultObject(await api(path + (token ? `?token=${encodeURIComponent(token)}` : "")));
    for (const row of list(pageData.content)) {
      const message = logMessage(row);
      if (message && !seen.has(message)) {
        seen.add(message);
        messages.push(message);
      }
    }
    if (typeof pageData.continuation_token !== "string" || !pageData.continuation_token ||
        pageData.continuation_token === token || pageData.continuation_token.length > 4096) break;
    token = pageData.continuation_token;
  }
  return { messages: messages.slice(0, 40) };
}
