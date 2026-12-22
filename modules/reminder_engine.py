"""长任务精细提醒引擎：30 分钟运行中/完工提醒、待回答出现即催办与接力流转通知。

由 5 秒异步巡检驱动，独立于 runner 层的 suppress_push / done 推送链路，
使用独立 dedup_token 命名空间（remind: / relay:），互不冲突。
蓝绿部署下仅当前主槽实例发送巡检提醒，防止双槽双推。
"""

from __future__ import annotations

import asyncio
import copy
import inspect
import json
import logging
import os
import time
from pathlib import Path
from typing import Any, Callable

from . import config as hub_config

# 长任务默认阈值与待回答提示保留常量；待回答催办已改为出现即触发。
_LONG_TASK_DEFAULT_MIN = 30
_QUESTION_TIMEOUT_DEFAULT_MIN = 0
# 首次催办后，最多允许重复催办的次数。
_QUESTION_REPEAT_MAX = 3

# 接力阶段的中文标签，用于推送标题展示。
_RELAY_PHASE_LABELS = {'triggered': '已触发', 'blocked': '已阻塞', 'waiting': '等待中'}


def _safe_int(value: Any, default: int = 0) -> int:
    """宽松整数转换：布尔与非法值回退默认。"""
    try:
        if isinstance(value, bool):
            return default
        return int(value)
    except (TypeError, ValueError):
        return default


def _safe_float(value: Any, default: float = 0.0) -> float:
    """宽松浮点转换：非法值回退默认。"""
    try:
        if isinstance(value, bool):
            return default
        return float(value)
    except (TypeError, ValueError):
        return default


def _compact_text(value: Any, limit: int = 160) -> str:
    """压平空白并截断，推送正文保持单行紧凑。"""
    return ' '.join(str(value or '').split())[:limit]


def _first_lines(value: Any, count: int = 3, width: int = 120) -> str:
    """取正文前 N 行非空内容，用于完工摘要。"""
    lines = [line.strip()[:width] for line in str(value or '').splitlines() if line.strip()]
    return '\n'.join(lines[:count])


