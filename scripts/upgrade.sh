#!/usr/bin/env bash
# CrewDeck Hub 终端一键升级脚本：版本检查、安全护栏、源码/容器升级与重启提示。
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

DEFAULT_REPO="2094163043/CrewDeck"
REPO="${DEFAULT_REPO}"
CHECK_ONLY=0
ASSUME_YES=0
TARGET_REF=""
NO_RESTART=0
BLUEGREEN=0
REQUEST_TIMEOUT=8

usage() {
    cat <<'EOF'
用法：bash scripts/upgrade.sh [选项]

选项：
  --check                 仅检查远端 GitHub Latest Release 并与本地 VERSION 对比，不修改任何文件
  -y, --yes               跳过确认直接执行升级
  --ref <tag_or_branch>   指定升级目标引用（标签或分支）
  --no-restart            仅升级代码与依赖，不重启服务
  --repo <owner/repo>     指定 GitHub 仓库，默认 2094163043/CrewDeck
  -h, --help              显示本帮助信息

说明：
  - 源码模式（存在 .git）会先检查工作区，发现未提交修改将安全中止；
  - 升级前自动备份 VERSION 与当前提交记录到 backups/；
  - 全程不会覆盖或删除 .env、data/、logs/、backups/、home/；
  - 蓝绿双槽环境请拉取代码后使用 ./scripts/bluegreen_deploy.sh 进行无感发布。
EOF
}

log() { printf '[升级] %s\n' "$*"; }
warn() { printf '[提示] %s\n' "$*" >&2; }
fail() { printf '[错误] %s\n' "$*" >&2; exit 1; }

