"""Builds the right ``LlmClient`` for a provider. The only place that names the adapters."""

from rumbo.integrations.llm.anthropic import AnthropicClient
from rumbo.integrations.llm.base import LlmClient
from rumbo.integrations.llm.gemini import GeminiClient
from rumbo.integrations.llm.openai_compatible import OpenAICompatibleClient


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
