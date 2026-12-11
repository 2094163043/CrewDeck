"""云端待办按末条消息归类，已读与已处理互不替代。"""
import re
import time

KINDS = ('needs_confirm', 'interrupted', 'unread_done')
BROKEN = {'interrupted', 'error', 'failed'}
DEFAULT_MAX_AGE_SECONDS = 24 * 3600
SIGNAL = re.compile(r'^(?:请(?:你|您)?确认|确认后(?:继续|执行)|请回复.{0,6}确认)|[?？]$')
REPORTED = re.compile(r'不(?:该|必|用|再|需要).{0,8}(?:问|确认)|(?:之前|此前|刚才|曾经).{0,6}(?:问|提到)|^(?:示例|例如|原话)[：:]')


def classify_inbox_item(thread, last_msg, ack_map, manual_map=None):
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
    tail = re.sub(r'\*\*|__|`+', '', (last_msg.get('content_tail') or '')[-480:]).strip()
    unread = thread.get('unread_done')
    if 'cancelled' in (status, thread.get('last_status')):
        return None
    updated = thread.get('updated_at') or 0
    fresh = not updated or updated >= time.time() - DEFAULT_MAX_AGE_SECONDS
    sentences = re.findall(r'[^。！？?!\n]+[。！？?!]?', tail[-260:])
    final = sentences[-1].strip() if sentences else ''
    ask = next((line.strip() for line in reversed(sentences[-2:])
                if SIGNAL.search(line.strip()) and not REPORTED.search(line)), '')
    if re.search(r'审查结论[：:]\s*通过', tail) and not final.endswith(('?', '？')):
        ask = ''
    if fresh and (status in BROKEN or thread.get('last_status') in BROKEN or unread == 2 or error):
        kind, excerpt = 'interrupted', error.splitlines()[0] if error else '此轮运行中断，可一键继续推进'
    elif fresh and status == 'done' and last_msg.get('role') == 'assistant' and ask:
        kind, excerpt = 'needs_confirm', ask[-120:]
    elif unread == 1:
        kind, excerpt = 'unread_done', re.split(r'[\n。]', head, 1)[0] or '此轮已完成'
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
    for row in threads:
        msg = messages.get(row['id'], {})
        item = classify_inbox_item(row, msg, acks, manual) or {}
        row.update(inbox_kind=item.get('kind'), inbox_excerpt=item.get('excerpt', ''),
                   inbox_manual=bool(row['id'] in manual), last_msg_id=msg.get('id'))
    return threads


def build_inbox_summary(db, runner, limit=120):
    threads = db.list_inbox_threads()
    messages = db.list_threads_last_messages([row['id'] for row in threads])
    acks = read_acks(db)
    manual = read_manual_confirms(db)
    items = []
    for row in threads:
        row['running'] = runner.is_running(row['id'])
        item = classify_inbox_item(row, messages.get(row['id']), acks, manual)
        if item:
            items.append(item)
    items.sort(key=lambda item: (KINDS.index(item['kind']), -(item.get('updated_at') or 0)))
    counts = {kind: sum(item['kind'] == kind for item in items) for kind in KINDS}
    return dict(items=items[:limit], counts=dict(all=len(items), **counts), acks=acks,
                manual_confirms=manual, updated_at=time.time())
