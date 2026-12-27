"""Quick live verification & network diagnostic script for makesth Discord Bot."""

from __future__ import annotations

import asyncio
import socket
import sys
import urllib.request

from makesth.config import Settings
from makesth.discord_client import DiscordAPIError, DiscordClient
from makesth.server import _organize_channel_tree


def _diagnose_network() -> None:
    print("\n[네트워크 진단]")
    try:
        infos = socket.getaddrinfo("discord.com", 443, type=socket.SOCK_STREAM)
        ips = sorted({info[4][0] for info in infos})
        print(f" - DNS 조회 성공 (discord.com): {', '.join(ips[:4])}")
    except Exception as exc:
        print(f" - DNS 조회 실패: {exc}")
        return

    try:
        with socket.create_connection(("discord.com", 443), timeout=5):
            print(" - TCP 443 연결 성공 (discord.com)")
    except Exception as exc:
        print(f" - TCP 443 연결 실패: {exc}")

    try:
        proxies = urllib.request.getproxies()
        print(f" - 감지된 시스템 프록시: {proxies or '없음'}")
    except Exception:
        pass


async def main() -> int:
    try:
        settings = Settings.from_env()
    except ValueError as exc:
        print(f"[설정 필요] {exc}")
        print("-> env.local 파일에 DISCORD_BOT_TOKEN과 DISCORD_GUILD_ID를 입력한 뒤 다시 실행해 주세요.")
        return 1

    client = DiscordClient(settings)
    try:
        raw = await client.get_guild_channels()
    except DiscordAPIError as exc:
        print(f"[Discord API 오류] {exc}")
        print("-> 봇 토큰, 서버 ID, 그리고 봇이 서버에 초대되었는지 확인해 주세요.")
        return 1
    except Exception as exc:
        print(f"[네트워크 연결 오류] {type(exc).__name__}: {exc}")
        _diagnose_network()
        print("\n-> 위 진단 결과에서 TCP 443이 실패하면, Windows 방화벽 또는 사용 중인 인터넷/와이파이가 Python의 discord.com 접속을 막고 있을 가능성이 높습니다.")
        return 1

    categories, channels = _organize_channel_tree(raw)
    print(f"\n[연결 성공] 서버 ID {settings.guild_id}에서 카테고리 {len(categories)}개, 채널 {len(channels)}개를 찾았습니다:\n")
    for cat in categories:
        print(f"📁 {cat['name']}")
        for ch in channels:
            if ch.get("parent_id") == cat["id"]:
                print(f"   └─ #{ch['name']}")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
