"""稀缺顾问位（Advisor）守卫模块专项测试。

全部用例使用内存 FakeDB（仅实现 get_setting/set_setting 的轻量 JSON 存储约定），
不触碰真实数据库、外部进程或完整写工具链。
覆盖：非法关口、超 3KB 简报拦截、窗口内 3 次扣减与第 4 次拦截、
5 小时窗口滑出后恢复、余额 <30% 熔断、unknown 配额上限 2、
event_id 幂等防重、override 破格留痕、dry_run 不扣账、账本自动裁剪，
以及 consult_advisor 的预检/拒绝/集成闭环。
"""
import json
import time

import pytest

from modules.advisor_gate import (
    ADVISOR_ALLOWED_GATES,
    ADVISOR_LEDGER_SETTING_KEY,
    ADVISOR_MAX_BRIEF_BYTES,
    build_advisor_prompt,
    consult_advisor,
    evaluate_advisor_budget,
    reserve_advisor_gate,
    validate_advisor_brief,
)

# 固定基准时间戳，避免测试依赖真实时钟。
NOW = 1_700_000_000.0
WINDOW_SEC = 18000  # 5 小时


class FakeDB:
    """仅实现 get_setting/set_setting 的内存假库，模拟 modules.db 的轻量 JSON 存储约定。

    set_setting 走一次真实 JSON 序列化/反序列化，行为与 sqlite settings 表一致
    （元组变列表、非 JSON 类型会被还原为等价 JSON 结构）。
    """

    def __init__(self):
        self._settings = {}
        self.set_calls = 0

    def get_setting(self, key, default=None):
        return self._settings.get(key, default)

    def set_setting(self, key, value):
        self._settings[key] = json.loads(json.dumps(value, ensure_ascii=False))
        self.set_calls += 1


def _ledger(db):
    """读取账本原始事件列表，用于断言落盘内容。"""
    raw = db.get_setting(ADVISOR_LEDGER_SETTING_KEY, None)
    return raw['events'] if isinstance(raw, dict) else []


def test_invalid_gate_rejected_everywhere():
    """非白名单关口在 reserve/consult/build 三层全部硬拦截。"""
    db = FakeDB()
    r = reserve_advisor_gate(db, event_id='e1', gate='free_style', advisor_remaining_pct=100.0, now_ts=NOW)
    assert r['allowed'] is False
    assert r['code'] == 'invalid_gate'
    assert _ledger(db) == []
    c = consult_advisor(db, event_id='e1', gate='free_style', brief_text='合法简报', dry_run=True)
    assert c['ok'] is False and c['code'] == 'invalid_gate'
    with pytest.raises(ValueError):
        build_advisor_prompt('free_style', '简报')
    # 三个白名单关口本身必须全部放行（各占一个名额）。
    for index, gate in enumerate(ADVISOR_ALLOWED_GATES):
        ok = reserve_advisor_gate(db, event_id=f'ok-{gate}', gate=gate, advisor_remaining_pct=100.0, now_ts=NOW)
        assert ok['allowed'] is True and ok['code'] == 'reserved'


def test_brief_validation_3kb_boundary():
    """简报校验：空简报拒绝、恰好 3072 字节放行、3073 字节拒绝、中文按字节计。"""
    assert validate_advisor_brief('')['ok'] is False
    assert validate_advisor_brief('   \n ')['ok'] is False
    ok = validate_advisor_brief('a' * ADVISOR_MAX_BRIEF_BYTES)
    assert ok['ok'] is True and ok['bytes'] == 3072 and ok['max_bytes'] == 3072
    bad = validate_advisor_brief('a' * (ADVISOR_MAX_BRIEF_BYTES + 1))
    assert bad['ok'] is False and bad['bytes'] == 3073
    # 中文每字 3 字节：1000 字 = 3000 字节放行，1100 字 = 3300 字节拒绝。
    assert validate_advisor_brief('问' * 1000)['ok'] is True
    over = validate_advisor_brief('问' * 1100)
    assert over['ok'] is False and over['bytes'] == 3300
    # 自定义上限参数生效。
    assert validate_advisor_brief('a' * 10, max_bytes=5)['ok'] is False
    assert validate_advisor_brief('a' * 5, max_bytes=5)['ok'] is True


