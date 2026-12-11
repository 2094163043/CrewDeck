"""交互式提问归一化、历史兜底与轮次挂起机制的单元测试。"""
import asyncio
import json
import re

import pytest

from modules.interactive_questions import (
    build_agy_elicitation_result,
    build_codex_elicitation_result,
    build_codex_user_input_result,
    build_pi_ui_response,
    extract_followup_question,
    format_followup_answer_text,
    normalize_agy_elicitation,
    normalize_codex_elicitation,
    normalize_codex_user_input,
    normalize_pi_ui_request,
    strip_recommended_label,
    summarize_question_answers,
    validate_question_submission,
)
from modules.turn_control import TurnControl


def _agy_schema():
    return {
        'message': '请确认发布方式',
        'requestedSchema': {
            'type': 'object',
            'properties': {
                'q1': {
                    'type': 'string',
                    'title': '发布方式',
                    'oneOf': [
                        {'const': 'stable', 'title': '稳定版 (Recommended)'},
                        {'const': 'preview', 'title': '预览版'},
                        {'const': '__other__', 'title': 'Other'},
                    ],
                },
                'q1_other': {'type': 'string', 'title': '其他方式'},
                'targets': {
                    'type': 'array',
                    'title': '目标平台',
                    'items': {
                        'anyOf': [
                            {'const': 'linux', 'title': 'Linux'},
                            {'const': 'macos', 'title': 'macOS [Recommended]'},
                        ],
                    },
                },
                'targets_other': {'type': 'string', 'title': '其他平台'},
                'notes': {'type': 'string', 'title': '备注'},
                'count': {'type': 'integer', 'title': '数量'},
                'ratio': {'type': 'number', 'title': '比例'},
                'approved': {'type': 'boolean', 'title': '是否批准'},
            },
            'required': ['q1'],
        },
    }


@pytest.mark.parametrize('raw, expected, recommended', [
    ('稳定版 (Recommended)', '稳定版', True),
    ('(Recommended) 稳定版', '稳定版', True),
    ('预览版 [Recommended]', '预览版', True),
    ('[Recommended] 预览版', '预览版', True),
    ('方案（推荐）', '方案', True),
    ('(推荐) 方案', '方案', True),
    ('普通选项', '普通选项', False),
])
def test_strip_recommended_label(raw, expected, recommended):
    assert strip_recommended_label(raw) == (expected, recommended)


def test_agy_single_choice_other_pair_and_multi_select():
    payload, wire = normalize_agy_elicitation(_agy_schema(), turn_id=11, message_id='m-1')

    assert payload['mode'] == 'live'
    assert payload['engine'] == 'agy'
    assert payload['source_method'] == 'elicitation/create'
    assert payload['turn_id'] == 11 and payload['message_id'] == 'm-1'
    assert re.fullmatch(r'qreq_[0-9a-f]+', payload['id'])
    assert payload['allow_skip'] is True
    assert payload['message'] == '请确认发布方式'
    assert len(payload['questions']) == 6

    first = payload['questions'][0]
    assert first['id'] == 'q1' and first['required'] is True
    assert first['input_kind'] == 'choice' and first['multi_select'] is False
    assert first['allow_other'] is True
    assert [item['value'] for item in first['options']] == ['stable', 'preview']
    assert first['options'][0]['label'] == '稳定版'
    assert first['options'][0]['recommended'] is True
    assert wire['questions']['q1']['other_key'] == 'q1_other'
    assert wire['questions']['q1']['other_option_value'] == '__other__'
    assert wire['other_option_value'] == '__other__'

    multiple = payload['questions'][1]
    assert multiple['id'] == 'targets' and multiple['multi_select'] is True
    assert multiple['allow_other'] is True
    assert [item['value'] for item in multiple['options']] == ['linux', 'macos']
    assert multiple['options'][1]['label'] == 'macOS'


