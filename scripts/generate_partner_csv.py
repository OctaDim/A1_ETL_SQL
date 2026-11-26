"""Generate deterministic partner CSV examples for manual uploads."""

import csv
from pathlib import Path

from a1_service.calls import COLUMNS

DESTINATION = Path(__file__).resolve().parents[1] / "examples" / "partner-csv"
EVENT_DATE = "2026-11-27"


def records(scenario, count):
    return [
        [f"manual-{scenario}-{index:03}", f"manual-subscriber-{(index - 1) % 6 + 1:02}",
         f"{EVENT_DATE}T09:{index:02}:00", str(30 + index * 4), f"1.{index:02}", "completed"]
        for index in range(1, count + 1)
    ]


def write_csv(name, rows, columns=COLUMNS):
    path = DESTINATION / name
    with path.open("w", encoding="utf-8", newline="") as stream:
        writer = csv.writer(stream, lineterminator="\n")
        writer.writerow(columns)
        writer.writerows(rows)
    return path


def main():
    DESTINATION.mkdir(parents=True, exist_ok=True)
    write_csv("01-valid-10.csv", records("valid", 10))

    missing = records("missing", 15)
    missing[1][3] = ""
    missing[4][4] = ""
    missing[8][3:5] = ["-10", "-0.50"]
    write_csv("02-missing-and-negative-15.csv", missing)

    duplicates = records("duplicates", 20)
    duplicates[2][2:] = ["bad-date", "unknown", "?", "unknown"]
    duplicates[5] = duplicates[4].copy()
    duplicates[9] = duplicates[8].copy()
    duplicates[9][4] = "9.75"
    write_csv("03-invalid-values-and-duplicates-20.csv", duplicates)

    header = tuple("duration_seconds" if name == "duration_sec" else name for name in COLUMNS)
    write_csv("04-invalid-header-25.csv", records("header", 25), header)

    truncated = write_csv("05-truncated-30.csv", records("truncated", 29))
    with truncated.open("a", encoding="utf-8", newline="") as stream:
        stream.write(f'manual-truncated-030,manual-subscriber-06,"{EVENT_DATE}T09:30:00')


if __name__ == "__main__":
    main()
