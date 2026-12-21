"""云端待办按末条消息归类，已读与已处理互不替代。"""
import copy
import json
import re
import threading
import time

KINDS = ('needs_confirm', 'interrupted', 'unread_done')
TURN_OUTCOME_RULE_VERSION = 'thread-turn-outcome-v1'
BROKEN = {'interrupted', 'error', 'failed'}
DEFAULT_MAX_AGE_SECONDS = 24 * 3600
SIGNAL = re.compile(r'^(?:请(?:你|您)?确认|确认后(?:继续|执行)|请回复.{0,6}确认)|[?？]$')
REPORTED = re.compile(r'不(?:该|必|用|再|需要).{0,8}(?:问|确认)|(?:之前|此前|刚才|曾经).{0,6}(?:问|提到)|^(?:示例|例如|原话)[：:]')

_SUCCESS_STATUSES = frozenset({'done', 'completed', 'success', 'succeeded'})
_FAILED_STATUSES = frozenset({'error', 'failed'})
_INTERRUPTED_STATUSES = frozenset({'interrupted', 'stopped', 'cancelled', 'canceled'})
_NON_TERMINAL_STATUSES = frozenset({'running', 'streaming', 'pending', 'queued', 'starting'})
_INTERRUPTION_ERROR_RE = re.compile(
    r'中断|停止|取消|终止|中止|abort(?:ed)?|cancel(?:led|ed)|interrupt(?:ed)?|terminat(?:ed|ion)|stopped',
    re.IGNORECASE,
)

_PLAN_TOOL_NAMES = frozenset({'plan', 'update_plan', 'update_steps', 'update_focus', 'todowrite'})
_CLOSED_PLAN_STATUSES = frozenset({'done', 'completed', 'skipped'})
_PLAN_TAIL_MIN_SUBSTANTIVE_LENGTH = 40


def _json_value(value):
    """轻量 JSON 解码；调用方只接受预期的 dict/list，损坏值安全降级。"""
    if isinstance(value, str):
        try:
            return json.loads(value)
        except (TypeError, ValueError, RecursionError):
            return None
    return value


def _plan_steps(tool):
    if not isinstance(tool, dict):
        return None
    for key in ('detail', 'output'):
        payload = _json_value(tool.get(key))
        if not isinstance(payload, dict):
            continue
        for field in ('steps', 'todos'):
            steps = payload.get(field)
            if isinstance(steps, list):
                return steps
    return None


def _is_plan_tool(tool):
    if not isinstance(tool, dict):
        return False
    names = {
        str(tool.get(key) or '').lower().removeprefix('tool:').strip()
        for key in ('name', 'tool_name', 'tool', 'title', 'kind')
    }
    return bool(names & _PLAN_TOOL_NAMES) or _plan_steps(tool) is not None


def _latest_plan_steps(raw):
    """提取最后一个规划事件的步骤列表；非法或损坏值返回 None。"""
    tools = _json_value(raw)
    if not isinstance(tools, list):
        return None
    latest_steps = None
    found = False
    for tool in tools:
        if _is_plan_tool(tool):
            found = True
            latest_steps = _plan_steps(tool)
    return latest_steps if found else None


def stored_plan_state(raw):
    """返回最后一个规划事件的末态：failed / unfinished / complete / None。

    只读取已投影的 stored_plans，不回表；旧规划事件未完但最新规划已收束时，
    以最新事件为准。非法 JSON、非数组或损坏 detail 均不触发降级。
    """
    latest_steps = _latest_plan_steps(raw)
    if latest_steps is None:
        return None
    statuses = set()
    for step in latest_steps:
        status = step.get('status') if isinstance(step, dict) else step
        text = str(status or '').strip().lower()
        if text:
            statuses.add(text)
    if 'failed' in statuses:
        return 'failed'
    if statuses & {'pending', 'in_progress'}:
        return 'unfinished'
    if statuses and statuses <= _CLOSED_PLAN_STATUSES:
        return 'complete'
    return None


