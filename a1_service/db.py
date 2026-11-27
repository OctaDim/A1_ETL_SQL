"""Oracle connection settings shared by the API and the ETL process."""

import json
import os
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from time import perf_counter_ns

import oracledb

from oracle.transport import connection_security

ROOT = Path(__file__).resolve().parents[1]
LOCAL_STATE = ROOT / ".oracle-local" / "one-to-one"


def connection_pool(role="client", *, maximum=4):
    profile_path = Path(os.environ.get("A1_ORACLE_PROFILE", LOCAL_STATE / "connection.json"))
    try:
        profile = json.loads(profile_path.read_text(encoding="utf-8"))
        fallback = profile.get("credentials_file", profile_path.with_name("credentials.json"))
        secrets_path = Path(os.environ.get("A1_ORACLE_CREDENTIALS", fallback))
        if secrets_path.stat().st_mode & 0o077:
            raise ValueError
        secrets = json.loads(secrets_path.read_text(encoding="utf-8"))
        security = connection_security(profile, secrets, wallet=os.environ.get("A1_ORACLE_WALLET_DIR"))
        params = oracledb.PoolParams(
            host=profile["host"], port=profile["port"], service_name=profile["service_name"],
            protocol="tcps", ssl_server_dn_match=True, ssl_server_cert_dn=profile["server_cert_dn"],
            tcp_connect_timeout=5, retry_count=0, min=1, max=maximum, increment=1,
            getmode=oracledb.POOL_GETMODE_TIMEDWAIT, wait_timeout=5000, ping_timeout=2000, **security,
        )
        username = {"client": "ETL_API", "worker": "ETL_WORKER"}[role]
        password = secrets[role]
    except (OSError, KeyError, TypeError, ValueError):
        raise RuntimeError("Configure the Oracle connection, private credentials and TCPS trust") from None

    return oracledb.create_pool(user=username, password=password, params=params)


@contextmanager
def acquire(pool, *, timeout_ms=30_000):
    with pool.acquire() as connection:
        connection.call_timeout = timeout_ms
        yield connection


def execute(cursor, statement, **binds):
    timestamps = {name: oracledb.DB_TYPE_TIMESTAMP for name, value in binds.items()
                  if isinstance(value, datetime)}
    if timestamps:
        cursor.setinputsizes(**timestamps)
    cursor.execute(statement, binds or None, fetch_decimals=True, fetch_lobs=False)


def query(cursor, statement, **binds):
    execute(cursor, statement, **binds)
    keys = [column.name.lower() for column in cursor.description]
    return [dict(zip(keys, row, strict=True)) for row in cursor.fetchall()]


def select(pool, statement, **binds):
    with acquire(pool) as connection, connection.cursor() as cursor:
        started = perf_counter_ns()
        rows = query(cursor, statement, **binds)
        return rows, elapsed_ms(started)


def elapsed_ms(started):
    return round((perf_counter_ns() - started) / 1_000_000, 3)
