from __future__ import annotations

import asyncio
import json
import os
import re
import signal
import struct
import tempfile
import time
from pathlib import Path
from typing import Any

from . import engine_accounts as ea
from . import cli_platform
from .config import ENGINE_SPECS, get_runner_pw
from .exit_proxy import LocalExitProxyRouter

try:
    import fcntl
    import pty
    import termios
except ImportError:
    fcntl = pty = termios = None

ANSI_ESCAPE_RE = re.compile(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")
FIVE_HOUR_RE = re.compile(r"(?<!\d)(?:5[\s-]*(?:hours?|hrs?|h|小时)|five[\s-]*hours?)|rolling\s+window|滚动窗口", re.I)
WEEK_RE = re.compile(r"week|周|星期|7[\s-]*(?:days?|d|天)", re.I)
PERCENT_RE = re.compile(r"(?<![\d.\-])(\d+(?:\.\d+)?)\s*[%％]")
BAR_RE = re.compile(r"[█▓░▪▫●○■□▰▱]{2,}")

# AGY 原生 usage 子命令与旧版交互回退的超时、并发上限。
AGY_NATIVE_USAGE_COMMAND = ("usage", "--json")
AGY_HEADLESS_TIMEOUT_SECONDS = 18.0
AGY_MAX_CONCURRENT_PROBES = 2

_UNSUPPORTED_CLI_RE = re.compile(
    r"unknown\s+(?:command|flag)|unrecognized\s+(?:command|flag|option)|"
    r"flag\s+provided\s+but\s+not\s+defined|invalid\s+command|"
    r"unsupported\s+(?:command|flag|option)|not\s+a\s+valid\s+command",
    re.I,
)
_AGY_AUTH_ERROR_RE = re.compile(
    r"\bauth(?:entication|orization)?\b|unauthori[sz]ed|forbidden|not\s+logged\s+in|"
    r"sign\s*in|log\s*in|permission\s+denied|\b401\b",
    re.I,
)
_AGY_UPSTREAM_ERROR_RE = re.compile(
    r"rate[\s_-]*limit|too\s+many\s+requests|\b429\b|service\s+unavailable|"
    r"bad\s+gateway|gateway\s+timeout|internal\s+server|overloaded|upstream\s+error",
    re.I,
)


def _window_kind(label: str) -> str:
    if WEEK_RE.search(label):
        return "weekly"
    return "5h" if FIVE_HOUR_RE.search(label) else ""


def has_agy_five_hour(windows: list) -> bool:
    return any(isinstance(row, dict) and (row.get('window') or _window_kind(str(row.get('label')))) == '5h'
               and type(row.get('used_pct')) in (int, float) and 0 <= row['used_pct'] <= 100 for row in windows)


def _bucket_row(group_name: str, bucket: dict[str, Any]) -> dict[str, Any] | None:
    """把上游 bucket 转为展示行；未命中已知周期时保留原始标签与百分比。

    5h/weekly 命中时仍规范化为便于前端归类的 window 值；其他周期桶不再丢弃，
    直接透传上游 window/name/label、used_pct/remaining_pct 与重置信息。
    """
    raw_window = str(bucket.get("window") or bucket.get("name") or "").strip()
    label_raw = str(bucket.get("label") or "").strip()
    kind = _window_kind(raw_window) or _window_kind(label_raw)
    used = bucket.get("used_pct")
    if type(used) not in (int, float) or not 0 <= used <= 100:
        remain_pct = bucket.get("remaining_pct")
        if type(remain_pct) in (int, float) and 0 <= remain_pct <= 100:
            used = 100 - remain_pct
        else:
            fraction = bucket.get("remaining_fraction")
            used = (1 - fraction) * 100 if type(fraction) in (float, int) and 0 <= fraction <= 1 else None
    if used is None:
        return None
    used_pct = min(100.0, max(0.0, round(float(used), 1)))
    if kind:
        row: dict[str, Any] = {"label": f"{group_name} {kind}".strip(), "window": kind, "used_pct": used_pct}
    else:
        row = {
            "label": label_raw or str(bucket.get("name") or raw_window or f"{group_name} 配额").strip(),
            "used_pct": used_pct,
        }
        if raw_window:
            row["window"] = raw_window
        if bucket.get("name"):
            row["name"] = str(bucket["name"])
        if type(bucket.get("remaining_pct")) in (int, float):
            row["remaining_pct"] = bucket["remaining_pct"]
    reset = bucket.get("reset_at") or bucket.get("reset_time")
    # 满额时 CLI 可能返回 Unix 纪元占位值，不应显示为即将重置。
    if isinstance(reset, str) and reset and not reset.startswith("1970-01-01"):
        row["reset_at_iso"] = reset
        row["reset_at"] = reset
    elif type(reset) in (int, float) and reset > 0:
        row['reset_at'] = reset
    if bucket.get('reset_text'):
        row['reset_text'] = bucket['reset_text']
    return row


def _clean_tui_text(raw: str) -> str:
    txt = ANSI_ESCAPE_RE.sub(" ", re.sub(r"\x1b\[[\d;]*[HfE]", "\n", raw or ""))
    # Remove box drawing characters
    txt = re.sub(r"[─━│┃┌┍┎┏┐┑┒┓└┕┖┗┘┙┚┛├┝┞┟┠┣┤┥┦┧┨┫┬┭┮┯┰┱┲┳┴┵┶┷┸┹┺┻┼┽┾┿╀╁╂╃╄╅╆╇╈╉╊╋╭╮╯╰]", " ", txt)
    lines = []
    for ln in txt.splitlines():
        s = re.sub(r"\s+", " ", ln).strip()
        if s:
            lines.append(s)
    return "\n".join(lines)


def parse_agy_usage_output(raw_text: str) -> dict[str, Any]:
    """Extract structured quota windows and readable summary lines from AGY /usage output."""
    windows: list[dict[str, Any]] = []
    credits_val: str | None = None
    summary_lines: list[str] = []

    # Try JSON envelope first (from agy -p /usage --output-format json)
    stripped = (raw_text or "").strip()
    if stripped.startswith("{"):
        try:
            obj = json.loads(stripped)
            if isinstance(obj, dict):
                status = str(obj.get("status") or "").upper()
                if status == "ERROR" or obj.get("error"):
                    err = str(obj.get("error") or obj.get("message") or status)
                    if _AGY_AUTH_ERROR_RE.search(err):
                        return {"ok": False, "auth_required": True, "error": "AGY CLI 尚未完成登录授权"}
                    return {"ok": False, "error": "AGY CLI 返回查询错误"}
                command = obj.get("command") if isinstance(obj.get("command"), dict) else {}
                data = command.get("data") if isinstance(command.get("data"), dict) else {}
                groups = data.get("groups") or []
                for group in groups if isinstance(groups, list) else []:
                    if not isinstance(group, dict):
                        continue
                    for bucket in group.get("buckets", []):
                        if isinstance(bucket, dict) and (row := _bucket_row(str(group.get("name", "")), bucket)):
                            windows.append(row)
                raw_text = str(obj.get("response") or "")
        except (ValueError, TypeError, AttributeError):
            if raw_text == stripped or raw_text.strip() == stripped:
                return {"ok": False, "error": "AGY CLI 输出不是有效的额度 JSON"}

    cleaned = _clean_tui_text(raw_text)
    low = cleaned.lower()
    if "authentication required" in low or "authentication failed" in low or "sign in with google" in low:
        return {"ok": False, "auth_required": True, "error": "AGY CLI 尚未登录，请先点击「一键登录」完成授权"}

    structured = bool(windows)
    pending_label = ""
    for ln in cleaned.splitlines():
        low_ln = ln.lower()
        # Extract credits if mentioned
        m_cred = re.search(r"(?:credits?|点数|余额)\s*[:：]?\s*([0-9][0-9,.]*)", ln, re.IGNORECASE)
        if m_cred and not credits_val:
            credits_val = m_cred.group(1)

        pct = PERCENT_RE.search(ln)
        bar = BAR_RE.search(ln)
        metric = bar or pct
        if not structured and metric:
            label = ln[:metric.start()].strip(" -|:：[/") or pending_label
            kind = _window_kind(label)
            remaining = bool(re.search(r"remain|left|剩余|可用", label + ' ' + ln, re.I))
            if not kind and remaining and re.fullmatch(r"[\w ./()+-]+", label) and not m_cred:
                kind = 'model'
            if label and kind:
                value = float(pct[1]) if pct else 100 * sum(c in '█▓▪●■▰' for c in bar[0]) / len(bar[0])
                if 0 <= value <= 100:
                    used = 100 - value if remaining or (bar and not pct and not re.search('used|已用', label + ln, re.I)) else value
                    row = {"label": label, "window": kind, "used_pct": round(used, 1)}
                    if row not in windows:
                        windows.append(row)
        reset = re.search(r'(?:resets?|刷新|重置)\s*[:：]?\s*(.+)', ln, re.I)
        if not structured and windows and reset and (metric or reset.start() == 0):
            windows[-1]['reset_text'] = reset[1].strip()
        pending_label = ln if not metric and _window_kind(ln) else ""

        if any(k in low_ln for k in ("gemini", "claude", "gpt", "quota", "limit", "reset", "credit", "weekly", "hour", "%")):
            if len(ln) <= 120 and ln not in summary_lines:
                summary_lines.append(ln)

    return {
        "ok": bool(windows or credits_val),
        "windows": windows,
        "credits": credits_val,
        "summary": " / ".join(summary_lines[:3]) if summary_lines else "",
    }


def valid_agy_model(model):
    value = model.strip() if isinstance(model, str) else ''
    return value if re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}', value) else None


