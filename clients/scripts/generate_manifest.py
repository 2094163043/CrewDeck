#!/usr/bin/env python3
"""扫描构建产物，生成六端统一清单、Tauri 更新索引与校验和。

清单结构与 Hub 后端 modules/client_releases.py 的 validate_manifest()、
tauri_latest() 以及 _FILENAME_RE 严格对齐：
- 平台名固定为 windows/macos/linux/android/ios/harmony；
- 桌面架构只输出 x86_64/aarch64，移动端输出 universal；
- 带同名 .sig 的 .exe/.msi/.AppImage 以及 .nsis.zip/.app.tar.gz/.AppImage.tar.gz
  视为 Tauri v2 更新产物，签名正文写入 platforms[].artifacts[].signature 与 latest.json。
"""

import argparse
import hashlib
import json
import re
from datetime import datetime, timezone
from pathlib import Path

STANDARD_PLATFORMS = ("windows", "macos", "linux", "android", "ios", "harmony")
OUTPUT_NAMES = {"releases-manifest.json", "latest.json", "SHA256SUMS.txt"}
FILENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$")
ARCH_X86_RE = re.compile(r"(?:^|[._-])(x86_64|amd64|x64)(?:[._-]|$)")
ARCH_ARM_RE = re.compile(r"(?:^|[._-])(aarch64|arm64)(?:[._-]|$)")

# 后缀按从长到短匹配，避免 .AppImage.tar.gz 被误判成 .tar.gz。
SUFFIX_RULES = (
    (".app.tar.gz", "macos", "app.tar.gz"),
    (".appimage.tar.gz", "linux", "appimage.tar.gz"),
    (".nsis.zip", "windows", "nsis.zip"),
    (".appimage", "linux", "appimage"),
    (".tar.gz", "linux", "tar.gz"),
    (".msi", "windows", "msi"),
    (".exe", "windows", "exe"),
    (".dmg", "macos", "dmg"),
    (".pkg", "macos", "pkg"),
    (".deb", "linux", "deb"),
    (".rpm", "linux", "rpm"),
    (".apk", "android", "apk"),
    (".aab", "android", "aab"),
    (".ipa", "ios", "ipa"),
    (".hap", "harmony", "hap"),
    (".hsp", "harmony", "hsp"),
)
MOBILE_FORMATS = {"apk", "aab", "ipa", "hap", "hsp"}
TAURI_TARGETS = {"windows": "windows", "macos": "darwin", "linux": "linux"}


def infer_channel(version: str) -> str:
    """预发布版本归入 beta 通道，正式版归入 stable。"""
    prerelease = version.split("+", 1)[0].partition("-")[2].lower()
    return "beta" if prerelease.startswith(("alpha", "beta", "rc")) else "stable"


def compute_android_version_code(version: str) -> int:
    """确定性版本码：主版本*1000000 + 次版本*10000 + 修订*100 + 阶段。

    alpha=1..9、beta=10..89、rc=90..98、stable=99；阶段内序号从区间
    起点递增。序号超出区间必须报错，禁止静默截断造成 versionCode 碰撞。
    """
    if not SEMVER_RE.fullmatch(version):
        raise ValueError("版本号须为语义化版本：%s" % version)
    core, separator, prerelease = version.split("+", 1)[0].partition("-")
    major, minor, patch = (int(part) for part in core.split("."))
    match = re.match(r"^(alpha|beta|rc)(?:\.(\d+))?$", prerelease, re.IGNORECASE) if separator else None
    stage_name = match.group(1).lower() if match else ("" if not separator else prerelease.lower())
    serial = int(match.group(2) or 1) if match else 1
    ranges = {"alpha": (1, 9), "beta": (10, 89), "rc": (90, 98)}
    if stage_name in ranges:
        start, end = ranges[stage_name]
        stage = start + serial - 1
        if stage > end:
            raise ValueError("%s 预发布序号超出 Android versionCode 可表示范围：%s" % (stage_name, version))
    elif stage_name == "":
        stage = 99
    else:
        raise ValueError("Android 版本码仅支持 alpha/beta/rc/stable：%s" % version)
    return major * 1_000_000 + minor * 10_000 + patch * 100 + stage