def test_three_reservations_then_fourth_blocked():
    """窗口内正常扣减 3 次后，第 4 次以 budget_exhausted 拦截。"""
    db = FakeDB()
    for index in range(3):
        r = reserve_advisor_gate(
            db, event_id=f'e{index}', gate='major_plan_fork',
            advisor_remaining_pct=100.0, now_ts=NOW + index,
        )
        assert r['allowed'] is True and r['code'] == 'reserved'
        assert r['budget']['used'] == index + 1
        assert r['budget']['remaining'] == 2 - index
    blocked = reserve_advisor_gate(
        db, event_id='e4', gate='major_plan_fork',
        advisor_remaining_pct=100.0, now_ts=NOW + 3,
    )
    assert blocked['allowed'] is False and blocked['code'] == 'budget_exhausted'
    assert blocked['budget']['remaining'] == 0
    # 账本恰好只有 3 条事件，被拦截的请求不落账。
    assert len(_ledger(db)) == 3
    # evaluate 的独立口径与账本一致。
    budget = evaluate_advisor_budget(db, advisor_remaining_pct=100.0, now_ts=NOW + 3)
    assert budget['mode'] == 'normal' and budget['used'] == 3 and budget['remaining'] == 0


def test_window_slide_out_recovers_quota():
    """5 小时窗口滑出后名额恢复：窗口内拦截，越过窗口后重新放行。"""
    db = FakeDB()
    for index in range(3):
        r = reserve_advisor_gate(
            db, event_id=f'w{index}', gate='visual_or_tone',
            advisor_remaining_pct=100.0, window_sec=WINDOW_SEC, now_ts=NOW,
        )
        assert r['allowed'] is True
    # 窗口边界内（now+17999，事件仍在窗口内）第 4 次被拦。
    inside = reserve_advisor_gate(
        db, event_id='w-inside', gate='visual_or_tone',
        advisor_remaining_pct=100.0, window_sec=WINDOW_SEC, now_ts=NOW + WINDOW_SEC - 1,
    )
    assert inside['allowed'] is False and inside['code'] == 'budget_exhausted'
    # 滑出窗口（now+18001，事件全部失效）后恢复放行。
    recovered = reserve_advisor_gate(
        db, event_id='w-recovered', gate='visual_or_tone',
        advisor_remaining_pct=100.0, window_sec=WINDOW_SEC, now_ts=NOW + WINDOW_SEC + 1,
    )
    assert recovered['allowed'] is True
    assert recovered['budget']['used'] == 1 and recovered['budget']['remaining'] == 2


def test_circuit_breaker_below_threshold():
    """余额 <30% 自动熔断；恰好 30% 不触发熔断。"""
    db = FakeDB()
    budget = evaluate_advisor_budget(db, advisor_remaining_pct=25.0, now_ts=NOW)
    assert budget['mode'] == 'circuit_breaker' and budget['remaining'] == 0
    blocked = reserve_advisor_gate(
        db, event_id='cb1', gate='rework_arbitration', advisor_remaining_pct=25.0, now_ts=NOW,
    )
    assert blocked['allowed'] is False and blocked['code'] == 'advisor_circuit_breaker'
    assert _ledger(db) == []  # 熔断请求不落账
    # 恰好等于阈值（不小于）不熔断，正常放行。
    ok = reserve_advisor_gate(
        db, event_id='cb2', gate='rework_arbitration', advisor_remaining_pct=30.0, now_ts=NOW,
    )
    assert ok['allowed'] is True and ok['code'] == 'reserved'


def test_unknown_quota_capped_at_two():
    """余额未知时按更保守的 unknown 上限 2 次执行，第 3 次拦截。"""
    db = FakeDB()
    budget = evaluate_advisor_budget(db, advisor_remaining_pct=None, now_ts=NOW)
    assert budget['mode'] == 'unknown_quota' and budget['limit'] == 2 and budget['remaining'] == 2
    for index in range(2):
        r = reserve_advisor_gate(
            db, event_id=f'u{index}', gate='major_plan_fork', advisor_remaining_pct=None, now_ts=NOW,
        )
        assert r['allowed'] is True
    third = reserve_advisor_gate(
        db, event_id='u3', gate='major_plan_fork', advisor_remaining_pct=None, now_ts=NOW,
    )
    assert third['allowed'] is False and third['code'] == 'budget_exhausted'
    assert len(_ledger(db)) == 2


def test_duplicate_event_id_idempotent():
    """同一 event_id 重复预留被幂等防重拦截，账本只记一条、名额不重复扣减。"""
    db = FakeDB()
    first = reserve_advisor_gate(
        db, event_id='same-id', gate='visual_or_tone', advisor_remaining_pct=100.0, now_ts=NOW,
    )
    assert first['allowed'] is True and first['code'] == 'reserved'
    dup = reserve_advisor_gate(
        db, event_id='same-id', gate='visual_or_tone', advisor_remaining_pct=100.0, now_ts=NOW,
    )
    assert dup['allowed'] is False and dup['code'] == 'duplicate_event_id'
    assert dup['budget']['used'] == 1
    assert len(_ledger(db)) == 1
    # 空事件 id 直接拦截。
    bad = reserve_advisor_gate(db, event_id='  ', gate='visual_or_tone', advisor_remaining_pct=100.0, now_ts=NOW)
    assert bad['allowed'] is False and bad['code'] == 'invalid_event_id'


