"use client";

import Image from "next/image";
import { useState, type FormEvent } from "react";
import { AirflowPanel } from "./airflow";
import { Catalog } from "./catalog";
import { can, partnerLabel, postJson, requestJson, type DemoAccount, type Session, type User } from "./client";
import { ErrorNotice, Icon, Modal, Notice, Table, Tabs } from "./components";
import { Partners, ReportBrowser } from "./partners";
import { useEndpoint } from "./query";

type Tab = "partners" | "etl" | "catalog" | "demo";

const sections = {
  partners: { title: "Партнёры", description: "Загрузка файлов и отчёты по загрузкам." },
  etl: { title: "ETL", description: "Партнёрские отчёты и обработка очереди в Airflow." },
  catalog: { title: "Каталог API", description: "Методы, параметры и выполнение запросов к API проекта." },
  demo: { title: "Демонстрационный вход в ETL-API", description: "Учётные записи локального демостенда." },
};

function defaultTab(user: User): Tab {
  if (can(user, "partner.upload") || can(user, "partner.read")) return "partners";
  if (can(user, "reports.read_all") || can(user, "airflow.read") || can(user, "airflow.trigger")) return "etl";
  return can(user, "partner.upload_all") ? "partners" : "catalog";
}

export function Workspace() {
  const [revision, setRevision] = useState(0);
  const [tab, setTab] = useState<Tab | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [prefill, setPrefill] = useState<DemoAccount>();
  const session = useEndpoint<Session>("session", { revision });
  const user = session.value?.user ?? null;
  const isDemo = session.value?.demo ?? false;
  const role = session.value?.demoRole ?? user?.login;
  const displayedLogin = user?.partnerId ? partnerLabel(user.partnerId, isDemo) : user?.login;
  const showDemoLogin = isDemo && user === null;
  const reportPermission = can(user, "reports.read_all");
  const readAirflow = can(user, "airflow.read");
  const triggerAirflow = can(user, "airflow.trigger");
  const [logoutError, setLogoutError] = useState<Error>();

  const tabs: { id: Tab; label: string; icon: "files" | "pipeline" | "api" | "key" }[] = [];
  if (showDemoLogin) tabs.push({ id: "demo", label: sections.demo.title, icon: "key" });
  if (can(user, "partner.upload") || can(user, "partner.upload_all") || can(user, "partner.read")) {
    tabs.push({ id: "partners", label: sections.partners.title, icon: "files" });
  }
  if (reportPermission || readAirflow || triggerAirflow) tabs.push({ id: "etl", label: "ETL", icon: "pipeline" });
  if (user) tabs.push({ id: "catalog", label: "API", icon: "api" });
  const availableTab = user ? defaultTab(user) : showDemoLogin ? "demo" : null;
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
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <Image src="/a1logo.svg" alt="" width={28} height={29} unoptimized />
          </span>
          <span>A1 ETL SQL</span>
        </div>
        <div className="identity">
          {user ? <>
            <span className="identity-name">
              <span className="identity-role">Ваша роль: <strong>{role}</strong></span>
              {isDemo ? <span className="identity-login"><strong>login:</strong>{" "}<span>{displayedLogin}</span></span>
                : user.partnerId && <small>{displayedLogin}</small>}
            </span>
            <button type="button" className="button top-button" onClick={() => void logout()}>Выйти</button>
          </> : <button type="button" className="button top-button" onClick={() => openLogin()}>Войти</button>}
        </div>
      </div>
    </header>
    {active && <nav className="nav-bar" aria-label="Основная навигация">
      <div className="container workspace-navigation">
        <Tabs tabs={tabs} value={active} onChange={setTab} />
        {session.value?.links && <ServiceLinks links={session.value.links} demo={isDemo} />}
      </div>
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
          readAirflow={readAirflow} triggerAirflow={triggerAirflow} demo={isDemo} />}
        {active === "catalog" && user && <Catalog key={user.login} user={user} demo={isDemo} onLogin={() => openLogin()} />}
        {active === "demo" && showDemoLogin && <DemoCredentials onChoose={openLogin} />}
      </section>}
      {tabs.filter(({ id }) => id !== active).map(({ id }) => (
        <section key={id} id={"panel-" + id} role="tabpanel" aria-labelledby={"tab-" + id} hidden />
      ))}
    </main>
    <Modal open={loginOpen} title="Вход в A1 ETL SQL" onClose={() => setLoginOpen(false)}>
      <LoginForm key={prefill?.login ?? "login"} prefill={prefill} demo={showDemoLogin}
        onDemo={() => { setLoginOpen(false); setTab("demo"); }}
        onCancel={() => setLoginOpen(false)}
        onSuccess={() => { setLoginOpen(false); setPrefill(undefined); setRevision((value) => value + 1); setTab(null); }} />
    </Modal>
  </>;
}

