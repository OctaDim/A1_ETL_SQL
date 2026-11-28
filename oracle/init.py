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

from a1_service.limits import load_limits
from oracle.launcher import checked, docker, valid_password, write_private
from oracle.sql_files import sql
from oracle.transport import server_tls


ORACLE_DIR = Path(__file__).resolve().parent
CORE_TABLES = ("PHONE_CATALOG", "USAGE_FILE_HISTORY", "USAGE_DATA_HISTORY")
SEED_TABLE = "A1_ORACLE_SEED"
TNS_ALIAS = "myatp_low"
RETRY_CODES = {"DPY-4011", "DPY-6000", "DPY-6001", "DPY-6005", "ORA-12514", "ORA-12541"}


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
                if not valid_password(password, role):
                    raise RuntimeError("Недопустимый формат локального пароля Oracle")
                statement = sql("provision", f"create_{role}")
                cursor.execute(statement.replace("__GENERATED_PASSWORD__", password))
            cursor.execute(sql("provision", f"grant_{role}_session"))
        ensure_owner_quota(cursor, load_limits().oracle_owner_data_quota_mib)


def ensure_owner_quota(cursor, minimum_mib):
    current = query(cursor, "provision", "owner_current_quota", username="ETL_TEST", tablespace="DATA")
    if not current or 0 <= current[0][0] < minimum_mib * 1024**2:
        statement = sql("provision", "owner_service_quota").replace("__QUOTA_MIB__", str(minimum_mib))
        cursor.execute(statement)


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


def connection_params(folder, password, host, port, *, certificate_only=False):
    if certificate_only:
        trust = {"ssl_context": server_tls(folder / "adb_container.cert")}
    else:
        trust = {"wallet_location": str(folder), "wallet_password": password}
    params = oracledb.ConnectParams(config_dir=str(folder), **trust)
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


def copy_transport_files(container, folder, managed):
    source = f"{container}:/u01/app/oracle/wallets/tls_wallet"
    if not managed:
        return docker("cp", f"{source}/.", str(folder)).returncode == 0
    for name in ("tnsnames.ora", "adb_container.cert"):
        if docker("cp", f"{source}/{name}", str(folder / name)).returncode:
            return False
    return True


def error_code(error):
    return getattr(error.args[0], "full_code", type(error).__name__)


def wait_for_admin(container, state, host, port, credentials, timeout, transport, *, managed):
    required = "adb_container.cert" if managed else "ewallet.pem"
    if (transport / required).is_file() and (transport / "tnsnames.ora").is_file():
        try:
            params = connection_params(transport, credentials["wallet"], host, port, certificate_only=managed)
            admin = oracledb.connect(user="ADMIN", password=credentials["admin"], params=params)
        except (OSError, ValueError, oracledb.Error):
            pass
        else:
            return admin, params

    transport.mkdir(mode=0o700, parents=True, exist_ok=True)
    deadline = time.monotonic() + timeout
    last_status = "сертификат и сетевой профиль Oracle ещё не готовы"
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
            if copy_transport_files(container, folder, managed) and (folder / "tnsnames.ora").is_file():
                try:
                    if not managed:
                        prepare_wallet(folder, credentials["wallet"])
                    params = connection_params(folder, credentials["wallet"], host, port, certificate_only=managed)
                except (OSError, ValueError, oracledb.Error):
                    last_status = "сертификат, wallet или TNS-профиль пока недоступен"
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
                        try:
                            names = ("tnsnames.ora", "adb_container.cert") if managed else (
                                "tnsnames.ora", "adb_container.cert", "ewallet.pem"
                            )
                            for name in names:
                                source = folder / name
                                if source.is_file():
                                    write_private(transport / name, source.read_text())
                            params.set(config_dir=str(transport))
                            if not managed:
                                params.set(wallet_location=str(transport))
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


def initialize(container, state, host, port, credentials, timeout, *, credentials_file=None):
    managed = credentials_file is not None
    transport = state / ("trust" if managed else "wallet")
    stage = "готовность сервера"
    oracledb.defaults.fetch_decimals = True
    try:
        admin, params = wait_for_admin(
            container, state, host, port, credentials, timeout, transport, managed=managed,
        )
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

        stage = "проверка доступа ETL_WORKER"
        with oracledb.connect(user="ETL_WORKER", password=credentials["worker"], params=params) as worker:
            with worker.cursor() as cursor:
                cursor.execute("SELECT 1 FROM ETL_TEST.PARTNER_ETL_FILES WHERE 1 = 0")
    except oracledb.Error as error:
        raise RuntimeError(f"{stage}: {error_code(error)}") from None
    except RuntimeError as error:
        raise RuntimeError(f"{stage}: {error}") from None

    profile = {
        "host": host, "port": port, "service_name": params.service_name, "user": "ETL_API",
        "server_cert_dn": params.ssl_server_cert_dn,
        "version": version,
    }
    if managed:
        profile["credentials_file"] = str(credentials_file)
        profile["server_cert_file"] = str(transport / "adb_container.cert")
    else:
        profile["wallet_dir"] = str(transport)
    write_private(state / "connection.json", json.dumps(profile, indent=2) + "\n")
    print(f"Oracle {version} готов: tcps://{host}:{port}/{params.service_name}")
    print("Тестовые строки: " + ", ".join(f"{table}={count}" for table, count in counts.items()))
    print(f"Клиентский профиль: {state / 'connection.json'}")
