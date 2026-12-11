"""稀缺顾问位（Advisor）守卫模块。

实现“高门槛稀缺顾问位”的三关口守卫：
- 关口白名单：visual_or_tone / major_plan_fork / rework_arbitration，其余关口一律硬拦截；
- 简报规范：不超过 3KB（3072 字节）的纯文本简报，UTF-8 字节口径；
- 滚动熔断账本：5 小时滚动窗口内默认最多 3 次；账户余额低于 30% 自动熔断；
  配额未知（advisor_remaining_pct=None）时按更保守的 unknown 上限（默认 2 次）执行；
- 幂等防重：event_id 全局唯一，重复请求直接拦截，不重复扣减名额；
- 破格留痕：override=True 可越过预算/熔断拦截放行，但仍然透明记账。

账本落盘复用 db.settings 的轻量 JSON 存储（get_setting / set_setting），
不新增任何数据库表结构；写路径在进程内用模块级锁串行化，
保证“读账本-判预算-追加落盘”为原子操作，避免并发下重复扣减。
"""
from __future__ import annotations

import threading
import time
from typing import Any

# 账本落盘键：复用 settings 轻量 JSON 存储，零表结构变更。
ADVISOR_LEDGER_SETTING_KEY = 'advisor_invocation_ledger_v1'
# 三关口白名单：只有这三类高门槛决策才允许消耗稀缺顾问位。
ADVISOR_ALLOWED_GATES = ('visual_or_tone', 'major_plan_fork', 'rework_arbitration')
# 顾问简报上限：3KB 纯文本（按 UTF-8 字节计）。
ADVISOR_MAX_BRIEF_BYTES = 3072
# 滚动窗口时长：5 小时（秒）。
ADVISOR_DEFAULT_WINDOW_SEC = 18000
# 滚动窗口内默认调用上限。
ADVISOR_DEFAULT_LIMIT = 3
# 账户余额百分比低于该阈值时自动熔断（严格小于）。
ADVISOR_DEFAULT_BREAKER_PCT = 30.0
# 账本裁剪策略：只保留近 7 天事件，且最多保留最近 200 条。
ADVISOR_LEDGER_MAX_AGE_SEC = 7 * 86400
ADVISOR_LEDGER_MAX_EVENTS = 200

# 进程内写锁：get_setting/set_setting 各自线程安全，但“读-判-写”序列
# 必须整体串行化，才能保证账本追加的原子性与幂等防重的正确性。
_LEDGER_LOCK = threading.Lock()


def _empty_ledger() -> dict:
    """返回空账本结构。"""
    return {'version': 1, 'events': []}


def _load_ledger(db: Any) -> dict:
    """从 settings 读取账本并做防御性清洗，坏结构一律降级为空账本。"""
    raw = db.get_setting(ADVISOR_LEDGER_SETTING_KEY, None)
    if not isinstance(raw, dict):
        return _empty_ledger()
    events = raw.get('events')
    if not isinstance(events, list):
        return _empty_ledger()
    # 只保留结构合法的事件（必须有 event_id），防止脏数据污染计数。
    clean = [item for item in events if isinstance(item, dict) and item.get('event_id')]
    return {'version': 1, 'events': clean}


def _trim_events(events: list, now_ts: float) -> list:
    """裁剪账本事件：仅保留近 7 天内的记录，且最多保留最近 200 条。"""
    floor = now_ts - ADVISOR_LEDGER_MAX_AGE_SEC

    def ts_of(item: dict) -> float:
        try:
            return float(item.get('ts') or 0.0)
        except (TypeError, ValueError):
            return 0.0

    kept = [item for item in events if ts_of(item) >= floor]
    kept.sort(key=ts_of)
    return kept[-ADVISOR_LEDGER_MAX_EVENTS:]


