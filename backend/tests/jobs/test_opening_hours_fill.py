from rumbo.jobs.opening_hours_fill import INTERVAL_SECONDS, JOB
from rumbo.jobs.registry import JOBS


async def test_job_is_registered() -> None:
    assert JOB in JOBS
    assert JOB.name == "opening_hours_fill"
    assert INTERVAL_SECONDS == JOB.interval_seconds == 60 * 60
