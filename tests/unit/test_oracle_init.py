import json
from pathlib import Path
from subprocess import CompletedProcess
from types import SimpleNamespace

import pytest

from oracle import init


@pytest.mark.parametrize(("current", "raise_quota"), [([], True), ([(512 * 1024**2,)], True),
                                                       ([(16 * 1024**3,)], False), ([(-1,)], False)])
def test_owner_service_quota_only_raises_the_existing_limit(monkeypatch, current, raise_quota):
    monkeypatch.setattr(init, "query", lambda *args, **kwargs: current)
    db = Database()
    init.ensure_owner_quota(db, 1024)
    assert [statement.strip() for statement, _ in db.commands] == (
        ["ALTER USER ETL_TEST QUOTA 1024M ON DATA"] if raise_quota else []
    )


class Database:
    def __init__(self, *, fail=False):
        self.fail = fail
        self.commands = []
        self.result = []
        self.rows = {}
        self.commits = 0
        self.rollbacks = 0

    def cursor(self):
        return self

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return None

    def execute(self, statement, parameters=None):
        self.commands.append((statement, parameters))
        table = statement.split("FROM ")[-1] if statement.startswith("SELECT") else ""
        self.result = self.rows.get(table, [])
        if self.fail and "INSERT INTO A1_ORACLE_SEED" in statement:
            raise RuntimeError("Ошибка записи ревизии")

    def executemany(self, statement, parameters):
        self.commands.append((statement, parameters))
        table = statement.split()[2]
        self.rows[table] = [tuple(row.values()) for row in parameters]

    def fetchall(self):
        return self.result

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1
        self.rows.clear()


def fixture():
    return json.loads(Path("oracle/fixtures.json").read_text())


def test_fixture_counts_and_file_ids_match_one_to_one():
    data = fixture()["tables"]
    assert len(data["PHONE_CATALOG"]["rows"]) == 50
    files = [row[0] for row in data["USAGE_FILE_HISTORY"]["rows"]]
    events = [row[-1] for row in data["USAGE_DATA_HISTORY"]["rows"]]
    assert len(files) == len(events) == 1000
    assert len(set(files)) == len(set(events)) == 1000
    assert set(files) == set(events)


def test_seed_passes_apostrophe_as_bind_and_commits_revision_with_data():
    database = Database()
    init.load_seed(database, fixture())
    statement, parameters = next(item for item in database.commands if "INSERT INTO PHONE_CATALOG" in item[0])
    assert statement == Path("oracle/sql/seed/phone_catalog.sql").read_text().strip()
    assert parameters[0]["phone_name"] == "Caller's One"
    assert database.commands[-1][1] == {"revision": fixture()["revision"]}
    assert (database.commits, database.rollbacks) == (1, 0)


def test_seed_rolls_back_data_if_revision_insert_fails():
    database = Database(fail=True)
    with pytest.raises(RuntimeError, match="Ошибка записи ревизии"):
        init.load_seed(database, fixture())
    assert (database.commits, database.rollbacks) == (0, 1)
    assert not database.rows


def test_seed_reuses_matching_revision_and_rejects_data_drift():
    database = Database()
    data = fixture()
    init.load_seed(database, data)
    database.rows["A1_ORACLE_SEED"] = [(data["revision"],)]
    init.load_seed(database, data)
    assert database.commits == 1
    database.rows["PHONE_CATALOG"].pop()
    with pytest.raises(RuntimeError, match="PHONE_CATALOG"):
        init.load_seed(database, data)
    assert database.commits == 1


def test_ensure_tables_completes_partially_created_schema():
    class PartialCatalog(Database):
        def __init__(self):
            super().__init__()
            self.created = {"DS_SAMPLE"}

        def execute(self, statement, parameters=None):
            super().execute(statement, parameters)
            if statement.startswith("CREATE TABLE"):
                name = statement.split()[2]
                assert name not in self.created
                self.created.add(name)
            elif parameters and parameters.get("table_name") in self.created:
                if "FROM user_tab_columns" in statement:
                    self.result = [("ID", "NUMBER", None, "N")]
                elif "FROM user_constraints" in statement:
                    self.result = [("P", "ID", None, None, "ENABLED", "VALIDATED")]

    database = PartialCatalog()
    tables = fixture()["tables"]
    init.ensure_tables(database, {name: tables[name] for name in ("DS_SAMPLE", "REF_SAMPLE")})
    assert database.created == {"DS_SAMPLE", "REF_SAMPLE"}
    ddl = [statement.split()[2] for statement, _ in database.commands if statement.startswith("CREATE TABLE")]
    assert ddl == ["REF_SAMPLE"]


def test_tns_alias_keeps_service_and_identity_but_uses_configured_ip(tmp_path):
    (tmp_path / "tnsnames.ora").write_text(
        'myatp_low = (DESCRIPTION=(RETRY_COUNT=20)'
        '(ADDRESS=(PROTOCOL=TCPS)(HOST=localhost)(PORT=1522))'
        '(CONNECT_DATA=(SERVICE_NAME=myatp_low.example))'
        '(SECURITY=(SSL_SERVER_CERT_DN="CN=oracle-test")))\n'
    )
    params = init.connection_params(tmp_path, "wallet", "192.168.1.25", 11522)
    assert (params.host, params.port, params.service_name) == (
        "192.168.1.25", 11522, "myatp_low.example",
    )
    assert params.ssl_server_dn_match and params.ssl_server_cert_dn == "CN=oracle-test"
    assert params.retry_count == 0


@pytest.mark.parametrize("prepared", [False, True])
def test_initial_admin_password_can_be_pending_while_service_is_registered(tmp_path, monkeypatch, prepared):
    if prepared:
        (tmp_path / "connection.json").write_text("{}")

    def docker(command, *args):
        if command == "cp":
            folder = Path(args[-1])
            (folder / "tnsnames.ora").write_text("configured")
            (folder / "ewallet.pem").write_text("wallet")
        return CompletedProcess(args, 0, "running false")

    admin = object()
    connections = iter([None, admin])

    def connect(**kwargs):
        connection = next(connections)
        if connection is None:
            raise init.oracledb.DatabaseError(SimpleNamespace(full_code="ORA-01017"))
        return connection

    monkeypatch.setattr(init, "docker", docker)
    monkeypatch.setattr(init, "connection_params", lambda *args, **kwargs: SimpleNamespace(set=lambda **values: None))
    monkeypatch.setattr(init.oracledb, "connect", connect)
    monkeypatch.setattr(init.time, "sleep", lambda seconds: None)
    credentials = {"admin": "admin", "wallet": "wallet"}
    if prepared:
        with pytest.raises(RuntimeError, match="ORA-01017"):
            init.wait_for_admin("container", tmp_path, "127.0.0.1", 1522, credentials, 60, tmp_path / "wallet", managed=False)
    else:
        connection, _ = init.wait_for_admin("container", tmp_path, "127.0.0.1", 1522, credentials, 60, tmp_path / "wallet", managed=False)
        assert connection is admin



def test_managed_oracle_exports_only_public_transport_files(tmp_path, monkeypatch):
    exported = []

    def docker(*args):
        exported.append(args[1].rsplit("/", 1)[-1])
        return CompletedProcess(args, 0, "")

    monkeypatch.setattr(init, "docker", docker)
    assert init.copy_transport_files("container", tmp_path, managed=True)
    assert exported == ["tnsnames.ora", "adb_container.cert"]
