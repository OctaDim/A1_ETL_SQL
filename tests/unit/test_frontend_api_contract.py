"""Compatibility contract between FastAPI and the web BFF."""

import hashlib
import importlib
import json
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient

from a1_service.api import app

ROUTES = importlib.import_module("a1_service.api.app")
REPORTS = importlib.import_module("a1_service.api.partner_queries")
TOKEN = "scoped-unit-test-token"


@pytest.fixture
def secured_api(monkeypatch, tmp_path):
    monkeypatch.setattr(
        app.state, "credentials",
        {hashlib.sha256(TOKEN.encode()).hexdigest(): ("buyer-a", frozenset({"read", "upload"}))},
        raising=False,
    )
    monkeypatch.setattr(app.state, "pool", object(), raising=False)
    monkeypatch.setenv("A1_INBOX", str(tmp_path))
    monkeypatch.setattr(ROUTES, "register", lambda pool, metadata: 7.0)
    selected = []

    def select(pool, sql, **binds):
        selected.append(binds["partner_id"])
        return [], 0.0

    monkeypatch.setattr(REPORTS, "select", select)
    return TestClient(app, headers={"Authorization": f"Bearer {TOKEN}"}), selected, tmp_path


def test_expected_partner_prevents_reads_and_uploads_with_mismatched_scope(secured_api):
    client, selected, inbox = secured_api
    headers = {"X-A1-Expected-Partner": "buyer-b"}
    files = client.get("/api/v1/partner/files?from=2026-01-01&to=2026-01-02", headers=headers)
    upload = client.post("/api/v1/partner/files", content=b"bytes", headers=headers)

    assert files.status_code == upload.status_code == 403
    assert "X-A1-Partner" not in files.headers
    assert "X-A1-Partner" not in upload.headers
    assert not selected
    assert not list(inbox.iterdir())


def test_partner_identity_is_confirmed_only_for_the_requested_scope(secured_api):
    client, selected, _ = secured_api
    path = "/api/v1/partner/files?from=2026-01-01&to=2026-01-02"
    legacy = client.get(path)
    request = client.get(path, headers={"X-A1-Expected-Partner": "buyer-a"})

    assert legacy.status_code == request.status_code == 200
    assert legacy.json() == request.json() == {"data": [], "db_elapsed_ms": 0.0}
    assert request.headers["X-A1-Partner"] == "buyer-a"
    assert "X-A1-Partner" not in legacy.headers
    assert selected == ["buyer-a", "buyer-a"]


@pytest.mark.parametrize(("report", "filter_name", "date_column"), [
    ("files", None, "received_at"),
    ("attempts", "file_id", "received_at"),
    ("calls", "subscriber_id", "start_time"),
    ("mart", "subscriber_id", "start_time"),
    ("history", "call_id", "start_time"),
])
def test_available_days_uses_report_scope_and_bound_filters(secured_api, monkeypatch, report, filter_name, date_column):
    client, _, _ = secured_api
    captured = []

    def select(pool, statement, **binds):
        captured.append((statement, binds))
        return [{"data_day": "2026-11-02"}], 3.0

    monkeypatch.setattr(REPORTS, "select", select)
    path = "/api/v1/partner/available-days"
    params = {"from": "2026-11-01", "to": "2026-12-01", "report": report}
    if filter_name:
        params[filter_name] = "f" * 32 if filter_name == "file_id" else "example-filter"
    assert client.get(path, params=params, headers={"X-A1-Expected-Partner": "buyer-b"}).status_code == 403
    assert client.get(path, params={**params, "to": "2027-01-01"}).status_code == 422
    response = client.get(path, params=params, headers={"X-A1-Expected-Partner": "buyer-a"})
    assert response.json() == {"data": ["2026-11-02"], "db_elapsed_ms": 3.0}
    assert response.headers["X-A1-Partner"] == "buyer-a"
    [(statement, binds)] = captured
    assert "Europe/Minsk" in statement and date_column in statement
    assert binds["partner_id"] == "buyer-a"
    assert binds["date_from"].isoformat() == "2026-10-31T21:00:00"
    if filter_name:
        assert binds[filter_name] == params[filter_name] and params[filter_name] not in statement


def test_upload_health_checks_scope_and_storage_without_creating_an_upload(secured_api, monkeypatch):
    client, _, inbox = secured_api
    monkeypatch.setattr(ROUTES, "select", lambda *_: ([{"ready": 1}], 2.0))
    path = "/api/v1/partner/upload/health"
    assert client.get(path, headers={"X-A1-Expected-Partner": "buyer-b"}).status_code == 403
    ready = client.get(path, headers={"X-A1-Expected-Partner": "buyer-a"})
    assert ready.status_code == 200
    assert ready.headers["X-A1-Partner"] == "buyer-a"
    assert ready.json() == {"data": {"ready": True}, "db_elapsed_ms": None}
    assert not list(inbox.iterdir())
    monkeypatch.setenv("A1_INBOX", str(inbox / "absent"))
    unavailable = client.get(path, headers={"X-A1-Expected-Partner": "buyer-a"})
    assert unavailable.status_code == 503
    assert unavailable.json() == {"data": {"ready": False}, "db_elapsed_ms": None}
    assert client.get("/health/api").json() == {"data": {"ready": True}, "db_elapsed_ms": None}


def test_legacy_and_utf8_headers_preserve_file_identity_and_raw_bytes(secured_api):
    client, _, inbox = secured_api
    payload = b"call_id\ncut-off\xff"
    encoded_name = quote("Звонки & отчёт.csv", safe="")
    legacy = client.post("/api/v1/partner/files", content=payload, headers={"X-Filename": "calls.csv"})
    scoped = client.post("/api/v1/partner/files", content=payload, headers={
        "X-Filename": "upload",
        "X-Filename-UTF8": encoded_name,
        "X-A1-Expected-Partner": "buyer-a",
    })

    assert legacy.status_code == scoped.status_code == 201
    assert scoped.headers["X-A1-Partner"] == "buyer-a"
    for response, name in [(legacy, "calls.csv"), (scoped, "Звонки & отчёт.csv")]:
        location = inbox / response.json()["data"]["file_id"]
        assert (location / "payload").read_bytes() == payload
        meta = json.loads((location / "metadata.json").read_text())
        assert (meta["filename"], meta["partner_id"]) == (name, "buyer-a")


@pytest.mark.parametrize("encoded", ["%C3%28", "bad%encoding"])
def test_invalid_utf8_file_metadata_is_rejected_before_writing(secured_api, encoded):
    client, _, inbox = secured_api
    response = client.post("/api/v1/partner/files", content=b"bytes", headers={
        "X-Filename-UTF8": encoded,
    })

    assert response.status_code == 400
    assert not list(inbox.iterdir())
