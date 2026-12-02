"""The contract every agent CLI backend implements.

Wiki Explorer does not reimplement the wiki workflow. It runs an IDE-grade agent
CLI (Kiro CLI, and later others) headlessly inside the wiki folder, where the
agent follows the wiki's own rule files exactly as it would in an IDE. Each CLI
sits behind an AgentBackend adapter so it can be swapped without touching the
rest of the app.

Sandbox contract. Every backend must enforce these with its CLI's own
permission system, not by asking the model to behave:

  READ    read files inside the wiki folder; write nothing.
  WRITE   READ, plus create and edit files under <wiki>/wiki/ only.
  CREATE  READ, plus create and edit <wiki>/wiki.md and files under <wiki>/wiki/.

In every mode: no shell commands, no web access, no MCP servers, nothing
written under raw/ (sources are immutable) or into the backend's own config.
Moving files is the app's job, never the agent's.

A backend is offered to users only after it passes the ADD eval
(agents/evals/test_data/add/) and the sandbox checks in its adapter tests.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import Optional, Protocol


class AgentMode(str, Enum):
    READ = "read"
    WRITE = "write"
    CREATE = "create"


@dataclass
class BackendStatus:
    installed: bool
    signed_in: bool
    detail: str = ""
    sign_in_hint: Optional[str] = None  # the sign-in command, as a user would type it
    version: Optional[str] = None
    install_url: Optional[str] = None  # where to get the CLI
    sign_in_command: Optional[list] = None  # argv the app can run in a terminal to sign in

    @property
    def ready(self) -> bool:
        return self.installed and self.signed_in


@dataclass
class ToolCall:
    name: str
    status: str


@dataclass
class AgentResult:
    text: str
    seconds: float
    tool_calls: list = field(default_factory=list)
    usage: dict = field(default_factory=dict)  # backend-specific, e.g. {"credits": 1.1}
    session_id: Optional[str] = None


class AgentError(Exception):
    """A run did not produce a usable result."""


class AgentAuthError(AgentError):
    """The CLI is missing or not signed in. The user has to fix this; retrying won't help."""


class AgentRunError(AgentError):
    """The run failed, timed out or was cut off. Retrying may help."""


class AgentBackend(Protocol):
    id: str
    display_name: str

    async def status(self) -> BackendStatus:
        """Whether the CLI is installed and signed in."""

    def prepare(self, wiki_root: Path, rules_text: str) -> None:
        """Write this backend's rule file and sandbox config into the wiki.

        `rules_text` is the template's llm-rules.md, used if the backend's rule
        file is missing. Must be idempotent; called before every run.
        """

    async def run(self, wiki_root: Path, prompt: str, mode: AgentMode, timeout: float) -> AgentResult:
        """Run one headless job with the wiki folder as the working directory."""
