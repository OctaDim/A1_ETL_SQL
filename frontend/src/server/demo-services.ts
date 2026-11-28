import { requestAirflowToken } from "./airflow.ts";
import { authenticate, ensureOrigin, requirePermission } from "./auth.ts";
import { demoAccounts, demoAllowed, getConfig, serviceTargets } from "./config.ts";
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

export async function enterService(request: Request, demoOnly = false) {
  const demo = demoAllowed(request);
  if (demoOnly && !demo) throw new HttpError(404, "Демонстрационный доступ недоступен.");
  ensureOrigin(request);
  const user = await requirePermission(request, "services.admin_links");
  const data = await readRequestJson(request);
  if (!record(data)) throw new HttpError(400, "Выберите сервис из списка.");
  const target = serviceTargets.find((entry) => entry === data.target);
  if (!target) throw new HttpError(400, "Выберите сервис из списка.");
  const config = getConfig();
  const href = config.links[target];
  if (!href) throw new HttpError(404, "Ссылка на сервис отсутствует.");
  if (config.access.serviceLinks[target].requireCredentials) {
    if (typeof data.login !== "string" || typeof data.password !== "string") {
      throw new HttpError(401, "Введите логин и пароль для перехода.");
    }
    if (data.login !== user.login) throw new HttpError(401, "Неверный логин или пароль.");
    await authenticate(data.login, data.password, request.headers.get("x-a1-client-ip") ?? "");
  }
  const response = json({ href });

  if (demo && (target === "airflow" || target === "dag")) {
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
