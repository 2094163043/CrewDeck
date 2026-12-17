"""运行中长会话（streaming）实时载荷瘦身工具。

仅作用于 HTTP `slim=1` 与 WebSocket `turn_update` 的在线传输视图，
绝不修改内存累加器或 SQLite 持久化原文（非 slim 详情与 `/trace` 保持全量）。
"""
from __future__ import annotations

import json
from typing import Any

from .db import plan_event as _plan_event

# JSON 格式的工具参数中，前端渲染步骤标题和路径所需的轻量摘要字段
_DETAIL_KEEP_KEYS = (
    'toolSummary',
    'description',
    'Path',
    'path',
    'file_path',
    'TargetFile',
    'AbsolutePath',
    'FilePath',
    'DirectoryPath',
    'StartLine',
    'EndLine',
    'offset',
    'limit',
    'pattern',
)
_DETAIL_CMD_KEYS = ('CommandLine', 'command', 'cmd')
_TRUNC_NOTICE = '\n…（运行中已精简历史输出，完成后可展开明细）'


def _compact_detail(detail: Any, max_chars: int) -> Any:
    """对历史已完成工具的超大 detail 做结构化瘦身，尽量保留合法 JSON 以便前端提取标签。"""
    if not isinstance(detail, str) or len(detail) <= max_chars + 60:
        return detail
    stripped = detail.lstrip()
    if stripped.startswith('{'):
        try:
            parsed = json.loads(detail)
        except Exception:
            parsed = None
        if isinstance(parsed, dict):
            brief: dict[str, Any] = {}
            for key in _DETAIL_KEEP_KEYS:
                val = parsed.get(key)
                if val is not None and val != '':
                    brief[key] = val[:max_chars] + '…' if isinstance(val, str) and len(val) > max_chars else val
            for key in _DETAIL_CMD_KEYS:
                val = parsed.get(key)
                if isinstance(val, str) and val:
                    brief[key] = val[:180] + '…' if len(val) > 180 else val
                    break
            if brief:
                encoded = json.dumps(brief, ensure_ascii=False, separators=(',', ':'))
                if len(encoded) < len(detail):
                    return encoded
    return detail[:max_chars] + '…'


def _compact_output(output: Any, max_chars: int) -> tuple[Any, bool]:
    """裁剪历史已完成工具的超长输出文本，保留头部退出码与前段内容。"""
    if not isinstance(output, str) or len(output) <= max_chars + 60:
        return output, False
    return output[:max_chars] + _TRUNC_NOTICE, True


def compact_streaming_tools(
    tools: list[dict[str, Any]] | Any,
    *,
    recent_keep: int = 8,
    min_items: int = 12,
    max_chars: int = 240,
) -> Any:
    """仅当流式工具列表超过阈值时，精简较早已完成步骤的超大 detail/output。

    - 条数 <= min_items 时原样返回，保证常规短对话与现有契约测试完全不变；
    - 计划类事件、running 状态项及最近 recent_keep 步始终保留原文。
    """
    if not isinstance(tools, list) or len(tools) <= min_items:
        return tools
    keep_from = max(0, len(tools) - max(0, recent_keep))
    changed = False
    out_list: list[Any] = []
    for idx, item in enumerate(tools):
        if idx >= keep_from or not isinstance(item, dict) or item.get('status') == 'running' or _plan_event(item):
            out_list.append(item)
            continue
        raw_detail = item.get('detail')
        raw_output = item.get('output')
        new_detail = _compact_detail(raw_detail, max_chars)
        new_output, out_trunc = _compact_output(raw_output, max_chars)
        if new_detail is raw_detail and not out_trunc:
            out_list.append(item)
            continue
        slim_item = dict(item)
        if new_detail is not raw_detail:
            slim_item['detail'] = new_detail
        if out_trunc:
            slim_item['output'] = new_output
            slim_item['output_truncated'] = True
        out_list.append(slim_item)
        changed = True
    return out_list if changed else tools


