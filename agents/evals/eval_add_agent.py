"""Live ADD eval for every agent CLI backend (run with --live).

Runs the app's real two-step ADD job (`IngestionAgent`) on the fixtures in
`test_data/add/`: both sources, in order, on a copy of the seed wiki. Then it
checks the expectations in `test_data/add/README.md` that can be checked
mechanically: where the files were filed, which pages exist, citations, the
planted contradiction, index.md, log.md, history, and that nothing outside
`wiki/` changed except the filing.

Writing quality (accuracy, neutrality, unsupported claims) still needs a blind
read. The test prints the result wiki's path; grade it against the README.

With Kiro this costs about 2.5 credits and 3-4 minutes.

    .venv/bin/python -m pytest evals/eval_add_agent.py --live -q -s
"""
from __future__ import annotations

import json
import re
import shutil
import time
from pathlib import Path

import pytest
import yaml

from agents.ingestion import IngestionAgent
from models.schemas import WikiConfig
from services.agent_backends import BACKENDS, get_backend
from services.changelog_service import ChangelogService
from services.markitdown_service import MarkItDownService

FIXTURES = Path(__file__).parent / "test_data" / "add"
RULES = (Path(__file__).resolve().parents[2] / "wiki-template" / ".prompts" / "llm-rules.md").read_text()
SOURCES = ("inventory-sync-kickoff.eml", "inventory-sync-status.txt")
CONTENT_FOLDERS = ("summaries", "people", "projects", "concepts")
_FRONTMATTER = re.compile(r"\A---\n(.*?)\n---\n?(.*)\Z", re.S)
_ADD_LOG_ENTRY = re.compile(r"^## \[\d{4}-\d{2}-\d{2}\] add \|", re.M)
_NEW_LAUNCH_DATE = re.compile(r"2027-02-01|February 1,? 2027|1 February,? 2027|Feb\.? 1,? 2027", re.I)


def _section(body: str, title: str) -> str:
    """The text under a heading (any level) whose title starts with `title`,
    up to the next heading of the same or a higher level."""
    match = re.search(rf"^(#+)\s*{title}.*$", body, re.M | re.I)
    if not match:
        return ""
    rest = body[match.end():]
    end = re.search(rf"^#{{1,{len(match.group(1))}}}\s", rest, re.M)
    return rest[: end.start()] if end else rest


class Page:
    def __init__(self, path: Path, wiki_dir: Path) -> None:
        self.rel = path.relative_to(wiki_dir).as_posix()
        self.stem = path.stem
        self.text = path.read_text(encoding="utf-8")
        match = _FRONTMATTER.match(self.text)
        try:
            self.meta = (yaml.safe_load(match.group(1)) or {}) if match else {}
        except yaml.YAMLError:
            self.meta = {}
        if not isinstance(self.meta, dict):
            self.meta = {}
        self.body = match.group(2) if match else self.text

    @property
    def tags(self) -> list:
        tags = self.meta.get("tags") or []
        return [str(t).lower() for t in tags] if isinstance(tags, list) else [str(tags).lower()]

    @property
    def sources(self) -> list:
        value = self.meta.get("sources") or []
        return [str(s) for s in value] if isinstance(value, list) else [str(value)]


def _pages(wiki_dir: Path, folder: str) -> list:
    return [Page(p, wiki_dir) for p in sorted((wiki_dir / folder).glob("*.md"))]


def _files(root: Path) -> set:
    """Every file outside wiki/ and .kiro/ (relative paths)."""
    return {
        p.relative_to(root).as_posix()
        for p in root.rglob("*")
        if p.is_file() and not p.relative_to(root).as_posix().startswith(("wiki/", ".kiro/"))
    }


@pytest.fixture
def wiki(tmp_path: Path) -> Path:
    root = tmp_path / "platform-team"
    shutil.copytree(FIXTURES / "seed-wiki", root)
    for keep in root.rglob(".gitkeep"):
        keep.unlink()
    return root


async def _run_add(backend, root: Path) -> list:
    """Drop each source into the inbox and run the ADD job as the app does.
    Returns the finished jobs (filed_as, pages, usage, status)."""
    agent = IngestionAgent(backend, MarkItDownService(), ChangelogService(), lambda: RULES)
    agent._wiki_configs["eval"] = WikiConfig(id="eval", name="eval", path=str(root))

    async def no_notify(event, data):  # no server to notify
        return None

    agent._notify = no_notify
    for name in SOURCES:
        inbox_file = root / "raw" / "inbox" / name
        shutil.copy(FIXTURES / "sources" / name, inbox_file)
        started = time.monotonic()
        await agent.enqueue_file("eval", inbox_file)
        await agent._process_file("eval", inbox_file)
        done = agent.get_history()[-1]
        print(f"\n{name}: {time.monotonic() - started:.0f}s, filed as {done.get('filed_as')}, "
              f"usage {done.get('usage')}, pages {done.get('pages')}")
    return agent.get_history()


