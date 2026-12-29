"""FastMCP server exposing bidirectional Discord tools for makesth.

Default UX/UI pattern:
- Thread-First + Native Markdown (`post_mode="thread_markdown"`):
  1. Posts a compact index card in the parent channel so the feed stays clean and scannable.
  2. Automatically creates a dated thread (`YYYY MM DD <주제>`) anchored to that card
     (or reuses an existing thread if `thread_name` matches one).
  3. Posts structured native Markdown messages inside the thread (auto-chunked < 2,000 chars,
     link-preview spam suppressed) + optional `.md` attachment for Markdown tables/full reports.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Literal

try:
    from mcp.server.mcpserver import MCPServer
except ImportError:
    from mcp.server.fastmcp import FastMCP as MCPServer
from mcp.types import ToolAnnotations
from pydantic import StrictBool

from . import workspace
from .config import Settings
from .discord_client import (
    CHANNEL_TYPE_GUILD_CATEGORY,
    DiscordClient,
    READABLE_CHANNEL_TYPES,
)
from .formatter import (
    build_summary_post,
    build_thread_anchor_embed,
    format_thread_name,
)
from .matcher import resolve_named_item
from .schemas import SourceItem, SummaryPayload, SummarySection, ThemeType

PostMode = Literal["thread_markdown", "markdown", "embed"]

mcp = MCPServer(
    "makesth",
    instructions=(
        "Discord plugin for reading channels/threads, posting Markdown summaries, reports "
        "and files, and previewing or creating categories and text channels."
    ),
)

_URL_RE = re.compile(r"https?://[^\s<>()\"']+")


def _client() -> DiscordClient:
    return DiscordClient(Settings.from_env())


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, idempotentHint=True, openWorldHint=True))
async def check_permissions(category: str | None = None) -> dict[str, Any]:
    """Check bot permissions in this guild and optionally an exact, visible category."""
    return await workspace.check_permissions(_client, category)


_CREATE_HINTS = ToolAnnotations(
    readOnlyHint=False, destructiveHint=False, idempotentHint=False, openWorldHint=True
)


@mcp.tool(annotations=_CREATE_HINTS)
async def create_category(category: str, dry_run: StrictBool = True) -> dict[str, Any]:
    """Preview creation or reuse of one exact Discord category. Use dry_run=false only when authorized."""
    return await workspace.create(_client, category, [], dry_run, mode="category")


@mcp.tool(annotations=_CREATE_HINTS)
async def create_channel(category: str, channel: str, dry_run: StrictBool = True) -> dict[str, Any]:
    """Preview a text channel under one existing category. Use dry_run=false only when authorized."""
    return await workspace.create(_client, category, [channel], dry_run, mode="channel")


@mcp.tool(annotations=_CREATE_HINTS)
async def create_workspace(category: str, channels: list[str], dry_run: StrictBool = True) -> dict[str, Any]:
    """Preview a category and 1–50 text channels. Reuse exact matches visible to the bot.

    Use dry_run=false only when authorized. After partial completion, preview again before retrying.
    """
    return await workspace.create(_client, category, channels, dry_run, mode="workspace")


def _organize_channel_tree(raw_channels: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    categories = [c for c in raw_channels if c.get("type") == CHANNEL_TYPE_GUILD_CATEGORY]
    categories.sort(key=lambda c: c.get("position", 0))
    cat_map = {c["id"]: c["name"] for c in categories}

    channels = [c for c in raw_channels if c.get("type") in READABLE_CHANNEL_TYPES]
    channels.sort(key=lambda c: (c.get("parent_id") or "", c.get("position", 0)))
    for ch in channels:
        ch["category_name"] = cat_map.get(ch.get("parent_id"), "(카테고리 없음)")
    return categories, channels


async def _resolve_channel(
    client: DiscordClient,
    category: str | None,
    channel: str,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    raw = await client.get_guild_channels()
    categories, channels = _organize_channel_tree(raw)

    scoped_channels = channels
    matched_cat_name: str | None = None

    if category and category.strip():
        cat_res = resolve_named_item(category, categories)
        if cat_res.status != "matched" or cat_res.matched is None:
            return None, {
                "ok": False,
                "status": cat_res.status,
                "error": cat_res.message,
                "available_categories": [c["name"] for c in cat_res.candidates],
            }
        matched_cat = cat_res.matched
        matched_cat_name = matched_cat["name"]
        scoped_channels = [c for c in channels if c.get("parent_id") == matched_cat["id"]]

    ch_res = resolve_named_item(channel, scoped_channels)
    if ch_res.status != "matched" or ch_res.matched is None:
        return None, {
            "ok": False,
            "status": ch_res.status,
            "error": ch_res.message,
            "category": matched_cat_name,
            "available_channels": [
                f"{c.get('category_name')} / #{c['name']}" for c in ch_res.candidates
            ],
        }
    return ch_res.matched, None


async def _resolve_thread_in_channel(
    client: DiscordClient,
    channel_id: str,
    thread_name: str,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    active = [t for t in await client.get_active_guild_threads() if t.get("parent_id") == channel_id]
    archived = await client.get_archived_channel_threads(channel_id)
    seen: dict[str, dict[str, Any]] = {}
    for t in active + archived:
        seen[t["id"]] = t
    threads = list(seen.values())

    res = resolve_named_item(thread_name, threads)
    if res.status != "matched" or res.matched is None:
        return None, {
            "ok": False,
            "status": res.status,
            "error": res.message,
            "available_threads": [t["name"] for t in threads[:15]],
        }
    return res.matched, None


@mcp.tool(
    annotations=ToolAnnotations(readOnlyHint=True, idempotentHint=True, openWorldHint=True),
)
async def list_channels() -> dict[str, Any]:
    """List all Discord categories and readable channels in the configured server.

    When to use:
    - Before posting or reading when unsure of exact category or channel names.
    - When the user asks what categories/folders exist in Discord.

    When NOT to use:
    - If category and channel names are already known and you want to act directly.

    Returns:
    - Grouped list of categories and their child text/forum channels.
    """
    client = _client()
    raw = await client.get_guild_channels()
    categories, channels = _organize_channel_tree(raw)

    grouped: list[dict[str, Any]] = []
    for cat in categories:
        children = [
            {"id": ch["id"], "name": ch["name"], "type": ch["type"]}
            for ch in channels
            if ch.get("parent_id") == cat["id"]
        ]
        grouped.append({"category_id": cat["id"], "category_name": cat["name"], "channels": children})

    uncategorized = [
        {"id": ch["id"], "name": ch["name"], "type": ch["type"]}
        for ch in channels
        if not ch.get("parent_id")
    ]
    if uncategorized:
        grouped.append({"category_id": None, "category_name": "(카테고리 없음)", "channels": uncategorized})

    return {"ok": True, "guild_id": client.settings.guild_id, "categories": grouped}


@mcp.tool(
    annotations=ToolAnnotations(readOnlyHint=True, idempotentHint=True, openWorldHint=True),
)
async def list_threads(category: str | None = None, channel: str = "토론") -> dict[str, Any]:
    """List active and archived threads inside a Discord channel.

    When to use:
    - When locating a specific discussion thread (e.g. '2026 12 27 <주제 정하기>').

    When NOT to use:
    - When you only need top-level channel names (use list_channels).

    Returns:
    - Resolved channel info plus active and archived thread lists.
    """
    client = _client()
    matched_ch, err = await _resolve_channel(client, category, channel)
    if err or matched_ch is None:
        return err or {"ok": False, "error": "채널을 찾을 수 없습니다."}

    active = [t for t in await client.get_active_guild_threads() if t.get("parent_id") == matched_ch["id"]]
    archived = await client.get_archived_channel_threads(matched_ch["id"])

    return {
        "ok": True,
        "channel": f"{matched_ch.get('category_name')} / #{matched_ch['name']}",
        "channel_id": matched_ch["id"],
        "active_threads": [{"id": t["id"], "name": t["name"]} for t in active],
        "archived_threads": [{"id": t["id"], "name": t["name"]} for t in archived],
    }


@mcp.tool(
    annotations=ToolAnnotations(readOnlyHint=True, idempotentHint=True, openWorldHint=True),
)
async def read_messages(
    channel: str,
    category: str | None = None,
    thread_name: str | None = None,
    limit: int = 50,
) -> dict[str, Any]:
    """Read recent messages from a Discord channel or a named thread inside it.

    When to use:
    - When reading discussion notes, ideas, or prior messages from Discord so the AI can
      summarize them, collect data, or research further.

    When NOT to use:
    - Do not use to post messages (use post_summary or upload_file).

    Returns:
    - Chronological messages with author, timestamp, content, extracted URLs, and attachments.
    """
    client = _client()
    matched_ch, err = await _resolve_channel(client, category, channel)
    if err or matched_ch is None:
        return err or {"ok": False, "error": "채널을 찾을 수 없습니다."}

    target_id = matched_ch["id"]
    target_label = f"{matched_ch.get('category_name')} / #{matched_ch['name']}"

    if thread_name and thread_name.strip():
        matched_thread, t_err = await _resolve_thread_in_channel(client, matched_ch["id"], thread_name)
        if t_err or matched_thread is None:
            return t_err or {"ok": False, "error": "스레드를 찾을 수 없습니다."}
        target_id = matched_thread["id"]
        target_label += f" > 🧵 {matched_thread['name']}"

    raw_msgs = await client.get_messages(target_id, limit=limit)
    messages: list[dict[str, Any]] = []
    all_urls: list[str] = []

    for m in raw_msgs:
        content = m.get("content", "")
        urls = _URL_RE.findall(content)
        all_urls.extend(urls)
        attachments = [
            {"filename": a.get("filename"), "url": a.get("url"), "size": a.get("size")}
            for a in m.get("attachments", [])
        ]
        author_obj = m.get("author", {})
        messages.append(
            {
                "id": m.get("id"),
                "author": author_obj.get("global_name") or author_obj.get("username", "unknown"),
                "timestamp": m.get("timestamp"),
                "content": content,
                "urls": urls,
                "attachments": attachments,
            }
        )

    return {
        "ok": True,
        "target": target_label,
        "target_id": target_id,
        "message_count": len(messages),
        "extracted_urls": list(dict.fromkeys(all_urls)),
        "messages": messages,
    }


@mcp.tool(
    annotations=ToolAnnotations(readOnlyHint=False, idempotentHint=False, openWorldHint=True),
)
async def create_thread(
    channel: str,
    thread_name: str,
    category: str | None = None,
    initial_message: str | None = None,
    auto_date_prefix: bool = True,
) -> dict[str, Any]:
    """Create a new public thread in a Discord channel.

    When to use:
    - When opening a fresh topic thread before posting multiple updates.

    When NOT to use:
    - If posting a single structured summary (use post_summary with post_mode='thread_markdown'
      which creates an anchor card + thread + Markdown body in one call).

    Returns:
    - Created thread ID, normalized thread name, and parent channel path.
    """
    client = _client()
    matched_ch, err = await _resolve_channel(client, category, channel)
    if err or matched_ch is None:
        return err or {"ok": False, "error": "채널을 찾을 수 없습니다."}

    final_name = format_thread_name(thread_name, include_date_prefix=auto_date_prefix)
    thread = await client.create_thread(
        matched_ch["id"],
        final_name,
        initial_message=initial_message,
    )
    return {
        "ok": True,
        "channel": f"{matched_ch.get('category_name')} / #{matched_ch['name']}",
        "thread_id": thread["id"],
        "thread_name": thread["name"],
    }


@mcp.tool(
    annotations=ToolAnnotations(readOnlyHint=False, idempotentHint=False, openWorldHint=True),
)
async def post_summary(
    channel: str,
    title: str,
    user_prompt: str | None = None,
    tldr: str = "",
    body_markdown: str | None = None,
    category: str | None = None,
    key_points: list[str] | None = None,
    decisions: list[str] | None = None,
    action_items: list[str] | None = None,
    extra_sections: list[dict[str, Any]] | None = None,
    sources: list[dict[str, Any]] | None = None,
    theme: ThemeType = "summary",
    author_name: str | None = None,
    origin_ai: str = "Gemini",
    post_mode: PostMode = "thread_markdown",
    thread_name: str | None = None,
    full_markdown_report: str | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Post a structured summary or sourced research report to Discord.

    UX/UI Modes (post_mode):
    - 'thread_markdown' (RECOMMENDED DEFAULT): Posts a compact index card in the parent
      channel, automatically creates a dated thread (`YYYY MM DD <주제>`), and writes clean
      native Markdown inside the thread (auto-chunked < 2,000 chars, no link-preview spam).
      If `thread_name` matches an existing thread, posts directly into that thread instead.
    - 'markdown': Posts native Markdown directly into the channel (or matched `thread_name`).
    - 'embed': Posts a single Discord Embed card directly into the channel (or matched `thread_name`).

    When to use:
    - Summarizing chat discussions, posting web-researched data with original source URLs,
      or archiving conclusions/action items.

    When NOT to use:
    - Uploading an existing local binary/data file like CSV or PDF (use upload_file).

    Returns:
    - Delivery status, resolved Discord target path, message IDs, and thread info.
    """
    client = _client()
    matched_ch, err = await _resolve_channel(client, category, channel)
    if err or matched_ch is None:
        return err or {"ok": False, "error": "채널을 찾을 수 없습니다."}

    parsed_sources = [SourceItem(**s) for s in (sources or [])]
    parsed_extra = [SummarySection(**sec) for sec in (extra_sections or [])]
    payload = SummaryPayload(
        title=title,
        user_prompt=user_prompt,
        tldr=tldr,
        body_markdown=body_markdown,
        key_points=key_points or [],
        decisions=decisions or [],
        action_items=action_items or [],
        extra_sections=parsed_extra,
        sources=parsed_sources,
        theme=theme,
        author_name=author_name,
        origin_ai=origin_ai,
        full_markdown_report=full_markdown_report,
    )

    base_path = f"{matched_ch.get('category_name')} / #{matched_ch['name']}"
    desired_thread_name = format_thread_name(thread_name or title)

    # Check if an existing thread matches when thread_name is explicitly given
    existing_thread: dict[str, Any] | None = None
    if thread_name and thread_name.strip():
        existing_thread, _ = await _resolve_thread_in_channel(client, matched_ch["id"], thread_name)

    target_path = (
        f"{base_path} > 🧵 {existing_thread['name']}"
        if existing_thread
        else (f"{base_path} > 🧵 {desired_thread_name}" if post_mode == "thread_markdown" else base_path)
    )

    formatted = build_summary_post(
        payload,
        bot_label=client.settings.bot_label,
        target_path=target_path,
    )

    if dry_run:
        return {
            "ok": True,
            "dry_run": True,
            "post_mode": post_mode,
            "target": target_path,
            "will_create_thread": post_mode == "thread_markdown" and existing_thread is None,
            "markdown_chunk_count": len(formatted.markdown_messages),
            "total_embed_chars": formatted.total_embed_chars,
            "has_markdown_attachment": formatted.markdown_attachment is not None,
            "preview_markdown": formatted.markdown_messages,
        }

    sent_ids: list[str] = []
    created_thread_id: str | None = None

    if post_mode == "thread_markdown":
        if existing_thread is not None:
            dest_id = existing_thread["id"]
        else:
            # 1) Post compact anchor card in parent channel -> 2) Attach dated thread
            anchor_embed = build_thread_anchor_embed(
                payload,
                bot_label=client.settings.bot_label,
                target_path=base_path,
            )
            anchor_msg = await client.post_message(matched_ch["id"], embeds=[anchor_embed])
            sent_ids.append(anchor_msg["id"])
            new_thread = await client.create_thread_from_message(
                matched_ch["id"],
                anchor_msg["id"],
                desired_thread_name,
            )
            dest_id = new_thread["id"]
            created_thread_id = dest_id

        # 3) Post native Markdown chunks inside the thread (attach .md report on last chunk)
        for idx, chunk in enumerate(formatted.markdown_messages):
            is_last = idx == len(formatted.markdown_messages) - 1
            msg = await client.post_message(
                dest_id,
                content=chunk,
                attachment=formatted.markdown_attachment if is_last else None,
                suppress_embeds=True,
            )
            sent_ids.append(msg["id"])

    elif post_mode == "markdown":
        dest_id = existing_thread["id"] if existing_thread else matched_ch["id"]
        for idx, chunk in enumerate(formatted.markdown_messages):
            is_last = idx == len(formatted.markdown_messages) - 1
            msg = await client.post_message(
                dest_id,
                content=chunk,
                attachment=formatted.markdown_attachment if is_last else None,
                suppress_embeds=True,
            )
            sent_ids.append(msg["id"])

    else:  # embed
        dest_id = existing_thread["id"] if existing_thread else matched_ch["id"]
        msg = await client.post_message(
            dest_id,
            embeds=formatted.embeds,
            attachment=formatted.markdown_attachment,
        )
        sent_ids.append(msg["id"])

    return {
        "ok": True,
        "post_mode": post_mode,
        "target": target_path,
        "created_thread_id": created_thread_id,
        "message_ids": sent_ids,
        "markdown_chunk_count": len(formatted.markdown_messages),
        "attached_markdown": formatted.markdown_attachment[0] if formatted.markdown_attachment else None,
        "source_count": len(parsed_sources),
    }


