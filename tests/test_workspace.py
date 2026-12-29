"""Offline Discord REST simulations for the stdio workspace tools."""

from __future__ import annotations

import asyncio
import copy
import urllib.error
from unittest.mock import Mock

import pytest

try:
    from mcp.server.mcpserver.exceptions import ToolError
except ImportError:
    from mcp.server.fastmcp.exceptions import ToolError

from makesth import server
from makesth.config import Settings
from makesth.discord_client import DiscordAPIError, DiscordClient
from makesth.workspace import ADMINISTRATOR, MANAGE_CHANNELS, REQUIRED, VIEW_CHANNEL


def category(**kwargs):
    return {"id": "10", "type": 4, "name": "연구 AI", **kwargs}


def channel(name, **kwargs):
    return {"id": "20", "type": 0, "name": name, "parent_id": "10", **kwargs}


class FakeDiscord(DiscordClient):
    def __init__(self):
        self.settings = Settings("fake-token", "1")
        self.roles = {"1": VIEW_CHANNEL, "2": MANAGE_CHANNELS, "3": 0, "4": ADMINISTRATOR}
        self.raw = []
        self.calls = []
        self.posts = []
        self.fail_at = None

    async def _request(self, method, path, *, json_body=None):
        self.calls.append((method, path))
        if method == "GET":
            resources = {
                "/users/@me": {"id": "5"},
                "/guilds/1/members/5": {"roles": ["2", "3"]},
                "/guilds/1/roles": [{"id": k, "permissions": str(v)} for k, v in self.roles.items()],
                "/guilds/1/channels": self.raw,
            }
            snapshot = copy.deepcopy(resources[path])
            await asyncio.sleep(0)
            return snapshot
        assert method == "POST" and path == "/guilds/1/channels"
        self.posts.append(json_body)
        if len(self.posts) == self.fail_at:
            raise DiscordAPIError(403, "fake-token")
        item = {"id": str(100 + len(self.posts)), **json_body}
        self.raw.append(item)
        return item.copy()


@pytest.fixture
def discord(monkeypatch):
    client = FakeDiscord()
    monkeypatch.setattr(server, "_client", lambda: client)
    return client


async def test_preview_normalizes_without_fuzzy_reuse(discord):
    discord.raw = [category(name="연구 AI📌"), channel("봇🤖"), channel("qa", parent_id=None)]
    result = await server.create_workspace("  연구 AI ", ["  QA  자료  ", "봇", "가"])
    assert result["ok"] and result["status"] == "preview" and result["dry_run"]
    assert result["category"]["name"] == "연구 AI"
    assert result["category"]["action"] == "create"
    assert [ch["name"] for ch in result["channels"]] == ["qa-자료", "봇", "가"]
    assert all(ch["action"] == "create" and ch["id"] is None for ch in result["channels"])
    assert not discord.posts


async def test_existing_category_required_and_names_scoped(discord):
    discord.raw = [category(), channel("봇🤖"), channel("봇", parent_id="11", id="21")]
    missing = await server.create_channel("연구", "봇", False)
    assert missing["status"] == "not_found" and not discord.posts
    assert (await server.check_permissions("연구"))["status"] == "not_found"
    preview = await server.create_channel("연구 ai", "봇")
    assert preview["category"]["id"] == "10"
    assert preview["channels"][0]["action"] == "create" and not discord.posts
    result = await server.create_channel("연구 ai", "봇", False)
    assert result["ok"] and result["category"]["action"] == "reuse"
    assert discord.posts == [{"name": "봇", "type": 0, "parent_id": "10"}]


async def test_reuse_keeps_existing_display_names_on_subsequent_reads(discord):
    discord.raw = [category(name=" 가 "), channel("Q A")]
    result = await server.create_workspace("가", ["q-a", "새 채널"], False)
    assert result["ok"] and result["category"]["action"] == "reuse"
    assert result["channels"][0]["name"] == "Q A" and len(discord.posts) == 1


async def test_partial_creation_then_resume_and_reuse(discord):
    discord.fail_at = 3
    first = await server.create_workspace("연구 AI", ["봇🤖", "Q A", "공유"], False)
    assert not first["ok"] and first["status"] == "partial"
    assert "fake-token" not in str(first)
    assert first["category"]["action"] == "created"
    assert [ch["action"] for ch in first["channels"]] == ["created", "pending", "pending"]
    assert first["channels"][0]["mention"] == "<#102>"
    assert first["channels"][0]["url"] == "https://discord.com/channels/1/102"
    assert discord.posts == [
        {"type": 4, "name": "연구 AI"},
        {"type": 0, "name": "봇🤖", "parent_id": "101"},
        {"type": 0, "name": "q-a", "parent_id": "101"},
    ]
    resumed = await server.create_workspace("연구 ai", ["봇🤖", "q-a", "공유"], False)
    assert resumed["ok"] and resumed["status"] == "completed"
    assert resumed["category"]["action"] == "reuse"
    assert [ch["action"] for ch in resumed["channels"]] == ["reuse", "created", "created"]
    assert discord.calls[-1] == ("GET", "/guilds/1/channels")
    discord.roles["2"] = 0
    existing = await server.create_workspace("연구 AI", ["봇🤖", "공유"], False)
    assert existing["ok"] and all(ch["action"] == "reuse" for ch in existing["channels"])
    assert len(discord.posts) == 5