# ---------------- AGY 模型校验与安全回退（relay_routes / relay_engine 共享） ----------------

# 内部占位模型 ID 前缀（大小写不敏感）：历史遗留的 MODEL_PLACEHOLDER_* 不是合法 AGY 模型。
_PLACEHOLDER_MODEL_PREFIX = 'model_placeholder_'

# AGY 模型自带思考档位后缀：gemini-4-neon-xhigh 这类模型名已内嵌思考深度，
# 再叠加 effort 档位属冗余配置，需要清空。
_THOUGHT_SUFFIX_RE = re.compile(r'-(?:minimal|low|medium|high|xhigh|max|ultra)$', re.IGNORECASE)


def is_placeholder_agy_model(model: str) -> bool:
    """识别内部占位模型 ID（MODEL_PLACEHOLDER_* 开头，大小写不敏感）。"""
    return str(model or '').strip().lower().startswith(_PLACEHOLDER_MODEL_PREFIX)


def agy_model_has_thought_suffix(model: str) -> bool:
    """判断 AGY 模型是否已自带思考档位（后缀命中或 orchestrator 融合模型）。"""
    value = str(model or '').strip()
    if not value:
        return False
    if 'orchestrator' in value.lower():
        # orchestrator 融合模型自身已内嵌路由与思考档位，不需要额外 effort。
        return True
    return bool(_THOUGHT_SUFFIX_RE.search(value))


