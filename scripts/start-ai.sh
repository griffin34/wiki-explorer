#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# start-ai.sh — Start the full wiki-explorer AI stack (macOS / Linux)
#
# Installs Node and Python dependencies, then starts (all on 127.0.0.1):
#   1. Python agent service  (port 8000)
#   2. wiki-explorer         (Express 3001 + Vite 5173)
#
# The AI work is done by an agent CLI (Kiro CLI by default), which must be
# installed and signed in: https://kiro.dev/cli, then `kiro-cli login`.
#
# Windows users: powershell -ExecutionPolicy Bypass -File .\scripts\start-ai.ps1
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

# Navigate to project root (script is in scripts/)
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_DIR"
AGENTS_DIR="$PROJECT_DIR/agents"
LOG_DIR="$PROJECT_DIR/.ai-logs"
mkdir -p "$LOG_DIR"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'

info()    { echo -e "${CYAN}[wiki-ai]${NC} $*"; }
success() { echo -e "${GREEN}[wiki-ai]${NC} $*"; }
warn()    { echo -e "${YELLOW}[wiki-ai]${NC} $*"; }
error()   { echo -e "${RED}[wiki-ai]${NC} $*"; }

IS_MAC=false
[[ "$(uname)" == "Darwin" ]] && IS_MAC=true

# ─── Ensure Homebrew (macOS only) ────────────────────────────────────────────
ensure_brew() {
  if ! command -v brew &>/dev/null; then
    info "Installing Homebrew..."
    /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
    [[ -f /opt/homebrew/bin/brew ]] && eval "$(/opt/homebrew/bin/brew shellenv)"
    [[ -f /usr/local/bin/brew   ]] && eval "$(/usr/local/bin/brew shellenv)"
  fi
}

# ─── 1. Node / npm ───────────────────────────────────────────────────────────
if ! command -v npm &>/dev/null; then
  warn "npm not found — installing Node.js..."
  if $IS_MAC; then
    ensure_brew && brew install node
  elif command -v apt-get &>/dev/null; then
    curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash -
    sudo apt-get install -y nodejs
  elif command -v dnf &>/dev/null; then
    sudo dnf install -y nodejs npm
  elif command -v pacman &>/dev/null; then
    sudo pacman -S --noconfirm nodejs npm
  else
    error "Cannot auto-install Node.js. Please install from https://nodejs.org"
    exit 1
  fi
fi
success "Node $(node -v)  /  npm $(npm -v)"

# ─── 2. Python ───────────────────────────────────────────────────────────────
if ! command -v python3 &>/dev/null && ! command -v python &>/dev/null; then
  warn "Python not found — installing..."
  if $IS_MAC; then
    ensure_brew && brew install python3
  elif command -v apt-get &>/dev/null; then
    sudo apt-get install -y python3 python3-venv python3-pip
  elif command -v dnf &>/dev/null; then
    sudo dnf install -y python3 python3-pip
  elif command -v pacman &>/dev/null; then
    sudo pacman -S --noconfirm python python-pip
  else
    error "Cannot auto-install Python. Please install from https://python.org"
    exit 1
  fi
fi

# The agent service needs Python 3.10+. macOS's own python3 is 3.9, so prefer
# a newer versioned python if one is installed.
PYTHON=""
for candidate in python3.13 python3.12 python3.11 python3.10 python3 python; do
  if command -v "$candidate" &>/dev/null && \
     "$candidate" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
    PYTHON="$candidate"; break
  fi
done
if [[ -z "$PYTHON" ]]; then
  error "Python 3.10 or newer is required (macOS: brew install python@3.12)."
  exit 1
fi
success "Python $($PYTHON --version)"

# Ensure python3-venv is available on Debian/Ubuntu (common omission)
if ! $PYTHON -m venv --help &>/dev/null 2>&1; then
  warn "python3-venv not found — installing..."
  sudo apt-get install -y python3-venv 2>/dev/null || true
fi

# ─── 3. Agent CLI ────────────────────────────────────────────────────────────
KIRO_CLI="${KIRO_CLI_PATH:-$(command -v kiro-cli || true)}"
[[ -z "$KIRO_CLI" && -x "$HOME/.toolbox/bin/kiro-cli" ]] && KIRO_CLI="$HOME/.toolbox/bin/kiro-cli"
[[ -z "$KIRO_CLI" && -x "$HOME/.local/bin/kiro-cli" ]] && KIRO_CLI="$HOME/.local/bin/kiro-cli"
if [[ -z "$KIRO_CLI" ]]; then
  warn "Kiro CLI not found. Install it from https://kiro.dev/cli, then run: kiro-cli login"
  warn "The app stays on its 'AI agent not ready' screen until then."