def test_override_breaks_budget_and_records():
    """override=True 越过预算拦截破格放行，且事件带 override 标记透明留痕。"""
    db = FakeDB()
    for index in range(3):
        reserve_advisor_gate(
            db, event_id=f'o{index}', gate='rework_arbitration',
            advisor_remaining_pct=100.0, now_ts=NOW,
        )
    forced = reserve_advisor_gate(
        db, event_id='o-forced', gate='rework_arbitration',
        advisor_remaining_pct=100.0, override=True, now_ts=NOW,
    )
    assert forced['allowed'] is True and forced['code'] == 'reserved_override'
    assert forced['budget']['used'] == 4  # 超限事件同样计入 used
    events = _ledger(db)
    marked = [item for item in events if item['event_id'] == 'o-forced']
    assert len(marked) == 1 and marked[0]['override'] is True
    # override 也应能越过熔断拦截并留痕。
    breaker = reserve_advisor_gate(
        db, event_id='o-breaker', gate='rework_arbitration',
        advisor_remaining_pct=10.0, override=True, now_ts=NOW,
    )
    assert breaker['allowed'] is True and breaker['code'] == 'reserved_override'
    assert _ledger(db)[-1]['override'] is True


def test_dry_run_does_not_charge_ledger():
    """dry_run 只返回预检与提示词，不扣减名额、不落账本。"""
    db = FakeDB()
    result = consult_advisor(
        db, event_id='dry-1', gate='major_plan_fork',
        brief_text='可视化风格二选一：A 冷色极简 / B 暖色拟物',
        advisor_remaining_pct=100.0, dry_run=True,
    )
    assert result['ok'] is True and result['code'] == 'dry_run'
    assert '禁止调用任何工具' in result['prompt']
    assert result['brief']['ok'] is True and result['brief']['bytes'] > 0
    assert result['budget']['used'] == 0
    assert db.get_setting(ADVISOR_LEDGER_SETTING_KEY, None) is None  # 完全未落盘
    assert db.set_calls == 0
    # 预算耗尽时 dry_run 仍只做预检，不拦截演练本身，但同样不落账。
    for index in range(3):
        reserve_advisor_gate(
            db, event_id=f'd{index}', gate='major_plan_fork',
            advisor_remaining_pct=100.0, now_ts=NOW,
        )
    dry_over = consult_advisor(
        db, event_id='dry-2', gate='major_plan_fork', brief_text='又一份合法简报',
        advisor_remaining_pct=100.0, dry_run=True, now_ts=NOW,
    )
    assert dry_over['ok'] is True and dry_over['code'] == 'dry_run'
    assert dry_over['budget']['remaining'] == 0
    assert db.set_calls == 3  # 只有此前 3 次 reserve 落盘，dry_run 未追加
    # 非法简报在 dry_run 前置校验即被拒。
    bad = consult_advisor(db, event_id='dry-3', gate='major_plan_fork', brief_text='x' * 4000, dry_run=True)
    assert bad['ok'] is False and bad['code'] == 'invalid_brief'


def test_ledger_trim_age_and_cap():
    """账本自动裁剪：近 7 天之外的事件被清除，总量最多保留 200 条。"""
    db = FakeDB()
    # 预置 250 条仍在 7 天保留期内的事件（窗口之外、不影响 used 计数），
    # 触发 200 条总量上限裁剪；新鲜事件按时间戳排在最后，必须被保留。
    seed_ts = NOW - 100
    db.set_setting(ADVISOR_LEDGER_SETTING_KEY, {
        'version': 1,
        'events': [
            {'event_id': f'seed-{i}', 'gate': 'major_plan_fork', 'ts': seed_ts, 'override': False}
            for i in range(250)
        ],
    })
    reserve_advisor_gate(
        db, event_id='fresh', gate='major_plan_fork',
        advisor_remaining_pct=100.0, override=True, now_ts=NOW,
    )
    events = _ledger(db)
    assert len(events) == 200
    assert all(item['event_id'] != 'seed-0' for item in events)  # 最早 50 条已被裁剪
    assert any(item['event_id'] == 'fresh' for item in events)
    assert all(item['ts'] >= NOW - 7 * 86400 for item in events)


