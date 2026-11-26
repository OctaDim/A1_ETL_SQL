import pytest

from a1_service.etl.runner import ChecksumMismatch, validate
from a1_service.partner.spool import Upload, uploads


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
    with pytest.raises(ChecksumMismatch):
        validate(payload, metadata)
