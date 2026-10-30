# Contributing to Wiki Explorer

This guide covers development setup and contribution workflow.

## Development Setup

### Prerequisites

- **Git**, to clone the repository.
- **Python 3.10 or newer.** The Python that comes with macOS is 3.9, so install
  a newer one (for example `brew install python@3.12`).
- **Kiro CLI**, installed and signed in, for the AI features:
  [kiro.dev/cli](https://kiro.dev/cli), then `kiro-cli login`. Without it the
  app stays on its readiness screen. The AI features use your own Kiro account
  and spend its credits.

The startup script installs Node.js if it's missing, and Python if there is
none at all (Homebrew on macOS, the package manager on Linux). If the only
Python is older than 3.10, it stops with a hint.

```bash
# macOS
xcode-select --install

# Windows
winget install Git.Git
```

### Clone and Run

```bash
# Clone the repository
git clone https://github.com/griffin34/wiki-explorer.git
cd wiki-explorer

# Start development (installs dependencies, then starts everything)
./run
```

The `./run` script runs `scripts/start-ai.sh`, which:
- Installs Node.js if it's missing, and finds Python 3.10 or newer
- Checks that Kiro CLI is installed and signed in (it only warns)
- Runs `npm install` if `node_modules/` is missing
- Creates the Python virtual environment in `agents/.venv` and installs
  `agents/requirements.txt`
- Starts all services, with logs in `.ai-logs/`

There are no AI models to download.

### Running in Development Mode

**Full stack with AI** (recommended):
```bash
./run
# or
./scripts/start-ai.sh
```

This starts:
- Python agent service (`127.0.0.1:8000`, with `--reload`)
- Express server (`127.0.0.1:3001`)
- Vite dev server (port 5173). Open http://localhost:5173.

**Without AI** (browse and edit only):
```bash
./scripts/start.sh   # installs npm dependencies and opens the browser
# or
npm run dev
```

This starts the Express server and the Vite dev server. The app shows "AI
services are not running" with a **Continue without AI features** button.

**Desktop window:**
```bash
npm run electron:dev
```

This starts the server, Vite and an Electron window. Electron starts the agent
service from `agents/.venv` unless one is already running on port 8000. Set
`WIKI_SKIP_AI_GATE=1` to open the window without the agent service, for UI
work.

## Project Structure Overview

```
wiki-explorer/
├── src/              # React frontend (TypeScript)
│   ├── components/   # UI components
│   ├── hooks/        # Custom React hooks
│   ├── types/        # TypeScript type definitions
│   └── utils/        # Utility functions
├── server/           # Express backend (TypeScript)
│   └── index.ts      # API endpoints + WebSocket file watcher
├── agents/           # Python agent service (FastAPI)
│   ├── agents/       # ADD (ingestion), ASK, create-wiki, bulk edit
│   ├── models/       # Pydantic schemas
│   ├── services/     # Agent CLI backends, text copies, page history, readiness, MarkItDown
│   ├── tests/        # pytest unit tests
│   └── evals/        # Live checks against the real agent CLI
├── electron/         # Electron desktop app
│   ├── main.ts       # Main process
│   └── preload.ts    # Preload script
├── scripts/          # Build and run scripts
├── wiki-template/    # Prompts and rule files for new wikis
└── data/             # Runtime data (vaults.json)
```

See [TECHNICAL.md](TECHNICAL.md) for the architecture.

## Development Workflow

1. **Create a feature branch** from `main`:
   ```bash
   git checkout main
   git pull origin main
   git checkout -b feature/your-feature-name
   ```

2. **Make your changes** with frequent commits.

3. **Run tests** before committing:
   ```bash
   npm test
   npx tsc -b
   cd agents && .venv/bin/python -m pytest tests -q -p no:cacheprovider
   ```

4. **Build to verify** changes work:
   ```bash
   npm run build
   ```

5. **Push and create a PR**:
   ```bash
   git push origin feature/your-feature-name
   ```

## Branch Naming Conventions

Use descriptive branch names with a type prefix:

| Prefix | Use Case |
|--------|----------|
| `feature/` | New features — `feature/graph-zoom-controls` |
| `fix/` | Bug fixes — `fix/sidebar-scroll-issue` |
| `docs/` | Documentation — `docs/api-reference` |
| `refactor/` | Code refactoring — `refactor/split-wiki-service` |
| `test/` | Test additions — `test/graphview-coverage` |

## Commit Message Format

Use [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>: <short description>

[optional body]
```

### Types

| Type | Description |
|------|-------------|
| `feat` | New feature |
| `fix` | Bug fix |
| `docs` | Documentation changes |
| `refactor` | Code refactoring (no feature change) |
| `test` | Adding or updating tests |
| `chore` | Build process, dependencies, tooling |

### Examples

```
feat: add zoom controls to graph view
fix: prevent sidebar from scrolling past last item
docs: add API endpoint documentation
refactor: extract wiki service from server index
test: add coverage for GraphView component
chore: update vite to v5.2
```

## Pull Request Process

1. **Create PR** against the `main` branch.

2. **Write a clear description**:
   - What changes were made
   - Why the changes are needed
   - Any breaking changes or migration steps

3. **Ensure all tests pass.** There is no CI test workflow (the only workflow
   builds release artifacts), so run the tests locally.

4. **Request review** from a maintainer.

5. **Address feedback** with additional commits.

6. **Squash and merge** once approved.

## Code Style

### TypeScript (Frontend/Backend)

- Use TypeScript for all frontend (`src/`) and backend (`server/`) code.
- Prefer functional components with hooks.
- Use explicit types rather than `any`.
- Keep components focused — extract logic into hooks when complex.

### Python (Agents)

- Use type hints for function parameters and return values.
- Follow PEP 8 style guidelines.
- Use Pydantic models for data validation.

### General Guidelines

- Keep files focused and reasonably sized.
- Write self-documenting code; add comments for complex logic.
- Prefer named exports over default exports.

## Testing

### Running Tests

```bash
# Frontend and server: run all tests once
npm test

# Run tests in watch mode
npm run test:watch

# Run tests with coverage
npm run test:coverage

# Type-check the frontend
npx tsc -b

# Agent service (needs pytest and pytest-asyncio in agents/.venv;
# they aren't in requirements.txt)
cd agents
.venv/bin/python -m pytest tests -q -p no:cacheprovider
```

The Python tests use a fake agent CLI (`agents/tests/fakes.py`), so they don't
need Kiro CLI.

**Live evals** run the real agent CLI. They need it installed and signed in,
and they spend credits, so they only run with `--live`:

```bash
cd agents
.venv/bin/python -m pytest evals --live -q -s
```

See `agents/evals/README.md` for what they check.

### Writing Tests

- **Co-locate tests** with source files as `*.test.ts` or `*.test.tsx`.
- Use the test utilities in [src/test-utils.tsx](../src/test-utils.tsx):
  ```typescript
  import { renderWithRouter, mockFetch } from '../test-utils'
  ```
- Coverage thresholds are set to 100% — all new code must be tested.

### Test File Naming

| Source File | Test File |
|-------------|-----------|
| `Component.tsx` | `Component.test.tsx` |
| `useHook.ts` | `useHook.test.ts` |
| `utils.ts` | `utils.test.ts` |

### Example Test

```typescript
import { screen } from '@testing-library/react'
import { renderWithRouter } from '../test-utils'
import { MyComponent } from './MyComponent'

describe('MyComponent', () => {
  it('renders the title', () => {
    renderWithRouter(<MyComponent title="Hello" />)
    expect(screen.getByText('Hello')).toBeInTheDocument()
  })
})
```

## Adding New Features

### Frontend Components

1. Create component in `src/components/YourComponent.tsx`.
2. Add tests in `src/components/YourComponent.test.tsx`.
3. Export from component file (named export preferred).

### API Endpoints

1. Add endpoint in `server/index.ts`.
2. Add tests in `server/index.test.ts`.
3. Update API documentation if applicable.

### AI Features

The agent CLI follows each wiki's `wiki.md`, and create-wiki takes its prompts
from `wiki-template/.prompts/`. The app's own prompts only name the operation,
pass the user's input and, where the app parses the reply, set its format.

1. Add Python code in `agents/agents/` or `agents/services/`. Run the agent
   through the `AgentBackend` interface (`agents/services/agent_backends/`) in
   the narrowest mode that works: `READ`, `WRITE` or `CREATE`.
2. Update schemas in `agents/models/schemas.py` if needed.
3. Expose via FastAPI in `agents/main.py`. Add `dependencies=[Depends(require_ready)]`
   to routes that run the agent.
4. Add a proxy route under `/api/ai/` in `server/index.ts`. The browser can't
   call the agent service directly.
5. If the job changes pages, snapshot `wiki/` before and after and record the
   changes with `record_changes()` (`agents/services/page_history.py`), so they
   show in the page history.

To add another agent CLI, see "Adding another agent CLI backend" in
[TECHNICAL.md](TECHNICAL.md).

## Reporting Issues

### Bug Reports

When filing a bug, please include:

1. **Summary** — Brief description of the bug.
2. **Steps to reproduce** — Detailed steps to trigger the issue.
3. **Expected behavior** — What should happen.
4. **Actual behavior** — What actually happens.
5. **Environment** — OS, Node.js version, Python version, Kiro CLI version.
6. **Screenshots/logs** — If applicable.

### Feature Requests

When requesting a feature:

1. **Problem statement** — What problem does this solve?
2. **Proposed solution** — How would it work?
3. **Alternatives considered** — Other approaches you've thought of.
4. **Additional context** — Mockups, examples, or references.

---

Thank you for contributing! 🎉
