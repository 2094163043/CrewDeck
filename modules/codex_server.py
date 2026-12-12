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
from .interactive_questions import (
    build_codex_elicitation_result, build_codex_user_input_result,
    normalize_codex_elicitation, normalize_codex_user_input,
)
from .turn_control import TURN_CTX_FILE_ENV, TurnContextFile, instruction_text

# 每个 (binary, workspace, 环境指纹) 分组最多保留的空闲进程数与空闲回收秒数。
_POOL_MAX_IDLE = 3
_POOL_IDLE_SECONDS = 180.0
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
        # 最近一次回写值用于识别 thread/name/updated 回声；请求回执不进入业务 pending。
        self._title_echo = {}
        self._title_requests = set()
        _ACTIVE_CONNECTIONS.add(self)
        self._stderr_task = asyncio.create_task(self._drain_stderr())

    def refresh_turn_context(self, env):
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
        await self.handshake('initialize', dict(clientInfo=dict(name='tailai', title='TailAI', version='1.0'), capabilities={}))
        self.write(dict(method='initialized'))

    @property
    def reusable(self):
        return self.alive and not self._closed and self.proc.returncode is None

    async def aclose(self):
        if self._closed:
            return
        self._closed = True
        _ACTIVE_CONNECTIONS.discard(self)
        try:
            await self._close_process()
        finally:
            if self.turn_ctx is not None:
                self.turn_ctx.close()

    async def _close_process(self):
        self.alive = False
        try:
            if self.proc.stdin is not None and not self.proc.stdin.is_closing():
                self.proc.stdin.close()
        except (AttributeError, RuntimeError, ValueError):
            pass
        try:
            await asyncio.wait_for(self.proc.wait(), 2)
        except (asyncio.TimeoutError, ProcessLookupError):
            try:
                self.proc.kill()
                await self.proc.wait()
            except (ProcessLookupError, RuntimeError):
                pass
        if self._stderr_task is not None:
            self._stderr_task.cancel()
            await asyncio.gather(self._stderr_task, return_exceptions=True)


class _PoolEntry:
    __slots__ = ('conn', 'loop', 'idle_since', 'reaper')

    def __init__(self, conn, loop, idle_since):
        self.conn = conn
        self.loop = loop
        self.idle_since = idle_since
        self.reaper = None


# 键为 (binary, workspace, 环境指纹)，值为绑定该事件循环的空闲连接列表。
_POOL: dict[tuple, list[_PoolEntry]] = {}
# 包含运行中与温热池内的连接，供标题异步回写定位；关闭连接时移除。
_ACTIVE_CONNECTIONS: set[_CodexConnection] = set()
# Codex app-server model/list 轻量缓存：避免每次刷新频繁拉起进程。
_CODEX_MODEL_CACHE: dict[tuple[str, str, str], tuple[float, list[dict]]] = {}
_CODEX_MODEL_CACHE_TTL = 300.0
# Codex 0.175 实测对 ultra 会静默压档（压成 xhigh 或 medium），仅向前端放行可靠透传的档位。
_CODEX_EFFORT_ORDER = ('minimal', 'low', 'medium', 'high', 'xhigh', 'max')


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


def _pool_key(binary, workspace, env):
    fingerprint = json.dumps(
        {key: str(env.get(key, '')) for key in _POOL_ENV_KEYS},
        sort_keys=True, ensure_ascii=False,
    )
    return (str(binary), str(workspace), fingerprint)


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
    except BaseException:
        turn_ctx.close()
        raise
    try:
        await conn.initialize()
    except BaseException:
        await conn.aclose()
        raise
    return conn


async def _reap_idle(entry: _PoolEntry):
    """空闲超过 180 秒自动优雅关闭并移出池，避免常驻进程泄漏。"""
    try:
        await asyncio.sleep(_POOL_IDLE_SECONDS)
    except asyncio.CancelledError:
        return
    for entries in _POOL.values():
        if entry in entries:
            entries.remove(entry)
            await entry.conn.aclose()
            return


async def _pool_take(key, binary, env, preexec, workspace):
    """优先借用同事件循环、仍存活的已 initialize 连接；否则新建一条。"""
    loop = asyncio.get_running_loop()
    entries = _POOL.get(key)
    while entries:
        entry = entries[-1]
        if entry.loop is not loop:
            # 跨事件循环的进程无法安全 await，直接杀掉丢弃，避免悬空进程。
            entries.pop()
            _ACTIVE_CONNECTIONS.discard(entry.conn)
            entry.conn.alive = False
            if entry.conn.turn_ctx is not None:
                entry.conn.turn_ctx.close()
            try:
                entry.conn.proc.kill()
            except (ProcessLookupError, RuntimeError):
                pass
            continue
        entries.pop()
        if entry.reaper is not None:
            entry.reaper.cancel()
        if entry.conn.reusable:
            return entry.conn
        await entry.conn.aclose()
    return await _open_fresh(binary, env, preexec, workspace)


