import { strict as assert } from "node:assert";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { authenticate, clearSession, createSession, ensureOrigin, getUser, requirePermission } from "../src/server/auth.ts";
import { demoAccounts, getConfig } from "../src/server/config.ts";
import { hashPassword, verifyPassword } from "../src/server/password.ts";

test("HTTPS sessions expire and revoke on the server without storing the browser token", async () => {
  const folder = await mkdtemp(join(tmpdir(), "a1-web-session-"));
  try {
    const config = join(folder, "frontend-services.json");
    const password = "fixture password for session";
    const digest = await hashPassword(password);
    assert.equal(await verifyPassword(password, digest), true);
    const settings = {
      users: [{ login: "partner-one", passwordHash: digest, partnerId: "one", permissions: ["partner.read"] }],
      partners: { one: { readToken: "read_token_placeholder_for_test" } },
      airflow: { read: { username: "read-airflow", password: "fixture" },
        trigger: { username: "trigger-airflow", password: "fixture" } },
    };
    Object.assign(process.env, {
      A1_FRONTEND_CONFIG: config, A1_FRONTEND_STATE: join(folder, "state"),
      A1_FRONTEND_ORIGIN: "https://web.example", A1_FRONTEND_MODE: "remote",
      A1_API_BASE_URL: "https://api.example", AIRFLOW_API_BASE_URL: "https://airflow.example",
      AIRFLOW_UI_URL: "https://airflow.example/", AIRFLOW_DAG_URL: "https://airflow.example/dags/partner_charges",
    });
    await writeFile(config, JSON.stringify({ ...settings, profile: "demo" }), { mode: 0o600 });
    assert.throws(getConfig, { status: 503 });
    await writeFile(config, JSON.stringify(settings), { mode: 0o600 });
    const incoming = new Request("https://web.example", { headers: { Origin: "https://web.example" } });
    ensureOrigin(incoming);
    assert.throws(() => ensureOrigin(new Request("https://web.example", {
      headers: { Origin: "https://another.example" },
    })), { status: 403 });
    await assert.rejects(authenticate("unknown", password), { status: 401 });
    await assert.rejects(authenticate("partner-one", "invalid password"), { status: 401 });

    const user = await authenticate("partner-one", password);
    assert.deepEqual(user, { login: "partner-one", partnerId: "one", permissions: ["partner.read"] });
    const cookie = await createSession(user);
    assert.match(cookie, /^__Host-a1_session=/);
    assert.match(cookie, /HttpOnly; SameSite=Lax; Secure/);
    const pair = cookie.split(";")[0];
    const token = pair.slice(pair.indexOf("=") + 1);
    const request = new Request("https://web.example", { headers: { Cookie: pair } });
    const directory = join(folder, "state", "sessions");
    const path = join(directory, createHash("sha256").update(token).digest("hex") + ".json");
    assert.equal((await readdir(directory)).length, 1);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await readFile(path, "utf8")).includes(token), false);
    assert.deepEqual(await getUser(request), user);
    await assert.rejects(requirePermission(request, "airflow.trigger"), { status: 403 });

    const saved = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...saved, revision: "invalidated-account" }));
    assert.equal(await getUser(request), null);
    assert.equal((await readdir(directory)).length, 0);
    await writeFile(path, JSON.stringify({ ...saved, expires: 1 }), { mode: 0o600 });
    assert.equal(await getUser(request), null);
    assert.equal((await readdir(directory)).length, 0);
    const nextRequest = new Request("https://web.example", { headers: {
      Cookie: (await createSession(user)).split(";")[0],
    } });
    assert.match(await clearSession(nextRequest), /Max-Age=0/);
    assert.equal(await getUser(nextRequest), null);

    const files = join(folder, "frontend-test-users.json");
    await writeFile(files, JSON.stringify({ frontend: [], airflow: [] }), { mode: 0o600 });
    assert.throws(() => demoAccounts(new Request("https://web.example/api/bff/demo", {
      headers: { Host: "127.0.0.1:3000" },
    })), { status: 404 });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
