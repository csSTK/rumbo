import pytest

from rumbo.common.crypto import SecretCipher, SecretDecryptionError
from rumbo.common.storage import FileStorage, InvalidStorageKey

KEY = "test-master-key-1"


async def test_put_get_delete_round_trip(tmp_path) -> None:  # type: ignore[no-untyped-def]
    storage = FileStorage(tmp_path)
    key = await storage.put(b"hello")
    assert await storage.get(key) == b"hello"
    await storage.delete(key)
    with pytest.raises(FileNotFoundError):
        await storage.get(key)


async def test_keys_are_random_and_not_user_controlled(tmp_path) -> None:  # type: ignore[no-untyped-def]
    storage = FileStorage(tmp_path)
    assert await storage.put(b"x") != await storage.put(b"x")


async def test_rejects_path_traversal_keys(tmp_path) -> None:  # type: ignore[no-untyped-def]
    storage = FileStorage(tmp_path / "root")
    for bad in ("../secret", "/etc/passwd", "a/b", "", "..", "ZZ" * 16):
        with pytest.raises(InvalidStorageKey):
            await storage.get(bad)
        with pytest.raises(InvalidStorageKey):
            await storage.delete(bad)


async def test_delete_missing_is_a_noop(tmp_path) -> None:  # type: ignore[no-untyped-def]
    storage = FileStorage(tmp_path)
    await storage.delete("0" * 32)


def test_bytes_round_trip_with_context() -> None:
    cipher = SecretCipher(KEY)
    blob = cipher.encrypt_bytes(b"\x00passport\xff", b"user:key")
    assert b"passport" not in blob
    assert cipher.decrypt_bytes(blob, b"user:key") == b"\x00passport\xff"


def test_bytes_wrong_context_or_tamper_fails() -> None:
    cipher = SecretCipher(KEY)
    blob = cipher.encrypt_bytes(b"data", b"ctx-a")
    with pytest.raises(SecretDecryptionError):
        cipher.decrypt_bytes(blob, b"ctx-b")
    with pytest.raises(SecretDecryptionError):
        cipher.decrypt_bytes(blob[:-1] + bytes([blob[-1] ^ 1]), b"ctx-a")
    with pytest.raises(SecretDecryptionError):
        cipher.decrypt_bytes(b"short", b"ctx-a")
    with pytest.raises(SecretDecryptionError):
        cipher.decrypt_bytes(b"v9" + blob[2:], b"ctx-a")
