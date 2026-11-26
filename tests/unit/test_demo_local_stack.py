import hashlib
import stat
from argparse import Namespace

import pytest

from scripts.local_stack import __main__ as stack
from scripts.local_stack.config import save_json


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
    assert set(passwords) == {"partner-a", "partner-b", "operator-read", "operator-trigger"}
    for user in frontend["users"]:
        algorithm, salt, expected = user["passwordHash"].split(":")
        assert algorithm == "scrypt"
        digest = hashlib.scrypt(passwords[user["login"]].encode(), salt=bytes.fromhex(salt),
                                n=32768, r=8, p=3, dklen=64, maxmem=64 * 1024 * 1024)
        assert digest.hex() == expected

    visible_airflow_users = {account["login"] for account in accounts["airflow"]}
    assert visible_airflow_users == {"demo-viewer"}
    assert set(read_json(directory / AIRFLOW_USERS)) == {"admin", "demo-viewer", "bff-reader", "bff-trigger"}
    role_by_login = {u["login"]: set(u["permissions"]) for u in frontend["users"]}
    assert role_by_login["operator-read"] == {"airflow.read", "reports.read_all"}
    assert role_by_login["operator-trigger"] == {"airflow.trigger"}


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
        return {"data": [], "db_elapsed_ms": 0}, {}

    monkeypatch.setattr(demo, "frontend_request", request)
    accounts = {"frontend": [{"login": login, "password": "fixture"} for login in (*demo.PARTNER_USERS, demo.VIEWER)]}
    assert demo.ready_frontend(None, 3000, accounts)
    assert checked == [("partner-a", "app/partner-files"), ("partner-b", "app/partner-files"),
                       ("operator-read", "airflow/runs?limit=1")]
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
