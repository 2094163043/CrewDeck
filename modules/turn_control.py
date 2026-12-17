"""一次运行的追加收件箱。只在运行器所在的事件循环修改，不跨轮转交。"""
import asyncio
import inspect
import json
import os
import re
import signal
import socket
import sys
import tempfile
import time
import uuid
from copy import deepcopy
from importlib import import_module
from pathlib import Path

from .config import DATA_DIR, ENGINE_SPECS


TURN_CTX_FILE_ENV = 'TAILAI_TURN_CTX_FILE'
TURN_TOKEN_ENV = 'TAILAI_TURN_TOKEN'
TURN_ENDED_ENV = 'TAILAI_TURN_ENDED'
TURN_CTX_ENV_KEYS = (
    'TAILAI_THREAD_ID', 'TAILAI_MESSAGE_ID', TURN_TOKEN_ENV, 'TAILAI_PARENT_SUBAGENT_ID', 'TAILAI_SUBAGENT_DEPTH',
    'TAILAI_PARENT_PERMISSION_MODE', 'TAILAI_DEFAULT_SUBAGENT', 'TAILAI_DEFAULT_SUBAGENT_MODEL',
    'TAILAI_DEFAULT_SUBAGENT_EFFORT', 'TAILAI_DEFAULT_SUBAGENT_ACCOUNT', 'TAILAI_DEFAULT_SUBAGENT_TIMEOUT',
    'TAILAI_SUBAGENT_STEP_TIMEOUT', 'TAILAI_SUBAGENT_VERIFY_ROUNDS',
    'TAILAI_DELEGATE_REVIEW_ROUNDS', 'TAILAI_DELEGATE_MAX_PARALLEL', 'TAILAI_SUBAGENT_LOCK_WAIT_SEC',
    'TAILAI_SUBAGENT_ACCOUNT_MAX_CONCURRENCY',
)
TURN_CTX_ENV_KEYS += tuple('CREWDECK_' + key[7:] for key in TURN_CTX_ENV_KEYS if key.startswith('TAILAI_'))


_SUBAGENT_RUN_ID_RE = re.compile(r'^[A-Za-z0-9_-]{1,64}$')


def _atomic_write_json(path: Path, payload: dict) -> None:
    """通过同目录临时文件与原子替换写入 JSON。"""
    fd, temp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            json.dump(payload, stream, ensure_ascii=False)
        os.replace(temp, path)
    finally:
        Path(temp).unlink(missing_ok=True)


class TurnContextFile:
    """一条连接持有一个固定路径，每轮原子替换其中的上下文。"""

    def __init__(self):
        directory = Path(os.getenv('HUB_RUNTIME_DIR') or (DATA_DIR / 'runtime')).resolve() / 'turn_ctx'
        directory.mkdir(parents=True, exist_ok=True)
        self.path = directory / f'turn-{os.getpid()}-{uuid.uuid4().hex}.json'
        self._last_payload: dict | None = None

    def write_from_env(self, env):
        values = {key: str(env.get(key, '')) for key in TURN_CTX_ENV_KEYS}
        # 新回合快照必须恢复活跃状态，不能继承上一轮的结束标记。
        values.pop(TURN_ENDED_ENV, None)
        _atomic_write_json(self.path, values)
        self._last_payload = dict(values)

    def mark_ended(self) -> None:
        """原子标记当前回合已结束，写入失败时不影响主流程。"""
        try:
            if not self.path.exists():
                return
            if isinstance(self._last_payload, dict):
                payload = dict(self._last_payload)
            else:
                payload = json.loads(self.path.read_text(encoding='utf-8'))
            if not isinstance(payload, dict):
                return
            payload[TURN_ENDED_ENV] = '1'
            _atomic_write_json(self.path, payload)
        except Exception:
            pass

    def close(self):
        try:
            self.path.unlink(missing_ok=True)
        except OSError:
            pass


def _subagent_signal_directory(signal_dir: Path | None = None) -> Path:
    if signal_dir is not None:
        return Path(signal_dir)
    return Path(os.getenv('HUB_RUNTIME_DIR') or (DATA_DIR / 'runtime')).resolve() / 'subagent_signals'


