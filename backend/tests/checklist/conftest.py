# Reuse the actor fixtures; AI suggestion tests mock only the LLM adapter (`llm`) and weather.
from tests.assistant.conftest import _fresh_cipher
from tests.auth.conftest import mailer, settings
from tests.trips.conftest import make_actor

__all__ = ["_fresh_cipher", "mailer", "make_actor", "settings"]
