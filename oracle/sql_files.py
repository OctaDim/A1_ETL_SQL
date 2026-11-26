"""Read Oracle statements independently of the local container bootstrap."""

from pathlib import Path

SQL_DIR = Path(__file__).resolve().with_name("sql")


def sql(category, name):
    return (SQL_DIR / category / f"{name.lower()}.sql").read_text().strip()
