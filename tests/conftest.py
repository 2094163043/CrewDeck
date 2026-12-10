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
    """清除主会话注入的 TAILAI_* 变量，防止串入测试进程。"""
    for key in tuple(os.environ):
        if key.startswith(_CLEAN_PREFIXES):
            os.environ.pop(key, None)


# 每个 pytest 进程（含 xdist worker）各自创建独立根目录，避免并发互相污染。
test_root = _make_isolated_root(_pick_test_tmp_base())
os.environ['HUB_APP_ROOT'] = test_root
# 账号选择属于原数据库，临时测试库使用自己的账号索引。
os.environ.pop('TAILAI_ENGINE_ACCOUNTS', None)
(Path(test_root) / 'static').symlink_to(project / 'static', target_is_directory=True)

_clean_env()
