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


def write_csv(name, rows, columns=COLUMNS, *, errors="strict"):
    path = DESTINATION / name
    with path.open("w", encoding="utf-8", errors=errors, newline="") as stream:
        writer = csv.writer(stream, lineterminator="\n")
        writer.writerow(columns)
        writer.writerows(rows)
    return path


def main():
    DESTINATION.mkdir(parents=True, exist_ok=True)
    write_csv("01-valid-10.csv", records("valid", 10))

    missing_duration = records("missing-duration", 15)
    missing_duration[4][3] = ""
    write_csv("06-missing-duration-15.csv", missing_duration)

    negative_cost = records("negative-cost", 20)
    negative_cost[9][4] = "-0.50"
    write_csv("07-negative-cost-20.csv", negative_cost)

    invalid_status = records("invalid-status", 30)
    invalid_status[14][5] = "unknown"
    write_csv("08-invalid-status-30.csv", invalid_status)

    missing = records("missing", 15)
    missing[1][3] = ""
    missing[4][4] = ""
    missing[8][3:5] = ["-10", "-0.50"]
    missing[10][0:2] = ["", ""]
    write_csv("02-missing-and-negative-15.csv", missing)

    duplicates = records("duplicates", 20)
    duplicates[2][2:] = ["bad-date", "unknown", "?", "unknown"]
    duplicates[5] = duplicates[4].copy()
    duplicates[9] = duplicates[8].copy()
    duplicates[9][4] = "9.75"
    duplicates[11][0:2] = ["a" * 129, "b" * 129]
    duplicates[13] = duplicates[13][:2]
    duplicates[15][3:5] = [str(10**18), "NaN"]
    duplicates[16][4] = "0.1234567891"
    duplicates[17][4] = str(10**19)
    write_csv("03-invalid-values-and-duplicates-20.csv", duplicates)

    header = tuple("duration_seconds" if name == "duration_sec" else name for name in COLUMNS)
    write_csv("04-invalid-header-25.csv", records("header", 25), header)

    truncated = write_csv("05-truncated-30.csv", records("truncated", 29))
    with truncated.open("a", encoding="utf-8", newline="") as stream:
        stream.write(f'manual-truncated-030,manual-subscriber-06,"{EVENT_DATE}T09:30:00')

    malformed = write_csv("09-invalid-csv-syntax-12.csv", records("syntax", 11))
    with malformed.open("a", encoding="utf-8", newline="") as stream:
        stream.write(f'"manual-syntax-012"!,manual-subscriber-06,{EVENT_DATE}T09:12:00,30,1.25,completed\n')

    bad_encoding = records("encoding", 12)
    bad_encoding[6][1] += "\udcff"
    write_csv("10-invalid-utf8-12.csv", bad_encoding, errors="surrogateescape")


if __name__ == "__main__":
    main()
