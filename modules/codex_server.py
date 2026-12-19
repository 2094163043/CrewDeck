"""主会话的 App Server 标准输入输出适配器；子代理仍使用 exec。"""
import asyncio
import json
import logging
import time
from collections import deque
from contextlib import asynccontextmanager
from dataclasses import dataclass

from .attachments import image_paths
from . import cli_platform
from . import config as hub_config
from .acp_runtime import (
    IdlePool, POOL_COORDINATOR, PoolAdapterSpec, PoolCapacityError, TITLE_CONNECTIONS,
    _record_conn_turn_token, _run_with_stop, hash_pool_key, prewarm_with_spec,
    register_connection_pid, register_pool_adapter, terminate_process_group,
    unregister_connection_pid,
)
from .interactive_questions import (
    build_codex_elicitation_result, build_codex_user_input_result,
    normalize_codex_elicitation, normalize_codex_user_input,
)
from .turn_control import TURN_CTX_FILE_ENV, TurnContextFile, instruction_text

# 每个 (binary, workspace, 环境指纹) 分组最多保留的空闲进程数与空闲回收秒数。
_POOL_MAX_IDLE = 3
_POOL_IDLE_SECONDS = hub_config.CLI_POOL_IDLE_SECONDS
# 参与环境指纹的键：换账号、换 HOME 或换代理出口时必须拆成不同分组，避免串号。
_POOL_ENV_KEYS = (
    'HOME', 'CODEX_HOME', 'TAILAI_ENGINE_ACCOUNTS', 'TAILAI_GATEWAY_REV', 'TAILAI_DEFAULT_SUBAGENT_ACCOUNT',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
)


class _SetupFailed(Exception):
    """借用的温热连接在握手阶段失效，外层据此销毁并新建连接重试一次。"""


class _CodexConnection:
    """封装一条 app-server 会话；同一进程可连续执行多个原生轮次。"""

    def __init__(self, proc, turn_ctx=None):
        self.turn_ctx: TurnContextFile | None = turn_ctx
        self.proc = proc
        self.serial = 0
        self.diagnostics = deque(maxlen=4)
        self.alive = True
        self.allow_interactive_requests = False
        self._closed = False
        self.thread_id = ''
        self.active_turn_id = ''
        self.used_turn_tokens: set[str] = set()
        self._reusable_override = None
        self._stop_reusable = False
        self._title_echo = {}
        self._title_requests = set()
        register_connection_pid(self, getattr(proc, 'pid', None))
        TITLE_CONNECTIONS.register(self)
        self._stderr_task = asyncio.create_task(self._drain_stderr())

    def refresh_turn_context(self, env):
        _record_conn_turn_token(self, env)
        if self.turn_ctx is not None:
            self.turn_ctx.write_from_env(env)

    async def _drain_stderr(self):
        try:
            while chunk := await self.proc.stderr.read(2048):
                self.diagnostics.append(chunk.decode(errors='replace'))
        except (asyncio.CancelledError, ValueError, AttributeError):
            pass

    def write(self, message):
        if not self.alive or self._closed:
            raise RuntimeError('App Server 连接已关闭')
        try:
            self.proc.stdin.write(json.dumps(message, ensure_ascii=False).encode() + b'\n')
        except (BrokenPipeError, ConnectionResetError, RuntimeError, ValueError) as exc:
            self.alive = False
            raise RuntimeError('App Server 连接已关闭') from exc

    def request(self, method, params):
        self.serial += 1
        self.write(dict(method=method, params=params, id=self.serial))
        return self.serial

    async def read(self):
        line = await self.proc.stdout.readline()
        if not line:
            self.alive = False
            raise RuntimeError('App Server 连接已关闭：' + ''.join(self.diagnostics)[-600:])
        try:
            message = json.loads(line)
        except ValueError as exc:
            self.alive = False
            raise RuntimeError('App Server 返回了无法解析的数据') from exc
        if 'method' in message and 'id' in message:
            if (self.allow_interactive_requests
                    and message.get('method') in ('item/tool/requestUserInput', 'mcpServer/elicitation/request')):
                # 握手和探测阶段仍拒绝未知请求，本轮运行时才放行原生提问。
                return message
            self.write(dict(id=message['id'], error=dict(code=-32601, message='工作台不支持此交互请求')))
        return message

    async def handshake(self, method, params, early=None):
        key = self.request(method, params)
        async with asyncio.timeout(40):
            while True:
                msg = await self.read()
                if msg.get('id') == key and 'method' not in msg:
                    if 'error' in msg:
                        raise RuntimeError(str(msg['error'].get('message') or method))
                    return msg['result']
                if early is not None and 'params' in msg:
                    early.append(msg)

    async def initialize(self):
        await self.handshake('initialize', dict(clientInfo=dict(name='tailai', title='CrewDeck', version='1.0'), capabilities={}))
        self.write(dict(method='initialized'))

    @property
    def reusable(self):
        if self._reusable_override is not None:
            return bool(self._reusable_override) and self.alive and not self._closed and self.proc.returncode is None
        return self.alive and not self._closed and self.proc.returncode is None

    @reusable.setter
    def reusable(self, value):
        if not value:
            self._reusable_override = False
        elif self.alive and not self._closed and self.proc.returncode is None:
            self._reusable_override = True
        else:
            self._reusable_override = False

    def cancel(self):
        """协议内取消当前 turn；供 S5 停止流程优先触发。"""
        if self.thread_id and self.active_turn_id:
            try:
                self.request('turn/interrupt', dict(threadId=self.thread_id, turnId=self.active_turn_id))
            except (OSError, ValueError, RuntimeError):
                pass

    def mark_ended(self):
        """供公共连接池结束连接时同步摘除标题注册，实际回收仍由 aclose 完成。"""
        self.alive = False
        _ACTIVE_CONNECTIONS.discard(self)
        TITLE_CONNECTIONS.unregister(self)

    async def aclose(self):
        if self._closed:
            return
        self._closed = True
        unregister_connection_pid(self)
        _ACTIVE_CONNECTIONS.discard(self)
        TITLE_CONNECTIONS.unregister(self)
        try:
            await self._close_process()
        finally:
            if self.turn_ctx is not None:
                self.turn_ctx.close()
            if self._stderr_task is not None:
                self._stderr_task.cancel()
                await asyncio.gather(self._stderr_task, return_exceptions=True)

    async def _close_process(self):
        self.alive = False
        # 公共实现负责 EOF、进程组 TERM/KILL 与退出码回收。
        await terminate_process_group(self.proc, grace=2.0, term_timeout=0.2, drain_stdout=False)


