"""Real HTTP, Oracle TCPS and repeatable ETL checks. Run as a module on the local stand."""

import hashlib
import json
import os
import secrets
import socket
import subprocess
import sys
import time
from datetime import datetime, timedelta
from decimal import Decimal
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import uuid4

import httpx

from a1_service.etl import runner as etl
from a1_service.calls import MINSK
from a1_service.db import connection_pool
from a1_service.partner.spool import Upload, uploads

HEADER = b"call_id,subscriber_id,start_time,duration_sec,cost,status\n"
ROOT = Path(__file__).resolve().parents[2]


def call(call_id, subscriber, duration="120", cost="5.50", status="completed", start="2026-11-01T00:00:00"):
    return f"{call_id},{subscriber},{start},{duration},{cost},{status}\n".encode()


def checked(response, status=200, *, oracle=True):
    assert response.status_code == status, (response.request.url.path, response.status_code, response.text)
    payload = response.json()
    if oracle:
        assert payload["db_elapsed_ms"] >= 0
    else:
        assert payload["db_elapsed_ms"] is None
    return payload["data"]


def wait_ready(client, process):
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError("API exited during startup")
        try:
            if client.get("/health").status_code == 200:
                return
        except httpx.TransportError:
            pass
        time.sleep(0.2)
    raise RuntimeError("API did not become ready")


def disconnected_upload(port, token, payload):
    with socket.create_connection(("127.0.0.1", port), timeout=10) as stream:
        header = (
            "POST /api/v1/partner/files HTTP/1.1\r\n"
            f"Host: localhost:{port}\r\nAuthorization: Bearer {token}\r\n"
            f"Content-Length: {len(payload) + 32}\r\nX-Filename: interrupted.csv\r\n\r\n"
        ).encode()
        stream.sendall(header + payload)
        stream.shutdown(socket.SHUT_WR)
        stream.recv(1024)


def assert_training(client):
    winner = checked(client.get("/api/v1/phones/best-installment"))
    assert winner["phone_id"] == 101 and winner["color_count"] == 2
    assert Decimal(winner["initial_payment"]) == 25
    report = checked(client.get("/api/v1/usage/files/daily", params={"report_date": "2026-11-01"}))
    assert [item["file_id"] for item in report] == list(range(1, 801))
    assert report[0]["unique_subscribers"] == report[0]["total_events"] == report[0]["calls"] == 1
    assert report[0]["call_minutes"] == 0.75
    assert report[1]["sms"] == 1
    assert report[2]["internet_mb"] == 0.28
    assert Decimal(report[3]["charge_without_discount"]) == Decimal("1.4")
    assert Decimal(report[3]["charge_with_discount"]) == Decimal("1.3")
    empty = checked(client.get("/api/v1/usage/files/daily", params={"report_date": "2026-11-03"}))
    assert empty == []
    prefixes = checked(client.get("/api/v1/tables/prefix-count"))
    assert (prefixes["ds"], prefixes["ref"], prefixes["total"]) == (1, 1, 2)
    assert prefixes["message"] == "DS: 1, REF: 1, total: 2"
    csv = HEADER + call("7", "subscriber-edu", cost="6.25") + call("7", "subscriber-edu")
    result = checked(client.post("/api/v1/calls/summary", content=csv), oracle=False)
    assert result["subscriber_summary"][0]["successful_calls"] == 1
    assert Decimal(result["subscriber_summary"][0]["cost"]) == Decimal("6.25")
    assert result["quality"]["reasons"] == {"duplicate_call_id": 1}


