"""Register reproducible demo receipts in the ordinary ETL inbox."""

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import NAMESPACE_URL, uuid5

from a1_service.calls import COLUMNS, MINSK
from a1_service.db import connection_pool
from a1_service.partner.registry import register
from a1_service.partner.spool import fingerprint, publish, spool_root, utc_now

from .demo import PARTNER_USERS

FILE_COUNTS = {"partner-111": 15, "partner-333": 10}
ORIGINAL_INDEX = 1
CORRECTION_INDEX = 2
CORRECTED_CALLS = 5


def fixture_scenario(index):
    return (index - 1) % 8


def is_clean_fixture(login, index):
    return index > FILE_COUNTS[login] - 2


def fixture_stem(login, index):
    scenario = fixture_scenario(index)
    if is_clean_fixture(login, index):
        kind = "-clean"
    elif index == CORRECTION_INDEX:
        kind = "-mixed-correction"
    elif scenario == 0:
        # Keep the deterministic identity of earlier fixtures already on the stand.
        kind = "-multi"
    elif scenario == 6:
        kind = ""
    else:
        kind = "-mixed"
    return f"demo-{login}{kind}-{index:02}"


def csv_fixture(login, index, received, *, original_received=None):
    date = received.replace(tzinfo=UTC).astimezone(MINSK).date()
    call = fixture_stem(login, index)
    clean = is_clean_fixture(login, index)
    scenario = 0 if clean else fixture_scenario(index) or 1
    subscriber = f"demo-{login}-subscriber-001"
    if scenario == 6:
        subscriber = f"demo-{login}-subscriber-{(index - 1) % 3 + 1}"
    start = f"{date}T09:00:00"

    def row(suffix, duration, cost, *, subscriber_id=subscriber, start_time=start, status="completed", call_stem=call):
        return f"{call_stem}-{suffix},{subscriber_id},{start_time},{duration},{cost},{status}\n"

    header = ",".join(COLUMNS) + "\n"
    valid = row(1, 30 + index, "1.25")
    if scenario == 6:
        return (header.replace("duration_sec", "duration_seconds") + valid).encode("ascii")

    subscriber_count = 150 if index == FILE_COUNTS[login] else 50
    original_date = (original_received or received).replace(tzinfo=UTC).astimezone(MINSK).date()
    original_stem = fixture_stem(login, ORIGINAL_INDEX)
    rows = [header]
    for number in range(1, subscriber_count + 1):
        subscriber_id = f"demo-{login}-subscriber-{number:03}"
        duration = 30 + number % 60
        if index == CORRECTION_INDEX and number <= CORRECTED_CALLS:
            rows.append(row(f"{number}-1", duration, "2.75", subscriber_id=subscriber_id,
                            start_time=f"{original_date}T09:00:00", call_stem=original_stem))
        else:
            rows.append(row(f"{number}-1", duration, "1.25", subscriber_id=subscriber_id))
        if number % 10 == 0:
            rows.append(row(f"{number}-2", 60 + index, "2.50",
                            subscriber_id=subscriber_id, start_time=f"{date}T10:00:00"))
    if scenario == 0:
        return "".join(rows).encode("ascii")

    examples = {
        1: row(2, "", ""),
        2: row(2, -20, "-1.00"),
        3: valid,
        4: row(1, 30 + index, "3.75"),
        5: (row(2, "unknown", "?", start_time="bad-date", status="unknown")
            + f",,{start},30,1.25,completed\n"
            + f"{'a' * 129},{'b' * 129},{start},30,1.25,completed\n"
            + f"{call}-3,{subscriber}\n"),
        7: (f'"{call}-2"!,{subscriber},{start},30,1.25,completed\n'
            + f"{call}-3,{subscriber}\udcff,{start},30,1.25,completed\n"
            + f'{call}-4,{subscriber},"{date}T10:00:00'),
    }
    rows.extend((valid, examples[scenario]))
    return "".join(rows).encode("utf-8", errors="surrogateescape")


def demo_receipt(inbox, login, index, *, original_received=None, previous_received=None):
    filename = fixture_stem(login, index) + ".csv"
    partner_id = PARTNER_USERS[login]
    file_id = uuid5(NAMESPACE_URL, f"a1-etl-sql/demo/{partner_id}/{filename}").hex
    destination = inbox / file_id
    metadata = dict(file_id=file_id, partner_id=partner_id, filename=filename)
    if destination.exists():
        saved = json.loads((destination / "metadata.json").read_text(encoding="utf-8"))
        if not (destination / "payload").is_file() or any(saved.get(key) != value for key, value in metadata.items()):
            raise ValueError(f"Не совпадают метаданные демонстрационного файла {filename}")
        return saved

    received = utc_now()
    if previous_received is not None:
        received = max(received, previous_received + timedelta(microseconds=1))
    with TemporaryDirectory(prefix=".demo-fixture-", dir=inbox) as directory:
        staging = Path(directory)
        payload = staging / "payload"
        payload.write_bytes(csv_fixture(login, index, received, original_received=original_received))
        checksum = fingerprint(payload)
        return publish(staging, metadata, end=received, checksum=checksum, size=payload.stat().st_size, complete=True)


def seed(inbox, pool):
    for login, count in FILE_COUNTS.items():
        original = demo_receipt(inbox, login, ORIGINAL_INDEX)
        register(pool, original)
        original_received = datetime.fromisoformat(original["received_at"])
        previous_received = original_received
        for index in range(ORIGINAL_INDEX + 1, count + 1):
            receipt = demo_receipt(inbox, login, index, original_received=original_received,
                                   previous_received=previous_received)
            register(pool, receipt)
            previous_received = max(previous_received, datetime.fromisoformat(receipt["received_at"]))


if __name__ == "__main__":
    pool = connection_pool(maximum=1)
    try:
        seed(spool_root(), pool)
    finally:
        pool.close()
