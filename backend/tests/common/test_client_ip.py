from types import SimpleNamespace

import pytest
from starlette.datastructures import Headers

from rumbo.common.client_ip import client_ip, parse_trusted_proxies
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
