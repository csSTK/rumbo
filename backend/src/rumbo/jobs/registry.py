from rumbo.jobs.auth_cleanup import JOB as AUTH_CLEANUP
from rumbo.jobs.booking_attachment_purge import JOB as BOOKING_ATTACHMENT_PURGE
from rumbo.jobs.booking_extraction import JOB as BOOKING_EXTRACTION
from rumbo.jobs.calendar_pull import JOB as CALENDAR_PULL
from rumbo.jobs.calendar_push import JOB as CALENDAR_PUSH
from rumbo.jobs.chat_cleanup import JOB as CHAT_CLEANUP
from rumbo.jobs.document_reminders import JOB as DOCUMENT_REMINDERS
from rumbo.jobs.holiday_refresh import JOB as HOLIDAY_REFRESH
from rumbo.jobs.inbound_email_poll import JOB as INBOUND_EMAIL_POLL
from rumbo.jobs.inbound_mail_purge import JOB as INBOUND_MAIL_PURGE
from rumbo.jobs.inbound_mailbox_cleanup import JOB as INBOUND_MAILBOX_CLEANUP
from rumbo.jobs.on_trip_reminders import JOB as ON_TRIP_REMINDERS
from rumbo.jobs.opening_hours_fill import JOB as OPENING_HOURS_FILL
from rumbo.jobs.place_cleanup import JOB as PLACE_CLEANUP
from rumbo.jobs.push_delivery import JOB as PUSH_DELIVERY
from rumbo.jobs.runner import Job
from rumbo.jobs.stale_planner_runs import JOB as STALE_PLANNER_RUNS
from rumbo.jobs.storage_orphan_sweep import JOB as STORAGE_ORPHAN_SWEEP
from rumbo.jobs.transport_status import JOB as TRANSPORT_STATUS

# Add new jobs here; the worker schedules everything in this list.
JOBS: list[Job] = [
    AUTH_CLEANUP,
    CHAT_CLEANUP,
    DOCUMENT_REMINDERS,
    HOLIDAY_REFRESH,
    INBOUND_EMAIL_POLL,
    BOOKING_EXTRACTION,
    BOOKING_ATTACHMENT_PURGE,
    CALENDAR_PULL,
    CALENDAR_PUSH,
    INBOUND_MAIL_PURGE,
    INBOUND_MAILBOX_CLEANUP,
    ON_TRIP_REMINDERS,
    OPENING_HOURS_FILL,
    PLACE_CLEANUP,
    PUSH_DELIVERY,
    STALE_PLANNER_RUNS,
    STORAGE_ORPHAN_SWEEP,
    TRANSPORT_STATUS,
]
