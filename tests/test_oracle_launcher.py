import subprocess

from oracle import launcher


REPOSITORY = "container-registry.oracle.com/database/adb-free"
PIN = f"{REPOSITORY}@sha256:{'a' * 64}"


def test_pulls_official_image_and_reuses_digest_after_interrupted_start(tmp_path, monkeypatch):
    pulls = []
    images = set()

    def docker(*args, **kwargs):
        if args[0] == "pull":
            pulls.append(args[-1])
            images.update((args[-1], PIN))
            return subprocess.CompletedProcess(args, 0, "")
        if args[:2] == ("image", "inspect"):
            if args[-1] not in images:
                return subprocess.CompletedProcess(args, 1, "")
            return subprocess.CompletedProcess(args, 0, f'["{PIN}"]')
        raise AssertionError(args)

    monkeypatch.setattr(launcher, "docker", docker, raising=False)
    assert launcher.prepare_image(tmp_path) == PIN
    assert launcher.prepare_image(tmp_path) == PIN
    assert pulls == [f"{REPOSITORY}:latest"]


def test_failed_pull_leaves_no_digest(tmp_path, monkeypatch):
    def docker(*args, **kwargs):
        return subprocess.CompletedProcess(args, 1, "denied by registry")

    monkeypatch.setattr(launcher, "docker", docker, raising=False)
    try:
        launcher.prepare_image(tmp_path)
    except RuntimeError as error:
        assert "образ Oracle" in str(error)
    else:
        raise AssertionError("a registry error must stop setup")
    assert list(tmp_path.iterdir()) == []


def test_existing_container_with_different_bind_is_preserved(tmp_path, monkeypatch):
    def docker(*args, **kwargs):
        if args[0] == "compose" and args[-3:] == ("ps", "-aq", "oracle"):
            return subprocess.CompletedProcess(args, 0, "container")
        if args[:2] == ("image", "inspect"):
            return subprocess.CompletedProcess(args, 0, "image-id")
        if args[0] == "inspect":
            return subprocess.CompletedProcess(
                args, 0, 'image-id {"1522/tcp":[{"HostIp":"127.0.0.1","HostPort":"1522"}]}',
            )
        raise AssertionError(f"unexpected docker operation: {args}")

    monkeypatch.setattr(launcher, "docker", docker)
    try:
        launcher.start_container(tmp_path, PIN, "127.0.0.1", 11522,
                                 {"admin": "dummy", "wallet": "dummy"})
    except RuntimeError as error:
        assert "существующего контейнера" in str(error)
    else:
        raise AssertionError("a bind change must not recreate an existing container")
