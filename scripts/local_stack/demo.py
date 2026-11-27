"""Prepare and verify the private, loopback-only frontend demo profile."""

import hashlib
import json
import os
import secrets
import subprocess
from base64 import urlsafe_b64encode
from datetime import datetime, timedelta
from http.cookies import SimpleCookie
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import Request
from zoneinfo import ZoneInfo

from oracle.launcher import ROOT, SECRET_NAMES, generate_password, write_private

from .config import (
    AIRFLOW_KEYS, AIRFLOW_USERS, API_FILE, DEMO_ADMINISTRATOR, DEMO_ADMINISTRATOR_PASSWORD,
    DEMO_OPERATOR, DEMO_OPERATOR_PASSWORD, ORACLE_FILE, owned_directory, read_credentials, read_json, save_json,
)

DEMO_PROFILE = "demo-profile.json"
API_AUTH_FILE = "api-auth.json"
FRONTEND_CONFIG = "frontend-services.json"
FRONTEND_ACCOUNTS = "frontend-test-users.json"
FRONTEND = ROOT / "frontend"
DEMO_MARKER = {"profile": "demo", "version": 8}
LEGACY_DEMO_MARKERS = tuple({"profile": "demo", "version": version} for version in range(1, DEMO_MARKER["version"]))
PARTNER_USERS = {"partner-111": "local-demo", "partner-333": "local-demo-b"}
BFF_AIRFLOW_USERS = {"read": "bff-reader", "trigger": "bff-trigger"}
# Published fixtures for the loopback demo only. Service credentials are generated separately.
DEMO_PASSWORDS = {
    DEMO_ADMINISTRATOR: DEMO_ADMINISTRATOR_PASSWORD, DEMO_OPERATOR: DEMO_OPERATOR_PASSWORD,
    "partner-111": "TestPassword-111", "partner-333": "TestPassword-222",
}
DEMO_STAFF = (DEMO_ADMINISTRATOR, DEMO_OPERATOR)
DEMO_ROLE_LABELS = {
    DEMO_ADMINISTRATOR: "Администратор А1 (Тестовый)",
    DEMO_OPERATOR: "Специалист А1 (Тестовый)",
    **dict.fromkeys(PARTNER_USERS, "Партнёр A1 (Тестовый)"),
}
ADMIN_LINKS = "services.admin_links"


def check_profile(directory, oracle_state, stack, *, demo):
    marker = directory / DEMO_PROFILE
    if directory.is_symlink():
        raise ValueError(f"Приватная папка должна принадлежать этому клону: {directory}")
    if marker.exists() or marker.is_symlink():
        owned_directory(directory)
        document = read_json(marker)
        if document not in (DEMO_MARKER, *LEGACY_DEMO_MARKERS):
            raise ValueError("Маркер демонстрационного профиля повреждён")
        if not demo:
            raise ValueError("Этот клон использует демонстрационный профиль. Запустите с --demo")
        return document["version"]

    if demo and (
        (directory.is_dir() and any(directory.iterdir()))
        or oracle_state.exists()
        or oracle_state.is_symlink()
        or (stack / "ports.json").exists()
    ):
        raise ValueError("У клона уже есть ручной профиль или данные. Для --demo используйте отдельный чистый клон")
    return False


def password_hash(password):
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=32768, r=8, p=3, dklen=64,
                            maxmem=64 * 1024 * 1024)
    return f"scrypt:{salt.hex()}:{digest.hex()}"


def demo_logins():
    staff_permissions = ["reports.read_all", "airflow.read", "airflow.trigger"]
    accounts = [
        (DEMO_ADMINISTRATOR, None, ["partner.upload_all", *staff_permissions, ADMIN_LINKS],
         DEMO_ROLE_LABELS[DEMO_ADMINISTRATOR]),
        (DEMO_OPERATOR, None, staff_permissions, DEMO_ROLE_LABELS[DEMO_OPERATOR]),
        *((login, partner, ["partner.read", "partner.upload"], DEMO_ROLE_LABELS[login])
          for login, partner in PARTNER_USERS.items()),
    ]
    users = []
    frontend_logins = []
    for login, partner, permissions, description in accounts:
        password = DEMO_PASSWORDS[login]
        user = {"login": login, "passwordHash": password_hash(password), "permissions": permissions}
        if partner is not None:
            user["partnerId"] = partner
        users.append(user)
        frontend_logins.append({"login": login, "password": password, "description": description})
    return users, {"frontend": frontend_logins, "airflow": [row for row in frontend_logins if row["login"] in DEMO_STAFF]}


