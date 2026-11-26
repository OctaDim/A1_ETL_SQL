"""Read the private configuration supplied by the developer."""

import json
import os
import re
import stat

from oracle.launcher import SECRET_NAMES, valid_password, write_private

TOKEN = re.compile(r"[A-Za-z0-9_-]{32,128}")
ORACLE_FILE = "oracle.json"
API_FILE = "api-tokens.json"
AIRFLOW_USERS = "airflow-passwords.json"
AIRFLOW_KEYS = "airflow-keys.json"
AIRFLOW_USER = "admin"
DEMO_ADMINISTRATOR = "administrator-a1"
DEMO_ADMINISTRATOR_PASSWORD = "TestPassAdmin-1"
DEMO_OPERATOR = "specialist-a1"
DEMO_OPERATOR_PASSWORD = "TestPassSpec-1"
API_FIELDS = ("partner_upload_token", "partner_read_token")
KEY_FIELDS = ("airflow_api_secret", "airflow_jwt_secret", "airflow_fernet_key")
DEMO_AIRFLOW_ROLES = {DEMO_ADMINISTRATOR: "admin", DEMO_OPERATOR: "admin", "bff-reader": "viewer",
                      "bff-trigger": "user"}
CREDENTIAL_FILES = {
    ORACLE_FILE: SECRET_NAMES,
    API_FILE: API_FIELDS,
    AIRFLOW_USERS: (AIRFLOW_USER,),
    AIRFLOW_KEYS: KEY_FIELDS,
}


def owned_directory(path, *, restrict=False):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise ValueError(f"Каталог должен принадлежать вам: {path}")
    if info.st_mode & 0o077:
        if not restrict:
            raise ValueError(f"Каталог должен быть приватным (0700): {path}")
        path.chmod(0o700)
    return path


def private_file(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError(f"Файл должен принадлежать вам и быть приватным (0600): {path}")


def read_json(path):
    private_file(path)
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (UnicodeError, ValueError):
        raise ValueError(f"Некорректный JSON в файле: {path}") from None


def save_json(path, data):
    write_private(path, json.dumps(data, indent=2) + "\n")


def valid_value(filename, key, value):
    if filename == ORACLE_FILE:
        return valid_password(value, key)
    if filename == AIRFLOW_USERS:
        return isinstance(value, str) and 12 <= len(value) <= 128 and value.isprintable()
    if key == "airflow_fernet_key":
        return isinstance(value, str) and bool(re.fullmatch(r"[A-Za-z0-9_-]{43}=", value))
    return isinstance(value, str) and bool(TOKEN.fullmatch(value))


def read_credentials(directory, oracle_state, *, demo=False):
    credentials = {}
    errors = []
    files = {**CREDENTIAL_FILES, AIRFLOW_USERS: tuple(DEMO_AIRFLOW_ROLES)} if demo else CREDENTIAL_FILES
    for filename, fields in files.items():
        path = directory / filename
        try:
            data = read_json(path)
            if filename == AIRFLOW_USERS and stat.S_IMODE(path.stat().st_mode) != 0o600:
                raise ValueError(f"Для входа в Airflow требуются права 0600: {path}")
            if not isinstance(data, dict):
                raise ValueError(f"В файле требуется объект JSON: {path}")
        except FileNotFoundError:
            errors.append(f"Скопируйте файл {path}")
            continue
        except ValueError as error:
            errors.append(str(error))
            continue

        missing = [key for key in fields if key not in data]
        invalid = [key for key in fields if key in data and not valid_value(filename, key, data[key])]
        if missing:
            errors.append(f"{path}: добавьте поля {', '.join(missing)}")
        if invalid:
            errors.append(f"{path}: исправьте формат полей {', '.join(invalid)}")
        allowed = {*fields, "partners"} if demo and filename == API_FILE else set(fields)
        if data.keys() - allowed:
            errors.append(f"{path}: удалите неизвестные поля")
        credentials[filename] = data
    if errors:
        raise ValueError("Проверьте приватные настройки в " + str(directory) + "\n" + "\n".join(errors))
    tokens = credentials[API_FILE]
    if tokens[API_FIELDS[0]] == tokens[API_FIELDS[1]]:
        raise ValueError(f"В {directory / API_FILE} нужны разные токены загрузки и чтения")

    legacy = oracle_state / "credentials.json"
    if legacy.exists() or legacy.is_symlink():
        values = read_json(legacy)
        if not isinstance(values, dict) or any(
            credentials[ORACLE_FILE].get(key) != value for key, value in values.items()
        ):
            raise ValueError(f"Пароли в {directory / ORACLE_FILE} должны совпадать со старым профилем {legacy}")
    return credentials
