import atexit
import os
import shutil
import sys
import tempfile
from pathlib import Path


project = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(project))

# 需要从主会话环境中清除的注入变量前缀，避免污染子代理/回合相关用例。
_CLEAN_PREFIXES = (
    'TAILAI_DEFAULT_SUBAGENT', 'TAILAI_PARENT_', 'TAILAI_SUBAGENT_',
    'TAILAI_THREAD_', 'TAILAI_MESSAGE_', 'TAILAI_DELEGATE_', 'TAILAI_TURN_',
    'CREWDECK_DEFAULT_SUBAGENT', 'CREWDECK_PARENT_', 'CREWDECK_SUBAGENT_',
    'CREWDECK_THREAD_', 'CREWDECK_MESSAGE_', 'CREWDECK_DELEGATE_', 'CREWDECK_TURN_',
)

# 宿主机服务注入的生产运行态变量不能进入测试进程。
_CLEAN_ENV_KEYS = (
    'HUB_ACCESS_MODE', 'HUB_HTTP_HOST', 'HUB_HTTP_PORT', 'HUB_SLOT',
    'HUB_EXIT_PROXY_PORT', 'HUB_TRUST_ADMIN_NODE_HEADER',
    'TAILAI_ENGINE_ACCOUNTS', 'CREWDECK_ENGINE_ACCOUNTS',
    'TAILAI_GATEWAY_API_KEY', 'TAILAI_GATEWAY_REV',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
)


def _pick_test_tmp_base():
    """选择临时根基址：显式配置优先，否则使用系统临时目录以兼容 local_media 白名单。"""
    explicit = os.environ.get('TAILAI_TEST_TMPDIR')
    if explicit:
        return explicit
    return tempfile.gettempdir()


def _make_isolated_root(base):
    """在基址下创建带 PID 的隔离目录，并注册 atexit 清理，保证进程退出后零残留。"""
    os.makedirs(base, exist_ok=True)
    root = tempfile.mkdtemp(prefix=f'tailai-tests-{os.getpid()}-', dir=base)
    atexit.register(shutil.rmtree, root, ignore_errors=True)
    return root


def _clean_env():
    """清除主会话注入的运行态变量，防止串入测试进程。"""
    for key in tuple(os.environ):
        if key in _CLEAN_ENV_KEYS or key.startswith(_CLEAN_PREFIXES):
            os.environ.pop(key, None)


_clean_env()
# 启动器与子进程测试统一使用当前解释器，避免系统 python3 版本低于项目语法要求。
os.environ['PYTHON'] = sys.executable


# 每个 pytest 进程（含 xdist worker）各自创建独立根目录，避免并发互相污染。
test_root = _make_isolated_root(_pick_test_tmp_base())
os.environ['HUB_APP_ROOT'] = test_root
(Path(test_root) / 'static').symlink_to(project / 'static', target_is_directory=True)
