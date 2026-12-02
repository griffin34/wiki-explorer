from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

import main
from agents.ask import AskAgent, cited_pages
from agents.bulk_edit import BulkEditAgent, conversation_label, edit_prompt, parse_deletions
from agents.create_wiki import (
    CreateWikiAgent,
    fill_initial_prompt,
    parse_proposal,
    slugify,
)
from models.schemas import EditTurn, WikiConfig
from services.agent_backends import AgentMode, AgentRunError
from services.changelog_service import ChangelogService
from tests.fakes import FakeBackend

REPO = Path(__file__).resolve().parents[2]
TEMPLATE = REPO / "wiki-template"
RULES = (TEMPLATE / ".prompts" / "llm-rules.md").read_text()


@pytest.fixture
def wiki(tmp_path) -> Path:
    root = tmp_path / "team-wiki"
    for d in ("raw/inbox", "raw/emails", "wiki/people", "wiki/summaries"):
        (root / d).mkdir(parents=True)
    (root / "raw" / "emails" / "2026-10-20-kickoff.eml").write_text("From: a\n\nbody")
    (root / "wiki.md").write_text("# Operating manual")
    (root / "wiki" / "index.md").write_text("# Index\n- [[people/marcus-lee]]\n")
    (root / "wiki" / "people" / "marcus-lee.md").write_text('---\ntitle: "Marcus Lee"\n---\nLeads Inventory Sync.\n')
    (root / "wiki" / "people" / "aisha-khan.md").write_text("---\ntitle: Aisha Khan\n---\nOwns validation.\n")
    return root


# ---------------------------------------------------------------------------
# ASK
# ---------------------------------------------------------------------------

async def test_ask_sends_the_question_read_only_and_returns_cited_pages(wiki):
    backend = FakeBackend(["Marcus leads it ([[people/marcus-lee]]); see also [[people/nobody]] and [[people/marcus-lee|Marcus]]."])

    result = await AskAgent(backend, lambda: RULES, 60).ask(wiki, "Who leads Inventory Sync?")

    [(mode, prompt, cwd)] = backend.calls
    assert mode is AgentMode.READ and cwd == wiki
    assert prompt.endswith("Who leads Inventory Sync?")
    assert "ASK operation in wiki.md" in prompt
    assert result.pages == [{"page": "people/marcus-lee", "title": "Marcus Lee"}]  # missing page dropped, no duplicate
    assert backend.prepared == [(wiki, RULES)]


def test_cited_pages_accepts_wiki_prefix_and_md_suffix(wiki):
    pages = cited_pages(wiki / "wiki", "[[wiki/people/aisha-khan.md]]")

    assert pages == [{"page": "people/aisha-khan", "title": "Aisha Khan"}]


async def test_ask_rejects_an_empty_question(wiki):
    with pytest.raises(ValueError):
        await AskAgent(FakeBackend(), lambda: RULES, 60).ask(wiki, "   ")


# ---------------------------------------------------------------------------
# Create a wiki
# ---------------------------------------------------------------------------

def test_initial_prompt_placeholders_are_filled_from_the_template():
    template = (TEMPLATE / ".prompts" / "initial-prompt.md").read_text()

    filled = fill_initial_prompt(template, "Platform Team", ["people", "projects"], ["emails", "pdfs"])

    assert "**Wiki Name:** Platform Team" in filled
    assert "**3-5 topics I care about:** people, projects" in filled
    assert "**What I'd drop into it:** emails, pdfs" in filled
    assert "[What are we naming this wiki]" not in filled
    assert "Don't build anything yet" in filled  # the rest of the template is kept


def test_parse_proposal_normalizes_names_and_drops_inbox():
    reply = (
        "SUMMARY: Tracks the team. Built from emails.\n"
        "FOLDER: emails | Email threads\n"
        "FOLDER: `Meeting Notes/` | Notes from meetings\n"
        "FOLDER: inbox | should be dropped\n"
        "FOLDER: emails | duplicate\n"
    )

    proposal = parse_proposal(reply)

    assert proposal.summary == "Tracks the team. Built from emails."
    assert proposal.folders == [("emails", "Email threads"), ("meeting-notes", "Notes from meetings")]