class LongTaskReminderService:
    """轮询运行中长任务与挂起提问，按阈值发送 remind/relay 推送事件。"""

    def __init__(self, db, runner, push_hub, *, runtime_dir=None, poll_interval: float = 5.0,
                 instance_id: str = '', slot: str | None = None,
                 question_lookup: Callable[[], list[dict]] | None = None,
                 question_repeat_min: int | None = None):
        self.db = db
        self.runner = runner
        self.push_hub = push_hub
        # runtime_dir 为蓝绿路由状态目录；None 时回退环境变量与全局默认运行目录。
        self.runtime_dir = Path(runtime_dir) if runtime_dir else None
        self.poll_interval = max(0.5, float(poll_interval))
        self.instance_id = str(instance_id or hub_config.HUB_INSTANCE_ID)
        # slot 仅用于测试注入；生产环境动态读取 config.HUB_SLOT。
        self._slot_override = slot
        # 可注入的待回答查询回调：返回 [{'thread_id': ..., 'question': {...}}]。
        self.question_lookup = question_lookup
        # None 表示跟随全局配置；显式 0 可关闭重复催办。
        self.question_repeat_min = question_repeat_min
        self._task: asyncio.Task | None = None
        self._stopped = False

    # ===================== 主槽判定 =====================

    def _router_state_path(self) -> Path:
        """蓝绿路由状态文件路径：显式 runtime_dir 优先，其次环境变量，最后全局运行目录。"""
        if self.runtime_dir is not None:
            return self.runtime_dir / 'router_state.json'
        env_path = os.environ.get('HUB_ROUTER_STATE_PATH')
        if env_path:
            return Path(env_path)
        return Path(hub_config.HUB_RUNTIME_DIR) / 'router_state.json'

    def can_claim(self) -> bool:
        """非蓝绿单实例默认可发送；蓝绿模式下仅当前主槽可发巡检提醒，防双槽双推。"""
        if self._stopped:
            return False
        slot = self._slot_override or hub_config.HUB_SLOT
        if slot == 'single':
            return True
        try:
            state = json.loads(self._router_state_path().read_text())
            return slot in ('blue', 'green') and state['active_slot'] == slot
        except (OSError, ValueError, KeyError, TypeError):
            return False

    # ===================== 后台生命周期 =====================

    async def start(self) -> None:
        """启动 5 秒巡检循环；重复调用保持安全。"""
        if self._task is not None and not self._task.done():
            return
        self._stopped = False
        self._task = asyncio.get_running_loop().create_task(
            self._poll_loop(), name='reminder-engine-poll')

    async def _poll_loop(self) -> None:
        try:
            while not self._stopped:
                try:
                    await self.tick()
                except Exception:
                    # 单次巡检异常不影响下一轮巡检。
                    logging.exception('长任务提醒巡检异常')
                await asyncio.sleep(self.poll_interval)
        except asyncio.CancelledError:
            pass

    async def stop(self) -> None:
        """停止巡检循环并等待退出；重复调用保持安全。"""
        self._stopped = True
        task, self._task = self._task, None
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    # ===================== 巡检主流程 =====================

    async def tick(self, now_ts: float | None = None) -> int:
        """单次巡检：运行中长任务阈值提醒 + 待回答催办；返回本次发送数。"""
        now = float(now_ts) if now_ts is not None else time.time()
        if not self.can_claim():
            return 0
        sent = self._check_running_long_tasks(now)
        sent += self._check_pending_questions(now)
        return sent

    # ---------- 阈值解析（单会话覆盖全局默认） ----------

    def _global_settings(self) -> dict:
        """读取 push_hub 全局阈值；底座异常时回退内置默认，巡检不中断。"""
        getter = getattr(self.push_hub, 'get_reminder_settings', None)
        if callable(getter):
            try:
                settings = getter()
                if isinstance(settings, dict):
                    return settings
            except Exception:
                pass
        return {'long_task_threshold_min': _LONG_TASK_DEFAULT_MIN,
                'question_timeout_min': _QUESTION_TIMEOUT_DEFAULT_MIN,
                'question_repeat_min': 0}

    def _reminder_row(self, thread_id: str) -> dict:
        """读取单会话提醒配置行；异常时按空配置处理。"""
        try:
            row = self.db.get_thread_reminder(thread_id)
        except Exception:
            row = None
        return row if isinstance(row, dict) else {}

    def _effective_long_threshold(self, thread_id: str) -> int:
        """单会话 long_task_threshold_min > 0 优先，否则用全局默认（30 分钟）。"""
        per_thread = _safe_int(self._reminder_row(thread_id).get('long_task_threshold_min'))
        if per_thread > 0:
            return per_thread
        return max(1, _safe_int(self._global_settings().get('long_task_threshold_min'),
                                _LONG_TASK_DEFAULT_MIN))

    def _effective_question_repeat_min(self) -> int:
        """重复催办间隔（分钟）：实例级显式配置优先，否则读取全局配置。"""
        value = (self.question_repeat_min if self.question_repeat_min is not None
                 else self._global_settings().get('question_repeat_min'))
        return max(0, _safe_int(value))

    # ---------- (a) 运行中长任务满阈值提醒 ----------

    def _running_thread_ids(self) -> list[str]:
        """只返回真实活跃会话；数据库 running 必须有有效未过期租约才纳入。"""
        ids: set[str] = set()
        if self.runner is not None:
            getter = getattr(self.runner, 'active_thread_ids', None)
            if callable(getter):
                try:
                    ids.update(str(tid) for tid in (getter() or ()))
                except Exception:
                    pass
            else:
                is_running = getattr(self.runner, 'is_running', None)
                if callable(is_running):
                    try:
                        ids.update(str(tid) for tid in self.db.list_threads(limit=1000)
                                   if tid.get('id') and is_running(str(tid['id'])))
                    except Exception:
                        pass
        # list_live_leased_thread_ids 内部同时核验心跳过期与进程存活。
        lease_getter = getattr(self.db, 'list_live_leased_thread_ids', None)
        if callable(lease_getter):
            try:
                ids.update(str(tid) for tid in (lease_getter() or ()))
            except Exception:
                pass
        return sorted(tid for tid in ids if tid)

    def _active_streaming_message(self, thread_id: str) -> dict | None:
        """取当前活跃的 assistant streaming 消息，提供消息 id 与起始时间。"""
        try:
            messages = self.db.list_messages(thread_id, slim=False)
        except Exception:
            return None
        for message in reversed(messages or []):
            if (str(message.get('role')) == 'assistant'
                    and str(message.get('status')) == 'streaming'):
                return message
        return None

    def _check_running_long_tasks(self, now: float) -> int:
        sent = 0
        for thread_id in self._running_thread_ids():
            try:
                sent += self._remind_if_long_running(thread_id, now)
            except Exception:
                logging.exception('长任务运行中提醒检查失败 (thread_id=%s)', thread_id)
        return sent

    def _remind_if_long_running(self, thread_id: str, now: float) -> int:
        thread = self.db.get_thread(thread_id)
        if not thread:
            return 0
        message = self._active_streaming_message(thread_id)
        if message is not None:
            message_id = _safe_int(message.get('id'))
            started_at = _safe_float(message.get('created_at'))
        else:
            # 无活跃流式消息时回退会话级开始时间，消息 id 记 0 仍可做水位。
            message_id = 0
            started_at = _safe_float(thread.get('last_started_at'))
        if started_at <= 0:
            return 0
        elapsed_ms = max(0, int((now - started_at) * 1000))
        elapsed_min = elapsed_ms // 60000
        threshold_min = self._effective_long_threshold(thread_id)
        if elapsed_min < threshold_min:
            return 0
        row = self._reminder_row(thread_id)
        last_notified = row.get('last_long_notified_msg_id')
        if last_notified is not None and _safe_int(last_notified) == message_id:
            # 同一条助手消息只提醒一次，避免巡检重复打扰。
            return 0
        title = str(thread.get('title') or thread_id)
        excerpt = _compact_text((message or {}).get('content')) or '任务仍在后台运行，请留意进度。'
        ok = self.push_hub.notify_task_event(
            event_type='remind', scope='cloud', target_id=thread_id,
            thread_id=thread_id, thread_title=title,
            title=f'长任务已运行 {int(elapsed_min)} 分钟：{title}',
            body=excerpt, status='running', duration_ms=elapsed_ms,
            dedup_token=f'remind:long:{thread_id}:{message_id}')
        if ok:
            self.db.mark_thread_reminder_notified(thread_id, long_msg_id=message_id)
            return 1
        return 0

    # ---------- (b) 待回答超时催办 ----------

    def _pending_question_items(self) -> list[dict]:
        """合并实时 runner（含子代理冒泡）、control 与注入查询的待回答问题。"""
        pending: dict[str, dict] = {}

        def _add(thread_id: Any, question: Any, extra: dict | None = None) -> None:
            tid = str(thread_id or '').strip()
            if not tid or not isinstance(question, dict) or not question:
                return
            item = {'thread_id': tid, 'question': question}
            if isinstance(extra, dict):
                item.update({key: value for key, value in extra.items()
                             if key not in ('thread_id', 'question') and value is not None})
            pending.setdefault(tid, item)

        # runner 的统一查询覆盖主线程与子代理冒泡问题。
        getter = getattr(self.runner, 'get_pending_questions_map', None)
        if callable(getter):
            try:
                mapped = getter() or {}
                if isinstance(mapped, dict):
                    for tid, value in mapped.items():
                        if isinstance(value, dict):
                            if 'question' in value:
                                _add(value.get('thread_id', tid), value.get('question'), value)
                            else:
                                _add(tid, value)
                        else:
                            _add(tid, value)
                elif isinstance(mapped, list):
                    for value in mapped:
                        if isinstance(value, dict):
                            _add(value.get('thread_id'), value.get('question'), value)
            except Exception:
                logging.exception('读取 runner 待回答问题失败')
        # 兼容未实现统一接口的旧 runner。
        controls = getattr(self.runner, '_controls', None)
        if isinstance(controls, dict):
            for thread_id, control in controls.items():
                question = getattr(control, 'pending_question', None)
                if isinstance(question, dict) and getattr(control, 'awaiting_input', False):
                    _add(thread_id, question)

        if callable(self.question_lookup):
            looked_up: list[dict] = []
            try:
                # 同时兼容历史零参回调和按 thread_id 查询的新回调。
                try:
                    inspect.signature(self.question_lookup).bind()
                except TypeError:
                    for tid in list(pending):
                        value = self.question_lookup(tid) or []
                        if isinstance(value, dict):
                            _add(tid, value.get('question', value), value)
                        elif isinstance(value, list):
                            looked_up.extend(value)
                else:
                    value = self.question_lookup() or []
                    if isinstance(value, dict):
                        for tid, question in value.items():
                            if isinstance(question, dict):
                                _add(tid, question.get('question', question), question)
                            else:
                                _add(tid, question)
                        value = []
                    looked_up.extend(value if isinstance(value, list) else [])
                for item in looked_up:
                    if isinstance(item, dict):
                        # 注入查询优先，覆盖同 thread 的兜底控制表数据。
                        tid = str(item.get('thread_id') or '')
                        if tid and isinstance(item.get('question'), dict):
                            pending[tid] = item
            except Exception:
                logging.exception('注入待回答问题查询失败')
        return list(pending.values())

    def _check_pending_questions(self, now: float) -> int:
        sent = 0
        for item in self._pending_question_items():
            try:
                sent += self._remind_if_question_pending(
                    str(item['thread_id']), item['question'], now, item)
            except Exception:
                logging.exception('待回答催办检查失败 (thread_id=%s)', item.get('thread_id'))
        return sent

    @staticmethod
    def _question_repeat_state(stored: Any, question_key: str) -> tuple[int, float]:
        """解码重复催办水位；历史裸 question_key 视为已提醒 1 次。"""
        if not isinstance(stored, str):
            return 0, 0.0
        try:
            value = json.loads(stored)
        except (TypeError, ValueError):
            return (1, 0.0) if stored == question_key else (0, 0.0)
        if (isinstance(value, dict) and value.get('question_id') == question_key
                and isinstance(value.get('count'), int)):
            return max(0, value['count']), _safe_float(value.get('notified_at'))
        return 0, 0.0

    @staticmethod
    def _question_viewed(stored: Any, question_key: str) -> bool:
        """判断当前提问是否已被任意设备查看；JSON 水位中 viewed 为真即视为已查看。"""
        if not isinstance(stored, str):
            return False
        try:
            value = json.loads(stored)
        except (TypeError, ValueError):
            return False
        return (isinstance(value, dict) and value.get('question_id') == question_key
                and bool(value.get('viewed')))

    def _pending_question_for_thread(self, thread_id: str) -> dict | None:
        """读取指定会话当前活跃的待回答提问；兼容统一查询、控制表与注入查询。"""
        try:
            for item in self._pending_question_items():
                if str(item.get('thread_id') or '') == thread_id:
                    question = item.get('question')
                    if isinstance(question, dict) and question:
                        return question
        except Exception:
            pass
        controls = getattr(self.runner, '_controls', None)
        if isinstance(controls, dict):
            control = controls.get(thread_id)
            question = getattr(control, 'pending_question', None)
            if isinstance(question, dict) and question:
                return question
        if callable(self.question_lookup):
            try:
                try:
                    inspect.signature(self.question_lookup).bind()
                except TypeError:
                    value = self.question_lookup(thread_id)
                    if isinstance(value, dict):
                        question = value.get('question', value)
                        if isinstance(question, dict) and question:
                            return question
                    elif isinstance(value, list):
                        for entry in value:
                            if (isinstance(entry, dict)
                                    and str(entry.get('thread_id') or '') == thread_id
                                    and isinstance(entry.get('question'), dict)):
                                return entry['question']
            except Exception:
                pass
        return None

    def mark_question_viewed(self, thread_id: str) -> bool:
        """标记会话当前提问已被查看，写回 viewed 水位以停止跨设备重复催办。"""
        tid = str(thread_id or '').strip()
        if not tid:
            return False
        row = self._reminder_row(tid)
        stored = row.get('last_question_notified_key')
        question = self._pending_question_for_thread(tid)
        qid = ''
        count = 0
        last_ts = 0.0
        if isinstance(question, dict) and question:
            qid = str(question.get('id') or f"{tid}:{question.get('message_id') or ''}")
            count, last_ts = self._question_repeat_state(stored, qid)
        if not qid and isinstance(stored, str) and stored:
            try:
                parsed = json.loads(stored)
            except (TypeError, ValueError):
                parsed = None
            if isinstance(parsed, dict):
                qid = str(parsed.get('question_id') or '')
                count = _safe_int(parsed.get('count'))
                last_ts = _safe_float(parsed.get('notified_at'))
            else:
                qid = stored
                count = 1
        if not qid:
            return False
        state = {
            'question_id': qid,
            'count': max(1, count),
            'notified_at': last_ts or time.time(),
            'viewed': True,
        }
        try:
            self.db.mark_thread_reminder_notified(
                tid, question_key=json.dumps(state, ensure_ascii=False, sort_keys=True))
        except Exception:
            logging.exception('标记提问已查看失败 (thread_id=%s)', tid)
            return False
        return True

    def will_handle_turn_finished(self, thread_id: str, duration_ms: int) -> bool:
        """判断轮次终态是否将由提醒引擎接管发送（跑完推我或长任务阈值且通道可用）。"""
        tid = str(thread_id or '').strip()
        if not tid or self.push_hub is None:
            return False
        try:
            row = self._reminder_row(tid)
            watched_push = bool(row.get('push_when_done'))
        except Exception:
            watched_push = False
        duration = max(0, _safe_int(duration_ms))
        threshold_min = self._effective_long_threshold(tid)
        if not (watched_push or duration >= threshold_min * 60_000):
            return False
        config = None
        config_getter = getattr(self.push_hub, '_config', None)
        if callable(config_getter):
            try:
                config = config_getter()
            except Exception:
                return False
        elif callable(getattr(self.push_hub, 'get_public_config', None)):
            try:
                config = self.push_hub.get_public_config()
            except Exception:
                return False
        if not isinstance(config, dict):
            return False
        events = config.get('events')
        if not isinstance(events, dict) or not events.get('remind'):
            return False
        has_channel = getattr(self.push_hub, '_has_channel', None)
        if callable(has_channel):
            try:
                return bool(has_channel(config))
            except Exception:
                return False
        return True

    def _remind_if_question_pending(self, thread_id: str, question: dict, now: float,
                                    item: dict | None = None) -> int:
        # 待回答提问一旦出现立即催办，不再等待超时阈值。
        question_key = str(question.get('id') or f"{thread_id}:{question.get('message_id') or ''}")
        row = self._reminder_row(thread_id)
        stored_state = row.get('last_question_notified_key')
        # 任意设备已读/确认后写入 viewed 水位，同一提问不再跨设备重复催办。
        if self._question_viewed(stored_state, question_key):
            return 0
        repeat_min = self._effective_question_repeat_min()
        count, last_notified_at = self._question_repeat_state(stored_state, question_key)
        if repeat_min <= 0:
            if count >= 1:
                return 0  # 默认保持历史单次催办兼容。
            count = 0
        else:
            if count >= 1 + _QUESTION_REPEAT_MAX:
                return 0
            if count and now - last_notified_at < repeat_min * 60:
                return 0
        count += 1
        stored_key = (json.dumps({'question_id': question_key, 'count': count,
                                  'notified_at': now}, ensure_ascii=False, sort_keys=True)
                      if repeat_min > 0 else question_key)
        thread_title = ''
        try:
            thread = self.db.get_thread(thread_id) or {}
            thread_title = str(thread.get('title') or '')
        except Exception:
            pass
        structured = {
            'thread_id': thread_id, 'thread_title': thread_title,
            'question_id': question_key,
            'questions': copy.deepcopy(question.get('questions') or [question]),
            'input_kind': question.get('input_kind') or question.get('mode'),
            'multi_select': question.get('multi_select'),
            'im_instance_id': question.get('im_instance_id'),
            'im_target': question.get('im_target'),
        }
        if isinstance(item, dict):
            for key in ('im_instance_id', 'im_target'):
                if item.get(key) is not None:
                    structured[key] = item[key]
        ok = self.push_hub.notify_task_event(
            event_type='question_remind', scope='cloud', target_id=thread_id,
            title=f'提问待回答：{thread_title or thread_id}',
            body=_question_summary(question), status='awaiting_input', duration_ms=0,
            dedup_token=(f'remind:q:{thread_id}:{question_key}:{count}'
                        if repeat_min > 0 else f'remind:q:{thread_id}:{question_key}'),
            **structured)
        if ok:
            self.db.mark_thread_reminder_notified(thread_id, question_key=stored_key)
            return 1
        return 0

    # ===================== 轮次终态回调 =====================

    def on_turn_finished(self, payload: dict, *, suppress_im_duplicate: bool = False,
                         already_notified_im: bool = False) -> bool:
        """轮次终态回调：命中『跑完推我』或长任务阈值时发送完工摘要提醒。

        与 runner 层的 done 推送（msg: 命名空间）互不冲突；本方法只使用
        remind:done 命名空间，且『跑完推我』标志经 db 原子消费仅生效一次。
        """
        if not isinstance(payload, dict):
            return False
        thread_id = str(payload.get('thread_id') or '').strip()
        if not thread_id:
            return False
        # 元数据形式同样有效，便于既有调用方无需改签名即可防重。
        suppress_im_duplicate = bool(suppress_im_duplicate or payload.get('suppress_im_duplicate'))
        already_notified_im = bool(already_notified_im or payload.get('already_notified_im'))
        if suppress_im_duplicate:
            return False
        if already_notified_im:
            try:
                self.db.consume_thread_push_when_done(thread_id)
            except Exception:
                logging.exception('消费已投递跑完推送标志失败 (thread_id=%s)', thread_id)
            return False
        status = str(payload.get('status') or '')
        message_id = payload.get('message_id')
        duration_ms = max(0, _safe_int(payload.get('duration_ms')))
        # 先读取而非消费：只有后台投递实际成功后才清除标记。
        watched_push = False
        try:
            row = self.db.get_thread_reminder(thread_id) or {}
            watched_push = bool(row.get('push_when_done'))
        except Exception:
            logging.exception('读取跑完推送标志失败 (thread_id=%s)', thread_id)
        threshold_min = self._effective_long_threshold(thread_id)
        if not (watched_push or duration_ms >= threshold_min * 60_000):
            return False
        thread: dict = {}
        try:
            thread = self.db.get_thread(thread_id) or {}
        except Exception:
            pass
        title = str(thread.get('title') or '云端会话')
        changed_files = thread.get('last_turn_changed_files') or payload.get('changed_files') or []
        lines = [f'耗时约 {max(1, duration_ms // 60000)} 分钟']
        if changed_files:
            lines.append(f'变更文件 {len(changed_files)} 个')
        error_text = str(payload.get('error_text') or '').strip()
        content = str(payload.get('content') or '').strip()
        if status in ('error', 'failed', 'interrupted') and error_text:
            lines.append('报错：' + _compact_text(error_text, 200))
        elif content:
            excerpt = _first_lines(content, 3)
            if excerpt:
                lines.append(excerpt)
        head = '任务已完成' if status == 'done' else f'任务已结束（{status or "unknown"}）'
        def _consume_after_delivery(delivered: bool) -> None:
            if not delivered:
                return
            try:
                self.db.consume_thread_push_when_done(thread_id)
            except Exception:
                logging.exception('投递成功后消费跑完推送标志失败 (thread_id=%s)', thread_id)

        unified_token = str(payload.get('unified_dedup_token') or '').strip()
        dedup_token = (unified_token or
                       f'remind:done:{thread_id}:{message_id}:{status}')
        ok = self.push_hub.notify_task_event(
            event_type='remind', scope='cloud', target_id=thread_id,
            thread_id=thread_id, thread_title=title,
            title=f'{head}：{title}', body='\n'.join(lines), status=status,
            duration_ms=duration_ms, message_id=message_id,
            dedup_token=dedup_token,
            _on_delivered=_consume_after_delivery)
        return bool(ok)

    # ===================== 接力流转通知 =====================

    def notify_relay_event(self, relay: dict, *, phase: str, detail: str = '',
                           target_title: str = '') -> bool:
        """接力规则触发/阻塞时发送 relay 事件通知（独立 relay: 命名空间去重）。"""
        if not isinstance(relay, dict):
            return False
        relay_id = str(relay.get('id') or '').strip()
        target_id = str(relay.get('target_thread_id') or '').strip()
        phase = str(phase or '').strip()
        if not relay_id or not target_id or not phase:
            return False
        label = _RELAY_PHASE_LABELS.get(phase, phase)
        title = f'接力{label}：{str(target_title).strip() or target_id}'
        body = str(detail or '').strip()
        if not body:
            prompt = str(relay.get('prompt') or '').strip()
            if prompt:
                body = _compact_text(prompt, 200)
            else:
                watch_ids = relay.get('watch_thread_ids')
                if not isinstance(watch_ids, list):
                    try:
                        watch_ids = json.loads(relay.get('watch_thread_ids_json') or '[]')
                    except (TypeError, ValueError):
                        watch_ids = []
                body = f'监听 {len(watch_ids)} 个上游会话，状态：{label}'
        return bool(self.push_hub.notify_task_event(
            event_type='relay', scope='cloud', target_id=target_id,
            thread_id=target_id, thread_title=str(target_title).strip() or target_id,
            title=title, body=body, status=phase, duration_ms=0,
            dedup_token=f'relay:{relay_id}:{phase}'))


def _question_summary(question: dict) -> str:
    """组装提问催办正文：问题摘要与选项列表。"""
    lines: list[str] = []
    message = str(question.get('message') or '').strip()
    if message:
        lines.append(_compact_text(message, 120))
    for entry in question.get('questions') or []:
        if not isinstance(entry, dict):
            continue
        text = str(entry.get('question') or entry.get('header') or '').strip()
        if text:
            lines.append(_compact_text(text, 120))
        options: list[str] = []
        for option in entry.get('options') or []:
            if isinstance(option, dict):
                label = str(option.get('label') or option.get('title')
                            or option.get('value') or '').strip()
            else:
                label = str(option).strip()
            if label:
                options.append(label)
        if options:
            lines.append('选项：' + ' / '.join(options[:6]))
    return '\n'.join(lines) or '引擎正在等待你的回答。'