while (($# > 0)); do
    case "$1" in
        --check)
            CHECK_ONLY=1
            shift
            ;;
        -y|--yes)
            ASSUME_YES=1
            shift
            ;;
        --no-restart)
            NO_RESTART=1
            shift
            ;;
        --ref)
            (($# >= 2)) || fail "--ref 需要一个参数"
            TARGET_REF="$2"
            shift 2
            ;;
        --ref=*)
            TARGET_REF="${1#*=}"
            shift
            ;;
        --repo)
            (($# >= 2)) || fail "--repo 需要一个参数"
            REPO="$2"
            shift 2
            ;;
        --repo=*)
            REPO="${1#*=}"
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            fail "未知参数：$1（使用 --help 查看用法）"
            ;;
    esac
done

[[ "${REPO}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail "仓库格式必须为 owner/repo：${REPO}"
case "/${REPO}/" in
    */./*|*/../*) fail "仓库名不能包含 . 或 .. 路径段" ;;
esac
if [[ -n "${TARGET_REF}" ]]; then
    [[ "${TARGET_REF}" != -* ]] || fail "非法的 --ref 参数：${TARGET_REF}"
    [[ "${TARGET_REF}" != *..* && "${TARGET_REF}" != *[[:space:]]* && "${TARGET_REF}" != *\\* ]] \
        || fail "非法的 --ref 参数：${TARGET_REF}"
fi

PYTHON_BIN=""
if [[ -x "${ROOT_DIR}/.venv/bin/python" ]]; then
    PYTHON_BIN="${ROOT_DIR}/.venv/bin/python"
elif command -v python3 >/dev/null 2>&1; then
    PYTHON_BIN="$(command -v python3)"
elif command -v python >/dev/null 2>&1; then
    PYTHON_BIN="$(command -v python)"
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/crewdeck-upgrade.XXXXXX")"
cleanup() { rm -rf "${TMP_DIR}"; }
trap cleanup EXIT
trap 'printf "[错误] 第 %s 行执行失败：%s\n" "${LINENO}" "${BASH_COMMAND}" >&2' ERR

local_version() {
    local file="${ROOT_DIR}/VERSION" value tag
    if [[ -f "${file}" ]]; then
        value="$(tr -d '\r\n' < "${file}" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
        value="${value#v}"
        value="${value#V}"
        if [[ -n "${value}" ]]; then
            printf '%s\n' "${value}"
            return 0
        fi
    fi
    if command -v git >/dev/null 2>&1 && git -C "${ROOT_DIR}" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        tag="$(git -C "${ROOT_DIR}" describe --tags --abbrev=0 2>/dev/null || true)"
        tag="${tag#v}"
        tag="${tag#V}"
        if [[ -n "${tag}" ]]; then
            printf '%s\n' "${tag}"
            return 0
        fi
    fi
    printf '0.0.0\n'
}

fetch_latest_release() {
    local url="https://api.github.com/repos/${REPO}/releases/latest"
    local body_file="${TMP_DIR}/release.json"
    local code=""
    : > "${body_file}"
    if command -v curl >/dev/null 2>&1; then
        code="$(curl -sS -L --connect-timeout 3 --max-time "${REQUEST_TIMEOUT}" \
            -H 'User-Agent: CrewDeck-Hub-Updater' \
            -H 'Accept: application/vnd.github+json' \
            -o "${body_file}" -w '%{http_code}' "${url}" 2>/dev/null || true)"
    elif [[ -n "${PYTHON_BIN}" ]]; then
        code="$("${PYTHON_BIN}" - "${url}" "${body_file}" <<'PY'
import sys
import urllib.error
import urllib.request

url, path = sys.argv[1], sys.argv[2]
request = urllib.request.Request(
    url,
    headers={"User-Agent": "CrewDeck-Hub-Updater", "Accept": "application/vnd.github+json"},
)
code = 0
data = b""
try:
    with urllib.request.urlopen(request, timeout=8) as response:
        code = int(getattr(response, "status", 200) or 200)
        data = response.read(2 * 1024 * 1024)
except urllib.error.HTTPError as exc:
    code = int(exc.code or 0)
    try:
        data = exc.read()
    except Exception:
        data = b""
except Exception:
    code = 0
with open(path, "wb") as handle:
    handle.write(data)
print(code)
PY
)"
    fi
    if [[ -z "${code}" ]]; then
        code="000"
    fi
    HTTP_CODE="${code}"
}

HTTP_CODE="000"

report_release_check() {
    local current="$1"
    local body_file="${TMP_DIR}/release.json"
    log "项目目录：${ROOT_DIR}"
    log "目标仓库：${REPO}"
    log "本地版本：${current}"
    log "正在检查远端最新正式 Release ..."
    if [[ -z "${PYTHON_BIN}" ]]; then
        warn "未找到可用的 Python，无法解析远端 Release 信息；本地版本为 ${current}。"
        return 0
    fi
    "${PYTHON_BIN}" - "${HTTP_CODE}" "${body_file}" "${current}" "${REPO}" <<'PY'
import json
import re
import sys

code, path, current, repo = sys.argv[1:5]

def parse_semver(value):
    match = re.fullmatch(
        r"v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
        r"(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?"
        r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?",
        str(value or "").strip(),
    )
    if not match:
        raise ValueError("非法版本号")
    core = tuple(int(match.group(i)) for i in (1, 2, 3))
    pre = match.group(4)
    if not pre:
        return core, (1, ())
    items = []
    for part in pre.split("."):
        if part.isdigit():
            if len(part) > 1 and part.startswith("0"):
                raise ValueError("非法版本号")
            items.append((0, int(part)))
        else:
            items.append((1, part))
    return core, (0, tuple(items))

if code == "200":
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except Exception:
        print("远端 Release 响应解析失败，请稍后重试。")
        raise SystemExit(0)
    if not isinstance(data, dict):
        print("远端 Release 响应格式非法，请稍后重试。")
        raise SystemExit(0)
    if data.get("draft") or data.get("prerelease"):
        print("远端最新 Release 为草稿或预发布版本，已忽略。")
        raise SystemExit(0)
    latest = str(data.get("tag_name") or "").strip()
    if latest[:1] in ("v", "V"):
        latest = latest[1:].strip()
    if not latest:
        print("远端 Release 缺少版本标签，无法比较。")
        raise SystemExit(0)
    url = str(data.get("html_url") or "").strip()
    if not url.startswith("https://github.com/"):
        url = "https://github.com/{}/releases/latest".format(repo)
    name = str(data.get("name") or "").replace("\n", " ").strip()
    published = str(data.get("published_at") or "").strip()
    print("远端最新版本：{}".format(latest))
    if name:
        print("Release 名称：{}".format(name))
    if published:
        print("发布时间：{}".format(published))
    print("Release 地址：{}".format(url))
    try:
        newer = parse_semver(latest) > parse_semver(current)
    except ValueError:
        print("版本号格式非法，无法比较本地与远端版本。")
        raise SystemExit(0)
    if newer:
        print("检查结果：发现新版本 {}（当前 {}），可执行 bash scripts/upgrade.sh 升级。".format(latest, current))
    else:
        print("检查结果：当前已是最新版本（本地 {}，远端 {}）。".format(current, latest))
elif code in ("403", "429"):
    print("检查结果：GitHub API 请求触发限流，请稍后重试。")
elif code == "404":
    print("检查结果：未找到该仓库的正式 Release。")
elif code in ("000", ""):
    print("检查结果：无法连接 GitHub（离线或请求超时），跳过远端检查。")
else:
    print("检查结果：GitHub API 请求失败（HTTP {}），请稍后重试。".format(code))
PY
    return 0
}

latest_release_page() {
    fetch_latest_release
    local fallback="https://github.com/${REPO}/releases/latest"
    local url=""
    if [[ "${HTTP_CODE}" == "200" && -n "${PYTHON_BIN}" ]]; then
        url="$("${PYTHON_BIN}" - "${TMP_DIR}/release.json" "${REPO}" <<'PY'
import json
import sys

path, repo = sys.argv[1], sys.argv[2]
fallback = "https://github.com/{}/releases/latest".format(repo)
try:
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
    url = str(data.get("html_url") or "").strip() if isinstance(data, dict) else ""
    if url.startswith("https://github.com/"):
        print(url)
    else:
        print(fallback)
except Exception:
    print(fallback)
PY
)"
    fi
    if [[ -z "${url}" ]]; then
        url="${fallback}"
    fi
    printf '%s\n' "${url}"
}

confirm_upgrade() {
    if ((ASSUME_YES)); then
        return 0
    fi
    local answer=""
    read -r -p "确认继续升级？[y/N] " answer || answer=""
    case "${answer}" in
        y|Y|yes|YES) return 0 ;;
        *)
            log "已取消升级，未修改任何文件。"
            exit 0
            ;;
    esac
}

detect_bluegreen() {
    [[ -f "${ROOT_DIR}/scripts/bluegreen_deploy.sh" ]] || return 0
    command -v systemctl >/dev/null 2>&1 || return 0
    if systemctl is-active --quiet crewdeck-hub-router.service 2>/dev/null \
        || systemctl is-active --quiet tail-ai-hub-router.service 2>/dev/null; then
        BLUEGREEN=1
        warn "检测到当前为双槽蓝绿生产环境（router 服务正在运行）。"
        warn "拉取代码后请使用 ./scripts/bluegreen_deploy.sh 进行无感发布，避免直接执行 systemctl restart。"
    fi
}

restart_service() {
    if ((NO_RESTART)); then
        log "已指定 --no-restart，跳过服务重启。请稍后手动重启服务使新版本生效。"
        return 0
    fi
    if ((BLUEGREEN)); then
        warn "当前为双槽蓝绿环境，脚本不会执行 systemctl restart。"
        warn "请执行 ./scripts/bluegreen_deploy.sh 完成无感发布。"
        return 0
    fi
    if ! command -v systemctl >/dev/null 2>&1; then
        log "未检测到 systemd，请按实际部署方式手动重启 Hub 服务。"
        return 0
    fi
    local svc=""
    local candidate
    for candidate in crewdeck-hub.service tail-ai-hub.service; do
        if systemctl is-enabled --quiet "${candidate}" 2>/dev/null; then
            svc="${candidate}"
            break
        fi
    done
    if [[ -z "${svc}" ]]; then
        log "未检测到已启用的单实例 systemd 服务（crewdeck-hub.service / tail-ai-hub.service）。"
        log "请按实际部署方式手动重启 Hub 服务。"
        return 0
    fi
    log "正在重启 systemd 服务：${svc}"
    if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
        systemctl restart "${svc}"
    elif command -v sudo >/dev/null 2>&1 && sudo -n systemctl restart "${svc}"; then
        :
    else
        systemctl restart "${svc}" || fail "重启 ${svc} 失败，请手动执行：sudo systemctl restart ${svc}"
    fi
    log "服务已重启：${svc}"
}

detect_bluegreen

CURRENT_VERSION="$(local_version)"

if ((CHECK_ONLY)); then
    fetch_latest_release
    report_release_check "${CURRENT_VERSION}"
    exit 0
fi

if [[ -d "${ROOT_DIR}/.git" ]]; then
    MODE="git"
elif [[ -f "${ROOT_DIR}/docker-compose.yml" || -f "${ROOT_DIR}/docker-compose.yaml" \
    || -f "${ROOT_DIR}/compose.yaml" || -f "${ROOT_DIR}/compose.yml" ]]; then
    MODE="docker"
else
    MODE="archive"
fi

if [[ "${MODE}" == "archive" ]]; then
    log "当前目录既不是 Git 仓库，也未检测到 Docker Compose 配置，判定为压缩包解压安装模式。"
    RELEASE_URL="$(latest_release_page)"
    cat <<EOF
最新 Release 下载地址：${RELEASE_URL}
Release 列表页面：https://github.com/${REPO}/releases

手动升级步骤：
  1. 下载并解压最新版本压缩包；
  2. 仅覆盖程序代码与脚本文件；
  3. 务必保留现有的 .env 配置文件以及 data/、logs/、backups/、home/ 目录；
  4. 覆盖完成后按原有方式重启 Hub 服务。
已安全退出，未修改任何文件。
EOF
    exit 0
fi

if [[ "${MODE}" == "docker" ]]; then
    log "检测到 Docker Compose 部署模式。"
    confirm_upgrade
    command -v docker >/dev/null 2>&1 || fail "未找到 docker 命令，无法执行容器升级。"
    log "正在拉取最新镜像 ..."
    (cd "${ROOT_DIR}" && docker compose pull)
    if ((NO_RESTART)); then
        log "已指定 --no-restart，仅拉取镜像，未重启容器。"
    else
        log "正在重建并启动容器 ..."
        (cd "${ROOT_DIR}" && docker compose up -d)
    fi
    exit 0
fi

# 源码模式：先检查脏工作区，绝不覆盖本地未提交修改。
DIRTY_STATUS="$(git -C "${ROOT_DIR}" status --porcelain)"
if [[ -n "${DIRTY_STATUS}" ]]; then
    warn "检测到工作区存在未提交修改，为避免覆盖本地改动已中止升级："
    printf '%s\n' "${DIRTY_STATUS}" >&2
    warn "请先执行 git stash 或提交这些修改后再重试。脚本不会强制丢弃任何本地改动。"
    exit 1
fi

confirm_upgrade

BACKUP_DIR="${ROOT_DIR}/backups/upgrade-$(date +%Y%m%d-%H%M%S)-$$"
mkdir -p "${BACKUP_DIR}"
if [[ -f "${ROOT_DIR}/VERSION" ]]; then
    cp -p "${ROOT_DIR}/VERSION" "${BACKUP_DIR}/VERSION"
fi
OLD_COMMIT="$(git -C "${ROOT_DIR}" rev-parse HEAD 2>/dev/null || echo unknown)"
printf '%s\n' "${OLD_COMMIT}" > "${BACKUP_DIR}/commit.txt"
log "已备份 VERSION 与当前提交记录到：${BACKUP_DIR}"

log "正在获取远端标签与提交 ..."
git -C "${ROOT_DIR}" fetch --tags

if [[ -n "${TARGET_REF}" ]]; then
    log "正在切换到指定引用：${TARGET_REF}"
    git -C "${ROOT_DIR}" checkout "${TARGET_REF}"
else
    log "正在快进拉取最新代码 ..."
    git -C "${ROOT_DIR}" pull --ff-only
fi

if [[ -f "${ROOT_DIR}/requirements.txt" && -x "${ROOT_DIR}/.venv/bin/pip" ]]; then
    log "正在安装或更新 Python 依赖 ..."
    "${ROOT_DIR}/.venv/bin/pip" install -r "${ROOT_DIR}/requirements.txt"
else
    log "未检测到 requirements.txt 或 .venv/bin/pip，跳过依赖安装。"
fi

if command -v node >/dev/null 2>&1 && [[ -f "${ROOT_DIR}/scripts/build_app_js.mjs" ]]; then
    log "正在重建前端静态资源 ..."
    (cd "${ROOT_DIR}" && node scripts/build_app_js.mjs)
else
    log "未检测到 node 或 scripts/build_app_js.mjs，跳过静态资源重建。"
fi

NEW_VERSION="$(local_version)"
NEW_COMMIT="$(git -C "${ROOT_DIR}" rev-parse HEAD 2>/dev/null || echo unknown)"
log "代码升级完成：版本 ${CURRENT_VERSION} -> ${NEW_VERSION}"
log "当前提交：${NEW_COMMIT}"

restart_service
log "升级流程结束。"