def _agy_discovered_models(db: Any) -> list[str]:
    """读取激活账号作用域与全局的 agy_last_discovered_models 原始缓存（过滤占位符）。

    与 list_known_agy_models 的区别：不并入出厂预设，仅反映真实探测到的模型清单，
    供回退判定区分「从未探测过」与「清单里只有预设」两种场景。
    真实 hub.db 里该缓存可能是对象数组（[{"id": "gemini-4-neon-high", ...}]），
    也可能是纯字符串数组，两种形态都兼容。
    """
    found: list[str] = []
    seen: set[str] = set()
    get_setting = getattr(db, 'get_setting', None) if db is not None else None
    if not callable(get_setting):
        return found
    try:
        account = ea.active(db, 'agy')
    except Exception:
        account = ea.DEFAULT
    scoped_key = ea.scoped('agy_last_discovered_models', account)
    keys = [scoped_key] if scoped_key != 'agy_last_discovered_models' else []
    keys.append('agy_last_discovered_models')
    for key in keys:
        try:
            cached = get_setting(key, [])
        except TypeError:
            # 个别轻量 db 实现不支持 default 参数，退化为单参调用。
            try:
                cached = get_setting(key)
            except Exception:
                cached = []
        except Exception:
            cached = []
        if isinstance(cached, (list, tuple)):
            for item in cached:
                # 对象数组形态取 id 字段，字符串形态直接使用。
                raw_id = item.get('id') if isinstance(item, dict) else item
                mid = valid_agy_model(raw_id)
                if mid and not is_placeholder_agy_model(mid) and mid not in seen:
                    seen.add(mid)
                    found.append(mid)
    return found


