"""Per-user AI key helpers for tests: a fake Anthropic key, saved through the API (no network)."""

KEY = "sk-ant-api03-SECRETSECRETSECRETSECRETSECRETSECRET-a1b2"


async def save_key(a) -> None:  # type: ignore[no-untyped-def]
    r = await a.client.put(
        "/api/ai-settings/providers/anthropic", json={"api_key": KEY}, headers=a._headers()
    )
    assert r.status_code == 200, r.text
