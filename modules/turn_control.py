"""一次运行的追加收件箱。只在运行器所在的事件循环修改，不跨轮转交。"""
import asyncio
import json
import os
import re
import tempfile
import time
import uuid
from copy import deepcopy
from pathlib import Path

from .config import DATA_DIR


TURN_CTX_FILE_ENV = 'TAILAI_TURN_CTX_FILE'
TURN_CTX_ENV_KEYS = (
    'TAILAI_THREAD_ID', 'TAILAI_MESSAGE_ID', 'TAILAI_PARENT_SUBAGENT_ID', 'TAILAI_SUBAGENT_DEPTH',
    'TAILAI_PARENT_PERMISSION_MODE', 'TAILAI_DEFAULT_SUBAGENT', 'TAILAI_DEFAULT_SUBAGENT_MODEL',
    'TAILAI_DEFAULT_SUBAGENT_EFFORT', 'TAILAI_DEFAULT_SUBAGENT_ACCOUNT', 'TAILAI_DEFAULT_SUBAGENT_TIMEOUT',
    'TAILAI_SUBAGENT_STEP_TIMEOUT', 'TAILAI_SUBAGENT_VERIFY_ROUNDS',
    'TAILAI_DELEGATE_REVIEW_ROUNDS', 'TAILAI_DELEGATE_MAX_PARALLEL', 'TAILAI_SUBAGENT_LOCK_WAIT_SEC',
)


class TurnContextFile:
    """一条连接持有一个固定路径，每轮原子替换其中的上下文。"""

    def __init__(self):
        directory = Path(os.getenv('HUB_RUNTIME_DIR') or (DATA_DIR / 'runtime')).resolve() / 'turn_ctx'
        directory.mkdir(parents=True, exist_ok=True)
        self.path = directory / f'turn-{os.getpid()}-{uuid.uuid4().hex}.json'

    def write_from_env(self, env):
        values = {key: str(env.get(key, '')) for key in TURN_CTX_ENV_KEYS}
        fd, temp = tempfile.mkstemp(dir=self.path.parent)
        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as stream:
                json.dump(values, stream)
            os.replace(temp, self.path)
        finally:
            Path(temp).unlink(missing_ok=True)

    def close(self):
        try:
            self.path.unlink(missing_ok=True)
        except OSError:
            pass


def read_turn_context_env(environ=None) -> dict[str, str]:
    env = os.environ if environ is None else environ
    path = env.get(TURN_CTX_FILE_ENV)
    if not path:
        return {}
    try:
        values = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError, RecursionError):
        return {}
    if not isinstance(values, dict):
        return {}
    return {key: values[key] for key in TURN_CTX_ENV_KEYS if isinstance(values.get(key), str)}


def get_turn_env(key, default='', environ=None) -> str:
    env = os.environ if environ is None else environ
    return read_turn_context_env(env).get(key, env.get(key, default))


def apply_turn_context_to_env(environ=None) -> dict[str, str]:
    env = os.environ if environ is None else environ
    values = read_turn_context_env(env)
    env.update(values)
    return dict(env)


OPENAI_PROTOCOLS = ('openai', 'responses', 'openai-responses')
OPENAI_FAMILY_RE = re.compile(r'^(gpt-|o\d|codex-|chatgpt-)')


def adapter_for(engine):
    # deepseek 走 dsh 官方 ACP 常驻适配器，其余保持历史映射。
    return {'codex': 'app-server', 'agy': 'agy-acp', 'pi': 'pi-rpc', 'deepseek': 'dsh-acp'}.get(engine, 'one-shot')


async def close_cli_pools():
    """关闭三种常驻适配器的空闲连接，让在跑轮次继续完成。"""
    from .agy_acp_server import close_agy_pool
    from .codex_server import close_codex_pool
    from .pi_rpc_server import close_pi_pool

    results = await asyncio.gather(close_codex_pool(), close_agy_pool(), close_pi_pool(), return_exceptions=True)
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

    @property
    def pending_question(self):
        """返回当前公开提问的深拷贝，避免调用方修改内部状态。"""
        return deepcopy(self._pending_question) if self._pending_question is not None else None

    @property
    def awaiting_input(self):
        """当前是否存在尚未解析的实时提问。"""
        return bool(self._pending_question is not None and self._question_future is not None
                    and not self._question_future.done())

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

    def flush_native(self):
        for item in self.take():
            try:
                self.send_native(item)
            except Exception as exc:
                self.resolve(item, str(exc))

    def resolve(self, item, error=None):
        if item['status'] == 'waiting':
            item['status'] = 'accepted' if error is None else 'failed'
            if error is not None:
                item['error'] = error or '引擎拒绝追加'
            self.changed()

    def close(self, reason='当前轮已结束，引擎未确认追加'):
        self.closed = True
        self.cancel_pending_question(reason)
        self.send_native = None
        self.waiting.clear()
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
