# Reuse the actor fixtures (signed-in clients, fake mailer, settings).
from tests.trips.conftest import Actor, mailer, make_actor, settings

__all__ = ["Actor", "mailer", "make_actor", "settings"]