async def test_propose_runs_in_a_scratch_folder_that_is_removed(tmp_path):
    backend = FakeBackend(["SUMMARY: s.\nFOLDER: emails | Emails"])
    agent = CreateWikiAgent(backend, TEMPLATE, 60, scratch_parent=tmp_path)

    proposal = await agent.propose("Team", ["people"], ["emails"])

    assert proposal.folders == [("emails", "Emails")]
    (mode, prompt, cwd) = backend.calls[0]
    assert mode is AgentMode.READ and not cwd.exists()
    assert "**Wiki Name:** Team" in prompt and "FOLDER: <folder name>" in prompt
    assert list(tmp_path.iterdir()) == []


async def test_propose_retries_once_then_fails(tmp_path):
    backend = FakeBackend(["Here are some ideas.", "Still no folders."])

    with pytest.raises(RuntimeError, match="did not propose"):
        await CreateWikiAgent(backend, TEMPLATE, 60, scratch_parent=tmp_path).propose("Team", ["a"], ["b"])
    assert len(backend.calls) == 2


def _agent_writes_wiki(cwd: Path) -> None:
    (cwd / "wiki.md").write_text("# Team wiki operating manual")
    (cwd / "wiki" / "index.md").write_text("# Index")
    (cwd / "wiki" / "log.md").write_text("## [2026-10-30] create | Wiki created")


async def test_build_creates_folders_runs_second_prompt_and_installs_rules(tmp_path):
    backend = FakeBackend(on_write=_agent_writes_wiki)
    agent = CreateWikiAgent(backend, TEMPLATE, 60)

    root, files = await agent.build(tmp_path, "Platform Team", ["people"], ["emails"], "A summary.",
                                    [("emails", "Email threads"), ("pdfs", "PDF reports")], RULES)

    assert root == tmp_path / "platform-team"
    assert sorted(p.name for p in (root / "raw").iterdir()) == ["emails", "inbox", "pdfs"]
    (mode, prompt, cwd) = backend.calls[0]
    assert mode is AgentMode.CREATE and cwd == root
    second = (TEMPLATE / ".prompts" / "second-prompt.md").read_text().strip()
    assert second in prompt
    assert "- emails: Email threads" in prompt and "A summary." in prompt
    for rel in ("CLAUDE.md", ".github/copilot-instructions.md"):
        assert (root / rel).read_text() == RULES  # copied unchanged
    assert (root / ".cursor/rules/wiki-assistant.mdc").read_text().endswith(RULES)
    assert "Operating rules for the Platform Team second-brain" in (root / ".cursor/rules/wiki-assistant.mdc").read_text()
    assert (root / ".kiro/steering/wiki.md").read_text() == "---\ninclusion: always\n---\n\n" + RULES
    assert {"wiki.md", "wiki/index.md", "wiki/log.md", "CLAUDE.md", "raw/inbox/"} <= set(files)


async def test_build_removes_its_folder_if_the_agent_fails(tmp_path):
    backend = FakeBackend(write_error=AgentRunError("timed out"))

    with pytest.raises(AgentRunError):
        await CreateWikiAgent(backend, TEMPLATE, 60).build(tmp_path, "Team", ["a"], ["b"], "", [("emails", "x")], RULES)
    assert not (tmp_path / "team").exists()


async def test_build_fails_if_the_agent_skipped_wiki_md(tmp_path):
    backend = FakeBackend()  # writes nothing

    with pytest.raises(RuntimeError, match="didn't create wiki.md"):
        await CreateWikiAgent(backend, TEMPLATE, 60).build(tmp_path, "Team", ["a"], ["b"], "", [("emails", "x")], RULES)
    assert not (tmp_path / "team").exists()


async def test_build_refuses_a_folder_that_already_has_files(tmp_path):
    (tmp_path / "team").mkdir()
    (tmp_path / "team" / "keep.txt").write_text("mine")
    backend = FakeBackend(on_write=_agent_writes_wiki)

    with pytest.raises(FileExistsError):
        await CreateWikiAgent(backend, TEMPLATE, 60).build(tmp_path, "Team", ["a"], ["b"], "", [("emails", "x")], RULES)
    assert (tmp_path / "team" / "keep.txt").read_text() == "mine"
    assert backend.calls == []