def test_consult_advisor_full_loop():
    """consult_advisor 集成闭环：runner 缺失、正常征询、预算耗尽拒绝。"""
    db = FakeDB()
    # 1) runner 未接线：明确拒绝且不占名额、不落账本。
    missing = consult_advisor(
        db, event_id='c0', gate='major_plan_fork', brief_text='合法简报',
        advisor_remaining_pct=100.0,
    )
    assert missing['ok'] is False and missing['code'] == 'runner_not_configured'
    assert 'runner' in missing['error'] or '执行器' in missing['error']
    assert db.get_setting(ADVISOR_LEDGER_SETTING_KEY, None) is None
    # 2) 正式征询：预留成功 → 调用注入的只读 runner → 结构化结果 + 记账。
    captured = {}

    def fake_runner(*, prompt, engine, model):
        captured['prompt'] = prompt
        captured['engine'] = engine
        captured['model'] = model
        return '1.推荐方案与理由：选 A\n2.最大隐患：色彩对比不足\n3.下一步：先出两版草稿\n4.仍需人工确认项：品牌色约束'

    ok = consult_advisor(
        db, event_id='c1', gate='visual_or_tone',
        brief_text='界面配色二选一：A 冷色 / B 暖色',
        engine='agy', model='test-model', reason='视觉改版分歧',
        advisor_remaining_pct=100.0, runner=fake_runner, now_ts=NOW,
    )
    assert ok['ok'] is True and ok['code'] == 'consulted'
    assert ok['answer'].startswith('1.推荐方案与理由')
    assert '禁止调用任何工具' in ok['prompt']
    assert '界面配色二选一' in ok['prompt']  # 简报原文已注入提示词
    assert captured['engine'] == 'agy' and captured['model'] == 'test-model'
    assert ok['budget']['used'] == 1
    events = _ledger(db)
    assert len(events) == 1
    assert events[0]['event_id'] == 'c1' and events[0]['gate'] == 'visual_or_tone'
    assert events[0]['engine'] == 'agy' and events[0]['override'] is False
    # 3) 预算耗尽后 consult 直接安全拒绝，runner 不被调用。
    for index in range(2, 4):
        reserve_advisor_gate(
            db, event_id=f'c-fill-{index}', gate='visual_or_tone',
            advisor_remaining_pct=100.0, now_ts=NOW,
        )
    runner_called = {'count': 0}

    def spy_runner(*, prompt, engine, model):
        runner_called['count'] += 1
        return '不应被调用'

    denied = consult_advisor(
        db, event_id='c-denied', gate='visual_or_tone', brief_text='合法简报',
        advisor_remaining_pct=100.0, runner=spy_runner, now_ts=NOW,
    )
    assert denied['ok'] is False and denied['code'] == 'budget_exhausted'
    assert runner_called['count'] == 0  # 被拒请求绝不触达执行器
    assert len(_ledger(db)) == 3  # 被拒请求不追加记账（c1 + 2 个填充名额）


def test_prompt_structure_and_options():
    """提示词包含关口/目标/候选方案/四段作答要求与全部硬性禁令。"""
    prompt = build_advisor_prompt(
        'major_plan_fork', '是否切换持久化方案？',
        goal='在零表结构变更约束下确定存储路径',
        options=['沿用 settings JSON', '新增独立文件'],
    )
    for fragment in (
        'major_plan_fork', '零表结构变更约束下确定存储路径',
        '- 沿用 settings JSON', '- 新增独立文件',
        '禁止调用任何工具', '禁止读写任何文件', '禁止执行任何命令',
        '禁止读取源码', '500 字内',
        '1.推荐方案与理由', '2.最大隐患', '3.给执行方的具体下一步', '4.仍需人工确认项',
    ):
        assert fragment in prompt
    # 未提供 options 时有占位提示，不产生空段。
    fallback = build_advisor_prompt('rework_arbitration', '返工边界仲裁')
    assert '-（未提供候选方案）' in fallback


def test_runner_exception_surfaces_as_runner_error():
    """runner 抛异常时显式返回 runner_error，不静默成功。"""
    db = FakeDB()

    def broken_runner(*, prompt, engine, model):
        raise RuntimeError('上游超时')

    result = consult_advisor(
        db, event_id='r1', gate='major_plan_fork', brief_text='合法简报',
        advisor_remaining_pct=100.0, runner=broken_runner,
    )
    assert result['ok'] is False and result['code'] == 'runner_error'
    assert '上游超时' in result['error']
    # 名额已预留扣减（异常发生在预留之后），账本留痕完整。
    assert evaluate_advisor_budget(db, advisor_remaining_pct=100.0)['used'] == 1
    assert _ledger(db)[0]['event_id'] == 'r1'


def test_real_time_path_uses_current_clock():
    """不传 now_ts 时走真实时钟，功能等价（窗口内扣减生效）。"""
    db = FakeDB()
    r = reserve_advisor_gate(
        db, event_id='live-1', gate='visual_or_tone', advisor_remaining_pct=100.0,
    )
    assert r['allowed'] is True
    budget = evaluate_advisor_budget(db, advisor_remaining_pct=100.0)
    assert budget['used'] == 1 and budget['remaining'] == 2
    assert budget['recent'][0]['ts'] == pytest.approx(time.time(), abs=60)