def test_agy_submit_combinations_and_generic_types():
    payload, wire = normalize_agy_elicitation(_agy_schema())
    by_id = {question['id']: question for question in payload['questions']}
    assert by_id['notes']['input_kind'] == 'text'
    assert by_id['count']['input_kind'] == 'text'
    assert by_id['ratio']['input_kind'] == 'text'
    assert by_id['approved']['input_kind'] == 'confirm'

    selected_and_other = build_agy_elicitation_result(
        wire, action='submit', answers={'q1': {'selected': ['stable'], 'other_text': '夜间发布'}},
    )
    assert selected_and_other == {
        'action': 'accept',
        'content': {'q1': 'stable', 'q1_other': '夜间发布'},
    }

    only_other = build_agy_elicitation_result(
        wire, action='submit', answers={'q1': {'selected': [], 'other_text': '自定义方式'}},
    )
    assert only_other['content'] == {'q1': '__other__', 'q1_other': '自定义方式'}

    multi_only_other = build_agy_elicitation_result(
        wire, action='submit', answers={'targets': {'selected': [], 'other_text': 'Windows'}},
    )
    assert multi_only_other['content'] == {'targets_other': 'Windows'}

    generic = build_agy_elicitation_result(
        wire,
        action='submit',
        answers={
            'targets': {'selected': ['linux', 'macos']},
            'notes': {'other_text': '  保留日志  '},
            'count': {'other_text': '3'},
            'ratio': {'other_text': '不是数字'},
            'approved': {'selected': ['false']},
        },
    )
    assert generic['content'] == {
        'targets': ['linux', 'macos'],
        'notes': '保留日志',
        'count': 3,
        'ratio': '不是数字',
        'approved': False,
    }
    assert build_agy_elicitation_result(wire, action='submit', answers={'count': {'other_text': '2.5'}})['content']['count'] == '2.5'
    assert build_agy_elicitation_result(wire, action='submit', answers={'ratio': {'other_text': '1.25'}})['content']['ratio'] == 1.25
    assert build_agy_elicitation_result(wire, action='submit', answers={'approved': {'selected': ['true']}})['content']['approved'] is True


def test_agy_skip_decline_and_cancel():
    _, wire = normalize_agy_elicitation(_agy_schema())
    assert build_agy_elicitation_result(wire, action='cancel') == {'action': 'cancel'}
    assert build_agy_elicitation_result(wire, action='skip') == {'action': 'decline'}
    assert build_agy_elicitation_result(wire, action='decline') == {'action': 'decline'}


def test_agy_enum_without_other_key_and_multi_other_option():
    params = {
        'requestedSchema': {
            'properties': {
                'color': {'type': 'string', 'enum': ['red', 'blue']},
                'features': {
                    'type': 'array',
                    'items': {'enum': [
                        {'const': 'a', 'title': 'A'},
                        {'const': 'other', 'title': 'Other'},
                    ]},
                },
                'features_other': {'type': 'string'},
            },
        },
    }
    payload, wire = normalize_agy_elicitation(params)
    assert payload['questions'][0]['options'][0]['value'] == 'red'
    assert [item['value'] for item in payload['questions'][1]['options']] == ['a']
    result = build_agy_elicitation_result(
        wire, action='submit', answers={'features': {'other_text': '自定义功能'}},
    )
    assert result['content'] == {'features': ['other'], 'features_other': '自定义功能'}


def test_codex_user_input_normalization_and_results():
    params = {
        'questions': [{
            'id': 'release',
            'header': '发布',
            'question': '选择发布渠道',
            'isOther': True,
            'isSecret': False,
            'options': [
                {'label': '稳定版 (Recommended)', 'description': '面向全部用户'},
                {'label': '预览版', 'description': '面向测试用户'},
            ],
        }, {
            'id': 'remark',
            'header': '备注',
            'question': '补充说明',
            'options': None,
            'isSecret': True,
        }],
    }
    payload, wire = normalize_codex_user_input(params, turn_id=9, message_id=12)
    first, second = payload['questions']
    assert payload['engine'] == 'codex'
    assert payload['source_method'] == 'item/tool/requestUserInput'
    assert first['allow_other'] is True
    assert first['options'][0]['label'] == '稳定版'
    assert first['options'][0]['value'] == '稳定版 (Recommended)'
    assert second['input_kind'] == 'text' and second['is_secret'] is True

    assert build_codex_user_input_result(
        wire, action='submit',
        answers={'release': {'selected': ['稳定版 (Recommended)'], 'other_text': '内部渠道'}},
    ) == {'answers': {'release': {'answers': ['稳定版 (Recommended)', 'user_note: 内部渠道']}}}
    assert build_codex_user_input_result(
        wire, action='submit', answers={'release': {'other_text': '自定义渠道'}},
    ) == {'answers': {'release': {'answers': ['自定义渠道']}}}
    assert build_codex_user_input_result(
        wire, action='submit', answers={'remark': {'other_text': '保密'}},
    ) == {'answers': {'remark': {'answers': ['保密']}}}
    assert build_codex_user_input_result(wire, action='skip') == {'answers': {}}
    assert build_codex_user_input_result(wire, action='cancel') == {'answers': {}}


