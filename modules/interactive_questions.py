"""交互式提问的协议归一化、应答构造与历史轮次兜底解析。"""
from __future__ import annotations

import json
import math
import re
import time
import uuid
from copy import deepcopy
from typing import Any


_RECOMMENDED_RE = re.compile(
    r'^\s*(?:\(\s*recommended\s*\)|\[\s*recommended\s*\]|\(\s*推荐\s*\)|（\s*推荐\s*）)\s*',
    re.IGNORECASE,
)
_RECOMMENDED_SUFFIX_RE = re.compile(
    r'\s*(?:\(\s*recommended\s*\)|\[\s*recommended\s*\]|\(\s*推荐\s*\)|（\s*推荐\s*）)\s*$',
    re.IGNORECASE,
)
_QUESTION_TOOL_NAMES = frozenset({
    'ask_question', 'askuserquestion', 'request_user_input', 'requestuserinput',
})
_PLAN_TOOL_NAMES = frozenset({'update_steps', 'update_plan', 'plan'})
_ANSWERED_MARKERS = (
    '已回答', '已提交回答', '用户已回答', '用户已选择', '用户已确认',
    'user answered', 'user selected', 'user confirmed', 'answer submitted',
)
_UNANSWERED_MARKERS = (
    '等待用户回答', '等待用户输入', '等待回答', '等待输入', '尚未回答', '未回答',
    '未作答', '需要用户回答', '需要用户确认', '请用户回答', '请用户确认',
    '请回答以下问题', '降级', '后台模式', '非交互', '交互式终端',
    '不支持交互', '交互不可用', '交互式提问不可用', 'interactive ui unavailable',
    'interactive questions are not supported', 'interaction is not supported',
    'not supported in background', 'not available in background', 'fallback',
    'no user response', 'user did not answer', 'without user', 'unable to ask',
    'cannot ask', 'could not ask', 'timed out', 'timeout', 'error', 'failed',
    '错误', '失败', '超时', '已取消', '已跳过', '已拒绝', 'cancelled', 'skipped',
    'declined',
)


def strip_recommended_label(raw_text: str) -> tuple[str, bool]:
    """剥离选项首尾的推荐标记，返回干净文本和推荐标识。"""
    text = str(raw_text or '').strip()
    recommended = False
    while True:
        match = _RECOMMENDED_RE.match(text) or _RECOMMENDED_SUFFIX_RE.search(text)
        if match is None:
            break
        recommended = True
        if match.re is _RECOMMENDED_RE:
            text = text[match.end():].strip()
        else:
            text = text[:match.start()].strip()
    return text, recommended


def _text(value: Any, default: str = '') -> str:
    if value is None:
        return default
    if isinstance(value, str):
        return value
    return str(value)


def _schema_type(schema: dict) -> str:
    value = schema.get('type')
    if isinstance(value, list):
        value = next((item for item in value if item != 'null'), '')
    return _text(value).lower()


def _new_question(question_id: str, header: str, question: str, *, input_kind: str,
                  options: list[dict] | None = None, multi_select: bool = False,
                  allow_other: bool = False, other_placeholder: str = '',
                  is_secret: bool = False, required: bool = True) -> dict:
    return {
        'id': str(question_id),
        'header': _text(header),
        'question': _text(question),
        'multi_select': bool(multi_select),
        'allow_other': bool(allow_other),
        'other_placeholder': _text(other_placeholder),
        'is_secret': bool(is_secret),
        'required': bool(required),
        'input_kind': input_kind,
        'options': options or [],
    }


def _optional_text(value: Any) -> str | None:
    """把可选定位标识归一化为去空白字符串或 None。"""
    text = _text(value).strip()
    return text or None


def _optional_ts_ms(value: Any) -> int | None:
    """把可选毫秒偏移归一化为非负整数或 None。"""
    if type(value) is int:
        return max(0, value)
    if isinstance(value, float) and math.isfinite(value):
        return max(0, int(value))
    return None


def _new_pending(*, mode: str, engine: str, source_method: str, turn_id: Any,
                 message_id: Any, title: str, message: str, questions: list[dict],
                 question_id: str | None = None, tool_id: Any = None,
                 anchor_trace_id: Any = None, ts_ms: Any = None,
                 trace_item_id: Any = None) -> dict:
    return {
        'id': question_id or f"qreq_{uuid.uuid4().hex}",
        'mode': mode,
        'engine': engine,
        'source_method': source_method,
        'turn_id': turn_id,
        'message_id': message_id,
        'title': _text(title),
        'message': _text(message),
        'created_at': time.time(),
        'allow_skip': True,
        'questions': questions,
        'tool_id': _optional_text(tool_id),
        'anchor_trace_id': _optional_text(anchor_trace_id),
        'ts_ms': _optional_ts_ms(ts_ms),
        'trace_item_id': _optional_text(trace_item_id),
    }