def test_slugify():
    assert slugify("Enterprise Systems Product Team") == "enterprise-systems-product-team"
    assert slugify("  R&D / Notes! ") == "r-d-notes"


# ---------------------------------------------------------------------------
# Bulk edit
# ---------------------------------------------------------------------------

def _rename_marcus(cwd: Path) -> None:
    page = cwd / "wiki" / "people" / "marcus-lee.md"
    page.write_text(page.read_text().replace("Leads Inventory Sync.", "Leads Inventory Sync and Billing."))
    (cwd / "wiki" / "people" / "new-person.md").write_text("---\ntitle: New\n---\nNew.\n")
    # Raw files are hard links in the scratch copy; the agent can't write them,
    # so the test only checks they're present and readable.
    assert (cwd / "raw" / "emails" / "2026-10-20-kickoff.eml").read_text() == "From: a\n\nbody"


async def test_preview_runs_on_a_copy_and_leaves_the_wiki_untouched(wiki, tmp_path):
    before = {p: p.read_text() for p in wiki.rglob("*") if p.is_file()}
    backend = FakeBackend(on_write=_rename_marcus)
    agent = BulkEditAgent(backend, ChangelogService(), lambda: RULES, 60, scratch_parent=tmp_path / "scratch-parent")
    (tmp_path / "scratch-parent").mkdir()

    preview = await agent.preview("w1", wiki, "Add Billing to Marcus's projects")

    assert {p: p.read_text() for p in wiki.rglob("*") if p.is_file()} == before
    assert list((tmp_path / "scratch-parent").iterdir()) == []  # scratch copy removed
    (mode, prompt, cwd) = backend.calls[0]
    assert mode is AgentMode.WRITE and cwd != wiki
    assert prompt.endswith("Add Billing to Marcus's projects")
    assert preview.affected_pages == ["people/marcus-lee.md", "people/new-person.md"]
    assert preview.message == "Done."  # the agent's reply is passed on
    marcus = next(c for c in preview.changes if c.page == "people/marcus-lee.md")
    assert marcus.original_content.endswith("Leads Inventory Sync.\n")
    assert marcus.edited_content.endswith("Leads Inventory Sync and Billing.\n")
    assert "+Leads Inventory Sync and Billing." in preview.preview_diff


async def test_apply_writes_selected_pages_and_records_history(wiki, tmp_path):
    agent = BulkEditAgent(FakeBackend(on_write=_rename_marcus), ChangelogService(), lambda: RULES, 60, scratch_parent=tmp_path)
    preview = await agent.preview("w1", wiki, "Add Billing")

    result = await agent.apply("w1", preview.edit_id, ["people/marcus-lee.md"])

    assert result.applied_pages == ["people/marcus-lee.md"] and result.skipped_pages == []
    assert "and Billing" in (wiki / "wiki" / "people" / "marcus-lee.md").read_text()
    assert not (wiki / "wiki" / "people" / "new-person.md").exists()  # not selected
    day_file = next((wiki / "wiki" / ".changelog").glob("????-??-??.json"))
    [entry] = json.loads(day_file.read_text())
    assert entry["type"] == "ai_bulk" and entry["instruction"] == "Add Billing"
    assert entry["affected_pages"] == ["people/marcus-lee.md"]


async def test_apply_skips_pages_changed_since_the_preview(wiki, tmp_path):
    agent = BulkEditAgent(FakeBackend(on_write=_rename_marcus), ChangelogService(), lambda: RULES, 60, scratch_parent=tmp_path)
    preview = await agent.preview("w1", wiki, "Add Billing")
    page = wiki / "wiki" / "people" / "marcus-lee.md"
    page.write_text(page.read_text() + "Edited by hand.\n")

    result = await agent.apply("w1", preview.edit_id, None)

    assert result.skipped_pages == ["people/marcus-lee.md"]
    assert result.applied_pages == ["people/new-person.md"]
    assert page.read_text().endswith("Edited by hand.\n")