@pytest.mark.parametrize("roles", [{"1": 0}, {"2": 0}])
async def test_guild_permissions_gate_only_mutations(discord, roles):
    discord.roles.update(roles)
    check = await server.check_permissions()
    assert check["ok"] and check["guild_id"] == "1" and check["bot_id"] == "5"
    assert not check["administrator"] and not check["can_create_channel"] and not check["can_create_category"]
    assert (await server.create_category("신규", False))["status"] == "forbidden"
    assert not discord.posts


async def test_overwrites_role_union_member_priority_and_administrator(discord):
    deny_member = {"id": "5", "type": 1, "deny": str(VIEW_CHANNEL)}
    overrides = [
        {"id": "1", "type": 0, "deny": str(REQUIRED)},
        {"id": "3", "type": 0, "allow": str(REQUIRED)},
        {"id": "2", "type": 0, "deny": str(MANAGE_CHANNELS)},
    ]
    discord.raw = [category(permission_overwrites=overrides)]
    assert (await server.check_permissions("연구 AI"))["can_create_channel"]
    overrides.insert(0, deny_member)
    check = await server.check_permissions("연구 AI")
    assert check["manage_channels"] and check["can_create_category"] and not check["can_create_channel"]
    assert (await server.create_channel("연구 AI", "새 채널", False))["status"] == "forbidden"
    assert not discord.posts
    discord.roles["2"] = ADMINISTRATOR
    check = await server.check_permissions("연구 AI")
    assert check["administrator"] and check["manage_channels"] and check["can_create_channel"]
    assert (await server.create_channel("연구 AI", "새 채널", False))["ok"]


@pytest.mark.parametrize("raw", [
    [category(), category(id="11", name="연구 ai")],
    [channel("연구 AI", parent_id=None)],
    [category(), channel("Q A", type=2)],
    [category(), channel("q-a"), channel("Q A", id="21")],
])
async def test_preflight_blocks_entire_batch_on_conflict(discord, raw):
    discord.raw = raw
    result = await server.create_workspace("연구 AI", ["먼저", "q-a"], False)
    assert result["status"] == "conflict" and not discord.posts


async def test_capacity_counts_all_types_and_only_new_channels(discord):
    discord.raw = [category(), channel("기존")] + [
        channel(str(i), id=str(i + 500), type=2) for i in range(48)
    ]
    excess = await server.create_workspace("연구 AI", ["기존", "신규", "추가"], False)
    assert excess["status"] == "conflict" and not discord.posts
    assert (await server.create_workspace("연구 AI", ["기존", "신규"], False))["ok"]
    assert len(discord.posts) == 1


@pytest.mark.parametrize("names", [
    [], ["a"] * 51, ["Q A", "q-a"], ["가", "가"], ["  "], ["a/b"], ["a\\b"],
    ["\n테스트"], ["a\x7f"], ["🤖" * 51], [None], "abc", None,
])
async def test_invalid_names_rejected_before_io(discord, names):
    assert (await server.create_workspace("테스트", names, False))["status"] == "invalid_input"
    assert not discord.calls


@pytest.mark.parametrize("dry_run", [None, 0, "false", "0"])
async def test_only_explicit_false_allows_writes(discord, dry_run):
    assert (await server.create_category("신규", dry_run))["status"] == "invalid_input"
    with pytest.raises(ToolError, match="dry_run"):
        await server.mcp.call_tool("create_category", {"category": "신규", "dry_run": dry_run})
    assert not discord.calls


async def test_mcp_registration_and_consent(discord):
    tools = {tool.name for tool in await server.mcp.list_tools()}
    assert {
        "check_permissions", "create_category", "create_channel", "create_workspace",
        "list_channels", "list_threads", "read_messages", "create_thread", "post_summary", "upload_file",
    } <= tools
    args = {"category": "팀", "channels": ["봇"]}
    await server.mcp.call_tool("create_workspace", args)
    assert not discord.posts
    await server.mcp.call_tool("create_workspace", {**args, "dry_run": False})
    assert len(discord.posts) == 2


@pytest.mark.parametrize("changed", [
    {"id": "999"}, {"name": "changed"}, {"type": 2}, {"parent_id": "11"},
])
async def test_readback_stops_if_created_child_changed(discord, monkeypatch, changed):
    discord.raw = [category()]
    original = discord.get_guild_channels

    async def stale_read():
        raw = await original()
        if discord.posts:
            raw[-1].update(changed)
        return raw

    monkeypatch.setattr(discord, "get_guild_channels", stale_read)
    result = await server.create_workspace("연구 AI", ["첫 번째", "두 번째"], False)
    assert not result["ok"] and result["status"] == "partial"
    assert result["channels"][1]["action"] == "pending" and len(discord.posts) == 1


async def test_simultaneous_writes_recheck_before_creating(discord):
    first, second = await asyncio.gather(*(server.create_category("🤖" * 50, False) for _ in range(2)))
    assert first["ok"] and second["ok"] and len(discord.posts) == 1


async def test_no_post_fallback_on_uncertain_network_result(monkeypatch):
    client = DiscordClient(Settings("fake-token", "1"))
    urlopen = Mock(side_effect=urllib.error.URLError("connection reset"))
    curl = Mock(return_value=(200, b"[]"))
    monkeypatch.setattr("urllib.request.urlopen", urlopen)
    monkeypatch.setattr(client, "_curl_http", curl)
    with pytest.raises(urllib.error.URLError):
        await client.create_guild_channel("신규")
    urlopen.assert_called_once()
    curl.assert_not_called()
    # GET can still use the original fallback. Select that transport before a later POST.
    assert await client.get_guild_channels() == []
    curl.side_effect = TimeoutError()
    with pytest.raises(TimeoutError):
        await client.create_guild_channel("테스트", "50")
    assert urlopen.call_count == 2 and curl.call_count == 2