def normalize_notes(notes: str) -> tuple[str, list[str]]:
    """统一 LF，同时生成逐行结构化说明。"""
    text = str(notes or "").replace("\r\n", "\n").replace("\r", "\n").strip("\n")
    return text, text.split("\n") if text else []


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def classify(name):
    """按扩展名返回 (平台, 格式)，未识别的文件返回 None。"""
    lower = name.lower()
    for suffix, platform_name, fmt in SUFFIX_RULES:
        if lower.endswith(suffix):
            return platform_name, fmt
    return None


def detect_arch(name, platform_name, fmt):
    """桌面端统一 x86_64/aarch64，移动端统一 universal。"""
    if fmt in MOBILE_FORMATS:
        return "universal"
    lower = name.lower()
    if ARCH_ARM_RE.search(lower):
        return "aarch64"
    return "x86_64"


def read_signature(path):
    """读取同名 .sig 伴随文件的正文，缺失时返回空串。"""
    signature_path = path.with_name(path.name + ".sig")
    if not signature_path.is_file():
        return ""
    try:
        return signature_path.read_text(encoding="utf-8").strip()
    except (OSError, UnicodeDecodeError) as exc:
        raise ValueError("签名文件无法按 UTF-8 读取：%s" % signature_path.name) from exc


def updater_rank(name, platform_name):
    """Tauri 更新产物优先级，数值越小越优先；非更新产物返回 None。"""
    lower = name.lower()
    if platform_name == "windows":
        if lower.endswith(".exe"):
            return 0
        if lower.endswith(".nsis.zip"):
            return 1
        if lower.endswith(".msi"):
            return 2
    elif platform_name == "macos":
        if lower.endswith(".app.tar.gz"):
            return 0
    elif platform_name == "linux":
        if lower.endswith(".appimage"):
            return 0
        if lower.endswith(".appimage.tar.gz"):
            return 1
    return None


def build_record(path, platform_name, fmt, version, notes, pub_date, channel, version_code):
    """构造单条平台产物记录，字段与后端 validate_manifest 对齐。"""
    return {
        "filename": path.name,
        "arch": detect_arch(path.name, platform_name, fmt),
        "format": fmt,
        "size": path.stat().st_size,
        "sha256": sha256(path),
        "signature": read_signature(path),
        "tauri_target": TAURI_TARGETS.get(platform_name, ""),
        "version": version,
        "channel": channel,
        "notes": notes,
        "notes_lines": notes.split("\n") if notes else [],
        "version_code": version_code if platform_name == "android" else None,
        "pub_date": pub_date,
        "remote_url": "",
        "updater_url": "",
        "local_cached": False,
    }


