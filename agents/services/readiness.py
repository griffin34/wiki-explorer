from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass
from typing import Awaitable, Callable, Optional

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Readiness:
    """Whether everything the AI features depend on is available right now."""

    ready: bool
    ollama_ok: bool = False
    chroma_ok: bool = False
    missing_models: tuple = ()


CheckFn = Callable[[], Awaitable[Readiness]]


def not_ready_message(state: Readiness) -> str:
    """Human-readable reason, safe to show in the UI or an HTTP error."""
    if not state.ollama_ok:
        return "Ollama is not running yet. AI features are unavailable until it is."
    if state.missing_models:
        models = ", ".join(state.missing_models)
        return f"Still downloading AI models ({models}). Try again once setup finishes."
    if not state.chroma_ok:
        return "The search index is still starting. Try again in a moment."
    return "AI services are still starting. Try again in a moment."


class ReadinessGate:
    """Single answer to "can the AI features run yet?".

    Ingestion and page generation wait on it instead of failing, so files
    dropped before the models finish downloading stay pending and are
    processed automatically afterwards. A ready result is cached briefly so a
    busy queue doesn't poll Ollama for every item; a not-ready result is never
    cached longer than one poll.
    """

    def __init__(
        self,
        check: CheckFn,
        ready_ttl: float = 30.0,
        poll_interval: float = 2.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._check = check
        self._ready_ttl = ready_ttl
        self._poll_interval = poll_interval
        self._clock = clock
        self._cached: Optional[Readiness] = None
        self._cached_at = 0.0

    async def status(self, force: bool = False) -> Readiness:
        now = self._clock()
        if (
            not force
            and self._cached is not None
            and self._cached.ready
            and now - self._cached_at < self._ready_ttl
        ):
            return self._cached
        try:
            state = await self._check()
        except Exception as exc:  # a failing probe means "not ready", never a crash
            logger.warning("Readiness check failed: %s", exc)
            state = Readiness(ready=False)
        self._cached = state
        self._cached_at = now
        return state

    async def wait_until_ready(self) -> None:
        announced = False
        while True:
            state = await self.status()
            if state.ready:
                if announced:
                    logger.info("AI services are ready; resuming queued work")
                return
            if not announced:
                logger.info("Holding queued AI work: %s", not_ready_message(state))
                announced = True
            await asyncio.sleep(self._poll_interval)