# 键为 (binary, workspace, 环境指纹)，公共连接池按事件循环隔离空闲连接。
_POOL = IdlePool(_POOL_MAX_IDLE, _POOL_IDLE_SECONDS)
# 包含运行中与温热池内的连接，供标题异步回写定位；关闭连接时移除。
_ACTIVE_CONNECTIONS: set[_CodexConnection] = set()
# Codex app-server model/list 轻量缓存：避免每次刷新频繁拉起进程。
_CODEX_MODEL_CACHE: dict[tuple[str, str, str], tuple[float, list[dict]]] = {}
_CODEX_MODEL_CACHE_TTL = 300.0
# Codex 0.175 实测对 ultra 会静默压档（压成 xhigh 或 medium），仅向前端放行可靠透传的档位。
_CODEX_EFFORT_ORDER = ('minimal', 'low', 'medium', 'high', 'xhigh', 'max')
# 真实连接按对象身份哈希；不可哈希的测试替身用 id 计数，且 strongref 防止 id 复用。
_UNHASHABLE_BORROWED: dict[int, object] = {}


def parse_codex_model_list(rows) -> list[dict]:
    """解析 codex app-server model/list 返回的模型列表与单模型思考深度。"""
    if not isinstance(rows, list):
        return []
    result: list[dict] = []
    seen: set[str] = set()
    for item in rows:
        if not isinstance(item, dict) or item.get('hidden') is True:
            continue
        model_id = str(item.get('id') or item.get('model') or '').strip()
        if not model_id or model_id in seen:
            continue
        seen.add(model_id)
        label = str(item.get('displayName') or item.get('name') or model_id).strip() or model_id
        raw_efforts = item.get('supportedReasoningEfforts')
        entry: dict = {'id': model_id, 'label': label}
        if isinstance(raw_efforts, list):
            allowed = set()
            for row in raw_efforts:
                val = row.get('reasoningEffort') or row.get('effort') if isinstance(row, dict) else row
                if isinstance(val, str) and val.strip():
                    allowed.add(val.strip().lower())
            levels = [lvl for lvl in _CODEX_EFFORT_ORDER if lvl in allowed]
            entry['efforts'] = ['', *levels]
        result.append(entry)
    return result


