"""Exact-name, create-only Discord workspace operations for the local MCP server."""

from __future__ import annotations

import asyncio
import unicodedata
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal

from .discord_client import (
    CHANNEL_TYPE_GUILD_CATEGORY as CATEGORY,
    CHANNEL_TYPE_GUILD_TEXT as TEXT,
    DiscordAPIError,
    DiscordClient,
)

ADMINISTRATOR = 1 << 3
MANAGE_CHANNELS = 1 << 4
VIEW_CHANNEL = 1 << 10
REQUIRED = VIEW_CHANNEL | MANAGE_CHANNELS
MAX_CHILDREN = 50
Row = dict[str, Any]
_write_lock = asyncio.Lock()


class WorkspaceError(Exception):
    def __init__(self, status: str, message: str):
        super().__init__(message)
        self.status = status


def _error(exc: Exception) -> Row:
    # Do not echo raw Discord payloads, transport details or configuration values.
    if isinstance(exc, WorkspaceError):
        return {"status": exc.status, "error": str(exc)}
    if isinstance(exc, DiscordAPIError):
        status = {403: "forbidden", 404: "not_found"}.get(exc.status_code, "failed")
        return {"status": status, "error": f"Discord API 요청이 거절됐어요 (HTTP {exc.status_code})."}
    return {"status": "failed", "error": "Discord 응답을 확인하지 못했어요. 다시 실행하기 전에 목록을 확인해 주세요."}


def _normalize(name: str, kind: int) -> str:
    name = unicodedata.normalize("NFC", name.strip())
    return "-".join(name.lower().split()) if kind == TEXT else name


def _name(value: str, kind: int) -> str:
    if not isinstance(value, str) or any(
        c in "/\\" or unicodedata.category(c) in {"Cc", "Cs"} for c in value
    ):
        raise WorkspaceError("invalid_input", "이름에 제어 문자나 슬래시를 사용할 수 없어요.")
    name = _normalize(value, kind)
    if not 1 <= len(name.encode("utf-16-le")) // 2 <= 100:
        raise WorkspaceError("invalid_input", "이름은 UTF-16 기준 1~100자로 입력해 주세요.")
    return name


def _find(scope: list[Row], name: str, kind: int) -> Row | None:
    key = _normalize(name, kind).lower()
    matches = [row for row in scope if _normalize(row["name"], kind).lower() == key]
    if len(matches) > 1 or (matches and matches[0]["type"] != kind):
        raise WorkspaceError("conflict", f"'{name}'과 같은 이름이 여러 개이거나 채널 유형이 달라요.")
    return matches[0] if matches else None


@dataclass(frozen=True)
class Permissions:
    guild_id: str
    bot_id: str
    roles: set[str]
    bits: int

    @classmethod
    async def read(cls, client: DiscordClient) -> Permissions:
        guild_id = client.settings.guild_id
        bot_id = (await client.get_current_user())["id"]
        member = await client.get_guild_member(bot_id)
        assigned = set(member["roles"]) - {guild_id}
        roles = {role["id"]: int(role["permissions"]) for role in await client.get_guild_roles()}
        bits = roles[guild_id]  # @everyone
        for role_id in assigned:
            bits |= roles[role_id]
        return cls(guild_id, bot_id, assigned, bits)

    @property
    def administrator(self) -> bool:
        return bool(self.bits & ADMINISTRATOR)

    @property
    def can_create(self) -> bool:
        return self.administrator or self.bits & REQUIRED == REQUIRED

    def can_create_under(self, parent: Row | None) -> bool:
        if self.administrator or parent is None or not self.can_create:
            return self.can_create
        bits = self.bits
        # Apply @everyone, the union of assigned roles, then the individual member.
        for kind, ids in ((0, {self.guild_id}), (0, self.roles), (1, {self.bot_id})):
            allow = deny = 0
            for overwrite in parent.get("permission_overwrites", []):
                if int(overwrite["type"]) == kind and overwrite["id"] in ids:
                    allow |= int(overwrite.get("allow", 0))
                    deny |= int(overwrite.get("deny", 0))
            bits = (bits & ~deny) | allow
        return bits & REQUIRED == REQUIRED


def _target(name: str, kind: int) -> Row:
    return {"id": None, "name": name, "type": kind, "parent_id": None, "action": "create"}


def _resolve(target: Row, scope: list[Row], guild_id: str, parent_id: str | None = None) -> Row | None:
    """Match within one parent, keeping the ID stable across all subsequent reads."""
    target["parent_id"] = parent_id
    match = _find(scope, target["name"], target["type"])
    if target["id"] is not None and (not match or target["id"] != match["id"]):
        raise WorkspaceError("conflict", f"'{target['name']}'의 ID 또는 위치가 바뀌었어요.")
    if match:
        item_id = match["id"]
        if not isinstance(item_id, str) or not item_id:
            raise WorkspaceError("failed", "Discord 채널 ID를 확인하지 못했어요.")
        if target["action"] == "create":
            target["action"] = "created" if target["id"] else "reuse"
        target.update(id=item_id, name=match["name"])
        if target["type"] == TEXT:
            target.update(url=f"https://discord.com/channels/{guild_id}/{item_id}", mention=f"<#{item_id}>")
    return match


