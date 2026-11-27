# Веб-интерфейс A1 ETL SQL

Для полного демостенда выполните из корня `./scripts/local-up.sh --demo`. Откройте напечатанный адрес frontend. При включённом быстром входе до авторизации видна вкладка «Демонстрационный вход в ETL-API». Кнопка «Войти» в таблице заполняет форму выбранной учётной записью. Локальные адреса по умолчанию, остановка и размещение секретов описаны в [local-development.md](../docs/local-development.md).

## Независимая установка

Сборку можно выполнить на отдельном Linux-хосте из каталога `frontend/`. Для загрузки официального архива Node.js используются Bash, curl, tar и sha256sum. Загрузчик проверяет закреплённую SHA-256. Пакеты устанавливаются в `node_modules/`, кэши и скачанный рантайм — в локальные каталоги проекта.

```bash
cd frontend
umask 077
mkdir -p .local/cache/tmp .local/secrets
export PATH="$(./scripts/node-runtime.sh "$PWD/.local/node"):$PATH"
export npm_config_cache="$PWD/.local/cache/npm" npm_config_update_notifier=false
export XDG_CACHE_HOME="$PWD/.local/cache"
export TMPDIR="$PWD/.local/cache/tmp"
export NEXT_TELEMETRY_DISABLED=1
npm ci
npm run build
```

Для старта предоставьте серверный файл по [frontend-services.example.json](config/frontend-services.example.json). Разместите его и закрытый ключ TLS, доступные только владельцу, в приватном каталоге. Пример ниже использует HTTPS на порту 3443. Next.js запускается на Node.js и принимает TLS напрямую.

```bash
export A1_FRONTEND_MODE=remote
export A1_FRONTEND_ORIGIN=https://frontend.example.org:3443
export A1_FRONTEND_CONFIG="$PWD/.local/secrets/frontend-services.json"
export A1_FRONTEND_STATE="$PWD/.local/state"
export A1_FRONTEND_TLS_CERT="$PWD/.local/secrets/frontend.crt"
export A1_FRONTEND_TLS_KEY="$PWD/.local/secrets/frontend.key"

export A1_API_BASE_URL=https://api.example.org
export AIRFLOW_API_BASE_URL=https://airflow.example.org
export AIRFLOW_UI_URL=https://airflow.example.org/
export AIRFLOW_DAG_URL=https://airflow.example.org/dags/partner_charges

npm run start
```

| Параметр | Назначение |
|---|---|
| `A1_FRONTEND_ORIGIN` | Канонический адрес браузера, включая нестандартный порт. По нему проверяется источник изменяющих запросов. |
| `A1_FRONTEND_BIND_HOST`, `A1_FRONTEND_PORT` | Адрес и порт слушателя. В удалённом режиме по умолчанию слушает `0.0.0.0` и порт из канонического адреса. |
| `A1_FRONTEND_CONFIG`, `A1_FRONTEND_STATE` | Серверный JSON и каталог сессий. Права на каталог — `0700`, на приватные файлы — `0600`. Для нескольких инстансов потребуется общая стратегия сессий и ограничения входа. |
| `A1_FRONTEND_TLS_CERT`, `A1_FRONTEND_TLS_KEY` | Сертификат и закрытый ключ frontend. Для адресов приложения и Airflow нужны доверенные сертификаты. |
| `A1_API_BASE_URL`, `AIRFLOW_API_BASE_URL` | Серверные адреса FastAPI и публичного REST API Airflow 3.1.8. Для Airflow BFF использует `/auth/token` и `/api/v2/`. |
| `A1_API_DOCS_BASE_URL` | Необязательный HTTPS-адрес для браузера, к которому добавляются `/docs` и `/redoc`. В удалённом профиле адрес нужен для включённых ссылок. Демостенд использует фактический локальный адрес API. |
| `AIRFLOW_UI_URL`, `AIRFLOW_DAG_URL` | Адреса включённых административных ссылок на интерфейс Airflow и `partner_charges`. |
| `A1_MAX_UPLOAD_BYTES` | Лимит тела партнёрского файла. Если изменён лимит FastAPI, задайте одинаковое значение и в BFF. |

Разворачивайте совместимую версию FastAPI перед frontend. Приложение подтверждает область `partner_id` для защищённых запросов BFF. Для браузера публикуйте frontend и отдельно авторизованный интерфейс Airflow. Сетевой доступ к FastAPI ограничьте доверенными сервисами, включая BFF. Для разработки на loopback можно задать `A1_FRONTEND_MODE=local`, адрес `http://127.0.0.1:3000` и выполнить `npm run dev`.

## Пользователи и секреты

Администратор выдаёт логин и пароль пользователю по защищённому каналу. Для формирования хэша используйте `node scripts/hash-password.mjs`: команда читает пароль из stdin и пишет хэш в stdout, который следует перенаправить в приватный файл. Поле `passwordHash` содержит хэш. Обновление приватной конфигурации применяется после перезапуска frontend.

