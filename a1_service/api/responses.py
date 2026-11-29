"""Serialize amounts without rounding and distinguish training and UTC dates."""

from datetime import UTC, datetime
from decimal import Decimal

from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse


def serialization(value, field=None, *, utc=False):
    if isinstance(value, Decimal):
        if field in ("cost", "initial_payment", "charge_without_discount", "charge_with_discount"):
            return format(value, "f")
        return int(value) if value == value.to_integral_value() else float(value)
    if isinstance(value, datetime):
        return value.replace(tzinfo=UTC).isoformat() if utc else value.isoformat()
    if isinstance(value, dict):
        return {key: serialization(item, key, utc=utc) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [serialization(item, field, utc=utc) for item in value]
    return value


def envelope(data, elapsed=None, *, utc=False, status_code=200):
    body = {"data": serialization(data, utc=utc), "db_elapsed_ms": None if elapsed is None else round(elapsed, 3)}
    return JSONResponse(jsonable_encoder(body), status_code=status_code)
