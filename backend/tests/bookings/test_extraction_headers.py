"""A badly encoded header or part parameter never makes a stored mail unreadable."""

from datetime import UTC, datetime

from rumbo.bookings.extraction import parse_mail

BAD = "=?utf-7?q?+2AA-?="


def test_parse_mail_reads_a_mail_with_surrogates_in_headers_and_part_names() -> None:
    raw = (
        "To: trips+tok@example.com\n"
        f"Subject: {BAD}\n"
        f"Precedence: {BAD}\n"
        f"Auto-Submitted: {BAD}\n"
        'Content-Type: multipart/mixed; boundary="b"\n'
        "\n"
        "--b\n"
        "Content-Type: text/plain; charset=utf-8\n"
        "\n"
        "Your hotel is booked.\n"
        "--b\n"
        f'Content-Type: application/pdf; name="{BAD}"\n'
        f'Content-Disposition: attachment; filename="{BAD}"\n'
        "\n"
        "%PDF-1.4 x\n"
        "--b--\n"
    ).encode()
    mail = parse_mail(raw, datetime(2026, 11, 10, tzinfo=UTC), "a@b.example", "")
    assert "Your hotel is booked." in mail.text
    assert mail.bulk is False
