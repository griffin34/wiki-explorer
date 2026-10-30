"""Create a wiki the way the /create-wiki skill does, with the agent doing the AI steps.

1. Propose: fill in the template's initial-prompt.md with the user's answers and
   ask the agent for raw/ folders and a summary.
2. Build: after the user approves the folders, the app creates the wiki folder,
   raw/inbox/ and the approved raw/ folders (the agent can't write under raw/),
   then runs the template's second-prompt.md through the CREATE agent, which
   writes wiki.md, wiki/index.md and wiki/log.md.
3. Rules: the app copies llm-rules.md, unchanged, into the four assistant rule
   files, as the skill's step 3 does.

The prompts come from the template files, never from text in this module, so
the app and the IDE skill stay the same.
"""
from __future__ import annotations

import re
import shutil
import tempfile
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Optional

from services.agent_backends import AgentBackend, AgentMode

_SUMMARY_RE = re.compile(r"^\s*SUMMARY:\s*(.+?)\s*$", re.M)
_FOLDER_RE = re.compile(r"^\s*FOLDER:\s*`?([A-Za-z0-9][A-Za-z0-9 _-]*?)/?`?\s*\|\s*(.+?)\s*$", re.M)
_SLUG_RE = re.compile(r"[^a-z0-9]+")

# Where each assistant expects its project rules (the skill's step 3, plus Kiro).
RULE_FILES = {
    "CLAUDE.md": "",
    ".github/copilot-instructions.md": "",
    ".cursor/rules/wiki-assistant.mdc": "---\ndescription: Operating rules for the {name} second-brain\nalwaysApply: true\n---\n\n",
    ".kiro/steering/wiki.md": "---\ninclusion: always\n---\n\n",
}


@dataclass
class Proposal:
    summary: str
    folders: list = field(default_factory=list)  # [(name, description)]
    usage: dict = field(default_factory=dict)


def slugify(name: str) -> str:
    return _SLUG_RE.sub("-", name.lower()).strip("-")


def fill_initial_prompt(template: str, name: str, topics: list, sources: list) -> str:
    """Put the user's answers into initial-prompt.md's three [placeholders]."""
    answers = {
        r"\*\*Wiki Name:\*\*": name,
        r"\*\*3-5 topics I care about:\*\*": ", ".join(topics),
        r"\*\*What I'd drop into it:\*\*": ", ".join(sources),
    }
    filled, missing = template, []
    for label, value in answers.items():
        filled, count = re.subn(rf"({label}\s*)\[[^\]]*\]", lambda m, v=value: m.group(1) + v, filled, count=1)
        if not count:
            missing.append(value)
    if missing:  # the template changed shape; still give the agent the answers
        filled += f"\n\nWiki name: {name}\nTopics: {', '.join(topics)}\nSources: {', '.join(sources)}\n"
    return filled


def propose_prompt(filled_initial: str) -> str:
    return (
        f"{filled_initial.strip()}\n\n"
        "Reply in exactly this format and nothing else:\n"
        "SUMMARY: <the 2-sentence summary>\n"
        "FOLDER: <folder name> | <one-line description>\n"
        "(one FOLDER line per proposed raw/ folder; don't list inbox, which is always included)"
    )


def parse_proposal(reply: str) -> Proposal:
    summary = _SUMMARY_RE.search(reply)
    folders, seen = [], set()
    for raw_name, description in _FOLDER_RE.findall(reply):
        name = slugify(raw_name)
        if name and name != "inbox" and name not in seen:
            seen.add(name)
            folders.append((name, description))
    return Proposal(summary=summary.group(1) if summary else "", folders=folders)


def build_prompt(filled_initial: str, proposal_summary: str, folders: list, second_prompt: str, slug: str, today: str) -> str:
    folder_lines = "\n".join(f"- {name}: {description}" for name, description in folders)
    return (
        f"Today's date is {today}.\n\n"
        f"Earlier I asked you this:\n\n<<<\n{filled_initial.strip()}\n>>>\n\n"
        f"You proposed these raw/ folders, and I approved them:\n{folder_lines}\n\n"
        f"Your summary: {proposal_summary}\n\n"
        f"The current folder, {slug}/, is the new wiki's root folder: build the wiki here, not in a "
        "subfolder. Wiki Explorer has already created raw/inbox/ and the raw/ folders above, and it "
        "installs the AI assistant rule files itself.\n\n"
        f"<<<\n{second_prompt.strip()}\n>>>"
    )


