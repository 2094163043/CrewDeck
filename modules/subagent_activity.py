"""从子代理轻量运行记录提炼单行中文进展摘要。"""

from __future__ import annotations

import json
import posixpath
import re
from typing import Any

# 仅从可信字段中读取字符串，绝不执行命令或动态求值。
_PATH_KEYS = ('path', 'file_path', 'Path', 'TargetFile', 'AbsolutePath', 'FilePath',
              'directory_path', 'DirectoryPath')
_COMMAND_KEYS = ('command', 'CommandLine', 'cmd')
_SEARCH_KEYS = ('pattern', 'query', 'Query')
_SUMMARY_KEYS = ('toolSummary', 'summary', 'description', 'subject', 'title')
_CONTROL = re.compile(r'[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\ufeff]')
_SECRET = re.compile(
    r'(?i:\bBearer\s+)[^\s,;"\']+|\bsk-[A-Za-z0-9_-]+|'
    r'(?i:\b([A-Z0-9_]*(?:API_KEY|TOKEN|PASSWORD|SECRET))(\s*=\s*)(?:"[^"]*"|\'[^\']*\'|[^\s;&|]+))'
)
_STEP_TOOLS = {'update_steps', 'taskcreate', 'taskupdate', 'todo_write', 'todowrite'}
_READ_TOOLS = {'read', 'read_file', 'view_file', 'view_file_outline', 'view_code_item'}
_WRITE_TOOLS = {'write', 'write_file', 'write_to_file', 'create'}
_EDIT_TOOLS = {'edit', 'edit_file', 'apply_patch', 'file_change', 'replace_file_content',
               'multi_replace_file_content'}
_SEARCH_TOOLS = {'grep', 'grep_search', 'glob', 'find_by_name', 'list_dir', 'ls', 'find'}
_COMMAND_TOOLS = {'bash', 'shell', 'run_command', 'exec', 'exec_command',
                  'command_execution', 'execute'}
_QUEUE_LOCK_MARKER = '排队等锁：'
_LEGACY_LOCK_RUN_RE = re.compile(r'(?<![A-Za-z0-9_])sa_[A-Za-z0-9_-]+')
_LEGACY_LOCK_ID_LIST_RE = re.compile(
    r'sa_[A-Za-z0-9_-]+(?:\s*[、,，]\s*sa_[A-Za-z0-9_-]+)*(?:\s*等)?')
_QUEUE_OVERLAP_RE = re.compile(r'（([^）]*)）\s*$')
_QUEUE_HOLDER_RE = re.compile(r'等待\s*(.*?)\s*释放\s*$')


def _parse_queue_lock_reason(queue_reason: str) -> tuple[list[str], list[str], str]:
    """剥离尾部路径并只接受旧版纯裸 ID 持锁列表，避免标题/路径中的 sa_xxx 误反查。"""
    text = str(queue_reason or '').strip()
    overlap_paths = []
    overlap_match = _QUEUE_OVERLAP_RE.search(text)
    if overlap_match:
        overlap_paths = [path.strip() for path in overlap_match.group(1).split('、') if path.strip()]
        text = text[:overlap_match.start()].strip()
    holder_match = _QUEUE_HOLDER_RE.search(text)
    holder_segment = holder_match.group(1).strip() if holder_match else ''
    legacy_ids = []
    if holder_segment and _LEGACY_LOCK_ID_LIST_RE.fullmatch(holder_segment):
        legacy_ids = list(dict.fromkeys(_LEGACY_LOCK_RUN_RE.findall(holder_segment)))
    return legacy_ids, overlap_paths, holder_segment


_MERGE_STATUS_LABELS = {
    'clean_merged': '已自动融合',
    'arbiter_merged': 'AI 已裁决融合',
    'conflict_pending': '待人工裁决',
    'switched': '已改选合并侧',
    'reverted': '已撤回融合',
    'pending': '融合处理中',
}
_MERGE_STATUS_STATES = {
    'clean_merged': 'merged',
    'arbiter_merged': 'arbiter_merged',
    'conflict_pending': 'pending_manual',
    'switched': 'switched',
    'reverted': 'reverted',
    'pending': 'merging',
}


