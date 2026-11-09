from rumbo.jobs.auth_cleanup import JOB as AUTH_CLEANUP
from rumbo.jobs.runner import Job

# Add new jobs here; the worker schedules everything in this list.
JOBS: list[Job] = [AUTH_CLEANUP]