def test_protocol_builders_forward_global_note():
    _, agy_wire = normalize_agy_elicitation(_agy_schema())
    agy_result = build_agy_elicitation_result(
        agy_wire, action='submit',
        answers={'q1': {'selected': ['stable'], 'other_text': '原有说明'}}, note='全局补充',
    )
    assert agy_result['content']['q1_other'] == '原有说明\n全局补充'

    text_payload, text_wire = normalize_agy_elicitation({
        'requestedSchema': {'properties': {'notes': {'type': 'string'}}},
    })
    assert text_payload['questions'][0]['input_kind'] == 'text'
    assert build_agy_elicitation_result(text_wire, action='submit', note='仅补充') == {
        'action': 'accept', 'content': {'notes': '仅补充'},
    }

    _, codex_wire = normalize_codex_user_input({'questions': [{
        'id': 'release', 'question': '选择渠道', 'options': [{'label': '稳定版'}],
    }]})
    assert build_codex_user_input_result(
        codex_wire, action='submit', answers={'release': {'selected': ['稳定版']}}, note='全局补充',
    ) == {'answers': {'release': {'answers': ['稳定版', '全局补充']}}}


def test_codex_mcp_elicitation_reuses_agy_wire_protocol():
    payload, wire = normalize_codex_elicitation(_agy_schema(), turn_id='t', message_id='m')
    assert payload['engine'] == 'codex'
    assert payload['source_method'] == 'mcpServer/elicitation/request'
    assert build_codex_elicitation_result(
        wire, action='submit', answers={'q1': {'other_text': '自定义'}},
    ) == {'action': 'accept', 'content': {'q1': '__other__', 'q1_other': '自定义'}}
    assert build_codex_elicitation_result(wire, action='cancel') == {'action': 'cancel'}


@pytest.mark.parametrize('method, answer, expected', [
    ('select', {'selected': ['B']}, {'value': 'B'}),
    ('select', {'other_text': '自定义'}, {'value': '自定义'}),
    ('confirm', {'selected': ['true']}, {'confirmed': True}),
    ('confirm', {'selected': ['false']}, {'confirmed': False}),
    ('input', {'other_text': '输入内容'}, {'value': '输入内容'}),
    ('editor', {'other_text': '多行\n内容'}, {'value': '多行\n内容'}),
])
def test_pi_ui_request_methods(method, answer, expected):
    frame = {
        'type': 'extension_ui_request', 'id': 'req-1', 'method': method,
        'title': '请选择', 'message': '请确认内容',
        'options': [{'label': 'A', 'description': '选项 A'}, {'label': 'B (Recommended)'}],
    }
    payload, wire = normalize_pi_ui_request(frame, turn_id=3, message_id=4)
    question = payload['questions'][0]
    assert payload['engine'] == 'pi' and payload['source_method'] == 'extension_ui_request'
    assert question['id'] == 'req-1'
    if method == 'select':
        assert question['input_kind'] == 'choice'
        assert question['options'][1]['label'] == 'B'
    elif method == 'confirm':
        assert question['input_kind'] == 'confirm'
    else:
        assert question['input_kind'] == 'text'
    assert build_pi_ui_response(
        wire, action='submit', answers={'req-1': answer},
    ) == {'type': 'extension_ui_response', 'id': 'req-1', **expected}
    assert build_pi_ui_response(wire, action='cancel') == {
        'type': 'extension_ui_response', 'id': 'req-1', 'cancelled': True,
    }


def _agy_followup_fixture():
    detail = {
        'questions': [{
            'id': 'q1',
            'header': '数据库',
            'question': '选择要使用的数据库',
            'options': [
                {'label': 'PostgreSQL (Recommended)', 'description': '关系型数据库'},
                {'label': 'SQLite', 'description': '嵌入式数据库'},
            ],
        }, {
            'id': 'q2',
            'header': '缓存',
            'question': '是否启用缓存',
            'options': None,
            'multiSelect': False,
        }],
    }
    return {
        'id': 2737,
        'running': False,
        'engine': 'agy',
    }, {
        'id': 2737,
        'role': 'assistant',
        'status': 'done',
        'engine': 'agy',
        'content': '需要你先确认两项配置。',
        'tool_events': [{
            'title': 'Tool: ask_question',
            'status': 'done',
            'detail': json.dumps(detail, ensure_ascii=False),
            'output': '交互式提问不可用，等待用户回答',
        }, {
            'title': 'Tool: update_plan',
            'status': 'done',
            'detail': '{}',
            'output': '计划已更新',
        }],
    }


