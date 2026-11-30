import hashlib
import stat
from argparse import Namespace

import pytest

from scripts.local_stack import __main__ as stack
from scripts.local_stack.config import save_json


def test_demo_defaults_to_the_documented_frontend_url(tmp_path):
    options = Namespace(demo=True, oracle_port=None, api_port=None, airflow_port=None, frontend_port=None)

    ports = stack.values_for_ports(tmp_path / "ports.json", options, {})

    assert stack.local_url(ports["frontend"]) + "/" == "http://127.0.0.1:3000/"


def test_demo_reserves_a_persisted_frontend_port(tmp_path):
    ports_file = tmp_path / "ports.json"
    options = Namespace(demo=True, oracle_port=None, api_port=None, airflow_port=None, frontend_port=3003)

    assert stack.values_for_ports(ports_file, options, {})["frontend"] == 3003

    save_json(ports_file, stack.values_for_ports(ports_file, options, {}))
    options.frontend_port = None
    assert stack.values_for_ports(ports_file, options, {})["frontend"] == 3003

    options.frontend_port = 3004
    with pytest.raises(ValueError, match="3003"):
        stack.values_for_ports(ports_file, options, {})


def test_demo_port_conflict_leaves_existing_setup_untouched(tmp_path):
    options = Namespace(demo=True, oracle_port=3000, api_port=None, airflow_port=None, frontend_port=3000)

    with pytest.raises(ValueError, match="3000"):
        stack.values_for_ports(tmp_path / "ports.json", options, {})


def test_ordinary_mode_does_not_accept_a_frontend_port(tmp_path):
    options = Namespace(demo=False, oracle_port=None, api_port=None, airflow_port=None, frontend_port=3000)

    with pytest.raises(ValueError, match="--demo"):
        stack.values_for_ports(tmp_path / "ports.json", options, {})


@pytest.fixture
def demo_paths(tmp_path):
    local = tmp_path / ".local"
    local.mkdir(mode=0o700)
    state = local / "stack"
    state.mkdir(mode=0o700)
    return local / "secrets", tmp_path / ".oracle-local", state


def test_demo_publishes_private_credentials_for_two_distinct_partners(demo_paths):
    from scripts.local_stack.config import AIRFLOW_USERS, API_FILE, read_json
    from scripts.local_stack.demo import (
        API_AUTH_FILE, DEMO_PROFILE, FRONTEND_ACCOUNTS, FRONTEND_CONFIG, PARTNER_USERS,
        prepare_demo_credentials,
    )

    directory, _, _ = demo_paths
    prepare_demo_credentials(*demo_paths)
    assert stat.S_IMODE(directory.stat().st_mode) == 0o700
    assert all(stat.S_IMODE(path.stat().st_mode) == 0o600 for path in directory.iterdir())
    assert (directory / DEMO_PROFILE).is_file()

    frontend = read_json(directory / FRONTEND_CONFIG)
    accounts = read_json(directory / FRONTEND_ACCOUNTS)
    api_tokens = read_json(directory / API_FILE)
    auth = read_json(directory / API_AUTH_FILE)
    assert set(frontend["partners"]) == set(PARTNER_USERS.values())
    api_pairs = {(item["partner_id"], item["permissions"][0]): item["token_sha256"] for item in auth}
    assert len(set(api_pairs.values())) == 4
    for name, tokens in frontend["partners"].items():
        for role, field in (("read", "readToken"), ("upload", "uploadToken")):
            digest = hashlib.sha256(tokens[field].encode()).hexdigest()
            assert api_pairs[(name, role)] == digest
            assert api_tokens["partners"][name]["partner_" + role + "_token"] == tokens[field]

    passwords = {entry["login"]: entry["password"] for entry in accounts["frontend"]}
    assert passwords == {
        "administrator-a1": "TestPassAdmin-1", "specialist-a1": "TestPassSpec-1",
        "partner-111": "TestPassword-111", "partner-333": "TestPassword-222",
    }
    assert list(passwords) == ["administrator-a1", "specialist-a1", "partner-111", "partner-333"]
    assert [entry["description"] for entry in accounts["frontend"]] == [
        "Администратор А1 (Тестовый)", "Специалист А1 (Тестовый)", "Партнёр A1 (Тестовый)", "Партнёр A1 (Тестовый)",
    ]
    for user in frontend["users"]:
        algorithm, salt, expected = user["passwordHash"].split(":")
        assert algorithm == "scrypt"
        digest = hashlib.scrypt(passwords[user["login"]].encode(), salt=bytes.fromhex(salt),
                                n=32768, r=8, p=3, dklen=64, maxmem=64 * 1024 * 1024)
        assert digest.hex() == expected

    visible_airflow_users = {account["login"] for account in accounts["airflow"]}
    assert visible_airflow_users == {"administrator-a1", "specialist-a1"}
    airflow = read_json(directory / AIRFLOW_USERS)
    assert set(airflow) == {*visible_airflow_users, "bff-reader", "bff-trigger"}
    assert {name: airflow[name] for name in visible_airflow_users} == {
        name: passwords[name] for name in visible_airflow_users
    }
    role_by_login = {u["login"]: set(u["permissions"]) for u in frontend["users"]}
    assert role_by_login["specialist-a1"] == {"airflow.read", "reports.read_all", "airflow.trigger"}
    assert role_by_login["administrator-a1"] == {
        *role_by_login["specialist-a1"], "partner.upload_all", "services.admin_links",
    }


