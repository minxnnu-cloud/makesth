"""Emoji- and whitespace-tolerant fuzzy matching for Discord categories, channels, and threads."""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from typing import Any


_NON_WORD_RE = re.compile(r"[^\w가-힣]+", re.UNICODE)


def normalize_name(name: str) -> str:
    """Normalize a Discord name by stripping emojis, symbols, and whitespace."""
    normalized = unicodedata.normalize("NFKC", name or "").lower()
    # Strip emojis & punctuation, keep Korean/alphanumeric tokens
    cleaned = _NON_WORD_RE.sub(" ", normalized).strip()
    return " ".join(cleaned.split())


def compact_name(name: str) -> str:
    """Return normalized name without any spaces for strict substring comparison."""
    return normalize_name(name).replace(" ", "")


def match_score(query: str, target: str) -> float:
    """Compute a deterministic similarity score in [0.0, 1.0]."""
    q_norm = normalize_name(query)
    t_norm = normalize_name(target)
    if not q_norm or not t_norm:
        return 0.0

    q_compact = q_norm.replace(" ", "")
    t_compact = t_norm.replace(" ", "")

    if q_compact == t_compact:
        return 1.0
    if q_compact in t_compact:
        # Favor tighter matches (e.g. "봇" -> "봇🤖" over "봇테스트채널")
        ratio = len(q_compact) / max(len(t_compact), 1)
        return 0.80 + 0.19 * ratio
    if t_compact in q_compact:
        ratio = len(t_compact) / max(len(q_compact), 1)
        return 0.70 + 0.15 * ratio

    q_tokens = set(q_norm.split())
    t_tokens = set(t_norm.split())
    if not q_tokens or not t_tokens:
        return 0.0

    # Token coverage: how many query tokens appear inside target tokens
    hit = sum(1 for qt in q_tokens if any(qt in tt or tt in qt for tt in t_tokens))
    coverage = hit / len(q_tokens)
    jaccard = len(q_tokens & t_tokens) / len(q_tokens | t_tokens)
    return round(0.65 * coverage + 0.15 * jaccard, 4)


@dataclass(frozen=True)
class ResolutionResult:
    matched: dict[str, Any] | None
    candidates: list[dict[str, Any]]
    status: str  # "matched" | "not_found" | "ambiguous"
    message: str


def resolve_named_item(
    query: str,
    items: list[dict[str, Any]],
    *,
    name_key: str = "name",
    min_score: float = 0.50,
    ambiguity_margin: float = 0.05,
) -> ResolutionResult:
    """Resolve a user query against Discord objects (categories, channels, or threads)."""
    scored: list[tuple[float, dict[str, Any]]] = []
    for item in items:
        score = match_score(query, str(item.get(name_key, "")))
        if score >= min_score:
            scored.append((score, item))

    if not scored:
        return ResolutionResult(
            matched=None,
            candidates=items[:10],
            status="not_found",
            message=f"'{query}'와(과) 일치하는 대상을 찾지 못했습니다.",
        )

    scored.sort(key=lambda pair: pair[0], reverse=True)
    top_score, top_item = scored[0]

    if len(scored) > 1 and (top_score - scored[1][0]) < ambiguity_margin and top_score < 0.99:
        close_candidates = [item for sc, item in scored[:5] if (top_score - sc) < ambiguity_margin]
        return ResolutionResult(
            matched=None,
            candidates=close_candidates,
            status="ambiguous",
            message=f"'{query}'에 해당하는 후보가 여러 개입니다. 정확한 이름을 지정해 주세요.",
        )

    return ResolutionResult(
        matched=top_item,
        candidates=[item for _, item in scored[:5]],
        status="matched",
        message=f"'{top_item.get(name_key)}'로 매칭되었습니다.",
    )
