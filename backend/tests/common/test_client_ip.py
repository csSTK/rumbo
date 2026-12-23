from types import SimpleNamespace

import pytest
from starlette.datastructures import Headers

from rumbo.common.client_ip import client_ip, client_limit_key, parse_trusted_proxies
from rumbo.config import Settings


def _req(peer: str | None, xff: str | list[str] | None = None) -> SimpleNamespace:
    lines = [xff] if isinstance(xff, str) else list(xff or [])
    headers = Headers(raw=[(b"x-forwarded-for", v.encode()) for v in lines])
    client = SimpleNamespace(host=peer) if peer is not None else None
    return SimpleNamespace(client=client, headers=headers)


def _settings(proxies: str) -> Settings:
    return Settings(_env_file=None, RUMBO_SECRET_KEY="k", RUMBO_TRUSTED_PROXIES=proxies)  # type: ignore[call-arg,arg-type]  # noqa: S106


def test_default_trusts_nobody_and_ignores_forwarded_header() -> None:
    assert client_ip(_req("10.0.0.5", "6.6.6.6"), _settings("")) == "10.0.0.5"  # type: ignore[arg-type]


def test_untrusted_peer_cannot_spoof() -> None:
    assert client_ip(_req("9.9.9.9", "6.6.6.6"), _settings("10.0.0.0/8")) == "9.9.9.9"  # type: ignore[arg-type]


def test_trusted_proxy_uses_forwarded_client() -> None:
    req = _req("10.0.0.5", "203.0.113.7")
    assert client_ip(req, _settings("10.0.0.5")) == "203.0.113.7"  # type: ignore[arg-type]


def test_rightmost_untrusted_hop_wins_over_spoofed_left_entries() -> None:
    req = _req("10.0.0.5", "6.6.6.6, 203.0.113.7, 10.0.0.9")
    assert client_ip(req, _settings("10.0.0.0/24")) == "203.0.113.7"  # type: ignore[arg-type]


def test_trusted_peer_without_header_falls_back_to_peer() -> None:
    assert client_ip(_req("10.0.0.5"), _settings("10.0.0.5")) == "10.0.0.5"  # type: ignore[arg-type]


def test_invalid_forwarded_entry_is_not_trusted() -> None:
    req = _req("10.0.0.5", "garbage")
    assert client_ip(req, _settings("10.0.0.5")) == "10.0.0.5"  # type: ignore[arg-type]
    req = _req("10.0.0.5", "6.6.6.6, not-an-ip, 10.0.0.9")
    assert client_ip(req, _settings("10.0.0.0/24")) == "10.0.0.9"  # type: ignore[arg-type]


def test_ipv6_peer_and_forwarded() -> None:
    req = _req("fd00::1", "2001:db8::7")
    assert client_ip(req, _settings("fd00::/8")) == "2001:db8::7"  # type: ignore[arg-type]
    assert client_ip(_req("2001:db8::9", "1.2.3.4"), _settings("fd00::/8")) == "2001:db8::9"  # type: ignore[arg-type]


def test_ipv4_mapped_ipv6_matches_ipv4_proxy() -> None:
    req = _req("::ffff:10.0.0.5", "203.0.113.7")
    assert client_ip(req, _settings("10.0.0.5")) == "203.0.113.7"  # type: ignore[arg-type]


def test_no_client_is_unknown() -> None:
    assert client_ip(_req(None), _settings("")) == "unknown"  # type: ignore[arg-type]


def test_parse_rejects_bad_entry() -> None:
    with pytest.raises(ValueError):
        parse_trusted_proxies("10.0.0.0/8, nope")
    assert parse_trusted_proxies(" 10.0.0.1 , ,fd00::/8 ")


def test_settings_rejects_bad_proxy_list() -> None:
    with pytest.raises(ValueError):
        _settings("nope")


def test_multiple_forwarded_for_lines_are_joined() -> None:
    # Client sent its own line; the proxy appended a second one.
    req = _req("10.0.0.5", ["6.6.6.6", "203.0.113.7"])
    assert client_ip(req, _settings("10.0.0.5")) == "203.0.113.7"  # type: ignore[arg-type]


def _key(peer: str | None, xff: str | None = None, proxies: str = "") -> str:
    return client_limit_key(_req(peer, xff), _settings(proxies))  # type: ignore[arg-type]


def test_limit_key_is_shared_within_one_ipv6_64() -> None:
    assert _key("2001:db8:1:2::1") == _key("2001:db8:1:2:ffff:ffff:ffff:ffff")


def test_limit_key_differs_between_ipv6_64s() -> None:
    assert _key("2001:db8:1:2::1") != _key("2001:db8:1:3::1")


def test_limit_key_keeps_ipv4_per_address() -> None:
    assert _key("1.2.3.4") == "1.2.3.4"
    assert _key("1.2.3.4") != _key("1.2.3.5")


def test_limit_key_of_ipv4_mapped_address_equals_ipv4() -> None:
    assert _key("::ffff:1.2.3.4") == _key("1.2.3.4")
    assert _key("::ffff:1.2.3.4") != _key("::ffff:1.2.3.5")


def test_limit_key_ignores_ipv6_zone_id() -> None:
    assert _key("fe80::1%eth0") == _key("fe80::2%made-up")


def test_limit_key_groups_forwarded_ipv6_behind_trusted_proxy() -> None:
    a = _key("10.0.0.5", "2001:db8::1%a", "10.0.0.5")
    b = _key("10.0.0.5", "2001:db8::2%b", "10.0.0.5")
    assert a == b == _key("2001:db8::3")


def test_limit_key_keeps_unparsable_and_missing_peers() -> None:
    assert _key("testclient") == "testclient"
    assert _key(None) == "unknown"


def test_client_ip_still_returns_the_full_ipv6_address() -> None:
    assert client_ip(_req("2001:db8::7"), _settings("")) == "2001:db8::7"  # type: ignore[arg-type]