def list_known_agy_models(db: Any) -> list[str]:
    """汇总当前可用的 AGY 模型清单：激活账号作用域与全局已发现缓存 + 出厂预设。

    - 读取 agy_last_discovered_models（先账号作用域键，再全局键，双缓存合并）；
    - 合并 ENGINE_SPECS['agy']['preset_models'] 中非空且格式合法的模型 ID；
    - 过滤占位符与非法 ID，去重保序返回；db 为 None 或缺 get_setting 时仅返回预设。
    """
    known: list[str] = []
    seen: set[str] = set()

    def _push(raw: Any) -> None:
        mid = valid_agy_model(raw)
        if mid and not is_placeholder_agy_model(mid) and mid not in seen:
            seen.add(mid)
            known.append(mid)

    for mid in _agy_discovered_models(db):
        _push(mid)
    for preset in (ENGINE_SPECS.get('agy') or {}).get('preset_models') or []:
        if isinstance(preset, dict):
            _push(preset.get('id'))
    return known


def resolve_safe_model_choice(db: Any, engine: str, model: str, effort: str = '') -> tuple[str, str, bool]:
    """清洗接力继承的 AGY 模型与思考档位，返回 (safe_model, safe_effort, changed)。

    - 非 agy 引擎原样放行；
    - agy 引擎：占位模型（MODEL_PLACEHOLDER_*）或已发现缓存非空时不在已知集合中的
      失效模型，按「ui_prefs.last_model > 已知列表首项 > 空串（CLI 默认）」回退；
    - 最终模型自带思考档位后缀（或发生占位符回退）时清空冗余 effort，避免出现
      MODEL_PLACEHOLDER_M26+xhigh 回退到 gemini-4-neon-xhigh 后仍残留多余档位。
    """
    clean_model = str(model or '').strip()
    clean_effort = str(effort or '').strip()
    if str(engine or '').strip().lower() != 'agy':
        return clean_model, clean_effort, False

    try:
        known = list_known_agy_models(db)
    except Exception:
        known = []
    try:
        discovered = _agy_discovered_models(db)
    except Exception:
        discovered = []
    # 已发现缓存为空说明从未探测过模型清单，此时只拦截占位符，
    # 避免误杀用户手工填写的自定义模型；缓存非空则模型必须在已知集合中。
    invalid = is_placeholder_agy_model(clean_model) or (
        bool(clean_model) and bool(discovered) and clean_model not in known)

    fallback = False
    if invalid:
        fallback = True
        chosen = ''
        # 回退①：ui_prefs.last_model（非空、非占位符、已知列表非空时须在列表内、
        # last_engine 存在时须为 agy）。
        prefs = {}
        try:
            get_setting = getattr(db, 'get_setting', None)
            if callable(get_setting):
                prefs = get_setting('ui_prefs') or {}
        except Exception:
            prefs = {}
        if isinstance(prefs, dict):
            last_engine = str(prefs.get('last_engine') or '').strip().lower()
            last_model = str(prefs.get('last_model') or '').strip()
            engine_ok = not last_engine or last_engine == 'agy'
            known_ok = not known or last_model in known
            if last_model and not is_placeholder_agy_model(last_model) and engine_ok and known_ok \
                    and valid_agy_model(last_model):
                chosen = last_model
        # 回退②：已知列表首个合法模型；回退③：仍无效则空串交由 AGY CLI 默认。
        if not chosen:
            chosen = known[0] if known else ''
        clean_model = chosen
    # 模型自带思考档位，或发生过占位符回退时，effort 属冗余/脏值，统一清空。
    if agy_model_has_thought_suffix(clean_model) or (fallback and is_placeholder_agy_model(str(model or '').strip())):
        clean_effort = ''
    changed = clean_model != str(model or '').strip() or clean_effort != str(effort or '').strip()
    return clean_model, clean_effort, changed


def _agy_binary() -> str:
    """统一解析 AGY 可执行文件，确保原生子命令与旧版回退使用同一二进制。"""
    return cli_platform.resolve_cli_binary(ENGINE_SPECS['agy']['binary']) or ENGINE_SPECS['agy']['binary']


def _agy_native_command() -> list[str]:
    """原生轻量查额命令：不创建会话，也不携带模型参数。"""
    return [_agy_binary(), *AGY_NATIVE_USAGE_COMMAND]


