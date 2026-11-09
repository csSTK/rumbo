import pytest

from rumbo.common.crypto import SecretCipher, SecretDecryptionError, key_hint

KEY = "test-master-key-1"


def test_round_trip() -> None:
    cipher = SecretCipher(KEY)
    token = cipher.encrypt("sk-ant-api03-secret-a1b2")
    assert cipher.decrypt(token) == "sk-ant-api03-secret-a1b2"


def test_round_trip_unicode_and_empty() -> None:
    cipher = SecretCipher(KEY)
    assert cipher.decrypt(cipher.encrypt("")) == ""
    assert cipher.decrypt(cipher.encrypt("clé-ñ-✓")) == "clé-ñ-✓"


def test_ciphertext_has_version_prefix_and_hides_plaintext() -> None:
    token = SecretCipher(KEY).encrypt("sk-ant-plain")
    assert token.startswith("v1:")
    assert "sk-ant-plain" not in token


def test_encrypting_twice_gives_different_ciphertexts() -> None:
    cipher = SecretCipher(KEY)
    assert cipher.encrypt("same") != cipher.encrypt("same")


def test_tampered_ciphertext_is_rejected() -> None:
    cipher = SecretCipher(KEY)
    token = cipher.encrypt("sk-ant-secret")
    prefix, body = token.split(":", 1)
    flipped = "B" if body[-3] == "A" else "A"
    tampered = f"{prefix}:{body[:-3]}{flipped}{body[-2:]}"
    with pytest.raises(SecretDecryptionError):
        cipher.decrypt(tampered)


def test_wrong_key_is_rejected() -> None:
    token = SecretCipher(KEY).encrypt("sk-ant-secret")
    with pytest.raises(SecretDecryptionError):
        SecretCipher("another-master-key").decrypt(token)


@pytest.mark.parametrize("bad", ["", "garbage", "v1:", "v1:!!!notbase64", "v9:AAAA", "v1:AAAA"])
def test_malformed_or_unknown_version_is_rejected(bad: str) -> None:
    with pytest.raises(SecretDecryptionError):
        SecretCipher(KEY).decrypt(bad)


def test_error_message_does_not_leak_secrets() -> None:
    token = SecretCipher(KEY).encrypt("sk-ant-secret")
    with pytest.raises(SecretDecryptionError) as exc:
        SecretCipher("other").decrypt(token)
    assert "sk-ant-secret" not in str(exc.value)
    assert token not in str(exc.value)


def test_empty_master_key_is_rejected() -> None:
    with pytest.raises(ValueError):
        SecretCipher("")


def test_key_hint_shows_prefix_and_last_four() -> None:
    assert key_hint("sk-ant-api03-" + "x" * 90 + "a1b2") == "sk-ant-…a1b2"


def test_key_hint_reveals_at_most_a_quarter_of_the_key() -> None:
    # 11 revealed chars (7 prefix + 4 suffix) need a key of at least 44 chars.
    below = "k" * 43
    at = "sk-ant-" + "x" * 33 + "a1b2"
    assert len(at) == 44
    assert key_hint(below) == "…"
    assert key_hint(at) == "sk-ant-…a1b2"


@pytest.mark.parametrize("length", [0, 4, 8, 15, 31, 39, 43])
def test_key_hint_short_keys_reveal_nothing(length: int) -> None:
    key = "".join(chr(ord("a") + i % 26) for i in range(length))
    assert key_hint(key) == "…"
