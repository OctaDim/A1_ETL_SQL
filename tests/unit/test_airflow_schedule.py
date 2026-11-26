import pytest

from orchestration.airflow.schedule import DEFAULT_PROCESSING_TIME, daily_cron


@pytest.mark.parametrize(("time", "cron"), [(DEFAULT_PROCESSING_TIME, "0 3 * * *"), ("00:05", "5 0 * * *"),
                                            ("23:59", "59 23 * * *")])
def test_daily_processing_schedule(time, cron):
    assert daily_cron(time) == cron


@pytest.mark.parametrize("time", ["24:00", "12:60", "3:00", "03:00\n", "* * * * *", None])
def test_invalid_processing_time_does_not_reach_the_scheduler(time):
    with pytest.raises(ValueError):
        daily_cron(time)