async def test_apply_unknown_preview(wiki, tmp_path):
    agent = BulkEditAgent(FakeBackend(), ChangelogService(), lambda: RULES, 60, scratch_parent=tmp_path)

    with pytest.raises(KeyError):
        await agent.apply("w1", "edit_nope", None)


def test_edit_prompt_tells_the_agent_how_to_delete_and_carries_the_conversation():
    first = edit_prompt("identify duplicates", "2026-11-02")
    assert "DELETE wiki/<path>.md" in first and first.endswith("identify duplicates")
    assert "conversation" not in first

    reply = edit_prompt(
        "Make the changes you suggested.", "2026-11-02",
        [EditTurn(instruction="identify duplicates", reply="1. people/marcus.md duplicates people/marcus-lee.md")],
    )
    assert reply.index("identify duplicates") < reply.index("people/marcus.md duplicates") < reply.index("[User, now]")
    assert "nothing from them was saved" in reply  # its earlier "I changed X" replies weren't applied
    assert reply.endswith("[User, now]\nMake the changes you suggested.")
    assert conversation_label("Make the changes you suggested.", [EditTurn(instruction="identify duplicates")]) == (
        "identify duplicates → Make the changes you suggested."
    )


def test_parse_deletions_accepts_only_existing_pages():
    base = {"people/marcus.md": "x", "people/marcus-lee.md": "y", "index.md": "i", "log.md": "l"}
    reply = "\n".join([
        "Merged Marcus into people/marcus-lee.md.",
        "",
        "DELETE wiki/people/marcus.md",
        "- `DELETE wiki/people/marcus.md`",  # repeated, as a list item in backticks
        "DELETE wiki/log.md",
        "DELETE raw/emails/a.eml",
        "DELETE wiki/../wiki.md",
        "DELETE wiki/people/nobody.md",
        "Delete wiki/people/aisha.md is not a command",
    ])

    pages, message = parse_deletions(reply, base)

    assert pages == ["people/marcus.md"]
    assert message.startswith("Merged Marcus into people/marcus-lee.md.")
    assert "Delete wiki/people/aisha.md is not a command" in message
    assert "DELETE wiki/people/marcus.md" not in message
    assert "- wiki/log.md: the wiki needs it" in message
    assert "- raw/emails/a.eml: it isn't under wiki/" in message
    assert "- wiki/../wiki.md: it isn't a wiki page" in message
    assert "- wiki/people/nobody.md: there is no such page" in message


def test_parse_deletions_leaves_a_plain_reply_alone():
    assert parse_deletions("No duplicates found.", {"a.md": ""}) == ([], "No duplicates found.")


def _merge_marcus(cwd: Path) -> None:
    """The agent merges people/marcus.md into marcus-lee.md and rewrites the old page first."""
    people = cwd / "wiki" / "people"
    (people / "marcus-lee.md").write_text('---\ntitle: "Marcus Lee"\n---\nLeads Inventory Sync. Likes chess.\n')
    (people / "marcus.md").write_text("Merged into [[people/marcus-lee]].\n")


@pytest.fixture
def wiki_with_duplicate(wiki) -> Path:
    (wiki / "wiki" / "people" / "marcus.md").write_text("---\ntitle: Marcus\n---\nLikes chess.\n")
    return wiki


async def test_preview_lists_the_pages_the_agent_asks_to_delete(wiki_with_duplicate, tmp_path):
    backend = FakeBackend(on_write=_merge_marcus, write_reply="Merged the two Marcus pages.\nDELETE wiki/people/marcus.md")
    agent = BulkEditAgent(backend, ChangelogService(), lambda: RULES, 60, scratch_parent=tmp_path)

    preview = await agent.preview("w1", wiki_with_duplicate, "merge duplicates")

    assert [c.page for c in preview.changes] == ["people/marcus-lee.md"]  # the rewrite of the deleted page is dropped
    assert [(d.page, d.content) for d in preview.deletions] == [("people/marcus.md", "---\ntitle: Marcus\n---\nLikes chess.\n")]
    assert preview.affected_pages == ["people/marcus-lee.md", "people/marcus.md"]
    assert preview.message == "Merged the two Marcus pages."
    assert "-Likes chess." in preview.preview_diff
    assert (wiki_with_duplicate / "wiki" / "people" / "marcus.md").exists()  # nothing deleted yet