def install_rule_files(wiki_root: Path, rules_text: str, name: str) -> list:
    created = []
    for rel, header in RULE_FILES.items():
        path = wiki_root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(header.format(name=name) + rules_text, encoding="utf-8")
        created.append(rel)
    return created


class CreateWikiAgent:
    def __init__(self, backend: AgentBackend, template_dir: Path, timeout: float, scratch_parent: Optional[Path] = None) -> None:
        self._backend = backend
        self._template_dir = template_dir
        self._timeout = timeout
        self._scratch_parent = scratch_parent

    def _prompt_file(self, name: str) -> str:
        return (self._template_dir / ".prompts" / name).read_text(encoding="utf-8")

    async def propose(self, name: str, topics: list, sources: list) -> Proposal:
        filled = fill_initial_prompt(self._prompt_file("initial-prompt.md"), name, topics, sources)
        scratch = Path(tempfile.mkdtemp(prefix="wiki-explorer-new-", dir=self._scratch_parent))
        try:
            self._backend.prepare(scratch, "This folder is empty. You are helping the user plan a new personal wiki.")
            prompt = propose_prompt(filled)
            usage: dict = {}
            for _ in range(2):
                result = await self._backend.run(scratch, prompt, AgentMode.READ, timeout=self._timeout)
                for k, v in result.usage.items():
                    usage[k] = round(usage.get(k, 0) + v, 3)
                proposal = parse_proposal(result.text)
                if proposal.folders:
                    proposal.usage = usage
                    return proposal
                prompt = propose_prompt(filled) + "\n\nYour previous reply had no FOLDER lines. Reply again in the format above."
            raise RuntimeError("The AI agent did not propose any folders.")
        finally:
            shutil.rmtree(scratch, ignore_errors=True)

    async def build(self, parent: Path, name: str, topics: list, sources: list, summary: str,
                    folders: list, rules_text: str) -> tuple:
        """Create and build the wiki. Returns (wiki_root, files_created)."""
        slug = slugify(name)
        if not slug:
            raise ValueError("The wiki name needs at least one letter or digit.")
        if not parent.is_dir():
            raise ValueError(f"{parent} is not a folder.")
        root = parent / slug
        if root.exists() and any(root.iterdir()):
            raise FileExistsError(f"{root} already exists and isn't empty.")
        folder_names = [n for n in (slugify(f[0]) for f in folders) if n and n != "inbox"]

        created_root = not root.exists()
        try:
            for folder in ["inbox", *folder_names]:
                (root / "raw" / folder).mkdir(parents=True, exist_ok=True)
            (root / "wiki").mkdir(exist_ok=True)
            self._backend.prepare(root, rules_text)
            filled = fill_initial_prompt(self._prompt_file("initial-prompt.md"), name, topics, sources)
            prompt = build_prompt(filled, summary, [(n, d) for (n, d) in folders if slugify(n) in folder_names],
                                  self._prompt_file("second-prompt.md"), slug, date.today().isoformat())
            await self._backend.run(root, prompt, AgentMode.CREATE, timeout=self._timeout)
            missing = [f for f in ("wiki.md", "wiki/index.md", "wiki/log.md") if not (root / f).is_file()]
            if missing:
                raise RuntimeError(f"The AI agent didn't create {', '.join(missing)}.")
            files = ["raw/inbox/", *[f"raw/{n}/" for n in folder_names], "wiki.md"]
            files += sorted(str(p.relative_to(root)) for p in (root / "wiki").rglob("*") if p.is_file())
            files += install_rule_files(root, rules_text, name)
            return root, files
        except BaseException:
            if created_root:
                shutil.rmtree(root, ignore_errors=True)  # only ever the folder this call created
            raise
