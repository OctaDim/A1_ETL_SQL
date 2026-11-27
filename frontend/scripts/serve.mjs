import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import next from "next";
import { demoAccounts, getConfig } from "../src/server/config.ts";
import { HttpError } from "../src/server/http.ts";
import { loadUploadLimits } from "../src/server/upload-limits.ts";

const protectedForwarding = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto"];

function privateKey(path) {
  if (!path) throw new Error("Требуется A1_FRONTEND_TLS_KEY");
  const info = lstatSync(path);
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid()) {
    throw new Error("A1_FRONTEND_TLS_KEY должен указывать на приватный файл");
  }
  return readFileSync(path);
}

async function start() {
  const mode = process.env.A1_FRONTEND_MODE ?? "remote";
  const origin = new URL(process.env.A1_FRONTEND_ORIGIN ?? "");
  const port = Number(process.env.A1_FRONTEND_PORT ?? (origin.port || (origin.protocol === "https:" ? 443 : 80)));
  const local = mode === "local" || mode === "demo";
  const hostname = local ? "127.0.0.1" : process.env.A1_FRONTEND_BIND_HOST ?? "0.0.0.0";
  if (!Number.isInteger(port) || port < 1 || port > 65535 || origin.href !== origin.origin + "/" ||
      (local ? origin.origin !== `http://127.0.0.1:${port}` : mode !== "remote" || origin.protocol !== "https:")) {
    throw new Error("Проверьте профиль, адрес и порт frontend");
  }

  // Только локальный процесс, привязанный к loopback, может выдавать тестовые пароли.
  if (mode === "demo") process.env.A1_DEMO_DIRECT = "1";
  else delete process.env.A1_DEMO_DIRECT;
  getConfig();
  if (mode === "demo") demoAccounts(new Request(origin, { headers: { Host: origin.host } }));
  const tls = local ? null : {
    cert: readFileSync(process.env.A1_FRONTEND_TLS_CERT ?? ""),
    key: privateKey(process.env.A1_FRONTEND_TLS_KEY),
    minVersion: "TLSv1.2",
  };
  const app = next({ dev: false, dir: resolve(import.meta.dirname, ".."), hostname, port });
  await app.prepare();
  const handle = app.getRequestHandler();
  const dispatch = async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Frame-Options", "DENY");
    if (mode === "demo" && (request.headers.host !== origin.host ||
        protectedForwarding.some((name) => request.headers[name] !== undefined))) {
      response.writeHead(404, { "Cache-Control": "no-store" }).end();
      return;
    }
    request.headers["x-a1-client-ip"] = request.socket.remoteAddress ?? "";
    try {
      await handle(request, response);
    } catch {
      if (!response.headersSent) response.writeHead(500, { "Cache-Control": "no-store" });
      response.end();
    }
  };
  const options = { requestTimeout: loadUploadLimits().upload_timeout_seconds * 1000 };
  const server = tls ? createHttpsServer({ ...tls, ...options }, dispatch) : createHttpServer(options, dispatch);
  server.on("error", (error) => {
    console.error(error.code === "EADDRINUSE" ? `Порт ${hostname}:${port} занят` : "Не удалось запустить frontend");
    process.exitCode = 1;
  });
  server.listen(port, hostname, () => console.log(`Frontend готов: ${origin.origin}`));
}

start().catch((error) => {
  console.error(error instanceof HttpError ? error.message : "Не удалось запустить frontend. Проверьте профиль, сборку и файлы TLS.");
  process.exitCode = 1;
});
