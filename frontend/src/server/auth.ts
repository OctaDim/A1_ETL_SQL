import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getConfig, loginPattern, privateDirectory, type Permission, type User } from "./config.ts";
import { HttpError, record } from "./http.ts";
import { verifyPassword } from "./password.ts";

export type { User } from "./config.ts";

const lifetime = 8 * 60 * 60;
const tokenFormat = /^[A-Za-z0-9_-]{43}$/;
const attempts = new Map<string, { count: number; expires: number }>();
let verifications = 0;

function limitAttempt(key: string, limit: number, now: number) {
  const previous = attempts.get(key);
  const entry = previous && previous.expires > now ? previous : { count: 0, expires: now + 60_000 };
  if (entry.count >= limit) throw new HttpError(429, "Слишком много попыток входа. Попробуйте позже.");
  entry.count++;
  attempts.set(key, entry);
}

export async function authenticate(login: string, password: string, clientIp = ""): Promise<User> {
  const message = "Неверный логин или пароль.";
  if (!loginPattern.test(login) || password.length < 1 || password.length > 128) {
    throw new HttpError(401, message);
  }
  const now = Date.now();
  for (const [key, entry] of attempts) {
    if (entry.expires <= now) attempts.delete(key);
  }
  if (verifications >= 8 || attempts.size >= 4096) {
    throw new HttpError(429, "Слишком много попыток входа. Попробуйте позже.");
  }
  limitAttempt("client:" + (isIP(clientIp) ? clientIp : "local"), 30, now);
  limitAttempt("login:" + login, 8, now);
  const account = getConfig().users.get(login);
  verifications++;
  try {
    if (!(await verifyPassword(password, account?.passwordHash)) || !account) throw new HttpError(401, message);
    attempts.delete("login:" + login);
    return { login: account.login, partnerId: account.partnerId, permissions: account.permissions };
  } finally {
    verifications--;
  }
}

function cookieName(): string {
  return getConfig().mode === "remote" ? "__Host-a1_session" : "a1_session";
}

function cookie(value: string, age: number): string {
  const remote = getConfig().mode === "remote";
  const secure = remote ? "; Secure" : "";
  return `${cookieName()}=${value}; Max-Age=${age}; Path=${remote ? "/" : "/api/bff"}; HttpOnly; SameSite=Lax${secure}`;
}

function sessionPath(token: string): string {
  const digest = createHash("sha256").update(token).digest("hex");
  return join(privateDirectory(join(getConfig().state, "sessions")), digest + ".json");
}

function sessionToken(request: Request): string | undefined {
  const prefix = cookieName() + "=";
  const value = request.headers.get("cookie")?.split(";").map((item) => item.trim())
    .find((item) => item.startsWith(prefix))?.slice(prefix.length);
  return value && tokenFormat.test(value) ? value : undefined;
}

function revision(account: User & { passwordHash: string }): string {
  return createHash("sha256").update(JSON.stringify([
    account.passwordHash, account.partnerId ?? null, [...account.permissions].sort(),
  ])).digest("hex");
}

export async function createSession(user: User): Promise<string> {
  const account = getConfig().users.get(user.login);
  if (!account) throw new HttpError(401, "Аккаунт недоступен.");
  const token = randomBytes(32).toString("base64url");
  const session = { login: user.login, expires: Date.now() + lifetime * 1000, revision: revision(account) };
  await writeFile(sessionPath(token), JSON.stringify(session), { flag: "wx", mode: 0o600 });
  return cookie(token, lifetime);
}

export async function clearSession(request: Request): Promise<string> {
  const token = sessionToken(request);
  if (token) {
    try {
      await unlink(sessionPath(token));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return cookie("", 0);
}

export async function getUser(request: Request): Promise<User | null> {
  const token = sessionToken(request);
  if (!token) return null;
  const path = sessionPath(token);
  let session: unknown;
  try {
    session = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
  if (!record(session) || typeof session.login !== "string" || typeof session.expires !== "number") return null;
  if (session.expires <= Date.now()) {
    await unlink(path).catch(() => undefined);
    return null;
  }
  const account = getConfig().users.get(session.login);
  if (!account || session.revision !== revision(account)) {
    await unlink(path).catch(() => undefined);
    return null;
  }
  return { login: account.login, partnerId: account.partnerId, permissions: account.permissions };
}

export async function requireUser(request: Request): Promise<User> {
  const user = await getUser(request);
  if (!user) throw new HttpError(401, "Войдите, чтобы выполнить этот запрос.");
  return user;
}

export async function requirePermission(request: Request, permission: Permission): Promise<User> {
  const user = await requireUser(request);
  if (!user.permissions.includes(permission)) throw new HttpError(403, "У вас нет разрешения для этого действия.");
  return user;
}

export function ensureOrigin(request: Request): void {
  if (request.headers.get("origin") !== getConfig().origin) {
    throw new HttpError(403, "Источник запроса не совпадает с адресом приложения.");
  }
}
