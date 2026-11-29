"""Remove processed partner uploads when their spool volume is low on space."""

import logging
import shutil
from contextlib import closing
from datetime import timedelta

from a1_service.db import acquire, connection_pool, query
from a1_service.diagnostics import error_type, event
from a1_service.limits import load_limits
from a1_service.partner.spool import (
    FILE_ID, PURGE_PREFIX, capacity_lock, ensure_spool_root, processing_lock, published_uploads,
    sync_directory, utc_now,
)


PROCESSED_RECEIPT = """
    SELECT 1 AS ready
    FROM etl_test.partner_etl_files f
    JOIN etl_test.partner_etl_attempts a ON a.id = f.latest_attempt AND a.file_id = f.file_id
    WHERE f.file_id = :file_id AND f.checksum = :checksum AND f.received_at = :received_at
      AND f.state IN ('processed', 'partial', 'invalid', 'duplicate')
"""


def low_space(usage, percent):
    return usage.free * 100 < usage.total * percent


def finish_removal(folder):
    shutil.rmtree(folder)
    sync_directory(folder.parent)


def resume_removals(root):
    removed = 0
    for folder in root.glob(PURGE_PREFIX + "*"):
        file_id = folder.name.removeprefix(PURGE_PREFIX)
        if FILE_ID.fullmatch(file_id) and not folder.is_symlink() and folder.is_dir():
            with capacity_lock(root):
                finish_removal(folder)
            removed += 1
            event(logging.INFO, "spool_file_removal_resumed", file_id=file_id)
    return removed


def remove_old_receipts(root, candidates, limits):
    removed = 0
    with (closing(connection_pool("worker", maximum=1)) as pool,
          acquire(pool) as connection, connection.cursor() as cursor):
        for receipt, payload in candidates:
            if not low_space(shutil.disk_usage(root), limits.spool_cleanup_free_percent):
                break
            if not query(cursor, PROCESSED_RECEIPT, file_id=receipt["file_id"],
                         checksum=receipt["checksum"], received_at=receipt["received_at"]):
                continue
            folder = payload.parent
            if payload.is_symlink() or not payload.is_file() or payload.stat().st_size != receipt["byte_count"]:
                continue
            if any(path.name not in {".lock", "metadata.json", "payload"} for path in folder.iterdir()):
                continue
            with capacity_lock(root):
                if not low_space(shutil.disk_usage(root), limits.spool_cleanup_free_percent):
                    break
                purging = folder.with_name(PURGE_PREFIX + folder.name)
                folder.rename(purging)
                sync_directory(root)
                finish_removal(purging)
            removed += 1
            event(logging.INFO, "spool_file_removed", file_id=receipt["file_id"], bytes=receipt["byte_count"])
    return removed


def cleanup():
    limits = load_limits()
    root = ensure_spool_root()
    with processing_lock(root, exclusive=True):
        before = shutil.disk_usage(root)
        removed = resume_removals(root)
        if low_space(shutil.disk_usage(root), limits.spool_cleanup_free_percent):
            cutoff = utc_now() - timedelta(days=limits.spool_retention_days)
            candidates = [entry for entry in published_uploads(root) if entry[0]["received_at"] < cutoff]
            if candidates:
                removed += remove_old_receipts(root, candidates, limits)
        after = shutil.disk_usage(root)
    event(logging.WARNING if low_space(after, limits.spool_cleanup_free_percent) else logging.INFO,
          "spool_cleanup_finished", removed=removed, free_before_bytes=before.free, free_after_bytes=after.free,
          retention_days=limits.spool_retention_days, minimum_free_percent=limits.spool_cleanup_free_percent)
    return removed


def main():
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    try:
        cleanup()
    except Exception as error:
        event(logging.ERROR, "spool_cleanup_failed", error_code=error_type(error))
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