async def discover_codex_models(binary: str, env: dict, preexec, workspace: str, *,
                                force: bool = False, timeout: float = 6.0) -> list[dict]:
    """通过 codex app-server model/list 探测当前账号可用模型及单模型思考深度。"""
    if not binary:
        return []
    cache_key = (str(binary), str(env.get('HOME', '')), str(env.get('CODEX_HOME', '')))
    now = time.monotonic()
    cached = _CODEX_MODEL_CACHE.get(cache_key)
    if not force and cached is not None and now - cached[0] < _CODEX_MODEL_CACHE_TTL:
        return [dict(item, **({'efforts': list(item['efforts'])} if 'efforts' in item else {})) for item in cached[1]]
    conn = None
    try:
        async with asyncio.timeout(timeout):
            proc = await _spawn(binary, env, preexec, workspace)
            conn = _CodexConnection(proc)
            await conn.initialize()
            reply = await conn.handshake('model/list', {'includeHidden': False})
            rows = reply.get('data') or reply.get('models') or [] if isinstance(reply, dict) else []
            parsed = parse_codex_model_list(rows)
            if parsed:
                _CODEX_MODEL_CACHE[cache_key] = (now, parsed)
                return [dict(item, **({'efforts': list(item['efforts'])} if 'efforts' in item else {})) for item in parsed]
    except Exception:
        pass
    finally:
        if conn is not None:
            try:
                await conn.aclose()
            except Exception:
                pass
    return [dict(item, **({'efforts': list(item['efforts'])} if 'efforts' in item else {})) for item in cached[1]] if cached else []


def _pool_key(binary, workspace, env, permission='auto'):
    """S4：池键只保留包含权限模式的 SHA-256 哈希，不保存代理 URL 或 env 明文。"""
    fingerprint = {key: str(env.get(key, '')) for key in _POOL_ENV_KEYS}
    return hash_pool_key(str(binary), str(workspace), str(permission or 'auto'), fingerprint)


async def _spawn(binary, env, preexec, workspace):
    return await asyncio.create_subprocess_exec(
        *cli_platform.prepare_subprocess_command([binary, 'app-server', '--listen', 'stdio://'], env=env),
        cwd=workspace, env=env,
        **({} if cli_platform.is_windows_platform() else {'preexec_fn': preexec}),
        limit=16 * 1024 * 1024, **cli_platform.subprocess_kwargs(),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )


async def _open_fresh(binary, env, preexec, workspace):
    """新建一条已完成 initialize 握手的连接；失败时确保子进程被回收。"""
    turn_ctx = TurnContextFile()
    try:
        turn_ctx.write_from_env(env)
        spawn_env = {**env, TURN_CTX_FILE_ENV: str(turn_ctx.path)}
        proc = await _spawn(binary, spawn_env, preexec, workspace)
        conn = _CodexConnection(proc, turn_ctx)
        _record_conn_turn_token(conn, env)
    except BaseException:
        turn_ctx.close()
        raise
    try:
        await conn.initialize()
    except BaseException:
        await conn.aclose()
        raise
    return conn


async def _open_tracked(binary, env, preexec, workspace):
    """新建运行连接：启动期间占 starting，打开后转为 borrowed 计入全局容量。"""
    token = await POOL_COORDINATOR.reserve_starting(kind='run')
    try:
        conn = await _open_fresh(binary, env, preexec, workspace)
    finally:
        POOL_COORDINATOR.release_starting(token)
    try:
        _track_borrowed(conn)
    except BaseException:
        try:
            await conn.aclose()
        except Exception:
            pass
        raise
    return conn


async def _pool_take(key, binary, env, preexec, workspace):
    """优先借用同事件循环、仍存活的已 initialize 连接；否则计入容量限制新建。"""
    conn = await _POOL.take(key)
    if conn is not None:
        return conn
    return await _open_tracked(binary, env, preexec, workspace)


def _is_hashable(value):
    try:
        hash(value)
    except TypeError:
        return False
    return True


def _track_borrowed(conn):
    if _is_hashable(conn):
        _POOL.track_borrowed(conn)
        return
    key = id(conn)
    _UNHASHABLE_BORROWED[key] = conn
    try:
        _POOL.track_borrowed(key)
    except BaseException:
        _UNHASHABLE_BORROWED.pop(key, None)
        raise


def _release_borrowed(conn):
    """IdlePool 是 borrowed 计数的所有者；对应公共池的 untrack_borrowed 契约。"""
    if _is_hashable(conn):
        _POOL.untrack_borrowed(conn)
        return
    key = id(conn)
    if _UNHASHABLE_BORROWED.get(key) is conn:
        _UNHASHABLE_BORROWED.pop(key, None)
        _POOL.untrack_borrowed(key)


async def _close_borrowed(conn):
    try:
        await conn.aclose()
    finally:
        _release_borrowed(conn)


async def _pool_put(key, conn):
    """归还健康连接；已断开或被外部信号杀死的连接直接销毁，不再入池。"""
    if not _is_hashable(conn):
        # 空闲池以连接对象为键；不可哈希替身只参与运行计数，不参与复用。
        await _close_borrowed(conn)
        return
    try:
        await _POOL.put(key, conn)
    finally:
        _release_borrowed(conn)


