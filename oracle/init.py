"""Provision the local training schema using the versioned SQL files."""

import json
import re
import time
from collections import Counter
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from tempfile import TemporaryDirectory

import oracledb
from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.serialization import pkcs12

from oracle.launcher import GENERATED_PASSWORD, checked, docker, write_private


ORACLE_DIR = Path(__file__).resolve().parent
SQL_DIR = ORACLE_DIR / "sql"
CORE_TABLES = ("PHONE_CATALOG", "USAGE_FILE_HISTORY", "USAGE_DATA_HISTORY")
SEED_TABLE = "A1_ORACLE_SEED"
TNS_ALIAS = "myatp_low"
RETRY_CODES = {"DPY-4011", "DPY-6000", "DPY-6001", "DPY-6005", "ORA-12514", "ORA-12541"}


def sql(category, name):
    return (SQL_DIR / category / f"{name.lower()}.sql").read_text().strip()


def query(cursor, category, name, **params):
    cursor.execute(sql(category, name), params or None)
    return cursor.fetchall()


def expected_rows(definition):
    for row in definition["rows"]:
        yield tuple(
            datetime.fromisoformat(value) if kind == "DATE" and value is not None else value
            for (_, kind, _, _), value in zip(definition["columns"], row, strict=True)
        )


def verify_rows(cursor, table, definition, *, client=False):
    statement = f"client_{table}" if client else table
    actual = Counter(tuple(row) for row in query(cursor, "verify", statement))
    if actual != Counter(expected_rows(definition)):
        raise RuntimeError(f"Тестовые данные расходятся с ожидаемыми: {table}")
    return actual.total()


def load_seed(connection, fixture):
    with connection.cursor() as cursor:
        revisions = query(cursor, "verify", SEED_TABLE)
        tables = fixture["tables"]
        if revisions:
            if revisions != [(fixture["revision"],)]:
                raise RuntimeError("Ревизия тестового набора отличается от ожидаемой")
            for name, definition in tables.items():
                if name != SEED_TABLE:
                    verify_rows(cursor, name, definition)
            return

        try:
            for name in tables:
                if name != SEED_TABLE and query(cursor, "verify", name):
                    raise RuntimeError(f"В таблице {name} есть данные без отметки ревизии")
            for name, definition in tables.items():
                if name == SEED_TABLE:
                    continue
                keys = [column[0].lower() for column in definition["columns"]]
                rows = [dict(zip(keys, row, strict=True)) for row in expected_rows(definition)]
                if rows:
                    cursor.executemany(sql("seed", name), rows)
                verify_rows(cursor, name, definition)
            cursor.execute(sql("seed", SEED_TABLE), {"revision": fixture["revision"]})
            connection.commit()
        except Exception:
            connection.rollback()
            raise


def ensure_tables(connection, tables):
    with connection.cursor() as cursor:
        for name, definition in tables.items():
            columns = query(cursor, "verify", "columns", table_name=name)
            if not columns:
                if query(cursor, "verify", "object_exists", object_name=name):
                    raise RuntimeError(f"Имя {name} занято другим объектом Oracle")
                cursor.execute(sql("schema", name))
                columns = query(cursor, "verify", "columns", table_name=name)
            constraints = query(cursor, "verify", "constraints", table_name=name)
            expected_constraints = Counter(
                (*constraint, "ENABLED", "VALIDATED") for constraint in definition["constraints"]
            )
            if columns != [tuple(column) for column in definition["columns"]] or (
                Counter(constraints) != expected_constraints
            ):
                raise RuntimeError(f"Определение таблицы {name} отличается от тестовой схемы")


def ensure_users(admin, credentials):
    with admin.cursor() as cursor:
        for username, role in (("ETL_TEST", "owner"), ("ETL_API", "client"), ("ETL_WORKER", "worker")):
            if not query(cursor, "provision", "user_exists", username=username):
                password = credentials[role]
                if not GENERATED_PASSWORD.fullmatch(password):
                    raise RuntimeError("Недопустимый формат локального пароля Oracle")
                statement = sql("provision", f"create_{role}")
                cursor.execute(statement.replace("__GENERATED_PASSWORD__", password))
            cursor.execute(sql("provision", f"grant_{role}_session"))
        cursor.execute(sql("provision", "owner_service_quota"))