def _plan_tail_in_progress_settled(raw):
    """仅最后一步停在 in_progress 且前面步骤全部已关闭时返回 True。"""
    steps = _latest_plan_steps(raw)
    if not isinstance(steps, list) or len(steps) < 2:
        return False
    statuses = []
    for step in steps:
        status = step.get('status') if isinstance(step, dict) else step
        statuses.append(str(status or '').strip().lower())
    if any(status in {'failed', 'pending'} for status in statuses):
        return False
    if statuses[-1] != 'in_progress':
        return False
    return all(status in _CLOSED_PLAN_STATUSES for status in statuses[:-1])


def _substantive_content_length(message):
    """统计消息正文去掉空白后的有效字符数，避免把空回复或极短残片误判完成。"""
    if not isinstance(message, dict):
        return 0
    content = message.get('content')
    head = message.get('content_head')
    tail = message.get('content_tail')
    if isinstance(content, str) and content.strip():
        return len(re.sub(r'\s+', '', content))
    head_text = head if isinstance(head, str) else ''
    tail_text = tail if isinstance(tail, str) else ''
    head_clean = re.sub(r'\s+', '', head_text)
    tail_clean = re.sub(r'\s+', '', tail_text)
    if head_clean and tail_clean and head_clean != tail_clean and tail_clean not in head_clean and head_clean not in tail_clean:
        return len(head_clean) + len(tail_clean)
    return max(len(head_clean), len(tail_clean))


def _silence_watchdog_state(message):
    state = str(message.get('silence_watchdog_state') or '').strip().lower()
    if state:
        return state
    metrics = _json_value(message.get('stage_metrics'))
    watchdog = metrics.get('silence_watchdog') if isinstance(metrics, dict) else None
    return str(watchdog.get('state') or '').strip().lower() if isinstance(watchdog, dict) else ''


def _content_excerpt(message):
    for key in ('content_head', 'content_tail'):
        cleaned = re.sub(r'\*\*|__|`+', '', (message.get(key) or '')).strip()
        excerpt = re.split(r'[\n。]+', cleaned, maxsplit=1)[0].strip()
        if excerpt:
            return excerpt[:120]
    return ''


def _status_text(value):
    return str(value or '').strip().lower()


def _as_bool(value):
    if isinstance(value, str):
        return value.strip().lower() in {'1', 'true', 'yes', 'on'}
    return bool(value)


def _has_unanswered_question(thread):
    """识别尚未回答的结构化交互提问；已解决提问不再阻断有效完成。"""
    pending = thread.get('pending_question')
    if isinstance(pending, dict):
        state = _status_text(pending.get('status'))
        if state in {'answered', 'resolved', 'closed', 'skipped', 'cancelled', 'canceled'}:
            pending = None
        elif _as_bool(pending.get('answered')) or _as_bool(pending.get('resolved')):
            pending = None
    elif isinstance(pending, (list, tuple)):
        pending = [item for item in pending if not (
            isinstance(item, dict) and (
                _status_text(item.get('status')) in {'answered', 'resolved', 'closed', 'skipped', 'cancelled', 'canceled'}
                or _as_bool(item.get('answered')) or _as_bool(item.get('resolved'))
            )
        )]
    try:
        pending_count = int(thread.get('pending_question_count') or 0)
    except (TypeError, ValueError):
        pending_count = 0
    return bool(pending) or pending_count > 0


def _confirmation_question(message):
    """从末条助手消息提取仍需用户确认的问句，复用既有收件箱启发式。"""
    tail = re.sub(r'\*\*|__|`+', '', (message.get('content_tail') or '')[-480:]).strip()
    sentences = re.findall(r'[^。！？?!\n]+[。！？?!]?', tail[-260:])
    final = sentences[-1].strip() if sentences else ''
    ask = next((line.strip() for line in reversed(sentences[-2:])
                if SIGNAL.search(line.strip()) and not REPORTED.search(line)), '')
    if re.search(r'审查结论[：:]\s*通过', tail) and not final.endswith(('?', '？')):
        ask = ''
    return ask


