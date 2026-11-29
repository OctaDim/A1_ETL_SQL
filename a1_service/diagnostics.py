"""Log operational events without content or credentials from a partner upload."""

import json
import logging

import oracledb

from a1_service.partner.spool import ChecksumMismatch

logger = logging.getLogger("a1.etl")


def event(level, name, **fields):
    logger.log(level, "%s", json.dumps({"event": name, **fields}, separators=(",", ":")))


def error_type(error):
    if isinstance(error, ChecksumMismatch):
        return "spool_checksum_mismatch"
    if isinstance(error, oracledb.Error):
        return getattr(error.args[0], "full_code", "oracle_error")
    return "file_io" if isinstance(error, OSError) else "etl_error"