def install_service_schema(owner):
    """Apply the versioned service objects on new and previously seeded stands."""
    with owner.cursor() as cursor:
        for statement in sql("service", "tables").split("\n/\n"):
            try:
                cursor.execute(statement)
            except oracledb.Error as error:
                if error_code(error) != "ORA-00955":
                    raise
        for procedure in ("count_prefixed_tables", "register_partner_file"):
            cursor.execute(sql("service", procedure))
        if query(cursor, "service", "check_procedures") != [(2,)]:
            raise RuntimeError("Не все процедуры API скомпилировались")
        for statement in sql("service", "grants").split("\n/\n"):
            cursor.execute(statement)


def prepare_wallet(folder, password):
    pem = folder / "ewallet.pem"
    if not pem.is_file():
        key, certificate, chain = pkcs12.load_key_and_certificates(
            (folder / "ewallet.p12").read_bytes(), password.encode()
        )
        if key is None or certificate is None:
            raise ValueError("Wallet Oracle не содержит ключ и сертификат")
        encryption = serialization.BestAvailableEncryption(password.encode())
        blob = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, encryption)
        blob += certificate.public_bytes(serialization.Encoding.PEM)
        for ca in chain:
            blob += ca.public_bytes(serialization.Encoding.PEM)
        write_private(pem, blob.decode("ascii"))
    return pem


def connection_params(folder, password, host, port):
    params = oracledb.ConnectParams(
        config_dir=str(folder), wallet_location=str(folder), wallet_password=password,
        tcp_connect_timeout=4, retry_count=0,
    )
    params.parse_connect_string(TNS_ALIAS)
    if params.protocol != "tcps" or not params.service_name:
        raise ValueError("Сгенерированный профиль Oracle ATP не содержит TCPS-сервис")
    subject = params.ssl_server_cert_dn
    if not subject:
        certificate = x509.load_pem_x509_certificate((folder / "adb_container.cert").read_bytes())
        subject = certificate.subject.rfc4514_string()
    params.set(host=host, port=port, ssl_server_dn_match=True, ssl_server_cert_dn=subject,
               tcp_connect_timeout=4, retry_count=0)
    return params


def error_code(error):
    return getattr(error.args[0], "full_code", type(error).__name__)


def wait_for_admin(container, state, host, port, credentials, timeout):
    deadline = time.monotonic() + timeout
    last_status = "wallet Oracle ещё не создан"
    attempt = 0
    initial_auth_retries = 0 if (state / "connection.json").is_file() else 3
    while time.monotonic() < deadline:
        delay = 3
        status = checked(
            docker("inspect", "--format", "{{.State.Status}} {{.State.OOMKilled}}", container),
            "Не удалось получить состояние контейнера Oracle",
        )
        if status.split()[0] not in {"created", "running", "restarting"}:
            extra = " (Docker завершил процесс из-за нехватки памяти)" if status.endswith(" true") else ""
            raise RuntimeError(f"Контейнер Oracle остановился: {status.split()[0]}{extra}")

        with TemporaryDirectory(dir=state) as temporary:
            folder = Path(temporary)
            result = docker("cp", f"{container}:/u01/app/oracle/wallets/tls_wallet/.", str(folder))
            if result.returncode == 0 and (folder / "tnsnames.ora").is_file():
                try:
                    pem = prepare_wallet(folder, credentials["wallet"])
                    params = connection_params(folder, credentials["wallet"], host, port)
                except (OSError, ValueError, oracledb.Error):
                    last_status = "сгенерированный wallet или TNS-профиль пока недоступен"
                else:
                    try:
                        admin = oracledb.connect(user="ADMIN", password=credentials["admin"], params=params)
                    except oracledb.Error as error:
                        last_status = error_code(error)
                        if last_status == "ORA-01017" and initial_auth_retries:
                            initial_auth_retries -= 1
                            delay = 15
                        elif last_status not in RETRY_CODES:
                            raise RuntimeError(f"Подключение ADMIN по TCPS: {last_status}") from None
                    else:
                        wallet = state / "wallet"
                        wallet.mkdir(mode=0o700, exist_ok=True)
                        try:
                            for name in ("tnsnames.ora", pem.name, "adb_container.cert"):
                                source = folder / name
                                if source.is_file():
                                    write_private(wallet / name, source.read_text())
                            params.set(config_dir=str(wallet), wallet_location=str(wallet))
                        except Exception:
                            admin.close()
                            raise
                        return admin, params
        if attempt % 10 == 0 or delay > 3:
            print(f"Ожидаем Oracle по TCPS: {last_status}", flush=True)
        attempt += 1
        time.sleep(min(delay, max(0, deadline - time.monotonic())))
    raise RuntimeError(f"Oracle не ответил по TCPS за {timeout} с: {last_status}")


