"""子代理交互式提问的跨槽、跨进程安全落盘中继队列。

子代理运行在独立进程（甚至另一蓝绿槽位）中，无法直接复用主进程内存中的
interactive_questions 状态。本模块把提问与回答以 JSON 记录落盘到
APP_ROOT/runtime/subagent_questions（遵循 HUB_APP_ROOT 动态路径），
所有写盘均采用「同目录临时文件 + os.replace」原子替换，保证任意时刻
读者读到的都是完整记录；主进程负责冒泡展示并中答回答，子进程同步轮询等待。
"""

from __future__ import annotations

import asyncio
import inspect
import json
import os
import re
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable

try:
    import fcntl
except ImportError:
    fcntl = None
try:
    import msvcrt
except ImportError:
    msvcrt = None

from . import config

# Windows 缺少 fcntl 时用进程内可重入锁串行化文件锁操作。
_PROCESS_FILE_LOCK = threading.RLock()


def _lock_file(handle, *, exclusive: bool = True, nonblocking: bool = False) -> bool:
    """对文件句柄加锁；Windows 无 fcntl 时降级到 msvcrt 与进程内锁。"""
    if fcntl is not None:
        flags = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
        if nonblocking:
            flags |= fcntl.LOCK_NB
        try:
            fcntl.flock(handle.fileno(), flags)
        except BlockingIOError:
            if nonblocking:
                return False
            raise
        return True
    _PROCESS_FILE_LOCK.acquire()
    try:
        if msvcrt is not None:
            handle.seek(0)
            mode = msvcrt.LK_NBLCK if nonblocking else msvcrt.LK_LOCK
            try:
                msvcrt.locking(handle.fileno(), mode, 1)
            except OSError:
                if nonblocking:
                    _PROCESS_FILE_LOCK.release()
                    return False
                raise
        return True
    except BaseException:
        _PROCESS_FILE_LOCK.release()
        raise


def _unlock_file(handle) -> None:
    """释放与 _lock_file 对应的文件锁。"""
    if fcntl is not None:
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        return
    try:
        if msvcrt is not None:
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
    except OSError:
        pass
    finally:
        _PROCESS_FILE_LOCK.release()

# 提问记录 ID 统一前缀与文件名安全校验（防止路径穿越）
QID_PREFIX = "saq_"
_QID_PATTERN = re.compile(r"saq_[A-Za-z0-9_-]{1,80}\Z")

# 记录状态机：pending -> answered / cancelled / expired
STATUS_PENDING = "pending"
STATUS_ANSWERED = "answered"
STATUS_CANCELLED = "cancelled"
STATUS_EXPIRED = "expired"

# 回答动作白名单（cancel 由 cancel_subagent_question 专用通道处理）
_VALID_ACTIONS = ("submit", "skip", "decline")


def default_base_dir() -> Path:
    """默认落盘目录：APP_ROOT/runtime/subagent_questions，动态读取 config.APP_ROOT。"""
    return Path(config.APP_ROOT) / "runtime" / "subagent_questions"


def _resolve_base_dir(base_dir: str | Path | None) -> Path:
    """解析落盘根目录并确保存在；base_dir 参数用于单测隔离。"""
    path = Path(base_dir) if base_dir else default_base_dir()
    path.mkdir(parents=True, exist_ok=True)
    return path


