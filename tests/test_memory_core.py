# -*- coding: utf-8 -*-
"""跨会话长期记忆核心引擎 tests/test_memory_core.py。

使用轻量假 DB 桩对象测试，不依赖 db.py；覆盖作用域过滤、置顶优先、
关键词排序、字符预算裁剪、指纹稳定性、显式记忆提取、去重更新与
敏感凭据拦截。
"""

import re
import time

import pytest

from modules.memory_core import (
    DEFAULT_MAX_CHARS,
    DEFAULT_MAX_ITEMS,
    VALID_CATEGORIES,
    VALID_SCOPES,
    build_memory_context_block,
    capture_explicit_memories,
    contains_sensitive_secret,
    extract_explicit_memories,
    memory_fingerprint,
    normalize_memory_payload,
    score_memory_item,
    tokenize_query,
)


class FakeMemoryDB:
    """轻量假 DB 桩：实现 memory_core 约定的最小接口契约。"""

    def __init__(self, items=None):
        self._items = [dict(it) for it in (items or [])]
        self._next_id = 1
        self.touched = []

    def list_user_memories(self, enabled_only=True, limit=200):
        rows = [dict(it) for it in self._items]
        if enabled_only:
            rows = [r for r in rows if r.get('enabled', True)]
        return rows[:limit]

    def create_user_memory(self, *, scope='global', space_id='', workspace_dir='',
                           category='fact', title='', content='',
                           pinned=False, confidence=1.0):
        now = time.time()
        item = {
            'id': f'm{self._next_id}', 'scope': scope, 'space_id': space_id,
            'workspace_dir': workspace_dir, 'category': category,
            'title': title, 'content': content, 'pinned': pinned,
            'enabled': True, 'confidence': confidence,
            'updated_at': now, 'hit_count': 0, 'created_at': now,
        }
        self._next_id += 1
        self._items.append(item)
        return dict(item)

    def update_user_memory(self, memory_id, *, title=None, content=None):
        for it in self._items:
            if it['id'] == memory_id:
                if title is not None:
                    it['title'] = title
                if content is not None:
                    it['content'] = content
                it['updated_at'] = time.time()
                return dict(it)
        raise KeyError(memory_id)

    def touch_user_memories(self, ids):
        self.touched.extend(list(ids))

    def count(self):
        return len(self._items)


def _item(**kw):
    """快速构造记忆项，默认字段齐全。"""
    base = {
        'id': 'x1', 'scope': 'global', 'space_id': '', 'workspace_dir': '',
        'category': 'rule', 'title': '标题', 'content': '内容',
        'pinned': False, 'enabled': True, 'confidence': 1.0,
        'updated_at': time.time(), 'hit_count': 0,
    }
    base.update(kw)
    return base


# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------

def test_constants_defined():
    assert VALID_SCOPES == ('global', 'space', 'workspace')
    for cat in ('preference', 'fact', 'project', 'rule', 'ongoing'):
        assert cat in VALID_CATEGORIES
    assert DEFAULT_MAX_CHARS == 1800
    assert DEFAULT_MAX_ITEMS == 12


# ---------------------------------------------------------------------------
# 敏感凭据护栏
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('secret', [
    'key 是 sk-abcdefghij12345678',
    'token: ' + 'ghp_' + 'abcdefghijklmnopqrstuv',
    'AIzaSyA-1234567890abcdefghijklmnopqrstuv',
    'AKIAIOSFODNN7EXAMPLE',
    'Authorization: Bearer abcdefghijklmnopqrst',
    '-----BEGIN ' + 'RSA PRIVATE KEY-----',
    'password=hunter2secret',
    '密码：super_secret_123',
])
def test_contains_sensitive_secret_positive(secret):
    assert contains_sensitive_secret(secret) is True


@pytest.mark.parametrize('clean', [
    '以后都先跑单测再改配置',
    '我喜欢深色主题',
    '项目 A 截止周五上线',
    'password policy 需要定期轮换',  # 提到 password 但没有赋值形态
])
def test_contains_sensitive_secret_negative(clean):
    assert contains_sensitive_secret(clean) is False


# ---------------------------------------------------------------------------
# 分词与评分
# ---------------------------------------------------------------------------

def test_tokenize_query_mixed_language():
    tokens = tokenize_query('先跑单测再 fix bug')
    assert '单测' in tokens and '先跑' in tokens
    assert 'fix' in tokens and 'bug' in tokens
    assert len(tokens) == len(set(tokens))  # 去重


