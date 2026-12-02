"""Kiro CLI backend: runs `kiro-cli chat --no-interactive` inside the wiki folder.

Sandboxing uses a Kiro custom agent per mode, written into the wiki's
.kiro/agents/ by prepare(). Verified behavior (Kiro CLI 2.35): in headless mode
any tool use that would need approval is denied rather than prompted, so tools
are auto-approved only for paths inside the wiki and everything else fails
closed. See agents/tests/test_agent_backend_kiro.py and the live sandbox check
in agents/evals/eval_agent_sandbox.py.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shutil
import time
from pathlib import Path
from typing import Optional

from .base import AgentAuthError, AgentMode, AgentResult, AgentRunError, BackendStatus, ToolCall

logger = logging.getLogger(__name__)

AGENT_NAME = {mode: f"wiki-explorer-{mode.value}" for mode in AgentMode}
_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9\-]{8,64}$")
_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_AUTH_MARKERS = (
    "not logged in", "please log in", "login required", "unauthorized", "unauthenticated",
    "invalid api key", "invalid token", "expired", "forbidden", "access denied",
)
_STATUS_TIMEOUT = 30
_CLEANUP_TIMEOUT = 30
INSTALL_URL = "https://kiro.dev/cli"

AGENT_PROMPT = (
    "You maintain the personal wiki in the current folder. Follow wiki.md and the project "
    "rules exactly. Work only on files inside this folder. Never use the web, and never "
    "upload or send wiki content anywhere."
)


def resolve_cli_path() -> Optional[str]:
    """Find kiro-cli. Apps launched from Finder or the Dock get a minimal PATH,
    so check common install locations after PATH and the KIRO_CLI_PATH override."""
    override = os.environ.get("KIRO_CLI_PATH")
    if override:
        return override
    found = shutil.which("kiro-cli")
    if found:
        return found
    home = Path.home()
    for candidate in (
        home / ".local" / "bin" / "kiro-cli",
        home / ".toolbox" / "bin" / "kiro-cli",
        Path("/opt/homebrew/bin/kiro-cli"),
        Path("/usr/local/bin/kiro-cli"),
        *windows_cli_candidates(),
    ):
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def windows_cli_candidates(environ=None) -> list:
    """Where Kiro's Windows installer may put kiro-cli.exe. It adds the folder
    to PATH, but processes that were already running (like this service, after
    the app installs Kiro CLI) keep the old PATH. Not verified on Windows: the
    all-users folder is from install.ps1, the per-user one is a guess."""
    environ = os.environ if environ is None else environ
    if environ is os.environ and os.name != "nt":
        return []
    bases = [environ.get("ProgramFiles"), environ.get("ProgramW6432")]
    if environ.get("LOCALAPPDATA"):
        bases.append(str(Path(environ["LOCALAPPDATA"]) / "Programs"))
    candidates = []
    for base in dict.fromkeys(b for b in bases if b):
        folder = Path(base) / "Kiro-Cli"
        candidates += [folder / "kiro-cli.exe", folder / "bin" / "kiro-cli.exe"]
    return candidates


def _roots(wiki_root: Path) -> list:
    """Path prefixes for the wiki folder. Kiro matches paths literally, and a
    folder behind a symlink (macOS /var -> /private/var, a symlinked home) can
    show up in either form. Relative patterns resolve against the agent's
    working folder (the wiki) in whatever form Kiro sees it, so list them first,
    then the absolute path as given and with symlinks resolved."""
    roots = ["", str(wiki_root.absolute()) + "/", str(wiki_root.resolve()) + "/"]
    return list(dict.fromkeys(roots))


# Never writable, in any mode. wiki/.changelog is the revision history the app
# keeps of the agent's edits.
_NEVER_WRITE = ("raw", ".kiro", ".git", "wiki/.changelog")


def agent_config(wiki_root: Path, mode: AgentMode) -> dict:
    """The Kiro custom-agent config that enforces the sandbox for one mode."""
    roots = _roots(wiki_root)
    inside = [f"{r}**" for r in roots]
    tools = ["read", "glob", "grep"]
    settings: dict = {
        "read": {"allowedPaths": inside},
        "glob": {"allowedPaths": inside},
        "grep": {"allowedPaths": inside},
    }
    if mode in (AgentMode.WRITE, AgentMode.CREATE):
        tools.append("write")
        writable = [f"{r}wiki/**" for r in roots]
        if mode is AgentMode.CREATE:
            writable += [f"{r}wiki.md" for r in roots]
        settings["write"] = {
            "allowedPaths": writable,
            "deniedPaths": [f"{r}{d}/**" for r in roots for d in _NEVER_WRITE],
        }
    return {
        "name": AGENT_NAME[mode],
        "description": f"Wiki Explorer {mode.value} agent. Managed by Wiki Explorer; do not edit.",
        "prompt": AGENT_PROMPT,
        "tools": tools,
        # Deliberately empty: a tool in allowedTools is approved everywhere,
        # which would bypass the per-path limits above.
        "allowedTools": [],
        "toolsSettings": settings,
        "mcpServers": {},
        "includeMcpJson": False,
        # The rule files point the agent at wiki.md; load it up front, the way
        # Claude Code's `@wiki.md` import does in an IDE.
        "resources": ["file://.kiro/steering/**/*.md", "file://wiki.md"],
    }


def _clean(text: str) -> str:
    return _ANSI_RE.sub("", text)


def parse_stream(stdout: str) -> dict:
    """Parse `--output-format stream-json`: one JSON event per line. Lines that
    are not JSON (login spinners, sandbox banners) are skipped."""
    out: dict = {"chunks": [], "final": None, "truncated": False, "status": None,
                 "error": None, "session_id": None, "credits": 0.0, "tools": {}}
    for raw_line in stdout.splitlines():
        line = _clean(raw_line)
        start = line.find("{")
        if start < 0:
            continue
        try:
            event = json.loads(line[start:])
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        data = event.get("data") or {}
        if isinstance(data.get("sessionId"), str):
            out["session_id"] = data["sessionId"]
        for usage in data.get("meteringUsage") or []:
            out["credits"] += float(usage.get("value") or 0)
        kind = event.get("type")
        if kind == "sessionUpdate":
            update = data.get("update") or {}
            what = update.get("sessionUpdate")
            if what == "agent_message_chunk":
                content = update.get("content") or {}
                if content.get("type") == "text":
                    out["chunks"].append(content.get("text") or "")
            elif what in ("tool_call", "tool_call_update"):
                entry = out["tools"].setdefault(update.get("toolCallId") or "?", {"name": "", "status": ""})
                entry["name"] = update.get("title") or entry["name"]
                entry["status"] = update.get("status") or entry["status"]
        elif kind == "runFinished":
            out["final"] = data.get("finalText")
            out["truncated"] = bool(data.get("finalTextTruncated"))
            out["status"] = data.get("status")
        elif kind == "runError":
            out["error"] = data.get("message") or "Kiro CLI reported an error"
    return out


def _error_for(message: str) -> Exception:
    lowered = message.lower()
    if any(marker in lowered for marker in _AUTH_MARKERS):
        return AgentAuthError(message)
    return AgentRunError(message)


class KiroBackend:
    id = "kiro"
    display_name = "Kiro CLI"

    def __init__(self, model: Optional[str] = None) -> None:
        self._model = model

    # -- helpers ------------------------------------------------------------

    def _cli(self) -> str:
        cli = resolve_cli_path()
        if not cli:
            raise AgentAuthError("Kiro CLI (kiro-cli) is not installed. Install it from https://kiro.dev/cli.")
        return cli

    async def _exec(self, args: list, cwd: Path, stdin: Optional[str], timeout: float) -> tuple:
        cli = self._cli()
        try:
            proc = await asyncio.create_subprocess_exec(
                cli, *args,
                stdin=asyncio.subprocess.PIPE if stdin is not None else asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                cwd=str(cwd),
            )
        except (FileNotFoundError, PermissionError) as exc:
            raise AgentAuthError(f"Could not run Kiro CLI at {cli}: {exc}") from exc
        try:
            out, err = await asyncio.wait_for(
                proc.communicate(stdin.encode("utf-8") if stdin is not None else None), timeout=timeout
            )
        except asyncio.TimeoutError as exc:
            proc.kill()
            await proc.wait()
            raise AgentRunError(f"Kiro CLI timed out after {int(timeout)}s") from exc
        except asyncio.CancelledError:
            proc.kill()
            await proc.wait()
            raise
        return proc.returncode, out.decode("utf-8", "replace"), err.decode("utf-8", "replace")

    # -- AgentBackend ---------------------------------------------------------

    async def status(self) -> BackendStatus:
        cli = resolve_cli_path()
        if not cli:
            return BackendStatus(
                installed=False, signed_in=False,
                detail="Kiro CLI is not installed.",
                sign_in_hint="Install Kiro CLI from https://kiro.dev/cli, then sign in.",
                install_url=INSTALL_URL,
            )
        try:
            code, out, _ = await self._exec(["whoami", "--format", "json"], Path.home(), None, _STATUS_TIMEOUT)
        except AgentRunError:
            code, out = 1, ""
        signed_in = code == 0 and '"accountType"' in _clean(out)
        return BackendStatus(
            installed=True,
            signed_in=signed_in,
            detail="Signed in to Kiro." if signed_in else "Kiro CLI is installed but not signed in.",
            sign_in_hint=None if signed_in else "kiro-cli login",
            install_url=INSTALL_URL,
            sign_in_command=None if signed_in else [cli, "login"],
        )

    def prepare(self, wiki_root: Path, rules_text: str) -> None:
        steering = wiki_root / ".kiro" / "steering" / "wiki.md"
        if not steering.exists():
            steering.parent.mkdir(parents=True, exist_ok=True)
            steering.write_text("---\ninclusion: always\n---\n\n" + rules_text.strip() + "\n", encoding="utf-8")
        agents_dir = wiki_root / ".kiro" / "agents"
        agents_dir.mkdir(parents=True, exist_ok=True)
        for mode in AgentMode:
            (agents_dir / f"{AGENT_NAME[mode]}.json").write_text(
                json.dumps(agent_config(wiki_root, mode), indent=2) + "\n", encoding="utf-8"
            )

    async def run(self, wiki_root: Path, prompt: str, mode: AgentMode, timeout: float) -> AgentResult:
        args = ["chat", "--no-interactive", "--agent", AGENT_NAME[mode], "--output-format", "stream-json"]
        if self._model:
            args.append(f"--model={self._model}")
        started = time.monotonic()
        code, out, err = await self._exec(args, wiki_root, prompt, timeout)
        seconds = time.monotonic() - started
        parsed = parse_stream(out)
        if parsed["session_id"]:
            await self._delete_session(wiki_root, parsed["session_id"])

        if parsed["error"]:
            raise _error_for(_clean(parsed["error"]))
        text = parsed["final"] if parsed["final"] is not None and not parsed["truncated"] else "".join(parsed["chunks"])
        if parsed["status"] not in (None, "success"):
            raise AgentRunError(f"Kiro run ended with status {parsed['status']!r}")
        if code != 0 and not text:
            raise _error_for(_clean(err).strip()[-400:] or f"Kiro CLI exited with code {code}")
        if not text.strip():
            raise AgentRunError("Kiro CLI returned an empty reply")
        return AgentResult(
            text=text.strip(),
            seconds=seconds,
            tool_calls=[ToolCall(t["name"], t["status"]) for t in parsed["tools"].values()],
            usage={"credits": round(parsed["credits"], 3)},
            session_id=parsed["session_id"],
        )

    async def _delete_session(self, wiki_root: Path, session_id: str) -> None:
        """Headless runs are saved as chat sessions, prompt included. Delete each one."""
        if not _SESSION_ID_RE.match(session_id):
            return
        try:
            await self._exec(["chat", "--delete-session", session_id], wiki_root, None, _CLEANUP_TIMEOUT)
        except Exception as exc:  # best effort
            logger.debug("Could not delete Kiro session %s: %s", session_id, exc)