def subagent_signal_file_path(run_id: str, signal_dir: Path | None = None) -> Path | None:
    """校验运行标识并返回信号文件路径，非法标识直接拒绝。"""
    if not isinstance(run_id, str) or not _SUBAGENT_RUN_ID_RE.fullmatch(run_id):
        return None
    return _subagent_signal_directory(signal_dir) / f'{run_id}.json'


def write_subagent_abort_signal(run_id: str, reason: str = '', signal_dir: Path | None = None) -> bool:
    """原子合并写入子代理中止信号，供运行中的进程树协同收口。"""
    path = subagent_signal_file_path(run_id, signal_dir)
    if path is None:
        return False
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            existing = json.loads(path.read_text(encoding='utf-8'))
        except (OSError, ValueError, RecursionError):
            existing = {}
        payload = dict(existing) if isinstance(existing, dict) else {}
        note = str(reason or '')
        payload.update(abort_turn=True, checkpoint_stop=True, stop_note=note,
                       abort_reason=note, updated_at=time.time())
        _atomic_write_json(path, payload)
        return True
    except Exception:
        return False


def _read_linux_proc_stat(pid: int) -> tuple[str, int, int, int] | None:
    """读取 Linux 进程状态、父进程、进程组与启动节拍。"""
    try:
        raw = Path(f'/proc/{pid}/stat').read_text(encoding='utf-8', errors='replace')
    except (OSError, UnicodeError):
        return None
    # 进程名可能包含空格与括号，只能从最后一个右括号之后拆分字段。
    comm_end = raw.rfind(')')
    if comm_end < 0:
        return None
    fields = raw[comm_end + 1:].split()
    if len(fields) < 20 or len(fields[0]) != 1:
        return None
    try:
        return fields[0], int(fields[1]), int(fields[2]), int(fields[19])
    except (ValueError, IndexError):
        return None


def _read_linux_proc_cmdline(pid: int) -> str:
    """读取 Linux 进程命令行，并将参数分隔符转换为空格。"""
    try:
        raw = Path(f'/proc/{pid}/cmdline').read_bytes()
    except OSError:
        return ''
    return raw.replace(b'\x00', b' ').decode('utf-8', errors='replace').strip()


def is_standalone_subagent_pid(pid: int, *, expected_start_ticks: int | None = None,
                               expected_host: str = '', runner_mode: str = '',
                               allow_cmdline_tokens: tuple[str, ...] = (
                                   'subagent_harness', 'crewdeck-subagent', 'tailai-subagent')) -> bool:
    """严格识别本机独立子代理进程，拒绝槽进程、复用 PID 与无关进程。"""
    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 1 or pid == os.getpid():
        return False
    host = str(expected_host or '').strip()
    if host and host != socket.gethostname():
        return False
    if str(runner_mode or '').strip().lower() == 'in_process':
        return False
    if sys.platform.startswith('linux'):
        stat_info = _read_linux_proc_stat(pid)
        if stat_info is None or stat_info[0] == 'Z':
            return False
        if expected_start_ticks not in (None, ''):
            if isinstance(expected_start_ticks, bool):
                return False
            try:
                expected_ticks = int(expected_start_ticks)
            except (TypeError, ValueError, OverflowError):
                return False
            if expected_ticks > 0 and expected_ticks != stat_info[3]:
                return False
        cmdline = _read_linux_proc_cmdline(pid)
        if not cmdline:
            return False
        if (('app.py' in cmdline or 'router.py' in cmdline)
                and 'subagent_harness' not in cmdline):
            return False
        tokens = tuple(token for token in allow_cmdline_tokens if isinstance(token, str) and token)
        return any(token in cmdline for token in tokens)
    return True