def test_tokenize_query_empty():
    assert tokenize_query('') == []


def test_score_pinned_beats_keyword():
    fresh = time.time()
    pinned = _item(id='p', pinned=True, content='随手记录')
    keyword = _item(id='k', scope='space', space_id='s1', content='先跑单测再改配置')
    tokens = tokenize_query('单测 配置')
    assert score_memory_item(pinned, tokens) > score_memory_item(keyword, tokens, space_id='s1')


def test_score_scope_match_order():
    fresh = time.time()
    space_item = _item(id='a', scope='space', space_id='s1', updated_at=fresh)
    ws_item = _item(id='b', scope='workspace', workspace_dir='/w', updated_at=fresh)
    global_item = _item(id='c', scope='global', updated_at=fresh)
    same_query: list[str] = []
    s_space = score_memory_item(space_item, same_query, space_id='s1', workspace_dir='/w')
    s_ws = score_memory_item(ws_item, same_query, space_id='s1', workspace_dir='/w')
    s_global = score_memory_item(global_item, same_query)
    assert s_space > s_ws > s_global


def test_score_keyword_hit_improves_rank():
    fresh = time.time()
    hit = _item(id='hit', content='深色主题偏好', updated_at=fresh)
    miss = _item(id='miss', content='项目排期表', updated_at=fresh)
    tokens = tokenize_query('深色 主题')
    assert score_memory_item(hit, tokens) > score_memory_item(miss, tokens)


def test_score_recency_and_confidence():
    fresh = _item(id='new', content='内容A', updated_at=time.time(), confidence=1.0)
    stale = _item(id='old', content='内容A', updated_at=time.time() - 365 * 86400, confidence=1.0)
    low_conf = _item(id='low', content='内容A', updated_at=time.time(), confidence=0.0)
    assert score_memory_item(fresh, []) > score_memory_item(stale, [])
    assert score_memory_item(fresh, []) > score_memory_item(low_conf, [])


# ---------------------------------------------------------------------------
# 上下文块构建
# ---------------------------------------------------------------------------

def test_build_empty_db_returns_empty():
    assert build_memory_context_block(FakeMemoryDB(), '任何问题') == ('', '')


def test_build_none_db_returns_empty():
    assert build_memory_context_block(None, 'x') == ('', '')


def test_build_only_disabled_returns_empty():
    db = FakeMemoryDB([_item(id='d1', enabled=False, content='禁用记忆')])
    assert build_memory_context_block(db, 'x') == ('', '')


def test_build_scope_filtering():
    db = FakeMemoryDB([
        _item(id='g', scope='global', category='rule', title='全局规则', content='始终用中文注释'),
        _item(id='a', scope='space', space_id='spaceA', category='preference', title='空间A偏好', content='回复要简短'),
        _item(id='b', scope='space', space_id='spaceB', category='rule', title='空间B规则', content='禁止越权'),
        _item(id='w', scope='workspace', workspace_dir='/w1', category='project', title='W1项目', content='蓝绿发布'),
    ])
    block, fp = build_memory_context_block(db, '', space_id='spaceA', workspace_dir='/w1')
    assert '全局规则' in block
    assert '空间A偏好' in block
    assert 'W1项目' in block
    assert '空间B规则' not in block
    assert fp and len(fp) == 16


def test_build_no_applicable_scope_returns_empty():
    db = FakeMemoryDB([_item(id='s', scope='space', space_id='other', content='别处规则')])
    assert build_memory_context_block(db, 'x', space_id='mine') == ('', '')


def test_build_pinned_first():
    db = FakeMemoryDB([
        _item(id='k', category='fact', title='关键词命中', content='深色主题是首选'),
        _item(id='p', pinned=True, category='rule', title='置顶规则', content='随手记录无关内容'),
    ])
    block, _ = build_memory_context_block(db, '深色 主题')
    assert block.index('置顶规则') < block.index('关键词命中')


def test_build_keyword_ranking():
    db = FakeMemoryDB([
        _item(id='miss', category='fact', title='不相关', content='今晚吃什么'),
        _item(id='hit', category='preference', title='相关偏好', content='回复要简短直接'),
    ])
    block, _ = build_memory_context_block(db, '回复 简短')
    assert block.index('相关偏好') < block.index('不相关')


