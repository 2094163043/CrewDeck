from __future__ import annotations

import datetime
from contextlib import closing
import json
import math
import os
import re
import threading
import time
import uuid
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


def _upsert_subagent_run_blobs(conn, run_id: str, values: dict, *, preserve_existing: bool = False) -> None:
    """仅更新本次传入的冷表列，避免增量思考或工具更新覆盖其他大字段。"""
    if not values:
        return
    names = list(values)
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
        (run_id, *values.values()))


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
_SUBAGENT_USAGE_FIELDS = (*_USAGE_TOKEN_FIELDS, 'cost_usd')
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


def _usage_rows(conn, clauses=(), params=(), *, exclude_run_id='', exclude_message_id=None):
    """对两张表使用同一组窗口条件，主查询只取轻量列，按需批量补查阶段指标与大文本。"""
    predicate = ''.join(' AND ' + clause for clause in clauses)
    no_report = 'input_tokens = 0 AND output_tokens = 0'
    rows = [dict(row) for row in conn.execute(f"""
        SELECT engine, model, duration_ms, input_tokens, cached_tokens, output_tokens,
               reasoning_tokens, cost_usd, created_at, id AS msg_id, status AS msg_status,
               LENGTH(CAST(COALESCE(stage_metrics_json, '') AS BLOB)) AS sm_len, 0 AS is_subagent,
               NULL AS task, NULL AS thinking, NULL AS content, NULL AS tool_events_json, 0 AS tool_count,
               NULL AS run_id, 0.0 AS run_updated_at, NULL AS billing_provider_id,
               NULL AS billing_model, NULL AS sm_json, 0 AS needs_legacy
        FROM messages WHERE inherited=0 AND role='assistant' AND exit_id!='pc_imported'{predicate.format(engine='engine')}
               {'AND id != ?' if exclude_message_id is not None else ''}
        UNION ALL
        SELECT harness AS engine, model, duration_ms, input_tokens, cached_tokens, output_tokens,
               reasoning_tokens, cost_usd, created_at, NULL AS msg_id, NULL AS msg_status,
               LENGTH(CAST(COALESCE(stage_metrics_json, '') AS BLOB)) AS sm_len, 1 AS is_subagent,
               NULL AS task, NULL AS thinking, NULL AS content, NULL AS tool_events_json, tool_count,
               id AS run_id, updated_at AS run_updated_at, NULL AS billing_provider_id,
               NULL AS billing_model, NULL AS sm_json,
               CASE WHEN {no_report} THEN 1 ELSE 0 END AS needs_legacy
        FROM subagent_runs WHERE (NOT ({no_report}) OR cost_usd > 0 OR tool_count > 0 OR
                 thinking != '' OR content != '' OR tool_events_json NOT IN ('[]','') OR
                 thinking_len > 0 OR last_tool_summary_json != '' OR
                 EXISTS (SELECT 1 FROM subagent_run_blobs b WHERE b.run_id=subagent_runs.id AND
                         (b.thinking != '' OR b.tool_events_json NOT IN ('[]', '')))){predicate.format(engine='harness')}
                 {'AND id != ?' if exclude_run_id else ''}
        """, (*params, *((exclude_message_id,) if exclude_message_id is not None else ()),
               *params, *((exclude_run_id,) if exclude_run_id else ())))]
    if not rows:
        return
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
                    item['task'], item['thinking'], item['content'], item['tool_events_json'])
        for row in rows:
            values = legacy_by_id.get(str(row['run_id'])) if row['run_id'] is not None else None
            if values is not None:
                row['task'], row['thinking'], row['content'], row['tool_events_json'] = values

    yield from rows


