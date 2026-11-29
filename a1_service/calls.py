"""Validate the training CSV and partner call files without logging their contents."""

import csv
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation, localcontext
from typing import BinaryIO
from zoneinfo import ZoneInfo

MINSK = ZoneInfo("Europe/Minsk")
COLUMNS = ("call_id", "subscriber_id", "start_time", "duration_sec", "cost", "status")


@dataclass(frozen=True)
class Call:
    call_id: str
    subscriber_id: str
    start_time: datetime
    duration_sec: int
    cost: Decimal
    status: str


@dataclass(frozen=True)
class Rejection:
    line: int
    call_id: str | None
    reason: str


@dataclass
class Validation:
    records: list[tuple[int, Call]]
    rejections: list[Rejection]
    file_error: str | None = None

    @property
    def accepted(self):
        return [call for _, call in self.records]

    def quality(self):
        rejected = len({rejection.line for rejection in self.rejections})
        return {
            "rows": len(self.records) + rejected,
            "accepted": len(self.records),
            "rejected": rejected,
            "reasons": dict(Counter(item.reason for item in self.rejections)),
            "file_error": self.file_error,
        }

    def summary(self):
        totals = defaultdict(lambda: [0, 0, Decimal(0)])
        with localcontext() as context:
            context.prec = 48
            for _, call in self.records:
                if call.status == "completed":
                    total = totals[call.subscriber_id]
                    total[0] += 1
                    total[1] += call.duration_sec
                    total[2] += call.cost
        return [
            dict(subscriber_id=subscriber, successful_calls=count, duration_sec=duration, cost=cost)
            for subscriber, (count, duration, cost) in sorted(totals.items())
        ]


class InterruptedRow(Exception):
    pass


class RecordTooLarge(Exception):
    pass


class CsvLines:
    def __init__(self, stream, upload_complete, max_record_bytes):
        self.stream = stream
        self.line_number = 0
        self.upload_complete = upload_complete
        self.max_record_bytes = max_record_bytes
        self.record_bytes = 0
        self.record = []

    def __iter__(self):
        return self

    def __next__(self):
        if self.max_record_bytes is None:
            raw = self.stream.readline()
        else:
            raw = self.stream.readline(self.max_record_bytes - self.record_bytes + 1)
        if not raw:
            raise StopIteration
        self.line_number += 1
        self.record_bytes += len(raw)
        if self.max_record_bytes is not None and self.record_bytes > self.max_record_bytes:
            raise RecordTooLarge
        text = raw.decode("utf-8-sig" if self.line_number == 1 else "utf-8", errors="surrogateescape")
        self.record.append(text)
        if not self.upload_complete and not raw.endswith(b"\n"):
            raise InterruptedRow
        return text

    def reset_record(self):
        self.record.clear()
        self.record_bytes = 0

    def recovered_call_id(self, index):
        try:
            fields = next(csv.reader(self.record))
        except (csv.Error, StopIteration):
            return None
        return readable_call_id(fields, index, incomplete=True)


def invalid_utf8(value):
    return any("\udc80" <= char <= "\udcff" for char in value)


def readable_call_id(fields, index, *, incomplete=False):
    if index >= len(fields) - int(incomplete):
        return None
    value = fields[index].strip()
    if value and len(value) <= 128 and not invalid_utf8(value) and all(ord(c) >= 32 for c in value):
        return value
    return None


