# Reuse the signed-in HTTPS client, fake mailer and multi-user actor fixtures from other tests.
import pytest

from rumbo.integrations.pois import get_poi_source
from tests.auth.conftest import auth_client, mailer, settings
from tests.helpers.pois import FakeSource
from tests.trips.conftest import make_actor

__all__ = ["auth_client", "mailer", "make_actor", "settings"]


@pytest.fixture
def source() -> FakeSource:
    return FakeSource()


@pytest.fixture
async def alice(make_actor, source: FakeSource):  # type: ignore[no-untyped-def]
    actor = await make_actor("alice@example.com")
    actor.app.dependency_overrides[get_poi_source] = lambda: source
    return actor
