import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import accessDefaults from "../../config/frontend-access.json" with { type: "json" };
import { HttpError, record } from "./http.ts";
import { validPasswordHash } from "./password.ts";

export const permissions = [
  "partner.upload", "partner.read", "partner.upload_all", "reports.read_all",
  "airflow.read", "airflow.trigger", "services.admin_links",
] as const;
export type Permission = typeof permissions[number];
export const loginPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const partnerPattern = /^[a-zA-Z0-9_-]{1,64}$/;
const tokenPattern = /^[A-Za-z0-9._~+\/-]{16,256}={0,2}$/;

export type User = { login: string; partnerId?: string; permissions: Permission[] };
type Account = User & { passwordHash: string; email?: string };
type ServiceAccount = { username: string; password: string };
type Partner = { readToken: string; uploadToken?: string; reportEmail?: string };
type DemoAccount = { login: string; password: string; description: string; email?: string };
type Smtp = { host: string; port: number; from: string; security: "starttls" | "implicit" | "none"; auth?: { user: string; pass: string } };
export const serviceTargets = ["airflow", "dag", "swagger", "redoc"] as const;
export type ServiceTarget = typeof serviceTargets[number];
type AccessPolicy = {
  demoQuickSignIn: boolean;
  serviceLinks: Record<ServiceTarget, { visible: boolean; requireCredentials: boolean }>;
};
const sharedAccessPolicy: AccessPolicy = accessDefaults;

export type Config = {
  mode: "remote" | "local" | "demo";
  origin: string;
  apiBase: string;
  airflowApiBase: string;
  links: Partial<Record<ServiceTarget, string>>;
  access: AccessPolicy;
  state: string;
  demoFile?: string;
  users: Map<string, Account>;
  partners: Record<string, Partner>;
  airflow: { read: ServiceAccount; trigger: ServiceAccount };
  smtp?: Smtp;
};

function invalid(name: string): never {
  throw new HttpError(503, `Проверьте серверную настройку ${name}.`);
}

function optionalEmail(value: unknown, name: string): string | undefined {
  if (value == null || value === "") return undefined;
  if (typeof value !== "string" || value.length > 254 ||
      !/^[A-Za-z0-9_+%-]+(?:\.[A-Za-z0-9_+%-]+)*@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(value)) {
    return invalid(name);
  }
  return value;
}

function smtpSettings(value: unknown, mode: Config["mode"]): Smtp | undefined {
  if (value == null) return undefined;
  if (!record(value) || typeof value.host !== "string" || !/^[A-Za-z0-9.-]{1,253}$/.test(value.host) ||
      typeof value.port !== "number" || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) {
    return invalid("smtp");
  }
  const security = value.security ?? "starttls";
  if (security !== "starttls" && security !== "implicit" &&
      !(security === "none" && mode !== "remote" && value.host === "127.0.0.1")) return invalid("smtp.security");
  const from = optionalEmail(value.from, "smtp.from") ?? invalid("smtp.from");
  const auth = value.auth;
  if (auth !== undefined && (!record(auth) || typeof auth.user !== "string" || !auth.user ||
      typeof auth.pass !== "string" || !auth.pass || security === "none")) return invalid("smtp.auth");
  return { host: value.host, port: value.port, from, security, auth: auth as Smtp["auth"] };
}

function setting(name: string): string {
  return process.env[name] || invalid(name);
}

function configuredPath(name: string): string {
  const path = setting(name);
  return isAbsolute(path) ? path : invalid(name);
}

function url(name: string, mode: Config["mode"]): URL {
  let result: URL;
  try {
    result = new URL(setting(name));
  } catch {
    return invalid(name);
  }
  const local = mode !== "remote" && result.protocol === "http:" && result.hostname === "127.0.0.1";
  if ((!local && result.protocol !== "https:") || result.username || result.password || result.search || result.hash) {
    return invalid(name);
  }
  if (mode === "demo" && !local) return invalid(name);
  return result;
}

export function privateDirectory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stats = lstatSync(path);
  if (!stats.isDirectory() || (stats.mode & 0o077) !== 0 ||
      (process.getuid && stats.uid !== process.getuid())) return invalid("каталога состояния BFF");
  return path;
}