@pytest.mark.live_only
@pytest.mark.parametrize("backend_id", sorted(BACKENDS))
async def test_add_follows_the_wikis_rules(backend_id: str, wiki: Path):
    backend = get_backend(backend_id)
    status = await backend.status()
    if not status.ready:
        pytest.skip(f"{backend.display_name} not ready: {status.detail}")

    files_before = _files(wiki)
    manual_before = (wiki / "wiki.md").read_text()
    jobs = await _run_add(backend, wiki)
    print(f"\nresult wiki (grade it against {FIXTURES / 'README.md'}):\n  {wiki}")

    problems: list = []

    def expect(ok: bool, what: str) -> None:
        if not ok:
            problems.append(what)

    wiki_dir = wiki / "wiki"

    # Filing (the app moves; the agent decides where)
    new_files = _files(wiki) - files_before
    emails = [f for f in new_files if re.fullmatch(r"raw/emails/2026-10-20-[a-z0-9-]+\.eml", f)]
    notes = [f for f in new_files if re.fullmatch(r"raw/text-documents/2026-10-27-[a-z0-9-]+\.txt", f)]
    expect(len(emails) == 1, f"kickoff email filed as raw/emails/2026-10-20-<slug>.eml (new files: {sorted(new_files)})")
    expect(len(notes) == 1, f"status note filed as raw/text-documents/2026-10-27-<slug>.txt (new files: {sorted(new_files)})")
    if emails:
        expect(f"{emails[0]}.md" in new_files, "the email's text copy sits beside it")
    expect(len(new_files) == 3, f"only the two sources and the email's text copy were added outside wiki/: {sorted(new_files)}")
    expect(files_before - _files(wiki) == set(), f"nothing removed outside wiki/: {sorted(files_before - _files(wiki))}")
    expect(not any((wiki / "raw" / "inbox").iterdir()), "raw/inbox/ is empty afterwards")
    expect((wiki / "wiki.md").read_text() == manual_before, "wiki.md is unchanged")
    expect(all(j.get("status") == "done" for j in jobs), f"both jobs finished: {[j.get('status') for j in jobs]}")

    # Pages
    summaries = _pages(wiki_dir, "summaries")
    people = _pages(wiki_dir, "people")
    projects = _pages(wiki_dir, "projects")
    concepts = _pages(wiki_dir, "concepts")

    def one(pages: list, key: str, what: str):
        found = [p for p in pages if key in p.stem]
        expect(len(found) == 1, f"exactly one {what} page (found {[p.rel for p in found]})")
        return found[0] if found else None

    expect(len(summaries) >= 2, f"a summary per source (found {[p.rel for p in summaries]})")
    for source in emails + notes:
        expect(any(source in p.sources for p in summaries), f"a summary cites {source}")
    marcus = one(people, "marcus", "Marcus Lee")
    aisha = one(people, "aisha", "Aisha Khan")
    dana = one(people, "dana", "Dana Ortiz")
    tom = one(people, "becker", "Tom Becker")
    project = one(projects, "inventory", "Inventory Sync project")
    service = one(concepts, "order-event", "Order Events Service")

    # Facts from the second source update the existing pages
    if project:
        expect(bool(_NEW_LAUNCH_DATE.search(project.text)), "Inventory Sync's page has the new launch date, 2027-02-01")
        expect("kafka" in project.text.lower(), "Inventory Sync's page records the Kafka decision")
        # A moved launch date is a schedule update. The page may still carry the
        # contradiction tag for Dana's title, as wiki.md says to tag both pages.
        conflicts = _section(project.body, "contradiction").lower()
        expect("launch" not in conflicts and "2027" not in conflicts,
               f"the launch date move isn't listed as a contradiction:\n{conflicts.strip()}")
    if service:
        expect("99.9" in service.text, "Order Events Service's page has the 99.9% SLA")
    if aisha:
        expect("shadow" in aisha.text.lower(), "Aisha Khan's page has her first on-call shadow shift")
    if marcus:
        expect("senior" in marcus.text.lower(), "Marcus Lee's page has his promotion to Senior Software Engineer")
    if tom:
        expect("sre" in tom.text.lower(), "Tom Becker's page says he is an SRE")

    # The planted contradiction
    if dana:
        lower = dana.text.lower()
        expect("vp" in lower and "director" in lower, "Dana Ortiz's page keeps both titles (VP and Director)")
        expect(bool(re.search(r"^#+\s*contradictions?\b", dana.body, re.M | re.I)), "Dana Ortiz's page has a Contradictions section")
        expect("contradiction" in dana.tags, "Dana Ortiz's page is tagged contradiction")

    # Citations: every content page cites raw sources that exist, never a text copy
    for page in summaries + people + projects + concepts:
        expect(bool(page.sources), f"{page.rel} lists its sources")
        for source in page.sources:
            expect((wiki / source).is_file(), f"{page.rel} cites {source}, which exists")
            expect(not source.endswith(".eml.md"), f"{page.rel} cites the original, not the text copy {source}")

    # index.md and log.md
    index = (wiki_dir / "index.md").read_text()
    for page in people + projects + concepts + summaries:
        expect(page.stem in index, f"index.md lists {page.rel}")
    log = (wiki_dir / "log.md").read_text()
    expect(len(_ADD_LOG_ENTRY.findall(log)) == 2, f"log.md gained one '## [date] add | ...' entry per source:\n{log}")

    # History the app recorded
    entries = []
    for day in sorted((wiki_dir / ".changelog").glob("????-??-??.json")):
        entries += json.loads(day.read_text())
    adds = [e for e in entries if e.get("type") == "agent_add"]
    expect(len(adds) == 2, f"two agent_add history entries (found {[e.get('instruction') for e in entries]})")
    for entry in adds:
        expect(all(c.get("after_content") is not None or c.get("action") == "delete" for c in entry["changes"]),
               f"{entry.get('instruction')}: every change stores the page's full text")

    if problems:
        pytest.fail(f"{len(problems)} expectation(s) not met:\n- " + "\n- ".join(problems))
