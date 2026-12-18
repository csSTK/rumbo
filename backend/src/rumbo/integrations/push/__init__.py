"""Push senders: Web Push (webpush.py) and native FCM/APNs (fcm.py, apns.py)."""

import json
import logging
from typing import Literal

from rumbo.config import Settings
from rumbo.integrations.push.apns import ApnsSender
from rumbo.integrations.push.base import NativePushSender
from rumbo.integrations.push.fcm import FcmSender

logger = logging.getLogger(__name__)

Platform = Literal["android", "ios"]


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
        logger.warning(
            "FCM_SERVICE_ACCOUNT_JSON is invalid, Android push disabled (%s)", type(exc).__name__
        )
        return None


def _apns(settings: Settings) -> ApnsSender | None:
    key_id, team_id = settings.apns_key_id, settings.apns_team_id
    key_p8, bundle_id = settings.apns_key_p8, settings.apns_bundle_id
    if not (key_id or team_id or key_p8 or bundle_id):
        return None
    if not (key_id and team_id and key_p8 and bundle_id):
        logger.warning("APNS_* settings are incomplete, iOS push disabled")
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
        logger.warning("APNS_KEY_P8 is invalid, iOS push disabled (%s)", type(exc).__name__)
        return None


def get_native_senders(settings: Settings) -> dict[Platform, NativePushSender]:
    """The configured native senders per platform; an incomplete platform is left out."""
    senders: dict[Platform, NativePushSender] = {}
    if (fcm := _fcm(settings)) is not None:
        senders["android"] = fcm
    if (apns := _apns(settings)) is not None:
        senders["ios"] = apns
    return senders
