import ipaddress
import logging
import re
import ssl
from functools import lru_cache
from pathlib import Path
from typing import Literal
from urllib.parse import quote, urlsplit

from pydantic import Field, SecretStr, ValidationInfo, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+")
_TRANSIT_CONTACT_MAX_LENGTH = 200

# The single dev .env lives at the repo root (shared with docker compose);
# backend/.env is an optional override. Paths are absolute, so cwd doesn't matter.
BACKEND_DIR = Path(__file__).resolve().parents[2]
REPO_ROOT_ENV_FILE = BACKEND_DIR.parent / ".env"
BACKEND_ENV_FILE = BACKEND_DIR / ".env"


# api.openrouteservice.org answers 410 Gone; HeiGIT moved the hosted service here.
DEFAULT_ORS_URL = "https://api.heigit.org/openrouteservice"

# Hosts where RUMBO_DEV_LOGIN may be enabled.
LOCAL_HOSTS = ("localhost", "127.0.0.1")
MIN_SECRET_KEY_LENGTH = 32


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(REPO_ROOT_ENV_FILE, BACKEND_ENV_FILE),
        extra="ignore",
        populate_by_name=True,
        # docker-compose.prod.yml passes every setting as ${VAR:-} (empty when unset): an empty
        # value means "not set" and falls back to the default (also DATABASE_URL, PHOTON_URL, ...).
        env_ignore_empty=True,
        # A settings error names the field and rule but never the raw value (pydantic would
        # otherwise print input_value, e.g. a credential in TRANSIT_CONTACT, into the traceback).
        hide_input_in_errors=True,
    )

    # Database: built from DB_* unless DATABASE_URL is set (an empty value counts as unset).
    db_host: str = Field(default="localhost", validation_alias="DB_HOST")
    db_port: int = Field(default=5432, validation_alias="DB_PORT")
    db_user: str = Field(default="rumbo", validation_alias="DB_USER")
    # No default: a forgotten password must not silently become a well-known one.
    db_password: str = Field(default="", validation_alias="DB_PASSWORD")
    db_name: str = Field(default="rumbo", validation_alias="DB_NAME")
    database_url: str = Field(default="", validation_alias="DATABASE_URL")
    # TLS to the database (asyncpg modes). Unset: asyncpg's default, or whatever DATABASE_URL says
    # (`?ssl=require`). DB_SSLROOTCERT is a CA bundle for verify-ca / verify-full (private CAs).
    db_sslmode: Literal["", "disable", "allow", "prefer", "require", "verify-ca", "verify-full"] = (
        Field(default="", validation_alias="DB_SSLMODE")
    )
    db_sslrootcert: str = Field(default="", validation_alias="DB_SSLROOTCERT")
    # Master key for encrypted user secrets, attachments and CSRF tokens. Optional at load time
    # so health checks and migrations need only the DB settings; code that needs it calls
    # require_secret_key(), which fails fast.
    secret_key: SecretStr | None = Field(default=None, validation_alias="RUMBO_SECRET_KEY")

    # Public URL of the app (magic links and post-login redirects point here).
    public_app_url: str = Field(default="http://localhost:5173", validation_alias="PUBLIC_APP_URL")
    # Session/CSRF cookies are Secure; only switch off for plain-http local dev.
    cookie_secure: bool = Field(default=True, validation_alias="RUMBO_COOKIE_SECURE")

    # A session ends this many days after sign-in however often it is used (the sliding 30-day
    # window cannot extend it past this).
    session_max_days: int = Field(default=90, gt=0, validation_alias="RUMBO_SESSION_MAX_DAYS")

    # Dev-only: POST /auth/dev-login signs in any email without a magic link. Never enable on
    # a real host; refused together with Secure cookies.
    dev_login: bool = Field(default=False, validation_alias="RUMBO_DEV_LOGIN")

    # Who may create a new account: comma-separated emails and `@domain` entries (case-insensitive,
    # a domain entry matches that exact domain only). Empty = open signup. Existing users and
    # addresses with a pending trip invite can always sign in.
    signup_allowed_emails: str = Field(default="", validation_alias="RUMBO_SIGNUP_ALLOWED_EMAILS")
    # Instance-wide cap on login mails per hour (all addresses together), on top of the per-address
    # and per-IP limits; a mail over the cap is dropped silently (the answer never changes).
    magic_link_hourly_limit: int = Field(
        default=300, gt=0, validation_alias="RUMBO_MAGIC_LINK_HOURLY_LIMIT"
    )

    # Serve the interactive API docs (/api/docs) and /api/openapi.json. Off by default: on a
    # public instance the full API surface is not published. Switch on for development.
    api_docs: bool = Field(default=False, validation_alias="RUMBO_API_DOCS")

    # Outgoing mail (Mailpit in dev: localhost:1025, no TLS, no auth).
    smtp_host: str = Field(default="localhost", validation_alias="SMTP_HOST")
    smtp_port: int = Field(default=1025, validation_alias="SMTP_PORT")
    smtp_user: str | None = Field(default=None, validation_alias="SMTP_USER")
    smtp_password: SecretStr | None = Field(default=None, validation_alias="SMTP_PASSWORD")
    smtp_from: str = Field(default="Rumbo <login@rumbo.localhost>", validation_alias="SMTP_FROM")
    smtp_tls: Literal["none", "starttls", "tls"] = Field(
        default="none", validation_alias="SMTP_TLS"
    )

    # Mailbox that receives forwarded booking emails (polled by the worker). Users get
    # the plus-address `<local>+<inbox_token>@<domain>`; unset means the forwarding address
    # cannot be shown yet.
    imap_address: str | None = Field(default=None, validation_alias="IMAP_ADDRESS")
    # Polled mailbox (TLS only, implicit TLS on 993). Unset IMAP_HOST: the poll job does nothing.
    imap_host: str | None = Field(default=None, validation_alias="IMAP_HOST")
    imap_port: int = Field(default=993, gt=0, validation_alias="IMAP_PORT")
    imap_user: str | None = Field(default=None, validation_alias="IMAP_USER")
    imap_password: SecretStr | None = Field(default=None, validation_alias="IMAP_PASSWORD")
    imap_folder: str = Field(default="INBOX", min_length=1, validation_alias="IMAP_FOLDER")
    # Mails larger than this are dropped unread (checked via RFC822.SIZE before any download).
    imap_max_bytes: int = Field(default=10 * 1024 * 1024, gt=0, validation_alias="IMAP_MAX_BYTES")
    # Raw booking mails are deleted from storage after this many days (the review rows stay).
    inbound_mail_retention_days: int = Field(
        default=30, gt=0, validation_alias="INBOUND_MAIL_RETENTION_DAYS"
    )

    # \Seen mails older than this many days are deleted from the polled mailbox (our own raw
    # copy has its own retention above).
    imap_cleanup_days: int = Field(default=30, gt=0, validation_alias="IMAP_CLEANUP_DAYS")

    # MapTiler key for place search (server-side only; never sent to the client).
    maptiler_key: SecretStr | None = Field(default=None, validation_alias="MAPTILER_KEY")

    # OpenRouteService key for drive times and route geometry (server-side only).
    ors_key: SecretStr | None = Field(default=None, validation_alias="ORS_KEY")
    # OpenRouteService base URL (HeiGIT hosted by default; set it for a self-hosted instance).
    ors_url: str = Field(default=DEFAULT_ORS_URL, validation_alias="ORS_URL")

    # Live train status (rumbo-xee). Each provider is off without its keys; server-side only.
    # DB API Marketplace "Timetables" API (Germany): client id + api key.
    db_client_id: str | None = Field(default=None, validation_alias="RUMBO_DB_CLIENT_ID")
    db_api_key: SecretStr | None = Field(default=None, validation_alias="RUMBO_DB_API_KEY")
    # opentransportdata.swiss (OJP 2.0, Switzerland): Bearer token.
    swiss_api_key: SecretStr | None = Field(default=None, validation_alias="RUMBO_SWISS_API_KEY")

    # Calendar sync (rumbo-rmh). Google Calendar needs all three; CalDAV needs nothing here.
    google_calendar_client_id: str | None = Field(
        default=None, validation_alias="GOOGLE_CALENDAR_CLIENT_ID"
    )
    google_calendar_client_secret: SecretStr | None = Field(
        default=None, validation_alias="GOOGLE_CALENDAR_CLIENT_SECRET"
    )
    calendar_oauth_redirect_url: str | None = Field(
        default=None, validation_alias="CALENDAR_OAUTH_REDIRECT_URL"
    )
    # Calendar provider requests per minute per connected account (push and pull share it).
    calendar_sync_account_rate_limit: int = Field(
        default=30, gt=0, validation_alias="CALENDAR_SYNC_ACCOUNT_RATE_LIMIT"
    )
    # Overpass API (OpenStreetMap) for POI search; public data, no key. Self-hosters can
    # point this at their own instance.
    overpass_url: str = Field(
        default="https://overpass-api.de/api/interpreter", validation_alias="OVERPASS_URL"
    )
    overpass_timeout: float = Field(default=30, gt=0, validation_alias="OVERPASS_TIMEOUT")
    overpass_query_timeout: int = Field(default=25, gt=0, validation_alias="OVERPASS_QUERY_TIMEOUT")
    # Photon (komoot) geocoder for lodging name search; optional, unset = Photon off. The URL
    # comes only from server config (never from users); only http/https is accepted.
    photon_url: str | None = Field(default=None, validation_alias="PHOTON_URL")
    photon_timeout: float = Field(default=5, gt=0, validation_alias="PHOTON_TIMEOUT")
    # Public transport planning for city trips: a MOTIS 2 API (default: Transitous, a community
    # service for non-commercial open-source use). The operator's contact (email or URL) goes
    # into the User-Agent as Transitous asks; unset = transit planning off.
    transit_url: str = Field(default="https://api.transitous.org", validation_alias="TRANSIT_URL")
    transit_contact: str | None = Field(default=None, validation_alias="TRANSIT_CONTACT")
    transit_timeout: float = Field(default=10, gt=0, validation_alias="TRANSIT_TIMEOUT")
    transit_sources_url: str = Field(
        default="https://transitous.org/sources", validation_alias="TRANSIT_SOURCES_URL"
    )
    # Plans per user per minute, and upstream requests per 24 h for the whole instance (below
    # Transitous' 720/day guidance; cache hits do not count).
    transit_rate_limit: int = Field(default=10, gt=0, validation_alias="TRANSIT_RATE_LIMIT")
    transit_daily_limit: int = Field(default=600, gt=0, validation_alias="TRANSIT_DAILY_LIMIT")
    # Travel-time matrix requests per user per hour (stop-order optimisation, uses ORS quota).
    routing_matrix_rate_limit: int = Field(
        default=30, gt=0, validation_alias="ROUTING_MATRIX_RATE_LIMIT"
    )
    # Overnight-suggestion requests per user per minute (charged up front, cached or not).
    overnight_suggestions_rate_limit: int = Field(
        default=10, gt=0, validation_alias="OVERNIGHT_SUGGESTIONS_RATE_LIMIT"
    )
    # Uncached place searches per user per minute for overnight suggestions (cache hits are free).
    # One request searches up to 5 nights x (10 km + 25 km for up to 4 categories + 1 charging
    # search) = 45 times, so 60 lets one worst-case request through. A lower value only logs a
    # warning at first use. A request that runs out halfway answers 429; complete answers it
    # already fetched stay cached for the retry (a full 50-result answer is never cached).
    overnight_provider_search_limit: int = Field(
        default=60, gt=0, validation_alias="OVERNIGHT_PROVIDER_SEARCH_LIMIT"
    )
    # Chat proposal previews per user per hour (each one may route up to 10 new legs).
    assistant_preview_rate_limit: int = Field(
        default=30, gt=0, validation_alias="ASSISTANT_PREVIEW_RATE_LIMIT"
    )
    # Instance-wide caps on upstream requests per 24 h (sliding window, per process) so farmed
    # accounts cannot use up the shared quotas. The defaults match the free tiers (MapTiler,
    # HeiGIT ORS directions and matrix); raise them for a paid plan or a self-hosted instance.
    geocoding_daily_limit: int = Field(default=3000, gt=0, validation_alias="GEOCODING_DAILY_LIMIT")
    routing_daily_limit: int = Field(default=2000, gt=0, validation_alias="ROUTING_DAILY_LIMIT")
    # Routed legs one user's writes may cost per 24 h (sliding, per process); above it the write
    # still succeeds and the legs stay uncomputed until the window slides.
    routing_user_daily_limit: int = Field(
        default=500, gt=0, validation_alias="ROUTING_USER_DAILY_LIMIT"
    )
    routing_matrix_daily_limit: int = Field(
        default=500, gt=0, validation_alias="ROUTING_MATRIX_DAILY_LIMIT"
    )
    poi_daily_limit: int = Field(default=5000, gt=0, validation_alias="POI_DAILY_LIMIT")
    # Open-Meteo daily forecast (weather warnings); keyless; own instance possible.
    open_meteo_url: str = Field(
        default="https://api.open-meteo.com/v1/forecast", validation_alias="OPEN_METEO_URL"
    )
    open_meteo_timeout: float = Field(default=10, gt=0, validation_alias="OPEN_METEO_TIMEOUT")
    # Nager.Date public holidays (per-day holiday hints); keyless; own instance possible.
    holidays_url: str = Field(default="https://date.nager.at", validation_alias="HOLIDAYS_URL")
    holidays_daily_cap: int = Field(default=1000, gt=0, validation_alias="HOLIDAYS_DAILY_CAP")
    # Opening-hours fill (Overpass lookups for places without hours; the worker job also refreshes
    # old stored ones): places per worker run, Overpass calls per 24 h (per process) and on-demand
    # fills per user per minute.
    opening_hours_fill_batch: int = Field(
        default=200, gt=0, validation_alias="OPENING_HOURS_FILL_BATCH"
    )
    opening_hours_daily_cap: int = Field(
        default=500, gt=0, validation_alias="OPENING_HOURS_DAILY_CAP"
    )
    hours_fill_rate_limit: int = Field(default=10, gt=0, validation_alias="HOURS_FILL_RATE_LIMIT")
    # POI searches per user per minute (each can reach the shared Overpass instance).
    poi_rate_limit: int = Field(default=30, gt=0, validation_alias="POI_RATE_LIMIT")
    # Place searches per user per minute (each reaches the shared MapTiler quota).
    place_search_rate_limit: int = Field(
        default=60, gt=0, validation_alias="PLACE_SEARCH_RATE_LIMIT"
    )
    share_rate_limit: int = Field(default=60, gt=0, validation_alias="SHARE_RATE_LIMIT")
    # Trip duplicates and template saves/uses per user per minute (each writes a whole trip).
    template_rate_limit: int = Field(default=20, gt=0, validation_alias="TEMPLATE_RATE_LIMIT")
    # Group invite links created or rotated per user per hour.
    invite_link_rate_limit: int = Field(default=20, gt=0, validation_alias="INVITE_LINK_RATE_LIMIT")
    # Public join-link requests (preview and join) per client IP per minute (dead tokens count
    # too) and per token per hour (high enough for a large group behind one link).
    join_ip_rate_limit: int = Field(default=30, gt=0, validation_alias="JOIN_IP_RATE_LIMIT")
    join_token_rate_limit: int = Field(default=120, gt=0, validation_alias="JOIN_TOKEN_RATE_LIMIT")
    # Public calendar-feed requests per client IP per minute (unknown tokens count too).
    calendar_feed_rate_limit: int = Field(
        default=60, gt=0, validation_alias="CALENDAR_FEED_RATE_LIMIT"
    )
    # Trip invites per hour: per inviting user, and per invited address (across all trips).
    invite_rate_limit: int = Field(default=20, gt=0, validation_alias="INVITE_RATE_LIMIT")
    invite_email_rate_limit: int = Field(
        default=3, gt=0, validation_alias="INVITE_EMAIL_RATE_LIMIT"
    )

    # Reverse proxies whose X-Forwarded-For is believed (comma-separated IPs/CIDRs).
    # Empty = trust nobody: rate limits key on the direct peer address.
    trusted_proxies: str = Field(default="", validation_alias="RUMBO_TRUSTED_PROXIES")

    # Where uploaded documents (document vault) are stored, encrypted. Mount a volume here.
    storage_dir: Path = Field(default=BACKEND_DIR / "storage", validation_alias="RUMBO_STORAGE_DIR")
    document_max_bytes: int = Field(
        default=10 * 1024 * 1024, gt=0, validation_alias="RUMBO_DOCUMENT_MAX_BYTES"
    )
    # Largest accepted journal photo upload (before it is resized and re-encoded).
    photo_max_bytes: int = Field(
        default=15 * 1024 * 1024, gt=0, validation_alias="RUMBO_PHOTO_MAX_BYTES"
    )
    # Per-user storage quota over documents, booking attachments and journal photos, in MB.
    user_storage_quota_mb: float = Field(
        default=1024, gt=0, validation_alias="RUMBO_USER_STORAGE_QUOTA_MB"
    )
    # Document and booking-attachment uploads per user per minute.
    upload_rate_limit: int = Field(default=30, gt=0, validation_alias="RUMBO_UPLOAD_RATE_LIMIT")
    # Journal photos decoded and re-encoded at the same time in one API process (memory bound).
    image_concurrency: int = Field(default=2, gt=0, validation_alias="RUMBO_IMAGE_CONCURRENCY")
    # Largest accepted GPX track upload.
    gpx_max_bytes: int = Field(
        default=2 * 1024 * 1024, gt=0, validation_alias="RUMBO_GPX_MAX_BYTES"
    )

    # Allow AI provider base URLs that resolve to private/loopback addresses (e.g. a
    # local Ollama on the same host). Off by default (SSRF protection).
    ai_allow_private_urls: bool = Field(
        default=False, validation_alias="RUMBO_AI_ALLOW_PRIVATE_URLS"
    )

    # Web Push (VAPID). All three must be set to enable push; the public key is served to
    # browsers, the private key never leaves the server. Subject: mailto: or https: URL.
    vapid_public_key: str | None = Field(default=None, validation_alias="RUMBO_VAPID_PUBLIC_KEY")
    vapid_private_key: SecretStr | None = Field(
        default=None, validation_alias="RUMBO_VAPID_PRIVATE_KEY"
    )
    vapid_subject: str | None = Field(default=None, validation_alias="RUMBO_VAPID_SUBJECT")

    # Native push for the Capacitor apps (FCM for Android, APNs for iOS). Each platform is
    # optional and only enabled when its settings are complete; secrets never leave the server.
    fcm_service_account_json: SecretStr | None = Field(
        default=None, validation_alias="FCM_SERVICE_ACCOUNT_JSON"
    )
    apns_key_id: str | None = Field(default=None, validation_alias="APNS_KEY_ID")
    apns_team_id: str | None = Field(default=None, validation_alias="APNS_TEAM_ID")
    apns_key_p8: SecretStr | None = Field(default=None, validation_alias="APNS_KEY_P8")
    apns_bundle_id: str | None = Field(default=None, validation_alias="APNS_BUNDLE_ID")
    apns_environment: Literal["production", "sandbox"] = Field(
        default="production", validation_alias="APNS_ENVIRONMENT"
    )

    # Daily AI limits per user (UTC day). They only guard against runaway loops and abuse;
    # the user pays for their own key.
    ai_daily_limit_drafts: int = Field(default=30, ge=0, validation_alias="RUMBO_AI_LIMIT_DRAFTS")
    ai_daily_limit_extractions: int = Field(
        default=100, ge=0, validation_alias="RUMBO_AI_LIMIT_EXTRACTIONS"
    )
    ai_daily_limit_chat: int = Field(default=200, ge=0, validation_alias="RUMBO_AI_LIMIT_CHAT")
    ai_daily_limit_feasibility_text: int = Field(
        default=100, ge=0, validation_alias="RUMBO_AI_LIMIT_FEASIBILITY_TEXT"
    )

    ai_daily_limit_reflow: int = Field(default=50, ge=0, validation_alias="RUMBO_AI_LIMIT_REFLOW")
    ai_daily_limit_hints: int = Field(default=50, ge=0, validation_alias="RUMBO_AI_LIMIT_HINTS")
    # Packing suggestions used to share the hints limit (default 50), so 50 keeps the allowance.
    ai_daily_limit_packing: int = Field(default=50, ge=0, validation_alias="RUMBO_AI_LIMIT_PACKING")
    ai_daily_limit_import: int = Field(default=20, ge=0, validation_alias="RUMBO_AI_LIMIT_IMPORT")

    # Overall time limit (seconds) for one draft/reflow pipeline run (LLM + geocoding + routing).
    draft_timeout: float = Field(default=300, gt=0, validation_alias="RUMBO_DRAFT_TIMEOUT")

    def require_secret_key(self) -> str:
        """The master key, or a RuntimeError naming RUMBO_SECRET_KEY when it is unset/empty."""
        value = self.secret_key.get_secret_value() if self.secret_key else ""
        if not value:
            raise RuntimeError("RUMBO_SECRET_KEY is not set; it is required for this feature")
        return value

    @field_validator("photon_url")
    @classmethod
    def _check_photon_url(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        url = value.strip()
        try:
            parts = urlsplit(url)
            valid = parts.scheme in ("http", "https") and bool(parts.hostname)
        except ValueError:
            valid = False
        if not valid:
            raise ValueError("PHOTON_URL must be an http or https URL")
        return url.rstrip("/")

    @field_validator("ors_url", mode="before")
    @classmethod
    def _check_ors_url(cls, value: object) -> object:
        if not isinstance(value, str) or not value.strip():
            return DEFAULT_ORS_URL  # empty counts as unset
        url = value.strip()
        try:
            parts = urlsplit(url)
            valid = (
                parts.scheme in ("http", "https")
                and bool(parts.hostname)
                and not parts.query
                and not parts.fragment
                and parts.username is None
                and parts.password is None
            )
        except ValueError:
            valid = False
        if not valid:
            raise ValueError("ORS_URL must be an http or https URL")
        return url.rstrip("/")

    @field_validator("transit_url", "transit_sources_url")
    @classmethod
    def _check_transit_url(cls, value: str, info: ValidationInfo) -> str:
        url = value.strip()
        try:
            parts = urlsplit(url)
            valid = (
                parts.scheme in ("http", "https")
                and bool(parts.hostname)
                and not parts.query
                and not parts.fragment
                and parts.username is None
                and parts.password is None
            )
        except ValueError:
            valid = False
        if not valid:
            raise ValueError(f"{(info.field_name or '').upper()} must be an http or https URL")
        return url.rstrip("/")

    @field_validator("transit_contact")
    @classmethod
    def _check_transit_contact(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        contact = value.strip()
        # The value goes upstream in the User-Agent. The messages name the rule and never echo
        # the value, so a mistyped credential stays out of logs.
        if len(contact) > _TRANSIT_CONTACT_MAX_LENGTH:
            raise ValueError(
                f"TRANSIT_CONTACT must be at most {_TRANSIT_CONTACT_MAX_LENGTH} characters"
            )
        if _EMAIL_RE.fullmatch(contact):
            return contact
        try:
            parts = urlsplit(contact)
            valid = (
                parts.scheme in ("http", "https")
                and bool(parts.hostname)
                and contact.isascii()
                and contact.isprintable()
                and " " not in contact
            )
        except ValueError:
            valid = False
        if valid and "@" in parts.netloc:
            raise ValueError("TRANSIT_CONTACT must not contain a username or password")
        if not valid:
            raise ValueError("TRANSIT_CONTACT must be an email address or an http(s) URL")
        return contact

    @model_validator(mode="after")
    def _validate_trusted_proxies(self) -> Settings:
        for part in self.trusted_proxies.split(","):
            if part.strip():
                ipaddress.ip_network(part.strip(), strict=False)  # ValueError names the bad entry
        return self

    @model_validator(mode="after")
    def _refuse_dev_login_on_secure_host(self) -> Settings:
        if self.dev_login and self.cookie_secure:
            raise ValueError(
                "RUMBO_DEV_LOGIN=true is refused while RUMBO_COOKIE_SECURE=true "
                "(dev login is for plain-http local testing only)"
            )
        return self

    @model_validator(mode="after")
    def _derive_database_url(self) -> Settings:
        if not self.database_url and self.db_password:
            user = quote(self.db_user, safe="")
            password = quote(self.db_password, safe="")
            self.database_url = f"postgresql+asyncpg://{user}:{password}@{self.db_host}:{self.db_port}/{self.db_name}"
        return self

    def require_database_url(self) -> str:
        """The connection URL; RuntimeError when neither DATABASE_URL nor DB_PASSWORD is set."""
        if not self.database_url:
            raise RuntimeError(
                "Database not configured: set DATABASE_URL or DB_PASSWORD (with DB_HOST)."
            )
        return self.database_url

    @model_validator(mode="after")
    def _check_db_ssl(self) -> Settings:
        if self.db_sslrootcert and self.db_sslmode not in ("verify-ca", "verify-full"):
            raise ValueError("DB_SSLROOTCERT needs DB_SSLMODE=verify-ca or verify-full")
        return self

    @property
    def db_connect_args(self) -> dict[str, object]:
        """asyncpg connect args for DB_SSLMODE; empty when unset (DATABASE_URL may carry `ssl`)."""
        if not self.db_sslmode:
            return {}
        if not self.db_sslrootcert:
            return {"ssl": self.db_sslmode}
        ctx = ssl.create_default_context(cafile=self.db_sslrootcert)
        ctx.check_hostname = self.db_sslmode == "verify-full"
        return {"ssl": ctx}

    def signup_allowed(self, email: str) -> bool:
        """Whether `email` matches RUMBO_SIGNUP_ALLOWED_EMAILS (true when the list is empty).
        Entries are `name@host` or `@host`; matching is case-insensitive and exact."""
        entries = {e.strip().lower() for e in self.signup_allowed_emails.split(",") if e.strip()}
        if not entries:
            return True
        address = email.strip().lower()
        return address in entries or f"@{address.rpartition('@')[2]}" in entries

    @property
    def google_calendar_enabled(self) -> bool:
        """Google Calendar sync is offered only when client id, secret and redirect URL are set."""
        secret = self.google_calendar_client_secret
        return bool(
            self.google_calendar_client_id
            and self.calendar_oauth_redirect_url
            and secret is not None
            and secret.get_secret_value()
        )

    @property
    def user_storage_quota_bytes(self) -> int:
        return int(self.user_storage_quota_mb * 1024 * 1024)


@lru_cache
def get_settings() -> Settings:
    return Settings()


_logger = logging.getLogger(__name__)


def log_missing_secret_key(settings: Settings) -> bool:
    """Log one ERROR at startup when RUMBO_SECRET_KEY is unset or empty; never refuses to start.

    Returns True when the key is missing. The key value is never logged.
    """
    if settings.secret_key and settings.secret_key.get_secret_value():
        return False
    _logger.error(
        "RUMBO_SECRET_KEY is not set or empty: login sessions, CSRF and AI key encryption "
        "will fail until it is configured"
    )
    return True


def check_startup(settings: Settings) -> None:
    """Log one WARNING per weak setting (with the fix) and never refuse to start, so existing
    deployments keep running after an upgrade: a set but short RUMBO_SECRET_KEY (a missing key
    is logged by `log_missing_secret_key`), insecure cookies with an https PUBLIC_APP_URL and dev
    login on a non-local host. Called by the API lifespan and the worker, not at settings load,
    so tools that only need the database settings keep working. Secret values are never logged."""
    key = settings.secret_key.get_secret_value() if settings.secret_key else ""
    if key and len(key) < MIN_SECRET_KEY_LENGTH:
        _logger.warning(
            "RUMBO_SECRET_KEY should be at least %d characters long. Generate a new one "
            "with: openssl rand -base64 32. Changing the key makes data encrypted with the old "
            "one (AI keys, documents, attachments) unreadable, so plan the change.",
            MIN_SECRET_KEY_LENGTH,
        )
    if not settings.cookie_secure and settings.public_app_url.strip().lower().startswith(
        "https://"
    ):
        _logger.warning(
            "RUMBO_COOKIE_SECURE=false while PUBLIC_APP_URL starts with https://: session "
            "cookies are sent without the Secure flag. Set RUMBO_COOKIE_SECURE=true."
        )
    if settings.dev_login and (urlsplit(settings.public_app_url).hostname or "") not in LOCAL_HOSTS:
        _logger.warning(
            "RUMBO_DEV_LOGIN=true while PUBLIC_APP_URL is not on localhost or 127.0.0.1: dev "
            "login signs in any email without a link. Set RUMBO_DEV_LOGIN=false."
        )
