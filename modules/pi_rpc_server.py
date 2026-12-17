"""Pi RPC 标准输入输出适配器。"""
import asyncio
import base64
import hashlib
import json
import re
from pathlib import Path
from uuid import uuid4

from . import embedded_engines
from .acp_runtime import (
    _IO_ERRORS, _IdlePool, _ProtocolError, _SetupFailed, _StdioConnection, _run_pooled,
    terminate_process_group,
)
from .embedded_engines import PI_READONLY_TOOLS
from .interactive_questions import build_pi_ui_response, normalize_pi_ui_request

_POOL_MAX_IDLE = 3
_POOL_IDLE_SECONDS = 180.0
_POOL_ENV_KEYS = (
    'HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'TAILAI_ENGINE_ACCOUNTS',
    'TAILAI_DEFAULT_SUBAGENT_ACCOUNT', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
    'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
    'AGY_CLI_AUTO_COMPACT_OVERRIDE', 'TAILAI_GATEWAY_REV',
    'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR',
)
_POOL = _IdlePool(_POOL_MAX_IDLE, _POOL_IDLE_SECONDS)


def _error_text(error):
    return str(getattr(error, 'detail', '') or error or '原生协议连接异常')


def _pool_key(binary, workspace, permission, env, keys):
    """连接池只保存环境指纹，不保留可能含凭据的代理地址。"""
    data = json.dumps([env.get(key) for key in keys], ensure_ascii=False)
    return str(binary), str(workspace), permission, hashlib.sha256(data.encode()).digest()


def _attachment_text(text, attachments):
    for item in attachments or ():
        if not item.get('is_image'):
            path = '.tailai_uploads/' + item['rel_path']
            if path not in text:
                text += '\n' + path
    return text


def _image_blocks(workspace, attachments):
    from .attachments import image_paths
    for path, mime in image_paths(workspace, attachments):
        yield dict(type='image', mimeType=mime, data=base64.b64encode(path.read_bytes()).decode('ascii'))


class _PiConnection(_StdioConnection):
    def __init__(self, proc, *args):
        super().__init__(proc, *args)
        self.allow_interactive_requests = False

    def request(self, command, **params):
        self.serial += 1
        key = str(self.serial)
        self.write(dict(id=key, type=command, **params))
        return key

    @staticmethod
    def is_response(frame):
        return frame.get('type') == 'response'

    @staticmethod
    def result(frame):
        if frame.get('success') is not True:
            raise _ProtocolError(frame.get('error') or 'Pi 请求失败')
        return frame.get('data') or {}

    async def read(self):
        frame = await super().read()
        if (frame.get('type') == 'extension_ui_request' and 'id' in frame
                and frame.get('method') in ('confirm', 'select', 'input', 'editor')):
            if not self.allow_interactive_requests:
                # 后台运行没有交互界面，取消会阻塞执行的对话框。
                self.write(dict(type='extension_ui_response', id=frame['id'], cancelled=True))
        return frame

    def cancel(self):
        self.request('clear_queue')
        self.request('abort')

    async def bind(self, resume, borrowed):
        state = await self.call('get_state')
        if state.get('isStreaming') or state.get('isCompacting') or state.get('pendingMessageCount'):
            raise _ProtocolError('Pi 会话仍有未完成的任务')
        if borrowed and not resume:
            swapped = await self.call('new_session')
            if swapped.get('cancelled'):
                raise _ProtocolError('Pi 已取消新建会话')
            state = await self.call('get_state')
        elif borrowed and resume != state.get('sessionId'):
            filename = state.get('sessionFile')
            # 同一工作区可用当前会话目录内的文件切换。旧命名由新进程按会话 ID 查找。
            matches = (list(Path(filename).parent.glob(f'*_{resume}.jsonl'))
                       if filename and re.fullmatch(r'[\w-]+', resume or '') else [])
            if len(matches) != 1:
                raise _ProtocolError('Pi 当前连接无法定位待恢复会话')
            swapped = await self.call('switch_session', sessionPath=str(matches[0]))
            if swapped.get('cancelled'):
                raise _ProtocolError('Pi 已取消切换会话')
            state = await self.call('get_state')
        if not state.get('sessionId') or (resume and state['sessionId'] != resume):
            raise _ProtocolError('Pi 返回的会话与本轮不一致')
        if resume and not borrowed:
            # --session-id 会在找不到历史时创建同 ID 的空会话，需要确认原文件确实存在。
            if not state.get('sessionFile') or not Path(state['sessionFile']).is_file():
                raise _ProtocolError('Pi 的待恢复会话不存在')
        return state

    async def configure(self, state, model, effort):
        current = state.get('model') or {}
        actual_thinking = str(state.get('thinkingLevel') or '')
        if model and model not in (current.get('id'), _qualified_model(current)):
            available = (await self.call('get_available_models')).get('models', ())
            matched = [item for item in available if _qualified_model(item) == model]
            if not matched:
                matched = [item for item in available if item.get('id') == model]
            if len(matched) != 1:
                raise _ProtocolError(f'Pi 无法唯一定位模型 {model}')
            selected = matched[0]
            current = await self.call('set_model', provider=selected['provider'], modelId=selected['id'])
            if _qualified_model(current) != _qualified_model(selected):
                raise _ProtocolError('Pi 未确认切换模型')
        if effort and (effort != state.get('thinkingLevel') or current != state.get('model')):
            await self.call('set_thinking_level', level=effort)
            # 读回 Pi 经过 clampThinkingLevel 后的实际生效思考深度，避免静默压档不可见。
            refreshed = await self.call('get_state')
            actual_thinking = str(refreshed.get('thinkingLevel') or '')
        return current, actual_thinking

    def prompt(self, command, text, workspace, attachments):
        values = dict(message=_attachment_text(text, attachments))
        images = list(_image_blocks(workspace, attachments))
        if images:
            values['images'] = images
        return self.request(command, **values)


