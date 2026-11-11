"""Local-directory blob storage. Keys are random hex generated here; callers never choose a
path, and every key is validated before it touches the filesystem. Contents are opaque bytes
(callers encrypt before `put`) and are never logged."""

import asyncio
import contextlib
import os
import re
import secrets
from collections.abc import Callable
from pathlib import Path

_KEY_RE = re.compile(r"[0-9a-f]{32}")


class InvalidStorageKey(ValueError):
    pass


class StorageError(OSError):
    """A filesystem operation failed (no space, no hardlinks, permissions, unsafe temp path).
    Subclasses OSError so callers that already catch OSError keep working."""


class FileStorage:
    def __init__(self, root: Path) -> None:
        self._root = Path(root)

    def _path(self, key: str) -> Path:
        if not _KEY_RE.fullmatch(key):
            raise InvalidStorageKey("invalid storage key")
        return self._root / key[:2] / key

    async def put(self, data: bytes) -> str:
        return await self.put_with(lambda _key: data)

    async def put_with(self, make_blob: Callable[[str], bytes]) -> str:
        """Store the blob `make_blob(key)` under a new random key (lets callers bind the key
        into the ciphertext) and return the key."""
        key = secrets.token_hex(16)
        await self._write_async(key, make_blob(key))
        return key

    async def _write_async(self, key: str, data: bytes) -> None:
        await asyncio.to_thread(self._write, self._path(key), data)

    @staticmethod
    def _write(path: Path, data: bytes) -> None:
        """Write to `<key>.tmp` (created exclusively, never following a symlink), fsync it,
        publish it under the final name and fsync the directory. Any OSError becomes
        StorageError and the temp file is removed."""
        shard = path.parent
        tmp = path.with_suffix(".tmp")
        created = False
        try:
            shard.mkdir(parents=True, exist_ok=True, mode=0o700)
            if shard.is_symlink() or not shard.is_dir():
                raise StorageError(f"storage directory is not a real directory: {shard.name}")
            # O_EXCL fails on any existing entry, including a planted symlink or file
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            created = True
            with os.fdopen(fd, "wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            try:
                os.link(tmp, path)  # fails if `path` exists instead of overwriting
            except FileExistsError:
                raise
            except OSError:
                os.replace(tmp, path)  # filesystem without hardlinks
                created = False
            else:
                tmp.unlink()
                created = False
            with contextlib.suppress(OSError):
                dir_fd = os.open(shard, os.O_RDONLY)
                try:
                    os.fsync(dir_fd)
                finally:
                    os.close(dir_fd)
        except StorageError:
            raise
        except OSError as exc:
            raise StorageError(f"could not store blob: {exc.strerror or 'I/O error'}") from exc
        finally:
            if created:
                with contextlib.suppress(OSError):
                    tmp.unlink()

    async def get(self, key: str) -> bytes:
        return await asyncio.to_thread(self._path(key).read_bytes)

    async def delete(self, key: str) -> None:
        await asyncio.to_thread(self._delete, self._path(key))

    @staticmethod
    def _delete(path: Path) -> None:
        try:
            path.unlink()
        except FileNotFoundError:
            return  # already gone, possibly removed concurrently
        except OSError as exc:
            raise StorageError(f"could not delete blob: {exc.strerror or 'I/O error'}") from exc

    async def sweep_temp_files(self, older_than: float) -> int:
        """Delete `<key>.tmp` files left by a crashed write whose mtime is before the epoch
        `older_than`. Returns how many were removed."""
        return await asyncio.to_thread(self._sweep, older_than)

    def _sweep(self, older_than: float) -> int:
        removed = 0
        if not self._root.is_dir():
            return removed
        for shard in self._root.iterdir():
            if shard.is_symlink() or not shard.is_dir():
                continue
            for path in shard.iterdir():
                if not (path.suffix == ".tmp" and _KEY_RE.fullmatch(path.stem)):
                    continue
                try:
                    if path.lstat().st_mtime < older_than:
                        path.unlink()
                        removed += 1
                except OSError:
                    continue
        return removed

    async def list_blobs(self) -> list[tuple[str, float]]:
        """`(key, modified time as epoch seconds)` of every stored blob. Files that are not
        blob keys (temp files, strays) are skipped."""
        return await asyncio.to_thread(self._list)

    def _list(self) -> list[tuple[str, float]]:
        found: list[tuple[str, float]] = []
        if not self._root.is_dir():
            return found
        for shard in self._root.iterdir():
            if shard.is_symlink() or not shard.is_dir():
                continue
            for path in shard.iterdir():
                if _KEY_RE.fullmatch(path.name) and path.parent.name == path.name[:2]:
                    try:
                        found.append((path.name, path.stat().st_mtime))
                    except FileNotFoundError:
                        continue
        return found
