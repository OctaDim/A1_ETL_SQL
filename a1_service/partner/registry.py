"""Register a published receipt through the restricted definer-rights procedure."""

from datetime import datetime
from time import perf_counter_ns

from a1_service.db import acquire, elapsed_ms, execute

REGISTER = """
BEGIN
    etl_test.register_partner_file(:file_id, :partner_id, :filename, :received_at,
                                  :checksum, :byte_count, :upload_complete);
END;
"""


def register(pool, metadata):
    binds = dict(metadata)
    if isinstance(binds["received_at"], str):
        binds["received_at"] = datetime.fromisoformat(binds["received_at"])
    with acquire(pool) as connection, connection.cursor() as cursor:
        started = perf_counter_ns()
        execute(cursor, REGISTER, **binds)
        connection.commit()
        return elapsed_ms(started)
