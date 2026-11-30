import socket
from argparse import Namespace

import pytest

from scripts.local_stack.config import (
    AIRFLOW_KEYS, AIRFLOW_USERS, API_FILE, CREDENTIAL_FILES, ORACLE_FILE, read_credentials, save_json,
)
from scripts.local_stack.__main__ import airflow_environment, port_available, values_for_ports


def supplied_credentials(directory):
    data = {
        ORACLE_FILE: {role: "ExamplePw123" for role in CREDENTIAL_FILES[ORACLE_FILE]},
        AIRFLOW_USERS: {"admin": "Example local password"},
        API_FILE: {"partner_upload_token": "a" * 32, "partner_read_token": "b" * 32},
        AIRFLOW_KEYS: {
            "airflow_api_secret": "c" * 32,
            "airflow_jwt_secret": "d" * 32,
            "airflow_fernet_key": "e" * 43 + "=",
        },
    }
    for file, value in data.items():
        save_json(directory / file, value)
    return data


def test_preplaced_credentials_are_read_without_file_changes(tmp_path):
    data = supplied_credentials(tmp_path)
    before = {file.name: (file.read_bytes(), file.stat().st_mtime_ns) for file in tmp_path.iterdir()}
    state = tmp_path / "oracle-state"
    assert read_credentials(tmp_path, state) == read_credentials(tmp_path, state) == data
    assert {file.name: (file.read_bytes(), file.stat().st_mtime_ns) for file in tmp_path.iterdir()} == before


def test_missing_files_and_fields_are_reported_without_writing_secrets(tmp_path):
    supplied = tmp_path / API_FILE
    save_json(supplied, {"partner_upload_token": "a" * 32})
    before = supplied.read_bytes()
    with pytest.raises(ValueError) as error:
        read_credentials(tmp_path, tmp_path / "oracle-state")
    for name in (ORACLE_FILE, AIRFLOW_USERS, AIRFLOW_KEYS, "partner_read_token"):
        assert name in str(error.value)
    assert "a" * 32 not in str(error.value)
    assert list(tmp_path.iterdir()) == [supplied]
    assert supplied.read_bytes() == before


def test_shared_permissions_and_invalid_fields_are_rejected_without_printing_values(tmp_path):
    data = supplied_credentials(tmp_path)
    (tmp_path / API_FILE).chmod(0o644)
    data[ORACLE_FILE]["owner"] = 'ExamplePassword123"'
    save_json(tmp_path / ORACLE_FILE, data[ORACLE_FILE])
    with pytest.raises(ValueError) as error:
        read_credentials(tmp_path, tmp_path / "oracle-state")
    assert "0600" in str(error.value)
    assert "owner" in str(error.value)
    assert "ExamplePassword123" not in str(error.value)


def test_legacy_oracle_must_keep_the_same_database_passwords(tmp_path):
    data = supplied_credentials(tmp_path)
    state = tmp_path / "one-to-one"
    state.mkdir()
    legacy = state / "credentials.json"
    save_json(legacy, {"admin": "ExistingPassword321"})
    before = legacy.read_bytes()
    with pytest.raises(ValueError, match="должны совпадать"):
        read_credentials(tmp_path, state)
    assert legacy.read_bytes() == before
    save_json(legacy, {"admin": data[ORACLE_FILE]["admin"]})
    assert read_credentials(tmp_path, state) == data


def test_conflicting_port_error_includes_port_number():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        with pytest.raises(RuntimeError, match=f"127.0.0.1:{port}"):
            port_available("API", port)


def test_default_ports_and_persisted_port_overrides(tmp_path):
    path = tmp_path / "ports.json"
    args = Namespace(oracle_port=None, api_port=None, airflow_port=None)
    assert values_for_ports(path, args, {}) == {"oracle": 1522, "api": 8000, "airflow": 8080}
    save_json(path, {"oracle": 11522, "api": 18000, "airflow": 18080})
    assert values_for_ports(path, args, {}) == {"oracle": 11522, "api": 18000, "airflow": 18080}
    args.api_port = 18001
    with pytest.raises(ValueError, match="18000"):
        values_for_ports(path, args, {})



def test_airflow_execution_api_bypasses_proxy_on_loopback(tmp_path):
    settings = supplied_credentials(tmp_path)
    env = airflow_environment(
        tmp_path, tmp_path, {"HTTPS_PROXY": "http://proxy.example", "no_proxy": "internal.example"},
        settings[AIRFLOW_KEYS], 18080,
    )
    assert env["no_proxy"] == env["NO_PROXY"] == "internal.example,127.0.0.1"
    assert env["AIRFLOW__CORE__EXECUTION_API_SERVER_URL"] == "http://127.0.0.1:18080/execution/"
