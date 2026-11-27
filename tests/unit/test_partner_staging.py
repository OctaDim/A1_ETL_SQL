from contextlib import nullcontext
from dataclasses import replace
from hashlib import sha256
from io import BytesIO

from a1_service.calls import CsvStatus, Rejection, read_calls
from a1_service.etl.staging import STAGE_REJECTION, STAGE_ROW, stage_file
from a1_service.limits import load_limits

HEADER = b"call_id,subscriber_id,start_time,duration_sec,cost,status\n"
ROW = b"a,subscriber,2026-01-01T10:00,1,1,completed\n"


def test_parser_stops_at_size_limit_inside_quoted_multiline_record():
    data = BytesIO(HEADER + ROW + b'a,"' + b"x" * 40 + b"\n" + b"y" * 1000)
    status = CsvStatus()
    first, rejected = read_calls(data, status, max_record_bytes=80)
    assert first[0] == 2
    assert rejected == Rejection(3, "a", "record_too_large")
    assert status.file_error == "record_too_large"
    assert data.tell() == len(HEADER + ROW) + 81


def test_stage_sends_candidate_duplicates_in_bounded_batches(tmp_path):
    path = tmp_path / "call.csv"
    prefix = b"a," + (b"s" * 128) + b",2026-01-01T10:00,1,1,"
    payload = HEADER + (prefix + b"completed\n") * 3 + prefix + b"bad\n"
    path.write_bytes(payload)
    calls = []

    class Sink:
        def cursor(self):
            return nullcontext(self)

        def setinputsizes(self, *_):
            pass

        def executemany(self, statement, rows):
            calls.append((statement, tuple(row[0] for row in rows)))

    limits = replace(load_limits(), batch_max_rows=1000, batch_max_bytes=510)
    result = stage_file(Sink(), path, {
        "checksum": sha256(payload).hexdigest(), "upload_complete": True,
    }, limits)

    assert result is None
    assert calls == [(STAGE_ROW, (2,)), (STAGE_ROW, (3,)), (STAGE_ROW, (4,)),
                     (STAGE_REJECTION, (5,))]
