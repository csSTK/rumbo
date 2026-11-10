import os
import time
from pathlib import Path

import pytest

from rumbo.common.crypto import SecretCipher, SecretDecryptionError
from rumbo.common.storage import FileStorage, InvalidStorageKey, StorageError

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


async def test_put_falls_back_when_hard_links_are_unsupported(tmp_path, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    def no_link(*_a: object, **_k: object) -> None:
        raise OSError(1, "Operation not permitted")

    monkeypatch.setattr(os, "link", no_link)
    storage = FileStorage(tmp_path)
    key = await storage.put(b"data")
    assert await storage.get(key) == b"data"
    assert not list(tmp_path.rglob("*.tmp"))


async def test_put_rejects_preexisting_tmp_symlink(tmp_path) -> None:  # type: ignore[no-untyped-def]
    storage = FileStorage(tmp_path)
    key = "ab" + "0" * 30
    target = tmp_path / "victim"
    target.write_bytes(b"keep")
    (tmp_path / "ab").mkdir()
    (tmp_path / "ab" / f"{key}.tmp").symlink_to(target)
    with pytest.raises(StorageError):
        await storage._write_async(key, b"evil")  # noqa: SLF001
    assert target.read_bytes() == b"keep"


async def test_put_rejects_preexisting_tmp_file(tmp_path) -> None:  # type: ignore[no-untyped-def]
    storage = FileStorage(tmp_path)
    key = "ab" + "1" * 30
    (tmp_path / "ab").mkdir()
    (tmp_path / "ab" / f"{key}.tmp").write_bytes(b"old")
    with pytest.raises(StorageError):
        await storage._write_async(key, b"new")  # noqa: SLF001
    assert not (tmp_path / "ab" / key).exists()


async def test_put_rejects_symlinked_shard_dir(tmp_path) -> None:  # type: ignore[no-untyped-def]
    outside = tmp_path / "outside"
    outside.mkdir()
    root = tmp_path / "root"
    root.mkdir()
    (root / "ab").symlink_to(outside)
    with pytest.raises(StorageError):
        await FileStorage(root)._write_async("ab" + "2" * 30, b"x")  # noqa: SLF001
    assert not list(outside.iterdir())


async def test_put_syncs_file_before_publishing(tmp_path, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    calls: list[str] = []
    real_fsync, real_link = os.fsync, os.link

    def fsync(fd: int) -> None:
        calls.append("fsync")
        real_fsync(fd)

    def link(src: object, dst: object, **kw: object) -> None:
        calls.append("link")
        real_link(src, dst, **kw)  # type: ignore[arg-type]

    monkeypatch.setattr(os, "fsync", fsync)
    monkeypatch.setattr(os, "link", link)
    await FileStorage(tmp_path).put(b"x")
    assert calls[0] == "fsync"
    assert calls.index("link") > calls.index("fsync")
    assert calls.count("fsync") >= 2  # file, then the directory


async def test_write_failure_is_a_storage_error_and_cleans_temp(tmp_path, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    def boom(*_a: object, **_k: object) -> None:
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(os, "fsync", boom)
    with pytest.raises(StorageError):
        await FileStorage(tmp_path).put(b"x")
    assert not list(tmp_path.rglob("*.tmp"))


async def test_delete_survives_a_race_and_wraps_errors(tmp_path, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    storage = FileStorage(tmp_path)
    key = await storage.put(b"x")
    real_unlink = Path.unlink

    def gone(self: Path, missing_ok: bool = False) -> None:
        real_unlink(self)
        raise FileNotFoundError  # someone else removed it between check and unlink

    monkeypatch.setattr(Path, "unlink", gone)
    await storage.delete(key)  # no error

    def denied(self: Path, missing_ok: bool = False) -> None:
        raise PermissionError(13, "denied")

    monkeypatch.setattr(Path, "unlink", denied)
    with pytest.raises(StorageError):
        await storage.delete(key)


async def test_sweep_removes_only_stale_temp_files(tmp_path) -> None:  # type: ignore[no-untyped-def]
    storage = FileStorage(tmp_path)
    keep = await storage.put(b"blob")
    shard = tmp_path / "ab"
    shard.mkdir(exist_ok=True)
    stale = shard / ("ab" + "3" * 30 + ".tmp")
    fresh = shard / ("ab" + "4" * 30 + ".tmp")
    stale.write_bytes(b"x")
    fresh.write_bytes(b"x")
    old = time.time() - 7200
    os.utime(stale, (old, old))
    assert await storage.sweep_temp_files(older_than=time.time() - 3600) == 1
    assert not stale.exists()
    assert fresh.exists()
    assert await storage.get(keep) == b"blob"


async def test_sweep_on_missing_root_is_a_noop(tmp_path) -> None:  # type: ignore[no-untyped-def]
    assert await FileStorage(tmp_path / "nope").sweep_temp_files(older_than=time.time()) == 0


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
