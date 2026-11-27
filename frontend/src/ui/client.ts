export type User = {
  login: string;
  partnerId?: string;
  permissions: string[];
};

export type Session = {
  user: User | null;
  demo: boolean;
  demoRole?: string;
  links: { airflow: string; dag: string; apiDocs?: { swagger: string; redoc: string } } | null;
};

export type DemoAccount = { login: string; password: string; description: string };
export type PartnerChoices = { partners: string[]; uploadPartners?: string[] };

export function partnerLabel(id: string | undefined, demo: boolean) {
  return demo && id === "local-demo" ? "local-demo-a" : id;
}

export type AppEnvelope<T> = { data: T; db_elapsed_ms: number | null };
export type AppResult<T> = AppEnvelope<T> & { status: number };
export type Params = Record<string, string>;

export class BrowserError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch("/api/bff/" + path, { cache: "no-store", ...init });
  if (response.status === 204) return undefined as T;
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message = typeof payload?.error === "string" ? payload.error : "Запрос завершился ошибкой.";
    throw new BrowserError(response.status, message);
  }
  return payload as T;
}

export function postJson(body: object): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

export async function execute<T>(
  operation: string,
  { params = {}, partnerId, file, signal, health = false }: {
    params?: Params; partnerId?: string; file?: File; signal?: AbortSignal; health?: boolean;
  } = {},
): Promise<AppResult<T>> {
  let init: RequestInit;
  if (file && operation === "partner-upload") {
    const filename = Array.from(file.name).slice(0, 255).join("").toWellFormed();
    init = { method: "POST", body: file, headers: {
      "Content-Type": "application/octet-stream",
      "X-Filename-UTF8": encodeURIComponent(filename),
      ...(partnerId && { "X-A1-Upload-Partner": partnerId }),
    } };
  } else if (file) {
    const body = new FormData();
    body.append("file", file);
    if (partnerId) body.append("partnerId", partnerId);
    init = { method: "POST", body };
  } else {
    init = postJson({ params, partnerId });
  }
  const response = await fetch("/api/bff/app/" + encodeURIComponent(operation), {
    cache: "no-store", signal, ...init,
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok && !(health && response.status === 503 && payload?.data?.ready === false)) {
    const message = typeof payload?.error === "string" ? payload.error : "Операция не выполнена.";
    throw new BrowserError(response.status, message);
  }
  return { ...(payload as AppEnvelope<T>), status: response.status };
}

export function can(user: User | null, permission: string) {
  return user?.permissions.includes(permission) ?? false;
}
