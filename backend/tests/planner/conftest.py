# Reuse the signed-in multi-actor fixture and fake mailer from the trips tests.
from tests.trips.conftest import mailer, make_actor, settings

__all__ = ["make_actor", "mailer", "settings"]