| Право | Что открывает |
|---|---|
| `partner.read`, `partner.upload` | Чтение и загрузку для `partnerId`, указанного в аккаунте партнёра. |
| `partner.upload_all` | Загрузку от имени партнёра, выбранного из серверного списка. |
| `reports.read_all` | Партнёрские отчёты с выбором любого партнёра из серверного списка и SQL-отчёты в удалённом каталоге API. |
| `airflow.read` | Историю DAG, сведения о шагах, попытках и безопасную выдержку из журналов. |
| `airflow.trigger` | Подтверждение ручного запуска очереди и просмотр его статуса. |
| `services.admin_links` | Ссылки на Airflow, DAG, Swagger и ReDoc в верхней навигации. Выдаётся администраторам. |

Токены партнёров в BFF должны соответствовать записи авторизации в API. Служебные учётные записи Airflow для чтения и запуска задаются отдельно. Для входа в интерфейс Airflow оператор получает собственный аккаунт у администратора. После выхода BFF отзывает сессию.

Для настройки ежедневного расписания служебной учётной записи из `airflow.trigger` нужны права чтения, создания и изменения переменной Airflow `partner_charges_processing_time`. В локальном демостенде эти права выдаёт `LocalAuthManager` только для указанного ключа. Разворачивайте DAG `partner_charges` вместе с модулем `orchestration.airflow.schedule`. DAG читает время `HH:MM` при разборе, используя 03:00 `Europe/Minsk` при отсутствии переменной.

Вкладка API требует входа. «Сводка по CSV» стоит первой у всех ролей. Партнёр видит операции для своей учётной записи и общий статус приёма файлов. Возможность запуска ETL и открытие отчётов остаются отдельными правами. Администратор и специалист видят проверки FastAPI, Oracle и Airflow. Проверка Airflow учитывает базу метаданных, планировщик, обработчик DAG и активность `partner_charges`. Служебный `GET /health` FastAPI по-прежнему проверяет Oracle и используется при запуске стенда.

При включённом быстром входе демовкладка показывает логины четырёх тестовых учётных записей. Администратор и специалист используют свои учётные записи для frontend, Airflow и чтения в Oracle. Демостенд рассчитан на прямой доступ с loopback.

Администратор демостенда подтверждает переход к Airflow, DAG, Swagger или ReDoc в ETL-API. После подтверждения BFF создаёт временную сессию Airflow на пять минут при переходе в Airflow или DAG. Выход из ETL-API очищает выданную браузеру сессию Airflow.

### Быстрый вход и служебные ссылки

Общие значения заданы в [frontend-access.json](config/frontend-access.json). По умолчанию быстрый вход включён на демостенде, все четыре ссылки видимы и повторный ввод учётных данных для переходов отключён.

Для конкретной установки добавьте объект `access` в приватный `frontend-services.json`, заданный через `A1_FRONTEND_CONFIG`. У полного демостенда это `.local/secrets/frontend-services.json` от корня проекта. Формат показан в [frontend-services.example.json](config/frontend-services.example.json). Достаточно задать меняемые поля. Остальные наследуют общие значения. Для применения приватных настроек перезапустите frontend. Изменение общих значений применяется после сборки и перезапуска.

| Поле | Действие |
|---|---|
| `access.demoQuickSignIn` | Показывает быстрый вход и разрешает получение тестовых учётных данных только в прямом локальном демопрофиле. При `false` остаётся ручной вход. |
| `access.serviceLinks.<target>.visible` | Показывает ссылку администратору, если задан целевой URL. При `false` BFF скрывает ссылку и отклоняет переход. |
| `access.serviceLinks.<target>.requireCredentials` | Требует повторно ввести логин и пароль текущего аккаунта ETL-API перед переходом. BFF проверяет их на сервере. |

Значения `<target>` — `airflow`, `dag`, `swagger` и `redoc`. Настройки для них независимы. Неверные значения приватных полей отклоняются при запуске. Настройки регулируют переходы из ETL-API. Самостоятельный доступ по известному URL контролируется конфигурацией целевого сервиса.

Значок Apache Airflow взят из [официальных материалов проекта](https://airflow.apache.org/community/resources/) и хранится в [public/airflow-icon.svg](public/airflow-icon.svg).

## Проверки

```bash
npm run typecheck
npm test
PLAYWRIGHT_BROWSERS_PATH="$PWD/.local/browsers" ./node_modules/.bin/playwright install chromium --only-shell
A1_TEST_WEB_URL=http://127.0.0.1:3000 PLAYWRIGHT_BROWSERS_PATH="$PWD/.local/browsers" npm run test:browser
```

Браузерная проверка обращается к уже запущенному демостенду и загружает синтетический CSV. Адрес для проверки можно заменить на фактический demo URL.