@pytest.mark.parametrize("version", [1, 2, 3, 4])
def test_legacy_demo_migration_keeps_service_credentials(demo_paths, version):
    from scripts.local_stack import demo
    from scripts.local_stack.config import AIRFLOW_KEYS, AIRFLOW_USERS, API_FILE, ORACLE_FILE, read_json

    directory, _, _ = demo_paths
    original = demo.prepare_demo_credentials(*demo_paths)
    frontend = original[demo.FRONTEND_CONFIG]
    airflow = {key: value for key, value in original[AIRFLOW_USERS].items() if key not in demo.DEMO_STAFF}
    legacy_login = {1: "operator-read", 4: "specialist-a1"}.get(version, "operator-a1")
    save_json(directory / demo.FRONTEND_CONFIG, {**frontend, "users": [{"login": legacy_login}]})
    save_json(directory / demo.FRONTEND_ACCOUNTS, {"frontend": [], "airflow": []})
    legacy_users = {"demo-viewer": "synthetic-legacy", "admin": "synthetic-legacy"} if version == 1 else {
        legacy_login: "synthetic-legacy",
    }
    save_json(directory / AIRFLOW_USERS, {**airflow, **legacy_users})
    save_json(directory / demo.DEMO_PROFILE, {"profile": "demo", "version": version})

    updated = demo.prepare_demo_credentials(*demo_paths)
    assert read_json(directory / demo.DEMO_PROFILE) == demo.DEMO_MARKER
    assert {user["login"] for user in updated[demo.FRONTEND_CONFIG]["users"]} == {
        "administrator-a1", "partner-111", "partner-333", "specialist-a1",
    }
    assert set(updated[AIRFLOW_USERS]) == {*demo.DEMO_STAFF, "bff-reader", "bff-trigger"}
    assert updated[demo.FRONTEND_CONFIG]["partners"] == frontend["partners"]
    assert updated[demo.FRONTEND_CONFIG]["airflow"] == frontend["airflow"]
    for filename in (ORACLE_FILE, API_FILE, demo.API_AUTH_FILE, AIRFLOW_KEYS):
        assert updated[filename] == original[filename]


