#!/usr/bin/env bash
# Finder 双击时先进入脚本目录，再复用通用 Shell 启动逻辑。
cd "$(dirname "$0")" && cd "." && exec ./start.sh "$@"