async def _pool_put(key, conn):
    """归还健康连接；已断开或被外部信号杀死的连接直接销毁，不再入池。"""
    if not conn.reusable:
        await conn.aclose()
        return
    entries = _POOL.setdefault(key, [])
    while len(entries) >= _POOL_MAX_IDLE:
        old = entries.pop(0)
        if old.reaper is not None:
            old.reaper.cancel()
        await old.conn.aclose()
    entry = _PoolEntry(conn, asyncio.get_running_loop(), time.monotonic())
    entries.append(entry)
    entry.reaper = asyncio.create_task(_reap_idle(entry))


async def close_codex_pool():
    """关闭所有空闲温热连接；停止或切号后可安全调用。"""
    for key in list(_POOL):
        entries = _POOL.pop(key, [])
        for entry in entries:
            if entry.reaper is not None:
                entry.reaper.cancel()
            await entry.conn.aclose()


@asynccontextmanager
async def _connection(binary, env, preexec, workspace, register):
    conn = await _open_fresh(binary, env, preexec, workspace)
    try:
        register(conn.proc)
        yield conn
    finally:
        await conn.aclose()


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
        entry = {'kind': kind, 'id': f'th_{self.acc._trace_seq}' if kind == 'thinking' else f'c_{self.acc._trace_seq}',
                 'text': part.text, 'ts_ms': self.acc._trace_elapsed_ms(), 'duration_ms': 0, 'item_id': key}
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

    def update(self, key, phase, text, *, append=False):
        # 新消息即划定旧协议正文的边界；推理本身仍可与上一条消息交错。
        moved = False
        if key not in self.items:
            # 先为期间到达的工具分配序号，再分配新文本项，确保二者严格有序。
            self._sync_tool_orders()
        if phase == 'final_answer' or (phase != 'reasoning' and key not in self.items):
            moved = self.archive_legacy(before=key)
        part = self.items.setdefault(key, _TextItem())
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
            part.text = part.text + text if append else text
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
                           reuse_pool: bool = False, system_rules='', on_title=None):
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
                    changed = texts.update(key, None, p['delta'], append=True)
                elif method in ('item/reasoning/summaryTextDelta', 'item/reasoning/textDelta'):
                    changed = texts.update(key, 'reasoning', p['delta'], append=True)
                elif method in ('item/started', 'item/completed'):
                    kind = i['type']
                    if kind == 'contextCompaction':
                        record_compaction(i, method == 'item/completed')
                        continue
                    if kind == 'agentMessage':
                        changed = texts.update(key, i.get('phase'), i.get('text'))
                    elif kind == 'exitedReviewMode':
                        changed = texts.update(key, 'final_answer', i.get('review'))
                    elif kind == 'reasoning':
                        text = '\n'.join(i.get('summary') or i.get('content') or [])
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
            conn = await _open_fresh(binary, env, preexec, workspace)
        except (RuntimeError, OSError, ValueError, TimeoutError, KeyError) as exc:
            return acc, 1, str(exc) or 'App Server 握手超时'
        try:
            register(conn.proc)
            return await session(conn)
        except _SetupFailed as exc:
            return acc, 1, str(exc) or 'App Server 握手超时'
        finally:
            cleanup()
            await conn.aclose()

    key = _pool_key(binary, workspace, env)
    for attempt in (0, 1):
        try:
            conn = await (_pool_take(key, binary, env, preexec, workspace) if attempt == 0
                          else _open_fresh(binary, env, preexec, workspace))
        except (RuntimeError, OSError, ValueError, TimeoutError, KeyError) as exc:
            if attempt == 0:
                continue
            return acc, 1, str(exc) or 'App Server 握手超时'
        # 本轮运行期间仍注册进程，停止操作可正常杀掉并自动从池中剔除。
        try:
            register(conn.proc)
            try:
                conn.refresh_turn_context(env)
            except OSError as exc:
                raise _SetupFailed(str(exc)) from exc
            result = await session(conn)
        except _SetupFailed as exc:
            cleanup()
            await conn.aclose()
            if attempt == 0:
                continue
            return acc, 1, str(exc) or 'App Server 握手超时'
        except BaseException:
            cleanup()
            await conn.aclose()
            raise
        cleanup()
        # 归还温热连接前封口本轮上下文，标记失败不得影响连接复用。
        turn_ctx = getattr(conn, 'turn_ctx', None)
        if turn_ctx is not None:
            try:
                turn_ctx.mark_ended()
            except Exception:
                pass
        await _pool_put(key, conn)
        return result
    return acc, 1, 'App Server 握手超时'
