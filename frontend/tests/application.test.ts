import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  applicationCatalogue, applicationOperation, buildCatalogue, prepareParameters, type ApiParameter,
} from "../src/server/application.ts";
import { createSession } from "../src/server/auth.ts";
import type { User } from "../src/server/config.ts";
import { HttpError } from "../src/server/http.ts";
import { loadUploadLimits } from "../src/server/upload-limits.ts";

const location = mkdtempSync(join(tmpdir(), "a1-web-application-check-"));
const configPath = join(location, "config.json");
const partner: User = { login: "test-buyer", partnerId: "buyer-a", permissions: ["partner.read", "partner.upload"] };
const specialist: User = { login: "test-specialist", permissions: ["reports.read_all", "airflow.read", "airflow.trigger"] };
const admin: User = { login: "test-admin", permissions: [...specialist.permissions, "partner.upload_all"] };
const syntheticHash = "scrypt:" + "0".repeat(32) + ":" + "0".repeat(128);

writeFileSync(configPath, JSON.stringify({
  users: [partner, specialist, admin].map((user) => ({ ...user, passwordHash: syntheticHash })),
  partners: {
    "buyer-a": { readToken: "synthetic-read-buyer-a", uploadToken: "synthetic-upload-buyer-a" },
    "buyer-b": { readToken: "synthetic-read-buyer-b" },
  },
  airflow: {
    read: { username: "api-reader", password: "fixture-reader-password" },
    trigger: { username: "api-trigger", password: "fixture-trigger-password" },
  },
}), { mode: 0o600 });

const ORIGIN = "https://frontend.example";
Object.assign(process.env, {
  A1_FRONTEND_MODE: "remote",
  A1_FRONTEND_ORIGIN: ORIGIN,
  A1_FRONTEND_CONFIG: configPath,
  A1_FRONTEND_STATE: location,
  A1_API_BASE_URL: "https://upstream.example/api-base",
  AIRFLOW_API_BASE_URL: "https://airflow.example",
  AIRFLOW_UI_URL: "https://airflow.example",
  AIRFLOW_DAG_URL: "https://airflow.example/dags/partner_charges",
});

after(() => rmSync(location, { recursive: true, force: true }));

const listParameters: ApiParameter[] = [
  { name: "from", in: "query", required: true, schema: { type: "string", format: "date" } },
  { name: "to", in: "query", required: true, schema: { type: "string", format: "date" } },
  { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 500 } },
];
const spec = { paths: {
  "/health": { get: { responses: { "200": { description: "Success" } } } },
  "/api/v1/usage/files/daily": { get: {} },
  "/api/v1/tables/prefix-count": { get: {} },
  "/api/v1/calls/summary": { post: {} },
  "/api/v1/phones/best-installment": { get: {} },
  "/api/v1/partner/files": { get: { parameters: listParameters }, post: { responses: { "201": {} } } },
  "/future": { get: {}, patch: {} },
} };

function request(body?: object | FormData, cookie = "") {
  const headers = new Headers({ origin: ORIGIN, cookie });
  if (!(body instanceof FormData)) headers.set("content-type", "application/json");
  return new Request(ORIGIN + "/api/bff", {
    headers, method: "POST", body: body instanceof FormData ? body : JSON.stringify(body ?? {}),
  });
}

function status(code: number) {
  return (error: unknown) => error instanceof HttpError && error.status === code;
}

async function cookies() {
  return (await createSession(partner)).split(";")[0];
}

