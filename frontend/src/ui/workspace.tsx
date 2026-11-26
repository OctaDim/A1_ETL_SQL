"use client";

import { useState, type FormEvent } from "react";
import { AirflowPanel } from "./airflow";
import { Catalog } from "./catalog";
import { can, postJson, requestJson, type DemoAccount, type Session, type User } from "./client";
import { ErrorNotice, Modal, Notice, Table, Tabs } from "./components";
import { Partners, ReportBrowser } from "./partners";
import { useEndpoint } from "./query";

type Tab = "partners" | "etl" | "catalog" | "demo";

const sections = {
  partners: { title: "Партнёры", description: "Загрузка файлов и отчёты по своему партнёру." },
  etl: { title: "ETL", description: "Партнёрские отчёты и обработка очереди в Airflow." },
  catalog: { title: "Каталог API", description: "Методы, параметры и выполнение запросов к API проекта." },
  demo: { title: "Демо-вход в ETL-API панель", description: "Логины и пароли локального демостенда." },
};

function defaultTab(user: User): Tab {
  if (can(user, "partner.upload") || can(user, "partner.read")) return "partners";
  if (can(user, "reports.read_all") || can(user, "airflow.read") || can(user, "airflow.trigger")) return "etl";
  return "catalog";
}

export function Workspace() {
  const [revision, setRevision] = useState(0);
  const [tab, setTab] = useState<Tab | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [prefill, setPrefill] = useState<DemoAccount>();
  const session = useEndpoint<Session>("session", { revision });
  const user = session.value?.user ?? null;
  const isDemo = session.value?.demo ?? false;
  const reportPermission = can(user, "reports.read_all");
  const readAirflow = can(user, "airflow.read");
  const triggerAirflow = can(user, "airflow.trigger");
  const [logoutError, setLogoutError] = useState<Error>();

  const tabs: { id: Tab; label: string; icon: "files" | "pipeline" | "api" | "key" }[] = [];
  if (isDemo) tabs.push({ id: "demo", label: sections.demo.title, icon: "key" });
  if (can(user, "partner.upload") || can(user, "partner.read")) tabs.push({ id: "partners", label: "Партнёры", icon: "files" });
  if (reportPermission || readAirflow || triggerAirflow) tabs.push({ id: "etl", label: "ETL", icon: "pipeline" });
  if (user) tabs.push({ id: "catalog", label: "API", icon: "api" });
  const availableTab = user ? defaultTab(user) : isDemo ? "demo" : null;
  const active = tab && tabs.some(({ id }) => id === tab) ? tab : availableTab;

  function openLogin(account?: DemoAccount) {
    setPrefill(account);
    setLoginOpen(true);
  }

  async function logout() {
    try {
      await requestJson("logout", postJson({}));
      setRevision((value) => value + 1);
      setTab(null);
      setLogoutError(undefined);
    } catch (error) {
      setLogoutError(error instanceof Error ? error : new Error("Не удалось выйти."));
    }
  }

  return <>
    <a href="#workspace" className="skip-link">Перейти к содержимому</a>
    <header className="masthead">
      <div className="masthead-content">
        <div className="brand"><span className="brand-mark" aria-hidden="true">A1</span><span>A1 ETL SQL</span></div>
        <div className="identity">
          {user ? <>
            <span className="identity-name"><strong>{user.login}</strong>{user.partnerId && <small>{user.partnerId}</small>}</span>
            <button type="button" className="button top-button" onClick={() => void logout()}>Выйти</button>
          </> : <button type="button" className="button top-button" onClick={() => openLogin()}>Войти</button>}
        </div>
      </div>
    </header>
    {active && <nav className="nav-bar" aria-label="Основная навигация">
      <div className="container"><Tabs tabs={tabs} value={active} onChange={setTab} /></div>
    </nav>}
    <main id="workspace" className="container workspace">
      <ErrorNotice error={session.error} onRetry={() => setRevision((value) => value + 1)} />
      <ErrorNotice error={logoutError} />
      {session.loading && <Notice>Проверяем сессию…</Notice>}
      {active && <section id={"panel-" + active} role="tabpanel" aria-labelledby={"tab-" + active} tabIndex={0}
        className="tab-panel">
        {active !== "etl" && <div className="page-title"><h1>{sections[active].title}</h1><p>{sections[active].description}</p></div>}
        {active === "partners" && user && <Partners key={user.login} user={user} demo={isDemo} />}
        {active === "etl" && user && <EtlWorkspace key={user.login} reports={reportPermission}
          readAirflow={readAirflow} triggerAirflow={triggerAirflow} links={session.value?.links ?? null} demo={isDemo} />}
        {active === "catalog" && user && <Catalog key={user.login} user={user} demo={isDemo} onLogin={() => openLogin()} />}
        {active === "demo" && isDemo && <DemoCredentials onChoose={openLogin} />}
      </section>}
      {tabs.filter(({ id }) => id !== active).map(({ id }) => (
        <section key={id} id={"panel-" + id} role="tabpanel" aria-labelledby={"tab-" + id} hidden />
      ))}
    </main>
    <Modal open={loginOpen} title="Вход в A1 ETL SQL" onClose={() => setLoginOpen(false)}>
      <LoginForm key={prefill?.login ?? "login"} prefill={prefill} demo={isDemo}
        onDemo={() => { setLoginOpen(false); setTab("demo"); }}
        onCancel={() => setLoginOpen(false)}
        onSuccess={() => { setLoginOpen(false); setPrefill(undefined); setRevision((value) => value + 1); setTab(null); }} />
    </Modal>
  </>;
}