def _qualified_model(model):
    return f"{model['provider']}/{model['id']}" if model.get('provider') and model.get('id') else ''


async def close_pi_pool():
    """关闭当前事件循环中的空闲 RPC 连接。"""
    await _POOL.close()


async def _run_prompt(conn, workspace, prompt, attachments, control, acc, progress):
    # 只有显式提供提问回调且控制对象支持挂起时，才启用原生交互请求。
    interactive = callable(getattr(control, 'on_question', None)) and hasattr(control, 'open_question')
    pending_questions: set[asyncio.Task] = set()

    async def handle_question(frame):
        payload, wire_meta = normalize_pi_ui_request(
            frame, turn_id=control.id, message_id=control.id,
        )
        answer_event = await control.open_question(payload)
        response = build_pi_ui_response(
            wire_meta, action=answer_event.get('action', 'cancel'),
            answers=answer_event.get('answers'), note=answer_event.get('note', ''),
        )
        if conn.reusable:
            try:
                conn.write(response)
            except _IO_ERRORS:
                # 用户作答时连接可能已中断，交由主循环统一处理。
                pass

    def start_question(frame):
        if (not interactive or frame.get('type') != 'extension_ui_request' or 'id' not in frame
                or frame.get('method') not in ('confirm', 'select', 'input', 'editor')):
            return
        task = asyncio.create_task(handle_question(frame))
        pending_questions.add(task)
        task.add_done_callback(pending_questions.discard)

    conn.allow_interactive_requests = interactive
    try:
        return await _run_prompt_loop(
            conn, workspace, prompt, attachments, control, acc, progress, start_question=start_question,
        )
    finally:
        try:
            # 先解除等待中的提问，再取消任务，保证停止或异常时无悬挂协程。
            control.cancel_pending_question('本轮已结束')
        finally:
            conn.allow_interactive_requests = False
            tasks = list(pending_questions)
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)


