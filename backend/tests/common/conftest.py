from tests.auth.conftest import mailer, settings
from tests.trips.conftest import Actor, make_actor

# Re-exported so pytest finds the shared fixtures here.
__all__ = ["Actor", "mailer", "make_actor", "settings"]