def derive_subagent_merge_state(run: Any) -> dict:
    """从运行记录提炼轻量融合状态，供前端区分隔离运行/已融合/AI 已裁决/待人工裁决。"""
    if not isinstance(run, dict):
        return {}
    metrics = run.get('stage_metrics') if isinstance(run.get('stage_metrics'), dict) else {}
    isolation = metrics.get('isolation') if isinstance(metrics.get('isolation'), dict) else {}
    merge_metrics = metrics.get('merge') if isinstance(metrics.get('merge'), dict) else {}
    record = run.get('merge_record') if isinstance(run.get('merge_record'), dict) else {}
    status = str(record.get('status') or merge_metrics.get('status') or '').strip()
    isolation_mode = str(
        record.get('isolation_mode') or isolation.get('mode') or merge_metrics.get('isolation_mode') or ''
    ).strip()
    if status:
        state = _MERGE_STATUS_STATES.get(status, status)
    elif isolation.get('enabled'):
        # 隔离副本仍在运行或已结束但尚无融合记录（无改动时不会生成记录）。
        state = 'isolated_running' if str(run.get('status') or '').lower() == 'running' else 'isolated'
    elif isolation_mode == 'off':
        state = 'off'
    else:
        state = ''
    return {
        'isolation_mode': isolation_mode,
        'merge_status': status,
        'merge_state': state,
        'merge_id': str(record.get('id') or merge_metrics.get('merge_id') or ''),
        'arbiter_decision': str(record.get('arbiter_decision') or merge_metrics.get('arbiter_decision') or ''),
        'arbiter_rationale': str(record.get('arbiter_rationale') or merge_metrics.get('arbiter_rationale') or ''),
        'conflict_files': list(record.get('conflict_files') or []) if isinstance(record.get('conflict_files'), list) else [],
        'high_risk_reasons': list(record.get('high_risk_reasons') or []) if isinstance(record.get('high_risk_reasons'), list) else [],
        'label': _MERGE_STATUS_LABELS.get(status, '隔离副本并行中' if state == 'isolated_running' else ''),
    }


def attach_subagent_merge_state(run: Any, db=None) -> Any:
    """给运行记录附加 merge_state 轻量字段，不修改入参且不覆盖已有字段。"""
    if not isinstance(run, dict):
        return run
    try:
        if db is not None and not run.get('merge_record') and run.get('id'):
            getter = getattr(db, 'get_latest_merge_for_run', None)
            if callable(getter):
                record = getter(str(run.get('id')))
                if isinstance(record, dict):
                    run = dict(run, merge_record=record)
        state = derive_subagent_merge_state(run)
        if state:
            return dict(run, merge_state=state)
    except Exception:
        return run
    return run


def attach_subagent_lock_wait(run: Any, db=None) -> Any:
    """为排队等锁的子代理补充实时持锁归属，供运行器与 HTTP 心跳共用。"""
    if not isinstance(run, dict):
        return run
    reason = str(run.get('routing_reason') or '')
    if run.get('status') != 'running' or _QUEUE_LOCK_MARKER not in reason:
        return run
    # 执行器会反向导入 cli_runners，故这里保持延迟导入，避免形成模块循环。
    from . import subagent_snapshot as snapshot

    queue_reason = reason.split(_QUEUE_LOCK_MARKER, 1)[1]
    legacy_ids, legacy_paths, holder_segment = _parse_queue_lock_reason(queue_reason)
    conflicts = []
    try:
        workspace = str(run.get('workspace_dir') or '')
        if workspace:
            from . import subagent_harness

            lock_root = snapshot.default_storage_root('subagent_locks', db, workspace)
            locks = snapshot.inspect_workspace_lock_conflicts(
                workspace, lock_root, target_paths=run.get('allowed_paths') or None)
            try:
                harness_depth = max(0, int(run.get('depth') or 1) - 1)
            except (TypeError, ValueError):
                harness_depth = 0
            metrics = run.get('stage_metrics') if isinstance(run.get('stage_metrics'), dict) else {}
            child_pid = metrics.get('runner_pid')
            if type(child_pid) is not int or child_pid <= 0:
                child_pid = None
            ignored = subagent_harness.collect_workspace_lock_ignore_run_ids(
                workspace, lock_root, run_id=str(run.get('id') or ''),
                thread_id=str(run.get('thread_id') or ''),
                parent_run_id=str(run.get('parent_run_id') or ''),
                depth=harness_depth, locks=locks, child_pid=child_pid,
                trust_parent_lock=True)
            conflicts = [lock for lock in locks if str(lock.get('run_id') or '') not in ignored]
    except Exception:
        conflicts = []

    if not conflicts and legacy_ids:
        seen = set()
        for holder_run_id in legacy_ids:
            if holder_run_id == str(run.get('id') or '') or holder_run_id in seen:
                continue
            seen.add(holder_run_id)
            conflicts.append(dict(run_id=holder_run_id, holder_kind='subagent',
                                  overlap_paths=list(legacy_paths)))

    if conflicts:
        from . import subagent_harness

        enriched = subagent_harness.enrich_lock_conflicts(conflicts, db=db)
        payload = snapshot.build_lock_wait_payload(enriched)
        holders = payload.get('holders') or []
        label = str(payload.get('summary') or '')
    else:
        holders, label = [], ''
    if not label:
        label = holder_segment or '未知任务'
    return dict(run, lock_wait=dict(holders=holders, label=label))


