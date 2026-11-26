import io
from decimal import Decimal

from a1_service.calls import validate_calls


HEADER = b"call_id,subscriber_id,start_time,duration_sec,cost,status\n"


def test_call_validation_and_summary():
    result = validate_calls(io.BytesIO(HEADER + (
        b"x,a,2026-11-01T00:00:00,,5.50,completed\n"
        b"x,a,2026-11-01T00:00:00,120,5.50,completed\n"
        b"x,a,2026-11-01T00:00:00,121,5.50,completed\n"
        b"y,a,2026-11-01T02:00:00,0,0,failed\n"
        b"z,a,2026-11-01T02:00:00,10,0.30,completed\n"
        b"w,b,2026-11-01T02:00:00,-1,-2,completed\n"
    )))
    assert result.summary() == [
        {"subscriber_id": "a", "successful_calls": 2, "duration_sec": 130, "cost": Decimal("5.80")}
    ]
    assert result.quality() == {
        "rows": 6, "accepted": 3, "rejected": 3,
        "reasons": {"missing_duration_sec": 1, "duplicate_call_id": 1,
                    "negative_duration_sec": 1, "negative_cost": 1},
        "file_error": None,
    }


def test_partner_rejects_every_conflict_and_keeps_complete_prefix():
    result = validate_calls(io.BytesIO(HEADER + (
        b"x,a,2026-11-01T00:00:00,12,1.00,completed\n"
        b"x,a,2026-11-01T00:00:00,17,1.00,completed\n"
        b"y,a,2026-11-01T00:00:00,2,1.00,completed\n"
        b"z,a,2026-11-01T00:00:00,1,1.00,completed"
    )), partner=True, upload_complete=False)
    assert [row.call_id for row in result.accepted] == ["y"]
    assert [(row.line, row.reason) for row in result.rejections] == [
        (2, "conflicting_call_id"), (3, "conflicting_call_id"), (5, "truncated_row")
    ]
    assert result.rejections[-1].call_id == "z"


def test_bad_encoding_does_not_hide_valid_rows_and_short_rows_keep_their_id():
    result = validate_calls(io.BytesIO(HEADER + (
        b"before,1,2026-11-01T00:00:00,1,2,completed\n"
        b"bad,\xff,2026-11-01T00:00:00,1,2,completed\n"
        b"short,subscriber\n"
        b"after,2,2026-11-01T00:00:00,1,2,completed\n"
    )))
    assert [row.call_id for row in result.accepted] == ["before", "after"]
    assert [(row.line, row.call_id, row.reason) for row in result.rejections] == [
        (3, "bad", "invalid_utf8"), (4, "short", "invalid_column_count")
    ]


def test_truncated_quoted_record_reports_id_from_its_first_line():
    partial = validate_calls(io.BytesIO(HEADER + b'tail,"subscriber\nwrong,fragment'),
                             partner=True, upload_complete=False)
    complete = validate_calls(io.BytesIO(HEADER + b'tail,2,2026-11-01T00:00:00,1,2,"comp'),
                              partner=True)
    for result in (partial, complete):
        assert [(row.line, row.call_id, row.reason) for row in result.rejections] == [
            (2, "tail", "truncated_row")
        ]
