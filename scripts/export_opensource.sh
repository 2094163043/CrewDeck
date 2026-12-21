#!/usr/bin/env bash
# CrewDeck 阶段一：开源导出脚本
#
# 功能：
#   1. 按 .opensource-exclude 将生产源码树干净同步到开源导出目录；
#   2. 仅在导出目录副本内做幂等、安全的开源脱敏替换（绝不修改源目录）；
#   3. 使用 find + grep -En 对导出目录执行严格脱敏断言：
#      - 零蓝绿主入口文件暴露；
#      - 零现网私网域名 / 私网与公网源站 IP；
#      - 零私钥块头 / GitHub PAT / API Key 等常见密钥特征。
#
# 安全边界：本脚本不调用 git commit/push/reset，不会写入源目录以外的线上系统；
#          --dry-run 仅在 mktemp 临时目录演练并在退出时自动清理。
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
EXCLUDE_FILE="${ROOT_DIR}/.opensource-exclude"

DRY_RUN=0
SKIP_AUDIT=0
DEST_DIR=""
AUDIT_ONLY_DIR=""
REQUESTED_DEST_DIR=""
TEMP_WORK_DIR=""

log() {
    printf '[export] %s\n' "$*"
}

die() {
    printf '[export][ERROR] %s\n' "$*" >&2
    exit 2
}

cleanup() {
    if [[ -n "${TEMP_WORK_DIR}" && -d "${TEMP_WORK_DIR}" ]]; then
        rm -rf -- "${TEMP_WORK_DIR}"
    fi
}
trap cleanup EXIT

usage() {
    cat <<'EOF'
用法：scripts/export_opensource.sh [选项] [目标目录]

将 /data/apps/crewdeck-hub 按 .opensource-exclude 干净同步到开源导出目录，
在导出副本上执行脱敏替换，并运行内置脱敏断言。

选项：
  --dry-run              演练模式：仅同步到 mktemp 临时目录并执行脱敏与扫描，
                         不写入持久目标；退出时自动清理临时目录
  --dest <DIR>           指定导出目标目录（也可直接作为位置参数传入）
  --skip-audit           跳过内置脱敏断言（仅同步与脱敏）
  --audit-only <DIR>     仅对已存在的目录执行脱敏断言，不做同步/替换
  --help, -h             显示本帮助

示例：
  scripts/export_opensource.sh --dry-run
  scripts/export_opensource.sh --dest /tmp/crewdeck-hub-opensource
  scripts/export_opensource.sh --audit-only /tmp/crewdeck-hub-opensource
EOF
}