def test_build_char_budget_truncates():
    long_content = '这是一条很长很长的记忆内容，' * 40
    db = FakeMemoryDB([_item(id=f'i{n}', title=f'记忆{n}', content=long_content) for n in range(10)])
    block, fp = build_memory_context_block(db, '', max_chars=200, max_items=12)
    assert len(block) <= 200
    assert block.count('\n- ') <= 1  # 200 字符放不下第二条完整记忆
    assert fp


def test_build_item_budget_limits_lines():
    db = FakeMemoryDB([_item(id=f'i{n}', title=f'记忆{n}', content=f'内容{n}') for n in range(8)])
    block, _ = build_memory_context_block(db, '', max_items=3)
    assert block.count('\n- ') == 3


def test_build_fingerprint_stability():
    db = FakeMemoryDB([_item(id='g', title='规则', content='始终用中文注释')])
    block1, fp1 = build_memory_context_block(db, '注释')
    db2 = FakeMemoryDB([_item(id='g', title='规则', content='始终用中文注释')])
    block2, fp2 = build_memory_context_block(db2, '注释')
    assert fp1 == fp2 and block1 == block2
    # 内容变化 → 指纹变化
    db3 = FakeMemoryDB([_item(id='g', title='规则', content='始终用英文注释')])
    _, fp3 = build_memory_context_block(db3, '注释')
    assert fp3 != fp1


def test_build_fingerprint_changes_with_selection():
    db = FakeMemoryDB([
        _item(id='a', title='规则A', content='第一条'),
        _item(id='b', title='规则B', content='第二条'),
    ])
    _, fp_all = build_memory_context_block(db, '', max_items=2)
    _, fp_one = build_memory_context_block(db, '', max_items=1)
    assert fp_all != fp_one


def test_build_filters_sensitive_memory():
    db = FakeMemoryDB([_item(id='bad', title='密钥', content='我的 key 是 sk-abcdefghij12345678 请保密')])
    block, fp = build_memory_context_block(db, 'key')
    assert 'sk-abc' not in block
    assert fp == ''


def test_build_touch_updates_hits():
    db = FakeMemoryDB([_item(id='a', title='A', content='内容A'), _item(id='b', title='B', content='内容B')])
    build_memory_context_block(db, '', max_items=1, touch=True)
    assert db.touched == ['a']
    db2 = FakeMemoryDB([_item(id='a', title='A', content='内容A')])
    build_memory_context_block(db2, '', touch=False)
    assert db2.touched == []


# ---------------------------------------------------------------------------
# 显式记忆提炼
# ---------------------------------------------------------------------------

def test_extract_chinese_triggers():
    text = '记住：以后都先跑单测再改配置\n请记住回复要简短\n以后都用中文注释\n我的偏好是深色主题'
    memories = extract_explicit_memories(text)
    contents = [m['content'] for m in memories]
    assert len(memories) == 4
    assert '以后都先跑单测再改配置' in contents
    assert '回复要简短' in contents
    assert '用中文注释' in contents or '都用中文注释' in contents
    assert '深色主题' in contents
    for m in memories:
        assert m['category'] in VALID_CATEGORIES
        assert len(m['title']) <= 28


def test_extract_english_triggers():
    text = 'Remember that tests must pass before deploy\nAlways use type hints\nMy preference is concise replies'
    memories = extract_explicit_memories(text)
    contents = [m['content'].lower() for m in memories]
    assert len(memories) == 3
    assert 'tests must pass before deploy' in contents
    assert 'use type hints' in contents
    assert 'concise replies' in contents


def test_extract_categories():
    text = '我的偏好是简短回复\n以后都先跑单测\n记住：项目X上线截止周五\n记住：我叫小明，在后端组'
    memories = extract_explicit_memories(text)
    by_content = {m['content']: m['category'] for m in memories}
    assert by_content['简短回复'] == 'preference'
    assert by_content['先跑单测'] == 'rule'
    assert by_content['项目X上线截止周五'] == 'project'


def test_extract_drops_secrets():
    text = '记住：API key 是 sk-abcdefghij12345678 不要外传\n记住：以后都先跑单测'
    memories = extract_explicit_memories(text)
    assert len(memories) == 1
    assert '先跑单测' in memories[0]['content']


def test_extract_noise_ignored():
    assert extract_explicit_memories('今天天气不错，我们去吃饭吧') == []
    assert extract_explicit_memories('') == []
    assert extract_explicit_memories('记住了') == []  # 触发词但无有效内容


# ---------------------------------------------------------------------------
# 落库与去重
# ---------------------------------------------------------------------------

