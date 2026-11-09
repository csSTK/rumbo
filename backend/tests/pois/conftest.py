# Reuse the signed-in HTTPS client, fake mailer and multi-user actor fixtures from other tests.
from tests.auth.conftest import auth_client, mailer, settings
from tests.trips.conftest import make_actor

__all__ = ["auth_client", "mailer", "make_actor", "settings"]