def generate(directory, version="1.0.0", notes="", min_supported_version="0.0.0",
             channel=None, notes_file=None, android_version_code=None):
    directory = Path(directory)
    if not directory.is_dir():
        raise ValueError("产物目录不存在：%s" % directory)
    if not SEMVER_RE.fullmatch(version):
        raise ValueError("版本号须为语义化版本：%s" % version)
    if not SEMVER_RE.fullmatch(min_supported_version):
        raise ValueError("最低支持版本须为语义化版本：%s" % min_supported_version)
    channel = channel or infer_channel(version)
    if channel not in {"stable", "beta"}:
        raise ValueError("发布通道仅支持 stable 或 beta")
    if notes_file:
        notes = Path(notes_file).read_text(encoding="utf-8")
    notes, notes_lines = normalize_notes(notes)
    version_code = compute_android_version_code(version) if android_version_code is None else android_version_code
    if not isinstance(version_code, int) or isinstance(version_code, bool) or version_code <= 0:
        raise ValueError("Android versionCode 须为正整数")
    scanned = sorted(path for path in directory.rglob("*")
                     if path.is_file() and path.name not in OUTPUT_NAMES)
    pub_date = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    entries = []
    seen_names = set()
    for path in scanned:
        name = path.name
        if name.lower().endswith(".sig"):
            continue  # 签名伴随文件不单独成为清单条目
        classified = classify(name)
        if classified is None:
            continue  # 未识别的文件只进入 SHA256SUMS
        if not FILENAME_RE.fullmatch(name):
            raise ValueError("产物文件名不符合发布规范（仅允许字母数字与 ._-）：%s" % name)
        if name in seen_names:
            raise ValueError("不同子目录存在同名产物，无法生成纯文件名清单：%s" % name)
        seen_names.add(name)
        platform_name, fmt = classified
        entries.append((platform_name, build_record(
            path, platform_name, fmt, version, notes, pub_date, channel, version_code)))

    platforms = {}
    for platform_name, record in entries:
        platforms.setdefault(platform_name, {
            "version": version,
            "channel": channel,
            "auto_notify": channel == "stable" and infer_channel(version) == "stable",
            "force_update": False,
            "notes": notes,
            "notes_lines": notes_lines,
            "pub_date": pub_date,
            "store_url": "",
            "artifacts": [],
        })["artifacts"].append(record)
    platforms = {name: platforms[name] for name in STANDARD_PLATFORMS if name in platforms}

    compat = []
    for platform_name, record in entries:
        compat.append({
            "file": record["filename"],
            "platform": platform_name,
            "kind": "updater" if updater_rank(record["filename"], platform_name) is not None else "installer",
            **record,
        })
    manifest = {
        "schemaVersion": 1,
        "version": version,
        "channel": channel,
        "auto_notify": channel == "stable" and infer_channel(version) == "stable",
        "force_update": False,
        "min_supported_version": min_supported_version,
        "pub_date": pub_date,
        "notes": notes,
        "notes_lines": notes_lines,
        "generatedAt": pub_date,
        "platforms": platforms,
        "artifacts": compat,
    }

    # latest.json 每个平台键只保留一个最优更新包，且必须带签名正文。
    best = {}
    for platform_name, record in entries:
        rank = updater_rank(record["filename"], platform_name)
        if rank is None or not record["signature"] or not record["tauri_target"]:
            continue
        key = "%s-%s" % (record["tauri_target"], record["arch"])
        if key not in best or rank < best[key][0]:
            best[key] = (rank, record)
    latest = {"version": version, "channel": channel, "auto_notify": channel == "stable" and infer_channel(version) == "stable",
              "force_update": False, "min_supported_version": min_supported_version,
              "notes": notes, "notes_lines": notes_lines, "pub_date": pub_date, "platforms": {}}
    for key in sorted(best):
        record = best[key][1]
        latest["platforms"][key] = {
            "signature": record["signature"], "url": record["filename"],
            "version": record["version"], "channel": record["channel"],
            "sha256": record["sha256"], "size": record["size"],
            "notes": record["notes"], "notes_lines": record["notes_lines"],
            "auto_notify": channel == "stable" and infer_channel(version) == "stable",
        }

    manifest_path = directory / "releases-manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (directory / "latest.json").write_text(json.dumps(latest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    sums = [(sha256(path), path.relative_to(directory).as_posix()) for path in scanned]
    sums.append((sha256(manifest_path), manifest_path.name))
    sums.append((sha256(directory / "latest.json"), "latest.json"))
    (directory / "SHA256SUMS.txt").write_text(
        "".join("%s  %s\n" % (digest, name) for digest, name in sums), encoding="utf-8")
    return manifest, latest


def main(argv=None):
    parser = argparse.ArgumentParser(description="生成 CrewDeck 全端发布清单")
    parser.add_argument("artifacts", help="构建产物根目录")
    parser.add_argument("--version", default="1.0.0")
    parser.add_argument("--notes", default="")
    parser.add_argument("--channel", choices=("stable", "beta"), default=None,
                        help="发布通道；缺省按 SemVer 预发布标记自动推断")
    parser.add_argument("--notes-file", default="", help="完整多行更新说明文件")
    parser.add_argument("--android-version-code", type=int, default=None,
                        help="APK versionCode；缺省使用确定性算法")
    args = parser.parse_args(argv)
    if not SEMVER_RE.fullmatch(args.version):
        parser.error("版本号须为语义化版本")
    manifest, latest = generate(
        args.artifacts, args.version, args.notes, channel=args.channel,
        notes_file=args.notes_file or None, android_version_code=args.android_version_code)
    print("已生成 %d 个产物记录，%d 个 Tauri 更新目标" % (
        sum(len(entry["artifacts"]) for entry in manifest["platforms"].values()), len(latest["platforms"])))


if __name__ == "__main__":
    main()
