"""Provision the demo operator's read-only Oracle Net account."""

import os
import re
from pathlib import Path

import oracledb

from oracle.init import CORE_TABLES, error_code, query
from oracle.transport import connection_security

from .config import DEMO_OPERATOR, DEMO_OPERATOR_PASSWORD, read_json

PROJECT_TABLES = (
    *CORE_TABLES, "DS_SAMPLE", "REF_SAMPLE", "OTHER_SAMPLE", "A1_ORACLE_SEED",
    "PARTNER_ETL_PARTNERS", "PARTNER_ETL_FILES", "PARTNER_ETL_ATTEMPTS", "PARTNER_ETL_ACCEPTED",
    "PARTNER_ETL_REJECTIONS", "PARTNER_CALLS", "PARTNER_CALL_HISTORY",
)
QUOTED_OPERATOR = f'"{DEMO_OPERATOR}"'
LEGACY_OPERATOR = "operator-a1"


def create_operator_statement(password):
    # DDL does not accept a bind for IDENTIFIED BY. Admit only password characters safe inside quotes.
    if not re.fullmatch(r"[A-Za-z0-9:!_.#-]{12,30}", password):
        raise ValueError("Недопустимый формат тестового пароля Oracle")
    return f'CREATE USER {QUOTED_OPERATOR} IDENTIFIED BY "{password}"'


def ensure_operator(params, credentials):
    admin = oracledb.connect(user="ADMIN", password=credentials["admin"], params=params)
    with admin:
        grant_operator_access(admin, params, credentials)

        with oracledb.connect(user=QUOTED_OPERATOR, password=DEMO_OPERATOR_PASSWORD, params=params) as operator:
            with operator.cursor() as cursor:
                for table in PROJECT_TABLES:
                    cursor.execute(f"SELECT 1 FROM ETL_TEST.{table} WHERE 1 = 0")

        with admin.cursor() as cursor:
            cursor.execute("SELECT account_status FROM dba_users WHERE username = :username", username=LEGACY_OPERATOR)
            legacy = cursor.fetchone()
            if legacy and not legacy[0].endswith("LOCKED"):
                cursor.execute(f'ALTER USER "{LEGACY_OPERATOR}" ACCOUNT LOCK')


def grant_operator_access(admin, params, credentials):
    with admin.cursor() as cursor:
        if not query(cursor, "provision", "user_exists", username=DEMO_OPERATOR):
            cursor.execute(create_operator_statement(DEMO_OPERATOR_PASSWORD))
        cursor.execute("SELECT privilege, admin_option FROM dba_sys_privs WHERE grantee = :username",
                       username=DEMO_OPERATOR)
        session_grant = set(cursor.fetchall())
        cursor.execute("SELECT granted_role FROM dba_role_privs WHERE grantee = :username", username=DEMO_OPERATOR)
        if session_grant - {("CREATE SESSION", "NO")} or cursor.fetchone():
            raise RuntimeError("У тестового пользователя Oracle уже есть дополнительные права")
        cursor.execute("SELECT owner, table_name, privilege, grantable FROM dba_tab_privs WHERE grantee = :username",
                       username=DEMO_OPERATOR)
        reads = set(cursor.fetchall())
        expected = {("ETL_TEST", table, "READ", "NO") for table in PROJECT_TABLES}
        if reads - expected:
            raise RuntimeError("У тестового пользователя Oracle уже есть дополнительные права на объекты")
        if not session_grant:
            cursor.execute(f"GRANT CREATE SESSION TO {QUOTED_OPERATOR}")

    if reads != expected:
        owner = oracledb.connect(user="ETL_TEST", password=credentials["owner"], params=params)
        with owner, owner.cursor() as cursor:
            for _, table, _, _ in sorted(expected - reads):
                cursor.execute(f"GRANT READ ON {table} TO {QUOTED_OPERATOR}")


def main():
    profile = read_json(Path(os.environ["A1_ORACLE_PROFILE"]))
    if profile["host"] != "127.0.0.1" or not profile.get("server_cert_file"):
        raise RuntimeError("Тестовый доступ оператора требует локального Oracle с проверкой TCPS")
    credentials = read_json(Path(os.environ["A1_ORACLE_CREDENTIALS"]))
    params = oracledb.ConnectParams(
        host=profile["host"], port=profile["port"], service_name=profile["service_name"], protocol="tcps",
        ssl_server_dn_match=True, ssl_server_cert_dn=profile["server_cert_dn"], tcp_connect_timeout=5,
        **connection_security(profile, credentials),
    )
    try:
        ensure_operator(params, credentials)
    except oracledb.Error as error:
        raise RuntimeError(f"Не удалось подготовить доступ оператора Oracle: {error_code(error)}") from None


if __name__ == "__main__":
    main()
