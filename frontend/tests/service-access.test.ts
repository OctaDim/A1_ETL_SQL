import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSession } from "../src/server/auth.ts";
import { demoAllowed, demoSignInAllowed, getConfig, type ServiceTarget } from "../src/server/config.ts";
import { enterService } from "../src/server/demo-services.ts";
import { hashPassword } from "../src/server/password.ts";

test("service visibility, credential confirmation, and quick demo sign-in are independent", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "a1-service-access-"));
  const config = join(folder, "frontend-services.json");
  const origin = "http://127.0.0.1:3000";
  const airflow = "http://127.0.0.1:8080";
  const api = "http://127.0.0.1:8000";
  Object.assign(process.env, {
    A1_FRONTEND_MODE: "demo", A1_DEMO_DIRECT: "1", A1_FRONTEND_ORIGIN: origin,
    A1_FRONTEND_CONFIG: config, A1_FRONTEND_STATE: join(folder, "state"),
    A1_API_BASE_URL: api, AIRFLOW_API_BASE_URL: airflow, AIRFLOW_DAG_URL: airflow + "/dags/partner_charges",
  });
  const login = "admin-fixture";
  const password = "fixture password for service confirmation";
  const passwordHash = await hashPassword(password);
  try {
    const settings = {
      users: [
        { login, passwordHash, permissions: ["services.admin_links"] },
        { login: "partner-fixture", passwordHash, partnerId: "one", permissions: ["partner.read"] },
      ],
      partners: { one: { readToken: "read_token_placeholder_for_test" } },
      airflow: {
        read: { username: "read-airflow", password: "fixture" },
        trigger: { username: "trigger-airflow", password: "fixture" },
      },
    };
    await writeFile(config, JSON.stringify({ ...settings, access: { serviceLinks: { dag: { visible: "false" } } } }), { mode: 0o600 });
    assert.throws(getConfig, { status: 503 });
    await writeFile(config, JSON.stringify({ ...settings, access: {
      demoQuickSignIn: false,
      serviceLinks: { airflow: { visible: false }, dag: { requireCredentials: true }, swagger: { requireCredentials: true } },
    } }), { mode: 0o600 });
    await writeFile(join(folder, "frontend-test-users.json"), JSON.stringify({
      frontend: [], airflow: [{ login, password, description: "Test account" }],
    }), { mode: 0o600 });

    const admin = (await createSession({ login, permissions: ["services.admin_links"] })).split(";")[0];
    const partner = (await createSession({ login: "partner-fixture", partnerId: "one", permissions: ["partner.read"] })).split(";")[0];
    function request(target: ServiceTarget, fields = {}, cookie = admin, requestOrigin = origin) {
      return new Request(origin + "/api/bff/service-entry", {
        method: "POST",
        headers: { Host: new URL(origin).host, Origin: requestOrigin, Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ target, ...fields }),
      });
    }

    assert.equal(demoAllowed(request("dag")), true);
    assert.equal(demoSignInAllowed(request("dag")), false);
    assert.equal(getConfig().links.airflow, undefined);
    assert.deepEqual(getConfig().access.serviceLinks.redoc, { visible: true, requireCredentials: false });
    await assert.rejects(enterService(request("airflow")), { status: 404 });
    await assert.rejects(enterService(request("swagger")), { status: 401 });
    await assert.rejects(enterService(request("swagger"), true), { status: 401 });
    await assert.rejects(enterService(request("swagger", { login, password: "incorrect" })), { status: 401 });
    await assert.rejects(enterService(request("swagger", { login: "partner-fixture", password })), { status: 401 });
    await assert.rejects(enterService(request("swagger", { login, password }, partner)), { status: 403 });
    await assert.rejects(enterService(request("redoc", {}, admin, "http://127.0.0.1:8080")), { status: 403 });
    assert.deepEqual(await (await enterService(request("redoc"))).json(), { href: api + "/redoc" });
    assert.deepEqual(await (await enterService(request("swagger", { login, password }))).json(), { href: api + "/docs" });

    const tokenRequest = context.mock.method(globalThis, "fetch", async () =>
      Response.json({ access_token: "fixture.service.token" }));
    const dag = await enterService(request("dag", { login, password }));
    assert.equal(tokenRequest.mock.callCount(), 1);
    assert.match(dag.headers.get("set-cookie") ?? "", /_token=.*HttpOnly/);
    assert.deepEqual(await dag.json(), { href: airflow + "/dags/partner_charges" });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
