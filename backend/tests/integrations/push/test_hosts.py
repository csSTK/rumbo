"""Only known push services may be subscribed to (rumbo-d9v.10)."""

import pytest

from rumbo.integrations.push.hosts import KNOWN_PUSH_HOSTS, is_known_push_endpoint


@pytest.mark.parametrize(
    "endpoint",
    [
        "https://fcm.googleapis.com/fcm/send/abc",
        "https://FCM.googleapis.com/fcm/send/abc",
        "https://fcm.googleapis.com:443/fcm/send/abc",
        "https://updates.push.services.mozilla.com/wpush/v2/abc",
        "https://foo.push.services.mozilla.com/wpush/v2/abc",
        "https://web.push.apple.com/QGxyz",
        "https://api.push.apple.com/3/device/abc",
        "https://wns2-par02p.notify.windows.com/w/?token=abc",
        "https://db5p.notify.windows.com/w/?token=abc",
    ],
)
def test_known_push_services_are_accepted(endpoint: str) -> None:
    assert is_known_push_endpoint(endpoint)


@pytest.mark.parametrize(
    "endpoint",
    [
        "https://push.example.com/send/abc",
        "http://fcm.googleapis.com/fcm/send/abc",  # not https
        "https://fcm.googleapis.com.evil.example/x",  # suffix trick
        "https://evilfcm.googleapis.com/x",  # not the exact host
        "https://googleapis.com/x",
        "https://push.services.mozilla.com/x",  # needs a subdomain
        "https://notify.windows.com/x",
        "https://push.apple.com/x",
        "https://x.push.apple.com.evil.example/x",
        "https://evil-push.apple.com.example/x",
        "https://xpush.apple.com/x",  # not a subdomain of push.apple.com
        "https://fcm.googleapis.com.:443/x",  # trailing dot
        "https://user:pw@fcm.googleapis.com/x",
        "https://fcm.googleapis.com:8443/x",
        "https://127.0.0.1/x",
        "https://[::1]/x",
        "https://169.254.169.254/latest/meta-data",
        "https://localhost/x",
        "https://xn--fcm-googleapis-9ya.com/x",
        "ftp://fcm.googleapis.com/x",
        "fcm.googleapis.com/x",
        "",
        "https:///x",
        "https://fcm.googleapis.com@evil.example/x",
        "https://evil.example\\@fcm.googleapis.com/x",
    ],
)
def test_other_endpoints_are_refused(endpoint: str) -> None:
    assert not is_known_push_endpoint(endpoint)


def test_the_list_of_services_is_in_one_place() -> None:
    assert set(KNOWN_PUSH_HOSTS) == {
        "fcm.googleapis.com",
        "*.push.services.mozilla.com",
        "*.push.apple.com",
        "*.notify.windows.com",
    }