def _compute_turn_outcome(thread=None, message=None, *, now=None):
    """计算兼容收件箱的有效终态及标准化终态所需的豁免元数据。

    该内部函数是终态规则的唯一计算源；公开的 ``compute_thread_turn_outcome``
    与兼容既有调用方的 ``effective_turn_outcome`` 都只做结果投影，不重复判定。
    """
    thread = thread if isinstance(thread, dict) else {}
    source = message if isinstance(message, dict) else thread
    current_time = None if now is None else float(now)
    try:
        updated_at = float(thread.get('updated_at') or 0)
    except (TypeError, ValueError):
        updated_at = 0
    fresh = (current_time is None or not updated_at
             or updated_at >= current_time - DEFAULT_MAX_AGE_SECONDS)

    status = (_status_text(source.get('status')) or _status_text(thread.get('status'))
              or _status_text(thread.get('last_status')))
    statuses = {
        _status_text(source.get('status')),
        _status_text(thread.get('status')),
        _status_text(thread.get('last_status')),
    } - {''}
    role = _status_text(source.get('role'))
    derivation_allowed = fresh and status in _SUCCESS_STATUSES and role in {'', 'assistant'}
    watchdog_state = _silence_watchdog_state(source) or _silence_watchdog_state(thread)
    plan_state = None
    plan_raw = None
    plan_tail_exempt = False
    if derivation_allowed:
        plan_state = stored_plan_state(source.get('stored_plans'))
        if plan_state is not None:
            plan_raw = source.get('stored_plans')
        elif source is not thread:
            plan_state = stored_plan_state(thread.get('stored_plans'))
            if plan_state is not None:
                plan_raw = thread.get('stored_plans')
    ask = _confirmation_question(source) if derivation_allowed else ''
    error = str(source.get('error_text') or thread.get('error_text') or '').strip()
    # 精准豁免：仅末步停在 in_progress、前序步骤全部已关闭，且已有完整交付正文时
    # 视作规划已收尾；空正文、极短残片、报错或看门狗仍严格保持中断判定。
    if (plan_state == 'unfinished' and plan_raw is not None
            and derivation_allowed and not error
            and watchdog_state != 'auto_ended'
            and _substantive_content_length(source) >= _PLAN_TAIL_MIN_SUBSTANTIVE_LENGTH
            and _plan_tail_in_progress_settled(plan_raw)):
        plan_state = 'complete'
        plan_tail_exempt = True
    pending_question = _has_unanswered_question(thread) or _has_unanswered_question(source)
    awaiting_input = (_as_bool(thread.get('awaiting_input')) or _as_bool(source.get('awaiting_input'))
                      or status == 'awaiting_input')
    precomputed_kind = _status_text(thread.get('inbox_kind'))
    unread_interrupted = fresh and str(thread.get('unread_done')) == '2'

    outcome = 'pending'
    reason = 'not_terminal'
    inbox_kind = None
    if status in _INTERRUPTED_STATUSES:
        outcome, reason, inbox_kind = 'interrupted', 'status_interrupted', 'interrupted'
    elif status in _FAILED_STATUSES:
        outcome, reason, inbox_kind = 'failed', 'status_failed', 'interrupted'
    elif statuses & _INTERRUPTED_STATUSES:
        outcome, reason, inbox_kind = 'interrupted', 'status_interrupted', 'interrupted'
    elif precomputed_kind == 'interrupted':
        outcome, reason, inbox_kind = 'interrupted', 'inbox_kind', 'interrupted'
    elif fresh and (unread_interrupted or error or statuses & _FAILED_STATUSES):
        outcome, inbox_kind = 'interrupted', 'interrupted'
        if error and _INTERRUPTION_ERROR_RE.search(error):
            reason = 'interruption_error'
        elif error:
            reason = 'error_text'
        elif unread_interrupted:
            reason = 'unread_interrupted'
        else:
            reason = 'previous_status_failed'
    elif derivation_allowed and watchdog_state == 'auto_ended':
        outcome, reason, inbox_kind = 'interrupted', 'watchdog_auto_ended', 'interrupted'
    elif plan_state == 'failed':
        outcome, reason, inbox_kind = 'interrupted', 'plan_failed', 'interrupted'
    elif plan_state == 'unfinished':
        outcome, reason = 'interrupted', 'plan_unfinished'
        inbox_kind = 'needs_confirm' if ask or pending_question or awaiting_input else 'interrupted'
    elif pending_question or awaiting_input or precomputed_kind == 'needs_confirm':
        outcome, reason, inbox_kind = 'awaiting_input', 'awaiting_input', 'needs_confirm'
    elif ask:
        outcome, reason, inbox_kind = 'awaiting_input', 'confirmation_question', 'needs_confirm'
    elif status in _SUCCESS_STATUSES:
        outcome, reason, inbox_kind = 'completed', 'completed', 'unread_done'
    elif status in _NON_TERMINAL_STATUSES or _as_bool(thread.get('running')):
        outcome, reason = 'pending', 'running'

    return {
        'outcome': outcome,
        'is_effective_done': outcome == 'completed',
        'reason': reason,
        'inbox_kind': inbox_kind,
        'plan_tail_exempt': plan_tail_exempt,
        'rule_version': TURN_OUTCOME_RULE_VERSION,
    }