async def _run_prompt_loop(conn, workspace, prompt, attachments, control, acc, progress, *, start_question):
    prompt_id = conn.prompt('prompt', prompt, workspace, attachments)
    pending = {}
    acknowledged = False
    settled = None
    late_steer = False

    def steer(item):
        if len(pending) >= 32:
            raise _ProtocolError('等待回执的追加过多')
        # 与另外两种原生适配器一致，在提交时立即记录精确时序锚点。
        acc.record_steer(item)
        key = conn.prompt('steer', item['text'], workspace, item['attachments'])
        pending[key] = item

    while True:
        if settled is None:
            frame = await conn.read()
        else:
            # 等同一轮已发出的命令回执，超时则丢弃连接。
            async with asyncio.timeout_at(settled['deadline']):
                frame = await conn.read()
        start_question(frame)
        kind, key = frame.get('type'), frame.get('id')
        if kind == 'response':
            if key == prompt_id:
                data = conn.result(frame)
                if frame.get('command') != 'prompt':
                    raise _ProtocolError('Pi 返回了不匹配的首条提示回执')
                acknowledged = True
                if data.get('disposition') == 'handled' and settled is None and control.send_native is None:
                    return 0, ''
            elif key in pending:
                item = pending.pop(key)
                error = None
                if frame.get('command') != 'steer' or frame.get('success') is not True:
                    error = frame.get('error') or 'Pi 未确认追加'
                elif settled is not None and (frame.get('data') or {}).get('disposition') != 'handled':
                    late_steer = True
                    error = 'Pi 本轮已结束，追加未能在本轮送达'
                control.resolve(item, error)
        elif kind == 'agent_settled':
            control.send_native = None
            settled = dict(aborted=frame.get('aborted'), deadline=asyncio.get_running_loop().time() + 5)
        elif kind == 'agent_start' and settled is None and control.send_native is None:
            control.send_native = steer
            control.flush_native()
        elif kind != 'extension_ui_request':
            if embedded_engines.event(acc, frame):
                progress()
        if settled is not None and acknowledged and not pending:
            if late_steer:
                await conn.call('clear_queue')
            if settled['aborted']:
                return 130, '本轮已取消'
            # 与 JSONL/子代理路径共用同一收敛点：未恢复的暂态错误在此落为最终错误。
            if getattr(acc, 'engine', '') == 'pi':
                acc.finalize_pi_errors()
            return (1, acc.errors[-1]) if acc.errors else (0, '')


async def run_pi_rpc_server(*, binary, env, preexec, workspace, prompt, model, effort, permission,
                            resume, attachments, control, acc, progress, register, reuse_pool=False,
                            stop_event=None, on_title=None):
    """执行一轮 Pi RPC 会话，支持原生追加、会话切换和进程复用。"""
    mode = 'plan' if permission == 'plan' else 'auto'
    if mode == 'plan':
        prompt = '只读规划：仅可使用只读工具查阅并分析，不得修改文件、运行写命令或委派写入。\n' + prompt

    async def open_connection():
        argv = [binary, '--mode', 'rpc', '--session-id', resume or str(uuid4())]
        if mode == 'plan':
            argv.extend(('--tools', PI_READONLY_TOOLS, '--no-mcp'))
        return await _PiConnection.spawn(argv, env, preexec, workspace)

    def apply_title(state):
        from .thread_titles import is_polluted_native_title
        raw = state.get('sessionName') if isinstance(state, dict) else None
        if isinstance(raw, str) and raw.strip() and not is_polluted_native_title(raw):
            acc.native_title = raw.strip()
            acc.native_title_received = True
            if callable(on_title):
                on_title(raw)

    async def run(conn, borrowed):
        try:
            state = await conn.bind(resume, borrowed)
            apply_title(state)
            selected, actual_thinking = await conn.configure(state, model, effort)
        except _IO_ERRORS as exc:
            raise _SetupFailed(_error_text(exc)) from exc
        acc.session_id = state['sessionId']
        acc.context_window = selected.get('contextWindow') or acc.context_window
        if effort and actual_thinking and hasattr(acc, 'record_effective_effort'):
            if acc.record_effective_effort(actual_thinking, requested=effort, source='pi'):
                progress()
        result = await _run_prompt(conn, workspace, prompt, attachments, control, acc, progress)
        try:
            # 原生 set_session_name 可能在本回合内更新名称，结束后再读一次。
            apply_title(await conn.call('get_state'))
        except (_IO_ERRORS, _ProtocolError):
            pass
        return result

    return await _run_pooled(pool=_POOL, key=_pool_key(binary, workspace, mode, env, _POOL_ENV_KEYS),
                             open_connection=open_connection, run=run, acc=acc, control=control,
                             register=register, reuse_pool=reuse_pool, stop_event=stop_event, env=env)