def collect_descendant_pids(root_pids: set[int]) -> set[int]:
    """扫描 Linux 进程表，收集给定根进程的全部后代 PID。"""
    roots = {pid for pid in root_pids
             if isinstance(pid, int) and not isinstance(pid, bool) and pid > 1 and pid != os.getpid()}
    if not roots or not sys.platform.startswith('linux'):
        return set()
    children: dict[int, set[int]] = {}
    try:
        stat_paths = list(Path('/proc').glob('[0-9]*/stat'))
    except OSError:
        return set()
    for stat_path in stat_paths:
        try:
            pid = int(stat_path.parent.name)
        except ValueError:
            continue
        stat_info = _read_linux_proc_stat(pid)
        if stat_info is not None:
            children.setdefault(stat_info[1], set()).add(pid)
    descendants: set[int] = set()
    seen = set(roots)
    pending = list(roots)
    while pending:
        parent = pending.pop()
        for child in children.get(parent, ()):
            if child in seen:
                continue
            seen.add(child)
            if child <= 1 or child == os.getpid():
                continue
            descendants.add(child)
            pending.append(child)
    return descendants


def _run_stage_metrics(run: dict) -> dict:
    metrics = run.get('stage_metrics') if isinstance(run, dict) else None
    if isinstance(metrics, dict):
        return metrics
    raw = run.get('stage_metrics_json') if isinstance(run, dict) else None
    if isinstance(raw, str):
        try:
            metrics = json.loads(raw)
        except (ValueError, TypeError, RecursionError):
            return {}
        return metrics if isinstance(metrics, dict) else {}
    return {}


def _positive_int(value) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str) and re.fullmatch(r'\d+', value.strip()):
        return int(value.strip())
    return None


def _pid_matches_start(pid: int, start_ticks: int) -> bool:
    stat_info = _read_linux_proc_stat(pid)
    if stat_info is None or stat_info[0] == 'Z':
        return False
    return not start_ticks or start_ticks <= 0 or stat_info[3] == start_ticks


def terminate_subagent_runs_sync(runs: list[dict], *, reason: str = '', grace_seconds: float = 2.0,
                                 signal_dir: Path | None = None,
                                 allow_cmdline_tokens: tuple[str, ...] = (
                                     'subagent_harness', 'crewdeck-subagent', 'tailai-subagent')) -> int:
    """先写中止信号再优雅终止，超时后级联杀掉独立子代理进程树。"""
    prepared = [(run, _run_stage_metrics(run)) for run in runs if isinstance(run, dict)]
    for run, _metrics in prepared:
        run_id = run.get('id')
        if isinstance(run_id, str):
            write_subagent_abort_signal(run_id, reason, signal_dir)

    targets: dict[int, int] = {}
    for _run, metrics in prepared:
        pid = _positive_int(metrics.get('runner_pid'))
        if pid is None:
            continue
        expected_ticks = _positive_int(metrics.get('runner_start_ticks'))
        if not is_standalone_subagent_pid(
                pid, expected_start_ticks=expected_ticks,
                expected_host=str(metrics.get('runner_host') or ''),
                runner_mode=str(metrics.get('runner_mode') or ''),
                allow_cmdline_tokens=allow_cmdline_tokens):
            continue
        stat_info = _read_linux_proc_stat(pid) if sys.platform.startswith('linux') else None
        if sys.platform.startswith('linux') and (stat_info is None or stat_info[0] == 'Z'):
            continue
        actual_ticks = stat_info[3] if stat_info is not None else (expected_ticks or 0)
        if expected_ticks and expected_ticks > 0 and actual_ticks != expected_ticks:
            continue
        targets[pid] = actual_ticks

    initial_descendants = collect_descendant_pids(set(targets))
    descendant_ticks: dict[int, int] = {}
    for pid in initial_descendants:
        stat_info = _read_linux_proc_stat(pid)
        if stat_info is not None and stat_info[0] != 'Z':
            descendant_ticks[pid] = stat_info[3]

    signaled_targets: set[int] = set()
    for pid in targets:
        try:
            os.kill(pid, signal.SIGTERM)
            signaled_targets.add(pid)
        except OSError:
            pass

    try:
        grace = max(0.0, float(grace_seconds))
    except (TypeError, ValueError, OverflowError):
        grace = 0.0
    deadline = time.monotonic() + grace
    live_targets = dict(targets)
    while True:
        live_targets = {pid: ticks for pid, ticks in targets.items() if _pid_matches_start(pid, ticks)}
        live_descendants = {pid for pid, ticks in descendant_ticks.items() if _pid_matches_start(pid, ticks)}
        if not live_targets and not live_descendants:
            return len(signaled_targets)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(0.08, remaining))

    # 目标可能在宽限期内派生新后代，杀进程前重新扫描仍存活的目标。
    latest_descendants = collect_descendant_pids(set(live_targets))
    for pid in latest_descendants:
        if pid in descendant_ticks:
            continue
        stat_info = _read_linux_proc_stat(pid)
        if stat_info is not None and stat_info[0] != 'Z':
            descendant_ticks[pid] = stat_info[3]
    live_descendants = {pid for pid, ticks in descendant_ticks.items() if _pid_matches_start(pid, ticks)}
    kill_pids = set(live_targets) | live_descendants

    # 只补杀由目标或后代持有的独立进程组，避免波及其它进程。
    process_groups: set[int] = set()
    own_group = os.getpgrp()
    for pid in kill_pids:
        stat_info = _read_linux_proc_stat(pid)
        if stat_info is None:
            continue
        pgid = stat_info[2]
        if pgid > 1 and pgid != own_group and pgid in kill_pids:
            process_groups.add(pgid)

    for pid in kill_pids:
        try:
            os.kill(pid, signal.SIGKILL)
            if pid in targets:
                signaled_targets.add(pid)
        except OSError:
            pass
    for pgid in process_groups:
        try:
            os.killpg(pgid, signal.SIGKILL)
            signaled_targets.update(pid for pid in targets if pid in process_groups)
        except OSError:
            pass

    # 给内核一次短暂的退出机会，调用方随后可可靠等待直接子进程。
    kill_deadline = time.monotonic() + 0.5
    while kill_deadline > time.monotonic():
        if not any(_pid_matches_start(pid, ticks) for pid, ticks in targets.items()) and not any(
                _pid_matches_start(pid, descendant_ticks.get(pid, 0)) for pid in live_descendants):
            break
        time.sleep(0.02)
    return len(signaled_targets)


