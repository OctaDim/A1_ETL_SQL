"""Start, verify and reuse the checkout's local Oracle, API and Airflow stand."""

import argparse
import fcntl
import json
import os
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path
from urllib.error import URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from oracle.launcher import DEFAULT_STATE_DIR, ROOT, checked, compose_project, docker, write_private

from .config import (
    AIRFLOW_KEYS, AIRFLOW_USER, AIRFLOW_USERS, API_FILE, DEMO_AIRFLOW_ROLES, DEMO_OPERATOR, ORACLE_FILE,
    owned_directory, read_credentials, read_json, save_json,
)
from .demo import (
    API_AUTH_FILE, DEMO_MARKER, FRONTEND, FRONTEND_ACCOUNTS, check_profile, frontend_build_environment,
    frontend_environment, prepare_demo_credentials, prepare_frontend, ready_frontend,
)

HOST = "127.0.0.1"
DAG = "partner_charges"
REQUIREMENTS = ROOT / "orchestration" / "airflow" / "requirements.txt"
DEFAULT_PORTS = {"oracle": 1522, "api": 8000, "airflow": 8080}
DEMO_PORT = 3000
AIRFLOW_PROCESSES = ("airflow-api", "airflow-scheduler", "airflow-dag-processor")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, msg, headers, newurl):
        return None


# Credentials for loopback requests must never pass through an inherited HTTP proxy.
HTTP = build_opener(ProxyHandler({}), NoRedirect())


def local_url(port):
    return f"http://{HOST}:{port}"


def http_json(url, *, method="GET", data=None, token=None):
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = Request(url, method=method, headers=headers,
                      data=json.dumps(data).encode() if data is not None else None)
    with HTTP.open(request, timeout=4) as response:
        return json.load(response)