def _public_turn_outcome(result):
    """把内部兼容终态投影为前后端共享的标准化结构。"""
    legacy_outcome = result['outcome']
    if legacy_outcome == 'completed':
        outcome = 'done'
    elif legacy_outcome == 'awaiting_input':
        outcome = 'waiting'
    elif legacy_outcome == 'failed':
        outcome = 'error'
    elif legacy_outcome == 'interrupted':
        outcome = 'interrupted'
    elif legacy_outcome == 'pending' and result['reason'] == 'running':
        outcome = 'running'
    else:
        outcome = 'idle'
    return {
        'outcome': outcome,
        'reason': result['reason'],
        'plan_tail_exempt': result['plan_tail_exempt'],
        'rule_version': result['rule_version'],
        'inbox_kind': result['inbox_kind'],
        'is_effective_done': result['is_effective_done'],
    }


def compute_thread_turn_outcome(thread=None, message=None, *, now=None):
    """返回标准化的一轮会话终态，供列表、bootstrap 与前端共用。

    参数均为普通字典且函数不会修改入参；``now`` 仅用于复现 24 小时新鲜度门控，
    未传入时不应用历史新鲜度衰减，函数本身不读取时钟或外部状态。
    返回契约：
    - outcome: running / waiting / done / interrupted / error / idle；
    - reason: 与既有有效终态一致的稳定机器可读原因码；
    - plan_tail_exempt: 是否命中“末步 in_progress + 有效正文至少 40 字”豁免；
    - rule_version: 终态规则版本；
    - inbox_kind: unread_done / needs_confirm / interrupted / None；
    - is_effective_done: 仅 outcome=done 时为 True。

    判定优先级与 ``effective_turn_outcome`` 完全一致：显式异常 > watchdog > plan failed
    > plan unfinished > 待输入/确认 > 正常完成。
    """
    return _public_turn_outcome(_compute_turn_outcome(thread, message, now=now))


def effective_turn_outcome(thread=None, message=None, *, now=None):
    """兼容既有调用方，只投影标准化终态计算源中的旧版四字段契约。"""
    result = _compute_turn_outcome(thread, message, now=now)
    return {
        'outcome': result['outcome'],
        'is_effective_done': result['is_effective_done'],
        'reason': result['reason'],
        'inbox_kind': result['inbox_kind'],
    }


def annotate_thread_turn_outcome(thread, message=None, *, now=None):
    """轻量挂载标准化终态到单个线程字典，供列表或 bootstrap 调用。"""
    if not isinstance(thread, dict):
        raise TypeError('thread must be a dict')
    thread['turn_outcome'] = compute_thread_turn_outcome(thread, message, now=now)
    return thread


