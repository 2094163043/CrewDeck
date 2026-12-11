from contextlib import closing

import pytest

from modules.db import HubDatabase


@pytest.mark.parametrize('error_text', [
    pytest.param('子任务超时', id='timeout'),
    pytest.param('等待工作区写锁超时（已等 180s，持锁任务：sa_holder，重叠路径：src/a）', id='lock-timeout'),
    pytest.param('子任务超时：' + '等待响应。' * 65 + '结束', id='long-error'),
])
def test_subagent_failure_reason_in_summaries_and_detail(tmp_path, error_text):
    with closing(HubDatabase(tmp_path / 'hub.db')) as db:
        thread_id = db.create_thread()['id']
        message_id = db.add_message(thread_id, 'assistant')['id']
        parent_id = db.create_subagent_run(thread_id=thread_id, message_id=message_id)['id']
        child_id = db.create_subagent_run(thread_id=thread_id, message_id=message_id,
                                          parent_run_id=parent_id, depth=2)['id']
        # 成功任务保留默认的空错误文本，失败任务记录实际原因。
        db.update_subagent_run(parent_id, status='done')
        db.update_subagent_run(child_id, status='error', error_text=error_text)

        preview = error_text[:300]
        expected = {parent_id: '', child_id: preview}
        runs = db.list_subagent_runs_for_message(thread_id, message_id)
        message, = db.list_messages(thread_id)
        for summaries in (runs, message['subagent_runs']):
            assert {run['id']: run['error_text'] for run in summaries} == expected

        # 父任务详情内嵌的是子任务摘要，打开子任务本身可读到完整错误。
        child, = db.get_subagent_run(parent_id)['children']
        assert (child['id'], child['error_text']) == (child_id, preview)
        assert db.get_subagent_run(child_id)['error_text'] == error_text
