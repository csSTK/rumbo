from datetime import date

from pydantic import SecretStr

from rumbo.config import Settings
from rumbo.integrations.transport import TrainQuery, TransportOff, get_transport_sources

Q = TrainQuery("ICE 578", date(2026, 11, 13), "Frankfurt(Main)Hbf", "Berlin Hbf")


async def test_unconfigured_settings_give_off_sources() -> None:
    sources = get_transport_sources(Settings(_env_file=None))
    assert set(sources) == {"db", "sbb"}
    assert await sources["db"].fetch(Q) == TransportOff(provider="db")
    assert await sources["sbb"].fetch(Q) == TransportOff(provider="sbb")


def test_configured_settings_build_sources_that_are_on() -> None:
    s = Settings(
        _env_file=None,
        db_client_id="cid",
        db_api_key=SecretStr("k"),
        swiss_api_key=SecretStr("s"),
    )
    sources = get_transport_sources(s)
    assert sources["db"].configured is True
    assert sources["sbb"].configured is True
