"""子代理 status='failed' 与 'error' 活动摘要兼容一致性单元测试。"""

import json

import pytest

from modules.subagent_activity import attach_subagent_lock_wait, summarize_subagent_activity


_TOOL_SCENARIOS = [
    pytest.param(
        dict(last_tool={'title': 'read_file', 'detail': {'path': 'a.py'}, 'status': 'running'}),
        ('stopped', '中断前正在读取 a.py'),
        id='tool-running',
    ),
    pytest.param(
        dict(last_tool={'title': 'read_file', 'detail': {'path': 'a.py'}, 'status': 'error'}),
        ('stopped', '最后一步失败：读取 a.py'),
        id='tool-error',
    ),
    pytest.param(
        dict(last_tool={'title': 'read_file', 'detail': {'path': 'a.py'}, 'status': 'done'}),
        ('stopped', '最后一步：读取 a.py'),
        id='tool-done',
    ),
    pytest.param(
        dict(last_tool={'title': 'write_file', 'detail': {'path': 'illegal.txt'}}),
        ('stopped', '最后一步：写入 illegal.txt'),
        id='tool-missing-status',
    ),
    pytest.param(
        dict(
            last_tool=json.dumps({'title': 'bash', 'detail': {'command': 'pytest -q'}, 'status': 'running'}),
            content_len=12,
        ),
        ('stopped', '中断前正在运行测试：pytest -q'),
        id='tool-json-beats-content',
    ),
]

_NO_TOOL_SCENARIOS = [
    pytest.param(dict(content_len=10), ('stopped', '最后阶段：整理输出中'), id='content-only'),
    pytest.param(dict(thinking_len=10), ('stopped', '最后阶段：思考分析中'), id='thinking-only'),
    pytest.param(
        dict(content_len=5, thinking_len=10),
        ('stopped', '最后阶段：整理输出中'),
        id='content-over-thinking',
    ),
    pytest.param(
        dict(last_tool='{bad json', content_len=3),
        ('stopped', '最后阶段：整理输出中'),
        id='malformed-tool-falls-back-to-content',
    ),
    pytest.param(dict(), ('', ''), id='empty'),
]

_ALL_SCENARIOS = _TOOL_SCENARIOS + _NO_TOOL_SCENARIOS


@pytest.mark.parametrize(('kwargs', 'expected'), _ALL_SCENARIOS)
def test_failed_status_summary_matches_expected_and_error(kwargs, expected):
    failed_result = summarize_subagent_activity(status='failed', **kwargs)
    error_result = summarize_subagent_activity(status='error', **kwargs)

    assert failed_result == expected
    assert failed_result == error_result


@pytest.mark.parametrize('status', ['FAILED', 'Failed', ' failed ', 'ERROR'])
@pytest.mark.parametrize(('kwargs', 'expected'), _ALL_SCENARIOS)
def test_failed_and_error_case_variants_are_normalized(status, kwargs, expected):
    assert summarize_subagent_activity(status=status, **kwargs) == expected
    assert summarize_subagent_activity(status=status, **kwargs) == summarize_subagent_activity(
        status='error', **kwargs
    )


def test_attach_subagent_lock_wait_ignores_failed_like_error():
    failed_run = {'status': 'failed', 'routing_reason': '排队等锁：等待 sa_holder 释放'}
    error_run = {'status': 'error', 'routing_reason': '排队等锁：等待 sa_holder 释放'}

    assert attach_subagent_lock_wait(failed_run) is failed_run
    assert attach_subagent_lock_wait(error_run) is error_run