@pytest.mark.parametrize("version", (5, 6, 7))
def test_demo_migration_updates_roles_without_changing_credentials(demo_paths, version):
    from scripts.local_stack import demo
    from scripts.local_stack.config import AIRFLOW_KEYS, AIRFLOW_USERS, API_FILE, ORACLE_FILE, read_json

    directory, _, _ = demo_paths
    current = demo.prepare_demo_credentials(*demo_paths)
    config = current[demo.FRONTEND_CONFIG]
    if version == 5:
        old_users = [{**user, "permissions": [right for right in user["permissions"] if right != "services.admin_links"]}
                     for user in config["users"]]
        save_json(directory / demo.FRONTEND_CONFIG, {**config, "users": old_users})
        old_labels = {
            "administrator-a1": "Администратор А1", "specialist-a1": "Специалист А1",
            "partner-111": "Тестовый партнёр 1", "partner-333": "Тестовый партнёр 2",
        }
    elif version == 6:
        old_labels = {"partner-111": "Партнёр 1 (Тестовый)", "partner-333": "Партнёр 2 (Тестовый)"}
    else:
        old_labels = dict.fromkeys(demo.PARTNER_USERS, "Партнёр (Тестовый)")
    save_json(directory / demo.FRONTEND_ACCOUNTS, {
        group: [{**account, "description": old_labels.get(account["login"], account["description"])}
                for account in accounts]
        for group, accounts in current[demo.FRONTEND_ACCOUNTS].items()
    })
    save_json(directory / demo.DEMO_PROFILE, {"profile": "demo", "version": version})

    updated = demo.prepare_demo_credentials(*demo_paths)
    assert read_json(directory / demo.DEMO_PROFILE) == demo.DEMO_MARKER
    assert updated[demo.FRONTEND_CONFIG] == config
    assert [user["login"] for user in config["users"] if "services.admin_links" in user["permissions"]] == [
        "administrator-a1",
    ]
    for filename in (ORACLE_FILE, API_FILE, demo.API_AUTH_FILE, AIRFLOW_USERS, AIRFLOW_KEYS, demo.FRONTEND_ACCOUNTS):
        assert updated[filename] == current[filename]


def test_demo_oracle_quotes_the_name_and_checks_the_ddl_password():
    from scripts.local_stack.demo_oracle import password_statement

    assert password_statement("CREATE", "specialist-a1", "DemoExample-a1:") == (
        'CREATE USER "specialist-a1" IDENTIFIED BY "DemoExample-a1:"'
    )
    assert password_statement("ALTER", "specialist-a1", "DemoExample-a1:") == (
        'ALTER USER "specialist-a1" IDENTIFIED BY "DemoExample-a1:"'
    )
    with pytest.raises(ValueError, match="Недопустимый формат"):
        password_statement("CREATE", "administrator-a1", 'DemoExample"a1:')


def test_demo_csv_resumes_without_republishing_existing_files(tmp_path, monkeypatch):
    from collections import Counter, defaultdict
    from dataclasses import replace
    from datetime import datetime
    from decimal import Decimal

    from a1_service.calls import validate_calls
    from scripts.local_stack import demo_fixtures

    receipts = {}
    across_midnight = iter((datetime(2026, 11, 26, 20, 59, 59), datetime(2026, 11, 26, 21)))
    monkeypatch.setattr(demo_fixtures, "utc_now", lambda: next(across_midnight, datetime(2026, 11, 26, 21)))

    def register(_pool, metadata):
        file_id = metadata["file_id"]
        if len(receipts) == 7 and file_id not in receipts:
            raise OSError("test registration error")
        receipts[file_id] = metadata

    monkeypatch.setattr(demo_fixtures, "register", register)
    with pytest.raises(OSError, match="registration"):
        demo_fixtures.seed(tmp_path, None)
    published = {path.parent.name: path.read_bytes() for path in tmp_path.glob("*/payload")}
    assert len(published) == 8

    monkeypatch.setattr(demo_fixtures, "register", lambda _pool, row: receipts.setdefault(row["file_id"], row))
    demo_fixtures.seed(tmp_path, None)
    demo_fixtures.seed(tmp_path, None)
    assert Counter(row["partner_id"] for row in receipts.values()) == {"local-demo": 15, "local-demo-b": 10}
    assert len(list(tmp_path.glob("*/payload"))) == 25
    for file_id, content in published.items():
        assert (tmp_path / file_id / "payload").read_bytes() == content
    reports = defaultdict(dict)
    by_receipt = defaultdict(list)
    charge_files = defaultdict(dict)
    for file_id, row in receipts.items():
        with (tmp_path / file_id / "payload").open("rb") as stream:
            index = int(row["filename"].rsplit("-", 1)[1].split(".")[0])
            validation = validate_calls(stream, partner=True)
            reports[row["partner_id"]][index] = validation.quality()
            by_receipt[row["partner_id"]].append((datetime.fromisoformat(row["received_at"]), index))
        if index in (1, 2):
            charge_files[row["partner_id"]][index] = (
                row["received_at"], {call.call_id: call for call in validation.accepted},
            )
        summary = validation.summary()
        file_count = 15 if row["partner_id"] == "local-demo" else 10
        if index == 7:
            assert summary == []
        else:
            assert len(summary) == (150 if index == file_count else 50)
            assert len({call.call_id for call in validation.accepted}) == len(validation.accepted)
            assert all(call.status == "completed" for call in validation.accepted)
            assert any(item["successful_calls"] == 2 and item["cost"] == Decimal("3.75") for item in summary)
            if index < file_count - 1:
                assert validation.quality()["rejected"] > 0
        assert row["upload_complete"] == 1
    quality = [report for files in reports.values() for report in files.values()]
    assert sum(report["rejected"] == 0 and report["file_error"] is None for report in quality) == 4
    for partner_id, files in reports.items():
        last = max(files)
        assert [index for _, index in sorted(by_receipt[partner_id])[-2:]] == [last - 1, last]
        assert files[last - 1] == {"rows": 55, "accepted": 55, "rejected": 0, "reasons": {}, "file_error": None}
        assert files[last] == {"rows": 165, "accepted": 165, "rejected": 0, "reasons": {}, "file_error": None}
        assert files[2]["accepted"] == 56
        assert files[2]["reasons"] == {"missing_duration_sec": 1, "missing_cost": 1}
        assert files[3]["reasons"] == {"negative_duration_sec": 1, "negative_cost": 1}
        assert files[4]["reasons"] == {"duplicate_call_id": 1}
        assert files[5]["reasons"] == {"conflicting_call_id": 2}
        assert set(files[6]["reasons"]) == {
            "invalid_start_time", "invalid_duration_sec", "invalid_cost", "invalid_status", "invalid_column_count",
            "missing_call_id", "missing_subscriber_id", "invalid_call_id", "invalid_subscriber_id",
        }
        assert files[7]["file_error"] == "invalid_header"
        assert files[8]["file_error"] == "truncated_row" and files[8]["accepted"] == 56
        assert set(files[8]["reasons"]) == {"invalid_csv_syntax", "invalid_utf8", "truncated_row"}
    for files in charge_files.values():
        original_received, original = files[1]
        correction_received, correction = files[2]
        assert datetime.fromisoformat(original_received) < datetime.fromisoformat(correction_received)
        shared_ids = original.keys() & correction.keys()
        assert len(shared_ids) == 5
        for call_id in shared_ids:
            assert original[call_id].cost == Decimal("1.25")
            assert correction[call_id].cost == Decimal("2.75")
            assert replace(correction[call_id], cost=Decimal("1.25")) == original[call_id]