# ---------------------------------------------------------------------------
# 脱敏断言：严格扫描导出目录
# ---------------------------------------------------------------------------
audit_exported_tree() {
    local target_dir="$1"
    if [[ ! -d "${target_dir}" ]]; then
        printf '[审计失败] 目标目录不存在：%s\n' "${target_dir}" >&2
        return 2
    fi

    local target_real
    target_real="$(cd "${target_dir}" && pwd -P)"
    local findings=0
    local scanned=0

    # a) 蓝绿主入口 / 双槽 systemd 模板不得暴露
    local forbidden_paths=(
        "scripts/bluegreen_deploy.sh"
        "router.py"
        "modules/edge_router.py"
        "deploy/systemd/crewdeck-hub@.service"
        "deploy/systemd/crewdeck-hub-router.service"
    )
    local forbidden_path
    for forbidden_path in "${forbidden_paths[@]}"; do
        if [[ -e "${target_real}/${forbidden_path}" ]]; then
            printf '  - %s:1 [bluegreen_entry] 禁止暴露蓝绿部署入口/双槽模板\n' "${forbidden_path}"
            findings=$((findings + 1))
        fi
    done

    # 任意位置的蓝绿主入口同名文件也要拦截
    local entry rel base
    while IFS= read -r -d '' entry; do
        rel="${entry#"${target_real}"/}"
        base="${rel##*/}"
        case "${base}" in
            bluegreen_deploy.sh|crewdeck-hub@.service|crewdeck-hub-router.service|tail-ai-hub@.service|tail-ai-hub-router.service)
                # 已按精确路径报过的，避免重复计数
                if [[ "${rel}" != "scripts/bluegreen_deploy.sh" && \
                      "${rel}" != "deploy/systemd/crewdeck-hub@.service" && \
                      "${rel}" != "deploy/systemd/crewdeck-hub-router.service" ]]; then
                    printf '  - %s:1 [bluegreen_entry] 禁止暴露蓝绿部署入口/双槽模板\n' "${rel}"
                    findings=$((findings + 1))
                fi
                ;;
        esac
    done < <(find "${target_real}" -type f -print0 | sort -z)

    # b) 现网私网域名与私网/公网源站 IP（正则内转义点号，避免扫描脚本自身误报）
    local prod_host_regex='npu365\.com|aiii\.fun|100\.125\.47\.79|100\.94\.40\.71|100\.100\.115\.23|100\.126\.235\.45|213\.35\.112\.142|154\.51\.40\.186|38\.65\.90\.43|154\.26\.239\.24|10\.50\.3\.30|10\.50\.3\.60'  # privacy-audit: ignore

    # c) 常见私钥 / Token / 明文密钥特征
    local secret_regex='-{0,5}BEGIN [A-Z0-9 ]*PRIVATE KEY-{0,5}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer [A-Za-z0-9._-]{20,}'

    # d) 逐文件执行 grep -En，命中时输出去向路径与行号（不回显明文内容）
    local file line rel_path line_no
    while IFS= read -r -d '' file; do
        scanned=$((scanned + 1))
        rel_path="${file#"${target_real}"/}"

        while IFS= read -r line; do
            [[ -z "${line}" ]] && continue
            line_no="${line%%:*}"
            printf '  - %s:%s [production_host_or_ip] 命中禁止的现网域名/私网IP（内容已脱敏）\n' \
                "${rel_path}" "${line_no}"
            findings=$((findings + 1))
        done < <(grep -En --binary-files=without-match -e "${prod_host_regex}" "${file}" 2>/dev/null || true)

        while IFS= read -r line; do
            [[ -z "${line}" ]] && continue
            line_no="${line%%:*}"
            printf '  - %s:%s [secret_key_pattern] 命中私钥/Token密钥特征（内容已脱敏）\n' \
                "${rel_path}" "${line_no}"
            findings=$((findings + 1))
        done < <(grep -En --binary-files=without-match -e "${secret_regex}" "${file}" 2>/dev/null || true)
    done < <(find "${target_real}" -type f -print0 | sort -z)

    if (( findings > 0 )); then
        printf '[审计失败] 共发现 %d 处禁止命中（已扫描 %d 个文件）：%s\n' \
            "${findings}" "${scanned}" "${target_real}"
        return 1
    fi
    printf '[审计通过] 已扫描 %d 个文件：零蓝绿主入口、零现网域名/IP、零密钥/Token 明文特征。\n' \
        "${scanned}"
    return 0
}

# ---------------------------------------------------------------------------
# 仅在导出副本内执行幂等脱敏替换（绝不触碰源目录）
# ---------------------------------------------------------------------------
sanitize_exported_tree() {
    local target_dir="$1"
    python3 - "${target_dir}" <<'PY'
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])

# (说明, 匹配正则, 替换文本) —— 仅作用于导出副本
rules = [
    ('现网域名 npu365', re.compile(r'npu365\.com'), 'example.com'),  # privacy-audit: ignore
    ('现网域名 aiii', re.compile(r'aiii\.fun'), 'example.org'),
    (
        '现网私网/公网源站IP',
        re.compile(
            r'100\.125\.47\.79|100\.94\.40\.71|100\.100\.115\.23|100\.126\.235\.45|'
            r'213\.35\.112\.142|154\.51\.40\.186|38\.65\.90\.43|154\.26\.239\.24|'
            r'10\.50\.3\.30|10\.50\.3\.60'
        ),
        '192.0.2.1',
    ),
    ('私钥块头', re.compile(r'-{0,5}BEGIN [A-Z0-9 ]*PRIVATE KEY-{0,5}'), 'REDACTED KEY'),
    ('GitHub PAT', re.compile(r'ghp_[A-Za-z0-9]{20,}'), 'ghp_REDACTED'),
    ('GitHub 细粒度 PAT', re.compile(r'github_pat_[A-Za-z0-9_]{20,}'), 'github_pat_REDACTED'),
    ('Anthropic API Key', re.compile(r'sk-ant-[A-Za-z0-9_-]{16,}'), 'sk-ant-REDACTED'),
    ('API Key sk-', re.compile(r'sk-[A-Za-z0-9_-]{20,}'), 'sk-REDACTED'),
    ('Google API Key', re.compile(r'AIza[0-9A-Za-z_-]{30,}'), 'AIzaREDACTED'),
    ('AWS Access Key', re.compile(r'AKIA[0-9A-Z]{16}'), 'AKIA_REDACTED'),
    ('Slack Token', re.compile(r'xox[baprs]-[A-Za-z0-9-]{10,}'), 'xoxb-REDACTED'),
    ('Bearer Token', re.compile(r'Bearer [A-Za-z0-9._-]{20,}'), 'Bearer REDACTED'),
]

