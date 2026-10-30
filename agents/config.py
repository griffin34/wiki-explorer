from __future__ import annotations

from pathlib import Path

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_ROOT = Path(__file__).parent.parent


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # Agent service
    agent_port: int = 8000
    express_url: str = "http://127.0.0.1:3001"  # Electron sets EXPRESS_URL to the port it picked

    # Agent CLI that does the AI work, run headlessly in the wiki folder
    # (services/agent_backends/). Env: AGENT_BACKEND, AGENT_TIMEOUT, ...
    agent_backend: str = "kiro"
    agent_timeout: int = 900  # seconds for one ADD, ASK, create or bulk-edit preview run
    agent_file_timeout: int = 300  # seconds for deciding where an inbox file goes

    # The wiki template (prompts and rule files). Electron sets WIKI_TEMPLATE_DIR.
    wiki_template_dir: Path = _ROOT / "wiki-template"

    # Registry of added wikis. Electron sets VAULTS_FILE.
    vaults_file: Path = _ROOT / "data" / "vaults.json"

    @field_validator("wiki_template_dir", mode="before")
    @classmethod
    def _coerce_wiki_template_dir(cls, v: object) -> Path:
        return Path(v) if v else _ROOT / "wiki-template"

    @field_validator("vaults_file", mode="before")
    @classmethod
    def _coerce_vaults_file(cls, v: object) -> Path:
        return Path(v) if v else _ROOT / "data" / "vaults.json"


settings = Settings()