test("каталог начинается со сводки и показывает проверки и операции по правам", () => {
  const buyer = buildCatalogue(spec, partner);
  const staff = buildCatalogue(spec, specialist);
  const administrators = buildCatalogue(spec, admin);
  assert.deepEqual(buyer.map(({ id }) => id), ["calls-summary", "partner-upload-health", "partner-files", "partner-upload"]);
  for (const list of [staff, administrators]) {
    const summary = list[0];
    assert.equal(summary?.id, "calls-summary");
    assert.deepEqual(list.slice(1, 4).map(({ id }) => id),
      ["phones-best-installment", "usage-daily", "table-prefix-count"]);
    assert.equal(summary?.allowed, true);
    assert.equal(summary?.body, "file");
    assert.match(summary?.example ?? "", /session\.cookies/);
    assert.ok(["api-health", "health", "airflow-health", "usage-daily"].every((id) => list.some((item) => item.id === id)));
    assert.ok(!list.some(({ id }) => id === "partner-upload-health"));
    assert.equal(list.filter(({ path, allowed }) => path === "/future" && !allowed).length, 2);
  }
  assert.ok(!staff.some(({ id }) => id === "partner-upload"));
  assert.ok(administrators.some(({ id }) => id === "partner-upload"));
  const upload = buyer.find(({ id }) => id === "partner-upload");
  assert.equal(upload?.allowed, true);
  assert.ok(upload?.responses.some(({ status }) => status === "202"));
  assert.ok(upload?.parameters.some(({ name }) => name === "X-Filename-UTF8"));
});

test("прямые вызовы скрытых операций запрещены до запроса к сервису", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", () => Promise.reject(new Error("unexpected request")));
  const buyer = await cookies();
  const staff = (await createSession(specialist)).split(";")[0];
  for (const id of ["api-health", "health", "airflow-health", "usage-daily", "table-prefix-count", "phones-best-installment"]) {
    await assert.rejects(applicationOperation(request({}, buyer), id), status(403));
  }
  await assert.rejects(applicationOperation(request({}, staff), "partner-upload"), status(403));
  await assert.rejects(applicationOperation(request({}, staff), "partner-upload-health"), status(403));
  assert.equal(upstream.mock.callCount(), 0);
});

test("BFF применяет общий лимит и отдельный лимит больших загрузок до запроса к API", async (t) => {
  const cookie = await cookies();
  const threshold = loadUploadLimits().upload_large_threshold_bytes;
  let count = 0;
  let expected = 0;
  let started = Promise.withResolvers<void>();
  let release = Promise.withResolvers<void>();
  const upstream = t.mock.method(globalThis, "fetch", async (_url: URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      if (++count === expected) started.resolve();
      await release.promise;
    }
    return Response.json({ data: {} }, { headers: { "x-a1-partner": "buyer-a" } });
  });

  function upload(size?: number) {
    const headers = new Headers({ origin: ORIGIN, cookie, "content-type": "application/octet-stream" });
    if (size !== undefined) headers.set("content-length", String(size));
    return applicationOperation(new Request(ORIGIN, { method: "POST", headers, body: "x" }), "partner-upload");
  }

  async function check(admitted: (number | undefined)[], rejected: (number | undefined)[]) {
    count = 0;
    expected = admitted.length;
    started = Promise.withResolvers<void>();
    release = Promise.withResolvers<void>();
    const running = admitted.map(upload);
    try {
      await started.promise;
      const calls = upstream.mock.callCount();
      for (const size of rejected) await assert.rejects(upload(size), status(429));
      assert.equal(upstream.mock.callCount(), calls);
    } finally {
      release.resolve();
      await Promise.all(running);
    }
  }

  await check(Array(10).fill(threshold - 1), [1]);
  await check([threshold, undefined], [threshold, undefined]);
  await check([threshold, undefined, ...Array(8).fill(1)], [1, threshold]);
  await check([threshold], []);
});

test("проверка приёма использует область партнёра и возвращает только общий статус", async (t) => {
  const cookie = await cookies();
  const upstream = t.mock.method(globalThis, "fetch", async (url: URL, init?: RequestInit) => {
    assert.ok(String(url).endsWith("/api/v1/partner/upload/health"));
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("x-a1-expected-partner"), "buyer-a");
    assert.equal(headers.get("authorization"), "Bearer synthetic-upload-buyer-a");
    return Response.json({ data: { ready: false, internal: "ignored" } }, {
      status: 503, headers: { "x-a1-partner": "buyer-a" },
    });
  });
  await assert.rejects(applicationOperation(request({ partnerId: "buyer-b" }, cookie), "partner-upload-health"), status(403));
  const response = await applicationOperation(request({}, cookie), "partner-upload-health");
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { data: { ready: false }, db_elapsed_ms: null });
});