def _agy_legacy_command(model) -> list[str]:
    """旧版 CLI 不支持 usage 子命令时使用的非交互查额命令。"""
    flags = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '16s']
    return [_agy_binary(), *flags, *(['--model', model] if model else [])]


def _agy_command(model, *, headless):
    # 保留旧函数名供伪终端与历史调用方使用；实际 headless 优先走 _agy_native_command。
    flags = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '10s'] if headless else []
    return [_agy_binary(), *flags, *(['--model', model] if model else [])]


def _load_agy_json(raw_text: str) -> dict[str, Any] | None:
    """尽量从 CLI 输出中提取 JSON 信封；无法解析时返回 None。"""
    text = (raw_text or '').strip()
    if not text:
        return None
    decoder = json.JSONDecoder()
    for match in re.finditer(r'\{', text):
        try:
            value, _ = decoder.raw_decode(text[match.start():])
        except (ValueError, TypeError):
            continue
        if isinstance(value, dict):
            return value
    return None


def _agy_unsupported_output(raw_text: str) -> bool:
    return bool(_UNSUPPORTED_CLI_RE.search(raw_text or ''))


def _agy_explicit_error(raw_text: str, parsed: dict[str, Any] | None = None) -> dict[str, Any] | None:
    """识别鉴权、限流和服务错误，避免失败后再次启动 PTY 进程。"""
    parsed = parsed or {}
    if parsed.get('auth_required'):
        return dict(parsed, ok=False)
    obj = _load_agy_json(raw_text)
    if isinstance(obj, dict):
        if str(obj.get('status') or '').upper() == 'ERROR' or obj.get('error'):
            err = str(obj.get('error') or obj.get('message') or obj.get('status') or '')
            if _AGY_AUTH_ERROR_RE.search(err):
                return {"ok": False, "auth_required": True, "error": "AGY CLI 尚未完成登录授权"}
            return {"ok": False, "error": "AGY CLI 返回查询错误"}
        # 合法 JSON 中的 response 可能描述额度或限流策略，不能把正文当错误。
        return None
    if _AGY_AUTH_ERROR_RE.search(raw_text or ''):
        return {"ok": False, "auth_required": True, "error": "AGY CLI 尚未完成登录授权"}
    if _AGY_UPSTREAM_ERROR_RE.search(raw_text or ''):
        return {"ok": False, "error": "AGY CLI 查询服务暂时不可用"}
    return None


def _should_fallback_to_pty(raw_text: str, parsed: dict[str, Any], json_obj: dict[str, Any] | None) -> bool:
    """仅命令退出后仍无可用 JSON 结果时允许回退伪终端。"""
    if json_obj is not None or parsed.get('auth_required'):
        return False
    # 明确的鉴权、限流或服务错误绝不二次起进程；仅格式损坏允许旧版 PTY 兼容。
    if parsed.get('error') and parsed.get('error') != 'AGY CLI 输出不是有效的额度 JSON':
        return False
    return not parsed.get('ok')


_inflight = {}
_agy_semaphores: dict[asyncio.AbstractEventLoop, asyncio.Semaphore] = {}


def _agy_probe_semaphore() -> asyncio.Semaphore:
    """每个事件循环独立维护最多两个 AGY 冷启动探测名额。"""
    loop = asyncio.get_running_loop()
    semaphore = _agy_semaphores.get(loop)
    if semaphore is None:
        semaphore = asyncio.Semaphore(AGY_MAX_CONCURRENT_PROBES)
        _agy_semaphores[loop] = semaphore
    return semaphore


def _probe_exit_id(db=None, exit_id: str = '') -> str:
    """绑定渠道时优先使用渠道有效出口，无绑定回退 AGY 默认出口。"""
    chosen = str(exit_id or '').strip()
    if not chosen and db is not None:
        try:
            from . import gateway_bridge as gb
            if gb.binding(db, 'agy'):
                chosen = gb.effective_exit(db, 'agy')
        except Exception:
            chosen = ''
    return chosen or ENGINE_SPECS['agy']['default_exit']


async def _probe_limited(exit_router, home, model, *, exit_id: str) -> dict[str, Any]:
    """在事件循环级信号量内执行探测，限制同时冷启动的 AGY 子进程数。"""
    async with _agy_probe_semaphore():
        try:
            coro = _probe(exit_router, home, model, exit_id=exit_id)
        except TypeError:
            # 兼容历史测试及第三方注入的旧签名探测器。
            coro = _probe(exit_router, home, model)
        return await coro


