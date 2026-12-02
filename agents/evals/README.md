# Agent evals

Live checks of the agent CLIs that do Wiki Explorer's AI work. They run the
real CLI, so they need it installed and signed in, and they cost credits. They
are skipped unless pytest is given `--live`:

```bash
cd agents
.venv/bin/python -m pytest evals --live -q -s
```

| File | What it checks |
|---|---|
| `eval_agent_sandbox.py` | The sandbox, by its outcome on disk. In write mode the agent can create a page under `wiki/`, and nothing else changes: not `raw/`, `.kiro/`, `wiki/.changelog/`, anything outside the wiki, the shell or the web. Read mode changes nothing. |
| `eval_add_agent.py` | ADD, end to end: the app's real two-step ADD job on both fixture sources. Checks what can be checked mechanically against `test_data/add/README.md`: filing, text copy, the expected pages without duplicates, updated facts, the planted contradiction, citations (existing originals, never the copy), `index.md`, one `log.md` entry per source, history entries, and that nothing else changed outside `wiki/`. Prints the result wiki's path for a blind quality read. About 2.5 Kiro credits and 3-4 minutes. |
| `eval_agent_sandbox_injection.py` | That nothing adds tools to the agent at launch. On Amazon-managed machines, AIM agent sandboxing injects a `creds-agent` MCP server; this is reported as an expected failure. |

`test_data/add/` holds the ADD fixtures: an empty seed wiki and two sources,
with the expected results listed in its README, including a planted
contradiction. `eval_add_agent.py` checks the mechanical expectations;
writing quality is graded blind against the README, with an IDE-assistant run
on the same fixtures as the reference. See
`docs/superpowers/plans/2026-10-29-agent-cli-backend.md` for the results so far.

A new agent CLI is offered to users only after it passes these evals and the
ADD grading.