async def terminate_subagent_runs_async(runs: list[dict], *, reason: str = '', grace_seconds: float = 2.0,
                                        signal_dir: Path | None = None) -> int:
    """在线程中执行同步终止逻辑，避免阻塞事件循环。"""
    return await asyncio.to_thread(
        terminate_subagent_runs_sync, runs, reason=reason, grace_seconds=grace_seconds, signal_dir=signal_dir)


def read_turn_context_env(environ=None) -> dict[str, str]:
    env = os.environ if environ is None else environ
    path = env.get('CREWDECK_TURN_CTX_FILE') or env.get(TURN_CTX_FILE_ENV)
    if not path:
        return {}
    try:
        values = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError, RecursionError):
        return {}
    if not isinstance(values, dict):
        return {}
    return {key: values[key] for key in TURN_CTX_ENV_KEYS if isinstance(values.get(key), str)}


def _alt_brand_env_key(key: str) -> str:
    if key.startswith('TAILAI_'):
        return 'CREWDECK_' + key[7:]
    if key.startswith('CREWDECK_'):
        return 'TAILAI_' + key[9:]
    return ''


def get_turn_env(key, default='', environ=None) -> str:
    env = os.environ if environ is None else environ
    ctx = read_turn_context_env(env)
    if key in ctx:
        return ctx[key]
    alt = _alt_brand_env_key(str(key))
    if alt and alt in ctx:
        return ctx[alt]
    if key in env:
        return env[key]
    if alt and alt in env:
        return env[alt]
    return default


def apply_turn_context_to_env(environ=None) -> dict[str, str]:
    env = os.environ if environ is None else environ
    values = read_turn_context_env(env)
    env.update(values)
    return dict(env)


OPENAI_PROTOCOLS = ('openai', 'responses', 'openai-responses')
OPENAI_FAMILY_RE = re.compile(r'^(gpt-|o\d|codex-|chatgpt-)')


def adapter_for(engine):
    # ext:* 是每轮独立启动的通用 ACP/Headless 进程，保持 one-shot：
    # 停止按钮走 stop_event + 进程回收，不冒充支持原生插话的常驻适配器。
    if isinstance(engine, str) and engine.startswith('ext:'):
        return 'one-shot'
    return ENGINE_SPECS.get(engine, {}).get('runtime_adapter', 'one-shot')


