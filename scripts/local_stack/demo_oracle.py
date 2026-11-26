"""Provision read-only Oracle Net accounts for demo staff."""

import os
import re
from pathlib import Path

import oracledb

from oracle.init import CORE_TABLES, error_code, query
from oracle.transport import connection_security

from .config import DEMO_ADMINISTRATOR, DEMO_ADMINISTRATOR_PASSWORD, DEMO_OPERATOR, DEMO_OPERATOR_PASSWORD, read_json

PROJECT_TABLES = (
    *CORE_TABLES, "DS_SAMPLE", "REF_SAMPLE", "OTHER_SAMPLE", "A1_ORACLE_SEED",
    "PARTNER_ETL_PARTNERS", "PARTNER_ETL_FILES", "PARTNER_ETL_ATTEMPTS", "PARTNER_ETL_ACCEPTED",
    "PARTNER_ETL_REJECTIONS", "PARTNER_CALLS", "PARTNER_CALL_HISTORY",
)
LEGACY_OPERATOR = "operator-a1"
PREVIOUS_SPECIALIST_PASSWORD = "TestPassword-a1:"
STAFF_PASSWORDS = {DEMO_ADMINISTRATOR: DEMO_ADMINISTRATOR_PASSWORD, DEMO_OPERATOR: DEMO_OPERATOR_PASSWORD}


def password_statement(action, username, password):
    # DDL does not accept a bind for IDENTIFIED BY. Admit only password characters safe inside quotes.
    if action not in {"CREATE", "ALTER"} or username not in STAFF_PASSWORDS:
        raise ValueError("Недопустимая операция с тестовой учётной записью Oracle")
    if not re.fullmatch(r"[A-Za-z0-9:!_.#-]{12,30}", password):
        raise ValueError("Недопустимый формат тестового пароля Oracle")
    return f'{action} USER "{username}" IDENTIFIED BY "{password}"'


def rotate_specialist_password(admin, params):
    username = f'"{DEMO_OPERATOR}"'
    try:
        with oracledb.connect(user=username, password=DEMO_OPERATOR_PASSWORD, params=params):
            return
    except oracledb.Error as error:
        if error_code(error) != "ORA-01017":
            raise

    with oracledb.connect(user=username, password=PREVIOUS_SPECIALIST_PASSWORD, params=params):
        pass
    with admin.cursor() as cursor:
        cursor.execute(password_statement("ALTER", DEMO_OPERATOR, DEMO_OPERATOR_PASSWORD))


def ensure_staff(params, credentials):
    with oracledb.connect(user="ADMIN", password=credentials["admin"], params=params) as admin:
        for username, password in STAFF_PASSWORDS.items():
            grant_staff_access(admin, params, credentials, username, password)
            if username == DEMO_OPERATOR:
                rotate_specialist_password(admin, params)
            with oracledb.connect(user=f'"{username}"', password=password, params=params) as staff, staff.cursor() as cursor:
                for table in PROJECT_TABLES:
                    cursor.execute(f"SELECT 1 FROM ETL_TEST.{table} WHERE 1 = 0")
        with admin.cursor() as cursor:
            cursor.execute("SELECT account_status FROM dba_users WHERE username = :username", username=LEGACY_OPERATOR)
            legacy = cursor.fetchone()
            if legacy and not legacy[0].endswith("LOCKED"):
                cursor.execute(f'ALTER USER "{LEGACY_OPERATOR}" ACCOUNT LOCK')


def grant_staff_access(admin, params, credentials, username, password):
    quoted_username = f'"{username}"'
    with admin.cursor() as cursor:
        if not query(cursor, "provision", "user_exists", username=username):
            cursor.execute(password_statement("CREATE", username, password))
        cursor.execute("SELECT privilege, admin_option FROM dba_sys_privs WHERE grantee = :username",
                       username=username)
        session_grant = set(cursor.fetchall())
        cursor.execute("SELECT granted_role FROM dba_role_privs WHERE grantee = :username", username=username)
        if session_grant - {("CREATE SESSION", "NO")} or cursor.fetchone():
            raise RuntimeError("У тестового пользователя Oracle уже есть дополнительные права")
        cursor.execute("SELECT owner, table_name, privilege, grantable FROM dba_tab_privs WHERE grantee = :username",
                       username=username)
        reads = set(cursor.fetchall())
        expected = {("ETL_TEST", table, "READ", "NO") for table in PROJECT_TABLES}
        if reads - expected:
            raise RuntimeError("У тестового пользователя Oracle уже есть дополнительные права на объекты")
        if not session_grant:
            cursor.execute(f"GRANT CREATE SESSION TO {quoted_username}")

    if reads != expected:
        owner = oracledb.connect(user="ETL_TEST", password=credentials["owner"], params=params)
        with owner, owner.cursor() as cursor:
            for _, table, _, _ in sorted(expected - reads):
                cursor.execute(f"GRANT READ ON {table} TO {quoted_username}")


def main():
    profile = read_json(Path(os.environ["A1_ORACLE_PROFILE"]))
    if profile["host"] != "127.0.0.1" or not profile.get("server_cert_file"):
        raise RuntimeError("Тестовый доступ сотрудников требует локального Oracle с проверкой TCPS")
    credentials = read_json(Path(os.environ["A1_ORACLE_CREDENTIALS"]))
    params = oracledb.ConnectParams(
        host=profile["host"], port=profile["port"], service_name=profile["service_name"], protocol="tcps",
        ssl_server_dn_match=True, ssl_server_cert_dn=profile["server_cert_dn"], tcp_connect_timeout=5,
        **connection_security(profile, credentials),
    )
    try:
        ensure_staff(params, credentials)
    except oracledb.Error as error:
        raise RuntimeError(f"Не удалось подготовить доступ сотрудников к Oracle: {error_code(error)}") from None


if __name__ == "__main__":
    main()
