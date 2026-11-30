"""Daily disk pressure check for raw partner files."""

import os
import subprocess
from datetime import timedelta
from pathlib import Path

import pendulum
from airflow.exceptions import AirflowSkipException
from airflow.sdk import dag, get_current_context, task
from airflow.timetables.trigger import CronTriggerTimetable

from a1_service.limits import load_limits
from orchestration.airflow.schedule import daily_cron


PROJECT = Path(__file__).resolve().parents[3]


@dag(
    dag_id="partner_spool_cleanup",
    start_date=pendulum.datetime(2026, 11, 27, tz="Europe/Minsk"),
    schedule=CronTriggerTimetable(daily_cron(load_limits().spool_cleanup_time), timezone="Europe/Minsk"),
    catchup=False,
    max_active_runs=1,
    is_paused_upon_creation=False,
    tags=["etl", "storage"],
)
def partner_spool_cleanup():
    @task(retries=2, retry_delay=timedelta(minutes=5))
    def cleanup_partner_files():
        if get_current_context()["dag_run"].run_type != "scheduled":
            raise AirflowSkipException("Partner spool cleanup runs on schedule")
        root = Path(os.environ.get("A1_PROJECT_DIR", PROJECT))
        python = os.environ.get("A1_ETL_PYTHON", str(root / ".venv" / "bin" / "python"))
        try:
            result = subprocess.run([python, "-m", "a1_service.etl.cleanup"], cwd=root, check=False)
        except OSError:
            raise RuntimeError("Could not start the partner cleanup runtime") from None
        if result.returncode != 0:
            raise RuntimeError("Partner spool cleanup failed. See the task log for event codes.")

    cleanup_partner_files()


dag = partner_spool_cleanup()