def validate_advisor_brief(brief_text: str, *, max_bytes: int = ADVISOR_MAX_BRIEF_BYTES) -> dict:
    """校验顾问简报：非空且 UTF-8 字节长度不超过上限（默认 3KB）。

    返回 {'ok': bool, 'bytes': int, 'max_bytes': int, 'error': str}。
    """
    text = brief_text if isinstance(brief_text, str) else ''
    size = len(text.encode('utf-8', errors='replace'))
    if not text.strip():
        return {'ok': False, 'bytes': size, 'max_bytes': max_bytes, 'error': '顾问简报不能为空'}
    if size > max_bytes:
        return {
            'ok': False,
            'bytes': size,
            'max_bytes': max_bytes,
            'error': f'顾问简报超出 3KB 上限：{size} 字节 > {max_bytes} 字节',
        }
    return {'ok': True, 'bytes': size, 'max_bytes': max_bytes, 'error': ''}


def build_advisor_prompt(
    gate: str,
    brief_text: str,
    *,
    goal: str = '',
    options: list[str] | None = None,
) -> str:
    """组装稀缺顾问位的纯文本征询提示词。

    硬性声明禁止调用任何工具、读写文件、执行命令，并要求 500 字内
    按“推荐方案/最大隐患/具体下一步/仍需人工确认项”四段作答。
    非白名单关口直接抛错，保证关口白名单硬校验。
    """
    if gate not in ADVISOR_ALLOWED_GATES:
        raise ValueError(
            f"非法顾问关口：{gate!r}（白名单：{'/'.join(ADVISOR_ALLOWED_GATES)}）"
        )
    option_lines = [f'- {item}' for item in (options or [])] or ['-（未提供候选方案）']
    lines = [
        '【稀缺顾问位征询】你是一位被临时授予“稀缺顾问位”的资深顾问，本关口门槛极高、名额稀缺，请极其审慎作答。',
        '',
        '【硬性约束（必须逐条遵守）】',
        '1. 禁止调用任何工具；禁止读写任何文件；禁止执行任何命令；禁止访问网络。',
        '2. 禁止读取源码或仓库内容，仅依据下方简报文本作答。',
        '3. 全程只输出纯文本结论，不得包含任何工具调用、代码执行或文件操作。',
        '',
        f'【征询关口】{gate}',
        f'【执行方目标】{goal.strip() or "（未填写）"}',
        '【候选方案】',
        *option_lines,
        '【顾问简报（不超过 3KB 纯文本）】',
        brief_text.strip(),
        '',
        '【作答要求】请在 500 字内，严格按以下四段编号作答：',
        '1.推荐方案与理由',
        '2.最大隐患',
        '3.给执行方的具体下一步',
        '4.仍需人工确认项',
    ]
    return '\n'.join(lines)


def _evaluate_events(
    events: list,
    *,
    advisor_remaining_pct: float | None,
    limit: int,
    breaker_pct: float,
    unknown_limit: int,
    window_sec: int,
    now: float,
) -> dict:
    """对给定事件列表计算预算状态，供公开接口与锁内路径复用。"""
    floor = now - float(window_sec)
    recent = [item for item in events if _safe_ts(item) >= floor]
    used = len(recent)
    if advisor_remaining_pct is not None and float(advisor_remaining_pct) < float(breaker_pct):
        # 余额已知且低于熔断阈值：自动熔断，剩余名额直接归零。
        mode = 'circuit_breaker'
        effective_limit = max(0, int(limit))
    elif advisor_remaining_pct is None:
        # 余额未知：按更保守的 unknown 上限执行（取两者较小值）。
        mode = 'unknown_quota'
        effective_limit = min(max(0, int(limit)), max(0, int(unknown_limit)))
    else:
        mode = 'normal'
        effective_limit = max(0, int(limit))
    remaining = 0 if mode == 'circuit_breaker' else max(0, effective_limit - used)
    return {
        'mode': mode,
        'limit': effective_limit,
        'used': used,
        'remaining': remaining,
        'recent': recent,
    }


def _safe_ts(item: dict) -> float:
    """安全读取事件时间戳，坏数据按 0 处理（会被窗口过滤掉）。"""
    try:
        return float(item.get('ts') or 0.0)
    except (TypeError, ValueError):
        return 0.0