def _text(value) -> str:
    return value if isinstance(value, str) else ''


def _redact(value: str) -> str:
    def replace(match):
        # 保留 Bearer 或变量名，但完整移除凭据及其引号。
        if match.group(1):
            return match.group(1) + (match.group(2) or '') + '***'
        return '***'
    return _SECRET.sub(replace, value)


def _clean(value, limit: int = 92) -> str:
    value = _redact(_CONTROL.sub(' ', str(value) if value is not None else ''))
    value = re.sub(r'\s+', ' ', value).strip()
    return value if len(value) <= limit else value[:limit - 1].rstrip() + '…'


def _short_path(value) -> str:
    value = _text(value).strip().strip('`"\'').replace('\\', '/')
    if not value:
        return ''
    normalized = posixpath.normpath(value)
    parts = [part for part in normalized.split('/') if part not in ('', '.')]
    # 两段及以上路径保留最后两层，仅单段路径展示文件名。
    short = '/'.join(parts[-2:]) if len(parts) >= 2 else (parts[-1] if parts else '.')
    return _clean(short, 48)


def _basename(value) -> str:
    return posixpath.basename(value.replace('\\', '/').rstrip('/'))


def _parse_tool_event(last_tool) -> dict:
    """解析完整的外层工具事件，绝不套用内层 detail 的 800 字符截断。"""
    if isinstance(last_tool, dict):
        return last_tool
    raw = _text(last_tool).strip()
    if not raw or len(raw) > 16384:
        return {}
    try:
        parsed = json.loads(raw)
    except (ValueError, TypeError, RecursionError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _parse_detail(detail) -> dict:
    if isinstance(detail, dict):
        return detail
    raw = _text(detail).strip()
    if not raw:
        return {}
    if len(raw) <= 16384:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
            if isinstance(parsed, str):
                return {'command': parsed}
            return {}
        except (ValueError, TypeError, RecursionError):
            pass
    else:
        raw = raw[:800]
    if not raw.startswith(('{', "'")):
        return {'command': raw}
    # 仅 JSON 不完整（Pi 的 800 字符截断）或 Droid 单引号字面量走正则。
    keys = _PATH_KEYS + _COMMAND_KEYS + _SEARCH_KEYS + _SUMMARY_KEYS + ('task', 'Prompt', 'skill')
    result = {}
    for key in keys:
        match = re.search(
            r'["\']' + re.escape(key) + r'["\']\s*:\s*'
            r'(?:"((?:\\.|[^"\\])*)(?:"|(?=\s*[,}]|$))|'
            r"'((?:\\.|[^'\\])*)(?:'|(?=\s*[,}]|$))|"
            r'([^,}\n]+))', raw)
        if not match:
            continue
        value = next(group for group in match.groups() if group is not None).strip()
        if value.startswith('"'):
            try:
                value = json.loads(value)
            except ValueError:
                pass
        value = value.replace("\\'", "'").replace('\\"', '"').replace('\\\\', '\\')
        value = value.replace('\\n', '\n').replace('\\t', '\t')
        # 仅拒绝未加引号的裸表达式，引号内的合法括号必须保留。
        unsafe_bare = match.group(3) is not None and re.search(r'[(){}]', value)
        if value and value not in ('{', '[') and not unsafe_bare:
            # 命令必须保留真实换行，才能识别 heredoc 的命令体边界。
            result[key] = _redact(value)[:800]
    return result


def _arg(data: dict, raw, keys: tuple[str, ...], *, command: bool = False) -> str:
    for key in keys:
        value = _text(data.get(key)).strip()
        if value:
            return value
    # AGY / Codex 也常把纯路径或纯命令直接放在 detail 中。
    value = _text(raw).strip()
    if value and (command or not value.startswith('{') and not re.search(r'\s', value)):
        return value
    return ''


def _step_title(data: dict) -> str:
    for key in ('steps', 'todos'):
        items = data.get(key)
        if not isinstance(items, list):
            continue
        for item in items:
            if not isinstance(item, dict) or _text(item.get('status')).lower() not in ('in_progress', 'running'):
                continue
            title = next((_text(item.get(name)).strip() for name in ('title', 'activeForm', 'content')
                          if _text(item.get(name)).strip()), '')
            if title:
                return _clean(title)
    return ''


def _edit_path(title: str, data: dict, raw) -> str:
    diff = _text(raw)
    match = re.search(r'(?m)^\s*(?:\*\*\*\s*)?(?:Update|Add|Delete) File:?\s*(.+?)\s*$|^\s*\+\+\+\s+(?:b/)?(.+?)\s*$', diff)
    if match:
        return _short_path(match.group(1) or match.group(2))
    return _short_path(_arg(data, raw, _PATH_KEYS))


def _compact_command(command: str) -> str:
    return _clean(command, 60)


def _command_action(command: str, *, running: bool = True) -> str:
    command = _redact(command)
    body = ''
    heredoc = re.search(
        r"(?m)^[ \t]*(.*?)[ \t]+<<-?[ \t]*(['\"]?)([A-Za-z_]\w*)\2[^\n]*\n?", command)
    if heredoc:
        body = command[heredoc.end():]
        quote, delimiter = heredoc.group(2), heredoc.group(3)
        command = command[:heredoc.start()] + heredoc.group(1) + f' <<{quote}{delimiter}{quote}'
    # 先去掉常见执行器包装，再逐行去掉无信息量的前缀。
    wrapper = re.match(
        r"""(?s)^\s*(?:sudo(?:\s+-n)?\s+)?(?:/[^\s]+/)?(?:bash|sh)\s+-(?:lc|c)\s+(?:'([^']*)'|"((?:\\.|[^"\\])*)")\s*(?:<<-?\s*['"]?[A-Za-z_]\w*['"]?)?\s*$""",
        command)
    if wrapper:
        command = wrapper.group(1) if wrapper.group(1) is not None else wrapper.group(2)
        command = command.replace('\\"', '"').replace("\\'", "'")
    lines = []
    for line in command.splitlines():
        line = line.strip()
        if not line or line.startswith('#') or re.fullmatch(r'cd\s+[^&;]+[;&]?', line):
            continue
        while True:
            previous = line
            line = re.sub(r'^set\s+(?:-euo\s+pipefail|-e|-u)\s*;?\s*', '', line)
            line = re.sub(r'^cd\s+.+?\s*(?:&&|;)\s*', '', line)
            line = re.sub(r'^unset\s+[^&;]+\s*&&\s*', '', line)
            line = re.sub(r'^(?:sudo\s+-n|sudo)\s+', '', line)
            line = re.sub(r'^timeout\s+\d+(?:[smhd])?\s*', '', line)
            line = re.sub(r'^(?:[A-Za-z_]\w*=(?:"[^"]*"|\'[^\']*\'|[^\s]+)\s+)+', '', line)
            line = line.strip()
            if line == previous:
                break
        if line and not line.startswith('#'):
            lines.append(line)
    command = _redact(' ; '.join(lines))
    # 清洗完成后重新分类，避免已剥离的包装或前缀干扰匹配。
    lower = command.lower()
    if not command:
        return '执行命令'
    compact = _compact_command(command)
    if 'tailai-subagent' in command or 'crewdeck-subagent' in command:
        return '委派下属子代理'
    if re.search(r'\b(?:podman|docker)\s', lower):
        return f'容器内验证：{compact}'
    if re.search(r'\b(?:pytest|unittest)\b|node\s+--test|npm\s+test', lower):
        return f'运行测试：{compact}'
    if 'compileall' in lower or 'py_compile' in lower:
        return '执行编译检查'
    if re.search(r'build_app_js\.mjs|build_.*bundle|compress_static_assets|npm\s+run\s+build', lower):
        return '构建前端产物'
    if 'bluegreen_deploy.sh' in lower:
        return '执行蓝绿发布或巡检'
    if re.search(r'git\s+(?:diff|status)\b', lower):
        return '核对工作区变更'
    if 'sha256sum' in lower or re.search(r'\bcmp\s', lower):
        return '校验文件一致性'
    if re.search(r'python[0-9.]*\s+-\s*<<', lower):
        files = list(dict.fromkeys(re.findall(r'[\w./\\-]+\.(?:py|js|css|html|txt)\b', command + '\n' + body)))
        suffix = '（处理 ' + '、'.join(_basename(name) for name in files[:2]) + '）' if files else ''
        return f'运行脚本{suffix}' if files else '运行 Python 脚本'
    return f'执行命令：{compact}'


def _tool_action(title: str, detail: str | dict, *, running: bool) -> tuple[str, str]:
    title = re.sub(r'^\s*Tool:\s*', '', _text(title), flags=re.I).strip()
    name = title.lower()
    data = _parse_detail(detail)
    raw = detail if isinstance(detail, str) else ''
    prefix = '正在' if running else ''

    if name in _STEP_TOOLS:
        step = _step_title(data)
        if step:
            return 'step', f'当前步骤：{step}'
        fallback = _arg(data, raw, _SUMMARY_KEYS)
        return 'step', f'当前步骤：{fallback}' if fallback else ('正在更新计划' if running else '更新计划')
    if name in ('run_subagent', 'invoke_subagent'):
        task = _clean(_arg(data, raw, ('task', 'Prompt')), 28)
        text = '委派下属子代理' + (f'：{task}' if task else '')
        return 'tool', prefix + text
    if name in _READ_TOOLS:
        path = _short_path(_arg(data, raw, _PATH_KEYS))
        return 'tool', f'{prefix}读取 {path}' if path else f'{prefix}读取文件'
    if name in _WRITE_TOOLS:
        path = _short_path(_arg(data, raw, _PATH_KEYS))
        return 'tool', f'{prefix}写入 {path}' if path else f'{prefix}写入文件'
    if name in _EDIT_TOOLS or name.startswith('修改文件:'):
        path = _edit_path(title if name.startswith('修改文件:') else '', data, raw)
        if not path and name.startswith('修改文件:'):
            path = _short_path(title.split(':', 1)[1])
        return 'tool', f'{prefix}编辑 {path}' if path else f'{prefix}编辑文件'
    if name in _SEARCH_TOOLS:
        keyword = _clean(_arg(data, raw, _SEARCH_KEYS), 36)
        if keyword:
            return 'tool', f'{prefix}搜索 {keyword}'
        path = _short_path(_arg(data, raw, _PATH_KEYS))
        return 'tool', f'{prefix}查看目录 {path}' if path else f'{prefix}检索文件'
    if name in _COMMAND_TOOLS or name.startswith('shell:'):
        summary = _clean(_arg(data, raw, _SUMMARY_KEYS))
        if summary:
            return 'tool', f'{prefix}执行：{summary}' if running else summary
        command = _arg(data, raw, _COMMAND_KEYS, command=True)
        if not command and name.startswith('shell:'):
            command = title.split(':', 1)[1].strip()
        action = _command_action(command, running=running)
        return 'tool', (prefix + action) if not action.startswith('执行命令') else f'{prefix}{action}'
    if name in ('search_web', 'web_search'):
        query = _clean(_arg(data, raw, _SEARCH_KEYS), 36)
        return 'tool', f'{prefix}检索网页：{query}' if query else f'{prefix}检索网页'
    if name == 'skill':
        skill = _clean(_text(data.get('skill')).strip(), 36)
        return 'tool', f'{prefix}读取技能：{skill}' if skill else f'{prefix}读取技能'
    tool = title or '未知工具'
    return 'tool', f'{prefix}调用 {tool}'


def summarize_tool_action(title: str, detail: str | dict = '', *, running: bool = True) -> tuple[str, str]:
    """摘要单次工具调用，返回统一的动作种类及干净单行中文文本。"""
    kind, text = _tool_action(title, detail, running=running)
    return kind, _clean(text)


def _markdown_text(value) -> str:
    value = re.sub(r'(?s)```.*?```', ' ', _text(value))
    value = re.sub(r'!?\[([^\]]*)\]\([^)]*\)', r'\1', value)
    value = re.sub(r'(?m)^\s{0,3}#{1,6}\s+[^\n]*', '', value)
    value = re.sub(r'[*_`~]+', '', value)
    value = re.sub(r'(?m)^\s*[-+>]+\s*', '', value)
    return _clean(value, 1000)


def _snippet(value, *, last: bool = False) -> str:
    text = _markdown_text(value)
    if text.startswith(('{', '[')):
        try:
            parsed = json.loads(text)
        except (ValueError, RecursionError):
            parsed = None
        if isinstance(parsed, dict):
            text = _markdown_text(next((parsed.get(key) for key in ('content', 'text', 'summary', 'message')
                                        if isinstance(parsed.get(key), str)), ''))
    # 只取首个完整句子；过长的无标点文本也由统一出口截断。
    sentences = [item.strip(' ：:') for item in re.split(r'[。！？!?；;]', text) if item.strip(' ：:')]
    sentence = sentences[-1] if last and sentences else (sentences[0] if sentences else '')
    return _clean(sentence) if sentence and re.search(r'[\w\u4e00-\u9fff]', sentence) else ''


def _changed_text(changed_files) -> tuple[str, str]:
    if isinstance(changed_files, str):
        try:
            changed_files = json.loads(changed_files)
        except (ValueError, TypeError, RecursionError):
            changed_files = []
    if not isinstance(changed_files, list):
        return '', ''
    names = list(dict.fromkeys(_basename(item) for item in changed_files
                              if isinstance(item, str) and _basename(item)))
    if not names:
        return '', ''
    shown = '、'.join(names[:2]) + (' 等' if len(names) >= 3 else '')
    return 'done', f'已变更 {len(names)} 个文件：{shown}'


def _merge_state_from_metrics(stage_metrics) -> dict:
    """从阶段指标中读取隔离与融合轻量状态。"""
    if not isinstance(stage_metrics, dict):
        return {}
    return derive_subagent_merge_state({'stage_metrics': stage_metrics})


def summarize_subagent_activity(
    *,
    status: str = '',
    routing_reason: str = '',
    tool_count: int = 0,
    last_tool: dict | str | None = None,
    thinking_len: int = 0,
    thinking_tail: str = '',
    content_len: int = 0,
    content_head: str = '',
    content_tail: str = '',
    changed_files: list[str] | str | None = None,
    change_summary: str = '',
    stage_metrics: dict | None = None,
) -> tuple[str, str]:
    """汇总子代理当前动作；无可靠信息时返回空二元组。"""
    # 统一归一化状态大小写与首尾空白，与工具/步骤状态解析风格保持一致。
    status = _text(status).strip().lower()
    if status == 'queued' or status == 'running' and '排队等锁：' in _text(routing_reason):
        return 'queued', ''
    tool = _parse_tool_event(last_tool) if last_tool else {}
    tool_title = next((_text(tool.get(key)).strip() for key in ('title', 'name', 'tool_name')
                       if _text(tool.get(key)).strip()), '')
    tool_status = _text(tool.get('status')).lower()
    tool_detail = tool.get('detail', '')
    action = summarize_tool_action(tool_title, tool_detail, running=True) if tool_title else ('', '')

    if status == 'running':
        if action[0]:
            if tool_status == 'running':
                kind, text = action
                return kind, _clean(text)
            if re.sub(r'^\s*Tool:\s*', '', tool_title, flags=re.I).strip().lower() in _STEP_TOOLS and action[0] == 'step':
                return 'step', _clean(action[1])
            done = summarize_tool_action(tool_title, tool_detail, running=False)[1]
            if tool_status == 'error':
                return 'thinking', _clean(f'正在处理异常 · 上一步失败：{done}')
            return 'thinking', _clean(f'正在分析下一步 · 刚完成：{done}')
        if content_len > 0:
            snippet = _snippet(content_tail, last=True) or _snippet(content_head)
            return ('writing', _clean(f'正在输出：{snippet}')) if snippet else ('writing', '正在整理输出…')
        if thinking_len > 0:
            headings = re.findall(r'\*\*([^*\n]{2,40})\*\*', _text(thinking_tail)[-400:])
            heading = next((_clean(item) for item in reversed(headings)
                            if not re.search(r'[{}[\]"`\\]|^(?:true|false|null|\d+)$', item)), '')
            return 'thinking', f'正在思考：{heading}' if heading else '正在思考方案…'
        if tool_count == 0:
            merge_state = _merge_state_from_metrics(stage_metrics)
            if merge_state.get('merge_state') == 'isolated_running':
                return 'starting', '隔离副本并行中…'
            return 'starting', '正在启动并读取任务…'
        return '', ''

    if status == 'done':
        if isinstance(stage_metrics, dict):
            # 已中途收口优先展示，让主审直接看到人为早停结论。
            checkpoint_metrics = stage_metrics.get('checkpoint')
            if isinstance(checkpoint_metrics, dict) and checkpoint_metrics.get('stopped'):
                return 'step', '已中途收口交主审'
            replan_metrics = stage_metrics.get('replan')
            if isinstance(replan_metrics, dict) and replan_metrics.get('needed'):
                reason = _clean(replan_metrics.get('reason', ''), 60)
                return 'step', f'已早停回交主审：{reason}' if reason else '已早停回交主审'
        merge_state = _merge_state_from_metrics(stage_metrics)
        merge_status = merge_state.get('merge_status')
        if merge_status == 'conflict_pending':
            detail = _clean(merge_state.get('arbiter_rationale') or '', 60)
            if not detail:
                reasons = merge_state.get('high_risk_reasons') or []
                if reasons:
                    detail = _clean(reasons[0], 60)
            if not detail:
                count = len(merge_state.get('conflict_files') or [])
                detail = f'{count} 个文件冲突' if count else ''
            return 'step', f'待人工裁决：{detail}' if detail else '待人工裁决冲突'
        if merge_status == 'arbiter_merged':
            detail = _clean(merge_state.get('arbiter_rationale') or merge_state.get('arbiter_decision') or '', 60)
            return 'done', f'AI 已裁决融合：{detail}' if detail else 'AI 已裁决融合'
        kind, text = _changed_text(changed_files)
        if kind:
            return kind, _clean(text)
        if merge_status == 'clean_merged':
            return 'done', '已自动融合'
        snippet = _snippet(content_head) or _snippet(content_tail)
        if snippet:
            return 'done', _clean(f'结果：{snippet}')
        if action[0]:
            return 'done', _clean(f'最后操作：{summarize_tool_action(tool_title, tool_detail, running=False)[1]}')
        summary = _clean(change_summary)
        if summary and '快照不完整' not in summary and '未记录' not in summary:
            return 'done', summary
        return '', ''

    # 将 failed（如只读越权写入告警）与 error 等失败/中断终态统一按 stopped 汇总。
    if status in ('error', 'failed', 'cancelled', 'interrupted') and tool_title:
        done = summarize_tool_action(tool_title, tool_detail, running=False)[1]
        if tool_status == 'running':
            return 'stopped', _clean(f'中断前正在{done}')
        if tool_status == 'error':
            return 'stopped', _clean(f'最后一步失败：{done}')
        return 'stopped', _clean(f'最后一步：{done}')
    if status in ('error', 'failed', 'cancelled', 'interrupted'):
        if content_len > 0:
            return 'stopped', '最后阶段：整理输出中'
        if thinking_len > 0:
            return 'stopped', '最后阶段：思考分析中'
    return '', ''