async def close_codex_pool():
    """关闭所有空闲温热连接；停止或切号后可安全调用。"""
    await _POOL.close()


@asynccontextmanager
async def _connection(binary, env, preexec, workspace, register):
    conn = await _open_tracked(binary, env, preexec, workspace)
    try:
        register(conn.proc)
        yield conn
    finally:
        await _close_borrowed(conn)


def compact_text(data):
    for key in ('summary', 'text', 'text_delta', 'content'):
        value = data.get(key)
        if isinstance(value, str) and value:
            return value
        if isinstance(value, list):
            text = '\n'.join(item['text'] for item in value if isinstance(item, dict) and isinstance(item.get('text'), str))
            if text:
                return text
    return ''


async def compact_codex_thread(*, binary, env, preexec, workspace, session_id, register, on_status=None) -> tuple[str, str]:
    try:
        async with asyncio.timeout(85), _connection(binary, env, preexec, workspace, register) as conn:
            resumed = await conn.handshake('thread/resume', dict(threadId=session_id, cwd=workspace))
            thread = resumed['thread']['id']
            early = deque()
            await conn.handshake('thread/compact/start', dict(threadId=thread), early)
            summary = ''
            while True:
                event = early.popleft() if early else await conn.read()
                params = event.get('params') or {}
                if params.get('threadId') != thread:
                    continue
                method, item = event.get('method'), params.get('item') or {}
                if method == 'thread/compacted':
                    return thread, compact_text(params) or summary
                if method in ('item/started', 'item/completed') and item.get('type') == 'contextCompaction':
                    summary = compact_text(item) or compact_text(params) or summary
                    if method == 'item/completed':
                        return thread, summary
                    if on_status:
                        on_status('正在压缩上下文')
                if event.get('method') == 'turn/completed':
                    if params['turn']['status'] != 'completed':
                        raise RuntimeError('原生压缩未完成')
                    return thread, summary
    except (OSError, ValueError, KeyError, TypeError, TimeoutError) as exc:
        raise RuntimeError('原生压缩超时或协议异常') from exc


@dataclass
class _TextItem:
    phase: str | None = None
    text: str = ''
    archived: bool = False
    streamed: bool = False
    first_ts_ms: int | None = None

    @property
    def in_thinking(self):
        return self.archived or self.phase in ('reasoning', 'commentary')


