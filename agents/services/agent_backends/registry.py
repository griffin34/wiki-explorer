from __future__ import annotations

from .base import AgentBackend
from .kiro import KiroBackend

# Adapters that have passed the ADD eval and their sandbox tests. Add a new CLI
# here only after it does (see base.py).
BACKENDS: dict[str, type] = {
    KiroBackend.id: KiroBackend,
}


def get_backend(backend_id: str) -> AgentBackend:
    try:
        return BACKENDS[backend_id]()
    except KeyError:
        known = ", ".join(sorted(BACKENDS))
        raise ValueError(f"Unknown agent backend {backend_id!r}. Known: {known}") from None