def demo_documents():
    passwords = {user: secrets.token_urlsafe(24) for user in BFF_AIRFLOW_USERS.values()}
    passwords.update({login: DEMO_PASSWORDS[login] for login in DEMO_STAFF})
    partner_tokens = {
        partner: {"readToken": secrets.token_urlsafe(32), "uploadToken": secrets.token_urlsafe(32)}
        for partner in PARTNER_USERS.values()
    }
    users, frontend_accounts = demo_logins()

    api_auth = [
        {"partner_id": partner, "permissions": [permission],
         "token_sha256": hashlib.sha256(tokens[key].encode()).hexdigest()}
        for partner, tokens in partner_tokens.items()
        for permission, key in (("read", "readToken"), ("upload", "uploadToken"))
    ]
    api_tokens = {
        partner: {"partner_upload_token": tokens["uploadToken"], "partner_read_token": tokens["readToken"]}
        for partner, tokens in partner_tokens.items()
    }
    return {
        DEMO_PROFILE: DEMO_MARKER,
        ORACLE_FILE: {role: generate_password() for role in SECRET_NAMES},
        API_FILE: {**api_tokens["local-demo"], "partners": api_tokens},
        API_AUTH_FILE: api_auth,
        AIRFLOW_USERS: passwords,
        AIRFLOW_KEYS: {
            "airflow_api_secret": secrets.token_urlsafe(32),
            "airflow_jwt_secret": secrets.token_urlsafe(32),
            "airflow_fernet_key": urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii"),
        },
        FRONTEND_CONFIG: {
            "profile": "demo",
            "users": users,
            "partners": partner_tokens,
            "airflow": {purpose: {"username": login, "password": passwords[login]}
                        for purpose, login in BFF_AIRFLOW_USERS.items()},
        },
        FRONTEND_ACCOUNTS: frontend_accounts,
    }


def prepare_demo_credentials(directory, oracle_state, stack):
    version = check_profile(directory, oracle_state, stack, demo=True)
    if not version:
        if directory.exists():
            owned_directory(directory)
        with TemporaryDirectory(prefix=".demo-secrets-", dir=directory.parent) as staging:
            stage = Path(staging)
            for filename, value in demo_documents().items():
                save_json(stage / filename, value)
            stage.rename(directory)
    elif version in (5, 6, 7):
        if version == 5:
            frontend = read_json(directory / FRONTEND_CONFIG)
            admin = next((user for user in frontend["users"] if user["login"] == DEMO_ADMINISTRATOR), None)
            if admin is None:
                raise ValueError("В демопрофиле отсутствует учётная запись администратора")
            if ADMIN_LINKS not in admin["permissions"]:
                admin["permissions"].append(ADMIN_LINKS)
                save_json(directory / FRONTEND_CONFIG, frontend)
        accounts = read_json(directory / FRONTEND_ACCOUNTS)
        for group in ("frontend", "airflow"):
            for account in accounts[group]:
                account["description"] = DEMO_ROLE_LABELS.get(account["login"], account["description"])
        save_json(directory / FRONTEND_ACCOUNTS, accounts)
        save_json(directory / DEMO_PROFILE, DEMO_MARKER)
    elif version != DEMO_MARKER["version"]:
        frontend = read_json(directory / FRONTEND_CONFIG)
        airflow = read_json(directory / AIRFLOW_USERS)
        validate_airflow_accounts(frontend, airflow)
        updated = {login: airflow[login] for login in BFF_AIRFLOW_USERS.values()}
        updated.update({login: DEMO_PASSWORDS[login] for login in DEMO_STAFF})
        users, accounts = demo_logins()
        save_json(directory / FRONTEND_CONFIG, {**frontend, "profile": "demo", "users": users})
        save_json(directory / FRONTEND_ACCOUNTS, accounts)
        save_json(directory / AIRFLOW_USERS, updated)
        save_json(directory / DEMO_PROFILE, DEMO_MARKER)
    settings = read_credentials(directory, oracle_state, demo=True)
    for filename in (API_AUTH_FILE, FRONTEND_CONFIG, FRONTEND_ACCOUNTS):
        settings[filename] = read_json(directory / filename)
    validate_airflow_accounts(settings[FRONTEND_CONFIG], settings[AIRFLOW_USERS])
    return settings