async def test_apply_deletes_selected_pages_and_keeps_their_text_in_history(wiki_with_duplicate, tmp_path):
    backend = FakeBackend(on_write=_merge_marcus, write_reply="Done.\nDELETE wiki/people/marcus.md")
    agent = BulkEditAgent(backend, ChangelogService(), lambda: RULES, 60, scratch_parent=tmp_path)
    preview = await agent.preview("w1", wiki_with_duplicate, "merge duplicates")

    result = await agent.apply("w1", preview.edit_id, None)

    assert result.applied_pages == ["people/marcus-lee.md", "people/marcus.md"]
    assert result.deleted_pages == ["people/marcus.md"]
    assert not (wiki_with_duplicate / "wiki" / "people" / "marcus.md").exists()
    assert "Likes chess." in (wiki_with_duplicate / "wiki" / "people" / "marcus-lee.md").read_text()
    day_file = next((wiki_with_duplicate / "wiki" / ".changelog").glob("????-??-??.json"))
    [entry] = json.loads(day_file.read_text())
    deleted = next(c for c in entry["changes"] if c["page"] == "people/marcus.md")
    assert deleted["action"] == "delete" and deleted["after_content"] is None
    assert deleted["before_content"] == "---\ntitle: Marcus\n---\nLikes chess.\n"


async def test_apply_leaves_unselected_or_changed_deletions_alone(wiki_with_duplicate, tmp_path):
    backend = FakeBackend(on_write=_merge_marcus, write_reply="DELETE wiki/people/marcus.md")
    agent = BulkEditAgent(backend, ChangelogService(), lambda: RULES, 60, scratch_parent=tmp_path)
    page = wiki_with_duplicate / "wiki" / "people" / "marcus.md"

    preview = await agent.preview("w1", wiki_with_duplicate, "merge duplicates")
    result = await agent.apply("w1", preview.edit_id, ["people/marcus-lee.md"])
    assert result.deleted_pages == [] and page.exists()

    preview = await agent.preview("w1", wiki_with_duplicate, "merge duplicates")
    page.write_text(page.read_text() + "Edited by hand.\n")
    result = await agent.apply("w1", preview.edit_id, ["people/marcus.md"])
    assert result.skipped_pages == ["people/marcus.md"] and page.read_text().endswith("Edited by hand.\n")


async def test_a_reply_sends_the_conversation_and_labels_the_history(wiki, tmp_path):
    backend = FakeBackend(on_write=_rename_marcus)
    agent = BulkEditAgent(backend, ChangelogService(), lambda: RULES, 60, scratch_parent=tmp_path)
    turns = [EditTurn(instruction="find pages missing Billing", reply="Marcus's page doesn't mention Billing.")]

    preview = await agent.preview("w1", wiki, "Make the changes you suggested.", turns)
    await agent.apply("w1", preview.edit_id, ["people/marcus-lee.md"])

    (_, prompt, _) = backend.calls[0]
    assert "Marcus's page doesn't mention Billing." in prompt
    assert preview.instruction == "find pages missing Billing → Make the changes you suggested."
    [entry] = json.loads(next((wiki / "wiki" / ".changelog").glob("????-??-??.json")).read_text())
    assert entry["instruction"] == preview.instruction


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

@pytest.fixture
def client(wiki, monkeypatch):
    monkeypatch.setitem(main.ingestion_agent._wiki_configs, "w1", WikiConfig(id="w1", name="Team", path=str(wiki)))
    return TestClient(main.app, base_url="http://localhost", raise_server_exceptions=False)


