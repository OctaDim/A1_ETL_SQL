"""Start the local Oracle container and hand it to the SQL initializer."""

import argparse
import fcntl
import hashlib
import ipaddress
import json
import os
import re
import secrets
import string
import subprocess
import sys
import tempfile
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
DEFAULT_STATE_DIR = ROOT / ".oracle-local" / "one-to-one"
REPOSITORY = "container-registry.oracle.com/database/adb-free"
IMAGE = f"{REPOSITORY}:latest"
PIN_PATTERN = re.compile(rf"{re.escape(REPOSITORY)}@sha256:[0-9a-f]{{64}}")
SECRET_NAMES = ("admin", "wallet", "owner", "client", "worker")
PASSWORD_CHARS = re.compile(r"[A-Za-z0-9_.!#-]{8,30}")


def valid_password(value, role):
    if not isinstance(value, str) or not PASSWORD_CHARS.fullmatch(value):
        return False
    if role == "wallet":
        return any(char.isalpha() for char in value) and any(not char.isalpha() for char in value)
    username = {"admin": "admin", "owner": "etl_test", "client": "etl_api", "worker": "etl_worker"}[role]
    return (len(value) >= 12 and any(char.isupper() for char in value)
            and any(char.islower() for char in value) and any(char.isdigit() for char in value)
            and username not in value.lower())


def generate_password():
    alphabet = string.ascii_letters + string.digits
    return "Aa1" + "".join(secrets.choice(alphabet) for _ in range(21))


def compose_project(state_dir):
    prefix = hashlib.sha256(os.fsencode(state_dir)).hexdigest()[:12]
    return f"a1-oracle19c-{prefix}"


def docker(*args, **kwargs):
    return subprocess.run(
        ["docker", *args], text=True, stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT, **kwargs,
    )


def checked(result, stage, *, show_output=False, redact=()):
    if result.returncode:
        details = result.stdout.strip() if show_output else ""
        for secret in redact:
            details = details.replace(secret, "[redacted]")
        raise RuntimeError(f"{stage}" + (f": {details[-1800:]}" if details else ""))
    return result.stdout.strip()


def write_private(path, content):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as output:
        temporary = Path(output.name)
        try:
            output.write(content)
            output.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def prepare_image(state_dir):
    pin_path = state_dir / "image"
    if pin_path.exists():
        image = pin_path.read_text().strip()
        if not PIN_PATTERN.fullmatch(image):
            raise RuntimeError("Некорректный дайджест в локальном профиле Oracle")
        if docker("image", "inspect", image).returncode:
            checked(docker("pull", "--platform", "linux/amd64", image),
                    "Не удалось скачать зафиксированный образ Oracle", show_output=True)
        return image

    print(f"Получаем образ Oracle: {IMAGE}", flush=True)
    checked(docker("pull", "--platform", "linux/amd64", IMAGE),
            "Не удалось скачать образ Oracle", show_output=True)
    result = docker("image", "inspect", "--format", "{{json .RepoDigests}}", IMAGE)
    digests = json.loads(checked(result, "Не удалось определить дайджест образа Oracle"))
    image = next((item for item in digests or () if PIN_PATTERN.fullmatch(item)), None)
    if image is None:
        raise RuntimeError("Официальный образ Oracle не содержит ожидаемого дайджеста")
    write_private(pin_path, image + "\n")
    return image


def read_oracle_credentials(path, *, legacy=False):
    if path.is_symlink() or not path.is_file() or path.stat().st_mode & 0o077:
        raise RuntimeError(f"Файл паролей Oracle должен быть приватным (0600): {path}")
    credentials = json.loads(path.read_text())
    expected = set(SECRET_NAMES)
    allowed = (expected, expected - {"worker"}) if legacy else (expected,)
    if (not isinstance(credentials, dict) or set(credentials) not in allowed
            or any(not valid_password(value, role) for role, value in credentials.items())):
        raise RuntimeError("Локальный файл учётных данных Oracle имеет неверный формат")
    return credentials


def read_or_create_credentials(state_dir):
    path = state_dir / "credentials.json"
    credentials = read_oracle_credentials(path, legacy=True) if path.exists() else {}
    if set(credentials) != set(SECRET_NAMES):
        for name in SECRET_NAMES:
            if name not in credentials:
                credentials[name] = generate_password()
        write_private(path, json.dumps(credentials) + "\n")
    return credentials


def managed_credentials(state, supplied):
    marker = state / "managed-layout.json"
    previous = None
    if marker.exists():
        layout = json.loads(marker.read_text())
        if not isinstance(layout, dict) or not isinstance(layout.get("credentials_file"), str):
            raise ValueError("Некорректный управляемый профиль Oracle")
        previous = Path(layout["credentials_file"])
    if supplied is None:
        return previous
    supplied = supplied.absolute()
    read_oracle_credentials(supplied)
    if previous is not None and previous != supplied:
        raise RuntimeError("Расположение паролей Oracle отличается от сохранённого профиля")
    if previous is None:
        write_private(marker, json.dumps({"credentials_file": str(supplied)}) + "\n")
    return supplied