def evaluate_advisor_budget(
    db: Any,
    *,
    advisor_remaining_pct: float | None = None,
    limit: int = ADVISOR_DEFAULT_LIMIT,
    breaker_pct: float = ADVISOR_DEFAULT_BREAKER_PCT,
    unknown_limit: int = 2,
    window_sec: int = ADVISOR_DEFAULT_WINDOW_SEC,
    now_ts: float | None = None,
) -> dict:
    """评估顾问位当前预算状态（只读，不落盘）。

    读取账本后过滤 window_sec 窗口内的有效事件，返回：
    {'mode': normal/unknown_quota/circuit_breaker, 'limit': int,
     'used': int, 'remaining': int, 'recent': list}
    """
    now = float(now_ts) if now_ts is not None else time.time()
    ledger = _load_ledger(db)
    return _evaluate_events(
        ledger['events'],
        advisor_remaining_pct=advisor_remaining_pct,
        limit=limit,
        breaker_pct=breaker_pct,
        unknown_limit=unknown_limit,
        window_sec=window_sec,
        now=now,
    )


def reserve_advisor_gate(
    db: Any,
    *,
    event_id: str,
    gate: str,
    engine: str = '',
    model: str = '',
    reason: str = '',
    override: bool = False,
    advisor_remaining_pct: float | None = None,
    limit: int = ADVISOR_DEFAULT_LIMIT,
    breaker_pct: float = ADVISOR_DEFAULT_BREAKER_PCT,
    window_sec: int = ADVISOR_DEFAULT_WINDOW_SEC,
    now_ts: float | None = None,
) -> dict:
    """预留一次顾问位调用名额（校验 + 扣减 + 记账）。

    流程：关口白名单硬校验 → event_id 非空校验 → 幂等防重 → 预算/熔断拦截
    → 原子追加记账（自动裁剪近 7 天外与超出 200 条的旧事件）。
    override=True 时越过预算与熔断拦截破格放行，但事件仍透明记账并标记 override。
    """
    now = float(now_ts) if now_ts is not None else time.time()
    if gate not in ADVISOR_ALLOWED_GATES:
        return {
            'allowed': False,
            'code': 'invalid_gate',
            'error': f"非法顾问关口：{gate!r}（白名单：{'/'.join(ADVISOR_ALLOWED_GATES)}）",
            'event_id': event_id,
            'budget': None,
        }
    if not isinstance(event_id, str) or not event_id.strip():
        return {
            'allowed': False,
            'code': 'invalid_event_id',
            'error': 'event_id 不能为空',
            'event_id': event_id,
            'budget': None,
        }
    with _LEDGER_LOCK:
        ledger = _load_ledger(db)
        # 幂等防重：同一 event_id 只允许记账一次（对全部保留事件查重）。
        if any(item.get('event_id') == event_id for item in ledger['events']):
            return {
                'allowed': False,
                'code': 'duplicate_event_id',
                'error': f'event_id 已记账，幂等防重拦截：{event_id}',
                'event_id': event_id,
                'budget': _evaluate_events(
                    ledger['events'],
                    advisor_remaining_pct=advisor_remaining_pct,
                    limit=limit,
                    breaker_pct=breaker_pct,
                    unknown_limit=2,
                    window_sec=window_sec,
                    now=now,
                ),
            }
        budget = _evaluate_events(
            ledger['events'],
            advisor_remaining_pct=advisor_remaining_pct,
            limit=limit,
            breaker_pct=breaker_pct,
            unknown_limit=2,
            window_sec=window_sec,
            now=now,
        )
        if not override and budget['remaining'] <= 0:
            code = 'advisor_circuit_breaker' if budget['mode'] == 'circuit_breaker' else 'budget_exhausted'
            error = (
                '顾问账户余额低于熔断阈值，顾问位已自动熔断'
                if code == 'advisor_circuit_breaker'
                else '顾问位窗口内名额已用尽'
            )
            return {
                'allowed': False,
                'code': code,
                'error': error,
                'event_id': event_id,
                'budget': budget,
            }
        event = {
            'event_id': event_id,
            'gate': gate,
            'ts': now,
            'engine': engine,
            'model': model,
            'reason': reason,
            'override': bool(override),
        }
        ledger['events'] = _trim_events(ledger['events'] + [event], now)
        db.set_setting(ADVISOR_LEDGER_SETTING_KEY, ledger)
        budget_after = _evaluate_events(
            ledger['events'],
            advisor_remaining_pct=advisor_remaining_pct,
            limit=limit,
            breaker_pct=breaker_pct,
            unknown_limit=2,
            window_sec=window_sec,
            now=now,
        )
    return {
        'allowed': True,
        'code': 'reserved_override' if override else 'reserved',
        'event_id': event_id,
        'gate': gate,
        'budget': budget_after,
    }