def validate_airflow_accounts(frontend, passwords):
    accounts = frontend.get("airflow") if isinstance(frontend, dict) else None
    if not isinstance(accounts, dict) or not isinstance(passwords, dict):
        raise ValueError("Служебные настройки Airflow во frontend не совпадают с демопрофилем")
    for purpose, username in BFF_AIRFLOW_USERS.items():
        expected = {"username": username, "password": passwords.get(username)}
        if not isinstance(expected["password"], str) or accounts.get(purpose) != expected:
            raise ValueError("Служебные настройки Airflow во frontend не совпадают с демопрофилем")


def frontend_build_environment(local, env):
    cache = owned_directory(local / "cache")
    npm_cache = owned_directory(cache / "npm")
    npm_config = cache / "npmrc"
    if npm_config.is_symlink():
        raise ValueError(f"Настройки npm должны принадлежать этому клону: {npm_config}")
    if not npm_config.exists():
        write_private(npm_config, "")
    cleaned = {
        key: value for key, value in env.items()
        if not key.startswith(("A1_FRONTEND_", "NEXT_PUBLIC_", "AIRFLOW_", "npm_config_", "NPM_CONFIG_"))
    }
    return {
        **cleaned,
        "XDG_CACHE_HOME": str(cache),
        "npm_config_cache": str(npm_cache),
        "npm_config_userconfig": str(npm_config),
        "npm_config_update_notifier": "false",
        "NEXT_TELEMETRY_DISABLED": "1",
    }


def frontend_environment(local, directory, env, ports):
    frontend_url = f"http://127.0.0.1:{ports['frontend']}"
    airflow_url = f"http://127.0.0.1:{ports['airflow']}"
    state = owned_directory(owned_directory(local / "frontend") / "state")
    proxy_options = {"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NODE_USE_ENV_PROXY", "NODE_OPTIONS"}
    return {
        **{key: value for key, value in env.items() if key.upper() not in proxy_options},
        "A1_FRONTEND_MODE": "demo",
        "A1_FRONTEND_ORIGIN": frontend_url,
        "A1_FRONTEND_PORT": str(ports["frontend"]),
        "A1_FRONTEND_CONFIG": str(directory / FRONTEND_CONFIG),
        "A1_FRONTEND_STATE": str(state),
        "A1_FRONTEND_DEMO_FILE": str(directory / FRONTEND_ACCOUNTS),
        "A1_API_BASE_URL": f"http://127.0.0.1:{ports['api']}",
        "AIRFLOW_API_BASE_URL": airflow_url,
        "AIRFLOW_UI_URL": airflow_url,
        "AIRFLOW_DAG_URL": airflow_url + "/dags/partner_charges",
    }


def digest_files(files):
    digest = hashlib.sha256()
    for path in sorted(files):
        digest.update(os.fsencode(path.relative_to(ROOT)) + b"\0")
        digest.update(path.read_bytes())
    return digest.hexdigest()