def test_manual_csv_examples_have_one_valid_file_and_cover_validation_errors(tmp_path, monkeypatch):
    from a1_service.calls import validate_calls
    from scripts import generate_partner_csv

    files = sorted(generate_partner_csv.DESTINATION.glob("*.csv"))
    monkeypatch.setattr(generate_partner_csv, "DESTINATION", tmp_path)
    generate_partner_csv.main()
    assert {path.name: path.read_bytes() for path in files} == {
        path.name: path.read_bytes() for path in tmp_path.glob("*.csv")
    }
    reports = {}
    for path in files:
        with path.open("rb") as stream:
            reports[path.name] = validate_calls(stream, partner=True).quality()
    assert len(reports) == 10
    valid = [name for name, report in reports.items() if not report["rejected"] and not report["file_error"]]
    assert valid == ["01-valid-10.csv"]
    assert reports[valid[0]]["accepted"] == 10
    reasons = {reason for report in reports.values() for reason in report["reasons"]}
    reasons.update(report["file_error"] for report in reports.values() if report["file_error"])
    assert reasons == {
        "invalid_header", "truncated_row", "invalid_csv_syntax", "invalid_utf8", "invalid_column_count",
        "missing_call_id", "invalid_call_id", "missing_subscriber_id", "invalid_subscriber_id", "invalid_start_time",
        "missing_duration_sec", "negative_duration_sec", "invalid_duration_sec",
        "missing_cost", "negative_cost", "invalid_cost", "invalid_status", "duplicate_call_id", "conflicting_call_id",
    }


