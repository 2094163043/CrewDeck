#!/usr/bin/env python3
"""根据 CHANGELOG.md 与可选发布清单生成 GitHub Release 正文。

生成的正文包含本版本更新亮点、各平台安装包选包对照表以及首次启动与校验提示，
供 .github/workflows/release.yml 通过 body_path 传入，避免 Release 页面正文为空。
"""

import argparse
import json
import re
from pathlib import Path
from typing import Dict, List, Optional, Tuple

REPO_URL = "https://github.com/2094163043/CrewDeck"

# 按平台与架构顺序提取面向人工下载的安装包，排除 .sig 与内部更新包。
INSTALLER_TARGETS: Tuple[Tuple[str, str, str, Tuple[str, ...]], ...] = (
    ("Windows (x64)", "windows", "x86_64", ("exe", "msi")),
    ("macOS (Apple Silicon / arm64)", "macos", "aarch64", ("dmg", "pkg")),
    ("macOS (Intel / x64)", "macos", "x86_64", ("dmg", "pkg")),
    ("Linux (x64)", "linux", "x86_64", ("appimage", "deb", "rpm")),
    ("Linux (ARM64)", "linux", "aarch64", ("appimage", "deb", "rpm")),
    ("Android", "android", "universal", ("apk",)),
)


def normalize_version(raw: str) -> str:
    """规范化版本号，去掉前导 v。"""
    ver = (raw or "").strip()
    if ver.lower().startswith("v"):
        ver = ver[1:]
    return ver


def extract_changelog_section(changelog_text: str, version: str) -> str:
    """从 CHANGELOG.md 中提取指定版本号对应的 Markdown 正文段落。"""
    ver = normalize_version(version)
    if not ver:
        return ""
    heading_re = re.compile(
        rf"^##\s+\[?v?{re.escape(ver)}(?![0-9A-Za-z._-]).*$",
        re.IGNORECASE,
    )
    lines = changelog_text.splitlines()
    start_idx: Optional[int] = None
    for idx, line in enumerate(lines):
        if heading_re.match(line.strip()):
            start_idx = idx + 1
            break
    if start_idx is None:
        return ""

    collected: List[str] = []
    for line in lines[start_idx:]:
        if line.startswith("## "):
            break
        collected.append(line)
    return "\n".join(collected).strip()


def _collect_installers_from_manifest(manifest: Dict) -> List[Tuple[str, List[str]]]:
    """从 releases-manifest.json 提取各平台推荐手动下载的安装包文件名。"""
    platforms = manifest.get("platforms") or {}
    rows: List[Tuple[str, List[str]]] = []
    for label, platform_key, arch, preferred_formats in INSTALLER_TARGETS:
        p_info = platforms.get(platform_key)
        if not isinstance(p_info, dict):
            continue
        artifacts = p_info.get("artifacts") or []
        by_format: Dict[str, List[str]] = {}
        for item in artifacts:
            if not isinstance(item, dict):
                continue
            item_arch = str(item.get("arch") or "").strip()
            fmt = str(item.get("format") or "").strip().lower()
            filename = str(item.get("filename") or "").strip()
            if not filename or item_arch != arch:
                continue
            if fmt in preferred_formats:
                by_format.setdefault(fmt, []).append(filename)
        picked: List[str] = []
        for fmt in preferred_formats:
            picked.extend(sorted(by_format.get(fmt, [])))
        if picked:
            rows.append((label, picked))
    return rows


def _default_installers(version: str) -> List[Tuple[str, List[str]]]:
    """未提供 manifest 时按标准命名给出各平台下载文件名。"""
    ver = normalize_version(version)
    return [
        ("Windows (x64)", [f"CrewDeck_{ver}_x64-setup.exe"]),
        ("macOS (Apple Silicon / arm64)", [f"CrewDeck_{ver}_aarch64.dmg"]),
        ("macOS (Intel / x64)", [f"CrewDeck_{ver}_x64.dmg"]),
        ("Linux (x64)", [f"CrewDeck_{ver}_amd64.AppImage", f"CrewDeck_{ver}_amd64.deb"]),
        ("Linux (ARM64)", [f"CrewDeck_{ver}_aarch64.AppImage", f"CrewDeck_{ver}_arm64.deb"]),
        ("Android", [f"CrewDeck_{ver}_android.apk"]),
    ]


