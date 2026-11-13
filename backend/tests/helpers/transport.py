"""A fake TransportStatusSource for the polling tests."""

from collections.abc import Callable

from rumbo.integrations.transport import TrainQuery, TransportResult


class FakeSource:
    def __init__(self, provider: str, result: TransportResult | Callable[[], TransportResult]):
        self.provider = provider
        self.configured = True
        self.result = result
        self.queries: list[TrainQuery] = []

    async def fetch(self, query: TrainQuery) -> TransportResult:
        self.queries.append(query)
        return self.result() if callable(self.result) else self.result