def consult_advisor(
    db: Any,
    *,
    event_id: str,
    gate: str,
    brief_text: str,
    engine: str = '',
    model: str = '',
    reason: str = '',
    override: bool = False,
    advisor_remaining_pct: float | None = None,
    dry_run: bool = False,
    runner: Any = None,
    now_ts: float | None = None,
) -> dict:
    """轻量零工具顾问调用入口。

    - 先做关口白名单与 3KB 简报预检，任一不通过直接安全拒绝，绝不触发执行器；
    - dry_run=True 时只返回预检结果与组装好的提示词，不扣减名额、不落账本；
    - 正式调用先 reserve_advisor_gate 扣减名额，通过后才调用注入的
      runner(prompt=..., engine=..., model=...) 只读零工具执行器；
    - runner 缺失时明确返回 runner_not_configured，且不占用名额、不落账本
      （需上层接线提供只读零工具执行器，禁止传入可写工具链）。
    """
    if gate not in ADVISOR_ALLOWED_GATES:
        return {
            'ok': False,
            'code': 'invalid_gate',
            'error': f"非法顾问关口：{gate!r}（白名单：{'/'.join(ADVISOR_ALLOWED_GATES)}）",
            'event_id': event_id,
        }
    brief = validate_advisor_brief(brief_text)
    if not brief['ok']:
        return {
            'ok': False,
            'code': 'invalid_brief',
            'error': brief['error'],
            'brief': brief,
            'event_id': event_id,
        }
    prompt = build_advisor_prompt(gate, brief_text)
    if dry_run:
        # 演练模式：只预检与组装提示词，不扣账、不落账本。
        budget = evaluate_advisor_budget(
            db,
            advisor_remaining_pct=advisor_remaining_pct,
            now_ts=now_ts,
        )
        return {
            'ok': True,
            'code': 'dry_run',
            'event_id': event_id,
            'gate': gate,
            'prompt': prompt,
            'brief': brief,
            'budget': budget,
        }
    if runner is None:
        # 执行器未接线：不占名额、不落账本，交由上层注入只读零工具执行器。
        return {
            'ok': False,
            'code': 'runner_not_configured',
            'error': '顾问执行器未接线：需上层提供只读零工具 runner（prompt/engine/model 入参，禁止调用任何工具/读写文件/执行命令）',
            'event_id': event_id,
            'gate': gate,
            'prompt': prompt,
            'brief': brief,
        }
    reserve = reserve_advisor_gate(
        db,
        event_id=event_id,
        gate=gate,
        engine=engine,
        model=model,
        reason=reason,
        override=override,
        advisor_remaining_pct=advisor_remaining_pct,
        now_ts=now_ts,
    )
    if not reserve['allowed']:
        return {
            'ok': False,
            'code': reserve['code'],
            'error': reserve['error'],
            'event_id': event_id,
            'gate': gate,
            'budget': reserve['budget'],
        }
    try:
        answer = runner(prompt=prompt, engine=engine, model=model)
    except Exception as exc:  # 执行器为外部回调，失败须显式暴露，不得静默成功。
        return {
            'ok': False,
            'code': 'runner_error',
            'error': f'顾问执行器运行异常：{exc}',
            'event_id': event_id,
            'gate': gate,
            'budget': reserve['budget'],
        }
    return {
        'ok': True,
        'code': 'consulted',
        'event_id': event_id,
        'gate': gate,
        'answer': answer,
        'prompt': prompt,
        'brief': brief,
        'budget': reserve['budget'],
    }
