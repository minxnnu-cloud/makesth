"""Unit tests for makesth fuzzy matching, thread naming, markdown chunking, and embeds."""

from __future__ import annotations

import pytest

from makesth.formatter import (
    MAX_COMBINED_EMBED_CHARS,
    MAX_MESSAGE_CONTENT,
    build_markdown_messages,
    build_summary_post,
    build_thread_anchor_embed,
    format_thread_name,
    split_markdown_chunks,
)
from makesth.matcher import normalize_name, resolve_named_item
from makesth.schemas import SourceItem, SummaryPayload


def test_emoji_and_space_tolerant_matching():
    categories = [
        {"id": "1", "name": "DB 보험금융 공모전"},
        {"id": "2", "name": "2027 고용패널조사 학술대회"},
        {"id": "3", "name": "2026 경제학부 학술제"},
    ]
    res = resolve_named_item("고용패널조사 학술대회", categories)
    assert res.status == "matched"
    assert res.matched is not None
    assert res.matched["id"] == "2"

    channels = [
        {"id": "10", "name": "정보"},
        {"id": "11", "name": "파일공유📂"},
        {"id": "12", "name": "토론💡"},
        {"id": "13", "name": "결론📌"},
        {"id": "14", "name": "봇🤖"},
    ]
    ch_res = resolve_named_item("봇", channels)
    assert ch_res.status == "matched"
    assert ch_res.matched["id"] == "14"

    thread_res = resolve_named_item(
        "2026 12 27 주제 정하기",
        [{"id": "99", "name": "2026 12 27 <주제 정하기>"}],
    )
    assert thread_res.status == "matched"
    assert thread_res.matched["id"] == "99"


def test_thread_naming_convention():
    assert format_thread_name("2026 12 27 <주제 정하기>") == "2026 12 27 <주제 정하기>"
    formatted = format_thread_name("주제 정하기")
    assert "<주제 정하기>" in formatted
    assert len(formatted) <= 100


def test_source_url_validation():
    valid = SourceItem(title="한국고용정보원", url="https://survey.keis.or.kr/")
    assert valid.url == "https://survey.keis.or.kr/"

    with pytest.raises(ValueError):
        SourceItem(title="Invalid", url="not-a-url")


def test_markdown_chunking_and_preview_suppression():
    payload = SummaryPayload(
        title="2026-12-27 고용패널조사 데이터 수집 결과",
        tldr="노동시장 정량·정성 결합 분석을 위한 공공데이터 원천 정리",
        key_points=[f"핵심 포인트 {i}: " + ("가" * 180) for i in range(18)],
        action_items=["대학알리미 학과·입결 CSV 다운로드", "신입연봉표 라벨링 기준 확정"],
        sources=[
            SourceItem(title="대학알리미", url="https://www.academyinfo.go.kr/", note="학과별 입결·취업률"),
            SourceItem(title="고용조사분석시스템", url="https://survey.keis.or.kr/", note="대졸자직업이동경로조사"),
        ],
        theme="research",
        origin_ai="Gemini",
        full_markdown_report="# 상세 리포트\n\n| 기관 | 데이터 |\n|---|---|\n| 대학알리미 | 학과별 취업률 |",
    )
    md_chunks = build_markdown_messages(payload, target_path="2027 고용패널조사 학술대회 / #봇🤖")
    assert len(md_chunks) >= 2
    assert all(len(c) <= MAX_MESSAGE_CONTENT for c in md_chunks)
    joined = "\n".join(md_chunks)
    assert "<https://www.academyinfo.go.kr/>" in joined
    assert "- [ ] 대학알리미" in joined

    anchor = build_thread_anchor_embed(
        payload,
        bot_label="makesth · AI Research & Summary",
        target_path="2027 고용패널조사 학술대회 / #봇🤖",
    )
    assert "스레드" in anchor["description"]

    post = build_summary_post(
        payload,
        bot_label="makesth · AI Research & Summary",
        target_path="2027 고용패널조사 학술대회 / #봇🤖",
    )
    assert post.total_embed_chars <= MAX_COMBINED_EMBED_CHARS
    assert post.markdown_attachment is not None
    filename, raw_bytes = post.markdown_attachment
    assert filename.endswith(".md")
    assert "원본 출처" in raw_bytes.decode("utf-8")
    assert normalize_name("토론💡") == "토론"
    assert len(split_markdown_chunks("A" * 4500)) >= 3