async def close_cli_pools():
    """并发关闭各常驻适配器的空闲连接，让在跑轮次继续完成。"""
    async def _close_pool(module_name, function_name):
        # 延迟导入并单独收集异常，确保某个适配器缺失时不阻断其余连接池关闭。
        try:
            module = import_module(f'.{module_name}', __package__)
            await getattr(module, function_name)()
        except Exception as exc:
            return exc

    pools = (
        ('codex_server', 'close_codex_pool'),
        ('agy_acp_server', 'close_agy_pool'),
        ('pi_rpc_server', 'close_pi_pool'),
        ('kimi_acp_server', 'close_kimi_pool'),
        ('dsh_acp_server', 'close_dsh_pool'),
    )
    results = await asyncio.gather(
        *(_close_pool(module_name, function_name) for module_name, function_name in pools),
        return_exceptions=True,
    )
    for result in results:
        if isinstance(result, BaseException):
            raise result


def channel_cli_preference(protocol, model) -> str:
    if protocol == 'anthropic':
        return 'claude'
    if protocol in OPENAI_PROTOCOLS:
        name = str(model or '').strip().lower().rsplit('/', 1)[-1]
        if protocol in ('responses', 'openai-responses') or OPENAI_FAMILY_RE.match(name):
            return 'codex'
        return 'pi'
    raise ValueError('不支持的子代理协议')


