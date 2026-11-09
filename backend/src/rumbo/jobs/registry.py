from rumbo.jobs.auth_cleanup import JOB as AUTH_CLEANUP
from rumbo.jobs.chat_cleanup import JOB as CHAT_CLEANUP
from rumbo.jobs.document_reminders import JOB as DOCUMENT_REMINDERS
from rumbo.jobs.runner import Job

# Add new jobs here; the worker schedules everything in this list.
JOBS: list[Job] = [AUTH_CLEANUP, CHAT_CLEANUP, DOCUMENT_REMINDERS]
