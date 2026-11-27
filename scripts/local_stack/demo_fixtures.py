"""Register reproducible demo receipts in the ordinary ETL inbox."""

import json
from datetime import UTC
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import NAMESPACE_URL, uuid5

from a1_service.calls import COLUMNS, MINSK
from a1_service.db import connection_pool
from a1_service.partner.registry import register
from a1_service.partner.spool import fingerprint, publish, spool_root, utc_now

from .demo import PARTNER_USERS

FILE_COUNTS = {"partner-111": 15, "partner-333": 10}


def fixture_scenario(index):
    return (index - 1) % 8


def fixture_stem(login, index):
    scenario = fixture_scenario(index)
    if scenario == 0:
        kind = "-multi"
    elif scenario == 6:
        kind = ""
    else:
        kind = "-mixed"
    return f"demo-{login}{kind}-{index:02}"


def csv_fixture(login, index, received):
    date = received.replace(tzinfo=UTC).astimezone(MINSK).date()
    call = fixture_stem(login, index)
    scenario = fixture_scenario(index)
    subscriber = f"demo-{login}-subscriber-001"
    if scenario == 6:
        subscriber = f"demo-{login}-subscriber-{(index - 1) % 3 + 1}"
    start = f"{date}T09:00:00"

    def row(suffix, duration, cost, *, subscriber_id=subscriber, start_time=start, status="completed"):
        return f"{call}-{suffix},{subscriber_id},{start_time},{duration},{cost},{status}\n"

    header = ",".join(COLUMNS) + "\n"
    valid = row(1, 30 + index, "1.25")
    if scenario == 6:
        return (header.replace("duration_sec", "duration_seconds") + valid).encode("ascii")

    subscriber_count = 150 if scenario == 0 and (index - 1) % 16 else 50
    rows = [header]
    for number in range(1, subscriber_count + 1):
        subscriber_id = f"demo-{login}-subscriber-{number:03}"
        rows.append(row(f"{number}-1", 30 + number % 60, "1.25", subscriber_id=subscriber_id))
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


def demo_receipt(inbox, login, index):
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
    with TemporaryDirectory(prefix=".demo-fixture-", dir=inbox) as directory:
        staging = Path(directory)
        payload = staging / "payload"
        payload.write_bytes(csv_fixture(login, index, received))
        checksum = fingerprint(payload)
        return publish(staging, metadata, end=received, checksum=checksum, size=payload.stat().st_size, complete=True)


def seed(inbox, pool):
    for login, count in FILE_COUNTS.items():
        for index in range(1, count + 1):
            register(pool, demo_receipt(inbox, login, index))


if __name__ == "__main__":
    pool = connection_pool(maximum=1)
    try:
        seed(spool_root(), pool)
    finally:
        pool.close()