def assert_partner(client, port, env, work, tag, tokens):
    a, b = ({"Authorization": "Bearer " + token} for token in tokens)
    day = datetime.now(MINSK).date()
    date_args = {"from": day.isoformat(), "to": (day + timedelta(days=1)).isoformat()}
    data_window = {"from": "2026-11-01", "to": "2026-11-02"}
    upload_path = "/api/v1/partner/files"
    known_subscriber = "private-subscriber-" + tag

    def upload(blob, headers=a, name="arbitrary.dat"):
        return checked(client.post(upload_path, content=blob, headers={**headers, "X-Filename": name}),
                       201)["file_id"]

    def get(path, headers=a, params=None):
        return checked(client.get("/api/v1/partner" + path, headers=headers, params=params))

    def run(name, *, extra=()):
        process = subprocess.run(
            [sys.executable, "-m", "a1_service.etl", "--run-id", name, *extra],
            cwd=ROOT, env=env, capture_output=True, text=True, timeout=90, check=False,
        )
        assert known_subscriber not in process.stdout + process.stderr
        assert process.returncode == 0, process.stderr
        return [json.loads(line) for line in process.stderr.splitlines()]

    source = (HEADER + call("same", known_subscriber) +
              call("conflict", known_subscriber) + call("conflict", known_subscriber, "10") +
              call("fixable", known_subscriber, cost="") +
              call("next-day", known_subscriber, start="2026-11-02T00:00:00"))
    original = upload(source)
    same_batch = upload(source)
    other = upload(HEADER + call("same", "subscriber-b", cost="17.00"), b)
    bad = upload(b"not CSV and no valid header", name="invalid.txt")
    assert get(f"/files/{original}")["state"] == "pending"
    assert client.get(f"{upload_path}/{other}", headers=a).status_code == 404
    assert client.get(upload_path, params=date_args).status_code == 401

    partial = HEADER + call("partial", known_subscriber) + call("tail", known_subscriber)[:-5]
    disconnected_upload(port, tokens[0], partial)
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        files = get("/files", params=date_args)
        incomplete = next((file for file in files if file["filename"] == "interrupted.csv"), None)
        if incomplete:
            break
        time.sleep(0.1)
    else:
        raise AssertionError("Disconnected upload was not registered")
    assert incomplete["upload_complete"] == 0

    events = run("initial")
    processed = [event for event in events if event["event"] == "file_processed"]
    assert len(processed) == 5
    assert any(event["upload_interrupted"] for event in processed)
    report = get(f"/files/{original}/report")
    assert report["rejected"] == 3
    assert (report["added"], report["corrected"], report["changed"]) == (2, 0, 2)
    duplicate_report = get(f"/files/{same_batch}/report")
    assert duplicate_report["duplicate_of"] == original
    assert duplicate_report["accepted"] == duplicate_report["rejected"] == 0
    assert (duplicate_report["added"], duplicate_report["corrected"]) == (0, 0)
    assert report["reasons"] == {"conflicting_call_id": 2, "missing_cost": 1}
    assert [(r["line_number"], r["call_id"]) for r in report["rejections"][:2]] == [
        (3, "conflict"), (4, "conflict")
    ]
    assert report["subscriber_summary"][0]["successful_calls"] == 2
    original_changes = get(f"/files/{original}/history", params={"limit": 1, "kind": "created"})
    assert [row["call_id"] for row in original_changes] == ["same"]
    assert original_changes[0]["kind"] == "created" and original_changes[0]["previous_values"] is None
    assert Decimal(original_changes[0]["new_values"]["cost"]) == Decimal("5.50")
    assert get(f"/files/{same_batch}/history") == []
    assert client.get(f"{upload_path}/{original}/history", headers=b).status_code == 404
    assert get(f"/files/{bad}/report")["file_error"] == "invalid_header"
    partial_report = get(f"/files/{incomplete['file_id']}/report")
    assert partial_report["accepted"] == 1 and partial_report["reasons"] == {"truncated_row": 1}

    duplicate = upload(source)
    correction = upload(HEADER + call("same", known_subscriber, "0", "0", "failed"))
    upload(HEADER + call("fixable", known_subscriber, cost="2") + call("partial", known_subscriber)
           + call("tail", known_subscriber, "10", "1.00"))
    run("correction")
    assert get(f"/files/{duplicate}/report")["duplicate_of"] == original
    mart = get("/mart", params=data_window)
    assert {row["call_id"] for row in mart} == {"partial", "fixable", "tail"}
    assert Decimal(get("/mart", b, data_window)[0]["cost"]) == 17
    history = get("/history", params=date_args)
    assert len(history) == 1 and history[0]["previous_values"]["status"] == "completed"
    assert history[0]["new_values"]["status"] == "failed"
    assert datetime.fromisoformat(history[0]["edited"]).astimezone(MINSK).date() == day
    assert datetime.fromisoformat(history[0]["start_time"]).astimezone(MINSK).date().isoformat() == data_window["from"]
    assert get("/history", params={**date_args, "call_id": "same"}) == history
    assert get("/history", params={**date_args, "call_id": "other-call"}) == []
    assert get("/available-days", params={**date_args, "report": "history"}) == [day.isoformat()]
    if data_window != date_args:
        assert get("/history", params=data_window) == []
        assert get("/available-days", params={**data_window, "report": "history"}) == []
    correction_report = get(f"/files/{correction}/report")
    assert (correction_report["added"], correction_report["corrected"], correction_report["changed"]) == (0, 1, 1)
    file_badges = {row["file_id"]: row["corrected"] for row in get("/files", params=date_args)}
    assert file_badges[original] == 0 and file_badges[correction] == 1
    correction_detail = get(f"/files/{correction}")
    assert correction_detail["corrected"] == correction_detail["attempts"][0]["corrected"] == 1
    assert get(f"/files/{correction}/history", params={"kind": "created"}) == []
    changes = get(f"/files/{correction}/history", params={"kind": "corrected"})
    assert len(changes) == 1 and changes[0]["kind"] == "corrected"
    assert changes[0]["previous_values"] == history[0]["previous_values"]
    assert changes[0]["new_values"] == history[0]["new_values"]
    assert get(f"/files/{original}/history", params={"limit": 1}) == original_changes
    calls = get("/calls", params={**data_window, "subscriber_id": known_subscriber})
    assert any(row["call_id"] == "same" for row in calls)
    assert all(row["call_id"] != "next-day" for row in calls)
    assert len(get(f"/files/{original}/records")) == 2
    period_attempts = get("/file-reports", params=date_args)
    assert len(period_attempts) == 7
    assert next(row["corrected"] for row in period_attempts if row["file_id"] == correction) == 1
    period_report = get("/file-reports", params={**date_args, "file_id": original})
    assert period_report["reasons"] == report["reasons"]
    assert period_report["subscriber_summary"] == report["subscriber_summary"]

    resume = run("retry", extra=("--date", day.isoformat()))
    assert not any(event["event"] == "file_processed" for event in resume)
    run("new-validation", extra=("--mode", "revalidate", "--date", day.isoformat()))
    assert len(get(f"/files/{original}")["attempts"]) == 2
    correction_detail = get(f"/files/{correction}")
    assert correction_detail["corrected"] == 0
    assert [attempt["corrected"] for attempt in correction_detail["attempts"]] == [0, 1]
    assert get(f"/files/{original}/report", params={"attempt_id": report["attempt_id"]})["rejected"] == 3
    assert get(f"/files/{original}/history") == []
    assert get(f"/files/{original}/history", params={"attempt_id": report["attempt_id"], "limit": 1}) == original_changes
    assert len(get("/history", params=date_args)) == 1
    assert {row["call_id"] for row in get("/mart", params=data_window)} == {"partial", "fixable", "tail"}
    run("new-validation", extra=("--mode", "revalidate", "--date", day.isoformat()))
    assert len(get(f"/files/{original}")["attempts"]) == 2
    amount_adjustment = upload(HEADER + call("fixable", known_subscriber, cost="12"))
    run("amount-adjustment")
    adjustment_report = get(f"/files/{amount_adjustment}/report")
    assert (adjustment_report["added"], adjustment_report["corrected"], adjustment_report["changed"]) == (0, 1, 1)
    [adjustment] = get(f"/files/{amount_adjustment}/history", params={"kind": "corrected"})
    assert Decimal(adjustment["previous_values"]["cost"]) == 2
    assert Decimal(adjustment["new_values"]["cost"]) == 12
    [current] = [row for row in get("/mart", params=data_window) if row["call_id"] == "fixable"]
    assert Decimal(current["cost"]) == 12
    recovery_file = upload(HEADER + call("recovery", known_subscriber))
    with patch.dict(os.environ, {"A1_INBOX": env["A1_INBOX"]}):
        pool = connection_pool("worker")
        try:
            entry = next(row for row in uploads() if row[0]["file_id"] == recovery_file)
            prepared = etl.prepare(pool, entry, "resume", "rolled-back")
            original_write = etl.write_attempt

            def fail_after_writes(*args):
                original_write(*args)
                raise RuntimeError("simulated failure before commit")

            with patch.object(etl, "write_attempt", fail_after_writes):
                try:
                    etl.apply(pool, prepared, "resume", "rolled-back")
                except RuntimeError as error:
                    assert str(error) == "simulated failure before commit"
                else:
                    raise AssertionError("Expected the transaction to roll back")
        finally:
            pool.close()
    detail = get(f"/files/{recovery_file}")
    assert detail["state"] == "pending" and detail["attempts"] == []
    assert all(row["call_id"] != "recovery" for row in get("/mart", params=data_window))
    run("after-restart")
    assert any(row["call_id"] == "recovery" for row in get("/mart", params=data_window))
    with patch.dict(os.environ, {"A1_INBOX": env["A1_INBOX"]}):
        partner = f"integration-{tag}-0"
        original_bytes = HEADER + call("reverse-order", known_subscriber)

        def receipt(day, content):
            with patch("a1_service.partner.spool.utc_now", return_value=datetime(2026, 11, day, 1)):
                with Upload(partner, "out-of-order.csv") as file:
                    file.write(content)
                    return file.finish(complete=True)["file_id"]

        canonical = receipt(1, original_bytes)
        receipt(2, HEADER + call("reverse-order", known_subscriber, "0", "0", "failed"))
        third_day = receipt(3, original_bytes)
    run("reverse-third", extra=("--date", "2026-11-03"))
    assert get(f"/files/{third_day}/report")["duplicate_of"] == canonical
    assert get(f"/files/{canonical}")["state"] == "pending"
    assert all(row["call_id"] != "reverse-order" for row in get("/mart", params=data_window))
    run("reverse-second", extra=("--date", "2026-11-02"))
    run("reverse-first", extra=("--date", "2026-11-01"))
    run("reverse-revalidation", extra=("--mode", "revalidate", "--date", "2026-11-03"))
    assert get(f"/files/{third_day}/report")["accepted"] == 1
    assert all(row["call_id"] != "reverse-order" for row in get("/mart", params=data_window))
    assert known_subscriber not in (work / "api.log").read_text()


