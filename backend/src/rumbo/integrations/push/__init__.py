"""Push senders: Web Push (webpush.py) and native FCM/APNs (fcm.py, apns.py)."""

import hashlib
import json
import logging
from typing import Literal

from pydantic import SecretStr

from rumbo.config import Settings
from rumbo.integrations.push.apns import ApnsSender
from rumbo.integrations.push.base import NativePushSender
from rumbo.integrations.push.fcm import FcmSender

logger = logging.getLogger(__name__)

Platform = Literal["android", "ios"]

_WARNED_MAX = 64
_warned: set[str] = set()


def _digest(*parts: str | None) -> str:
    """Stable digest of setting values (length-prefixed), so raw keys are never held as keys."""
    h = hashlib.sha256()
    for part in parts:
        data = b"\x00" if part is None else b"\x01" + part.encode()
        h.update(len(data).to_bytes(8, "big") + data)
    return h.hexdigest()


def _warn_once(digest: str, message: str, *args: object) -> None:
    """Log a warning once per process for these settings values (the delivery job and the
    router both call the sender factory repeatedly)."""
    if digest in _warned:
        return
    if len(_warned) >= _WARNED_MAX:
        _warned.clear()
    _warned.add(digest)
    logger.warning(message, *args)


def _fcm(settings: Settings) -> FcmSender | None:
    if settings.fcm_service_account_json is None:
        return None
    try:
        account = json.loads(settings.fcm_service_account_json.get_secret_value())
        return FcmSender(
            project_id=account["project_id"],
            client_email=account["client_email"],
            private_key_pem=account["private_key"],
        )
    except Exception as exc:  # noqa: BLE001 - bad JSON, missing fields or key
        _warn_once(
            _digest("fcm", settings.fcm_service_account_json.get_secret_value()),
            "FCM_SERVICE_ACCOUNT_JSON is invalid, Android push disabled (%s)",
            type(exc).__name__,
        )
        return None


def _apns(settings: Settings) -> ApnsSender | None:
    key_id, team_id = settings.apns_key_id, settings.apns_team_id
    key_p8, bundle_id = settings.apns_key_p8, settings.apns_bundle_id
    if not (key_id or team_id or key_p8 or bundle_id):
        return None
    if not (key_id and team_id and key_p8 and bundle_id):
        _warn_once(
            _digest(
                "apns-partial",
                key_id,
                team_id,
                key_p8.get_secret_value() if key_p8 else None,
                bundle_id,
            ),
            "APNS_* settings are incomplete, iOS push disabled",
        )
        return None
    try:
        return ApnsSender(
            key_id=key_id,
            team_id=team_id,
            key_p8=key_p8.get_secret_value().replace("\\n", "\n"),
            bundle_id=bundle_id,
            environment=settings.apns_environment,
        )
    except Exception as exc:  # noqa: BLE001 - bad key
        _warn_once(
            _digest("apns-bad", key_id, team_id, key_p8.get_secret_value(), bundle_id),
            "APNS_KEY_P8 is invalid, iOS push disabled (%s)",
            type(exc).__name__,
        )
        return None


def get_native_senders(settings: Settings) -> dict[Platform, NativePushSender]:
    """The configured native senders per platform; an incomplete platform is left out."""
    senders: dict[Platform, NativePushSender] = {}
    if (fcm := _fcm(settings)) is not None:
        senders["android"] = fcm
    if (apns := _apns(settings)) is not None:
        senders["ios"] = apns
    return senders


_CONFIGURED_CACHE_MAX = 8
_configured_cache: dict[str, dict[Platform, bool]] = {}


def _native_key(settings: Settings) -> str:
    def secret(value: SecretStr | None) -> str | None:
        return None if value is None else value.get_secret_value()

    return _digest(
        secret(settings.fcm_service_account_json),
        settings.apns_key_id,
        settings.apns_team_id,
        secret(settings.apns_key_p8),
        settings.apns_bundle_id,
        settings.apns_environment,
    )


async def native_configured(settings: Settings) -> dict[Platform, bool]:
    """Which native platforms are validly configured. The keys are parsed once per distinct
    settings values (so a partial-config warning is logged once, not per request); a platform
    whose keys do not parse is not configured. Cached on the values, never on the app."""
    key = _native_key(settings)
    cached = _configured_cache.get(key)
    if cached is not None:
        return dict(cached)
    senders = get_native_senders(settings)
    flags: dict[Platform, bool] = {"android": "android" in senders, "ios": "ios" in senders}
    # Store before the first await so concurrent first calls don't build again.
    if len(_configured_cache) >= _CONFIGURED_CACHE_MAX:
        _configured_cache.clear()
    _configured_cache[key] = flags
    for sender in senders.values():
        await sender.aclose()
    return dict(flags)
