"""Discord UX formatter: Thread-First Native Markdown + optional Embed cards.

Key UX/UI features:
- Native Markdown rendering (`#`, `##`, `>`, checklists, `[title](<url>)`) for full-width
  mobile/desktop readability and easy copy-paste.
- Smart heading/paragraph-aware chunking under Discord's 2,000-char message limit.
- Link preview spam suppression (`<url>` wrapping + Discord SUPPRESS_EMBEDS flag).
- Standardized thread naming matching `YYYY MM DD <주제>` convention.
- Strict 6,000-char budget enforcement for optional Embed cards + `.md` attachment for tables.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from .schemas import SourceItem, SummaryPayload, THEME_BADGES, THEME_COLORS

# Discord API hard limits
MAX_MESSAGE_CONTENT = 1950  # Safe buffer under Discord's 2,000-char limit
MAX_THREAD_NAME = 100
MAX_EMBED_TITLE = 256
MAX_EMBED_DESCRIPTION = 4096
MAX_FIELD_NAME = 256
MAX_FIELD_VALUE = 1024
MAX_FIELDS_PER_EMBED = 25
MAX_FOOTER_TEXT = 2048
MAX_AUTHOR_NAME = 256
MAX_COMBINED_EMBED_CHARS = 5800
MAX_EMBEDS_PER_MESSAGE = 10


def _truncate(text: str, limit: int) -> str:
    text = text.strip()
    if len(text) <= limit:
        return text
    return text[: max(limit - 1, 1)].rstrip() + "…"


def format_thread_name(title: str, *, include_date_prefix: bool = True) -> str:
    """Format thread title using the user's `YYYY MM DD <주제>` convention if no date prefix exists."""
    cleaned = title.strip()
    # If user already provided a date like "2026 12 27 ..." or "26 12 22 ...", keep as-is
    if not include_date_prefix or (len(cleaned) >= 8 and cleaned[:2].isdigit() and " " in cleaned[:10]):
        return _truncate(cleaned, MAX_THREAD_NAME)
    today = datetime.now().strftime("%Y %m %d")
    if cleaned.startswith("<") and cleaned.endswith(">"):
        candidate = f"{today} {cleaned}"
    else:
        candidate = f"{today} <{cleaned}>"
    return _truncate(candidate, MAX_THREAD_NAME)


def _format_source_md(sources: list[SourceItem], *, suppress_previews: bool = True) -> list[str]:
    lines: list[str] = []
    for idx, src in enumerate(sources, start=1):
        safe_title = src.title.replace("[", "(").replace("]", ")")
        url_part = f"<{src.url}>" if suppress_previews else src.url
        entry = f"{idx}. [{safe_title}]({url_part})"
        if src.note:
            entry += f" — {src.note}"
        lines.append(entry)
    return lines


def split_markdown_chunks(text: str, limit: int = MAX_MESSAGE_CONTENT) -> list[str]:
    """Split Markdown text into Discord-safe chunks (< 2,000 chars) without breaking code blocks or lines."""
    text = text.strip()
    if not text:
        return []
    if len(text) <= limit:
        return [text]

    blocks = text.split("\n\n")
    chunks: list[str] = []
    current = ""

    for block in blocks:
        block = block.strip()
        if not block:
            continue
        candidate = f"{current}\n\n{block}" if current else block
        if len(candidate) <= limit:
            current = candidate
            continue

        if current:
            chunks.append(current)
            current = ""

        # If a single block itself exceeds limit, split by single newlines
        if len(block) <= limit:
            current = block
        else:
            for line in block.splitlines():
                line = line.rstrip()
                if len(line) > limit:
                    # Hard-wrap exceptionally long single line
                    for i in range(0, len(line), limit):
                        part = line[i : i + limit]
                        if current:
                            chunks.append(current)
                            current = ""
                        chunks.append(part)
                    continue
                line_cand = f"{current}\n{line}" if current else line
                if len(line_cand) <= limit:
                    current = line_cand
                else:
                    if current:
                        chunks.append(current)
                    current = line

    if current:
        chunks.append(current)
    return chunks


def _format_prompt_block(user_prompt: str | None) -> str | None:
    raw = (user_prompt or "").strip()
    if not raw:
        return None
    quoted = "\n".join(f"> {line}" for line in raw.splitlines())
    return f"`<prompt>`\n{quoted}"


