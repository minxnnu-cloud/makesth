"""Configuration loader for makesth MCP server."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv


def _load_env_files() -> None:
    """Load env.local / .env.local / .env from cwd or project root if present."""
    roots = [Path.cwd(), Path(__file__).resolve().parents[2]]
    filenames = ("env.local", ".env.local", ".env")
    for root in roots:
        for name in filenames:
            env_path = root / name
            if env_path.is_file():
                load_dotenv(env_path, override=False)


@dataclass(frozen=True)
class Settings:
    bot_token: str
    guild_id: str
    bot_label: str = "makesth · AI Research & Summary"
    default_theme: str = "summary"
    api_timeout: float = 20.0

    @classmethod
    def from_env(cls) -> "Settings":
        _load_env_files()
        token = os.getenv("DISCORD_BOT_TOKEN", "").strip()
        guild_id = os.getenv("DISCORD_GUILD_ID", "").strip()
        if not token:
            raise ValueError(
                "DISCORD_BOT_TOKEN이 설정되지 않았습니다. "
                ".env 파일 또는 MCP 클라이언트 환경변수에 봇 토큰을 입력해 주세요."
            )
        if not guild_id:
            raise ValueError(
                "DISCORD_GUILD_ID가 설정되지 않았습니다. "
                ".env 파일 또는 MCP 클라이언트 환경변수에 서버 ID를 입력해 주세요."
            )
        return cls(
            bot_token=token,
            guild_id=guild_id,
            bot_label=os.getenv("MAKESTH_BOT_LABEL", "makesth · AI Research & Summary").strip(),
            default_theme=os.getenv("MAKESTH_DEFAULT_THEME", "summary").strip().lower(),
            api_timeout=float(os.getenv("DISCORD_API_TIMEOUT", "20")),
        )
