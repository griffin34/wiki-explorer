"""ASK: answer a question from the wiki, as wiki.md's ASK operation describes.

The read-only agent gets the question exactly as the user typed it, in the
wiki folder with the wiki's own rules loaded, the same as asking an IDE
assistant. The pages it cites as [[wikilinks]] are returned so the UI can link
to them.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Callable

from services.agent_backends import AgentBackend, AgentMode

_LINK_RE = re.compile(r"\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]")
_TITLE_RE = re.compile(r"^title:\s*[\"']?(.+?)[\"']?\s*$", re.M)


@dataclass
class AskResult:
    answer: str
    pages: list = field(default_factory=list)  # [{"page": "people/marcus-lee", "title": "Marcus Lee"}]
    seconds: float = 0.0
    usage: dict = field(default_factory=dict)


def ask_prompt(question: str, today: str) -> str:
    return (
        f"Today's date is {today}.\n"
        "Answer this question from the wiki (the ASK operation in wiki.md). "
        "Cite the wiki pages you used as [[wikilinks]].\n\n"
        f"{question.strip()}"
    )


def cited_pages(wiki_dir: Path, answer: str) -> list:
    """Pages the answer links to that exist, in order of first mention."""
    pages = []
    for link in _LINK_RE.findall(answer):
        page_id = link.strip().removeprefix("wiki/").removesuffix(".md")
        path = wiki_dir / f"{page_id}.md"
        if any(p["page"] == page_id for p in pages) or not path.is_file():
            continue
        match = _TITLE_RE.search(path.read_text(encoding="utf-8", errors="replace"))
        pages.append({"page": page_id, "title": match.group(1) if match else Path(page_id).name})
    return pages


class AskAgent:
    def __init__(self, backend: AgentBackend, load_rules: Callable[[], str], timeout: float) -> None:
        self._backend = backend
        self._load_rules = load_rules
        self._timeout = timeout

    async def ask(self, content_root: Path, question: str) -> AskResult:
        if not question.strip():
            raise ValueError("The question is empty.")
        self._backend.prepare(content_root, self._load_rules())
        result = await self._backend.run(
            content_root, ask_prompt(question, date.today().isoformat()), AgentMode.READ, timeout=self._timeout
        )
        return AskResult(
            answer=result.text,
            pages=cited_pages(content_root / "wiki", result.text),
            seconds=round(result.seconds, 1),
            usage=result.usage,
        )
