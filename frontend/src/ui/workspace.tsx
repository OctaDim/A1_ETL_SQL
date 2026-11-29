"use client";

import Image from "next/image";
import { useState, type FormEvent } from "react";
import { AirflowPanel } from "./airflow";
import { Catalog } from "./catalog";
import { can, partnerLabel, postJson, requestJson, type DemoAccount, type Session, type User } from "./client";
import { ErrorNotice, Icon, Modal, Notice, Table, Tabs } from "./components";
import { Partners, ReportBrowser } from "./partners";
import { useEndpoint } from "./query";
import { useI18n } from "./i18n";
import { UiHints } from "./ui-hints";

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
  const { t, locale, setLocale } = useI18n();
  const [revision, setRevision] = useState(0);
  const [tab, setTab] = useState<Tab | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [prefill, setPrefill] = useState<DemoAccount>();
  const session = useEndpoint<Session>("session", { revision });
  const user = session.value?.user ?? null;
  const isDemo = session.value?.demo ?? false;
  const demoRole = session.value?.demoRole;
  const role = demoRole ? t(demoRole) : user?.login;
  const displayedLogin = user?.partnerId ? partnerLabel(user.partnerId, isDemo) : user?.login;
  const showDemoLogin = Boolean(session.value?.demoQuickSignIn) && user === null;
  const showLoginForm = session.value?.user === null && !showDemoLogin;
  const reportPermission = can(user, "reports.read_all");
  const readAirflow = can(user, "airflow.read");
  const triggerAirflow = can(user, "airflow.trigger");
  const [logoutError, setLogoutError] = useState<Error>();

  const tabs: { id: Tab; label: string; icon: "files" | "pipeline" | "api" | "key"; hint: string }[] = [];
  if (showDemoLogin) tabs.push({ id: "demo", label: t(sections.demo.title), icon: "key", hint: t(sections.demo.description) });
  if (can(user, "partner.upload") || can(user, "partner.upload_all") || can(user, "partner.read")) {
    tabs.push({ id: "partners", label: t(sections.partners.title), icon: "files", hint: t(sections.partners.description) });
  }
  if (reportPermission || readAirflow || triggerAirflow) tabs.push({ id: "etl", label: "ETL", icon: "pipeline", hint: t(sections.etl.description) });
  if (user) tabs.push({ id: "catalog", label: "API", icon: "api", hint: t(sections.catalog.description) });
  const availableTab = user ? defaultTab(user) : showDemoLogin ? "demo" : null;
  const active = tab && tabs.some(({ id }) => id === tab) ? tab : availableTab;

  function openLogin(account?: DemoAccount) {
    setPrefill(account);
    setLoginOpen(true);
  }

  function completeLogin() {
    setLoginOpen(false);
    setPrefill(undefined);
    setRevision((value) => value + 1);
    setTab(null);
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
    <UiHints />
    <a href="#workspace" className="skip-link" data-ui-hint={t("Переводит фокус к содержимому текущего раздела, минуя навигацию.")}>{t("Перейти к содержимому")}</a>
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
              <span className="identity-role" data-ui-hint={t("Роль текущей сессии определяет доступные разделы и операции.")}>{t("Ваша роль:") + " "}<strong>{role}</strong></span>
              {isDemo ? <span className="identity-login" data-ui-hint={t("Идентификатор учётной записи или партнёра в текущей сессии.")}><strong>login:</strong>{" "}<span>{displayedLogin}</span></span>
                : user.partnerId && <small>{displayedLogin}</small>}
            </span>
            <button type="button" className="button top-button" onClick={() => void logout()} data-ui-hint={t("Завершает сессию и закрывает доступ к защищённым разделам.")}>{t("Выйти")}</button>
          </> : !showLoginForm && <button type="button" className="button top-button" onClick={() => openLogin()} data-ui-hint={t("Открывает форму входа по логину и паролю.")}>{t("Войти")}</button>}
          <div className="language-switch" role="group" aria-label={t("Язык интерфейса")}>
            <button type="button" lang="en" aria-label="English" data-ui-hint={t("Переключает интерфейс на английский и запоминает выбор.")} aria-pressed={locale === "en"}
              onClick={() => setLocale("en")}>EN</button>
            <button type="button" lang="ru" aria-label="Русский" data-ui-hint={t("Переключает интерфейс на русский и запоминает выбор.")} aria-pressed={locale === "ru"}
              onClick={() => setLocale("ru")}>RU</button>
          </div>
        </div>
      </div>
    </header>
    {active && <nav className="nav-bar" aria-label={t("Основная навигация")}>
      <div className="container workspace-navigation">
        <Tabs tabs={tabs} value={active} onChange={setTab} />
        {user && !!session.value?.services.length && <ServiceLinks services={session.value.services} login={user.login} demo={isDemo} />}
      </div>
    </nav>}
    <main id="workspace" className="container workspace">
      <ErrorNotice error={session.error} onRetry={() => setRevision((value) => value + 1)} />
      <ErrorNotice error={logoutError} />
      {session.loading && <Notice>{t("Проверяем сессию…")}</Notice>}
      {showLoginForm && <section className="surface sign-in" aria-labelledby="sign-in-title">
        <div className="surface-head"><h1 id="sign-in-title">{t("Вход в A1 ETL SQL")}</h1></div>
        <LoginForm onSuccess={completeLogin} />
      </section>}
      {tabs.map(({ id }) => {
        const visible = id === active;
        return <section key={id} id={"panel-" + id} role="tabpanel" aria-labelledby={"tab-" + id} tabIndex={0}
          className="tab-panel" hidden={!visible}>
          {visible && id !== "etl" && <div className="page-title">
            <h1>{t(sections[id].title)}</h1><p>{t(sections[id].description)}</p>
          </div>}
          {id === "partners" && user && <Partners key={user.login} user={user} demo={isDemo} active={visible} />}
          {visible && id === "etl" && user && <EtlWorkspace key={user.login} reports={reportPermission}
            readAirflow={readAirflow} triggerAirflow={triggerAirflow} demo={isDemo} />}
          {visible && id === "catalog" && user && <Catalog key={user.login} user={user} demo={isDemo} onLogin={() => openLogin()} />}
          {visible && id === "demo" && showDemoLogin && <DemoCredentials onChoose={openLogin} />}
        </section>;
      })}
    </main>
    <Modal open={loginOpen} title={t("Вход в A1 ETL SQL")} onClose={() => setLoginOpen(false)}>
      <LoginForm key={prefill?.login ?? "login"} prefill={prefill}
        onDemo={showDemoLogin ? () => { setLoginOpen(false); setTab("demo"); } : undefined}
        onCancel={() => setLoginOpen(false)}
        onSuccess={completeLogin} />
    </Modal>
  </>;
}