class _TurnText:
    """按首次出现顺序保存文本项，阶段补报或完成帧只更新原项。"""

    def __init__(self, acc):
        self.acc = acc
        self.items: dict[str, _TextItem] = {}
        self.trace_positions: dict[str, int] = {}
        self._item_order: dict[str, int] = {}
        self._trace_orders: dict[int, int] = {}
        self._order_seq = 0
        self._tool_cursor = 0
        self.thinking_prefix = acc.thinking
        self.archive_start = len(acc._archived_parts)

    def archive_legacy(self, before=None):
        moved = False
        for key, part in self.items.items():
            if key == before:
                break
            if part.phase is None and part.text and not part.archived:
                part.archived = True
                self._trace_text(key, part)
                moved = True
        return moved

    def _next_order(self):
        self._order_seq += 1
        return self._order_seq

    def _sync_tool_orders(self):
        # 工具与插话由累加器插入；首次同步时补上它们在统一时间线中的次序。
        for entry in self.acc.trace_stream[self._tool_cursor:]:
            if entry.get('kind') in ('tool', 'steer'):
                self._trace_orders[id(entry)] = self._next_order()
        self._tool_cursor = len(self.acc.trace_stream)

    def _trace_text(self, key, part):
        """按文本项首次出现位置创建或更新轨迹，保持与工具的真实交错。"""
        self._sync_tool_orders()
        position = self.trace_positions.get(key)
        created = position is None
        if created:
            order = self._item_order[key]
            position = len(self.acc.trace_stream)
            for index, entry in enumerate(self.acc.trace_stream):
                entry_order = self._trace_orders.get(id(entry), order + 1)
                if entry_order > order:
                    position = index
                    break
            self._trace_seq_entry(key, part, position)
            for other_key, other_position in list(self.trace_positions.items()):
                if other_position >= position:
                    self.trace_positions[other_key] = other_position + 1
            self.trace_positions[key] = position
        entry = self.acc.trace_stream[position]
        # 迟到 phase 只调整原项类型，首次出现时间与身份始终保持稳定。
        first_ts_ms = part.first_ts_ms
        if first_ts_ms is None:
            first_ts_ms = entry.get('first_ts_ms', entry.get('ts_ms'))
        if type(first_ts_ms) is not int or first_ts_ms < 0:
            first_ts_ms = self.acc._trace_elapsed_ms()
        entry['first_ts_ms'] = first_ts_ms
        entry['ts_ms'] = first_ts_ms
        if part.in_thinking:
            kind = 'thinking' if part.phase == 'reasoning' else 'commentary'
            if entry.get('kind') != kind:
                self.acc._settle_active_thinking()
                entry['kind'] = kind
                entry['duration_ms'] = 0
            entry['text'] = part.text
            entry['item_id'] = key
            if kind == 'thinking':
                # 迟到补报只更新旧段文本；仅新段或当前活跃段允许刷新耗时。
                if created or self.acc._active_think_entry is entry:
                    self.acc._activate_thinking_entry(entry)
            else:
                self.acc._settle_active_thinking()

    def _trace_seq_entry(self, key, part, position):
        self.acc._trace_seq += 1
        kind = 'thinking' if part.phase == 'reasoning' else 'commentary'
        first_ts_ms = part.first_ts_ms if part.first_ts_ms is not None else self.acc._trace_elapsed_ms()
        entry = {'kind': kind, 'id': f'th_{self.acc._trace_seq}' if kind == 'thinking' else f'c_{self.acc._trace_seq}',
                 'text': part.text, 'ts_ms': first_ts_ms, 'first_ts_ms': first_ts_ms,
                 'duration_ms': 0, 'item_id': key}
        self.acc.trace_stream.insert(position, entry)
        # 前插会移动尚未同步的工具，游标同步后移，避免同一工具被重复编号。
        if position < self._tool_cursor:
            self._tool_cursor += 1
        self._trace_orders[id(entry)] = self._item_order[key]

    def publish(self, *, body=True, thinking=True):
        changed = False
        if thinking:
            thoughts = [self.thinking_prefix] if self.thinking_prefix else []
            archived = []
            for part in self.items.values():
                if part.in_thinking and part.text:
                    thoughts.append(part.text)
                    if part.archived and (text := part.text.strip()):
                        archived.append(text)
            self.acc._archived_parts[self.archive_start:] = archived
            text = '\n\n'.join(thoughts)
            if self.acc.thinking != text:
                self.acc.thinking = text
                changed = True
        if body:
            text = '\n\n'.join(p.text for p in self.items.values() if p.text and not p.in_thinking)
            if self.acc.content != text:
                self.acc.content = text
                changed = True
        return changed

    @staticmethod
    def _is_compatible_shorter_text(current: str, incoming: str) -> bool:
        # 空白规范化后的前缀仍视为兼容；更短且改写正文的完成帧不能覆盖流式成果。
        current_normalized = ''.join(current.split())
        incoming_normalized = ''.join(incoming.split())
        return not incoming_normalized or current_normalized.startswith(incoming_normalized)

    def update(self, key, phase, text, *, append=False):
        # 新消息即划定旧协议正文的边界；推理本身仍可与上一条消息交错。
        moved = False
        first_seen = key not in self.items
        first_ts_ms = self.acc._trace_elapsed_ms() if first_seen else None
        if first_seen:
            # 先为期间到达的工具分配序号，再分配新文本项，确保二者严格有序。
            self._sync_tool_orders()
        if phase == 'final_answer' or (phase != 'reasoning' and key not in self.items):
            moved = self.archive_legacy(before=key)
        part = self.items.setdefault(key, _TextItem())
        if part.first_ts_ms is None:
            part.first_ts_ms = first_ts_ms if first_ts_ms is not None else self.acc._trace_elapsed_ms()
        if key not in self._item_order:
            self._item_order[key] = self._next_order()
        was_thinking = part.in_thinking
        if phase is not None:
            if phase == 'commentary' and part.phase is None and part.text:
                part.archived = True
            elif phase in ('partial_answer', 'final_answer'):
                part.archived = False
            part.phase = phase
        if text:
            if append:
                part.text = part.text + text
                part.streamed = True
            else:
                if (part.in_thinking and part.streamed and part.text
                        and len(text) < len(part.text)
                        and not self._is_compatible_shorter_text(part.text, text)):
                    text = part.text
                part.text = text
        elif append:
            part.streamed = True
        if part.in_thinking:
            self._trace_text(key, part)
        return self.publish(body=moved or not (was_thinking and part.in_thinking),
                            thinking=moved or was_thinking or part.in_thinking)


