# Platform Team Wiki

A second brain for the Platform Team. It tracks the team's people (career progression, growth, current work), the projects the team runs, the stakeholders around them, and the services involved. Sources are emails, text documents, PDFs and other documents. You maintain the wiki; I review it.

## Folder structure

```
platform-team/
  wiki.md                # this file, the operating manual
  raw/                   # source material, un-distilled
    inbox/               # landing zone for anything new or unsorted
    emails/              # email threads and messages
    text-documents/      # notes, memos, plain-text and markdown files
    pdfs/                # PDF reports, decks, specs
    other-documents/     # Word, PowerPoint, Excel, anything else
  wiki/                  # curated pages, organized by category
    index.md             # master index of all pages
    log.md               # chronological log of all actions
    summaries/           # one summary per raw source
    people/              # team members and stakeholders
    projects/            # initiatives, workstreams, decisions
    concepts/            # services, systems, ideas, frameworks, companies
```

## raw/ rules
- raw/ content is IMMUTABLE. Never edit the content of a source file.
- You DO organize raw/. When something lands in inbox/, read it, rename it YYYY-MM-DD-descriptive-slug (keep the extension), and move it to the right bucket.
- If you are unsure about the date, use the date you processed it.
- A file named `<name>.<ext>.md` next to `<name>.<ext>` (e.g. `2026-10-20-thread.eml.md` next to `2026-10-20-thread.eml`) is a readable text copy of that source, made by the Wiki Explorer app. Read the copy, but cite the original file, never treat the copy as a separate source, and keep the two together when moving them.

## wiki/ rules
- wiki/ is your territory. You create and maintain everything here. I review but do not hand-edit.
- Every wiki page traces back to at least one source in raw/. Contradictions are surfaced, not silently resolved: note both positions.

## What you must NOT do
- Never hallucinate citations. Only cite raw sources that exist in raw/.
- Do not over-normalize. Sometimes a note is just a note; not everything needs its own page.
- Never delete wiki pages without explicit permission.
- Never send wiki data to external services.
- On people pages, record only what sources state, attributed to the source. Do not speculate about performance, health or personal matters.

## Page format
Every page starts with YAML frontmatter:
```
---
title: "Page Title"
type: team-member   # freeform: team-member, stakeholder, project, service, summary, concept...
sources:
  - raw/emails/2026-10-20-some-thread.eml
tags: []            # optional, e.g. unresolved, contradiction
created: YYYY-MM-DD
updated: YYYY-MM-DD
---
```
Link pages with [[wikilinks]], e.g. [[people/jane-doe]], [[projects/example]]. The folder is the primary organization; type is flexible metadata and new types can emerge.

## Conventions for this team
- Team members (people/, type team-member): role, current work, career progression as a dated timeline, growth areas, related projects.
- Stakeholders (people/, type stakeholder): role, organization, which projects they care about and why.
- Projects (projects/): status, goal, stakeholders, services involved, key decisions.
- Services (concepts/, type service): purpose, owner, dependencies, related projects.

## Operations
1. ADD, when a file lands in raw/ or raw/inbox/:
   - Rename inbox files (YYYY-MM-DD-slug) and move them to the right bucket
   - Read the source fully; write a neutral summary in wiki/summaries/
   - Create or update people, project, and concept/service pages
   - Add [[wikilinks]] between related pages; update index.md and log.md
2. ASK, when I ask a question:
   - Check index.md for relevant pages, read them, follow wikilinks, answer with citations to wiki pages
   - If I say "save this," file it as a new page in the most relevant wiki/ subfolder
3. TIDY UP, when I say "tidy up" or "health check":
   - Flag contradictions, orphan pages, and broken wikilinks
   - Review type tags; suggest a new folder when a type grows common (for example services/) and consolidate similar types
   - If log.md exceeds 50 entries, archive entries older than 30 days to wiki/log-archive-YYYY-MM.md
   - Suggest 3-5 questions the wiki could answer

## log.md format
Append one entry per action, newest last: `## [YYYY-MM-DD] add | Short title`, then bullets of what changed. Actions: create, add, ask, tidy. Wiki Explorer parses this header.

## Style
- Clear, direct prose in active voice. Pages are self-contained (assume the reader has not read the source), use headers when long, and link liberally.
- Summaries lead with an executive summary, bullet the key claims, and name the source.
- If a claim is uncertain, tag the page `unresolved` and state the uncertainty.
- If new information contradicts an existing claim, do not overwrite it. Add a "Contradictions" section and tag both pages `contradiction`.