async def probe_agy_quota_interactive(exit_router: LocalExitProxyRouter, home: Path, model: str | None = None,
                                      *, db=None, exit_id: str = '') -> dict[str, Any]:
    resolved_exit = _probe_exit_id(db=db, exit_id=exit_id)
    # 额度属于账号而非模型；同账号不同模型查询必须复用同一笔在途探测。
    key = (asyncio.get_running_loop(), home, id(exit_router), resolved_exit)
    if key not in _inflight:
        task = asyncio.create_task(_probe_limited(exit_router, home, model, exit_id=resolved_exit))
        _inflight[key] = task

        def finished(done):
            _inflight.pop(key, None)
            if not done.cancelled():
                done.exception()

        task.add_done_callback(finished)
    return await asyncio.shield(_inflight[key])


async def cancel_agy_quota_probes(exit_router: LocalExitProxyRouter) -> None:
    loop = asyncio.get_running_loop()
    tasks = [task for (owner_loop, _, router_id, _), task in _inflight.items()
             if owner_loop is loop and router_id == id(exit_router) and not task.done()]
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


async def _reap(proc):
    if proc.returncode is not None:
        return
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(proc.pid, sig)
        except ProcessLookupError:
            break
        except PermissionError:
            try:
                proc.terminate() if sig == signal.SIGTERM else proc.kill()
            except ProcessLookupError:
                break
        if sig == signal.SIGTERM:
            try:
                await asyncio.wait_for(proc.wait(), 0.35)
                return
            except asyncio.TimeoutError:
                pass
    try:
        await asyncio.wait_for(proc.wait(), 1.0)
    except asyncio.TimeoutError:
        pass


async def _reap_pty(pid):
    def signal_child(sig):
        try:
            os.killpg(pid, sig)
        except ProcessLookupError:
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                pass

    try:
        signal_child(signal.SIGTERM)
        for _ in range(7):
            if os.waitpid(pid, os.WNOHANG)[0]:
                return
            await asyncio.sleep(0.05)
        signal_child(signal.SIGKILL)
        await asyncio.to_thread(os.waitpid, pid, 0)
    except ChildProcessError:
        pass


async def _probe(exit_router, home, model, exit_id: str = ''):
    # 使用仅探测进程可访问的临时空目录，避免扫描服务工作区与备份。
    uid = os.geteuid() if hasattr(os, 'geteuid') else 'desktop'
    with tempfile.TemporaryDirectory(prefix=f'tailai-agy-probe-{uid}-') as probe_cwd:
        return await _probe_in_directory(exit_router, home, model, probe_cwd, exit_id=exit_id)


