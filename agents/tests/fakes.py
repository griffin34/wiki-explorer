"""Test doubles shared by the agent-job tests."""
from __future__ import annotations

from pathlib import Path

from services.agent_backends import AgentMode, AgentResult, BackendStatus


class FakeBackend:
    """Stands in for an agent CLI.

    READ runs return the queued `read_replies` in order. WRITE and CREATE runs
    call `on_write(cwd)` to simulate the agent editing files, then return
    `write_reply` (or raise `write_error`).
    """

    id = "fake"
    display_name = "Fake CLI"

    def __init__(self, read_replies=(), on_write=None, write_reply="Done.", write_error=None):
        self.read_replies = list(read_replies)
        self.on_write = on_write or (lambda cwd: None)
        self.write_reply = write_reply
        self.write_error = write_error
        self.calls: list = []  # (mode, prompt, cwd)
        self.prepared: list = []  # (cwd, rules_text)

    async def status(self) -> BackendStatus:
        return BackendStatus(installed=True, signed_in=True)

    def prepare(self, wiki_root: Path, rules_text: str) -> None:
        self.prepared.append((wiki_root, rules_text))

    async def run(self, wiki_root: Path, prompt: str, mode: AgentMode, timeout: float) -> AgentResult:
        self.calls.append((mode, prompt, wiki_root))
        if mode is AgentMode.READ:
            return AgentResult(text=self.read_replies.pop(0), seconds=0.1, usage={"credits": 0.1})
        self.on_write(wiki_root)
        if self.write_error:
            raise self.write_error
        return AgentResult(text=self.write_reply, seconds=0.1, usage={"credits": 1.0})