def _usage_entries(rows, multipliers):
    for row in rows:
        engine, model = str(row['engine'] or 'agy'), str(row['model'] or '')
        counts = _usage_token_counts(row)
        if row['is_subagent'] and not (counts[0] or counts[2]):
            counts = _estimate_legacy_subagent_usage(row)
            if not any(counts) and not row['cost_usd']:
                continue
        payer = row['billing_provider_id'] or engine
        billing_model = row['billing_model'] or model
        cost, known, rates = _effective_row_cost(payer, billing_model, *counts[:3], row['cost_usd'], multipliers.get(payer, 1.0))
        yield row, engine, model, counts, cost, known, rates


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
        self._known_data_version: int | None = None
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
            w_row = obs.execute("SELECT COUNT(*), COALESCE(SUM(tokens),0) FROM reported_context_windows").fetchone()
            s_rows = obs.execute(
                "SELECT key, updated_at FROM settings WHERE key IN ('inbox_acks', 'inbox_manual_confirms', 'ui_prefs')"
            ).fetchall()
            s_map = {r[0]: float(r[1] or 0.0) for r in s_rows}
            list_wm = (
                tuple(t_row) if t_row else (),
                tuple(m_row) if m_row else (),
                tuple(l_row) if l_row else (),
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
            m_row = obs.execute(
                "SELECT COUNT(*), COALESCE(MAX(id),0), COALESCE(SUM(input_tokens),0), "
                "COALESCE(SUM(cached_tokens),0), COALESCE(SUM(output_tokens),0), "
                "COALESCE(SUM(reasoning_tokens),0), COALESCE(ROUND(SUM(cost_usd), 6), 0) "
                "FROM messages WHERE inherited=0 AND role='assistant' AND exit_id!='pc_imported' "
                "AND status != 'streaming'"
            ).fetchone()
            r_row = obs.execute(
                "SELECT COUNT(*), COALESCE(SUM(input_tokens),0), COALESCE(SUM(cached_tokens),0), "
                "COALESCE(SUM(output_tokens),0), COALESCE(SUM(reasoning_tokens),0), "
                "COALESCE(ROUND(SUM(cost_usd), 6), 0), COALESCE(MAX(finished_at), 0) "
                "FROM subagent_runs WHERE status != 'running'"
            ).fetchone()
            s_rows = obs.execute(
                "SELECT key, updated_at FROM settings WHERE key IN ('custom_providers', 'openai_official_config')"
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
            if thread_id:
                self._thread_revs[thread_id] = self._thread_revs.get(thread_id, 0) + 1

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

                CREATE TABLE IF NOT EXISTS subagent_run_blobs (
                    run_id TEXT PRIMARY KEY,
                    thinking TEXT NOT NULL DEFAULT '',
                    tool_events_json TEXT NOT NULL DEFAULT '[]',
                    file_changes_json TEXT NOT NULL DEFAULT '[]',
                    resume_context_json TEXT NOT NULL DEFAULT '[]'
                );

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
                """
            )
            # 两个槽同时启动时串行检查与补列，防止重复迁移。
            conn.execute('BEGIN IMMEDIATE')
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
                    'last_duration_ms': 'INTEGER NOT NULL DEFAULT 0', 'unread_done': 'INTEGER NOT NULL DEFAULT 0'}.items():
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
                    thinking = row['thinking'] or ''
                    tool_events = row['tool_events_json'] or '[]'
                    conn.execute(
                        'INSERT OR REPLACE INTO subagent_run_blobs '
                        '(run_id,thinking,tool_events_json,file_changes_json,resume_context_json) VALUES (?,?,?,?,?)',
                        (row['id'], thinking, tool_events, row['file_changes_json'], row['resume_context_json']))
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
        if row['pid'] <= 0 or now - row['updated_at'] > fresh_sec:
            return False
        try:
            os.kill(row['pid'], 0)
        except PermissionError:
            return True
        except (ProcessLookupError, OverflowError):
            return False
        return True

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
                for row in conn.execute("SELECT id,instructions_json FROM messages WHERE status='streaming' "
                                        "AND instructions_json!='[]' AND thread_id" + free):
                    items = json.loads(row['instructions_json'])
                    for item in items:
                        if item['status'] == 'waiting':
                            item.update(status='failed', error='服务重启，未收到引擎确认')
                    conn.execute('UPDATE messages SET instructions_json=? WHERE id=?', (json.dumps(items, ensure_ascii=False), row['id']))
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
                self._after_write(affects_list=True, affects_usage=False, all_threads=True)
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

    @staticmethod
    def _row_to_thread(row: sqlite3.Row) -> dict[str, Any]:
        d = HubDatabase._unpack_thread_choice(dict(row))
        try:
            d["engine_sessions"] = json.loads(d.pop("engine_sessions_json") or "{}")
        except Exception:
            d["engine_sessions"] = {}
        d["pinned"] = bool(d.get("pinned"))
        d.setdefault('title_source', '')
        return d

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
                        id, title, workspace_dir, preferred_engine, preferred_model,
                        preferred_effort, preferred_exit, permission_mode,
                        engine_sessions_json, pinned, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, ?, ?)
                    """,
                    (
                        tid,
                        title.strip() or "新对话",
                        ws,
                        preferred_engine,
                        preferred_model,
                        preferred_effort,
                        preferred_exit,
                        permission_mode,
                        now,
                        now,
                    ),
                )
                if preferred_account_mode or preferred_account or subagent_override:
                    self._write_thread_choice(conn, tid, dict(preferred_account_mode=preferred_account_mode,
                        preferred_account=preferred_account, subagent_override=subagent_override))
                row = conn.execute("SELECT t.*, c.value_json AS _model_choice FROM threads t "
                    "LEFT JOIN settings c ON c.key='thread_model_choice:'||t.id WHERE t.id=?", (tid,)).fetchone()
                created = self._row_to_thread(row)
            self._after_write(thread_id=tid, affects_list=True)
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
                forked = self.get_thread(child)
            self._after_write(thread_id=child, affects_list=True)
            return forked

    _thread_query = """SELECT t.*, c.value_json AS _model_choice,
                       (SELECT content FROM messages m WHERE m.thread_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_preview,
                       (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id) AS message_count,
                (SELECT COUNT(*) FROM messages m WHERE m.thread_id=t.id AND inherited=0 AND role='assistant') AS turn_count,
                (SELECT COALESCE(SUM(input_tokens+output_tokens),0) FROM messages m WHERE m.thread_id=t.id AND inherited=0 AND role='assistant') AS total_tokens,
                (SELECT ROUND(COALESCE(SUM(cost_usd),0),6) FROM messages m WHERE m.thread_id=t.id AND inherited=0 AND role='assistant') AS total_cost_usd,
                (SELECT model FROM messages m WHERE m.thread_id=t.id AND inherited=0 AND role='assistant' ORDER BY id DESC LIMIT 1) AS last_model
                FROM threads t LEFT JOIN settings c ON c.key='thread_model_choice:'||t.id"""

    def list_inbox_threads(self):
        with self._lock, self._connect() as conn:
            return [dict(row) for row in conn.execute('SELECT id,title,workspace_dir,updated_at,last_status,unread_done FROM threads')]

    def list_threads_last_messages(self, thread_ids):
        with self._lock, self._connect() as conn:
            rows = conn.execute('''SELECT id,thread_id,role,status,error_text,substr(content,1,200) AS content_head,
                substr(content,-500) AS content_tail FROM messages WHERE id IN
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

    _thread_list_query = """
        WITH top_threads AS (
            SELECT t.id, t.title, t.title_source, t.workspace_dir, t.preferred_engine,
                   t.preferred_model, t.preferred_effort, t.preferred_exit, t.permission_mode,
                   t.pinned, t.created_at, t.updated_at, t.parent_thread_id, t.fork_message_id,
                   t.last_status, t.last_started_at, t.last_done_at, t.last_duration_ms, t.unread_done
            FROM threads t
            ORDER BY t.pinned DESC, t.updated_at DESC
            LIMIT ?
        ),
        msg_stats AS (
            SELECT m.thread_id,
                   COUNT(*) AS message_count,
                   COALESCE(SUM(CASE WHEN m.inherited=0 AND m.role='assistant' THEN m.input_tokens + m.output_tokens ELSE 0 END), 0) AS total_tokens,
                   MAX(m.id) AS last_msg_id
            FROM messages m
            INNER JOIN top_threads tt ON tt.id = m.thread_id
            GROUP BY m.thread_id
        )
        SELECT tt.*, c.value_json AS _model_choice,
               COALESCE(ms.message_count, 0) AS message_count,
               COALESCE(ms.total_tokens, 0) AS total_tokens,
               ms.last_msg_id AS _lm_id,
               lm.role AS _lm_role,
               lm.status AS _lm_status,
               lm.error_text AS _lm_error_text,
               substr(lm.content, 1, 200) AS _lm_head,
               substr(lm.content, -500) AS _lm_tail
        FROM top_threads tt
        LEFT JOIN settings c ON c.key='thread_model_choice:'||tt.id
        LEFT JOIN msg_stats ms ON ms.thread_id = tt.id
        LEFT JOIN messages lm ON lm.id = ms.last_msg_id
        ORDER BY tt.pinned DESC, tt.updated_at DESC
    """

    def list_threads_with_last_messages(self, limit: int = 100) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
        """单次聚合查询返回会话列表与末条消息片段，供侧栏与待办归类共享，消除重复回表。"""
        with self._lock, self._connect() as conn:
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
            item['pinned'] = bool(item.get('pinned'))
            item.setdefault('title_source', '')
            if lm_id is not None:
                last_messages[item['id']] = {
                    'id': lm_id,
                    'thread_id': item['id'],
                    'role': lm_role,
                    'status': lm_status,
                    'error_text': lm_error,
                    'content_head': lm_head,
                    'content_tail': lm_tail,
                }
            out.append(item)
        return out, last_messages

    def list_threads(self, limit: int = 100) -> list[dict[str, Any]]:
        threads, _ = self.list_threads_with_last_messages(limit=limit)
        return threads

    def get_thread(self, thread_id: str) -> dict[str, Any] | None:
        with self._lock, self._connect() as conn:
            row = conn.execute(self._thread_query + " WHERE t.id = ?", (thread_id,)).fetchone()
            return self._row_to_thread(row) if row else None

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
                result = self.get_thread(thread_id)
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
                self._write_thread_choice(conn, thread_id, choice)
                row = conn.execute(self._thread_query + " WHERE t.id = ?", (thread_id,)).fetchone()
                updated = self._row_to_thread(row) if row else None
            self._after_write(thread_id=thread_id, affects_list=True)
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
            if deleted:
                self._after_write(thread_id=thread_id, affects_list=True, affects_usage=True)
                self.clear_manual_confirm(thread_id)
            return deleted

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
        with self._lock, self._connect() as conn:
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
               (SELECT count(*) FROM subagent_runs c WHERE c.parent_run_id=r.id) AS child_count,
               r.created_at, r.updated_at, r.finished_at FROM subagent_runs r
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
                            stage_metrics: dict | None = None) -> dict:
        now = time.time()
        run_id = run_id or f'sa_{uuid.uuid4().hex[:12]}'
        # 仅接受非空 dict，异常入参直接落空对象，避免序列化出非法 JSON。
        stage_json = json.dumps(stage_metrics, ensure_ascii=False) if isinstance(stage_metrics, dict) and stage_metrics else '{}'
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute('INSERT INTO subagent_runs (id,thread_id,message_id,parent_run_id,depth,harness,'
                             'harness_name,model,effort,permission_mode,exit_id,workspace_dir,task,created_at,updated_at,'
                             'root_run_id,resumed_from_run_id,round_index,max_rounds,task_kind,allowed_paths_json,routing_reason,'
                             'stage_metrics_json) '
                             'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', (run_id, thread_id, message_id or 0,
                             parent_run_id, depth, harness, harness_name, model, effort, permission_mode,
                             exit_id, str(workspace_dir), task, now, now, root_run_id or run_id, resumed_from_run_id,
                             round_index, max_rounds, task_kind, json.dumps(allowed_paths or [], ensure_ascii=False), routing_reason,
                             stage_json))
            self._after_write(thread_id=thread_id)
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
            self._before_write()
            with self._connect() as conn:
                current = conn.execute(self._run_detail_sql + ' WHERE r.id=?', (run_id,)).fetchone()
                if not current:
                    return None

                def effective_blob(name):
                    main_value = current[name]
                    if name == 'thinking':
                        return main_value if main_value != '' else (current['_blob_' + name] or '')
                    if main_value not in ('', '[]'):
                        return main_value
                    return current['_blob_' + name] or '[]'

                _upsert_subagent_run_blobs(conn, run_id, blob_values)
                terminal = values.get('status', current['status']) != 'running'
                if terminal:
                    # 兼容旧槽直接写主表的大字段：仅在冷表为空时补入，随后主表瘦身。
                    pending = {name: current[name] for name in
                               ('thinking', 'tool_events_json', 'file_changes_json', 'resume_context_json')
                               if name not in blob_values and current[name] not in ('', '[]')}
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
            affects_usage = ((row['status'] != 'running' or 'status' in values)
                             and (bool(blob_values) or any(key in values for key in (
                                 *_SUBAGENT_USAGE_FIELDS, 'stage_metrics_json', 'content', 'tool_count', 'model'))))
            self._after_write(thread_id=row['thread_id'], affects_usage=affects_usage)
            return self._run_record(row)

    def interrupt_message_subagent_runs(self, thread_id: str, message_id: int, *, error_text: str = "") -> int:
        """精准收口某条消息下仍在运行的子代理，避免已完成消息残留运行态。"""
        now = time.time()
        with self._lock:
            self._before_write()
            with self._connect() as conn:
                conn.execute('BEGIN IMMEDIATE')
                sql = ("UPDATE subagent_runs SET status='interrupted', updated_at=?, finished_at=?")
                params = [now, now]
                if error_text:
                    sql += ", error_text=CASE WHEN COALESCE(error_text, '') = '' THEN ? ELSE error_text END"
                    params.append(error_text)
                sql += ' WHERE thread_id=? AND message_id=? AND status="running"'
                params.extend((thread_id, message_id))
                changed = conn.execute(sql, params).rowcount
            if changed:
                self._after_write(affects_list=False, affects_usage=False, thread_id=thread_id)
            return changed

    @staticmethod
    def _run_record(row, include_internal=False):
        # 先合并冷表再生成活动摘要，确保终态主表瘦身后详情与轻量列表口径一致。
        merged = dict(row)
        for key in ('thinking', 'tool_events_json', 'file_changes_json', 'resume_context_json'):
            blob_value = merged.pop('_blob_' + key, None)
            if blob_value is not None and (blob_value != '' if key == 'thinking' else blob_value not in ('', '[]')):
                merged[key] = blob_value
        for key in ('last_tool_summary_json', 'thinking_len', 'thinking_tail'):
            merged.pop(key, None)
        run = HubDatabase._run_usage_record(merged)
        for key in ('tool_events', 'changed_files', 'allowed_paths', 'file_changes'):
            run[key] = json.loads(run.pop(key + '_json'))
        context = run.pop('resume_context_json')
        if include_internal:
            run['resume_context'] = json.loads(context)
        else:
            public_changes = []
            for item in run['file_changes']:
                public = item.copy()
                public.pop('pre_snap_file', None)
                public['can_revert'] = bool(not item.get('reverted') and (not item.get('pre_exists') or item.get('pre_snap_file')))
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
                changes_json = row['file_changes_json']
                if changes_json in ('', '[]'):
                    changes_json = row['_blob_file_changes_json'] or '[]'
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
        return [self._run_usage_record(row) for row in conn.execute(self._run_summary_sql + ' WHERE ' + condition +
                                                                    ' ORDER BY r.created_at ASC, r.id', args)]

    def list_subagent_runs_for_message(self, thread_id: str, message_id: int) -> list[dict]:
        with self._lock, self._connect() as conn:
            return self._run_summaries(conn, 'r.thread_id=? AND r.message_id=?', (thread_id, message_id))

    def get_subagent_run(self, run_id: str, *, include_internal: bool = False) -> dict | None:
        with self._lock, self._connect() as conn:
            row = conn.execute(self._run_detail_sql + ' WHERE r.id=?', (run_id,)).fetchone()
            if not row:
                return None
            run = self._run_record(row, include_internal=include_internal)
            run['children'] = self._run_summaries(conn, 'r.parent_run_id=?', (run_id,))
            ancestors = conn.execute("""
                WITH RECURSIVE chain(id, parent_run_id) AS (
                    SELECT id,parent_run_id FROM subagent_runs WHERE id=?
                    UNION SELECT r.id,r.parent_run_id FROM subagent_runs r JOIN chain ON r.id=chain.parent_run_id
                )
                SELECT r.id,r.depth,r.harness,r.harness_name,r.model,r.status,substr(r.task,1,160) AS task_preview
                FROM chain JOIN subagent_runs r USING(id) ORDER BY r.depth
            """, (run_id,))
            run['ancestors'] = [dict(item) for item in ancestors]
            return run

    def _messages_with_runs(self, thread_id, rows):
        messages = [self._row_to_message(row) for row in rows]
        assistants = [msg for msg in messages if msg['role'] == 'assistant']
        if assistants:
            grouped = {}
            with self._lock, self._connect() as conn:
                for run in self._run_summaries(conn, 'r.thread_id=? AND r.message_id BETWEEN ? AND ?',
                                               (thread_id, assistants[0]['id'], assistants[-1]['id'])):
                    grouped.setdefault(run['message_id'], []).append(run)
            for msg in assistants:
                msg['subagent_runs'] = grouped.get(msg['id'], [])
        return self._restore_flags(thread_id, messages)

    def message_exists(self, thread_id, message_id):
        with self._lock, self._connect() as conn:
            return conn.execute('SELECT 1 FROM messages WHERE thread_id=? AND id=?',
                                (thread_id, message_id)).fetchone() is not None

    def list_messages(self, thread_id: str, *, slim=False) -> list[dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                f"SELECT {SLIM_COLUMNS if slim else '*'} FROM messages WHERE thread_id = ? ORDER BY id ASC",
                (thread_id,),
            ).fetchall()
        return self._messages_with_runs(thread_id, rows)

    def has_multiple_completed_replies(self, thread_id: str) -> bool:
        with self._lock, self._connect() as conn:
            return conn.execute("""SELECT 1 FROM messages WHERE thread_id=? AND role='assistant'
                AND status='done' LIMIT 1 OFFSET 1""", (thread_id,)).fetchone() is not None

    def list_title_messages(self, thread_id: str) -> list[dict]:
        # 只取首轮与最新一轮的可见内容，不加载思考、工具记录和子代理历史。
        with self._lock, self._connect() as conn:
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
        with self._lock, self._connect() as conn:
            row = conn.execute('SELECT instructions_json FROM messages WHERE id=? AND thread_id=?', (mid,thread_id)).fetchone()
        return next((i for i in json.loads(row[0]) if i['id']==key), None) if row else None

    def message_trace(self, thread_id: str, message_id: int) -> dict | None:
        with self._lock, self._connect() as conn:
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
        with self._lock, self._connect() as conn:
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
                              affects_usage=(role == 'assistant' and status != 'streaming'))
            return created

    def thread_reported_usage(self, thread_id: str) -> dict:
        with self._lock, self._connect() as conn:
            row = conn.execute("""SELECT count(*) AS turns, count(CASE WHEN reported THEN 1 END) AS reported_turns,
                    coalesce(sum(CASE WHEN reported THEN input_tokens + output_tokens END), 0) AS reported_tokens
                FROM (SELECT input_tokens, output_tokens,
                      json_extract(stage_metrics_json, '$.usage_source') = 'reported' AS reported
                      FROM messages WHERE thread_id=? AND inherited=0 AND role='assistant' AND status!='streaming')""", (thread_id,)).fetchone()
            return dict(row)

    def compact_turn_counts(self, thread_id: str, cutoff: int) -> tuple[int, int]:
        with self._lock, self._connect() as conn:
            row = conn.execute("""SELECT count(CASE WHEN id<=? THEN 1 END), count(CASE WHEN id>? THEN 1 END)
                FROM messages WHERE thread_id=? AND role='assistant' AND status!='streaming'""",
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
                sessions = self.get_thread(thread_id)['engine_sessions']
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
                self._after_write(thread_id=tid, all_threads=tid is None,
                                  affects_usage=any(key in fields for key in _SUBAGENT_USAGE_FIELDS))
            elif result is not None:
                usage_fields = (*_SUBAGENT_USAGE_FIELDS, "stage_metrics", "stage_metrics_json", "status", "engine", "model", "inherited", "exit_id", "role", "created_at")
                # 流式正文、思考与工具事件刷新不属于新计费，避免持续击穿用量缓存。
                msg_affects_usage = (result.get("role") == "assistant" and (result.get("status") != "streaming" or any(k in fields for k in usage_fields)))
                self._after_write(thread_id=tid, affects_list=True, affects_usage=msg_affects_usage)
            else:
                self._after_write(thread_id=tid)
            return result

    def query_usage_analytics(self, days: int = 7) -> dict[str, Any]:
        days = max(1, min(int(days), 90))
        rev = self.usage_revision()
        now = time.monotonic()
        day = datetime.datetime.now(_app_tz()).date()
        with self._revision_lock:
            cached = self._usage_cache.get((days, day))
            if cached and cached[0] == rev and cached[1] > now:
                return cached[2]
        result = self._read_usage(days, rev)
        with self._revision_lock:
            self._usage_cache = {key: val for key, val in self._usage_cache.items() if key[1] == day}
            self._usage_cache[days, day] = (rev, time.monotonic() + 3600.0, result)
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

    def query_provider_spend(self, provider_id: str, *, exclude_run_id: str = '', exclude_message_id=None,
                             total_since=None) -> dict[str, Any]:
        """直接读取一致快照，按 usage_revision 内存缓存并分别统计历史与指定起算时间的预算总额。"""
        now_dt = datetime.datetime.now(_app_tz())
        day = now_dt.date()
        today = now_dt.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
        since = float(total_since) if total_since is not None else None
        rev = self.usage_revision()
        cache_key = (str(provider_id), str(exclude_run_id or ''), exclude_message_id, since, day)
        with self._revision_lock:
            cached = self._provider_spend_cache.get(cache_key)
            if cached is not None and cached[0] == rev:
                return dict(cached[1])
        out = dict(today_cost_usd=0.0, total_cost_usd=0.0, today_tokens=0, total_tokens=0,
                   total_budget_cost_usd=0.0, total_budget_tokens=0)
        # 仅在 stage_metrics_json 含 billing_provider_id 子串时解析 JSON，避免无谓全表 JSON 解析。
        clause = (
            "({engine} = ? OR ("
            "stage_metrics_json LIKE '%billing_provider_id%' AND json_valid(stage_metrics_json) "
            "AND json_type(stage_metrics_json, '$.billing_provider_id') = 'text' "
            "AND json_extract(stage_metrics_json, '$.billing_provider_id') = ?))"
        )
        with closing(self._reader()) as conn:
            conn.execute('BEGIN')
            multipliers = _usage_multipliers(conn)
            rows = _usage_rows(conn, (clause,), (provider_id, provider_id),
                               exclude_run_id=exclude_run_id, exclude_message_id=exclude_message_id)
            for row, _, _, (in_t, _, out_t, _), cost, _, _ in _usage_entries(rows, multipliers):
                out['total_cost_usd'] += cost
                out['total_tokens'] += in_t + out_t
                if row['created_at'] >= today:
                    out['today_cost_usd'] += cost
                    out['today_tokens'] += in_t + out_t
                if since is None or (row['created_at'] or 0) >= since:
                    out['total_budget_cost_usd'] += cost
                    out['total_budget_tokens'] += in_t + out_t
        if since is None:
            out['total_budget_cost_usd'] = out['total_cost_usd']
            out['total_budget_tokens'] = out['total_tokens']
        with self._revision_lock:
            self._sync_external_locked()
            if rev == (self._external_usage_rev, self._usage_rev):
                if len(self._provider_spend_cache) >= 512:
                    self._provider_spend_cache = {k: v for k, v in self._provider_spend_cache.items() if k[4] == day}
                    if len(self._provider_spend_cache) >= 512:
                        self._provider_spend_cache.pop(next(iter(self._provider_spend_cache)))
                self._provider_spend_cache[cache_key] = (rev, dict(out))
        return out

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
        with closing(self._reader()) as conn:
            conn.execute("BEGIN")
            multipliers = _usage_multipliers(conn)
            entries = []
            for r, eng, mdl, counts, cost, cost_known, rates in _usage_entries(
                _usage_rows(conn, ("created_at >= ?",), (covered_since_ts,)), multipliers
            ):
                raw_ct = r["created_at"]
                cts = float(raw_ct or 0.0)
                try:
                    valid_ts = float(raw_ct)
                    if not math.isfinite(valid_ts):
                        valid_ts = None
                except (TypeError, ValueError):
                    valid_ts = None
                entries.append((
                    cts, valid_ts, str(r["engine"] or ""), eng, mdl,
                    int(r["duration_ms"] or 0), counts, cost, cost_known, rates,
                ))

            with self._revision_lock:
                history = self._all_time_usage_cache
            if (history and history[0] == rev and history[1] > time.monotonic()
                    and history[3] == today_ts
                    and current_rev == rev and self.usage_revision() == rev):
                all_time_by_engine = history[2]
            else:
                # 历史与近期行必须处于同一 SQLite 读事务，避免版本相同但内容错位。
                all_time_by_engine = self._read_usage_before(conn, covered_since_ts, multipliers)
                for _, _, _, eng, _, _, (in_t, _, out_t, _), cost, _, _ in entries:
                    slot = all_time_by_engine.setdefault(eng, {"turns": 0, "tokens": 0, "cost_usd": 0.0})
                    slot["turns"] += 1
                    slot["tokens"] += in_t + out_t
                    slot["cost_usd"] += cost
                for slot in all_time_by_engine.values():
                    slot["cost_usd"] = round(slot["cost_usd"], 4)

        with self._revision_lock:
            self._sync_external_locked()
            if rev == (self._external_usage_rev, self._usage_rev):
                exp = time.monotonic() + 3600.0
                all_copy = {k: dict(v) for k, v in all_time_by_engine.items()}
                self._all_time_usage_cache = (rev, exp, all_copy, today_ts)
                self._recent_usage_snapshot = (rev, exp, covered_since_ts, entries, {k: dict(v) for k, v in all_copy.items()}, today_ts)
        return entries, {k: dict(v) for k, v in all_time_by_engine.items()}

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
            day["cost_usd"] = round(day["cost_usd"], 5)
            # 当天缓存命中率；无输入 token 时记为 0.0。
            day["cache_hit_pct"] = (
                round(day["cached_tokens"] * 100.0 / max(1, day["input_tokens"]), 1)
                if day["input_tokens"] > 0
                else 0.0
            )
            day_engines = []
            for d_eng in daily_by_engine[dk].values():
                d_eng["cost_usd"] = round(d_eng["cost_usd"], 4)
                d_eng["avg_ms"] = int(d_eng.pop("_sum_ms") / max(1, d_eng["turns"]))
                d_eng["share_pct"] = (
                    round(d_eng["tokens"] * 100.0 / day["tokens"], 1) if day["tokens"] > 0 else 0.0
                )
                day_engines.append(d_eng)
            day_engines.sort(key=lambda x: x["tokens"], reverse=True)
            day["by_engine"] = day_engines
            day["by_model"] = sorted(
                daily_by_model[dk].values(), key=lambda x: x["tokens"], reverse=True
            )
        engine_list = []
        for eb in by_engine.values():
            eb["cost_usd"] = round(eb["cost_usd"], 4)
            eb["today_cost_usd"] = round(eb["today_cost_usd"], 4)
            eb["avg_ms"] = int(eb.pop("_sum_ms") / max(1, eb["turns"]))
            eb["share_pct"] = round((eb["tokens"] * 100.0 / totals["total_tokens"]), 1) if totals["total_tokens"] > 0 else 0.0
            engine_list.append(eb)
        engine_list.sort(key=lambda x: x["tokens"], reverse=True)

        model_list = sorted(by_model_map.values(), key=lambda x: x["tokens"], reverse=True)

        totals["cost_usd"] = round(totals["cost_usd"], 4)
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
        with self._lock, self._connect() as conn:
            return conn.execute('SELECT engine, model, tokens FROM reported_context_windows').fetchall()

    def get_setting(self, key: str, default: Any = None) -> Any:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT value_json FROM settings WHERE key = ?", (key,)).fetchone()
            if not row:
                return default
            try:
                return json.loads(row["value_json"])
            except Exception:
                return default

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
                affects_usage=key in ('custom_providers', 'openai_official_config'),
                affects_ui_prefs=key == 'ui_prefs',
            )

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
                self._after_write()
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
