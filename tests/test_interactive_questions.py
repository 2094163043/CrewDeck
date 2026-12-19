"""交互式提问归一化、历史兜底与轮次挂起机制的单元测试。"""
import asyncio
import json
import re
from copy import deepcopy

import pytest

from modules.cli_runners import StreamTurnAccumulator, strip_prepended_question_briefs
from modules.interactive_questions import (
    apply_question_resolution,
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


# ---------------------------------------------------------------------------
# 提问前说明打标（question_brief）、历史正文剥离与终态正文收口
# ---------------------------------------------------------------------------

def _brief_acc(engine='agy'):
    return StreamTurnAccumulator(engine)


def test_upsert_question_tool_marks_preceding_brief_idempotently():
    acc = _brief_acc()
    acc.content = '先说明分析结论，需要确认发布方式。'
    acc.upsert_tool('q1', 'Tool: ask_question', detail='{"questions": []}', status='running')
    # 未先归档的说明会在打标时立即 archive 为 commentary 条目
    entry = next(item for item in acc.trace_stream if item.get('kind') == 'commentary')
    assert entry['question_brief'] is True
    assert entry['text'] == '先说明分析结论，需要确认发布方式。'
    # 提问打开路径会先把未归档正文立即归档为 commentary，正文随即清空
    assert acc.content == ''
    # 双路径重复触发（工具结果回填 + 再次手动调用）必须幂等
    acc.upsert_tool('q1', 'Tool: ask_question', status='done', output='等待用户回答')
    assert acc.mark_question_brief() is entry
    assert len(acc._question_brief_entries) == 1
    assert acc.compose_final_content('已按稳定版发布') == '已按稳定版发布'
    assert strip_prepended_question_briefs(
        '先说明分析结论，需要确认发布方式。\n\n已按稳定版发布', acc.trace_stream
    ) == '已按稳定版发布'


def test_question_tool_with_parallel_plan_tool_still_marks():
    acc = _brief_acc()
    acc.content = '执行前的计划说明。'
    # 模型同时并行调用 update_steps 与 ask_question：规划工具不产生轨迹工具节点
    acc.upsert_tool('p1', 'Tool: update_steps',
                    detail=json.dumps({'steps': [{'title': '步骤一'}]}), status='running')
    acc.upsert_tool('q1', 'Tool: ask_question', status='running')
    briefs = [item for item in acc.trace_stream if item.get('question_brief')]
    assert len(briefs) == 1 and briefs[0]['text'] == '执行前的计划说明。'
    assert acc.compose_final_content('执行结果') == '执行结果'
    assert strip_prepended_question_briefs(
        '执行前的计划说明。\n\n执行结果', acc.trace_stream
    ) == '执行结果'


def test_plain_tool_between_commentary_and_question_never_marks():
    acc = _brief_acc()
    # 说明已先归档为 commentary，其后注册普通工具，再注册提问工具
    acc.record_commentary('普通阶段汇报。')
    acc.upsert_tool('t1', 'Tool: run_command', detail='{"command": "ls"}', status='running')
    acc.upsert_tool('q1', 'Tool: ask_question', status='running')
    # 中间隔了普通工具：该说明归属普通工具阶段，绝不打标
    assert all(not item.get('question_brief') for item in acc.trace_stream)
    assert acc.compose_final_content('最终正文') == '最终正文'


def test_mark_question_brief_archives_unarchived_brief_on_open():
    acc = _brief_acc()
    acc.content = '尚未归档的说明正文。'
    entry = acc.mark_question_brief()
    assert entry is not None and entry['question_brief'] is True
    assert entry['kind'] == 'commentary'
    assert acc.content == ''
    assert acc.compose_final_content('回答后的正文') == '回答后的正文'
    assert strip_prepended_question_briefs(
        '尚未归档的说明正文。\n\n回答后的正文', acc.trace_stream
    ) == '回答后的正文'


def test_mark_question_brief_blocked_by_steer():
    acc = _brief_acc()
    acc.record_commentary('被打断的说明。')
    acc.record_steer({'id': 'i1'})
    assert acc.mark_question_brief() is None
    assert all(not item.get('question_brief') for item in acc.trace_stream)


def test_mark_question_brief_without_commentary_returns_none():
    acc = _brief_acc()
    assert acc.mark_question_brief() is None
    assert acc.compose_final_content('仅正文') == '仅正文'


def test_compose_final_content_strips_multiple_briefs_in_time_order():
    acc = _brief_acc()
    acc.content = '第一次说明。'
    acc.upsert_tool('q1', 'Tool: ask_question', status='running')
    acc.content = '第二次说明。'
    acc.upsert_tool('q2', 'Tool: AskUserQuestion', status='running')
    history = '第一次说明。\n\n第二次说明。\n\n最终结果。'
    assert acc.compose_final_content(history) == '最终结果。'
    assert acc.compose_final_content('最终结果。') == '最终结果。'
    briefs = [item['text'] for item in acc.trace_stream if item.get('question_brief')]
    assert briefs == ['第一次说明。', '第二次说明。']


def test_compose_final_content_only_briefs_or_empty_tail_returns_empty():
    acc = _brief_acc()
    acc.content = '仅有说明。'
    acc.upsert_tool('q1', 'Tool: request_user_input', status='running')
    assert acc.compose_final_content('') == ''
    assert acc.compose_final_content('   ') == ''
    assert acc.compose_final_content('仅有说明。') == ''
    assert strip_prepended_question_briefs('仅有说明。\n\n', acc.trace_stream) == ''


def test_compose_final_content_without_briefs_returns_tail_unchanged():
    acc = _brief_acc()
    acc.content = '普通阶段汇报。'
    acc.upsert_tool('t1', 'Tool: run_command', status='running')
    assert acc.compose_final_content('最终正文。') == '最终正文。'
    assert acc.compose_final_content('') == ''


def test_compose_final_content_strips_prepended_brief_prefix_in_tail():
    acc = _brief_acc()
    acc.content = '实施方案说明'
    acc.upsert_tool('q1', 'Tool: ask_question', status='running')
    # 终态正文头部若仍携带旧版前置拼接的说明前缀，按归一化空白剥离后只留结论
    assert acc.compose_final_content('实施方案说明：已全部完成') == '：已全部完成'
    assert acc.compose_final_content('实施方案说明\n\n已全部完成') == '已全部完成'


def test_compose_final_content_strips_partial_multiple_brief_prefixes():
    acc = _brief_acc()
    acc.content = '第一次说明。'
    acc.upsert_tool('q1', 'Tool: ask_question', status='running')
    acc.content = '第二次说明。'
    acc.upsert_tool('q2', 'Tool: ask_question', status='running')
    # 头部依次包含全部 brief 时全部剥离，仅保留最终结果
    assert acc.compose_final_content('第一次说明。\n\n第二次说明。\n\n最终结果。') == '最终结果。'
    # 仅包含第一条时只剥离已匹配前缀，未拼接的后续 brief 不再主动前置
    assert acc.compose_final_content('第一次说明。\n\n最终结果。') == '最终结果。'
    assert acc.compose_final_content('最终结果。') == '最终结果。'


def test_compose_final_content_prefix_match_requires_word_boundaries():
    acc = _brief_acc()
    acc.content = '第一次说明。'
    acc.upsert_tool('q1', 'Tool: ask_question', status='running')
    # brief 内部无空白时，正文对应位置插入空白不得视为前缀匹配，原样保留
    assert acc.compose_final_content('第一次 说明。后续') == '第一次 说明。后续'
    # 单条 brief 与正文首段相似但结尾不同：不视为前缀匹配，原样保留
    assert acc.compose_final_content('第一次说明二。后续') == '第一次说明二。后续'


def test_strip_prepended_question_briefs_handles_duplicates_and_plain_commentary():
    trace = [
        {'kind': 'commentary', 'id': 'c_1', 'text': '说明一', 'question_brief': True},
        {'kind': 'commentary', 'id': 'c_2', 'text': '普通汇报'},
        {'kind': 'commentary', 'id': 'c_3', 'text': '说明二', 'question_brief': True},
        {'kind': 'commentary', 'id': 'c_1', 'text': '说明一', 'question_brief': True},
    ]
    assert strip_prepended_question_briefs('说明一\n\n说明二\n\n最终结论', trace) == '最终结论'
    assert strip_prepended_question_briefs('说明一\n\n说明二', trace) == ''
    assert strip_prepended_question_briefs('最终结论', trace) == '最终结论'
    assert trace[0]['text'] == '说明一' and len(trace) == 4


def test_extract_followup_question_recovers_tool_and_trace_anchors():
    thread, message = _agy_followup_fixture()
    message['tool_events'][0]['id'] = 'call_q1'
    message['stage_metrics'] = {'trace_stream': [
        {'kind': 'thinking', 'id': 'th_1', 'text': '思考', 'ts_ms': 10},
        {'kind': 'commentary', 'id': 'c_2', 'text': '需要你先确认两项配置。',
         'question_brief': True, 'ts_ms': 20},
        {'kind': 'tool', 'tool_id': 'call_q1', 'ts_ms': 30},
    ]}
    payload = extract_followup_question(thread, message)
    assert payload is not None
    assert payload['tool_id'] == 'call_q1'
    assert payload['anchor_trace_id'] == 'c_2'
    assert payload['ts_ms'] == 30
    assert payload['trace_item_id'] is None


def test_apply_question_resolution_updates_tool_event_and_question_trace_once():
    pending = {'id': 'q1', 'tool_id': 'call_q1', 'trace_item_id': 'q_q1',
               'title': '确认范围', 'questions': [{'id': 'scope'}]}
    events = [{'id': 'call_q1', 'title': 'Tool: ask_question', 'status': 'done',
               'output': '等待用户回答'}]
    trace = [{'kind': 'question', 'id': 'q_q1', 'question_id': 'q1', 'status': 'pending'}]
    resolution = apply_question_resolution(
        pending, 'submit', {'scope': {'selected': ['all'], 'other_text': ''}}, '备注',
        tool_events=events, trace_stream=trace,
    )
    assert resolution['question_id'] == 'q1'
    assert resolution['action'] == 'submit'
    assert resolution['answers'] == {'scope': {'selected': ['all'], 'other_text': ''}}
    assert resolution['note'] == '备注'
    assert resolution['title'] == '确认范围'
    assert isinstance(resolution['answered_at'], float)
    assert events[0]['question_resolution'] == resolution
    assert trace[0]['status'] == 'answered'
    assert trace[0]['question_resolution'] == resolution
    again = apply_question_resolution(
        pending, 'skip', {}, '', tool_events=events, trace_stream=trace,
    )
    assert again is resolution
    assert events[0]['question_resolution'] == resolution
    assert trace[0]['status'] == 'answered'


def test_early_elicitation_then_tool_call_keeps_multi_round_questions_separate():
    """复现同一条流式消息中两轮 elicitation 均早于 tool_call 到达的场景。"""
    acc = _brief_acc()
    acc.record_commentary('第一问说明。', item_id='brief1')
    first_pending = acc.enrich_pending_question({
        'id': 'question-1', 'title': '第一问', 'message': '请选择第一项',
        'questions': [{'id': 'scope', 'question': '第一项'}],
    })
    assert first_pending['tool_id'] is None
    first_entry = next(item for item in acc.trace_stream
                       if item.get('kind') == 'question' and item.get('question_id') == 'question-1')
    first_tool = acc.upsert_tool('call_q1', 'Tool: ask_question', status='running')
    assert first_tool['question_id'] == 'question-1'
    assert first_entry['tool_id'] == 'call_q1'
    first_resolution = apply_question_resolution(
        first_pending, 'submit', {'scope': {'selected': ['first']}}, '',
        tool_events=acc.tool_events, trace_stream=acc.trace_stream,
    )
    first_anchor = first_tool['anchor_trace_id']
    first_entry_anchor = first_entry['anchor_trace_id']
    first_brief_id = next(item['id'] for item in acc.trace_stream
                          if item.get('kind') == 'commentary' and item.get('item_id') == 'brief1')
    assert first_anchor == first_entry_anchor == first_brief_id

    acc.upsert_tool('plain_1', 'Tool: run_command', status='done', output='ok')
    acc.record_commentary('第二问说明。', item_id='brief2')
    # 旧工具结果在更新说明之后才回填，不得把旧锚点改到新说明上。
    acc.upsert_tool('call_q1', 'Tool: ask_question', status='done', output='已回答')
    assert first_tool['anchor_trace_id'] == first_anchor

    second_pending = acc.enrich_pending_question({
        'id': 'question-2', 'title': '第二问', 'message': '请选择第二项',
        'questions': [{'id': 'scope', 'question': '第二项'}],
    })
    assert second_pending['tool_id'] is None
    second_entry = next(item for item in acc.trace_stream
                        if item.get('kind') == 'question' and item.get('question_id') == 'question-2')
    assert acc.trace_stream[-1] is second_entry
    second_brief_id = next(item['id'] for item in acc.trace_stream
                           if item.get('kind') == 'commentary' and item.get('item_id') == 'brief2')
    assert second_entry['anchor_trace_id'] == second_brief_id
    assert second_pending['trace_item_id'] == second_entry['id']

    second_tool = acc.upsert_tool('call_q2', 'Tool: ask_question', status='running')
    assert second_tool['question_id'] == 'question-2'
    assert second_entry['tool_id'] == 'call_q2'
    assert first_entry['tool_id'] == 'call_q1'
    assert first_entry['anchor_trace_id'] == first_entry_anchor
    assert first_tool['question_resolution'] == first_resolution

    second_resolution = apply_question_resolution(
        second_pending, 'submit', {'scope': {'selected': ['second']}}, '',
        tool_events=acc.tool_events, trace_stream=acc.trace_stream,
    )
    assert second_tool['question_resolution'] == second_resolution
    assert second_resolution['question_id'] == 'question-2'
    assert second_entry['question_resolution'] == second_resolution
    assert first_tool['status'] == 'done'
    assert first_tool['question_resolution'] == first_resolution
    assert first_entry['question_resolution'] == first_resolution
    assert first_tool['anchor_trace_id'] == first_anchor


def test_native_elicitation_after_resolved_tool_gets_new_trace_position():
    """正常 tool_call -> elicitation 完成后的纯原生提问不得污染第一问工具。"""
    acc = _brief_acc()
    acc.content = '第一问说明。'
    first_tool = acc.upsert_tool('call_q1', 'Tool: ask_question', status='running')
    first_pending = acc.enrich_pending_question({
        'id': 'question-1', 'title': '第一问', 'message': '请选择第一项',
        'questions': [{'id': 'scope', 'question': '第一项'}],
    })
    assert first_pending['tool_id'] == 'call_q1'
    first_resolution = apply_question_resolution(
        first_pending, 'submit', {'scope': {'selected': ['first']}}, '',
        tool_events=acc.tool_events, trace_stream=acc.trace_stream,
    )
    acc.upsert_tool('call_q1', 'Tool: ask_question', status='done', output='已回答')
    first_anchor = first_tool['anchor_trace_id']
    old_tool_snapshot = deepcopy(first_tool)

    acc.record_commentary('第二轮原生提问说明。', item_id='brief2')
    second_pending = acc.enrich_pending_question({
        'id': 'question-2', 'title': '第二问', 'message': '请选择第二项',
        'questions': [{'id': 'scope', 'question': '第二项'}],
    })
    assert second_pending['tool_id'] is None
    second_brief_id = next(item['id'] for item in acc.trace_stream
                           if item.get('kind') == 'commentary' and item.get('item_id') == 'brief2')
    assert second_pending['anchor_trace_id'] == second_brief_id
    second_entry = next(item for item in acc.trace_stream
                        if item.get('kind') == 'question' and item.get('question_id') == 'question-2')
    assert acc.trace_stream[-1] is second_entry

    second_resolution = apply_question_resolution(
        second_pending, 'submit', {'scope': {'selected': ['second']}}, '',
        tool_events=acc.tool_events, trace_stream=acc.trace_stream,
    )
    assert second_entry['question_resolution'] == second_resolution
    assert second_entry['status'] == 'answered'
    assert first_tool == old_tool_snapshot
    assert first_tool['question_resolution'] == first_resolution
    assert first_tool['anchor_trace_id'] == first_anchor


def test_new_question_tool_does_not_link_unpaired_question_across_plain_tool():
    acc = _brief_acc()
    pending = acc.enrich_pending_question({'id': 'old-question', 'title': '旧问题'})
    old_entry = next(item for item in acc.trace_stream if item.get('kind') == 'question')
    assert pending['tool_id'] is None

    acc.upsert_tool('plain_1', 'Tool: run_command', status='done', output='ok')
    new_tool = acc.upsert_tool('call_new', 'Tool: ask_question', status='running')

    assert 'question_id' not in new_tool
    assert 'tool_id' not in old_entry


def test_apply_question_resolution_rejects_foreign_tool_and_finished_fallback():
    old_resolution = {'question_id': 'question-1', 'action': 'submit', 'answers': {'scope': 'first'}}
    events = [{
        'id': 'call_q1', 'title': 'Tool: ask_question', 'status': 'done',
        'question_id': 'question-1', 'question_resolution': old_resolution,
    }]
    trace = [{'kind': 'question', 'id': 'q_question-2', 'question_id': 'question-2',
              'tool_id': 'call_q2', 'status': 'pending'}]
    pending = {'id': 'question-2', 'tool_id': 'call_q1', 'trace_item_id': 'q_question-2',
               'title': '第二问', 'questions': []}

    resolution = apply_question_resolution(
        pending, 'submit', {}, '', tool_events=events, trace_stream=trace,
    )

    assert resolution['question_id'] == 'question-2'
    assert events[0]['question_resolution'] == old_resolution
    assert trace[0]['question_resolution'] == resolution
    assert trace[0]['status'] == 'answered'


def test_build_telemetry_preserves_question_brief_across_sliding_window():
    acc = _brief_acc()
    brief_text = '关键说明' * 5000
    acc.content = brief_text
    acc.upsert_tool('q1', 'Tool: ask_question', status='running')
    # 制造超过 120 步的后续轨迹，把打标条目挤出滑窗
    for index in range(150):
        acc.record_commentary(f'普通汇报 {index}', item_id=f'c{index}')
    metrics = acc.build_telemetry(model='m', user_prompt='p', final_prompt='p', duration_ms=1)
    trace = metrics['trace_stream']
    briefs = [item for item in trace if item.get('question_brief')]
    assert len(briefs) == 1
    # 滑窗外的打标条目按原序前置保留，且完整原文不参与 16000 字截断
    assert trace[0]['question_brief'] is True
    assert briefs[0]['text'] == brief_text
    assert len(trace) == 121
    # 普通说明条目仍按 16000 字上限截断
    assert all(len(item['text']) <= 16000 for item in trace[1:])
