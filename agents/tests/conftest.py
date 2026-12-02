from __future__ import annotations

import sys
from pathlib import Path

import pytest

# agents/main.py and friends import as `from config import settings`,
# `from services...`, `from agents...` — i.e. relative to agents/ being on
# sys.path. The existing evals/conftest.py relies on the same thing when
# pytest is run from agents/; replicate that here for tests/.
AGENTS_DIR = Path(__file__).parent.parent
if str(AGENTS_DIR) not in sys.path:
    sys.path.insert(0, str(AGENTS_DIR))


@pytest.fixture(autouse=True)
def _ai_services_ready(request):
    """AI routes are gated on the agent CLI being installed and signed in.

    Most tests exercise those routes with a fake backend and no CLI, so treat
    the agent as ready for them. Tests of the gate itself opt out with
    @pytest.mark.real_readiness.
    """
    main = sys.modules.get("main")  # only if the test module imported it
    if main is None or request.node.get_closest_marker("real_readiness"):
        yield
        return
    main.app.dependency_overrides[main.require_ready] = lambda: None
    try:
        yield
    finally:
        main.app.dependency_overrides.pop(main.require_ready, None)