def build_plain_notes(version: str, changelog_text: str = "") -> str:
    """仅输出更新条目正文，保留 Markdown 与完整换行，供多端更新弹窗复用。"""
    section = extract_changelog_section(changelog_text, version)
    if not section:
        section = f"- Multi-platform desktop and mobile builds for **CrewDeck v{normalize_version(version)}**."
    # 统一为 LF，避免 Windows 构建机把换行变成 CRLF。
    return section.replace("\r\n", "\n").replace("\r", "\n").strip() + "\n"


def build_release_notes(
    version: str,
    changelog_text: str = "",
    manifest: Optional[Dict] = None,
) -> str:
    """组装完整的 GitHub Release Markdown 正文。"""
    ver = normalize_version(version)
    tag = f"v{ver}"
    section = build_plain_notes(ver, changelog_text).rstrip("\n")

    rows = _collect_installers_from_manifest(manifest) if isinstance(manifest, dict) else []
    if not rows:
        rows = _default_installers(ver)

    table_lines = [
        "| Platform / 平台 | Recommended Download / 推荐下载 |",
        "| --- | --- |",
    ]
    for label, files in rows:
        links = " / ".join(
            f"[`{fname}`]({REPO_URL}/releases/download/{tag}/{fname})"
            for fname in files
        )
        table_lines.append(f"| {label} | {links} |")
    table_md = "\n".join(table_lines)

    parts = [
        "## What's Changed / 更新内容",
        "",
        section,
        "",
        "## Quick Download Guide / 安装包选择指引",
        "",
        table_md,
        "",
        "> **Note / 说明**: Desktop packages bundle the local backend engine (no Python or Tailscale required). Files ending in `.sig`, `.app.tar.gz`, `latest.json`, and `releases-manifest.json` are used for in-app updates and integrity checks—manual installs do not need them.",
        "> 桌面版已内嵌本地后端引擎（免装 Python / Tailscale）。其余 `.sig`、`.app.tar.gz`、`latest.json` 与 `releases-manifest.json` 仅供应用内自动更新与校验使用，手动安装无需下载。",
        "",
        "## First Launch & Verification / 首次启动与校验",
        "",
        "- **Windows**: Open-source `.exe` builds are not commercially signed yet. If SmartScreen appears, click **More info → Run anyway**（如遇 SmartScreen 拦截，点「更多信息 → 仍要运行」）。",
        "- **macOS**: After dragging `CrewDeck.app` to Applications, run `xattr -dr com.apple.quarantine /Applications/CrewDeck.app`, or allow it in **System Settings → Privacy & Security**。",
        f"- **Checksums / 校验**: Verify downloads against [`SHA256SUMS.txt`]({REPO_URL}/releases/download/{tag}/SHA256SUMS.txt).",
        "",
        f"Full changelog: [`CHANGELOG.md`]({REPO_URL}/blob/main/CHANGELOG.md) · Docs: [English]({REPO_URL}/blob/main/docs/GUIDE.md) / [简体中文]({REPO_URL}/blob/main/docs/GUIDE_zh_CN.md)",
    ]
    return "\n".join(parts).strip() + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description="生成 CrewDeck GitHub Release 正文")
    parser.add_argument("--version", required=True, help="发布版本号，如 1.0.0 或 v1.0.0")
    parser.add_argument("--changelog", default="CHANGELOG.md", help="CHANGELOG.md 路径")
    parser.add_argument("--manifest", default="", help="可选 releases-manifest.json 路径")
    parser.add_argument("--output", default="", help="完整 Release 正文输出路径，留空则输出到标准输出")
    parser.add_argument("--plain-notes-out", default="", help="仅输出完整多行更新条目的文件路径")
    args = parser.parse_args()

    changelog_path = Path(args.changelog)
    changelog_text = changelog_path.read_text(encoding="utf-8") if changelog_path.is_file() else ""

    manifest_data: Optional[Dict] = None
    if args.manifest:
        manifest_path = Path(args.manifest)
        if manifest_path.is_file():
            manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))

    content = build_release_notes(
        version=args.version,
        changelog_text=changelog_text,
        manifest=manifest_data,
    )
    if args.plain_notes_out:
        out_path = Path(args.plain_notes_out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(build_plain_notes(args.version, changelog_text), encoding="utf-8", newline="\n")
    if args.output:
        out_path = Path(args.output)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(content, encoding="utf-8")
    else:
        print(content, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
