"""The partner ETL's daily schedule in the DAG's Europe/Minsk timezone."""

import re

PROCESSING_TIME_KEY = "partner_charges_processing_time"
DEFAULT_PROCESSING_TIME = "03:00"


def daily_cron(value):
    if not isinstance(value, str) or not re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", value):
        raise ValueError(f"{PROCESSING_TIME_KEY} must be a time in HH:MM format")
    hour, minute = map(int, value.split(":"))
    return f"{minute} {hour} * * *"