def test_extract_followup_agy_real_shape_and_trailing_plan():
    thread, message = _agy_followup_fixture()
    payload = extract_followup_question(thread, message)
    assert payload is not None
    assert payload['id'] == 'followup_2737_2737'
    assert payload['mode'] == 'followup'
    assert payload['engine'] == 'agy'
    assert payload['source_method'] == 'tool_fallback'
    assert payload['turn_id'] == 2737 and payload['message_id'] == 2737
    assert payload['questions'][0]['options'][0]['label'] == 'PostgreSQL'
    assert payload['questions'][0]['options'][0]['recommended'] is True
    assert payload['questions'][1]['input_kind'] == 'text'


def test_extract_followup_real_agy_multi_select_and_turn_semantics():
    detail = json.dumps({'questions': [{
        'id': 'q1', 'header': '目标', 'question': '选择多个目标',
        'is_multi_select': True,
        'options': [{'label': 'Linux'}, {'label': 'macOS'}],
    }, {
        'id': 'q2', 'header': '确认', 'question': '是否继续',
        'options': [{'label': '继续'}], 'allow_other': False,
    }]}, ensure_ascii=False)
    thread = {'id': 2737, 'last_status': 'done', 'preferred_engine': 'agy'}
    message = {
        'id': 9001, 'role': 'assistant', 'status': 'done',
        'tool_events': [{'title': 'Tool: ask_question', 'detail': detail, 'output': ''}],
    }
    payload = extract_followup_question(thread, message)
    assert payload is not None
    assert payload['id'] == 'followup_2737_9001'
    assert payload['turn_id'] == 9001 and payload['message_id'] == 9001
    assert payload['engine'] == 'agy'
    assert payload['questions'][0]['multi_select'] is True
    assert payload['questions'][0]['allow_other'] is True
    assert payload['questions'][1]['allow_other'] is False
    assert extract_followup_question(dict(thread, last_status='running'), message) is None


def test_extract_followup_claude_ask_user_question():
    detail = json.dumps({'questions': [{
        'question': '是否继续？', 'header': '确认',
        'options': [{'label': '继续', 'description': '执行下一步'}],
        'multiSelect': False,
    }]})
    thread = {'id': 'thread-1', 'status': 'idle', 'engine': 'claude'}
    message = {
        'id': 88, 'role': 'assistant', 'status': 'done',
        'tool_events': [{'title': 'Tool: AskUserQuestion', 'detail': detail, 'output': ''}],
    }
    payload = extract_followup_question(thread, message)
    assert payload is not None
    assert payload['engine'] == 'claude'
    assert payload['questions'][0]['question'] == '是否继续？'


@pytest.mark.parametrize('tool_name', [
    'ask_question', 'Tool: ask_question', 'AskUserQuestion', 'Tool: AskUserQuestion',
    'request_user_input', 'Tool: request_user_input', 'requestUserInput',
])
def test_extract_followup_accepts_all_question_tool_names(tool_name):
    thread, message = _agy_followup_fixture()
    message['tool_events'][0]['title'] = tool_name
    assert extract_followup_question(thread, message) is not None


def test_extract_followup_ignores_answered_dismissed_running_and_other_tool():
    thread, message = _agy_followup_fixture()
    assert extract_followup_question(thread, message, {'2737': True}) is None
    assert extract_followup_question(thread, message, {2737: True}) is None
    running = dict(thread, running=True)
    assert extract_followup_question(running, message) is None
    message['tool_events'][0]['output'] = '用户已回答：PostgreSQL，并继续执行迁移'
    assert extract_followup_question(thread, message) is None
    message['tool_events'][0]['output'] = json.dumps({'answers': {'q1': {'answers': ['PostgreSQL']}}})
    assert extract_followup_question(thread, message) is None
    message['tool_events'][0]['output'] = ''
    message['tool_events'][0]['title'] = 'Tool: run_command'
    assert extract_followup_question(thread, message) is None


def test_validate_question_submission_cleans_and_rejects_empty_submit():
    payload, _ = normalize_agy_elicitation(_agy_schema())
    answers, note = validate_question_submission(
        payload,
        'submit',
        {'q1': {'selected': ['stable', '', 'stable', None], 'other_text': '  补充  '}},
        '  整体说明  ',
    )
    assert answers == {'q1': {'selected': ['stable'], 'other_text': '补充'}}
    assert note == '整体说明'
    with pytest.raises(ValueError, match='请先选择选项或填写自定义回复后再提交'):
        validate_question_submission(payload, 'submit', {'q1': {'selected': ['', None], 'other_text': '  '}})
    with pytest.raises(ValueError):
        validate_question_submission(payload, 'unknown', {})
    note_only, note = validate_question_submission(payload, 'submit', {}, '  仅补充说明  ')
    assert note_only == {} and note == '仅补充说明'
    skipped, note = validate_question_submission(payload, 'skip', {}, '  ')
    assert skipped == {} and note == ''


