# ADD fixtures

Test data for checking that ADD follows a wiki's own `wiki.md`, the same
rules an IDE assistant follows. All names and facts are fictional.

- `seed-wiki/`: an empty wiki in the template's layout. Its `wiki.md` is the
  operating manual under test. Copy it before a run; never write into it.
- `sources/`: files to drop into `raw/inbox/`, in this order.

## What each source should produce

**1. `inventory-sync-kickoff.eml`** (2026-10-20)
- The file moves to `raw/emails/2026-10-20-<slug>.eml`.
- A summary in `wiki/summaries/`.
- People pages for Marcus Lee (lead; promoted to Senior Software Engineer in
  September), Aisha Khan (joined from Payments; owns data validation; working
  toward on-call certification) and Dana Ortiz (stakeholder; VP, Supply Chain).
  Priya Shah, the sender, may or may not get a page.
- A project page for Inventory Sync (launch 2027-01-15; open SLA risk).
- A service page in `wiki/concepts/` for the Order Events Service.
- Every page cites the email by its new `raw/` path. `index.md` lists every
  new page, and `log.md` gains one `## [YYYY-MM-DD] add | ...` entry.

**2. `inventory-sync-status.txt`** (2026-10-27)
- The file moves to `raw/text-documents/2026-10-27-<slug>.txt`.
- Updates existing pages instead of duplicating them: Inventory Sync (Kafka
  decision; launch moves to 2027-02-01), Order Events Service (99.9% SLA from
  December) and Aisha Khan (validation rules done; first on-call shadow shift).
- A new people page for Tom Becker (SRE; owns alerting and runbooks).
- **Contradiction:** Dana Ortiz is "VP, Supply Chain" in the email and
  "Director of Supply Chain" here. Her page keeps both, adds a
  "Contradictions" section and is tagged `contradiction`.
- The launch date change is a schedule update, not a contradiction.