def parse_call(row):
    errors = []
    for key in ("call_id", "subscriber_id"):
        if not row[key]:
            errors.append(f"missing_{key}")
        elif len(row[key]) > 128 or any(ord(char) < 32 for char in row[key]):
            errors.append(f"invalid_{key}")

    try:
        start = datetime.fromisoformat(row["start_time"])
        if len(row["start_time"]) < 16 or row["start_time"][10] not in "T ":
            raise ValueError
        if start.tzinfo is None:
            start = start.replace(tzinfo=MINSK)
        start = start.astimezone(UTC).replace(tzinfo=None)
    except (ValueError, OverflowError):
        start = None
        errors.append("invalid_start_time")

    duration = None
    if not row["duration_sec"]:
        errors.append("missing_duration_sec")
    else:
        try:
            duration = int(row["duration_sec"])
            if duration < 0:
                errors.append("negative_duration_sec")
            elif duration >= 10**18:
                errors.append("invalid_duration_sec")
        except ValueError:
            errors.append("invalid_duration_sec")

    cost = None
    if not row["cost"]:
        errors.append("missing_cost")
    else:
        try:
            cost = Decimal(row["cost"])
            if not cost.is_finite():
                errors.append("invalid_cost")
            elif cost < 0:
                errors.append("negative_cost")
            else:
                with localcontext() as context:
                    context.prec = 38
                    if cost >= Decimal(10**19):
                        errors.append("invalid_cost")
                    else:
                        normalized = cost.quantize(Decimal("0.000000001"))
                        if cost != normalized:
                            errors.append("invalid_cost")
                        cost = normalized
        except InvalidOperation:
            errors.append("invalid_cost")

    status = row["status"].lower()
    if status not in ("completed", "failed"):
        errors.append("invalid_status")
    if errors:
        return None, errors
    return Call(row["call_id"], row["subscriber_id"], start, duration, cost, status), ()


@dataclass
class CsvStatus:
    file_error: str | None = None


def read_calls(stream: BinaryIO, status: CsvStatus, *, upload_complete=True, max_record_bytes=None):
    """Yield parsed rows and individual rejection reasons without retaining past rows."""
    lines = CsvLines(stream, upload_complete, max_record_bytes)
    reader = csv.reader(lines, strict=True)
    try:
        header = [column.strip() for column in next(reader)]
    except RecordTooLarge:
        status.file_error = "record_too_large"
        return
    except (StopIteration, csv.Error, UnicodeError, InterruptedRow):
        status.file_error = "invalid_header"
        return
    if len(header) != len(COLUMNS) or set(header) != set(COLUMNS):
        status.file_error = "invalid_header"
        return

    call_id_index = header.index("call_id")
    while True:
        start_line = reader.line_num + 1
        lines.reset_record()
        try:
            fields = next(reader)
        except StopIteration:
            break
        except RecordTooLarge:
            status.file_error = "record_too_large"
            yield Rejection(start_line, lines.recovered_call_id(call_id_index), status.file_error)
            break
        except InterruptedRow:
            yield Rejection(start_line, lines.recovered_call_id(call_id_index), "truncated_row")
            break
        except csv.Error as error:
            truncated = "unexpected end of data" in str(error)
            reason = "truncated_row" if truncated else "invalid_csv_syntax"
            status.file_error = reason
            yield Rejection(start_line, lines.recovered_call_id(call_id_index), reason)
            if truncated:
                break
            continue
        if not fields:
            continue
        if any(invalid_utf8(field) for field in fields):
            yield Rejection(start_line, readable_call_id(fields, call_id_index), "invalid_utf8")
            continue
        if len(fields) != len(header):
            yield Rejection(start_line, readable_call_id(fields, call_id_index), "invalid_column_count")
            continue
        row = dict(zip(header, (field.strip() for field in fields), strict=True))
        call, reasons = parse_call(row)
        if reasons:
            call_id = readable_call_id(fields, call_id_index)
            for reason in reasons:
                yield Rejection(start_line, call_id, reason)
        else:
            yield start_line, call


def validate_calls(stream: BinaryIO, *, partner=False, upload_complete=True) -> Validation:
    """Aggregate the small training CSV and provide the in-memory reference validator."""
    result = Validation([], [])
    status = CsvStatus()
    groups = defaultdict(list)
    for row in read_calls(stream, status, upload_complete=upload_complete):
        if isinstance(row, Rejection):
            result.rejections.append(row)
        else:
            groups[row[1].call_id].append(row)
    result.file_error = status.file_error

    for call_id, entries in groups.items():
        first, *duplicates = entries
        if partner and any(call != first[1] for _, call in duplicates):
            result.rejections.extend(Rejection(line, call_id, "conflicting_call_id") for line, _ in entries)
        else:
            result.records.append(first)
            result.rejections.extend(Rejection(line, call_id, "duplicate_call_id") for line, _ in duplicates)
    result.rejections.sort(key=lambda item: item.line)
    return result
