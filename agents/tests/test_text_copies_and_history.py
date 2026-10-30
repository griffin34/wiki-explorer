from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from services.changelog_service import ChangelogService
from services.page_history import compute_hunks, record_changes, snapshot
from services.text_copies import is_text_copy, make_text_copy, needs_text_copy, text_copy_path

EML = """From: Priya Shah <priya@example.com>
To: Team <team@example.com>
Subject: Kickoff notes
Date: Tue, 20 Oct 2026 09:14:00 -0700
Content-Type: text/plain; charset="utf-8"

Marcus will lead the project.
"""


# ---------------------------------------------------------------------------
# Text copies
# ---------------------------------------------------------------------------

def test_copy_path_and_detection():
    assert text_copy_path(Path("raw/pdfs/q3.pdf")) == Path("raw/pdfs/q3.pdf.md")
    assert is_text_copy(Path("q3.pdf.md"))
    assert not is_text_copy(Path("notes.md"))
    assert not is_text_copy(Path("q3.pdf"))


@pytest.mark.parametrize("name", ["notes.md", "notes.txt", "data.csv", "page.html", "data.json"])
def test_readable_files_get_no_copy(tmp_path, name):
    f = tmp_path / name
    f.write_text("hello")
    converter = MagicMock()

    assert not needs_text_copy(f)
    assert make_text_copy(f, converter) is None
    converter.convert.assert_not_called()
    assert list(tmp_path.iterdir()) == [f]


def test_email_gets_a_text_copy_with_its_content(tmp_path):
    from services.markitdown_service import MarkItDownService

    f = tmp_path / "kickoff.eml"
    f.write_text(EML)

    copy = make_text_copy(f, MarkItDownService())

    assert copy == tmp_path / "kickoff.eml.md"
    text = copy.read_text()
    assert "Marcus will lead the project." in text
    assert "Kickoff notes" in text
    assert text.startswith("<!-- Text copy of kickoff.eml")
    assert f.read_text() == EML  # the source is untouched


def test_a_file_with_no_text_is_an_error(tmp_path):
    f = tmp_path / "blank.pdf"
    f.write_bytes(b"%PDF")
    converter = MagicMock()
    converter.convert.return_value = MagicMock(text="   ")

    with pytest.raises(RuntimeError, match="No text"):
        make_text_copy(f, converter)
    assert not (tmp_path / "blank.pdf.md").exists()


# ---------------------------------------------------------------------------
# Revision history
# ---------------------------------------------------------------------------

def test_snapshot_reads_pages_and_skips_hidden_folders(tmp_path):
    wiki = tmp_path / "wiki"
    (wiki / "people").mkdir(parents=True)
    (wiki / ".changelog").mkdir()
    (wiki / "index.md").write_text("index")
    (wiki / "people" / "a.md").write_text("A")
    (wiki / ".changelog" / "x.md").write_text("no")
    (wiki / "notes.txt").write_text("no")

    assert snapshot(wiki) == {"index.md": "index", "people/a.md": "A"}


def test_hunks_cover_only_the_changed_lines():
    before = "a\nb\nc\nd\n"
    after = "a\nB\nc\nd\ne\n"

    assert compute_hunks(before, after) == [
        {"line_start": 2, "line_end": 2, "before": "b", "after": "B"},
        {"line_start": 5, "line_end": 5, "before": "", "after": "e"},
    ]


def test_hunks_for_a_new_page():
    assert compute_hunks("", "x\ny") == [{"line_start": 1, "line_end": 1, "before": "", "after": "x\ny"}]


async def test_record_changes_writes_one_entry_in_the_servers_format(tmp_path):
    svc = ChangelogService()
    before = {"index.md": "old index", "people/a.md": "A"}
    after = {"index.md": "new index", "people/a.md": "A", "people/b.md": "B"}

    changes = await record_changes(svc, tmp_path, before, after,
                                   entry_type="agent_add", instruction="ADD raw/x.txt", user="kiro")

    assert [(c["page"], c["action"], c["revision"]) for c in changes] == [
        ("index.md", "update", 1), ("people/b.md", "create", 1),
    ]
    day_files = [f for f in (tmp_path / "wiki" / ".changelog").glob("????-??-??.json")]
    entries = json.loads(day_files[0].read_text())
    assert isinstance(entries, list) and len(entries) == 1  # the server reads a plain array
    entry = entries[0]
    assert entry["type"] == "agent_add" and entry["user"] == "kiro"
    assert entry["affected_pages"] == ["index.md", "people/b.md"]
    index_change = entry["changes"][0]
    assert index_change["before_content"] == "old index"
    assert index_change["after_content"] == "new index"
    assert index_change["hunks"] == [{"line_start": 1, "line_end": 1, "before": "old index", "after": "new index"}]


async def test_revisions_count_up_per_page(tmp_path):
    svc = ChangelogService()
    await record_changes(svc, tmp_path, {}, {"a.md": "1"}, entry_type="agent_add", instruction="", user="kiro")
    changes = await record_changes(svc, tmp_path, {"a.md": "1"}, {"a.md": "2"},
                                   entry_type="agent_add", instruction="", user="kiro")

    assert changes[0]["revision"] == 2


async def test_revision_continues_from_a_manual_edits_frontmatter(tmp_path):
    page = "---\ntitle: A\nrevision: 4\n---\nbody"
    changes = await record_changes(ChangelogService(), tmp_path, {"a.md": page}, {"a.md": page + " more"},
                                   entry_type="agent_add", instruction="", user="kiro")

    assert changes[0]["revision"] == 5


async def test_nothing_changed_records_nothing(tmp_path):
    changes = await record_changes(ChangelogService(), tmp_path, {"a.md": "1"}, {"a.md": "1"},
                                   entry_type="agent_add", instruction="", user="kiro")

    assert changes == []
    assert not (tmp_path / "wiki" / ".changelog").exists()