def classify_inbox_item(thread, last_msg, ack_map, manual_map=None, *, _computed=None):
    if thread.get('running'):
        return None
    is_manual = bool(manual_map and thread['id'] in manual_map)
    if is_manual:
        def first_excerpt(value):
            cleaned = re.sub(r'\*\*|__|`+', '', (value or '')).strip()
            return re.split(r'[\n。]+', cleaned, maxsplit=1)[0].strip()

        excerpt = first_excerpt(last_msg.get('content_head')) if last_msg else ''
        if not excerpt and last_msg:
            excerpt = first_excerpt(last_msg.get('content_tail'))
        excerpt = excerpt[:120] or '手动标记为待确认，等待继续处理'
        return dict(kind='needs_confirm', excerpt=excerpt, thread_id=thread['id'],
                    last_msg_id=last_msg.get('id') if last_msg else None, manual_confirm=True,
                    **{key: thread.get(key) for key in ('title', 'updated_at', 'workspace_dir')})
    if not last_msg or ack_map.get(thread['id']) == last_msg['id']:
        return None
    status = last_msg.get('status')
    error = (last_msg.get('error_text') or '').strip()
    head = (last_msg.get('content_head') or '').strip()
    unread = thread.get('unread_done')
    if 'cancelled' in (status, thread.get('last_status')):
        return None
    updated = thread.get('updated_at') or 0
    now = time.time()
    fresh = not updated or updated >= now - DEFAULT_MAX_AGE_SECONDS
    effective = _computed if _computed is not None else _compute_turn_outcome(thread, last_msg, now=now)
    # 历史陈旧异常不重新生成待办；未读完成仍按原有规则展示。
    if not fresh and effective['outcome'] in {'failed', 'interrupted', 'awaiting_input'}:
        return None
    kind = effective['inbox_kind']
    if kind == 'interrupted':
        reason = effective['reason']
        if reason in {'status_interrupted', 'status_failed', 'inbox_kind', 'interruption_error',
                      'error_text', 'unread_interrupted', 'previous_status_failed'} and error:
            excerpt = error.splitlines()[0]
        elif reason == 'watchdog_auto_ended':
            excerpt = _content_excerpt(last_msg) or '静默看门狗已自动结束本轮，可回复继续推进'
        elif reason == 'plan_failed':
            excerpt = '规划末态仍有失败步骤，本轮未正常完成'
        elif reason == 'plan_unfinished':
            excerpt = '规划仍有未完成步骤，本轮未正常完成'
        else:
            excerpt = '此轮运行中断，可一键继续推进'
    elif kind == 'needs_confirm':
        excerpt = _confirmation_question(last_msg)[-120:] or '等待人工输入'
    elif kind == 'unread_done' and unread == 1:
        excerpt = re.split(r'[\n。]', head, 1)[0] or '此轮已完成'
    else:
        return None
    return dict(kind=kind, excerpt=excerpt[:120], thread_id=thread['id'], last_msg_id=last_msg['id'],
                manual_confirm=False,
                **{key: thread.get(key) for key in ('title', 'updated_at', 'workspace_dir')})


def build_approval_inbox_items(approvals):
    """把待审批动作单转成统一结构化的收件箱摘要项，供收件箱汇总与前端复用。

    独立辅助函数，不触碰 KINDS 元组与 classify_inbox_item 既有行为：
    - 仅保留 pending 状态的审批单（已批准/已拒绝/过期一律不再出现在待办里）；
    - 输出统一字段：kind='approval'、approval_id、code（审批短码）、title、
      excerpt（摘要或动作类型+风险兜底文案）、action_type、risk_level、
      thread_id、space_id、status、created_at、expires_at；
    - 非法输入（None / 非 dict 项）安全跳过，绝不抛异常阻断汇总。
    """
    items = []
    for row in approvals or []:
        if not isinstance(row, dict):
            continue
        if str(row.get('status') or 'pending') != 'pending':
            continue
        code = str(row.get('short_code') or row.get('code') or row.get('id') or '')
        title = str(row.get('title') or '').strip()
        summary = str(row.get('summary') or '').strip()
        excerpt = summary[:120] or (
            f'{str(row.get("action_type") or "动作")} · 风险 {str(row.get("risk_level") or "medium")}，等待批准或拒绝')
        items.append(dict(kind='approval', approval_id=str(row.get('id') or ''), code=code,
                          title=title or '未命名审批', excerpt=excerpt,
                          action_type=str(row.get('action_type') or ''),
                          risk_level=str(row.get('risk_level') or ''),
                          thread_id=str(row.get('thread_id') or ''),
                          space_id=str(row.get('space_id') or ''), status='pending',
                          created_at=row.get('created_at'), expires_at=row.get('expires_at')))
    return items


def read_acks(db):
    value = db.get_setting('inbox_acks', {})
    return value if isinstance(value, dict) else {}