def build_markdown_messages(
    payload: SummaryPayload,
    *,
    target_path: str,
    suppress_link_previews: bool = True,
) -> list[str]:
    """Render a SummaryPayload into clean, scannable native Discord Markdown chunks."""
    today_str = datetime.now().strftime("%Y-%m-%d %H:%M")
    author_prefix = f"✍️ 작성자 : {payload.author_name.strip()} · " if payload.author_name else ""
    footer_line = f"-# {author_prefix}AI: {payload.origin_ai} · {target_path} · {today_str}"
    prompt_block = _format_prompt_block(payload.user_prompt)

    if payload.body_markdown and payload.body_markdown.strip():
        parts = []
        if prompt_block:
            parts.append(prompt_block)
        parts.append(payload.body_markdown.strip())
        if payload.sources:
            src_lines = "\n".join(
                _format_source_md(payload.sources, suppress_previews=suppress_link_previews)
            )
            parts.append(f"### 📚 원본 출처\n{src_lines}")
        parts.append(footer_line)
        return split_markdown_chunks("\n\n".join(parts), limit=MAX_MESSAGE_CONTENT)

    badge = THEME_BADGES.get(payload.theme, "📝 요약")
    parts: list[str] = []
    if prompt_block:
        parts.append(prompt_block)
    parts.extend([
        f"## {badge} | {payload.title}",
        f"> {payload.tldr.strip()}",
    ])

    if payload.key_points:
        bullets = "\n".join(f"- {item.strip()}" for item in payload.key_points if item.strip())
        parts.append(f"### 📌 핵심 포인트\n{bullets}")

    if payload.decisions:
        bullets = "\n".join(f"- {item.strip()}" for item in payload.decisions if item.strip())
        parts.append(f"### 🎯 결정 사항\n{bullets}")

    if payload.action_items:
        bullets = "\n".join(f"- [ ] {item.strip()}" for item in payload.action_items if item.strip())
        parts.append(f"### ✅ 다음 할 일\n{bullets}")

    for extra in payload.extra_sections:
        bullets = "\n".join(f"- {item.strip()}" for item in extra.items if item.strip())
        parts.append(f"### 📊 {extra.heading}\n{bullets}")

    if payload.sources:
        src_lines = "\n".join(
            _format_source_md(payload.sources, suppress_previews=suppress_link_previews)
        )
        parts.append(f"### 📚 원본 출처\n{src_lines}")

    parts.append(footer_line)

    full_md = "\n\n".join(parts)
    return split_markdown_chunks(full_md, limit=MAX_MESSAGE_CONTENT)


