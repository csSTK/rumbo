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


def test_unverified_providers_link_to_plain_search_pages() -> None:
    # Hostelworld and FlixBus deep-link formats could not be verified (see hints.py), so no
    # place or date is put into their URLs; user text can never reach them.
    evil = "A&b=1#x /?y=é"
    [hw] = accommodation_links(evil, date(2026, 5, 1), date(2026, 5, 2))
    assert hw.url == "https://www.hostelworld.com/"
    links = {link.provider: link for link in transport_links(evil, "B", date(2026, 5, 2))}
    assert links["flixbus"].url == "https://shop.flixbus.com/search"


def test_rome2rio_path_segments_are_encoded() -> None:
    links = {link.provider: link for link in transport_links("São/Paulo", "A B", None)}
    r2r = urlsplit(links["rome2rio"].url)
    assert r2r.hostname == "www.rome2rio.com"
    assert r2r.path == "/map/S%C3%A3o%2FPaulo/A%20B"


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