async def sync_title_to_codex_async(db, thread_id, title):
    """非阻塞回写已绑定且仍活跃的 Codex 连接；失败只记警告。"""
    from .thread_titles import is_polluted_native_title
    if is_polluted_native_title(title):
        return False
    try:
        thread = db.get_thread(thread_id) or {}
        sessions = thread.get('engine_sessions') or {}
        ids = {str((value or {}).get('session_id') or '') if isinstance(value, dict) else str(value or '')
               for key, value in sessions.items() if str(key).startswith('codex')}
        ids.discard('')
        sent = False
        for conn in list(_ACTIVE_CONNECTIONS):
            if conn.thread_id not in ids or not conn.reusable:
                continue
            if conn._title_echo.get(conn.thread_id) == title:
                continue
            # 先登记再写 IO，原生通知即使同步到达也会被识别为回声。
            conn._title_echo[conn.thread_id] = title
            try:
                key = conn.request('thread/name/set', dict(threadId=conn.thread_id, name=title))
            except Exception:
                conn._title_echo.pop(conn.thread_id, None)
                raise
            conn._title_requests.add(key)
            sent = True
        return sent
    except Exception as exc:
        logging.getLogger(__name__).warning('Codex 标题回写失败 thread_id=%s reason=%s',
                                           thread_id, type(exc).__name__)
        return False


