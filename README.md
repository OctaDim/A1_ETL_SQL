# A1 ETL SQL

Oracle API и ежедневная обработка партнёрских начислений. [Исходное задание](_docs/Tasks.md)

## Демо с веб-интерфейсом

Запустите из корня проекта:

```bash
./scripts/local-up.sh --demo
```

Команда поднимает Oracle, API, Airflow и frontend, создаёт тестовые учётные данные и выводит адреса готового стенда. [local-development.md](docs/local-development.md) · [frontend/README.md](frontend/README.md)

## Локальный запуск API и Airflow

После клонирования скопируйте выданные файлы учётных данных в `.local/secrets/`. Затем выполните из корня проекта:

```bash
./scripts/local-up.sh
```

Команда установит зависимости, поднимет Oracle 19c, запустит API и Airflow 3.1.8 и выведет адреса после проверки готовности. [Список секретных файлов, адреса и доступ по SSH](docs/local-development.md)

## Структура проекта

| Каталог | Назначение |
|---|---|
| [`a1_service/api/`](a1_service/api) | HTTP-приложение, авторизация и отчёты. |
| [`a1_service/etl/`](a1_service/etl) | Обработка файлов партнёров и запись в Oracle. |
| [`a1_service/partner/`](a1_service/partner) | Приём и регистрация файлов для API и ETL. |
| [`frontend/`](frontend) | Next.js, серверный BFF, интерфейс и браузерные проверки. |
| [`oracle/`](oracle) | Установщик Oracle, SQL, PL/SQL и тестовые данные. |
| [`orchestration/airflow/`](orchestration/airflow) | DAG `partner_charges` и зафиксированная версия Airflow. |
| [`scripts/`](scripts) | Команды запуска и управление локальным стендом. |
| [`config/examples/`](config/examples) | Шаблоны конфигурации. |
| [`tests/`](tests) | Модульные и интеграционные проверки. |
| [`docs/`](docs) | Руководства разработчика и план реализации. |

[Контракт API и партнёрский ETL](docs/api-partner-etl.md) · [Самостоятельный запуск Oracle](oracle/README.md)