def test_demo_reuses_its_credentials_and_reports_missing_inputs(demo_paths):
    from scripts.local_stack.demo import FRONTEND_ACCOUNTS, prepare_demo_credentials

    directory, _, _ = demo_paths
    prepare_demo_credentials(*demo_paths)

    def snapshot():
        return {path.name: (hashlib.sha256(path.read_bytes()).digest(), path.stat().st_mtime_ns)
                for path in directory.iterdir()}

    before = snapshot()
    prepare_demo_credentials(*demo_paths)
    assert snapshot() == before

    (directory / FRONTEND_ACCOUNTS).unlink()
    with pytest.raises(FileNotFoundError, match=FRONTEND_ACCOUNTS):
        prepare_demo_credentials(*demo_paths)
    assert snapshot().keys() == before.keys() - {FRONTEND_ACCOUNTS}


def test_demo_refuses_to_adopt_a_manual_profile_or_oracle_data(demo_paths):
    from scripts.local_stack.demo import check_profile, prepare_demo_credentials

    directory, oracle_state, state = demo_paths
    directory.mkdir(mode=0o700)
    manual = directory / "api-tokens.json"
    manual.write_text("{}")
    with pytest.raises(ValueError, match="ручной профиль"):
        prepare_demo_credentials(*demo_paths)
    assert manual.read_text() == "{}"
    manual.unlink()
    oracle_state.mkdir(mode=0o700)
    with pytest.raises(ValueError, match="чистый клон"):
        prepare_demo_credentials(*demo_paths)
    oracle_state.rmdir()

    prepare_demo_credentials(*demo_paths)
    with pytest.raises(ValueError, match=r"с --demo"):
        check_profile(directory, oracle_state, state, demo=False)


def test_demo_failure_before_publish_does_not_leave_a_partial_profile(demo_paths, monkeypatch):
    from scripts.local_stack import demo

    directory, _, _ = demo_paths

    def fail_on_auth(path, value):
        if path.name == demo.API_AUTH_FILE:
            raise OSError("искусственный отказ записи")
        save_json(path, value)

    monkeypatch.setattr(demo, "save_json", fail_on_auth)
    with pytest.raises(OSError, match="искусственный отказ"):
        demo.prepare_demo_credentials(*demo_paths)
    assert not directory.exists()
    assert not list(directory.parent.glob(".demo-secrets-*"))


def test_demo_replaces_inferred_token_file_with_hashed_partner_registry(tmp_path, monkeypatch):
    from scripts.local_stack.demo import API_AUTH_FILE

    monkeypatch.setattr(stack, "ROOT", tmp_path)
    monkeypatch.setenv("A1_API_AUTH_FILE", "/external/auth.json")
    monkeypatch.setenv("A1_API_TOKENS_FILE", "/external/tokens.json")

    demo_env = stack.runtime_environment(tmp_path, tmp_path, demo=True)
    assert "A1_API_TOKENS_FILE" not in demo_env
    assert demo_env["A1_API_AUTH_FILE"] == str(tmp_path / API_AUTH_FILE)

    normal_env = stack.runtime_environment(tmp_path, tmp_path)
    assert "A1_API_AUTH_FILE" not in normal_env
    assert normal_env["A1_API_TOKENS_FILE"] == str(tmp_path / "api-tokens.json")


def test_demo_readiness_uses_the_frontend_to_check_distinct_partners_and_airflow(monkeypatch):
    from scripts.local_stack import demo

    current_session = None
    checked = []

    def request(opener, origin, endpoint, **kwargs):
        nonlocal current_session
        assert origin == "http://127.0.0.1:3000"
        if endpoint == "session":
            return {"demo": True}, {}
        if endpoint == "login":
            assert current_session is None
            current_session = kwargs["data"]["login"]
            return {"user": {"login": current_session}}, {"Set-Cookie": "a1_session=fake; HttpOnly; Path=/"}
        assert kwargs["cookie"] == "a1_session=fake"
        if endpoint == "logout":
            assert kwargs["method"] == "POST"
            current_session = None
            return None, {}
        checked.append((current_session, endpoint))
        if endpoint == "airflow/runs?limit=1":
            return {"runs": []}, {}
        if endpoint == "partners":
            return {"uploadPartners": list(demo.PARTNER_USERS.values())}, {}
        return {"data": [], "db_elapsed_ms": 0}, {}

    monkeypatch.setattr(demo, "frontend_request", request)
    accounts = {"frontend": [{"login": login, "password": "fixture"} for login in (*demo.PARTNER_USERS, *demo.DEMO_STAFF)]}
    assert demo.ready_frontend(None, 3000, accounts)
    assert checked == [("partner-111", "app/partner-files"), ("partner-333", "app/partner-files"),
                       ("specialist-a1", "airflow/runs?limit=1"), ("administrator-a1", "partners")]
    assert current_session is None