async def run_codex_server(*, binary, env, preexec, workspace, prompt, model, effort, permission,
                           resume, attachments, control, acc, progress, register, native_slash: bool = False,
                           reuse_pool: bool = False, system_rules='', on_title=None, stop_event=None):
    """执行一轮原生 app-server 会话；reuse_pool=True 时优先复用温热连接。"""
    turn = None

    def inputs(text, files):
        return [dict(type='text', text=text), *(dict(type='localImage', path=str(p)) for p, _ in image_paths(workspace, files))]

    async def session(conn):
        nonlocal turn
        pending = {}
        texts = _TurnText(acc)
        thread = ''
        turn_prompt = prompt

        def tool_snapshot(key):
            index = acc._tool_index.get(key)
            return acc.tool_events[index].copy() if index is not None else None

        def update_tool(key, title, *, plan_update=False, **fields):
            previous = tool_snapshot(key)
            archived = False
            if (previous is None or plan_update) and texts.archive_legacy():
                archived = texts.publish()
            tool = acc.upsert_tool(key, title, **fields)
            return archived or tool != previous

        def record_compaction(data, done):
            previous = acc.compact_summary, tool_snapshot('context-compaction')
            acc.record_compaction(data, done)
            if previous != (acc.compact_summary, tool_snapshot('context-compaction')):
                progress()

        def steer(item):
            # 追加一经提交就落锚点，后续 reasoning/commentary 会排到该节点之后。
            acc.record_steer(item)
            key = conn.request('turn/steer', dict(threadId=thread, expectedTurnId=turn,
                                                  input=inputs(instruction_text(item), item['attachments'])))
            pending[key] = item

        # 握手阶段失败时抛 _SetupFailed，外层可在“借用连接”场景下换新连接重试一次。
        try:
            opts = dict(cwd=workspace, approvalPolicy='never', sandbox='read-only' if permission == 'plan' else 'danger-full-access')
            if model:
                opts['model'] = model
            if resume:
                opts['threadId'] = resume
            if system_rules:
                # 独立开发者指令通道；续聊指纹未变时调用方传空串，不重复注入。
                opts['developerInstructions'] = system_rules
            try:
                reply = await conn.handshake('thread/resume' if resume else 'thread/start', opts)
            except (RuntimeError, OSError, ValueError, TimeoutError, KeyError):
                if not system_rules:
                    raise
                # 旧版 app-server 不支持该字段时安全退回独立用户段。
                # 构造新字典，避免修改调用方已记录的请求快照。
                opts = {key: value for key, value in opts.items() if key != 'developerInstructions'}
                reply = await conn.handshake('thread/resume' if resume else 'thread/start', opts)
                turn_prompt = f'<workspace-rules>\n{system_rules}\n</workspace-rules>\n\n' + turn_prompt
            thread = acc.session_id = reply['thread']['id']
            conn.thread_id = thread
            conn.active_turn_id = ''
            args = dict(threadId=thread, input=inputs(turn_prompt, attachments))
            if effort:
                args['effort'] = effort
            early = deque()
            words = turn_prompt.split(None, 1)
            if native_slash or words[:1] == ['/review']:
                instructions = (words[1] if len(words) > 1 else '') if words[:1] == ['/review'] else turn_prompt
                target = dict(type='custom', instructions=instructions) if instructions else dict(type='uncommittedChanges')
                reply = await conn.handshake('review/start', dict(threadId=thread, target=target, delivery='inline'), early)
            else:
                reply = await conn.handshake('turn/start', args, early)
            turn = reply['turn']['id']
            conn.active_turn_id = str(turn or '')
            control.send_native = steer
            control.flush_native()
        except (RuntimeError, OSError, ValueError, TimeoutError, KeyError) as exc:
            raise _SetupFailed(str(exc) or 'App Server 握手超时') from exc

        # 只有显式提供提问回调且控制对象支持挂起时，才启用实时交互请求。
        interactive = callable(getattr(control, 'on_question', None)) and hasattr(control, 'open_question')
        pending_questions: set[asyncio.Task] = set()

        async def handle_question(msg):
            method = msg.get('method')
            if method == 'item/tool/requestUserInput':
                payload, wire_meta = normalize_codex_user_input(
                    msg.get('params') or {}, turn_id=control.id, message_id=control.id,
                )
                build_result = build_codex_user_input_result
            else:
                payload, wire_meta = normalize_codex_elicitation(
                    msg.get('params') or {}, turn_id=control.id, message_id=control.id,
                )
                build_result = build_codex_elicitation_result
            answer_event = await control.open_question(payload)
            result = build_result(
                wire_meta, action=answer_event.get('action', 'cancel'),
                answers=answer_event.get('answers'), note=answer_event.get('note', ''),
            )
            if conn.reusable:
                try:
                    conn.write(dict(id=msg['id'], result=result))
                except (OSError, ValueError, RuntimeError):
                    # 作答期间连接可能关闭，由主循环统一感知并结束本轮。
                    pass

        def start_question(msg):
            if not interactive or 'id' not in msg:
                return
            task = asyncio.create_task(handle_question(msg))
            pending_questions.add(task)
            task.add_done_callback(pending_questions.discard)

        def reject_question(msg):
            if conn.reusable:
                try:
                    conn.write(dict(id=msg['id'], error=dict(code=-32601, message='工作台不支持此交互请求')))
                except (OSError, ValueError, RuntimeError):
                    pass

        conn.allow_interactive_requests = interactive
        try:
            while True:
                msg = early.popleft() if early else await conn.read()
                if 'method' not in msg and msg.get('id') in conn._title_requests:
                    conn._title_requests.discard(msg['id'])
                    continue
                if 'method' not in msg and msg.get('id') in pending:
                    item = pending.pop(msg['id'])
                    confirmed = (msg.get('result') or {}).get('turnId') == turn
                    control.resolve(item, None if confirmed else (msg.get('error') or {}).get('message') or '原生轮次未确认')
                    continue
                method, p = msg.get('method'), msg.get('params') or {}
                if method == 'thread/name/updated':
                    sid, raw = p.get('threadId'), p.get('threadName')
                    if sid == thread and isinstance(raw, str) and raw.strip():
                        from .thread_titles import is_polluted_native_title
                        if not is_polluted_native_title(raw) and conn._title_echo.get(sid) != raw.strip():
                            acc.native_title = raw.strip()
                            acc.native_title_received = True
                            if callable(on_title):
                                on_title(raw)
                    continue
                if 'id' in msg and method in ('item/tool/requestUserInput', 'mcpServer/elicitation/request'):
                    # MCP 提问可能没有 turnId；带轮次标识时必须属于当前轮。
                    if ((p.get('threadId') and p['threadId'] != thread)
                            or (p.get('turnId') and p['turnId'] != turn)):
                        reject_question(msg)
                    else:
                        start_question(msg)
                    continue
                if method == 'thread/compacted' and p.get('threadId') == thread and p.get('turnId', turn) == turn:
                    record_compaction(p, True)
                    continue
                if p.get('threadId') != thread or (p.get('turnId') or (p.get('turn') or {}).get('id')) != turn:
                    continue
                i = p.get('item') or {}
                key = i.get('id') or p.get('itemId')
                if method == 'turn/completed':
                    result = p['turn']
                    return acc, (0 if result['status'] == 'completed' else 1), str((result.get('error') or {}).get('message') or '')
                if method == 'item/agentMessage/delta':
                    if p.get('delta'):
                        # commentary / final_answer 首个可见分片立即计入首字，不等最终正文。
                        acc.mark_first_visible()
                    changed = texts.update(key, None, p['delta'], append=True)
                elif method in ('item/reasoning/summaryTextDelta', 'item/reasoning/textDelta'):
                    if p.get('delta'):
                        acc.mark_first_visible()
                    changed = texts.update(key, 'reasoning', p['delta'], append=True)
                elif method in ('item/started', 'item/completed'):
                    kind = i['type']
                    if kind == 'contextCompaction':
                        record_compaction(i, method == 'item/completed')
                        continue
                    if kind == 'agentMessage':
                        if i.get('text'):
                            acc.mark_first_visible()
                        changed = texts.update(key, i.get('phase'), i.get('text'))
                    elif kind == 'exitedReviewMode':
                        if i.get('review'):
                            acc.mark_first_visible()
                        changed = texts.update(key, 'final_answer', i.get('review'))
                    elif kind == 'reasoning':
                        text = '\n'.join(i.get('summary') or i.get('content') or [])
                        if text:
                            acc.mark_first_visible()
                        changed = texts.update(key, 'reasoning', text)
                    elif kind == 'userMessage':
                        continue
                    else:
                        detail = i.get('command') or i.get('query') or i.get('tool') or kind
                        status = ('error' if i.get('status') in ('failed', 'declined') else 'done') if method == 'item/completed' else 'running'
                        changed = update_tool(key, str(detail)[:90], detail=json.dumps(i, ensure_ascii=False)[:800],
                                              output=i.get('aggregatedOutput') or '', status=status)
                elif method == 'thread/tokenUsage/updated':
                    usage = p['tokenUsage']['last']
                    acc.context_window = p['tokenUsage'].get('modelContextWindow') or acc.context_window
                    acc.record_api_step(usage['inputTokens'], usage['outputTokens'], usage['cachedInputTokens'], usage['reasoningOutputTokens'])
                    changed = True
                elif method == 'turn/plan/updated':
                    changed = update_tool('plan', 'update_plan', plan_update=True, status='done',
                                          detail=json.dumps(dict(steps=p.get('plan', [])), ensure_ascii=False))
                else:
                    continue
                if changed:
                    progress()
        except (RuntimeError, OSError, ValueError, TimeoutError, KeyError) as exc:
            return acc, 1, str(exc) or 'App Server 运行异常'
        finally:
            conn.allow_interactive_requests = False
            try:
                # 解除提问等待后立即取消任务，避免关闭或停止时泄漏协程。
                cancel_question = getattr(control, 'cancel_pending_question', None)
                if callable(cancel_question):
                    cancel_question('本轮已结束')
            finally:
                tasks = list(pending_questions)
                for task in tasks:
                    if not task.done():
                        task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)

    def cleanup():
        nonlocal turn
        control.send_native = None
        if turn:
            control.close()
        turn = None

    if not reuse_pool:
        try:
            conn = await _open_tracked(binary, env, preexec, workspace)
        except (RuntimeError, OSError, ValueError, TimeoutError, KeyError) as exc:
            return acc, 1, str(exc) or 'App Server 握手超时'
        try:
            register(conn.proc)
            return await _run_with_stop(conn, lambda: session(conn), stop_event)
        except _SetupFailed as exc:
            return acc, 1, str(exc) or 'App Server 握手超时'
        finally:
            try:
                cleanup()
            finally:
                await _close_borrowed(conn)

    key = _pool_key(binary, workspace, env, permission)
    for attempt in (0, 1):
        return_to_pool = False
        try:
            conn = await (_pool_take(key, binary, env, preexec, workspace) if attempt == 0
                          else _open_tracked(binary, env, preexec, workspace))
        except PoolCapacityError as exc:
            return acc, 1, str(exc) or '常驻进程已达上限'
        except (RuntimeError, OSError, ValueError, TimeoutError, KeyError) as exc:
            if attempt == 0:
                continue
            return acc, 1, str(exc) or 'App Server 握手超时'
        # 本轮运行期间仍注册进程，停止操作可正常杀掉并自动从池中剔除。
        try:
            try:
                register(conn.proc)
                try:
                    conn.refresh_turn_context(env)
                except OSError as exc:
                    raise _SetupFailed(str(exc)) from exc
                result = await _run_with_stop(conn, lambda: session(conn), stop_event)
                return_to_pool = True
            except _SetupFailed as exc:
                if attempt == 0:
                    continue
                return acc, 1, str(exc) or 'App Server 握手超时'
        finally:
            try:
                cleanup()
            finally:
                if return_to_pool:
                    # 归还温热连接前封口本轮上下文，标记失败不得影响连接复用。
                    turn_ctx = getattr(conn, 'turn_ctx', None)
                    if turn_ctx is not None:
                        try:
                            turn_ctx.mark_ended()
                        except Exception:
                            pass
                    await _pool_put(key, conn)
                else:
                    await _close_borrowed(conn)
        return result
    return acc, 1, 'App Server 握手超时'


async def prewarm_codex_server(*, binary, env, preexec, workspace, permission='auto') -> dict:
    """S3：按真实运行完全相同的池键预热一条 Codex 常驻连接。"""
    key = _pool_key(binary, workspace, env, permission)

    async def spawn_and_init():
        return await _open_fresh(binary, env, preexec, workspace)

    return await prewarm_with_spec(pool=_POOL, key=key, spawn_and_init_fn=spawn_and_init)


register_pool_adapter(PoolAdapterSpec(
    adapter_id='app-server', engines=('codex',), run_fn=run_codex_server,
    prewarm_fn=prewarm_codex_server, close_fn=close_codex_pool, supports_pool=True,
))