def _category(target: Row, raw: list[Row], guild_id: str, required: bool) -> Row | None:
    roots = [item for item in raw if item.get("parent_id") is None]
    parent = _resolve(target, roots, guild_id)
    if required and not parent:
        raise WorkspaceError("not_found", "볼 수 있는 카테고리 중 이름이 정확히 일치하는 항목이 없어요.")
    return parent


async def check_permissions(client_factory: Callable[[], DiscordClient], category: str | None) -> Row:
    result: Row = {"ok": False, "category": None, "can_create_channel": False}
    try:
        if category is not None:
            category = _name(category, CATEGORY)
        client = client_factory()
        permissions = await Permissions.read(client)
        result.update(
            guild_id=permissions.guild_id,
            bot_id=permissions.bot_id,
            administrator=permissions.administrator,
            manage_channels=permissions.administrator or bool(permissions.bits & MANAGE_CHANNELS),
            view_channel=permissions.administrator or bool(permissions.bits & VIEW_CHANNEL),
            can_create_category=permissions.can_create,
        )
        parent = None
        if category is not None:
            target = _target(category, CATEGORY)
            parent = _category(target, await client.get_guild_channels(), permissions.guild_id, True)
            result["category"] = target
        result.update(ok=True, status="completed", can_create_channel=permissions.can_create_under(parent))
    except Exception as exc:
        result.update(_error(exc))
    return result


def _preflight(raw: list[Row], result: Row, permissions: Permissions, require_category: bool) -> None:
    parent = _category(result["category"], raw, permissions.guild_id, require_category)
    children = [item for item in raw if parent and item.get("parent_id") == parent["id"]]
    for channel in result["channels"]:
        _resolve(channel, children, permissions.guild_id, result["category"]["id"])

    needed = sum(item["action"] == "create" for item in result["channels"])
    if len(children) + needed > MAX_CHILDREN:
        raise WorkspaceError("conflict", "카테고리당 최대 채널 수인 50개를 초과해요.")
    if (not parent and not permissions.can_create) or (needed and not permissions.can_create_under(parent)):
        raise WorkspaceError("forbidden", "서버와 대상 카테고리의 채널 보기 및 채널 관리 권한을 확인해 주세요.")


async def create(
    client_factory: Callable[[], DiscordClient],
    category: str,
    channels: list[str],
    dry_run: bool,
    *,
    mode: Literal["category", "channel", "workspace"],
) -> Row:
    result: Row = {"ok": False, "dry_run": dry_run is not False, "category": None, "channels": []}
    acknowledged = False
    try:
        if type(dry_run) is not bool:
            raise WorkspaceError("invalid_input", "dry_run은 true 또는 false로 입력해 주세요.")
        if mode != "category" and (not isinstance(channels, list) or not 1 <= len(channels) <= MAX_CHILDREN):
            raise WorkspaceError("invalid_input", "채널 이름을 1~50개 입력해 주세요.")
        category = _name(category, CATEGORY)
        names = [_name(name, TEXT) for name in channels]
        if len(names) != len(set(names)):
            raise WorkspaceError("invalid_input", "같은 이름의 채널을 여러 번 요청했어요.")
        result["category"] = _target(category, CATEGORY)
        result["channels"] = [_target(name, TEXT) for name in names]

        # Serialise local calls so two simultaneous requests cannot both plan the same write.
        async with _write_lock:
            client = client_factory()
            permissions = await Permissions.read(client)
            result["guild_id"] = permissions.guild_id
            raw = await client.get_guild_channels()
            _preflight(raw, result, permissions, mode == "channel")
            if dry_run:
                return {**result, "ok": True, "status": "preview"}

            for item in [result["category"], *result["channels"]]:
                if item["action"] != "create":
                    continue
                created = await client.create_guild_channel(item["name"], item["parent_id"])
                acknowledged = True
                item_id = created["id"]
                if (
                    not isinstance(item_id, str) or not item_id
                    or any(row["id"] == item_id for row in raw)
                    or created["type"] != item["type"]
                    or created.get("parent_id") != item["parent_id"]
                    or _normalize(created["name"], item["type"]).lower() != item["name"].lower()
                ):
                    raise WorkspaceError("failed", "생성 응답과 요청이 달라요. Discord 목록을 확인해 주세요.")
                item["id"] = item_id
                # Read back every write before using its ID or creating the next channel.
                raw = await client.get_guild_channels()
                _preflight(raw, result, permissions, True)
            result.update(ok=True, status="completed")
    except Exception as exc:
        result.update(_error(exc))
        if acknowledged:
            result["status"] = "partial"
        for item in [result["category"], *result["channels"]]:
            if item and item["action"] == "create":
                item["action"] = "pending"
    return result
