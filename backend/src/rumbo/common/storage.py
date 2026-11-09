"""Local-directory blob storage. Keys are random hex generated here; callers never choose a
path, and every key is validated before it touches the filesystem. Contents are opaque bytes
(callers encrypt before `put`) and are never logged."""

import asyncio
import re
import secrets
from collections.abc import Callable
from pathlib import Path

_KEY_RE = re.compile(r"[0-9a-f]{32}")


class InvalidStorageKey(ValueError):
    pass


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
        await asyncio.to_thread(self._write, self._path(key), make_blob(key))
        return key

    @staticmethod
    def _write(path: Path, data: bytes) -> None:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        tmp = path.with_suffix(".tmp")
        tmp.write_bytes(data)
        tmp.chmod(0o600)
        tmp.replace(path)

    async def get(self, key: str) -> bytes:
        return await asyncio.to_thread(self._path(key).read_bytes)

    async def delete(self, key: str) -> None:
        await asyncio.to_thread(self._path(key).unlink, missing_ok=True)
