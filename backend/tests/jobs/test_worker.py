from rumbo.jobs.registry import JOBS
from rumbo.jobs.runner import Job, run_job
from rumbo.worker import register_jobs


class FakeScheduler:
    def __init__(self) -> None:
        self.added: list[dict] = []

    def add_job(self, func, trigger, **kwargs) -> None:
        self.added.append({"func": func, "trigger": trigger, **kwargs})


async def _noop(session, now) -> int:
    return 0


def test_registers_each_job_at_its_interval() -> None:
    scheduler = FakeScheduler()
    sessionmaker = object()
    jobs = [Job("a", _noop, 30), Job("b", _noop, 600)]

    register_jobs(scheduler, sessionmaker, jobs)  # type: ignore[arg-type]

    assert [(j["id"], j["seconds"]) for j in scheduler.added] == [("a", 30), ("b", 600)]
    for added in scheduler.added:
        assert added["func"] is run_job
        assert added["trigger"] == "interval"
        assert added["max_instances"] == 1
        assert added["args"][1] is sessionmaker


def test_default_registry_includes_auth_cleanup() -> None:
    scheduler = FakeScheduler()
    register_jobs(scheduler, object())  # type: ignore[arg-type]
    assert {j["id"] for j in scheduler.added} == {job.name for job in JOBS}
    assert "auth_cleanup" in {job.name for job in JOBS}
