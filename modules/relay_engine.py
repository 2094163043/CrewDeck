"""跨会话零耗接力引擎（Wait-Then-Run）与独立路由的服务层实现。

设计要点：
- 零耗等待：上游会话结束前不消耗任何模型调用；仅依赖内存结束事件回调
  （handle_upstream_finished）与 5 秒兜底巡检（tick，兼容蓝绿切换/重启漏事件）。
- 零模型开销交接：默认仅发送规范化原始指令；可选附前置会话链接，历史模式
  仍可本地组装摘要与变更文件交接包，均不请求任何模型。
- 原子租约：所有触发一律先原子领取（强制触发仅放宽上游齐活条件），防双槽双发。
- 自动采纳：仅当上游提问的全部题目都存在唯一明确推荐项时才代答放行，绝不盲猜。
"""
from __future__ import annotations

import asyncio
import inspect
import json
import logging
import os
import re
import time
import uuid
from pathlib import Path
from typing import Any

from . import config
from . import interactive_questions
from .agy_quota_probe import resolve_safe_model_choice
from .attachments import UPLOAD_FOLDER_RE, validate_existing_attachments

# 会话终态集合：threads.last_status 落到其中之一即视为该上游已结束。
# 'idle' 表示从未运行过，不参与补漏登记。
TERMINAL_THREAD_STATUSES = frozenset({'done', 'error', 'failed', 'cancelled', 'interrupted'})

# 交接块字段限长（字符）：防个别超长摘要或超多变更文件撑爆下游首屏。
SUMMARY_MAX_CHARS = 140
MULTI_UPSTREAM_SUMMARY_MAX_CHARS = 90  # >=3 个上游时启用更紧的摘要预算
CHANGED_FILES_MAX = 5
CHANGED_FILES_MAX_CHARS = 180
HANDOFF_HEADER_MAX_CHARS = 1200
PROMPT_MAX_CHARS = 4000

# 历史 DB 遗留的噪音变更路径：目录段或文件名后缀命中即从交接包剔除。
_NOISE_PATH_SEGMENTS = frozenset({
    '.android-toolchain', 'gradle-home', '.gradle', '.tmp', '.cache', 'backups',
    '__pycache__', 'node_modules', '.pytest_cache', 'subagent_snaps', 'subagent_locks',
    '.tailai_previews', '.kotlin',
})
_NOISE_PATH_SUFFIXES = ('.gz', '.zst', '.pyc', '.pyo', '.bin', '.tmp', '.log', '.lock', '.salive')

# 确认型问题 recommended 字段的取值映射：命中即视为明确推荐项，否则不猜。
_CONFIRM_TRUE_TOKENS = frozenset({'true', '1', 'yes', 'y', '是', '确认', '确定', '同意'})
_CONFIRM_FALSE_TOKENS = frozenset({'false', '0', 'no', 'n', '否', '取消', '拒绝', '不同意'})

# 静默看门狗自动收尾尾注：旧消息缺少阶段指标时仍可据此识别假完成。
_SILENCE_AUTO_ENDED_NOTE = '因静默超时（疑似残留后台进程）已自动结束本轮挂起'


def _compact_text(text: Any, limit: int) -> str:
    """压缩任意文本为单行精简摘要并限长，去除多余空白防撑爆交接块。"""
    if text is None:
        return ''
    flat = ' '.join(str(text).split())
    flat = flat.strip()
    if len(flat) > limit:
        flat = flat[: limit - 1].rstrip() + '…'
    return flat


def _strip_leading_markdown_junk(text: str) -> str:
    """温和清理摘要中的 Markdown 残缺标记，避免半句开头或孤立粗体/标题符。

    - 去除行内成对或残余的 '**' / '__' 粗体标记（保留正文文字）；
    - 去除独立 Markdown 标题井号前缀（如 '### '，仅删前缀不删标题文字）；
    - 去掉开头的标题/星号/列表符号等残缺杂符（如 '**：对截图…'）。
    """
    stripped = str(text or '')
    # 粗体/下划线强调标记：无论成对还是残余一律温和移除，只留正文。
    stripped = stripped.replace('**', '').replace('__', '')
    # 独立标题井号前缀：行首或空白后的 1-6 个 # + 空白，仅删前缀。
    stripped = re.sub(r'(?m)(?:(?<=\s)|^)#{1,6}[ \t]+', '', stripped)
    stripped = stripped.lstrip()
    junk = set(' \t\r\n#>*`•·|:：')
    changed = True
    while stripped and changed:
        changed = False
        while stripped and stripped[0] in junk:
            stripped = stripped[1:].lstrip()
            changed = True
        # 去掉开头残留的列表符号 '-'/'+'（如 '- xxx' 残缺列表）。
        if stripped[:1] in ('-', '+'):
            stripped = stripped[1:].lstrip()
            changed = True
    return stripped


