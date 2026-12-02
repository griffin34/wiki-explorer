"""Pytest configuration for the live agent evals.

These evals run the real agent CLI, cost credits, and are skipped unless pytest
is given --live:

    .venv/bin/python -m pytest evals --live -q -s
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

AGENTS_DIR = Path(__file__).parent.parent
if str(AGENTS_DIR) not in sys.path:
    sys.path.insert(0, str(AGENTS_DIR))


def pytest_addoption(parser):
    parser.addoption("--live", action="store_true", default=False,
                     help="Run evals that call the real agent CLI (costs credits)")


def pytest_configure(config):
    config.addinivalue_line("markers", "live_only: needs --live and a signed-in agent CLI")


def pytest_collection_modifyitems(config, items):
    if config.getoption("--live"):
        return
    skip = pytest.mark.skip(reason="needs --live")
    for item in items:
        if "live_only" in item.keywords:
            item.add_marker(skip)