def _atomic_write_json(path: Path, payload: dict) -> None:
    """同目录临时文件 + os.replace 原子写入，跨进程读写安全。"""
    tmp_path = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with open(tmp_path, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    finally:
        # replace 成功后临时文件已不存在；失败时清理残留
        if tmp_path.exists():
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def _record_path(qid: str, base_dir: str | Path | None) -> Path | None:
    """校验 qid 并返回对应记录文件路径；非法 qid 返回 None。"""
    qid = str(qid or "").strip()
    if not _QID_PATTERN.fullmatch(qid):
        return None
    return _resolve_base_dir(base_dir) / f"{qid}.json"


def _storage_guard_path(root: Path) -> Path:
    """锁文件清理协调器；独立文件名确保不会被 *.json / *.lock 扫描误删。"""
    return root / ".subagent_questions.guard"


@contextmanager
def _storage_guard(root: Path, *, exclusive: bool = False):
    """协调锁文件生命周期，避免删除 lock inode 时造成新旧两把锁。

    普通按 qid 操作只持有共享 guard，因此不同 qid 仍可完全并发；清理孤儿锁
    时才持有独占 guard，确保此时没有进程正在打开或等待某个 qid 锁。
    """
    root.mkdir(parents=True, exist_ok=True)
    with open(_storage_guard_path(root), "a+b") as guard_fh:
        _lock_file(guard_fh, exclusive=exclusive)
        try:
            yield
        finally:
            _unlock_file(guard_fh)


@contextmanager
def _question_lock(path: Path):
    """对单条记录执行跨进程互斥 read-modify-write。

    锁文件与 JSON 同目录但使用 .lock 后缀，list/cleanup 的 *.json 扫描不会读取
    它。锁文件必须保留到对应 JSON 删除后，由 cleanup 在独占 guard 下清理，
    否则 os.replace 期间等待者可能锁到旧 inode，破坏互斥性。
    """
    lock_path = path.with_suffix(".lock")
    with _storage_guard(path.parent):
        with open(lock_path, "a+b") as lock_fh:
            _lock_file(lock_fh, exclusive=True)
            try:
                yield
            finally:
                _unlock_file(lock_fh)


def _read_record(path: Path) -> dict | None:
    """读取单条提问记录；文件缺失或内容损坏时返回 None。"""
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _is_expired(record: dict, now: float | None = None) -> bool:
    """判断记录是否已超过 expires_at（0 表示永不过期）。"""
    moment = time.time() if now is None else float(now)
    expires_at = float(record.get("expires_at") or 0.0)
    return expires_at > 0 and moment >= expires_at


def _expire_locked_record(path: Path, record: dict, *, now: float | None = None, force: bool = False) -> dict:
    """调用方已持有 qid 锁；仅把最新 pending 记录迁移为 expired。"""
    if record.get("status") != STATUS_PENDING:
        return record
    if not force and not _is_expired(record, now):
        return record
    expired = dict(record, status=STATUS_EXPIRED)
    _atomic_write_json(path, expired)
    return expired


def _expire_pending_record(
    record: dict,
    base_dir: str | Path | None,
    *,
    now: float | None = None,
    force: bool = False,
) -> dict:
    """持锁重读后尝试过期；若等待锁期间已被回答/取消，返回最新终态。"""
    path = _record_path(str(record.get("id") or ""), base_dir)
    if path is None:
        return record
    with _question_lock(path):
        latest = _read_record(path)
        if latest is None:
            return record
        return _expire_locked_record(path, latest, now=now, force=force)


def _mark_expired_if_due(record: dict, base_dir: str | Path | None) -> dict:
    """pending 且已到期的记录落盘标记为 expired，保证跨进程状态一致。"""
    if record.get("status") != STATUS_PENDING or not _is_expired(record):
        return record
    return _expire_pending_record(record, base_dir)


def create_subagent_question(
    parent_thread_id: str,
    run_id: str,
    questions: list[dict],
    *,
    run_label: str = "",
    engine: str = "",
    timeout_sec: float = 300,
    base_dir: str | Path | None = None,
) -> dict:
    """创建一条子代理提问记录并原子落盘，返回完整记录。

    Args:
        parent_thread_id: 发起冒泡展示的父会话线程 ID。
        run_id: 子代理运行 ID，用于回答中继时定位来源。
        questions: 问题列表（dict），结构兼容 interactive_questions 的问题字段。
        run_label: 子代理运行标签（用于 UI 展示）。
        engine: 子代理使用的引擎标识。
        timeout_sec: 提问有效期（秒），超时后自动判定为 expired。
        base_dir: 落盘目录覆盖参数（单测隔离用）。
    """
    if not isinstance(questions, list) or not questions or not all(isinstance(q, dict) for q in questions):
        raise ValueError("questions 必须为非空的问题字典列表")
    now = time.time()
    record: dict[str, Any] = {
        "id": QID_PREFIX + uuid.uuid4().hex,
        "parent_thread_id": str(parent_thread_id or ""),
        "run_id": str(run_id or ""),
        "run_label": str(run_label or ""),
        "engine": str(engine or ""),
        "questions": [dict(q) for q in questions],
        "status": STATUS_PENDING,
        "created_at": now,
        "expires_at": now + max(0.0, float(timeout_sec)),
        "answer_payload": None,
        "answered_at": None,
    }
    path = _resolve_base_dir(base_dir) / f"{record['id']}.json"
    _atomic_write_json(path, record)
    return record


def get_subagent_question(qid: str, *, base_dir: str | Path | None = None) -> dict | None:
    """按 qid 读取提问记录；不存在或 qid 非法时返回 None。"""
    path = _record_path(qid, base_dir)
    if path is None:
        return None
    return _read_record(path)


def list_pending_subagent_questions(
    parent_thread_id: str = "",
    *,
    now: float | None = None,
    base_dir: str | Path | None = None,
) -> list[dict]:
    """列出待回答提问（可选按父线程过滤），并把已到期项落盘标记为 expired 后剔除。"""
    moment = time.time() if now is None else float(now)
    root = _resolve_base_dir(base_dir)
    records: list[dict] = []
    for path in sorted(root.glob("*.json")):
        record = _read_record(path)
        if not record or record.get("status") != STATUS_PENDING:
            continue
        if parent_thread_id and str(record.get("parent_thread_id") or "") != str(parent_thread_id):
            continue
        expires_at = float(record.get("expires_at") or 0.0)
        if expires_at > 0 and moment >= expires_at:
            # 过期项即时落盘标记，避免其他进程重复判定；内部会持锁重读，
            # 不会用扫描开始时的 pending 快照覆盖并发写入的 answered。
            _expire_pending_record(record, base_dir, now=moment)
            continue
        records.append(record)
    records.sort(key=lambda item: float(item.get("created_at") or 0.0))
    return records


def answer_subagent_question(
    qid: str,
    action: str = "submit",
    answers: dict | None = None,
    note: str = "",
    *,
    base_dir: str | Path | None = None,
) -> dict:
    """中答回答一条子代理提问；记录不存在、已处理或已过期时抛 ValueError。"""
    action = str(action or "").strip().lower() or "submit"
    if action not in _VALID_ACTIONS:
        raise ValueError("不支持的提问应答动作")
    path = _record_path(qid, base_dir)
    if path is None:
        raise ValueError("未找到对应的子代理提问")
    with _question_lock(path):
        record = _read_record(path)
        if record is None:
            raise ValueError("未找到对应的子代理提问")
        if record.get("status") == STATUS_PENDING and _is_expired(record):
            record = _expire_locked_record(path, record)
        if record.get("status") != STATUS_PENDING:
            raise ValueError("该子代理提问已过期或已处理")
        now = time.time()
        record["status"] = STATUS_ANSWERED
        record["answer_payload"] = {
            "action": action,
            "answers": dict(answers) if isinstance(answers, dict) else {},
            "note": str(note or ""),
        }
        record["answered_at"] = now
        _atomic_write_json(path, record)
        return record


def cancel_subagent_question(
    qid: str,
    reason: str = "cancelled",
    *,
    base_dir: str | Path | None = None,
) -> dict | None:
    """取消一条子代理提问；记录不存在返回 None，非 pending 记录原样返回（幂等）。"""
    path = _record_path(qid, base_dir)
    if path is None:
        return None
    with _question_lock(path):
        record = _read_record(path)
        if record is None:
            return None
        if record.get("status") == STATUS_PENDING:
            if _is_expired(record):
                return _expire_locked_record(path, record)
            record["status"] = STATUS_CANCELLED
            record["answer_payload"] = {
                "action": "cancel",
                "answers": {},
                "note": str(reason or "cancelled"),
            }
            record["answered_at"] = time.time()
            _atomic_write_json(path, record)
        return record


def _wait_result_from_record(record: dict) -> dict | None:
    """把提问记录当前状态映射为等待方的即时结果；None 表示需要继续轮询。"""
    status = str(record.get("status") or "")
    if status == STATUS_ANSWERED:
        payload = record.get("answer_payload")
        payload = payload if isinstance(payload, dict) else {}
        return {
            "action": str(payload.get("action") or "submit"),
            "answers": dict(payload.get("answers") or {}),
            "note": str(payload.get("note") or ""),
        }
    if status == STATUS_CANCELLED:
        return {"action": "cancelled", "answers": {}}
    if status == STATUS_EXPIRED:
        return {"action": "timeout", "answers": {}}
    if _is_expired(record):
        # pending 但已超过 expires_at：视为超时
        return {"action": "timeout", "answers": {}}
    return None


def _check_should_cancel(cancel_check: Callable[[], Any] | None) -> bool:
    """安全调用取消检查回调；回调异常一律视为不取消。"""
    if cancel_check is None:
        return False
    try:
        return bool(cancel_check())
    except Exception:
        return False


def wait_for_subagent_answer(
    qid: str,
    *,
    timeout_sec: float = 300,
    poll_interval: float = 0.25,
    cancel_check: Callable[[], Any] | None = None,
    base_dir: str | Path | None = None,
) -> dict:
    """同步轮询等待子代理提问被回答。

    超时或记录过期时把记录标记为 expired 并返回 {'action': 'timeout', 'answers': {}}；
    cancel_check 回调返回真值时协作式取消等待并返回 {'action': 'cancelled', ...}。
    """
    deadline = time.monotonic() + max(0.0, float(timeout_sec))
    interval = max(0.05, float(poll_interval))
    while True:
        record = get_subagent_question(qid, base_dir=base_dir)
        if record is not None:
            record = _mark_expired_if_due(record, base_dir)
            result = _wait_result_from_record(record)
            if result is not None:
                return result
        if _check_should_cancel(cancel_check):
            cancelled = cancel_subagent_question(qid, reason="cancelled_by_waiter", base_dir=base_dir)
            if cancelled is not None:
                result = _wait_result_from_record(cancelled)
                if result is not None:
                    return result
            return {"action": "cancelled", "answers": {}}
        if time.monotonic() >= deadline:
            # 等待超时：持锁重读，仅把仍处 pending 的提问落盘标记为过期。
            record = get_subagent_question(qid, base_dir=base_dir)
            if record is not None:
                record = _expire_pending_record(record, base_dir, force=True)
                result = _wait_result_from_record(record)
                if result is not None:
                    return result
            return {"action": "timeout", "answers": {}}
        time.sleep(interval)


async def async_wait_for_subagent_answer(
    qid: str,
    *,
    timeout_sec: float = 300,
    poll_interval: float = 0.25,
    cancel_check: Callable[[], Any] | None = None,
    base_dir: str | Path | None = None,
) -> dict:
    """asyncio 异步版轮询等待，语义与 wait_for_subagent_answer 完全一致。"""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + max(0.0, float(timeout_sec))
    interval = max(0.05, float(poll_interval))
    while True:
        record = get_subagent_question(qid, base_dir=base_dir)
        if record is not None:
            record = _mark_expired_if_due(record, base_dir)
            result = _wait_result_from_record(record)
            if result is not None:
                return result
        if cancel_check is not None:
            try:
                check_value = cancel_check()
                # 允许传入返回可等待对象的异步检查回调
                if inspect.isawaitable(check_value):
                    check_value = await check_value
                should_cancel = bool(check_value)
            except Exception:
                should_cancel = False
            if should_cancel:
                cancelled = cancel_subagent_question(qid, reason="cancelled_by_waiter", base_dir=base_dir)
                if cancelled is not None:
                    result = _wait_result_from_record(cancelled)
                    if result is not None:
                        return result
                return {"action": "cancelled", "answers": {}}
        if loop.time() >= deadline:
            record = get_subagent_question(qid, base_dir=base_dir)
            if record is not None:
                record = _expire_pending_record(record, base_dir, force=True)
                result = _wait_result_from_record(record)
                if result is not None:
                    return result
            return {"action": "timeout", "answers": {}}
        await asyncio.sleep(interval)


def cleanup_expired_questions(max_age_sec: float = 3600, *, base_dir: str | Path | None = None) -> int:
    """清理已终结（answered/cancelled/expired）且超过保留时长的记录文件，返回删除数量。"""
    now = time.time()
    cutoff = now - max(0.0, float(max_age_sec))
    root = _resolve_base_dir(base_dir)
    removed = 0
    for path in root.glob("*.json"):
        # 删除同样属于 read-modify-write，必须与 answer/cancel/expire 串行。
        with _question_lock(path):
            record = _read_record(path)
            if record is None:
                continue
            record = _expire_locked_record(path, record, now=now)
            if record.get("status") == STATUS_PENDING:
                continue
            terminal_ts = float(
                record.get("answered_at") or record.get("expires_at") or record.get("created_at") or 0.0
            )
            if terminal_ts > 0 and terminal_ts <= cutoff:
                try:
                    os.remove(path)
                    removed += 1
                except OSError:
                    continue
    _cleanup_orphan_locks(root)
    return removed


def _cleanup_orphan_locks(root: Path) -> None:
    """在独占 guard 下删除 JSON 已不存在的锁文件，避免锁 inode 分裂。"""
    with _storage_guard(root, exclusive=True):
        for lock_path in root.glob("*.lock"):
            if lock_path.with_suffix(".json").exists():
                continue
            try:
                with open(lock_path, "a+b") as lock_fh:
                    if not _lock_file(lock_fh, exclusive=True, nonblocking=True):
                        continue
                    try:
                        lock_path.unlink()
                    except FileNotFoundError:
                        pass
                    finally:
                        _unlock_file(lock_fh)
            except OSError:
                continue


def format_question_for_thread_ui(record: dict) -> dict:
    """把子代理提问记录转换为兼容 interactive_questions 前端渲染结构的 payload。

    保留 mode='live'，并附加 source='subagent'、source_run_id、source_label
    等溯源字段，便于前端区分子代理冒泡与主会话原生提问。
    """
    record = record if isinstance(record, dict) else {}
    run_label = str(record.get("run_label") or "")
    run_id = str(record.get("run_id") or "")
    title = f"[子代理] {run_label}" if run_label else "[子代理] 补充信息请求"
    message = str(record.get("message") or "") or (
        f"子代理 {run_label or run_id} 请求补充信息".strip() or "子代理请求补充信息"
    )

    questions: list[dict] = []
    for index, raw in enumerate(record.get("questions") or [], 1):
        if not isinstance(raw, dict):
            continue
        qid = str(raw.get("id") or raw.get("question_id") or f"q{index}")
        options: list[dict] = []
        for raw_option in raw.get("options") or []:
            if isinstance(raw_option, dict):
                value = raw_option.get("value", raw_option.get("label", raw_option.get("title", "")))
                label = str(raw_option.get("label") or raw_option.get("title") or value)
                description = str(raw_option.get("description") or "")
            else:
                value = raw_option
                label = str(raw_option)
                description = ""
            options.append({
                "id": str(value),
                "value": value,
                "label": label,
                "description": description,
                "recommended": False,
            })
        questions.append({
            "id": qid,
            "header": str(raw.get("header") or raw.get("title") or ""),
            "question": str(raw.get("question") or raw.get("prompt") or raw.get("header") or qid),
            "multi_select": bool(raw.get("multi_select") or raw.get("multiSelect")),
            "allow_other": bool(raw.get("allow_other") or raw.get("allowOther")),
            "other_placeholder": str(raw.get("other_placeholder") or raw.get("placeholder") or "其他（请说明）"),
            "is_secret": bool(raw.get("is_secret") or raw.get("isSecret")),
            "required": bool(raw.get("required", True)),
            "input_kind": str(raw.get("input_kind") or ("choice" if options else "text")),
            "options": options,
        })

    return {
        "id": str(record.get("id") or ""),
        "mode": "live",
        "source": "subagent",
        "source_run_id": run_id,
        "source_label": run_label,
        "parent_thread_id": str(record.get("parent_thread_id") or ""),
        "engine": str(record.get("engine") or ""),
        "source_method": "subagent_questions",
        "turn_id": None,
        "message_id": None,
        "title": title,
        "message": message,
        "created_at": record.get("created_at"),
        "expires_at": record.get("expires_at"),
        "status": str(record.get("status") or STATUS_PENDING),
        "allow_skip": True,
        "questions": questions,
    }