elif ! "$KIRO_CLI" whoami &>/dev/null; then
  warn "Kiro CLI is not signed in. Run: kiro-cli login"
else
  success "Kiro CLI signed in"
fi

# ─── 4. npm install (wiki-explorer deps) ─────────────────────────────────────
cd "$PROJECT_DIR"
if [ ! -d node_modules ]; then
  info "Installing Node.js dependencies..."
  npm install --silent
fi

# ─── 5. Python venv + agent deps ─────────────────────────────────────────────
# All Python packages go into the agents venv.
# This avoids PEP 668 "externally managed" errors on Homebrew Python.
cd "$AGENTS_DIR"

if [ ! -d ".venv" ]; then
  info "Creating Python virtual environment..."
  $PYTHON -m venv .venv
fi

info "Installing/updating Python dependencies..."
.venv/bin/pip install -q --upgrade pip
.venv/bin/pip install -q -r requirements.txt
success "Python environment ready"

# Convenience aliases — all Python tools run from inside the venv
VENV_UVICORN="$AGENTS_DIR/.venv/bin/uvicorn"

if [ ! -f ".env" ] && [ -f ".env.example" ]; then
  cp .env.example .env
  info "Created agents/.env from .env.example"
fi
cd "$PROJECT_DIR"

# ─── Stop previous AI processes on our ports ─────────────────────────────────
stop_ai_port() {
  local port=$1
  local pattern=$2
  local pids
  pids=$(lsof -ti tcp:"$port" -sTCP:LISTEN 2>/dev/null || true)
  [[ -z "$pids" ]] && return 0

  for pid in $pids; do
    local cmd
    cmd=$(ps -p "$pid" -o args= 2>/dev/null || true)
    [[ -z "$cmd" ]] && continue

    if echo "$cmd" | grep -qiE "$pattern"; then
      warn "Stopping previous process on port $port (PID $pid)..."
      kill "$pid" 2>/dev/null || true
      local waited=0
      while lsof -ti tcp:"$port" -sTCP:LISTEN &>/dev/null && (( waited < 3 )); do
        sleep 1; (( waited++ ))
      done
    fi
  done
}

stop_ai_port 8000 "uvicorn|agents"
stop_ai_port 3001 "tsx|server.index"
stop_ai_port 5173 "vite"

# ─── Cleanup on exit ─────────────────────────────────────────────────────────
PIDS=()
cleanup() {
  info "Shutting down..."
  for pid in "${PIDS[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
  success "All services stopped."
}
trap cleanup EXIT INT TERM

# ─── 6. Python agent service ─────────────────────────────────────────────────
info "Starting Python agent service on port 8000..."
# Loopback only: the service reads the wikis and runs the agent with your account.
"$VENV_UVICORN" main:app --host 127.0.0.1 --port 8000 --reload \
  --app-dir "$AGENTS_DIR" >"$LOG_DIR/agents.log" 2>&1 &
AGENT_PID=$!
PIDS+=("$AGENT_PID")
sleep 3

if kill -0 "$AGENT_PID" 2>/dev/null; then
  success "Agent service running (PID $AGENT_PID)"
else
  error "Agent service failed to start. Check $LOG_DIR/agents.log"
  tail -20 "$LOG_DIR/agents.log" || true
  exit 1
fi

# ─── 7. wiki-explorer ────────────────────────────────────────────────────────
info "Starting wiki-explorer..."
cd "$PROJECT_DIR"
npm run dev >"$LOG_DIR/wiki.log" 2>&1 &
PIDS+=($!)

# ─── Ready ───────────────────────────────────────────────────────────────────
echo ""
success "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
success "  wiki-explorer AI stack is running"
echo ""
echo -e "  ${CYAN}UI${NC}            →  http://localhost:5173"
echo -e "  ${CYAN}Express API${NC}   →  http://localhost:3001"
echo -e "  ${CYAN}Agent service${NC} →  http://127.0.0.1:8000/health"
echo ""
echo -e "  Logs: ${YELLOW}$LOG_DIR/${NC}"
success "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo ""
info "Press Ctrl+C to stop all services"

# Keep running until Ctrl+C
wait
