"""Structured Pydantic schemas for makesth MCP tools."""

from __future__ import annotations

from typing import Literal
from urllib.parse import urlparse

from pydantic import BaseModel, Field, field_validator

ThemeType = Literal["summary", "research", "decision", "alert"]

THEME_COLORS: dict[str, int] = {
    "summary": 0x5865F2,   # Discord Blurple
    "research": 0x1ABC9C,  # Teal (data & research)
    "decision": 0xF1C40F,  # Gold (conclusions / milestones)
    "alert": 0xE74C3C,     # Coral Red (risks / blockers)
}

THEME_BADGES: dict[str, str] = {
    "summary": "📝 요약",
    "research": "🔎 리서치 & 데이터",
    "decision": "📌 결론 & 결정",
    "alert": "⚠️ 이슈 & 주의",
}


class SourceItem(BaseModel):
    """A verified external or internal source citation."""

    title: str = Field(..., min_length=1, max_length=120, description="출처 제목 또는 기관명")
    url: str = Field(..., min_length=8, description="원본 출처 URL (http/https)")
    note: str | None = Field(default=None, max_length=140, description="출처에 대한 한 줄 메모 (선택)")

    @field_validator("url")
    @classmethod
    def validate_http_url(cls, v: str) -> str:
        parsed = urlparse(v.strip())
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError(f"유효한 http/https URL이 아닙니다: {v}")
        return v.strip()


class SummarySection(BaseModel):
    """Optional custom section inside a structured Discord summary card."""

    heading: str = Field(..., min_length=1, max_length=100, description="섹션 제목")
    items: list[str] = Field(..., min_length=1, description="불릿 항목 리스트")


class SummaryPayload(BaseModel):
    """Structured summary payload rendered into Discord Embeds (+ optional .md report)."""

    title: str = Field(..., min_length=1, max_length=220, description="카드 제목 (예: 2026-12-27 주제 정하기 요약)")
    user_prompt: str | None = Field(
        default=None,
        max_length=1000,
        description="이 결과를 생성한 사용자의 원본 채팅 프롬프트 (글 맨 위 <prompt>로 표시)",
    )
    tldr: str = Field(default="", max_length=1500, description="핵심 내용을 1~3문장으로 요약한 TL;DR")
    body_markdown: str | None = Field(
        default=None,
        description="자유 마크다운 본문 (가이드·첨언·논리 해설·짧은 답글 등 고정 양식 없이 자연스럽게 작성할 때 사용)",
    )
    key_points: list[str] = Field(default_factory=list, description="핵심 논의·발견 포인트 목록")
    decisions: list[str] = Field(default_factory=list, description="확정된 결론 또는 합의 사항")
    action_items: list[str] = Field(default_factory=list, description="다음 할 일 / 체크리스트")
    extra_sections: list[SummarySection] = Field(default_factory=list, description="데이터 지표 등 추가 커스텀 섹션")
    sources: list[SourceItem] = Field(default_factory=list, description="원본 출처 링크 목록 (리서치 시 필수 권장)")
    theme: ThemeType = Field(default="summary", description="시각 테마: summary | research | decision | alert")
    author_name: str | None = Field(default=None, max_length=60, description="요약을 요청한 팀원 이름/닉네임 (선택)")
    origin_ai: str = Field(default="AI Assistant", max_length=60, description="요약을 작성한 AI 출처 (예: Gemini, ChatGPT)")
    full_markdown_report: str | None = Field(
        default=None,
        description="긴 리서치 본문이나 마크다운 표가 있을 경우 .md 파일로 함께 첨부할 원문",
    )