def test_ask_route(client):
    backend = FakeBackend(["See [[people/aisha-khan]]."])
    with patch.object(main.ask_agent, "_backend", backend):
        body = client.post("/ask", json={"wiki_id": "w1", "question": "Who owns validation?"}).json()

    assert body["pages"] == [{"page": "people/aisha-khan", "title": "Aisha Khan"}]
    assert body["answer"] == "See [[people/aisha-khan]]."


def test_unknown_wiki_is_404(client):
    assert client.post("/ask", json={"wiki_id": "nope", "question": "q"}).status_code == 404


def test_ingest_route_refuses_files_add_cannot_process(client, tmp_path):
    image = tmp_path / "photo.png"
    image.write_bytes(b"\x89PNG")
    with patch.object(main.ingestion_agent, "_open_wiki", "w1"), \
            patch.object(main.ingestion_agent, "enqueue_file") as enqueue:
        response = client.post("/ingest", json={"wiki_id": "w1", "file_path": str(image)})
    assert response.status_code == 400
    enqueue.assert_not_called()


def test_agent_failures_map_to_http_errors(client):
    from services.agent_backends import AgentAuthError

    for error, status in ((AgentAuthError("not signed in"), 401), (AgentRunError("timed out"), 503)):
        backend = FakeBackend()

        async def boom(*a, **k):
            raise error

        backend.run = boom
        with patch.object(main.ask_agent, "_backend", backend):
            response = client.post("/ask", json={"wiki_id": "w1", "question": "q"})
        assert response.status_code == status
        assert str(error) in response.json()["detail"]


def test_setup_route_creates_registers_and_watches(client, tmp_path, monkeypatch):
    vaults = tmp_path / "vaults.json"
    vaults.write_text('{"vaults": []}')
    monkeypatch.setattr(main.settings, "vaults_file", vaults)
    register = []

    async def fake_register(config):
        register.append(config)

    monkeypatch.setattr(main.ingestion_agent, "register_wiki", fake_register)
    with patch.object(main.create_agent, "_backend", FakeBackend(on_write=_agent_writes_wiki)):
        response = client.post("/wiki/setup", json={
            "wiki_name": "New Wiki", "wiki_path": str(tmp_path), "topics": ["a"], "source_types": ["b"],
            "folders": [{"name": "emails", "description": "Email"}], "summary": "S.",
        })

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["wiki_path"] == str(tmp_path / "new-wiki")
    [entry] = json.loads(vaults.read_text())["vaults"]
    assert entry["id"] == body["wiki_id"] and entry["name"] == "New Wiki"
    assert register[0].path == str(tmp_path / "new-wiki")


def test_setup_route_conflict(client, tmp_path):
    (tmp_path / "taken").mkdir()
    (tmp_path / "taken" / "x").write_text("x")
    response = client.post("/wiki/setup", json={
        "wiki_name": "Taken", "wiki_path": str(tmp_path), "topics": ["a"], "source_types": ["b"],
        "folders": [{"name": "emails", "description": "Email"}],
    })

    assert response.status_code == 409


def test_apply_route_unknown_preview_is_404(client):
    response = client.post("/edit/apply", json={"wiki_id": "w1", "edit_id": "edit_nope"})

    assert response.status_code == 404
    assert "Preview the edit again" in response.json()["detail"]


def test_preview_route_passes_the_conversation_and_returns_deletions(client, wiki, tmp_path):
    (wiki / "wiki" / "people" / "marcus.md").write_text("Duplicate.\n")
    backend = FakeBackend(write_reply="DELETE wiki/people/marcus.md")
    with patch.object(main.bulk_edit_agent, "_backend", backend), \
            patch.object(main.bulk_edit_agent, "_scratch_parent", tmp_path):
        body = client.post("/edit/preview", json={
            "wiki_id": "w1", "instruction": "Make the changes you suggested.",
            "history": [{"instruction": "identify duplicates", "reply": "marcus.md duplicates marcus-lee.md"}],
        }).json()

    assert body["instruction"] == "identify duplicates → Make the changes you suggested."
    assert body["deletions"] == [{"page": "people/marcus.md", "content": "Duplicate.\n"}]
    assert "marcus.md duplicates marcus-lee.md" in backend.calls[0][1]
