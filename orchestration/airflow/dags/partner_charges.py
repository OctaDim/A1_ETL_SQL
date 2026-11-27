"""Daily partner charges and explicit revalidation in Apache Airflow 3."""

import os
import subprocess
from datetime import date, timedelta
from pathlib import Path

import pendulum
from airflow.exceptions import AirflowFailException
from airflow.sdk import Param, Variable, dag, get_current_context, task

from a1_service.limits import load_limits
from orchestration.airflow.schedule import DEFAULT_PROCESSING_TIME, PROCESSING_TIME_KEY, daily_cron

PROJECT = Path(__file__).resolve().parents[3]


@dag(
    dag_id="partner_charges",
    start_date=pendulum.datetime(2026, 1, 1, tz="Europe/Minsk"),
    schedule=daily_cron(Variable.get(PROCESSING_TIME_KEY, default=DEFAULT_PROCESSING_TIME)),
    catchup=False,
    max_active_runs=load_limits().etl_max_active_runs,
    params={
        "mode": Param("resume", enum=["resume", "revalidate"]),
        "receipt_date": Param(None, type=["null", "string"], format="date"),
    },
    tags=["etl", "oracle"],
)
def partner_charges():
    @task
    def select_scope():
        params = get_current_context()["params"]
        mode = params["mode"]
        selected = params["receipt_date"]
        if selected is not None:
            try:
                selected = date.fromisoformat(selected).isoformat()
            except (TypeError, ValueError):
                raise AirflowFailException("Select a valid receipt date") from None
        if mode == "revalidate" and selected is None:
            raise AirflowFailException("Revalidation requires a receipt date")
        return {"mode": mode, "receipt_date": selected}

    @task(retries=2, retry_delay=timedelta(minutes=5))
    def process_files(scope):
        root = Path(os.environ.get("A1_PROJECT_DIR", PROJECT))
        python = os.environ.get("A1_ETL_PYTHON", str(root / ".venv" / "bin" / "python"))
        command = [python, "-m", "a1_service.etl", "--mode", scope["mode"],
                   "--run-id", get_current_context()["run_id"]]
        if scope["receipt_date"]:
            command.extend(("--date", scope["receipt_date"]))
        try:
            result = subprocess.run(command, cwd=root, check=False)
        except OSError:
            raise RuntimeError("Could not start the partner ETL runtime") from None
        if result.returncode != 0:
            raise RuntimeError("Partner ETL returned a failure. See the task log for event codes.")

    process_files(select_scope())


dag = partner_charges()
