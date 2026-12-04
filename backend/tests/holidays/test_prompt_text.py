from rumbo.holidays.service import _prompt_text


def test_prompt_text_strips_line_separators_and_control_characters() -> None:
    out = _prompt_text("A B C\nD\x00E\r\tF​G  H")
    assert out == "A B C D E F G H"
    assert not any(c in out for c in (" ", " ", "\n", "\x00", "\r", "\t"))