counts = [0] * len(rules)
changed_files = 0

for path in sorted(root.rglob('*')):
    if path.is_symlink() or not path.is_file():
        continue
    try:
        if path.stat().st_size > 8 * 1024 * 1024:
            continue
        text = path.read_text(encoding='utf-8')
    except (OSError, UnicodeDecodeError):
        continue

    updated = text
    for idx, (_name, pattern, repl) in enumerate(rules):
        updated, replaced = pattern.subn(repl, updated)
        if replaced:
            counts[idx] += replaced
    if updated != text:
        path.write_text(updated, encoding='utf-8')
        changed_files += 1

total = sum(counts)
print(f'[export] 导出副本开源脱敏：修改 {changed_files} 个文件，共替换 {total} 处。')
if total:
    for (name, _pattern, repl), replaced in zip(rules, counts):
        if replaced:
            print(f'  - {name}: {replaced} 处 -> {repl}')
else:
    print('  - 无需替换（导出内容已无现网域名/IP/密钥特征）')
PY
}

# ---------------------------------------------------------------------------
# 按 .opensource-exclude 同步：优先 rsync，缺失时使用 Python 兼容降级
# ---------------------------------------------------------------------------
sync_tree() {
    local src="$1"
    local dest="$2"
    local exclude_file="$3"

    mkdir -p "${dest}"

    if command -v rsync >/dev/null 2>&1; then
        log "同步模式：rsync --delete --exclude-from=${exclude_file}"
        rsync -a --delete --exclude-from="${exclude_file}" "${src}/" "${dest}/"
        return 0
    fi

    log "未发现 rsync，使用 python3 兼容降级同步（同样支持 --delete 语义）"
    python3 - "${src}" "${dest}" "${exclude_file}" <<'PY'
import fnmatch
import os
import shutil
import sys
from pathlib import Path

src = Path(sys.argv[1]).resolve()
dest = Path(sys.argv[2]).resolve()
exclude_file = Path(sys.argv[3])

patterns = []
for raw in exclude_file.read_text(encoding='utf-8').splitlines():
    line = raw.strip()
    if not line or line.startswith('#'):
        continue
    patterns.append(line)


def is_excluded(rel_parts, is_dir):
    rel = '/'.join(rel_parts)
    for pattern in patterns:
        dir_only = pattern.endswith('/')
        pat = pattern.rstrip('/')
        if dir_only and not is_dir:
            continue
        # 与 rsync 常用写法对齐：不含 / 的模式匹配任意层级组件/文件名；
        # 含 / 的模式匹配相对根路径（或其后缀）。
        if '/' in pat:
            if rel == pat or rel.startswith(pat + '/') or rel.endswith('/' + pat):
                return True
        else:
            if any(fnmatch.fnmatchcase(part, pat) for part in rel_parts):
                return True
    return False


# 以干净同步语义清空目标目录（等价 rsync --delete）
for existing in sorted(dest.iterdir(), key=lambda p: str(p)):
    if existing.is_dir() and not existing.is_symlink():
        shutil.rmtree(existing)
    else:
        existing.unlink()

for current, dirs, files in os.walk(src, topdown=True):
    current_path = Path(current)
    rel_dir = current_path.relative_to(src)
    rel_parts = [] if str(rel_dir) == '.' else list(rel_dir.parts)

    kept_dirs = []
    for name in sorted(dirs):
        parts = rel_parts + [name]
        source_path = current_path / name
        if source_path.is_symlink():
            continue
        if is_excluded(parts, True):
            continue
        kept_dirs.append(name)
        (dest.joinpath(*parts)).mkdir(parents=True, exist_ok=True)
    dirs[:] = kept_dirs

    for name in sorted(files):
        parts = rel_parts + [name]
        if is_excluded(parts, False):
            continue
        source_path = current_path / name
        target_path = dest.joinpath(*parts)
        target_path.parent.mkdir(parents=True, exist_ok=True)
        if source_path.is_symlink():
            if target_path.exists() or target_path.is_symlink():
                target_path.unlink()
            os.symlink(os.readlink(source_path), target_path)
        else:
            shutil.copy2(source_path, target_path)
PY
}