def build_thread_anchor_embed(
    payload: SummaryPayload,
    *,
    bot_label: str,
    target_path: str,
) -> dict[str, Any]:
    """Build a compact index/anchor Embed posted in the parent channel before opening a thread."""
    badge = THEME_BADGES.get(payload.theme, "📝 요약")
    color = THEME_COLORS.get(payload.theme, 0x5865F2)
    meta_bits = []
    if payload.author_name:
        meta_bits.append(f"✍️ {payload.author_name.strip()}")
    if payload.key_points:
        meta_bits.append(f"핵심 {len(payload.key_points)}건")
    if payload.action_items:
        meta_bits.append(f"할 일 {len(payload.action_items)}건")
    if payload.sources:
        meta_bits.append(f"출처 {len(payload.sources)}건")
    meta_line = " · ".join(meta_bits) if meta_bits else "상세 내용은 스레드 확인"

    preview_line = payload.tldr.strip()
    if not preview_line and payload.body_markdown:
        for line in payload.body_markdown.splitlines():
            if line.strip():
                preview_line = line.strip()
                break
    preview_line = preview_line or payload.title

    return {
        "author": {"name": _truncate(f"{bot_label} · {badge}", MAX_AUTHOR_NAME)},
        "title": _truncate(payload.title, MAX_EMBED_TITLE),
        "description": _truncate(f"> {preview_line}\n\n🧵 **상세 정리 및 출처는 아래 스레드에서 확인하세요.**", MAX_EMBED_DESCRIPTION),
        "color": color,
        "footer": {"text": _truncate(f"{meta_line}  |  {payload.origin_ai}  |  {target_path}", MAX_FOOTER_TEXT)},
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


def _pack_bullet_chunks(items: list[str], prefix: str = "• ", limit: int = MAX_FIELD_VALUE) -> list[str]:
    chunks: list[str] = []
    current_lines: list[str] = []
    current_len = 0

    for raw in items:
        item = raw.strip()
        if not item:
            continue
        line = f"{prefix}{item}"
        if len(line) > limit:
            line = _truncate(line, limit)

        added_len = len(line) + (1 if current_lines else 0)
        if current_lines and current_len + added_len > limit:
            chunks.append("\n".join(current_lines))
            current_lines = [line]
            current_len = len(line)
        else:
            current_lines.append(line)
            current_len += added_len

    if current_lines:
        chunks.append("\n".join(current_lines))
    return chunks


def embed_char_count(embed: dict[str, Any]) -> int:
    total = 0
    total += len(embed.get("title", ""))
    total += len(embed.get("description", ""))
    total += len(embed.get("footer", {}).get("text", ""))
    total += len(embed.get("author", {}).get("name", ""))
    for field in embed.get("fields", []):
        total += len(field.get("name", ""))
        total += len(field.get("value", ""))
    return total


def build_markdown_attachment(payload: SummaryPayload) -> tuple[str, bytes] | None:
    """Build an optional .md file attachment (Discord renders Markdown tables natively in previews)."""
    if not payload.full_markdown_report or not payload.full_markdown_report.strip():
        return None
    safe_slug = "".join(
        ch if (ch.isalnum() or ch in {"-", "_"}) else "_"
        for ch in payload.title[:40].strip()
    ).strip("_") or "summary_report"
    md_body = payload.full_markdown_report.strip()
    if payload.sources and "## 원본 출처" not in md_body:
        md_body += "\n\n## 원본 출처\n" + "\n".join(
            f"- [{s.title}]({s.url})" + (f" — {s.note}" if s.note else "")
            for s in payload.sources
        )
    return (f"{safe_slug}.md", md_body.encode("utf-8"))


@dataclass(frozen=True)
class FormattedDiscordPost:
    embeds: list[dict[str, Any]]
    total_embed_chars: int
    markdown_messages: list[str]
    markdown_attachment: tuple[str, bytes] | None


def build_summary_post(
    payload: SummaryPayload,
    *,
    bot_label: str,
    target_path: str,
) -> FormattedDiscordPost:
    """Build both native Markdown chunks and Embed fallback (+ optional .md report attachment)."""
    badge = THEME_BADGES.get(payload.theme, "📝 요약")
    color = THEME_COLORS.get(payload.theme, 0x5865F2)
    now_iso = datetime.now(timezone.utc).isoformat()

    author_name = _truncate(f"{bot_label} · {badge}", MAX_AUTHOR_NAME)
    title = _truncate(payload.title, MAX_EMBED_TITLE)
    description = _truncate(f"> {payload.tldr.strip()}", MAX_EMBED_DESCRIPTION)
    footer_text = _truncate(
        f"Source: {payload.origin_ai}  |  Target: {target_path}",
        MAX_FOOTER_TEXT,
    )

    all_fields: list[dict[str, Any]] = []

    def add_section_fields(heading: str, items: list[str], prefix: str = "• ") -> None:
        chunks = _pack_bullet_chunks(items, prefix=prefix)
        for idx, chunk in enumerate(chunks):
            name = heading if idx == 0 else f"{heading} ({idx + 1})"
            all_fields.append(
                {
                    "name": _truncate(name, MAX_FIELD_NAME),
                    "value": chunk,
                    "inline": False,
                }
            )

    if payload.key_points:
        add_section_fields("📌 핵심 포인트", payload.key_points, prefix="• ")
    if payload.decisions:
        add_section_fields("🎯 결정 사항", payload.decisions, prefix="▸ ")
    if payload.action_items:
        add_section_fields("✅ 다음 할 일", payload.action_items, prefix="☐ ")
    for extra in payload.extra_sections:
        add_section_fields(f"📊 {extra.heading}", extra.items, prefix="• ")
    if payload.sources:
        add_section_fields(
            "📚 원본 출처",
            _format_source_md(payload.sources, suppress_previews=False),
            prefix="",
        )

    embeds: list[dict[str, Any]] = []
    primary: dict[str, Any] = {
        "author": {"name": author_name},
        "title": title,
        "description": description,
        "color": color,
        "fields": [],
    }
    current = primary
    combined_chars = embed_char_count(primary) + len(footer_text)

    for field in all_fields:
        field_chars = len(field["name"]) + len(field["value"])
        if (combined_chars + field_chars) > MAX_COMBINED_EMBED_CHARS:
            break
        if len(current["fields"]) >= MAX_FIELDS_PER_EMBED:
            embeds.append(current)
            if len(embeds) >= MAX_EMBEDS_PER_MESSAGE:
                break
            current = {
                "title": _truncate(f"{title} (계속)", MAX_EMBED_TITLE),
                "color": color,
                "fields": [],
            }
            combined_chars += embed_char_count(current)
        current["fields"].append(field)
        combined_chars += field_chars

    if current not in embeds:
        embeds.append(current)

    embeds[-1]["footer"] = {"text": footer_text}
    embeds[-1]["timestamp"] = now_iso

    md_messages = build_markdown_messages(payload, target_path=target_path)
    md_attachment = build_markdown_attachment(payload)
    total_chars = sum(embed_char_count(e) for e in embeds)

    return FormattedDiscordPost(
        embeds=embeds,
        total_embed_chars=total_chars,
        markdown_messages=md_messages,
        markdown_attachment=md_attachment,
    )
