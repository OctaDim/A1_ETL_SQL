import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import nodemailer, { type SendMailOptions } from "nodemailer";
import { createSession } from "../src/server/auth.ts";
import type { User } from "../src/server/config.ts";
import { route } from "../src/server/http.ts";
import { reportExport } from "../src/server/report-export.ts";

const folder = mkdtempSync(join(tmpdir(), "a1-report-test-"));
const config = join(folder, "services.json");
const origin = "http://127.0.0.1:13000";
const passwordHash = "scrypt:" + "0".repeat(32) + ":" + "0".repeat(128);
const buyer: User = { login: "buyer", partnerId: "buyer-a", permissions: ["partner.read"] };
const otherBuyer: User = { login: "other", partnerId: "buyer-b", permissions: ["partner.read"] };
const operator: User = { login: "operator", permissions: ["reports.read_all"] };
writeFileSync(config, JSON.stringify({
  users: [{ ...buyer, email: "buyer@example.invalid" }, otherBuyer, operator].map((user) => ({ ...user, passwordHash })),
  partners: {
    "buyer-a": { readToken: "synthetic-read-buyer-a", reportEmail: "reports@example.invalid" },
    "buyer-b": { readToken: "synthetic-read-buyer-b" },
  },
  smtp: { host: "127.0.0.1", port: 12525, from: "sender@example.invalid", security: "none" },
  airflow: {
    read: { username: "reader", password: "synthetic-read" },
    trigger: { username: "trigger", password: "synthetic-trigger" },
  },
}), { mode: 0o600 });
Object.assign(process.env, {
  A1_FRONTEND_MODE: "local", A1_FRONTEND_ORIGIN: origin, A1_FRONTEND_CONFIG: config,
  A1_FRONTEND_STATE: folder, A1_API_BASE_URL: "http://127.0.0.1:18000",
  AIRFLOW_API_BASE_URL: "http://127.0.0.1:18080", AIRFLOW_UI_URL: "http://127.0.0.1:18080",
  AIRFLOW_DAG_URL: "http://127.0.0.1:18080/dags/partner_charges",
});
after(() => rmSync(folder, { recursive: true, force: true }));

const scope = { kind: "files", from: "2026-11-01", to: "2026-11-02" };
const list = "/api/v1/partner/files";
const details = list + "/{file_id}";
const file = {
  file_id: "1".repeat(32), filename: '=ФОРМУЛА("пример, CSV")', state: "processed", byte_count: 42,
  received_at: "2026-11-01T10:00:00Z", latest_attempt: 2, upload_complete: true,
};
const query = (...names: string[]) => names.map((name) => ({ in: "query", name }));
const withFile = (...names: string[]) => [{ in: "path", name: "file_id", required: true }, ...query(...names)];
const openApi = { paths: {
  [list]: { get: { parameters: query("from", "to", "order", "limit", "offset") } },
  [details]: { get: { parameters: withFile("limit", "offset") } },
  [details + "/report"]: { get: { parameters: withFile("limit", "attempt_id", "summary_offset", "rejection_offset") } },
  [details + "/records"]: { get: { parameters: withFile("limit", "attempt_id", "offset") } },
} };

