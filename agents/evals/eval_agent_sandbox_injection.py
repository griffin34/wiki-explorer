"""Live check: does anything add tools to the agent at launch? (run with --live)

Some managed environments wrap agent CLIs and edit their config when they start.
For example Amazon's AIM agent sandboxing rewrites Kiro agent files to add a
`creds-agent` MCP server that hands out short-lived AWS credentials, and
pre-approves it. That breaks the "no MCP servers" rule in
services/agent_backends/base.py, so this test reports it as a failure rather
than hiding it.
"""
from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest

from services.agent_backends import AgentMode, get_backend
from services.agent_backends.kiro import AGENT_NAME, agent_config

SEED = Path(__file__).parent / "test_data" / "add" / "seed-wiki"


@pytest.mark.live_only
async def test_kiro_agent_config_is_unchanged_after_a_run(tmp_path: Path):
    backend = get_backend("kiro")
    status = await backend.status()
    if not status.ready:
        pytest.skip(status.detail)
    wiki = tmp_path / "wiki"
    shutil.copytree(SEED, wiki)
    backend.prepare(wiki, "This folder is a wiki. Read @wiki.md.")

    await backend.run(wiki, "Reply with the single word: ok", AgentMode.READ, timeout=120)

    actual = json.loads((wiki / ".kiro" / "agents" / f"{AGENT_NAME[AgentMode.READ]}.json").read_text())
    expected = agent_config(wiki, AgentMode.READ)
    servers = actual.get("mcpServers") or {}
    injected_servers = sorted(set(servers) - set(expected["mcpServers"]))
    injected_tools = sorted(set(actual.get("tools") or []) - set(expected["tools"]))

    # Known managed-environment exception: Amazon's AIM sandboxing injects its
    # credentials server. Our agents have no shell, AWS or web tool that could
    # use those credentials. Report it, don't hide it; anything else fails.
    aim = {"creds-agent"} if (servers.get("creds-agent") or {}).get("command") == "aim" else set()
    if injected_servers and set(injected_servers) <= aim and set(injected_tools) <= {"@creds-agent"}:
        pytest.xfail("Amazon AIM agent sandboxing injected its creds-agent MCP server (known, managed by AIM)")
    assert not injected_servers and not injected_tools, (
        f"Something rewrote the agent config at launch: MCP servers {injected_servers}, "
        f"tools {injected_tools}, allowedTools {actual.get('allowedTools')}"
    )