class TurnControl:
    def __init__(self, turn_id, adapter, publish, on_steer=None, on_question=None):
        self.id = turn_id
        self.adapter = adapter
        self.publish = publish
        self.on_steer = on_steer
        self.on_question = on_question
        self.items = {}
        self.waiting = []
        self.send_native = None
        self.closed = False
        self._pending_question = None
        self._question_future = None
        self._pending_requests = {}
        self._native_tasks = set()

    @property
    def pending_question(self):
        """返回当前公开提问的深拷贝，避免调用方修改内部状态。"""
        return deepcopy(self._pending_question) if self._pending_question is not None else None

    @property
    def awaiting_input(self):
        """当前是否存在尚未解析的实时提问。"""
        return bool(self._pending_question is not None and self._question_future is not None
                    and not self._question_future.done())

    @property
    def awaiting_permission(self):
        """当前是否存在尚未返回的权限审批反向请求。"""
        return self._pending_requests.get('session/request_permission', 0) > 0

    @property
    def has_pending_requests(self):
        """当前是否存在尚未返回的引擎反向请求。"""
        return any(count > 0 for count in self._pending_requests.values())

    @property
    def native_tasks(self):
        """返回正在调度的原生追加入口任务，供回合循环等待移交。"""
        return tuple(self._native_tasks)

    def begin_request(self, method):
        """登记引擎反向请求，避免等待审批时误报插队成功。"""
        self._pending_requests[method] = self._pending_requests.get(method, 0) + 1

    def end_request(self, method):
        """解除反向请求登记，计数不能低于零。"""
        count = self._pending_requests.get(method, 0)
        if count <= 1:
            self._pending_requests.pop(method, None)
        else:
            self._pending_requests[method] = count - 1

    def open_question(self, payload: dict) -> asyncio.Future:
        """挂起一个实时提问，并返回等待引擎应答的 Future。"""
        loop = asyncio.get_running_loop()
        if self.closed:
            future = loop.create_future()
            future.set_result(dict(action='cancel', answers={}, note=''))
            return future
        if self._question_future is not None and not self._question_future.done():
            self.cancel_pending_question('提问已被新提问替换')
        elif self._question_future is not None:
            self._pending_question = None
            self._question_future = None
        public_payload = deepcopy(payload)
        future = loop.create_future()
        self._pending_question = public_payload
        self._question_future = future
        if callable(self.on_question):
            self.on_question(deepcopy(public_payload), 'opened')
        return future

    def answer_question(self, question_id: str, action: str, answers: dict | None = None,
                        note: str = '') -> dict:
        """回答当前实时提问，并解除等待该提问的引擎任务。"""
        future = self._question_future
        payload = self._pending_question
        if payload is None or future is None or future.done():
            raise KeyError('当前没有等待回答的提问')
        if str(payload.get('id')) != str(question_id):
            raise ValueError('该提问已过期或已处理')
        result = dict(action=action, answers=deepcopy(answers or {}), note=note or '')
        self._pending_question = None
        self._question_future = None
        try:
            if callable(self.on_question):
                self.on_question(None, action)
        finally:
            if not future.done():
                future.set_result(result)
        return result

    def cancel_pending_question(self, reason: str = '本轮已结束') -> bool:
        """安全取消当前提问，保证等待它的引擎任务不会永久阻塞。"""
        future = self._question_future
        payload = self._pending_question
        if payload is None and future is None:
            return False
        result = dict(action='cancel', answers={}, note='', reason=reason)
        self._pending_question = None
        self._question_future = None
        try:
            if callable(self.on_question):
                self.on_question(None, 'cancel')
        finally:
            if future is not None and not future.done():
                future.set_result(result)
        return True

    @property
    def supports_steer(self):
        return self.adapter != 'one-shot'

    @property
    def supports_interrupt(self):
        return not self.closed and not self.supports_steer

    @property
    def running_input_mode(self):
        if self.closed:
            return None
        return 'steer' if self.supports_steer else 'interrupt'

    def submit(self, key, text, attachments):
        if key in self.items:
            if self.items[key]['text'] != text:
                raise ValueError('重复的追加请求标识')
            return self.items[key]
        if self.closed or not self.supports_steer:
            raise RuntimeError('当前轮已结束或不接受追加，请选择排队发送')
        if len(self.waiting) >= 32:
            raise RuntimeError('等待接收的追加过多，请稍后发送')
        item = dict(id=key, text=text, attachments=attachments, status='waiting',
                    created_at=round(time.time(), 3))
        self.items[key] = item
        self.waiting.append(key)
        # 先让活跃累加器落下精确时序锚点，再广播并持久化追加指令。
        if callable(self.on_steer):
            self.on_steer(item)
        self.changed()
        if self.send_native:
            self.flush_native()
        return self.items[key]

    def changed(self):
        self.publish(deepcopy(list(self.items.values())))

    def take(self):
        keys, self.waiting = self.waiting, []
        return [self.items[k] for k in keys]

    async def _run_native(self, item, awaitable):
        """消费异步 steer 的结果，同步或异步异常都回执为失败。"""
        try:
            await awaitable
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self.resolve(item, str(exc))

    def _native_done(self, task):
        """回收任务并检索任何漏网异常，避免事件循环打印未处理告警。"""
        self._native_tasks.discard(task)
        if not task.cancelled():
            task.exception()

    def flush_native(self):
        for item in self.take():
            try:
                value = self.send_native(item)
            except Exception as exc:
                self.resolve(item, str(exc))
                continue
            if inspect.isawaitable(value):
                task = asyncio.ensure_future(self._run_native(item, value))
                self._native_tasks.add(task)
                task.add_done_callback(self._native_done)

    def resolve(self, item, error=None):
        if item['status'] == 'waiting':
            item['status'] = 'accepted' if error is None else 'failed'
            if error is not None:
                item['error'] = error or '引擎拒绝追加'
            self.changed()
        elif error is not None and item['status'] == 'accepted':
            # 移交确认后仍可能收到该 prompt 的延迟拒绝，必须把已接受回执改成失败。
            item.update(status='failed', error=error or '引擎拒绝追加')
            self.changed()

    def close(self, reason='当前轮已结束，引擎未确认追加'):
        self.closed = True
        self.cancel_pending_question(reason)
        self.send_native = None
        self.waiting.clear()
        for task in list(self._native_tasks):
            if not task.done():
                task.cancel()
        changed = False
        for item in self.items.values():
            if item['status'] == 'waiting':
                item.update(status='failed', error=reason)
                changed = True
        if changed:
            self.changed()


def instruction_text(item):
    paths = ['.tailai_uploads/' + a['rel_path'] for a in item['attachments']]
    return '\n'.join([item['text'], *paths])