async def _probe_in_directory(exit_router, home, model, probe_cwd, exit_id: str = ''):
    model = valid_agy_model(model)
    base_env = cli_platform.ensure_runner_env(os.environ.copy(), default_home=home)
    if home.parent == ea.ROOT / 'agy':
        ea.environment(base_env, 'agy', home.name)
    base_env["HOME"] = str(home)
    base_env["NO_COLOR"] = "1"
    probe_exit = str(exit_id or '').strip() or ENGINE_SPECS["agy"]["default_exit"]
    env = exit_router.build_cli_env(base_env, probe_exit, pty_mode=False)

    preexec = None
    target_uid = target_gid = None
    try:
        pw = get_runner_pw()
        if pw is None:
            raise KeyError
        env["USER"] = pw.pw_name
        env["LOGNAME"] = pw.pw_name
        if hasattr(os, 'geteuid') and os.geteuid() == 0:
            target_uid, target_gid = pw.pw_uid, pw.pw_gid
            os.chown(probe_cwd, target_uid, target_gid)

            def _drop() -> None:
                os.setgid(pw.pw_gid)
                os.setuid(pw.pw_uid)

            preexec = _drop
    except KeyError:
        pass

    # 第一步：优先调用原生轻量 usage 子命令，旧版不支持时才回退 -p /usage。
    commands = [_agy_native_command()]
    parsed: dict[str, Any] = {}
    for index, headless_command in enumerate(commands):
        try:
            command = cli_platform.prepare_subprocess_command(headless_command, env=env)
            proc = await asyncio.create_subprocess_exec(
                *command,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                env=env,
                cwd=probe_cwd,
                **({} if cli_platform.is_windows_platform() else {'preexec_fn': preexec, 'start_new_session': True}),
                **cli_platform.subprocess_kwargs(),
            )
        except Exception:
            return {"ok": False, "queried_model": model, "error": "AGY CLI 启动失败"}
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=AGY_HEADLESS_TIMEOUT_SECONDS)
        except asyncio.TimeoutError:
            await _reap(proc)
            return {"ok": False, "queried_model": model, "error": "AGY 配额查询超时"}
        except BaseException:
            await _reap(proc)
            raise

        raw_out = out.decode("utf-8", errors="replace")
        json_obj = _load_agy_json(raw_out)
        parse_input = json.dumps(json_obj, ensure_ascii=False) if json_obj is not None else raw_out
        parsed = dict(parse_agy_usage_output(parse_input), queried_model=model)
        explicit_error = _agy_explicit_error(raw_out, parsed)
        if explicit_error:
            return dict(explicit_error, queried_model=model)
        # 上游返回码为 0 且解析出任意有效窗口或点数即采信，不再强制要求存在 5h 窗口。
        if proc.returncode == 0 and parsed.get("ok"):
            return parsed
        if index == 0 and proc.returncode != 0 and _agy_unsupported_output(raw_out):
            commands.append(_agy_legacy_command(model))
            continue
        break

    if cli_platform.is_windows_platform():
        return dict(parsed or parse_agy_usage_output(''), queried_model=model)

    json_obj = _load_agy_json(raw_out)
    if not _should_fallback_to_pty(raw_out, parsed, json_obj):
        if not parsed.get("ok"):
            parsed["ok"] = False
            parsed["error"] = parsed.get("error") or "未解析到任何有效额度窗口或点数"
        return dict(parsed, queried_model=model)

    # 第二步：仅非交互命令退出或输出无法解析为 JSON 时，退回伪终端捕获 /usage 面板。
    pty_env = exit_router.build_cli_env(base_env, probe_exit, pty_mode=False)
    pty_env["TERM"] = "xterm-256color"
    master_fd, slave_fd = pty.openpty()
    winsize = struct.pack("HHHH", 34, 110, 0, 0)
    fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, winsize)

    pid = os.fork()
    if pid == 0:
        try:
            os.setsid()
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            os.dup2(slave_fd, 0)
            os.dup2(slave_fd, 1)
            os.dup2(slave_fd, 2)
            if slave_fd > 2:
                os.close(slave_fd)
            if master_fd > 2:
                os.close(master_fd)
            if target_gid is not None and target_uid is not None:
                os.setgid(target_gid)
                os.setuid(target_uid)
            os.chdir(probe_cwd)
            os.execvpe(_agy_command(model, headless=False)[0], _agy_command(model, headless=False), pty_env)
        except Exception:
            os._exit(1)

    os.close(slave_fd)
    fl = fcntl.fcntl(master_fd, fcntl.F_GETFL)
    fcntl.fcntl(master_fd, fcntl.F_SETFL, fl | os.O_NONBLOCK)

    chunks: list[str] = []

    def _drain() -> None:
        while True:
            try:
                b = os.read(master_fd, 16384)
                if not b:
                    break
                chunks.append(b.decode("utf-8", errors="replace"))
            except BlockingIOError:
                break
            except OSError:
                break

    try:
        await asyncio.sleep(1.8)
        _drain()
        early = "".join(chunks).lower()
        if "sign in" in early or "accounts.google" in early or "authorization code" in early:
            return {"ok": False, "auth_required": True, "queried_model": model, "error": "AGY CLI 尚未完成登录，请先点击「一键登录」完成 Google 授权"}

        os.write(master_fd, b"/usage\r")
        await asyncio.sleep(2.4)
        _drain()
        os.write(master_fd, b"q\x1b/exit\r\x04\x04")
        await asyncio.sleep(0.4)
        _drain()
    finally:
        try:
            os.close(master_fd)
        except Exception:
            pass
        await _reap_pty(pid)

    full_txt = "".join(chunks)
    return dict(parse_agy_usage_output(full_txt), queried_model=model)
