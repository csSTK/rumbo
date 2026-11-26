# Reuse the actor fixtures (signed-in clients, fake mailer, settings).
from tests.trips.conftest import mailer, make_actor, settings

__all__ = ["mailer", "make_actor", "settings"]
