# Reuse the signed-in HTTPS client and fake mailer fixtures from the auth tests.
from tests.auth.conftest import auth_client, mailer, settings

__all__ = ["auth_client", "mailer", "settings"]