def port_available(name, port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            listener.bind((HOST, port))
        except OSError:
            raise RuntimeError(f"Порт {HOST}:{port} занят или недоступен для {name}") from None


def values_for_ports(path, supplied, oracle_profile):
    defaults = DEFAULT_PORTS
    if getattr(supplied, "demo", False):
        defaults = {**DEFAULT_PORTS, "frontend": DEMO_PORT}
    elif getattr(supplied, "frontend_port", None) is not None:
        raise ValueError("Порт frontend можно задать только с --demo")
    saved = read_json(path) if path.exists() else {}
    if not isinstance(saved, dict) or saved.keys() - defaults.keys():
        raise ValueError("Локальный файл портов повреждён")
    actual = {}
    for name, default in defaults.items():
        if name == "oracle" and oracle_profile:
            if oracle_profile.get("host") != HOST:
                raise ValueError("Существующий профиль Oracle использует другой IP. Для этого стенда нужен 127.0.0.1")
            default = oracle_profile["port"]
        requested = getattr(supplied, f"{name}_port")
        previous = saved.get(name)
        if previous is not None and requested is not None and previous != requested:
            raise ValueError(f"Для {name} уже сохранён порт {previous}. Используйте его или отдельный клон")
        port = requested if requested is not None else saved.get(name, default)
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError(f"Порт {name} должен быть от 1 до 65535")
        if port in actual.values():
            raise ValueError(f"Сервисы используют один порт {port}. Назначьте каждому отдельный порт")
        actual[name] = port
    return actual


def process_identity(pid):
    try:
        status = Path(f"/proc/{pid}/stat").read_text().rpartition(")")[2].split()
        boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        if status[0] not in {"Z", "X"}:
            return f"{boot}:{status[19]}"
    except (OSError, IndexError):
        pass
    return None


class Processes:
    def __init__(self, state, local):
        self.path = state / "processes.json"
        self.entries = read_json(self.path) if self.path.exists() else {}
        self.local = local

    def log_path(self, name):
        if name.startswith("frontend"):
            component = "frontend"
        else:
            component = "api" if name == "api" else "airflow"
        return owned_directory(self.local / component / "logs") / f"{name}.log"

    def active(self, name):
        entry = self.entries.get(name)
        return bool(entry and process_identity(entry["pid"]) == entry["identity"])

    def start(self, name, command, env):
        if self.active(name):
            return False
        destination = self.log_path(name)
        with destination.open("a", encoding="utf-8") as output:
            child = subprocess.Popen(command, cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                                     stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
        identity = process_identity(child.pid)
        if identity is None:
            raise RuntimeError(f"{name} завершился при запуске. Журнал: {destination}")
        self.entries[name] = {"pid": child.pid, "identity": identity}
        try:
            save_json(self.path, self.entries)
        except OSError:
            os.killpg(child.pid, signal.SIGTERM)
            raise
        return True

    def stop(self, name):
        if self.active(name):
            pid = self.entries[name]["pid"]
            try:
                os.killpg(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            deadline = time.monotonic() + 12
            while self.active(name) and time.monotonic() < deadline:
                time.sleep(0.1)
            if self.active(name):
                try:
                    os.killpg(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        if name in self.entries:
            self.entries.pop(name)
            save_json(self.path, self.entries)


def wait_ready(name, check, processes, required, service_ports):
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        for service in required:
            if not processes.active(service):
                if service in service_ports:
                    port_available(service, service_ports[service])
                raise RuntimeError(f"{service} завершился. Журнал: {processes.log_path(service)}")
        try:
            if check():
                return
        except (OSError, URLError, ValueError, KeyError, TypeError):
            pass
        time.sleep(1)
    raise RuntimeError(f"{name} не подтвердил готовность. Журнал: {processes.log_path(required[0])}")


def oracle_running(state, port):
    result = docker("inspect", "--format", "{{.State.Running}} {{json .HostConfig.PortBindings}}",
                    f"{compose_project(state)}-oracle-1")
    if result.returncode:
        checked(docker("info", "--format", "{{.ServerVersion}}"), "Docker Engine недоступен")
        return False
    running, bindings = result.stdout.strip().split(" ", 1)
    if json.loads(bindings).get("1522/tcp") != [{"HostIp": HOST, "HostPort": str(port)}]:
        raise RuntimeError(f"Существующий контейнер Oracle использует другой адрес или порт (запрошен {port})")
    return running == "true"


def start_oracle(state, port, credentials_dir, credentials):
    values = sorted(credentials[ORACLE_FILE].values(), key=len, reverse=True)
    command = [str(ROOT / "scripts" / "oracle-up.sh"), "--state-dir", str(state),
               "--bind-ip", HOST, "--port", str(port), "--credentials-file",
               str(credentials_dir / ORACLE_FILE)]
    with subprocess.Popen(command, cwd=ROOT, text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT) as process:
        for line in process.stdout:
            for value in values:
                line = line.replace(value, "[redacted]")
            print(line, end="", flush=True)
        if process.wait():
            raise RuntimeError("Oracle не подтвердил готовность")


def airflow_version():
    package = next(line for line in REQUIREMENTS.read_text().splitlines()
                   if line.startswith("apache-airflow=="))
    return package.partition("==")[2]


def installed_version(python):
    if not python.is_file():
        return None
    result = subprocess.run(
        [str(python), "-c", "from importlib.metadata import version; print(version('apache-airflow'))"],
        text=True, capture_output=True, check=False,
    )
    return result.stdout.strip() if result.returncode == 0 else None


def logged_command(command, log, *, env=None, label):
    with log.open("a", encoding="utf-8") as output:
        result = subprocess.run(command, cwd=ROOT, env=env, stdout=output,
                                stderr=subprocess.STDOUT, check=False)
    if result.returncode:
        raise RuntimeError(f"{label}. Журнал: {log}")


def install_airflow(local, processes):
    venv = owned_directory(local / "airflow") / "venv"
    python = venv / "bin" / "python"
    wanted = airflow_version()
    if installed_version(python) != wanted:
        if any(processes.active(name) for name in AIRFLOW_PROCESSES):
            raise RuntimeError("Перед изменением версии Airflow остановите локальные процессы командой --stop")
        print(f"Устанавливаем Apache Airflow {wanted} через uv", flush=True)
        log = processes.log_path("airflow-install")
        if not python.is_file():
            logged_command(["uv", "venv", "--python", "3.12", str(venv)], log,
                           label="Не удалось создать окружение Airflow")
        logged_command(["uv", "pip", "install", "--python", str(python),
                        "--requirement", str(REQUIREMENTS)], log,
                       label=f"Не удалось установить Airflow {wanted}")
        if installed_version(python) != wanted:
            raise RuntimeError("Версия Airflow не совпадает с указанной в проекте")
    else:
        print(f"Используем установленный Apache Airflow {wanted}", flush=True)
    return venv / "bin" / "airflow"


def runtime_environment(credentials_dir, oracle_state, *, demo=False):
    inbox = owned_directory(ROOT / "Записи о начислениях")
    api_variable, api_file = ("A1_API_AUTH_FILE", API_AUTH_FILE) if demo else ("A1_API_TOKENS_FILE", API_FILE)
    return {
        **{key: value for key, value in os.environ.items()
           if not key.startswith("AIRFLOW_") and key not in {
               "A1_ORACLE_WALLET_DIR", "A1_API_AUTH_FILE", "A1_API_TOKENS_FILE",
           }},
        "A1_ORACLE_PROFILE": str(oracle_state / "connection.json"),
        "A1_ORACLE_CREDENTIALS": str(credentials_dir / ORACLE_FILE),
        api_variable: str(credentials_dir / api_file),
        "A1_INBOX": str(inbox),
        "A1_PROJECT_DIR": str(ROOT),
        "A1_ETL_PYTHON": sys.executable,
        "PYTHONUNBUFFERED": "1",
    }


def airflow_environment(local, credentials_dir, env, secrets, port, *, demo=False):
    home = owned_directory(local / "airflow")
    config = home / "airflow.cfg"
    if not config.exists():
        write_private(config, "[core]\n")
    python_path = os.pathsep.join(filter(None, (str(ROOT), env.get("PYTHONPATH"))))
    no_proxy = ",".join(filter(None, (env.get("no_proxy", env.get("NO_PROXY")), HOST)))
    roles = DEMO_AIRFLOW_ROLES if demo else {AIRFLOW_USER: "admin"}
    return {
        **env,
        "PYTHONPATH": python_path,
        "NO_PROXY": no_proxy,
        "no_proxy": no_proxy,
        "AIRFLOW_HOME": str(home),
        "AIRFLOW_CONFIG": str(config),
        "AIRFLOW__DATABASE__SQL_ALCHEMY_CONN": f"sqlite:///{home / 'airflow.db'}",
        "AIRFLOW__CORE__DAGS_FOLDER": str(ROOT / "orchestration" / "airflow" / "dags"),
        "AIRFLOW__CORE__LOAD_EXAMPLES": "False",
        "AIRFLOW__CORE__DAGS_ARE_PAUSED_AT_CREATION": "False",
        "AIRFLOW__CORE__EXECUTOR": "LocalExecutor",
        "AIRFLOW__CORE__PARALLELISM": "2",
        "AIRFLOW__CORE__AUTH_MANAGER": "orchestration.airflow.local_auth.LocalAuthManager",
        "AIRFLOW__CORE__SIMPLE_AUTH_MANAGER_USERS": ",".join(f"{name}:{role}" for name, role in roles.items()),
        "AIRFLOW__CORE__SIMPLE_AUTH_MANAGER_PASSWORDS_FILE": str(credentials_dir / AIRFLOW_USERS),
        "AIRFLOW__CORE__SIMPLE_AUTH_MANAGER_ALL_ADMINS": "False",
        "AIRFLOW__CORE__EXECUTION_API_SERVER_URL": f"{local_url(port)}/execution/",
        "AIRFLOW__CORE__FERNET_KEY": secrets["airflow_fernet_key"],
        "AIRFLOW__API__BASE_URL": local_url(port),
        "AIRFLOW__API__SECRET_KEY": secrets["airflow_api_secret"],
        "AIRFLOW__API_AUTH__JWT_SECRET": secrets["airflow_jwt_secret"],
        "AIRFLOW__SCHEDULER__ENABLE_HEALTH_CHECK": "False",
        "AIRFLOW__LOGGING__COLORED_CONSOLE_LOG": "False",
    }


def ready_api(port):
    url = local_url(port)
    return http_json(url + "/health").get("data") == {"ready": 1}


def ready_airflow(port, username, password):
    url = local_url(port)
    health = http_json(url + "/api/v2/monitor/health")
    if any((health.get(service) or {}).get("status") != "healthy"
           for service in ("metadatabase", "scheduler", "dag_processor")):
        return False

    token = http_json(url + "/auth/token", method="POST",
                      data={"username": username, "password": password})["access_token"]
    dag_url = f"{url}/api/v2/dags/{DAG}"
    dag = http_json(dag_url, token=token)
    if dag.get("dag_id") != DAG or dag.get("has_import_errors") or dag.get("is_stale"):
        return False
    if dag.get("is_paused"):
        dag = http_json(dag_url, method="PATCH", data={"is_paused": False}, token=token)
    return dag.get("is_paused") is False


def start(args, local, stack, processes):
    state = DEFAULT_STATE_DIR
    ports_file = stack / "ports.json"
    profile = state / "connection.json"
    secrets_dir = local / "secrets"
    profile_version = check_profile(secrets_dir, state, stack, demo=args.demo)
    original = read_json(profile) if profile.exists() else {}
    ports = values_for_ports(ports_file, args, original)
    if not args.demo:
        secrets_dir = owned_directory(secrets_dir, restrict=True)
        print("Проверяем предоставленные пароли, токены и ключи в .local/secrets/", flush=True)
        secrets = read_credentials(secrets_dir, state)
    if not oracle_running(state, ports["oracle"]):
        port_available("Oracle", ports["oracle"])
    if not processes.active("api"):
        port_available("API", ports["api"])
    if not processes.active("airflow-api"):
        port_available("Airflow", ports["airflow"])

    frontend = None
    if args.demo:
        if profile_version and profile_version != DEMO_MARKER["version"]:
            print("Обновляем учётные записи локального демопрофиля", flush=True)
            services = ("frontend",)
            if profile_version == 1:
                services += (*reversed(AIRFLOW_PROCESSES), "api")
            elif profile_version < 5:
                services += ("airflow-api",)
            for name in services:
                processes.stop(name)
        if not processes.active("frontend"):
            port_available("frontend", ports["frontend"])
        print("Готовим приватный демонстрационный профиль в .local/secrets/", flush=True)
        secrets = prepare_demo_credentials(secrets_dir, state, stack)
        if not processes.active("frontend"):
            build_env = frontend_build_environment(local, os.environ)
            node, build_env = prepare_frontend(local, build_env, processes.log_path, logged_command)
            frontend = (node, frontend_environment(local, secrets_dir, build_env, ports))

    owned_directory(state)
    if not ports_file.exists():
        save_json(ports_file, ports)

    print("Поднимаем Oracle 19c и проверяем схему и тестовые данные", flush=True)
    start_oracle(state, ports["oracle"], secrets_dir, secrets)
    env = runtime_environment(secrets_dir, state, demo=args.demo)
    if args.demo:
        print("Настраиваем и проверяем доступ администратора и специалиста к Oracle", flush=True)
        logged_command([sys.executable, "-m", "scripts.local_stack.demo_oracle"],
                       processes.log_path("api-demo-oracle"), env=env, label="Не удалось подтвердить вход сотрудников в Oracle")
        print("Готовим тестовые CSV: 15 для первого партнёра и 10 для второго", flush=True)
        logged_command([sys.executable, "-m", "scripts.local_stack.demo_fixtures"],
                       processes.log_path("api-demo-fixtures"), env=env, label="Не удалось подготовить тестовые CSV")
    airflow = install_airflow(local, processes)
    af_env = airflow_environment(local, secrets_dir, env, secrets[AIRFLOW_KEYS], ports["airflow"], demo=args.demo)
    if not any(processes.active(name) for name in AIRFLOW_PROCESSES):
        print("Инициализируем метаданные Airflow", flush=True)
        logged_command([str(airflow), "db", "migrate"], processes.log_path("airflow-db"),
                       env=af_env, label="Не удалось подготовить базу метаданных Airflow")

    commands = (
        ("api", [sys.executable, "-m", "uvicorn", "a1_service.api:app", "--host", HOST,
                 "--port", str(ports["api"]), "--no-access-log"], env),
        ("airflow-api", [str(airflow), "api-server", "--host", HOST, "--port", str(ports["airflow"]),
                         "--workers", "1"], af_env),
        ("airflow-scheduler", [str(airflow), "scheduler", "--skip-serve-logs"], af_env),
        ("airflow-dag-processor", [str(airflow), "dag-processor"], af_env),
    )
    started = []
    service_ports = {"api": ports["api"], "airflow-api": ports["airflow"]}
    if args.demo:
        service_ports["frontend"] = ports["frontend"]
    try:
        for name, command, environment in commands:
            if processes.active(name):
                print(f"Переиспользуем процесс {name}", flush=True)
            else:
                if name in service_ports:
                    port_available(name, service_ports[name])
                print(f"Запускаем {name}", flush=True)
                if processes.start(name, command, environment):
                    started.append(name)
        print("Проверяем SQL через API, планировщик Airflow и активность DAG", flush=True)
        wait_ready("API", lambda: ready_api(ports["api"]), processes, ("api",), service_ports)
        airflow_user = DEMO_OPERATOR if args.demo else AIRFLOW_USER
        wait_ready("Airflow", lambda: ready_airflow(ports["airflow"], airflow_user, secrets[AIRFLOW_USERS][airflow_user]),
                   processes, AIRFLOW_PROCESSES, service_ports)
        if args.demo:
            if frontend is None:
                print("Переиспользуем процесс frontend", flush=True)
            else:
                node, frontend_env = frontend
                port_available("frontend", ports["frontend"])
                print("Запускаем frontend", flush=True)
                if processes.start("frontend", [str(node), str(FRONTEND / "scripts" / "serve.mjs")], frontend_env):
                    started.append("frontend")
            print("Проверяем вход, партнёрские отчёты и чтение Airflow через BFF", flush=True)
            wait_ready("Frontend", lambda: ready_frontend(HTTP, ports["frontend"], secrets[FRONTEND_ACCOUNTS]),
                       processes, ("frontend",), service_ports)
    except BaseException:
        for name in reversed(started):
            processes.stop(name)
        raise

    oracle = read_json(profile)
    print("Стенд готов к работе.")
    if args.demo:
        print(f"Frontend: {local_url(ports['frontend'])}/")
    print(f"Swagger API: {local_url(ports['api'])}/docs")
    print(f"Health API: {local_url(ports['api'])}/health")
    print(f"Airflow {airflow_version()}: {local_url(ports['airflow'])}/")
    print(f"DAG {DAG}: {local_url(ports['airflow'])}/dags/{DAG}")
    print(f"Oracle: tcps://{oracle['host']}:{oracle['port']}/{oracle['service_name']}")
    print(f"Приватная папка для подготовленных файлов: {secrets_dir}")
    for filename, purpose in (
        (ORACLE_FILE, "пароли Oracle и wallet"),
        (API_FILE, "токены загрузки и чтения API"),
        (AIRFLOW_USERS, "учётные данные Airflow"),
        (AIRFLOW_KEYS, "ключи Airflow"),
    ):
        print(f"  {secrets_dir / filename} — {purpose}")
    if args.demo:
        print(f"  {secrets_dir / FRONTEND_ACCOUNTS} — тестовые логины frontend, Airflow и Oracle")
    print(f"Сертификат сервера Oracle: {oracle['server_cert_file']}")


def stop(stack, processes):
    for name in ("frontend", *reversed(AIRFLOW_PROCESSES), "api"):
        processes.stop(name)
    ports = stack / "ports.json"
    if ports.is_file() and oracle_running(DEFAULT_STATE_DIR, read_json(ports)["oracle"]):
        name = f"{compose_project(DEFAULT_STATE_DIR)}-oracle-1"
        checked(docker("stop", name), "Не удалось остановить контейнер Oracle")
    print("Локальные процессы остановлены. Данные и учётные записи сохранены.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in DEFAULT_PORTS:
        parser.add_argument(f"--{name}-port", type=int)
    parser.add_argument("--demo", action="store_true", help="Start the complete loopback demo with generated credentials")
    parser.add_argument("--frontend-port", type=int, help="Frontend loopback port for --demo")
    parser.add_argument("--stop", action="store_true", help="Stop this checkout's stand and preserve data")
    args = parser.parse_args()
    try:
        local = owned_directory(ROOT / ".local", restrict=True)
        stack = owned_directory(local / "stack")
        with (stack / "setup.lock").open("a") as lock:
            try:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise RuntimeError("Запуск или остановка этого стенда уже выполняется") from None
            processes = Processes(stack, local)
            if args.stop:
                stop(stack, processes)
            else:
                start(args, local, stack, processes)
    except (OSError, RuntimeError, ValueError) as error:
        print(f"Локальный стенд: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