function ServiceLinks({ links, demo }: { links: NonNullable<Session["links"]>; demo: boolean }) {
  const [target, setTarget] = useState<string>();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<Error>();
  const airflowHint = "Логин и пароль для Airflow выдаёт администратор установки.";
  const destinations = [
    { key: "airflow", label: "Перейти в Airflow", href: links.airflow, title: airflowHint },
    { key: "dag", label: "Перейти в DAG", href: links.dag, title: airflowHint },
    ...(links.apiDocs ? [
      { key: "swagger", label: "Перейти в Swagger", href: links.apiDocs.swagger },
      { key: "redoc", label: "Перейти в ReDoc", href: links.apiDocs.redoc },
    ] : []),
  ];

  async function proceed() {
    if (!target || opening) return;
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    setOpening(true);
    setError(undefined);
    try {
      const { href } = await requestJson<{ href: string }>("demo-service", postJson({ target }));
      if (tab && !tab.closed) tab.location.replace(href);
      else window.location.assign(href);
      setTarget(undefined);
    } catch (error) {
      tab?.close();
      setError(error instanceof Error ? error : new Error("Не удалось открыть сервис."));
    } finally {
      setOpening(false);
    }
  }

  return <>
    <div className="workspace-links" role="group" aria-label="Ссылки на сервисы">
      {destinations.map(({ key, href, label, title }) => demo
        ? <button key={key} type="button" onClick={() => { setTarget(key); setError(undefined); }}>
          {label}<Icon name="out" />
        </button>
        : <a key={key} href={href} title={title} target="_blank" rel="noreferrer">{label}<Icon name="out" /></a>)}
    </div>
    {demo && <Modal open={Boolean(target)} title="Демонстрационный доступ" onClose={() => {
      if (!opening) setTarget(undefined);
    }}>
      <Notice tone="warning">
        <p>В демонстрационных целях пароль для Airflow, DAG, Swagger и Redoc отключены.{" "}
          <strong>Для рабочей версии - обязательно включить вход по логину и паролю учетной записи.</strong>{" "}
          Для ещё большей безопасности, отключить режим просмотра Swagger и Redoc.</p>
      </Notice>
      <ErrorNotice error={error} />
      <div className="dialog-actions">
        <button className="button secondary" type="button" disabled={opening} onClick={() => setTarget(undefined)}>Отмена</button>
        <button className="button primary" type="button" disabled={opening} onClick={() => void proceed()}>
          {opening ? "Открываем…" : "Продолжить"}
        </button>
      </div>
    </Modal>}
  </>;
}

function EtlWorkspace({ reports, readAirflow, triggerAirflow, demo }: {
  reports: boolean; readAirflow: boolean; triggerAirflow: boolean; demo: boolean;
}) {
  const airflow = readAirflow || triggerAirflow;
  const [section, setSection] = useState<"reports" | "airflow">(reports ? "reports" : "airflow");

  return <>
    <div className="page-title etl-heading">
      <div><h1>{sections.etl.title}</h1><p>{sections.etl.description}</p></div>
      <div className="actions etl-actions" role="group" aria-label="Разделы ETL">
        {reports && <button type="button" className="button secondary" aria-pressed={section === "reports"}
          onClick={() => setSection("reports")}>Отчёты по файлам партнёров<Icon name="report" /></button>}
        {airflow && <button type="button" className="button secondary" aria-pressed={section === "airflow"}
          onClick={() => setSection("airflow")}>Отчеты по запускам AIRFLOW
          <Image className="airflow-mark" src="/airflow-icon.svg" alt="" width={18} height={18} unoptimized />
        </button>}
      </div>
    </div>
    <div className="workspace-grid">
      {reports && <ReportBrowser active={section === "reports"} demo={demo} />}
      {airflow && <AirflowPanel active={section === "airflow"} read={readAirflow} trigger={triggerAirflow} />}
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
  return <section className="surface demo-credentials">
    <div className="surface-head"><h2>Вход в админ-панель</h2></div>
    {airflow.length > 0 && <p className="hint">Администратор и специалист используют свои учётные записи
      для входа в Airflow и чтения данных Oracle.</p>}
    <Notice tone="warning">
      <p>Для быстрого заполнения полей учетных записей нажмите &apos;Войти&apos; справа от роли.{" "}
        <strong>Только для демонстрационных целей. Для рабочей версии - обязательная генерация сложных паролей,
          учетные демо-записи должны быть полностью удалены из системы.</strong>{" "}Хэширование уже применяется.</p>
    </Notice>
    <Table label="Вход в админ-панель" rows={frontend} rowKey={(row) => row.login}
      empty="Данные для входа недоступны." columns={[
        { label: "Роль", cell: (row) => row.description },
        { label: "Логин", cell: (row) => <code>{row.login}</code> },
        { label: "Действие", cell: (row) => <button type="button" className="text-button"
          onClick={() => onChoose(row)}>Войти</button> },
      ]} />
  </section>;
}
