#!/bin/bash
# Build Wiki Explorer as a macOS app (.dmg)
# Auto-installs all prerequisites if missing

set -e

# Navigate to project root (script is in scripts/)
cd "$(dirname "$0")/.."

echo "🔨 Building Wiki Explorer for macOS..."

IS_MAC=false
[[ "$(uname)" == "Darwin" ]] && IS_MAC=true

# ─── Helper: Ensure Homebrew (macOS only) ────────────────────────────────────
ensure_brew() {
  if ! command -v brew &>/dev/null; then
    echo "📦 Installing Homebrew..."
    /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
    [[ -f /opt/homebrew/bin/brew ]] && eval "$(/opt/homebrew/bin/brew shellenv)"
    [[ -f /usr/local/bin/brew   ]] && eval "$(/usr/local/bin/brew shellenv)"
  fi
}

# ─── 1. Node.js ──────────────────────────────────────────────────────────────
if ! command -v node &> /dev/null; then
    echo "📦 Node.js not found — installing..."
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
        echo "❌ Cannot auto-install Node.js. Please install from https://nodejs.org"
        exit 1
    fi
fi
echo "✅ Node $(node -v)"

# ─── 2. Python ───────────────────────────────────────────────────────────────
if ! command -v python3 &> /dev/null && ! command -v python &>/dev/null; then
    echo "📦 Python not found — installing..."
    if $IS_MAC; then
        ensure_brew && brew install python3
    elif command -v apt-get &>/dev/null; then
        sudo apt-get install -y python3 python3-venv python3-pip
    elif command -v dnf &>/dev/null; then
        sudo dnf install -y python3 python3-pip
    elif command -v pacman &>/dev/null; then
        sudo pacman -S --noconfirm python python-pip
    else
        echo "❌ Cannot auto-install Python. Please install from https://python.org"
        exit 1
    fi
fi

# The agent service needs Python 3.10 or newer. macOS's own python3 is 3.9, so
# prefer a newer versioned python if one is installed.
PYTHON=""
for candidate in python3.13 python3.12 python3.11 python3.10 python3 python; do
    if command -v "$candidate" &>/dev/null && \
       "$candidate" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
        PYTHON="$(command -v "$candidate")"
        break
    fi
done
if [ -z "$PYTHON" ]; then
    if $IS_MAC; then
        echo "📦 Python 3.10+ not found — installing Python 3.12..."
        ensure_brew && brew install python@3.12
        PYTHON="$(brew --prefix)/bin/python3.12"
    else
        echo "❌ Python 3.10 or newer is required. Please install it from https://python.org"
        exit 1
    fi
fi
export PYTHON
echo "✅ $($PYTHON --version) ($PYTHON)"

# Ensure python3-venv is available on Debian/Ubuntu
if ! $PYTHON -m venv --help &>/dev/null 2>&1; then
    echo "📦 Installing python3-venv..."
    sudo apt-get install -y python3-venv 2>/dev/null || true
fi

# ─── 3. Agent CLI (needed to run the app, not to build it) ───────────────────
# The app does its AI work with Kiro CLI, using the user's own account.
if command -v kiro-cli &>/dev/null || [ -x "$HOME/.toolbox/bin/kiro-cli" ] || [ -x "$HOME/.local/bin/kiro-cli" ]; then
    echo "✅ Kiro CLI found"
else
    echo "ℹ️  Kiro CLI not found. The app will ask for it on first launch: https://kiro.dev/cli"
fi

# ─── Build Steps ─────────────────────────────────────────────────────────────

# Install npm dependencies
echo "📦 Installing npm dependencies..."
npm install

# Build the frontend (Vite)
echo "🎨 Building frontend..."
npm run build

# Compile Electron TypeScript
echo "⚡ Compiling Electron..."
npx tsc -p tsconfig.electron.json

# Set up Python virtual environment for agents
echo "🐍 Setting up Python environment..."
if [ ! -d "agents/.venv" ] || ! agents/.venv/bin/python -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
    rm -rf agents/.venv
    "$PYTHON" -m venv agents/.venv
fi
source agents/.venv/bin/activate
pip install -q -r agents/requirements.txt
deactivate

# Build the bundled Python agent (PyInstaller) and the macOS app.
# electron:build:mac runs build:agent first.
echo "🍎 Building the agent bundle and the macOS app..."
npm run electron:build:mac

# Clean up build artifacts
echo "🧹 Cleaning up build artifacts..."
cd app
rm -rf .icon-icns mac-universal *.blockmap builder-debug.yml builder-effective-config.yaml 2>/dev/null
cd ..

echo ""
echo "✅ Build complete!"
echo ""
echo "📁 Output files in app/:"
ls -lh app/*.dmg app/*.zip 2>/dev/null || echo "   (check app/ folder)"
echo ""
echo "To install: Open the .dmg file and drag Wiki Explorer to Applications"