def compact_streaming_stage_metrics(
    metrics: dict[str, Any] | Any,
    *,
    max_steps: int = 8,
) -> Any:
    """当流式 stage_metrics 中的 api_steps 或 phases.tools.steps 过多时进行在线裁剪。

    保留全部聚合指标、最新一次有效 api_step 及与 `_slim_message` 一致的 `ctx_stats`，
    避免每 250ms 广播数十 KB 的重复明细数组。
    """
    if not isinstance(metrics, dict):
        return metrics
    api_steps = metrics.get('api_steps')
    phases = metrics.get('phases')
    tools_phase = phases.get('tools') if isinstance(phases, dict) else None
    tool_steps = tools_phase.get('steps') if isinstance(tools_phase, dict) else None

    has_steps = isinstance(api_steps, list) and bool(api_steps)
    trim_api = isinstance(api_steps, list) and len(api_steps) > max_steps
    trim_tools = isinstance(tool_steps, list) and len(tool_steps) > max_steps
    trace_stream = metrics.get('trace_stream')
    trim_trace = isinstance(trace_stream, list) and len(trace_stream) > 24
    if not has_steps and not trim_tools and not trim_trace:
        return metrics
    # 未触发任何裁剪时原样返回原字典：短会话的 api_steps 本就完整保留，
    # 额外塞入 ctx_stats 会改变 slim 载荷指纹，破坏既有短会话契约与缓存版本。
    if not trim_api and not trim_tools and not trim_trace:
        return metrics

    # 仅裁剪分支复制一份再补充轻量字段，绝不改动持久化原文。
    slim = dict(metrics)
    steps_list = api_steps if isinstance(api_steps, list) else []
    valid_steps = [
        step for step in steps_list
        if isinstance(step, dict) and (step.get('input_tokens') or 0) > 0
    ]
    last_step = valid_steps[-1] if valid_steps else {}
    prev_step = valid_steps[-2] if len(valid_steps) >= 2 else None

    # 裁剪后 api_steps/phases 明细被删除，补一份轻量快照供前端实时展示上下文占用。
    if has_steps and metrics.get('agy_usage_scope') != 'prompt':
        # 每次直接重算并覆盖，避免同一字典复用时残留上一帧的 ctx_stats。
        phases_dict = phases if isinstance(phases, dict) else {}
        tools_dur = (phases_dict.get('tools') or {}).get('duration_ms', 0) if isinstance(phases_dict.get('tools'), dict) else 0
        slim['ctx_stats'] = [
            tools_dur,
            len(steps_list),
            last_step.get('input_tokens'),
            last_step.get('output_tokens'),
            last_step.get('cached_tokens') if last_step.get('cache_reported', bool(last_step.get('cached_tokens'))) else None,
            *[(phases_dict.get(k) or {}).get('tokens') if isinstance(phases_dict.get(k), dict) else None for k in ('context_input', 'thinking', 'tools', 'answer')],
        ]
        if last_step:
            slim['last_api_step'] = dict(last_step)
        slim['prev_api_step_input'] = prev_step.get('input_tokens') if prev_step else None
    if trim_api:
        slim['api_steps'] = [last_step] if last_step else steps_list[-1:]
    if trim_tools and isinstance(phases, dict) and isinstance(tools_phase, dict):
        new_phases = dict(phases)
        new_tools = dict(tools_phase)
        new_tools['steps'] = tool_steps[-max_steps:]
        new_phases['tools'] = new_tools
        slim['phases'] = new_phases
    if trim_trace:
        # 只复制需要截断的旧文本项；工具与插话节点完整保留关键字段，最近 8 条仍保留原对象。
        keep_from = len(trace_stream) - 8
        slim_trace = list(trace_stream)
        for index, entry in enumerate(slim_trace[:keep_from]):
            if not isinstance(entry, dict) or entry.get('kind') not in ('thinking', 'commentary'):
                continue
            # 提问前说明条目（question_brief=True）跳过 300 字截断，完整保留原文与标记，
            # 避免确认后执行超过 8 步工具时前端流式收到的顶部说明被截短。
            if entry.get('question_brief'):
                continue
            text = entry.get('text')
            if not isinstance(text, str) or len(text) <= 300:
                continue
            slim_entry = dict(entry, text=text[:300], truncated=True)
            slim_trace[index] = slim_entry
        slim['trace_stream'] = slim_trace
    return slim