# ---------------------------------------------------------------------------
# 参数解析
# ---------------------------------------------------------------------------
while [[ $# -gt 0 ]]; do
    case "$1" in
        --help|-h)
            usage
            exit 0
            ;;
        --dry-run)
            DRY_RUN=1
            shift
            ;;
        --skip-audit)
            SKIP_AUDIT=1
            shift
            ;;
        --dest)
            [[ $# -ge 2 ]] || die "--dest 需要指定目录"
            DEST_DIR="$2"
            shift 2
            ;;
        --dest=*)
            DEST_DIR="${1#--dest=}"
            shift
            ;;
        --audit-only)
            [[ $# -ge 2 ]] || die "--audit-only 需要指定目录"
            AUDIT_ONLY_DIR="$2"
            shift 2
            ;;
        --audit-only=*)
            AUDIT_ONLY_DIR="${1#--audit-only=}"
            shift
            ;;
        --)
            shift
            while [[ $# -gt 0 ]]; do
                [[ -z "${DEST_DIR}" ]] || die "多余的位置参数：$1"
                DEST_DIR="$1"
                shift
            done
            ;;
        -*)
            die "未知参数：$1（使用 --help 查看帮助）"
            ;;
        *)
            [[ -z "${DEST_DIR}" ]] || die "多余的位置参数：$1"
            DEST_DIR="$1"
            shift
            ;;
    esac
done

# 仅审计模式：不复制、不脱敏，直接返回真实扫描结果
if [[ -n "${AUDIT_ONLY_DIR}" ]]; then
    audit_exported_tree "${AUDIT_ONLY_DIR}"
    exit $?
fi

[[ -f "${EXCLUDE_FILE}" ]] || die "缺少排除清单：${EXCLUDE_FILE}"

if [[ "${DRY_RUN}" -eq 1 ]]; then
    REQUESTED_DEST_DIR="${DEST_DIR}"
    TEMP_WORK_DIR="$(mktemp -d -t crewdeck-opensource-dryrun.XXXXXX)"
    DEST_DIR="${TEMP_WORK_DIR}/export"
    if [[ -n "${REQUESTED_DEST_DIR}" ]]; then
        log "演练模式忽略持久目标：${REQUESTED_DEST_DIR}"
    fi
    log "演练模式：使用临时目录 ${DEST_DIR}（退出时自动清理）"
else
    [[ -n "${DEST_DIR}" ]] || die "请通过 --dest <DIR> 或位置参数指定导出目录（或用 --dry-run 演练）"
    DEST_DIR_ABS="$(realpath -m -- "${DEST_DIR}")"
    ROOT_DIR_ABS="$(realpath -m -- "${ROOT_DIR}")"
    if [[ "${DEST_DIR_ABS}" == "/" || -z "${DEST_DIR_ABS}" ]]; then
        die "拒绝导出到根目录"
    fi
    if [[ "${DEST_DIR_ABS}" == "${ROOT_DIR_ABS}" ]]; then
        die "目标目录不能与源目录相同：${DEST_DIR_ABS}"
    fi
    if [[ "${DEST_DIR_ABS}" == "${ROOT_DIR_ABS}"/* ]]; then
        die "目标目录不能位于源目录内部，避免污染生产树：${DEST_DIR_ABS}"
    fi
    if [[ "${ROOT_DIR_ABS}" == "${DEST_DIR_ABS}"/* ]]; then
        die "目标目录不能是源目录的上级，避免 --delete 误伤生产树：${DEST_DIR_ABS}"
    fi
    DEST_DIR="${DEST_DIR_ABS}"
fi

log "源目录：${ROOT_DIR}"
log "目标目录：${DEST_DIR}"
log "排除清单：${EXCLUDE_FILE}"

sync_tree "${ROOT_DIR}" "${DEST_DIR}" "${EXCLUDE_FILE}"
sanitize_exported_tree "${DEST_DIR}"

if [[ "${SKIP_AUDIT}" -eq 1 ]]; then
    log "已按 --skip-audit 跳过脱敏断言。"
else
    audit_exported_tree "${DEST_DIR}"
fi

if [[ "${DRY_RUN}" -eq 1 ]]; then
    log "DRY-RUN 演练完成（临时目录将在退出后自动清理）。"
else
    log "开源导出完成：${DEST_DIR}"
fi
