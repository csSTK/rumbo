"""One bound on concurrent image decodes per process, shared by journal photos and file imports.

A decoded 25 MP image takes about 100 MB, so parallel uploads must not all decode at once. The
semaphore is per event loop (in production there is one loop, so it is process-wide) and the
size comes from `settings.image_concurrency` at first use.
"""

import asyncio
import weakref
from collections.abc import Callable

_SLOTS: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore] = (
    weakref.WeakKeyDictionary()
)


async def run_bounded[**P, T](
    concurrency: int, fn: Callable[P, T], /, *args: P.args, **kwargs: P.kwargs
) -> T:
    """Run `fn` in a worker thread, at most `concurrency` image jobs at a time in this process.
    Waiting for a slot does not block the event loop."""
    loop = asyncio.get_running_loop()
    slots = _SLOTS.get(loop)
    if slots is None:
        slots = _SLOTS[loop] = asyncio.Semaphore(concurrency)
    async with slots:
        return await asyncio.to_thread(fn, *args, **kwargs)