def test_capture_creates_new_memories():
    db = FakeMemoryDB()
    results = capture_explicit_memories(db, '记住：以后都先跑单测再改配置')
    assert len(results) == 1
    assert results[0]['action'] == 'created'
    assert db.count() == 1
    stored = db.list_user_memories(enabled_only=True)[0]
    assert stored['category'] == 'rule'
    assert '先跑单测' in stored['content']


def test_capture_scope_attribution():
    db = FakeMemoryDB()
    capture_explicit_memories(db, '记住：项目X截止周五', space_id='sp1')
    capture_explicit_memories(db, '记住：本地端口 18881', workspace_dir='/w1')
    capture_explicit_memories(db, '记住：我的名字叫小明')
    items = db.list_user_memories(enabled_only=True)
    by_scope = {it['scope'] for it in items}
    assert by_scope == {'space', 'workspace', 'global'}
    space_item = next(it for it in items if it['scope'] == 'space')
    assert space_item['space_id'] == 'sp1'
    ws_item = next(it for it in items if it['scope'] == 'workspace')
    assert ws_item['workspace_dir'] == '/w1'


def test_capture_dedup_updates_instead_of_piling():
    db = FakeMemoryDB()
    capture_explicit_memories(db, '记住：以后都先跑单测再改配置')
    results = capture_explicit_memories(db, '记住：以后都先跑单测再改配置哦')
    assert len(results) == 1
    assert results[0]['action'] == 'updated'
    assert db.count() == 1


def test_capture_different_content_creates_new():
    db = FakeMemoryDB()
    capture_explicit_memories(db, '记住：以后都先跑单测再改配置')
    results = capture_explicit_memories(db, '记住：回复要简短直接')
    assert results[0]['action'] == 'created'
    assert db.count() == 2


def test_capture_empty_text_returns_empty():
    db = FakeMemoryDB()
    assert capture_explicit_memories(db, '今天天气不错') == []
    assert capture_explicit_memories(db, '') == []


# ---------------------------------------------------------------------------
# 载荷校验
# ---------------------------------------------------------------------------

def test_normalize_valid_payload():
    payload = normalize_memory_payload({'category': 'preference', 'title': '偏好', 'content': '回复要简短'})
    assert payload['scope'] == 'global'  # 缺省作用域
    assert payload['category'] == 'preference'
    assert payload['pinned'] is False
    assert 0.0 <= payload['confidence'] <= 1.0


def test_normalize_invalid_scope():
    with pytest.raises(ValueError):
        normalize_memory_payload({'scope': 'thread', 'content': '内容足够长'})


def test_normalize_invalid_category():
    with pytest.raises(ValueError):
        normalize_memory_payload({'category': 'secret', 'content': '内容足够长'})


def test_normalize_empty_content_rejected():
    with pytest.raises(ValueError):
        normalize_memory_payload({'content': '   '})


def test_normalize_secret_rejected():
    with pytest.raises(ValueError):
        normalize_memory_payload({'content': 'key 是 sk-abcdefghij12345678'})
    with pytest.raises(ValueError):
        normalize_memory_payload({'title': 'token=' + 'ghp_' + 'abcdefghijklmnopqrstuv', 'content': '正常内容'})


def test_normalize_truncates_overlong():
    payload = normalize_memory_payload({'content': '超长' * 3000, 'title': 'T' * 100})
    assert len(payload['content']) <= 4000
    assert len(payload['title']) <= 64
    assert payload['title'].endswith('…')


def test_normalize_confidence_clamped():
    payload = normalize_memory_payload({'content': '内容足够长', 'confidence': 5.0})
    assert payload['confidence'] == 1.0
    payload2 = normalize_memory_payload({'content': '内容足够长', 'confidence': 'bad'})
    assert payload2['confidence'] == 1.0


def test_normalize_empty_dict_rejected():
    with pytest.raises(ValueError):
        normalize_memory_payload({})


# ---------------------------------------------------------------------------
# 指纹函数直测
# ---------------------------------------------------------------------------

def test_memory_fingerprint_direct():
    items = [{'category': 'rule', 'title': '规则', 'content': '内容'}]
    fp1 = memory_fingerprint(items)
    fp2 = memory_fingerprint([dict(it) for it in items])
    assert fp1 == fp2
    assert len(fp1) == 16
    assert re.fullmatch(r'[0-9a-f]{16}', fp1)
    assert memory_fingerprint([]) == memory_fingerprint([])
    assert memory_fingerprint([]) != fp1