@mcp.tool(
    annotations=ToolAnnotations(readOnlyHint=False, idempotentHint=False, openWorldHint=True),
)
async def upload_file(
    channel: str,
    file_path: str,
    category: str | None = None,
    thread_name: str | None = None,
    title: str | None = None,
    description: str | None = None,
    sources: list[dict[str, Any]] | None = None,
    origin_ai: str = "Gemini",
) -> dict[str, Any]:
    """Upload a local data or report file (CSV, XLSX, PDF, MD, etc.) to Discord with source citations.

    When to use:
    - After collecting data or generating a report file locally and uploading it to
      channels like '# 파일공유📂' or a specific discussion thread.

    When NOT to use:
    - For text-only summaries without a local file (use post_summary instead).

    Returns:
    - Upload status, target path, message ID, and uploaded filename.
    """
    client = _client()
    matched_ch, err = await _resolve_channel(client, category, channel)
    if err or matched_ch is None:
        return err or {"ok": False, "error": "채널을 찾을 수 없습니다."}

    target_id = matched_ch["id"]
    target_path = f"{matched_ch.get('category_name')} / #{matched_ch['name']}"

    if thread_name and thread_name.strip():
        matched_thread, t_err = await _resolve_thread_in_channel(client, matched_ch["id"], thread_name)
        if t_err or matched_thread is None:
            return t_err or {"ok": False, "error": "스레드를 찾을 수 없습니다."}
        target_id = matched_thread["id"]
        target_path += f" > 🧵 {matched_thread['name']}"

    local_path = Path(file_path).expanduser().resolve()
    content_lines = []
    if title:
        content_lines.append(f"### 📎 {title}")
    if description:
        content_lines.append(f"> {description}")
    if sources:
        parsed_sources = [SourceItem(**s) for s in sources]
        content_lines.append("**📚 원본 출처**")
        for idx, s in enumerate(parsed_sources, start=1):
            note = f" — {s.note}" if s.note else ""
            content_lines.append(f"{idx}. [{s.title}](<{s.url}>){note}")
    content_lines.append(f"-# Uploaded via {origin_ai} · {target_path}")

    sent = await client.upload_local_file(
        target_id,
        local_path,
        content="\n".join(content_lines),
        suppress_embeds=True,
    )
    return {
        "ok": True,
        "target": target_path,
        "message_id": sent.get("id"),
        "uploaded_file": local_path.name,
    }


def main() -> None:
    """Entry point for stdio MCP server."""
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