def check_docker():
    context = checked(docker("context", "show"), "Не удалось проверить контекст Docker")
    endpoint = os.environ.get("DOCKER_HOST")
    if not endpoint or os.environ.get("DOCKER_CONTEXT"):
        endpoint = checked(
            docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}", context),
            "Не удалось проверить адрес Docker Engine",
        )
    if not endpoint.startswith("unix://"):
        raise RuntimeError("Для локального стенда нужен Docker Engine с локальным UNIX-сокетом")
    info = checked(
        docker("info", "--format", "{{.Architecture}} {{.MemTotal}}"),
        "Docker Engine недоступен", show_output=True,
    )
    architecture, memory = info.split()
    if architecture not in {"x86_64", "amd64"}:
        raise RuntimeError("Этот образ Oracle 19c требует Docker Engine на linux/amd64")
    if int(memory) < 8 * 1024**3:
        print(f"Docker видит {int(memory) / 1024**3:.1f} ГиБ RAM, Oracle рекомендует 8 ГБ.",
              file=sys.stderr)
    checked(docker("compose", "version"), "Docker Compose недоступен")
    if not Path("/dev/fuse").is_char_device():
        raise RuntimeError("Для запуска Oracle требуется устройство /dev/fuse")


def start_container(state_dir, image, bind_ip, port, credentials):
    environment = {
        **os.environ,
        "A1_ORACLE_IMAGE": image,
        "A1_ORACLE_BIND_IP": bind_ip,
        "A1_ORACLE_PORT": str(port),
        "A1_ORACLE_ADMIN_PASSWORD": credentials["admin"],
        "A1_ORACLE_WALLET_PASSWORD": credentials["wallet"],
    }
    compose = (
        "compose", "--project-name", compose_project(state_dir),
        "--file", str(ROOT / "oracle" / "compose.yaml"),
    )
    existing = checked(docker(*compose, "ps", "-aq", "oracle", env=environment),
                       "Не удалось определить состояние контейнера Oracle")
    if existing:
        image_id = checked(docker("image", "inspect", "--format", "{{.Id}}", image),
                           "Не удалось проверить идентификатор образа Oracle")
        configuration = checked(docker(
            "inspect", "--format", "{{.Image}} {{json .HostConfig.PortBindings}}", existing,
        ), "Не удалось проверить конфигурацию контейнера Oracle")
        running_image, bindings = configuration.split(" ", 1)
        expected = [{"HostIp": bind_ip, "HostPort": str(port)}]
        if running_image != image_id or json.loads(bindings).get("1522/tcp") != expected:
            raise RuntimeError("Параметры существующего контейнера Oracle отличаются от профиля")
    checked(docker(*compose, "up", "-d", "--pull", "never", "--no-recreate", "oracle",
                   env=environment), "Не удалось запустить контейнер Oracle",
            show_output=True, redact=credentials.values())
    container = checked(docker(*compose, "ps", "-aq", "oracle", env=environment),
                        "Не удалось найти запущенный контейнер Oracle")
    if not container:
        raise RuntimeError("Docker Compose не вернул контейнер Oracle")
    return container


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bind-ip", default=os.environ.get("ORACLE_BIND_IP", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=os.environ.get("ORACLE_PORT", "1522"))
    parser.add_argument("--timeout", type=int, default=os.environ.get("ORACLE_TIMEOUT", "900"))
    parser.add_argument("--state-dir", type=Path,
                        default=os.environ.get("ORACLE_STATE_DIR", DEFAULT_STATE_DIR))
    parser.add_argument("--credentials-file", type=Path)
    args = parser.parse_args()
    try:
        address = ipaddress.IPv4Address(args.bind_ip)
        if address.is_unspecified or address.is_multicast or address.is_global:
            raise ValueError("Для Oracle укажите конкретный локальный или частный IPv4")
        if not 1 <= args.port <= 65535 or args.timeout < 1:
            raise ValueError("Порт должен быть от 1 до 65535, таймаут должен быть положительным")
        state = Path(args.state_dir).resolve()
        check_docker()
        state.mkdir(mode=0o700, parents=True, exist_ok=True)
        if state.stat().st_uid != os.getuid() or state.stat().st_mode & 0o077:
            raise RuntimeError("Каталог состояния Oracle должен принадлежать вам и иметь права 0700")
        with (state / "setup.lock").open("a") as lock:
            try:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise RuntimeError("Подготовка этого Oracle-стенда уже выполняется") from error
            credentials_file = managed_credentials(state, args.credentials_file)
            credentials = (read_oracle_credentials(credentials_file) if credentials_file
                           else read_or_create_credentials(state))
            image = prepare_image(state)
            container = start_container(state, image, str(address), args.port, credentials)

            from oracle.init import initialize

            initialize(container, state, str(address), args.port, credentials, args.timeout,
                       credentials_file=credentials_file)
        print(f"Образ Oracle: {image}")
        return 0
    except (OSError, ValueError, RuntimeError) as error:
        print(f"Oracle: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