export function readPrivateJson(path: string): unknown {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 1024 * 1024 || (info.mode & 0o077) !== 0 ||
        (process.getuid && info.uid !== process.getuid())) return invalid("приватного файла BFF");
    return JSON.parse(readFileSync(fd, "utf8"));
  } catch {
    return invalid("приватного файла BFF");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function accounts(values: unknown, partners: Config["partners"]): Map<string, Account> {
  if (!Array.isArray(values) || values.length === 0) return invalid("users");
  const result = new Map<string, Account>();
  for (const value of values as unknown[]) {
    if (!record(value) || typeof value.login !== "string" || !loginPattern.test(value.login) ||
        !validPasswordHash(value.passwordHash) || !Array.isArray(value.permissions) ||
        value.permissions.length === 0 || value.permissions.some((p) => !permissions.includes(p)) ||
        result.has(value.login)) return invalid("users");
    const rights = value.permissions as Permission[];
    const partnerRights = rights.some((permission) => permission === "partner.upload" || permission === "partner.read");
    if (partnerRights !== (typeof value.partnerId === "string") ||
        (partnerRights && rights.some((permission) => permission !== "partner.upload" && permission !== "partner.read"))) return invalid("users");
    if (typeof value.partnerId === "string") {
      if (!Object.hasOwn(partners, value.partnerId) ||
          (rights.includes("partner.upload") && !partners[value.partnerId].uploadToken)) return invalid("users");
    }
    result.set(value.login, {
      login: value.login, passwordHash: value.passwordHash, permissions: rights,
      email: optionalEmail(value.email, "users.email"),
      ...(typeof value.partnerId === "string" ? { partnerId: value.partnerId } : {}),
    });
  }
  return result;
}

function partnerTokens(values: unknown): Config["partners"] {
  if (!record(values) || Object.keys(values).length === 0) return invalid("partners");
  const result: Config["partners"] = Object.create(null);
  const tokens = new Set<string>();
  for (const [id, value] of Object.entries(values)) {
    if (!partnerPattern.test(id) || !record(value) || typeof value.readToken !== "string" ||
        !tokenPattern.test(value.readToken) || tokens.has(value.readToken)) return invalid("partners");
    tokens.add(value.readToken);
    if (value.uploadToken !== undefined) {
      if (typeof value.uploadToken !== "string" || !tokenPattern.test(value.uploadToken) ||
          tokens.has(value.uploadToken)) return invalid("partners");
      tokens.add(value.uploadToken);
    }
    result[id] = {
      readToken: value.readToken, uploadToken: value.uploadToken as string | undefined,
      reportEmail: optionalEmail(value.reportEmail, "partners.reportEmail"),
    };
  }
  return result;
}

function serviceAccount(value: unknown): ServiceAccount {
  if (!record(value) || typeof value.username !== "string" || !loginPattern.test(value.username) ||
      typeof value.password !== "string" || value.password.length < 1 || value.password.length > 256) {
    return invalid("airflow");
  }
  return { username: value.username, password: value.password };
}

function accessPolicy(value: unknown): AccessPolicy {
  if (value === undefined) return sharedAccessPolicy;
  if (!record(value) || Object.keys(value).some((key) => key !== "demoQuickSignIn" && key !== "serviceLinks") ||
      (Object.hasOwn(value, "demoQuickSignIn") && typeof value.demoQuickSignIn !== "boolean")) return invalid("access");
  const options = value.serviceLinks === undefined ? {} : value.serviceLinks;
  if (!record(options) || Object.keys(options).some((key) => !serviceTargets.some((target) => target === key))) {
    return invalid("access.serviceLinks");
  }
  const serviceLinks = { ...sharedAccessPolicy.serviceLinks };
  for (const target of serviceTargets) {
    if (!Object.hasOwn(options, target)) continue;
    const entry = options[target];
    if (!record(entry) || Object.entries(entry).some(([key, setting]) =>
      (key !== "visible" && key !== "requireCredentials") || typeof setting !== "boolean")) {
      return invalid("access.serviceLinks." + target);
    }
    serviceLinks[target] = { ...serviceLinks[target], ...entry };
  }
  return {
    demoQuickSignIn: typeof value.demoQuickSignIn === "boolean" ? value.demoQuickSignIn : sharedAccessPolicy.demoQuickSignIn,
    serviceLinks,
  };
}

let config: Config | undefined;
export function getConfig(): Config {
  if (config) return config;
  const mode = process.env.A1_FRONTEND_MODE ?? "remote";
  if (mode !== "remote" && mode !== "local" && mode !== "demo") return invalid("A1_FRONTEND_MODE");
  const publicUrl = url("A1_FRONTEND_ORIGIN", mode);
  if (publicUrl.pathname !== "/") return invalid("A1_FRONTEND_ORIGIN");
  if (mode !== "remote" && publicUrl.protocol !== "http:") return invalid("A1_FRONTEND_ORIGIN");
  const configPath = configuredPath("A1_FRONTEND_CONFIG");
  const data = readPrivateJson(configPath);
  if (!record(data) || !record(data.airflow)) return invalid("A1_FRONTEND_CONFIG");
  if (data.profile === "demo" && mode !== "demo") return invalid("демопрофиля BFF");
  const access = accessPolicy(data.access);
  const partners = partnerTokens(data.partners);
  const airflow = { read: serviceAccount(data.airflow.read), trigger: serviceAccount(data.airflow.trigger) };
  if (airflow.read.username === airflow.trigger.username) return invalid("airflow");
  const apiBase = url("A1_API_BASE_URL", mode).href.replace(/\/+$/, "");
  const airflowApiBase = url("AIRFLOW_API_BASE_URL", mode).href.replace(/\/+$/, "");
  const visible = access.serviceLinks;
  const docsBase = !(visible.swagger.visible || visible.redoc.visible) ? undefined : mode === "remote"
    ? process.env.A1_API_DOCS_BASE_URL && url("A1_API_DOCS_BASE_URL", mode).href.replace(/\/+$/, "")
    : apiBase;
  config = {
    mode, origin: publicUrl.origin, apiBase, airflowApiBase, partners, airflow, access,
    users: accounts(data.users, partners),
    smtp: smtpSettings(data.smtp, mode),
    links: {
      ...(visible.airflow.visible && { airflow: url("AIRFLOW_UI_URL", mode).href }),
      ...(visible.dag.visible && { dag: url("AIRFLOW_DAG_URL", mode).href }),
      ...(docsBase && visible.swagger.visible && { swagger: docsBase + "/docs" }),
      ...(docsBase && visible.redoc.visible && { redoc: docsBase + "/redoc" }),
    },
    state: privateDirectory(configuredPath("A1_FRONTEND_STATE")),
    demoFile: mode === "demo" ? join(dirname(configPath), "frontend-test-users.json") : undefined,
  };
  return config;
}

export function demoAllowed(request: Request): boolean {
  const cfg = getConfig();
  return cfg.mode === "demo" && process.env.A1_DEMO_DIRECT === "1" &&
    request.headers.get("host") === new URL(cfg.origin).host;
}

export function demoSignInAllowed(request: Request): boolean {
  return demoAllowed(request) && getConfig().access.demoQuickSignIn;
}

export function demoAccounts(request: Request): { frontend: DemoAccount[]; airflow: DemoAccount[] } {
  if (!demoAllowed(request)) throw new HttpError(404, "Страница недоступна.");
  const path = getConfig().demoFile;
  const data = readPrivateJson(path || invalid("демопрофиля BFF"));
  if (!record(data)) return invalid("демопрофиля BFF");
  function entries(value: unknown): DemoAccount[] {
    if (!Array.isArray(value) || value.length > 20) return invalid("демопрофиля BFF");
    return (value as unknown[]).map((entry) => {
      if (!record(entry) || typeof entry.login !== "string" || typeof entry.password !== "string" ||
          typeof entry.description !== "string") return invalid("демопрофиля BFF");
      return { login: entry.login, password: entry.password, description: entry.description };
    });
  }
  return { frontend: entries(data.frontend).map((entry) => ({
    ...entry, email: getConfig().users.get(entry.login)?.email,
  })), airflow: entries(data.airflow) };
}
