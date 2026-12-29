"""Discord REST v10 API client with stdlib urllib.request + Windows native curl.exe Schannel fallback."""

from __future__ import annotations

import asyncio
import json
import mimetypes
import shutil
import ssl
import subprocess
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

from .config import Settings

DISCORD_API_BASE = "https://discord.com/api/v10"

# Discord channel type constants
CHANNEL_TYPE_GUILD_TEXT = 0
CHANNEL_TYPE_GUILD_CATEGORY = 4
CHANNEL_TYPE_GUILD_ANNOUNCEMENT = 5
CHANNEL_TYPE_PUBLIC_THREAD = 11
CHANNEL_TYPE_PRIVATE_THREAD = 12
CHANNEL_TYPE_GUILD_FORUM = 15

# Discord message flags
FLAG_SUPPRESS_EMBEDS = 1 << 2  # 4: Prevents noisy auto-OG previews for citation URLs

READABLE_CHANNEL_TYPES = {
    CHANNEL_TYPE_GUILD_TEXT,
    CHANNEL_TYPE_GUILD_ANNOUNCEMENT,
    CHANNEL_TYPE_GUILD_FORUM,
}


class DiscordAPIError(RuntimeError):
    """Raised when Discord REST API returns a non-success response."""

    def __init__(self, status_code: int, message: str, code: int | None = None) -> None:
        super().__init__(f"Discord API error ({status_code}, code={code}): {message}")
        self.status_code = status_code
        self.code = code


def _encode_multipart(
    fields: dict[str, str],
    file_field: str,
    filename: str,
    file_bytes: bytes,
    content_type: str,
) -> tuple[bytes, str]:
    boundary = f"----makesth{uuid.uuid4().hex}"
    chunks: list[bytes] = []

    for name, value in fields.items():
        chunks.append(f"--{boundary}\r\n".encode("utf-8"))
        chunks.append(f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode("utf-8"))
        chunks.append(value.encode("utf-8"))
        chunks.append(b"\r\n")

    safe_filename = filename.replace('"', "_")
    chunks.append(f"--{boundary}\r\n".encode("utf-8"))
    chunks.append(
        f'Content-Disposition: form-data; name="{file_field}"; filename="{safe_filename}"\r\n'.encode("utf-8")
    )
    chunks.append(f"Content-Type: {content_type}\r\n\r\n".encode("utf-8"))
    chunks.append(file_bytes)
    chunks.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))

    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