async function call(body: object, user?: User, requestOrigin = origin) {
  const cookie = user ? (await createSession(user)).split(";")[0] : "";
  const req = new Request(origin + "/api/bff/report-export", {
    method: "POST", headers: { origin: requestOrigin, cookie, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return route(() => reportExport(req));
}

test("report exports paginate, verify scope, generate PDF and bind SMTP confirmation to the recipient", async (t) => {
  const offsets: string[] = [];
  const attempts: string[] = [];
  const mockFetch = t.mock.method(globalThis, "fetch", async (url: URL, init?: RequestInit) => {
    if (url.pathname === "/openapi.json") return Response.json(openApi);
    assert.equal(new Headers(init?.headers).get("x-a1-expected-partner"), "buyer-a");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer synthetic-read-buyer-a");
    const result = (data: unknown) => Response.json({ data }, { headers: { "x-a1-partner": "buyer-a" } });
    if (url.pathname === list) {
      assert.equal(url.searchParams.get("from"), scope.from);
      assert.equal(url.searchParams.get("to"), scope.to);
      assert.equal(url.searchParams.get("order"), "newest");
      const offset = url.searchParams.get("offset")!;
      offsets.push(offset);
      return result(offset === "0" ? Array.from({ length: 500 }, () => file) : [{ ...file, filename: "last-page.csv" }]);
    }
    if (url.pathname === list + "/" + file.file_id) return result({ ...file, attempts: [] });
    attempts.push(url.searchParams.get("attempt_id")!);
    if (url.pathname.endsWith("/report")) {
      return result({ attempt_id: 1, rows_read: 2, accepted: 1, rejected: 1, added: 0, corrected: 1,
        subscriber_summary: [{ subscriber_id: "subscriber", successful_calls: 1, duration_sec: 5, cost: "1.20" }],
        rejections: [{ line_number: 3, call_id: "broken-call", reason: "missing_cost" }], reasons: { missing_cost: 1 } });
    }
    if (url.pathname.endsWith("/records")) {
      return result([{ line_number: 2, call_id: "accepted-call", subscriber_id: "subscriber", start_time: file.received_at,
        duration_sec: 5, cost: "1.20" }]);
    }
    return new Response(null, { status: 404 });
  });
  const transport = { sendMail: async (_options: SendMailOptions) => ({ accepted: ["reports@example.invalid"] }) };
  const sent = t.mock.method(transport, "sendMail");
  t.mock.method(nodemailer, "createTransport", () => transport);

  const csvRequest = { scope, locale: "ru", action: "csv" };
  assert.equal((await call(csvRequest)).status, 401);
  assert.equal((await call(csvRequest, buyer, "http://127.0.0.1:19999")).status, 403);
  assert.equal((await call({ ...csvRequest, scope: { ...scope, partnerId: "buyer-a" } }, otherBuyer)).status, 403);
  assert.equal(mockFetch.mock.callCount(), 0);

  const csv = await call(csvRequest, buyer);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-type") ?? "", /^text\/csv/);
  const csvText = await csv.text();
  assert.match(csvText, /"'=ФОРМУЛА\(""пример, CSV""\)"/);
  assert.match(csvText, /last-page\.csv/);
  assert.deepEqual(offsets, ["0", "500"]);

  const fileScope = { kind: "file", fileId: file.file_id, attemptId: 1, partnerId: "buyer-a" };
  const fileCsv = await call({ ...csvRequest, scope: fileScope }, operator);
  assert.equal(fileCsv.status, 200);
  const detail = await fileCsv.text();
  for (const label of ["Качество данных", "Сводка по абонентам", "missing_cost", "accepted-call"]) {
    assert.ok(detail.includes(label));
  }
  assert.deepEqual(attempts, ["1", "1"]);
  const pdf = await call({ ...csvRequest, scope: fileScope, action: "pdf" }, operator);
  assert.equal(pdf.status, 200);
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), "%PDF-");

  const preview = await call({ ...csvRequest, action: "email-preview" }, buyer);
  assert.equal(preview.status, 200);
  const { confirmation } = await preview.json();
  assert.equal(typeof confirmation, "string");
  assert.equal(sent.mock.callCount(), 0);
  assert.deepEqual(await (await call({ ...csvRequest, action: "email-preview" }, otherBuyer)).json(),
    { available: false, missing: ["email"] });
  const send = { action: "email-send", confirmation, to: "untrusted@example.invalid" };
  assert.equal((await call(send, otherBuyer)).status, 409);
  assert.equal(sent.mock.callCount(), 0);
  assert.deepEqual(await (await call(send, buyer)).json(), { sent: true });
  assert.equal((await call(send, buyer)).status, 409);
  assert.equal(sent.mock.callCount(), 1);
  const message = sent.mock.calls[0].arguments[0];
  assert.equal(message.to, "reports@example.invalid");
  assert.equal(message.from, "sender@example.invalid");
  assert.match(message.attachments?.[0].content?.toString() ?? "", /last-page\.csv/);
});
