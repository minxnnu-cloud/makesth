"""Build a clean team-sharing zip (makesth_team.zip) directly on the user's Windows Desktop."""

from __future__ import annotations

import os
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# Exact files and folders to include for teammates
INCLUDE_FILES = [
    "SKILL.md",
    "README.md",
    "pyproject.toml",
    "install.bat",
    "env.local",
    ".gitignore",
    "scripts/check_discord.py",
]

INCLUDE_DIRS = [
    "src",
    "references",
    "tests",
]

SKIP_PARTS = {"__pycache__", ".pytest_cache", ".git", ".venv", "venv"}


def get_windows_desktop() -> Path:
    """Resolve the real Windows Desktop path (handles Korean OneDrive Desktop redirection)."""
    try:
        import winreg

        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders",
        ) as key:
            raw_path, _ = winreg.QueryValueEx(key, "Desktop")
            expanded = Path(os.path.expandvars(raw_path))
            if expanded.is_dir():
                return expanded
    except Exception:
        pass

    for candidate in [
        Path.home() / "OneDrive" / "바탕 화면",
        Path.home() / "OneDrive" / "Desktop",
        Path.home() / "Desktop",
    ]:
        if candidate.is_dir():
            return candidate
    return ROOT


def main() -> int:
    desktop = get_windows_desktop()
    out_zip = desktop / "makesth_team.zip"

    added: list[str] = []
    with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for rel in INCLUDE_FILES:
            src_file = ROOT / rel
            if src_file.is_file():
                arcname = f"makesth/{rel.replace(os.sep, '/')}"
                zf.write(src_file, arcname)
                added.append(arcname)

        for rel_dir in INCLUDE_DIRS:
            dir_path = ROOT / rel_dir
            if not dir_path.is_dir():
                continue
            for file_path in sorted(dir_path.rglob("*")):
                if not file_path.is_file():
                    continue
                if any(part in SKIP_PARTS for part in file_path.parts):
                    continue
                if file_path.suffix in {".pyc", ".pyo"}:
                    continue
                rel_path = file_path.relative_to(ROOT).as_posix()
                arcname = f"makesth/{rel_path}"
                zf.write(file_path, arcname)
                added.append(arcname)

    print(f"[완료] 총 {len(added)}개 파일을 압축했습니다:")
    for item in added:
        print(f"  + {item}")
    print(f"\n저장 위치: {out_zip}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