def test_format_followup_answer_text_and_summary():
    thread, _ = _agy_followup_fixture()
    payload = extract_followup_question(thread, _agy_followup_fixture()[1])
    answers = {
        'q1': {'selected': ['PostgreSQL (Recommended)'], 'other_text': '使用托管服务'},
        'q2': {'selected': [], 'other_text': '暂时不启用'},
    }
    text = format_followup_answer_text(payload, answers, '请直接实施')
    assert 'PostgreSQL' in text and '(Recommended)' not in text
    assert '使用托管服务' in text and '暂时不启用' in text
    assert text.endswith('补充说明：请直接实施')
    assert summarize_question_answers(payload, 'submit', answers) == '已提交 2 题回答'
    assert summarize_question_answers(payload, 'skip', {}) == '已跳过提问'
    assert summarize_question_answers(payload, 'cancel', {}) == '已取消提问'


def test_turn_control_open_answer_and_deep_copy():
    async def scenario():
        events = []
        control = TurnControl('turn', 'app-server', lambda _: None, on_question=lambda *args: events.append(args))
        payload = {'id': 'q1', 'questions': [{'id': 'one'}]}
        future = control.open_question(payload)
        payload['questions'][0]['id'] = 'changed'
        assert control.awaiting_input is True
        assert control.pending_question['questions'][0]['id'] == 'one'
        snapshot = control.pending_question
        snapshot['id'] = 'changed'
        assert control.pending_question['id'] == 'q1'
        assert events[0][0]['id'] == 'q1' and events[0][1] == 'opened'

        result = control.answer_question('q1', 'submit', {'one': {'selected': ['A']}}, '备注')
        assert await asyncio.wait_for(future, 1) == result
        assert result == {'action': 'submit', 'answers': {'one': {'selected': ['A']}}, 'note': '备注'}
        assert control.pending_question is None and control.awaiting_input is False
        assert events[-1] == (None, 'submit')
        with pytest.raises(KeyError, match='当前没有等待回答的提问'):
            control.answer_question('q1', 'submit')

    asyncio.run(scenario())


def test_turn_control_rejects_stale_id_and_replaces_old_question():
    async def scenario():
        events = []
        control = TurnControl(1, 'agy-acp', lambda _: None, on_question=lambda *args: events.append(args))
        first = control.open_question({'id': 'old'})
        with pytest.raises(ValueError, match='该提问已过期或已处理'):
            control.answer_question('new', 'submit', {'old': {'selected': ['A']}})
        assert control.awaiting_input and not first.done()
        second = control.open_question({'id': 'new'})
        assert (await asyncio.wait_for(first, 1))['action'] == 'cancel'
        assert control.pending_question['id'] == 'new'
        control.cancel_pending_question('替换结束')
        assert (await asyncio.wait_for(second, 1))['reason'] == '替换结束'
        assert [event[1] for event in events] == ['opened', 'cancel', 'opened', 'cancel']

    asyncio.run(scenario())


def test_turn_control_close_cancels_pending_and_never_deadlocks():
    async def scenario():
        events = []
        control = TurnControl(1, 'pi-rpc', lambda _: None, on_question=lambda *args: events.append(args))
        future = control.open_question({'id': 'q1'})
        control.close('用户停止本轮')
        result = await asyncio.wait_for(future, 1)
        assert result == {'action': 'cancel', 'answers': {}, 'note': '', 'reason': '用户停止本轮'}
        assert control.closed and not control.awaiting_input
        assert events[-1] == (None, 'cancel')
        assert control.cancel_pending_question() is False

        late = control.open_question({'id': 'late'})
        assert late.done()
        assert await late == {'action': 'cancel', 'answers': {}, 'note': ''}

    asyncio.run(scenario())


def test_turn_control_legacy_constructor_and_steer_still_work():
    async def scenario():
        snapshots = []
        control = TurnControl('legacy', 'app-server', snapshots.append)
        item = control.submit('key', '继续', [])
        assert control.supports_steer and item['status'] == 'waiting'
        assert snapshots == [[item]]
        control.close()
        assert item['status'] == 'failed'

    asyncio.run(scenario())
