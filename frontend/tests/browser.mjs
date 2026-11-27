import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { createConnection } from "node:net";
import { once } from "node:events";
import { chromium } from "playwright";

const web = new URL(process.env.A1_TEST_WEB_URL ?? "http://127.0.0.1:3000");
if (web.protocol !== "http:" || web.hostname !== "127.0.0.1" || web.pathname !== "/") {
  throw new Error("Браузерная проверка ожидает адрес локального демостенда на 127.0.0.1.");
}

const origin = web.origin;
let stage = "запуск браузера";
const privateValues = [];
const russianDate = (iso) => iso.split("-").reverse().join("-");
const bff = "/api/bff/";
const demoTab = "Демонстрационный вход в ETL-API";
const selectionBackground = "rgb(201, 227, 242)";
const identities = {
  "administrator-a1": ["Администратор А1 (Тестовый)", "administrator-a1"],
  "specialist-a1": ["Специалист А1 (Тестовый)", "specialist-a1"],
  "partner-111": ["Партнёр A1 (Тестовый)", "local-demo-a"],
  "partner-333": ["Партнёр A1 (Тестовый)", "local-demo-b"],
};

async function waitForDetailHeading(page, heading) {
  await page.waitForFunction((element) => {
    const bounds = element.getBoundingClientRect();
    return document.activeElement === element && window.scrollY > 0 && bounds.top >= 0 && bounds.bottom <= innerHeight;
  }, await heading.elementHandle());
}

function scrollAfterPaint(page) {
  return page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.scrollY)))));
}

async function checkCompactFileTable(page, scrollPort) {
  const original = page.viewportSize();
  await page.setViewportSize({ width: 1024, height: original.height });
  const desktop = await scrollPort.evaluate((element) => {
    const headings = [...element.querySelectorAll("th")].slice(-3);
    const label = document.createRange();
    label.selectNode(headings[0].querySelector(".table-heading").firstChild);
    return {
      fits: element.scrollWidth <= element.clientWidth + 1,
      scrollsVertically: element.scrollHeight > element.clientHeight,
      widths: headings.map((heading) => heading.getBoundingClientRect().width),
      idLines: label.getClientRects().length,
      leftHeaders: headings.every((heading) => getComputedStyle(heading).textAlign === "start"),
      rightValues: [...element.querySelectorAll("tbody tr:first-child td:nth-last-child(-n+3)")]
        .every((cell) => getComputedStyle(cell).textAlign === "end"),
    };
  });
  assert.ok(desktop.fits && desktop.scrollsVertically && desktop.widths.every((width) => width < 120)
    && desktop.idLines >= 2 && desktop.idLines <= 3 && desktop.leftHeaders && desktop.rightValues, JSON.stringify(desktop));
  await page.setViewportSize({ width: 430, height: original.height });
  assert.ok(await scrollPort.evaluate((element) => {
    element.scrollLeft = element.scrollWidth;
    const last = element.querySelector("th:last-child");
    const reachable = element.scrollLeft > 0 && last.getBoundingClientRect().right <= element.getBoundingClientRect().right;
    element.scrollLeft = 0;
    return reachable;
  }), "The last column should be reachable by horizontal scrolling on narrow screens");
  await page.setViewportSize(original);
}

async function installSavePicker(page, cancel = false) {
  await page.evaluate((cancelled) => {
    window.a1SaveTest = { opened: false, saved: false };
    window.showSaveFilePicker = async ({ suggestedName, types }) => {
      Object.assign(window.a1SaveTest, { opened: true, suggestedName, types });
      if (cancelled) throw new DOMException("Cancelled", "AbortError");
      return { createWritable: async () => ({
        write: async (blob) => { window.a1SaveTest.contents = await blob.text(); },
        close: async () => { window.a1SaveTest.saved = true; },
      }) };
    };
  }, cancel);
}

async function verifyFileListRefresh(page, button, visibleElements) {
  const filesUrl = (url) => url.pathname === bff + "app/partner-files";
  const { promise: pending, resolve: release } = Promise.withResolvers();
  await page.route(filesUrl, async (route) => {
    await pending;
    await route.continue();
  }, { times: 1 });
  await button.evaluate((element) => element.scrollIntoView({ block: "start" }));
  const beforeRefresh = await page.evaluate(() => window.scrollY);
  assert.ok(beforeRefresh > 0);
  const started = page.waitForRequest((request) => filesUrl(new URL(request.url())));
  const refreshed = page.waitForResponse((response) => filesUrl(new URL(response.url())));
  try {
    await button.click();
    await started;
    assert.equal(await scrollAfterPaint(page), beforeRefresh);
    for (const element of visibleElements) assert.ok(await element.isVisible());
  } finally {
    release();
  }
  assert.equal((await refreshed).status(), 200);
  assert.equal(await scrollAfterPaint(page), beforeRefresh);
}