def check():
    with TemporaryDirectory(prefix="a1-service-check-") as directory, socket.socket() as listener:
        work = Path(directory)
        credential_path = work / "auth.json"
        tag = uuid4().hex[:16]
        tokens = [secrets.token_urlsafe(32) for _ in range(2)]
        credential_path.write_text(json.dumps([
            {"partner_id": f"integration-{tag}-{index}", "permissions": ["read", "upload"],
             "token_sha256": hashlib.sha256(token.encode()).hexdigest()}
            for index, token in enumerate(tokens)
        ]))
        credential_path.chmod(0o600)
        (work / "inbox").mkdir(mode=0o700)
        env = {**os.environ, "A1_API_AUTH_FILE": str(credential_path), "A1_INBOX": str(work / "inbox")}
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        with (work / "api.log").open("w+") as log:
            server = subprocess.Popen(
                [sys.executable, "-m", "uvicorn", "a1_service.api:app", "--fd", str(listener.fileno()),
                 "--no-access-log"], cwd=ROOT, env=env, stdout=log, stderr=log,
                pass_fds=(listener.fileno(),),
            )
            try:
                with httpx.Client(base_url=f"http://127.0.0.1:{port}", timeout=15) as client:
                    wait_ready(client, server)
                    assert_training(client)
                    assert_partner(client, port, env, work, tag, tokens)
            except BaseException:
                log.seek(0)
                print(log.read(), file=sys.stderr)
                raise
            finally:
                server.terminate()
                server.wait(timeout=15)
    print("HTTP, TCPS, Oracle reports and partner ETL: passed")


if __name__ == "__main__":
    check()
