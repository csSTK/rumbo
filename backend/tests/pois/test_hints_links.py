from datetime import date
from urllib.parse import parse_qs, urlsplit

import pytest

from rumbo.pois.hints import ALLOWED_HOSTS, accommodation_links, transport_links


def test_all_links_use_allowlisted_https_hosts() -> None:
    links = accommodation_links("Lisboa", date(2026, 5, 1), date(2026, 5, 2)) + transport_links(
        "Lisboa", "Porto", date(2026, 5, 2)
    )
    assert {link.provider for link in links} == {"hostelworld", "rome2rio", "flixbus"}
    for link in links:
        parts = urlsplit(link.url)
        assert parts.scheme == "https"
        assert parts.hostname in ALLOWED_HOSTS


def test_names_are_url_encoded_and_cannot_inject_parameters() -> None:
    evil = "A&b=1#x /?y=é"
    [hw] = accommodation_links(evil, date(2026, 5, 1), date(2026, 5, 2))
    parts = urlsplit(hw.url)
    assert parts.hostname == "www.hostelworld.com"
    assert parse_qs(parts.query)["search_keywords"] == [evil]
    assert parts.fragment == ""
    assert " " not in hw.url and "#" not in hw.url


def test_transport_path_segments_are_encoded() -> None:
    links = {link.provider: link for link in transport_links("São/Paulo", "A B", None)}
    r2r = urlsplit(links["rome2rio"].url)
    assert r2r.hostname == "www.rome2rio.com"
    assert r2r.path == "/map/S%C3%A3o%2FPaulo/A%20B"
    fb = parse_qs(urlsplit(links["flixbus"].url).query)
    assert fb["departureCity"] == ["São/Paulo"] and fb["arrivalCity"] == ["A B"]
    assert "rideDate" not in fb


def test_dates_are_included_when_known() -> None:
    [hw] = accommodation_links("X", date(2026, 5, 1), date(2026, 5, 2))
    q = parse_qs(urlsplit(hw.url).query)
    assert q["date_from"] == ["2026-05-01"] and q["date_to"] == ["2026-05-02"]
    [hw2] = accommodation_links("X", None, None)
    assert "date_from" not in parse_qs(urlsplit(hw2.url).query)


def test_no_affiliate_parameters() -> None:
    for link in transport_links("A", "B", date(2026, 1, 1)):
        assert not {"aff", "affiliate", "ref", "utm_source"} & set(
            parse_qs(urlsplit(link.url).query)
        )


def test_host_outside_allowlist_is_rejected() -> None:
    from rumbo.pois.hints import _checked

    with pytest.raises(ValueError):
        _checked("https://evil.example.com/x")
    with pytest.raises(ValueError):
        _checked("http://www.hostelworld.com/x")
