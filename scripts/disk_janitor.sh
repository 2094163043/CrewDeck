#!/usr/bin/env bash
# CrewDeck Hub 磁盘轮转脚本：默认只演练，显式 --apply 才执行删除。
# 仅处理下方写死的白名单目录；所有删除均通过 find -delete 完成，不拼接 rm 命令。
set -euo pipefail
export LC_ALL=C
shopt -s nullglob

readonly BASE="/data/apps/crewdeck-hub"
readonly HOME_DIR="$BASE/home"
readonly SNAPS_DIR="$BASE/data/subagent_snaps"
readonly WORKBUDDY_ACCOUNTS="$HOME_DIR/.engine-accounts/workbuddy"
readonly CODEX_ACCOUNTS="$HOME_DIR/.engine-accounts/codex"
readonly BACKUPS_DIR="$BASE/backups"
readonly DIST_DIR="$BASE/workspaces/default/cloud-video-android/dist"
readonly HUB_DB="$BASE/data/hub.db"

MODE="dry-run"
SNAPS_DAYS=3
CLEAN_CODEX_TMP_ALL=0

usage() {
  printf '%s\n' \
    '用法：disk_janitor.sh [--dry-run|--apply] [--snaps-days N] [--clean-codex-tmp-all]' \
    '  --dry-run                默认模式，只打印候选与预估体积' \
    '  --apply                  实际执行白名单轮转' \
    '  --snaps-days N           快照年龄阈值，默认 3；本次首跑可用 2' \
    '  --clean-codex-tmp-all    清空 codex .tmp 内部全部残留，仅限一次性维护' \
    '  -h, --help               显示帮助'
}

die() {
  printf '[ERROR] %s\n' "$*" >&2
  exit 1
}