def prepare_frontend(local, env, log_path, run_logged):
    work = owned_directory(local / "frontend")
    node_dir = work / "node"
    for directory in (node_dir, FRONTEND / "node_modules", FRONTEND / ".next"):
        if directory.is_symlink():
            raise ValueError(f"Каталог frontend должен принадлежать этому клону: {directory}")
    log = log_path("frontend-install")
    with log.open("a", encoding="utf-8") as output:
        result = subprocess.run(
            ["bash", str(FRONTEND / "scripts" / "node-runtime.sh"), str(node_dir)],
            cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=output, text=True, check=False,
        )
    node_bin = Path(result.stdout.strip())
    node = node_bin / "node"
    if result.returncode or not node_bin.is_absolute() or not node.is_file() or not (node_bin / "npm").is_file():
        raise RuntimeError(f"Не удалось подготовить Node.js. Журнал: {log}")
    env = {**env, "PATH": f"{node_bin}{os.pathsep}{env.get('PATH', os.defpath)}"}

    dependency_files = [FRONTEND / name for name in ("package-lock.json", "package.json")]
    dependency_key = digest_files(dependency_files) + ":" + subprocess.check_output(
        [str(node), "--version"], env=env, text=True,
    ).strip()
    deps_stamp = work / "dependencies.json"
    if (not deps_stamp.is_file() or read_json(deps_stamp) != dependency_key
            or not (FRONTEND / "node_modules" / ".bin" / "next").is_file()):
        print("Устанавливаем зависимости frontend через npm ci", flush=True)
        run_logged(["npm", "--prefix", str(FRONTEND), "ci"], log, env=env,
                   label="Не удалось установить зависимости frontend")
        save_json(deps_stamp, dependency_key)

    build_files = dependency_files + list(FRONTEND.glob("next.config.*")) + [
        FRONTEND / "tsconfig.json", FRONTEND / "config" / "frontend-access.json",
        ROOT / "config" / "partner-etl.json",
    ]
    for directory in ("src", "public"):
        build_files.extend(path for path in (FRONTEND / directory).rglob("*") if path.is_file())
    build_key = digest_files(build_files) + ":" + dependency_key
    build_stamp = work / "build.json"
    if (not build_stamp.is_file() or read_json(build_stamp) != build_key
            or not (FRONTEND / ".next" / "BUILD_ID").is_file()):
        print("Собираем frontend", flush=True)
        run_logged(["npm", "--prefix", str(FRONTEND), "run", "build"], log_path("frontend-build"),
                   env=env, label="Не удалось собрать frontend")
        save_json(build_stamp, build_key)
    else:
        print("Используем сохранённую сборку frontend", flush=True)
    return node, env


def frontend_request(opener, origin, path, *, data=None, cookie=None, method=None):
    headers = {"Accept": "application/json", "Origin": origin}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if cookie is not None:
        headers["Cookie"] = cookie
    request = Request(origin + "/api/bff/" + path, method=method, headers=headers,
                      data=json.dumps(data).encode() if data is not None else None)
    with opener.open(request, timeout=8) as response:
        status = response.getcode()
        return (None if status == 204 else json.load(response)), response.headers


def ready_frontend(opener, port, accounts):
    origin = f"http://127.0.0.1:{port}"
    document, _ = frontend_request(opener, origin, "session")
    if not isinstance(document, dict) or document.get("demo") is not True:
        return False

    credentials = {account["login"]: account["password"] for account in accounts["frontend"]}
    today = datetime.now(ZoneInfo("Europe/Minsk")).date()
    params = {"from": str(today - timedelta(days=1)), "to": str(today + timedelta(days=1)), "limit": "1"}
    for login, endpoint, args, key in (
        *[(login, "app/partner-files", {"params": params}, "data") for login in PARTNER_USERS],
        (DEMO_OPERATOR, "airflow/runs?limit=1", None, "runs"),
        (DEMO_ADMINISTRATOR, "partners", None, "uploadPartners"),
    ):
        profile, headers = frontend_request(
            opener, origin, "login", data={"login": login, "password": credentials[login]},
        )
        cookies = SimpleCookie()
        cookies.load(headers.get("Set-Cookie", ""))
        if not cookies or not isinstance(profile, dict):
            return False
        user = profile.get("user")
        if not isinstance(user, dict) or user.get("login") != login:
            return False
        cookie = "; ".join(morsel.OutputString().split(";", 1)[0] for morsel in cookies.values())
        try:
            result, _ = frontend_request(opener, origin, endpoint, data=args, cookie=cookie)
            if not isinstance(result, dict) or not isinstance(result.get(key), list):
                return False
            if login == DEMO_ADMINISTRATOR and set(result[key]) != set(PARTNER_USERS.values()):
                return False
        finally:
            frontend_request(opener, origin, "logout", cookie=cookie, method="POST")
    return True
