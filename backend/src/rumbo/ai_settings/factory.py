"""Builds the right ``LlmClient`` for a provider. The only place that names the adapters."""

from urllib.parse import urlparse

from rumbo.integrations.llm.anthropic import AnthropicClient
from rumbo.integrations.llm.base import LlmClient
from rumbo.integrations.llm.gemini import GeminiClient
from rumbo.integrations.llm.openai_compatible import OFFICIAL_HOST, OpenAICompatibleClient


def build_client(
    provider: str, *, api_key: str, model: str, base_url: str | None = None
) -> LlmClient:
    """``base_url`` None means the provider's own endpoint (Anthropic, Gemini)."""
    if provider == "anthropic":
        return AnthropicClient(api_key=api_key, model=model, base_url=base_url)
    if provider == "gemini":
        return GeminiClient(api_key=api_key, model=model, base_url=base_url)
    if provider == "openai_compatible":
        if not base_url:
            raise ValueError("openai_compatible needs a base URL")
        return OpenAICompatibleClient(api_key=api_key, model=model, base_url=base_url)
    raise ValueError(f"unknown provider {provider!r}")


def web_search_supported(provider: str, base_url: str | None) -> bool:
    """Whether the client ``build_client`` would build can search the web, without a key.

    Mirrors ``LlmClient.supports_web_search`` of the adapters: Anthropic and Gemini always,
    OpenAI-compatible only on the official OpenAI host.
    """
    if provider in ("anthropic", "gemini"):
        return True
    if provider == "openai_compatible":
        return (urlparse(base_url or "").hostname or "").lower() == OFFICIAL_HOST
    return False