def _format_duration(duration_ms: Any) -> str:
    """把毫秒耗时格式化为人类可读的中文时长。"""
    try:
        ms = int(duration_ms or 0)
    except (TypeError, ValueError):
        return ''
    if ms <= 0:
        return ''
    seconds = ms / 1000.0
    if seconds < 60:
        return f'{seconds:.1f} 秒'
    minutes = int(seconds // 60)
    rest = int(seconds % 60)
    if minutes < 60:
        return f'{minutes} 分 {rest} 秒' if rest else f'{minutes} 分钟'
    hours = minutes // 60
    minutes %= 60
    return f'{hours} 时 {minutes} 分' if minutes else f'{hours} 小时'


def _latest_assistant_message(db: Any, thread_id: str) -> dict:
    """读取最新一条助手消息，优先保留正文和完整阶段指标。

    真实 DB 的 slim 投影包含 stage_metrics_json；轻量末条投影不含阶段指标，
    仅在消息列表不可用或其中没有助手消息时作为尾注兜底。mock DB 缺方法、
    不接收 slim 参数或返回异常时均安全降级，不阻断接力推进。
    """
    messages = None
    try:
        messages = db.list_messages(thread_id, slim=True)
    except TypeError:
        # 兼容只实现 list_messages(thread_id) 的旧测试替身。
        try:
            messages = db.list_messages(thread_id)
        except Exception:
            messages = None
    except Exception:
        messages = None
    for msg in reversed(messages or []):
        if isinstance(msg, dict) and str(msg.get('role') or '') == 'assistant':
            return msg
    try:
        last = (db.list_threads_last_messages([thread_id]) or {}).get(thread_id)
        if isinstance(last, dict) and str(last.get('role') or '') == 'assistant':
            return last
    except Exception:
        pass
    return {}


def _is_silence_auto_ended_message(message: Any) -> bool:
    """判断单条助手消息是否由静默看门狗自动收尾（指标或尾注任一命中）。"""
    if not isinstance(message, dict):
        return False
    metrics = message.get('stage_metrics')
    if metrics is None:
        metrics = message.get('stage_metrics_json')
    if isinstance(metrics, str):
        try:
            metrics = json.loads(metrics or '{}')
        except (TypeError, ValueError):
            metrics = {}
    if isinstance(metrics, dict):
        watchdog = metrics.get('silence_watchdog')
        if isinstance(watchdog, dict) and watchdog.get('state') == 'auto_ended':
            return True
    text = '\n'.join(str(message.get(key) or '') for key in
                     ('content', 'content_head', 'content_tail'))
    return _SILENCE_AUTO_ENDED_NOTE in text


def _raw_last_assistant_text(db: Any, thread_id: str) -> str:
    """读取上游会话末条助手消息的原始文本（零模型开销，纯 DB 读取）。

    优先走 list_threads_last_messages 的轻量投影：content_head 是消息开头截断列，
    优先取它保证摘要从完整句首开始，仅 head 为空时才回退 content_tail（尾巴截断
    列容易以半句或残缺 Markdown 开头）；末条不是助手消息时才回退扫消息列表。
    """
    text = ''
    try:
        last_map = db.list_threads_last_messages([thread_id])
        last = (last_map or {}).get(thread_id)
        if last and str(last.get('role') or '') == 'assistant':
            head = str(last.get('content_head') or '')
            tail = str(last.get('content_tail') or '')
            text = head if head.strip() else tail
        else:
            messages = db.list_messages(thread_id, slim=True)
            for msg in reversed(messages or []):
                if isinstance(msg, dict) and str(msg.get('role') or '') == 'assistant':
                    text = str(msg.get('content') or '')
                    break
    except Exception:
        # 摘要读取失败不阻断接力，只降级为无摘要。
        logging.exception('读取上游会话末条助手摘要失败 (thread_id=%s)', thread_id)
        return ''
    return text


def _last_assistant_summary(db: Any, thread_id: str, limit: int = SUMMARY_MAX_CHARS) -> str:
    """提取上游会话末条助手消息的精简摘要（清杂符后按 limit 截断）。"""
    return _compact_text(_strip_leading_markdown_junk(_raw_last_assistant_text(db, thread_id)), limit)


def _is_noise_changed_path(path: str) -> bool:
    """判断变更路径是否为历史 DB 遗留的噪音（工具链缓存/构建产物/锁文件等）。

    路径统一按 / 切分（兼容 \\ 分隔）：任意目录段命中噪音目录，或文件名后缀
    命中噪音扩展名，即视为噪音；大小写不敏感。
    """
    text = str(path or '').strip().replace('\\', '/')
    if not text:
        return True
    segments = [seg for seg in text.split('/') if seg]
    if not segments:
        return True
    lowered = [seg.lower() for seg in segments]
    if any(seg in _NOISE_PATH_SEGMENTS for seg in lowered):
        return True
    filename = lowered[-1]
    return filename.endswith(_NOISE_PATH_SUFFIXES)


def _format_changed_files(files: list[str]) -> str:
    """把变更文件列表格式化为受限单行：最多 CHANGED_FILES_MAX 条且总字符受预算。

    未能全部展示时在末尾附「等共 N 个文件」总览，避免逐条罗列撑爆交接包。
    """
    total = len(files)
    if total <= 0:
        return ''
    shown: list[str] = []
    used = 0
    for raw in files:
        piece = str(raw).strip()
        # 预算计入分隔符宽度，保证拼接后的总字符不超 CHANGED_FILES_MAX_CHARS。
        extra = len(piece) + (1 if shown else 0)
        if len(shown) >= CHANGED_FILES_MAX or used + extra > CHANGED_FILES_MAX_CHARS:
            break
        shown.append(piece)
        used += extra
    if not shown:
        return ''
    text = '、'.join(shown)
    if len(shown) < total:
        text += f' 等共 {total} 个文件'
    return text


def _upstream_changed_files(db: Any, thread_id: str) -> list[str]:
    """读取上游会话最近一轮变更文件列表（优先 get_thread_turn_changed_files，
    其已合并 threads.last_turn_changed_files_json 与最新子代理 changed_files）。"""
    try:
        files = db.get_thread_turn_changed_files(thread_id)
    except Exception:
        logging.exception('读取上游变更文件失败 (thread_id=%s)', thread_id)
        return []
    cleaned = [str(item).strip() for item in (files or []) if str(item or '').strip()]
    # 过滤历史 DB 遗留的噪音路径（工具链缓存/备份/构建产物等），条数与字符预算由 _format_changed_files 统一控制。
    return [item for item in cleaned if not _is_noise_changed_path(item)]


def _normalize_prompt(prompt: str, limit: int) -> str:
    """规范化接力任务指令：保留原有换行与分段列表结构，仅做无害清理。

    - 统一 \r\n / \r 为 \n；折叠 3 个及以上连续空行为 2 个换行；
    - 去除每行尾部多余空白与整体首尾空白；
    - 超限时按字符截断并附省略号，绝不压成无换行单行。
    """
    text = str(prompt or '').replace('\r\n', '\n').replace('\r', '\n')
    out: list[str] = []
    blank_run = 0
    for line in text.split('\n'):
        line = line.rstrip()
        if not line.strip():
            blank_run += 1
            continue
        if out and blank_run:
            # 3 个及以上连续空行折叠为 2 个换行（保留 1 个空行）。
            out.extend([''] * (1 if blank_run >= 3 else blank_run))
        blank_run = 0
        out.append(line)
    text = '\n'.join(out).strip()
    if len(text) > limit:
        text = text[: limit - 1].rstrip() + '…'
    return text


def _clamp_handoff_header(header: str) -> str:
    """对交接包头部施加总预算护栏：超预算时按行安全截断并附省略标记。

    保证多上游拼装后的头部永不膨胀成数千字；优先回退到完整行边界，单行
    超长时才硬截，截断标记自身也计入 HANDOFF_HEADER_MAX_CHARS 预算。
    """
    if len(header) <= HANDOFF_HEADER_MAX_CHARS:
        return header
    marker = '\n…（交接包头过长，已截断）'
    budget = max(1, HANDOFF_HEADER_MAX_CHARS - len(marker))
    trimmed = header[:budget]
    cut = trimmed.rfind('\n')
    if cut < 1:
        # 找不到安全行边界（首个上游行自身超长），退化为硬截。
        cut = budget
    return trimmed[:cut].rstrip() + marker


_SUMMARY_LINE_PREFIX = '  末条摘要：'
_FILES_LINE_PREFIX = '  变更文件：'
# 摘要比例收紧时的保底下限：低于该值宁可整条丢弃摘要，也不留无法阅读的残句。
_MIN_RENDERABLE_SUMMARY = 20


def _clamp_links_header(header: str) -> str:
    """将前置会话链接压成单行，并在超预算时附省略号。"""
    if len(header) <= HANDOFF_HEADER_MAX_CHARS:
        return header
    marker = '…'
    budget = max(0, HANDOFF_HEADER_MAX_CHARS - len(marker))
    return header[:budget].rstrip() + marker


def build_handoff_context(db: Any, relay: dict) -> str:
    """按接力模式零模型开销组装下游输入，并衔接原始任务指令。

    handoff_mode：
    - 'none'：仅发送规范化原始指令，不读取任何上游数据（默认）；
    - 'links'：仅附一行前置会话链接，不读取摘要、文件或耗时；
    - 'summary'：完整摘要 + 变更文件清单；
    - 'diff_only'：仅状态与变更文件清单；
    - 'minimal'：仅标题与状态。

    历史模式的头部总预算护栏（HANDOFF_HEADER_MAX_CHARS）：所有上游会话的标题与
    状态头行无条件完整生成、绝不整条截丢；超预算时按阶梯降级——①按比例收紧
    每条摘要限长 → ②丢弃变更文件行 → ③丢弃摘要行仅留标题+状态；只有极端几十路
    上游连纯标题行都放不下时，才对尾部做按行截断并附省略标记。
    """
    relay = relay if isinstance(relay, dict) else {}
    mode = str(relay.get('handoff_mode') or 'none').strip() or 'none'
    raw_prompt = str(relay.get('prompt') or '')

    # 仅发指令模式必须在任何上游查询前短路，连标题也不读取。
    if mode == 'none':
        return _normalize_prompt(raw_prompt, PROMPT_MAX_CHARS)

    watch_ids = [str(item).strip() for item in (relay.get('watch_thread_ids') or []) if str(item or '').strip()]
    failed = {str(item) for item in (relay.get('failed_ids') or [])}

    # 仅附链接模式只读取标题与终态，不触碰末条摘要、变更文件和耗时。
    if mode == 'links':
        prompt = _normalize_prompt(raw_prompt, PROMPT_MAX_CHARS)
        if not watch_ids:
            return prompt
        refs: list[str] = []
        for wid in watch_ids:
            try:
                thread = db.get_thread(wid) or {}
            except Exception:
                thread = {}
            from .thread_titles import format_markdown_link_title
            title = format_markdown_link_title(thread.get('title') or wid)
            status = str(thread.get('last_status') or 'unknown')
            is_failed = wid in failed or (status in TERMINAL_THREAD_STATUSES and status != 'done')
            ref = f'[{title}](conversation://{wid})'
            if is_failed:
                ref += '（失败）'
            refs.append(ref)
        header = _clamp_links_header('前置会话：' + '、'.join(refs))
        return header + ('\n\n' + prompt if prompt else '')
    # >=3 个上游时启用更紧的摘要预算，防多上游拼接后头部膨胀。
    summary_limit = MULTI_UPSTREAM_SUMMARY_MAX_CHARS if len(watch_ids) >= 3 else SUMMARY_MAX_CHARS

    entries: list[dict] = []
    for wid in watch_ids:
        try:
            thread = db.get_thread(wid) or {}
        except Exception:
            thread = {}
        from .thread_titles import format_markdown_link_title
        title = format_markdown_link_title(thread.get('title') or wid)
        status = str(thread.get('last_status') or 'unknown')
        # 结果口径：登记为失败、或终态不是 done，均按失败标注。
        is_failed = wid in failed or (status in TERMINAL_THREAD_STATUSES and status != 'done')
        outcome_label = '失败' if is_failed else ('已完成' if status == 'done' else status)
        header = f'- [{title}](conversation://{wid}) · 状态：{status}（{outcome_label}）'
        duration_text = _format_duration(thread.get('last_duration_ms'))
        if duration_text:
            header += f' · 耗时：{duration_text}'
        entries.append({
            'header': header,
            # 原始摘要文本只读一次，降级重渲染时不再重复查询 DB。
            'raw_text': _raw_last_assistant_text(db, wid) if mode == 'summary' else '',
            'files': _upstream_changed_files(db, wid) if mode in ('summary', 'diff_only') else [],
        })

    # 所有上游的标题与状态头行无条件完整保留。
    header_lines = ['【跨会话接力交接包】'] + [e['header'] for e in entries]
    base_len = len('\n'.join(header_lines))

    def render(limit: int, with_files: bool, with_summary: bool) -> list[str]:
        # 按每个上游依次输出「标题行 → 该上游末条摘要 → 该上游变更文件」，
        # 标题与对应摘要/文件紧密相邻，多路汇合时不脱节；总字符数与集中排版完全一致。
        lines = ['【跨会话接力交接包】']
        for entry in entries:
            lines.append(entry['header'])
            if with_summary:
                summary = _compact_text(_strip_leading_markdown_junk(entry['raw_text']), limit) \
                    if entry['raw_text'] else ''
                if summary:
                    lines.append(_SUMMARY_LINE_PREFIX + summary)
            if with_files:
                files_text = _format_changed_files(entry['files'])
                if files_text:
                    lines.append(_FILES_LINE_PREFIX + files_text)
        return lines

    def over_budget(lines: list[str]) -> bool:
        return len('\n'.join(lines)) > HANDOFF_HEADER_MAX_CHARS

    include_summary = mode == 'summary'
    include_files = mode in ('summary', 'diff_only')
    lines = render(summary_limit, include_files, include_summary)
    if over_budget(lines):
        if include_summary:
            # ①按比例收紧每条摘要限长（先保住变更文件行），②仍超则丢文件行，
            # ③再超则仅保留标题+状态；每级都保证头行完整。
            files_cost = 0
            for entry in entries:
                files_text = _format_changed_files(entry['files'])
                if files_text:
                    files_cost += 1 + len(_FILES_LINE_PREFIX + files_text)
            avail = HANDOFF_HEADER_MAX_CHARS - base_len - files_cost
            per = avail // max(1, len(entries)) - (1 + len(_SUMMARY_LINE_PREFIX))
            if per >= _MIN_RENDERABLE_SUMMARY:
                lines = render(min(summary_limit, per), include_files, True)
                if over_budget(lines):
                    lines = render(min(summary_limit, per), False, True)
            else:
                # 保留文件行连保底摘要都放不下：丢弃文件行后再按比例收紧摘要，
                # 让每条摘要仍紧跟其标题行露出，而不是直接整包退化为纯标题。
                avail2 = HANDOFF_HEADER_MAX_CHARS - base_len
                per2 = avail2 // max(1, len(entries)) - (1 + len(_SUMMARY_LINE_PREFIX))
                if per2 >= _MIN_RENDERABLE_SUMMARY:
                    lines = render(min(summary_limit, per2), False, True)
                else:
                    lines = render(0, False, False)
            if over_budget(lines):
                lines = render(0, False, False)
        elif include_files:
            # diff_only：变更文件行整体超预算时退化为仅标题+状态。
            lines = render(0, False, False)
        if over_budget(lines):
            # 极端兜底：连纯标题行都放不下时，按行安全截断尾部并附标记。
            lines = _clamp_handoff_header('\n'.join(lines)).split('\n')

    context = '\n'.join(lines)
    prompt = str(relay.get('prompt') or '').strip()
    if prompt:
        # 接力指令保留原有换行与分段结构，不再暴力压成单行。
        context += '\n\n【接力任务指令】\n' + _normalize_prompt(prompt, PROMPT_MAX_CHARS)
    return context


def _option_is_recommended(option: dict) -> bool:
    """判断单个选项是否带明确推荐标记（recommended / is_recommended / 文案标注）。"""
    if not isinstance(option, dict):
        return False
    for key in ('recommended', 'is_recommended', 'isRecommended'):
        value = option.get(key)
        if isinstance(value, bool):
            if value:
                return True
        elif isinstance(value, str) and value.strip().lower() in ('1', 'true', 'yes', 'on'):
            return True
    raw_label = option.get('label') or option.get('title') or option.get('value') or ''
    _, marked = interactive_questions.strip_recommended_label(str(raw_label))
    return marked


def _confirm_recommendation(question: dict) -> bool | None:
    """解析 confirm 题的明确推荐值；无明确推荐时返回 None（绝不盲猜）。"""
    value = question.get('recommended')
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        token = value.strip().lower()
        if token in _CONFIRM_TRUE_TOKENS:
            return True
        if token in _CONFIRM_FALSE_TOKENS:
            return False
    return None


def extract_recommended_answers(question_payload: dict) -> dict | None:
    """从待回答提问中解析推荐项，构造符合 interactive_questions 提交格式的应答。

    返回格式：{question_id: {'selected': [选项值...], 'other_text': ''}}。
    只有当所有题目都能唯一确定明确推荐项时才返回该结构；任意一题缺少明确
    推荐项（含文本题、无推荐选项、单选多推荐）都返回 None，绝不盲猜。
    """
    payload = question_payload if isinstance(question_payload, dict) else {}
    raw_questions = payload.get('questions')
    if not isinstance(raw_questions, list) or not raw_questions:
        # 兼容单题 confirm/select 结构：payload 自身即问题定义。
        if payload.get('input_kind') or payload.get('options') or payload.get('id'):
            raw_questions = [payload]
        else:
            return None
    answers: dict[str, dict[str, Any]] = {}
    for question in raw_questions:
        if not isinstance(question, dict):
            return None
        qid = str(question.get('id') or question.get('question_id') or '').strip()
        if not qid:
            return None
        kind = str(question.get('input_kind') or '').strip().lower()
        if kind == 'confirm':
            recommendation = _confirm_recommendation(question)
            if recommendation is None:
                return None
            answers[qid] = {'selected': [recommendation], 'other_text': ''}
            continue
        options = question.get('options') if isinstance(question.get('options'), list) else None
        if not options:
            # 文本题或无选项题无法确定推荐项。
            return None
        values: list[Any] = []
        for option in options:
            if isinstance(option, dict) and _option_is_recommended(option):
                value = option.get('value', option.get('id', option.get('label')))
                if value is None or (isinstance(value, str) and not value.strip()):
                    return None
                values.append(value)
        if not values:
            return None
        multi = bool(question.get('multi_select') or question.get('multiSelect') or question.get('is_multi_select'))
        if not multi and len(values) > 1:
            # 单选题出现多个推荐项，无法唯一确定。
            return None
        answers[qid] = {'selected': values, 'other_text': ''}
    return answers or None


class ThreadRelayService:
    """跨会话零耗接力服务：结束事件驱动 + 兜底巡检 + 原子触发执行。"""

    def __init__(self, db: Any, runner: Any, *, push_hub: Any = None, reminder_service: Any = None,
                 runtime_dir: Any = None, poll_interval: float = 5.0, instance_id: str = '') -> None:
        self.db = db
        self.runner = runner
        self.push_hub = push_hub
        self.reminder_service = reminder_service
        self.runtime_dir = Path(runtime_dir) if runtime_dir else None
        try:
            self.poll_interval = max(1.0, float(poll_interval))
        except (TypeError, ValueError):
            self.poll_interval = 5.0
        self.instance_id = str(instance_id or config.HUB_INSTANCE_ID)
        # 默认处于可巡检状态：允许不经 start() 直接调用 tick()（兜底补漏入口）。
        self._stopped = False
        self._stop_event: asyncio.Event | None = None
        self._poll_task: asyncio.Task[None] | None = None
        # 入队成功但终态写库失败时的进程内兜底，阻止本实例后续 tick 重发。
        self._completed_relay_ids: set[str] = set()
        # 同一条接力从领取到 enqueue_turn 完成前只允许一个协程派发，覆盖回调与巡检并发。
        self._dispatching_relay_ids: set[str] = set()

    # ---------------- 生命周期 ----------------

    def start(self) -> None:
        """启动 5 秒兜底巡检循环（与主槽判定解耦，tick 内部再判 can_claim）。"""
        if self._poll_task is not None and not self._poll_task.done():
            return
        self._stopped = False
        self._stop_event = asyncio.Event()
        self._poll_task = asyncio.create_task(self._poll_loop(), name='thread-relay-loop')

    async def stop(self) -> None:
        """停止兜底巡检循环，不中断已触发下游会话的运行。"""
        self._stopped = True
        if self._stop_event is not None:
            self._stop_event.set()
        task = self._poll_task
        self._poll_task = None
        if task is not None:
            await asyncio.gather(task, return_exceptions=True)

    def can_claim(self) -> bool:
        """仅主槽（single 或 router_state 指向的 blue/green）执行兜底巡检。"""
        if self._stopped:
            return False
        slot = str(config.HUB_SLOT or 'single')
        if slot == 'single':
            return True
        base = self.runtime_dir if self.runtime_dir is not None else config.HUB_RUNTIME_DIR
        state_path = os.environ.get('HUB_ROUTER_STATE_PATH', '')
        path = Path(state_path) if state_path else Path(base) / 'router_state.json'
        try:
            state = json.loads(path.read_text())
            return slot in ('blue', 'green') and state['active_slot'] == slot
        except (OSError, ValueError, KeyError, TypeError):
            return False

    async def _poll_loop(self) -> None:
        """后台巡检循环：每 poll_interval 秒执行一次 tick()。"""
        stop_event = self._stop_event
        while not self._stopped:
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception:
                logging.exception('接力引擎兜底巡检 tick 执行异常')
            if self._stopped:
                break
            try:
                if stop_event is not None:
                    await asyncio.wait_for(stop_event.wait(), timeout=self.poll_interval)
                    break
                await asyncio.sleep(self.poll_interval)
            except asyncio.TimeoutError:
                continue
            except asyncio.CancelledError:
                raise

    def _resolve_upstream_relay_status(self, thread_id: str, outcome_status: str) -> str:
        """校验上游结果：done 轮次若末条助手消息被看门狗收尾则按中断处理。"""
        status = str(outcome_status or '').strip().lower()
        if status == 'done' and _is_silence_auto_ended_message(
                _latest_assistant_message(self.db, thread_id)):
            return 'interrupted'
        return status

    # ---------------- 上游开始 / 兜底巡检补漏 ----------------

    def _build_relay_event_payload(self, relay: dict) -> dict:
        """组装前端刷新接力所需的完整摘要，标题读取失败时回退上游 ID。"""
        relay = relay if isinstance(relay, dict) else {}
        watch_ids = [str(wid) for wid in (relay.get('watch_thread_ids') or [])]
        titles: list[str] = []
        for wid in watch_ids:
            try:
                thread = self.db.get_thread(wid) or {}
            except Exception:
                thread = {}
            titles.append(str(thread.get('title') or wid))
        return {
            'id': str(relay.get('id') or ''),
            'relay_id': str(relay.get('id') or ''),
            'target_thread_id': str(relay.get('target_thread_id') or ''),
            'watch_thread_ids': watch_ids,
            'watch_titles': titles,
            'completed_ids': list(relay.get('completed_ids') or []),
            'failed_ids': list(relay.get('failed_ids') or []),
            'trigger_on': str(relay.get('trigger_on') or ''),
            'auto_accept_recommended': bool(relay.get('auto_accept_recommended')),
            'status': str(relay.get('status') or ''),
            'prompt_preview': str(relay.get('prompt') or '')[:80],
            'last_error': str(relay.get('last_error') or ''),
        }

    def _bump_target_thread(self, relay: dict) -> None:
        """目标线程摘要含接力进度，安全推进其缓存版本。"""
        bump = getattr(self.runner, 'bump_thread_state', None)
        target_id = str((relay or {}).get('target_thread_id') or '')
        if target_id and callable(bump):
            try:
                bump(target_id)
            except Exception:
                logging.exception('接力目标线程版本推进失败 (target_id=%s)', target_id)

    def _upstream_is_running(self, thread_id: str, thread: dict | None = None) -> bool:
        """综合运行器、持久状态与未暂停队列判断上游是否仍在连续工作。"""
        running = getattr(self.runner, 'is_running', None)
        if callable(running):
            try:
                if running(thread_id):
                    return True
            except Exception:
                logging.exception('接力上游运行态读取异常 (watch=%s)', thread_id)
        if thread is None:
            try:
                thread = self.db.get_thread(thread_id) or {}
            except Exception:
                thread = {}
        if str(thread.get('last_status') or '') == 'running':
            return True
        queued = getattr(self.runner, '_queued_turns', None)
        if isinstance(queued, dict) and queued.get(thread_id):
            paused = getattr(self.runner, 'is_queue_paused', None)
            if callable(paused):
                try:
                    return not bool(paused(thread_id))
                except Exception:
                    pass
            paused_map = getattr(self.runner, '_queue_paused', {})
            if isinstance(paused_map, dict):
                return not bool(paused_map.get(thread_id))
            return True
        return False

    def handle_upstream_started(self, thread_id: str) -> list[dict]:
        """同步回退上游结束标记并广播，兼容同步/异步调用且不阻断启动链路。"""
        wid = str(thread_id or '').strip()
        if not wid:
            return []
        try:
            affected = self.db.reset_relay_upstream_progress(wid) or []
        except Exception:
            logging.exception('接力上游开始回退异常 (watch=%s)', wid)
            return []
        for relay in affected:
            self._bump_target_thread(relay)
        if affected:
            self._broadcast_relay_updated(
                [self._build_relay_event_payload(relay) for relay in affected],
                reason='upstream_started')
        return affected

    def _broadcast_progress_relays(self, relay_ids: set[str]) -> None:
        """广播尚未触发、仅进度或阻塞恢复发生变化的完整接力摘要。"""
        relays: list[dict] = []
        for rid in relay_ids:
            try:
                fresh = self.db.get_thread_relay(rid)
            except Exception:
                continue
            if fresh and str(fresh.get('status') or '') in ('waiting', 'blocked'):
                relays.append(self._build_relay_event_payload(fresh))
                self._bump_target_thread(fresh)
        if relays:
            self._broadcast_relay_updated(relays, reason='progress')

    async def tick(self, now_ts: float | None = None) -> int:
        """巡检 waiting/blocked 规则：纠正陈旧标记、补记结束上游并重试齐活规则。"""
        if not self.can_claim():
            return 0
        try:
            waiting = self.db.list_thread_relays(status='waiting', limit=500)
            blocked = self.db.list_thread_relays(status='blocked', limit=500)
        except Exception:
            logging.exception('接力兜底巡检读取等待规则失败')
            return 0
        relays = [*waiting, *blocked]
        before = {str(r['id']): str(r.get('status') or '')
                  for r in relays if isinstance(r, dict) and r.get('id')}
        ready: dict[str, dict] = {}
        progress_ids: set[str] = set()
        reset_ids: set[str] = set()
        for relay in relays:
            if not isinstance(relay, dict):
                continue
            watch_ids = [str(w) for w in (relay.get('watch_thread_ids') or []) if str(w or '').strip()]
            recorded = {str(x) for x in (relay.get('completed_ids') or [])} | {
                str(x) for x in (relay.get('failed_ids') or [])}
            any_running = False
            for wid in watch_ids:
                try:
                    thread = self.db.get_thread(wid) or {}
                except Exception:
                    thread = {}
                if self._upstream_is_running(wid, thread):
                    any_running = True
                    if wid in recorded and wid not in reset_ids:
                        reset_ids.add(wid)
                        self.handle_upstream_started(wid)
                    continue
                if wid in recorded:
                    continue
                status = str(thread.get('last_status') or '')
                if not thread or status not in TERMINAL_THREAD_STATUSES:
                    continue
                # 重启/切槽后以消息指标复核 done，避免看门狗假完成被兜底巡检放行。
                status = self._resolve_upstream_relay_status(wid, status)
                try:
                    results = self.db.record_relay_upstream_outcome(wid, status)
                    progress_ids.add(str(relay.get('id') or ''))
                except Exception:
                    logging.exception('接力兜底补记上游结果失败 (watch=%s)', wid)
                    continue
                for fresh in results:
                    if isinstance(fresh, dict) and fresh.get('id'):
                        ready[str(fresh['id'])] = fresh
            # 已登记齐活但曾因上游自身活跃租约错过回调的规则，由巡检重新交给原子抢锁。
            if (not any_running and str(relay.get('status') or '') == 'waiting'
                    and watch_ids and recorded >= set(watch_ids)
                    and not (str(relay.get('trigger_on') or '') == 'done'
                             and {str(x) for x in (relay.get('failed_ids') or [])})):
                ready[str(relay['id'])] = relay
        self._notify_blocked_relays(before)
        progress_ids -= set(ready)
        self._broadcast_progress_relays(progress_ids)
        triggered = 0
        for rid, relay in ready.items():
            try:
                outcome = await self._execute_relay(relay)
            except Exception:
                logging.exception('接力兜底触发执行异常 (relay_id=%s)', rid)
                continue
            if outcome.get('triggered'):
                triggered += 1
        return triggered

    # ---------------- 上游结束事件入口 ----------------

    async def handle_upstream_finished(self, thread_id: str, outcome_status: str) -> list[dict]:
        """登记上游结束结果并推进所有盯守它的接力规则。

        - 有规则因失败转 blocked：发送接力阻塞通知并广播全局 relay_updated；
        - 主槽齐活规则：逐条经 _execute_relay 原子领取后触发下游，返回触发结果列表；
        - 蓝绿排空旧槽：仅落库并广播进度，交由新主槽 tick 接手触发。
        """
        wid = str(thread_id or '').strip()
        if not wid:
            return []
        watching = self.db.list_thread_relays(watch_thread_id=wid, status='waiting')
        blocked = self.db.list_thread_relays(watch_thread_id=wid, status='blocked')
        before = {str(r['id']): str(r.get('status') or '')
                  for r in [*watching, *blocked] if isinstance(r, dict)}
        outcome_status = self._resolve_upstream_relay_status(wid, outcome_status)
        results = self.db.record_relay_upstream_outcome(wid, outcome_status)
        self._notify_blocked_relays(before)
        # 蓝绿排空中的旧槽只落库与广播进度，下游统一由新主槽巡检原子领取触发。
        if not self.can_claim():
            self._broadcast_progress_relays(set(before))
            return []
        self._broadcast_progress_relays(set(before) - {str(r.get('id') or '') for r in results})
        executed: list[dict] = []
        for relay in results:
            if not isinstance(relay, dict):
                continue
            try:
                executed.append(await self._execute_relay(relay))
            except Exception:
                logging.exception('接力规则触发执行异常 (relay_id=%s)', relay.get('id'))
        return executed

    def _notify_blocked_relays(self, before: dict[str, str]) -> None:
        """对比登记前快照，对刚转 blocked 的规则发送通知并广播 relay_updated。"""
        newly_blocked: list[dict] = []
        for rid, old_status in before.items():
            if old_status != 'waiting':
                continue
            try:
                fresh = self.db.get_thread_relay(rid)
            except Exception:
                continue
            if fresh and str(fresh.get('status') or '') == 'blocked':
                newly_blocked.append(fresh)
        if not newly_blocked:
            return
        for relay in newly_blocked:
            notify = getattr(self.reminder_service, 'notify_relay_blocked', None) \
                if self.reminder_service is not None else None
            if callable(notify):
                try:
                    notify(relay)
                except Exception:
                    logging.exception('接力阻塞提醒回调异常 (relay_id=%s)', relay.get('id'))
            push = self.push_hub
            if push is not None and hasattr(push, 'notify_task_event'):
                try:
                    push.notify_task_event(
                        event_type='relay',
                        scope='cloud',
                        target_id=str(relay.get('target_thread_id') or ''),
                        title='接力已阻塞',
                        body=str(relay.get('last_error') or '上游会话未按预期完成')[:160],
                        status='blocked',
                        dedup_token=f'relay:{relay.get("id")}:blocked',
                    )
                except Exception:
                    logging.exception('接力阻塞推送异常 (relay_id=%s)', relay.get('id'))
        self._broadcast_relay_updated(
            [self._build_relay_event_payload(relay) for relay in newly_blocked], reason='blocked')
        for relay in newly_blocked:
            self._bump_target_thread(relay)

    # ---------------- 触发执行 ----------------

    def _claim_forced_relay(self, relay_id: str) -> dict[str, Any] | None:
        """原子领取 waiting/blocked 规则；仅放宽上游齐活条件，不放宽互斥。"""
        now = time.time()
        # 强制触发使用独立租约所有者，避免同槽自动 tick 在 force 执行期间续租夺锁。
        force_owner = f'{self.instance_id}:force:{uuid.uuid4().hex}'
        with self.db._lock:
            self.db._before_write()
            with self.db._connect() as conn:
                if not conn.in_transaction:
                    conn.execute('BEGIN IMMEDIATE')
                cur = conn.execute(
                    """
                    UPDATE thread_relays
                    SET lease_instance_id = ?, lease_until = ?, updated_at = ?
                    WHERE id = ? AND status IN ('waiting', 'blocked')
                      AND lease_until <= ?
                    """,
                    (force_owner, now + 120.0, now, relay_id, now),
                )
                if not cur.rowcount:
                    return None
                row = conn.execute('SELECT * FROM thread_relays WHERE id = ?', (relay_id,)).fetchone()
                claimed = self.db._row_to_thread_relay(row) if row else None
            if claimed is not None:
                self.db._after_write(thread_id=str(claimed.get('target_thread_id') or ''))
            return claimed

    async def _execute_relay(self, relay: dict, *, force: bool = False) -> dict:
        """进程内按 relay_id 互斥派发，并在成功或异常后可靠释放标记。"""
        rid = str((relay if isinstance(relay, dict) else {}).get('id') or '').strip()
        if not rid:
            return {'triggered': False, 'reason': 'missing_relay'}
        if rid in self._dispatching_relay_ids:
            return {'triggered': False, 'reason': 'lease_busy'}
        self._dispatching_relay_ids.add(rid)
        try:
            return await self._execute_relay_once(relay, force=force)
        finally:
            self._dispatching_relay_ids.discard(rid)

    async def _execute_relay_once(self, relay: dict, *, force: bool = False) -> dict:
        """触发单条接力规则：组装交接包并按目标会话偏好唤醒下游。

        所有触发均先原子领取租约；force 仅放宽上游必须结束的条件，并允许
        blocked 规则手动放行。抢锁失败返回 lease_busy，成功触发置 triggered。
        """
        relay = relay if isinstance(relay, dict) else {}
        rid = str(relay.get('id') or '').strip()
        if not rid:
            return {'triggered': False, 'reason': 'missing_relay'}
        if rid in self._completed_relay_ids:
            return {'triggered': False, 'reason': 'already_triggered'}
        if force:
            claimed = self._claim_forced_relay(rid)
            if claimed is None:
                return {'triggered': False, 'reason': 'lease_busy'}
            relay = claimed
        else:
            # 领取前以最新持久状态复核，避免完成回调和 tick 使用过期快照。
            try:
                latest = self.db.get_thread_relay(rid)
            except Exception:
                return {'triggered': False, 'reason': 'not_ready'}
            if not latest or str(latest.get('status') or '') != 'waiting':
                return {'triggered': False, 'reason': 'not_ready'}
            relay = latest
            watch_ids = [str(wid) for wid in (relay.get('watch_thread_ids') or [])]
            for wid in watch_ids:
                try:
                    thread = self.db.get_thread(wid) or {}
                except Exception:
                    thread = {}
                if self._upstream_is_running(wid, thread):
                    self.handle_upstream_started(wid)
                    return {'triggered': False, 'reason': 'upstream_running'}
            completed = {str(x) for x in (relay.get('completed_ids') or [])}
            failed = {str(x) for x in (relay.get('failed_ids') or [])}
            if not (completed | failed) >= set(watch_ids):
                return {'triggered': False, 'reason': 'not_ready'}
            if str(relay.get('trigger_on') or '') == 'done' and failed:
                return {'triggered': False, 'reason': 'not_ready'}
            claimed = self.db.claim_due_thread_relay(rid, self.instance_id)
            if claimed is None:
                return {'triggered': False, 'reason': 'lease_busy'}
            relay = claimed
        target_id = str(relay.get('target_thread_id') or '').strip()
        try:
            target = self.db.get_thread(target_id) or {}
        except Exception:
            target = {}
        # 归一化目标会话执行模式，仅接受三种合法值，历史脏值回落读写执行。
        permission_mode = str(target.get('permission_mode') or '').strip().lower()
        if permission_mode not in ('auto', 'plan', 'delegate'):
            permission_mode = 'auto'
        # 归一化目标会话的账号锁：自动模式忽略残留账号，未知模式不强行指定账号。
        preferred_account_mode = str(target.get('preferred_account_mode') or '').strip().lower()
        preferred_account = str(target.get('preferred_account') or '').strip()
        account_mode = account = None
        if preferred_account_mode == 'fixed' and preferred_account:
            account_mode, account = 'fixed', preferred_account
        elif preferred_account_mode == 'auto':
            account_mode = 'auto'
        # 清洗目标会话继承的脏模型/冗余档位（如 MODEL_PLACEHOLDER_M26+xhigh），
        # 发生纠正回退时记 warning 并回写目标线程实现持久自愈，避免每次触发重复报错。
        engine = str(target.get('preferred_engine') or 'agy')
        model = str(target.get('preferred_model') or '')
        effort = str(target.get('preferred_effort') or '')
        try:
            safe_model, safe_effort, changed = resolve_safe_model_choice(self.db, engine, model, effort)
        except Exception:
            logging.exception('接力目标模型安全清洗异常 (relay_id=%s target_id=%s)', rid, target_id)
            safe_model, safe_effort, changed = model, effort, False
        if changed:
            logging.warning(
                '接力目标会话模型无效已自动回退 (relay_id=%s target_id=%s 旧模型=%s 旧档位=%s 回退后=%s 新档位=%s)',
                rid, target_id, model or '(空)', effort or '(空)',
                safe_model or '(CLI 默认)', safe_effort or '(空)')
            try:
                self.db.update_thread(target_id, preferred_model=safe_model, preferred_effort=safe_effort)
            except Exception:
                logging.exception('接力目标模型回写失败 (target_id=%s)', target_id)
        try:
            handoff = build_handoff_context(self.db, relay)
            # 真实运行器与支持扩展参数的替身显式接收账号策略及会话子代理覆盖；
            # 参数名严格对齐 cli_runners.ThreadRunManager.enqueue_turn，旧精简签名保持兼容。
            account_options = {}
            workspace_dir = str(target.get('workspace_dir') or '') or None
            # 接力附件逐项校验：个别文件缺失仅记 warning，不阻塞其余附件与整个触发。
            valid_attachments: list[dict] = []
            for item in relay.get('attachments') or []:
                try:
                    valid_attachments.extend(validate_existing_attachments(
                        workspace_dir or '', [item], touch=False))
                except (ValueError, OSError, TypeError):
                    logging.warning(
                        '接力附件文件缺失或无效，已跳过 (relay_id=%s target_id=%s rel_path=%s)',
                        rid, target_id, item.get('rel_path') if isinstance(item, dict) else '')
            try:
                parameters = list(inspect.signature(self.runner.enqueue_turn).parameters.values())
                parameter_names = {p.name for p in parameters}
                accepts_options = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in parameters)
                if accepts_options or {'account_mode', 'account'} <= parameter_names:
                    account_options = {'account_mode': account_mode, 'account': account}
                if valid_attachments and (accepts_options or 'attachments' in parameter_names):
                    account_options['attachments'] = valid_attachments
                    if accepts_options or 'attachment_folders' in parameter_names:
                        folders: list[str] = []
                        root = (Path(workspace_dir) / '.tailai_uploads').resolve() if workspace_dir else None
                        for item in valid_attachments:
                            rel_path = str(item.get('rel_path') or '').replace('\\', '/')
                            folder_name = rel_path.split('/', 1)[0]
                            if root is not None and UPLOAD_FOLDER_RE.match(folder_name):
                                folder = str(root / folder_name)
                                if folder not in folders:
                                    folders.append(folder)
                        if folders:
                            account_options['attachment_folders'] = folders
                override = target.get('subagent_override')
                if isinstance(override, dict):
                    subagent_options = {
                        'default_subagent': override.get('harness', ''),
                        'default_subagent_model': override.get('model', ''),
                        'default_subagent_effort': override.get('effort', ''),
                        'default_subagent_account': override.get('account', ''),
                        'default_subagent_account_locked': override.get('account_locked'),
                    }
                    # 无锁定字段的旧覆盖不显式传 None，交由运行链路按锁定表判断；
                    # 无 **kwargs 时逐项筛选签名支持的参数，避免部分签名丢失全部覆盖。
                    subagent_options = {key: value for key, value in subagent_options.items()
                                        if value is not None}
                    if not accepts_options:
                        subagent_options = {key: value for key, value in subagent_options.items()
                                            if key in parameter_names}
                    account_options.update(subagent_options)
            except (TypeError, ValueError):
                # 无法探测签名的历史替身按旧方式调用，避免引入额外异常。
                pass
            result = await self.runner.enqueue_turn(
                target_id,
                handoff,
                engine=engine,
                model=safe_model,
                effort=safe_effort,
                exit_choice=str(target.get('preferred_exit') or 'auto'),
                permission_mode=permission_mode,
                workspace_dir=workspace_dir,
                **account_options,
            )
        except Exception as exc:
            error_text = str(exc)[:500]
            try:
                self.db.update_thread_relay(rid, status='failed', last_error=error_text)
            except Exception:
                logging.exception('接力失败状态回写异常 (relay_id=%s)', rid)
            failed_relay = self.db.get_thread_relay(rid) or {**relay, 'status': 'failed', 'last_error': error_text}
            self._broadcast_relay_updated(
                [self._build_relay_event_payload(failed_relay)], reason='failed')
            self._bump_target_thread(failed_relay)
            return {'triggered': False, 'reason': 'error', 'error': error_text}
        # 正常终态写库成功时由持久 status 防重；仅写库失败时启用进程内兜底。
        notify = getattr(self.reminder_service, 'notify_relay_triggered', None) \
            if self.reminder_service is not None else None
        try:
            updated = self.db.update_thread_relay(
                rid, status='triggered', triggered_at=time.time(), last_error='')
        except Exception as state_exc:
            self._completed_relay_ids.add(rid)
            logging.exception(
                '接力已成功入队但触发终态写库失败，改记 failed 防重发 (relay_id=%s)', rid)
            try:
                updated = self.db.update_thread_relay(
                    rid, status='failed',
                    last_error=f'接力已成功入队，但触发状态回写失败：{str(state_exc)[:300]}')
            except Exception:
                logging.exception('接力失败兜底状态回写仍失败 (relay_id=%s)', rid)
                updated = {**relay, 'status': 'failed',
                           'last_error': f'接力已成功入队，但触发状态回写失败：{str(state_exc)[:300]}'}
        if callable(notify):
            try:
                notify(updated or relay)
            except Exception:
                logging.exception('接力触发提醒回调异常 (relay_id=%s)', rid)
        if self.push_hub is not None and hasattr(self.push_hub, 'notify_task_event'):
            try:
                self.push_hub.notify_task_event(
                    event_type='relay',
                    scope='cloud',
                    target_id=target_id,
                    title='接力已触发',
                    body=str(relay.get('prompt') or '')[:160],
                    status='triggered',
                    dedup_token=f'relay:{rid}:triggered',
                )
            except Exception:
                logging.exception('接力触发推送异常 (relay_id=%s)', rid)
        self._broadcast_relay_updated(
            [self._build_relay_event_payload(updated or relay)], reason='triggered')
        self._bump_target_thread(updated or relay)
        return {'triggered': True, 'relay': updated or relay, 'result': result}

    async def trigger_relay_now(self, relay_id: str) -> dict:
        """立即强制触发：waiting/blocked 规则不等上游、基于当前快照直接唤醒下游。"""
        rid = str(relay_id or '').strip()
        relay = self.db.get_thread_relay(rid)
        if relay is None:
            raise KeyError('接力规则不存在')
        if rid in self._completed_relay_ids:
            return {'triggered': False, 'reason': 'already_triggered'}
        if str(relay.get('status') or '') == 'triggered':
            raise ValueError('接力已触发，无需重复执行')
        if str(relay.get('status') or '') not in ('waiting', 'blocked'):
            raise ValueError('仅等待中或已阻塞的接力可立即触发')
        return await self._execute_relay(relay, force=True)

    def _broadcast_relay_updated(self, relays: list[dict], *, reason: str) -> None:
        """统一补齐完整摘要后广播；广播失败不影响主流程。"""
        broadcast = getattr(self.runner, 'broadcast_global', None)
        if not callable(broadcast):
            return
        try:
            payloads = [item if 'watch_titles' in item else self._build_relay_event_payload(item)
                        for item in relays]
            broadcast({'type': 'relay_updated', 'reason': reason, 'relays': payloads})
        except Exception:
            logging.exception('接力状态全局广播异常 (reason=%s)', reason)

    # ---------------- 自动采纳推荐项 ----------------

    def maybe_auto_accept_question(self, thread_id: str, question_payload: dict) -> bool:
        """上游提问出现时尝试代答放行：仅当全部题目均有明确推荐项时提交。"""
        tid = str(thread_id or '').strip()
        if not tid or not isinstance(question_payload, dict):
            return False
        try:
            watched = self.db.list_watched_auto_accept_thread_ids()
        except Exception:
            logging.exception('读取自动采纳盯守集合失败 (thread_id=%s)', tid)
            return False
        if tid not in watched:
            return False
        answers = extract_recommended_answers(question_payload)
        if not answers:
            # 任意一题缺推荐项都不猜，交还给用户人工处理。
            return False
        respond = getattr(self.runner, 'respond_pending_question', None)
        if not callable(respond):
            return False
        question_id = str(question_payload.get('id') or '')
        try:
            respond(tid, question_id, 'submit', answers=answers)
        except Exception:
            logging.exception('接力自动采纳推荐项失败 (thread_id=%s)', tid)
            return False
        return True
