"""Chat clients for hosted OpenAI-compatible providers and local Ollama.

Hosted providers use the OpenAI SDK. Ollama uses its native chat route so thinking can be
disabled for local models and short JSON responses.
"""

import asyncio
from typing import TYPE_CHECKING, Any

import structlog
from openai import APIStatusError, AsyncOpenAI, omit

if TYPE_CHECKING:
    import httpx2
    from openai.types.chat import ChatCompletionMessageParam
    from openai.types.chat.completion_create_params import ResponseFormat
    from openai.types.shared import ReasoningEffort

log = structlog.get_logger(__name__)

#: Waits before sending again after a 503: an overloaded model usually clears in seconds.
OVERLOADED_WAITS = (2.0, 5.0)

#: How much of a provider's error is kept. All of it that matters: whether a Google 429 is
#: the per-minute or the per-day limit is said only in its ``details``, near the end.
DETAIL_CHARS = 2_000
OLLAMA_CONTEXT_TOKENS = 16_384
OLLAMA_OUTPUT_TOKENS = 4_096


class ProviderError(RuntimeError):
    """A provider's refusal: its HTTP status, and its own words about why."""

    def __init__(self, status: int, detail: str) -> None:
        super().__init__(f"{status} {detail}")
        self.status = status


class OpenAICompatible:
    """A shared-pool chat client with an optional native Ollama route."""

    def __init__(
        self,
        base_url: str,
        api_key: str,
        http: httpx2.AsyncClient,
        native_chat_url: str | None = None,
    ) -> None:
        # No SDK retries: a 429 means this key is spent for now, which rotation answers by
        # moving to the next key, and sending it again only burns the day's requests.
        self._http = http
        self._native_chat_url = native_chat_url
        self._sdk = AsyncOpenAI(api_key=api_key, base_url=base_url, http_client=http, max_retries=0)

    async def generate(
        self,
        *,
        model: str,
        system: str,
        user: str,
        temperature: float | None,
        schema: dict[str, Any] | None,
        reasoning_effort: ReasoningEffort = None,
        context_tokens: int | None = None,
    ) -> tuple[str, dict[str, Any]]:
        """One completion as JSON: its text, and the ``usage`` the provider reported.

        ``schema`` holds the answer to it; without one only a JSON object is asked for. Not
        every provider honours either, which is why the callers also ask for JSON in the
        prompt itself and parse defensively. A 503 is sent again after a short wait.
        """
        if self._native_chat_url is not None:
            return await self._ollama_complete(
                self._native_chat_url, model, system, user, temperature, schema, context_tokens
            )
        for wait in OVERLOADED_WAITS:
            try:
                return await self._complete(
                    model, system, user, temperature, schema, reasoning_effort
                )
            except ProviderError as exc:
                if exc.status != 503:
                    raise
            log.info("llm.overloaded", model=model, wait=wait)
            await asyncio.sleep(wait)
        return await self._complete(model, system, user, temperature, schema, reasoning_effort)

    async def _ollama_complete(
        self,
        url: str,
        model: str,
        system: str,
        user: str,
        temperature: float | None,
        schema: dict[str, Any] | None,
        context_tokens: int | None,
    ) -> tuple[str, dict[str, Any]]:
        options: dict[str, int | float] = {
            "num_ctx": context_tokens or OLLAMA_CONTEXT_TOKENS,
            "num_predict": OLLAMA_OUTPUT_TOKENS,
        }
        if temperature is not None:
            options["temperature"] = temperature
        body: dict[str, Any] = {
            "model": model,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
            "format": schema or "json",
            "stream": False,
            "think": False,
            "options": options,
        }
        response = await self._http.post(url, json=body)
        if response.is_error:
            raise ProviderError(response.status_code, _detail(response))
        result = response.json()
        message = result.get("message") if isinstance(result, dict) else None
        text = message.get("content") if isinstance(message, dict) else None
        prompt_tokens = int(result.get("prompt_eval_count") or 0)
        output_tokens = int(result.get("eval_count") or 0)
        return str(text or ""), {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": output_tokens,
            "total_tokens": prompt_tokens + output_tokens,
        }

    async def _complete(
        self,
        model: str,
        system: str,
        user: str,
        temperature: float | None,
        schema: dict[str, Any] | None,
        reasoning_effort: ReasoningEffort,
    ) -> tuple[str, dict[str, Any]]:
        messages: list[ChatCompletionMessageParam] = [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ]
        response_format: ResponseFormat = (
            {"type": "json_schema", "json_schema": {"name": "answer", "schema": schema}}
            if schema is not None
            else {"type": "json_object"}
        )
        try:
            completion = await self._sdk.chat.completions.create(
                model=model,
                messages=messages,
                temperature=temperature if temperature is not None else omit,
                response_format=response_format,
                reasoning_effort=reasoning_effort if reasoning_effort is not None else omit,
            )
        except APIStatusError as exc:
            raise ProviderError(exc.status_code, _detail(exc.response)) from exc
        text = completion.choices[0].message.content if completion.choices else None
        return text or "", completion.usage.model_dump() if completion.usage else {}

    async def models(self, **query: object) -> list[str]:
        """Model ids this key can reach. Not billed against the generation quota."""
        try:
            page = await self._sdk.models.list(extra_query=query or None)
        except APIStatusError as exc:
            raise ProviderError(exc.status_code, _detail(exc.response)) from exc
        # Google's ids come back as ``models/gemini-…``; its chat endpoint takes either.
        return sorted({model.id.removeprefix("models/") for model in page.data})


def _detail(response: httpx2.Response) -> str:
    """The provider's own words about what went wrong, details included."""
    try:
        body = response.json()
    except ValueError:
        return response.text[:DETAIL_CHARS]
    # Google's compatible endpoint answers with a list holding the one error.
    if isinstance(body, list) and body and isinstance(body[0], dict):
        body = body[0]
    error = body.get("error") if isinstance(body, dict) else None
    return str(error or body)[:DETAIL_CHARS]