function EtlWorkspace({ reports, readAirflow, triggerAirflow, links, demo }: {
  reports: boolean; readAirflow: boolean; triggerAirflow: boolean; links: Session["links"]; demo: boolean;
}) {
  const airflow = readAirflow || triggerAirflow;
  const [section, setSection] = useState<"reports" | "airflow">(reports ? "reports" : "airflow");

  return <>
    <div className="page-title etl-heading">
      <div><h1>{sections.etl.title}</h1><p>{sections.etl.description}</p></div>
      <div className="actions etl-actions" role="group" aria-label="Разделы ETL">
        {reports && <button type="button" className="button secondary" aria-pressed={section === "reports"}
          onClick={() => setSection("reports")}>Отчёты по файлам партнёров</button>}
        {airflow && <button type="button" className="button secondary" aria-pressed={section === "airflow"}
          onClick={() => setSection("airflow")}>Отчёты по запускам Airflow</button>}
      </div>
    </div>
    <div className="workspace-grid">
      {reports && <ReportBrowser active={section === "reports"} />}
      {airflow && <AirflowPanel active={section === "airflow"} read={readAirflow} trigger={triggerAirflow}
        links={links} demo={demo} />}
    </div>
  </>;
}

function LoginForm({ prefill, demo, onDemo, onCancel, onSuccess }: {
  prefill?: DemoAccount;
  demo: boolean;
  onDemo: () => void;
  onCancel: () => void;
  onSuccess: () => void;
}) {
  const [error, setError] = useState<Error>();
  const [loading, setLoading] = useState(false);
  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setLoading(true);
    setError(undefined);
    try {
      await requestJson("login", postJson({ login: data.get("login"), password: data.get("password") }));
      onSuccess();
    } catch (error) {
      setError(error instanceof Error ? error : new Error("Не удалось войти."));
      setLoading(false);
    }
  }
  return <form onSubmit={(event) => void login(event)} className="dialog-form">
    {demo ? <p className="hint">Данные для входа есть в разделе{" "}
      <button type="button" className="text-button" onClick={onDemo}>«{sections.demo.title}»</button>.</p>
      : <p className="hint">Логин и пароль выдаёт администратор установки.</p>}
    <label>Логин<input name="login" autoComplete="username" defaultValue={prefill?.login} required /></label>
    <label>Пароль<input name="password" type="password" autoComplete="current-password" defaultValue={prefill?.password} required /></label>
    <ErrorNotice error={error} />
    <div className="dialog-actions">
      <button type="button" className="button secondary" onClick={onCancel}>Отмена</button>
      <button type="submit" className="button primary" disabled={loading}>{loading ? "Входим…" : "Войти"}</button>
    </div>
  </form>;
}

function DemoCredentials({ onChoose }: { onChoose: (account: DemoAccount) => void }) {
  const credentials = useEndpoint<{ frontend: DemoAccount[]; airflow: DemoAccount[] }>("demo");
  if (credentials.loading) return <Notice>Загружаем данные для входа…</Notice>;
  if (credentials.error) return <ErrorNotice error={credentials.error} />;
  const { frontend, airflow } = credentials.value;
  const specialist = frontend.find(({ login }) => login === airflow[0]?.login);
  const rows = specialist ? [{ ...specialist, description: "Специалист А1" },
    ...frontend.filter(({ login }) => login !== specialist.login)] : frontend;
  return <section className="surface">
    <div className="surface-head"><h2>Вход в админ-панель</h2></div>
    {specialist && <p className="hint">Специалист А1 использует эту же учётную запись в Airflow и для чтения данных Oracle.</p>}
    <Notice tone="warning">Для автоматического заполнения полей учетных записей нажмите кнопку &apos;Войти&apos;.
      Только для демонстрационных целей. Для рабочей версии - обязательная генерация сложных паролей,
      демонстрационные учетные записи должны быть полностью удалены из системы.</Notice>
    <Table label="Вход в админ-панель" rows={rows} rowKey={(row) => row.login}
      empty="Данные для входа недоступны." columns={[
        { label: "Роль", cell: (row) => row.description },
        { label: "Логин", cell: (row) => <code>{row.login}</code> },
        { label: "Пароль", cell: (row) => <code>{row.password}</code> },
        { label: "Действие", cell: (row) => <button type="button" className="text-button"
          onClick={() => onChoose(row)}>Войти</button> },
      ]} />
  </section>;
}
