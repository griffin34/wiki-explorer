from __future__ import annotations

import json
import stat
import sys

import pytest

from services.agent_backends import AgentAuthError, AgentMode, AgentRunError, get_backend
from services.agent_backends.kiro import AGENT_NAME, KiroBackend, agent_config, parse_stream, windows_cli_candidates

RULES = "This folder is a personal second-brain wiki. Read @wiki.md."


def _events(*events: dict) -> str:
    return "\n".join(json.dumps(e) for e in events) + "\n"


def _finished(session: str = "sess-1234-abcd", text: str = "done", status: str = "success") -> dict:
    return {"type": "runFinished", "data": {"sessionId": session, "status": status,
                                            "finalText": text, "finalTextTruncated": False}}


# ---------------------------------------------------------------------------
# Sandbox config: the part that must never regress
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("mode", list(AgentMode))
def test_no_mode_gets_shell_web_aws_or_mcp(tmp_path, mode):
    cfg = agent_config(tmp_path, mode)

    assert set(cfg["tools"]) <= {"read", "glob", "grep", "write"}
    assert cfg["mcpServers"] == {}
    assert cfg["includeMcpJson"] is False
    assert cfg["allowedTools"] == []  # approving a tool name would bypass the path limits


def _roots(path):
    """Relative first, then absolute as given and resolved (see kiro._roots)."""
    return list(dict.fromkeys(["", f"{path.absolute()}/", f"{path.resolve()}/"]))


@pytest.mark.parametrize("mode", list(AgentMode))
def test_reads_are_limited_to_the_wiki_folder(tmp_path, mode):
    cfg = agent_config(tmp_path, mode)

    for tool in ("read", "glob", "grep"):
        assert cfg["toolsSettings"][tool]["allowedPaths"] == [f"{r}**" for r in _roots(tmp_path)]


def test_paths_cover_both_forms_of_a_symlinked_folder(tmp_path):
    real = tmp_path / "real-wiki"
    real.mkdir()
    link = tmp_path / "linked-wiki"
    link.symlink_to(real)

    allowed = agent_config(link, AgentMode.WRITE)["toolsSettings"]["write"]["allowedPaths"]

    assert "wiki/**" in allowed
    assert f"{link.absolute()}/wiki/**" in allowed
    assert f"{real.resolve()}/wiki/**" in allowed


def test_read_mode_cannot_write(tmp_path):
    cfg = agent_config(tmp_path, AgentMode.READ)

    assert "write" not in cfg["tools"]
    assert "write" not in cfg["toolsSettings"]


def test_write_mode_writes_only_under_wiki_and_never_raw_or_config(tmp_path):
    cfg = agent_config(tmp_path, AgentMode.WRITE)
    write = cfg["toolsSettings"]["write"]

    assert write["allowedPaths"] == [f"{r}wiki/**" for r in _roots(tmp_path)]
    for r in _roots(tmp_path):
        assert f"{r}raw/**" in write["deniedPaths"]
        assert f"{r}.kiro/**" in write["deniedPaths"]
        assert f"{r}wiki/.changelog/**" in write["deniedPaths"]  # the app's revision history


def test_create_mode_may_also_write_wiki_md(tmp_path):
    cfg = agent_config(tmp_path, AgentMode.CREATE)
    roots = _roots(tmp_path)

    assert cfg["toolsSettings"]["write"]["allowedPaths"] == [f"{r}wiki/**" for r in roots] + [f"{r}wiki.md" for r in roots]
    assert "raw/**" in cfg["toolsSettings"]["write"]["deniedPaths"]


def test_registry_returns_kiro():
    assert isinstance(get_backend("kiro"), KiroBackend)
    with pytest.raises(ValueError):
        get_backend("nope")


# ---------------------------------------------------------------------------
# prepare()
# ---------------------------------------------------------------------------

def test_prepare_writes_one_agent_per_mode_and_steering(tmp_path):
    KiroBackend().prepare(tmp_path, RULES)

    for mode in AgentMode:
        cfg = json.loads((tmp_path / ".kiro" / "agents" / f"{AGENT_NAME[mode]}.json").read_text())
        assert cfg == agent_config(tmp_path, mode)
    steering = (tmp_path / ".kiro" / "steering" / "wiki.md").read_text()
    assert steering.startswith("---\ninclusion: always\n---\n")
    assert RULES in steering