class DiscordClient:
    """Lightweight async-wrapped REST client for makesth MCP tools (no Gateway daemon needed)."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self._base_headers = {
            "Authorization": f"Bot {settings.bot_token}",
            "User-Agent": "DiscordBot (https://github.com/makesth, 0.1.0)",
            "Accept": "application/json",
        }
        self._ssl_ctx = ssl.create_default_context()
        self._prefer_curl_for_creation = False

    def _curl_http(
        self,
        method: str,
        url: str,
        headers: dict[str, str],
        body: bytes | None,
    ) -> tuple[int, bytes]:
        """Fallback using OS curl (Windows Schannel TLS) when Python OpenSSL hits WinError 10035."""
        curl_bin = shutil.which("curl.exe") or shutil.which("curl")
        if not curl_bin:
            raise RuntimeError("curl executable not found for TLS fallback")

        tmp_body_path: Path | None = None
        try:
            config_lines = [
                f'url = "{url}"',
                f'request = "{method}"',
                f"max-time = {int(self.settings.api_timeout)}",
                "silent",
                "show-error",
            ]
            for k, v in headers.items():
                safe_v = v.replace("\\", "\\\\").replace('"', '\\"')
                config_lines.append(f'header = "{k}: {safe_v}"')

            if body is not None:
                with tempfile.NamedTemporaryFile(delete=False) as tf:
                    tf.write(body)
                    tmp_body_path = Path(tf.name)
                safe_path = str(tmp_body_path).replace("\\", "\\\\")
                config_lines.append(f'data-binary = "@{safe_path}"')

            sentinel = "__MAKESTH_HTTP_STATUS__:"
            proc = subprocess.run(
                [curl_bin, "-K", "-", "-w", f"\n{sentinel}%{{http_code}}"],
                input=("\n".join(config_lines) + "\n").encode("utf-8"),
                capture_output=True,
                check=False,
            )
            if proc.returncode != 0:
                stderr_text = proc.stderr.decode("utf-8", errors="replace").strip()
                raise RuntimeError(f"curl fallback failed (exit {proc.returncode}): {stderr_text}")

            marker = f"\n{sentinel}".encode("utf-8")
            idx = proc.stdout.rfind(marker)
            if idx == -1:
                raise RuntimeError("curl fallback did not return an HTTP status code")
            resp_bytes = proc.stdout[:idx]
            status_code = int(proc.stdout[idx + len(marker) :].decode("ascii").strip())
            return status_code, resp_bytes
        finally:
            if tmp_body_path and tmp_body_path.exists():
                try:
                    tmp_body_path.unlink()
                except OSError:
                    pass

    def _sync_http(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
        attachment: tuple[str, bytes] | None = None,
    ) -> tuple[int, bytes]:
        url = f"{DISCORD_API_BASE}{path}"
        if params:
            url += "?" + urllib.parse.urlencode(params)

        headers = dict(self._base_headers)
        body: bytes | None = None

        if attachment is not None:
            filename, file_bytes = attachment
            mime = mimetypes.guess_type(filename)[0] or "application/octet-stream"
            payload_json = json.dumps(json_body or {}, ensure_ascii=False)
            body, content_type = _encode_multipart(
                {"payload_json": payload_json},
                "files[0]",
                filename,
                file_bytes,
                mime,
            )
            headers["Content-Type"] = content_type
        elif json_body is not None:
            body = json.dumps(json_body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"

        creating = method == "POST" and path == f"/guilds/{self.settings.guild_id}/channels"
        if creating and self._prefer_curl_for_creation:
            return self._curl_http(method, url, headers, body)

        req = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.settings.api_timeout, context=self._ssl_ctx) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as err:
            return err.code, err.read()
        except (urllib.error.URLError, OSError):
            # A lost response can still mean the channel was created. Never replay this POST.
            if creating:
                raise
            # Fallback to OS curl (Windows Schannel TLS) when Python OpenSSL hits WinError 10035
            result = self._curl_http(method, url, headers, body)
            if method == "GET":
                self._prefer_curl_for_creation = True
            return result

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
        attachment: tuple[str, bytes] | None = None,
        max_retries: int = 3,
    ) -> Any:
        for attempt in range(max_retries):
            status_code, raw_bytes = await asyncio.to_thread(
                self._sync_http,
                method,
                path,
                params=params,
                json_body=json_body,
                attachment=attachment,
            )
            if status_code == 429:
                retry_after = 1.0
                try:
                    retry_after = float(json.loads(raw_bytes.decode("utf-8")).get("retry_after", 1.0))
                except Exception:
                    pass
                if attempt < max_retries - 1:
                    await asyncio.sleep(min(retry_after + 0.1, 10.0))
                    continue

            if status_code >= 400:
                err_code = None
                err_msg = raw_bytes.decode("utf-8", errors="replace")
                try:
                    payload = json.loads(err_msg)
                    err_code = payload.get("code")
                    err_msg = payload.get("message", err_msg)
                except Exception:
                    pass
                raise DiscordAPIError(status_code, err_msg, code=err_code)

            if status_code == 204 or not raw_bytes:
                return None
            return json.loads(raw_bytes.decode("utf-8"))
        raise DiscordAPIError(429, "Discord rate limit retry exhausted")

    async def get_guild_channels(self) -> list[dict[str, Any]]:
        """Fetch all categories and channels in the configured guild."""
        return await self._request("GET", f"/guilds/{self.settings.guild_id}/channels")

    async def get_current_user(self) -> dict[str, Any]:
        return await self._request("GET", "/users/@me")

    async def get_guild_member(self, user_id: str) -> dict[str, Any]:
        return await self._request("GET", f"/guilds/{self.settings.guild_id}/members/{user_id}")

    async def get_guild_roles(self) -> list[dict[str, Any]]:
        return await self._request("GET", f"/guilds/{self.settings.guild_id}/roles")

    async def create_guild_channel(self, name: str, parent_id: str | None = None) -> dict[str, Any]:
        """Create a root category, or a text channel under a specified category."""
        payload: dict[str, Any] = {"name": name, "type": CHANNEL_TYPE_GUILD_CATEGORY}
        if parent_id is not None:
            payload.update(type=CHANNEL_TYPE_GUILD_TEXT, parent_id=parent_id)
        return await self._request("POST", f"/guilds/{self.settings.guild_id}/channels", json_body=payload)

    async def get_active_guild_threads(self) -> list[dict[str, Any]]:
        """Fetch all active threads across the configured guild."""
        data = await self._request("GET", f"/guilds/{self.settings.guild_id}/threads/active")
        return list(data.get("threads", []))

    async def get_archived_channel_threads(self, channel_id: str, limit: int = 30) -> list[dict[str, Any]]:
        """Fetch public archived threads inside a specific channel."""
        try:
            data = await self._request(
                "GET",
                f"/channels/{channel_id}/threads/archived/public",
                params={"limit": min(max(limit, 1), 100)},
            )
            return list(data.get("threads", []))
        except DiscordAPIError as exc:
            if exc.status_code in {400, 403, 404}:
                return []
            raise

    async def get_messages(self, channel_or_thread_id: str, limit: int = 50) -> list[dict[str, Any]]:
        """Read recent messages from a channel or thread (returned oldest -> newest)."""
        raw = await self._request(
            "GET",
            f"/channels/{channel_or_thread_id}/messages",
            params={"limit": min(max(limit, 1), 100)},
        )
        return list(reversed(raw))

    async def create_thread(
        self,
        channel_id: str,
        name: str,
        *,
        auto_archive_duration: int = 10080,  # 7 days
        initial_message: str | None = None,
    ) -> dict[str, Any]:
        """Create a standalone public thread in a text channel."""
        thread = await self._request(
            "POST",
            f"/channels/{channel_id}/threads",
            json_body={
                "name": name[:100],
                "type": CHANNEL_TYPE_PUBLIC_THREAD,
                "auto_archive_duration": auto_archive_duration,
            },
        )
        if initial_message:
            await self.post_message(thread["id"], content=initial_message[:2000])
        return thread

    async def create_thread_from_message(
        self,
        channel_id: str,
        message_id: str,
        name: str,
        *,
        auto_archive_duration: int = 10080,
    ) -> dict[str, Any]:
        """Start a thread anchored to a specific parent-channel index card message."""
        return await self._request(
            "POST",
            f"/channels/{channel_id}/messages/{message_id}/threads",
            json_body={
                "name": name[:100],
                "auto_archive_duration": auto_archive_duration,
            },
        )

    async def post_message(
        self,
        channel_or_thread_id: str,
        *,
        content: str | None = None,
        embeds: list[dict[str, Any]] | None = None,
        attachment: tuple[str, bytes] | None = None,
        suppress_embeds: bool = False,
    ) -> dict[str, Any]:
        """Post a message with optional embeds, link-preview suppression, and file attachment."""
        payload: dict[str, Any] = {}
        if content:
            payload["content"] = content[:2000]
        if embeds:
            payload["embeds"] = embeds
        if suppress_embeds and not embeds:
            payload["flags"] = FLAG_SUPPRESS_EMBEDS

        return await self._request(
            "POST",
            f"/channels/{channel_or_thread_id}/messages",
            json_body=payload,
            attachment=attachment,
        )

    async def upload_local_file(
        self,
        channel_or_thread_id: str,
        file_path: Path,
        *,
        content: str | None = None,
        embeds: list[dict[str, Any]] | None = None,
        suppress_embeds: bool = False,
    ) -> dict[str, Any]:
        """Upload a local file from disk with optional message/embed metadata."""
        if not file_path.is_file():
            raise FileNotFoundError(f"업로드할 파일을 찾을 수 없습니다: {file_path}")
        file_bytes = file_path.read_bytes()
        return await self.post_message(
            channel_or_thread_id,
            content=content,
            embeds=embeds,
            attachment=(file_path.name, file_bytes),
            suppress_embeds=suppress_embeds,
        )