while (($# > 0)); do
  case "$1" in
    --dry-run)
      MODE="dry-run"
      shift
      ;;
    --apply)
      MODE="apply"
      shift
      ;;
    --snaps-days)
      (($# >= 2)) || die '--snaps-days 缺少参数'
      [[ "$2" =~ ^[0-9]+$ ]] || die '--snaps-days 必须为非负整数'
      SNAPS_DAYS=$((10#$2))
      shift 2
      ;;
    --clean-codex-tmp-all)
      CLEAN_CODEX_TMP_ALL=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "未知参数：$1"
      ;;
  esac
done

((SNAPS_DAYS >= 1)) || die '--snaps-days 必须至少为 1'
((SNAPS_DAYS <= 3650)) || die '--snaps-days 不能超过 3650'

if [[ "$MODE" == "apply" ]]; then
  readonly ACTION="[APPLY]"
else
  readonly ACTION="[DRY-RUN]"
fi

# 目录必须位于项目前缀内、非空且不是符号链接，防止路径拼错后误删。
require_dir() {
  local dir="$1"
  [[ -n "$dir" && ( "$dir" == "$BASE" || "$dir" == "$BASE/"* ) ]] || die "拒绝项目前缀外目录：$dir"
  [[ -d "$dir" && ! -L "$dir" ]] || die "目录不存在或为符号链接：$dir"
}

assert_under() {
  local path="$1"
  local root="$2"
  [[ -n "$path" && -n "$root" && "$path" == "$root/"* ]] || die "拒绝白名单根目录外路径：$path"
}

# 删除前再次校验候选路径，确保只可能来自六项白名单规则。
assert_allowed_candidate() {
  local path="$1"
  [[ -n "$path" && "$path" == "$BASE/"* && "$path" != "$BASE/" && "$path" != */ ]] || die "非法候选路径：$path"
  case "$path" in
    "$SNAPS_DIR"/*) ;;
    "$HOME_DIR/.codebuddy/logs"/*|"$HOME_DIR/.codebuddy/traces"/*) ;;
    "$WORKBUDDY_ACCOUNTS"/*/.codebuddy/logs/*|"$WORKBUDDY_ACCOUNTS"/*/.codebuddy/traces/*|"$WORKBUDDY_ACCOUNTS"/*/.codebuddy/file-history/*) ;;
    "$HOME_DIR/.codex/.tmp"/*) ;;
    "$CODEX_ACCOUNTS"/*/.codex/.tmp/*) ;;
    "$BACKUPS_DIR"/*) ;;
    "$DIST_DIR"/YunYingVideo-*.apk|"$DIST_DIR"/YunYingVideo-*.apk.sha256) ;;
    *) die "候选路径不在允许规则内：$path" ;;
  esac
}

readonly -a JANITOR_GROUPS=(subagent_snaps codebuddy codex_tmp backups apk)
declare -A GROUP_COUNT=(
  [subagent_snaps]=0
  [codebuddy]=0
  [codex_tmp]=0
  [backups]=0
  [apk]=0
)
declare -A GROUP_KIB=(
  [subagent_snaps]=0
  [codebuddy]=0
  [codex_tmp]=0
  [backups]=0
  [apk]=0
)
declare -a CANDIDATES=()
declare -a LOG_ROOTS=()
LAST_KIB=0

# 收集候选并估算实际占用；文件在并发业务中消失时直接跳过。
add_candidate() {
  local group="$1"
  local path="$2"
  local preset_kib="${3:-}"
  local size_line=""
  local kib=""
  assert_allowed_candidate "$path"
  [[ -e "$path" || -L "$path" ]] || return 0
  if [[ -n "$preset_kib" ]]; then
    kib="$preset_kib"
  else
    if ! size_line=$(du -sk -- "$path" 2>/dev/null); then
      return 0
    fi
    read -r kib _ <<< "$size_line"
  fi
  [[ "$kib" =~ ^[0-9]+$ ]] || die "无法解析目录体积：$path"
  CANDIDATES+=("$path")
  GROUP_COUNT[$group]=$(( ${GROUP_COUNT[$group]:-0} + 1 ))
  GROUP_KIB[$group]=$(( ${GROUP_KIB[$group]:-0} + kib ))
  LAST_KIB=$kib
}

print_group_samples() {
  local group="$1"
  local limit="$2"
  local -a matches=()
  local path=""
  for path in "${CANDIDATES[@]}"; do
    case "$path" in
      "$SNAPS_DIR"/*) [[ "$group" == "subagent_snaps" ]] && matches+=("$path") ;;
      "$HOME_DIR/.codebuddy/logs"/*|"$HOME_DIR/.codebuddy/traces"/*|"$WORKBUDDY_ACCOUNTS"/*/.codebuddy/logs/*|"$WORKBUDDY_ACCOUNTS"/*/.codebuddy/traces/*|"$WORKBUDDY_ACCOUNTS"/*/.codebuddy/file-history/*) [[ "$group" == "codebuddy" ]] && matches+=("$path") ;;
      "$HOME_DIR/.codex/.tmp"/*|"$CODEX_ACCOUNTS"/*/.codex/.tmp/*) [[ "$group" == "codex_tmp" ]] && matches+=("$path") ;;
      "$BACKUPS_DIR"/*) [[ "$group" == "backups" ]] && matches+=("$path") ;;
      "$DIST_DIR"/YunYingVideo-*.apk|"$DIST_DIR"/YunYingVideo-*.apk.sha256) [[ "$group" == "apk" ]] && matches+=("$path") ;;
    esac
  done
  ((${#matches[@]} > 0)) || return 0
  if ((${#matches[@]} <= limit)); then
    for path in "${matches[@]}"; do printf '  - %s\n' "$path"; done
  else
    local head=$((limit / 2))
    local tail=$((limit - head))
    local i=0
    for ((i = 0; i < head; i++)); do printf '  - %s\n' "${matches[$i]}"; done
    printf '  - ...（省略 %d 项）...\n' "$((${#matches[@]} - limit))"
    for ((i = ${#matches[@]} - tail; i < ${#matches[@]}; i++)); do printf '  - %s\n' "${matches[$i]}"; done
  fi
}

collect_snaps() {
  require_dir "$SNAPS_DIR"
  local now_epoch=""
  local -a entries=()
  local entry=""
  local ts=""
  local path=""
  local mtime_sec=0
  local idx=0
  now_epoch=$(date +%s)
  mapfile -d '' -t entries < <(find "$SNAPS_DIR" -mindepth 1 -maxdepth 1 -type d -printf '%T@|%p\0' | sort -z -nr)
  for entry in "${entries[@]}"; do
    ts=${entry%%|*}
    path=${entry#*|}
    assert_under "$path" "$SNAPS_DIR"
    idx=$((idx + 1))
    ((idx > 10)) || continue
    mtime_sec=${ts%%.*}
    if ((now_epoch - mtime_sec > SNAPS_DAYS * 86400)); then
      add_candidate subagent_snaps "$path"
    fi
  done
  printf '%s [subagent_snaps] 保留最新 10 份，仅清理修改时间超过 %d 天的旧目录：%d 个，预估 %d KiB\n' \
    "$ACTION" "$SNAPS_DAYS" "${GROUP_COUNT[subagent_snaps]:-0}" "${GROUP_KIB[subagent_snaps]:-0}"
  print_group_samples subagent_snaps 8
}

collect_logs() {
  local -a roots=()
  local root=""
  local name=""
  local account=""
  local codebuddy=""
  for name in logs traces; do
    root="$HOME_DIR/.codebuddy/$name"
    if [[ -e "$root" || -L "$root" ]]; then roots+=("$root"); fi
  done
  if [[ -d "$WORKBUDDY_ACCOUNTS" && ! -L "$WORKBUDDY_ACCOUNTS" ]]; then
    for account in "$WORKBUDDY_ACCOUNTS"/*; do
      [[ -d "$account" && ! -L "$account" ]] || continue
      assert_under "$account" "$WORKBUDDY_ACCOUNTS"
      codebuddy="$account/.codebuddy"
      [[ -d "$codebuddy" && ! -L "$codebuddy" ]] || continue
      for name in logs traces file-history; do
        root="$codebuddy/$name"
        if [[ -e "$root" || -L "$root" ]]; then roots+=("$root"); fi
      done
    done
  fi
  for root in "${roots[@]}"; do
    [[ -L "$root" ]] && die "拒绝符号链接日志根目录：$root"
    [[ -d "$root" ]] || continue
    require_dir "$root"
    LOG_ROOTS+=("$root")
    local -a files=()
    local -a samples=()
    local entry=""
    local file=""
    local blocks=0
    local file_kib=0
    local root_count=0
    local root_kib=0
    # find 一次输出 512 字节块数与路径，避免对上万份日志逐个启动 du。
    mapfile -d '' -t files < <(find "$root" -xdev -type f -mtime +7 -printf '%b\t%p\0' | sort -z -t $'\t' -k2,2)
    for entry in "${files[@]}"; do
      blocks=${entry%%$'\t'*}
      file=${entry#*$'\t'}
      [[ "$blocks" =~ ^[0-9]+$ ]] || die "无法解析日志块数：$file"
      file_kib=$(((blocks + 1) / 2))
      add_candidate codebuddy "$file" "$file_kib"
      root_count=$((root_count + 1))
      root_kib=$((root_kib + LAST_KIB))
      if ((${#samples[@]} < 2)); then samples+=("$file"); fi
    done
    if ((root_count > 0)); then
      printf '%s [codebuddy] %s：%d 个超过 7 天的普通文件，预估 %d KiB\n' "$ACTION" "$root" "$root_count" "$root_kib"
      for file in "${samples[@]}"; do printf '  - %s\n' "$file"; done
    fi
  done
}

collect_codex_tmp() {
  local -a roots=("$HOME_DIR/.codex/.tmp")
  local root=""
  local account=""
  if [[ -d "$CODEX_ACCOUNTS" && ! -L "$CODEX_ACCOUNTS" ]]; then
    for account in "$CODEX_ACCOUNTS"/*; do
      [[ -d "$account" && ! -L "$account" ]] || continue
      assert_under "$account" "$CODEX_ACCOUNTS"
      root="$account/.codex/.tmp"
      if [[ -e "$root" || -L "$root" ]]; then roots+=("$root"); fi
    done
  fi
  for root in "${roots[@]}"; do
    [[ -e "$root" || -L "$root" ]] || continue
    [[ -L "$root" ]] && die "拒绝符号链接 codex 临时目录：$root"
    require_dir "$root"
    local -a entries=()
    local -a samples=()
    local path=""
    local root_count=0
    local root_kib=0
    if ((CLEAN_CODEX_TMP_ALL)); then
      mapfile -d '' -t entries < <(find "$root" -xdev -mindepth 1 -maxdepth 1 -print0 | sort -z)
    else
      mapfile -d '' -t entries < <(find "$root" -xdev -mindepth 1 -maxdepth 1 -mtime +7 -print0 | sort -z)
    fi
    for path in "${entries[@]}"; do
      add_candidate codex_tmp "$path"
      root_count=$((root_count + 1))
      root_kib=$((root_kib + LAST_KIB))
      if ((${#samples[@]} < 4)); then samples+=("$path"); fi
    done
    if ((root_count > 0)); then
      printf '%s [codex_tmp] %s：%d 个内部条目，预估 %d KiB\n' "$ACTION" "$root" "$root_count" "$root_kib"
      for path in "${samples[@]}"; do printf '  - %s\n' "$path"; done
    fi
  done
}

collect_backups() {
  require_dir "$BACKUPS_DIR"
  local -a entries=()
  local path=""
  local name=""
  mapfile -d '' -t entries < <(find "$BACKUPS_DIR" -mindepth 1 -maxdepth 1 -mtime +14 \( -type d -o -type f \) -print0 | sort -z)
  for path in "${entries[@]}"; do
    name=${path##*/}
    # bluegreen-drain-* 永久豁免；含 prod-before 的目录也永久豁免，避免未来整目录轮转误删受保护原件。
    case "$name" in
      bluegreen-drain-*|tablet-thinking-refactor-20261218) continue ;;
    esac
    add_candidate backups "$path"
  done
  printf '%s [backups] 仅清理超过 14 天的一级目录/文件（永久豁免 bluegreen-drain-* 与 prod-before 所在目录）：%d 个，预估 %d KiB\n' \
    "$ACTION" "${GROUP_COUNT[backups]:-0}" "${GROUP_KIB[backups]:-0}"
  print_group_samples backups 10
}

collect_apks() {
  require_dir "$DIST_DIR"
  local -a names=()
  local name=""
  local apk=""
  local sha=""
  local idx=0
  mapfile -d '' -t names < <(find "$DIST_DIR" -mindepth 1 -maxdepth 1 -type f -name 'YunYingVideo-*.apk' -printf '%f\0' | sort -zVr)
  for name in "${names[@]}"; do
    idx=$((idx + 1))
    ((idx > 2)) || continue
    apk="$DIST_DIR/$name"
    sha="$apk.sha256"
    add_candidate apk "$apk"
    if [[ -f "$sha" && ! -L "$sha" ]]; then
      add_candidate apk "$sha"
    fi
  done
  printf '%s [apk] 按版本号保留最新 2 版 APK 及对应 sha256，latest.json 永不参与：%d 个文件，预估 %d KiB\n' \
    "$ACTION" "${GROUP_COUNT[apk]:-0}" "${GROUP_KIB[apk]:-0}"
  print_group_samples apk 12
}

inspect_disk() {
  local avail_human=""
  local use_human=""
  local use_pct=0
  local hub_bytes=0
  local hub_mib="0.0"
  read -r avail_human use_human < <(df -h --output=avail,pcent /data | tail -n 1)
  use_pct=${use_human%%%}
  [[ "$use_pct" =~ ^[0-9]+$ ]] || die "无法解析 /data 使用率：$use_human"
  printf '[INFO] /data 占用：%s，可用空间：%s\n' "$use_human" "$avail_human"
  if ((use_pct >= 75)); then
    printf '[WARN] /data 使用率 %s%% 已达到告警阈值 75%%\n' "$use_pct"
  fi
  if [[ -f "$HUB_DB" && ! -L "$HUB_DB" ]]; then
    hub_bytes=$(stat -c '%s' -- "$HUB_DB")
    hub_mib=$(awk -v bytes="$hub_bytes" 'BEGIN { printf "%.1f", bytes / 1048576 }')
    printf '[INFO] hub.db 大小：%s 字节（%s MiB）\n' "$hub_bytes" "$hub_mib"
    if ((hub_bytes >= 1536 * 1024 * 1024)); then
      printf '[WARN] hub.db 大小 %s MiB 已达到告警阈值 1536 MiB\n' "$hub_mib"
    fi
  else
    printf '[WARN] hub.db 不存在或不是普通文件：%s\n' "$HUB_DB"
  fi
}

require_dir "$BASE"
require_dir "$HOME_DIR"
require_dir "$SNAPS_DIR"
require_dir "$BACKUPS_DIR"
require_dir "$DIST_DIR"

printf '[INFO] CrewDeck Hub 磁盘轮转模式：%s；快照阈值：%d 天；codex .tmp 全清：%s\n' \
  "$MODE" "$SNAPS_DAYS" "$([[ "$CLEAN_CODEX_TMP_ALL" == 1 ]] && printf yes || printf no)"

collect_snaps
collect_logs
collect_codex_tmp
collect_backups
collect_apks

total_count=${#CANDIDATES[@]}
total_kib=0
for group in "${JANITOR_GROUPS[@]}"; do
  total_kib=$((total_kib + ${GROUP_KIB[$group]:-0}))
  printf '[SUMMARY] [%s] 候选 %d 项，预估 %d KiB\n' "$group" "${GROUP_COUNT[$group]:-0}" "${GROUP_KIB[$group]:-0}"
done
printf '[SUMMARY] 合计候选 %d 项，预估释放 %d KiB（%s MiB）\n' \
  "$total_count" "$total_kib" "$(awk -v kib="$total_kib" 'BEGIN { printf "%.1f", kib / 1024 }')"

if [[ "$MODE" == "dry-run" ]]; then
  printf '[DRY-RUN] 未删除任何文件；确认输出无误后使用 --apply 执行。\n'
else
  for path in "${CANDIDATES[@]}"; do
    assert_allowed_candidate "$path"
    [[ -e "$path" || -L "$path" ]] || continue
    find -P "$path" -xdev -depth -delete
  done
  # 仅清理日志根目录下的空子目录，logs/traces/file-history 根目录本身保留。
  for root in "${LOG_ROOTS[@]}"; do
    [[ -d "$root" && ! -L "$root" ]] || continue
    find "$root" -xdev -mindepth 1 -depth -type d -empty -delete
  done
  printf '[APPLY] 白名单轮转完成：处理 %d 项候选。\n' "$total_count"
fi

inspect_disk
