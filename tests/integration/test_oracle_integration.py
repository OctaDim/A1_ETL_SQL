"""Run against a prepared local Oracle with python -m tests.integration.test_oracle_integration."""

import argparse
import json
from decimal import Decimal
from pathlib import Path

import oracledb

from oracle.init import (
    CORE_TABLES,
    ORACLE_DIR,
    error_code,
    expected_rows,
    query,
    sql,
    verify_rows,
)
from oracle.launcher import DEFAULT_STATE_DIR
from oracle.transport import connection_security


def check(state):
    oracledb.defaults.fetch_decimals = True
    profile = json.loads((state / "connection.json").read_text())
    credentials = json.loads(Path(profile.get("credentials_file", state / "credentials.json")).read_text())
    fixture = json.loads((ORACLE_DIR / "fixtures.json").read_text(), parse_float=Decimal)
    params = oracledb.ConnectParams(
        host=profile["host"], port=profile["port"], service_name=profile["service_name"],
        protocol="tcps", ssl_server_dn_match=True, ssl_server_cert_dn=profile["server_cert_dn"],
        **connection_security(profile, credentials),
    )
    expected_counts = {"PHONE_CATALOG": 50, "USAGE_FILE_HISTORY": 1000, "USAGE_DATA_HISTORY": 1000}

    with oracledb.connect(user=profile["user"], password=credentials["client"], params=params) as client:
        with client.cursor() as cursor:
            for table in CORE_TABLES:
                assert verify_rows(cursor, table, fixture["tables"][table], client=True) == expected_counts[table]
            try:
                cursor.execute(sql("verify", "client_write_probe"), {"row_id": -1})
            except oracledb.Error as error:
                if error_code(error) != "ORA-01031":
                    raise
            else:
                raise AssertionError("Клиентский пользователь получил право изменять каталог")

    with oracledb.connect(user="ETL_TEST", password=credentials["owner"], params=params) as owner:
        with owner.cursor() as cursor:
            usage = fixture["tables"]["USAGE_DATA_HISTORY"]
            keys = [column[0].lower() for column in usage["columns"]]
            sample = dict(zip(keys, next(expected_rows(usage)), strict=True))
            for file_id, expected in ((1, "ORA-00001"), (1001, "ORA-02291")):
                try:
                    cursor.execute(sql("seed", "usage_data_history"), {**sample, "file_id": file_id})
                except oracledb.Error as error:
                    if error_code(error) != expected:
                        raise
                else:
                    raise AssertionError(f"Нарушение one-to-one для FILE_ID={file_id}")
            cursor.execute(sql("seed", "ds_sample"), {"id": -1})
            assert query(cursor, "verify", "ds_sample_probe", id=-1) == [(-1,)]
        owner.rollback()
    with oracledb.connect(user="ETL_TEST", password=credentials["owner"], params=params) as owner:
        with owner.cursor() as cursor:
            assert not query(cursor, "verify", "ds_sample_probe", id=-1)
    print(f"TCPS, данные, связь 1:1, клиентские права и откат: Oracle {profile['version']}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("state_dir", type=Path, nargs="?", default=DEFAULT_STATE_DIR)
    check(parser.parse_args().state_dir.resolve())
