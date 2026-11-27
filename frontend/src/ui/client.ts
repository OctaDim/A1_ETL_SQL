import type { ServiceTarget } from "../server/config";

export type User = {
  login: string;
  partnerId?: string;
  permissions: string[];
};

export type Session = {
  user: User | null;
  demo: boolean;
  demoQuickSignIn: boolean;
  demoRole?: string;
  services: { target: ServiceTarget; requireCredentials: boolean; href?: string }[];
};

export type DemoAccount = { login: string; password: string; description: string; email?: string };
export type PartnerChoices = { partners: string[]; uploadPartners?: string[] };

export function partnerLabel(id: string | undefined, demo: boolean) {
  return demo && id === "local-demo" ? "local-demo-a" : id;
}

export type AppEnvelope<T> = { data: T; db_elapsed_ms: number | null };
export type AppResult<T> = AppEnvelope<T> & { status: number };
export type UploadReceipt = { file_id: string; state: string; upload_complete?: boolean };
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

function uploadHeaders(file: File, partnerId?: string): Record<string, string> {
  const filename = Array.from(file.name).slice(0, 255).join("").toWellFormed();
  return {
    "Content-Type": "application/octet-stream",
    "X-Filename-UTF8": encodeURIComponent(filename),
    ...(partnerId && { "X-A1-Upload-Partner": partnerId }),
  };
}

function operationError(status: number, payload: unknown): BrowserError {
  const message = payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
    ? payload.error : "Операция не выполнена.";
  return new BrowserError(status, message);
}

export function uploadPartnerFile(file: File, { partnerId, signal, onProgress }: {
  partnerId?: string; signal: AbortSignal; onProgress: (loaded: number) => void;
}): Promise<AppResult<UploadReceipt>> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const request = new XMLHttpRequest();
    request.open("POST", "/api/bff/app/partner-upload");
    request.responseType = "json";
    for (const [header, value] of Object.entries(uploadHeaders(file, partnerId))) request.setRequestHeader(header, value);

    const abort = () => request.abort();
    signal.addEventListener("abort", abort, { once: true });
    request.onloadend = () => signal.removeEventListener("abort", abort);
    request.upload.onprogress = ({ loaded }) => onProgress(loaded);
    request.upload.onload = () => onProgress(file.size);
    request.onload = () => {
      const payload = request.response;
      if (request.status < 200 || request.status >= 300) {
        reject(operationError(request.status, payload));
      } else if (typeof payload?.data?.file_id !== "string") {
        reject(new BrowserError(request.status, "Сервис не подтвердил приём файла."));
      } else {
        resolve({ ...payload, status: request.status });
      }
    };
    request.onerror = () => reject(new Error("Связь прервалась при загрузке файла."));
    request.onabort = () => reject(signal.reason);
    request.send(file);
  });
}

export async function execute<T>(
  operation: string,
  { params = {}, partnerId, file, signal, health = false }: {
    params?: Params; partnerId?: string; file?: File; signal?: AbortSignal; health?: boolean;
  } = {},
): Promise<AppResult<T>> {
  let init: RequestInit;
  if (file && operation === "partner-upload") {
    init = { method: "POST", body: file, headers: uploadHeaders(file, partnerId) };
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
    throw operationError(response.status, payload);
  }
  return { ...(payload as AppEnvelope<T>), status: response.status };
}

export function can(user: User | null, permission: string) {
  return user?.permissions.includes(permission) ?? false;
}