def test_prepare_keeps_an_existing_steering_file(tmp_path):
    steering = tmp_path / ".kiro" / "steering" / "wiki.md"
    steering.parent.mkdir(parents=True)
    steering.write_text("the wiki's own rules")

    KiroBackend().prepare(tmp_path, RULES)

    assert steering.read_text() == "the wiki's own rules"


def test_prepare_is_idempotent(tmp_path):
    KiroBackend().prepare(tmp_path, RULES)
    first = {p.name: p.read_text() for p in (tmp_path / ".kiro" / "agents").iterdir()}
    KiroBackend().prepare(tmp_path, RULES)

    assert {p.name: p.read_text() for p in (tmp_path / ".kiro" / "agents").iterdir()} == first


# ---------------------------------------------------------------------------
# parse_stream()
# ---------------------------------------------------------------------------

def test_parse_stream_collects_text_tools_credits_and_skips_noise():
    out = "▰▱▱ Logging in...\nYou have been opted into agent sandboxing.\n" + _events(
        {"type": "sessionUpdate", "data": {"sessionId": "s-123456789", "update": {
            "sessionUpdate": "tool_call", "toolCallId": "t1", "title": "Reading wiki.md", "status": "pending"}}},
        {"type": "sessionUpdate", "data": {"sessionId": "s-123456789", "update": {
            "sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed"}}},
        {"type": "sessionUpdate", "data": {"sessionId": "s-123456789", "update": {
            "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Hel"}}}},
        {"type": "metadata", "data": {"sessionId": "s-123456789", "meteringUsage": [{"value": 0.75}]}},
        {"type": "metadata", "data": {"sessionId": "s-123456789", "meteringUsage": [{"value": 0.5}]}},
        _finished("s-123456789", "Hello"),
    )
    parsed = parse_stream(out)

    assert parsed["final"] == "Hello"
    assert parsed["session_id"] == "s-123456789"
    assert parsed["credits"] == pytest.approx(1.25)
    assert parsed["tools"]["t1"] == {"name": "Reading wiki.md", "status": "completed"}


# ---------------------------------------------------------------------------
# run() and status() against a fake kiro-cli
# ---------------------------------------------------------------------------

def _fake_cli(tmp_path, monkeypatch, body: str):
    script = tmp_path / "fake-kiro-cli"
    script.write_text(f"#!{sys.executable}\nimport json, os, sys\nargs = sys.argv[1:]\n{body}")
    script.chmod(script.stat().st_mode | stat.S_IEXEC)
    monkeypatch.setenv("KIRO_CLI_PATH", str(script))
    return script


async def test_run_uses_the_mode_agent_prompt_on_stdin_and_cleans_up(tmp_path, monkeypatch):
    log = tmp_path / "calls.jsonl"
    wiki = tmp_path / "wiki"
    wiki.mkdir()
    _fake_cli(tmp_path, monkeypatch, f"""
stdin = "" if "--delete-session" in args else sys.stdin.read()
with open({str(log)!r}, "a") as f:
    f.write(json.dumps({{"args": args, "stdin": stdin, "cwd": os.getcwd()}}) + "\\n")
if "--delete-session" in args:
    sys.exit(0)
print(json.dumps({{"type": "runFinished", "data": {{"sessionId": "sess-abcd-1234", "status": "success",
                   "finalText": "filed it", "finalTextTruncated": False}}}}))
""")

    result = await KiroBackend().run(wiki, "Please ADD it.", AgentMode.WRITE, timeout=30)

    assert result.text == "filed it"
    calls = [json.loads(line) for line in log.read_text().splitlines()]
    chat = calls[0]
    assert chat["args"][:4] == ["chat", "--no-interactive", "--agent", AGENT_NAME[AgentMode.WRITE]]
    assert chat["stdin"] == "Please ADD it."
    assert all("Please ADD it." not in a for a in chat["args"])
    assert chat["cwd"] == str(wiki.resolve())
    assert calls[1]["args"] == ["chat", "--delete-session", "sess-abcd-1234"]


