#!/usr/bin/env bash
set -euo pipefail

# 切换到脚本所在目录，确保从任意路径调用都能找到项目文件。
cd "$(dirname "$0")"
cd "."

# 禁止生成 Python 字节码，保持开源目录整洁。
export PYTHONDONTWRITEBYTECODE=1

DRY_RUN=0
case "${1:-}" in
  --check|--dry-run) DRY_RUN=1 ;;
  "") ;;
  *)
    echo "[参数错误] 用法：./start.sh [--dry-run]"
    exit 2
    ;;
esac

# 查找满足版本要求的 Python 3.11+。
PYTHON_BIN=""
for candidate in python3.13 python3.12 python3.11 python3 python; do
  if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c "import sys; raise SystemExit(0 if sys.version_info >= (3,11) else 1)" >/dev/null 2>&1; then
    PYTHON_BIN="$candidate"
    break
  fi
done

if [[ -z "$PYTHON_BIN" ]]; then
  echo "[未找到 Python] 请先安装 Python 3.11+，并确保 python3 或 python 在 PATH 中。"
  exit 1
fi
if [[ ! -f app.py || ! -f requirements.txt ]]; then
  echo "[启动失败] 当前目录缺少 app.py 或 requirements.txt。"
  exit 1
fi

# Shell 版默认使用全项目统一端口 18880，与 Windows 版及服务端保持一致。
export HUB_HTTP_PORT="${HUB_HTTP_PORT:-18880}"

if [[ "$DRY_RUN" == "1" ]]; then
  echo "[检测通过] Python 3.11+ 已就绪，项目文件完整。"
  echo "[检测通过] 默认工作台地址：http://127.0.0.1:${HUB_HTTP_PORT}"
  exit 0
fi

REQ_HASH="$("$PYTHON_BIN" -c "import hashlib,pathlib; print(hashlib.sha256(pathlib.Path('requirements.txt').read_bytes()).hexdigest())")"
OLD_REQ_HASH=""
if [[ -f .venv/.reqs.sha256 ]]; then
  OLD_REQ_HASH="$(<.venv/.reqs.sha256)"
fi

# 虚拟环境不存在或依赖清单变化时自动创建并安装依赖。
if [[ ! -x .venv/bin/python || "$REQ_HASH" != "$OLD_REQ_HASH" ]]; then
  if [[ ! -x .venv/bin/python ]]; then
    echo "[准备环境] 正在创建虚拟环境……"
    "$PYTHON_BIN" -m venv .venv
  else
    echo "[准备环境] 检测到依赖清单变化，正在更新依赖……"
  fi
  .venv/bin/python -m pip install -r requirements.txt
  printf '%s\n' "$REQ_HASH" > .venv/.reqs.sha256
fi

echo "[启动工作台] http://127.0.0.1:${HUB_HTTP_PORT}"

# 后台等待健康接口；仅在图形桌面环境或 macOS 中自动打开浏览器。
(
  ready=0
  for ((i = 0; i < 30; i++)); do
    if .venv/bin/python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:${HUB_HTTP_PORT}/api/health', timeout=1).read(1)" >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 0.4
  done
  if [[ "$ready" == "1" ]]; then
    if [[ "$(uname -s)" == "Darwin" ]]; then
      open "http://127.0.0.1:${HUB_HTTP_PORT}" >/dev/null 2>&1 || true
    elif [[ -n "${DISPLAY:-}" || -n "${WAYLAND_DISPLAY:-}" ]]; then
      if command -v xdg-open >/dev/null 2>&1; then
        xdg-open "http://127.0.0.1:${HUB_HTTP_PORT}" >/dev/null 2>&1 || true
      fi
    fi
  fi
) &

# 前台运行服务，保持日志可见并让信号直接传递给服务进程。
exec .venv/bin/python app.py