def _option_from_schema(entry: Any) -> tuple[Any, dict] | None:
    if isinstance(entry, dict):
        if 'const' in entry:
            value = entry['const']
        elif 'value' in entry:
            value = entry['value']
        elif isinstance(entry.get('enum'), list) and len(entry['enum']) == 1:
            value = entry['enum'][0]
        else:
            return None
        raw_label = entry.get('title') or entry.get('label') or entry.get('description') or value
    else:
        value = entry
        raw_label = entry
    label, recommended = strip_recommended_label(_text(raw_label))
    return value, {
        'id': str(value),
        'value': value,
        'label': label,
        'description': _text(entry.get('description')) if isinstance(entry, dict) else '',
        'recommended': recommended,
    }


def _schema_options(schema: dict) -> list[tuple[Any, dict]]:
    raw_options = schema.get('oneOf') or schema.get('anyOf') or schema.get('enum') or []
    if not isinstance(raw_options, list):
        return []
    options = []
    for entry in raw_options:
        option = _option_from_schema(entry)
        if option is not None:
            options.append(option)
    return options


def _is_other_option(value: Any, option: dict) -> bool:
    candidates = (_text(value).strip(), _text(option.get('label')).strip())
    return any(item.casefold() == 'other' for item in candidates if item)


def _wire_question(question: dict, *, key: str, other_key: str | None,
                   other_option_value: Any, schema_type: str) -> dict:
    return {
        'id': question['id'],
        'key': key,
        'select_key': key,
        'other_key': other_key,
        'other_option_value': other_option_value,
        'input_kind': question['input_kind'],
        'schema_type': schema_type,
        'multi_select': question['multi_select'],
    }


def normalize_agy_elicitation(params: dict, *, turn_id=None, message_id=None, engine='agy',
                              source_method='elicitation/create') -> tuple[dict, dict]:
    """把 ACP/MCP elicitation 请求转换成统一的待回答问题。"""
    params = params if isinstance(params, dict) else {}
    requested_schema = params.get('requestedSchema')
    if not isinstance(requested_schema, dict):
        requested_schema = {}
    properties = requested_schema.get('properties')
    if not isinstance(properties, dict):
        properties = {}
    required = requested_schema.get('required')
    required_keys = set(required) if isinstance(required, list) else set()

    paired_other_keys = set()
    pairs = {}
    for key, other_schema in properties.items():
        if not isinstance(key, str) or not key.endswith('_other') or not isinstance(other_schema, dict):
            continue
        base_key = key[:-6]
        if base_key in properties and _schema_type(other_schema) == 'string':
            pairs[base_key] = key
            paired_other_keys.add(key)

    questions = []
    wire_questions = {}
    for key, raw_schema in properties.items():
        if key in paired_other_keys:
            continue
        schema = raw_schema if isinstance(raw_schema, dict) else {}
        schema_kind = _schema_type(schema)
        other_key = pairs.get(key)
        other_schema = properties.get(other_key) if other_key else None
        other_schema = other_schema if isinstance(other_schema, dict) else {}

        if schema_kind == 'boolean':
            input_kind = 'confirm'
            options = []
            multi_select = False
        elif schema_kind == 'array':
            items = schema.get('items') if isinstance(schema.get('items'), dict) else {}
            raw_options = _schema_options(items)
            multi_select = True
            input_kind = 'choice' if raw_options else 'text'
            options = [option for _, option in raw_options]
        else:
            raw_options = _schema_options(schema)
            multi_select = False
            input_kind = 'choice' if raw_options else 'text'
            options = [option for _, option in raw_options]

        other_option_value = None
        other_found = False
        visible_options = []
        for value, option in raw_options if schema_kind != 'boolean' else []:
            if _is_other_option(value, option):
                other_found = True
                other_option_value = value
                if other_key:
                    continue
            visible_options.append(option)

        allow_other = bool(other_key)
        other_placeholder = _text(
            other_schema.get('placeholder') or other_schema.get('title') or other_schema.get('description'),
            '其他（请说明）',
        )
        title = _text(schema.get('title'))
        description = _text(schema.get('description'))
        question = _new_question(
            key,
            title,
            description or title or params.get('message') or key,
            input_kind=input_kind,
            options=visible_options,
            multi_select=multi_select,
            allow_other=allow_other,
            other_placeholder=other_placeholder if allow_other else '',
            is_secret=bool(schema.get('isSecret') or schema.get('x-secret') or schema.get('format') == 'password'),
            required=key in required_keys,
        )
        questions.append(question)
        wire_questions[key] = _wire_question(
            question,
            key=key,
            other_key=other_key,
            other_option_value=other_option_value if other_found else None,
            schema_type=schema_kind,
        )

    title = params.get('title') or requested_schema.get('title') or '请选择'
    message = params.get('message') or params.get('prompt') or title
    payload = _new_pending(
        mode='live', engine=engine, source_method=source_method, turn_id=turn_id,
        message_id=message_id, title=title, message=message, questions=questions,
    )
    wire_meta = {
        'kind': 'elicitation',
        'engine': engine,
        'source_method': source_method,
        'questions': wire_questions,
        'question_list': list(wire_questions.values()),
    }
    other_metas = [item for item in wire_questions.values() if item.get('other_option_value') is not None]
    if len(other_metas) == 1:
        wire_meta['other_option_value'] = other_metas[0]['other_option_value']
    return payload, wire_meta