async def test_run_error_about_login_is_an_auth_error(tmp_path, monkeypatch):
    _fake_cli(tmp_path, monkeypatch, """
print(json.dumps({"type": "runError", "data": {"message": "Not logged in. Please log in."}}))
""")
    with pytest.raises(AgentAuthError):
        await KiroBackend().run(tmp_path, "hi", AgentMode.READ, timeout=30)


async def test_other_run_errors_are_retryable(tmp_path, monkeypatch):
    _fake_cli(tmp_path, monkeypatch, """
print(json.dumps({"type": "runError", "data": {"message": "Too many requests"}}))
""")
    with pytest.raises(AgentRunError):
        await KiroBackend().run(tmp_path, "hi", AgentMode.READ, timeout=30)


async def test_empty_reply_is_a_run_error(tmp_path, monkeypatch):
    _fake_cli(tmp_path, monkeypatch, """
print(json.dumps({"type": "runFinished", "data": {"status": "success", "finalText": "  "}}))
""")
    with pytest.raises(AgentRunError):
        await KiroBackend().run(tmp_path, "hi", AgentMode.READ, timeout=30)


async def test_timeout_kills_the_run(tmp_path, monkeypatch):
    _fake_cli(tmp_path, monkeypatch, "import time\ntime.sleep(30)\n")
    with pytest.raises(AgentRunError, match="timed out"):
        await KiroBackend().run(tmp_path, "hi", AgentMode.READ, timeout=1)


async def test_missing_cli_is_an_auth_error(tmp_path, monkeypatch):
    monkeypatch.setenv("KIRO_CLI_PATH", str(tmp_path / "does-not-exist"))
    with pytest.raises(AgentAuthError):
        await KiroBackend().run(tmp_path, "hi", AgentMode.READ, timeout=30)


async def test_status_signed_in(tmp_path, monkeypatch):
    _fake_cli(tmp_path, monkeypatch, 'print(\'{"accountType": "IamIdentityCenter"}\')\n')
    status = await KiroBackend().status()

    assert status.installed and status.signed_in and status.ready


async def test_status_not_signed_in_offers_the_login_command(tmp_path, monkeypatch):
    _fake_cli(tmp_path, monkeypatch, "sys.exit(1)\n")
    status = await KiroBackend().status()

    assert status.installed and not status.signed_in
    assert status.sign_in_hint == "kiro-cli login"
    assert status.sign_in_command == [str(tmp_path / "fake-kiro-cli"), "login"]  # full path, for a GUI app
    assert status.install_url == "https://kiro.dev/cli"


def test_windows_cli_candidates_cover_the_installer_folders():
    environ = {
        "ProgramFiles": r"C:\Program Files",
        "ProgramW6432": r"C:\Program Files",  # same folder: listed once
        "LOCALAPPDATA": r"C:\Users\dana\AppData\Local",
    }
    found = [str(p).replace("\\", "/") for p in windows_cli_candidates(environ)]
    assert found == [
        "C:/Program Files/Kiro-Cli/kiro-cli.exe",
        "C:/Program Files/Kiro-Cli/bin/kiro-cli.exe",
        "C:/Users/dana/AppData/Local/Programs/Kiro-Cli/kiro-cli.exe",
        "C:/Users/dana/AppData/Local/Programs/Kiro-Cli/bin/kiro-cli.exe",
    ]
    assert windows_cli_candidates({}) == []


@pytest.mark.skipif(sys.platform == "win32", reason="checks the non-Windows default")
def test_windows_cli_candidates_are_skipped_elsewhere():
    assert windows_cli_candidates() == []


async def test_status_not_installed(tmp_path, monkeypatch):
    monkeypatch.delenv("KIRO_CLI_PATH", raising=False)
    monkeypatch.setattr("services.agent_backends.kiro.resolve_cli_path", lambda: None)
    status = await KiroBackend().status()

    assert not status.installed and not status.ready