function ServiceLinks({ services, login, demo }: { services: Session["services"]; login: string; demo: boolean }) {
  const { t } = useI18n();
  const [target, setTarget] = useState<Session["services"][number]["target"]>();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<Error>();
  const serviceHints = {
    airflow: t("Открывает Airflow для просмотра DAG и управления задачами."),
    dag: t("Открывает DAG partner_charges в Airflow с запусками и шагами обработки."),
    swagger: t("Открывает интерактивную документацию Swagger с параметрами и примерами запросов."),
    redoc: t("Открывает справочник ReDoc по контрактам HTTP API и схемам ответов."),
  };
  const labels = { airflow: t("Перейти в Airflow"), dag: t("Перейти в DAG"), swagger: t("Перейти в Swagger"), redoc: t("Перейти в ReDoc") };
  const selected = services.find((service) => service.target === target);
  const defaultDemo = services.length === 4 && services.every((service) => !service.requireCredentials);

  async function proceed(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || opening) return;
    const body = new FormData(event.currentTarget);
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    setOpening(true);
    setError(undefined);
    try {
      const credentials = selected.requireCredentials ? { login: body.get("login"), password: body.get("password") } : {};
      const { href } = await requestJson<{ href: string }>("service-entry", postJson({ target, ...credentials }));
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
    <div className="workspace-links" role="group" aria-label={t("Ссылки на сервисы")}>
      {services.map(({ target: service, href, requireCredentials }) => demo || requireCredentials
        ? <button key={service} type="button" data-ui-hint={serviceHints[service]} onClick={() => { setTarget(service); setError(undefined); }}>
          {labels[service]}<Icon name="out" />
        </button>
        : <a key={service} href={href} data-ui-hint={serviceHints[service]}
          target="_blank" rel="noreferrer">{labels[service]}<Icon name="out" /></a>)}
    </div>
    <Modal open={Boolean(selected)} title={t(selected?.requireCredentials ? "Подтвердите вход" : "Демонстрационный доступ")} onClose={() => {
      if (!opening) setTarget(undefined);
    }}>
      <form className="dialog-form" onSubmit={(event) => void proceed(event)}>
        {selected?.requireCredentials ? <>
          <p>{t("Введите учётные данные текущей сессии для перехода.")}</p>
          <label>{t("Логин")}<input name="login" data-ui-hint={t("Введите логин выданной вам учётной записи.")} defaultValue={login} autoComplete="username" required /></label>
          <label>{t("Пароль")}<input name="password" data-ui-hint={t("Введите пароль вашей учётной записи. Введённые символы скрыты.")} type="password" autoComplete="current-password" required /></label>
        </> : <Notice tone="warning">
          <p>{t(defaultDemo ? "В демонстрационных целях пароль для Airflow, DAG, Swagger и Redoc отключены в конфигурации."
            : "Для этого перехода в деморежиме повторный вход отключён.")}{" "}
            <strong>{t("Для рабочей версии - обязательно включить вход по логину и паролю учетной записи")}</strong>{". "}
            {t("Для ещё большей безопасности, отключить переходы и режим просмотра Swagger и Redoc в конфигурации.")}</p>
        </Notice>}
        <ErrorNotice error={error} />
        <div className="dialog-actions">
          <button className="button secondary" type="button" disabled={opening} onClick={() => setTarget(undefined)} data-ui-hint={t("Закрывает подтверждение и оставляет вас в ETL-API.")}>{t("Отмена")}</button>
          <button className="button primary" type="submit" disabled={opening} data-ui-hint={t("Подтверждает переход и открывает выбранный сервис в новой вкладке.")}>{opening ? t("Открываем…") : t("Продолжить")}</button>
        </div>
      </form>
    </Modal>
  </>;
}

function EtlWorkspace({ reports, readAirflow, triggerAirflow, demo }: {
  reports: boolean; readAirflow: boolean; triggerAirflow: boolean; demo: boolean;
}) {
  const { t } = useI18n();
  const airflow = readAirflow || triggerAirflow;
  const [section, setSection] = useState<"reports" | "airflow">(reports ? "reports" : "airflow");

  return <>
    <div className="page-title etl-heading">
      <div><h1>{t(sections.etl.title)}</h1><p>{t(sections.etl.description)}</p></div>
      <div className="actions etl-actions" role="group" aria-label={t("Разделы ETL")}>
        {reports && <button type="button" className="button secondary" aria-pressed={section === "reports"} data-ui-hint={t("Показывает файлы партнёров, попытки обработки, качество, начисления и историю корректировок.")}
          onClick={() => setSection("reports")}>{t("Отчёты по файлам партнёров")}<Icon name="report" /></button>}
        {airflow && <button type="button" className="button secondary" aria-pressed={section === "airflow"} data-ui-hint={t("Показывает запуски DAG, их шаги и попытки, а также доступные команды обработки.")}
          onClick={() => setSection("airflow")}>{t("Отчеты по запускам AIRFLOW")}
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

function LoginForm({ prefill, onDemo, onCancel, onSuccess }: {
  prefill?: DemoAccount;
  onDemo?: () => void;
  onCancel?: () => void;
  onSuccess: () => void;
}) {
  const { t } = useI18n();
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
    {onDemo ? <p className="hint">{t("Данные для входа есть в разделе")}{" "}
      <button type="button" className="text-button" onClick={onDemo} data-ui-hint={t("Открывает список демонстрационных учётных записей.")}>«{t(sections.demo.title)}»</button>.</p>
      : <p className="hint">{t("Логин и пароль выдаёт администратор установки.")}</p>}
    <label>{t("Логин")}<input name="login" data-ui-hint={t("Введите логин выданной вам учётной записи.")} autoComplete="username" defaultValue={prefill?.login} required /></label>
    <label>{t("Пароль")}<input name="password" data-ui-hint={t("Введите пароль вашей учётной записи. Введённые символы скрыты.")} type="password" autoComplete="current-password" defaultValue={prefill?.password} required /></label>
    <ErrorNotice error={error} />
    <div className="dialog-actions">
      {onCancel && <button type="button" className="button secondary" onClick={onCancel} data-ui-hint={t("Закрывает форму. Сессия входа не создаётся.")}>{t("Отмена")}</button>}
      <button type="submit" className="button primary" disabled={loading} data-ui-hint={t("Проверяет логин и пароль и открывает доступные вашей роли разделы.")}>{loading ? t("Входим…") : t("Войти")}</button>
    </div>
  </form>;
}

function DemoCredentials({ onChoose }: { onChoose: (account: DemoAccount) => void }) {
  const { t } = useI18n();
  const credentials = useEndpoint<{ frontend: DemoAccount[]; airflow: DemoAccount[] }>("demo");
  if (credentials.loading) return <Notice>{t("Загружаем данные для входа…")}</Notice>;
  if (credentials.error) return <ErrorNotice error={credentials.error} />;
  const { frontend, airflow } = credentials.value;
  return <section className="surface demo-credentials">
    <div className="surface-head"><h2>{t("Вход в админ-панель")}</h2></div>
    {airflow.length > 0 && <p className="hint">{t("Администратор и специалист используют свои учётные записи для входа в Airflow и чтения данных Oracle.")}</p>}
    <Notice tone="warning">
      <p>{t("Для быстрого заполнения полей учетных записей нажмите 'Войти' справа от роли.")}{" "}
        <strong>{t("Только для демонстрационных целей. Для рабочей версии - обязательная генерация сложных паролей, учетные демо-записи должны быть полностью удалены из системы.")}</strong>{" "}{t("Хэширование уже применяется.")}</p>
    </Notice>
    <Table label={t("Вход в админ-панель")} rows={frontend} rowKey={(row) => row.login}
      empty={t("Данные для входа недоступны.")} columns={[
        { label: t("Роль"), sort: (row) => t(row.description), cell: (row) => t(row.description) },
        { label: t("Логин"), sort: (row) => row.login, cell: (row) => <code>{row.login}</code> },
        { label: "E-mail", sort: (row) => row.email || undefined, cell: (row) => row.email ?? "—" },
        { label: t("Действие"), cell: (row) => <button type="button" className="text-button"
          onClick={() => onChoose(row)} data-ui-hint={t("Заполняет форму входа тестовыми данными этой учётной записи. Вход подтверждается в форме.")}>{t("Войти")}</button> },
      ]} />
  </section>;
}