def test_frontend_reuses_installed_dependencies_and_build_until_source_changes(tmp_path, monkeypatch):
    from scripts.local_stack import demo

    frontend = tmp_path / "frontend"
    source = frontend / "src"
    source.mkdir(parents=True)
    page = source / "page.tsx"
    page.write_text("before")
    for name in ("package.json", "package-lock.json", "tsconfig.json"):
        (frontend / name).write_text("{}")
    (frontend / "config").mkdir()
    (frontend / "config" / "frontend-access.json").write_text("{}")
    (tmp_path / "config").mkdir()
    etl_config = tmp_path / "config" / "partner-etl.json"
    etl_config.write_text('{"upload_parallelism": 2}')
    local = tmp_path / ".local"
    local.mkdir(mode=0o700)
    bin_dir = tmp_path / "node" / "bin"
    bin_dir.mkdir(parents=True)
    (bin_dir / "node").touch()
    (bin_dir / "npm").touch()

    monkeypatch.setattr(demo, "ROOT", tmp_path)
    monkeypatch.setattr(demo, "FRONTEND", frontend)
    monkeypatch.setattr(demo.subprocess, "run",
                        lambda *args, **kwargs: Namespace(stdout=str(bin_dir), returncode=0))
    monkeypatch.setattr(demo.subprocess, "check_output", lambda *args, **kwargs: "v24.17.0")

    calls = []

    def run_logged(cmd, log, *, env, label):
        assert env["npm_config_cache"] == str(local / "cache" / "npm")
        action = cmd[-1]
        calls.append(action)
        if action == "ci":
            tools = frontend / "node_modules" / ".bin"
            tools.mkdir(parents=True)
            (tools / "next").touch()
        else:
            (frontend / ".next").mkdir(exist_ok=True)
            (frontend / ".next" / "BUILD_ID").touch()

    def log_path(name):
        return tmp_path / (name + ".log")

    env = demo.frontend_build_environment(local, {"PATH": "/usr/bin", "NEXT_PUBLIC_DO_NOT_BIND": "secret"})
    assert "NEXT_PUBLIC_DO_NOT_BIND" not in env
    assert demo.prepare_frontend(local, env, log_path, run_logged)[0] == bin_dir / "node"
    assert demo.prepare_frontend(local, env, log_path, run_logged)[0] == bin_dir / "node"
    assert calls == ["ci", "build"]

    page.write_text("after")
    demo.prepare_frontend(local, env, log_path, run_logged)
    assert calls == ["ci", "build", "build"]

    etl_config.write_text('{"upload_parallelism": 10}')
    demo.prepare_frontend(local, env, log_path, run_logged)
    assert calls == ["ci", "build", "build", "build"]


def test_demo_rejects_mismatched_airflow_trigger_credentials(demo_paths):
    from scripts.local_stack.config import read_json
    from scripts.local_stack.demo import FRONTEND_CONFIG, prepare_demo_credentials

    directory, _, _ = demo_paths
    prepare_demo_credentials(*demo_paths)
    config = read_json(directory / FRONTEND_CONFIG)
    config["airflow"]["trigger"]["password"] = "wrong_synthetic_password"
    save_json(directory / FRONTEND_CONFIG, config)

    with pytest.raises(ValueError, match="Служебные настройки Airflow"):
        prepare_demo_credentials(*demo_paths)


def test_demo_frontend_excludes_process_proxy_overrides(demo_paths):
    from scripts.local_stack.demo import frontend_environment

    directory, _, _ = demo_paths
    runtime = frontend_environment(directory.parent, directory, {
        "https_proxy": "http://proxy.example",
        "HTTP_PROXY": "http://proxy.example",
        "ALL_PROXY": "http://proxy.example",
        "NODE_USE_ENV_PROXY": "1",
        "NODE_OPTIONS": "--use-env-proxy",
        "PATH": "/usr/bin",
    }, {"frontend": 13000, "api": 18000, "airflow": 18080})
    assert runtime["PATH"] == "/usr/bin"
    assert not {"https_proxy", "HTTP_PROXY", "ALL_PROXY", "NODE_USE_ENV_PROXY", "NODE_OPTIONS"} & runtime.keys()