def _clean_selected(value: Any) -> list:
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        return [item for item in value if item is not None and not (isinstance(item, str) and not item.strip())]
    if isinstance(value, str) and not value.strip():
        return []
    return [value]


def _answer_parts(answers: dict | None, question_id: str, key: str) -> tuple[list, str, Any]:
    answers = answers if isinstance(answers, dict) else {}
    answer = answers.get(question_id)
    if answer is None and key != question_id:
        answer = answers.get(key)
    if isinstance(answer, dict):
        selected = _clean_selected(answer.get('selected', answer.get('selections', answer.get('values'))))
        other_text = _text(answer.get('other_text', answer.get('other', answer.get('text')))).strip()
        direct = answer.get('value', answer.get('confirmed'))
        return selected, other_text, direct
    if isinstance(answer, (list, tuple, str, int, float, bool)):
        return _clean_selected(answer), '', None
    return [], '', None


def _safe_number(value: Any, schema_type: str) -> Any:
    text = _text(value).strip()
    try:
        if schema_type == 'integer':
            return int(text)
        number = float(text)
        return number if math.isfinite(number) else value
    except (TypeError, ValueError, OverflowError):
        return value


def _confirm_value(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    text = _text(value).strip().casefold()
    if text in {'true', '1', 'yes', 'y', '是', '确认', '确定', '允许', '同意'}:
        return True
    if text in {'false', '0', 'no', 'n', '否', '取消', '拒绝', '不同意'}:
        return False
    return bool(value)


def _merge_question_note(value: Any, note: str) -> str:
    """把全局补充说明合并到可承载自由文本的问题字段。"""
    text = _text(value).strip()
    cleaned_note = _text(note).strip()
    if not cleaned_note:
        return text
    return f'{text}\n{cleaned_note}' if text else cleaned_note


def build_agy_elicitation_result(wire_meta: dict, *, action: str, answers: dict | None = None,
                                 note: str = '') -> dict:
    """按 MCP elicitation 原协议构造接受、拒绝或取消应答。"""
    if action == 'cancel':
        return {'action': 'cancel'}
    if action in ('skip', 'decline'):
        return {'action': 'decline'}
    if action != 'submit':
        raise ValueError('不支持的提问应答动作')

    content = {}
    infos = wire_meta.get('question_list', [])
    cleaned_note = _text(note).strip()
    note_target = None
    if cleaned_note:
        if len(infos) == 1:
            note_target = infos[0]
        else:
            note_target = next((item for item in infos if item.get('other_key')), None)
    for info in infos:
        question_id = _text(info.get('id'))
        key = _text(info.get('key') or info.get('select_key'))
        other_key = info.get('other_key')
        selected, other_text, direct = _answer_parts(answers, question_id, key)
        input_kind = info.get('input_kind')
        schema_type = _text(info.get('schema_type')).lower()
        multi_select = bool(info.get('multi_select'))
        if info is note_target:
            if other_key:
                other_text = _merge_question_note(other_text, cleaned_note)
            elif input_kind == 'text':
                base_text = other_text or (selected[0] if selected else direct)
                other_text = _merge_question_note(base_text, cleaned_note)
                selected = []
                direct = None

        if input_kind == 'confirm':
            value = direct
            if value is None and selected:
                value = selected[0]
            if value is None and other_text:
                value = other_text
            if value is not None:
                content[key] = _confirm_value(value)
            continue

        if input_kind == 'text':
            value = other_text or (selected[0] if selected else direct)
            if value is not None and value != '':
                content[key] = _safe_number(value, schema_type) if schema_type in {'number', 'integer'} else value
            continue

        values = list(selected)
        if not values and direct is not None:
            values = _clean_selected(direct)
        if values:
            content[key] = values if multi_select else values[0]
        if other_text and other_key:
            content[other_key] = other_text
            if not values and info.get('other_option_value') is not None:
                other_value = info['other_option_value']
                content[key] = [other_value] if multi_select else other_value
        elif other_text and not other_key and info.get('other_option_value') is not None:
            other_value = info['other_option_value']
            content[key] = [other_value] if multi_select else other_value

    return {'action': 'accept', 'content': content}


def normalize_codex_user_input(params: dict, *, turn_id=None, message_id=None) -> tuple[dict, dict]:
    """把 Codex requestUserInput 请求转换成统一的待回答问题。"""
    params = params if isinstance(params, dict) else {}
    raw_questions = params.get('questions')
    if not isinstance(raw_questions, list):
        raw_questions = []
    questions = []
    wire_questions = {}
    for index, raw_question in enumerate(raw_questions, 1):
        if not isinstance(raw_question, dict):
            continue
        question_id = _text(raw_question.get('id') or raw_question.get('question_id') or f'q{index}')
        raw_options = raw_question.get('options')
        options = []
        if isinstance(raw_options, list):
            for raw_option in raw_options:
                if isinstance(raw_option, dict):
                    raw_label = raw_option.get('label') or raw_option.get('title') or raw_option.get('value') or ''
                else:
                    raw_label = raw_option
                value = raw_option.get('value', raw_label) if isinstance(raw_option, dict) else raw_label
                label, recommended = strip_recommended_label(_text(raw_label))
                options.append({
                    'id': str(value),
                    'value': value,
                    'label': label,
                    'description': _text(raw_option.get('description')) if isinstance(raw_option, dict) else '',
                    'recommended': recommended,
                })
        input_kind = 'choice' if options else 'text'
        question_text = _text(raw_question.get('question') or raw_question.get('prompt') or question_id)
        header = _text(raw_question.get('header') or raw_question.get('title'))
        question = _new_question(
            question_id, header, question_text, input_kind=input_kind, options=options,
            multi_select=bool(raw_question.get('multiSelect') or raw_question.get('multi_select')),
            allow_other=True,
            other_placeholder=_text(raw_question.get('otherPlaceholder') or raw_question.get('placeholder'), '其他（请说明）'),
            is_secret=bool(raw_question.get('isSecret') or raw_question.get('is_secret')),
            required=bool(raw_question.get('required', True)),
        )
        questions.append(question)
        wire_questions[question_id] = {
            'id': question_id,
            'key': question_id,
            'select_key': question_id,
            'input_kind': input_kind,
            'multi_select': question['multi_select'],
        }

    title = params.get('title') or params.get('header') or '请选择'
    message = params.get('message') or params.get('prompt') or title
    payload = _new_pending(
        mode='live', engine='codex', source_method='item/tool/requestUserInput',
        turn_id=turn_id, message_id=message_id, title=title, message=message, questions=questions,
    )
    wire_meta = {
        'kind': 'codex_user_input',
        'engine': 'codex',
        'source_method': 'item/tool/requestUserInput',
        'questions': wire_questions,
        'question_list': list(wire_questions.values()),
    }
    return payload, wire_meta


def build_codex_user_input_result(wire_meta: dict, *, action: str, answers: dict | None = None,
                                  note: str = '') -> dict:
    """按 Codex requestUserInput 原协议构造回答映射。"""
    if action in ('skip', 'decline', 'cancel'):
        return {'answers': {}}
    if action != 'submit':
        raise ValueError('不支持的提问应答动作')
    result = {}
    infos = wire_meta.get('question_list', [])
    cleaned_note = _text(note).strip()
    for index, info in enumerate(infos):
        question_id = _text(info.get('id'))
        selected, other_text, direct = _answer_parts(answers, question_id, question_id)
        values = list(selected)
        if not values and direct is not None:
            values = _clean_selected(direct)
        if info.get('input_kind') == 'text' and other_text and not values:
            values = [other_text]
            other_text = ''
        if other_text:
            values.append(f'user_note: {other_text}' if values else other_text)
        if cleaned_note and index == 0:
            values.append(cleaned_note)
        if values:
            result[question_id] = {'answers': values}
    return {'answers': result}


def normalize_codex_elicitation(params: dict, *, turn_id=None, message_id=None) -> tuple[dict, dict]:
    """把 Codex 会话中的 MCP elicitation 请求归一化。"""
    return normalize_agy_elicitation(
        params, turn_id=turn_id, message_id=message_id, engine='codex',
        source_method='mcpServer/elicitation/request',
    )


def build_codex_elicitation_result(wire_meta: dict, *, action: str, answers: dict | None = None,
                                   note: str = '') -> dict:
    """按 MCP elicitation 原协议构造 Codex 回答。"""
    return build_agy_elicitation_result(wire_meta, action=action, answers=answers, note=note)


def _pi_option(raw_option: Any) -> dict:
    if isinstance(raw_option, dict):
        value = raw_option.get('value', raw_option.get('label', raw_option.get('title', '')))
        raw_label = raw_option.get('label') or raw_option.get('title') or value
    else:
        value = raw_option
        raw_label = raw_option
    label, recommended = strip_recommended_label(_text(raw_label))
    return {
        'id': str(value),
        'value': value,
        'label': label,
        'description': _text(raw_option.get('description')) if isinstance(raw_option, dict) else '',
        'recommended': recommended,
    }


def normalize_pi_ui_request(frame: dict, *, turn_id=None, message_id=None) -> tuple[dict, dict]:
    """把 Pi extension_ui_request 转换成统一的待回答问题。"""
    frame = frame if isinstance(frame, dict) else {}
    method = _text(frame.get('method')).lower()
    if method not in {'select', 'confirm', 'input', 'editor'}:
        raise ValueError('不支持的 Pi 交互请求方法')
    request_id = _text(frame.get('id'))
    question_id = request_id or 'q1'
    title = _text(frame.get('title') or frame.get('header') or '交互式提问')
    message = _text(frame.get('message') or frame.get('prompt') or title)
    if method == 'select':
        raw_options = frame.get('options') if isinstance(frame.get('options'), list) else frame.get('items')
        options = [_pi_option(item) for item in raw_options] if isinstance(raw_options, list) else []
        input_kind = 'choice' if options else 'text'
    elif method == 'confirm':
        options = []
        input_kind = 'confirm'
    else:
        options = []
        input_kind = 'text'
    question = _new_question(
        question_id, title, message, input_kind=input_kind, options=options,
        multi_select=bool(frame.get('multiSelect') or frame.get('multi_select')),
        allow_other=method == 'select',
        other_placeholder=_text(frame.get('placeholder'), '其他（请说明）'),
        is_secret=bool(frame.get('isSecret') or frame.get('secret') or frame.get('password')),
    )
    payload = _new_pending(
        mode='live', engine='pi', source_method='extension_ui_request', turn_id=turn_id,
        message_id=message_id, title=title, message=message, questions=[question],
    )
    wire_meta = {
        'kind': 'pi_ui_request',
        'engine': 'pi',
        'source_method': 'extension_ui_request',
        'request_id': frame.get('id'),
        'method': method,
        'question_id': question_id,
    }
    return payload, wire_meta


def build_pi_ui_response(wire_meta: dict, *, action: str, answers: dict | None = None,
                         note: str = '') -> dict:
    """按 Pi 原协议构造 extension_ui_response。"""
    response = {'type': 'extension_ui_response', 'id': wire_meta.get('request_id')}
    if action in ('cancel', 'skip', 'decline'):
        response['cancelled'] = True
        return response
    if action != 'submit':
        raise ValueError('不支持的提问应答动作')
    method = wire_meta.get('method')
    question_id = _text(wire_meta.get('question_id'))
    selected, other_text, direct = _answer_parts(answers, question_id, question_id)
    value = other_text or (selected[0] if selected else direct)
    if method == 'confirm':
        response['confirmed'] = _confirm_value(value)
    else:
        response['value'] = '' if value is None else value
    return response


def _json_object(value: Any) -> dict | None:
    if isinstance(value, dict):
        return value
    if isinstance(value, bytes):
        try:
            value = value.decode('utf-8')
        except UnicodeDecodeError:
            return None
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = json.loads(value)
    except (TypeError, ValueError, RecursionError):
        return None
    return parsed if isinstance(parsed, dict) else None


_QUESTION_EVENT_RE = re.compile(
    r'ask_?question|askuserquestion|request_?user_?input|requestuserinput|elicitation',
    re.IGNORECASE,
)


def is_question_tool_event(tool: dict) -> bool:
    """判断工具事件是否为交互式提问类工具（含 elicitation 等变体）。"""
    if not isinstance(tool, dict):
        return False
    text = ' '.join(str(tool.get(field) or '') for field in
                    ('name', 'tool', 'tool_name', 'toolName', 'title', 'kind'))
    return bool(_QUESTION_EVENT_RE.search(text))


def question_resolution_status(action: str) -> str:
    """把应答动作映射为终态展示状态：提交回答记为 answered，其余记为 skipped。"""
    return 'answered' if _text(action).strip().lower() in (
        'answer', 'answered', 'submit', 'accept',
    ) else 'skipped'


def build_question_resolution(pending: dict, action: str, answers: dict | None = None,
                              note: str = '') -> dict:
    """构造回答或跳过提问后的结构化决议快照。"""
    pending = pending if isinstance(pending, dict) else {}
    return {
        'question_id': _text(pending.get('id')),
        'action': _text(action),
        'answers': deepcopy(answers) if isinstance(answers, dict) and answers else {},
        'note': _text(note).strip(),
        'questions': deepcopy(pending.get('questions') or []),
        'title': _text(pending.get('title')),
        'answered_at': time.time(),
    }


def apply_question_resolution(pending: dict, action: str, answers: dict | None = None,
                              note: str = '', *, tool_events: list | None = None,
                              trace_stream: list | None = None) -> dict:
    """把结构化决议快照写回关联提问工具事件与 kind='question' 轨迹条目。"""
    pending = pending if isinstance(pending, dict) else {}
    question_id = _text(pending.get('id'))
    resolution = build_question_resolution(pending, action, answers, note)
    tool_id = _text(pending.get('tool_id')).strip()
    trace = trace_stream if isinstance(trace_stream, list) else None
    target_entry = None
    if trace is not None:
        # 先定位本轮问题的轨迹条目，便于从条目的 tool_id 精准找回工具事件。
        trace_item_id = _text(pending.get('trace_item_id')).strip()
        if trace_item_id:
            target_entry = next((item for item in reversed(trace)
                                 if isinstance(item, dict) and item.get('kind') == 'question'
                                 and _text(item.get('id')) == trace_item_id), None)
        if target_entry is None and question_id:
            target_entry = next((item for item in reversed(trace)
                                 if isinstance(item, dict) and item.get('kind') == 'question'
                                 and _text(item.get('question_id')) == question_id), None)
        if target_entry is None and tool_id:
            target_entry = next((item for item in reversed(trace)
                                 if isinstance(item, dict) and item.get('kind') == 'question'
                                 and _text(item.get('tool_id')) == tool_id), None)
    if not tool_id and target_entry is not None:
        tool_id = _text(target_entry.get('tool_id')).strip()

    events = tool_events if isinstance(tool_events, list) else None
    target = None
    if events is not None:
        explicit_tool_conflict = False
        if tool_id:
            target = next((tool for tool in reversed(events)
                           if isinstance(tool, dict) and _text(tool.get('id')) == tool_id), None)
            if target is not None:
                existing = target.get('question_resolution')
                existing_question_id = _text(existing.get('question_id')) if isinstance(existing, dict) else ''
                bound_question_id = _text(target.get('question_id')).strip()
                # 显式 tool_id 若已归属其他问题，拒绝覆盖且不再盲选其他工具。
                explicit_tool_conflict = bool(
                    (existing_question_id and existing_question_id != question_id)
                    or (bound_question_id and bound_question_id != question_id))
                if explicit_tool_conflict:
                    target = None
        if target is None and not explicit_tool_conflict:
            for tool in reversed(events):
                if not isinstance(tool, dict) or not is_question_tool_event(tool):
                    continue
                existing = tool.get('question_resolution')
                existing_question_id = _text(existing.get('question_id')) if isinstance(existing, dict) else ''
                bound_question_id = _text(tool.get('question_id')).strip()
                if existing_question_id and existing_question_id != question_id:
                    continue
                if bound_question_id and bound_question_id != question_id:
                    continue
                # 兜底只允许仍活跃或明确属于本轮的提问工具，不能回写已结束的旧题。
                if (tool.get('status') in ('done', 'error', 'cancelled')
                        and bound_question_id != question_id):
                    continue
                target = tool
                break

    # 工具与轨迹任一位置已有同一问题的决议时复用快照，保证重复回答幂等。
    for existing_target in (target_entry, target):
        if existing_target is None:
            continue
        existing = existing_target.get('question_resolution')
        if isinstance(existing, dict) and _text(existing.get('question_id')) == question_id:
            resolution = existing
            break
    if target is not None:
        target['question_resolution'] = resolution
    if target_entry is not None:
        target_entry['status'] = question_resolution_status(resolution.get('action') or action)
        target_entry['question_resolution'] = resolution
    return resolution


def _tool_name(event: dict) -> str:
    value = (event.get('name') or event.get('tool_name') or event.get('toolName')
             or event.get('tool') or event.get('title') or '')
    name = _text(value).strip()
    name = re.sub(r'^tool\s*:\s*', '', name, flags=re.IGNORECASE).strip()
    return name.casefold()


def _dismissed(dismissed_map: dict | None, thread_id: Any, message_id: Any) -> bool:
    if not isinstance(dismissed_map, dict):
        return False
    candidates = (message_id, str(message_id))
    if any(key in dismissed_map for key in candidates):
        return True
    nested = dismissed_map.get(thread_id) or dismissed_map.get(str(thread_id))
    return isinstance(nested, dict) and any(key in nested for key in candidates)


def _output_state(output: Any) -> str:
    """区分待回答提示与已经原生作答的工具输出。"""
    if output is None:
        return 'pending'
    if isinstance(output, (dict, list)):
        parsed = output
        if not parsed:
            return 'pending'
    else:
        text = _text(output).strip()
        if not text:
            return 'pending'
        lowered = text.casefold()
        if any(marker in lowered for marker in _ANSWERED_MARKERS):
            return 'answered'
        parsed = _json_object(output)
        if parsed in ({}, []):
            return 'pending'
        if isinstance(parsed, dict):
            answers = parsed.get('answers') or parsed.get('answer') or parsed.get('user_answer')
            if answers:
                return 'answered'
            if parsed.get('questions') and not parsed.get('error'):
                return 'pending'
        if any(marker in lowered for marker in _UNANSWERED_MARKERS):
            return 'pending'
        return 'unknown'
    if isinstance(parsed, dict):
        answers = parsed.get('answers') or parsed.get('answer') or parsed.get('user_answer')
        if answers:
            return 'answered'
        if parsed.get('questions') and not parsed.get('error'):
            return 'pending'
        lowered = json.dumps(parsed, ensure_ascii=False, default=str).casefold()
        if any(marker in lowered for marker in _UNANSWERED_MARKERS):
            return 'pending'
    return 'unknown'


def _generic_tool_question(raw_question: dict, index: int) -> dict:
    question_id = _text(raw_question.get('id') or raw_question.get('question_id') or f'q{index}')
    raw_options = raw_question.get('options')
    options = []
    if isinstance(raw_options, list):
        for raw_option in raw_options:
            if isinstance(raw_option, dict):
                value = raw_option.get('value', raw_option.get('label', raw_option.get('title', '')))
                raw_label = raw_option.get('label') or raw_option.get('title') or value
            else:
                value = raw_option
                raw_label = raw_option
            label, recommended = strip_recommended_label(_text(raw_label))
            options.append({
                'id': str(value),
                'value': value,
                'label': label,
                'description': _text(raw_option.get('description')) if isinstance(raw_option, dict) else '',
                'recommended': recommended,
            })
    other_keys = ('isOther', 'is_other', 'allowOther', 'allow_other', 'other')
    explicit_other_key = next((key for key in other_keys if key in raw_question), None)
    if explicit_other_key is not None:
        allow_other = bool(raw_question.get(explicit_other_key))
    else:
        allow_other = bool(options)
    visible_options = []
    for option in options:
        if _text(option.get('label')).strip().casefold() == 'other':
            if explicit_other_key is None:
                allow_other = True
            continue
        visible_options.append(option)
    question_text = _text(raw_question.get('question') or raw_question.get('prompt') or raw_question.get('title') or question_id)
    return _new_question(
        question_id,
        _text(raw_question.get('header') or raw_question.get('title')),
        question_text,
        input_kind='choice' if visible_options else 'text',
        options=visible_options,
        multi_select=bool(
            raw_question.get('is_multi_select') or raw_question.get('isMultiSelect')
            or raw_question.get('multiSelect') or raw_question.get('multi_select')
        ),
        allow_other=allow_other,
        other_placeholder=_text(raw_question.get('placeholder') or raw_question.get('otherPlaceholder'), '其他（请说明）'),
        is_secret=bool(raw_question.get('isSecret') or raw_question.get('is_secret')),
        required=bool(raw_question.get('required', True)),
    )


def extract_followup_question(thread: dict, last_message: dict | None,
                              dismissed_map: dict | None = None) -> dict | None:
    """从已结束且未获原生回答的末条消息中提取可继续回答的提问。"""
    if not isinstance(thread, dict) or not isinstance(last_message, dict):
        return None
    statuses = {
        _text(thread.get('last_status')).lower(),
        _text(thread.get('status')).lower(),
    }
    if (thread.get('running') or thread.get('is_running')
            or statuses.intersection({'running', 'streaming', 'active'})):
        return None
    if last_message.get('role') != 'assistant' or last_message.get('status') != 'done':
        return None
    message_id = last_message.get('id') or last_message.get('message_id')
    thread_id = thread.get('id') or thread.get('thread_id')
    if _dismissed(dismissed_map, thread_id, message_id):
        return None
    events = last_message.get('tool_events')
    if not isinstance(events, list):
        return None
    substantive = [event for event in events if isinstance(event, dict)]
    while substantive and _tool_name(substantive[-1]) in _PLAN_TOOL_NAMES:
        substantive.pop()
    if not substantive:
        return None
    event = substantive[-1]
    if _tool_name(event) not in _QUESTION_TOOL_NAMES:
        return None
    if isinstance(event.get('question_resolution'), dict):
        return None
    if _output_state(event.get('output')) != 'pending':
        return None
    detail = _json_object(event.get('detail'))
    if not detail:
        return None
    raw_questions = detail.get('questions')
    if not isinstance(raw_questions, list):
        nested = detail.get('input') or detail.get('args')
        raw_questions = nested.get('questions') if isinstance(nested, dict) else None
    if not isinstance(raw_questions, list):
        return None
    questions = [
        _generic_tool_question(item, index)
        for index, item in enumerate(raw_questions, 1) if isinstance(item, dict)
    ]
    if not questions:
        return None
    engine = _text(
        thread.get('engine') or thread.get('preferred_engine') or last_message.get('engine') or 'agy'
    )
    title = _text(detail.get('title') or '补充提问')
    message = _text(detail.get('message') or last_message.get('content') or '请回答以下问题')
    tool_id = _optional_text(event.get('id') or event.get('tool_id'))
    anchor_trace_id = None
    ts_ms = None
    trace_item_id = None
    metrics = last_message.get('stage_metrics')
    trace_stream = metrics.get('trace_stream') if isinstance(metrics, dict) else None
    if isinstance(trace_stream, list):
        tool_trace_index = None
        if tool_id:
            for index in range(len(trace_stream) - 1, -1, -1):
                item = trace_stream[index]
                if (isinstance(item, dict) and item.get('kind') == 'tool'
                        and _text(item.get('tool_id')) == tool_id):
                    tool_trace_index = index
                    break
        search_end = tool_trace_index if tool_trace_index is not None else len(trace_stream)
        if tool_trace_index is not None and not trace_item_id:
            tool_trace = trace_stream[tool_trace_index]
            if isinstance(tool_trace, dict):
                ts_ms = _optional_ts_ms(tool_trace.get('ts_ms'))
        for item in reversed(trace_stream[:search_end]):
            if (isinstance(item, dict) and item.get('kind') == 'commentary'
                    and item.get('question_brief') and str(item.get('text') or '').strip()):
                anchor_trace_id = _optional_text(item.get('id'))
                if ts_ms is None:
                    ts_ms = _optional_ts_ms(item.get('ts_ms'))
                break
        for item in reversed(trace_stream):
            if not isinstance(item, dict) or item.get('kind') != 'question':
                continue
            if tool_id and _text(item.get('tool_id')) == tool_id:
                trace_item_id = _optional_text(item.get('id'))
                if anchor_trace_id is None:
                    anchor_trace_id = _optional_text(item.get('anchor_trace_id'))
                if ts_ms is None:
                    ts_ms = _optional_ts_ms(item.get('ts_ms'))
                break
    ts_ms = _optional_ts_ms(ts_ms)
    return _new_pending(
        mode='followup', engine=engine, source_method='tool_fallback', turn_id=message_id,
        message_id=message_id, title=title, message=message, questions=questions,
        question_id=f'followup_{thread_id}_{message_id}', tool_id=tool_id,
        anchor_trace_id=anchor_trace_id, ts_ms=ts_ms, trace_item_id=trace_item_id,
    )


def validate_question_submission(question_payload: dict, action: str, answers: dict | None = None,
                                  note: str = '') -> tuple[dict, str]:
    """清洗提问回答，并拒绝空提交和未知动作。"""
    if action not in ('submit', 'skip', 'decline', 'cancel'):
        raise ValueError('不支持的提问应答动作')
    source = answers if isinstance(answers, dict) else {}
    cleaned = {}
    has_answer = False
    questions = question_payload.get('questions') if isinstance(question_payload, dict) else None
    for question in questions or []:
        if not isinstance(question, dict):
            continue
        question_id = _text(question.get('id'))
        raw_answer = source.get(question_id)
        if not isinstance(raw_answer, dict):
            raw_answer = {}
        selected = _clean_selected(raw_answer.get('selected', raw_answer.get('selections', raw_answer.get('values'))))
        deduplicated = []
        for value in selected:
            if not any(value == existing for existing in deduplicated):
                deduplicated.append(value)
        other_value = raw_answer.get('other_text', raw_answer.get('other'))
        other_text = _text(other_value).strip() if other_value is not None else ''
        if deduplicated or other_text:
            cleaned[question_id] = {'selected': deduplicated, 'other_text': other_text}
            has_answer = True
    cleaned_note = _text(note).strip()
    if action == 'submit' and not has_answer and not cleaned_note:
        raise ValueError('请先选择选项或填写自定义回复后再提交')
    return cleaned, cleaned_note


def _answer_labels(question: dict, selected: list) -> list[str]:
    options = question.get('options') if isinstance(question.get('options'), list) else []
    labels = []
    for value in selected:
        match = next((
            option for option in options
            if option.get('value') == value or option.get('id') == value or option.get('label') == value
        ), None)
        raw_label = match.get('label') if match else value
        label, _ = strip_recommended_label(_text(raw_label))
        if label and label not in labels:
            labels.append(label)
    return labels


def format_followup_answer_text(question_payload: dict, answers: dict, note: str = '') -> str:
    """把统一回答格式化为适合继续发送给引擎的中文自然语言。"""
    answers = answers if isinstance(answers, dict) else {}
    lines = ['我已回答你的提问：']
    answered_count = 0
    for index, question in enumerate(question_payload.get('questions') or [], 1):
        if not isinstance(question, dict):
            continue
        question_id = _text(question.get('id'))
        answer = answers.get(question_id)
        answer = answer if isinstance(answer, dict) else {}
        labels = _answer_labels(question, _clean_selected(answer.get('selected')))
        other_text = _text(answer.get('other_text')).strip()
        if not labels and not other_text:
            continue
        answered_count += 1
        title = _text(question.get('header') or question.get('question') or f'第 {index} 题')
        question_text = _text(question.get('question'))
        if question_text and question_text != title:
            title = f'{title}：{question_text}'
        lines.append(f'{answered_count}. {title}')
        if labels:
            lines.append(f'回答：{"、".join(labels)}')
        if other_text:
            lines.append(f'自定义回复：{other_text}')
    cleaned_note = _text(note).strip()
    if answered_count == 0:
        return f'补充说明：{cleaned_note}' if cleaned_note else ''
    if cleaned_note:
        lines.extend(('', f'补充说明：{cleaned_note}'))
    return '\n'.join(lines)


def summarize_question_answers(question_payload: dict, action: str, answers: dict,
                               note: str = '') -> str:
    """生成提交、跳过或取消提问后的简短中文回执。"""
    if action == 'submit':
        answers = answers if isinstance(answers, dict) else {}
        count = 0
        for question in question_payload.get('questions') or []:
            if not isinstance(question, dict):
                continue
            answer = answers.get(_text(question.get('id')))
            if isinstance(answer, dict) and (_clean_selected(answer.get('selected')) or _text(answer.get('other_text')).strip()):
                count += 1
        return f'已提交 {count} 题回答' if count else '已提交回答'
    if action in ('skip', 'decline'):
        return '已跳过提问'
    if action == 'cancel':
        return '已取消提问'
    raise ValueError('不支持的提问应答动作')
