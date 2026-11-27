from dataclasses import replace

import pytest

from a1_service.etl.staging import verified_csv
from a1_service.limits import load_limits
from a1_service.partner.spool import ChecksumMismatch, SpoolCapacityExceeded, Upload, uploads


def test_orphaned_upload_is_discovered_only_after_writer_releases_lock(monkeypatch, tmp_path):
    monkeypatch.setenv("A1_INBOX", str(tmp_path))
    with Upload("partner", "arbitrary-file.txt") as upload:
        upload.write(b"received bytes\n")
        assert uploads() == []
    [(metadata, payload)] = uploads()
    assert metadata["upload_complete"] == 0
    assert metadata["byte_count"] == len(b"received bytes\n")
    assert payload.read_bytes() == b"received bytes\n"
    assert uploads()[0][0] == metadata


def test_unavailable_configured_spool_is_a_failure(monkeypatch, tmp_path):
    monkeypatch.setenv("A1_INBOX", str(tmp_path / "missing-mount"))
    with pytest.raises(FileNotFoundError):
        uploads()


def test_validation_does_not_apply_bytes_changed_after_receipt(monkeypatch, tmp_path):
    monkeypatch.setenv("A1_INBOX", str(tmp_path))
    with Upload("partner", "file.csv") as upload:
        upload.write(b"original bytes")
        upload.finish(complete=True)
    [(metadata, payload)] = uploads()
    payload.write_bytes(b"changed bytes")
    with pytest.raises(ChecksumMismatch), verified_csv(payload, metadata, block_bytes=16):
        pytest.fail("Checksum mismatch must be detected before reading records")


def test_spool_reserves_unwritten_bytes_across_uploads(monkeypatch, tmp_path):
    monkeypatch.setenv("A1_INBOX", str(tmp_path))
    limits = replace(load_limits(), spool_max_bytes=10, spool_min_free_bytes=1)
    with Upload("partner", "first.csv") as first, Upload("partner", "second.csv") as second:
        first.reserve(8, limits)
        first.write(b"csv")
        with pytest.raises(SpoolCapacityExceeded):
            second.reserve(3, limits)
        first.finish(complete=False)
        second.reserve(7, limits)
        second.write(b"another")
        second.finish(complete=True)
    assert sum(metadata["byte_count"] for metadata, _ in uploads()) == 10
