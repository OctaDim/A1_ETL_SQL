from contextlib import nullcontext
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest

from a1_service.etl import cleanup
from a1_service.partner import spool


TODAY = datetime(2026, 11, 27, 5)


def receipt(monkeypatch, days):
    monkeypatch.setattr(spool, "utc_now", lambda: TODAY - timedelta(days=days))
    with spool.Upload("partner-test", "calls.csv") as upload:
        upload.write(b"data")
        return upload.finish(complete=True)["file_id"]


def disk_free(percent):
    return SimpleNamespace(free=percent, total=100)


@pytest.fixture
def inbox(monkeypatch, tmp_path):
    monkeypatch.setenv("A1_INBOX", str(tmp_path))
    monkeypatch.setattr(cleanup, "utc_now", lambda: TODAY)
    return tmp_path


def fake_registry(monkeypatch, processed):
    checked = []
    monkeypatch.setattr(cleanup, "connection_pool", lambda *args, **kwargs: SimpleNamespace(close=lambda: None))
    monkeypatch.setattr(cleanup, "acquire", lambda _pool: nullcontext(SimpleNamespace(cursor=lambda: nullcontext(None))))

    def query(cursor, statement, *, file_id, checksum, received_at):
        assert len(checksum) == 64
        assert received_at < TODAY - timedelta(days=90)
        checked.append(file_id)
        return file_id in processed

    monkeypatch.setattr(cleanup, "query", query)
    return checked


def test_cleaner_requires_disk_pressure_and_an_age_strictly_above_90_days(monkeypatch, inbox):
    old = receipt(monkeypatch, 91)
    boundary = receipt(monkeypatch, 90)
    checked = fake_registry(monkeypatch, {old, boundary})
    monkeypatch.setattr(cleanup.shutil, "disk_usage", lambda _path: disk_free(15))
    assert cleanup.cleanup() == 0
    assert checked == []
    assert (inbox / old).exists()

    monkeypatch.setattr(cleanup.shutil, "disk_usage", lambda _path: disk_free(14))
    assert cleanup.cleanup() == 1
    assert checked == [old]
    assert not (inbox / old).exists()
    assert (inbox / boundary / "payload").read_bytes() == b"data"


def test_cleaner_keeps_pending_and_unmanaged_files_and_stops_at_target(monkeypatch, inbox):
    pending = receipt(monkeypatch, 120)
    oldest = receipt(monkeypatch, 110)
    another = receipt(monkeypatch, 100)
    new = receipt(monkeypatch, 89)
    other = inbox / "manual.csv"
    other.write_bytes(b"manual")
    checked = fake_registry(monkeypatch, {oldest, another, new})
    monkeypatch.setattr(cleanup.shutil, "disk_usage", lambda _path: disk_free(14 if (inbox / oldest).exists() else 15))

    assert cleanup.cleanup() == 1
    assert checked == [pending, oldest]
    assert all((inbox / file_id / "payload").exists() for file_id in (pending, another, new))
    assert other.read_bytes() == b"manual"


def test_cleaner_resumes_an_interrupted_removal_without_exposing_it_to_etl(monkeypatch, inbox):
    old = receipt(monkeypatch, 91)
    checked = fake_registry(monkeypatch, {old})
    monkeypatch.setattr(cleanup.shutil, "disk_usage", lambda _path: disk_free(14))
    finish = cleanup.finish_removal

    def interrupted(folder):
        (folder / "metadata.json").unlink()
        raise OSError("interrupted cleanup")

    monkeypatch.setattr(cleanup, "finish_removal", interrupted)
    with pytest.raises(OSError, match="interrupted cleanup"):
        cleanup.cleanup()
    assert spool.uploads() == []
    assert list(inbox.glob(spool.PURGE_PREFIX + "*"))

    monkeypatch.setattr(cleanup, "finish_removal", finish)
    monkeypatch.setattr(cleanup.shutil, "disk_usage", lambda _path: disk_free(20))
    assert cleanup.cleanup() == 1
    assert checked == [old]
    assert not list(inbox.glob(spool.PURGE_PREFIX + "*"))
