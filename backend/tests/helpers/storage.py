"""Storage test doubles: a blob store whose writes and removals fail like a full disk."""

from collections.abc import Callable
from pathlib import Path

from rumbo.common.storage import FileStorage, StorageError


class FailingStorage(FileStorage):
    def __init__(self, root: Path) -> None:
        super().__init__(root)

    async def put_with(self, make_blob: Callable[[str], bytes]) -> str:
        raise StorageError("could not store blob: No space left on device")

    async def delete(self, key: str) -> None:
        raise StorageError("could not delete blob: Input/output error")
