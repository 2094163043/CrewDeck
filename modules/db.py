from __future__ import annotations

import base64
import datetime
from collections import deque
from contextlib import closing
import hashlib
import json
import copy
import logging
import math
import os
import re
import socket
import threading
import time
import uuid
import zlib
from pathlib import Path
from typing import Any, Callable

try:
    import sqlite3
except ImportError:
    import pysqlite3 as sqlite3  # type: ignore

from . import config
from .config import DB_PATH, DEFAULT_WORKSPACES, HUB_INSTANCE_ID, HUB_SLOT, HTTP_PORT
from .subagent_activity import summarize_subagent_activity
from .telemetry_core import estimate_text_tokens, estimate_turn_cost_usd, resolve_model_rates
from . import workspace_checkpoint as workspace_cp


_LEASE_START_RE = re.compile(r'^(?P<instance>.+)\|start=(?P<ticks>\d+)$')
_WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024
# 配置缓存缺失键哨兵，用于区分“未配置”与配置值为 None。
_MISSING = object()


def _proc_start_time(pid: int) -> int | None:
    """读取 Linux /proc/<pid>/stat 的 field 22（启动 ticks），进程名中的空格/括号不参与切分。"""
    try:
        raw = Path(f'/proc/{int(pid)}/stat').read_text(encoding='utf-8')
    except (OSError, ValueError, TypeError):
        return None
    # comm 字段可能含空格和右括号，最后一个 ')' 才是字段边界。
    fields = raw[raw.rfind(')') + 2:].split()
    if len(fields) < 20:
        return None
    try:
        ticks = int(fields[19])
    except (ValueError, IndexError):
        return None
    return ticks if ticks > 0 else None


def _proc_start_wall_time(ticks: int) -> float | None:
    """将启动 ticks 转为墙钟时间，用于识别同一 PID 已被新进程复用。"""
    try:
        hz = os.sysconf('SC_CLK_TCK')
        boot_seconds = time.clock_gettime(time.CLOCK_BOOTTIME)
    except (AttributeError, OSError, ValueError):
        return None
    if hz <= 0:
        return None
    return time.time() - boot_seconds + int(ticks) / hz


def _effective_row_cost(
    engine: str,
    model: str,
    input_tokens: int,
    cached_tokens: int,
    output_tokens: int,
    stored_cost: float,
    multiplier: float = 1.0,
) -> tuple[float, bool, dict[str, Any]]:
    """已知模型按最新费率重算，未知模型沿用存量费用。"""
    rates = resolve_model_rates(engine, model, multiplier)
    if rates["pricing_known"]:
        cost = (
            estimate_turn_cost_usd(engine, model, input_tokens, cached_tokens, output_tokens, multiplier)
            if input_tokens > 0 or output_tokens > 0 else float(stored_cost or 0.0)
        )
        return cost, True, rates
    cost = float(stored_cost or 0.0)
    return cost, cost > 0.0, rates


_USAGE_TOKEN_FIELDS = ("input_tokens", "cached_tokens", "output_tokens", "reasoning_tokens")
# 进程内统一缓存阶段指标的计费字段与 api_steps 修正结果，避免重复回表读取大 JSON。
_STAGE_METRICS_USAGE_CACHE: dict[tuple, tuple] = {}
_STAGE_METRICS_USAGE_LOCK = threading.Lock()
_STAGE_METRICS_USAGE_MAX = 16384
# 兼容旧名：与统一缓存共用同一份字典，既有清理逻辑仍然有效。
_API_STEPS_CORRECTION_CACHE = _STAGE_METRICS_USAGE_CACHE
_API_STEPS_CORRECTION_LOCK = _STAGE_METRICS_USAGE_LOCK
_API_STEPS_CORRECTION_MAX = _STAGE_METRICS_USAGE_MAX


def _connection_db_ns(conn) -> str:
    """提取连接指向的数据库文件路径，隔离不同库中相同的自增消息主键。"""
    try:
        row = conn.execute('PRAGMA database_list').fetchone()
    except sqlite3.Error:
        return ''
    return str(row[2] or '') if row else ''


def _stage_metrics_cache_key(row):
    """按库命名空间、主键与轻量元数据生成阶段指标缓存键，无主键行返回 None。"""
    keys = row.keys() if hasattr(row, 'keys') else ()
    if 'sm_len' not in keys:
        return None
    db_ns = str(row['_db_ns'] or '') if '_db_ns' in keys else ''
    sm_len = int(row['sm_len'] or 0)
    if 'is_subagent' in keys and row['is_subagent']:
        run_id = row['run_id'] if 'run_id' in keys else None
        if run_id is None:
            return None
        updated_at = float(row['run_updated_at'] or 0.0) if 'run_updated_at' in keys else 0.0
        return (db_ns, 1, str(run_id), updated_at, sm_len)
    msg_id = row['msg_id'] if 'msg_id' in keys else None
    if msg_id is None:
        return None
    status = str(row['msg_status'] or '') if 'msg_status' in keys else ''
    return (db_ns, 0, int(msg_id), status, *(int(row[field] or 0) for field in _USAGE_TOKEN_FIELDS), sm_len)


def _stage_metrics_cached(cache_key):
    if cache_key is None:
        return None
    with _STAGE_METRICS_USAGE_LOCK:
        return _STAGE_METRICS_USAGE_CACHE.get(cache_key)


def _cache_stage_metrics(cache_key, value) -> None:
    with _STAGE_METRICS_USAGE_LOCK:
        if len(_STAGE_METRICS_USAGE_CACHE) >= _STAGE_METRICS_USAGE_MAX and cache_key not in _STAGE_METRICS_USAGE_CACHE:
            _STAGE_METRICS_USAGE_CACHE.pop(next(iter(_STAGE_METRICS_USAGE_CACHE)))
        _STAGE_METRICS_USAGE_CACHE[cache_key] = value


def _strict_json_loads(raw):
    """严格解析 JSON，拒绝 NaN/Infinity，保持与 SQLite json_valid 一致的合法边界。"""
    def reject(value):
        raise ValueError(value)

    try:
        return json.loads(raw, parse_constant=reject)
    except (TypeError, ValueError, RecursionError):
        return None


def _extract_last_tool_summary_json(tool_events_or_json) -> str:
    """复刻 json_remove(json_extract(..., '$[#-1]'), '$.output') 的轻量摘要口径。"""
    raw = tool_events_or_json
    if isinstance(raw, str):
        raw = _strict_json_loads(raw)
    if not isinstance(raw, list) or not raw:
        return ''
    last = raw[-1]
    if isinstance(last, dict):
        last = {key: value for key, value in last.items() if key != 'output'}
    try:
        return json.dumps(last, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
    except (ValueError, TypeError, RecursionError):
        return ''


# 冷表大字段透明压缩前缀：历史明文数据无需迁移，读取时按前缀自动识别解压。
_BLOB_ZLIB_PREFIX = '__ZLIB_B64__:'
_BLOB_ZLIB_THRESHOLD = 4096


def _decode_blob_text(value):
    """透明解压 subagent_run_blobs 大字段；非压缩前缀或损坏数据按原文兼容返回。"""
    if isinstance(value, str) and value.startswith(_BLOB_ZLIB_PREFIX):
        try:
            packed = base64.b64decode(value[len(_BLOB_ZLIB_PREFIX):].encode('ascii'), validate=True)
            return zlib.decompress(packed).decode('utf-8')
        except Exception:
            # 前缀碰撞或历史损坏数据安全降级为原文，绝不破坏读取链路。
            return value
    return value


def _encode_blob_text(value):
    """写入 subagent_run_blobs 前透明压缩超 4KB 文本；小字段与已压缩值原样保存。"""
    if not isinstance(value, str) or len(value) <= _BLOB_ZLIB_THRESHOLD:
        return value
    if value.startswith(_BLOB_ZLIB_PREFIX):
        return value
    try:
        packed = zlib.compress(value.encode('utf-8'), 6)
        return _BLOB_ZLIB_PREFIX + base64.b64encode(packed).decode('ascii')
    except Exception:
        return value


def _upsert_subagent_run_blobs(conn, run_id: str, values: dict, *, preserve_existing: bool = False) -> None:
    """仅更新本次传入的冷表列，避免增量思考或工具更新覆盖其他大字段。"""
    if not values:
        return
    names = list(values)
    # 写入冷表时透明压缩超过阈值的大字段，主表保留明文以兼容旧槽 SQL 与 json 函数。
    encoded = {name: _encode_blob_text(value) for name, value in values.items()}
    updates = []
    for name in names:
        if preserve_existing:
            updates.append(
                f"{name}=CASE WHEN subagent_run_blobs.{name} IN ('', '[]') "
                f"THEN excluded.{name} ELSE subagent_run_blobs.{name} END")
        else:
            updates.append(f'{name}=excluded.{name}')
    conn.execute(
        f"INSERT INTO subagent_run_blobs (run_id,{','.join(names)}) "
        f"VALUES (?,{','.join('?' for _ in names)}) ON CONFLICT(run_id) DO UPDATE SET {','.join(updates)}",
        (run_id, *encoded.values()))


def _api_steps_counts(metrics, counts) -> tuple[int, int, int, int]:
    """从阶段指标提取 api_steps 精确计数，仅在累计量异常时按步骤结果纠正。"""
    if len(counts) != 4:
        return counts
    steps = metrics.get("api_steps") if isinstance(metrics, dict) else None
    if not isinstance(steps, list) or not steps:
        return counts
    sums = [0, 0, 0, 0]
    for step in steps:
        if not isinstance(step, dict) or step.get("exact_usage") is not True:
            return counts
        for index, field in enumerate(_USAGE_TOKEN_FIELDS):
            # 步骤必有输入和输出，旧版可能未记录缓存和推理量。
            value = step.get(field, 0 if index in (1, 3) else None)
            if type(value) is not int or value < 0:
                return counts
            sums[index] += value
    # 早期 AGY 续聊可能将会话累计量记入单轮，按本轮精确步骤纠正。
    if counts[2] > sums[2] and counts[0] > sums[0] > 0:
        return sums[0], sums[1], sums[2], sums[3]
    return counts


def _parse_stage_metrics(raw, counts):
    """一次解析同时提取合法文本型计费字段与 api_steps 修正计数。"""
    metrics = _strict_json_loads(raw)
    if not isinstance(metrics, dict):
        return None, None, counts
    provider_id = metrics.get('billing_provider_id')
    billing_model = metrics.get('billing_model')
    return (
        provider_id if isinstance(provider_id, str) else None,
        billing_model if isinstance(billing_model, str) else None,
        _api_steps_counts(metrics, counts),
    )


def _usage_token_counts(row) -> tuple[int, int, int, int]:
    keys = row.keys() if hasattr(row, 'keys') else ()
    counts = tuple(int(row[field] or 0) for field in _USAGE_TOKEN_FIELDS)
    cache_key = _stage_metrics_cache_key(row)
    if cache_key is not None:
        cached = _stage_metrics_cached(cache_key)
        if cached is not None and len(cached) == 3:
            return cached[2]
        # sm_len 为 0 说明没有阶段指标，无需补查或解析。
        if int(row['sm_len'] or 0) == 0:
            return counts
    raw = row['sm_json'] if 'sm_json' in keys else None
    if not raw:
        return counts
    provider_id, billing_model, corrected = _parse_stage_metrics(raw, counts)
    if cache_key is not None:
        _cache_stage_metrics(cache_key, (provider_id, billing_model, corrected))
    return corrected


# 兼容可能存在的模块外引用；自然日切分统一使用动态配置的应用时区。
_CN_TZ = datetime.timezone(datetime.timedelta(hours=8))


def _app_tz():
    return config.get_timezone()


def _usage_day_key(ts: float, tz) -> str:
    """把 Unix 时间戳转换为应用时区下的 YYYY-MM-DD 日期键。"""
    return datetime.datetime.fromtimestamp(ts, tz).strftime('%Y-%m-%d')
_SUBAGENT_USAGE_FIELDS = (*_USAGE_TOKEN_FIELDS, 'cost_usd')
# 消息终态集合：阻止已结束消息继续派生子代理或恢复运行态。
_TERMINAL_MESSAGE_STATUSES = frozenset({'done', 'error', 'cancelled', 'interrupted', 'failed'})
# 子代理中断态集合：取消与中断后均禁止运行时字段回写。
_INTERRUPTED_SUBAGENT_STATUSES = frozenset({'cancelled', 'interrupted'})
# 进程内缓存旧子代理记录的 token 估算，避免每次用量查询重复解析 25MB 历史 tool_events_json。
_LEGACY_SUBAGENT_USAGE_CACHE: dict[tuple[str, float], tuple[int, int, int, int]] = {}
_LEGACY_USAGE_CACHE_LOCK = threading.Lock()
_LEGACY_USAGE_CACHE_MAX = 4096


def _json_value(raw, default):
    try:
        value = json.loads(raw)
    except (ValueError, TypeError, RecursionError):
        return default
    return value if isinstance(value, type(default)) else default


# 合并记录 JSON 列与公开字段名映射，读写共用同一份白名单。
_MERGE_RECORD_JSON_FIELDS = {
    'ours_refs': 'ours_refs_json',
    'conflict_files': 'conflict_files_json',
    'merged_files': 'merged_files_json',
    'high_risk_reasons': 'high_risk_reasons_json',
}
# 允许通过 update_subagent_merge_record 更新的白名单字段（id/created_at 不可改）。
_MERGE_RECORD_UPDATE_FIELDS = frozenset({
    'run_id', 'thread_id', 'message_id', 'workspace_dir', 'isolation_mode',
    'policy', 'status', 'ours_refs', 'conflict_files', 'merged_files',
    'arbiter_model', 'arbiter_decision', 'arbiter_rationale', 'high_risk_reasons',
    'verify_passed', 'verify_summary', 'pre_merge_snap_dir', 'theirs_snap_dir',
    'base_snap_dir', 'error_text', 'reverted_at',
})


def _merge_record(row) -> dict:
    """规范化反序列化 subagent_merge_records 行：JSON 列转列表，verify_passed 转 None/bool。"""
    data = dict(row)
    for name, column in _MERGE_RECORD_JSON_FIELDS.items():
        raw = data.pop(column, '[]')
        data[name] = _json_value(raw, [])
    verify_passed = data.get('verify_passed')
    data['verify_passed'] = None if verify_passed is None else bool(verify_passed)
    return data


def _merge_record_json_list(value) -> str:
    """将合并记录列表字段序列化为 JSON；非列表入参安全降级为空数组。"""
    if isinstance(value, tuple):
        value = list(value)
    if not isinstance(value, list):
        value = []
    return json.dumps(value, ensure_ascii=False)


def _read_proc_stat_info(pid: int) -> tuple[str, int] | None:
    """读取本机 proc 进程状态与启动节拍，兼容进程名中的括号和空格。"""
    stat_path = Path(f'/proc/{pid}/stat')
    try:
        if not stat_path.exists():
            return None
        raw = stat_path.read_text(encoding='utf-8', errors='replace')
    except (OSError, UnicodeError):
        return None
    # 进程名 comm 可能含括号，只能从右侧最后一个括号开始拆分字段。
    comm_end = raw.rfind(')')
    if comm_end < 0:
        return None
    fields = raw[comm_end + 1:].split()
    if len(fields) < 20 or len(fields[0]) != 1:
        return None
    try:
        starttime = int(fields[19])
    except ValueError:
        return None
    if starttime <= 0:
        return None
    return fields[0], starttime


def _is_local_runner_alive(stage_metrics: Any) -> bool | None:
    """校验本机 runner 进程活性，证据不足时返回 None 以避免误回收。"""
    if not isinstance(stage_metrics, dict):
        return None
    pid = stage_metrics.get('runner_pid')
    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
        return None
    host = str(stage_metrics.get('runner_host') or '').strip()
    if host and host != socket.gethostname():
        return None
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        # 无权限发送信号仍说明进程存在，继续用 proc 信息识别僵尸和 PID 复用。
        pass
    except (OSError, OverflowError):
        return None
    if Path('/proc').is_dir():
        stat_info = _read_proc_stat_info(pid)
        if stat_info is None:
            # proc 目录仍在但 stat 不可读时保持保守，只有进程目录消失才判定死亡。
            return False if not Path(f'/proc/{pid}').exists() else None
        state, starttime = stat_info
        if state == 'Z':
            return False
        expected_ticks = stage_metrics.get('runner_start_ticks')
        if (not isinstance(expected_ticks, bool) and isinstance(expected_ticks, int)
                and expected_ticks > 0):
            if expected_ticks != starttime:
                return False
        else:
            # 旧记录没有启动节拍时，空 cmdline 可作为进程已退出的补充证据。
            try:
                cmdline = Path(f'/proc/{pid}/cmdline').read_bytes()
            except OSError:
                cmdline = None
            if cmdline == b'':
                return False
    return True


def _legacy_usage_cache_key(row):
    """旧子代理估算缓存键，无 run_id 的自定义行返回 None 保持原直算逻辑。"""
    keys = row.keys() if hasattr(row, 'keys') else ()
    run_id = row['run_id'] if 'run_id' in keys else None
    if not run_id:
        return None
    updated_at = float(row['run_updated_at'] or 0.0) if 'run_updated_at' in keys else 0.0
    return (str(run_id), updated_at)


def _legacy_usage_cached(cache_key) -> bool:
    if cache_key is None:
        return False
    with _LEGACY_USAGE_CACHE_LOCK:
        return _LEGACY_SUBAGENT_USAGE_CACHE.get(cache_key) is not None


def _estimate_legacy_subagent_usage(row) -> tuple[int, int, int, int]:
    """按方案 B 估计旧执行记录，不回写历史数据，并按 (run_id, updated_at) 缓存结果。"""
    keys = row.keys() if hasattr(row, 'keys') else ()
    # error/failed 记录绝不做文本估算，避免把报错堆栈估算成虚假 token。
    status = ''
    for field in ('usage_status', 'msg_status', 'status'):
        if field in keys:
            status = row[field]
            break
    if str(status or '').strip().lower() in ('error', 'failed'):
        return (0, 0, 0, 0)
    cache_key = _legacy_usage_cache_key(row)
    if cache_key is not None:
        with _LEGACY_USAGE_CACHE_LOCK:
            cached = _LEGACY_SUBAGENT_USAGE_CACHE.get(cache_key)
            if cached is not None:
                return cached

    tools = [item for item in _json_value(row['tool_events_json'] if 'tool_events_json' in keys else '[]', [])
             if isinstance(item, dict) and item]
    thinking = row['thinking'] if 'thinking' in keys else ''
    content = row['content'] if 'content' in keys else ''
    task = row['task'] if 'task' in keys else ''
    tool_count = row['tool_count'] if 'tool_count' in keys else 0
    if not ((thinking or '').strip() or (content or '').strip() or tools or tool_count):
        result = (0, 0, 0, 0)
    else:
        def tokens(text):
            if not isinstance(text, str):
                text = json.dumps(text, ensure_ascii=False, separators=(',', ':')) if text else ''
            return estimate_text_tokens(text)

        task_tok, think_tok, ans_tok = map(tokens, (task, thinking, content))
        arg_tok = sum(tokens(item.get('detail')) for item in tools)
        res_tok = sum(tokens(item.get('output')) for item in tools)
        eff_steps = min(len(tools), 24)
        base_ctx = task_tok + (3200 if tools or tool_count else 0)
        fresh_in = base_ctx + res_tok
        cached_in = eff_steps * base_ctx + int(res_tok * max(0, eff_steps - 1) * 0.35)
        result = (fresh_in + cached_in, cached_in, think_tok + arg_tok + ans_tok, think_tok)

    if cache_key is not None:
        with _LEGACY_USAGE_CACHE_LOCK:
            if len(_LEGACY_SUBAGENT_USAGE_CACHE) >= _LEGACY_USAGE_CACHE_MAX and cache_key not in _LEGACY_SUBAGENT_USAGE_CACHE:
                _LEGACY_SUBAGENT_USAGE_CACHE.pop(next(iter(_LEGACY_SUBAGENT_USAGE_CACHE)))
            _LEGACY_SUBAGENT_USAGE_CACHE[cache_key] = result
    return result


def _is_failed_usage_status(status: Any) -> bool:
    return str(status or '').strip().lower() in _FAILED_USAGE_STATUSES


def _row_usage_status(row) -> str:
    """从归一化行中提取状态字段，供失败记录判定与旧子代理估算跳过。"""
    keys = row.keys() if hasattr(row, 'keys') else ()
    for field in ('usage_status', 'msg_status', 'status'):
        if field in keys:
            return str(row[field] or '')
    return ''


def _id_batches(ids, size=400):
    """按主键去重后分批，单批最多 400 个参数，避免触碰 SQLite 变量上限。"""
    seen = set()
    unique = []
    for item in ids:
        if item not in seen:
            seen.add(item)
            unique.append(item)
    for start in range(0, len(unique), size):
        yield unique[start:start + size]


_USAGE_MESSAGE_COLUMNS = """engine, model, duration_ms, input_tokens, cached_tokens, output_tokens,
               reasoning_tokens, cost_usd, created_at, id AS msg_id, status AS msg_status,
               status AS usage_status,
               LENGTH(CAST(COALESCE(stage_metrics_json, '') AS BLOB)) AS sm_len, 0 AS is_subagent,
               NULL AS task, NULL AS thinking, NULL AS content, NULL AS tool_events_json, 0 AS tool_count,
               NULL AS run_id, 0.0 AS run_updated_at, NULL AS billing_provider_id,
               NULL AS billing_model, NULL AS sm_json, 0 AS needs_legacy"""

_USAGE_RUN_COLUMNS = """harness AS engine, model, duration_ms, input_tokens, cached_tokens, output_tokens,
               reasoning_tokens, cost_usd, created_at, NULL AS msg_id, NULL AS msg_status,
               status AS usage_status,
               LENGTH(CAST(COALESCE(stage_metrics_json, '') AS BLOB)) AS sm_len, 1 AS is_subagent,
               NULL AS task, NULL AS thinking, NULL AS content, NULL AS tool_events_json, tool_count,
               id AS run_id, updated_at AS run_updated_at, NULL AS billing_provider_id,
               NULL AS billing_model, NULL AS sm_json,
               CASE WHEN COALESCE(input_tokens, 0) = 0 AND COALESCE(output_tokens, 0) = 0
                    THEN 1 ELSE 0 END AS needs_legacy"""

_FAILED_USAGE_STATUSES = ('error', 'failed')


def _usage_effective_sql(alias: str = '') -> str:
    """有效消耗判定：任一 token 字段或费用大于 0 即视为已实际产生消耗。"""
    prefix = f"{alias}." if alias else ''
    return (f"(COALESCE({prefix}input_tokens, 0) > 0 OR COALESCE({prefix}cached_tokens, 0) > 0 "
            f"OR COALESCE({prefix}output_tokens, 0) > 0 OR COALESCE({prefix}reasoning_tokens, 0) > 0 "
            f"OR COALESCE({prefix}cost_usd, 0) > 0)")


def _failed_usage_sql(alias: str = '') -> str:
    """失败状态仅在有效消耗 > 0 时计入，全 0 的纯启动失败排除。"""
    prefix = f"{alias}." if alias else ''
    return (f"(LOWER(COALESCE({prefix}status, '')) NOT IN ('error', 'failed') "
            f"OR {_usage_effective_sql(alias)})")


def _usage_is_effective(*counts: Any) -> bool:
    """Python 侧有效消耗判定，与 SQL 口径保持一致。"""
    for value in counts:
        try:
            if float(value or 0) > 0:
                return True
        except (TypeError, ValueError):
            continue
    return False


# 有效消耗判定：任一 token 字段或费用大于 0 即视为已实际产生消耗。
_USAGE_EFFECTIVE_SQL = _usage_effective_sql()
# 失败状态仅在有效消耗 > 0 时计入，全 0 的纯启动失败排除。
_FAILED_USAGE_SQL = _failed_usage_sql()
# 流式/运行中记录在 0 消耗阶段不虚增轮次，写入有效消耗后立即纳入统计。
_USAGE_MESSAGE_WHERE = (f"inherited=0 AND role='assistant' AND exit_id!='pc_imported' "
                        f"AND {_FAILED_USAGE_SQL} "
                        f"AND (LOWER(COALESCE(status, '')) != 'streaming' OR {_USAGE_EFFECTIVE_SQL})")
_USAGE_RUN_CONTENT_SQL = """(NOT (COALESCE(input_tokens, 0) = 0 AND COALESCE(output_tokens, 0) = 0)
                 OR COALESCE(cost_usd, 0) > 0 OR COALESCE(tool_count, 0) > 0
                 OR COALESCE(thinking, '') != '' OR COALESCE(content, '') != ''
                 OR COALESCE(tool_events_json, '[]') NOT IN ('[]','')
                 OR COALESCE(thinking_len, 0) > 0 OR COALESCE(last_tool_summary_json, '') != ''
                 OR EXISTS (SELECT 1 FROM subagent_run_blobs b WHERE b.run_id=subagent_runs.id AND
                         (b.thinking != '' OR b.tool_events_json NOT IN ('[]', ''))))"""
_USAGE_RUN_WHERE = (f"((LOWER(COALESCE(status, '')) NOT IN ('error', 'failed', 'running') "
                    f"AND {_USAGE_RUN_CONTENT_SQL}) OR {_USAGE_EFFECTIVE_SQL})")


def _hydrate_usage_rows(conn, rows):
    """补齐阶段指标计费字段与旧子代理估算文本，供所有轻量计费查询共用。"""
    if not rows:
        return []
    # 附上库命名空间，避免不同测试库或迁移库的自增主键在进程内缓存中互相串用。
    db_ns = _connection_db_ns(conn)
    for row in rows:
        row['_db_ns'] = db_ns

    msg_ids: list[int] = []
    run_ids: list[str] = []
    legacy_ids: list[str] = []
    for row in rows:
        cache_key = _stage_metrics_cache_key(row)
        if int(row['sm_len'] or 0) == 0:
            row['billing_provider_id'] = None
            row['billing_model'] = None
        elif cache_key is not None:
            cached = _stage_metrics_cached(cache_key)
            if cached is not None:
                if row['is_subagent']:
                    row['billing_provider_id'], row['billing_model'] = cached
                else:
                    row['billing_provider_id'], row['billing_model'] = cached[0], cached[1]
            elif row['is_subagent']:
                run_ids.append(str(row['run_id']))
            else:
                msg_ids.append(int(row['msg_id']))
        if row['is_subagent'] and row['needs_legacy']:
            # 失败且无有效消耗的记录不参与旧子代理文本估算，跳过正文大列补查。
            if _is_failed_usage_status(_row_usage_status(row)):
                continue
            legacy_key = _legacy_usage_cache_key(row)
            if not _legacy_usage_cached(legacy_key):
                legacy_ids.append(str(row['run_id']))

    # 仅对 sm_len > 0 且未命中缓存的消息补查一次阶段指标，在 Python 中统一解析。
    if msg_ids:
        sm_by_id: dict[int, Any] = {}
        for batch in _id_batches(msg_ids):
            marks = ','.join('?' * len(batch))
            for item in conn.execute(
                f'SELECT id, stage_metrics_json FROM messages WHERE id IN ({marks})', batch
            ):
                sm_by_id[int(item['id'])] = item['stage_metrics_json']
        for row in rows:
            if row['is_subagent'] or row['msg_id'] is None:
                continue
            raw = sm_by_id.get(int(row['msg_id']))
            if raw is None:
                continue
            counts = tuple(int(row[field] or 0) for field in _USAGE_TOKEN_FIELDS)
            provider_id, billing_model, corrected = _parse_stage_metrics(raw, counts)
            row['billing_provider_id'], row['billing_model'], row['sm_json'] = provider_id, billing_model, raw
            cache_key = _stage_metrics_cache_key(row)
            if cache_key is not None:
                _cache_stage_metrics(cache_key, (provider_id, billing_model, corrected))

    # 子代理阶段指标只用于计费归属，同样按主键批量补查并缓存。
    if run_ids:
        sm_by_id: dict[str, Any] = {}
        for batch in _id_batches(run_ids):
            marks = ','.join('?' * len(batch))
            for item in conn.execute(
                f'SELECT id, stage_metrics_json FROM subagent_runs WHERE id IN ({marks})', batch
            ):
                sm_by_id[str(item['id'])] = item['stage_metrics_json']
        for row in rows:
            if not row['is_subagent'] or row['run_id'] is None:
                continue
            raw = sm_by_id.get(str(row['run_id']))
            if raw is None:
                continue
            provider_id, billing_model, _ = _parse_stage_metrics(raw, ())
            row['billing_provider_id'], row['billing_model'] = provider_id, billing_model
            cache_key = _stage_metrics_cache_key(row)
            if cache_key is not None:
                _cache_stage_metrics(cache_key, (provider_id, billing_model))

    # 仅对未命中旧子代理估算缓存的无用量行补查正文与工具大列。
    if legacy_ids:
        legacy_by_id: dict[str, tuple] = {}
        for batch in _id_batches(legacy_ids):
            marks = ','.join('?' * len(batch))
            for item in conn.execute(
                'SELECT subagent_runs.id, task, content, '
                "CASE WHEN b.thinking != '' THEN b.thinking ELSE subagent_runs.thinking END AS thinking, "
                "CASE WHEN b.tool_events_json NOT IN ('', '[]') THEN b.tool_events_json "
                "WHEN subagent_runs.tool_events_json NOT IN ('', '[]') THEN subagent_runs.tool_events_json ELSE '[]' END AS tool_events_json "
                'FROM subagent_runs LEFT JOIN subagent_run_blobs b ON b.run_id=subagent_runs.id '
                f'WHERE subagent_runs.id IN ({marks})', batch
            ):
                legacy_by_id[str(item['id'])] = (
                    item['task'], _decode_blob_text(item['thinking']), item['content'],
                    _decode_blob_text(item['tool_events_json']))
        for row in rows:
            values = legacy_by_id.get(str(row['run_id'])) if row['run_id'] is not None else None
            if values is not None:
                row['task'], row['thinking'], row['content'], row['tool_events_json'] = values
    return rows


def _usage_rows(conn, clauses=(), params=(), *, exclude_run_id='', exclude_message_id=None):
    """对两张表使用同一组窗口条件，主查询只取轻量列，按需批量补查阶段指标与大文本。"""
    predicate = ''.join(' AND ' + clause for clause in clauses)
    rows = [dict(row) for row in conn.execute(f"""
        SELECT {_USAGE_MESSAGE_COLUMNS}
        FROM messages WHERE {_USAGE_MESSAGE_WHERE}{predicate.format(engine='engine')}
               {'AND id != ?' if exclude_message_id is not None else ''}
        UNION ALL
        SELECT {_USAGE_RUN_COLUMNS}
        FROM subagent_runs WHERE {_USAGE_RUN_WHERE}{predicate.format(engine='harness')}
                 {'AND id != ?' if exclude_run_id else ''}
        """, (*params, *((exclude_message_id,) if exclude_message_id is not None else ()),
               *params, *((exclude_run_id,) if exclude_run_id else ())))]
    yield from _hydrate_usage_rows(conn, rows)


def _usage_rows_by_keys(conn, msg_ids=(), run_ids=()):
    """按主键只补查发生变更的消息/子代理轻量行，供增量缓存刷新使用。"""
    rows: list[dict] = []
    for batch in _id_batches(msg_ids):
        marks = ','.join('?' * len(batch))
        rows.extend(dict(row) for row in conn.execute(
            f"SELECT {_USAGE_MESSAGE_COLUMNS} FROM messages "
            f"WHERE {_USAGE_MESSAGE_WHERE} AND id IN ({marks}) ORDER BY id", batch))
    for batch in _id_batches(run_ids):
        marks = ','.join('?' * len(batch))
        rows.extend(dict(row) for row in conn.execute(
            f"SELECT {_USAGE_RUN_COLUMNS} FROM subagent_runs "
            f"WHERE {_USAGE_RUN_WHERE} AND id IN ({marks}) ORDER BY rowid", batch))
    return _hydrate_usage_rows(conn, rows)


def _usage_rows_all(conn):
    """全量冷启动读取：按消息主键与子代理 rowid 顺序返回，确保增量合并顺序稳定。"""
    rows = [dict(row) for row in conn.execute(
        f"SELECT {_USAGE_MESSAGE_COLUMNS} FROM messages WHERE {_USAGE_MESSAGE_WHERE} ORDER BY id")]
    rows.extend(dict(row) for row in conn.execute(
        f"SELECT {_USAGE_RUN_COLUMNS} FROM subagent_runs WHERE {_USAGE_RUN_WHERE} ORDER BY rowid"))
    return _hydrate_usage_rows(conn, rows)


def _usage_source_checksum(conn):
    """按主统计过滤谓词读取轻量 SQL 聚合，作为增量缓存零误差自校验基准。"""
    m_row = conn.execute(
        "SELECT COUNT(*), "
        "COALESCE(SUM(CAST(COALESCE(input_tokens, 0) AS INTEGER)), 0), "
        "COALESCE(SUM(CAST(COALESCE(cached_tokens, 0) AS INTEGER)), 0), "
        "COALESCE(SUM(CAST(COALESCE(output_tokens, 0) AS INTEGER)), 0), "
        "COALESCE(SUM(CAST(COALESCE(reasoning_tokens, 0) AS INTEGER)), 0), "
        "COALESCE(SUM(COALESCE(cost_usd, 0)), 0) "
        f"FROM messages WHERE {_USAGE_MESSAGE_WHERE}"
    ).fetchone()
    r_row = conn.execute(
        "SELECT COUNT(*), "
        "COALESCE(SUM(CAST(COALESCE(input_tokens, 0) AS INTEGER)), 0), "
        "COALESCE(SUM(CAST(COALESCE(cached_tokens, 0) AS INTEGER)), 0), "
        "COALESCE(SUM(CAST(COALESCE(output_tokens, 0) AS INTEGER)), 0), "
        "COALESCE(SUM(CAST(COALESCE(reasoning_tokens, 0) AS INTEGER)), 0), "
        "COALESCE(SUM(COALESCE(cost_usd, 0)), 0) "
        f"FROM subagent_runs WHERE {_USAGE_RUN_WHERE}"
    ).fetchone()
    return m_row, r_row


def _usage_raw_tuple(row):
    """提取单行原始 token 与费用，供增量缓存维护自校验基线。"""
    def _as_int(value):
        try:
            return int(value or 0)
        except (TypeError, ValueError, OverflowError):
            try:
                return int(float(value))
            except (TypeError, ValueError, OverflowError):
                return 0

    try:
        cost = float(row['cost_usd'] or 0.0)
    except (TypeError, ValueError, OverflowError):
        cost = 0.0
    if not math.isfinite(cost):
        cost = 0.0
    return (
        _as_int(row['input_tokens']),
        _as_int(row['cached_tokens']),
        _as_int(row['output_tokens']),
        _as_int(row['reasoning_tokens']),
        cost,
    )


def _usage_raw_matches_checksum(msg_raw, run_raw, checksum):
    """核对逐行原始累计与数据库同口径轻量 SUM 是否完全一致。"""
    m_row, r_row = checksum
    for raw_map, row in ((msg_raw, m_row), (run_raw, r_row)):
        if len(raw_map) != int(row[0] or 0):
            return False
        sums = [0, 0, 0, 0]
        cost = 0.0
        for values in raw_map.values():
            sums[0] += values[0]
            sums[1] += values[1]
            sums[2] += values[2]
            sums[3] += values[3]
            cost += values[4]
        for idx in range(4):
            if sums[idx] != int(row[idx + 1] or 0):
                return False
        sql_cost = float(row[5] or 0.0)
        if abs(cost - sql_cost) > max(1e-4, abs(sql_cost) * 1e-9):
            return False
    return True


def _usage_entries(rows, multipliers):
    for row in rows:
        engine, model = str(row['engine'] or 'agy'), str(row['model'] or '')
        counts = _usage_token_counts(row)
        if row['is_subagent'] and not (counts[0] or counts[2]):
            if not _is_failed_usage_status(_row_usage_status(row)):
                counts = _estimate_legacy_subagent_usage(row)
            if not any(counts) and not row['cost_usd']:
                continue
        payer = row['billing_provider_id'] or engine
        billing_model = row['billing_model'] or model
        cost, known, rates = _effective_row_cost(payer, billing_model, *counts[:3], row['cost_usd'], multipliers.get(payer, 1.0))
        yield row, engine, model, counts, cost, known, rates


def _usage_record(row, multipliers):
    """将已补全的轻量行归一化为进程内可增量合并的计费记录；跳过无任何计费贡献的旧子代理行。"""
    engine, model = str(row['engine'] or 'agy'), str(row['model'] or '')
    counts = _usage_token_counts(row)
    if row['is_subagent'] and not (counts[0] or counts[2]):
        if not _is_failed_usage_status(_row_usage_status(row)):
            counts = _estimate_legacy_subagent_usage(row)
        if not any(counts) and not row['cost_usd']:
            return None
    payer = row['billing_provider_id'] or engine
    billing_model = row['billing_model'] or model
    cost, known, rates = _effective_row_cost(
        payer, billing_model, *counts[:3], row['cost_usd'], multipliers.get(payer, 1.0))
    raw_ct = row['created_at']
    cts = float(raw_ct or 0.0)
    try:
        valid_ts = float(raw_ct)
        if not math.isfinite(valid_ts):
            valid_ts = None
    except (TypeError, ValueError):
        valid_ts = None
    is_subagent = bool(row['is_subagent'])
    key = ('r', str(row['run_id'])) if is_subagent else ('m', int(row['msg_id']))
    duration_ms = int(row['duration_ms'] or 0)
    engine_raw = str(row['engine'] or '')
    return {
        'key': key,
        'is_subagent': is_subagent,
        'msg_id': row['msg_id'],
        'run_id': row['run_id'],
        'created_at': raw_ct,
        'cts': cts,
        'valid_ts': valid_ts,
        'engine_raw': engine_raw,
        'engine': engine,
        'model': model,
        'duration_ms': duration_ms,
        'billing_provider_id': row['billing_provider_id'],
        'counts': counts,
        'cost': cost,
        'cost_known': known,
        'rates': rates,
        'entry': (cts, valid_ts, engine_raw, engine, model, duration_ms, counts, cost, known, rates),
    }


def _usage_multipliers(conn):
    row = conn.execute("SELECT value_json FROM settings WHERE key = 'custom_providers'").fetchone()
    out = {}
    for item in _json_value(row[0], []) if row else ():
        if not isinstance(item, dict) or not isinstance(item.get('id'), str) or item['id'] == 'custom_openai_official':
            continue
        try:
            value = float(item.get('cost_multiplier', 1.0))
        except (ValueError, TypeError, OverflowError):
            continue
        if math.isfinite(value):
            out[item['id']] = min(100.0, max(0.0, value))
    return out


CHECKPOINT_SCHEMA = '''CREATE TABLE IF NOT EXISTS message_checkpoints (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    repo TEXT NOT NULL, tracked TEXT NOT NULL, patch BLOB NOT NULL)'''


def plan_event(tool):
    if not isinstance(tool, dict):
        return False
    names = {str(tool.get(key, '')).lower().removeprefix('tool:').strip()
             for key in ('name', 'tool_name', 'title', 'kind')}
    if names & {'plan', 'update_plan', 'update_steps', 'todowrite'}:
        return True
    args = tool.get('detail')
    if isinstance(args, str) and ('"steps"' in args or '"todos"' in args):
        try:
            args = json.loads(args)
        except ValueError:
            return False
    return isinstance(args, dict) and any(isinstance(args.get(key), list) and args[key] for key in ('steps', 'todos'))


def plan_summary(raw):
    try:
        tools = json.loads(raw or '[]')
    except (TypeError, ValueError):
        return '[]'
    if not isinstance(tools, list):
        return '[]'
    return json.dumps([tool for tool in tools if plan_event(tool)], ensure_ascii=False)


# 精简列表投影列：空工具列表直接短路，避免对每条普通消息重复执行 JSON 解析与 Python 回调。
SLIM_COLUMNS = '''id,thread_id,role,engine,model,effort,exit_id,exit_ip,handoff_from,content,status,error_text,
duration_ms,input_tokens,cached_tokens,output_tokens,reasoning_tokens,cost_usd,context_window,created_at,
inherited,stage_metrics_json,attachments_json,instructions_json,
CASE WHEN status='streaming' THEN thinking ELSE '' END AS thinking,
CASE WHEN status='streaming' THEN tool_events_json ELSE '[]' END AS tool_events_json,
CASE WHEN status!='streaming' THEN COALESCE(length(thinking), 0) END AS _chars,
CASE WHEN status!='streaming' THEN CASE WHEN COALESCE(tool_events_json, '') IN ('', '[]') THEN 0
 WHEN json_valid(tool_events_json) AND json_type(tool_events_json)='array'
 THEN json_array_length(tool_events_json) ELSE 0 END END AS _tools,
CASE WHEN status!='streaming' THEN CASE WHEN COALESCE(tool_events_json, '') IN ('', '[]') THEN 0
 WHEN json_valid(tool_events_json) AND json_type(tool_events_json)='array'
 THEN (SELECT COALESCE(sum(json_extract(value,'$.duration_ms')),0) FROM json_each(tool_events_json)) ELSE 0 END END AS _tool_ms,
CASE WHEN status!='streaming' THEN coalesce(stored_plans,
 CASE WHEN COALESCE(tool_events_json, '') IN ('', '[]') THEN '[]' ELSE plan_summary(tool_events_json) END) END AS _plans'''


class NestedConnection(sqlite3.Connection):
    depth = 0

    def __enter__(self):
        self.depth += 1
        return self

    def __exit__(self, *error):
        self.depth -= 1
        if not self.depth or error[0]:
            return super().__exit__(*error)


class _PooledReaderProxy:
    """线程局部只读连接的借用包装：退出 closing() 时仅回滚读事务并归还，不销毁底层连接。"""
    __slots__ = ('_conn', '_closed')

    def __init__(self, conn: sqlite3.Connection) -> None:
        self._conn = conn
        self._closed = False

    def _ensure_open(self) -> sqlite3.Connection:
        if self._closed:
            raise sqlite3.ProgrammingError('Cannot operate on a closed database.')
        return self._conn

    def execute(self, *args, **kwargs):
        return self._ensure_open().execute(*args, **kwargs)

    def __getattr__(self, name: str):
        return getattr(self._ensure_open(), name)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        # 归还前释放只读事务，避免长时间持有旧 WAL 快照并确保下次读取看到最新提交。
        try:
            if self._conn.in_transaction:
                self._conn.rollback()
        except sqlite3.Error:
            pass


class HubDatabase:
    def __init__(self, db_path: Path = DB_PATH, *, read_only: bool = False, initialize: bool = True) -> None:
        self.db_path = Path(db_path)
        self._resolved_path = str(self.db_path.resolve())
        self.read_only = read_only
        self._lock = threading.RLock()
        self._local = threading.local()
        self._revision_lock = threading.Lock()
        self._ro_lock = threading.Lock()
        self._ro_conns: set[sqlite3.Connection] = set()
        self._observer = None
        self._usage_cache: dict[tuple[int, datetime.date], tuple[tuple[int, int], float, dict[str, Any]]] = {}
        self._all_time_usage_cache: tuple[tuple[int, int], float, dict[str, dict[str, Any]], float] | None = None
        # 近期统一计费条目：(版本, 单调过期时间, 覆盖起点, 轻量条目, 全时段引擎累计, 本地日期起点)。
        self._recent_usage_snapshot: tuple[tuple[int, int], float, float, list[tuple], dict[str, dict[str, Any]], float] | None = None
        self._provider_spend_cache: dict[tuple[str, str, int | None, float | None, datetime.date], tuple[tuple[int, int], dict[str, Any]]] = {}
        self._usage_cache_lock = threading.RLock()
        self._usage_rows_state: dict[str, Any] | None = None
        self._account_usage_state: dict[str, Any] | None = None
        self._account_usage_result_cache: dict[tuple[int, datetime.date, tuple[int, int]], tuple[tuple, list[dict[str, Any]]]] = {}
        self._usage_mutation_seq = 0
        self._usage_mutations: deque = deque(maxlen=4096)
        self._known_data_version: int | None = None
        # 热点配置进程内缓存：以本地 settings 写版本号 + 跨进程 data_version 作为失效戳。
        self._settings_cache_lock = threading.RLock()
        self._settings_rev: int = 0
        self._settings_cache: dict[str, tuple[tuple, Any]] = {}
        # 轻量内部标记：任何经实例旁路写入 settings 的操作都会置位，_after_write 自动清理缓存。
        self._pending_settings_dirty: bool = False
        self._list_watermark: tuple | None = None
        self._ui_prefs_watermark: float | None = None
        self._usage_watermark: tuple | None = None
        self._usage_watermark_dv: int | None = None
        self._pending_external_usage_check: bool = False
        self._usage_baseline_dirty: bool = False
        self._external_rev: int = 0
        self._external_list_rev: int = 0
        self._external_prefs_rev: int = 0
        self._external_usage_rev: int = 0
        self._list_rev: int = 0
        self._usage_rev: int = 0
        self._lease_rev: int = 0
        self._auth_rev: int = 0
        self._thread_revs: dict[str, int] = {}
        self._msg_thread: dict[int, str] = {}
        if not read_only and initialize:
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
            self._init_schema()

    def close(self):
        with self._revision_lock:
            if self._observer is not None:
                try:
                    self._observer.close()
                except sqlite3.Error:
                    pass
                self._observer = None
            self._known_data_version = None
            self._list_watermark = None
            self._ui_prefs_watermark = None
            self._usage_watermark = None
            self._usage_watermark_dv = None
            self._pending_external_usage_check = False
            self._usage_baseline_dirty = False
            self._usage_cache.clear()
            self._all_time_usage_cache = None
            self._recent_usage_snapshot = None
            self._provider_spend_cache.clear()
            self._usage_mutation_seq = 0
            self._usage_mutations.clear()
        with self._settings_cache_lock:
            self._settings_cache.clear()
            self._settings_rev += 1
        with self._usage_cache_lock:
            self._usage_rows_state = None
            self._account_usage_state = None
            self._account_usage_result_cache.clear()
        with self._ro_lock:
            for ro_conn in list(self._ro_conns):
                try:
                    ro_conn.close()
                except sqlite3.Error:
                    pass
            self._ro_conns.clear()
        ro_map = getattr(self._local, 'ro_conns', None)
        if isinstance(ro_map, dict):
            ro_map.pop(self._resolved_path, None)
        conn = getattr(self._local, 'conn', None)
        if conn is not None:
            conn.close()
            self._local.conn = None

    @staticmethod
    def _apply_pragmas(conn: sqlite3.Connection, *, read_only: bool) -> None:
        # 测试环境保持轻量缓存，生产环境用闲置内存喂饱页缓存与只读内存映射。
        is_pytest = 'PYTEST_CURRENT_TEST' in os.environ
        default_cache_kb = 16384 if is_pytest else 524288
        default_mmap_bytes = 67108864 if is_pytest else 2147418112
        try:
            cache_kb = int(os.environ.get('HUB_SQLITE_CACHE_KB', default_cache_kb))
        except ValueError:
            cache_kb = default_cache_kb
        try:
            mmap_bytes = int(os.environ.get('HUB_SQLITE_MMAP_BYTES', default_mmap_bytes))
        except ValueError:
            mmap_bytes = default_mmap_bytes
        # 每个连接都限制 WAL 文件体积；只读连接设置该 PRAGMA 同样安全且不改变模式。
        conn.execute(f"PRAGMA journal_size_limit={_WAL_SIZE_LIMIT_BYTES};")
        if not read_only:
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute("PRAGMA synchronous=NORMAL;")
            conn.execute("PRAGMA foreign_keys=ON;")
        conn.execute("PRAGMA busy_timeout=30000;")
        conn.execute(f"PRAGMA cache_size=-{cache_kb};")
        conn.execute(f"PRAGMA mmap_size={mmap_bytes};")
        conn.execute("PRAGMA temp_store=MEMORY;")

    def wal_checkpoint_passive(self, min_wal_bytes: int = 8 * 1024 * 1024) -> dict:
        """低频非阻塞 WAL 检查点：仅在 WAL 超过阈值时执行 PASSIVE 模式。

        PASSIVE 不会等待读写事务、不会 TRUNCATE/RESTART/FULL，因此绝不阻塞
        并发读连接；任何 sqlite 异常都收敛为返回字典，不影响主流程。
        """
        if self.read_only:
            return {"skipped": True, "reason": "no_wal", "wal_bytes": 0}
        wal_path = Path(f"{self.db_path}-wal")
        try:
            wal_bytes = wal_path.stat().st_size
        except FileNotFoundError:
            return {"skipped": True, "reason": "no_wal", "wal_bytes": 0}
        except OSError as exc:
            return {"skipped": True, "reason": "wal_stat_error", "wal_bytes": 0, "error": str(exc)}
        if wal_bytes < min_wal_bytes:
            return {"skipped": True, "reason": "below_threshold", "wal_bytes": wal_bytes}
        row = None
        try:
            with self._lock:
                # 不使用连接上下文管理器，避免意外提交调用线程上的未决事务。
                row = self._connect().execute("PRAGMA wal_checkpoint(PASSIVE)").fetchone()
        except sqlite3.Error as exc:
            # 例如并发写锁导致 busy：保留 WAL 原样，等待下一轮再试。
            return {"skipped": True, "reason": "error", "wal_bytes": wal_bytes, "error": str(exc)}
        try:
            wal_bytes_after = wal_path.stat().st_size
        except OSError:
            wal_bytes_after = 0
        if row is None:
            return {"skipped": True, "reason": "error", "wal_bytes": wal_bytes, "error": "no checkpoint row"}
        return {
            "skipped": False,
            "wal_bytes_before": wal_bytes,
            "wal_bytes_after": wal_bytes_after,
            "busy": int(row[0]),
            "log_frames": int(row[1]),
            "checkpointed_frames": int(row[2]),
        }

    def _new_reader(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path.resolve().as_uri() + '?mode=ro', uri=True, timeout=30.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.create_function('plan_summary', 1, plan_summary)
        self._apply_pragmas(conn, read_only=True)
        return conn

    def _reader(self):
        # 线程局部按数据库绝对路径复用只读连接，既消除重复建连开销又隔离多库单测。
        ro_map = getattr(self._local, 'ro_conns', None)
        if ro_map is None:
            ro_map = {}
            self._local.ro_conns = ro_map
        path_key = self._resolved_path
        conn = ro_map.get(path_key)
        if conn is not None:
            try:
                if conn.in_transaction:
                    # 外层已在读事务中，临时分配独立只读连接避免互相干扰。
                    return self._new_reader()
                return _PooledReaderProxy(conn)
            except sqlite3.ProgrammingError:
                ro_map.pop(path_key, None)
        conn = self._new_reader()
        with self._ro_lock:
            self._ro_conns.add(conn)
        ro_map[path_key] = conn
        return _PooledReaderProxy(conn)

    def _observer_data_version_locked(self) -> int:
        if self._observer is None:
            self._observer = self._new_reader()
        return int(self._observer.execute('PRAGMA data_version').fetchone()[0])

    def _read_watermarks_locked(self) -> tuple[tuple, float]:
        # 仅在跨进程 data_version 变化或列表提交后执行，用于区分侧栏变更与高频 subagent_runs 写库。
        if self._observer is None:
            self._observer = self._new_reader()
        obs = self._observer
        try:
            t_row = obs.execute(
                "SELECT COUNT(*), COALESCE(MAX(updated_at),0), "
                "GROUP_CONCAT(id||'|'||title||'|'||title_source||'|'||last_status||'|'||unread_done||'|'||pinned) "
                "FROM threads"
            ).fetchone()
            m_row = obs.execute("SELECT COUNT(*), COALESCE(MAX(id),0) FROM messages").fetchone()
            l_row = obs.execute("SELECT COUNT(*), COALESCE(MAX(updated_at),0) FROM active_run_leases").fetchone()
            # 子代理心跳也会推进 data_version；把其轻量聚合纳入列表水位，确保新槽能观察到旧槽 token 增长。
            sr_row = obs.execute(
                "SELECT COUNT(*), COALESCE(MAX(updated_at),0), "
                "COALESCE(SUM(input_tokens + output_tokens),0) FROM subagent_runs"
            ).fetchone()
            w_row = obs.execute("SELECT COUNT(*), COALESCE(SUM(tokens),0) FROM reported_context_windows").fetchone()
            s_rows = obs.execute(
                "SELECT key, updated_at FROM settings WHERE key IN ('inbox_acks', 'inbox_manual_confirms', 'ui_prefs')"
            ).fetchall()
            s_map = {r[0]: float(r[1] or 0.0) for r in s_rows}
            list_wm = (
                tuple(t_row) if t_row else (),
                tuple(m_row) if m_row else (),
                tuple(l_row) if l_row else (),
                tuple(sr_row) if sr_row else (),
                tuple(w_row) if w_row else (),
                tuple(obs.execute("SELECT count(*), max(updated_at) FROM settings "
                                  "WHERE key GLOB 'thread_model_choice:*'").fetchone()),
                s_map.get('inbox_acks', 0.0),
                s_map.get('inbox_manual_confirms', 0.0),
            )
            return list_wm, s_map.get('ui_prefs', 0.0)
        except sqlite3.OperationalError:
            # 建表尚未完成或旧库缺列时安全降级为强制变更标记。
            now = time.monotonic()
            return (now,), now

    def _read_usage_watermark_locked(self) -> tuple:
        """读取三项极轻用量聚合，仅在 data_version 变化或初始化时执行。"""
        if self._observer is None:
            self._observer = self._new_reader()
        obs = self._observer
        # 同一数据版本内重复调用直接复用，避免连续校验重复全表聚合。
        dv = int(obs.execute('PRAGMA data_version').fetchone()[0])
        if self._usage_watermark is not None and self._usage_watermark_dv == dv:
            return self._usage_watermark
        try:
            # 水位线谓词与主统计过滤条件严格一致，流式实时写入有效 Token 时同样触发缓存失效。
            m_row = obs.execute(
                "SELECT COUNT(*), COALESCE(MAX(id),0), COALESCE(SUM(input_tokens),0), "
                "COALESCE(SUM(cached_tokens),0), COALESCE(SUM(output_tokens),0), "
                "COALESCE(SUM(reasoning_tokens),0), COALESCE(ROUND(SUM(cost_usd), 6), 0) "
                f"FROM messages WHERE {_USAGE_MESSAGE_WHERE}"
            ).fetchone()
            r_row = obs.execute(
                "SELECT COUNT(*), COALESCE(SUM(input_tokens),0), COALESCE(SUM(cached_tokens),0), "
                "COALESCE(SUM(output_tokens),0), COALESCE(SUM(reasoning_tokens),0), "
                "COALESCE(ROUND(SUM(cost_usd), 6), 0), COALESCE(MAX(finished_at), 0) "
                f"FROM subagent_runs WHERE {_USAGE_RUN_WHERE}"
            ).fetchone()
            s_rows = obs.execute(
                "SELECT key, updated_at FROM settings WHERE key IN "
                "('custom_providers', 'openai_official_config', 'model_metadata_overrides')"
            ).fetchall()
            settings_wm = tuple(sorted((str(r[0]), float(r[1] or 0.0)) for r in s_rows))
            watermark = (
                tuple(m_row) if m_row else (),
                tuple(r_row) if r_row else (),
                settings_wm,
            )
            self._usage_watermark_dv = dv
            return watermark
        except sqlite3.OperationalError:
            # 建表尚未完成或旧库缺列时安全降级为强制变更标记。
            return (time.monotonic(),)

    def _sync_external_locked(self) -> int:
        dv = self._observer_data_version_locked()
        if self._known_data_version is None:
            self._known_data_version = dv
            if self._list_watermark is None:
                self._list_watermark, self._ui_prefs_watermark = self._read_watermarks_locked()
        elif dv != self._known_data_version:
            self._known_data_version = dv
            self._external_rev += 1
            list_wm, prefs_wm = self._read_watermarks_locked()
            if self._list_watermark is None or list_wm != self._list_watermark:
                self._list_watermark = list_wm
                self._external_list_rev += 1
            if self._ui_prefs_watermark is None or prefs_wm != self._ui_prefs_watermark:
                self._ui_prefs_watermark = prefs_wm
                self._external_prefs_rev += 1
            # 外部写入仅登记待核对标记，避免心跳和列表轮询触发全表用量扫描。
            self._pending_external_usage_check = True
        return self._external_rev

    def _before_write(self) -> None:
        # 先捕获任何外部连接（如独立进程或原始 sqlite3）的写入，避免后续内部提交覆盖 data_version。
        with self._revision_lock:
            if self._observer is not None:
                self._sync_external_locked()

    def _after_write(
        self,
        *,
        thread_id: str | None = None,
        affects_list: bool = False,
        affects_usage: bool = False,
        all_threads: bool = False,
        affects_ui_prefs: bool = False,
        affects_settings: bool = False,
        usage_mutation=None,
    ) -> None:
        # 仅在事务真正提交后刷新内部已观测的 data_version，确保流式中间刷新不会误伤其他会话缓存。
        conn = getattr(self._local, 'conn', None)
        committed = conn is None or getattr(conn, 'depth', 0) == 0
        with self._revision_lock:
            if committed and self._observer is not None:
                self._known_data_version = self._observer_data_version_locked()
                if affects_list or all_threads or affects_ui_prefs:
                    list_wm, prefs_wm = self._read_watermarks_locked()
                    if affects_list or all_threads:
                        self._list_watermark = list_wm
                    if affects_ui_prefs:
                        self._ui_prefs_watermark = prefs_wm
                if committed and (affects_usage or all_threads):
                    # 内部计费提交仅标记基线失效，等真正查询用量时再惰性重建。
                    self._usage_baseline_dirty = True
            if all_threads:
                self._external_rev += 1
                self._external_list_rev += 1
                self._external_usage_rev += 1
            if affects_list:
                self._list_rev += 1
            if affects_usage:
                self._usage_rev += 1
            pending_settings = self._pending_settings_dirty
            if affects_settings or pending_settings:
                # settings 变更后递增本地版本号并清空缓存，旁路写入也不会遗漏失效。
                with self._settings_cache_lock:
                    self._settings_rev += 1
                    self._settings_cache.clear()
                if committed:
                    self._pending_settings_dirty = False
            if thread_id:
                self._thread_revs[thread_id] = self._thread_revs.get(thread_id, 0) + 1
            if usage_mutation is not None or affects_usage or all_threads:
                self._usage_mutation_seq += 1
                self._usage_mutations.append((self._usage_mutation_seq, usage_mutation or ('ambiguous',)))

    def _remember_msg_thread(self, msg_id: int | None, thread_id: str | None) -> None:
        if msg_id is None or not thread_id:
            return
        with self._revision_lock:
            if len(self._msg_thread) >= 4096 and msg_id not in self._msg_thread:
                self._msg_thread.pop(next(iter(self._msg_thread)))
            self._msg_thread[int(msg_id)] = str(thread_id)

    def revision(self) -> int:
        with self._revision_lock:
            return self._observer_data_version_locked()

    def external_revision(self) -> int:
        with self._revision_lock:
            return self._sync_external_locked()

    def list_revision(self) -> tuple[int, int]:
        with self._revision_lock:
            self._sync_external_locked()
            return (self._external_list_rev, self._list_rev)

    def usage_revision(self) -> tuple[int, int]:
        with self._revision_lock:
            self._sync_external_locked()
            if self._pending_external_usage_check:
                usage_wm = self._read_usage_watermark_locked()
                if self._usage_watermark is not None and usage_wm != self._usage_watermark:
                    self._external_usage_rev += 1
                self._usage_watermark = usage_wm
                self._pending_external_usage_check = False
                self._usage_baseline_dirty = False
            elif self._usage_baseline_dirty or self._usage_watermark is None:
                self._usage_watermark = self._read_usage_watermark_locked()
                self._usage_baseline_dirty = False
            return (self._external_usage_rev, self._usage_rev)

    def lease_revision(self) -> tuple[int, int]:
        with self._revision_lock:
            return (self._sync_external_locked(), self._lease_rev)

    def auth_revision(self) -> tuple[int, int]:
        with self._revision_lock:
            return (self._sync_external_locked(), self._auth_rev)

    def poll_peer_state(self) -> tuple[int, int, int]:
        """线程安全探测跨进程写入，返回 (external_list_rev, external_prefs_rev, external_rev)。"""
        with self._revision_lock:
            self._sync_external_locked()
            return (self._external_list_rev, self._external_prefs_rev, self._external_rev)

    def thread_revision(self, thread_id: str) -> tuple[int, int]:
        with self._revision_lock:
            return (self._sync_external_locked(), self._thread_revs.get(thread_id, 0))

    def _connect(self) -> sqlite3.Connection:
        cached = getattr(self._local, 'conn', None)
        if cached is not None:
            try:
                cached.in_transaction
                return cached
            except sqlite3.ProgrammingError:
                self._local.conn = None
        address = self.db_path.resolve().as_uri() + '?mode=ro' if self.read_only else str(self.db_path)
        conn = sqlite3.connect(address, uri=self.read_only, timeout=30.0, factory=NestedConnection)
        conn.row_factory = sqlite3.Row
        conn.create_function('plan_summary', 1, plan_summary)
        self._apply_pragmas(conn, read_only=self.read_only)
        self._local.conn = conn
        return conn

    def _init_schema(self) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(CHECKPOINT_SCHEMA)
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS active_run_leases (
                    thread_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL, pid INTEGER NOT NULL,
                    slot TEXT NOT NULL, http_port INTEGER NOT NULL, updated_at REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS threads (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    workspace_dir TEXT NOT NULL,
                    preferred_engine TEXT NOT NULL DEFAULT 'agy',
                    preferred_model TEXT NOT NULL DEFAULT '',
                    preferred_effort TEXT NOT NULL DEFAULT '',
                    preferred_exit TEXT NOT NULL DEFAULT 'auto',
                    permission_mode TEXT NOT NULL DEFAULT 'auto',
                    engine_sessions_json TEXT NOT NULL DEFAULT '{}',
                    pinned INTEGER NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS messages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
                    role TEXT NOT NULL,
                    engine TEXT NOT NULL DEFAULT '',
                    model TEXT NOT NULL DEFAULT '',
                    effort TEXT NOT NULL DEFAULT '',
                    exit_id TEXT NOT NULL DEFAULT '',
                    exit_ip TEXT NOT NULL DEFAULT '',
                    handoff_from TEXT NOT NULL DEFAULT '',
                    content TEXT NOT NULL DEFAULT '',
                    thinking TEXT NOT NULL DEFAULT '',
                    tool_events_json TEXT NOT NULL DEFAULT '[]',
                    status TEXT NOT NULL DEFAULT 'done',
                    error_text TEXT NOT NULL DEFAULT '',
                    duration_ms INTEGER NOT NULL DEFAULT 0,
                    input_tokens INTEGER NOT NULL DEFAULT 0,
                    cached_tokens INTEGER NOT NULL DEFAULT 0,
                    output_tokens INTEGER NOT NULL DEFAULT 0,
                    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
                    cost_usd REAL NOT NULL DEFAULT 0.0,
                    context_window INTEGER NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_messages_thread_id ON messages(thread_id, id);
                CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at);
                CREATE INDEX IF NOT EXISTS idx_messages_thread_role_id ON messages(thread_id, role, id);
                CREATE INDEX IF NOT EXISTS idx_messages_thread_status ON messages(thread_id, status);
                CREATE INDEX IF NOT EXISTS idx_threads_updated ON threads(pinned DESC, updated_at DESC);

                CREATE TABLE IF NOT EXISTS subagent_runs (
                    id TEXT PRIMARY KEY,
                    thread_id TEXT NOT NULL DEFAULT '',
                    message_id INTEGER NOT NULL DEFAULT 0,
                    parent_run_id TEXT NOT NULL DEFAULT '',
                    root_run_id TEXT NOT NULL DEFAULT '',
                    resumed_from_run_id TEXT NOT NULL DEFAULT '',
                    round_index INTEGER NOT NULL DEFAULT 1,
                    max_rounds INTEGER NOT NULL DEFAULT 3,
                    task_kind TEXT NOT NULL DEFAULT 'implement',
                    engine_session_id TEXT NOT NULL DEFAULT '',
                    allowed_paths_json TEXT NOT NULL DEFAULT '[]',
                    file_changes_json TEXT NOT NULL DEFAULT '[]',
                    routing_reason TEXT NOT NULL DEFAULT '',
                    resume_context_json TEXT NOT NULL DEFAULT '[]',
                    depth INTEGER NOT NULL DEFAULT 1,
                    harness TEXT NOT NULL DEFAULT '',
                    harness_name TEXT NOT NULL DEFAULT '',
                    model TEXT NOT NULL DEFAULT '',
                    effort TEXT NOT NULL DEFAULT '',
                    permission_mode TEXT NOT NULL DEFAULT 'auto',
                    exit_id TEXT NOT NULL DEFAULT '',
                    workspace_dir TEXT NOT NULL DEFAULT '',
                    task TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'running',
                    thinking TEXT NOT NULL DEFAULT '',
                    tool_events_json TEXT NOT NULL DEFAULT '[]',
                    content TEXT NOT NULL DEFAULT '',
                    error_text TEXT NOT NULL DEFAULT '',
                    changed_files_json TEXT NOT NULL DEFAULT '[]',
                    change_summary TEXT NOT NULL DEFAULT '',
                    diff_excerpt TEXT NOT NULL DEFAULT '',
                    duration_ms INTEGER NOT NULL DEFAULT 0,
                    tool_count INTEGER NOT NULL DEFAULT 0,
                    input_tokens INTEGER NOT NULL DEFAULT 0,
                    cached_tokens INTEGER NOT NULL DEFAULT 0,
                    output_tokens INTEGER NOT NULL DEFAULT 0,
                    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
                    cost_usd REAL NOT NULL DEFAULT 0.0,
                    stage_metrics_json TEXT NOT NULL DEFAULT '{}',
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL,
                    finished_at REAL NOT NULL DEFAULT 0.0
                );
                CREATE INDEX IF NOT EXISTS idx_subagent_runs_msg ON subagent_runs(thread_id, message_id, created_at);
                CREATE INDEX IF NOT EXISTS idx_subagent_runs_parent ON subagent_runs(parent_run_id, created_at);
                CREATE INDEX IF NOT EXISTS idx_subagent_runs_thread_status ON subagent_runs(thread_id, status);
                CREATE INDEX IF NOT EXISTS idx_subagent_runs_status_created ON subagent_runs(status, created_at);

                CREATE TABLE IF NOT EXISTS subagent_run_blobs (
                    run_id TEXT PRIMARY KEY,
                    thinking TEXT NOT NULL DEFAULT '',
                    tool_events_json TEXT NOT NULL DEFAULT '[]',
                    file_changes_json TEXT NOT NULL DEFAULT '[]',
                    resume_context_json TEXT NOT NULL DEFAULT '[]'
                );

                -- 并行隔离融合与新 AI 裁决记录：记录每个子代理运行的合并策略、冲突与验证结果。
                CREATE TABLE IF NOT EXISTS subagent_merge_records (
                    id TEXT PRIMARY KEY,
                    run_id TEXT NOT NULL,
                    thread_id TEXT NOT NULL DEFAULT '',
                    message_id INTEGER,
                    workspace_dir TEXT NOT NULL DEFAULT '',
                    isolation_mode TEXT NOT NULL DEFAULT '',
                    policy TEXT NOT NULL DEFAULT 'auto_last_intent',
                    status TEXT NOT NULL DEFAULT 'pending',
                    ours_refs_json TEXT NOT NULL DEFAULT '[]',
                    conflict_files_json TEXT NOT NULL DEFAULT '[]',
                    merged_files_json TEXT NOT NULL DEFAULT '[]',
                    arbiter_model TEXT NOT NULL DEFAULT '',
                    arbiter_decision TEXT NOT NULL DEFAULT '',
                    arbiter_rationale TEXT NOT NULL DEFAULT '',
                    high_risk_reasons_json TEXT NOT NULL DEFAULT '[]',
                    verify_passed INTEGER,
                    verify_summary TEXT NOT NULL DEFAULT '',
                    pre_merge_snap_dir TEXT NOT NULL DEFAULT '',
                    theirs_snap_dir TEXT NOT NULL DEFAULT '',
                    base_snap_dir TEXT NOT NULL DEFAULT '',
                    error_text TEXT NOT NULL DEFAULT '',
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL,
                    reverted_at REAL
                );
                CREATE INDEX IF NOT EXISTS idx_subagent_merge_records_run ON subagent_merge_records(run_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_subagent_merge_records_thread ON subagent_merge_records(thread_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_subagent_merge_records_ws ON subagent_merge_records(workspace_dir, status, updated_at DESC);

                CREATE TABLE IF NOT EXISTS reported_context_windows (
                    engine TEXT NOT NULL, model TEXT NOT NULL, tokens INTEGER NOT NULL,
                    PRIMARY KEY(engine, model)
                );

                CREATE TABLE IF NOT EXISTS compact_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
                    after_msg_id INTEGER NOT NULL DEFAULT 0, mode TEXT NOT NULL,
                    engine TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'done',
                    message TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
                    reason TEXT NOT NULL DEFAULT '', duration_ms INTEGER NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_compact_events_thread ON compact_events(thread_id,id);
                CREATE TABLE IF NOT EXISTS compact_context (
                    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
                    cutoff INTEGER NOT NULL, summary TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value_json TEXT NOT NULL,
                    updated_at REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS proactive_dots_tasks (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    goal_prompt TEXT NOT NULL,
                    workspace_dir TEXT NOT NULL,
                    schedule_kind TEXT NOT NULL DEFAULT 'interval',
                    schedule_expr TEXT NOT NULL,
                    engine TEXT NOT NULL DEFAULT 'agy',
                    account_id TEXT NOT NULL DEFAULT 'default',
                    model TEXT NOT NULL DEFAULT '',
                    effort TEXT NOT NULL DEFAULT '',
                    exit_id TEXT NOT NULL DEFAULT 'auto',
                    permission_mode TEXT NOT NULL DEFAULT 'delegate',
                    default_subagent TEXT NOT NULL DEFAULT '',
                    thread_mode TEXT NOT NULL DEFAULT 'reuse',
                    bound_thread_id TEXT NOT NULL DEFAULT '',
                    notify_policy TEXT NOT NULL DEFAULT 'important',
                    enabled INTEGER NOT NULL DEFAULT 1,
                    next_run_at REAL NOT NULL DEFAULT 0.0,
                    last_run_at REAL NOT NULL DEFAULT 0.0,
                    last_status TEXT NOT NULL DEFAULT 'idle',
                    last_summary TEXT NOT NULL DEFAULT '',
                    run_count INTEGER NOT NULL DEFAULT 0,
                    lease_instance_id TEXT NOT NULL DEFAULT '',
                    lease_until REAL NOT NULL DEFAULT 0.0,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS proactive_dots_runs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    task_id TEXT NOT NULL REFERENCES proactive_dots_tasks(id) ON DELETE CASCADE,
                    thread_id TEXT NOT NULL DEFAULT '',
                    message_id INTEGER NOT NULL DEFAULT 0,
                    trigger_kind TEXT NOT NULL DEFAULT 'schedule',
                    status TEXT NOT NULL DEFAULT 'running',
                    outcome TEXT NOT NULL DEFAULT '',
                    summary TEXT NOT NULL DEFAULT '',
                    started_at REAL NOT NULL,
                    finished_at REAL NOT NULL DEFAULT 0.0,
                    duration_ms INTEGER NOT NULL DEFAULT 0
                );

                CREATE INDEX IF NOT EXISTS idx_proactive_dots_runs_task ON proactive_dots_runs(task_id, id DESC);
                CREATE INDEX IF NOT EXISTS idx_proactive_dots_due ON proactive_dots_tasks(enabled, next_run_at);

                -- 跨会话零耗接力规则：目标会话等待一组上游会话结束后自动交接。
                CREATE TABLE IF NOT EXISTS thread_relays (
                    id TEXT PRIMARY KEY,
                    target_thread_id TEXT NOT NULL,
                    watch_thread_ids_json TEXT NOT NULL DEFAULT '[]',
                    completed_ids_json TEXT NOT NULL DEFAULT '[]',
                    failed_ids_json TEXT NOT NULL DEFAULT '[]',
                    trigger_on TEXT NOT NULL DEFAULT 'done',
                    auto_accept_recommended INTEGER NOT NULL DEFAULT 0,
                    prompt TEXT NOT NULL DEFAULT '',
                    attachments_json TEXT NOT NULL DEFAULT '[]',
                    handoff_mode TEXT NOT NULL DEFAULT 'none',
                    status TEXT NOT NULL DEFAULT 'waiting',
                    last_error TEXT NOT NULL DEFAULT '',
                    lease_instance_id TEXT NOT NULL DEFAULT '',
                    lease_until REAL NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL,
                    triggered_at REAL NOT NULL DEFAULT 0
                );
                -- 部分索引：仅加速等待中的接力规则扫描（侧栏徽标与上游结果回收）。
                CREATE INDEX IF NOT EXISTS idx_thread_relays_waiting ON thread_relays(status, updated_at) WHERE status = 'waiting';
                CREATE INDEX IF NOT EXISTS idx_thread_relays_target ON thread_relays(target_thread_id, status);

                -- 长任务精细提醒配置：每会话一行，记录推送与超时阈值及已通知水位。
                CREATE TABLE IF NOT EXISTS thread_reminders (
                    thread_id TEXT PRIMARY KEY,
                    push_when_done INTEGER NOT NULL DEFAULT 0,
                    long_task_threshold_min INTEGER NOT NULL DEFAULT 0,
                    question_timeout_min INTEGER NOT NULL DEFAULT 0,
                    last_long_notified_msg_id INTEGER NOT NULL DEFAULT 0,
                    last_question_notified_key TEXT NOT NULL DEFAULT '',
                    lease_instance_id TEXT NOT NULL DEFAULT '',
                    lease_until REAL NOT NULL DEFAULT 0,
                    updated_at REAL NOT NULL
                );

                -- ===================== Dot/Muse 个人管家层：7 张独立增量表 =====================

                -- 长期记忆：跨会话沉淀的用户偏好与事实，scope 区分全局/项目维度。
                CREATE TABLE IF NOT EXISTS user_memories (
                    id TEXT PRIMARY KEY,
                    scope TEXT NOT NULL DEFAULT 'global',
                    scope_id TEXT NOT NULL DEFAULT '',
                    category TEXT NOT NULL DEFAULT 'preference',
                    title TEXT NOT NULL DEFAULT '',
                    content TEXT NOT NULL,
                    source_thread_id TEXT NOT NULL DEFAULT '',
                    confidence REAL NOT NULL DEFAULT 1.0,
                    pinned INTEGER NOT NULL DEFAULT 0,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    use_count INTEGER NOT NULL DEFAULT 0,
                    last_used_at REAL NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_user_memories_scope ON user_memories(scope, scope_id, enabled, updated_at DESC);
                CREATE INDEX IF NOT EXISTS idx_user_memories_enabled ON user_memories(enabled, pinned DESC, updated_at DESC);

                -- 高危动作审批：pending → approved/rejected → executed/expired 的完整审计链。
                CREATE TABLE IF NOT EXISTS action_approvals (
                    id TEXT PRIMARY KEY,
                    short_code TEXT NOT NULL DEFAULT '',
                    thread_id TEXT NOT NULL DEFAULT '',
                    space_id TEXT NOT NULL DEFAULT '',
                    source_kind TEXT NOT NULL DEFAULT 'chat',
                    action_type TEXT NOT NULL,
                    risk_level TEXT NOT NULL DEFAULT 'high',
                    title TEXT NOT NULL,
                    summary TEXT NOT NULL DEFAULT '',
                    payload_json TEXT NOT NULL DEFAULT '{}',
                    status TEXT NOT NULL DEFAULT 'pending',
                    decision_channel TEXT NOT NULL DEFAULT '',
                    decision_note TEXT NOT NULL DEFAULT '',
                    decided_at REAL NOT NULL DEFAULT 0,
                    executed_at REAL NOT NULL DEFAULT 0,
                    result_summary TEXT NOT NULL DEFAULT '',
                    expires_at REAL NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_action_approvals_status ON action_approvals(status, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_action_approvals_short_code ON action_approvals(short_code);
                CREATE INDEX IF NOT EXISTS idx_action_approvals_space ON action_approvals(space_id, status, created_at DESC);

                -- 空间：个人管家的工作台容器，聚合卡片与绑定的会话。
                CREATE TABLE IF NOT EXISTS spaces (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    icon TEXT NOT NULL DEFAULT 'compass',
                    color_token TEXT NOT NULL DEFAULT 'blue',
                    description TEXT NOT NULL DEFAULT '',
                    goal TEXT NOT NULL DEFAULT '',
                    workspace_dir TEXT NOT NULL DEFAULT '',
                    default_engine TEXT NOT NULL DEFAULT '',
                    default_model TEXT NOT NULL DEFAULT '',
                    pinned INTEGER NOT NULL DEFAULT 0,
                    archived INTEGER NOT NULL DEFAULT 0,
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    meta_json TEXT NOT NULL DEFAULT '{}',
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                );

                -- 空间卡片：空间内的状态/速记/清单等展示单元。
                CREATE TABLE IF NOT EXISTS space_cards (
                    id TEXT PRIMARY KEY,
                    space_id TEXT NOT NULL,
                    card_type TEXT NOT NULL DEFAULT 'status',
                    title TEXT NOT NULL,
                    subtitle TEXT NOT NULL DEFAULT '',
                    data_json TEXT NOT NULL DEFAULT '{}',
                    refresh_source TEXT NOT NULL DEFAULT 'manual',
                    refresh_ref_id TEXT NOT NULL DEFAULT '',
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    pinned INTEGER NOT NULL DEFAULT 0,
                    last_refreshed_at REAL NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_space_cards_space ON space_cards(space_id, pinned DESC, sort_order);

                -- 空间-会话绑定：多对多关联，删除空间或会话时各自联动清理。
                CREATE TABLE IF NOT EXISTS space_threads (
                    space_id TEXT NOT NULL,
                    thread_id TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    PRIMARY KEY (space_id, thread_id)
                );
                CREATE INDEX IF NOT EXISTS idx_space_threads_thread ON space_threads(thread_id);

                -- 事件触发器：poll 轮询型触发器带租约字段，支持蓝绿双槽原子领取。
                CREATE TABLE IF NOT EXISTS event_triggers (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    space_id TEXT NOT NULL DEFAULT '',
                    trigger_type TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    config_json TEXT NOT NULL DEFAULT '{}',
                    prompt_template TEXT NOT NULL DEFAULT '',
                    target_thread_id TEXT NOT NULL DEFAULT '',
                    thread_mode TEXT NOT NULL DEFAULT 'reuse',
                    engine TEXT NOT NULL DEFAULT '',
                    model TEXT NOT NULL DEFAULT '',
                    permission_mode TEXT NOT NULL DEFAULT 'plan',
                    require_approval_for_writes INTEGER NOT NULL DEFAULT 1,
                    poll_interval_sec INTEGER NOT NULL DEFAULT 300,
                    state_json TEXT NOT NULL DEFAULT '{}',
                    lease_owner TEXT NOT NULL DEFAULT '',
                    lease_until REAL NOT NULL DEFAULT 0,
                    last_checked_at REAL NOT NULL DEFAULT 0,
                    last_triggered_at REAL NOT NULL DEFAULT 0,
                    last_status TEXT NOT NULL DEFAULT 'idle',
                    last_error TEXT NOT NULL DEFAULT '',
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_event_triggers_due ON event_triggers(enabled, trigger_type, lease_until);
                CREATE INDEX IF NOT EXISTS idx_event_triggers_space ON event_triggers(space_id, enabled);

                -- 事件执行记录：每次触发留下的运行轨迹，便于审计与排障。
                CREATE TABLE IF NOT EXISTS event_runs (
                    id TEXT PRIMARY KEY,
                    trigger_id TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'triggered',
                    event_summary TEXT NOT NULL DEFAULT '',
                    payload_excerpt TEXT NOT NULL DEFAULT '',
                    thread_id TEXT NOT NULL DEFAULT '',
                    approval_id TEXT NOT NULL DEFAULT '',
                    duration_ms INTEGER NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL,
                    finished_at REAL NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS idx_event_runs_trigger ON event_runs(trigger_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_event_runs_created ON event_runs(created_at);
                """
            )
            # 两个槽同时启动时串行检查与补列，防止重复迁移。
            conn.execute('BEGIN IMMEDIATE')
            relay_cols = {row['name'] for row in conn.execute('PRAGMA table_info(thread_relays)')}
            if 'attachments_json' not in relay_cols:
                conn.execute("ALTER TABLE thread_relays ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'")
            run_cols = {row['name'] for row in conn.execute('PRAGMA table_info(subagent_runs)')}
            for name, definition in {
                "root_run_id": "TEXT NOT NULL DEFAULT ''",
                "resumed_from_run_id": "TEXT NOT NULL DEFAULT ''",
                "round_index": "INTEGER NOT NULL DEFAULT 1",
                "max_rounds": "INTEGER NOT NULL DEFAULT 3",
                "task_kind": "TEXT NOT NULL DEFAULT 'implement'",
                "engine_session_id": "TEXT NOT NULL DEFAULT ''",
                "allowed_paths_json": "TEXT NOT NULL DEFAULT '[]'",
                "file_changes_json": "TEXT NOT NULL DEFAULT '[]'",
                "routing_reason": "TEXT NOT NULL DEFAULT ''",
                "resume_context_json": "TEXT NOT NULL DEFAULT '[]'",
                **dict.fromkeys(_USAGE_TOKEN_FIELDS, "INTEGER NOT NULL DEFAULT 0"),
                "cost_usd": "REAL NOT NULL DEFAULT 0.0",
                "stage_metrics_json": "TEXT NOT NULL DEFAULT '{}'",
                "last_tool_summary_json": "TEXT NOT NULL DEFAULT ''",
                "thinking_len": "INTEGER NOT NULL DEFAULT 0",
                "thinking_tail": "TEXT NOT NULL DEFAULT ''",
            }.items():
                if name not in run_cols:
                    conn.execute(f'ALTER TABLE subagent_runs ADD COLUMN {name} {definition}')
            thread_cols = {row['name'] for row in conn.execute('PRAGMA table_info(threads)')}
            for name, definition in {'parent_thread_id': 'TEXT REFERENCES threads(id) ON DELETE SET NULL',
                    'title_source': "TEXT NOT NULL DEFAULT ''",
                    'fork_message_id': 'INTEGER', 'last_status': "TEXT NOT NULL DEFAULT 'idle'",
                    'last_started_at': 'REAL NOT NULL DEFAULT 0.0', 'last_done_at': 'REAL NOT NULL DEFAULT 0.0',
                    'last_duration_ms': 'INTEGER NOT NULL DEFAULT 0', 'unread_done': 'INTEGER NOT NULL DEFAULT 0',
                    # 体验升级第 1 波：暂搁（0=未暂搁，-1=无限期，>0=到期 Unix 秒）、
                    # 最近引擎历史（保序去重，最多 4 个）与最近一轮变更文件（相对路径 JSON 数组）。
                    'snooze_until': 'REAL NOT NULL DEFAULT 0',
                    'engine_history_json': "TEXT NOT NULL DEFAULT '[]'",
                    'last_turn_changed_files_json': "TEXT NOT NULL DEFAULT '[]'",
                    # 网页会话的 IM 来源元数据；空串兼容蓝绿双槽与存量会话。
                    'im_source_json': "TEXT NOT NULL DEFAULT ''"}.items():
                if name not in thread_cols:
                    conn.execute(f'ALTER TABLE threads ADD COLUMN {name} {definition}')
            existing_cols = {
                row["name"] for row in conn.execute("PRAGMA table_info(messages)").fetchall()
            }
            migrations = [('stored_plans', 'TEXT'), ("inherited", "INTEGER NOT NULL DEFAULT 0"), ("stage_metrics_json", "TEXT NOT NULL DEFAULT '{}'"),
                ('attachments_json', "TEXT NOT NULL DEFAULT '[]'"),
                ('instructions_json', "TEXT NOT NULL DEFAULT '[]'"),
                ("input_tokens", "INTEGER NOT NULL DEFAULT 0"),
                ("cached_tokens", "INTEGER NOT NULL DEFAULT 0"),
                ("output_tokens", "INTEGER NOT NULL DEFAULT 0"),
                ("reasoning_tokens", "INTEGER NOT NULL DEFAULT 0"),
                ("cost_usd", "REAL NOT NULL DEFAULT 0.0"),
                ("context_window", "INTEGER NOT NULL DEFAULT 0"),
            ]
            for col_name, col_def in migrations:
                if col_name not in existing_cols:
                    conn.execute(f"ALTER TABLE messages ADD COLUMN {col_name} {col_def}")
            # 在线迁移存量终态大字段；分批读取避免一次性装载数百兆文本。
            legacy_runs = conn.execute("""
                SELECT r.id,
                       CASE WHEN r.thinking != '' THEN r.thinking ELSE b.thinking END AS thinking,
                       CASE WHEN r.tool_events_json NOT IN ('', '[]') THEN r.tool_events_json
                            WHEN b.tool_events_json NOT IN ('', '[]') THEN b.tool_events_json ELSE '[]' END AS tool_events_json,
                       CASE WHEN r.file_changes_json NOT IN ('', '[]') THEN r.file_changes_json
                            WHEN b.file_changes_json NOT IN ('', '[]') THEN b.file_changes_json ELSE '[]' END AS file_changes_json,
                       CASE WHEN r.resume_context_json NOT IN ('', '[]') THEN r.resume_context_json
                            WHEN b.resume_context_json NOT IN ('', '[]') THEN b.resume_context_json ELSE '[]' END AS resume_context_json
                FROM subagent_runs r LEFT JOIN subagent_run_blobs b ON b.run_id=r.id
                WHERE r.status != 'running' AND (
                    length(r.file_changes_json) > 2 OR length(r.tool_events_json) > 2 OR
                    length(r.thinking) > 0 OR length(r.resume_context_json) > 2)
                ORDER BY r.id
            """)
            while True:
                batch = legacy_runs.fetchmany(100)
                if not batch:
                    break
                for row in batch:
                    thinking = _decode_blob_text(row['thinking']) or ''
                    tool_events = _decode_blob_text(row['tool_events_json']) or '[]'
                    file_changes = _decode_blob_text(row['file_changes_json']) or '[]'
                    resume_context = _decode_blob_text(row['resume_context_json']) or '[]'
                    conn.execute(
                        'INSERT OR REPLACE INTO subagent_run_blobs '
                        '(run_id,thinking,tool_events_json,file_changes_json,resume_context_json) VALUES (?,?,?,?,?)',
                        (row['id'], _encode_blob_text(thinking), _encode_blob_text(tool_events),
                         _encode_blob_text(file_changes), _encode_blob_text(resume_context)))
                    conn.execute(
                        'UPDATE subagent_runs SET thinking_len=?, thinking_tail=?, last_tool_summary_json=?, '
                        "thinking='', tool_events_json='[]', file_changes_json='[]', resume_context_json='[]' WHERE id=?",
                        (len(thinking), thinking[-240:], _extract_last_tool_summary_json(tool_events), row['id']))
            conn.execute("CREATE INDEX IF NOT EXISTS idx_subagent_billing ON subagent_runs(harness, created_at)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_subagent_created ON subagent_runs(created_at)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_messages_billing ON messages(engine, created_at) "
                         "WHERE inherited=0 AND role='assistant' AND exit_id!='pc_imported'")

    @staticmethod
    def _lease_live(row, now, fresh_sec):
        """租约判活：保留旧格式语义，并用 Linux 进程启动标识防止 PID 复用误判。

        新调用方可选在 instance_id 末尾附加 ``|start=<ticks>`` 精确绑定启动身份；未附加的
        旧格式完全不改判活规则，仅额外排除“进程启动时间晚于租约最后心跳”的 PID 复用。
        """
        if row['pid'] <= 0 or now - row['updated_at'] > fresh_sec:
            return False
        try:
            os.kill(row['pid'], 0)
        except PermissionError:
            alive = True
        except (ProcessLookupError, OverflowError):
            return False
        else:
            alive = True

        match = _LEASE_START_RE.match(str(row['instance_id'] or ''))
        expected_ticks = int(match.group('ticks')) if match else None
        actual_ticks = _proc_start_time(row['pid'])
        if actual_ticks is not None:
            if expected_ticks is not None:
                return actual_ticks == expected_ticks
            started_at = _proc_start_wall_time(actual_ticks)
            # 留 1 秒时钟容差；新进程若在旧租约心跳后才启动，PID 必然已复用。
            if started_at is not None and started_at > float(row['updated_at']) + 1.0:
                return False
        elif expected_ticks is not None:
            # 已声明启动身份却无法核验时保守判死，避免把复用 PID 当作存活所有者。
            return False
        return alive

    def upsert_run_lease(self, thread_id, instance_id=HUB_INSTANCE_ID, pid=None, slot=HUB_SLOT,
                         http_port=HTTP_PORT, updated_at=None):
        now = time.time()
        with self._lock, self._connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            row = conn.execute('SELECT * FROM active_run_leases WHERE thread_id=?', (thread_id,)).fetchone()
            if row and row['instance_id'] != instance_id and self._lease_live(row, now, 120):
                raise RuntimeError('此会话正在另一实例运行')
            conn.execute('INSERT OR REPLACE INTO active_run_leases VALUES (?,?,?,?,?,?)',
                         (thread_id, instance_id, os.getpid() if pid is None else pid, slot,
                          http_port, now if updated_at is None else updated_at))
        with self._revision_lock:
            self._lease_rev += 1

    def touch_instance_leases(self, instance_id=HUB_INSTANCE_ID):
        with self._lock, self._connect() as conn:
            conn.execute('UPDATE active_run_leases SET updated_at=? WHERE instance_id=?', (time.time(), instance_id))

    def delete_run_lease(self, thread_id, instance_id=HUB_INSTANCE_ID):
        with self._lock, self._connect() as conn:
            conn.execute('DELETE FROM active_run_leases WHERE thread_id=? AND instance_id=?', (thread_id, instance_id))
        with self._revision_lock:
            self._lease_rev += 1

    def clear_instance_leases(self, instance_id=HUB_INSTANCE_ID):
        with self._lock, self._connect() as conn:
            conn.execute('DELETE FROM active_run_leases WHERE instance_id=?', (instance_id,))
        with self._revision_lock:
            self._lease_rev += 1

    def list_live_leased_thread_ids(self, fresh_sec=120):
        with self._lock:
            now = time.time()
            return {row['thread_id'] for row in self._connect().execute('SELECT * FROM active_run_leases')
                    if self._lease_live(row, now, fresh_sec)}

    def peer_data_version(self):
        # SQLite 只在其他连接提交时改变本连接的数据版本。
        with self._lock:
            return self._connect().execute('PRAGMA data_version').fetchone()[0]

    def invalidate_peer_caches(self):
        # 本槽提交有可能先更新观察连接的版本，仍须让外部提交淘汰详情和列表缓存。
        with self._revision_lock:
            self._external_rev += 1
            self._external_list_rev += 1

    def recover_interrupted_runs(self) -> None:
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute('BEGIN IMMEDIATE')
                now = time.time()
                for lease in conn.execute('SELECT * FROM active_run_leases').fetchall():
                    if not self._lease_live(lease, now, 120):
                        conn.execute('DELETE FROM active_run_leases WHERE thread_id=?', (lease['thread_id'],))
                free = " NOT IN (SELECT thread_id FROM active_run_leases)"
                rows = conn.execute("SELECT id,instructions_json FROM messages WHERE status='streaming' "
                                    "AND instructions_json!='[]' AND thread_id" + free).fetchall()
                for row in rows:
                    try:
                        items = json.loads(row['instructions_json'])
                        if not isinstance(items, list):
                            raise TypeError('instructions_json 不是列表')
                    except (ValueError, TypeError, KeyError) as exc:
                        logging.warning('恢复中断运行时跳过损坏的 instructions_json (message_id=%s): %s',
                                        row['id'], exc)
                        continue
                    changed = False
                    for item in items:
                        if not isinstance(item, dict):
                            logging.warning('恢复中断运行时跳过非对象指令 (message_id=%s)', row['id'])
                            continue
                        if item.get('status') == 'waiting':
                            item.update(status='failed', error='服务重启，未收到引擎确认')
                            changed = True
                    if changed:
                        conn.execute('UPDATE messages SET instructions_json=? WHERE id=?',
                                     (json.dumps(items, ensure_ascii=False), row['id']))
                now = time.time()
                conn.execute("UPDATE subagent_runs SET status='interrupted', updated_at=?, finished_at=? "
                             "WHERE status='running' AND (thread_id" + free +
                             " OR (updated_at < ? AND message_id IN (SELECT id FROM messages WHERE role='assistant' AND status != 'streaming')))",
                             (now, now, now - 60.0))
                conn.execute("UPDATE threads SET last_status='interrupted' WHERE last_status='running' AND id" + free)
                conn.execute(
                    "UPDATE messages SET status='interrupted', error_text='' WHERE role='assistant' AND "
                    "(status='streaming' OR (status='error' AND error_text='服务重启导致前次运行中断')) AND thread_id" + free
                )
            self._after_write(affects_list=True, affects_usage=True, all_threads=True)
        try:
            self.repair_false_done_error_records()
        except Exception:
            # 历史纠偏失败不得阻断重启恢复，下一次恢复仍会幂等重试。
            pass

    def repair_false_done_error_records(self) -> dict[str, int]:
        """幂等修正被终端报错伪装为成功的历史消息与子代理记录。"""
        # 延迟导入避免账号模块经网关模块反向导入数据库时形成循环。
        from . import account_failover as af

        counts = {'messages': 0, 'threads': 0, 'subagent_runs': 0}
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute('BEGIN IMMEDIATE')
                rows = conn.execute(
                    'SELECT id, thread_id, engine, content, tool_events_json, stage_metrics_json FROM messages '
                    'WHERE role="assistant" AND status="done" '
                    'AND (content LIKE "%⚠%" OR length(content) <= 450)'
                ).fetchall()
                for row in rows:
                    content = row['content'] or ''
                    cleaned, kind, detail = (af.strip_agy_terminal_error(content)
                                             if row['engine'] == 'agy' else (content, '', ''))
                    if kind:
                        if kind == 'verification':
                            err_txt = 'AGY 上游触发 Google 账号二次核验拦截（HTTP 403: Verification Required），本轮未完成。'
                        elif kind == 'provider_stop':
                            err_txt = f'上游模型流式输出中断（AGY 内置重试已耗尽），已保留本轮进度：{detail[:300]}'
                        else:
                            err_txt = f'AGY 上游请求异常，已保留本轮进度：{detail[:400]}'
                        conn.execute(
                            "UPDATE messages SET status='error', content=?, error_text=? WHERE id=?",
                            (cleaned, err_txt, row['id']),
                        )
                    elif ((row['tool_events_json'] or '[]') in ('', '[]')
                          and af.is_soft_cli_error_content(content)):
                        conn.execute(
                            "UPDATE messages SET status='error', content='', error_text=? WHERE id=?",
                            (content.strip()[:500], row['id']),
                        )
                    else:
                        continue
                    stage_json = row['stage_metrics_json'] or ''
                    if stage_json:
                        try:
                            stage = json.loads(stage_json)
                        except (TypeError, ValueError):
                            stage = None
                        if isinstance(stage, dict) and stage.get('current_phase') == 'done':
                            stage['current_phase'] = 'error'
                            conn.execute('UPDATE messages SET stage_metrics_json=? WHERE id=?',
                                         (json.dumps(stage, ensure_ascii=False), row['id']))
                    counts['messages'] += 1
                    thread = conn.execute(
                        'SELECT last_status, last_done_at FROM threads WHERE id=?', (row['thread_id'],)
                    ).fetchone()
                    latest = conn.execute('SELECT MAX(id) FROM messages WHERE thread_id=?',
                                          (row['thread_id'],)).fetchone()[0]
                    leased = conn.execute('SELECT 1 FROM active_run_leases WHERE thread_id=?',
                                          (row['thread_id'],)).fetchone()
                    if latest == row['id'] and not leased and thread and thread['last_status'] == 'done':
                        other_done = conn.execute(
                            "SELECT 1 FROM messages WHERE thread_id=? AND role='assistant' "
                            "AND status='done' AND id!=? LIMIT 1", (row['thread_id'], row['id'])
                        ).fetchone()
                        conn.execute(
                            'UPDATE threads SET last_status=?, last_done_at=? WHERE id=?',
                            ('error', thread['last_done_at'] if other_done else 0, row['thread_id']),
                        )
                        counts['threads'] += 1
                subagents = conn.execute(
                    'SELECT id, content FROM subagent_runs WHERE status="done" '
                    'AND COALESCE(tool_count, 0) = 0 '
                    'AND COALESCE(changed_files_json, "[]") IN ("", "[]") '
                    'AND length(COALESCE(content, "")) <= 450'
                ).fetchall()
                for row in subagents:
                    content = row['content'] or ''
                    if af.is_soft_cli_error_content(content):
                        conn.execute(
                            "UPDATE subagent_runs SET status='error', content='', error_text=? WHERE id=?",
                            (content.strip()[:500], row['id']),
                        )
                        counts['subagent_runs'] += 1
            if any(counts.values()):
                self._after_write(affects_list=True, affects_usage=bool(counts['messages'] or counts['subagent_runs']), all_threads=True)
        return counts

    @staticmethod
    def _unpack_thread_choice(item):
        raw = item.pop('_model_choice', None)
        choice = json.loads(raw) if raw else {}
        item.update(preferred_account_mode=choice.get('preferred_account_mode', ''),
                    preferred_account=choice.get('preferred_account', ''),
                    subagent_override=choice.get('subagent_override'))
        return item

    @staticmethod
    def _write_thread_choice(conn, thread_id, patch):
        if patch:
            # 只更新调用方提供的字段，两个槽同时修改不同选项时也能保留双方的选择。
            conn.execute("""INSERT INTO settings(key,value_json,updated_at) VALUES (?,?,?)
                ON CONFLICT(key) DO UPDATE SET value_json=json_patch(settings.value_json,excluded.value_json),
                updated_at=excluded.updated_at""",
                ('thread_model_choice:' + thread_id, json.dumps(patch, ensure_ascii=False), time.time()))

    def _write_thread_choice_for_conn(self, conn, thread_id, patch):
        """实例级写入护栏：写 settings 表后置位标记，_after_write 自动失效配置缓存。

        保留静态方法 ``_write_thread_choice`` 的原有签名，兼容外部直接调用。
        """
        self._write_thread_choice(conn, thread_id, patch)
        if patch:
            with self._revision_lock:
                self._pending_settings_dirty = True

    @staticmethod
    def _parse_rel_path_list(raw) -> list[str]:
        """把 JSON 数组列解析为去空的相对路径字符串列表，非法内容安全回退为空列表。"""
        try:
            data = json.loads(raw) if isinstance(raw, str) and raw.strip() else []
        except (ValueError, TypeError, RecursionError):
            return []
        if not isinstance(data, list):
            return []
        return [item for item in data if isinstance(item, str) and item.strip()]

    @staticmethod
    def _decorate_thread_record(d: dict[str, Any]) -> dict[str, Any]:
        """解析暂搁、引擎历史与最近一轮变更文件列，输出前端可直接消费的派生字段。

        派生字段只读不落库：snooze_until/is_snoozed 按当前时间即时判定；
        engine_history 为空时安全回退到 preferred_engine，保证旧库与旧测试不破坏。
        """
        raw_snooze = d.pop('snooze_until', 0)
        try:
            snooze_until = float(raw_snooze)
        except (TypeError, ValueError, OverflowError):
            snooze_until = 0.0
        if not math.isfinite(snooze_until):
            snooze_until = 0.0
        d['snooze_until'] = snooze_until
        # -1 表示无限期暂搁；>0 时只有到期时刻仍在未来才算暂搁中。
        d['is_snoozed'] = bool(snooze_until < 0 or snooze_until > time.time())
        engine_history = HubDatabase._parse_rel_path_list(d.pop('engine_history_json', None))
        engine_history = [str(item) for item in engine_history if str(item).strip()]
        if not engine_history:
            preferred = str(d.get('preferred_engine') or '').strip()
            engine_history = [preferred] if preferred else []
        d['engine_history'] = engine_history
        d['last_turn_changed_files'] = HubDatabase._parse_rel_path_list(d.pop('last_turn_changed_files_json', None))
        try:
            im_source = json.loads(d.pop('im_source_json', ''))
        except (TypeError, ValueError, RecursionError):
            im_source = None
        d['im_source'] = im_source if isinstance(im_source, dict) else None
        return d

    @staticmethod
    def _row_to_thread(row: sqlite3.Row) -> dict[str, Any]:
        d = HubDatabase._unpack_thread_choice(dict(row))
        try:
            d["engine_sessions"] = json.loads(d.pop("engine_sessions_json") or "{}")
        except Exception:
            d["engine_sessions"] = {}
        d["pinned"] = bool(d.get("pinned"))
        d.setdefault('title_source', '')
        return HubDatabase._decorate_thread_record(d)

    @staticmethod
    def _row_to_message(row: sqlite3.Row) -> dict[str, Any]:
        d = dict(row)
        d.pop('stored_plans', None)
        try:
            metrics = json.loads(d.pop('stage_metrics_json'))
        except (TypeError, ValueError):
            metrics = {}
        d['stage_metrics'] = metrics if isinstance(metrics, dict) else {}
        instructions = json.loads(d.pop('instructions_json', '[]'))
        if instructions:
            d['instructions'] = instructions
        d['attachments'] = json.loads(d.pop('attachments_json') or '[]')
        try:
            d["tool_events"] = json.loads(d.pop("tool_events_json") or "[]")
        except Exception:
            d["tool_events"] = []
        return d

    def create_thread(
        self,
        title: str = "新对话",
        workspace_dir: str | None = None,
        preferred_engine: str = "agy",
        preferred_model: str = "",
        preferred_effort: str = "",
        preferred_exit: str = "auto",
        permission_mode: str = "auto",
        *,
        thread_id: str | None = None,
        preferred_account_mode: str = '',
        preferred_account: str = '',
        subagent_override: dict | None = None,
        title_source: str = '',
        im_source: dict | None = None,
    ) -> dict[str, Any]:
        now = time.time()
        tid = uuid.uuid4().hex[:12]
        ws = (workspace_dir or DEFAULT_WORKSPACES[0]["path"]).strip()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                # 前端可乐观预分配线程号；碰撞或格式异常时安全回退。
                if isinstance(thread_id, str) and re.fullmatch(r'[0-9a-f]{12}', thread_id):
                    if conn.execute("SELECT 1 FROM threads WHERE id = ?", (thread_id,)).fetchone() is None:
                        tid = thread_id
                conn.execute(
                    """
                    INSERT INTO threads (
                        id, title, title_source, workspace_dir, preferred_engine, preferred_model,
                        preferred_effort, preferred_exit, permission_mode,
                        engine_sessions_json, pinned, created_at, updated_at, im_source_json
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, ?, ?, ?)
                    """,
                    (
                        tid,
                        title.strip() or "新对话",
                        str(title_source or '').strip(),
                        ws,
                        preferred_engine,
                        preferred_model,
                        preferred_effort,
                        preferred_exit,
                        permission_mode,
                        now,
                        now,
                        self._serialize_im_source(im_source),
                    ),
                )
                if preferred_account_mode or preferred_account or subagent_override:
                    self._write_thread_choice_for_conn(conn, tid, dict(preferred_account_mode=preferred_account_mode,
                        preferred_account=preferred_account, subagent_override=subagent_override))
                row = conn.execute("SELECT t.*, c.value_json AS _model_choice FROM threads t "
                    "LEFT JOIN settings c ON c.key='thread_model_choice:'||t.id WHERE t.id=?", (tid,)).fetchone()
                created = self._row_to_thread(row)
            self._after_write(thread_id=tid, affects_list=True, affects_settings=True)
            return created

    def fork_thread(self, parent_id: str, anchor: int) -> dict:
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute('BEGIN IMMEDIATE')
                source = conn.execute('SELECT content, status FROM messages WHERE thread_id=? AND id=?',
                                      (parent_id, anchor)).fetchone()
                if source is None:
                    raise LookupError('分叉消息不存在或已被编辑重发')
                if source['status'] == 'streaming':
                    raise ValueError('请等待这条回复完成后再分叉')
                child = uuid.uuid4().hex[:12]
                title = '侧聊 · ' + (' '.join(source['content'].split())[:30] or '新分支')
                now = time.time()
                conn.execute("""INSERT INTO threads(id,title,parent_thread_id,fork_message_id,workspace_dir,
                    preferred_engine,preferred_model,preferred_effort,preferred_exit,permission_mode,created_at,updated_at)
                    SELECT ?,?,id,?,workspace_dir,preferred_engine,preferred_model,preferred_effort,preferred_exit,
                    permission_mode,?,? FROM threads WHERE id=?""", (child, title, anchor, now, now, parent_id))
                conn.execute("""INSERT INTO settings(key,value_json,updated_at)
                    SELECT ?,value_json,? FROM settings WHERE key=?""",
                    ('thread_model_choice:' + child, now, 'thread_model_choice:' + parent_id))
                # 仅复制历史本身；用量、运行状态、队列和引擎续聊凭据不继承。
                fields = ('role,engine,model,effort,content,thinking,tool_events_json,error_text,'
                          'attachments_json,instructions_json,created_at')
                conn.execute(f"""INSERT INTO messages(thread_id,inherited,status,{fields})
                    SELECT ?,1,CASE WHEN status='streaming' THEN 'interrupted' ELSE status END,{fields}
                    FROM messages WHERE thread_id=? AND id<=? ORDER BY id""", (child, parent_id, anchor))
                forked = self._thread_from_conn(conn, child)
            self._after_write(thread_id=child, affects_list=True, affects_settings=True,
                              usage_mutation=('ambiguous',))
            return forked

    _thread_query = f"""SELECT t.*, c.value_json AS _model_choice,
                       (SELECT content FROM messages m WHERE m.thread_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_preview,
                       (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id) AS message_count,
                (SELECT COUNT(*) FROM messages m WHERE m.thread_id=t.id AND inherited=0 AND role='assistant' AND {_failed_usage_sql('m')}) AS turn_count,
                (SELECT COALESCE(SUM(input_tokens+output_tokens),0) FROM messages m WHERE m.thread_id=t.id AND inherited=0 AND role='assistant' AND {_failed_usage_sql('m')}) AS total_tokens,
                (SELECT COALESCE(SUM(input_tokens+output_tokens),0) FROM messages m WHERE m.thread_id=t.id AND inherited=0 AND role='assistant' AND {_failed_usage_sql('m')}) AS main_tokens,
                (SELECT ROUND(COALESCE(SUM(cost_usd),0),6) FROM messages m WHERE m.thread_id=t.id AND inherited=0 AND role='assistant' AND {_failed_usage_sql('m')}) AS total_cost_usd,
                (SELECT ROUND(COALESCE(SUM(cost_usd),0),6) FROM messages m WHERE m.thread_id=t.id AND inherited=0 AND role='assistant' AND {_failed_usage_sql('m')}) AS main_cost_usd,
                (SELECT COALESCE(SUM(r.input_tokens+r.output_tokens),0) FROM subagent_runs r WHERE r.thread_id=t.id AND {_failed_usage_sql('r')}) AS subagent_tokens,
                (SELECT COUNT(*) FROM subagent_runs r WHERE r.thread_id=t.id AND {_failed_usage_sql('r')} AND (r.input_tokens+r.output_tokens > 0 OR r.cost_usd > 0)) AS subagent_count,
                (SELECT ROUND(COALESCE(SUM(r.cost_usd),0),6) FROM subagent_runs r WHERE r.thread_id=t.id AND {_failed_usage_sql('r')}) AS subagent_cost_usd,
                (SELECT model FROM messages m WHERE m.thread_id=t.id AND inherited=0 AND role='assistant' ORDER BY id DESC LIMIT 1) AS last_model
                FROM threads t LEFT JOIN settings c ON c.key='thread_model_choice:'||t.id"""

    def list_inbox_threads(self):
        with self._lock, self._connect() as conn:
            return [dict(row) for row in conn.execute('SELECT id,title,workspace_dir,updated_at,last_status,unread_done FROM threads')]

    def list_threads_last_messages(self, thread_ids):
        with self._lock, self._connect() as conn:
            rows = conn.execute('''SELECT id,thread_id,role,status,error_text,substr(content,1,200) AS content_head,
                substr(content,-500) AS content_tail, COALESCE(stored_plans, '') AS stored_plans,
                CASE WHEN json_valid(stage_metrics_json)
                     THEN COALESCE(json_extract(stage_metrics_json, '$.silence_watchdog.state'), '')
                     ELSE '' END AS silence_watchdog_state
                FROM messages WHERE id IN
                (SELECT (SELECT MAX(id) FROM messages WHERE thread_id=requested.value) FROM json_each(?) requested)''',
                (json.dumps(thread_ids),))
            return {row['thread_id']: dict(row) for row in rows}

    def get_manual_confirms(self) -> dict[str, float]:
        """读取手动待确认映射，并过滤不符合持久化格式的条目。"""
        value = self.get_setting('inbox_manual_confirms', {})
        if not isinstance(value, dict):
            return {}
        confirms: dict[str, float] = {}
        for thread_id, timestamp in value.items():
            if (not isinstance(thread_id, str) or isinstance(timestamp, bool)
                    or not isinstance(timestamp, (int, float))):
                continue
            try:
                numeric_timestamp = float(timestamp)
            except (OverflowError, TypeError, ValueError):
                continue
            if not math.isfinite(numeric_timestamp):
                continue
            confirms[thread_id] = numeric_timestamp
        return confirms

    def set_manual_confirm(self, thread_id: str, enabled: bool) -> dict[str, Any] | None:
        """设置或取消手动待确认，映射按最近使用顺序保留至多 500 条。"""
        with self._lock:
            with self._connect() as conn:
                if conn.execute('SELECT 1 FROM threads WHERE id=?', (thread_id,)).fetchone() is None:
                    return None
            confirms = self.get_manual_confirms()
            if enabled:
                confirms.pop(thread_id, None)
                confirms[thread_id] = time.time()
                confirms = dict(list(confirms.items())[-500:])
            else:
                confirms.pop(thread_id, None)
            self.set_setting('inbox_manual_confirms', confirms)
            self._after_write(thread_id=thread_id, affects_list=True)
            return self.get_thread(thread_id)

    def clear_manual_confirm(self, thread_id: str) -> bool:
        """清除手动待确认；未标记时不写库。"""
        with self._lock:
            confirms = self.get_manual_confirms()
            if thread_id not in confirms:
                return False
            confirms.pop(thread_id, None)
            self.set_setting('inbox_manual_confirms', confirms)
            self._after_write(thread_id=thread_id, affects_list=True)
            return True

    def ack_inbox(self, items, mark_read):
        with self._lock:
            latest = self.list_threads_last_messages(list(items))
            acks = self.get_setting('inbox_acks', {})
            if not isinstance(acks, dict):
                acks = {}
            confirms = self.get_manual_confirms()
            confirms_changed = False
            for owner, mid in items.items():
                # 无消息会话仅解除手动标记，不产生空消息的已读回执。
                if mid is not None and latest.get(owner, {}).get('id') == mid:
                    acks.pop(owner, None)
                    acks[owner] = mid
                    if mark_read:
                        self.mark_thread_read(owner)
                if owner in confirms and (mid is None or latest.get(owner, {}).get('id') == mid):
                    confirms.pop(owner, None)
                    confirms_changed = True
            self.set_setting('inbox_acks', dict(list(acks.items())[-500:]))
            if confirms_changed:
                self.set_setting('inbox_manual_confirms', confirms)
            self._after_write(affects_list=True)

    _thread_list_query = f"""
        WITH top_threads AS (
            SELECT t.id, t.title, t.title_source, t.workspace_dir, t.preferred_engine,
                   t.preferred_model, t.preferred_effort, t.preferred_exit, t.permission_mode,
                   t.pinned, t.created_at, t.updated_at, t.parent_thread_id, t.fork_message_id,
                   t.last_status, t.last_started_at, t.last_done_at, t.last_duration_ms, t.unread_done,
                   t.snooze_until, t.engine_history_json, t.last_turn_changed_files_json, t.im_source_json
            FROM threads t
            ORDER BY t.pinned DESC, t.updated_at DESC
            LIMIT ?
        ),
        msg_stats AS (
            SELECT m.thread_id,
                   COUNT(*) AS message_count,
                   COALESCE(SUM(CASE WHEN m.inherited=0 AND m.role='assistant' AND {_failed_usage_sql('m')} THEN m.input_tokens + m.output_tokens ELSE 0 END), 0) AS total_tokens,
                   ROUND(COALESCE(SUM(CASE WHEN m.inherited=0 AND m.role='assistant' AND {_failed_usage_sql('m')} THEN m.cost_usd ELSE 0 END), 0), 6) AS main_cost_usd,
                   MAX(m.id) AS last_msg_id
            FROM messages m
            INNER JOIN top_threads tt ON tt.id = m.thread_id
            GROUP BY m.thread_id
        ),
        sub_stats AS (
            SELECT r.thread_id,
                   COALESCE(SUM(CASE WHEN {_failed_usage_sql('r')} THEN r.input_tokens + r.output_tokens ELSE 0 END), 0) AS subagent_tokens,
                   COALESCE(SUM(CASE WHEN {_failed_usage_sql('r')} AND (r.input_tokens + r.output_tokens > 0 OR r.cost_usd > 0) THEN 1 ELSE 0 END), 0) AS subagent_count,
                   ROUND(COALESCE(SUM(CASE WHEN {_failed_usage_sql('r')} THEN r.cost_usd ELSE 0 END), 0), 6) AS subagent_cost_usd
            FROM top_threads tt
            CROSS JOIN subagent_runs r ON r.thread_id = tt.id
            GROUP BY r.thread_id
        ),
        -- 首条用户消息：候选列表前置“工作摘要”取材。单条聚合 SQL 复用
        -- idx_messages_thread_id(thread_id, id)，MIN(id) 走索引无 N+1 回表。
        first_user AS (
            SELECT m.thread_id, MIN(m.id) AS first_user_msg_id
            FROM messages m
            INNER JOIN top_threads tt ON tt.id = m.thread_id
            WHERE m.role = 'user' AND m.inherited = 0
            GROUP BY m.thread_id
        )
        SELECT tt.*, c.value_json AS _model_choice,
               COALESCE(ms.message_count, 0) AS message_count,
               COALESCE(ms.total_tokens, 0) AS total_tokens,
               COALESCE(ms.total_tokens, 0) AS main_tokens,
               COALESCE(ss.subagent_tokens, 0) AS subagent_tokens,
               COALESCE(ss.subagent_count, 0) AS subagent_count,
               COALESCE(ms.main_cost_usd, 0.0) AS main_cost_usd,
               COALESCE(ss.subagent_cost_usd, 0.0) AS subagent_cost_usd,
               ms.last_msg_id AS _lm_id,
               lm.role AS _lm_role,
               lm.status AS _lm_status,
               lm.error_text AS _lm_error_text,
               substr(lm.content, 1, 200) AS _lm_head,
               substr(lm.content, -500) AS _lm_tail,
               COALESCE(lm.stored_plans, '') AS _lm_stored_plans,
               CASE WHEN json_valid(lm.stage_metrics_json)
                    THEN COALESCE(json_extract(lm.stage_metrics_json, '$.silence_watchdog.state'), '')
                    ELSE '' END AS _lm_silence_watchdog_state,
               substr(fum.content, 1, 240) AS _fu_head
        FROM top_threads tt
        LEFT JOIN settings c ON c.key='thread_model_choice:'||tt.id
        LEFT JOIN msg_stats ms ON ms.thread_id = tt.id
        LEFT JOIN sub_stats ss ON ss.thread_id = tt.id
        LEFT JOIN messages lm ON lm.id = ms.last_msg_id
        LEFT JOIN first_user fu ON fu.thread_id = tt.id
        LEFT JOIN messages fum ON fum.id = fu.first_user_msg_id
        ORDER BY tt.pinned DESC, tt.updated_at DESC
    """

    @staticmethod
    def _clean_first_user_head(raw: Any) -> str:
        """把首条用户消息片段清洗为候选前置“工作摘要”：折叠空白、去装饰前缀并截断 150 字。

        SQL 侧只取 substr(content, 1, 240)，这里折叠多余空白与换行、剥掉开头的
        Markdown 装饰符号（#、>、-、*、+ 与空白），最多保留 150 字并附省略号；
        没有用户消息（无消息或仅助手消息）时返回空串。
        """
        text = ' '.join(str(raw or '').split())
        if not text:
            return ''
        text = re.sub(r'^[\s#>\-*+]+', '', text).strip()
        if not text:
            return ''
        if len(text) > 150:
            text = text[:150] + '…'
        return text

    def list_threads_with_last_messages(self, limit: int = 100) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
        """单次聚合查询返回会话列表与末条消息片段，供侧栏与待办归类共享，消除重复回表。"""
        with closing(self._reader()) as conn:
            rows = conn.execute(self._thread_list_query, (limit,)).fetchall()
        out: list[dict[str, Any]] = []
        last_messages: dict[str, dict[str, Any]] = {}
        for r in rows:
            item = self._unpack_thread_choice(dict(r))
            lm_id = item.pop('_lm_id', None)
            lm_role = item.pop('_lm_role', None)
            lm_status = item.pop('_lm_status', None)
            lm_error = item.pop('_lm_error_text', None)
            lm_head = item.pop('_lm_head', None)
            lm_tail = item.pop('_lm_tail', None)
            lm_stored_plans = item.pop('_lm_stored_plans', None)
            lm_silence_watchdog_state = item.pop('_lm_silence_watchdog_state', None)
            fu_head = item.pop('_fu_head', None)
            item['pinned'] = bool(item.get('pinned'))
            item.setdefault('title_source', '')
            self._decorate_thread_record(item)
            # 首条用户消息摘要：零模型开销的候选前置简述，无用户消息时为空串。
            item['first_user_head'] = self._clean_first_user_head(fu_head)
            if lm_id is not None:
                last_messages[item['id']] = {
                    'id': lm_id,
                    'thread_id': item['id'],
                    'role': lm_role,
                    'status': lm_status,
                    'error_text': lm_error,
                    'content_head': lm_head,
                    'content_tail': lm_tail,
                    'stored_plans': lm_stored_plans or '',
                    'silence_watchdog_state': lm_silence_watchdog_state or '',
                }
            out.append(item)
        return out, last_messages

    def list_threads(self, limit: int = 100) -> list[dict[str, Any]]:
        threads, _ = self.list_threads_with_last_messages(limit=limit)
        return threads

    def _thread_from_conn(self, conn, thread_id: str) -> dict[str, Any] | None:
        row = conn.execute(self._thread_query + " WHERE t.id = ?", (thread_id,)).fetchone()
        return self._row_to_thread(row) if row else None

    def get_thread(self, thread_id: str) -> dict[str, Any] | None:
        with closing(self._reader()) as conn:
            return self._thread_from_conn(conn, thread_id)

    @staticmethod
    def _serialize_im_source(im_source: dict | None) -> str:
        if im_source is None:
            return ''
        return json.dumps(im_source, ensure_ascii=False)

    def set_thread_im_source(self, thread_id: str, im_source: dict | None) -> bool:
        """写入或清除会话的 IM 来源元数据，返回会话是否存在。"""
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                changed = conn.execute(
                    'UPDATE threads SET im_source_json=? WHERE id=?',
                    (self._serialize_im_source(im_source), thread_id),
                )
                found = changed.rowcount > 0
            if found:
                self._after_write(thread_id=thread_id, affects_list=True)
            return found

    def clear_thread_im_source(self, thread_id: str) -> bool:
        return self.set_thread_im_source(thread_id, None)

    def list_threads_by_im_peer(self, instance_id: str, peer: str, limit: int = 20) -> list[dict]:
        """按 IM 通道实例与用户标识过滤会话，最近更新优先。"""
        where = """ WHERE json_valid(t.im_source_json)
            AND json_extract(t.im_source_json, '$.instance_id') = ?
            AND json_extract(t.im_source_json, '$.peer') = ?"""
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                self._thread_query + where + ' ORDER BY t.updated_at DESC LIMIT ?',
                (instance_id, peer, max(1, int(limit))),
            ).fetchall()
            return [self._row_to_thread(row) for row in rows]

    def mark_thread_read(self, thread_id: str) -> dict[str, Any] | None:
        return self.set_thread_run_state(thread_id, touch_updated_at=False, unread_done=0)

    def set_thread_run_state(self, thread_id: str, *, touch_updated_at: bool = True, **fields) -> dict[str, Any] | None:
        allowed = {'last_status', 'last_started_at', 'last_done_at', 'last_duration_ms', 'unread_done'}
        values = {key: value for key, value in fields.items() if key in allowed}
        if touch_updated_at:
            values['updated_at'] = time.time()
        with self._lock:
            if values:
                self._before_write()
            with self._connect() as conn:
                if values:
                    assignments = ', '.join(f'{key}=?' for key in values)
                    conn.execute(f'UPDATE threads SET {assignments} WHERE id=?', (*values.values(), thread_id))
                result = self._thread_from_conn(conn, thread_id)
            if values:
                self._after_write(thread_id=thread_id, affects_list=True)
            return result

    def update_thread(self, thread_id: str, *, touch_updated_at: bool = True,
                      if_title_source: str | None = None, **fields: Any) -> dict[str, Any] | None:
        allowed = {
            "title",
            "title_source",
            "workspace_dir",
            "preferred_engine",
            "preferred_model",
            "preferred_effort",
            "preferred_exit",
            "permission_mode",
            "pinned",
            "engine_sessions",
        }
        sets: list[str] = []
        vals: list[Any] = []
        # 现有改名入口仅提交标题，自动写入者会同时声明来源。
        if fields.get('title') is not None:
            fields.setdefault('title_source', 'manual')
        for k, v in fields.items():
            if k not in allowed or v is None:
                continue
            if k == "engine_sessions":
                sets.append("engine_sessions_json = ?")
                vals.append(json.dumps(v, ensure_ascii=False))
            elif k == "pinned":
                sets.append("pinned = ?")
                vals.append(1 if v else 0)
            else:
                sets.append(f"{k} = ?")
                vals.append(v)
        choice = {k: fields[k] for k in ('preferred_account_mode','preferred_account','subagent_override')
                  if k in fields and (fields[k] is not None or k == 'subagent_override')}
        if not sets and not choice:
            return self.get_thread(thread_id)
        if not sets and not touch_updated_at:
            sets.append("id=id")
        if touch_updated_at:
            sets.append("updated_at = ?")
            vals.append(time.time())
        vals.append(thread_id)
        condition = "id = ?"
        if if_title_source is not None:
            condition += " AND title_source = ?"
            vals.append(if_title_source)
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                changed = conn.execute(f"UPDATE threads SET {', '.join(sets)} WHERE {condition}", vals)
                if not changed.rowcount:
                    return None
                self._write_thread_choice_for_conn(conn, thread_id, choice)
                row = conn.execute(self._thread_query + " WHERE t.id = ?", (thread_id,)).fetchone()
                updated = self._row_to_thread(row) if row else None
            self._after_write(thread_id=thread_id, affects_list=True, affects_settings=True)
            return updated

    def delete_thread(self, thread_id: str) -> bool:
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute("DELETE FROM subagent_run_blobs WHERE run_id IN "
                             "(SELECT id FROM subagent_runs WHERE thread_id=?)", (thread_id,))
                conn.execute("DELETE FROM subagent_runs WHERE thread_id=?", (thread_id,))
                cur = conn.execute("DELETE FROM threads WHERE id = ?", (thread_id,))
                deleted = cur.rowcount > 0
                if deleted:
                    conn.execute("DELETE FROM settings WHERE key=?", ('thread_model_choice:' + thread_id,))
                    # 会话删除后同步清理：该会话作为目标仍在等待的接力规则，以及其精细提醒配置行。
                    conn.execute("DELETE FROM thread_relays WHERE target_thread_id=? AND status='waiting'", (thread_id,))
                    conn.execute("DELETE FROM thread_reminders WHERE thread_id=?", (thread_id,))
                    # Dot/Muse 空间绑定联动清理：仅解除绑定关系，不动记忆与审批审计记录。
                    conn.execute("DELETE FROM space_threads WHERE thread_id=?", (thread_id,))
            if deleted:
                self._after_write(thread_id=thread_id, affects_list=True, affects_usage=True,
                                  affects_settings=True)
                self.clear_manual_confirm(thread_id)
            return deleted

    def set_thread_snooze(self, thread_id: str, snooze_until: float) -> dict[str, Any] | None:
        """设置会话暂搁到期时刻；0=取消暂搁，-1=无限期，>0=到期 Unix 秒。

        刻意不刷新 updated_at：暂搁是整理动作，不应把会话顶到列表最前。
        """
        try:
            value = float(snooze_until)
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError('snooze_until 必须是数值') from exc
        if not math.isfinite(value):
            raise ValueError('snooze_until 必须是有限数值')
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                changed = conn.execute('UPDATE threads SET snooze_until=? WHERE id=?',
                                       (value, thread_id)).rowcount
                if not changed:
                    return None
                row = conn.execute(self._thread_query + ' WHERE t.id=?', (thread_id,)).fetchone()
                updated = self._row_to_thread(row) if row else None
            self._after_write(thread_id=thread_id, affects_list=True)
            return updated

    def record_thread_engine(self, thread_id: str, engine: str, max_items: int = 4) -> list[str]:
        """记录会话使用过的引擎：保序去重、最新在末尾，仅保留最近 max_items 个。

        重复记录同一引擎只移动位置不产生重复项（幂等）；不刷新 updated_at。
        """
        name = str(engine or '').strip()
        limit = max(1, int(max_items) if isinstance(max_items, (int, float)) else 4)
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                row = conn.execute('SELECT engine_history_json FROM threads WHERE id=?', (thread_id,)).fetchone()
                if row is None:
                    return []
                history = [item for item in self._parse_rel_path_list(row['engine_history_json'])
                           if isinstance(item, str)]
                if name:
                    if name in history:
                        history.remove(name)
                    history.append(name)
                    history = history[-limit:]
                    conn.execute('UPDATE threads SET engine_history_json=? WHERE id=?',
                                 (json.dumps(history, ensure_ascii=False), thread_id))
            self._after_write(thread_id=thread_id)
            return history

    def save_thread_turn_changed_files(self, thread_id: str, files: list[str], max_items: int = 200) -> list[str]:
        """规范化去重保存最近一轮涉及的相对文件路径；不刷新 updated_at。

        规范化仅做保守清洗：统一 POSIX 分隔符、去除 ./ 前缀与首尾空白，
        丢弃空串、绝对路径与包含 .. 的越界项；超出 max_items 时按原始顺序保留前 N 个。
        """
        cleaned: list[str] = []
        seen: set[str] = set()
        for item in files if isinstance(files, (list, tuple)) else []:
            if not isinstance(item, str):
                continue
            rel = item.strip().replace('\\', '/')
            while rel.startswith('./'):
                rel = rel[2:]
            if not rel or rel.startswith('/') or rel == '..' or '/../' in f'/{rel}/' or rel in seen:
                continue
            rel = rel.strip('/')
            if not rel or rel in seen:
                continue
            seen.add(rel)
            cleaned.append(rel)
        cleaned = cleaned[:max(1, int(max_items) if isinstance(max_items, (int, float)) else 200)]
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                exists = conn.execute('SELECT 1 FROM threads WHERE id=?', (thread_id,)).fetchone()
                if exists is not None:
                    conn.execute('UPDATE threads SET last_turn_changed_files_json=? WHERE id=?',
                                 (json.dumps(cleaned, ensure_ascii=False), thread_id))
                else:
                    return []
            self._after_write(thread_id=thread_id)
            return cleaned

    def get_thread_turn_changed_files(self, thread_id: str) -> list[str]:
        """合并 threads 持久化列表与最新一条有变更子代理消息的 changed_files，返回去重保序列表。

        子代理侧只读取 subagent_runs.changed_files_json 轻量列，不触碰冷表大字段。
        """
        with self._lock, self._connect() as conn:
            row = conn.execute('SELECT last_turn_changed_files_json FROM threads WHERE id=?',
                               (thread_id,)).fetchone()
            merged: list[str] = list(self._parse_rel_path_list(row['last_turn_changed_files_json'])) if row else []
            run_rows = conn.execute("""
                SELECT changed_files_json FROM subagent_runs
                WHERE thread_id=? AND coalesce(changed_files_json, '') NOT IN ('', '[]')
                  AND json_valid(changed_files_json)
                  AND message_id=(SELECT MAX(message_id) FROM subagent_runs
                                  WHERE thread_id=? AND coalesce(changed_files_json, '') NOT IN ('', '[]'))
                ORDER BY created_at ASC, id ASC
            """, (thread_id, thread_id)).fetchall()
        for run_row in run_rows:
            merged.extend(self._parse_rel_path_list(run_row['changed_files_json']))
        seen: set[str] = set()
        out: list[str] = []
        for path in merged:
            rel = str(path).strip()
            if rel and rel not in seen:
                seen.add(rel)
                out.append(rel)
        return out

    def list_thread_subagent_tree(self, thread_id: str, limit: int = 80) -> dict[str, Any]:
        """整会话子代理谱系树：按 parent_run_id 组装嵌套结构，供右侧概览抽屉展示。

        只读取 subagent_runs 主表轻量列（严禁触碰 subagent_run_blobs 大字段），
        账号/费用/用量从 stage_metrics_json 解析；返回 nodes（扁平索引）+ roots
        （嵌套树）+ stats（状态计数），保证毫秒级响应。
        """
        try:
            safe_limit = max(1, min(int(limit), 400))
        except (TypeError, ValueError, OverflowError):
            safe_limit = 80
        with closing(self._reader()) as conn:
            rows = conn.execute("""
                SELECT id, message_id, parent_run_id, root_run_id, depth, round_index, max_rounds,
                       task_kind, harness, harness_name, model, effort, status, task, routing_reason,
                       json_array_length(changed_files_json) AS changed_files_count,
                       tool_count, duration_ms, input_tokens, output_tokens, cost_usd,
                       stage_metrics_json, created_at, finished_at
                FROM subagent_runs WHERE thread_id=?
                ORDER BY created_at DESC, id DESC LIMIT ?
            """, (thread_id, safe_limit)).fetchall()
        # 倒序取最近 N 条后恢复时间正序，保证父节点先于子节点入索引，可一次装配。
        rows = list(reversed(rows))
        nodes: dict[str, dict[str, Any]] = {}
        for row in rows:
            metrics = row['stage_metrics_json']
            try:
                stage = json.loads(metrics) if metrics else {}
            except (ValueError, TypeError, RecursionError):
                stage = {}
            if not isinstance(stage, dict):
                stage = {}
            try:
                cost_usd = float(stage.get('cost_usd', row['cost_usd']))
            except (TypeError, ValueError, OverflowError):
                cost_usd = float(row['cost_usd'] or 0.0)
            if not math.isfinite(cost_usd):
                cost_usd = 0.0
            try:
                tokens = int(stage.get('tokens', (row['input_tokens'] or 0) + (row['output_tokens'] or 0)))
            except (TypeError, ValueError, OverflowError):
                tokens = int((row['input_tokens'] or 0) + (row['output_tokens'] or 0))
            nodes[row['id']] = {
                'id': row['id'],
                'parent_run_id': row['parent_run_id'] or '',
                'root_run_id': row['root_run_id'] or '',
                'message_id': int(row['message_id'] or 0),
                'depth': int(row['depth'] or 1),
                'round_index': int(row['round_index'] or 1),
                'max_rounds': int(row['max_rounds'] or 3),
                'task_kind': row['task_kind'] or '',
                'status': row['status'] or '',
                'task_preview': (row['task'] or '')[:160],
                'harness': row['harness'] or '',
                'harness_name': row['harness_name'] or '',
                'model': row['model'] or '',
                'effort': row['effort'] or '',
                'account_id': str(stage.get('account_id') or ''),
                'account_label': str(stage.get('account_label') or ''),
                'cost_usd': cost_usd,
                'tokens': tokens,
                'changed_files_count': int(row['changed_files_count'] or 0),
                'tool_count': int(row['tool_count'] or 0),
                'duration_ms': int(row['duration_ms'] or 0),
                'created_at': float(row['created_at'] or 0.0),
                'finished_at': float(row['finished_at'] or 0.0),
                'children': [],
            }
        roots: list[dict[str, Any]] = []
        for row in rows:
            node = nodes[row['id']]
            parent = nodes.get(node['parent_run_id']) if node['parent_run_id'] else None
            if parent is not None:
                parent['children'].append(node)
            else:
                roots.append(node)
        stats = {'total': len(nodes), 'running': 0, 'done': 0, 'error': 0, 'cancelled': 0}
        for node in nodes.values():
            status = node['status']
            if status == 'running':
                stats['running'] += 1
            elif status == 'done':
                stats['done'] += 1
            elif status in ('error', 'failed'):
                stats['error'] += 1
            elif status in ('cancelled', 'interrupted'):
                stats['cancelled'] += 1
        return {'nodes': nodes, 'roots': roots, 'stats': stats}

    def capture_workspace(self, message_id, work):
        try:
            snapshot = workspace_cp.capture(work)
            with self._lock:
                self._before_write()
                with self._connect() as conn:
                    conn.execute('INSERT INTO message_checkpoints VALUES (?,?,?,?)', (message_id, *snapshot))
                tid = self._msg_thread.get(int(message_id))
                self._after_write(thread_id=tid, all_threads=tid is None)
            return True
        except (*workspace_cp.ERRORS, sqlite3.Error):
            return False

    def restore_workspace(self, thread_id, message_id):
        with self._lock, self._connect() as conn:
            row = conn.execute('SELECT c.*, t.workspace_dir FROM message_checkpoints c JOIN messages m '
                               'ON m.id=c.message_id JOIN threads t ON m.thread_id=t.id '
                               'WHERE m.id=? AND t.id=?', (message_id, thread_id)).fetchone()
        return workspace_cp.restore(row['workspace_dir'] if row else '', row)

    def _restore_flags(self, thread_id, messages):
        users = [msg for msg in messages if msg['role'] == 'user']
        if not users:
            return messages
        with closing(self._reader()) as conn:
            rows = conn.execute('SELECT c.message_id,c.repo,c.tracked,t.workspace_dir FROM message_checkpoints c '
                                'JOIN messages m ON m.id=c.message_id JOIN threads t ON t.id=m.thread_id '
                                'WHERE t.id=? AND m.id BETWEEN ? AND ?', (thread_id, users[0]['id'], users[-1]['id'])).fetchall()
        valid = set()
        if rows:
            try:
                work = rows[0]['workspace_dir']
                repo, tracked = workspace_cp.identity(work), workspace_cp.tracked(work)
                valid = {row['message_id'] for row in rows if (row['repo'], row['tracked']) == (repo, tracked)}
            except workspace_cp.ERRORS:
                pass
        for msg in users:
            msg['can_restore_workspace'] = msg['id'] in valid
        return messages

    # 子代理轻量摘要查询：利用 $[#-1] 直接取末条工具；空工具或已完成且有合法文件变更时短路跳过大 JSON，已完成记录不读取 thinking。
    _run_summary_sql = """
        SELECT r.id, r.thread_id, r.message_id, r.parent_run_id, r.depth, r.harness, r.harness_name,
               r.root_run_id, r.resumed_from_run_id, r.round_index, r.max_rounds, r.task_kind, r.routing_reason,
               r.model, r.effort, r.permission_mode, r.exit_id, r.status, r.task, substr(r.task,1,160) AS task_preview,
               substr(r.error_text, 1, 300) AS error_text,
               r.duration_ms, r.tool_count, json_array_length(r.changed_files_json) AS changed_files_count,
               r.input_tokens, r.cached_tokens, r.output_tokens, r.reasoning_tokens, r.cost_usd, r.stage_metrics_json,
               CASE WHEN r.status = 'done'
                         AND coalesce(r.changed_files_json, '[]') NOT IN ('', '[]')
                         AND json_valid(r.changed_files_json)
                         AND json_type(r.changed_files_json) = 'array'
                         AND EXISTS (SELECT 1 FROM json_each(r.changed_files_json)
                                     WHERE type = 'text' AND trim(value, '/\\') != '')
                    THEN ''
                    WHEN coalesce(r.last_tool_summary_json, '') != '' THEN r.last_tool_summary_json
                    WHEN coalesce(r.tool_events_json, '') NOT IN ('', '[]') AND json_valid(r.tool_events_json)
                    THEN coalesce(json_remove(json_extract(r.tool_events_json, '$[#-1]'), '$.output'), '')
                    ELSE '' END AS _act_last_tool_json,
               CASE WHEN r.status != 'done' THEN
                    CASE WHEN r.thinking_len > 0 THEN r.thinking_len ELSE length(r.thinking) END
                    ELSE 0 END AS _act_thinking_len,
               CASE WHEN r.status != 'done' THEN
                    CASE WHEN r.thinking_tail != '' THEN r.thinking_tail ELSE substr(r.thinking, -240) END
                    ELSE '' END AS _act_thinking_tail,
               length(r.content) AS _act_content_len,
               substr(r.content, 1, 240) AS _act_content_head,
               substr(r.content, -240) AS _act_content_tail,
               r.changed_files_json AS _act_changed_files_json,
               r.change_summary AS _act_change_summary,
               r.created_at, r.updated_at, r.finished_at FROM subagent_runs r
    """
    # 详情版本指纹仅读取 subagent_runs 主表标量与子记录计数/更新时间，不 JOIN 冷表、不反序列化大 JSON。
    _run_version_sql = """
        SELECT r.updated_at, r.status, r.tool_count, r.finished_at, r.duration_ms,
               r.thinking_len, length(r.content) AS _ver_content_len,
               r.input_tokens, r.output_tokens, r.cost_usd,
               (SELECT COUNT(*) FROM subagent_runs c WHERE c.parent_run_id=r.id) AS _ver_child_count,
               (SELECT COALESCE(MAX(c.updated_at), 0.0) FROM subagent_runs c WHERE c.parent_run_id=r.id) AS _ver_child_updated_at
        FROM subagent_runs r
    """
    # 详情读取保留主表全部原列，冷表值用内部别名带回，避免同名列覆盖与新增列泄漏到接口。
    _run_detail_sql = """
        SELECT r.*, b.thinking AS _blob_thinking, b.tool_events_json AS _blob_tool_events_json,
               b.file_changes_json AS _blob_file_changes_json, b.resume_context_json AS _blob_resume_context_json
        FROM subagent_runs r LEFT JOIN subagent_run_blobs b ON b.run_id=r.id
    """

    def create_subagent_run(self, run_id: str = '', *, thread_id='', message_id=0, parent_run_id='', depth=1,
                            harness='', harness_name='', model='', effort='', permission_mode='auto',
                            exit_id='', workspace_dir='', task='', root_run_id='', resumed_from_run_id='',
                            round_index=1, max_rounds=3, task_kind='implement', allowed_paths=None, routing_reason='',
                            stage_metrics: dict | None = None, require_active_parent: bool = False) -> dict | None:
        now = time.time()
        run_id = run_id or f'sa_{uuid.uuid4().hex[:12]}'
        # 仅接受非空 dict，异常入参直接落空对象，避免序列化出非法 JSON。
        stage_json = json.dumps(stage_metrics, ensure_ascii=False) if isinstance(stage_metrics, dict) and stage_metrics else '{}'
        with self._lock:
            with self._connect() as conn:
                # 生产调用显式开启严格校验；默认关闭以兼容既有独立调用和历史测试夹具。
                strict_parent = bool(
                    require_active_parent
                    and str(thread_id or '').strip()
                    and int(message_id or 0) > 0
                )
                if strict_parent:
                    # 先取得写锁再校验，确保消息、父运行与插入操作处于同一事务。
                    if not conn.in_transaction:
                        conn.execute('BEGIN IMMEDIATE')
                    message = conn.execute(
                        'SELECT status FROM messages WHERE id=? AND thread_id=?',
                        (int(message_id or 0), thread_id),
                    ).fetchone()
                    if not message or (message['status'] or '') in _TERMINAL_MESSAGE_STATUSES:
                        return None
                    parent_id = str(parent_run_id or '').strip()
                    if parent_id:
                        parent = conn.execute(
                            'SELECT status FROM subagent_runs WHERE id=?',
                            (parent_id,),
                        ).fetchone()
                        # 父运行已完成仍可继续派发二级盲审，仅取消或中断禁止再派生。
                        if not parent or (parent['status'] or '') in _INTERRUPTED_SUBAGENT_STATUSES:
                            return None
                self._before_write()
                conn.execute('INSERT INTO subagent_runs (id,thread_id,message_id,parent_run_id,depth,harness,'
                             'harness_name,model,effort,permission_mode,exit_id,workspace_dir,task,created_at,updated_at,'
                             'root_run_id,resumed_from_run_id,round_index,max_rounds,task_kind,allowed_paths_json,routing_reason,'
                             'stage_metrics_json) '
                             'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', (run_id, thread_id, message_id or 0,
                             parent_run_id, depth, harness, harness_name, model, effort, permission_mode,
                             exit_id, str(workspace_dir), task, now, now, root_run_id or run_id, resumed_from_run_id,
                             round_index, max_rounds, task_kind, json.dumps(allowed_paths or [], ensure_ascii=False), routing_reason,
                             stage_json))
            self._after_write(thread_id=thread_id, usage_mutation=('run_add', str(run_id)))
            return self.get_subagent_run(run_id)

    def update_subagent_run(self, run_id: str, **fields) -> dict | None:
        values = {key: fields[key] for key in ('content', 'status', 'error_text', 'change_summary',
                  'diff_excerpt', 'duration_ms', 'tool_count', 'finished_at', 'engine_session_id', 'routing_reason',
                  'round_index', 'max_rounds', 'task_kind', 'stage_metrics_json', *_SUBAGENT_USAGE_FIELDS) if key in fields}
        blob_values = {}
        if 'thinking' in fields:
            blob_values['thinking'] = fields['thinking']
        if isinstance(fields.get('stage_metrics'), dict):
            values['stage_metrics_json'] = json.dumps(fields['stage_metrics'], ensure_ascii=False)
        for key in ('model', 'effort'):
            value = fields.get(key)
            if isinstance(value, str) and value.strip():
                values[key] = value.strip()
        for key in ('tool_events', 'changed_files', 'allowed_paths', 'file_changes', 'resume_context'):
            if key in fields:
                serialized = json.dumps(fields[key], ensure_ascii=False)
                if key in ('tool_events', 'file_changes', 'resume_context'):
                    blob_values[key + '_json'] = serialized
                else:
                    values[key + '_json'] = serialized
        if not values and not blob_values:
            return self.get_subagent_run(run_id)
        now = time.time()
        with self._lock:
            with self._connect() as conn:
                current = conn.execute(self._run_detail_sql + ' WHERE r.id=?', (run_id,)).fetchone()
                if not current:
                    return None

                current_status = current['status'] or ''
                attempted_status = values.get('status')
                # 已取消或中断的记录只允许保留终态元数据，禁止恢复运行态或续写执行过程。
                if current_status in _INTERRUPTED_SUBAGENT_STATUSES and (
                    attempted_status in {'running', 'done', 'error', 'failed'}
                    or any(key in fields for key in ('content', 'thinking', 'tool_events'))
                ):
                    return self._run_record(current)

                run_thread_id = str(current['thread_id'] or '').strip()
                run_message_id = int(current['message_id'] or 0)
                if run_thread_id and run_message_id > 0:
                    message_exists = conn.execute(
                        'SELECT 1 FROM messages WHERE id=? AND thread_id=?',
                        (run_message_id, run_thread_id),
                    ).fetchone() is not None
                    # 消息被截断或删除后，仅允许明确的终态收口，拒绝心跳把孤儿运行重新激活。
                    if not message_exists and attempted_status not in _TERMINAL_MESSAGE_STATUSES:
                        return None

                self._before_write()

                def effective_blob(name):
                    main_value = _decode_blob_text(current[name])
                    if name == 'thinking':
                        return main_value if main_value != '' else (_decode_blob_text(current['_blob_' + name]) or '')
                    if main_value not in ('', '[]'):
                        return main_value
                    return _decode_blob_text(current['_blob_' + name]) or '[]'

                _upsert_subagent_run_blobs(conn, run_id, blob_values)
                terminal = values.get('status', current['status']) != 'running'
                if terminal:
                    # 兼容旧槽直接写主表的大字段：仅在冷表为空时补入，随后主表瘦身。
                    pending = {}
                    for name in ('thinking', 'tool_events_json', 'file_changes_json', 'resume_context_json'):
                        if name in blob_values:
                            continue
                        raw_value = _decode_blob_text(current[name])
                        if raw_value not in ('', '[]'):
                            pending[name] = raw_value
                    _upsert_subagent_run_blobs(conn, run_id, pending, preserve_existing=True)
                if 'thinking' in blob_values:
                    thinking = blob_values['thinking']
                    values['thinking_len'] = len(thinking)
                    values['thinking_tail'] = thinking[-240:]
                elif terminal and not current['thinking_len'] and effective_blob('thinking'):
                    thinking = effective_blob('thinking')
                    values['thinking_len'] = len(thinking)
                    values['thinking_tail'] = thinking[-240:]
                if 'tool_events_json' in blob_values:
                    values['last_tool_summary_json'] = _extract_last_tool_summary_json(blob_values['tool_events_json'])
                elif terminal and not current['last_tool_summary_json']:
                    values['last_tool_summary_json'] = _extract_last_tool_summary_json(
                        effective_blob('tool_events_json'))
                values['updated_at'] = now
                main_values = dict(values)
                if terminal:
                    # 列全部保留，仅清空终态大字段，确保双槽 SQL 与旧代码结构双向兼容。
                    main_values.update(thinking='', tool_events_json='[]', file_changes_json='[]',
                                       resume_context_json='[]')
                else:
                    # 运行期仍写主表原列，旧槽代码可继续读取；新读取统一优先采用冷表。
                    main_values.update(blob_values)
                conn.execute('UPDATE subagent_runs SET ' + ', '.join(f'{key}=?' for key in main_values) +
                             ' WHERE id=?', (*main_values.values(), run_id))
                row = conn.execute(self._run_detail_sql + ' WHERE r.id=?', (run_id,)).fetchone()
            status_changed = ('status' in values
                              and str(values.get('status') or '') != str(current_status or ''))
            usage_fields_changed = any(
                key in values for key in (*_SUBAGENT_USAGE_FIELDS, 'stage_metrics_json', 'model'))
            # 流式写入 token/cost/阶段指标或任何状态变化都必须立即刷新用量缓存。
            affects_usage = (
                status_changed or usage_fields_changed
                or (row['status'] != 'running'
                    and (bool(blob_values) or any(key in values for key in ('content', 'tool_count')))))
            # 侧栏对话级聚合依赖 token/cost 与终态状态；纯心跳未改变这些列时不推进列表版本。
            usage_changed = any(
                key in values
                and values[key] != current[key]
                and ((values[key] or 0) != 0 or (current[key] or 0) != 0)
                for key in ('input_tokens', 'output_tokens', 'cost_usd')
            )
            terminal_status_changed = (
                'status' in values
                and (values.get('status') or '') != current_status
                and str(values.get('status') or '').lower() in _TERMINAL_MESSAGE_STATUSES
            )
            affects_list = usage_changed or terminal_status_changed
            self._after_write(thread_id=row['thread_id'], affects_usage=affects_usage,
                              affects_list=affects_list,
                              usage_mutation=('run_update', str(run_id)))
            return self._run_record(row)

    def interrupt_message_subagent_runs(self, thread_id: str, message_id: int, *, error_text: str = "") -> int:
        """精准收口某条消息下仍在运行的子代理，避免已完成消息残留运行态。"""
        now = time.time()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute('BEGIN IMMEDIATE')
                running_ids = [
                    str(item['id']) for item in conn.execute(
                        "SELECT id FROM subagent_runs WHERE thread_id=? AND message_id=? AND status='running'",
                        (thread_id, message_id)).fetchall()
                ]
                sql = ("UPDATE subagent_runs SET status='interrupted', updated_at=?, finished_at=?")
                params = [now, now]
                if error_text:
                    sql += ", error_text=CASE WHEN COALESCE(error_text, '') = '' THEN ? ELSE error_text END"
                    params.append(error_text)
                sql += ' WHERE thread_id=? AND message_id=? AND status="running"'
                params.extend((thread_id, message_id))
                changed = conn.execute(sql, params).rowcount
            if changed:
                usage_mutation = (('run_update', running_ids[0])
                                  if len(running_ids) == 1 else None)
                self._after_write(affects_list=False, affects_usage=True, thread_id=thread_id,
                                  usage_mutation=usage_mutation)
            return changed

    def reap_dead_subagent_runs(
        self,
        thread_id: str,
        message_id: int | None = None,
        *,
        error_text: str = '子代理进程已提前退出或被外部终止，未完成收口',
    ) -> int:
        """仅回收有明确死亡证据的本机子代理进程，避免误伤存活或跨主机记录。"""
        with self._lock:
            with self._connect() as conn:
                if message_id is not None:
                    rows = conn.execute(
                        "SELECT id, stage_metrics_json FROM subagent_runs "
                        "WHERE thread_id=? AND message_id=? AND status='running'",
                        (thread_id, message_id),
                    ).fetchall()
                else:
                    rows = conn.execute(
                        "SELECT id, stage_metrics_json FROM subagent_runs "
                        "WHERE thread_id=? AND status='running'",
                        (thread_id,),
                    ).fetchall()
                if not rows:
                    return 0
                dead_ids = []
                for row in rows:
                    stage_metrics = _json_value(row['stage_metrics_json'], {})
                    if _is_local_runner_alive(stage_metrics) is False:
                        dead_ids.append(row['id'])
                if not dead_ids:
                    return 0
                now = time.time()
                self._before_write()
                conn.execute('BEGIN IMMEDIATE')
                placeholders = ','.join('?' for _ in dead_ids)
                changed = conn.execute(
                    "UPDATE subagent_runs SET status='interrupted', updated_at=?, finished_at=?, "
                    "error_text=CASE WHEN COALESCE(error_text, '') = '' THEN ? ELSE error_text END "
                    f"WHERE status='running' AND id IN ({placeholders})",
                    (now, now, error_text, *dead_ids),
                ).rowcount
            if changed:
                usage_mutation = (('run_update', dead_ids[0])
                                  if len(dead_ids) == 1 else None)
                self._after_write(affects_list=False, affects_usage=True, thread_id=thread_id,
                                  usage_mutation=usage_mutation)
            return changed

    @staticmethod
    def _format_subagent_run_version(
        updated_at,
        status,
        tool_count,
        finished_at,
        duration_ms,
        thinking_len,
        content_len,
        input_tokens,
        output_tokens,
        cost_usd,
        child_count,
        child_updated_at,
    ) -> str:
        raw = '|'.join((
            repr(float(updated_at or 0.0)),
            str(status or ''),
            str(int(tool_count or 0)),
            repr(float(finished_at or 0.0)),
            str(int(duration_ms or 0)),
            str(int(thinking_len or 0)),
            str(int(content_len or 0)),
            str(int(input_tokens or 0)),
            str(int(output_tokens or 0)),
            repr(float(cost_usd or 0.0)),
            str(int(child_count or 0)),
            repr(float(child_updated_at or 0.0)),
        ))
        return hashlib.sha256(raw.encode('utf-8', 'surrogatepass')).hexdigest()[:24]

    @staticmethod
    def _run_record(row, include_internal=False, *, include_diff: bool = True):
        # 先合并冷表再生成活动摘要，确保终态主表瘦身后详情与轻量列表口径一致。
        merged = dict(row)
        for key in ('thinking', 'tool_events_json', 'file_changes_json', 'resume_context_json'):
            blob_value = merged.pop('_blob_' + key, None)
            blob_value = _decode_blob_text(blob_value)
            if blob_value is not None and (blob_value != '' if key == 'thinking' else blob_value not in ('', '[]')):
                merged[key] = blob_value
            if key in merged:
                merged[key] = _decode_blob_text(merged[key])
        for key in ('last_tool_summary_json', 'thinking_len', 'thinking_tail'):
            merged.pop(key, None)
        run = HubDatabase._run_usage_record(merged)
        for key in ('tool_events', 'changed_files', 'allowed_paths', 'file_changes'):
            run[key] = json.loads(run.pop(key + '_json'))
        context = run.pop('resume_context_json')
        if include_internal:
            run['resume_context'] = json.loads(context)
        if not include_internal or not include_diff:
            public_changes = []
            for item in run['file_changes']:
                if not isinstance(item, dict):
                    public_changes.append(item)
                    continue
                public = item.copy()
                if not include_internal:
                    public.pop('pre_snap_file', None)
                    public['can_revert'] = bool(not item.get('reverted') and (not item.get('pre_exists') or item.get('pre_snap_file')))
                if not include_diff:
                    raw_diff = public.get('diff_text')
                    diff_str = raw_diff if isinstance(raw_diff, str) else ''
                    public['has_diff'] = bool(diff_str)
                    if 'diff_lines' not in public:
                        public['diff_lines'] = len(diff_str.splitlines()) if diff_str else 0
                    public['diff_text'] = ''
                public_changes.append(public)
            run['file_changes'] = public_changes
        return run

    def mark_subagent_file_reverted(self, run_id: str, file_path: str) -> dict | None:
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute('BEGIN IMMEDIATE')
                row = conn.execute(self._run_detail_sql + ' WHERE r.id=?', (run_id,)).fetchone()
                if not row:
                    return None
                # 已瘦身记录从冷表读回，旧槽仍写主表的记录同样可回退处理。
                changes_json = _decode_blob_text(row['file_changes_json'])
                if changes_json in ('', '[]'):
                    changes_json = _decode_blob_text(row['_blob_file_changes_json']) or '[]'
                changes = json.loads(changes_json)
                for item in changes:
                    if item.get('path') == file_path:
                        item['reverted'] = True
                updated_json = json.dumps(changes, ensure_ascii=False)
                _upsert_subagent_run_blobs(conn, run_id, {'file_changes_json': updated_json})
                conn.execute("UPDATE subagent_runs SET file_changes_json='[]', updated_at=? WHERE id=?",
                             (time.time(), run_id))
            self._after_write(thread_id=row['thread_id'])
            return self.get_subagent_run(run_id)

    @staticmethod
    def _run_usage_record(row):
        run = dict(row)
        # 内部预计算列只服务活动摘要，不得泄漏到详情或列表的公开字典。
        for key in ('last_tool_summary_json', 'thinking_len', 'thinking_tail'):
            run.pop(key, None)
        run['stage_metrics'] = _json_value(run.pop('stage_metrics_json', None), {})
        stage_metrics = run['stage_metrics']
        # 仅对显式未定价且有真实用量的历史记录按最新费率补算，不回写数据库。
        if (isinstance(stage_metrics, dict) and stage_metrics.get('cost_known') is False
                and (int(run.get('input_tokens') or 0) > 0 or int(run.get('output_tokens') or 0) > 0)):
            billing_model = (stage_metrics.get('billing_model')
                if isinstance(stage_metrics.get('billing_model'), str) and stage_metrics.get('billing_model').strip() else '') or (run.get('model') or '')
            payer = (stage_metrics.get('billing_provider_id')
                if isinstance(stage_metrics.get('billing_provider_id'), str) and stage_metrics.get('billing_provider_id').strip() else '') or (run.get('harness') or '')
            pricing = stage_metrics.get('pricing')
            try:
                multiplier = float(pricing.get('multiplier')) if isinstance(pricing, dict) else 1.0
            except (TypeError, ValueError, OverflowError):
                multiplier = 1.0
            if not math.isfinite(multiplier) or multiplier <= 0:
                multiplier = 1.0
            cost, _, rates = _effective_row_cost(
                payer, billing_model, int(run.get('input_tokens') or 0), int(run.get('cached_tokens') or 0),
                int(run.get('output_tokens') or 0), float(run.get('cost_usd') or 0.0), multiplier)
            if rates['pricing_known']:
                run['cost_usd'] = cost
                stage_metrics['cost_usd'] = cost
                stage_metrics['cost_known'] = True
                stage_metrics['pricing'] = rates
        if '_act_last_tool_json' in run:
            activity = dict(
                status=run.get('status') or '',
                routing_reason=run.get('routing_reason') or '',
                tool_count=run.get('tool_count') or 0,
                last_tool=run.pop('_act_last_tool_json'),
                thinking_len=run.pop('_act_thinking_len') or 0,
                thinking_tail=run.pop('_act_thinking_tail') or '',
                content_len=run.pop('_act_content_len') or 0,
                content_head=run.pop('_act_content_head') or '',
                content_tail=run.pop('_act_content_tail') or '',
                changed_files=run.pop('_act_changed_files_json'),
                change_summary=run.pop('_act_change_summary') or '',
                stage_metrics=run['stage_metrics'],
            )
        else:
            tools = _json_value(run.get('tool_events_json'), [])
            last_tool = tools[-1] if tools and isinstance(tools[-1], dict) else None
            thinking = run.get('thinking') or ''
            content = run.get('content') or ''
            activity = dict(
                status=run.get('status') or '',
                routing_reason=run.get('routing_reason') or '',
                tool_count=run.get('tool_count') or 0,
                last_tool=last_tool,
                thinking_len=len(thinking),
                thinking_tail=thinking[-240:],
                content_len=len(content),
                content_head=content[:240],
                content_tail=content[-240:],
                changed_files=run.get('changed_files_json'),
                change_summary=run.get('change_summary') or '',
                stage_metrics=run['stage_metrics'],
            )
        run['activity_kind'], run['activity_text'] = summarize_subagent_activity(**activity)
        return run

    def _run_summaries(self, conn, condition, args):
        rows = conn.execute(
            self._run_summary_sql + ' WHERE ' + condition + ' ORDER BY r.created_at ASC, r.id',
            args,
        ).fetchall()
        if not rows:
            return []
        run_ids = [row['id'] for row in rows]
        child_counts: dict[str, int] = {}
        # 单次/分批 IN (...) GROUP BY 统计子代理数量，消除逐行相关子查询。
        for start in range(0, len(run_ids), 500):
            batch = run_ids[start:start + 500]
            marks = ','.join('?' for _ in batch)
            for parent_id, cnt in conn.execute(
                f'SELECT parent_run_id, COUNT(*) FROM subagent_runs '
                f'WHERE parent_run_id IN ({marks}) GROUP BY parent_run_id',
                batch,
            ):
                child_counts[parent_id] = int(cnt)
        summaries = []
        for row in rows:
            record = self._run_usage_record(row)
            record['child_count'] = child_counts.get(row['id'], 0)
            summaries.append(record)
        return summaries

    def get_subagent_progress_summary(self, thread_id: str, message_id: int) -> dict[str, Any]:
        """只读汇总单条主消息关联的子代理用量，供实时进度高频复用。"""
        normalized_thread_id = str(thread_id or '').strip()
        normalized_message_id = int(message_id or 0)
        if not normalized_thread_id or normalized_message_id <= 0:
            return dict(subagent_tokens=0, subagent_cost_usd=0.0, subagent_count=0, subagent_running=0)
        with closing(self._reader()) as conn:
            row = conn.execute(
                f"SELECT COALESCE(SUM(CASE WHEN {_failed_usage_sql()} THEN input_tokens + output_tokens ELSE 0 END),0), "
                f"COALESCE(SUM(CASE WHEN {_failed_usage_sql()} THEN cost_usd ELSE 0 END),0.0), "
                f"SUM(CASE WHEN {_failed_usage_sql()} THEN 1 ELSE 0 END), "
                "COALESCE(SUM(CASE WHEN status='running' THEN 1 ELSE 0 END),0) "
                "FROM subagent_runs WHERE thread_id=? AND message_id=?",
                (normalized_thread_id, normalized_message_id),
            ).fetchone()
        return dict(
            subagent_tokens=int(row[0] or 0),
            subagent_cost_usd=float(row[1] or 0.0),
            subagent_count=int(row[2] or 0),
            subagent_running=int(row[3] or 0),
        )

    def get_live_thread_progress_snapshots(self, thread_ids) -> dict[str, dict]:
        """批量读取活跃会话最新主回复及关联子代理，返回主+子合并的只读实时进度。

        这里只做展示聚合，绝不把子代理用量写回 messages，避免全局计费 UNION ALL 双计。
        """
        try:
            raw_ids = [thread_ids] if isinstance(thread_ids, str) else (thread_ids or [])
            normalized_ids = list(dict.fromkeys(str(tid).strip() for tid in raw_ids if str(tid or '').strip()))
        except TypeError:
            return {}
        if not normalized_ids:
            return {}
        marks = ','.join('?' for _ in normalized_ids)
        # 每个会话只取最新 assistant 消息；子代理汇总限定在这批消息内，避免扫描无关历史。
        sql = f"""
            WITH latest AS (
                SELECT m.* FROM messages m
                WHERE m.thread_id IN ({marks}) AND m.role='assistant'
                  AND m.id=(SELECT MAX(m2.id) FROM messages m2
                           WHERE m2.thread_id=m.thread_id AND m2.role='assistant')
            ), rollup AS (
                SELECT r.thread_id, r.message_id,
                       COALESCE(SUM(CASE WHEN {_failed_usage_sql('r')} THEN r.input_tokens + r.output_tokens ELSE 0 END),0) AS subagent_tokens,
                       COALESCE(SUM(CASE WHEN {_failed_usage_sql('r')} THEN r.cost_usd ELSE 0 END),0.0) AS subagent_cost_usd,
                       SUM(CASE WHEN {_failed_usage_sql('r')} THEN 1 ELSE 0 END) AS subagent_count,
                       COALESCE(SUM(CASE WHEN r.status='running' THEN 1 ELSE 0 END),0) AS subagent_running
                FROM subagent_runs r JOIN latest l
                  ON l.id=r.message_id AND l.thread_id=r.thread_id
                GROUP BY r.thread_id, r.message_id
            )
            SELECT l.thread_id, l.id AS message_id, l.created_at, l.status,
                   l.input_tokens, l.cached_tokens, l.output_tokens, l.reasoning_tokens, l.cost_usd,
                   length(trim(l.content)) > 0 AS has_content,
                   length(trim(l.thinking)) > 0 AS has_thinking,
                   l.stage_metrics_json, l.tool_events_json,
                   COALESCE(r.subagent_tokens,0) AS subagent_tokens,
                   COALESCE(r.subagent_cost_usd,0.0) AS subagent_cost_usd,
                   COALESCE(r.subagent_count,0) AS subagent_count,
                   COALESCE(r.subagent_running,0) AS subagent_running
            FROM latest l LEFT JOIN rollup r
              ON r.thread_id=l.thread_id AND r.message_id=l.id
        """
        with closing(self._reader()) as conn:
            rows = conn.execute(sql, normalized_ids).fetchall()
        now = time.time()
        result: dict[str, dict] = {}
        for row in rows:
            try:
                metrics = json.loads(row['stage_metrics_json'] or '{}')
            except (TypeError, ValueError, RecursionError):
                metrics = {}
            if not isinstance(metrics, dict):
                metrics = {}
            try:
                tools = json.loads(row['tool_events_json'] or '[]')
            except (TypeError, ValueError, RecursionError):
                tools = []
            if not isinstance(tools, list):
                tools = []
            main_effective = (not _is_failed_usage_status(row['status']) or _usage_is_effective(
                row['input_tokens'], row['cached_tokens'], row['output_tokens'],
                row['reasoning_tokens'], row['cost_usd']))
            main_tokens = (int(row['input_tokens'] or 0) + int(row['output_tokens'] or 0)) if main_effective else 0
            subagent_tokens = int(row['subagent_tokens'] or 0)
            main_cost_usd = round(float(row['cost_usd'] or 0.0), 6) if main_effective else 0.0
            subagent_cost_usd = round(float(row['subagent_cost_usd'] or 0.0), 6)
            subagent_running = int(row['subagent_running'] or 0)
            running_tool = any(isinstance(tool, dict) and tool.get('status') == 'running' for tool in tools)
            # 与主代理 current_phase 保持一致：工具/子代理优先，其次正文、思考、连接中。
            if subagent_running or running_tool:
                phase = 'tools'
            elif row['has_content']:
                phase = 'answer'
            elif (row['has_thinking'] or metrics.get('thinking_ms')
                  or metrics.get('thinking_headline') or metrics.get('phase') == 'thinking'
                  or metrics.get('current_phase') == 'thinking'):
                phase = 'thinking'
            else:
                phase = 'connecting'
            created_at = float(row['created_at'] or now)
            result[str(row['thread_id'])] = dict(
                running=True,
                message_id=int(row['message_id']),
                phase=phase,
                tokens=main_tokens + subagent_tokens,
                cost_usd=round(main_cost_usd + subagent_cost_usd, 6),
                main_tokens=main_tokens,
                subagent_tokens=subagent_tokens,
                subagent_count=int(row['subagent_count'] or 0),
                subagent_running=subagent_running,
                main_cost_usd=main_cost_usd,
                subagent_cost_usd=subagent_cost_usd,
                started_at_ms=int(created_at * 1000),
                elapsed_ms=max(0, int((now - created_at) * 1000)),
            )
        return result

    def list_subagent_runs_for_message(self, thread_id: str, message_id: int) -> list[dict]:
        with closing(self._reader()) as conn:
            return self._run_summaries(conn, 'r.thread_id=? AND r.message_id=?', (thread_id, message_id))

    def list_running_subagent_runs_for_message(self, thread_id: str, message_id: int) -> list[dict]:
        """查询指定消息下仍在运行的子代理，并复用摘要反序列化逻辑。"""
        with closing(self._reader()) as conn:
            return self._run_summaries(
                conn,
                'r.thread_id=? AND r.message_id=? AND r.status=?',
                (thread_id, message_id, 'running'),
            )

    def list_running_subagent_runs_for_thread(self, thread_id: str) -> list[dict]:
        """查询指定线程下仍在运行的子代理，并复用摘要反序列化逻辑。"""
        with closing(self._reader()) as conn:
            return self._run_summaries(
                conn,
                'r.thread_id=? AND r.status=?',
                (thread_id, 'running'),
            )

    def list_recent_terminal_subagent_runs(
        self, *, since: float = 0.0, limit: int = 200, now: float | None = None,
    ) -> list[dict]:
        """只读查询最近进入终态的子代理，供副屏回执聚合避免逐会话回表。"""
        try:
            since_ts = float(since)
        except (TypeError, ValueError, OverflowError):
            since_ts = 0.0
        try:
            cap = max(1, min(int(limit), 1000))
        except (TypeError, ValueError, OverflowError):
            cap = 200
        upper = time.time() if now is None else float(now)
        terminal = ('done', 'completed', 'success', 'succeeded',
                    'failed', 'error', 'cancelled', 'canceled', 'interrupted')
        marks = ','.join('?' for _ in terminal)
        with closing(self._reader()) as conn:
            rows = conn.execute(
                f"""SELECT id, thread_id, message_id, parent_run_id, root_run_id, resumed_from_run_id,
                           task_kind, harness, harness_name, model, round_index, max_rounds,
                           status, task, tool_count, duration_ms, created_at, updated_at, finished_at,
                           changed_files_json, last_tool_summary_json
                    FROM subagent_runs
                    WHERE status IN ({marks}) AND finished_at >= ? AND finished_at <= ?
                    ORDER BY finished_at DESC, id LIMIT ?""",
                (*terminal, since_ts, upper, cap),
            ).fetchall()
        out: list[dict] = []
        for row in rows:
            item = dict(row)
            try:
                changed_count = len(_json_value(item.pop('changed_files_json', None), []))
            except Exception:
                changed_count = 0
            summary = item.pop('last_tool_summary_json', '') or ''
            item.update(
                task_preview=(item.get('task') or '')[:160],
                changed_files_count=changed_count,
                last_tool_summary=summary,
                activity_text=summary,
                engine=item.get('harness') or item.get('harness_name') or '',
            )
            out.append(item)
        return out

    def list_running_subagent_runs_from_message(self, thread_id: str, cutoff_message_id: int) -> list[dict]:
        """查询指定线程从某条消息起仍在运行的子代理。"""
        with closing(self._reader()) as conn:
            return self._run_summaries(
                conn,
                'r.thread_id=? AND r.message_id>=? AND r.status=?',
                (thread_id, cutoff_message_id, 'running'),
            )

    def is_subagent_upstream_ended(self, thread_id: str, message_id: int, run_id: str = '') -> tuple[bool, str]:
        """只读判断子代理上游消息或父运行是否已结束。"""
        normalized_thread_id = str(thread_id or '').strip()
        normalized_message_id = int(message_id or 0)
        if not normalized_thread_id or normalized_message_id <= 0:
            return False, ''
        normalized_run_id = str(run_id or '').strip()
        with closing(self._reader()) as conn:
            message = conn.execute(
                'SELECT status FROM messages WHERE id=? AND thread_id=?',
                (normalized_message_id, normalized_thread_id),
            ).fetchone()
            if not message:
                return True, 'message_deleted'
            message_status = message['status'] or ''
            if message_status in _TERMINAL_MESSAGE_STATUSES:
                return True, f'message_{message_status}'
            if normalized_run_id:
                run = conn.execute(
                    'SELECT status FROM subagent_runs WHERE id=?',
                    (normalized_run_id,),
                ).fetchone()
                if not run:
                    return True, 'run_deleted'
                run_status = run['status'] or ''
                if run_status in _INTERRUPTED_SUBAGENT_STATUSES:
                    return True, f'run_{run_status}'
        return False, ''

    def get_subagent_run_version(self, run_id: str) -> str | None:
        """轻量读取子代理版本指纹：只查 subagent_runs 标量与子数量/更新时间，不 JOIN 冷表、不反序列化 JSON。"""
        with closing(self._reader()) as conn:
            row = conn.execute(self._run_version_sql + ' WHERE r.id=?', (run_id,)).fetchone()
        if not row:
            return None
        return self._format_subagent_run_version(
            row['updated_at'], row['status'], row['tool_count'], row['finished_at'],
            row['duration_ms'], row['thinking_len'], row['_ver_content_len'],
            row['input_tokens'], row['output_tokens'], row['cost_usd'],
            row['_ver_child_count'], row['_ver_child_updated_at'],
        )

    def get_subagent_run_diff(self, run_id: str, path: str = '') -> dict | None:
        """只读获取子代理 diff：仅查 file_changes_json 与 diff_excerpt，跳过无关大字段及树查询。"""
        with closing(self._reader()) as conn:
            row = conn.execute(
                'SELECT r.file_changes_json, b.file_changes_json AS _blob_file_changes_json, r.diff_excerpt '
                'FROM subagent_runs r LEFT JOIN subagent_run_blobs b ON b.run_id=r.id '
                'WHERE r.id=?',
                (run_id,),
            ).fetchone()
        if not row:
            return None
        blob_changes = _decode_blob_text(row['_blob_file_changes_json'])
        if blob_changes is not None and blob_changes not in ('', '[]'):
            changes_json = blob_changes
        else:
            changes_json = _decode_blob_text(row['file_changes_json']) or '[]'
        changes = _json_value(changes_json, [])
        if isinstance(changes, list) and changes:
            from . import subagent_snapshot
            diff_text = subagent_snapshot.inspect_run_change(changes, path)
        else:
            diff_text = row['diff_excerpt'] or ''
        return dict(run_id=run_id, path=path, diff=diff_text)

    def list_subagent_run_details_for_message(
        self,
        thread_id: str,
        message_id: int,
        *,
        include_internal: bool = False,
        include_diff: bool = True,
    ) -> list[dict]:
        """批量只读获取消息关联的子代理详情（含 children/ancestors/version），消除 N+1 与写锁争用。"""
        with closing(self._reader()) as conn:
            rows = conn.execute(
                self._run_detail_sql + ' WHERE r.thread_id=? AND r.message_id=? ORDER BY r.created_at ASC, r.id',
                (thread_id, message_id),
            ).fetchall()
            if not rows:
                return []
            run_ids = [row['id'] for row in rows]
            # 批量挂载每个运行最新一条合并记录：单条 IN 查询，避免逐行 N+1。
            latest_merges: dict[str, dict] = {}
            for start in range(0, len(run_ids), 500):
                batch = run_ids[start:start + 500]
                marks = ','.join('?' for _ in batch)
                merge_rows = conn.execute(
                    f'SELECT * FROM subagent_merge_records WHERE run_id IN ({marks}) '
                    'ORDER BY run_id ASC, created_at DESC, rowid DESC',
                    batch,
                ).fetchall()
                for merge_row in merge_rows:
                    key = str(merge_row['run_id'])
                    if key not in latest_merges:
                        latest_merges[key] = _merge_record(merge_row)
            children_by_parent: dict[str, list[dict]] = {}
            for start in range(0, len(run_ids), 500):
                batch = run_ids[start:start + 500]
                marks = ','.join('?' for _ in batch)
                for child in self._run_summaries(conn, f'r.parent_run_id IN ({marks})', tuple(batch)):
                    children_by_parent.setdefault(child['parent_run_id'], []).append(child)

            ancestor_nodes: dict[str, dict] = {
                row['id']: {
                    'id': row['id'],
                    'parent_run_id': row['parent_run_id'] or '',
                    'depth': row['depth'],
                    'harness': row['harness'],
                    'harness_name': row['harness_name'],
                    'model': row['model'],
                    'status': row['status'],
                    'task_preview': (row['task'] or '')[:160],
                }
                for row in rows
            }
            missing_parents = list(dict.fromkeys(
                node['parent_run_id']
                for node in ancestor_nodes.values()
                if node['parent_run_id'] and node['parent_run_id'] not in ancestor_nodes
            ))
            for start in range(0, len(missing_parents), 500):
                batch = missing_parents[start:start + 500]
                marks = ','.join('?' for _ in batch)
                extra_rows = conn.execute(
                    f"""
                    WITH RECURSIVE chain(id, parent_run_id) AS (
                        SELECT id, parent_run_id FROM subagent_runs WHERE id IN ({marks})
                        UNION SELECT r.id, r.parent_run_id FROM subagent_runs r JOIN chain ON r.id=chain.parent_run_id
                    )
                    SELECT r.id, r.parent_run_id, r.depth, r.harness, r.harness_name, r.model, r.status,
                           substr(r.task, 1, 160) AS task_preview
                    FROM chain JOIN subagent_runs r USING(id)
                    """,
                    batch,
                ).fetchall()
                for item in extra_rows:
                    ancestor_nodes[item['id']] = {
                        'id': item['id'],
                        'parent_run_id': item['parent_run_id'] or '',
                        'depth': item['depth'],
                        'harness': item['harness'],
                        'harness_name': item['harness_name'],
                        'model': item['model'],
                        'status': item['status'],
                        'task_preview': item['task_preview'],
                    }

        runs = []
        for row in rows:
            run = self._run_record(row, include_internal=include_internal, include_diff=include_diff)
            run['merge_record'] = latest_merges.get(str(row['id']))
            children = children_by_parent.get(row['id'], [])
            run['children'] = children
            ancestors = []
            cur_id = row['id']
            visited: set[str] = set()
            while cur_id and cur_id not in visited:
                visited.add(cur_id)
                node = ancestor_nodes.get(cur_id)
                if node is None:
                    break
                ancestors.append({k: v for k, v in node.items() if k != 'parent_run_id'})
                cur_id = node['parent_run_id']
            ancestors.sort(key=lambda item: item['depth'])
            run['ancestors'] = ancestors
            child_updated_at = max((float(c.get('updated_at') or 0.0) for c in children), default=0.0)
            run['version'] = self._format_subagent_run_version(
                row['updated_at'], row['status'], row['tool_count'], row['finished_at'],
                row['duration_ms'], row['thinking_len'], len(row['content'] or ''),
                row['input_tokens'], row['output_tokens'], row['cost_usd'],
                len(children), child_updated_at,
            )
            runs.append(run)
        return runs

    def get_subagent_run(
        self,
        run_id: str,
        *,
        include_internal: bool = False,
        include_diff: bool = True,
    ) -> dict | None:
        with closing(self._reader()) as conn:
            row = conn.execute(self._run_detail_sql + ' WHERE r.id=?', (run_id,)).fetchone()
            if not row:
                return None
            merge_row = conn.execute(
                'SELECT * FROM subagent_merge_records WHERE run_id=? '
                'ORDER BY created_at DESC, rowid DESC LIMIT 1',
                (run_id,),
            ).fetchone()
            children = self._run_summaries(conn, 'r.parent_run_id=?', (run_id,))
            ancestors = conn.execute("""
                WITH RECURSIVE chain(id, parent_run_id) AS (
                    SELECT id,parent_run_id FROM subagent_runs WHERE id=?
                    UNION SELECT r.id,r.parent_run_id FROM subagent_runs r JOIN chain ON r.id=chain.parent_run_id
                )
                SELECT r.id,r.depth,r.harness,r.harness_name,r.model,r.status,substr(r.task,1,160) AS task_preview
                FROM chain JOIN subagent_runs r USING(id) ORDER BY r.depth
            """, (run_id,)).fetchall()
        run = self._run_record(row, include_internal=include_internal, include_diff=include_diff)
        run['children'] = children
        run['ancestors'] = [dict(item) for item in ancestors]
        run['merge_record'] = _merge_record(merge_row) if merge_row else None
        child_updated_at = max((float(c.get('updated_at') or 0.0) for c in children), default=0.0)
        run['version'] = self._format_subagent_run_version(
            row['updated_at'], row['status'], row['tool_count'], row['finished_at'],
            row['duration_ms'], row['thinking_len'], len(row['content'] or ''),
            row['input_tokens'], row['output_tokens'], row['cost_usd'],
            len(children), child_updated_at,
        )
        return run

    # ---------- 并行隔离融合与新 AI 裁决记录（subagent_merge_records） ----------

    _merge_record = staticmethod(_merge_record)

    def create_subagent_merge_record(
        self,
        merge_id: str,
        run_id: str,
        *,
        thread_id: str = '',
        message_id: int | None = None,
        workspace_dir: str = '',
        isolation_mode: str = '',
        policy: str = 'auto_last_intent',
        status: str = 'pending',
        ours_refs: list | None = None,
        conflict_files: list | None = None,
        merged_files: list | None = None,
        arbiter_model: str = '',
        arbiter_decision: str = '',
        arbiter_rationale: str = '',
        high_risk_reasons: list | None = None,
        verify_passed: bool | None = None,
        verify_summary: str = '',
        pre_merge_snap_dir: str = '',
        theirs_snap_dir: str = '',
        base_snap_dir: str = '',
        error_text: str = '',
    ) -> dict:
        """新建一条子代理合并记录并返回解码后的字典。"""
        mid = str(merge_id or uuid.uuid4().hex[:16]).strip()
        rid = str(run_id or '').strip()
        if not rid:
            raise ValueError('run_id 不能为空')
        tid = str(thread_id or '').strip()
        now = time.time()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO subagent_merge_records (
                        id, run_id, thread_id, message_id, workspace_dir, isolation_mode,
                        policy, status, ours_refs_json, conflict_files_json, merged_files_json,
                        arbiter_model, arbiter_decision, arbiter_rationale, high_risk_reasons_json,
                        verify_passed, verify_summary, pre_merge_snap_dir, theirs_snap_dir,
                        base_snap_dir, error_text, created_at, updated_at, reverted_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
                    """,
                    (
                        mid, rid, tid,
                        None if message_id is None else int(message_id),
                        str(workspace_dir or ''), str(isolation_mode or ''),
                        str(policy or 'auto_last_intent'), str(status or 'pending'),
                        _merge_record_json_list(ours_refs),
                        _merge_record_json_list(conflict_files),
                        _merge_record_json_list(merged_files),
                        str(arbiter_model or ''), str(arbiter_decision or ''),
                        str(arbiter_rationale or ''),
                        _merge_record_json_list(high_risk_reasons),
                        None if verify_passed is None else (1 if verify_passed else 0),
                        str(verify_summary or ''), str(pre_merge_snap_dir or ''),
                        str(theirs_snap_dir or ''), str(base_snap_dir or ''),
                        str(error_text or ''), now, now,
                    ),
                )
                row = conn.execute(
                    'SELECT * FROM subagent_merge_records WHERE id=?', (mid,)
                ).fetchone()
                created = _merge_record(row)
            # 涉及 thread_id 时同步递增对应会话修订号，保证双槽蓝绿可见。
            self._after_write(thread_id=tid or None)
            return created

    def update_subagent_merge_record(self, merge_id: str, **fields) -> dict | None:
        """按白名单字段更新合并记录，自动序列化 JSON 字段并刷新 updated_at。"""
        mid = str(merge_id or '').strip()
        sets: list[str] = []
        vals: list[Any] = []
        for key, value in fields.items():
            if key not in _MERGE_RECORD_UPDATE_FIELDS:
                continue
            if key in _MERGE_RECORD_JSON_FIELDS:
                sets.append(f'{_MERGE_RECORD_JSON_FIELDS[key]}=?')
                vals.append(_merge_record_json_list(value))
            elif key == 'verify_passed':
                sets.append('verify_passed=?')
                vals.append(None if value is None else (1 if value else 0))
            elif key == 'message_id':
                sets.append('message_id=?')
                vals.append(None if value is None else int(value))
            elif key == 'reverted_at':
                sets.append('reverted_at=?')
                vals.append(None if value is None else float(value))
            else:
                if value is None:
                    continue
                sets.append(f'{key}=?')
                vals.append(str(value))
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                row = conn.execute(
                    'SELECT * FROM subagent_merge_records WHERE id=?', (mid,)
                ).fetchone()
                if row is None:
                    return None
                old_thread_id = str(row['thread_id'] or '').strip()
                if not sets:
                    return _merge_record(row)
                sets.append('updated_at=?')
                vals.append(time.time())
                vals.append(mid)
                conn.execute(
                    f"UPDATE subagent_merge_records SET {', '.join(sets)} WHERE id=?",
                    vals,
                )
                fresh = conn.execute(
                    'SELECT * FROM subagent_merge_records WHERE id=?', (mid,)
                ).fetchone()
                updated = _merge_record(fresh) if fresh else None
            if updated is not None:
                new_thread_id = str(updated.get('thread_id') or '').strip()
                # 只要更新成功就无条件刷新写入版本；thread_id 为空时传 None。
                self._after_write(thread_id=new_thread_id or None)
                if old_thread_id and old_thread_id != new_thread_id:
                    self._after_write(thread_id=old_thread_id)
            return updated

    def get_subagent_merge_record(self, merge_id: str) -> dict | None:
        """按主键查询单条合并记录。"""
        mid = str(merge_id or '').strip()
        with self._lock, self._connect() as conn:
            row = conn.execute(
                'SELECT * FROM subagent_merge_records WHERE id=?', (mid,)
            ).fetchone()
            return _merge_record(row) if row else None

    def get_latest_merge_for_run(self, run_id: str) -> dict | None:
        """获取指定子代理运行最新一条合并记录。"""
        rid = str(run_id or '').strip()
        with self._lock, self._connect() as conn:
            row = conn.execute(
                'SELECT * FROM subagent_merge_records WHERE run_id=? '
                'ORDER BY created_at DESC, rowid DESC LIMIT 1',
                (rid,),
            ).fetchone()
            return _merge_record(row) if row else None

    def list_subagent_merge_records_for_run(self, run_id: str) -> list[dict]:
        """按创建时间倒序列出指定运行的全部合并记录。"""
        rid = str(run_id or '').strip()
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                'SELECT * FROM subagent_merge_records WHERE run_id=? '
                'ORDER BY created_at DESC, rowid DESC',
                (rid,),
            ).fetchall()
            return [_merge_record(row) for row in rows]

    def list_subagent_merge_records_for_thread(
        self, thread_id: str, *, limit: int = 30
    ) -> list[dict]:
        """按创建时间倒序列出指定会话最近的合并记录。"""
        tid = str(thread_id or '').strip()
        try:
            cap = max(1, min(int(limit), 1000))
        except (TypeError, ValueError, OverflowError):
            cap = 30
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                'SELECT * FROM subagent_merge_records WHERE thread_id=? '
                'ORDER BY created_at DESC, rowid DESC LIMIT ?',
                (tid, cap),
            ).fetchall()
            return [_merge_record(row) for row in rows]

    def list_recent_merged_runs_for_workspace(
        self,
        workspace_dir: str,
        *,
        since_ts: float = 0.0,
        exclude_run_id: str = '',
        limit: int = 10,
    ) -> list[dict]:
        """查询工作区近期已合入记录，并关联 subagent_runs 补充任务指令与时间戳。

        仅返回 clean_merged / arbiter_merged / switched 状态，供新 AI 裁决时
        获知先合入方（Ours）的原始用户指令（task）、运行创建时间（run_created_at）、
        变更摘要（change_summary）与变更文件（changed_files）。
        """
        ws = str(workspace_dir or '').strip()
        if not ws:
            return []
        try:
            since = float(since_ts)
        except (TypeError, ValueError, OverflowError):
            since = 0.0
        try:
            cap = max(1, min(int(limit), 1000))
        except (TypeError, ValueError, OverflowError):
            cap = 10
        exclude = str(exclude_run_id or '').strip()
        statuses = ('clean_merged', 'arbiter_merged', 'switched')
        marks = ','.join('?' for _ in statuses)
        sql = (
            'SELECT m.*, r.task AS task, r.created_at AS run_created_at, '
            'r.change_summary AS change_summary, r.changed_files_json AS changed_files_json '
            'FROM subagent_merge_records m '
            'LEFT JOIN subagent_runs r ON r.id = m.run_id '
            f'WHERE m.workspace_dir=? AND m.status IN ({marks}) AND m.created_at >= ?'
        )
        params: list[Any] = [ws, *statuses, since]
        if exclude:
            sql += ' AND m.run_id != ?'
            params.append(exclude)
        sql += ' ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?'
        params.append(cap)
        with self._lock, self._connect() as conn:
            rows = conn.execute(sql, params).fetchall()
        out: list[dict] = []
        for row in rows:
            raw = dict(row)
            changed_raw = raw.pop('changed_files_json', '[]')
            item = _merge_record(raw)
            item['task'] = str(item.get('task') or '')
            item['run_created_at'] = item.get('run_created_at')
            item['change_summary'] = str(item.get('change_summary') or '')
            item['changed_files'] = _json_value(changed_raw, [])
            out.append(item)
        return out

    def _messages_with_runs(self, thread_id, rows):
        messages = [self._row_to_message(row) for row in rows]
        # 历史消息读取兼容：剥离旧版终态收口前置拼入正文顶部的 question_brief，
        # message_page(slim=True/False) 与 list_messages 共用此路径；trace_stream 原文保持不变。
        strip_briefs = None
        for msg in messages:
            content = msg.get('content')
            if not isinstance(content, str) or not content:
                continue
            metrics = msg.get('stage_metrics')
            trace_stream = metrics.get('trace_stream') if isinstance(metrics, dict) else None
            if not isinstance(trace_stream, list) or not trace_stream:
                continue
            if strip_briefs is None:
                from .cli_runners import strip_prepended_question_briefs
                strip_briefs = strip_prepended_question_briefs
            stripped = strip_briefs(content, trace_stream)
            if stripped != content:
                msg['content'] = stripped
        assistants = [msg for msg in messages if msg['role'] == 'assistant']
        if assistants:
            grouped = {}
            with closing(self._reader()) as conn:
                for run in self._run_summaries(conn, 'r.thread_id=? AND r.message_id BETWEEN ? AND ?',
                                               (thread_id, assistants[0]['id'], assistants[-1]['id'])):
                    grouped.setdefault(run['message_id'], []).append(run)
            for msg in assistants:
                msg['subagent_runs'] = grouped.get(msg['id'], [])
        return self._restore_flags(thread_id, messages)

    def message_exists(self, thread_id, message_id):
        with closing(self._reader()) as conn:
            return conn.execute('SELECT 1 FROM messages WHERE thread_id=? AND id=?',
                                (thread_id, message_id)).fetchone() is not None

    def list_messages(self, thread_id: str, *, slim=False) -> list[dict[str, Any]]:
        with closing(self._reader()) as conn:
            rows = conn.execute(
                f"SELECT {SLIM_COLUMNS if slim else '*'} FROM messages WHERE thread_id = ? ORDER BY id ASC",
                (thread_id,),
            ).fetchall()
        return self._messages_with_runs(thread_id, rows)

    def has_multiple_completed_replies(self, thread_id: str) -> bool:
        with closing(self._reader()) as conn:
            return conn.execute("""SELECT 1 FROM messages WHERE thread_id=? AND role='assistant'
                AND status='done' LIMIT 1 OFFSET 1""", (thread_id,)).fetchone() is not None

    def list_title_messages(self, thread_id: str) -> list[dict]:
        # 只取首轮与最新一轮的可见内容，不加载思考、工具记录和子代理历史。
        with closing(self._reader()) as conn:
            rows = conn.execute("""WITH bounds AS (
                SELECT (SELECT id FROM messages WHERE thread_id=:tid AND role='user'
                        ORDER BY id LIMIT 1 OFFSET 1) AS second_user,
                       (SELECT max(id) FROM messages WHERE thread_id=:tid AND role='user') AS last_user)
                SELECT role, content, attachments_json FROM messages, bounds WHERE thread_id=:tid
                AND role IN ('user','assistant')
                AND (second_user IS NULL OR id < second_user OR id >= last_user) ORDER BY id""",
                {'tid': thread_id}).fetchall()
        return [dict(role=r['role'], content=r['content'], attachments=json.loads(r['attachments_json'] or '[]'))
                for r in rows]

    def instruction_receipt(self, thread_id, mid, key):
        with closing(self._reader()) as conn:
            row = conn.execute('SELECT instructions_json FROM messages WHERE id=? AND thread_id=?', (mid,thread_id)).fetchone()
        return next((i for i in json.loads(row[0]) if i['id']==key), None) if row else None

    def message_trace(self, thread_id: str, message_id: int) -> dict | None:
        with closing(self._reader()) as conn:
            row = conn.execute('SELECT id, thinking, tool_events_json, stage_metrics_json '
                               'FROM messages WHERE thread_id=? AND id=?', (thread_id, message_id)).fetchone()
        if row is None:
            return None
        return dict(id=row['id'], thinking=row['thinking'] or '', tool_events=json.loads(row['tool_events_json'] or '[]'),
                    stage_metrics=json.loads(row['stage_metrics_json'] or '{}'),
                    subagent_runs=self.list_subagent_runs_for_message(thread_id, message_id))

    def message_page(self, thread_id: str, before: int | None = None, *, slim=False) -> dict:
        cutoff = " AND id < ?" if before is not None else ""
        args = (thread_id, before) if cutoff else (thread_id,)
        with closing(self._reader()) as conn:
            rows = conn.execute(f"SELECT {SLIM_COLUMNS if slim else '*'} FROM messages WHERE thread_id = ?" + cutoff +
                                " ORDER BY id DESC LIMIT 17", args).fetchall()
        messages = self._messages_with_runs(thread_id, reversed(rows[:16]))
        return dict(messages=messages, before=messages[0]['id'] if len(rows) > 16 else None)

    def add_message(
        self,
        thread_id: str,
        role: str,
        content: str = "",
        engine: str = "",
        model: str = "",
        effort: str = "",
        exit_id: str = "",
        exit_ip: str = "",
        handoff_from: str = "",
        status: str = "done",
        attachments: list | None = None,
    ) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                cur = conn.execute(
                    """
                    INSERT INTO messages (
                        thread_id, role, engine, model, effort, exit_id, exit_ip,
                        handoff_from, content, thinking, tool_events_json, status,
                        error_text, duration_ms, created_at, attachments_json
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', '[]', ?, '', 0, ?, ?)
                    """,
                    (
                        thread_id,
                        role,
                        engine,
                        model,
                        effort,
                        exit_id,
                        exit_ip,
                        handoff_from,
                        content,
                        status,
                        now,
                        json.dumps(attachments or [], ensure_ascii=False),
                    ),
                )
                msg_id = cur.lastrowid
                conn.execute("UPDATE threads SET updated_at = ? WHERE id = ?", (now, thread_id))
                row = conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone()
                created = self._row_to_message(row)
            self._remember_msg_thread(msg_id, thread_id)
            if role == 'user':
                self.clear_manual_confirm(thread_id)
            self._after_write(thread_id=thread_id, affects_list=True,
                              affects_usage=(role == 'assistant' and status != 'streaming'),
                              usage_mutation=('msg_add', int(msg_id)))
            return created

    def create_turn_messages_atomic(
        self,
        *,
        thread_id: str,
        user_text: str = '',
        attachments: list | None = None,
        reuse_user: dict | None = None,
        engine: str = '',
        model: str = '',
        effort: str = '',
        exit_id: str = '',
        handoff_from: str = '',
        started_at: float | None = None,
    ) -> tuple[dict, dict, dict]:
        """在单个写事务内创建一轮 user/assistant 消息并置会话为 running。

        返回 (user_msg, assistant_msg, fresh_thread)。reuse_user 非空时复用该消息，
        不重复插入 user。工作区快照由调用方在事务外单独执行。
        """
        now = time.time()
        started = now if started_at is None else float(started_at)
        user_id: int | None = None
        assistant_id: int | None = None
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute('BEGIN IMMEDIATE')

                def insert_message(role: str, status: str, content: str,
                                   message_attachments: list | None,
                                   message_handoff_from: str) -> dict:
                    cur = conn.execute(
                        """
                        INSERT INTO messages (
                            thread_id, role, engine, model, effort, exit_id, exit_ip,
                            handoff_from, content, thinking, tool_events_json, status,
                            error_text, duration_ms, created_at, attachments_json
                        ) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, '', '[]', ?, '', 0, ?, ?)
                        """,
                        (thread_id, role, engine, model, effort, exit_id,
                         message_handoff_from, content, status, now,
                         json.dumps(message_attachments or [], ensure_ascii=False)),
                    )
                    row = conn.execute('SELECT * FROM messages WHERE id = ?', (cur.lastrowid,)).fetchone()
                    return self._row_to_message(row)

                if reuse_user is None:
                    user_msg = insert_message('user', 'done', user_text or '', attachments, '')
                    user_id = int(user_msg['id'])
                    # 与 add_message(role='user') 一致：同事务清除手动待确认标记。
                    confirms = self.get_manual_confirms()
                    if thread_id in confirms:
                        confirms.pop(thread_id, None)
                        conn.execute(
                            'INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) '
                            'ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, '
                            'updated_at=excluded.updated_at',
                            ('inbox_manual_confirms', json.dumps(confirms, ensure_ascii=False), now),
                        )
                else:
                    user_msg = reuse_user
                    user_id = int(user_msg['id']) if user_msg.get('id') is not None else None
                assistant_msg = insert_message(
                    'assistant', 'streaming', '', None, handoff_from)
                assistant_id = int(assistant_msg['id'])
                conn.execute(
                    "UPDATE threads SET updated_at=?, last_status='running', "
                    "last_started_at=?, unread_done=0 WHERE id=?",
                    (now, started, thread_id),
                )
                row = conn.execute(self._thread_query + ' WHERE t.id = ?', (thread_id,)).fetchone()
                if row is None:
                    raise LookupError('对话不存在')
                fresh = self._row_to_thread(row)
            self._remember_msg_thread(user_id, thread_id)
            self._remember_msg_thread(assistant_id, thread_id)
            self._after_write(thread_id=thread_id, affects_list=True, affects_settings=True)
            return user_msg, assistant_msg, fresh

    def thread_reported_usage(self, thread_id: str) -> dict:
        with self._lock, self._connect() as conn:
            row = conn.execute(f"""SELECT count(*) AS turns, count(CASE WHEN reported THEN 1 END) AS reported_turns,
                    coalesce(sum(CASE WHEN reported THEN input_tokens + output_tokens END), 0) AS reported_tokens
                FROM (SELECT input_tokens, output_tokens,
                      json_extract(stage_metrics_json, '$.usage_source') = 'reported' AS reported
                      FROM messages WHERE thread_id=? AND inherited=0 AND role='assistant' AND status!='streaming' AND {_failed_usage_sql()})""", (thread_id,)).fetchone()
            return dict(row)

    def compact_turn_counts(self, thread_id: str, cutoff: int) -> tuple[int, int]:
        with self._lock, self._connect() as conn:
            row = conn.execute(f"""SELECT count(CASE WHEN id<=? THEN 1 END), count(CASE WHEN id>? THEN 1 END)
                FROM messages WHERE thread_id=? AND role='assistant' AND status!='streaming' AND {_failed_usage_sql()}""",
                               (cutoff, cutoff, thread_id)).fetchone()
            return row[0], row[1]

    def list_compact_events(self, thread_id):
        with self._lock, self._connect() as conn:
            return [dict(row) for row in conn.execute('SELECT * FROM compact_events WHERE thread_id=? ORDER BY id', (thread_id,))]

    def add_compact_event(self, thread_id, *, mode, after_msg_id=None, engine='', status='done', message='', summary='', reason='', duration_ms=0):
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                if after_msg_id is None:
                    after_msg_id = conn.execute('SELECT COALESCE(MAX(id),0) FROM messages WHERE thread_id=?', (thread_id,)).fetchone()[0]
                event_id = conn.execute('''INSERT INTO compact_events(thread_id,after_msg_id,mode,engine,status,message,summary,reason,duration_ms,created_at)
                    VALUES(?,?,?,?,?,?,?,?,?,?)''', (thread_id, after_msg_id, mode, engine or '', status, message, summary[:4000], reason, duration_ms, time.time())).lastrowid
                event = dict(conn.execute('SELECT * FROM compact_events WHERE id=?', (event_id,)).fetchone())
            self._after_write(thread_id=thread_id)
            return event

    def compact_checkpoint(self, thread_id: str) -> dict:
        with self._lock, self._connect() as conn:
            row = conn.execute('SELECT cutoff, summary FROM compact_context WHERE thread_id=?', (thread_id,)).fetchone()
            return dict(row) if row else {}

    def clear_compact_checkpoint(self, thread_id: str):
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute('DELETE FROM compact_context WHERE thread_id=?', (thread_id,))
            self._after_write(thread_id=thread_id)

    def save_compact_checkpoint(self, thread_id: str, cutoff: int, summary: str):
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute('INSERT OR REPLACE INTO compact_context VALUES (?,?,?)', (thread_id, cutoff, summary))
                conn.execute("UPDATE threads SET engine_sessions_json='{}' WHERE id=?", (thread_id,))
            self._after_write(thread_id=thread_id)

    def truncate_messages(self, thread_id: str, cutoff: int):
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                sessions = self._thread_from_conn(conn, thread_id)['engine_sessions']
                sessions = {key: val for key, val in sessions.items() if val.get('synced_msg_id', 0) < cutoff}
                conn.execute('DELETE FROM compact_context WHERE thread_id=? AND cutoff>=?', (thread_id, cutoff))
                conn.execute('DELETE FROM compact_events WHERE thread_id=? AND after_msg_id>=?', (thread_id, cutoff))
                conn.execute('DELETE FROM subagent_run_blobs WHERE run_id IN '
                             '(SELECT id FROM subagent_runs WHERE thread_id=? AND message_id>=?)', (thread_id, cutoff))
                conn.execute('DELETE FROM subagent_runs WHERE thread_id=? AND message_id>=?', (thread_id, cutoff))
                conn.execute('DELETE FROM messages WHERE thread_id=? AND id>=?', (thread_id, cutoff))
                conn.execute('UPDATE threads SET engine_sessions_json=? WHERE id=?', (json.dumps(sessions), thread_id))
            self._after_write(thread_id=thread_id, affects_list=True, affects_usage=True)

    def update_message(self, msg_id: int, **fields: Any) -> dict[str, Any] | None:
        return self._write_message(msg_id, fields, True)

    def update_message_progress(self, msg_id: int, *, thread_id: str | None = None, **fields: Any) -> None:
        self._write_message(msg_id, fields, False, thread_id=thread_id)

    def _write_message(self, msg_id, fields, read_back, *, thread_id: str | None = None):
        allowed = {
            "content",
            "thinking",
            "stage_metrics", "tool_events", "instructions",
            "status",
            "error_text",
            "duration_ms",
            "exit_ip",
            "model",
            "handoff_from",
            "input_tokens",
            "cached_tokens",
            "output_tokens",
            "reasoning_tokens",
            "cost_usd",
            "context_window",
        }
        sets: list[str] = []
        vals: list[Any] = []
        for k, v in fields.items():
            if k not in allowed or v is None:
                continue
            if k in ("tool_events", "stage_metrics", "instructions"):
                if k == 'tool_events':
                    sets.append('stored_plans = ?')
                    vals.append(json.dumps([tool for tool in v if plan_event(tool)], ensure_ascii=False))
                sets.append(f"{k}_json = ?")
                vals.append(json.dumps(v, ensure_ascii=False))
            else:
                sets.append(f"{k} = ?")
                vals.append(v)
        if not sets:
            return None
        vals.append(msg_id)
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                status_changed = False
                status_usage_changed = False
                if 'status' in fields:
                    previous = conn.execute('SELECT status FROM messages WHERE id=?', (msg_id,)).fetchone()
                    previous_status = previous['status'] if previous else None
                    status_changed = (
                        str(previous_status or '').strip().lower()
                        != str(fields.get('status') or '').strip().lower())
                    status_usage_changed = (
                        _is_failed_usage_status(previous_status)
                        != _is_failed_usage_status(fields.get('status')))
                conn.execute(f"UPDATE messages SET {', '.join(sets)} WHERE id = ?", vals)
                if not read_back:
                    result = None
                    tid = thread_id or self._msg_thread.get(int(msg_id))
                else:
                    row = conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone()
                    if row:
                        tid = row["thread_id"]
                        conn.execute("UPDATE threads SET updated_at = ? WHERE id = ?", (time.time(), tid))
                        result = self._row_to_message(row)
                    else:
                        tid = thread_id or self._msg_thread.get(int(msg_id))
                        result = None
            if tid:
                self._remember_msg_thread(msg_id, tid)
            if not read_back:
                usage_fields_changed = (
                    status_changed or status_usage_changed
                    or any(key in fields for key in (*_SUBAGENT_USAGE_FIELDS, 'stage_metrics', 'model')))
                self._after_write(thread_id=tid, all_threads=tid is None,
                                  affects_usage=usage_fields_changed,
                                  usage_mutation=('msg_update', int(msg_id)) if usage_fields_changed else None)
            elif result is not None:
                usage_fields = (*_SUBAGENT_USAGE_FIELDS, "stage_metrics", "stage_metrics_json", "status", "engine", "model", "inherited", "exit_id", "role", "created_at")
                # 流式正文、思考与工具事件刷新不属于新计费，避免持续击穿用量缓存；
                # 涉及 token/cost/阶段指标/状态变化时必须立即刷新用量统计。
                msg_affects_usage = (result.get("role") == "assistant" and (result.get("status") != "streaming" or any(k in fields for k in usage_fields)))
                self._after_write(thread_id=tid, affects_list=True, affects_usage=msg_affects_usage,
                                  usage_mutation=('msg_update', int(msg_id)) if msg_affects_usage else None)
            else:
                self._after_write(thread_id=tid, usage_mutation=('msg_update', int(msg_id)))
            return result

    def _pending_usage_mutations(self, last_seq):
        """返回 (当前序号, 未消费变更提示)；日志被截断无法判定时返回 None 触发全量重建。"""
        with self._revision_lock:
            current = self._usage_mutation_seq
            if last_seq >= current:
                return current, []
            if not self._usage_mutations:
                return None
            first_seq = self._usage_mutations[0][0]
            if first_seq > last_seq + 1:
                return None
            return current, [item for item in self._usage_mutations if item[0] > last_seq]

    @staticmethod
    def _split_usage_hints(hints):
        """把变更提示归类为受控行级刷新；出现删除或不可判写入返回 None。"""
        msg_ids: set[int] = set()
        run_ids: set[str] = set()
        for _seq, hint in hints:
            if not isinstance(hint, tuple) or len(hint) < 2:
                return None
            kind, key = hint[0], hint[1]
            if kind in ('msg_add', 'msg_update', 'msg_delete'):
                msg_ids.add(int(key))
            elif kind in ('run_add', 'run_update', 'run_delete'):
                run_ids.add(str(key))
            else:
                return None
        return msg_ids, run_ids

    @staticmethod
    def _read_usage_cursor_meta(conn):
        """读取增量发现所需的水位元数据：表行数、最大主键与最大更新时间。"""
        m_row = conn.execute(
            "SELECT COUNT(*), COALESCE(MAX(id), 0) FROM messages"
        ).fetchone()
        r_row = conn.execute(
            "SELECT COUNT(*), COALESCE(MAX(rowid), 0), COALESCE(MAX(updated_at), 0) "
            "FROM subagent_runs"
        ).fetchone()
        return (
            int(m_row[0] or 0),
            int(m_row[1] or 0),
            int(r_row[0] or 0),
            int(r_row[1] or 0),
            float(r_row[2] or 0.0),
        )

    def _discover_external_usage_delta_ids(self, conn, state):
        """跨进程增量发现：核对行数防止删除遗漏，再按主键与时间水位筛候选变更键。"""
        cursor = self._read_usage_cursor_meta(conn)
        prev_msg_count = state.get('msg_table_count')
        prev_run_count = state.get('run_table_count')
        if prev_msg_count is None or prev_run_count is None:
            return None
        msg_count, _max_msg_id, run_count, _max_run_rowid, _max_run_updated_at = cursor
        if msg_count < int(prev_msg_count) or run_count < int(prev_run_count):
            # 行数下降说明发生物理删除，直接回退全量重扫。
            return None
        max_msg_id = int(state.get('max_msg_id') or 0)
        last_sync_ts = int(state.get('last_sync_ts') or 0)
        thread_ts = max(0, last_sync_ts - 120)
        tail_id = max(0, max_msg_id - 32)
        cand_msg_ids: set[int] = set()
        for row in conn.execute(
            "SELECT id FROM messages WHERE role='assistant' AND id > ? "
            "UNION "
            "SELECT m.id FROM messages m WHERE m.role='assistant' AND ("
            "m.thread_id IN (SELECT thread_id FROM active_run_leases) "
            "OR m.thread_id IN (SELECT id FROM threads WHERE updated_at >= ?) "
            "OR m.id > ?)",
            (max_msg_id, thread_ts, tail_id),
        ):
            cand_msg_ids.add(int(row[0]))
        max_run_rowid = int(state.get('max_run_rowid') or 0)
        max_run_updated_at = float(state.get('max_run_updated_at') or 0.0)
        run_ts = max(0.0, max_run_updated_at - 5.0)
        cand_run_ids: set[str] = set()
        for row in conn.execute(
            "SELECT id FROM subagent_runs WHERE rowid > ? OR updated_at >= ?",
            (max_run_rowid, run_ts),
        ):
            cand_run_ids.add(str(row[0]))
        if len(cand_msg_ids) + len(cand_run_ids) > 800:
            # 候选集合过大时直接全量重扫更稳妥，避免长事务占用。
            return None
        return cand_msg_ids, cand_run_ids, cursor

    def _refresh_usage_rows_state_locked(self, conn, rev):
        """在持有 _usage_cache_lock 时维护全历史归一化计费行缓存，优先增量刷新并自校验。"""
        multipliers = _usage_multipliers(conn)
        state = self._usage_rows_state
        with self._revision_lock:
            current_seq = self._usage_mutation_seq
        full = (state is None or state['multipliers'] != multipliers
                or state.get('msg_table_count') is None
                or state.get('run_table_count') is None)
        if not full and state is not None:
            external_changed = rev != state['rev']
            pending = self._pending_usage_mutations(state['mutation_seq'])
            if pending is None:
                full = True
            else:
                current_seq, hints = pending
                if not hints and not external_changed:
                    state['rev'] = rev
                    state['mutation_seq'] = current_seq
                    state['multipliers'] = dict(multipliers)
                    return
                msg_ids: set[int] = set()
                run_ids: set[str] = set()
                if hints:
                    parsed = self._split_usage_hints(hints)
                    if parsed is None:
                        full = True
                    else:
                        msg_ids, run_ids = parsed
                cursor_meta = None
                if not full and external_changed:
                    # 跨进程写入优先按水位增量发现；候选为空或不可判定时回退全量。
                    discovered = self._discover_external_usage_delta_ids(conn, state)
                    if discovered is None:
                        full = True
                    else:
                        delta_msgs, delta_runs, cursor_meta = discovered
                        msg_ids |= delta_msgs
                        run_ids |= delta_runs
                        if not msg_ids and not run_ids:
                            full = True
                if not full:
                    msg_records = state['msg_records']
                    run_records = state['run_records']
                    msg_raw = state.get('msg_raw')
                    run_raw = state.get('run_raw')
                    if not isinstance(msg_raw, dict) or not isinstance(run_raw, dict):
                        full = True
                    else:
                        all_time = state['all_time']
                        fetched = _usage_rows_by_keys(
                            conn, sorted(msg_ids), sorted(run_ids))

                        def drop_record(records, key):
                            old_rec = records.pop(key, None)
                            if old_rec is not None:
                                self._adjust_all_time(all_time, old_rec, -1)

                        def upsert_record(records, key, new_rec):
                            old_rec = records.get(key)
                            if old_rec is not None:
                                self._adjust_all_time(all_time, old_rec, -1)
                            records[key] = new_rec
                            self._adjust_all_time(all_time, new_rec, 1)

                        seen_msg: set[int] = set()
                        seen_run: set[str] = set()
                        for row in fetched:
                            raw_values = _usage_raw_tuple(row)
                            if row['is_subagent']:
                                rid = str(row['run_id'])
                                seen_run.add(rid)
                                rec = _usage_record(row, multipliers)
                                if rec is None:
                                    drop_record(run_records, rid)
                                else:
                                    upsert_record(run_records, rid, rec)
                                run_raw[rid] = raw_values
                            else:
                                mid = int(row['msg_id'])
                                seen_msg.add(mid)
                                rec = _usage_record(row, multipliers)
                                if rec is None:
                                    drop_record(msg_records, mid)
                                else:
                                    upsert_record(msg_records, mid, rec)
                                msg_raw[mid] = raw_values
                        for mid in msg_ids:
                            if mid not in seen_msg:
                                drop_record(msg_records, mid)
                                msg_raw.pop(mid, None)
                        for rid in run_ids:
                            if rid not in seen_run:
                                drop_record(run_records, rid)
                                run_raw.pop(rid, None)
                        if _usage_raw_matches_checksum(
                                msg_raw, run_raw, _usage_source_checksum(conn)):
                            if cursor_meta is None:
                                cursor_meta = self._read_usage_cursor_meta(conn)
                            state['rev'] = rev
                            state['mutation_seq'] = current_seq
                            state['multipliers'] = dict(multipliers)
                            state['max_msg_id'] = cursor_meta[1]
                            state['msg_table_count'] = cursor_meta[0]
                            state['last_sync_ts'] = int(time.time())
                            state['max_run_rowid'] = cursor_meta[3]
                            state['max_run_updated_at'] = cursor_meta[4]
                            state['run_table_count'] = cursor_meta[2]
                            return
                        # 增量结果与同口径 SQL 聚合不一致时，自动回退全量重扫。
                        full = True
        if not full and state is not None:
            state['rev'] = rev
            state['mutation_seq'] = current_seq
            state['multipliers'] = dict(multipliers)
            return
        msg_records: dict[int, dict[str, Any]] = {}
        run_records: dict[str, dict[str, Any]] = {}
        all_time: dict[str, dict[str, Any]] = {}
        msg_raw: dict[int, tuple] = {}
        run_raw: dict[str, tuple] = {}
        for row in _usage_rows_all(conn):
            raw_values = _usage_raw_tuple(row)
            rec = _usage_record(row, multipliers)
            if row['is_subagent']:
                rid = str(row['run_id'])
                run_raw[rid] = raw_values
                if rec is None:
                    continue
                run_records[rid] = rec
                self._adjust_all_time(all_time, rec, 1)
            else:
                mid = int(row['msg_id'])
                msg_raw[mid] = raw_values
                if rec is None:
                    continue
                msg_records[mid] = rec
                self._adjust_all_time(all_time, rec, 1)
        cursor_meta = self._read_usage_cursor_meta(conn)
        self._usage_rows_state = {
            'rev': rev,
            'mutation_seq': current_seq,
            'multipliers': dict(multipliers),
            'msg_records': msg_records,
            'run_records': run_records,
            'all_time': all_time,
            'msg_raw': msg_raw,
            'run_raw': run_raw,
            'max_msg_id': cursor_meta[1],
            'msg_table_count': cursor_meta[0],
            'last_sync_ts': int(time.time()),
            'max_run_rowid': cursor_meta[3],
            'max_run_updated_at': cursor_meta[4],
            'run_table_count': cursor_meta[2],
        }

    @staticmethod
    def _adjust_all_time(all_time: dict[str, dict[str, Any]], rec, sign: int) -> None:
        eng = rec['engine']
        slot = all_time.get(eng)
        if slot is None:
            if sign < 0:
                return
            slot = {'turns': 0, 'tokens': 0, 'cost_usd': 0.0}
            all_time[eng] = slot
        counts = rec['counts']
        slot['turns'] += sign
        slot['tokens'] += sign * (counts[0] + counts[2])
        slot['cost_usd'] += sign * rec['cost']
        if slot['turns'] <= 0:
            all_time.pop(eng, None)

    def _get_usage_snapshot_data(self, covered_since: float, rev: tuple[int, int]):
        """从增量行缓存生成近期轻量条目与全时段分引擎累计，结果与冷启动全量计算一致。"""
        covered_since = float(covered_since)
        with self._usage_cache_lock:
            state = self._usage_rows_state
            with self._revision_lock:
                current_seq = self._usage_mutation_seq
            if (state is None or state['rev'] != rev
                    or state['mutation_seq'] != current_seq):
                with closing(self._reader()) as conn:
                    conn.execute('BEGIN')
                    self._refresh_usage_rows_state_locked(conn, rev)
            state = self._usage_rows_state
            entries: list[tuple] = []
            for records in (state['msg_records'], state['run_records']):
                for rec in records.values():
                    if rec['cts'] >= covered_since:
                        entries.append(rec['entry'])
            all_time_by_engine = {
                eng: {
                    'turns': slot['turns'],
                    'tokens': slot['tokens'],
                    'cost_usd': round(slot['cost_usd'], 6),
                }
                for eng, slot in state['all_time'].items()
            }
            return entries, all_time_by_engine

    _ACCOUNT_ID_SQL = """COALESCE(NULLIF(TRIM(CAST(
                    CASE WHEN json_valid(stage_metrics_json)
                         THEN json_extract(stage_metrics_json, '$.account_id') END
                    AS TEXT)), ''), '__untracked__')"""
    _ACCOUNT_LABEL_SQL = """CASE WHEN json_valid(stage_metrics_json)
                    THEN NULLIF(TRIM(json_extract(stage_metrics_json, '$.account_label')), '') END"""
    _ACCOUNT_NAME_SQL = """CASE WHEN json_valid(stage_metrics_json)
                    THEN NULLIF(TRIM(json_extract(stage_metrics_json, '$.account_name')), '') END"""
    _ACCOUNT_BILLING_NAME_SQL = """CASE WHEN json_valid(stage_metrics_json)
                    THEN NULLIF(TRIM(json_extract(stage_metrics_json, '$.billing_provider_name')), '') END"""
    _ACCOUNT_SEGMENTS_SQL = """CASE WHEN json_valid(stage_metrics_json)
                    THEN json_extract(stage_metrics_json, '$.account_usage_segments') END"""
    _ACCOUNT_MESSAGE_COLUMNS = f"""id, {_ACCOUNT_ID_SQL} AS account_id,
                {_ACCOUNT_LABEL_SQL} AS account_label,
                {_ACCOUNT_NAME_SQL} AS account_name,
                {_ACCOUNT_BILLING_NAME_SQL} AS billing_provider_name,
                {_ACCOUNT_SEGMENTS_SQL} AS account_usage_segments_json,
                created_at"""
    _ACCOUNT_RUN_COLUMNS = f"""id, {_ACCOUNT_ID_SQL} AS account_id,
                {_ACCOUNT_LABEL_SQL} AS account_label,
                {_ACCOUNT_NAME_SQL} AS account_name,
                {_ACCOUNT_BILLING_NAME_SQL} AS billing_provider_name,
                {_ACCOUNT_SEGMENTS_SQL} AS account_usage_segments_json,
                created_at"""

    @staticmethod
    def _account_identity(row):
        account_id = str(row['account_id'] or '') or '__untracked__'
        historical_name = ''
        for field in ('account_label', 'account_name', 'billing_provider_name'):
            candidate = str(row[field] or '').strip()
            if (candidate and candidate != '__untracked__'
                    and candidate.lower() != 'default'
                    and candidate != account_id
                    and not re.fullmatch(r'[0-9a-fA-F]{32}', candidate)):
                historical_name = candidate
                break
        return account_id, historical_name

    @classmethod
    def _account_record(cls, rec, meta_row):
        """由主统计归一化记录与账号元数据构造账号聚合行，保证口径完全一致。"""
        account_id, historical_name = cls._account_identity(meta_row)
        counts = rec['counts']
        return {
            'account_id': account_id,
            'historical_account_name': historical_name,
            'engine': rec['engine'],
            'model': rec['model'],
            'input_tokens': int(counts[0] or 0),
            'cached_tokens': int(counts[1] or 0),
            'output_tokens': int(counts[2] or 0),
            'reasoning_tokens': int(counts[3] or 0),
            'cost_usd': float(rec['cost'] or 0.0),
            'created_at': rec['created_at'],
        }

    @staticmethod
    def _segment_int(value) -> int:
        """容错读取历史分段中的非负整数用量字段。"""
        if value is None or isinstance(value, bool):
            return 0
        try:
            num = float(value)
        except (TypeError, ValueError, OverflowError):
            return 0
        if not math.isfinite(num) or num <= 0:
            return 0
        return int(num)

    @staticmethod
    def _segment_cost(value) -> float:
        """容错读取历史分段中的非负费用字段。"""
        if value is None or isinstance(value, bool):
            return 0.0
        try:
            num = float(value)
        except (TypeError, ValueError, OverflowError):
            return 0.0
        if not math.isfinite(num) or num <= 0:
            return 0.0
        return num

    @staticmethod
    def _segment_timestamp(value) -> float | None:
        """容错读取分段起止时间，仅接受有限正数（含数字字符串）。"""
        if value is None or value == '' or isinstance(value, bool):
            return None
        try:
            num = float(value)
        except (TypeError, ValueError, OverflowError):
            return None
        if not math.isfinite(num) or num <= 0:
            return None
        return num

    @classmethod
    def _valid_historical_name(cls, candidate, account_id: str) -> str:
        """过滤空值、占位名、与账号 ID 相同及 32 位十六进制 UUID 的历史名。"""
        name = str(candidate or '').strip()
        if (name and name != '__untracked__'
                and name.lower() != 'default'
                and name != account_id
                and not re.fullmatch(r'[0-9a-fA-F]{32}', name)):
            return name
        return ''

    @staticmethod
    def _parse_account_usage_segments(raw) -> list:
        """容错解析 stage_metrics_json.account_usage_segments 列。"""
        if raw is None or raw == '':
            return []
        if isinstance(raw, (bytes, bytearray)):
            try:
                raw = raw.decode('utf-8', errors='replace')
            except Exception:
                return []
        if isinstance(raw, str):
            text = raw.strip()
            if not text:
                return []
            try:
                parsed = json.loads(text)
            except (ValueError, TypeError):
                return []
        elif isinstance(raw, (list, tuple)):
            parsed = raw
        else:
            return []
        if not isinstance(parsed, list):
            return []
        return parsed

    @classmethod
    def _account_records(cls, rec, meta_row) -> list[dict[str, Any]]:
        """把单条统计记录按中途切号分段拆成多条账号归属记录，旧数据保持原单条口径。"""
        base = cls._account_record(rec, meta_row)
        raw_segments = None
        if meta_row is not None:
            try:
                raw_segments = meta_row['account_usage_segments_json']
            except (KeyError, IndexError, TypeError):
                raw_segments = None
        segments = cls._parse_account_usage_segments(raw_segments)
        if not segments:
            return [base]

        counts = rec['counts']
        total_counts = [int(counts[0] or 0), int(counts[1] or 0),
                        int(counts[2] or 0), int(counts[3] or 0)]
        total_cost = float(rec['cost'] or 0.0)
        used_counts = [0, 0, 0, 0]
        used_cost = 0.0
        records: list[dict[str, Any]] = []
        for seg in segments:
            if not isinstance(seg, dict):
                continue
            seg_account = str(seg.get('account_id') or '').strip()
            seg_counts = [
                cls._segment_int(seg.get('input_tokens')),
                cls._segment_int(seg.get('cached_tokens')),
                cls._segment_int(seg.get('output_tokens')),
                cls._segment_int(seg.get('reasoning_tokens')),
            ]
            seg_cost = cls._segment_cost(seg.get('cost_usd'))
            if not any(seg_counts) and seg_cost <= 0:
                continue
            # account_id 为空的历史段无法归属到具体账号：不生成记录，也不从当前增量扣减，
            # 避免该部分消耗凭空丢失，确保各账号之和仍与全站总计一致。
            if not seg_account:
                continue
            for idx in range(4):
                used_counts[idx] += seg_counts[idx]
            used_cost += seg_cost
            seg_created = None
            for ts_key in ('ended_at', 'started_at'):
                ts = cls._segment_timestamp(seg.get(ts_key))
                if ts is not None:
                    seg_created = ts
                    break
            if seg_created is None:
                seg_created = rec['created_at']
            seg_model = seg.get('model') or rec['model']
            records.append({
                'account_id': seg_account,
                'historical_account_name': cls._valid_historical_name(
                    seg.get('account_label'), seg_account),
                'engine': rec['engine'],
                'model': str(seg_model or ''),
                'input_tokens': seg_counts[0],
                'cached_tokens': seg_counts[1],
                'output_tokens': seg_counts[2],
                'reasoning_tokens': seg_counts[3],
                'cost_usd': seg_cost,
                'created_at': seg_created,
            })
        if not records:
            return [base]

        # 当前账号增量 = 总值 - 全部已归属历史段之和，逐项截断到 >= 0。
        rem_counts = [max(0, total_counts[idx] - used_counts[idx]) for idx in range(4)]
        rem_cost = total_cost - used_cost
        if not math.isfinite(rem_cost) or rem_cost <= 1e-9:
            rem_cost = 0.0
        if any(rem_counts) or rem_cost > 0:
            remainder = dict(base)
            remainder['input_tokens'] = rem_counts[0]
            remainder['cached_tokens'] = rem_counts[1]
            remainder['output_tokens'] = rem_counts[2]
            remainder['reasoning_tokens'] = rem_counts[3]
            remainder['cost_usd'] = rem_cost
            records.append(remainder)
        return records

    def _load_account_meta(self, conn, msg_ids=None, run_ids=None):
        """读取账号归属元数据；全量模式扫描全部符合条件的行，增量模式按主键补查。"""
        msg_meta: dict[int, Any] = {}
        run_meta: dict[str, Any] = {}
        if msg_ids is None:
            for row in conn.execute(
                f"SELECT {self._ACCOUNT_MESSAGE_COLUMNS} FROM messages "
                f"WHERE {_USAGE_MESSAGE_WHERE} ORDER BY id"
            ):
                msg_meta[int(row['id'])] = row
        else:
            for batch in _id_batches(sorted(msg_ids)):
                marks = ','.join('?' * len(batch))
                for row in conn.execute(
                    f"SELECT {self._ACCOUNT_MESSAGE_COLUMNS} FROM messages "
                    f"WHERE {_USAGE_MESSAGE_WHERE} AND id IN ({marks}) ORDER BY id", batch
                ):
                    msg_meta[int(row['id'])] = row
        if run_ids is None:
            for row in conn.execute(
                f"SELECT {self._ACCOUNT_RUN_COLUMNS} FROM subagent_runs "
                f"WHERE {_USAGE_RUN_WHERE} ORDER BY rowid"
            ):
                run_meta[str(row['id'])] = row
        else:
            for batch in _id_batches(sorted(run_ids)):
                marks = ','.join('?' * len(batch))
                for row in conn.execute(
                    f"SELECT {self._ACCOUNT_RUN_COLUMNS} FROM subagent_runs "
                    f"WHERE {_USAGE_RUN_WHERE} AND id IN ({marks}) ORDER BY rowid", batch
                ):
                    run_meta[str(row['id'])] = row
        return msg_meta, run_meta

    def _read_account_usage_signature(self) -> tuple:
        with closing(self._reader()) as conn:
            m_row = conn.execute('SELECT COUNT(*), COALESCE(MAX(id), 0) FROM messages').fetchone()
            r_row = conn.execute('SELECT COUNT(*), COALESCE(MAX(rowid), 0) FROM subagent_runs').fetchone()
        return (int(m_row[0]), int(m_row[1]), int(r_row[0]), int(r_row[1]))

    def _refresh_account_usage_state_locked(self, conn, rev, current_seq, signature):
        """维护按账号聚合的逐行缓存，优先跨进程增量刷新并做同口径自校验。"""
        multipliers = _usage_multipliers(conn)
        state = self._account_usage_state
        full = (state is None or state.get('multipliers') != multipliers
                or state.get('msg_table_count') is None
                or state.get('run_table_count') is None)
        if not full and state is not None:
            external_changed = state['signature'] != signature or rev != state['rev']
            pending = self._pending_usage_mutations(state['mutation_seq'])
            if pending is None:
                full = True
            else:
                seq_now, hints = pending
                current_seq = seq_now
                if not hints and not external_changed:
                    state['rev'] = rev
                    state['mutation_seq'] = current_seq
                    state['signature'] = signature
                    state['multipliers'] = dict(multipliers)
                    return
                msg_ids: set[int] = set()
                run_ids: set[str] = set()
                if hints:
                    parsed = self._split_usage_hints(hints)
                    if parsed is None:
                        full = True
                    else:
                        msg_ids, run_ids = parsed
                cursor_meta = None
                if not full and external_changed:
                    # 跨进程写入优先按水位增量发现；候选为空或不可判定时回退全量。
                    discovered = self._discover_external_usage_delta_ids(conn, state)
                    if discovered is None:
                        full = True
                    else:
                        delta_msgs, delta_runs, cursor_meta = discovered
                        msg_ids |= delta_msgs
                        run_ids |= delta_runs
                        if not msg_ids and not run_ids:
                            full = True
                if not full:
                    msg_records = state['msg_records']
                    run_records = state['run_records']
                    msg_raw = state.get('msg_raw')
                    run_raw = state.get('run_raw')
                    if not isinstance(msg_raw, dict) or not isinstance(run_raw, dict):
                        full = True
                    else:
                        seen_msg: set[int] = set()
                        seen_run: set[str] = set()
                        fetched = _usage_rows_by_keys(
                            conn, sorted(msg_ids), sorted(run_ids))
                        msg_meta, run_meta = self._load_account_meta(conn, msg_ids, run_ids)
                        for row in fetched:
                            raw_values = _usage_raw_tuple(row)
                            rec = _usage_record(row, multipliers)
                            if row['is_subagent']:
                                rid = str(row['run_id'])
                                seen_run.add(rid)
                                run_raw[rid] = raw_values
                                meta = run_meta.get(rid)
                                if rec is None or meta is None:
                                    run_records.pop(rid, None)
                                else:
                                    run_records[rid] = self._account_records(rec, meta)
                            else:
                                mid = int(row['msg_id'])
                                seen_msg.add(mid)
                                msg_raw[mid] = raw_values
                                meta = msg_meta.get(mid)
                                if rec is None or meta is None:
                                    msg_records.pop(mid, None)
                                else:
                                    msg_records[mid] = self._account_records(rec, meta)
                        for mid in msg_ids:
                            if mid not in seen_msg:
                                msg_records.pop(mid, None)
                                msg_raw.pop(mid, None)
                        for rid in run_ids:
                            if rid not in seen_run:
                                run_records.pop(rid, None)
                                run_raw.pop(rid, None)
                        if _usage_raw_matches_checksum(
                                msg_raw, run_raw, _usage_source_checksum(conn)):
                            if cursor_meta is None:
                                cursor_meta = self._read_usage_cursor_meta(conn)
                            changed = bool(msg_ids or run_ids)
                            state['rev'] = rev
                            state['mutation_seq'] = current_seq
                            state['signature'] = signature
                            state['multipliers'] = dict(multipliers)
                            state['max_msg_id'] = cursor_meta[1]
                            state['msg_table_count'] = cursor_meta[0]
                            state['last_sync_ts'] = int(time.time())
                            state['max_run_rowid'] = cursor_meta[3]
                            state['max_run_updated_at'] = cursor_meta[4]
                            state['run_table_count'] = cursor_meta[2]
                            if changed:
                                self._account_usage_result_cache.clear()
                            return
                        # 增量结果与同口径 SQL 聚合不一致时，自动回退全量重扫。
                        full = True
        if not full and state is not None:
            state['rev'] = rev
            state['mutation_seq'] = current_seq
            state['signature'] = signature
            state['multipliers'] = dict(multipliers)
            return
        msg_records: dict[int, dict[str, Any]] = {}
        run_records: dict[str, dict[str, Any]] = {}
        msg_meta, run_meta = self._load_account_meta(conn)
        # 复用主统计归一化行缓存，避免重复全表扫描与重复解析阶段指标。
        usage_state = self._usage_rows_state
        with self._revision_lock:
            usage_seq = self._usage_mutation_seq
        if (usage_state is None or usage_state['rev'] != rev
                or usage_state['mutation_seq'] != usage_seq
                or usage_state.get('multipliers') != multipliers
                or usage_state.get('msg_table_count') is None):
            self._refresh_usage_rows_state_locked(conn, rev)
            usage_state = self._usage_rows_state
        for mid, rec in usage_state['msg_records'].items():
            meta = msg_meta.get(mid)
            if meta is not None:
                msg_records[mid] = self._account_records(rec, meta)
        for rid, rec in usage_state['run_records'].items():
            meta = run_meta.get(rid)
            if meta is not None:
                run_records[rid] = self._account_records(rec, meta)
        cursor_meta = self._read_usage_cursor_meta(conn)
        self._account_usage_state = {
            'rev': rev,
            'mutation_seq': current_seq,
            'signature': signature,
            'multipliers': dict(multipliers),
            'msg_records': msg_records,
            'run_records': run_records,
            'msg_raw': dict(usage_state.get('msg_raw') or {}),
            'run_raw': dict(usage_state.get('run_raw') or {}),
            'max_msg_id': cursor_meta[1],
            'msg_table_count': cursor_meta[0],
            'last_sync_ts': int(time.time()),
            'max_run_rowid': cursor_meta[3],
            'max_run_updated_at': cursor_meta[4],
            'run_table_count': cursor_meta[2],
        }
        self._account_usage_result_cache.clear()

    def _ensure_account_usage_state_locked(self, rev, signature):
        """在持有 _usage_cache_lock 时确保账号逐行缓存与指定版本/签名同步。"""
        state = self._account_usage_state
        with self._revision_lock:
            current_seq = self._usage_mutation_seq
        need = (state is None or state['rev'] != rev
                or state['mutation_seq'] != current_seq
                or state['signature'] != signature)
        if need:
            with closing(self._reader()) as conn:
                conn.execute('BEGIN')
                self._refresh_account_usage_state_locked(conn, rev, current_seq, signature)
            state = self._account_usage_state
        return state

    @staticmethod
    def _clone_account_usage_rows(rows):
        return [dict(row, models=[dict(model) for model in row['models']]) for row in rows]

    def _aggregate_account_usage(self, state, cutoff):
        groups: dict[tuple[str, str, str], list] = {}
        for records in (state['msg_records'], state['run_records']):
            for rec_or_list in records.values():
                rec_items = rec_or_list if isinstance(rec_or_list, list) else (rec_or_list,)
                for rec in rec_items:
                    if not isinstance(rec, dict):
                        continue
                    created = rec['created_at']
                    if cutoff is not None:
                        try:
                            if not (float(created) >= cutoff):
                                continue
                        except (TypeError, ValueError):
                            continue
                    key = (rec['account_id'], rec['engine'], rec['model'])
                    slot = groups.get(key)
                    if slot is None:
                        try:
                            historical_ts = float(created)
                        except (TypeError, ValueError):
                            historical_ts = float('-inf')
                        groups[key] = [
                            rec['input_tokens'], rec['cached_tokens'], rec['output_tokens'],
                            rec['reasoning_tokens'], 1, rec['cost_usd'], created,
                            rec.get('historical_account_name', ''), historical_ts,
                        ]
                    else:
                        slot[0] += rec['input_tokens']
                        slot[1] += rec['cached_tokens']
                        slot[2] += rec['output_tokens']
                        slot[3] += rec['reasoning_tokens']
                        slot[4] += 1
                        slot[5] += rec['cost_usd']
                        if created is not None and (slot[6] is None or created > slot[6]):
                            slot[6] = created
                        # 较新的无标签记录不能清空该账号模型组已提取的历史名。
                        historical_name = rec.get('historical_account_name', '')
                        if historical_name:
                            try:
                                historical_ts = float(created)
                            except (TypeError, ValueError):
                                historical_ts = float('-inf')
                            if historical_ts >= slot[8]:
                                slot[7] = historical_name
                                slot[8] = historical_ts
        accounts: dict[tuple[str, str], dict[str, Any]] = {}
        for key in sorted(groups):
            account_id, engine, model = key
            in_t, ca_t, out_t, rea_t, calls, cost, last_ts, historical_name, historical_ts = groups[key]
            acc_key = (engine, account_id)
            slot = accounts.get(acc_key)
            if slot is None:
                slot = {
                    'engine': engine,
                    'account_id': account_id,
                    'account_name': account_id,
                    'historical_account_name': '',
                    'historical_account_name_ts': float('-inf'),
                    'input_tokens': 0,
                    'cached_tokens': 0,
                    'output_tokens': 0,
                    'reasoning_tokens': 0,
                    'calls': 0,
                    'cost_usd': 0.0,
                    'last_used_at': 0.0,
                    'models': {},
                }
                accounts[acc_key] = slot
            last_ts = float(last_ts or 0.0)
            slot['input_tokens'] += in_t
            slot['cached_tokens'] += ca_t
            slot['output_tokens'] += out_t
            slot['reasoning_tokens'] += rea_t
            slot['calls'] += calls
            slot['cost_usd'] += cost
            if last_ts > slot['last_used_at']:
                slot['last_used_at'] = last_ts
            # 跨模型汇总同样只采用最新非空历史名，空名不清空已有回退。
            if historical_name and historical_ts >= slot['historical_account_name_ts']:
                slot['historical_account_name_ts'] = historical_ts
                slot['historical_account_name'] = historical_name
            mslot = slot['models'].get(model)
            if mslot is None:
                mslot = {
                    'model': model,
                    'input_tokens': 0,
                    'cached_tokens': 0,
                    'output_tokens': 0,
                    'reasoning_tokens': 0,
                    'calls': 0,
                    'cost_usd': 0.0,
                    'last_used_at': 0.0,
                }
                slot['models'][model] = mslot
            mslot['input_tokens'] += in_t
            mslot['cached_tokens'] += ca_t
            mslot['output_tokens'] += out_t
            mslot['reasoning_tokens'] += rea_t
            mslot['calls'] += calls
            mslot['cost_usd'] += cost
            if last_ts > mslot['last_used_at']:
                mslot['last_used_at'] = last_ts
        result_rows: list[dict[str, Any]] = []
        for slot in accounts.values():
            models = []
            for mslot in slot['models'].values():
                models.append({
                    'model': mslot['model'],
                    'input_tokens': mslot['input_tokens'],
                    'cached_tokens': mslot['cached_tokens'],
                    'output_tokens': mslot['output_tokens'],
                    'reasoning_tokens': mslot['reasoning_tokens'],
                    'total_tokens': mslot['input_tokens'] + mslot['output_tokens'],
                    'calls': mslot['calls'],
                    'cost_usd': round(mslot['cost_usd'], 6),
                    'last_used_at': mslot['last_used_at'],
                })
            models.sort(key=lambda item: (-item['total_tokens'], item['model']))
            result_rows.append({
                'engine': slot['engine'],
                'account_id': slot['account_id'],
                'account_name': slot['account_name'],
                'historical_account_name': slot['historical_account_name'],
                'input_tokens': slot['input_tokens'],
                'cached_tokens': slot['cached_tokens'],
                'output_tokens': slot['output_tokens'],
                'reasoning_tokens': slot['reasoning_tokens'],
                'total_tokens': slot['input_tokens'] + slot['output_tokens'],
                'calls': slot['calls'],
                'cost_usd': round(slot['cost_usd'], 6),
                'last_used_at': slot['last_used_at'],
                'models': models,
            })
        result_rows.sort(key=lambda item: (
            item['account_id'] == '__untracked__',
            -item['total_tokens'],
            item['engine'],
            item['account_id'],
        ))
        return result_rows

    def query_usage_analytics(self, days: int = 7) -> dict[str, Any]:
        days = max(1, min(int(days), 90))
        rev = self.usage_revision()
        now = time.monotonic()
        day = datetime.datetime.now(_app_tz()).date()
        with self._revision_lock:
            cached = self._usage_cache.get((days, day))
            if cached and cached[0] == rev and cached[1] > now:
                # 缓存命中直接返回原引用，保障热路径零拷贝性能；
                # 调用方（如 http_routes）必须自行避免原地修改嵌套结构。
                return cached[2]
        result = self._read_usage(days, rev)
        app_tz = _app_tz()
        start_dt = (datetime.datetime(day.year, day.month, day.day, tzinfo=app_tz)
                    - datetime.timedelta(days=days - 1))
        # 先用 Unix 秒数值界定东八区日窗口 [start_ts, end_ts)，再做日期格式化，
        # 避免对窗口外全部历史记录执行 fromtimestamp/strftime。
        start_ts = start_dt.timestamp()
        end_ts = (start_dt + datetime.timedelta(days=days)).timestamp()
        # 同一次统计调用只读取一次账号签名并复用同一份锁内 state，避免重复开连接查询 SQLite。
        signature = self._read_account_usage_signature()
        with self._usage_cache_lock:
            state = self._ensure_account_usage_state_locked(rev, signature)
            account_cache_key = (days, day, rev)
            cached_accounts = self._account_usage_result_cache.get(account_cache_key)
            need_top_accounts = cached_accounts is None or cached_accounts[0] != signature
            records_by_date = {
                (start_dt + datetime.timedelta(days=i)).strftime('%Y-%m-%d'):
                {'msg_records': {}, 'run_records': {}}
                for i in range(days)
            }
            # 一次遍历同时完成顶层窗口账号聚合与按日分桶，窗口外记录按数值时间戳快速短路跳过。
            window_state = {'msg_records': {}, 'run_records': {}}
            for record_kind in ('msg_records', 'run_records'):
                for row_id, rec_or_list in state[record_kind].items():
                    rec_items = rec_or_list if isinstance(rec_or_list, list) else (rec_or_list,)
                    for rec in rec_items:
                        if not isinstance(rec, dict):
                            continue
                        raw_created = rec.get('created_at')
                        if isinstance(raw_created, (int, float)) and not isinstance(raw_created, bool):
                            cts = float(raw_created)
                        else:
                            try:
                                cts = float(raw_created)
                            except (TypeError, ValueError, OSError, OverflowError):
                                continue
                        # 顶层账号窗口只要求 created >= start_ts，保持与 query_account_model_usage 一致。
                        if need_top_accounts and cts >= start_ts:
                            bucket = window_state[record_kind].get(row_id)
                            if bucket is None:
                                window_state[record_kind][row_id] = rec
                            elif isinstance(bucket, list):
                                bucket.append(rec)
                            else:
                                window_state[record_kind][row_id] = [bucket, rec]
                        if not math.isfinite(cts) or cts < start_ts or cts >= end_ts:
                            continue
                        try:
                            date_key = _usage_day_key(cts, app_tz)
                        except (TypeError, ValueError, OSError, OverflowError):
                            continue
                        records = records_by_date.get(date_key)
                        if records is not None:
                            bucket = records[record_kind].get(row_id)
                            if bucket is None:
                                records[record_kind][row_id] = [rec]
                            elif isinstance(bucket, list):
                                bucket.append(rec)
                            else:
                                records[record_kind][row_id] = [bucket, rec]
            if need_top_accounts:
                aggregated = self._aggregate_account_usage(window_state, cutoff=None)
                self._account_usage_result_cache = {
                    key: val for key, val in self._account_usage_result_cache.items()
                    if key[1] == day
                }
                self._account_usage_result_cache[account_cache_key] = (signature, aggregated)
                result['by_account'] = self._clone_account_usage_rows(aggregated)
            else:
                result['by_account'] = self._clone_account_usage_rows(cached_accounts[1])
            for day_offset, daily in enumerate(result['daily']):
                date_key = (start_dt + datetime.timedelta(days=day_offset)).strftime('%Y-%m-%d')
                daily['by_account'] = self._aggregate_account_usage(
                    records_by_date[date_key], cutoff=None)
        with self._revision_lock:
            self._usage_cache = {key: val for key, val in self._usage_cache.items() if key[1] == day}
            self._usage_cache[days, day] = (rev, time.monotonic() + 3600.0, result)
        return result

    def query_account_model_usage(self, days: int = 0) -> list[dict[str, Any]]:
        """按账号 × 模型聚合 messages 与 subagent_runs 的 token 用量；days<=0 统计全部历史。"""
        try:
            days = int(days or 0)
        except (TypeError, ValueError):
            days = 0
        rev = self.usage_revision()
        day = datetime.datetime.now(_app_tz()).date()
        signature = self._read_account_usage_signature()
        with self._usage_cache_lock:
            state = self._ensure_account_usage_state_locked(rev, signature)
            cache_key = (days, day, rev)
            cached = self._account_usage_result_cache.get(cache_key)
            if cached is not None and cached[0] == signature:
                return self._clone_account_usage_rows(cached[1])
            cutoff = None
            if days > 0:
                # 与主统计一致，按应用时区自然日零点计算起始时间，而非滚动 24h 窗口。
                today_start = datetime.datetime.now(_app_tz()).replace(
                    hour=0, minute=0, second=0, microsecond=0)
                cutoff = (today_start - datetime.timedelta(days=days - 1)).timestamp()
            result = self._aggregate_account_usage(state, cutoff)
            self._account_usage_result_cache = {
                key: val for key, val in self._account_usage_result_cache.items() if key[1] == day
            }
            self._account_usage_result_cache[cache_key] = (signature, result)
            return self._clone_account_usage_rows(result)

    def query_account_window_usage(self, window_specs: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
        """复用内存账号逐行缓存，一次遍历批量聚合任意时间窗的账号用量。"""
        specs = [spec for spec in (window_specs or []) if isinstance(spec, dict)]
        if not specs:
            return {}
        accum: list[dict[str, Any]] = []
        # (engine, account_id) -> 命中的 spec 下标列表，避免遍历每条记录时逐个匹配 spec。
        specs_by_account: dict[tuple[str, str], list[int]] = {}
        for spec in specs:
            since = spec.get('since_ts')
            until = spec.get('until_ts')
            try:
                since_ts = float(since) if since is not None else None
            except (TypeError, ValueError, OverflowError):
                since_ts = None
            if since_ts is not None and not math.isfinite(since_ts):
                since_ts = None
            try:
                until_ts = float(until) if until is not None else None
            except (TypeError, ValueError, OverflowError):
                until_ts = None
            if until_ts is not None and not math.isfinite(until_ts):
                until_ts = None
            # 模型过滤：model_matcher 优先级最高（允许调用方按引擎分桶精确匹配模型组/族），
            # 其次 model / models 做大小写不敏感精确匹配；均未提供时保持全账号汇总。
            matcher = spec.get('model_matcher')
            if not callable(matcher):
                matcher = None
            model_names: set[str] | None = None
            if matcher is None:
                raw_models: list[Any] = []
                if spec.get('model') is not None:
                    raw_models.append(spec.get('model'))
                raw_multi = spec.get('models')
                if isinstance(raw_multi, str):
                    raw_models.append(raw_multi)
                elif isinstance(raw_multi, (list, tuple, set, frozenset)):
                    raw_models.extend(raw_multi)
                names = {
                    str(name).strip().lower()
                    for name in raw_models
                    if str(name or '').strip()
                }
                if names:
                    model_names = names
            idx = len(accum)
            accum.append({
                'since_ts': since_ts,
                'until_ts': until_ts,
                'model_matcher': matcher,
                'model_names': model_names,
                'input_tokens': 0,
                'cached_tokens': 0,
                'output_tokens': 0,
                'reasoning_tokens': 0,
                'calls': 0,
                'cost_usd': 0.0,
            })
            engine = str(spec.get('engine') or '')
            # 可选 engines 列表：WorkBuddy 国际站账号可能同时落在 workbuddy / workbuddy_intl
            # 两种记录引擎名下，绑定同一个累加槽即可把两侧记录合并到同一周期且不重复累加。
            raw_engines = spec.get('engines')
            engine_names: list[str] = []
            if isinstance(raw_engines, (list, tuple, set, frozenset)):
                for raw_engine in raw_engines:
                    eng_name = str(raw_engine or '').strip()
                    if eng_name and eng_name not in engine_names:
                        engine_names.append(eng_name)
            engines_supplied = bool(engine_names)
            account_ids: set[str] = set()
            raw_ids = spec.get('account_ids')
            if isinstance(raw_ids, str):
                raw_ids = [raw_ids]
            if isinstance(raw_ids, (list, tuple, set)):
                for raw_id in raw_ids:
                    aid = str(raw_id or '').strip()
                    if aid:
                        account_ids.add(aid)
            single_id = str(spec.get('account_id') or '').strip()
            if single_id:
                account_ids.add(single_id)
            for aid in account_ids:
                # 仅在明确传入 engines 且为非 default 账号时启用多引擎名绑定；
                # 其余情况保持原有的单引擎匹配语义。
                target_engines = (
                    engine_names
                    if engines_supplied and aid and aid != 'default'
                    else [engine]
                )
                for eng_key in target_engines:
                    hit_indexes = specs_by_account.setdefault((eng_key, aid), [])
                    if idx not in hit_indexes:
                        hit_indexes.append(idx)

        if specs_by_account:
            rev = self.usage_revision()
            signature = self._read_account_usage_signature()
            with self._usage_cache_lock:
                state = self._ensure_account_usage_state_locked(rev, signature)
                if state is not None:
                    for records in (state['msg_records'], state['run_records']):
                        for rec_or_list in records.values():
                            rec_items = rec_or_list if isinstance(rec_or_list, list) else (rec_or_list,)
                            for rec in rec_items:
                                if not isinstance(rec, dict):
                                    continue
                                account_key = (
                                    str(rec.get('engine') or ''),
                                    str(rec.get('account_id') or ''),
                                )
                                hit_indexes = specs_by_account.get(account_key)
                                if not hit_indexes:
                                    continue
                                try:
                                    cts = float(rec.get('created_at'))
                                except (TypeError, ValueError, OverflowError):
                                    continue
                                if not math.isfinite(cts):
                                    continue
                                for idx in hit_indexes:
                                    slot = accum[idx]
                                    since_ts = slot['since_ts']
                                    until_ts = slot['until_ts']
                                    if since_ts is not None and cts < since_ts:
                                        continue
                                    if until_ts is not None and cts >= until_ts:
                                        continue
                                    matcher = slot['model_matcher']
                                    if matcher is not None:
                                        try:
                                            if not matcher(str(rec.get('model') or '')):
                                                continue
                                        except Exception:
                                            continue
                                    elif slot['model_names'] is not None:
                                        rec_model = str(rec.get('model') or '').strip().lower()
                                        if rec_model not in slot['model_names']:
                                            continue
                                    slot['input_tokens'] += int(rec.get('input_tokens') or 0)
                                    slot['cached_tokens'] += int(rec.get('cached_tokens') or 0)
                                    slot['output_tokens'] += int(rec.get('output_tokens') or 0)
                                    slot['reasoning_tokens'] += int(rec.get('reasoning_tokens') or 0)
                                    slot['calls'] += 1
                                    slot['cost_usd'] += float(rec.get('cost_usd') or 0.0)

        result: dict[str, dict[str, Any]] = {}
        for spec, slot in zip(specs, accum):
            key = spec.get('key')
            input_tokens = int(slot['input_tokens'])
            output_tokens = int(slot['output_tokens'])
            result[key] = {
                'input_tokens': input_tokens,
                'cached_tokens': int(slot['cached_tokens']),
                'output_tokens': output_tokens,
                'reasoning_tokens': int(slot['reasoning_tokens']),
                'total_tokens': input_tokens + output_tokens,
                'calls': int(slot['calls']),
                'cost_usd': round(float(slot['cost_usd']), 6),
            }
        return result

    @staticmethod
    def _read_usage_before(conn, start_ts, multipliers):
        by_engine = {}
        rows = _usage_rows(conn, ('created_at < ?',), (start_ts,))
        for _, engine, _, (in_t, _, out_t, _), cost, _, _ in _usage_entries(rows, multipliers):
            slot = by_engine.setdefault(engine, {"turns": 0, "tokens": 0, "cost_usd": 0.0})
            slot["turns"] += 1
            slot["tokens"] += in_t + out_t
            slot["cost_usd"] += cost
        return by_engine

    def _ensure_usage_rows_state_locked(self, rev):
        state = self._usage_rows_state
        with self._revision_lock:
            current_seq = self._usage_mutation_seq
        if (state is None or state['rev'] != rev
                or state['mutation_seq'] != current_seq):
            with closing(self._reader()) as conn:
                conn.execute('BEGIN')
                self._refresh_usage_rows_state_locked(conn, rev)
        return self._usage_rows_state

    def query_provider_spends_batch(self, specs: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """批量读取供应商消费，复用同一份增量计费行缓存避免每个渠道重扫全表。"""
        now_dt = datetime.datetime.now(_app_tz())
        day = now_dt.date()
        today = now_dt.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
        rev = self.usage_revision()
        prepared = []
        for spec in specs:
            provider_id = str(spec.get('provider_id') or '')
            exclude_run_id = str(spec.get('exclude_run_id') or '')
            exclude_message_id = spec.get('exclude_message_id')
            total_since = spec.get('total_since')
            since = float(total_since) if total_since is not None else None
            cache_key = (provider_id, exclude_run_id, exclude_message_id, since, day)
            prepared.append({
                'provider_id': provider_id,
                'exclude_run_id': exclude_run_id,
                'exclude_message_id': exclude_message_id,
                'since': since,
                'cache_key': cache_key,
            })
        results: list[dict[str, Any] | None] = [None] * len(prepared)
        missing: list[int] = []
        with self._revision_lock:
            for idx, item in enumerate(prepared):
                cached = self._provider_spend_cache.get(item['cache_key'])
                if cached is not None and cached[0] == rev:
                    results[idx] = dict(cached[1])
                else:
                    missing.append(idx)
        if missing:
            with self._usage_cache_lock:
                state = self._ensure_usage_rows_state_locked(rev)
                computed: list[dict[str, Any]] = []
                for idx in missing:
                    out = dict(today_cost_usd=0.0, total_cost_usd=0.0, today_tokens=0, total_tokens=0,
                               total_budget_cost_usd=0.0, total_budget_tokens=0)
                    computed.append(out)
                    results[idx] = out
                targets = [prepared[idx] for idx in missing]
                for records in (state['msg_records'], state['run_records']):
                    for rec in records.values():
                        cts = rec['cts']
                        tokens = rec['counts'][0] + rec['counts'][2]
                        for target, out in zip(targets, computed):
                            provider_id = target['provider_id']
                            if (rec['engine_raw'] != provider_id
                                    and rec['billing_provider_id'] != provider_id):
                                continue
                            if rec['is_subagent']:
                                if target['exclude_run_id'] and str(rec['run_id']) == target['exclude_run_id']:
                                    continue
                            elif target['exclude_message_id'] is not None:
                                if rec['msg_id'] == target['exclude_message_id'] or str(rec['msg_id']) == str(target['exclude_message_id']):
                                    continue
                            out['total_cost_usd'] += rec['cost']
                            out['total_tokens'] += tokens
                            if cts >= today:
                                out['today_cost_usd'] += rec['cost']
                                out['today_tokens'] += tokens
                            since = target['since']
                            if since is None or cts >= since:
                                out['total_budget_cost_usd'] += rec['cost']
                                out['total_budget_tokens'] += tokens
                for target, out in zip(targets, computed):
                    if target['since'] is None:
                        out['total_budget_cost_usd'] = out['total_cost_usd']
                        out['total_budget_tokens'] = out['total_tokens']
                    out['today_cost_usd'] = round(out['today_cost_usd'], 6)
                    out['total_cost_usd'] = round(out['total_cost_usd'], 6)
                    out['total_budget_cost_usd'] = round(out['total_budget_cost_usd'], 6)
            with self._revision_lock:
                self._sync_external_locked()
                if rev == (self._external_usage_rev, self._usage_rev):
                    for idx in missing:
                        key = prepared[idx]['cache_key']
                        if len(self._provider_spend_cache) >= 512 and key not in self._provider_spend_cache:
                            self._provider_spend_cache = {
                                k: v for k, v in self._provider_spend_cache.items() if k[4] == day}
                            if len(self._provider_spend_cache) >= 512:
                                self._provider_spend_cache.pop(next(iter(self._provider_spend_cache)))
                        self._provider_spend_cache[key] = (rev, dict(results[idx]))
        return [dict(item) for item in results]

    def query_provider_spend(self, provider_id: str, *, exclude_run_id: str = '', exclude_message_id=None,
                             total_since=None) -> dict[str, Any]:
        """直接读取一致快照，按 usage_revision 内存缓存并分别统计历史与指定起算时间的预算总额。"""
        return self.query_provider_spends_batch([{
            'provider_id': provider_id,
            'exclude_run_id': exclude_run_id,
            'exclude_message_id': exclude_message_id,
            'total_since': total_since,
        }])[0]

    def _get_recent_usage_snapshot(self, start_ts: float, rev: tuple[int, int]) -> tuple[list[tuple], dict[str, dict[str, Any]]]:
        """一次性加载近 35 天归一化计费条目，并共享同一版本的全时段累计。"""
        start_ts = float(start_ts)
        # 先在锁外核对版本，避免在非重入版本锁内再次调用 usage_revision。
        current_rev = self.usage_revision()
        today_ts = datetime.datetime.now(_app_tz()).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
        with self._revision_lock:
            snap = self._recent_usage_snapshot
            if (snap is not None and snap[0] == rev and snap[1] > time.monotonic()
                    and snap[2] <= start_ts and snap[5] == today_ts):
                return snap[3], {k: dict(v) for k, v in snap[4].items()}

        covered_since_ts = min(start_ts, today_ts - 34 * 86400.0)
        entries, all_time_by_engine = self._get_usage_snapshot_data(covered_since_ts, rev)

        with self._revision_lock:
            self._sync_external_locked()
            if rev == (self._external_usage_rev, self._usage_rev) and current_rev == rev:
                exp = time.monotonic() + 3600.0
                all_copy = {k: dict(v) for k, v in all_time_by_engine.items()}
                self._all_time_usage_cache = (rev, exp, all_copy, today_ts)
                self._recent_usage_snapshot = (rev, exp, covered_since_ts, entries, {k: dict(v) for k, v in all_copy.items()}, today_ts)
        return entries, {k: dict(v) for k, v in all_time_by_engine.items()}

    def _usage_revision_text(self, rev) -> str:
        """生成跨实例一致的统计新鲜度修订串：外部修订号 + 数据库同源聚合签名。"""
        watermark = self._usage_watermark
        if (isinstance(watermark, tuple) and len(watermark) == 3
                and isinstance(watermark[0], tuple) and isinstance(watermark[1], tuple)
                and len(watermark[0]) >= 7 and len(watermark[1]) >= 6):
            m_row, r_row = watermark[0], watermark[1]
            try:
                total = (
                    int(m_row[0] or 0) + int(m_row[1] or 0)
                    + sum(int(m_row[idx] or 0) for idx in range(2, 6))
                    + int(r_row[0] or 0)
                    + sum(int(r_row[idx] or 0) for idx in range(1, 5))
                )
                cost = float(m_row[6] or 0.0) + float(r_row[5] or 0.0)
                if math.isfinite(cost):
                    total += int(round(cost * 1_000_000))
                settings_wm = watermark[2]
                if isinstance(settings_wm, (tuple, list)):
                    for item in settings_wm:
                        try:
                            total += int(float(item[1] or 0))
                        except (TypeError, ValueError, IndexError, OverflowError):
                            continue
            except (TypeError, ValueError, OverflowError):
                total = int(rev[1])
            return f"{int(rev[0])}:{max(0, total)}"
        return f"{int(rev[0])}:{int(rev[1])}"

    def _read_usage(self, days, rev):
        app_tz = _app_tz()
        now_dt = datetime.datetime.now(app_tz)
        today_start = now_dt.replace(hour=0, minute=0, second=0, microsecond=0)
        start_dt = today_start - datetime.timedelta(days=days - 1)
        start_ts = start_dt.timestamp()
        today_ts = today_start.timestamp()

        date_keys = [
            (start_dt + datetime.timedelta(days=i)).strftime("%m-%d")
            for i in range(days)
        ]
        daily_map: dict[str, dict[str, Any]] = {
            dk: {"date": dk, "tokens": 0, "input_tokens": 0, "cached_tokens": 0, "output_tokens": 0, "cost_usd": 0.0, "turns": 0}
            for dk in date_keys
        }
        # 按日分引擎/分模型明细，随主循环顺带累计，不额外查询。
        daily_by_engine: dict[str, dict[str, dict[str, Any]]] = {dk: {} for dk in date_keys}
        daily_by_model: dict[str, dict[tuple[str, str], dict[str, Any]]] = {dk: {} for dk in date_keys}

        entries, all_time_by_engine = self._get_recent_usage_snapshot(start_ts, rev)

        totals = {
            "turns": 0,
            "today_tokens": 0,
            "total_tokens": 0,
            "input_tokens": 0,
            "cached_tokens": 0,
            "output_tokens": 0,
            "cost_usd": 0.0,
        }
        by_engine: dict[str, dict[str, Any]] = {}
        by_model_map: dict[tuple[str, str], dict[str, Any]] = {}

        for cts, _, _, eng, mdl, duration_ms, (in_t, ca_t, out_t, rea_t), cost, cost_known, rates in entries:
            if cts < start_ts:
                continue
            tot_t = in_t + out_t

            totals["turns"] += 1
            totals["input_tokens"] += in_t
            totals["cached_tokens"] += ca_t
            totals["output_tokens"] += out_t
            totals["total_tokens"] += tot_t
            totals["cost_usd"] += cost
            if cts >= today_ts:
                totals["today_tokens"] += tot_t

            dk = datetime.datetime.fromtimestamp(cts, app_tz).strftime("%m-%d")
            if dk in daily_map:
                d_slot = daily_map[dk]
                d_slot["turns"] += 1
                d_slot["tokens"] += tot_t
                d_slot["input_tokens"] += in_t
                d_slot["cached_tokens"] += ca_t
                d_slot["output_tokens"] += out_t
                d_slot["cost_usd"] += cost

                # 当天分引擎累计，字段口径与顶层 by_engine 对齐。
                d_eng = daily_by_engine[dk].setdefault(
                    eng,
                    {"engine": eng, "turns": 0, "tokens": 0, "input_tokens": 0, "cached_tokens": 0, "output_tokens": 0, "cost_usd": 0.0, "_sum_ms": 0},
                )
                d_eng["turns"] += 1
                d_eng["tokens"] += tot_t
                d_eng["input_tokens"] += in_t
                d_eng["cached_tokens"] += ca_t
                d_eng["output_tokens"] += out_t
                d_eng["cost_usd"] += cost
                d_eng["_sum_ms"] += duration_ms

                # 当天分模型累计，字段口径与顶层 by_model 对齐。
                d_mdl = daily_by_model[dk].setdefault(
                    (eng, mdl),
                    {
                        "engine": eng,
                        "model": mdl,
                        "turns": 0,
                        "input_tokens": 0,
                        "cached_tokens": 0,
                        "output_tokens": 0,
                        "reasoning_tokens": 0,
                        "tokens": 0,
                        "cost_usd": 0.0,
                        "cost_known": bool(rates["pricing_known"]),
                        "pricing": dict(rates),
                    },
                )
                d_mdl["turns"] += 1
                d_mdl["input_tokens"] += in_t
                d_mdl["cached_tokens"] += ca_t
                d_mdl["output_tokens"] += out_t
                d_mdl["reasoning_tokens"] += rea_t
                d_mdl["tokens"] += tot_t
                d_mdl["cost_usd"] = round(d_mdl["cost_usd"] + cost, 6)
                if cost_known:
                    d_mdl["cost_known"] = True

            eb = by_engine.setdefault(
                eng,
                {"engine": eng, "turns": 0, "today_turns": 0, "today_tokens": 0, "today_cost_usd": 0.0, "tokens": 0, "input_tokens": 0, "cached_tokens": 0, "output_tokens": 0, "cost_usd": 0.0, "avg_ms": 0, "_sum_ms": 0},
            )
            eb["turns"] += 1
            eb["tokens"] += tot_t
            if cts >= today_ts:
                eb["today_turns"] += 1
                eb["today_tokens"] += tot_t
                eb["today_cost_usd"] += cost
            eb["input_tokens"] += in_t
            eb["cached_tokens"] += ca_t
            eb["output_tokens"] += out_t
            eb["cost_usd"] += cost
            eb["_sum_ms"] += duration_ms

            mb = by_model_map.setdefault(
                (eng, mdl),
                {
                    "engine": eng,
                    "model": mdl,
                    "turns": 0,
                    "input_tokens": 0,
                    "cached_tokens": 0,
                    "output_tokens": 0,
                    "reasoning_tokens": 0,
                    "tokens": 0,
                    "cost_usd": 0.0,
                    "cost_known": bool(rates["pricing_known"]),
                    "pricing": dict(rates),
                },
            )
            mb["turns"] += 1
            mb["input_tokens"] += in_t
            mb["cached_tokens"] += ca_t
            mb["output_tokens"] += out_t
            mb["reasoning_tokens"] += rea_t
            mb["tokens"] += tot_t
            mb["cost_usd"] = round(mb["cost_usd"] + cost, 6)
            if cost_known:
                mb["cost_known"] = True

        for dk, day in daily_map.items():
            day["cost_usd"] = round(day["cost_usd"], 6)
            # 当天缓存命中率；无输入 token 时记为 0.0。
            day["cache_hit_pct"] = (
                round(day["cached_tokens"] * 100.0 / max(1, day["input_tokens"]), 1)
                if day["input_tokens"] > 0
                else 0.0
            )
            day_engines = []
            for d_eng in daily_by_engine[dk].values():
                d_eng["cost_usd"] = round(d_eng["cost_usd"], 6)
                d_eng["avg_ms"] = int(d_eng.pop("_sum_ms") / max(1, d_eng["turns"]))
                d_eng["share_pct"] = (
                    round(d_eng["tokens"] * 100.0 / day["tokens"], 1) if day["tokens"] > 0 else 0.0
                )
                day_engines.append(d_eng)
            day_engines.sort(key=lambda x: x["tokens"], reverse=True)
            day["by_engine"] = day_engines
            for d_mdl in daily_by_model[dk].values():
                d_mdl["cost_usd"] = round(d_mdl["cost_usd"], 6)
            day["by_model"] = sorted(
                daily_by_model[dk].values(), key=lambda x: x["tokens"], reverse=True
            )
        engine_list = []
        for eb in by_engine.values():
            eb["cost_usd"] = round(eb["cost_usd"], 6)
            eb["today_cost_usd"] = round(eb["today_cost_usd"], 6)
            eb["avg_ms"] = int(eb.pop("_sum_ms") / max(1, eb["turns"]))
            eb["share_pct"] = round((eb["tokens"] * 100.0 / totals["total_tokens"]), 1) if totals["total_tokens"] > 0 else 0.0
            engine_list.append(eb)
        engine_list.sort(key=lambda x: x["tokens"], reverse=True)

        for mb in by_model_map.values():
            mb["cost_usd"] = round(mb["cost_usd"], 6)
        model_list = sorted(by_model_map.values(), key=lambda x: x["tokens"], reverse=True)

        totals["cost_usd"] = round(totals["cost_usd"], 6)
        totals["cache_hit_pct"] = (
            round(totals["cached_tokens"] * 100.0 / max(1, totals["input_tokens"]), 1)
            if totals["input_tokens"] > 0
            else 0.0
        )

        return {
            "days": days,
            "totals": totals,
            "daily": [daily_map[k] for k in date_keys],
            "by_engine": engine_list,
            "by_model": model_list,
            "all_time_by_engine": all_time_by_engine,
            # 与本次统计同源的轻量新鲜度锚点：当日日期（应用时区 YYYY-MM-DD）与用量修订版本，
            # 均由本次调用已有变量派生，不产生额外查询；同一修订下不同窗口的取值完全一致。
            "date_key": today_start.date().isoformat(),
            "revision": self._usage_revision_text(rev),
        }

    def query_window_usage(
        self,
        engine: str,
        start_ts: float,
        end_ts: float,
        *,
        model_group: str = "",
        strict_start: bool = False,
    ) -> dict[str, Any]:
        """按时间窗与可选模型族汇总本机已记录的 Token 与分模型精确参考费用。"""
        empty = {
            "turns": 0,
            "input_tokens": 0,
            "cached_tokens": 0,
            "output_tokens": 0,
            "reasoning_tokens": 0,
            "tokens": 0,
            "priced_tokens": 0,
            "unpriced_tokens": 0,
            "cost_usd": 0.0,
            "cost_known_turns": 0,
            "first_ts": None,
            "last_ts": None,
            "by_model": [],
        }
        if not engine or end_ts < start_ts:
            return empty
        start_ts = float(start_ts)
        end_ts = float(end_ts)
        recent_floor = datetime.datetime.now(_app_tz()).replace(hour=0, minute=0, second=0, microsecond=0).timestamp() - 34 * 86400.0
        rev = self.usage_revision()
        with self._revision_lock:
            snap = self._recent_usage_snapshot
        use_recent = start_ts >= recent_floor or (
            snap is not None and snap[0] == rev and snap[1] > time.monotonic() and snap[2] <= start_ts
        )
        entries = None
        if use_recent:
            entries, _ = self._get_recent_usage_snapshot(start_ts, rev)
        else:
            # 更早的历史窗口保持原 SQL 路径，兼容 1970 年等特殊测试时间戳。
            clauses = ["{engine} = ?", f"created_at {'>' if strict_start else '>='} ?", "created_at <= ?"]
            params = (engine, start_ts, end_ts)
            if model_group == "gemini":
                clauses.append("(LOWER(COALESCE(model, '')) LIKE '%gemini%' OR ({engine} = 'agy' AND COALESCE(model, '') = ''))")
            elif model_group == "claude_gpt":
                clauses.append(
                    "(LOWER(COALESCE(model, '')) LIKE '%claude%' OR LOWER(COALESCE(model, '')) LIKE '%gpt%' "
                    "OR LOWER(COALESCE(model, '')) LIKE 'o1%' OR LOWER(COALESCE(model, '')) LIKE 'o3%' "
                    "OR LOWER(COALESCE(model, '')) LIKE 'o4%')"
                )
            elif model_group == "opus":
                clauses.append("LOWER(COALESCE(model, '')) LIKE '%opus%'")
            with closing(self._reader()) as conn:
                conn.execute('BEGIN')
                rows = _usage_entries(_usage_rows(conn, clauses, params), _usage_multipliers(conn))
                entries = []
                for row, eng, mdl, counts, cost, cost_known, rates in rows:
                    raw_ct = row['created_at']
                    cts = float(raw_ct or 0.0)
                    try:
                        valid_ts = float(raw_ct)
                        if not math.isfinite(valid_ts):
                            valid_ts = None
                    except (TypeError, ValueError):
                        valid_ts = None
                    entries.append((cts, valid_ts, str(row['engine'] or ''), eng, mdl,
                                    int(row['duration_ms'] or 0), counts, cost, cost_known, rates))

        out = dict(empty, by_model=[])
        grouped: dict[str, dict[str, Any]] = {}
        for _, valid_ts, raw_engine, _, mdl, _, (in_t, ca_t, out_t, rea_t), cost, cost_known, rates in entries:
            # 内存过滤与 SQL 保持相同边界，并保留费用复算时使用的原始引擎名。
            if raw_engine != engine or valid_ts is None:
                continue
            if not (valid_ts > start_ts if strict_start else valid_ts >= start_ts) or valid_ts > end_ts:
                continue
            mdl_low = mdl.lower()
            if model_group == "gemini":
                if not (("gemini" in mdl_low) or (raw_engine == "agy" and mdl == "")):
                    continue
            elif model_group == "claude_gpt":
                if not ("claude" in mdl_low or "gpt" in mdl_low or mdl_low.startswith(("o1", "o3", "o4"))):
                    continue
            elif model_group == "opus" and "opus" not in mdl_low:
                continue
            tot_t = in_t + out_t
            out["first_ts"] = valid_ts if out["first_ts"] is None else min(out["first_ts"], valid_ts)
            out["last_ts"] = valid_ts if out["last_ts"] is None else max(out["last_ts"], valid_ts)

            out["turns"] += 1
            out["input_tokens"] += in_t
            out["cached_tokens"] += ca_t
            out["output_tokens"] += out_t
            out["reasoning_tokens"] += rea_t
            out["tokens"] += tot_t
            out["cost_usd"] += cost
            if cost_known:
                out["cost_known_turns"] += 1
                out["priced_tokens"] += tot_t
            else:
                out["unpriced_tokens"] += tot_t

            slot = grouped.setdefault(
                mdl,
                {
                    "model": mdl,
                    "turns": 0,
                    "input_tokens": 0,
                    "cached_tokens": 0,
                    "output_tokens": 0,
                    "reasoning_tokens": 0,
                    "tokens": 0,
                    "cost_usd": 0.0,
                    "cost_known": bool(rates["pricing_known"]),
                    "pricing": dict(rates),
                },
            )
            slot["turns"] += 1
            slot["input_tokens"] += in_t
            slot["cached_tokens"] += ca_t
            slot["output_tokens"] += out_t
            slot["reasoning_tokens"] += rea_t
            slot["tokens"] += tot_t
            slot["cost_usd"] = round(slot["cost_usd"] + cost, 6)
            if cost_known:
                slot["cost_known"] = True

        out["cost_usd"] = round(out["cost_usd"], 6)
        out["by_model"] = sorted(grouped.values(), key=lambda x: (x["cost_usd"], x["tokens"]), reverse=True)
        return out

    def save_reported_window(self, engine: str, model: str, tokens: int) -> None:
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute('INSERT OR REPLACE INTO reported_context_windows VALUES (?, ?, ?)', (engine, model, tokens))
            self._after_write(affects_list=True)

    def delete_reported_window(self, engine: str, model: str) -> None:
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute('DELETE FROM reported_context_windows WHERE engine=? AND model=?', (engine, model))
            self._after_write(affects_list=True)

    def reported_windows(self):
        with closing(self._reader()) as conn:
            return conn.execute('SELECT engine, model, tokens FROM reported_context_windows').fetchall()

    def _settings_cache_stamp(self) -> tuple[int, int]:
        """读取配置缓存失效戳：本地写版本号与跨进程 data_version 组合。"""
        with self._revision_lock:
            dv = self._observer_data_version_locked()
        with self._settings_cache_lock:
            return (self._settings_rev, dv)

    def get_setting(self, key: str, default: Any = None) -> Any:
        stamp = self._settings_cache_stamp()
        with self._settings_cache_lock:
            cached = self._settings_cache.get(key)
            if cached is not None and cached[0] == stamp:
                value = cached[1]
                if value is _MISSING:
                    return copy.deepcopy(default)
                return copy.deepcopy(value)
        with closing(self._reader()) as conn:
            row = conn.execute("SELECT value_json FROM settings WHERE key = ?", (key,)).fetchone()
        if not row:
            value = _MISSING
        else:
            try:
                value = json.loads(row["value_json"])
            except Exception:
                value = _MISSING
        # 回填前重新取戳校验，避免读取期间的并发写入被旧值覆盖；锁序保持 revision -> settings。
        current_stamp = self._settings_cache_stamp()
        with self._settings_cache_lock:
            if current_stamp == stamp and self._settings_rev == stamp[0]:
                if len(self._settings_cache) >= 2048 and key not in self._settings_cache:
                    self._settings_cache.pop(next(iter(self._settings_cache)))
                self._settings_cache[key] = (stamp, value)
        if value is _MISSING:
            return copy.deepcopy(default)
        return copy.deepcopy(value)

    def get_setting_with_meta(self, key: str, default: Any = None) -> tuple[Any, float]:
        """返回设置值及更新时间；缺失或损坏时回退 default 与 0。"""
        with closing(self._reader()) as conn:
            row = conn.execute("SELECT value_json, updated_at FROM settings WHERE key = ?", (key,)).fetchone()
            if not row:
                return default, 0.0
            try:
                value = json.loads(row['value_json'])
            except (TypeError, ValueError, RecursionError):
                value = default
            return value, float(row['updated_at'] or 0.0)

    def update_setting_atomic(
        self, key: str, mutator: Callable[[Any], Any], default: Any = None,
    ) -> tuple[Any, float]:
        """在 BEGIN IMMEDIATE 内读改写，避免多进程基于旧快照互相覆盖。"""
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute('BEGIN IMMEDIATE')
                row = conn.execute('SELECT value_json FROM settings WHERE key=?', (key,)).fetchone()
                value = default
                if row:
                    try:
                        value = json.loads(row['value_json'])
                    except (TypeError, ValueError, RecursionError):
                        value = default
                value = mutator(value)
                now = time.time()
                conn.execute(
                    'INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) '
                    'ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at',
                    (key, json.dumps(value, ensure_ascii=False), now),
                )
            self._after_write(affects_ui_prefs=key == 'ui_prefs', affects_settings=True)
            return value, now

    def acquire_setting_lease_atomic(
        self, key: str, instance_id: str, slot: str, pid: int, ttl_sec: float,
    ) -> tuple[bool, dict]:
        """原子抢占/续约设置租约；兼容现有 expires_at/acquired_at 租约格式。"""
        now = time.time()
        ttl = max(0.001, float(ttl_sec))
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute('BEGIN IMMEDIATE')
                row = conn.execute('SELECT value_json FROM settings WHERE key=?', (key,)).fetchone()
                lease = {}
                if row:
                    try:
                        decoded = json.loads(row['value_json'])
                        if isinstance(decoded, dict):
                            lease = decoded
                    except (TypeError, ValueError, RecursionError):
                        pass
                mine = lease.get('instance_id') == instance_id
                try:
                    expires_at = float(lease.get('expires_at') or 0.0)
                except (TypeError, ValueError, OverflowError):
                    expires_at = 0.0
                acquired = mine or expires_at <= now
                if acquired:
                    acquired_at = lease.get('acquired_at') if mine else now
                    lease = {
                        'instance_id': instance_id,
                        'slot': slot,
                        'pid': pid,
                        'acquired_at': acquired_at,
                        'expires_at': now + ttl,
                    }
                    conn.execute(
                        'INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) '
                        'ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at',
                        (key, json.dumps(lease, ensure_ascii=False), now),
                    )
            self._after_write(affects_settings=True)
            return acquired, lease

    def release_setting_lease_atomic(self, key: str, instance_id: str) -> bool:
        """仅释放属于指定实例的租约，避免旧 leader 清掉新 leader。"""
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute('BEGIN IMMEDIATE')
                row = conn.execute('SELECT value_json FROM settings WHERE key=?', (key,)).fetchone()
                lease = None
                if row:
                    try:
                        lease = json.loads(row['value_json'])
                    except (TypeError, ValueError, RecursionError):
                        pass
                released = isinstance(lease, dict) and lease.get('instance_id') == instance_id
                if released:
                    now = time.time()
                    conn.execute(
                        'INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) '
                        'ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at',
                        (key, '{}', now),
                    )
            if released:
                self._after_write(affects_settings=True)
            return released

    def set_setting(self, key: str, value: Any) -> None:
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO settings (key, value_json, updated_at)
                    VALUES (?, ?, ?)
                    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at
                    """,
                    (key, json.dumps(value, ensure_ascii=False), time.time()),
                )
            if key in ('access_pass_hash', 'access_username', 'access_auth_version'):
                with self._revision_lock:
                    self._auth_rev += 1
            self._after_write(
                affects_usage=key in ('custom_providers', 'openai_official_config', 'model_metadata_overrides'),
                affects_ui_prefs=key == 'ui_prefs',
                affects_settings=True,
            )

    def mutate_settings_json(self, keys, mutator):
        """在 BEGIN IMMEDIATE 事务中读取、修改并写回指定 settings JSON 键。

        mutator 接收键到已解码值的映射；仅发生实际变化的键会写回，避免蓝绿双槽
        各自基于旧快照覆盖对方刚清理的冷却记录。
        """
        key_list = list(dict.fromkeys(keys))
        key_set = set(key_list)
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute('BEGIN IMMEDIATE')
                values = {}
                for key in key_list:
                    row = conn.execute('SELECT value_json FROM settings WHERE key=?', (key,)).fetchone()
                    value = None
                    if row:
                        try:
                            value = json.loads(row['value_json'])
                        except (TypeError, ValueError):
                            value = None
                    values[key] = value
                before = copy.deepcopy(values)
                result = mutator(values)
                now = time.time()
                for key in key_list:
                    if values.get(key) == before.get(key):
                        continue
                    conn.execute(
                        'INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) '
                        'ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at',
                        (key, json.dumps(values.get(key), ensure_ascii=False), now),
                    )
            self._after_write(affects_ui_prefs='ui_prefs' in key_set, affects_settings=True)
        return result

    def set_auth_if_absent(self, username: str, pass_hash: str) -> bool:
        """在单事务内原子初始化管理员凭据，防止双槽并发冷启重复覆盖初始密码。"""
        with self._lock:
            self._before_write()
            created = False
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                row = conn.execute(
                    "SELECT value_json FROM settings WHERE key='access_pass_hash'"
                ).fetchone()
                existing = ""
                if row and row["value_json"]:
                    try:
                        existing = str(json.loads(row["value_json"]) or "").strip()
                    except Exception:
                        existing = str(row["value_json"] or "").strip()
                if not existing:
                    now = time.time()
                    for k, v in (
                        ("access_username", username),
                        ("access_pass_hash", pass_hash),
                        ("access_auth_version", 1),
                    ):
                        conn.execute(
                            """
                            INSERT INTO settings (key, value_json, updated_at)
                            VALUES (?, ?, ?)
                            ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at
                            """,
                            (k, json.dumps(v, ensure_ascii=False), now),
                        )
                    created = True
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()
            if created:
                with self._revision_lock:
                    self._auth_rev += 1
                self._after_write(affects_settings=True)
            return created

    @staticmethod
    def _row_to_dots_task(row: sqlite3.Row) -> dict[str, Any]:
        """将常驻任务数据库行转换为标准字典结构。"""
        d = dict(row)
        d["enabled"] = bool(d.get("enabled"))
        return d

    def list_dots_tasks(self) -> list[dict[str, Any]]:
        """按启用状态优先、更新时间倒序返回全部常驻主动任务。"""
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM proactive_dots_tasks ORDER BY enabled DESC, updated_at DESC"
            ).fetchall()
            return [self._row_to_dots_task(r) for r in rows]

    def get_dots_task(self, task_id: str) -> dict[str, Any] | None:
        """按主键查询单个常驻主动任务。"""
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM proactive_dots_tasks WHERE id = ?",
                (task_id,),
            ).fetchone()
            return self._row_to_dots_task(row) if row else None

    def create_dots_task(self, **fields: Any) -> dict[str, Any]:
        """新建常驻主动任务记录并返回完整字典。"""
        now = time.time()
        tid = str(fields.get("id") or uuid.uuid4().hex[:12])
        ws = str(fields.get("workspace_dir") or DEFAULT_WORKSPACES[0]["path"]).strip()
        created_at = float(fields["created_at"]) if fields.get("created_at") is not None else now
        updated_at = float(fields["updated_at"]) if fields.get("updated_at") is not None else now
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO proactive_dots_tasks (
                        id, title, goal_prompt, workspace_dir,
                        schedule_kind, schedule_expr, engine, account_id,
                        model, effort, exit_id, permission_mode, default_subagent,
                        thread_mode, bound_thread_id, notify_policy, enabled,
                        next_run_at, last_run_at, last_status, last_summary,
                        run_count, lease_instance_id, lease_until,
                        created_at, updated_at
                    ) VALUES (
                        ?, ?, ?, ?,
                        ?, ?, ?, ?,
                        ?, ?, ?, ?, ?,
                        ?, ?, ?, ?,
                        ?, ?, ?, ?,
                        ?, ?, ?,
                        ?, ?
                    )
                    """,
                    (
                        tid,
                        str(fields.get("title") or "").strip(),
                        str(fields.get("goal_prompt") or ""),
                        ws,
                        str(fields.get("schedule_kind") or "interval"),
                        str(fields.get("schedule_expr") or ""),
                        str(fields.get("engine") or "agy"),
                        str(fields.get("account_id") or "default"),
                        str(fields.get("model") or ""),
                        str(fields.get("effort") or ""),
                        str(fields.get("exit_id") or "auto"),
                        str(fields.get("permission_mode") or "delegate"),
                        str(fields.get("default_subagent") or ""),
                        str(fields.get("thread_mode") or "reuse"),
                        str(fields.get("bound_thread_id") or ""),
                        str(fields.get("notify_policy") or "important"),
                        1 if fields.get("enabled", True) else 0,
                        float(fields.get("next_run_at") or 0.0),
                        float(fields.get("last_run_at") or 0.0),
                        str(fields.get("last_status") or "idle"),
                        str(fields.get("last_summary") or ""),
                        int(fields.get("run_count") or 0),
                        str(fields.get("lease_instance_id") or ""),
                        float(fields.get("lease_until") or 0.0),
                        created_at,
                        updated_at,
                    ),
                )
                row = conn.execute(
                    "SELECT * FROM proactive_dots_tasks WHERE id = ?",
                    (tid,),
                ).fetchone()
                created = self._row_to_dots_task(row)
            self._after_write()
            return created

    def update_dots_task(self, task_id: str, **fields: Any) -> dict[str, Any] | None:
        """按字段更新指定常驻主动任务并返回更新后的字典。"""
        allowed = {
            "title",
            "goal_prompt",
            "workspace_dir",
            "schedule_kind",
            "schedule_expr",
            "engine",
            "account_id",
            "model",
            "effort",
            "exit_id",
            "permission_mode",
            "default_subagent",
            "thread_mode",
            "bound_thread_id",
            "notify_policy",
            "enabled",
            "next_run_at",
            "last_run_at",
            "last_status",
            "last_summary",
            "run_count",
            "lease_instance_id",
            "lease_until",
        }
        sets: list[str] = []
        vals: list[Any] = []
        for k, v in fields.items():
            if k not in allowed or v is None:
                continue
            if k == "enabled":
                sets.append("enabled = ?")
                vals.append(1 if v else 0)
            elif k in ("next_run_at", "last_run_at", "lease_until"):
                sets.append(f"{k} = ?")
                vals.append(float(v))
            elif k == "run_count":
                sets.append("run_count = ?")
                vals.append(int(v))
            else:
                sets.append(f"{k} = ?")
                vals.append(str(v))
        if not sets:
            return self.get_dots_task(task_id)
        updated_ts = float(fields["updated_at"]) if fields.get("updated_at") is not None else time.time()
        sets.append("updated_at = ?")
        vals.append(updated_ts)
        vals.append(task_id)
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute(
                    f"UPDATE proactive_dots_tasks SET {', '.join(sets)} WHERE id = ?",
                    vals,
                )
                row = conn.execute(
                    "SELECT * FROM proactive_dots_tasks WHERE id = ?",
                    (task_id,),
                ).fetchone()
                updated = self._row_to_dots_task(row) if row else None
            if updated is not None:
                self._after_write()
            return updated

    def delete_dots_task(self, task_id: str) -> bool:
        """删除常驻主动任务及其关联历史运行记录。"""
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute("DELETE FROM proactive_dots_runs WHERE task_id = ?", (task_id,))
                cur = conn.execute("DELETE FROM proactive_dots_tasks WHERE id = ?", (task_id,))
                deleted = cur.rowcount > 0
            if deleted:
                self._after_write()
            return deleted

    def claim_due_dots_tasks(
        self,
        now_ts: float,
        instance_id: str,
        next_run_fn: Callable[[dict[str, Any], float], tuple[float, int]],
        lease_sec: float = 900.0,
        *, limit: int = -1,
    ) -> list[dict[str, Any]]:
        """在单写事务内原子抢占所有到期常驻任务，防止蓝绿双实例重复执行。"""
        now_f = float(now_ts)
        with self._lock, self._connect() as conn:
            probe = conn.execute(
                """
                SELECT 1 FROM proactive_dots_tasks
                WHERE enabled = 1
                  AND next_run_at > 0
                  AND next_run_at <= ?
                  AND (last_status != 'running' OR lease_until < ?)
                LIMIT 1
                """,
                (now_f, now_f),
            ).fetchone()
            if not probe:
                return []

        lease_until = now_f + max(1.0, float(lease_sec))
        claimed: list[dict[str, Any]] = []
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                if not conn.in_transaction:
                    conn.execute("BEGIN IMMEDIATE")
                rows = conn.execute(
                    """
                    SELECT * FROM proactive_dots_tasks
                    WHERE enabled = 1
                      AND next_run_at > 0
                      AND next_run_at <= ?
                      AND (last_status != 'running' OR lease_until < ?)
                    ORDER BY next_run_at ASC LIMIT ?
                    """,
                    (now_f, now_f, limit),
                ).fetchall()
                for row in rows:
                    task_dict = self._row_to_dots_task(row)
                    next_run_at, new_enabled = next_run_fn(task_dict, now_f)
                    cursor = conn.execute(
                        """
                        UPDATE proactive_dots_tasks
                        SET last_status = 'running',
                            lease_instance_id = ?,
                            lease_until = ?,
                            next_run_at = ?,
                            enabled = ?,
                            updated_at = ?
                        WHERE id = ?
                          AND enabled = 1
                          AND next_run_at > 0
                          AND next_run_at <= ?
                          AND (last_status != 'running' OR lease_until < ?)
                        """,
                        (
                            f"{instance_id}:{uuid.uuid4().hex}",
                            lease_until,
                            float(next_run_at),
                            1 if new_enabled else 0,
                            now_f,
                            task_dict["id"],
                            now_f,
                            now_f,
                        ),
                    )
                    if cursor.rowcount == 1:
                        fresh = conn.execute(
                            "SELECT * FROM proactive_dots_tasks WHERE id = ?",
                            (task_dict["id"],),
                        ).fetchone()
                        if fresh:
                            claimed.append(self._row_to_dots_task(fresh))
            if claimed:
                self._after_write()
        return claimed

    def claim_manual_dots_task(self, task_id, instance_id, now, lease_sec):
        """手动触发也要竞争租约，但不推进原定的触发时间。"""
        token = f"{instance_id}:{uuid.uuid4().hex}"
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                cur = conn.execute("""
                    UPDATE proactive_dots_tasks SET last_status='running', lease_instance_id=?,
                        lease_until=?, updated_at=? WHERE id=? AND (last_status!='running' OR lease_until < ?)
                    """, (token, now + lease_sec, now, task_id, now))
                if not cur.rowcount:
                    return None
                row = conn.execute("SELECT * FROM proactive_dots_tasks WHERE id=?", (task_id,)).fetchone()
            self._after_write()
            return self._row_to_dots_task(row)

    def renew_dots_leases(self, leases, until):
        if not leases:
            return
        with self._lock, self._connect() as conn:
            conn.executemany("""UPDATE proactive_dots_tasks SET lease_until=MAX(lease_until, ?)
                WHERE id=? AND lease_instance_id=? AND last_status='running'""",
                [(until, task_id, token) for task_id, token in leases])

    def release_dots_claim(self, task_id, token, status):
        """仅清理尚未成功启动的本轮领取。"""
        with self._lock, self._connect() as conn:
            conn.execute("""UPDATE proactive_dots_tasks SET lease_until=0, lease_instance_id='',
                last_status=?, updated_at=? WHERE id=? AND lease_instance_id=?""",
                (status, time.time(), task_id, token))

    def create_dots_run(
        self,
        task_id: str,
        thread_id: str,
        trigger_kind: str = "schedule",
        message_id: int = 0,
        *, token: str,
    ) -> int:
        """创建一条运行中的常驻任务执行记录并返回自增运行 ID。"""
        now = time.time()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                owned = conn.execute("""UPDATE proactive_dots_tasks SET bound_thread_id=?
                    WHERE id=? AND lease_instance_id=? AND last_status='running'""",
                    (thread_id, task_id, token))
                if not owned.rowcount:
                    raise RuntimeError("本轮任务已被重新领取")
                cur = conn.execute(
                    """
                    INSERT INTO proactive_dots_runs (
                        task_id, thread_id, message_id, trigger_kind,
                        status, outcome, summary, started_at, finished_at, duration_ms
                    ) VALUES (?, ?, ?, ?, 'running', '', '', ?, 0.0, 0)
                    """,
                    (str(task_id), str(thread_id), int(message_id), str(trigger_kind), now),
                )
                run_id = int(cur.lastrowid)
            self._after_write()
            return run_id

    def finish_dots_run(
        self,
        run_id: int,
        task_id: str,
        *,
        token: str,
        status: str,
        outcome: str,
        summary: str,
        message_id: int = 0,
        thread_id: str = "",
    ) -> bool:
        """结束常驻任务运行记录，同步写回任务状态摘要、运行计数并释放实例租约。"""
        now = time.time()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                if not conn.in_transaction:
                    conn.execute("BEGIN IMMEDIATE")
                existing = conn.execute(
                    "SELECT started_at, message_id, thread_id FROM proactive_dots_runs WHERE id = ? AND task_id = ? AND status = 'running'",
                    (int(run_id), task_id),
                ).fetchone()
                if not existing:
                    return False
                started_at = float(existing["started_at"]) if existing else now
                duration_ms = max(0, int((now - started_at) * 1000))
                eff_msg_id = int(message_id) if message_id else (int(existing["message_id"]) if existing else 0)
                eff_tid = str(thread_id) if thread_id else (str(existing["thread_id"]) if existing else "")
                conn.execute(
                    """
                    UPDATE proactive_dots_runs
                    SET status = ?,
                        outcome = ?,
                        summary = ?,
                        message_id = ?,
                        thread_id = ?,
                        finished_at = ?,
                        duration_ms = ?
                    WHERE id = ?
                    """,
                    (
                        str(status),
                        str(outcome),
                        str(summary),
                        eff_msg_id,
                        eff_tid,
                        now,
                        duration_ms,
                        int(run_id),
                    ),
                )
                conn.execute("UPDATE proactive_dots_tasks SET run_count=run_count+1 WHERE id=?", (task_id,))
                owned = conn.execute(
                    """
                    UPDATE proactive_dots_tasks
                    SET last_run_at = ?,
                        last_status = ?,
                        last_summary = ?,
                        lease_instance_id = '',
                        lease_until = 0.0,
                        updated_at = ?
                    WHERE id = ? AND lease_instance_id = ?
                    """,
                    (now, str(status), str(summary), now, str(task_id), token),
                )
            self._after_write()
            return bool(owned.rowcount)

    def list_dots_runs(self, task_id: str, limit: int = 20) -> list[dict[str, Any]]:
        """按运行 ID 倒序查询指定常驻任务的历史运行记录。"""
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                """
                SELECT * FROM proactive_dots_runs
                WHERE task_id = ?
                ORDER BY id DESC
                LIMIT ?
                """,
                (str(task_id), max(1, int(limit))),
            ).fetchall()
            return [dict(r) for r in rows]

    def count_dots_runs_since(self, since_ts: float) -> dict[str, int]:
        """按结果分类统计指定时间戳以来已完成的常驻任务运行次数。"""
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                """
                SELECT outcome, COUNT(*) AS cnt
                FROM proactive_dots_runs
                WHERE finished_at >= ? AND outcome != ''
                GROUP BY outcome
                """,
                (float(since_ts),),
            ).fetchall()
            return {str(r["outcome"]): int(r["cnt"]) for r in rows}

    # ===================== 跨会话零耗接力（thread_relays） =====================
    # 接力触发时机与交接模式的合法取值。
    RELAY_TRIGGER_ON_VALUES = ('done', 'any_end')
    RELAY_HANDOFF_MODE_VALUES = ('none', 'links', 'summary', 'diff_only', 'minimal')

    @staticmethod
    def _clean_relay_watch_ids(watch_thread_ids: Any) -> list[str]:
        """清洗上游会话列表：转字符串、去空白、丢弃空串并保序去重。"""
        if watch_thread_ids is None:
            return []
        items = watch_thread_ids if isinstance(watch_thread_ids, (list, tuple, set)) else [watch_thread_ids]
        seen: set[str] = set()
        out: list[str] = []
        for item in items:
            wid = str(item or '').strip()
            if wid and wid not in seen:
                seen.add(wid)
                out.append(wid)
        return out

    @staticmethod
    def _decode_relay_id_list(raw: Any) -> list[str]:
        """解码 JSON 存储的会话 ID 列表；脏数据按空列表兜底。"""
        if raw is None or raw == '':
            return []
        try:
            data = json.loads(raw)
        except (TypeError, ValueError):
            return []
        if not isinstance(data, list):
            return []
        return HubDatabase._clean_relay_watch_ids(data)

    @staticmethod
    def _decode_relay_attachments(raw: Any) -> list[dict[str, Any]]:
        """安全解码接力附件；空值、脏 JSON 或非列表统一回落为空列表。"""
        if raw is None or raw == '':
            return []
        try:
            data = json.loads(raw)
        except (TypeError, ValueError, RecursionError):
            return []
        if not isinstance(data, list):
            return []
        return [dict(item) for item in data if isinstance(item, dict)]

    @staticmethod
    def _row_to_thread_relay(row: sqlite3.Row) -> dict[str, Any]:
        """将接力规则行转换为标准字典：JSON 列解码为列表、布尔列转 bool。"""
        d = dict(row)
        d['watch_thread_ids'] = HubDatabase._decode_relay_id_list(d.pop('watch_thread_ids_json', '[]'))
        d['completed_ids'] = HubDatabase._decode_relay_id_list(d.pop('completed_ids_json', '[]'))
        d['failed_ids'] = HubDatabase._decode_relay_id_list(d.pop('failed_ids_json', '[]'))
        d['attachments'] = HubDatabase._decode_relay_attachments(d.pop('attachments_json', '[]'))
        d['attachment_count'] = len(d['attachments'])
        d['auto_accept_recommended'] = bool(d.get('auto_accept_recommended'))
        return d

    def _waiting_relay_edges(self, conn: sqlite3.Connection) -> list[tuple[str, str, list[str]]]:
        """读取全部 waiting 接力规则的依赖边：(relay_id, target, watch_ids)。"""
        rows = conn.execute(
            "SELECT id, target_thread_id, watch_thread_ids_json FROM thread_relays WHERE status = 'waiting'"
        ).fetchall()
        return [
            (str(r['id']), str(r['target_thread_id']), self._decode_relay_id_list(r['watch_thread_ids_json']))
            for r in rows
        ]

    @staticmethod
    def _relay_cycle_detected(
        edges: list[tuple[str, str, list[str]]],
        target_thread_id: str,
        watch_thread_ids: list[str],
        exclude_relay_id: str = '',
    ) -> bool:
        """判断 target→watch 依赖沿既有 waiting 规则是否形成有向环。

        exclude_relay_id 用于更新盯守列表时排除被更新规则自身的旧边。
        """
        target = str(target_thread_id or '').strip()
        watch = [w for w in (watch_thread_ids or []) if w]
        if not target or not watch:
            return False
        # 直接等待自己（A 等 A）同样视为环。
        if target in set(watch):
            return True
        graph: dict[str, list[str]] = {}
        for rid, tgt, wids in edges:
            if exclude_relay_id and rid == exclude_relay_id:
                continue
            graph.setdefault(tgt, []).extend(wids)
        # 从 target 的新盯守列表出发沿 waiting 规则走，若能回到 target 即成环。
        visited: set[str] = set()
        stack = list(watch)
        while stack:
            node = stack.pop()
            if node == target:
                return True
            if node in visited:
                continue
            visited.add(node)
            stack.extend(graph.get(node, []))
        return False

    def has_relay_cycle(self, target_thread_id: str, watch_thread_ids: list[str]) -> bool:
        """检查盯守列表是否包含自身或沿现有 waiting 规则形成有向环。"""
        target = str(target_thread_id or '').strip()
        watch = self._clean_relay_watch_ids(watch_thread_ids)
        with self._lock, self._connect() as conn:
            edges = self._waiting_relay_edges(conn)
        return self._relay_cycle_detected(edges, target, watch)

    def create_thread_relay(
        self,
        target_thread_id: str,
        watch_thread_ids: list[str],
        prompt: str,
        *,
        trigger_on: str = 'done',
        auto_accept_recommended: bool = False,
        handoff_mode: str = 'none',
        relay_id: str | None = None,
        attachments: list[dict] | None = None,
    ) -> dict[str, Any]:
        """新建跨会话零耗接力规则并返回解码后的完整字典。"""
        target = str(target_thread_id or '').strip()
        if not target:
            raise ValueError('target_thread_id 不能为空')
        watch = self._clean_relay_watch_ids(watch_thread_ids)
        if not watch:
            raise ValueError('watch_thread_ids 去重清洗后不能为空')
        trig = str(trigger_on or 'done').strip()
        if trig not in self.RELAY_TRIGGER_ON_VALUES:
            raise ValueError(f'trigger_on 仅支持 {self.RELAY_TRIGGER_ON_VALUES}')
        mode = str(handoff_mode or 'none').strip() or 'none'
        if mode not in self.RELAY_HANDOFF_MODE_VALUES:
            raise ValueError(f'handoff_mode 仅支持 {self.RELAY_HANDOFF_MODE_VALUES}')
        rid = str(relay_id or uuid.uuid4().hex[:12]).strip()
        now = time.time()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                # 环校验与写入放在同一写事务内，防止并发创建时绕过检测。
                if not conn.in_transaction:
                    conn.execute('BEGIN IMMEDIATE')
                edges = self._waiting_relay_edges(conn)
                if self._relay_cycle_detected(edges, target, watch):
                    raise ValueError('接力等待关系将形成有向环，已拒绝创建')
                conn.execute(
                    """
                    INSERT INTO thread_relays (
                        id, target_thread_id, watch_thread_ids_json, completed_ids_json,
                        failed_ids_json, trigger_on, auto_accept_recommended, prompt,
                        attachments_json, handoff_mode, status, last_error, lease_instance_id, lease_until,
                        created_at, updated_at, triggered_at
                    ) VALUES (?, ?, ?, '[]', '[]', ?, ?, ?, ?, ?, 'waiting', '', '', 0, ?, ?, 0)
                    """,
                    (
                        rid, target, json.dumps(watch, ensure_ascii=False), trig,
                        1 if auto_accept_recommended else 0, str(prompt or ''),
                        json.dumps(attachments or [], ensure_ascii=False), mode, now, now,
                    ),
                )
                row = conn.execute('SELECT * FROM thread_relays WHERE id = ?', (rid,)).fetchone()
                created = self._row_to_thread_relay(row)
            self._after_write(thread_id=target)
            return created

    def get_thread_relay(self, relay_id: str) -> dict[str, Any] | None:
        """按主键查询单条接力规则。"""
        with self._lock, self._connect() as conn:
            row = conn.execute(
                'SELECT * FROM thread_relays WHERE id = ?', (str(relay_id or '').strip(),)
            ).fetchone()
            return self._row_to_thread_relay(row) if row else None

    def list_thread_relays(
        self,
        *,
        status: str | None = None,
        target_thread_id: str | None = None,
        watch_thread_id: str | None = None,
        limit: int = 200,
    ) -> list[dict[str, Any]]:
        """按更新时间倒序列出接力规则，支持状态/目标/盯守上游过滤。"""
        conds: list[str] = []
        params: list[Any] = []
        if status:
            conds.append('status = ?')
            params.append(str(status))
        if target_thread_id:
            conds.append('target_thread_id = ?')
            params.append(str(target_thread_id))
        sql = 'SELECT * FROM thread_relays'
        if conds:
            sql += ' WHERE ' + ' AND '.join(conds)
        sql += ' ORDER BY updated_at DESC'
        try:
            cap = int(limit)
        except (TypeError, ValueError):
            cap = 200
        with closing(self._reader()) as conn:
            rows = conn.execute(sql, params).fetchall()
        out: list[dict[str, Any]] = []
        wid_filter = str(watch_thread_id or '').strip()
        for row in rows:
            d = self._row_to_thread_relay(row)
            if wid_filter and wid_filter not in d['watch_thread_ids']:
                continue
            out.append(d)
            if cap > 0 and len(out) >= cap:
                break
        return out

    def update_thread_relay(self, relay_id: str, **fields: Any) -> dict[str, Any] | None:
        """按白名单字段更新接力规则并返回解码后的最新字典。"""
        rid = str(relay_id or '').strip()
        allowed = {
            'prompt', 'trigger_on', 'auto_accept_recommended', 'handoff_mode',
            'status', 'last_error', 'triggered_at', 'watch_thread_ids', 'attachments',
        }
        sets: list[str] = []
        vals: list[Any] = []
        attachment_value: str | None = None
        new_watch: list[str] | None = None
        for key, value in fields.items():
            if key not in allowed or value is None:
                continue
            if key == 'trigger_on':
                trig = str(value).strip()
                if trig not in self.RELAY_TRIGGER_ON_VALUES:
                    raise ValueError(f'trigger_on 仅支持 {self.RELAY_TRIGGER_ON_VALUES}')
                sets.append('trigger_on = ?')
                vals.append(trig)
            elif key == 'handoff_mode':
                mode = str(value).strip()
                if mode not in self.RELAY_HANDOFF_MODE_VALUES:
                    raise ValueError(f'handoff_mode 仅支持 {self.RELAY_HANDOFF_MODE_VALUES}')
                sets.append('handoff_mode = ?')
                vals.append(mode)
            elif key == 'auto_accept_recommended':
                sets.append('auto_accept_recommended = ?')
                vals.append(1 if value else 0)
            elif key == 'triggered_at':
                sets.append('triggered_at = ?')
                vals.append(float(value))
            elif key == 'watch_thread_ids':
                cleaned = self._clean_relay_watch_ids(value)
                if not cleaned:
                    raise ValueError('watch_thread_ids 去重清洗后不能为空')
                new_watch = cleaned
            elif key == 'attachments':
                if not isinstance(value, list) or not all(isinstance(item, dict) for item in value):
                    raise ValueError('attachments 必须是对象列表')
                attachment_value = json.dumps(value, ensure_ascii=False)
            elif key == 'status':
                status = str(value)
                sets.append('status = ?')
                vals.append(status)
                if status in ('failed', 'cancelled'):
                    # 终态失败/取消后无需继续占用接力租约，避免人工复位后长时间无法领取。
                    sets.extend(('lease_instance_id = ?', 'lease_until = ?'))
                    vals.extend(('', 0))
            else:  # prompt / last_error
                sets.append(f'{key} = ?')
                vals.append(str(value))
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                row = conn.execute('SELECT * FROM thread_relays WHERE id = ?', (rid,)).fetchone()
                if row is None:
                    return None
                if new_watch is not None:
                    # 更新盯守列表同样要做环校验；排除自身旧边避免误判。
                    if not conn.in_transaction:
                        conn.execute('BEGIN IMMEDIATE')
                    edges = self._waiting_relay_edges(conn)
                    if self._relay_cycle_detected(edges, str(row['target_thread_id']), new_watch, exclude_relay_id=rid):
                        raise ValueError('接力等待关系将形成有向环，已拒绝更新')
                    sets.append('watch_thread_ids_json = ?')
                    vals.append(json.dumps(new_watch, ensure_ascii=False))
                if attachment_value is not None:
                    sets.append('attachments_json = ?')
                    vals.append(attachment_value)
                if not sets:
                    return self._row_to_thread_relay(row)
                sets.append('updated_at = ?')
                vals.append(time.time())
                vals.append(rid)
                conn.execute(f"UPDATE thread_relays SET {', '.join(sets)} WHERE id = ?", vals)
                fresh = conn.execute('SELECT * FROM thread_relays WHERE id = ?', (rid,)).fetchone()
                updated = self._row_to_thread_relay(fresh) if fresh else None
            if updated is not None:
                self._after_write(thread_id=str(updated.get('target_thread_id') or ''))
            return updated

    def cancel_thread_relay(self, relay_id: str) -> dict[str, Any] | None:
        """取消接力规则：仅 waiting/blocked 状态允许置为 cancelled。"""
        rid = str(relay_id or '').strip()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                row = conn.execute('SELECT status FROM thread_relays WHERE id = ?', (rid,)).fetchone()
                if row is None or str(row['status']) not in ('waiting', 'blocked'):
                    return None
                conn.execute(
                    """
                    UPDATE thread_relays
                    SET status = 'cancelled', last_error = '', lease_instance_id = '', lease_until = 0, updated_at = ?
                    WHERE id = ?
                    """,
                    (time.time(), rid),
                )
                fresh = conn.execute('SELECT * FROM thread_relays WHERE id = ?', (rid,)).fetchone()
                cancelled = self._row_to_thread_relay(fresh) if fresh else None
            if cancelled is not None:
                self._after_write(thread_id=str(cancelled.get('target_thread_id') or ''))
            return cancelled

    def reset_relay_upstream_progress(self, watch_thread_id: str) -> list[dict[str, Any]]:
        """上游重新运行时回退其结束标记，返回所有受影响的 waiting/blocked 规则。"""
        wid = str(watch_thread_id or '').strip()
        if not wid:
            return []
        now = time.time()
        affected: list[dict[str, Any]] = []
        targets: set[str] = set()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                if not conn.in_transaction:
                    conn.execute('BEGIN IMMEDIATE')
                rows = conn.execute(
                    "SELECT * FROM thread_relays WHERE status IN ('waiting', 'blocked') ORDER BY updated_at DESC"
                ).fetchall()
                for row in rows:
                    watch_ids = self._decode_relay_id_list(row['watch_thread_ids_json'])
                    if wid not in watch_ids:
                        continue
                    completed = self._decode_relay_id_list(row['completed_ids_json'])
                    failed = self._decode_relay_id_list(row['failed_ids_json'])
                    if wid not in completed and wid not in failed:
                        continue
                    was_failed = wid in failed
                    completed = [item for item in completed if item != wid]
                    failed = [item for item in failed if item != wid]
                    restore = str(row['status']) == 'blocked' and was_failed and not failed
                    conn.execute(
                        """
                        UPDATE thread_relays
                        SET completed_ids_json = ?, failed_ids_json = ?, status = ?,
                            last_error = ?, lease_instance_id = '', lease_until = 0, updated_at = ?
                        WHERE id = ?
                        """,
                        (
                            json.dumps(completed, ensure_ascii=False),
                            json.dumps(failed, ensure_ascii=False),
                            'waiting' if restore else str(row['status']),
                            '' if restore else str(row['last_error'] or ''),
                            now, str(row['id']),
                        ),
                    )
                    fresh = conn.execute(
                        'SELECT * FROM thread_relays WHERE id = ?', (str(row['id']),)
                    ).fetchone()
                    if fresh:
                        relay = self._row_to_thread_relay(fresh)
                        affected.append(relay)
                        targets.add(str(relay.get('target_thread_id') or ''))
            # 接力摘要依附目标会话，目标线程的详情缓存也必须同步失效。
            for target_id in targets - {''}:
                self._after_write(thread_id=target_id)
        return affected

    def record_relay_upstream_outcome(self, watch_thread_id: str, outcome_status: str) -> list[dict[str, Any]]:
        """登记某上游会话的结束结果，推进所有盯守它的 waiting 接力规则。

        - outcome_status == 'done'：计入 completed_ids；
        - 其他（error/failed/interrupted/cancelled 等）：计入 failed_ids；
        - trigger_on='done' 且出现失败上游：规则转 blocked 并记录 last_error；
        - completed ∪ failed 覆盖全部盯守对象视为『已齐活』，保持 waiting 纳入
          返回列表，交由 claim_due_thread_relay 原子领取后再推进触发。
        """
        wid = str(watch_thread_id or '').strip()
        outcome = str(outcome_status or '').strip().lower()
        if not wid:
            return []
        done = outcome == 'done'
        now = time.time()
        touched = False
        results: list[dict[str, Any]] = []
        targets: set[str] = set()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                if not conn.in_transaction:
                    conn.execute('BEGIN IMMEDIATE')
                rows = conn.execute(
                    "SELECT * FROM thread_relays WHERE status IN ('waiting', 'blocked') ORDER BY updated_at DESC"
                ).fetchall()
                for row in rows:
                    watch_ids = self._decode_relay_id_list(row['watch_thread_ids_json'])
                    if wid not in watch_ids:
                        continue
                    completed = self._decode_relay_id_list(row['completed_ids_json'])
                    failed = self._decode_relay_id_list(row['failed_ids_json'])
                    bucket = completed if done else failed
                    other = failed if done else completed
                    # 两桶严格互斥：重跑成功/失败时先移出另一桶。
                    other[:] = [item for item in other if item != wid]
                    changed = wid not in bucket
                    if changed:
                        bucket.append(wid)
                    covered = (set(completed) | set(failed)) >= set(watch_ids)
                    restore = str(row['status']) == 'blocked' and done and not failed
                    status = str(row['status'])
                    last_error = str(row['last_error'] or '')
                    if restore:
                        # 唯一失败上游重跑成功，解除阻塞并清理旧租约/错误。
                        status, last_error = 'waiting', ''
                        changed = True
                    elif str(row['trigger_on']) == 'done' and failed:
                        status = 'blocked'
                        error_text = '上游会话未完成: ' + ', '.join(failed)
                        changed = changed or status != str(row['status']) or error_text != last_error
                        last_error = error_text
                    if changed:
                        conn.execute(
                            """
                            UPDATE thread_relays
                            SET completed_ids_json = ?, failed_ids_json = ?, status = ?,
                                last_error = ?, lease_instance_id = ?, lease_until = ?, updated_at = ?
                            WHERE id = ?
                            """,
                            (
                                json.dumps(completed, ensure_ascii=False),
                                json.dumps(failed, ensure_ascii=False), status, last_error,
                                '' if restore else str(row['lease_instance_id'] or ''),
                                0 if restore else float(row['lease_until'] or 0),
                                now, str(row['id']),
                            ),
                        )
                        fresh = conn.execute(
                            'SELECT * FROM thread_relays WHERE id = ?', (str(row['id']),)
                        ).fetchone()
                        targets.add(str(row['target_thread_id']))
                    else:
                        fresh = row
                    # 仅已齐活且可领取的规则返回给引擎，阻塞/进度变化由广播补足。
                    if fresh and covered and status == 'waiting':
                        results.append(self._row_to_thread_relay(fresh))
            for target_id in targets - {''}:
                self._after_write(thread_id=target_id)
        return results

    def claim_due_thread_relay(
        self,
        relay_id: str,
        instance_id: str,
        *,
        lease_sec: float = 120.0,
        now_ts: float | None = None,
    ) -> dict[str, Any] | None:
        """原子领取一条 waiting 接力规则：条件 UPDATE 写租约，防蓝绿双槽重复触发。

        仅当已齐活、无运行中上游、无有效运行租约且规则可领取时写入租约。
        """
        rid = str(relay_id or '').strip()
        inst = str(instance_id or '').strip()
        now = float(now_ts) if now_ts is not None else time.time()
        lease_until = now + max(1.0, float(lease_sec))
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                # 读取与领取置于同一写事务，避免两次校验之间上游状态变化。
                if not conn.in_transaction:
                    conn.execute('BEGIN IMMEDIATE')
                row = conn.execute(
                    "SELECT * FROM thread_relays WHERE id = ? AND status = 'waiting'", (rid,)
                ).fetchone()
                if row is None:
                    return None
                watch_ids = self._decode_relay_id_list(row['watch_thread_ids_json'])
                completed = set(self._decode_relay_id_list(row['completed_ids_json']))
                failed = set(self._decode_relay_id_list(row['failed_ids_json']))
                if not (completed | failed) >= set(watch_ids):
                    return None
                if str(row['trigger_on']) == 'done' and failed:
                    return None
                for wid in watch_ids:
                    thread = conn.execute(
                        'SELECT last_status FROM threads WHERE id = ?', (wid,)
                    ).fetchone()
                    if thread is not None and str(thread['last_status'] or '') == 'running':
                        return None
                has_leases = conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'active_run_leases'"
                ).fetchone()
                if has_leases and watch_ids:
                    # 租约表记录的是心跳 updated_at，按既有口径结合心跳时长与进程存活判断。
                    leases = conn.execute(
                        "SELECT * FROM active_run_leases WHERE thread_id IN (%s)"
                        % ','.join('?' for _ in watch_ids),
                        watch_ids,
                    ).fetchall()
                    if any(self._lease_live(lease, now, 120) for lease in leases):
                        return None
                cur = conn.execute(
                    """
                    UPDATE thread_relays
                    SET lease_instance_id = ?, lease_until = ?, updated_at = ?
                    WHERE id = ? AND status = 'waiting'
                      AND lease_until <= ?
                    """,
                    (inst, lease_until, now, rid, now),
                )
                if not cur.rowcount:
                    return None
                fresh = conn.execute('SELECT * FROM thread_relays WHERE id = ?', (rid,)).fetchone()
                claimed = self._row_to_thread_relay(fresh) if fresh else None
            if claimed is not None:
                self._after_write(thread_id=str(claimed.get('target_thread_id') or ''))
            return claimed

    def list_waiting_relay_summary_map(self) -> dict[str, dict[str, Any]]:
        """按目标会话汇总最新一条 waiting/blocked 接力规则，供侧栏徽标展示。"""
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                """
                SELECT * FROM thread_relays
                WHERE status IN ('waiting', 'blocked')
                ORDER BY updated_at DESC
                """
            ).fetchall()
        summary: dict[str, dict[str, Any]] = {}
        for row in rows:
            target = str(row['target_thread_id'])
            if target in summary:
                # 仅保留每个目标会话最新的一条规则。
                continue
            prompt = str(row['prompt'] or '')
            attachments = self._decode_relay_attachments(row['attachments_json'])
            summary[target] = {
                'relay_id': str(row['id']),
                'watch_thread_ids': self._decode_relay_id_list(row['watch_thread_ids_json']),
                'completed_ids': self._decode_relay_id_list(row['completed_ids_json']),
                'failed_ids': self._decode_relay_id_list(row['failed_ids_json']),
                'trigger_on': str(row['trigger_on']),
                'auto_accept_recommended': bool(row['auto_accept_recommended']),
                'status': str(row['status']),
                'prompt_preview': prompt[:80],
                'attachments': attachments,
                'attachment_count': len(attachments),
            }
        return summary

    def list_watched_auto_accept_thread_ids(self) -> set[str]:
        """返回被 waiting 且 auto_accept_recommended=1 的接力规则盯守的全部上游会话 ID。"""
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT watch_thread_ids_json FROM thread_relays "
                "WHERE status = 'waiting' AND auto_accept_recommended = 1"
            ).fetchall()
        watched: set[str] = set()
        for row in rows:
            watched.update(self._decode_relay_id_list(row['watch_thread_ids_json']))
        return watched

    # ===================== 长任务精细提醒（thread_reminders） =====================

    @staticmethod
    def _row_to_thread_reminder(row: sqlite3.Row) -> dict[str, Any]:
        """将提醒配置行转换为标准字典：布尔列转 bool。"""
        d = dict(row)
        d['push_when_done'] = bool(d.get('push_when_done'))
        return d

    def get_thread_reminder(self, thread_id: str) -> dict[str, Any] | None:
        """查询指定会话的精细提醒配置。"""
        tid = str(thread_id or '').strip()
        with self._lock, self._connect() as conn:
            row = conn.execute('SELECT * FROM thread_reminders WHERE thread_id = ?', (tid,)).fetchone()
            return self._row_to_thread_reminder(row) if row else None

    def set_thread_reminder(self, thread_id: str, **fields: Any) -> dict[str, Any]:
        """新建或更新会话精细提醒配置并返回最新字典；未提供的字段保持原值/默认值。"""
        tid = str(thread_id or '').strip()
        if not tid:
            raise ValueError('thread_id 不能为空')
        allowed = ('push_when_done', 'long_task_threshold_min', 'question_timeout_min')
        now = time.time()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                existing = conn.execute(
                    'SELECT * FROM thread_reminders WHERE thread_id = ?', (tid,)
                ).fetchone()
                if existing is None:
                    current: dict[str, Any] = {
                        'push_when_done': 0, 'long_task_threshold_min': 0, 'question_timeout_min': 0,
                    }
                else:
                    current = {k: existing[k] for k in allowed}
                for key in allowed:
                    if key not in fields or fields[key] is None:
                        continue
                    if key == 'push_when_done':
                        current[key] = 1 if fields[key] else 0
                    else:
                        try:
                            num = int(fields[key])
                        except (TypeError, ValueError) as exc:
                            raise ValueError(f'{key} 必须是整数') from exc
                        current[key] = max(0, num)
                conn.execute(
                    """
                    INSERT INTO thread_reminders (
                        thread_id, push_when_done, long_task_threshold_min, question_timeout_min, updated_at
                    ) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(thread_id) DO UPDATE SET
                        push_when_done = excluded.push_when_done,
                        long_task_threshold_min = excluded.long_task_threshold_min,
                        question_timeout_min = excluded.question_timeout_min,
                        updated_at = excluded.updated_at
                    """,
                    (
                        tid, current['push_when_done'],
                        current['long_task_threshold_min'], current['question_timeout_min'], now,
                    ),
                )
                row = conn.execute('SELECT * FROM thread_reminders WHERE thread_id = ?', (tid,)).fetchone()
                saved = self._row_to_thread_reminder(row)
            self._after_write(thread_id=tid)
            return saved

    def list_thread_reminders(self, *, push_when_done_only: bool = False) -> list[dict[str, Any]]:
        """列出提醒配置；push_when_done_only=True 时仅返回完成推送已开启的会话。"""
        sql = 'SELECT * FROM thread_reminders'
        if push_when_done_only:
            sql += ' WHERE push_when_done = 1'
        sql += ' ORDER BY updated_at DESC'
        with self._lock, self._connect() as conn:
            rows = conn.execute(sql).fetchall()
            return [self._row_to_thread_reminder(r) for r in rows]

    def consume_thread_push_when_done(self, thread_id: str) -> bool:
        """原子消费完成推送标志：置 0 并返回消费前是否为开启状态。"""
        tid = str(thread_id or '').strip()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                cur = conn.execute(
                    'UPDATE thread_reminders SET push_when_done = 0, updated_at = ? '
                    'WHERE thread_id = ? AND push_when_done = 1',
                    (time.time(), tid),
                )
                consumed = cur.rowcount > 0
            if consumed:
                self._after_write(thread_id=tid)
            return consumed

    def mark_thread_reminder_notified(
        self,
        thread_id: str,
        *,
        long_msg_id: int | None = None,
        question_key: str | None = None,
    ) -> None:
        """记录已提醒水位（长任务消息 ID / 追问通知键），避免重复打扰。"""
        tid = str(thread_id or '').strip()
        if not tid:
            return
        now = time.time()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                # 配置行尚不存在时先落一行默认配置，保证水位可写。
                conn.execute(
                    'INSERT OR IGNORE INTO thread_reminders (thread_id, updated_at) VALUES (?, ?)',
                    (tid, now),
                )
                sets: list[str] = []
                vals: list[Any] = []
                if long_msg_id is not None:
                    sets.append('last_long_notified_msg_id = ?')
                    vals.append(max(0, int(long_msg_id)))
                if question_key is not None:
                    sets.append('last_question_notified_key = ?')
                    vals.append(str(question_key))
                if sets:
                    sets.append('updated_at = ?')
                    vals.append(now)
                    vals.append(tid)
                    conn.execute(
                        f"UPDATE thread_reminders SET {', '.join(sets)} WHERE thread_id = ?", vals
                    )
            self._after_write(thread_id=tid)

    # ===================== Dot/Muse 个人管家层（7 张独立表） =====================

    @staticmethod
    def _decode_json_dict(raw: Any) -> dict[str, Any]:
        """解码 JSON 存储的对象字段；脏数据按空字典兜底。"""
        if raw is None or raw == '':
            return {}
        try:
            data = json.loads(raw)
        except (TypeError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    @staticmethod
    def _row_to_user_memory(row: sqlite3.Row) -> dict[str, Any]:
        """将长期记忆行转换为标准字典：布尔列转 bool。"""
        d = dict(row)
        d['pinned'] = bool(d.get('pinned'))
        d['enabled'] = bool(d.get('enabled'))
        return d

    @staticmethod
    def _row_to_action_approval(row: sqlite3.Row) -> dict[str, Any]:
        """将审批行转换为标准字典：payload_json 解码为 payload 对象。"""
        d = dict(row)
        d['payload'] = HubDatabase._decode_json_dict(d.pop('payload_json', '{}'))
        return d

    @staticmethod
    def _row_to_space(row: sqlite3.Row) -> dict[str, Any]:
        """将空间行转换为标准字典：meta_json 解码为 meta 对象、布尔列转 bool。"""
        d = dict(row)
        d['meta'] = HubDatabase._decode_json_dict(d.pop('meta_json', '{}'))
        d['pinned'] = bool(d.get('pinned'))
        d['archived'] = bool(d.get('archived'))
        return d

    @staticmethod
    def _row_to_space_card(row: sqlite3.Row) -> dict[str, Any]:
        """将空间卡片行转换为标准字典：data_json 解码为 data 对象。"""
        d = dict(row)
        d['data'] = HubDatabase._decode_json_dict(d.pop('data_json', '{}'))
        d['pinned'] = bool(d.get('pinned'))
        return d

    @staticmethod
    def _row_to_event_trigger(row: sqlite3.Row) -> dict[str, Any]:
        """将事件触发器行转换为标准字典：config/state JSON 解码为对象、布尔列转 bool。"""
        d = dict(row)
        d['config'] = HubDatabase._decode_json_dict(d.pop('config_json', '{}'))
        d['state'] = HubDatabase._decode_json_dict(d.pop('state_json', '{}'))
        d['enabled'] = bool(d.get('enabled'))
        d['require_approval_for_writes'] = bool(d.get('require_approval_for_writes'))
        return d

    @staticmethod
    def _row_to_event_run(row: sqlite3.Row) -> dict[str, Any]:
        """将事件执行记录行转换为标准字典（无 JSON/布尔列）。"""
        return dict(row)

    # ---------- 长期记忆（user_memories） ----------

    def create_user_memory(
        self,
        content: str,
        *,
        scope: str = 'global',
        scope_id: str = '',
        category: str = 'preference',
        title: str = '',
        source_thread_id: str = '',
        confidence: float = 1.0,
        pinned: bool = False,
        enabled: bool = True,
        memory_id: str | None = None,
    ) -> dict[str, Any]:
        """新建一条长期记忆并返回解码后的完整字典。"""
        text = str(content or '').strip()
        if not text:
            raise ValueError('content 不能为空')
        mid = str(memory_id or uuid.uuid4().hex[:16]).strip()
        now = time.time()
        try:
            conf = float(confidence)
        except (TypeError, ValueError) as exc:
            raise ValueError('confidence 必须是数值') from exc
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO user_memories (
                        id, scope, scope_id, category, title, content, source_thread_id,
                        confidence, pinned, enabled, use_count, last_used_at, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
                    """,
                    (
                        mid, str(scope or 'global'), str(scope_id or ''), str(category or 'preference'),
                        str(title or ''), text, str(source_thread_id or ''), conf,
                        1 if pinned else 0, 1 if enabled else 0, now, now,
                    ),
                )
                row = conn.execute('SELECT * FROM user_memories WHERE id = ?', (mid,)).fetchone()
                created = self._row_to_user_memory(row)
            self._after_write()
            return created

    def get_user_memory(self, memory_id: str) -> dict[str, Any] | None:
        """按主键查询单条长期记忆。"""
        with self._lock, self._connect() as conn:
            row = conn.execute(
                'SELECT * FROM user_memories WHERE id = ?', (str(memory_id or '').strip(),)
            ).fetchone()
            return self._row_to_user_memory(row) if row else None

    def list_user_memories(
        self,
        *,
        scope: str | None = None,
        scope_id: str | None = None,
        category: str | None = None,
        enabled: bool | None = None,
        enabled_only: bool | None = None,
        query: str = '',
        limit: int = 200,
    ) -> list[dict[str, Any]]:
        """按置顶优先、更新时间倒序列出长期记忆，支持维度过滤。

        - enabled_only 为兼容参数：True 等价于 enabled=True；False 表示
          不过滤启用态（与 memory_core 假桩契约一致，用于去重时取全量），
          与 enabled 同时提供时以 enabled_only 为准；
        - query 非空时对 title / content 做模糊包含过滤。
        """
        # 兼容 enabled_only 命名：False 语义为「不过滤」而非「只看禁用」。
        if enabled_only is not None:
            enabled = True if enabled_only else None
        conds: list[str] = []
        params: list[Any] = []
        if scope:
            conds.append('scope = ?')
            params.append(str(scope))
        if scope_id is not None:
            conds.append('scope_id = ?')
            params.append(str(scope_id))
        if category:
            conds.append('category = ?')
            params.append(str(category))
        if enabled is not None:
            conds.append('enabled = ?')
            params.append(1 if enabled else 0)
        if query:
            # LIKE 通配符转义，防止用户输入 %/_ 造成全表通配。
            escaped = (str(query).replace('\\', '\\\\')
                       .replace('%', '\\%').replace('_', '\\_'))
            conds.append("(title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')")
            params.extend([f'%{escaped}%', f'%{escaped}%'])
        sql = 'SELECT * FROM user_memories'
        if conds:
            sql += ' WHERE ' + ' AND '.join(conds)
        sql += ' ORDER BY pinned DESC, updated_at DESC'
        try:
            cap = int(limit)
        except (TypeError, ValueError):
            cap = 200
        with self._lock, self._connect() as conn:
            rows = conn.execute(sql, params).fetchall()
        out = [self._row_to_user_memory(r) for r in rows]
        return out if cap <= 0 else out[:cap]

    def update_user_memory(self, memory_id: str, **fields: Any) -> dict[str, Any] | None:
        """按白名单字段更新长期记忆并返回解码后的最新字典。"""
        mid = str(memory_id or '').strip()
        allowed = {
            'scope', 'scope_id', 'category', 'title', 'content', 'source_thread_id',
            'confidence', 'pinned', 'enabled',
        }
        sets: list[str] = []
        vals: list[Any] = []
        for key, value in fields.items():
            if key not in allowed or value is None:
                continue
            if key in ('pinned', 'enabled'):
                sets.append(f'{key} = ?')
                vals.append(1 if value else 0)
            elif key == 'confidence':
                sets.append('confidence = ?')
                vals.append(float(value))
            else:
                sets.append(f'{key} = ?')
                vals.append(str(value))
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                row = conn.execute('SELECT * FROM user_memories WHERE id = ?', (mid,)).fetchone()
                if row is None:
                    return None
                if not sets:
                    return self._row_to_user_memory(row)
                sets.append('updated_at = ?')
                vals.append(time.time())
                vals.append(mid)
                conn.execute(f"UPDATE user_memories SET {', '.join(sets)} WHERE id = ?", vals)
                fresh = conn.execute('SELECT * FROM user_memories WHERE id = ?', (mid,)).fetchone()
                updated = self._row_to_user_memory(fresh) if fresh else None
            if updated is not None:
                self._after_write()
            return updated

    def delete_user_memory(self, memory_id: str) -> bool:
        """删除单条长期记忆。"""
        mid = str(memory_id or '').strip()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                deleted = conn.execute(
                    'DELETE FROM user_memories WHERE id = ?', (mid,)
                ).rowcount > 0
            if deleted:
                self._after_write()
            return deleted

    def touch_user_memories(self, memory_ids: Any, *, now_ts: float | None = None) -> int:
        """批量登记记忆使用：use_count 自增并刷新 last_used_at，返回实际命中的行数。"""
        items = memory_ids if isinstance(memory_ids, (list, tuple, set)) else [memory_ids]
        seen: set[str] = set()
        ids: list[str] = []
        for item in items:
            mid = str(item or '').strip()
            if mid and mid not in seen:
                seen.add(mid)
                ids.append(mid)
        if not ids:
            return 0
        now = float(now_ts) if now_ts is not None else time.time()
        marks = ','.join('?' * len(ids))
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                touched = conn.execute(
                    f'UPDATE user_memories SET use_count = use_count + 1, last_used_at = ? '
                    f'WHERE id IN ({marks})',
                    [now] + ids,
                ).rowcount
            if touched:
                self._after_write()
            return touched

    # ---------- 动作审批（action_approvals） ----------

    APPROVAL_DECISION_VALUES = ('approved', 'rejected')

    def _resolve_action_approval_id(self, conn: sqlite3.Connection, ref: str) -> str | None:
        """解析审批引用：支持完整 id 或不区分大小写的 short_code。"""
        key = str(ref or '').strip()
        if not key:
            return None
        row = conn.execute(
            'SELECT id FROM action_approvals WHERE id = ? OR UPPER(short_code) = UPPER(?)',
            (key, key),
        ).fetchone()
        return str(row['id']) if row else None

    def _next_action_short_code(self, conn: sqlite3.Connection) -> str:
        """生成未冲突的 A+4 位随机审批短码；极端耗尽后按序号兜底扫描。"""
        for _ in range(64):
            digits = int(uuid.uuid4().hex[:6], 16) % 10000
            code = f'A{digits:04d}'
            row = conn.execute(
                'SELECT 1 FROM action_approvals WHERE short_code = ?', (code,)
            ).fetchone()
            if row is None:
                return code
        for seq in range(10000):
            code = f'A{seq:04d}'
            row = conn.execute(
                'SELECT 1 FROM action_approvals WHERE short_code = ?', (code,)
            ).fetchone()
            if row is None:
                return code
        raise ValueError('审批短码空间已耗尽')

    def create_action_approval(
        self,
        action_type: str,
        title: str,
        *,
        short_code: str = '',
        thread_id: str = '',
        space_id: str = '',
        source_kind: str = 'chat',
        risk_level: str = 'high',
        summary: str = '',
        payload: dict[str, Any] | None = None,
        expires_at: float = 0,
        approval_id: str | None = None,
    ) -> dict[str, Any]:
        """新建一条高危动作审批并返回解码后的完整字典。

        未显式提供 short_code 时自动生成 A+4 位随机短码，并在同一写事务内查重保证不冲突。
        """
        atype = str(action_type or '').strip()
        if not atype:
            raise ValueError('action_type 不能为空')
        atitle = str(title or '').strip()
        if not atitle:
            raise ValueError('title 不能为空')
        aid = str(approval_id or uuid.uuid4().hex[:16]).strip()
        now = time.time()
        payload_json = json.dumps(payload if isinstance(payload, dict) else {}, ensure_ascii=False)
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                if not conn.in_transaction:
                    conn.execute('BEGIN IMMEDIATE')
                code = str(short_code or '').strip()
                if code:
                    # 自定义短码同样查重，避免短路检索时出现二义。
                    dup = conn.execute(
                        'SELECT 1 FROM action_approvals WHERE short_code = ?', (code,)
                    ).fetchone()
                    if dup is not None:
                        raise ValueError(f'审批短码 {code} 已存在')
                else:
                    code = self._next_action_short_code(conn)
                conn.execute(
                    """
                    INSERT INTO action_approvals (
                        id, short_code, thread_id, space_id, source_kind, action_type,
                        risk_level, title, summary, payload_json, status, expires_at,
                        created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
                    """,
                    (
                        aid, code, str(thread_id or ''), str(space_id or ''),
                        str(source_kind or 'chat'), atype, str(risk_level or 'high'),
                        atitle, str(summary or ''), payload_json, float(expires_at), now, now,
                    ),
                )
                row = conn.execute('SELECT * FROM action_approvals WHERE id = ?', (aid,)).fetchone()
                created = self._row_to_action_approval(row)
            self._after_write()
            return created

    def get_action_approval(self, ref: str) -> dict[str, Any] | None:
        """按完整 id 或不区分大小写的 short_code 查询单条审批。"""
        with closing(self._reader()) as conn:
            aid = self._resolve_action_approval_id(conn, str(ref or ''))
            if aid is None:
                return None
            row = conn.execute('SELECT * FROM action_approvals WHERE id = ?', (aid,)).fetchone()
            return self._row_to_action_approval(row) if row else None

    def list_action_approvals(
        self,
        *,
        status: str | None = None,
        thread_id: str | None = None,
        space_id: str | None = None,
        limit: int = 200,
    ) -> list[dict[str, Any]]:
        """按创建时间倒序列出审批，支持状态/会话/空间过滤。"""
        conds: list[str] = []
        params: list[Any] = []
        if status:
            conds.append('status = ?')
            params.append(str(status))
        if thread_id:
            conds.append('thread_id = ?')
            params.append(str(thread_id))
        if space_id:
            conds.append('space_id = ?')
            params.append(str(space_id))
        sql = 'SELECT * FROM action_approvals'
        if conds:
            sql += ' WHERE ' + ' AND '.join(conds)
        sql += ' ORDER BY created_at DESC'
        try:
            cap = int(limit)
        except (TypeError, ValueError):
            cap = 200
        with closing(self._reader()) as conn:
            rows = conn.execute(sql, params).fetchall()
        out = [self._row_to_action_approval(r) for r in rows]
        return out if cap <= 0 else out[:cap]

    def count_pending_action_approvals(self, *, space_id: str | None = None) -> int:
        """统计待审批数量；提供 space_id 时仅统计该空间。"""
        sql = "SELECT COUNT(*) AS c FROM action_approvals WHERE status = 'pending'"
        params: list[Any] = []
        if space_id:
            sql += ' AND space_id = ?'
            params.append(str(space_id))
        with self._lock, self._connect() as conn:
            row = conn.execute(sql, params).fetchone()
            return int(row['c']) if row else 0

    def decide_action_approval(
        self,
        ref: str,
        decision: str,
        *,
        decision_channel: str = '',
        decision_note: str = '',
    ) -> tuple[dict[str, Any] | None, bool]:
        """原子裁决审批：仅当 status='pending' 时允许流转，防双通道重复决策。

        返回 (最新记录, 是否本次发生变更)；记录不存在时返回 (None, False)。
        """
        dec = str(decision or '').strip().lower()
        if dec not in self.APPROVAL_DECISION_VALUES:
            raise ValueError(f'decision 仅支持 {self.APPROVAL_DECISION_VALUES}')
        now = time.time()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                aid = self._resolve_action_approval_id(conn, str(ref or ''))
                if aid is None:
                    return (None, False)
                cur = conn.execute(
                    """
                    UPDATE action_approvals
                    SET status = ?, decision_channel = ?, decision_note = ?,
                        decided_at = ?, updated_at = ?
                    WHERE id = ? AND status = 'pending'
                    """,
                    (dec, str(decision_channel or ''), str(decision_note or ''), now, now, aid),
                )
                changed = cur.rowcount > 0
                row = conn.execute('SELECT * FROM action_approvals WHERE id = ?', (aid,)).fetchone()
                record = self._row_to_action_approval(row) if row else None
            if changed:
                self._after_write()
            return (record, changed)

    def mark_action_approval_executed(
        self, ref: str, *, status: str | None = None, result_summary: str = ''
    ) -> dict[str, Any] | None:
        """登记审批对应动作的执行结果：写入 executed_at 与 result_summary。

        status 可选传 'executed' / 'failed' 同步更新状态列；缺省（None）时
        保持既有状态不变（兼容旧调用语义：仅登记执行痕迹，状态维持 approved）。
        """
        st = str(status or '').strip().lower()
        if st and st not in ('executed', 'failed'):
            raise ValueError("status 仅支持 'executed' 或 'failed'")
        now = time.time()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                aid = self._resolve_action_approval_id(conn, str(ref or ''))
                if aid is None:
                    return None
                if st:
                    conn.execute(
                        'UPDATE action_approvals SET status = ?, executed_at = ?, '
                        'result_summary = ?, updated_at = ? WHERE id = ?',
                        (st, now, str(result_summary or ''), now, aid),
                    )
                else:
                    conn.execute(
                        'UPDATE action_approvals SET executed_at = ?, result_summary = ?, '
                        'updated_at = ? WHERE id = ?',
                        (now, str(result_summary or ''), now, aid),
                    )
                row = conn.execute('SELECT * FROM action_approvals WHERE id = ?', (aid,)).fetchone()
                record = self._row_to_action_approval(row) if row else None
            if record is not None:
                self._after_write()
            return record

    def expire_stale_action_approvals(self, *, now_ts: float | None = None) -> int:
        """把已过期仍 pending 的审批批量置为 expired，返回过期数量。"""
        now = float(now_ts) if now_ts is not None else time.time()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                expired = conn.execute(
                    "UPDATE action_approvals SET status = 'expired', updated_at = ? "
                    "WHERE status = 'pending' AND expires_at > 0 AND expires_at <= ?",
                    (now, now),
                ).rowcount
            if expired:
                self._after_write()
            return expired

    # ---------- 空间（spaces / space_cards / space_threads） ----------

    def create_space(
        self,
        name: str,
        *,
        icon: str = 'compass',
        color_token: str = 'blue',
        description: str = '',
        goal: str = '',
        workspace_dir: str = '',
        default_engine: str = '',
        default_model: str = '',
        pinned: bool = False,
        sort_order: int = 0,
        meta: dict[str, Any] | None = None,
        space_id: str | None = None,
    ) -> dict[str, Any]:
        """新建空间并返回解码后的完整字典。"""
        name = str(name or '').strip()
        if not name:
            raise ValueError('name 不能为空')
        sid = str(space_id or uuid.uuid4().hex[:16]).strip()
        now = time.time()
        meta_json = json.dumps(meta if isinstance(meta, dict) else {}, ensure_ascii=False)
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO spaces (
                        id, name, icon, color_token, description, goal, workspace_dir,
                        default_engine, default_model, pinned, archived, sort_order,
                        meta_json, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
                    """,
                    (
                        sid, name, str(icon or 'compass'), str(color_token or 'blue'),
                        str(description or ''), str(goal or ''), str(workspace_dir or ''),
                        str(default_engine or ''), str(default_model or ''),
                        1 if pinned else 0, int(sort_order), meta_json, now, now,
                    ),
                )
                row = conn.execute('SELECT * FROM spaces WHERE id = ?', (sid,)).fetchone()
                created = self._row_to_space(row)
            self._after_write()
            return created

    def get_space(self, space_id: str) -> dict[str, Any] | None:
        """按主键查询单个空间。"""
        with self._lock, self._connect() as conn:
            row = conn.execute(
                'SELECT * FROM spaces WHERE id = ?', (str(space_id or '').strip(),)
            ).fetchone()
            return self._row_to_space(row) if row else None

    def list_spaces(self, *, include_archived: bool = False, limit: int = 500) -> list[dict[str, Any]]:
        """列出空间：置顶优先、sort_order 升序，默认排除已归档。"""
        sql = 'SELECT * FROM spaces'
        if not include_archived:
            sql += ' WHERE archived = 0'
        sql += ' ORDER BY pinned DESC, sort_order ASC, updated_at DESC'
        try:
            cap = int(limit)
        except (TypeError, ValueError):
            cap = 500
        with self._lock, self._connect() as conn:
            rows = conn.execute(sql).fetchall()
        out = [self._row_to_space(r) for r in rows]
        return out if cap <= 0 else out[:cap]

    def update_space(self, space_id: str, **fields: Any) -> dict[str, Any] | None:
        """按白名单字段更新空间并返回解码后的最新字典。"""
        sid = str(space_id or '').strip()
        allowed = {
            'name', 'icon', 'color_token', 'description', 'goal', 'workspace_dir',
            'default_engine', 'default_model', 'pinned', 'archived', 'sort_order', 'meta',
        }
        sets: list[str] = []
        vals: list[Any] = []
        for key, value in fields.items():
            if key not in allowed or value is None:
                continue
            if key in ('pinned', 'archived'):
                sets.append(f'{key} = ?')
                vals.append(1 if value else 0)
            elif key == 'sort_order':
                sets.append('sort_order = ?')
                vals.append(int(value))
            elif key == 'meta':
                sets.append('meta_json = ?')
                vals.append(json.dumps(value if isinstance(value, dict) else {}, ensure_ascii=False))
            else:
                sets.append(f'{key} = ?')
                vals.append(str(value))
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                row = conn.execute('SELECT * FROM spaces WHERE id = ?', (sid,)).fetchone()
                if row is None:
                    return None
                if not sets:
                    return self._row_to_space(row)
                sets.append('updated_at = ?')
                vals.append(time.time())
                vals.append(sid)
                conn.execute(f"UPDATE spaces SET {', '.join(sets)} WHERE id = ?", vals)
                fresh = conn.execute('SELECT * FROM spaces WHERE id = ?', (sid,)).fetchone()
                updated = self._row_to_space(fresh) if fresh else None
            if updated is not None:
                self._after_write()
            return updated

    def delete_space(self, space_id: str) -> bool:
        """删除空间并级联清理其卡片与空间-会话绑定。"""
        sid = str(space_id or '').strip()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                deleted = conn.execute('DELETE FROM spaces WHERE id = ?', (sid,)).rowcount > 0
                if deleted:
                    conn.execute('DELETE FROM space_cards WHERE space_id = ?', (sid,))
                    conn.execute('DELETE FROM space_threads WHERE space_id = ?', (sid,))
            if deleted:
                self._after_write()
            return deleted

    def create_space_card(
        self,
        space_id: str,
        title: str,
        *,
        card_type: str = 'status',
        subtitle: str = '',
        data: dict[str, Any] | None = None,
        refresh_source: str = 'manual',
        refresh_ref_id: str = '',
        sort_order: int = 0,
        pinned: bool = False,
        card_id: str | None = None,
    ) -> dict[str, Any]:
        """在空间内新建一张卡片并返回解码后的完整字典。"""
        sid = str(space_id or '').strip()
        if not sid:
            raise ValueError('space_id 不能为空')
        ctitle = str(title or '').strip()
        if not ctitle:
            raise ValueError('title 不能为空')
        cid = str(card_id or uuid.uuid4().hex[:16]).strip()
        now = time.time()
        data_json = json.dumps(data if isinstance(data, dict) else {}, ensure_ascii=False)
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO space_cards (
                        id, space_id, card_type, title, subtitle, data_json,
                        refresh_source, refresh_ref_id, sort_order, pinned,
                        last_refreshed_at, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
                    """,
                    (
                        cid, sid, str(card_type or 'status'), ctitle, str(subtitle or ''),
                        data_json, str(refresh_source or 'manual'), str(refresh_ref_id or ''),
                        int(sort_order), 1 if pinned else 0, now, now,
                    ),
                )
                row = conn.execute('SELECT * FROM space_cards WHERE id = ?', (cid,)).fetchone()
                created = self._row_to_space_card(row)
            self._after_write()
            return created

    def get_space_card(self, card_id: str) -> dict[str, Any] | None:
        """按主键查询单张卡片。"""
        with self._lock, self._connect() as conn:
            row = conn.execute(
                'SELECT * FROM space_cards WHERE id = ?', (str(card_id or '').strip(),)
            ).fetchone()
            return self._row_to_space_card(row) if row else None

    def list_space_cards(self, space_id: str, *, limit: int = 500) -> list[dict[str, Any]]:
        """列出指定空间的卡片：置顶优先、sort_order 升序。"""
        try:
            cap = int(limit)
        except (TypeError, ValueError):
            cap = 500
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                'SELECT * FROM space_cards WHERE space_id = ? '
                'ORDER BY pinned DESC, sort_order ASC, created_at DESC',
                (str(space_id or '').strip(),),
            ).fetchall()
        out = [self._row_to_space_card(r) for r in rows]
        return out if cap <= 0 else out[:cap]

    def update_space_card(self, card_id: str, **fields: Any) -> dict[str, Any] | None:
        """按白名单字段更新卡片并返回解码后的最新字典。"""
        cid = str(card_id or '').strip()
        allowed = {
            'title', 'subtitle', 'data', 'refresh_source', 'refresh_ref_id',
            'sort_order', 'pinned', 'last_refreshed_at',
        }
        sets: list[str] = []
        vals: list[Any] = []
        for key, value in fields.items():
            if key not in allowed or value is None:
                continue
            if key == 'pinned':
                sets.append('pinned = ?')
                vals.append(1 if value else 0)
            elif key == 'sort_order':
                sets.append('sort_order = ?')
                vals.append(int(value))
            elif key == 'last_refreshed_at':
                sets.append('last_refreshed_at = ?')
                vals.append(float(value))
            elif key == 'data':
                sets.append('data_json = ?')
                vals.append(json.dumps(value if isinstance(value, dict) else {}, ensure_ascii=False))
            else:
                sets.append(f'{key} = ?')
                vals.append(str(value))
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                row = conn.execute('SELECT * FROM space_cards WHERE id = ?', (cid,)).fetchone()
                if row is None:
                    return None
                if not sets:
                    return self._row_to_space_card(row)
                sets.append('updated_at = ?')
                vals.append(time.time())
                vals.append(cid)
                conn.execute(f"UPDATE space_cards SET {', '.join(sets)} WHERE id = ?", vals)
                fresh = conn.execute('SELECT * FROM space_cards WHERE id = ?', (cid,)).fetchone()
                updated = self._row_to_space_card(fresh) if fresh else None
            if updated is not None:
                self._after_write()
            return updated

    def delete_space_card(self, card_id: str) -> bool:
        """删除单张卡片。"""
        cid = str(card_id or '').strip()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                deleted = conn.execute(
                    'DELETE FROM space_cards WHERE id = ?', (cid,)
                ).rowcount > 0
            if deleted:
                self._after_write()
            return deleted

    def bind_thread_to_space(self, space_id: str, thread_id: str) -> bool:
        """把会话绑定到空间；重复绑定幂等返回 False。"""
        sid = str(space_id or '').strip()
        tid = str(thread_id or '').strip()
        if not sid or not tid:
            raise ValueError('space_id 与 thread_id 不能为空')
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                bound = conn.execute(
                    'INSERT OR IGNORE INTO space_threads (space_id, thread_id, created_at) '
                    'VALUES (?, ?, ?)',
                    (sid, tid, time.time()),
                ).rowcount > 0
            if bound:
                self._after_write()
            return bound

    def unbind_thread_from_space(self, space_id: str, thread_id: str) -> bool:
        """解除会话与空间的绑定；不存在时返回 False。"""
        sid = str(space_id or '').strip()
        tid = str(thread_id or '').strip()
        if not sid or not tid:
            raise ValueError('space_id 与 thread_id 不能为空')
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                unbound = conn.execute(
                    'DELETE FROM space_threads WHERE space_id = ? AND thread_id = ?',
                    (sid, tid),
                ).rowcount > 0
            if unbound:
                self._after_write()
            return unbound

    def list_space_thread_ids(self, space_id: str) -> list[str]:
        """列出空间绑定的全部会话 ID，按绑定时间升序。"""
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                'SELECT thread_id FROM space_threads WHERE space_id = ? ORDER BY created_at ASC',
                (str(space_id or '').strip(),),
            ).fetchall()
        return [str(r['thread_id']) for r in rows]

    def list_thread_space_ids(self, thread_id: str) -> list[str]:
        """列出会话被绑定的全部空间 ID，按绑定时间升序。"""
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                'SELECT space_id FROM space_threads WHERE thread_id = ? ORDER BY created_at ASC',
                (str(thread_id or '').strip(),),
            ).fetchall()
        return [str(r['space_id']) for r in rows]

    # ---------- 事件触发器（event_triggers / event_runs） ----------

    def create_event_trigger(
        self,
        name: str,
        trigger_type: str,
        *,
        space_id: str = '',
        enabled: bool = True,
        config: dict[str, Any] | None = None,
        prompt_template: str = '',
        target_thread_id: str = '',
        thread_mode: str = 'reuse',
        engine: str = '',
        model: str = '',
        permission_mode: str = 'plan',
        require_approval_for_writes: bool = True,
        poll_interval_sec: int = 300,
        trigger_id: str | None = None,
    ) -> dict[str, Any]:
        """新建事件触发器并返回解码后的完整字典。"""
        tname = str(name or '').strip()
        if not tname:
            raise ValueError('name 不能为空')
        ttype = str(trigger_type or '').strip()
        if not ttype:
            raise ValueError('trigger_type 不能为空')
        tid = str(trigger_id or uuid.uuid4().hex[:16]).strip()
        now = time.time()
        config_json = json.dumps(config if isinstance(config, dict) else {}, ensure_ascii=False)
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO event_triggers (
                        id, name, space_id, trigger_type, enabled, config_json,
                        prompt_template, target_thread_id, thread_mode, engine, model,
                        permission_mode, require_approval_for_writes, poll_interval_sec,
                        state_json, lease_owner, lease_until, last_checked_at,
                        last_triggered_at, last_status, last_error, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', '', 0, 0, 0, 'idle', '', ?, ?)
                    """,
                    (
                        tid, tname, str(space_id or ''), ttype, 1 if enabled else 0, config_json,
                        str(prompt_template or ''), str(target_thread_id or ''),
                        str(thread_mode or 'reuse'), str(engine or ''), str(model or ''),
                        str(permission_mode or 'plan'), 1 if require_approval_for_writes else 0,
                        max(1, int(poll_interval_sec)), now, now,
                    ),
                )
                row = conn.execute('SELECT * FROM event_triggers WHERE id = ?', (tid,)).fetchone()
                created = self._row_to_event_trigger(row)
            self._after_write()
            return created

    def get_event_trigger(self, trigger_id: str) -> dict[str, Any] | None:
        """按主键查询单个事件触发器。"""
        with self._lock, self._connect() as conn:
            row = conn.execute(
                'SELECT * FROM event_triggers WHERE id = ?', (str(trigger_id or '').strip(),)
            ).fetchone()
            return self._row_to_event_trigger(row) if row else None

    def list_event_triggers(
        self,
        *,
        space_id: str | None = None,
        trigger_type: str | None = None,
        enabled: bool | None = None,
        limit: int = 500,
    ) -> list[dict[str, Any]]:
        """按更新时间倒序列出事件触发器，支持空间/类型/启用态过滤。"""
        conds: list[str] = []
        params: list[Any] = []
        if space_id:
            conds.append('space_id = ?')
            params.append(str(space_id))
        if trigger_type:
            conds.append('trigger_type = ?')
            params.append(str(trigger_type))
        if enabled is not None:
            conds.append('enabled = ?')
            params.append(1 if enabled else 0)
        sql = 'SELECT * FROM event_triggers'
        if conds:
            sql += ' WHERE ' + ' AND '.join(conds)
        sql += ' ORDER BY updated_at DESC'
        try:
            cap = int(limit)
        except (TypeError, ValueError):
            cap = 500
        with self._lock, self._connect() as conn:
            rows = conn.execute(sql, params).fetchall()
        out = [self._row_to_event_trigger(r) for r in rows]
        return out if cap <= 0 else out[:cap]

    def update_event_trigger(self, trigger_id: str, **fields: Any) -> dict[str, Any] | None:
        """按白名单字段更新事件触发器并返回解码后的最新字典。"""
        tid = str(trigger_id or '').strip()
        allowed = {
            'name', 'space_id', 'trigger_type', 'enabled', 'config', 'prompt_template',
            'target_thread_id', 'thread_mode', 'engine', 'model', 'permission_mode',
            'require_approval_for_writes', 'poll_interval_sec', 'state',
            'last_checked_at', 'last_triggered_at', 'last_status', 'last_error',
        }
        sets: list[str] = []
        vals: list[Any] = []
        for key, value in fields.items():
            if key not in allowed or value is None:
                continue
            if key in ('enabled', 'require_approval_for_writes'):
                sets.append(f'{key} = ?')
                vals.append(1 if value else 0)
            elif key == 'poll_interval_sec':
                sets.append('poll_interval_sec = ?')
                vals.append(max(1, int(value)))
            elif key in ('last_checked_at', 'last_triggered_at'):
                sets.append(f'{key} = ?')
                vals.append(float(value))
            elif key == 'config':
                sets.append('config_json = ?')
                vals.append(json.dumps(value if isinstance(value, dict) else {}, ensure_ascii=False))
            elif key == 'state':
                sets.append('state_json = ?')
                vals.append(json.dumps(value if isinstance(value, dict) else {}, ensure_ascii=False))
            else:
                sets.append(f'{key} = ?')
                vals.append(str(value))
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                row = conn.execute('SELECT * FROM event_triggers WHERE id = ?', (tid,)).fetchone()
                if row is None:
                    return None
                if not sets:
                    return self._row_to_event_trigger(row)
                sets.append('updated_at = ?')
                vals.append(time.time())
                vals.append(tid)
                conn.execute(f"UPDATE event_triggers SET {', '.join(sets)} WHERE id = ?", vals)
                fresh = conn.execute('SELECT * FROM event_triggers WHERE id = ?', (tid,)).fetchone()
                updated = self._row_to_event_trigger(fresh) if fresh else None
            if updated is not None:
                self._after_write()
            return updated

    def delete_event_trigger(self, trigger_id: str) -> bool:
        """删除事件触发器并级联清理其执行记录。"""
        tid = str(trigger_id or '').strip()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                deleted = conn.execute(
                    'DELETE FROM event_triggers WHERE id = ?', (tid,)
                ).rowcount > 0
                if deleted:
                    conn.execute('DELETE FROM event_runs WHERE trigger_id = ?', (tid,))
            if deleted:
                self._after_write()
            return deleted

    def claim_due_event_triggers(
        self,
        instance_id: str,
        *,
        now_ts: float | None = None,
        lease_sec: float = 900.0,
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        """原子领取到期的 enabled 轮询触发器，写入租约防蓝绿双槽重复触发。

        到期判定：lease_until <= now 且 last_checked_at + poll_interval_sec <= now。
        轮询型类型覆盖 'poll'（既有约定）与 'email_imap' / 'web_watch'
        （event_connectors 引擎实际创建的轮询触发器类型）。
        整个候选筛选与逐条条件更新放在同一 BEGIN IMMEDIATE 事务内完成。
        """
        inst = str(instance_id or '').strip()
        if not inst:
            raise ValueError('instance_id 不能为空')
        now = float(now_ts) if now_ts is not None else time.time()
        lease_until = now + max(1.0, float(lease_sec))
        try:
            cap = max(1, int(limit))
        except (TypeError, ValueError):
            cap = 20
        claimed: list[dict[str, Any]] = []
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                if not conn.in_transaction:
                    conn.execute('BEGIN IMMEDIATE')
                rows = conn.execute(
                    """
                    SELECT id FROM event_triggers
                    WHERE enabled = 1
                      AND trigger_type IN ('poll', 'email_imap', 'web_watch')
                      AND lease_until <= ?
                      AND (last_checked_at + poll_interval_sec) <= ?
                    ORDER BY last_checked_at ASC
                    LIMIT ?
                    """,
                    (now, now, cap),
                ).fetchall()
                for row in rows:
                    # 条件更新与候选筛选条件一致，确保领取的原子性与互斥。
                    cur = conn.execute(
                        """
                        UPDATE event_triggers
                        SET lease_owner = ?, lease_until = ?, updated_at = ?
                        WHERE id = ? AND enabled = 1
                          AND trigger_type IN ('poll', 'email_imap', 'web_watch')
                          AND lease_until <= ?
                          AND (last_checked_at + poll_interval_sec) <= ?
                        """,
                        (inst, lease_until, now, str(row['id']), now, now),
                    )
                    if cur.rowcount:
                        fresh = conn.execute(
                            'SELECT * FROM event_triggers WHERE id = ?', (str(row['id']),)
                        ).fetchone()
                        if fresh:
                            claimed.append(self._row_to_event_trigger(fresh))
            if claimed:
                self._after_write()
            return claimed

    def release_event_trigger_lease(
        self, trigger_id: str, instance_id: str, *, now_ts: float | None = None
    ) -> bool:
        """释放轮询触发器租约：仅租约持有者或已过期租约允许释放。"""
        tid = str(trigger_id or '').strip()
        inst = str(instance_id or '').strip()
        now = float(now_ts) if now_ts is not None else time.time()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                released = conn.execute(
                    """
                    UPDATE event_triggers
                    SET lease_owner = '', lease_until = 0, updated_at = ?
                    WHERE id = ? AND (lease_owner = ? OR lease_until <= ?)
                    """,
                    (now, tid, inst, now),
                ).rowcount > 0
            if released:
                self._after_write()
            return released

    def create_event_run(
        self,
        trigger_id: str,
        *,
        status: str = 'triggered',
        event_summary: str = '',
        payload_excerpt: str = '',
        thread_id: str = '',
        approval_id: str = '',
        run_id: str | None = None,
    ) -> dict[str, Any]:
        """新建一条事件执行记录并返回完整字典。"""
        tid = str(trigger_id or '').strip()
        if not tid:
            raise ValueError('trigger_id 不能为空')
        rid = str(run_id or uuid.uuid4().hex[:16]).strip()
        now = time.time()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO event_runs (
                        id, trigger_id, status, event_summary, payload_excerpt,
                        thread_id, approval_id, duration_ms, created_at, finished_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0)
                    """,
                    (
                        rid, tid, str(status or 'triggered'), str(event_summary or ''),
                        str(payload_excerpt or ''), str(thread_id or ''), str(approval_id or ''), now,
                    ),
                )
                row = conn.execute('SELECT * FROM event_runs WHERE id = ?', (rid,)).fetchone()
                created = self._row_to_event_run(row)
            self._after_write()
            return created

    def update_event_run(self, run_id: str, **fields: Any) -> dict[str, Any] | None:
        """按白名单字段更新事件执行记录并返回最新字典。"""
        rid = str(run_id or '').strip()
        allowed = {
            'status', 'event_summary', 'payload_excerpt', 'thread_id',
            'approval_id', 'duration_ms', 'finished_at',
        }
        sets: list[str] = []
        vals: list[Any] = []
        for key, value in fields.items():
            if key not in allowed or value is None:
                continue
            if key == 'duration_ms':
                sets.append('duration_ms = ?')
                vals.append(max(0, int(value)))
            elif key == 'finished_at':
                sets.append('finished_at = ?')
                vals.append(float(value))
            else:
                sets.append(f'{key} = ?')
                vals.append(str(value))
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                row = conn.execute('SELECT * FROM event_runs WHERE id = ?', (rid,)).fetchone()
                if row is None:
                    return None
                if not sets:
                    return self._row_to_event_run(row)
                vals.append(rid)
                conn.execute(f"UPDATE event_runs SET {', '.join(sets)} WHERE id = ?", vals)
                fresh = conn.execute('SELECT * FROM event_runs WHERE id = ?', (rid,)).fetchone()
                updated = self._row_to_event_run(fresh) if fresh else None
            if updated is not None:
                self._after_write()
            return updated

    def list_event_runs(
        self,
        *,
        trigger_id: str | None = None,
        status: str | None = None,
        limit: int = 200,
    ) -> list[dict[str, Any]]:
        """按创建时间倒序列出事件执行记录，支持触发器/状态过滤。"""
        conds: list[str] = []
        params: list[Any] = []
        if trigger_id:
            conds.append('trigger_id = ?')
            params.append(str(trigger_id))
        if status:
            conds.append('status = ?')
            params.append(str(status))
        sql = 'SELECT * FROM event_runs'
        if conds:
            sql += ' WHERE ' + ' AND '.join(conds)
        sql += ' ORDER BY created_at DESC'
        try:
            cap = int(limit)
        except (TypeError, ValueError):
            cap = 200
        with self._lock, self._connect() as conn:
            rows = conn.execute(sql, params).fetchall()
        out = [self._row_to_event_run(r) for r in rows]
        return out if cap <= 0 else out[:cap]
