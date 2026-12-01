"""Fake routing adapter for leg tests (no network)."""

from rumbo.integrations.routing import RoutedLeg, Unroutable, get_router


class FakeRouter:
    def __init__(self) -> None:
        self.calls: list[tuple[tuple[float, float], tuple[float, float], str]] = []
        self.error: Exception | None = None
        self.unroutable = False
        self.countries: tuple[str, ...] = ()

    async def route(self, origin, destination, profile, *, dimensions=None):  # type: ignore[no-untyped-def]
        self.calls.append((origin, destination, profile))
        if self.error:
            raise self.error
        if self.unroutable:
            return Unroutable()
        return RoutedLeg(1000, 600, [origin, destination], self.countries)


def _use(actor, router) -> None:  # type: ignore[no-untyped-def]
    actor.app.dependency_overrides[get_router] = lambda: router
