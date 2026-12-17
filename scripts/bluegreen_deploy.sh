#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
python=.venv/bin/python
router=http://127.0.0.1:18880
router_unit=crewdeck-hub-router.service
single=crewdeck-hub.service
wait_old=0
runtime=${HUB_RUNTIME_DIR:-data/runtime}
CONTROL_TOKEN=

fail() { echo "$*" >&2; exit 1; }
ctl() { timeout 75 sudo -n systemctl "$@"; }
ensure_control_token() {
    [[ -n $CONTROL_TOKEN ]] && return 0
    CONTROL_TOKEN=$("$python" - "$runtime" <<'PY'
import os, secrets, sys, tempfile
from pathlib import Path
runtime = Path(sys.argv[1])
runtime.mkdir(parents=True, exist_ok=True)
path = runtime / 'control.token'
token = secrets.token_urlsafe(32)
fd, temporary = tempfile.mkstemp(prefix='.control.token.', dir=runtime)
try:
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, 'w') as out:
        out.write(token)
        out.flush()
        os.fsync(out.fileno())
    try:
        os.link(temporary, path)
    except FileExistsError:
        pass
finally:
    Path(temporary).unlink(missing_ok=True)
os.chmod(path, 0o600)
print(path.read_text().strip())
PY
)
}
control_curl() {
    local url=$1 config
    shift
    if [[ $url == "$router"/__router__/* || $url == http://127.0.0.1:18881/internal/* || $url == http://127.0.0.1:18882/internal/* ]]; then
        ensure_control_token
        printf -v config 'header = "X-CrewDeck-Control-Token: %s"\nheader = "X-TailAI-Control-Token: %s"\n' "$CONTROL_TOKEN" "$CONTROL_TOKEN"
        curl --noproxy '*' -fsS --connect-timeout 2 --max-time 12 -K - "$@" "$url" <<<"$config"
    else
        curl --noproxy '*' -fsS --connect-timeout 2 --max-time 12 "$@" "$url"
    fi
}
get() { control_curl "$1" --max-time 6; }
post() { control_curl "$1" -H 'Content-Type: application/json' -d "$2"; }
field() { "$python" -c 'import json,sys; print(json.load(sys.stdin)[sys.argv[1]] or "")' "$1"; }
unit() { echo "crewdeck-hub@$1.service"; }
url() {
    case "$1" in
        blue) echo http://127.0.0.1:18881 ;;
        green) echo http://127.0.0.1:18882 ;;
        *) fail "未知槽位 $1" ;;
    esac
}
unit_state() { timeout 5 systemctl show -p ActiveState --value "$1"; }
ready() {
    local slot=$1 data pid
    # 轮询间隔 0.2s、上限 100 次，总超时保持 20s。
    for ((i=0; i<100; i++)); do
        if data=$(get "$(url "$slot")/api/health" 2>/dev/null); then
            pid=$(timeout 5 systemctl show "$(unit "$slot")" -p MainPID --value)
            if "$python" -c 'import json,sys
d=json.load(sys.stdin)
sys.exit(0 if d["ok"] and d["slot"] == sys.argv[1] and not d["draining"] and d["pid"] == int(sys.argv[2]) else 1)' "$slot" "$pid" <<<"$data"; then
                return 0
            fi
        fi
        sleep .2
    done
    return 1
}
paused_queues() {
    "$python" -c 'import json,sys; print(", ".join(json.load(sys.stdin).get("paused_queue_thread_ids", [])))'
}
report_paused() {
    echo "$1 排空被暂停队列阻塞：$2。请在对应会话继续发送或按需移除待发消息；旧槽保持运行。" >&2
}
status() {
    local slot state data paused
    echo "单实例 $(unit_state "$single")，路由器 $(unit_state "$router_unit")"
    if [[ $(unit_state "$router_unit") == active ]]; then
        get "$router/__router__/status"; echo
    fi
    for slot in blue green; do
        state=$(unit_state "$(unit "$slot")")
        echo "$slot $state"
        if [[ $state == active ]]; then
            data=$(get "$(url "$slot")/internal/runtime-status")
            echo "$data"
            paused=$(paused_queues <<<"$data")
            if [[ $(field draining <<<"$data") == True && -n $paused ]]; then report_paused "$slot" "$paused"; fi
        fi
    done
}
rollback_guide() {
    cat <<'EOF'
两槽从同一源码目录启动。版本回退时，先按备份差异恢复目标版本，再运行日常发布命令。
如需退回单实例，请从独立 SSH 终端操作，在维护窗口暂停新请求并用 --status 确认两槽任务和队列都为空。
  sudo systemctl stop crewdeck-hub-router.service
  sudo systemctl stop crewdeck-hub@blue.service crewdeck-hub@green.service
  sudo systemctl disable crewdeck-hub-router.service crewdeck-hub@blue.service crewdeck-hub@green.service
  sudo systemctl enable --now crewdeck-hub.service
  curl --noproxy '*' -fsS --max-time 5 http://127.0.0.1:18880/api/health
按需对照 backups/bluegreen-drain-<timestamp>/ 回退蓝绿差异。保留共享库、原单元及同期源码改动。
EOF
}
compile() { "$python" -W error -m compileall -q -j 0 app.py router.py modules/; }
bootstrap() {
    [[ $(unit_state "$single") == active ]] || fail '首次迁移需要正在运行的单实例'
    for u in "$router_unit" "$(unit blue)" "$(unit green)"; do
        [[ $(unit_state "$u") == inactive ]] || fail "$u 尚未停止，请先检查 --status"
    done
    if grep -Eq '(crewdeck-hub|tail-ai-hub)(@[^/]+)?\.service' /proc/self/cgroup; then
        fail '首次迁移请在独立 SSH 终端执行，避免旧服务退出时中断脚本'
    fi
    local health
    health=$(get "$router/api/health")
    "$python" -c 'import json,sqlite3,sys
from pathlib import Path
d=json.load(sys.stdin)
with sqlite3.connect(Path("data/hub.db").resolve().as_uri()+"?mode=ro",uri=True) as db:
    busy=db.execute("SELECT EXISTS(SELECT 1 FROM threads WHERE last_status=?)",("running",)).fetchone()[0]
sys.exit(0 if d.get("ok") and not busy and not d.get("active_count") else "单实例仍有任务或健康异常")' <<<"$health"
    ctl stop "$single"
    # 单实例与蓝槽共用出口端口；入口恢复前的失败要释放端口并恢复原服务。
    if ! ctl start "$(unit blue)" || ! ready blue || ! ctl start "$router_unit" ||
       ! wait_router || ! post "$router/__router__/switch" '{"active_slot":"blue","active_upstream":"http://127.0.0.1:18881","draining_slot":null}' ||
       ! confirm_blue; then
        ctl stop "$router_unit" "$(unit blue)"
        ctl start "$single"
        fail '首次迁移失败，已启动原单实例'
    fi
    ctl enable "$(unit blue)" "$router_unit"
    ctl disable "$single"
    status
}
wait_router() {
    # 轮询间隔 0.2s、上限 100 次，总超时保持 20s。
    for ((i=0; i<100; i++)); do
        if get "$router/__router__/status" >/dev/null 2>&1; then return 0; fi
        sleep .2
    done
    return 1
}
confirm_blue() {
    local health
    health=$(get "$router/api/health") && [[ $(field slot <<<"$health") == blue ]]
}
drain_old() {
    local old=$1 old_unit state data paused
    old_unit=$(unit "$old")
    if [[ $(unit_state "$old_unit") == active ]]; then
        if ! post "$(url "$old")/internal/drain" '{}'; then
            [[ $(unit_state "$old_unit") == inactive ]] || fail "已切流；请重运行脚本以继续排空 $old"
        fi
        echo
    fi
    if ((wait_old)); then
        while :; do
            state=$(unit_state "$old_unit")
            case "$state" in
                inactive) break ;;
                active)
                    if data=$(get "$(url "$old")/internal/runtime-status" 2>/dev/null); then
                        paused=$(paused_queues <<<"$data")
                        if [[ -n $paused ]]; then report_paused "$old" "$paused"; return 2; fi
                    fi
                    sleep 2 ;;
                deactivating) sleep 2 ;;
                *) fail "$old_unit 状态异常：$state" ;;
            esac
        done
        for ((i=0; i<20; i++)); do
            state=$(get "$router/__router__/status")
            [[ -z $(field draining_slot <<<"$state") ]] && return
            sleep 1
        done
        fail '旧槽已退出，路由器尚未确认摘除'
    fi
}
deploy() {
    local state old next pending payload after
    [[ $(unit_state "$router_unit") == active ]] || fail '路由器未运行。首次迁移请在空闲维护窗口使用 --bootstrap'
    state=$(get "$router/__router__/status")
    old=$(field active_slot <<<"$state")
    pending=$(field draining_slot <<<"$state")
    if [[ -n $pending ]]; then
        echo "继续上一次发布，$pending 正在排空"
        ctl enable "$(unit "$old")"
        ctl disable "$(unit "$pending")"
        drain_old "$pending"
        status
        return
    fi
    case "$old" in blue) next=green ;; green) next=blue ;; *) fail '路由器返回未知主槽' ;; esac
    [[ $(unit_state "$(unit "$next")") =~ ^(inactive|failed)$ ]] || fail "$next 已在运行，无法作为空闲槽发布"
    ctl enable "$(unit "$old")" "$router_unit"
    if ! ctl start "$(unit "$next")" || ! ready "$next"; then
        ctl stop "$(unit "$next")"
        fail "$next 启动失败，流量仍在 $old"
    fi
    # 先保证新槽重启后可用，确认切流后才撤销旧槽的开机启动。
    if ! ctl enable "$(unit "$next")"; then
        ctl stop "$(unit "$next")"
        fail "无法启用 $next 开机启动，未切流"
    fi
    payload=$(printf '{"active_slot":"%s","active_upstream":"%s","expected_active_slot":"%s"}' "$next" "$(url "$next")" "$old")
    if ! post "$router/__router__/switch" "$payload"; then
        after=$(get "$router/__router__/status") || fail '切流结果未知，已保留两个槽位，请查看 --status'
        if [[ $(field active_slot <<<"$after") == "$old" && -z $(field draining_slot <<<"$after") ]]; then
            ctl disable "$(unit "$next")"
            ctl stop "$(unit "$next")"
            fail '切流失败，流量仍在原槽'
        fi
        [[ $(field active_slot <<<"$after") == "$next" && $(field draining_slot <<<"$after") == "$old" ]] ||
            fail '路由状态已改变，请查看 --status'
    fi
    echo
    ctl disable "$(unit "$old")"
    drain_old "$old"
    status
}

(($# <= 1)) || fail '用法：bluegreen_deploy.sh [--status|--bootstrap|--wait|--rollback]'
case "${1:-}" in
    --status) status; exit ;;
    --rollback) rollback_guide; exit ;;
    --wait) wait_old=1 ;;
    --bootstrap|'') ;;
    *) fail '用法：bluegreen_deploy.sh [--status|--bootstrap|--wait|--rollback]' ;;
esac
mkdir -p "$runtime"
exec 9>"$runtime/deploy.lock"
flock -n 9 || fail '另一发布正在进行'
compile
if [[ ${1:-} == --bootstrap ]]; then bootstrap; else deploy; fi