def verify_server(admin, expected_service):
    with admin.cursor() as cursor:
        service = query(cursor, "verify", "identity")
        if len(service) != 1 or (service[0][0] or "").lower() != expected_service.lower():
            raise RuntimeError("Oracle Net вернул неожиданный сервис")
        banner = "\n".join(row[0] for row in query(cursor, "verify", "version"))
        version = re.search(r"(?im)^Version\s+(19\.\d+\.\d+\.\d+\.\d+)\b", banner)
        if version is None or version[1] == "19.0.0.0.0":
            raise RuntimeError("Не удалось подтвердить Oracle 19c и его Release Update по баннеру")
        try:
            patches = query(cursor, "verify", "patches",
                            success_status="SUCCESS", patch_type="RU", patch_action="APPLY")
        except oracledb.Error as error:
            if error_code(error) not in {"ORA-00942", "ORA-01031"}:
                raise
            patches = []
        if patches and patches[0][0] != version[1]:
            raise RuntimeError("Версия RU в баннере отличается от реестра SQL-патчей")
        return version[1]


def initialize(container, state, host, port, credentials, timeout):
    stage = "готовность сервера"
    oracledb.defaults.fetch_decimals = True
    try:
        admin, params = wait_for_admin(container, state, host, port, credentials, timeout)
        with admin:
            stage = "проверка версии и сервиса Oracle"
            version = verify_server(admin, params.service_name)
            stage = "создание учётных записей"
            ensure_users(admin, credentials)

        fixture = json.loads((ORACLE_DIR / "fixtures.json").read_text(), parse_float=Decimal)
        stage = "создание тестовой схемы"
        with oracledb.connect(user="ETL_TEST", password=credentials["owner"], params=params) as owner:
            ensure_tables(owner, fixture["tables"])
            with owner.cursor() as cursor:
                for table in CORE_TABLES:
                    cursor.execute(sql("provision", f"grant_client_{table}"))
            stage = "загрузка и сверка тестовых данных"
            load_seed(owner, fixture)
            stage = "установка схемы партнёрского ETL и процедур API"
            install_service_schema(owner)

        stage = "проверка доступа клиентской учётной записи"
        counts = {}
        with oracledb.connect(user="ETL_API", password=credentials["client"], params=params) as client:
            with client.cursor() as cursor:
                for table in CORE_TABLES:
                    counts[table] = verify_rows(cursor, table, fixture["tables"][table], client=True)
    except oracledb.Error as error:
        raise RuntimeError(f"{stage}: {error_code(error)}") from None
    except RuntimeError as error:
        raise RuntimeError(f"{stage}: {error}") from None

    profile = {
        "host": host, "port": port, "service_name": params.service_name, "user": "ETL_API",
        "server_cert_dn": params.ssl_server_cert_dn, "wallet_dir": str(state / "wallet"),
        "version": version,
    }
    write_private(state / "connection.json", json.dumps(profile, indent=2) + "\n")
    print(f"Oracle {version} готов: tcps://{host}:{port}/{params.service_name}")
    print("Тестовые строки: " + ", ".join(f"{table}={count}" for table, count in counts.items()))
    print(f"Клиентский профиль: {state / 'connection.json'}")
