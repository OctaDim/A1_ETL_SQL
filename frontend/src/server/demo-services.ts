import { requestAirflowToken } from "./airflow.ts";
import { ensureOrigin, requirePermission } from "./auth.ts";
import { demoAccounts, demoAllowed, getConfig } from "./config.ts";
import { HttpError, json, readRequestJson, record } from "./http.ts";

const airflowSessionMarker = "a1_demo_airflow";
const cookieAge = 300;

function setAirflowCookies(headers: Headers, token: string, maxAge: number) {
  const attributes = `Max-Age=${maxAge}; HttpOnly; SameSite=Strict`;
  // Airflow 3.1 uses this native session cookie for both the UI and its API.
  headers.append("Set-Cookie", `_token=${token}; Path=/; ${attributes}`);
  headers.append("Set-Cookie", `${airflowSessionMarker}=${token ? "1" : ""}; Path=/api/bff; ${attributes}`);
}

export function clearDemoAirflowSession(request: Request, headers: Headers) {
  const marker = request.headers.get("cookie")?.split(";").some((value) => value.trim() === airflowSessionMarker + "=1");
  if (marker && demoAllowed(request)) setAirflowCookies(headers, "", 0);
}

export async function enterDemoService(request: Request) {
  if (!demoAllowed(request)) throw new HttpError(404, "Демонстрационный доступ недоступен.");
  ensureOrigin(request);
  const user = await requirePermission(request, "services.admin_links");
  const data = await readRequestJson(request);
  const { airflow, dag, apiDocs } = getConfig().links;
  const links = { airflow, dag, swagger: apiDocs?.swagger, redoc: apiDocs?.redoc };
  if (!record(data) || typeof data.target !== "string" || !Object.hasOwn(links, data.target)) {
    throw new HttpError(400, "Выберите сервис из списка.");
  }
  const href = links[data.target as keyof typeof links];
  if (!href) throw new HttpError(404, "Ссылка на сервис отсутствует.");
  const response = json({ href });

  if (data.target === "airflow" || data.target === "dag") {
    const account = demoAccounts(request).airflow.find(({ login }) => login === user.login);
    if (!account) throw new HttpError(403, "Для этой учётной записи недоступен вход в Airflow.");
    const token = await requestAirflowToken({ username: account.login, password: account.password });
    if (token.length > 3800 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
      throw new HttpError(502, "Airflow не вернул токен для входа.");
    }
    setAirflowCookies(response.headers, token, cookieAge);
  }
  return response;
}
