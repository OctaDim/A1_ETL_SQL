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
GENERATED_PASSWORD = re.compile(r"Aa1[A-Za-z0-9]{21}")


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


def read_or_create_credentials(state_dir):
    path = state_dir / "credentials.json"
    if path.exists():
        if path.is_symlink() or path.stat().st_mode & 0o077:
            raise RuntimeError("Локальный файл учётных данных Oracle должен иметь права 0600")
        credentials = json.loads(path.read_text())
    else:
        credentials = {}
    expected = set(SECRET_NAMES)
    old_profile = expected - {"worker"}
    if not isinstance(credentials, dict) or (
        path.exists() and set(credentials) not in (expected, old_profile)
    ) or any(
        not isinstance(value, str) or not GENERATED_PASSWORD.fullmatch(value)
        for value in credentials.values()
    ):
        raise RuntimeError("Локальный файл учётных данных Oracle имеет неверный формат")
    if set(credentials) != expected:
        alphabet = string.ascii_letters + string.digits
        for name in SECRET_NAMES:
            if name not in credentials:
                credentials[name] = "Aa1" + "".join(secrets.choice(alphabet) for _ in range(21))
        write_private(path, json.dumps(credentials) + "\n")
    return credentials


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
    prefix = hashlib.sha256(os.fsencode(state_dir)).hexdigest()[:12]
    environment = {
        **os.environ,
        "A1_ORACLE_IMAGE": image,
        "A1_ORACLE_BIND_IP": bind_ip,
        "A1_ORACLE_PORT": str(port),
        "A1_ORACLE_ADMIN_PASSWORD": credentials["admin"],
        "A1_ORACLE_WALLET_PASSWORD": credentials["wallet"],
    }
    compose = (
        "compose", "--project-name", f"a1-oracle19c-{prefix}",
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
            credentials = read_or_create_credentials(state)
            image = prepare_image(state)
            container = start_container(state, image, str(address), args.port, credentials)

            from oracle.init import initialize

            initialize(container, state, str(address), args.port, credentials, args.timeout)
        print(f"Образ Oracle: {image}")
        return 0
    except (OSError, ValueError, RuntimeError) as error:
        print(f"Oracle: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