test("при сбое FastAPI специалист может открыть каталог проверок и диагностировать Airflow", async (t) => {
  const cookie = (await createSession(specialist)).split(";")[0];
  t.mock.method(globalThis, "fetch", async (url: string | URL) => {
    const target = new URL(url);
    if (target.hostname !== "airflow.example") throw new Error("API unreachable");
    if (target.pathname === "/auth/token") return Response.json({ access_token: "mock-token" });
    if (target.pathname === "/api/v2/dags/partner_charges") return Response.json({
      dag_id: "partner_charges", has_import_errors: false, is_stale: false, is_paused: true,
    });
    assert.equal(target.pathname, "/api/v2/monitor/health");
    return Response.json({
      metadatabase: { status: "healthy" }, scheduler: { status: "unhealthy" }, dag_processor: { status: "healthy" },
    });
  });
  const listing = await applicationCatalogue(new Request(ORIGIN, { headers: { cookie } }));
  const { operations, degraded } = await listing.json();
  assert.equal(degraded, true);
  assert.deepEqual(new Set(operations.map(({ id }: { id: string }) => id)), new Set(["api-health", "health", "airflow-health"]));
  const response = await applicationOperation(request({}, cookie), "airflow-health");
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { data: {
    ready: false, api: true, metadatabase: true, scheduler: false, dag_processor: true, partner_charges: false,
  }, db_elapsed_ms: null });
  assert.equal((await applicationOperation(request({}, cookie), "api-health")).status, 503);
});

test("параметры проверяются по схеме до построения запроса", () => {
  const period = { from: "2026-11-01", to: "2026-11-02" };
  assert.equal(prepareParameters("/files", listParameters, { ...period, limit: "2" }),
    "/files?from=2026-11-01&to=2026-11-02&limit=2");
  for (const input of [
    { ...period, unknown: "1" }, { ...period, limit: "501" },
    { ...period, from: "2026-02-30" }, { ...period, to: period.from },
  ]) assert.throws(() => prepareParameters("/files", listParameters, input), status(422));
  assert.throws(() => prepareParameters("/files/{file_id}", [
    { name: "file_id", in: "path", required: true, schema: { pattern: "^[0-9a-f]{32}$" } },
  ], { file_id: "../admin" }), status(422));
});

test("гость получает 401 на сводке до разбора тела и обращения к FastAPI", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", () => Promise.reject(new Error("unexpected request")));
  await assert.rejects(applicationOperation(request(), "calls-summary"), status(401));
  await assert.rejects(applicationOperation(request(), "../admin"), status(404));
  assert.equal(upstream.mock.callCount(), 0);
});

test("сводка после входа сохраняет исходный файл и время БД null", async (t) => {
  const original = Uint8Array.from([0xef, 0xbb, 0xbf, 0x61, 0x0a]);
  const form = new FormData();
  form.append("file", new File([original], "summary.csv"));
  const cookie = await cookies();
  const upstream = t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(url), "https://upstream.example/api-base/api/v1/calls/summary");
    assert.equal(init?.method, "POST");
    const forwarded = init?.body;
    assert.ok(forwarded instanceof File);
    assert.deepEqual(new Uint8Array(await forwarded.arrayBuffer()), original);
    return Response.json({ data: { subscriber_summary: [] }, db_elapsed_ms: null });
  });
  const result = await applicationOperation(request(form, cookie), "calls-summary");
  assert.deepEqual(await result.json(), { data: { subscriber_summary: [] }, db_elapsed_ms: null });
  assert.equal(upstream.mock.callCount(), 1);
});

