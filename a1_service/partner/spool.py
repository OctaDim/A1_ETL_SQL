"""Publish raw uploads atomically and recover bytes written before a process exit."""

import fcntl
import hashlib
import json
import os
import re
import shutil
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

from a1_service.db import ROOT
from a1_service.limits import load_limits

FILE_ID = re.compile(r"[a-f0-9]{32}")
PURGE_PREFIX = ".purging-"


class ChecksumMismatch(ValueError):
    pass


class SpoolCapacityExceeded(Exception):
    pass


def upload_limit():
    return load_limits().upload_max_bytes


def spool_root():
    return Path(os.environ.get("A1_INBOX", ROOT / "Записи о начислениях"))


def ensure_spool_root():
    root = spool_root()
    if "A1_INBOX" not in os.environ:
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
    return root


def utc_now():
    return datetime.now(UTC).replace(tzinfo=None)


def normalized_name(filename):
    cleaned = "".join(char for char in filename if char.isprintable()).strip()
    return cleaned[:255] or "upload"


def sync_directory(path):
    fd = os.open(path, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_json(path, values):
    temp = path.with_suffix(".tmp")
    with temp.open("w", encoding="utf-8") as stream:
        json.dump(values, stream, ensure_ascii=False)
        stream.flush()
        os.fsync(stream.fileno())
    temp.replace(path)
    sync_directory(path.parent)


@contextmanager
def capacity_lock(root):
    with (root / ".capacity.lock").open("ab") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


@contextmanager
def processing_lock(root, *, exclusive=False):
    with (root / ".processing.lock").open("ab") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
        yield


def publish(staging, meta, *, end, checksum, size, complete):
    with capacity_lock(staging.parent):
        meta.update(received_at=end.isoformat(), checksum=checksum, byte_count=size,
                    upload_complete=int(complete))
        write_json(staging / "metadata.json", meta)
        (staging / "reserved").unlink(missing_ok=True)
        staging.rename(staging.parent / meta["file_id"])
        sync_directory(staging.parent)
    return meta


def fingerprint(path):
    with path.open("rb+") as stream:
        os.fsync(stream.fileno())
        return hashlib.file_digest(stream, "sha256").hexdigest()


class Upload:
    def __init__(self, partner, filename):
        identifier = uuid4().hex
        self.staging = ensure_spool_root() / f".receiving-{identifier}"
        self.staging.mkdir(mode=0o700)
        self.metadata = dict(file_id=identifier, partner_id=partner, filename=normalized_name(filename))
        self.digest = hashlib.sha256()
        self.size = 0

    def __enter__(self):
        self.lock = (self.staging / ".lock").open("wb")
        fcntl.flock(self.lock, fcntl.LOCK_EX)
        try:
            self.stream = (self.staging / "payload").open("wb")
            write_json(self.staging / "metadata.json", self.metadata)
        except BaseException:
            self.lock.close()
            if hasattr(self, "stream"):
                self.stream.close()
            raise
        return self

    def write(self, chunk):
        self.stream.write(chunk)
        self.stream.flush()
        self.size += len(chunk)
        self.digest.update(chunk)

    def reserve(self, requested, limits):
        root = self.staging.parent
        with capacity_lock(root):
            occupied = remaining = 0
            for entry in root.iterdir():
                if not (FILE_ID.fullmatch(entry.name) or entry.name.startswith((".receiving-", PURGE_PREFIX))):
                    continue
                try:
                    size = (entry / "payload").stat().st_size
                except FileNotFoundError:
                    continue
                occupied += size
                if entry.name.startswith(".receiving-"):
                    try:
                        reserved = int((entry / "reserved").read_text(encoding="ascii"))
                    except FileNotFoundError:
                        continue
                    remaining += max(0, reserved - size)
            if (occupied + remaining + requested > limits.spool_max_bytes
                    or shutil.disk_usage(root).free - remaining - requested < limits.spool_min_free_bytes):
                raise SpoolCapacityExceeded
            write_json(self.staging / "reserved", requested)

    def finish(self, *, complete):
        self.stream.flush()
        os.fsync(self.stream.fileno())
        return publish(
            self.staging, self.metadata, end=utc_now(),
            checksum=self.digest.hexdigest(), size=self.size, complete=complete,
        )

    def discard(self):
        with capacity_lock(self.staging.parent):
            shutil.rmtree(self.staging)

    def __exit__(self, *_):
        try:
            self.stream.close()
        finally:
            self.lock.close()


def uploads():
    """Recover abandoned inflight directories and return published files by receipt order."""
    root = spool_root()
    if not root.exists():
        if "A1_INBOX" in os.environ:
            raise FileNotFoundError("Configured inbound directory is unavailable")
        return []
    for staging in sorted(root.glob(".receiving-*")):
        if not (staging / "metadata.json").is_file():
            continue
        try:
            with (staging / ".lock").open("rb") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                meta = json.loads((staging / "metadata.json").read_text(encoding="utf-8"))
                if "received_at" in meta:
                    with capacity_lock(root):
                        (staging / "reserved").unlink(missing_ok=True)
                        staging.rename(root / meta["file_id"])
                        sync_directory(root)
                    continue
                payload = staging / "payload"
                info = payload.stat()
                received = datetime.fromtimestamp(info.st_mtime, UTC).replace(tzinfo=None)
                publish(staging, meta, end=received, checksum=fingerprint(payload),
                        size=info.st_size, complete=False)
        except (BlockingIOError, FileNotFoundError):
            continue

    return published_uploads(root)


def published_uploads(root):
    result = []
    for path in root.iterdir():
        if FILE_ID.fullmatch(path.name) and not path.is_symlink() and path.is_dir():
            metadata = path / "metadata.json"
            if metadata.is_symlink():
                continue
            meta = json.loads(metadata.read_text(encoding="utf-8"))
            if meta["file_id"] != path.name:
                raise ValueError("Upload metadata does not match its storage identifier")
            meta["received_at"] = datetime.fromisoformat(meta["received_at"])
            result.append((meta, path / "payload"))
    return sorted(result, key=lambda item: (item[0]["received_at"], item[0]["file_id"]))