let browser;
try {
  browser = await chromium.launch();
  const browserOptions = { baseURL: origin, timezoneId: "Europe/Minsk", reducedMotion: "reduce" };
  let page = await browser.newPage(browserOptions);
  async function expectHint(target, text) {
    await target.hover();
    const tooltip = page.getByRole("tooltip").filter({ hasText: text });
    await tooltip.waitFor({ state: "visible" });
    assert.equal(await tooltip.innerText(), text);
  }
  await page.goto("/");
  await page.getByRole("tab", { name: demoTab, selected: true }).waitFor();
  assert.equal(await page.getByRole("tab").count(), 1);
  await page.getByRole("heading", { name: "Вход в админ-панель" }).waitFor();
  const warningEmphasis = "Только для демонстрационных целей. Для рабочей версии - обязательная генерация сложных паролей, " +
    "учетные демо-записи должны быть полностью удалены из системы.";
  const warningText = "Для быстрого заполнения полей учетных записей нажмите 'Войти' справа от роли. " +
    warningEmphasis + " Хэширование уже применяется.";
  const demoWarning = page.locator(".notice-warning").filter({ hasText: warningText });
  await demoWarning.waitFor();
  assert.equal((await demoWarning.innerText()).replace(/\s+/g, " ").trim(), warningText);
  const emphasized = demoWarning.locator("strong");
  assert.equal((await emphasized.innerText()).replace(/\s+/g, " ").trim(), warningEmphasis);
  assert.ok(await emphasized.evaluate((element) => Number(getComputedStyle(element).fontWeight) >= 600));
  assert.ok(await demoWarning.evaluate((notice) => {
    const hint = notice.previousElementSibling;
    const heading = hint.previousElementSibling;
    const gaps = [
      notice.getBoundingClientRect().top - hint.getBoundingClientRect().bottom,
      hint.getBoundingClientRect().top - heading.getBoundingClientRect().bottom,
    ];
    return gaps.every((gap) => gap >= 0 && gap <= 8);
  }));

  const demo = await page.request.get(bff + "demo");
  assert.equal(demo.status(), 200);
  assert.match(demo.headers()["cache-control"], /no-store/);
  const demoCredentials = await demo.json();
  const allAccounts = [...demoCredentials.frontend, ...demoCredentials.airflow];
  privateValues.push(...allAccounts.map((account) => account.password));
  const credentials = Object.fromEntries(demoCredentials.frontend.map((entry) => [entry.login, entry.password]));
  assert.deepEqual(Object.keys(credentials), ["administrator-a1", "specialist-a1", "partner-111", "partner-333"]);
  const demoTable = page.getByRole("table", { name: "Вход в админ-панель" });
  assert.equal(await demoTable.getByRole("button", { name: "Войти" }).count(), 4);
  assert.deepEqual(await demoTable.locator("tbody tr td:first-child").allTextContents(),
    ["Администратор А1 (Тестовый)", "Специалист А1 (Тестовый)", "Партнёр A1 (Тестовый)", "Партнёр A1 (Тестовый)"]);
  assert.deepEqual(await demoTable.getByRole("columnheader").allTextContents(), ["Роль", "Логин", "E-mail", "Действие"]);
  const demoFill = demoTable.getByRole("button", { name: "Войти", exact: true }).first();
  await expectHint(demoFill, "Заполняет форму входа тестовыми данными этой учётной записи. Вход подтверждается в форме.");
  await page.mouse.move(0, 0);
  await page.getByRole("tooltip").waitFor({ state: "hidden" });
  await demoFill.focus();
  await assert.rejects(page.getByRole("tooltip").waitFor({ state: "visible", timeout: 600 }), { name: "TimeoutError" });
  await demoFill.click();
  const signInDialog = page.getByRole("dialog", { name: "Вход в A1 ETL SQL" });
  await expectHint(signInDialog.locator('input[name="password"]'), "Введите пароль вашей учётной записи. Введённые символы скрыты.");
  assert.equal(await signInDialog.getByRole("tooltip").count(), 1);
  await signInDialog.getByRole("button", { name: "Отмена", exact: true }).click();
  const demoText = await demoTable.innerText();
  assert.ok(Object.values(credentials).every((password) => !demoText.includes(password)));
  assert.equal(await page.getByRole("tab").evaluate((tab) => getComputedStyle(tab, "::before").content), "none");
  const headers = { Origin: origin };
  const openService = (target, originHeader = origin) => page.request.post(bff + "demo-service", {
    headers: { Origin: originHeader }, data: { target },
  });

  async function login(name, fromDemo = false) {
    const top = page.locator("header");
    if (await top.getByRole("button", { name: "Выйти" }).isVisible()) {
      await top.getByRole("button", { name: "Выйти" }).click();
      await page.getByRole("tab", { name: demoTab, selected: true }).waitFor();
      assert.equal(await page.getByRole("tab").count(), 1);
    }
    if (fromDemo) {
      await page.getByRole("tab", { name: demoTab }).click();
      await page.getByRole("table", { name: "Вход в админ-панель" })
        .locator("tr", { has: page.getByText(name, { exact: true }) })
        .getByRole("button", { name: "Войти", exact: true }).click();
    } else {
      await top.getByRole("button", { name: "Войти", exact: true }).click();
    }
    const form = page.getByRole("dialog", { name: "Вход в A1 ETL SQL" });
    if (fromDemo) {
      assert.equal(await form.getByLabel("Логин").inputValue(), name);
      assert.equal(await form.getByLabel("Пароль").inputValue(), credentials[name]);
      assert.equal(await form.getByLabel("Пароль").getAttribute("type"), "password");
    } else {
      await form.getByLabel("Логин").fill(name);
      await form.getByLabel("Пароль").fill(credentials[name]);
    }
    await form.getByRole("button", { name: "Войти", exact: true }).click();
    const [role, displayedLogin] = identities[name];
    await top.getByText(role, { exact: true }).waitFor();
    assert.equal(await top.locator(".identity-role").innerText(), `Ваша роль: ${role}`);
    assert.equal(await top.locator(".identity-login").innerText(), `login: ${displayedLogin}`);
    assert.equal(await top.locator(".identity-login strong").innerText(), "login:");
    assert.ok(await top.getByRole("button", { name: "Выйти", exact: true }).isVisible());
    assert.equal(await page.locator("#tab-demo, #panel-demo").count(), 0);
  }

  async function files(params = {}, partnerId) {
    const result = await page.request.post(bff + "app/partner-files", {
      headers, data: { params: { from: "2026-01-01", to: "2099-01-01", limit: "100", ...params }, partnerId },
    });
    assert.equal(result.status(), 200);
    return (await result.json()).data;
  }

  async function registeredDemoFiles(login, count) {
    const variants = ["-multi", "-mixed", "-mixed", "-mixed", "-mixed", "-mixed", "", "-mixed"];
    const remaining = new Set(Array.from({ length: count }, (_, i) =>
      `demo-${login}${i === 1 ? "-mixed-correction" : variants[i % variants.length]}-${String(i + 1).padStart(2, "0")}.csv`));
    const matching = new Map();
    for (let offset = 0; remaining.size > 0;) {
      const batch = await files({ offset: String(offset) });
      for (const row of batch) {
        if (remaining.delete(row.filename)) matching.set(row.filename, row.file_id);
      }
      if (batch.length < 100) break;
      offset += batch.length;
    }
    assert.deepEqual([...remaining], []);
    return matching;
  }

  const tag = randomUUID().replaceAll("-", "").slice(0, 12);
  const filename = `начисления-${tag}.csv`;
  const subscriber = `demo-subscriber-${tag}`;
  const firstCall = `demo-call-${tag}`;
  const csv = Buffer.from("call_id,subscriber_id,start_time,duration_sec,cost,status\n" +
    `${firstCall},${subscriber},2026-11-01T12:00:00,60,2.50,completed\n` +
    `invalid-${tag},${subscriber},2026-11-01T12:01:00,-1,1,completed\n`);
  const file = { name: filename, mimeType: "text/csv", buffer: csv };
  const csvCheck = () => page.request.post(bff + "app/calls-summary", { headers, multipart: { file } });
  stage = "каталог, проверки готовности и сводка требуют входа";
  const health = await page.request.post(bff + "app/health", { headers, data: { params: {} } });
  assert.equal(health.status(), 401);
  const listing = await page.request.get(bff + "catalog");
  assert.equal(listing.status(), 401);
  assert.equal((await csvCheck()).status(), 401);
  assert.equal((await openService("airflow")).status(), 401);
  assert.equal((await page.request.get(bff + "demo", { headers: { "X-Forwarded-Host": "example.test" } })).status(), 404);

  async function catalogue({ healthChecks, upload, forbidden = [] }) {
    const apiTab = page.getByRole("tab", { name: "API", exact: true });
    await apiTab.click();
    await page.getByRole("heading", { name: "Сводка по CSV" }).waitFor();
    assert.match(await page.locator(".operation-item").first().innerText(), /Сводка по CSV/);
    if (healthChecks.some(([, id]) => id === "health")) {
      const titles = await page.locator(".operation-item strong").allTextContents();
      assert.deepEqual(titles.slice(0, 4), ["Сводка по CSV", "Телефон с лучшей рассрочкой",
        "Суточный отчёт по использованию", "Количество таблиц по префиксам"]);
    }
    assert.equal(await page.locator('#panel-catalog input[type="file"][name="file"]').evaluate((input) => input.labels[0].textContent), "file");
    assert.equal(await page.getByText("Загрузить файл партнёра", { exact: true }).count(), Number(upload));
    for (const title of forbidden) assert.equal(await page.getByText(title, { exact: true }).count(), 0);
    const tabStyles = await page.getByRole("tab").evaluateAll((tabs) => tabs.map((tab) => {
      const { backgroundColor, borderTopWidth, borderBottomColor } = getComputedStyle(tab);
      return { backgroundColor, borderTopWidth, borderBottomColor, divider: getComputedStyle(tab, "::before").inlineSize };
    }));
    assert.ok(tabStyles.every(({ borderTopWidth }) => borderTopWidth === "0px"));
    assert.ok(tabStyles.slice(1).every(({ divider }) => divider === "1px"));
    assert.notEqual(tabStyles.at(-1).borderBottomColor, tabStyles[0].borderBottomColor);
    assert.equal(tabStyles.at(-1).backgroundColor, selectionBackground);
    for (const [title, id] of healthChecks) {
      await page.locator(".operation-item").filter({ hasText: title }).click();
      const check = page.waitForResponse((response) => response.url().endsWith("/api/bff/app/" + id));
      await page.getByRole("button", { name: "Выполнить запрос" }).click();
      const response = await check;
      assert.equal(response.status(), 200);
      await page.getByText("Сервис готов.", { exact: true }).waitFor();
      const payload = await response.json();
      if (id === "health") assert.equal(typeof payload.db_elapsed_ms, "number");
      if (id === "partner-upload-health") assert.deepEqual(payload, { data: { ready: true }, db_elapsed_ms: null });
    }
  }
  const staffChecks = [["API health", "api-health"], ["Oracle health", "health"], ["Airflow health", "airflow-health"]];

  stage = "вход с демовкладки и загрузка через браузер";
  await login("partner-111", true);
  await page.locator(".upload-panel > .notice-warning").filter({ hasText: "Для каждого партнёра размер одного файла — до" }).waitFor();
  assert.equal((await (await page.request.get(bff + "session")).json()).links, null);
  assert.equal(await page.locator("#panel-partners .context-code").innerText(), "local-demo-a");
  const calendarToday = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Minsk", dateStyle: "short" }).format(new Date());
  const uploadFrom = page.locator('#panel-partners input[data-date-field="from"]');
  await uploadFrom.fill(calendarToday);
  await uploadFrom.click();
  let datesDialog = page.getByRole("dialog", { name: "Календарь — С", exact: true });
  assert.equal(await datesDialog.getAttribute("popover"), "auto");
  const markedDay = datesDialog.locator(".calendar-day.has-data").first();
  await markedDay.waitFor();
  await expectHint(markedDay, "Выбирает дату. За этот день есть данные.");
  assert.match(await markedDay.getAttribute("aria-label"), /есть данные/);
  assert.notEqual(await markedDay.evaluate((day) => getComputedStyle(day).backgroundColor),
    await datesDialog.locator(".calendar-day:not(.has-data)").first().evaluate((day) => getComputedStyle(day).backgroundColor));
  await datesDialog.getByRole("button", { name: "Следующий месяц" }).click();
  await datesDialog.getByText("За этот месяц данных нет.", { exact: true }).waitFor();
  assert.equal(await datesDialog.locator(".calendar-day.has-data").count(), 0);
  assert.ok(await datesDialog.locator(".calendar-day").first().isEnabled());
  await page.keyboard.press("Escape");
  await datesDialog.waitFor({ state: "hidden" });
  await page.reload();
  await page.locator("header").getByText("local-demo-a", { exact: true }).waitFor();
  assert.equal(await page.locator("#tab-demo, #panel-demo").count(), 0);
  await catalogue({ healthChecks: [["Готовность приёма файлов", "partner-upload-health"]], upload: true,
    forbidden: [...staffChecks.map(([title]) => title), "Телефон с лучшей рассрочкой", "Суточный отчёт по использованию",
      "Количество таблиц по префиксам"] });
  stage = "выделение ошибок CSV в ответе API";
  await page.locator(".operation-list").getByText("Сводка по CSV", { exact: true }).click();
  await page.locator('#panel-catalog input[type="file"][name="file"]').setInputFiles(file);
  await page.getByRole("button", { name: "Выполнить запрос" }).click();
  const csvBody = page.getByLabel("Тело ответа");
  await csvBody.waitFor();
  assert.equal(JSON.parse(await csvBody.textContent()).quality.rejected, 1);
  const marked = await csvBody.locator(".attention-error").allTextContents();
  assert.deepEqual(marked, ["1", '"negative_duration_sec"', "1"]);
  assert.equal(await csvBody.locator(".attention-warning").count(), 0);
  const cleanCsv = Buffer.from(csv.toString().split("\n").slice(0, 2).join("\n") + "\n");
  await page.locator('#panel-catalog input[type="file"][name="file"]').setInputFiles({ ...file, buffer: cleanCsv });
  await page.getByRole("button", { name: "Выполнить запрос" }).click();
  await page.waitForFunction(() => {
    const body = document.querySelector('[aria-label="Тело ответа"]');
    return body && JSON.parse(body.textContent).quality.rejected === 0;
  });
  assert.equal(await csvBody.locator(".attention-value").count(), 0);
  await page.locator(".operation-list").getByText("Загрузки партнёра", { exact: true }).click();
  const from = page.locator('#panel-catalog input[data-date-field="from"]');
  await page.locator('#panel-catalog input[data-date-field="to"]').fill(await from.inputValue());
  await page.getByRole("button", { name: "Выполнить запрос" }).click();
  const rejectedRequest = page.getByRole("alert").filter({ hasText: "HTTP 422" });
  assert.equal(await rejectedRequest.locator(".attention-error").innerText(), "HTTP 422");
  const demoFilesA = await registeredDemoFiles("partner-111", 15);
  assert.equal((await csvCheck()).status(), 200);
  await page.getByRole("tab", { name: "Партнёры", exact: true }).click();
  await page.getByRole("heading", { name: "Партнёры", level: 1, exact: true }).waitFor();
  stage = "пакетная загрузка и обновление первой страницы при более чем 20 файлах за период";
  const dayAfter = (day, days) => new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);
  const startDay = dayAfter(calendarToday, -1);
  const endDay = dayAfter(calendarToday, 1);
  const testPeriod = { from: startDay, to: dayAfter(endDay, 1) };
  const preExisting = await files(testPeriod);
  for (let i = preExisting.length; i < 21; i++) {
    const seed = await page.request.post(bff + "app/partner-upload", {
      headers: { ...headers, "Content-Type": "application/octet-stream", "X-Filename-UTF8": `older-${tag}-${i}.csv` },
      data: Buffer.from(`older sample ${tag}-${i}`),
    });
    assert.equal(seed.status(), 201);
  }
  assert.ok((await files(testPeriod)).length > 20);
  const partnerPanel = page.locator("#panel-partners");
  const partnerList = partnerPanel.getByRole("table", { name: "Загрузки партнёра" });
  const partnerFrom = partnerPanel.getByLabel("С", { exact: true });
  const partnerTo = partnerPanel.getByLabel("По", { exact: true });
  await partnerFrom.fill(startDay);
  await partnerTo.fill(endDay);
  await partnerPanel.getByRole("button", { name: "Применить", exact: true }).click();
  await partnerList.getByRole("columnheader", { name: "Файл", exact: true }).waitFor();
  const listHeadings = await partnerList.getByRole("columnheader").allTextContents();
  const shareIndex = listHeadings.indexOf("ID последней обработки") + 1;
  assert.equal(listHeadings[shareIndex], "Прочитано/Принято");
  await checkCompactFileTable(page, partnerPanel.getByRole("region", { name: "Загрузки партнёра", exact: true }));
  const fileHeader = partnerList.getByRole("columnheader", { name: "Файл", exact: true });
  const receiptDateHeader = partnerList.getByRole("columnheader", { name: "Получен", exact: true });
  await expectHint(receiptDateHeader.locator(".table-heading"), "Дата и время приёма файла сервером.");
  const listedNames = async () => (await partnerList.locator("tbody .file-link").allTextContents())
    .map((name) => name.replace(/›\s*$/, "").trim());
  const initialNames = await listedNames();
  const nameCollator = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });
  const fileSort = fileHeader.getByRole("button");
  assert.equal(await fileSort.getAttribute("aria-label"), "Сортировать «Файл» по убыванию");
  await fileSort.click();
  assert.equal(await fileHeader.getAttribute("aria-sort"), "descending");
  assert.deepEqual(await listedNames(), initialNames.toSorted((a, b) => nameCollator.compare(b, a)));
  await fileSort.press("Enter");
  assert.equal(await fileHeader.getAttribute("aria-sort"), "ascending");
  assert.deepEqual(await listedNames(), initialNames.toSorted(nameCollator.compare));
  await fileSort.click();
  assert.equal(await fileHeader.getAttribute("aria-sort"), null);
  assert.deepEqual(await listedNames(), initialNames);
  const listShare = (name) => partnerList.getByRole("row")
    .filter({ has: partnerObserver.getByRole("button", { name, exact: true }) }).getByRole("cell").nth(shareIndex);
  const firstListedFile = partnerList.locator("tbody tr").first().getByRole("button");
  const [olderFile] = await files({ ...testPeriod, offset: "20", limit: "1", order: "newest" });
  await partnerPanel.getByRole("button", { name: "Далее", exact: true }).click();
  await firstListedFile.filter({ hasText: olderFile.filename }).waitFor();

  stage = "CSV списка выгружает обе страницы, окно E-mail сообщает об отсутствующих настройках";
  const listExport = partnerPanel.getByRole("button", { name: "Выгрузить список", exact: true });
  const exportCsv = partnerPanel.getByRole("button", { name: "CSV", exact: true });
  assert.equal(await exportCsv.isVisible(), false);
  await listExport.focus();
  await page.keyboard.press("Enter");
  await exportCsv.waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await exportCsv.waitFor({ state: "hidden" });
  await listExport.click();
  assert.equal(await exportCsv.locator('svg[aria-hidden="true"]').count(), 1);
  const exportCalls = [];
  const trackExport = (request) => {
    if (new URL(request.url()).pathname === bff + "report-export") exportCalls.push(request);
  };
  page.on("request", trackExport);
  await installSavePicker(page, true);
  await exportCsv.click();
  await page.waitForFunction(() => window.a1SaveTest.opened);
  await exportCsv.waitFor({ state: "hidden" });
  assert.equal(exportCalls.length, 0);
  await page.evaluate(() => { window.showSaveFilePicker = undefined; });
  await listExport.click();
  await exportCsv.click();
  const fallback = page.getByRole("dialog", { name: "Выбор места сохранения" });
  await fallback.getByRole("button", { name: "Скачать", exact: true }).waitFor();
  assert.equal(exportCalls.length, 0);
  await fallback.getByRole("button", { name: "Отмена", exact: true }).click();
  page.off("request", trackExport);

  await installSavePicker(page);
  await listExport.click();
  await exportCsv.click();
  await page.waitForFunction(() => window.a1SaveTest.saved);
  const { contents: exportedFiles, suggestedName: csvName } = await page.evaluate(() => window.a1SaveTest);
  assert.equal(csvName, `partner-files-${startDay}-${endDay}.csv`);
  assert.match(exportedFiles, /Партнёр.+ID файла/);
  assert.match(exportedFiles, /"ID последней обработки","Прочитано\/Принято"/);
  assert.ok(exportedFiles.includes(olderFile.file_id));
  for (const { file_id } of preExisting) assert.ok(exportedFiles.includes(file_id));
  await listExport.click();
  await partnerPanel.getByRole("button", { name: "E-MAIL", exact: true }).click();
  const emailDialog = page.getByRole("dialog", { name: "Отправка отчёта по E-mail" });
  await emailDialog.getByText("Отправка невозможна. SMTP-сервер и e-mail партнёра не заданы в конфигурации.").waitFor();
  await emailDialog.getByRole("button", { name: "Закрыть", exact: true }).click();
  stage = "пакетная загрузка и статусы файлов";

  const blockedName = `rejected-${tag}.csv`;
  const invalidName = `unknown-format-${tag}.txt`;
  const uploadsPath = (url) => url.pathname === bff + "app/partner-upload";
  const uploadName = (request) => decodeURIComponent(request.headers()["x-filename-utf8"] ?? "");
  const receivedUpload = (name) => page.waitForResponse((response) =>
    uploadsPath(new URL(response.url())) && uploadName(response.request()) === name);
  const sentNames = [];
  const { promise: uploadGate, resolve: releaseUpload } = Promise.withResolvers();
  const { promise: nextUploadGate, resolve: releaseNextUpload } = Promise.withResolvers();
  let deferredId;
  let visibleInOracle = false;
  let missingLookups = 0;
  const fileStatusPath = (url) => url.pathname === bff + "app/partner-file";
  const listPath = (url) => url.pathname === bff + "app/partner-files";
  await page.route(fileStatusPath, async (route, request) => {
    if (deferredId && request.postDataJSON().params.file_id === deferredId && !visibleInOracle) {
      missingLookups++;
      await route.fulfill({ status: 404, json: { error: "File not found" } });
    } else {
      await route.continue();
    }
  });
  await page.route(listPath, async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    if (deferredId && !visibleInOracle && response.ok()) {
      payload.data = payload.data.filter(({ file_id }) => file_id !== deferredId);
    }
    await route.fulfill({ response, json: payload });
  });
  await page.route(uploadsPath, async (route, request) => {
    const name = uploadName(request);
    sentNames.push(name);
    if (name === filename) await uploadGate;
    if (name === blockedName) {
      await nextUploadGate;
      await route.fulfill({ status: 413, json: { error: "Превышен допустимый размер файла." } });
    } else if (name === invalidName) {
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      deferredId = (await response.json()).data.file_id;
      await route.fulfill({ status: 202, json: { data: { file_id: deferredId, state: "queued" }, db_elapsed_ms: null } });
    } else {
      await route.continue();
    }
  });
  await page.getByLabel("Файлы для ETL", { exact: true }).setInputFiles([
    file, { ...file, name: blockedName },
    { name: invalidName, mimeType: "text/plain", buffer: Buffer.from(`invalid CSV format ${tag}`) },
  ]);
  const uploadResults = page.getByRole("table", { name: "Результаты загрузки" });
  const partnerObserver = page;
  const uploadRow = (name) => uploadResults.getByRole("row").filter({ has: partnerObserver.getByText(name, { exact: true }) });
  const receipts = Promise.all([receivedUpload(filename), receivedUpload(invalidName)]);
  void receipts.catch(() => undefined);
  try {
    await page.getByRole("button", { name: "Загрузить файлы", exact: true }).click();
    await uploadRow(invalidName).getByText("В очереди на отправку", { exact: true }).waitFor();
    assert.equal(await uploadRow(invalidName).getByRole("progressbar").getAttribute("value"), "0");
    await page.evaluate(() => window.scrollTo(0, Math.floor((document.documentElement.scrollHeight - innerHeight) / 2)));
    const listScroll = await scrollAfterPaint(page);
    assert.ok(listScroll > 0);
    const orderedRefresh = page.waitForRequest((request) => listPath(new URL(request.url())) &&
      request.postDataJSON().params.order === "newest", { timeout: 12000 });
    releaseUpload();
    await orderedRefresh;
    await firstListedFile.filter({ hasText: filename }).waitFor();
    assert.equal(await scrollAfterPaint(page), listScroll);
    assert.equal(await partnerFrom.inputValue(), russianDate(startDay));
    assert.equal(await partnerTo.inputValue(), russianDate(endDay));
    await page.getByRole("tab", { name: "API", exact: true }).click();
  } finally {
    releaseUpload();
    releaseNextUpload();
  }
  const [intakeResponse, invalidResponse] = await receipts;
  assert.ok([201, 202].includes(intakeResponse.status()));
  assert.ok([201, 202].includes(invalidResponse.status()));
  assert.deepEqual(sentNames, [filename, blockedName, invalidName]);
  await page.unroute(uploadsPath);
  await page.getByRole("tab", { name: "Партнёры", exact: true }).click();
  stage = "ожидание и повторная проверка отложенной регистрации";
  await uploadRow(invalidName).getByText("Ожидает регистрации", { exact: true }).waitFor();
  await partnerList.getByRole("button", { name: filename, exact: true }).waitFor();
  assert.equal(await partnerList.getByRole("button", { name: invalidName, exact: true }).count(), 0);
  for (let retry = 0; retry < 40 && missingLookups < 2; retry++) await setTimeout(250);
  assert.ok(missingLookups >= 2, "Карточка ещё не зарегистрированного файла должна запрашиваться повторно");
  visibleInOracle = true;
  await firstListedFile.filter({ hasText: invalidName }).waitFor();
  await uploadRow(invalidName).getByText("Ожидает обработки", { exact: true }).waitFor();
  assert.equal(await listShare(invalidName).innerText(), "—");
  assert.equal(await listShare(invalidName).locator(".attention-error").count(), 0);
  await page.unroute(fileStatusPath);
  await page.unroute(listPath);
  assert.match(await uploadRow(blockedName).getByRole("alert").innerText(), /413/);
  assert.equal(await uploadRow(blockedName).getByRole("button", { name: "Отчет по файлу" }).count(), 0);
  const receipt = (await intakeResponse.json()).data;
  assert.match(receipt.file_id, /^[a-f0-9]{32}$/);
  const invalidReceipt = (await invalidResponse.json()).data;
  const uploadedReport = page.getByRole("region", { name: "Отчёт по файлу" });
  for (const [name, id] of [[filename, receipt.file_id], [invalidName, invalidReceipt.file_id]]) {
    const row = uploadRow(name);
    await row.getByText("Файл принят", { exact: true }).waitFor();
    assert.equal(await row.getByRole("progressbar").getAttribute("value"), "100");
    await row.getByRole("button", { name: "Отчет по файлу", exact: true }).click();
    await uploadedReport.getByText(id, { exact: true }).waitFor();
    await uploadedReport.getByRole("button", { name: "Закрыть", exact: true }).click();
  }
  const detail = (partnerId) => page.request.post(bff + "app/partner-file", {
    headers, data: { params: { file_id: receipt.file_id }, partnerId },
  });

  stage = "обрыв потоковой загрузки";
  const partialName = "broken-" + tag + ".csv";
  const fragment = Buffer.from("call_id,subscriber_id,start_time,duration_sec,cost,status\n" +
    `broken-${tag},${subscriber},2026-11-01T12:10:00,30,1.00,completed\n`);
  const cookie = (await page.context().cookies(origin + "/api/bff")).find(({ name }) => name === "a1_session");
  assert.ok(cookie);
  privateValues.push(cookie.value);
  const connection = createConnection({ host: web.hostname, port: Number(web.port || 80) });
  connection.on("error", () => undefined);
  await once(connection, "connect");
  const uploadHeaders = [
    "POST /api/bff/app/partner-upload HTTP/1.1",
    "Host: " + web.host, "Origin: " + origin,
    "Cookie: " + cookie.name + "=" + cookie.value,
    "Content-Type: application/octet-stream", "X-Filename-UTF8: " + partialName,
    "Content-Length: " + (fragment.length + 128), "Connection: close", "", "",
  ].join("\r\n");
  connection.write(Buffer.concat([Buffer.from(uploadHeaders), fragment]));
  await setTimeout(3500);
  connection.destroy();
  let partial;
  for (let attempt = 0; attempt < 20 && !partial; attempt++) {
    const listed = await page.request.post(bff + "app/partner-files", {
      headers, data: { params: { from: "2026-01-01", to: "2099-01-01", order: "newest", limit: "100" } },
    });
    assert.equal(listed.status(), 200);
    partial = (await listed.json()).data.find(({ filename }) => filename === partialName);
    if (!partial) await setTimeout(500);
  }
  assert.ok(partial && (partial.upload_complete === false || Number(partial.upload_complete) === 0));
  assert.equal(partial.byte_count, fragment.length);

  stage = "проверка чужого файла и операторских прав";
  page = await browser.newPage(browserOptions);
  await page.goto("/");
  await page.getByRole("tab", { name: demoTab, selected: true }).waitFor();
  datesDialog = page.getByRole("dialog", { name: "Календарь — С", exact: true });
  await login("partner-333");
  assert.equal((await detail()).status(), 404);
  assert.equal((await detail("local-demo")).status(), 403);
  assert.ok(!(await files(testPeriod)).some((row) => [filename, invalidName].includes(row.filename)));
  const demoFilesB = await registeredDemoFiles("partner-333", 10);
  const forbidden = await page.request.post(bff + "airflow/runs", { headers, data: { confirmationId: randomUUID() } });
  assert.equal(forbidden.status(), 403);
  assert.equal((await page.request.get(bff + "airflow/run-days?from=2026-11-01&to=2026-12-01")).status(), 403);
  assert.equal((await page.request.get(bff + "airflow/schedule")).status(), 403);
  assert.equal((await openService("dag")).status(), 403);
  assert.equal((await page.request.patch(bff + "airflow/schedule", { headers, data: { time: "12:00" } })).status(), 403);
  const uploadTo = (partner) => page.request.post(bff + "app/partner-upload", {
    headers: { ...headers, "Content-Type": "application/octet-stream", "X-Filename-UTF8": "test.csv",
      ...(partner && { "X-A1-Upload-Partner": partner }) },
    data: csv,
  });
  assert.equal((await uploadTo("local-demo")).status(), 403);

  stage = "загрузка администратором от имени выбранного партнёра";
  await login("administrator-a1", true);
  assert.deepEqual(await page.getByRole("tab").evaluateAll((tabs) => tabs.map((tab) => tab.id)),
    ["tab-partners", "tab-etl", "tab-catalog"]);
  const adminSession = await (await page.request.get(bff + "session")).json();
  const adminLinks = page.getByRole("group", { name: "Ссылки на сервисы" });
  const airflowDagApi = new URL("/api/v2/dags/partner_charges", adminSession.links.airflow).href;
  const outboundWarning = "В демонстрационных целях пароль для Airflow, DAG, Swagger и Redoc отключены в конфигурации.";
  const outboundEmphasis = "Для рабочей версии - обязательно включить вход по логину и паролю учетной записи";
  const outboundAdvice = "Для ещё большей безопасности, отключить переходы и режим просмотра Swagger и Redoc в конфигурации.";
  assert.equal((await page.request.get(airflowDagApi)).status(), 401);
  assert.equal((await openService("airflow", "https://other.invalid")).status(), 403);
  assert.equal((await openService("https://other.invalid")).status(), 400);
  const confirmation = page.getByRole("dialog", { name: "Демонстрационный доступ" });
  await adminLinks.getByRole("button", { name: "Перейти в Airflow", exact: true }).click();
  await confirmation.getByRole("button", { name: "Отмена" }).click();
  assert.equal(page.context().pages().length, 1);
  assert.equal((await page.request.get(airflowDagApi)).status(), 401);
  for (const [name, address, path, title] of [
    ["Перейти в Airflow", adminSession.links.airflow, "/"],
    ["Перейти в DAG", adminSession.links.dag, "/dags/partner_charges"],
    ["Перейти в Swagger", adminSession.links.apiDocs.swagger, "/docs", "Swagger UI"],
    ["Перейти в ReDoc", adminSession.links.apiDocs.redoc, "/redoc", "ReDoc"],
  ]) {
    await adminLinks.getByRole("button", { name, exact: true }).click();
    const warning = confirmation.locator(".notice-warning");
    assert.equal((await warning.innerText()).replace(/\s+/g, " ").trim(),
      [outboundWarning, outboundEmphasis + ".", outboundAdvice].join(" "));
    assert.equal((await warning.locator("strong").innerText()).replace(/\s+/g, " ").trim(), outboundEmphasis);
    assert.equal(new URL(address).pathname, path);
    assert.equal(page.context().pages().length, 1);
    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      confirmation.getByRole("button", { name: "Продолжить", exact: true }).click(),
    ]);
    await popup.waitForURL(address, { waitUntil: "domcontentloaded" });
    if (title) {
      const docs = await page.request.get(address);
      assert.equal(docs.status(), 200);
      assert.ok((await docs.text()).includes(title));
    } else {
      const heading = path === "/" ? "Welcome" : "partner_charges";
      await popup.getByRole("heading", { name: heading, exact: true }).first().waitFor();
      assert.equal(await popup.locator('input[type="password"]').count(), 0);
      assert.equal((await page.request.get(airflowDagApi)).status(), 200);
      const cookie = (await page.context().cookies(address)).find(({ name }) => name === "_token");
      assert.equal(cookie?.httpOnly, true);
    }
    await popup.close();
  }
  const airflowUiAccount = demoCredentials.airflow[0];
  const airflowUiToken = await page.request.post(new URL("/auth/token", adminSession.links.airflow).href, {
    data: { username: airflowUiAccount.login, password: airflowUiAccount.password },
  });
  assert.equal(airflowUiToken.status(), 201);
  await airflowUiToken.dispose();
  await catalogue({ healthChecks: staffChecks, upload: true, forbidden: ["Готовность приёма файлов"] });
  await page.locator(".operation-list").getByText("Загрузки партнёра", { exact: true }).click();
  const catalogPicker = page.locator('select[name="partnerId"]');
  const firstCatalogPartner = catalogPicker.locator('option[value="local-demo"]');
  assert.equal(await firstCatalogPartner.textContent(), "local-demo-a");
  assert.equal(await catalogPicker.locator("xpath=..").locator("code").innerText(), "partnerId");
  assert.equal(await page.locator('label:has(input[name="offset"]) code').innerText(), "offset");
  await catalogPicker.selectOption({ label: "local-demo-a" });
  assert.equal(await catalogPicker.inputValue(), "local-demo");
  const apiFrom = page.locator('#panel-catalog input[data-date-field="from"]');
  await apiFrom.fill(calendarToday);
  await apiFrom.click();
  const apiDates = page.getByRole("dialog", { name: "Календарь — from", exact: true });
  await apiDates.locator(".calendar-day.has-data").first().waitFor();
  await page.keyboard.press("Escape");
  await apiDates.waitFor({ state: "hidden" });
  await page.locator(".operation-list").getByText("Загрузить файл партнёра", { exact: true }).click();
  assert.equal(await page.locator('label:has(select[name="X-A1-Upload-Partner"]) code').innerText(), "X-A1-Upload-Partner");
  assert.equal(await page.locator('#panel-catalog input[type="file"][name="body"]')
    .evaluate((input) => input.labels[0].textContent), "body");
  assert.equal((await uploadTo()).status(), 422);
  assert.equal((await uploadTo("unknown-partner")).status(), 422);
  await page.getByRole("tab", { name: "Партнёры", exact: true }).click();
  const adminUpload = page.getByRole("button", { name: "Загрузить файлы", exact: true });
  assert.ok(await adminUpload.isEnabled());
  const missingFields = page.getByRole("dialog", { name: "Заполните обязательные поля", exact: true });
  async function expectMissingUploadFields(fields) {
    await adminUpload.click();
    await missingFields.waitFor();
    assert.deepEqual(await missingFields.getByRole("listitem").allTextContents(), fields);
    await missingFields.getByRole("button", { name: "Закрыть", exact: true }).click();
  }
  await expectMissingUploadFields(["Партнёр для загрузки", "Файлы для ETL"]);
  const uploadPicker = page.getByLabel("Партнёр для загрузки");
  assert.equal(await uploadPicker.locator('option[value="local-demo"]').textContent(), "local-demo-a");
  const uploadFields = page.locator(".upload-form");
  const uploadViewport = page.viewportSize();
  for (const width of [uploadViewport.width, 430, 320]) {
    await page.setViewportSize({ width, height: uploadViewport.height });
    const [partnerInput, filesInput] = await Promise.all([
      uploadPicker.boundingBox(), uploadFields.locator(".file-picker-control").boundingBox(),
    ]);
    assert.ok(Math.abs(partnerInput.width - filesInput.width) < 1);
    if (width === 320) assert.ok(filesInput.y >= partnerInput.y + partnerInput.height);
  }
  await page.setViewportSize(uploadViewport);
  await uploadPicker.selectOption({ label: "local-demo-b" });
  await expectMissingUploadFields(["Файлы для ETL"]);
  await uploadPicker.selectOption("");
  const adminFilename = `admin-demo-${tag}.csv`;
  const adminFile = page.getByLabel("Файлы для ETL", { exact: true });
  await adminFile.setInputFiles({ ...file, name: adminFilename,
    buffer: Buffer.from(csv.toString().replaceAll(tag, "admin-" + tag)) });
  await expectMissingUploadFields(["Партнёр для загрузки"]);
  await uploadPicker.selectOption({ label: "local-demo-b" });
  assert.deepEqual(await adminFile.evaluate((input) => [...input.files].map(({ name }) => name)), [adminFilename]);
  const acceptedByAdmin = page.waitForResponse((response) =>
    response.request().method() === "POST" && response.url().endsWith("/api/bff/app/partner-upload"));
  await adminUpload.click();
  assert.ok([201, 202].includes((await acceptedByAdmin).status()));
  await page.getByText(adminFilename, { exact: true }).first().waitFor();
  assert.ok((await files({ order: "newest", limit: "1" }, "local-demo-b")).some((row) => row.filename === adminFilename));
  assert.ok(!(await files({}, "local-demo")).some((row) => row.filename === adminFilename));
  assert.equal(await page.getByText(/partner_(upload|read)_token/).count(), 0);

  await login("specialist-a1", true);
  assert.equal((await openService("airflow")).status(), 403);
  assert.equal((await page.request.get(airflowDagApi)).status(), 401);
  assert.equal(await adminLinks.count(), 0);
  assert.equal((await uploadTo("local-demo")).status(), 403);
  const partners = await page.request.get(bff + "partners");
  assert.deepEqual(new Set((await partners.json()).partners), new Set(["local-demo", "local-demo-b"]));
  const owned = await detail("local-demo");
  assert.equal(owned.status(), 200);
  const ownedFile = (await owned.json()).data;
  assert.equal(ownedFile.filename, filename);
  assert.equal(ownedFile.checksum, createHash("sha256").update(csv).digest("hex"));
  assert.equal((await detail("local-demo-b")).status(), 404);
  assert.equal((await (await page.request.get(bff + "session")).json()).links, null);

  stage = "последний отчёт партнёра выбран по умолчанию";
  const tabIds = await page.getByRole("navigation", { name: "Основная навигация" }).getByRole("tab")
    .evaluateAll((tabs) => tabs.map((tab) => tab.id));
  assert.deepEqual(tabIds, ["tab-etl", "tab-catalog"]);
  const sections = page.getByRole("group", { name: "Разделы ETL" });
  const reportsButton = sections.getByRole("button", { name: "Отчёты по файлам партнёров" });
  await reportsButton.waitFor();
  assert.equal(await reportsButton.getAttribute("aria-pressed"), "true");
  assert.equal(await reportsButton.locator('.icon[aria-hidden="true"]').innerText(), "▥");
  for (const field of ["from", "to"]) {
    const date = page.locator(`#panel-etl input[data-date-field="${field}"]:visible`);
    assert.ok(await date.evaluate((input) =>
      input.getBoundingClientRect().left > input.labels[0].getBoundingClientRect().right));
  }
  const partnerPicker = page.getByRole("combobox", { name: "Партнёр", exact: true });
  await partnerPicker.locator("option").nth(1).waitFor({ state: "attached" });
  assert.deepEqual(await partnerPicker.locator("option").allTextContents(), ["local-demo-a", "local-demo-b"]);
  const reportChoices = page.getByRole("group", { name: "Вид отчёта", exact: true });
  const [partnerField, fromField, toField, choicesBox] = await Promise.all([
    partnerPicker, page.locator('#panel-etl input[data-date-field="from"]:visible'),
    page.locator('#panel-etl input[data-date-field="to"]:visible'), reportChoices,
  ].map((element) => element.boundingBox()));
  assert.ok(partnerField.x + partnerField.width < fromField.x && fromField.x + fromField.width < toField.x);
  const filterBottom = partnerField.y + partnerField.height;
  assert.ok([fromField, toField].every((field) => Math.abs(field.y + field.height - filterBottom) < 1));
  assert.ok(Math.abs(choicesBox.x - partnerField.x) < 1 && choicesBox.y > filterBottom);
  const periodHint = page.getByText("Europe/Minsk · Обе даты входят в период.", { exact: true });
  const reportFrom = page.locator('#panel-etl input[data-date-field="from"]:visible');
  const dateFieldBox = () => reportFrom.boundingBox();
  const desktopHint = await periodHint.boundingBox();
  assert.ok(Math.abs(desktopHint.x - (await dateFieldBox()).x) < 1 && desktopHint.y > filterBottom);
  assert.ok(desktopHint.y - filterBottom <= 5);
  assert.ok(choicesBox.y - (desktopHint.y + desktopHint.height) <= 12);
  assert.equal(await periodHint.evaluate((element) => getComputedStyle(element).fontSize), "12px");
  const reportButtons = reportChoices.getByRole("button");
  assert.deepEqual(await reportButtons.allTextContents(), [
    "Файлы", "Попытки и качество", "Успешные записи", "Витрина начислений", "История корректировок",
  ]);
  assert.ok((await reportChoices.locator("legend").boundingBox()).y < (await reportButtons.first().boundingBox()).y);
  const selectedReport = reportChoices.getByRole("button", { pressed: true });
  assert.equal(await selectedReport.innerText(), "Файлы");
  await selectedReport.hover();
  assert.equal(await selectedReport.evaluate((button) => getComputedStyle(button).backgroundColor), selectionBackground);
  assert.ok(await reportButtons.evaluateAll((buttons) => {
    const positions = buttons.map((button) => button.getBoundingClientRect());
    return positions.every(({ left, top }, index) => index === 0 ||
      (left > positions[index - 1].left && Math.abs(top - positions[0].top) < 1));
  }));
  const desktopViewport = page.viewportSize();
  await page.setViewportSize({ width: 430, height: desktopViewport.height });
  const narrowHint = await periodHint.boundingBox();
  const narrowDates = await dateFieldBox();
  assert.ok(Math.abs(narrowHint.x - narrowDates.x) < 1 && narrowHint.y > narrowDates.y + narrowDates.height);
  assert.ok(narrowHint.y - (narrowDates.y + narrowDates.height) <= 5);
  await page.setViewportSize(desktopViewport);
  await reportChoices.getByRole("button", { name: "История корректировок", exact: true }).click();
  const historyHint = page.getByText("Europe/Minsk · По дате изменения. Обе даты входят в период.", { exact: true });
  await historyHint.waitFor();
  const [historyDates, historyNote, historyChoices] = await Promise.all([dateFieldBox(), historyHint.boundingBox(), reportChoices.boundingBox()]);
  assert.ok(historyNote.y - (historyDates.y + historyDates.height) <= 5);
  assert.ok(historyChoices.y - (historyNote.y + historyNote.height) <= 12);
  assert.equal(await historyHint.evaluate((element) => getComputedStyle(element).fontSize), "12px");
  await reportChoices.getByRole("button", { name: "Файлы", exact: true }).click();
  const latest = (await files({ order: "newest", limit: "1" }, "local-demo"))[0];
  const firstFile = page.getByRole("table", { name: "Файлы" }).locator('tbody tr[data-selected="true"]');
  const report = page.getByRole("region", { name: "Отчёт по файлу" });
  const latestFile = firstFile.getByRole("button", { name: latest.filename, exact: true, pressed: true });
  await latestFile.waitFor();
  assert.equal(await firstFile.evaluate((row) => getComputedStyle(row).backgroundColor), selectionBackground);
  await report.getByText(latest.file_id, { exact: true }).waitFor();
  const latestHeading = report.getByRole("heading", { name: latest.filename, exact: true });
  assert.equal(await latestHeading.evaluate((heading) => document.activeElement === heading), false);
  stage = "обновление списка файлов сохраняет позицию прокрутки и открытый отчёт";
  const refreshFiles = page.locator("#panel-etl").getByRole("button", { name: "Обновить список", exact: true });
  await verifyFileListRefresh(page, refreshFiles, [latestFile, latestHeading]);
  stage = "PDF выбранного отчёта скачивается из карточки файла";
  await installSavePicker(page);
  assert.equal(await report.getByRole("button", { name: "Обновить статус" }).locator('.icon[aria-hidden="true"]').innerText(), "↻");
  await report.getByRole("button", { name: "Выгрузить отчет", exact: true }).click();
  await report.getByRole("button", { name: "PDF", exact: true }).click();
  await page.waitForFunction(() => window.a1SaveTest.saved);
  const { contents: pdfContents, suggestedName: pdfName } = await page.evaluate(() => window.a1SaveTest);
  assert.ok(pdfName.startsWith("partner-file-" + latest.file_id));
  assert.ok(pdfContents.startsWith("%PDF-"));
  stage = "навигация по отчётам и таблица файлов";
  for (let click = 0; click < 2; click++) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await latestFile.click();
    await waitForDetailHeading(page, latestHeading);
  }
  const brokenFile = page.getByRole("table", { name: "Файлы", exact: true })
    .getByRole("button", { name: partialName, exact: true });
  await brokenFile.click();
  await report.getByText("Загрузка прервалась.", { exact: true }).waitFor();
  await page.evaluate(() => window.scrollTo(0, 0));
  const oracleTiming = page.locator("#panel-etl .timing").filter({ hasText: /^Oracle DB - \d+(?:\.\d+)? мс$/ }).first();
  assert.match(await oracleTiming.locator("strong").innerText(), /^\d+(?:\.\d+)?$/);
  const fileViewport = page.getByRole("region", { name: "Файлы", exact: true });
  await fileViewport.getByRole("columnheader", { name: "ID последней обработки", exact: true }).waitFor();
  assert.equal((await fileViewport.getByRole("columnheader").allTextContents())[shareIndex], "Прочитано/Принято");
  const fileWindow = await fileViewport.evaluate((element) => {
    const rows = element.querySelectorAll("tbody tr");
    const bottom = element.getBoundingClientRect().top + element.clientTop + element.clientHeight;
    return { total: rows.length, visible: [...rows].filter((row) => row.getBoundingClientRect().top < bottom).length,
      scrolls: element.scrollHeight > element.clientHeight };
  });
  assert.ok(fileWindow.total > 5 && fileWindow.scrolls);
  assert.equal(fileWindow.visible, 5);
  const scrollResult = await fileViewport.evaluate((element) => {
    const heading = element.querySelector("th");
    const before = heading.getBoundingClientRect().top;
    element.scrollTop = element.scrollHeight;
    const result = { moved: element.scrollTop > 0, sameHeader: Math.abs(heading.getBoundingClientRect().top - before) < 2 };
    element.scrollTop = 0;
    return result;
  });
  assert.deepEqual(scrollResult, { moved: true, sameHeader: true });
  await checkCompactFileTable(page, fileViewport);
  await reportChoices.getByRole("button", { name: "Попытки и качество", exact: true }).click();
  await page.getByRole("table", { name: "Попытки и качество" })
    .getByRole("columnheader", { name: "ID обработки", exact: true }).waitFor();
  const airflowsButton = sections.getByRole("button", { name: "Отчеты по запускам AIRFLOW", exact: true });
  const airflowIcon = airflowsButton.locator("img[alt='']");
  assert.ok(await airflowIcon.evaluate(async (image) => {
    await image.decode();
    return image.naturalWidth > 0;
  }));
  await airflowsButton.click();
  await fileViewport.waitFor({ state: "hidden" });

  const airflowPanel = page.getByRole("region", { name: "Запуски Airflow", exact: true });

  stage = "настройка расписания Airflow";
  const schedulePath = bff + "airflow/schedule";
  const selectedTime = (await (await page.request.get(schedulePath)).json()).time;
  assert.match(selectedTime, /^\d{2}:\d{2}$/);
  assert.equal((await page.request.patch(schedulePath, { headers, data: { time: "25:00" } })).status(), 400);
  const scheduleTitle = "Назначить время обработки Airflow";
  const scheduleButton = airflowPanel.getByRole("button", { name: scheduleTitle, exact: true });
  assert.equal(await scheduleButton.locator(".icon[aria-hidden='true']").innerText(), "◷");
  await scheduleButton.click();
  const scheduleDialog = page.getByRole("dialog", { name: scheduleTitle });
  const time = scheduleDialog.locator('input[type="time"]:enabled');
  await time.waitFor();
  assert.equal(await time.inputValue(), selectedTime);
  const savedTime = page.waitForResponse((response) =>
    response.request().method() === "PATCH" && response.url().endsWith(schedulePath));
  await scheduleDialog.getByRole("button", { name: "Сохранить", exact: true }).click();
  assert.equal((await savedTime).status(), 200);
  assert.equal((await (await page.request.get(schedulePath)).json()).time, selectedTime);

  stage = "подтверждение, запуск и состояние очереди";
  await airflowPanel.getByRole("button", { name: "Запустить обработку файлов сейчас" }).click();
  const started = page.waitForResponse((response) =>
    response.request().method() === "POST" && response.url().endsWith("/api/bff/airflow/runs"));
  await page.getByRole("button", { name: "Подтвердить запуск" }).click();
  const trigger = await started;
  assert.equal(trigger.status(), 201);
  const runId = (await trigger.json()).id;
  assert.match(runId, /^manual__bff_[a-f0-9]{32}$/);
  const retry = await page.request.post(bff + "airflow/runs", { headers, data: trigger.request().postDataJSON() });
  assert.equal(retry.status(), 201);
  assert.equal((await retry.json()).id, runId);
  const runPath = bff + "airflow/runs/" + encodeURIComponent(runId);
  let state;
  for (let tryNumber = 0; tryNumber < 90; tryNumber++) {
    const response = await page.request.get(runPath);
    assert.equal(response.status(), 200);
    state = (await response.json()).state;
    assert.notEqual(state, "failed");
    if (state === "success") break;
    await setTimeout(2000);
  }
  assert.equal(state, "success");
  assert.equal((await page.request.get(runPath + "/tasks")).status(), 200);
  const invalidUploadedReport = await page.request.post(bff + "app/partner-file-report", {
    headers, data: { params: { file_id: invalidReceipt.file_id }, partnerId: "local-demo" },
  });
  assert.equal(invalidUploadedReport.status(), 200);
  assert.equal((await invalidUploadedReport.json()).data.file_error, "invalid_header");
  stage = "ETL обновляет обе строки в форме и списке без перезагрузки партнёрской страницы";
  await uploadRow(filename).getByText("Обработан", { exact: true }).waitFor();
  await uploadRow(filename).getByText("Ошибки записей", { exact: true }).waitFor();
  await uploadRow(invalidName).getByText("Ошибка файла", { exact: true }).waitFor();
  await partnerList.getByRole("row").filter({ hasText: filename }).getByText("Обработан", { exact: true }).waitFor();
  await partnerList.getByRole("row").filter({ hasText: invalidName }).getByText("Ошибка файла", { exact: true }).waitFor();
  assert.equal((await listShare(filename).locator(".attention-error").innerText()).replace(/\s/g, ""), "50%");
  assert.equal(await listShare(invalidName).locator(".attention-error").innerText(), "—");
  await uploadRow(invalidName).getByRole("button", { name: "Отчет по файлу", exact: true }).click();
  const emptyShare = uploadedReport.locator(".metrics > div").filter({ hasText: "Прочитано/Принято" }).locator("dd");
  await emptyShare.waitFor();
  assert.equal(await emptyShare.innerText(), "—");
  assert.equal(await emptyShare.locator("..").evaluate((card) => card.classList.contains("metric-error")), true);
  assert.equal(await partnerFrom.inputValue(), russianDate(startDay));
  assert.equal(await partnerTo.inputValue(), russianDate(endDay));
  await partnerObserver.close();

  stage = "сводки по абонентам, корректировки и ошибки в автоматически созданных CSV";
  await login("specialist-a1");
  for (const [partnerId, login, demoFiles] of [
    ["local-demo", "partner-111", demoFilesA], ["local-demo-b", "partner-333", demoFilesB],
  ]) {
    for (const [variant, count, rejection] of [
      ["multi-01", 50], ["multi-09", 150], ["mixed-correction-02", 50, "missing_duration_sec"],
      ["mixed-03", 50, "negative_cost"], ["mixed-04", 50, "duplicate_call_id"],
      ["mixed-05", 50, "conflicting_call_id"], ["mixed-06", 50, "invalid_status"],
      ["mixed-08", 50, "truncated_row"],
    ]) {
      const fileId = demoFiles.get(`demo-${login}-${variant}.csv`);
      const response = await page.request.post(bff + "app/partner-file-report", {
        headers, data: { params: { file_id: fileId, limit: "200" }, partnerId },
      });
      assert.equal(response.status(), 200);
      const { data: summary } = await response.json();
      if (rejection) {
        assert.ok(summary.rejected > 0);
        assert.ok(summary.reasons[rejection] > 0);
      } else {
        assert.equal(summary.rejected, 0);
        assert.equal(summary.accepted, count + count / 10);
      }
      assert.equal(summary.subscriber_summary.length, count);
      assert.ok(summary.subscriber_summary.some((row) => row.successful_calls === 2 && Number(row.cost) === 3.75));
      if (variant === "mixed-correction-02") {
        assert.equal(summary.added, 51);
        assert.equal(summary.corrected, 5);
        const history = await page.request.post(bff + "app/partner-file-history", {
          headers, data: { params: { file_id: fileId, kind: "corrected" }, partnerId },
        });
        assert.equal(history.status(), 200);
        const { data: changes } = await history.json();
        assert.equal(changes.length, 5);
        for (const row of changes) {
          assert.match(row.call_id, new RegExp("^demo-" + login + "-multi-01-[1-5]-1$"));
          assert.equal(Number(row.previous_values.cost), 1.25);
          assert.equal(Number(row.new_values.cost), 2.75);
          assert.equal(row.previous_values.start_time, row.new_values.start_time);
        }
      }
    }
  }
  stage = "последний запуск выбран по умолчанию, видны шаги и попытки DAG";
  const historyPath = (url) => url.pathname === bff + "airflow/runs";
  let scheduledId = "scheduled__test-" + tag;
  const manualId = "manual__test-unselected-" + tag;
  await page.route(historyPath, async (route) => {
    const response = await route.fetch();
    const history = await response.json();
    const [latest, ...older] = history.runs;
    const scheduled = { ...latest, id: scheduledId, runType: "scheduled" };
    const manual = { ...latest, id: manualId, runType: "manual" };
    await route.fulfill({ response, json: { runs: [latest, scheduled, manual, ...older], total: history.total + 2 } });
  });
  const scrollBefore = await page.evaluate(() => window.scrollY);
  await airflowsButton.click();
  const runHistory = page.getByRole("table", { name: "История запусков Airflow" });
  const selectedRun = runHistory.locator('tbody tr[data-selected="true"]');
  const runButton = selectedRun.getByRole("button", { name: runId, exact: true, pressed: true });
  await runButton.waitFor();
  const scheduledRun = runHistory.getByRole("row").filter({ hasText: scheduledId });
  const manualIcon = selectedRun.getByRole("cell", { name: "Ручной запуск", exact: true }).locator("svg");
  const scheduledIcon = scheduledRun.getByRole("cell", { name: "Запуск по расписанию", exact: true }).locator("svg");
  assert.equal(await manualIcon.locator("circle").count(), 0);
  assert.equal(await scheduledIcon.locator("circle").count(), 1);
  for (const icon of [manualIcon, scheduledIcon]) {
    const { width, height } = await icon.boundingBox();
    assert.deepEqual({ width, height }, { width: 22, height: 22 });
  }
  for (const row of [selectedRun, scheduledRun]) {
    const { height } = await row.boundingBox();
    assert.ok(height >= 40 && height <= 48);
  }
  const background = (row) => row.evaluate((element) => getComputedStyle(element).backgroundColor);
  const unselectedManual = runHistory.getByRole("row").filter({ hasText: manualId });
  assert.equal(await background(scheduledRun), "rgba(0, 0, 0, 0)");
  assert.equal(await background(unselectedManual), await background(scheduledRun));
  assert.equal(await background(selectedRun), selectionBackground);
  const runDetail = page.getByRole("region", { name: "Сведения о запуске" });
  await runDetail.getByText(runId, { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.scrollY), scrollBefore);
  assert.ok(await airflowsButton.evaluate((button) => document.activeElement === button));
  stage = "ручное обновление списка запусков Airflow";
  const refreshRuns = airflowPanel.getByRole("button", { name: "Обновить список", exact: true });
  const runsTitle = airflowPanel.getByRole("heading", { name: "Запуски Airflow", exact: true });
  assert.ok((await refreshRuns.boundingBox()).x > (await runsTitle.boundingBox()).x);
  scheduledId += "-refreshed";
  const refreshedHistory = page.waitForResponse((response) =>
    historyPath(new URL(response.url())) && response.request().method() === "GET", { timeout: 3500 });
  await refreshRuns.click();
  assert.equal((await refreshedHistory).status(), 200);
  await runHistory.getByRole("button", { name: scheduledId, exact: true }).waitFor();
  await runDetail.getByText(runId, { exact: true }).waitFor();
  await runButton.click();
  await waitForDetailHeading(page, runDetail.getByRole("heading", { name: "Сведения о запуске" }));
  await page.unroute(historyPath);
  await page.evaluate(() => window.scrollTo(0, 0));
  await reportsButton.click();
  const sectionScroll = await page.evaluate(() => window.scrollY);
  await airflowsButton.click();
  await runDetail.getByText(runId, { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.scrollY), sectionScroll);
  await page.getByRole("button", { name: "process_files", exact: true }).click();
  const tries = await page.request.get(runPath + "/tasks/process_files/tries");
  assert.equal(tries.status(), 200);
  const [attempt] = (await tries.json()).tries;
  assert.ok(attempt.tryNumber >= 1);
  const logs = await page.request.get(runPath + "/tasks/process_files/logs?tryNumber=" + attempt.tryNumber);
  assert.equal(logs.status(), 200);
  assert.ok(Array.isArray((await logs.json()).messages));
  const logPreview = (address) => address.pathname.endsWith("/logs");
  await page.route(logPreview, (route) => route.fulfill({ json: {
    messages: ["Ошибка обработки файла (ORA-00942)", "Airflow запланировал повтор шага.", "Файл обработан"],
  } }));
  await page.getByRole("button", { name: "Открыть журнал", exact: true }).first().click();
  const journal = page.getByLabel("Журнал Airflow", { exact: true });
  await journal.waitFor();
  assert.deepEqual(await journal.locator(".attention-error").allTextContents(), ["Ошибка обработки файла (ORA-00942)"]);
  assert.deepEqual(await journal.locator(".attention-warning").allTextContents(), ["Airflow запланировал повтор шага."]);
  await page.unroute(logPreview);

  stage = "период и подсветка дней с запусками Airflow";
  const start = new Date((await (await page.request.get(runPath)).json()).startDate);
  const runDay = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Minsk", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(start);
  const nextDay = new Date(Date.parse(runDay) + 86_400_000).toISOString().slice(0, 10);
  const runsFrom = airflowPanel.getByLabel("С", { exact: true });
  const runsTo = airflowPanel.getByLabel("По", { exact: true });
  await runsFrom.fill(runDay);
  await runsFrom.click();
  const runDayButton = datesDialog.locator(".calendar-day.has-data")
    .getByText(String(Number(runDay.slice(-2))), { exact: true });
  await runDayButton.click();
  await runsTo.fill(runDay);
  const filteredRuns = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return historyPath(url) && url.searchParams.get("from") === runDay && url.searchParams.get("to") === nextDay;
  });
  const applyRuns = airflowPanel.getByRole("button", { name: "Применить", exact: true });
  await applyRuns.click();
  const filtered = await filteredRuns;
  assert.equal(filtered.status(), 200);
  assert.ok((await filtered.json()).runs.some(({ id }) => id === runId));
  await runButton.waitFor();
  await runsFrom.fill("2000-01-01");
  await runsTo.fill("2000-01-01");
  await applyRuns.click();
  await airflowPanel.getByText("За выбранный период запусков нет.", { exact: true }).waitFor();
  await airflowPanel.getByRole("button", { name: "За всё время", exact: true }).click();
  await runButton.waitFor();
  assert.equal((await page.request.get(bff + "airflow/runs?from=2026-02-30&to=2026-03-02")).status(), 400);

  stage = "календарь успешных звонков учитывает введённый ID абонента";
  await sections.getByRole("button", { name: "Отчёты по файлам партнёров", exact: true }).click();
  await reportChoices.getByRole("button", { name: "Успешные записи", exact: true }).click();
  assert.equal(await reportChoices.getByRole("button", { pressed: true }).innerText(), "Успешные записи");
  await page.locator('input[name="reportFilter"]').fill(subscriber);
  const callFrom = page.locator('#panel-etl input[data-date-field="from"]:visible');
  await callFrom.fill("15-11-2026");
  await callFrom.click();
  await datesDialog.locator(".calendar-day.has-data").first().waitFor();
  assert.deepEqual(await datesDialog.locator(".calendar-day.has-data").allTextContents(), ["1"]);
  await datesDialog.locator(".calendar-day.has-data").click();
  assert.equal(await callFrom.inputValue(), "01-11-2026");
  const callTo = page.locator('#panel-etl input[data-date-field="to"]:visible');
  assert.equal(await callTo.evaluate((input) => input.labels[0].textContent), "По");
  await callTo.fill("2026-11-15");
  await callTo.click();
  await page.getByRole("dialog", { name: "Календарь — По" }).locator(".calendar-day.has-data").click();
  assert.equal(await callTo.inputValue(), "01-11-2026");
  const applyPeriod = page.getByRole("button", { name: "Применить", exact: true });
  const callsResponse = page.waitForResponse((response) =>
    response.url().endsWith("/api/bff/app/partner-calls")
    && response.request().postDataJSON().params.subscriber_id === subscriber);
  await applyPeriod.click();
  const dayReport = await callsResponse;
  assert.equal(dayReport.status(), 200);
  const { params: dayParams } = dayReport.request().postDataJSON();
  assert.equal(dayParams.from, "2026-11-01");
  assert.equal(dayParams.to, "2026-11-02");
  const successfulCall = page.getByRole("table", { name: "Успешные записи" }).getByText(firstCall, { exact: true });
  await successfulCall.locator("xpath=ancestor::tr").getByRole("button", { name: "Отчет по файлу", exact: true }).click();
  await report.getByRole("heading", { name: filename, exact: true }).waitFor();
  await callFrom.fill("2026-11-02");
  await applyPeriod.click();
  await page.getByRole("alert").getByText("Дата окончания не может быть раньше даты начала.", { exact: true }).waitFor();

  stage = "отчёт по файлу после ETL";
  await login("partner-111");
  const uploads = page.getByRole("table", { name: "Загрузки партнёра" });
  await uploads.getByRole("columnheader", { name: "ID последней обработки", exact: true }).waitFor();
  const uploadedFile = uploads.getByRole("button", { name: filename, exact: true });
  for (let nextPage = 1; !(await uploadedFile.count()); nextPage++) {
    const next = page.getByRole("button", { name: "Далее", exact: true });
    assert.ok(await next.count() && await next.isEnabled(), "Загруженный файл отсутствует в списке");
    await next.click();
    await page.getByText(new RegExp(`^Строки ${nextPage * 20 + 1}–`)).waitFor();
  }
  const uploadedRow = uploadedFile.locator("xpath=ancestor::tr");
  assert.equal(await uploadedRow.locator(".file-status .status-green").innerText(), "Обработан");
  assert.equal(await uploadedRow.locator(".file-status .status-red").innerText(), "Ошибки записей");
  await uploadedFile.click();
  await waitForDetailHeading(page, report.getByRole("heading", { name: filename, exact: true }));
  assert.equal(await uploadedRow.evaluate((row) => getComputedStyle(row).backgroundColor), selectionBackground);
  const attemptTable = report.getByRole("table", { name: "Попытки обработки" });
  await attemptTable.getByRole("columnheader", { name: "ID обработки", exact: true }).waitFor();
  assert.match(await attemptTable.locator("tbody tr").first().getByRole("button").innerText(), /^\d+$/);
  await report.getByRole("heading", { name: "Качество данных" }).waitFor();
  assert.deepEqual(await report.locator(".detail-meta .file-status .status").allTextContents(), ["Обработан", "Ошибки записей"]);
  await report.getByRole("table", { name: "Принятые записи" }).getByText(firstCall, { exact: true }).waitFor();
  const rejections = report.getByRole("table", { name: "Отклонённые строки" });
  await rejections.waitFor();
  const rejectionMarks = rejections.locator(".attention-error");
  assert.deepEqual(await rejectionMarks.allTextContents(), ["3", "Отрицательная длительность"]);
  const errorMetric = report.locator(".metrics .metric-error").filter({ hasText: /^Отклонено/ });
  assert.equal(await errorMetric.locator("dd").innerText(), "1");
  assert.equal(await report.locator(".metrics > div:has(dt:text-is('Принято')).metric-error").count(), 0);
  const addedMetric = report.locator(".metrics > div").filter({ hasText: "Добавлено начислений" });
  const correctedMetric = report.locator(".metrics > div").filter({ hasText: "Скорректировано начислений" });
  assert.equal(await addedMetric.locator("dd").innerText(), "1");
  assert.equal(await correctedMetric.locator("dd").innerText(), "0");
  const acceptedMetric = report.locator(".metrics > div").filter({ hasText: /^Принято/ });
  const acceptedShare = report.locator(".metrics > div").filter({ hasText: "Прочитано/Принято" }).locator("dd");
  assert.deepEqual((await report.locator(".metrics dt").allTextContents()).slice(0, 3),
    ["Прочитано строк", "Принято", "Прочитано/Принято"]);
  assert.equal((await acceptedShare.innerText()).replace(/\s/g, ""), "50%");
  assert.equal(await acceptedShare.locator("..").evaluate((card) => card.classList.contains("metric-error")), true);
  assert.equal(await addedMetric.evaluate((metric) => getComputedStyle(metric).backgroundColor),
    await acceptedMetric.evaluate((metric) => getComputedStyle(metric).backgroundColor));
  assert.equal(await correctedMetric.evaluate((metric) => metric.classList.contains("metric-info")), false);
  const viewportSize = page.viewportSize();
  await page.setViewportSize({ width: 950, height: viewportSize.height });
  assert.ok(await correctedMetric.getByRole("button").evaluate((button) =>
    button.getBoundingClientRect().height > Number.parseFloat(getComputedStyle(button).lineHeight)));
  const counterBottoms = await report.locator(".metrics dd").evaluateAll((counts) =>
    counts.map((count) => count.getBoundingClientRect().bottom));
  assert.equal(counterBottoms.length, 6);
  assert.ok(Math.max(...counterBottoms) - Math.min(...counterBottoms) < 1);
  await page.setViewportSize(viewportSize);
  const addedCount = addedMetric.locator("dd");
  await addedCount.scrollIntoViewIfNeeded();
  const { x: countX, y: countY, height: countHeight } = await addedCount.boundingBox();
  await page.mouse.click(countX + 4, countY + countHeight / 2);
  const changesDialog = page.getByRole("dialog", { name: "Добавленные начисления", exact: true });
  const addedCall = changesDialog.getByRole("table", { name: "Изменения начислений" })
    .getByRole("row").filter({ hasText: firstCall });
  await addedCall.getByRole("cell", { name: "Добавлено", exact: true }).waitFor();
  await addedCall.getByText("Показать", { exact: true }).click();
  const addedParameters = changesDialog.getByRole("table", { name: "Параметры начисления", exact: true });
  assert.deepEqual(await addedParameters.getByRole("columnheader").allTextContents(), ["Параметр", "До", "После"]);
  const addedAmount = addedParameters.getByRole("row").filter({ hasText: "Сумма начисления" }).getByRole("cell");
  assert.equal(await addedAmount.nth(1).innerText(), "—");
  assert.equal(Number(await addedAmount.nth(2).innerText()), 2.5);
  await page.keyboard.press("Escape");
  await changesDialog.waitFor({ state: "hidden" });
  await correctedMetric.getByRole("button").click();
  const correctedDialog = page.getByRole("dialog", { name: "Скорректированные начисления", exact: true });
  await correctedDialog.getByText("В этой попытке корректировок нет.", { exact: true }).waitFor();
  await correctedDialog.getByRole("button", { name: "Закрыть", exact: true }).click();
  const reasons = report.getByRole("list", { name: "Причины отклонений" });
  assert.deepEqual(await reasons.locator(".attention-error").allTextContents(), ["Отрицательная длительность", "1"]);
  assert.ok(await rejectionMarks.first().evaluate((element) => {
    const accent = getComputedStyle(element);
    return Number(accent.fontWeight) >= 650 && accent.backgroundColor !== "rgba(0, 0, 0, 0)";
  }));
  const quality = await page.request.post(bff + "app/partner-file-report", {
    headers, data: { params: { file_id: receipt.file_id } },
  });
  assert.equal(quality.status(), 200);
  const qualityResponse = await quality.json();
  const payload = qualityResponse.data;
  assert.equal(payload.accepted, 1);
  assert.equal(payload.rejected, 1);
  const listCsv = await page.request.post(bff + "report-export", {
    headers, data: { action: "csv", scope: { kind: "files", ...testPeriod }, locale: "ru" },
  });
  assert.equal(listCsv.status(), 200);
  const exportedRow = (await listCsv.text()).split("\r\n").find((row) => row.includes(receipt.file_id));
  assert.match(exportedRow ?? "", new RegExp(`"${payload.attempt_id}","50\\s*%"`));
  assert.ok(Object.keys(payload.reasons).length > 0);
  const partialQuality = await page.request.post(bff + "app/partner-file-report", {
    headers, data: { params: { file_id: partial.file_id } },
  });
  assert.equal(partialQuality.status(), 200);
  assert.equal((await partialQuality.json()).data.accepted, 1);
  stage = "обновление списка загрузок партнёра сохраняет позицию прокрутки и открытый отчёт";
  const refreshUploads = page.getByRole("button", { name: "Обновить список", exact: true });
  await verifyFileListRefresh(page, refreshUploads, [uploadedFile, addedMetric, correctedMetric]);
  stage = "обновление статуса сохраняет отчёт и позицию прокрутки";
  const reportPaths = ["partner-file", "partner-file-report", "partner-file-records"].map((operation) => bff + "app/" + operation);
  const matchReport = (url) => reportPaths.includes(url.pathname);
  const { promise: refreshGate, resolve: releaseRefresh } = Promise.withResolvers();
  await page.route(matchReport, async (route, request) => {
    await refreshGate;
    if (new URL(request.url()).pathname === bff + "app/partner-file-report") {
      await route.fulfill({ json: {
        ...qualityResponse, data: { ...payload, rows_read: 3, accepted: 2, changed: 1, added: 0, corrected: 1 },
      } });
    } else {
      await route.continue();
    }
  });
  const refreshStatus = report.getByRole("button", { name: "Обновить статус" });
  await refreshStatus.evaluate((button) => button.scrollIntoView({ block: "start" }));
  const beforeRefresh = await page.evaluate(() => window.scrollY);
  assert.ok(beforeRefresh > 0);
  const refreshStarted = page.waitForRequest((request) => reportPaths[0] === new URL(request.url()).pathname);
  try {
    await refreshStatus.click();
    await refreshStarted;
    assert.equal(await scrollAfterPaint(page), beforeRefresh);
    assert.ok(await addedMetric.isVisible());
    assert.equal(await addedMetric.locator("dd").innerText(), "1");
    assert.ok(await report.getByRole("table", { name: "Принятые записи" }).isVisible());
  } finally {
    releaseRefresh();
  }
  const unchangedMetric = addedMetric.filter({ has: page.getByText("0", { exact: true }) });
  await unchangedMetric.waitFor();
  assert.equal((await acceptedShare.innerText()).replace(/\s/g, ""), "66,67%");
  assert.equal(await unchangedMetric.evaluate((metric) => metric.classList.contains("metric-info")), false);
  assert.equal(await correctedMetric.locator("dd").innerText(), "1");
  assert.equal(await correctedMetric.evaluate((metric) => getComputedStyle(metric).backgroundColor), "rgb(234, 242, 251)");
  assert.equal(await correctedMetric.locator("dt").evaluate((label) => getComputedStyle(label).color), "rgb(35, 78, 121)");
  assert.equal(await page.evaluate(() => window.scrollY), beforeRefresh);
  await page.unroute(matchReport);
  stage = "старое и новое значения корректировки показаны в одной строке";
  await page.route((url) => url.pathname === bff + "app/partner-file-history", (route) =>
    route.fulfill({ json: {
      data: [{ line_number: 2, call_id: firstCall, changed_at: "2026-11-01T09:00:00Z", kind: "corrected",
        previous_values: { cost: "10.00" }, new_values: { cost: "12.00" } }],
      db_elapsed_ms: 1,
    } }), { times: 1 });
  await correctedMetric.getByRole("button").click();
  await correctedDialog.getByText("Показать", { exact: true }).click();
  const correctedAmount = correctedDialog.getByRole("table", { name: "Параметры начисления", exact: true })
    .getByRole("row").filter({ hasText: "Сумма начисления" });
  assert.deepEqual(await correctedAmount.getByRole("cell").allTextContents(), ["Сумма начисления", "10.00", "12.00"]);
  await correctedDialog.getByRole("button", { name: "Закрыть", exact: true }).click();
  stage = "предупреждение после завершения проверки прерванной загрузки";
  const partialRates = (url) => [bff + "app/partner-files", bff + "app/partner-file-report"].includes(url.pathname);
  await page.route(partialRates, async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const payload = await response.json();
    const allReceivedRowsAccepted = (row) => row.file_id === partial.file_id
      ? { ...row, rows_read: 1, accepted: 1, rejected: 0 }
      : row;
    const data = Array.isArray(payload.data)
      ? payload.data.map(allReceivedRowsAccepted) : allReceivedRowsAccepted(payload.data);
    await route.fulfill({ response, json: { ...payload, data } });
  });
  await login("specialist-a1");
  const partialRow = brokenFile.locator("xpath=ancestor::tr");
  const partialBadge = '.status-amber[data-status="partial"]';
  const partialRate = partialRow.getByRole("cell").nth(shareIndex).locator(partialBadge);
  assert.equal((await partialRate.innerText()).replace(/\s/g, ""), "100%");
  const badgeStyle = (badge) => badge.evaluate((node) => {
    const { backgroundColor, color, fontFamily, fontSize, fontWeight, borderTopWidth, outlineColor, outlineStyle } = getComputedStyle(node);
    return { backgroundColor, color, fontFamily, fontSize, fontWeight, borderTopWidth, outlineColor, outlineStyle, dot: !!node.querySelector(".status-dot") };
  });
  const partialStyle = await badgeStyle(partialRow.locator(".file-status " + partialBadge));
  const { backgroundColor, color, fontFamily, fontSize, fontWeight, borderTopWidth, outlineStyle, dot } = await badgeStyle(partialRate);
  assert.deepEqual({ backgroundColor, color, fontFamily, fontSize, fontWeight }, {
    backgroundColor: partialStyle.backgroundColor, color: partialStyle.color, fontFamily: partialStyle.fontFamily,
    fontSize: partialStyle.fontSize, fontWeight: partialStyle.fontWeight,
  });
  assert.equal(borderTopWidth, "0px");
  assert.equal(outlineStyle, "none");
  assert.equal(dot, false);
  await brokenFile.click();
  const completedWarning = report.getByText("Загрузка прервалась. Проверка полученной части завершена.", { exact: true });
  await completedWarning.waitFor();
  await report.locator(".detail-meta").getByText("Обработан частично", { exact: true }).waitFor();
  const partialCard = report.locator(".metrics > div").filter({ hasText: /^Прочитано\/Принято/ });
  const partialCardRate = partialCard.locator("dd");
  assert.equal((await partialCardRate.innerText()).replace(/\s/g, ""), "100%");
  assert.equal(await partialCardRate.locator("*").count(), 0);
  assert.deepEqual(await partialCard.evaluate((card) => {
    const { backgroundColor, color, borderTopColor, borderTopStyle } = getComputedStyle(card);
    return { backgroundColor, color, borderTopColor, borderTopStyle };
  }), {
    backgroundColor: partialStyle.backgroundColor,
    color: partialStyle.color,
    borderTopColor: partialStyle.outlineColor,
    borderTopStyle: "solid",
  });
  const refreshedFile = page.waitForResponse((response) => response.url().endsWith("/api/bff/app/partner-file"));
  const refreshedReport = page.waitForResponse((response) => response.url().endsWith("/api/bff/app/partner-file-report"));
  await report.getByRole("button", { name: "Обновить статус" }).click();
  assert.equal((await refreshedFile).status(), 200);
  assert.equal((await refreshedReport).status(), 200);
  await completedWarning.waitFor();
  await page.unroute(partialRates);
  stage = "каталог специалиста";
  await catalogue({ healthChecks: staffChecks, upload: false, forbidden: ["Готовность приёма файлов"] });

  stage = "EN/RU без перезагрузки, английские отчёты и сохранение языка";
  assert.equal(await page.locator("html").getAttribute("lang"), "ru");
  const language = page.getByRole("group", { name: "Язык интерфейса", exact: true });
  const signOutBox = await page.getByRole("button", { name: "Выйти", exact: true }).boundingBox();
  assert.ok((await language.boundingBox()).x >= signOutBox.x + signOutBox.width);
  await language.getByRole("button", { name: "English", exact: true }).click();
  assert.equal(await page.locator("html").getAttribute("lang"), "en");
  await page.getByRole("heading", { name: "API catalog", exact: true }).waitFor();
  await page.getByRole("heading", { name: "Airflow health", exact: true }).waitFor();
  await page.locator("#panel-catalog .operation-view p").filter({
    hasText: "Availability of the Airflow API, metadata database, scheduler, DAG processor, and partner_charges.",
  }).waitFor();
  await page.getByRole("tab", { name: "ETL", exact: true }).click();
  await page.getByRole("heading", { name: "Partner file reports", exact: true }).waitFor();
  const englishEtl = page.locator("#panel-etl");
  async function checkFromAlignment(text) {
    const hint = englishEtl.getByText(text, { exact: true });
    await hint.waitFor();
    const field = englishEtl.locator('input[data-date-field="from"]:visible');
    for (const width of [1280, 430]) {
      await page.setViewportSize({ width, height: desktopViewport.height });
      assert.ok(Math.abs((await hint.boundingBox()).x - (await field.boundingBox()).x) < 1);
    }
    await page.setViewportSize(desktopViewport);
  }
  await checkFromAlignment("Europe/Minsk · Both dates are included.");
  await page.getByRole("button", { name: "Airflow run reports", exact: true }).click();
  const englishRunHistory = page.getByRole("table", { name: "Airflow run history", exact: true });
  await expectHint(englishRunHistory.getByRole("button", { name: "Sort Duration descending", exact: true }),
    "Sort Duration descending. Applies to the current page. Sort order cycles through descending, ascending, and unsorted.");
  await checkFromAlignment("Europe/Minsk · Filter by run start time. Both dates are included.");
  await page.getByRole("button", { name: "Set Airflow processing time", exact: true }).click();
  const englishSchedule = page.getByRole("dialog", { name: "Set Airflow processing time", exact: true });
  await englishSchedule.getByText("Processing runs daily in the Europe/Minsk time zone.", { exact: true }).waitFor();
  await englishSchedule.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await page.getByRole("tab", { name: "ETL-API demo sign-in", exact: true, selected: true }).waitFor();
  await page.reload();
  assert.equal(await page.locator("html").getAttribute("lang"), "en");
  const demoEnglish = page.getByRole("table", { name: "Admin console sign-in", exact: true });
  const demoPartner = demoEnglish.getByRole("row").filter({ hasText: "partner-111" });
  await demoPartner.getByText("A1 Partner (Test)", { exact: true }).waitFor();
  await demoPartner.getByRole("button", { name: "Sign in", exact: true }).click();
  const englishLogin = page.getByRole("dialog", { name: "Sign in to A1 ETL SQL", exact: true });
  assert.equal(await englishLogin.getByLabel("Username", { exact: true }).inputValue(), "partner-111");
  await englishLogin.getByRole("button", { name: "Sign in", exact: true }).click();

  stage = "английский интерфейс сохраняет имена файлов и значения в ответах";
  const englishPartners = page.locator("#panel-partners");
  await englishPartners.getByRole("heading", { name: "New upload", exact: true }).waitFor();
  await englishPartners.locator(".upload-panel > .notice-warning").filter({ hasText: "The shared limit is" }).waitFor();
  await englishPartners.getByRole("button", { name: "Upload files", exact: true }).click();
  const englishMissing = page.getByRole("dialog", { name: "Complete the required fields", exact: true });
  await englishMissing.waitFor();
  assert.deepEqual(await englishMissing.getByRole("listitem").allTextContents(), ["Files for ETL"]);
  await englishMissing.getByRole("button", { name: "Close", exact: true }).click();
  const englishFile = englishPartners.getByLabel("Files for ETL", { exact: true });
  await englishFile.setInputFiles(file);
  assert.equal(await englishPartners.locator(".file-picker-selection").innerText(), filename);
  const englishFrom = englishPartners.getByLabel("From", { exact: true });
  assert.match(await englishFrom.inputValue(), /^\d{4}-\d{2}-\d{2}$/);
  await englishFrom.click();
  const englishCalendar = page.getByRole("dialog", { name: "Calendar — From", exact: true });
  await englishCalendar.getByRole("button", { name: "Next month", exact: true }).waitFor();
  await englishCalendar.getByText("Mon", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await englishPartners.getByRole("table", { name: "Partner uploads", exact: true })
    .getByRole("button", { name: filename, exact: true }).click();
  const fileReportEnglish = englishPartners.getByRole("region", { name: "File report", exact: true });
  await fileReportEnglish.getByRole("heading", { name: filename, exact: true }).waitFor();
  await fileReportEnglish.getByRole("heading", { name: "Data quality", exact: true }).waitFor();
  assert.equal(await englishPartners.getByRole("button", { name: "Export list", exact: true }).count(), 1);
  assert.equal(await fileReportEnglish.getByRole("button", { name: "Export report", exact: true }).count(), 1);
  assert.equal(await fileReportEnglish.locator(".metrics > div").filter({ hasText: "Read/Accepted" }).locator("dd").innerText(), "50%");
  assert.match(await fileReportEnglish.locator(".detail-meta").innerText(), /\b\d{4}-\d{2}-\d{2} \d{2}:\d{2}\b/);
  await fileReportEnglish.getByText("Negative duration", { exact: true }).first().waitFor();
  await page.getByRole("tab", { name: "API", exact: true }).click();
  await page.getByRole("heading", { name: "CSV summary", exact: true }).waitFor();
  const russianSubscriber = "Абонент";
  await page.locator('#panel-catalog input[type="file"][name="file"]').setInputFiles({
    ...file, buffer: Buffer.from(csv.toString().replaceAll(subscriber, russianSubscriber)),
  });
  await page.getByRole("button", { name: "Run request", exact: true }).click();
  const englishResponse = page.getByLabel("Response body", { exact: true });
  await englishResponse.waitFor();
  assert.equal(JSON.parse(await englishResponse.textContent()).subscriber_summary[0].subscriber_id, russianSubscriber);
  await page.getByRole("button", { name: "Русский", exact: true }).click();
  assert.equal(await page.locator("html").getAttribute("lang"), "ru");
  await page.getByRole("heading", { name: "Сводка по CSV", exact: true }).waitFor();
  assert.equal(JSON.parse(await page.getByLabel("Тело ответа", { exact: true }).textContent())
    .subscriber_summary[0].subscriber_id, russianSubscriber);
  console.log("PASS браузер: вход, CSV, обрыв загрузки, изоляция, ручной DAG, отчёт Oracle и EN/RU");
} catch (error) {
  let message = error instanceof Error ? error.message : "";
  for (const value of privateValues) message = message.replaceAll(value, "[redacted]");
  console.error(`Ошибка браузерной проверки (${stage}): ${message.slice(0, 550)}`);
  process.exitCode = 1;
} finally {
  await browser?.close();
}