def read_manual_confirms(db):
    reader = getattr(db, 'get_manual_confirms', None)
    value = reader() if callable(reader) else db.get_setting('inbox_manual_confirms', {})
    return value if isinstance(value, dict) else {}


def decorate(db, threads, *, last_messages=None):
    # 若上游单次聚合查询已携带末条消息片段则直接复用，消除二次回表。
    messages = last_messages if last_messages is not None else db.list_threads_last_messages([row['id'] for row in threads])
    acks = read_acks(db)
    manual = read_manual_confirms(db)
    now = time.time()
    for row in threads:
        msg = messages.get(row['id'], {})
        computed = _compute_turn_outcome(row, msg or None, now=now)
        item = classify_inbox_item(row, msg, acks, manual, _computed=computed) or {}
        row.update(inbox_kind=item.get('kind'), inbox_excerpt=item.get('excerpt', ''),
                   inbox_manual=bool(row['id'] in manual), last_msg_id=msg.get('id'),
                   turn_outcome=_public_turn_outcome(computed))
    return threads


# 收件箱摘要进程内缓存：以会话列表 revision 与运行态签名共同作为键，避免重复全量扫描。
_INBOX_SUMMARY_CACHE: dict[tuple, tuple[object, dict]] = {}
_INBOX_SUMMARY_CACHE_LOCK = threading.Lock()
_INBOX_SUMMARY_CACHE_MAX = 16


def _inbox_summary_revision(db):
    """读取会话列表版本号；兼容 threads_revision / list_revision 两种命名。"""
    for name in ('threads_revision', 'list_revision'):
        fn = getattr(db, name, None)
        if callable(fn):
            try:
                return fn()
            except Exception:
                return None
    return None


def _runner_running_signature(runner):
    """提取运行态轻量签名，避免运行中会话状态变化命中旧缓存。"""
    active_ids = getattr(runner, 'active_thread_ids', None)
    if callable(active_ids):
        try:
            return tuple(sorted(str(tid) for tid in (active_ids() or ())))
        except Exception:
            return None
    return None


def build_inbox_summary(db, runner, limit=120):
    revision = _inbox_summary_revision(db)
    cache_key = None
    if revision is not None:
        try:
            cache_key = (id(db), revision, limit, id(runner), _runner_running_signature(runner))
            hash(cache_key)
        except TypeError:
            cache_key = (id(db), repr(revision), limit, id(runner), _runner_running_signature(runner))
        with _INBOX_SUMMARY_CACHE_LOCK:
            cached = _INBOX_SUMMARY_CACHE.get(cache_key)
            if cached is not None and cached[0] is db:
                return copy.deepcopy(cached[1])
    threads = db.list_inbox_threads()
    running_ids = {row['id'] for row in threads if runner.is_running(row['id'])}
    # 运行中的会话不会进入收件箱，跳过其末条消息查询以裁剪无谓回表。
    pending_ids = [row['id'] for row in threads if row['id'] not in running_ids]
    messages = db.list_threads_last_messages(pending_ids) if pending_ids else {}
    acks = read_acks(db)
    manual = read_manual_confirms(db)
    items = []
    for row in threads:
        row['running'] = row['id'] in running_ids
        if row['running']:
            continue
        item = classify_inbox_item(row, messages.get(row['id']), acks, manual)
        if item:
            items.append(item)
    items.sort(key=lambda item: (KINDS.index(item['kind']), -(item.get('updated_at') or 0)))
    counts = {kind: sum(item['kind'] == kind for item in items) for kind in KINDS}
    summary = dict(items=items[:limit], counts=dict(all=len(items), **counts), acks=acks,
                   manual_confirms=manual, updated_at=time.time())
    if cache_key is not None:
        with _INBOX_SUMMARY_CACHE_LOCK:
            if len(_INBOX_SUMMARY_CACHE) >= _INBOX_SUMMARY_CACHE_MAX and cache_key not in _INBOX_SUMMARY_CACHE:
                _INBOX_SUMMARY_CACHE.pop(next(iter(_INBOX_SUMMARY_CACHE)))
            _INBOX_SUMMARY_CACHE[cache_key] = (db, copy.deepcopy(summary))
    return summary