test("чужой партнёр отклоняется, а неподтверждённый ответ удалённого API скрыт", async (t) => {
  const cookie = await cookies();
  const businessRequests: string[] = [];
  t.mock.method(globalThis, "fetch", (url: string | URL | Request, init?: RequestInit) => {
    const destination = String(url);
    if (destination.endsWith("/openapi.json")) return Promise.resolve(Response.json(spec));
    businessRequests.push(destination);
    assert.equal(new Headers(init?.headers).get("x-a1-expected-partner"), "buyer-a");
    return Promise.resolve(Response.json({
      data: [{ subscriber_id: "foreign-record" }], db_elapsed_ms: 0,
    }, { headers: { "x-a1-partner": "buyer-b" } }));
  });
  const params = { from: "2026-11-01", to: "2026-11-02" };
  await assert.rejects(applicationOperation(request({ params, partnerId: "buyer-b" }, cookie), "partner-files"),
    status(403));
  assert.deepEqual(businessRequests, []);
  await assert.rejects(applicationOperation(request({ params }, cookie), "partner-files"), status(502));
  assert.equal(businessRequests.length, 1);
});

test("неподтверждённая поддержка областей запрещает запись в старый API", async (t) => {
  const form = new FormData();
  form.append("file", new File(["some data"], "calls.csv"));
  const cookie = await cookies();
  const methods: string[] = [];
  t.mock.method(globalThis, "fetch", (_url: string | URL | Request, init?: RequestInit) => {
    methods.push(init?.method ?? "GET");
    return Promise.resolve(Response.json({ data: [], db_elapsed_ms: 1 }));
  });
  await assert.rejects(applicationOperation(request(form, cookie), "partner-upload"), status(502));
  assert.deepEqual(methods, ["GET"]);
});

test("кириллическое имя передаётся ASCII-заголовком, а ответ 202 доступен пользователю", async (t) => {
  const form = new FormData();
  const original = "Звонки & отчёт.csv";
  const bytes = Uint8Array.of(0xff, 0x00, 0x22);
  form.append("file", new File([bytes], original));
  const cookie = await cookies();
  const methods: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    methods.push(method);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("x-a1-expected-partner"), "buyer-a");
    if (method === "GET") {
      return Response.json({ data: [], db_elapsed_ms: 0 }, { headers: { "x-a1-partner": "buyer-a" } });
    }
    assert.equal(headers.get("x-filename"), "upload");
    assert.equal(decodeURIComponent(headers.get("x-filename-utf8") ?? ""), original);
    const forwarded = init?.body;
    assert.ok(forwarded instanceof File);
    assert.deepEqual(new Uint8Array(await forwarded.arrayBuffer()), bytes);
    return Response.json({ data: { state: "queued" }, db_elapsed_ms: null }, {
      status: 202, headers: { "x-a1-partner": "buyer-a" },
    });
  });
  const result = await applicationOperation(request(form, cookie), "partner-upload");
  assert.equal(result.status, 202);
  assert.deepEqual(await result.json(), { data: { state: "queued" }, db_elapsed_ms: null });
  assert.deepEqual(methods, ["GET", "POST"]);
});

test("потоковая загрузка передаёт исходные байты и длину после проверки партнёра", async (t) => {
  const cookie = await cookies();
  const data = new TextEncoder().encode("fixture,csv\npartial,body");
  const upstream = t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("x-a1-expected-partner"), "buyer-a");
    if (init?.method !== "POST") {
      return new Response(null, { headers: { "x-a1-partner": "buyer-a" } });
    }
    assert.ok(init.body instanceof ReadableStream);
    assert.equal(headers.get("content-length"), String(data.length));
    assert.equal(headers.get("x-filename-utf8"), encodeURIComponent("проверка.csv"));
    assert.deepEqual(new Uint8Array(await new Response(init.body).arrayBuffer()), data);
    return Response.json({ data: { file_id: "file", state: "pending" }, db_elapsed_ms: 3 }, {
      status: 201, headers: { "x-a1-partner": "buyer-a" },
    });
  });
  const incoming = new Request(ORIGIN + "/api/bff/app/partner-upload", {
    method: "POST", body: data, headers: {
      Origin: ORIGIN, Cookie: cookie, "Content-Type": "application/octet-stream",
      "X-Filename-UTF8": encodeURIComponent("проверка.csv"), "Content-Length": String(data.length),
    },
  });
  assert.equal((await applicationOperation(incoming, "partner-upload")).status, 201);
  assert.equal(upstream.mock.callCount(), 2);
});
