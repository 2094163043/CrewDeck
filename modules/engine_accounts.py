"""工作台共享的引擎账号索引；此处不存储登录凭据。"""
from contextlib import contextmanager
from contextvars import ContextVar
from copy import deepcopy
from functools import wraps
from pathlib import Path
import hashlib
import json
import re
import shutil
import time
import uuid

from .config import ENGINE_SPECS, HOME_DIR
from . import cli_platform

_INIT_HOME_DIR = HOME_DIR
ROOT = HOME_DIR / '.engine-accounts'
INDEX = 'engine_accounts_v1'
DEFAULT = 'default'
_selection = ContextVar('engine_account_selection', default=None)


def _trash_root() -> Path:
    """返回账号回收站根目录（默认及替换 HOME_DIR 时为 HOME_DIR/.engine-accounts-trash）。"""
    if HOME_DIR != _INIT_HOME_DIR or ROOT == _INIT_HOME_DIR / '.engine-accounts':
        return Path(HOME_DIR) / '.engine-accounts-trash'
    return Path(ROOT).parent / '.engine-accounts-trash'


def move_account_dir_to_trash(engine, acct_id):
    """将非默认账号目录安全移入回收站，目录不存在时不处理。"""
    if acct_id == DEFAULT:
        raise ValueError('默认账号目录不可回收')
    directory = home(engine, acct_id, ROOT)
    if not directory.exists() and not directory.is_symlink():
        return None
    trash_dir = _trash_root()
    trash_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    trash_dir.chmod(0o700)
    timestamp = int(time.time())
    destination = trash_dir / f'{engine}-{acct_id}-{timestamp}'
    sequence = 1
    while destination.exists() or destination.is_symlink():
        destination = trash_dir / f'{engine}-{acct_id}-{timestamp}-{sequence}'
        sequence += 1
    shutil.move(str(directory), str(destination))
    if destination.is_dir() and not destination.is_symlink():
        destination.chmod(0o700)
    return destination


def _raw_registry(db):
    raw = (db.get_setting(INDEX) or {}) if db else {}
    return {k: dict(v) for k, v in raw.items() if isinstance(v, dict)} if isinstance(raw, dict) else {}


def _default_home(engine: str) -> Path:
    """解析引擎默认槽位对应的共享 HOME 目录，同时兼容测试夹具替换。"""
    if HOME_DIR != _INIT_HOME_DIR:
        return Path(HOME_DIR)
    from . import config as _cfg
    if _cfg.HOME_DIR != _INIT_HOME_DIR:
        return Path(_cfg.HOME_DIR)
    try:
        from . import gateway_bridge as gb
        if gb.HOME_DIR != _INIT_HOME_DIR:
            return Path(gb.HOME_DIR)
    except Exception:
        pass
    if engine != 'droid':
        try:
            from . import usage_core
            tailai_home = Path(usage_core._get_tailai_home())
            if tailai_home != _INIT_HOME_DIR:
                return tailai_home
        except Exception:
            pass
    from . import config as _cfg
    return Path(_cfg.get_default_cli_home())


def default_account_logged_in(db, engine: str, *, home: Path | None = None) -> bool:
    """判断内置引擎的默认槽位（共享 HOME_DIR）是否已登录。

    Codex 与 usage_core.has_local_auth 一致，仅非空官方 auth.json 才算默认账号已登录；
    本地 config.toml provider 可用于默认渠道展示与计费，但不构成账号登录态。
    """
    if engine not in ENGINE_SPECS:
        return False
    target_home = Path(home) if home is not None else _default_home(engine)
    if engine == 'glm':
        if db is None:
            return False
        from .custom_providers import get_glm_config
        token = _selection.set({**(_selection.get() or {}), 'glm': DEFAULT})
        try:
            return bool(get_glm_config(db, include_secret=False).get('has_key'))
        finally:
            _selection.reset(token)
    if engine == 'kimi':
        from .usage_core import inspect_kimi_local_auth
        token = _selection.set({**(_selection.get() or {}), 'kimi': DEFAULT})
        try:
            return bool(inspect_kimi_local_auth(target_home, db).get('logged_in'))
        finally:
            _selection.reset(token)
    if engine == 'workbuddy':
        from .usage_core import inspect_workbuddy_local_auth
        return bool(inspect_workbuddy_local_auth(target_home).get('logged_in'))
    if engine == 'muse':
        from .usage_core import inspect_muse_local_auth
        return bool(inspect_muse_local_auth(target_home).get('logged_in'))
    from .usage_core import has_local_auth
    return bool(has_local_auth(target_home, engine))


def _normalize_group(db, engine: str, raw: dict | None) -> dict:
    """收敛账号组：剔除未登录的默认占位项，补齐已登录默认项并修正 active。"""
    default_ready = default_account_logged_in(db, engine)
    items = [
        dict(row) for row in (raw.get('items') or [])
        if isinstance(row, dict) and row.get('id')
    ] if isinstance(raw, dict) else []
    has_default = any(row['id'] == DEFAULT for row in items)
    if default_ready:
        if not has_default:
            items.insert(0, {'id': DEFAULT, 'name': '默认账号'})
    else:
        items = [row for row in items if row['id'] != DEFAULT]
    active_id = str(raw.get('active') or '') if isinstance(raw, dict) else ''
    item_ids = [row['id'] for row in items]
    if active_id not in item_ids:
        active_id = item_ids[0] if item_ids else ''
    return {'active': active_id, 'items': items}


def raw_registry(db):
    return _raw_registry(db)


def registry(db):
    return all_accounts(db)


def all_accounts(db):
    """返回全部内置引擎规范化后的账号组（含空列表与已自动剔除未登录默认项的状态）。"""
    raw = _raw_registry(db)
    return {engine: _normalize_group(db, engine, raw.get(engine)) for engine in ENGINE_SPECS}


def sync_engine(db, engine: str):
    """按当前真实登录态同步并持久化单个引擎的已存储账号组。"""
    if engine not in ENGINE_SPECS:
        raise ValueError('仅内置引擎支持账号切换')
    raw = _raw_registry(db)
    group = _normalize_group(db, engine, raw.get(engine))
    if db is not None and engine in raw and raw[engine] != group:
        raw[engine] = group
        db.set_setting(INDEX, raw)
    return group


def prune_unlogged_defaults(db):
    """清理数据库中残存的未登录默认账号记录，返回清理后的全量账号组。"""
    raw = _raw_registry(db)
    changed = False
    for engine in list(raw):
        if engine not in ENGINE_SPECS:
            continue
        normalized = _normalize_group(db, engine, raw[engine])
        if normalized != raw[engine]:
            raw[engine] = normalized
            changed = True
    if db is not None and changed:
        db.set_setting(INDEX, raw)
    return {engine: _normalize_group(db, engine, raw.get(engine)) for engine in ENGINE_SPECS}


def accounts(db, engine):
    if engine not in ENGINE_SPECS:
        raise ValueError('仅内置引擎支持账号切换')
    return _normalize_group(db, engine, _raw_registry(db).get(engine))


def choose(db, engine, account, *, allow_initial_default=False):
    group = accounts(db, engine)
    if any(row['id'] == account for row in group['items']):
        return account
    if allow_initial_default and account == DEFAULT and not group['items']:
        return DEFAULT
    raise ValueError('该引擎下没有这个账号')


def change(db, engine, *, name=None, activate=None, rename=None, remove=None):
    # 路由在单工作进程内同步完成读改写，中间不让出事件循环。
    index = _raw_registry(db)
    group = accounts(db, engine)
    if name is not None:
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 48 or not name.strip().isprintable():
            raise ValueError('请填写 1 到 48 字的账号备注')
        if len(group['items']) >= 32 or any(row['name'] == name.strip() for row in group['items']):
            raise ValueError('备注已存在或账号数已达 32 个')
        key = uuid.uuid4().hex
        directory = home(engine, key, ROOT)
        ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
        directory.parent.mkdir(mode=0o700, exist_ok=True)
        directory.mkdir(mode=0o700)
        group['items'].append({'id': key, 'name': name.strip()})
        # 首个账号自动激活，不再留空或回退到未登录默认项。
        if not group.get('active'):
            group['active'] = key
    elif rename is not None:
        # 支持默认账号与扩展账号修改备注名
        if not isinstance(rename, (tuple, list)) or len(rename) != 2:
            raise ValueError('账号改名参数无效')
        acct_id, new_name = rename
        acct_id = choose(db, engine, acct_id)
        if not isinstance(new_name, str) or not 1 <= len(new_name.strip()) <= 48 or not new_name.strip().isprintable():
            raise ValueError('请填写 1 到 48 字的账号备注')
        clean_name = new_name.strip()
        if any(row['id'] != acct_id and row['name'] == clean_name for row in group['items']):
            raise ValueError('备注已存在或账号数已达 32 个')
        for row in group['items']:
            if row['id'] == acct_id:
                row['name'] = clean_name
                break
        gw_meta = (db.get_setting('engine_account_gateway_bindings_v1') or {}) if db else {}
        if isinstance(gw_meta, dict) and acct_id in (gw_meta.get(engine) or {}):
            gw_meta[engine][acct_id]['name'] = clean_name
            db.set_setting('engine_account_gateway_bindings_v1', gw_meta)
    elif remove is not None:
        # 安全移除账号：已登录默认账号禁止移除；未登录默认项仅清索引，绝不触碰共享 HOME_DIR。
        if not isinstance(remove, str) or not remove.strip():
            raise ValueError('请指定要移除的账号')
        if remove == DEFAULT:
            if default_account_logged_in(db, engine):
                raise ValueError('禁止移除已登录的默认账号')
            group['items'] = [row for row in group['items'] if row['id'] != DEFAULT]
            if group.get('active') == DEFAULT or group.get('active') not in {row['id'] for row in group['items']}:
                group['active'] = group['items'][0]['id'] if group['items'] else ''
        else:
            acct_id = choose(db, engine, remove)
            move_account_dir_to_trash(engine, acct_id)
            group['items'] = [row for row in group['items'] if row['id'] != acct_id]
            if group.get('active') == acct_id:
                group['active'] = group['items'][0]['id'] if group['items'] else ''
            gw_meta = (db.get_setting('engine_account_gateway_bindings_v1') or {}) if db else {}
            if isinstance(gw_meta, dict) and acct_id in (gw_meta.get(engine) or {}):
                gw_meta[engine].pop(acct_id, None)
                db.set_setting('engine_account_gateway_bindings_v1', gw_meta)
    else:
        group['active'] = choose(db, engine, activate)
    index[engine] = group
    db.set_setting(INDEX, index)
    return group


def _normalized_account_locks(raw) -> dict[str, str]:
    """把偏好中的账号锁收敛为「引擎 -> 非空账号 id」的字符串字典。"""
    if not isinstance(raw, dict):
        return {}
    out: dict[str, str] = {}
    for engine, account in raw.items():
        if not isinstance(engine, str) or not engine.strip():
            continue
        if not isinstance(account, str) or not account.strip():
            continue
        out[engine.strip()] = account.strip()
    return out


def sync_subagent_prefs_on_account_change(
    db,
    engine,
    new_account,
    *,
    previous_account: str = "",
    removed_account: str = "",
    main_engine: str = "",
    force: bool = False,
    lock: bool | None = None,
) -> tuple[bool, dict]:
    """引擎账号切换/移除后反向同步 ui_prefs 中的子代理账号。

    只调整账号字段，保留用户已选的模型与思考深度；已在跑的子代理由各自
    的账号快照隔离，不受本次偏好变更影响。lock 为 True/False 时同步维护
    手动锁定（含子代理锁），为 None 时按普通切号自动清理过期锁。
    返回 (是否写回, 更新后的偏好)。
    """
    # 统一收敛引擎标识，避免大小写/空白差异导致同引擎判定失效。
    engine_key = str(engine).strip()
    # 轻量 mock db 可能没有设置读写接口，缺能力时安全跳过。
    if db is None or engine is None or not engine_key or not callable(getattr(db, 'get_setting', None)) \
            or not callable(getattr(db, 'set_setting', None)):
        return False, {}
    original = db.get_setting("ui_prefs")
    original = deepcopy(original) if isinstance(original, dict) else {}
    prefs = deepcopy(original)
    eff_main_engine = str(main_engine or prefs.get("last_engine") or "").strip()
    target = str(new_account or "").strip()
    prev = str(previous_account or "").strip()
    removed = str(removed_account or "").strip()
    # 既无新账号、无被移除账号且未显式解锁时没有同步目标，直接返回避免把偏好误清空。
    if not target and not removed and lock is None:
        return False, original

    def _should_sync(cur) -> bool:
        """判定旧账号字段是否应跟随全局账号变更。"""
        value = str(cur or "").strip()
        if value == target:
            return False
        if removed and value == removed:
            return True
        if force:
            return True
        if engine_key != eff_main_engine:
            # 跨引擎或无法确认主引擎时，子代理账号应跟随本引擎全局账号。
            return True
        # 同引擎：仅未刻意分号（沿用上次全局账号或为空）时跟随，保留显式分号。
        return value == "" or value == prev

    # 账号锁规范化维护：只保留非空字符串映射，避免脏值残留阻断自动切号。
    locks = _normalized_account_locks(prefs.get("account_locks"))
    sub_locks = _normalized_account_locks(prefs.get("subagent_account_locks"))
    # a) 移除账号时，指向该账号的主审锁与子代理锁一并删除。
    if removed:
        if locks.get(engine_key) == removed:
            locks.pop(engine_key, None)
        if sub_locks.get(engine_key) == removed:
            sub_locks.pop(engine_key, None)
    if lock is True:
        # b) 用户显式锁定：记录主审锁；跨引擎时仅同步已存在的子代理锁（或强制同步）。
        if target:
            locks[engine_key] = target
            if engine_key != eff_main_engine and (engine_key in sub_locks or force):
                sub_locks[engine_key] = target
    elif lock is False:
        # c) 用户显式解锁：主审锁必删；跨引擎时子代理锁一并删除。
        locks.pop(engine_key, None)
        if engine_key != eff_main_engine:
            sub_locks.pop(engine_key, None)
    elif target:
        # d) 普通切号：旧锁与本次目标不一致时自动清除，避免下次发对话被拉回原账号。
        if locks.get(engine_key) and locks.get(engine_key) != target:
            locks.pop(engine_key, None)
    # 锁表清空时保留空字典而非删除键：这样清洗与广播能明确下发 {}，
    # 其他已打开的标签页收到后立即清除本地旧锁；原本就没有该键时不凭空写入。
    for key, table in (("account_locks", locks), ("subagent_account_locks", sub_locks)):
        if table:
            if prefs.get(key) != table:
                prefs[key] = table
        elif key in prefs:
            prefs[key] = {}

    models = prefs.get("subagent_models")
    if not isinstance(models, dict):
        models = None

    # 1) 默认子代理归属本引擎时，同步顶层字段与 per-engine 条目，保留模型与思考深度。
    if str(prefs.get("default_subagent") or "").strip() == engine_key:
        entry = models.get(engine_key) if models is not None else None
        cur_default = prefs.get("default_subagent_account")
        if not str(cur_default or "").strip() and isinstance(entry, dict):
            cur_default = entry.get("account")
        if _should_sync(cur_default):
            prefs["default_subagent_account"] = target
            if models is None:
                models = prefs["subagent_models"] = {}
            entry = models.get(engine_key)
            if not isinstance(entry, dict):
                entry = {
                    "model": prefs.get("default_subagent_model") or "",
                    "effort": prefs.get("default_subagent_effort") or "",
                }
                models[engine_key] = entry
            entry["account"] = target

    # 2) 即使默认子代理不是本引擎，也同步其 per-engine 账号条目，保留模型与思考深度。
    if isinstance(models, dict):
        entry = models.get(engine_key)
        if isinstance(entry, dict) and _should_sync(entry.get("account")):
            entry["account"] = target

    if prefs != original:
        db.set_setting("ui_prefs", prefs)
        return True, prefs
    return False, original


@contextmanager
def bound(db, engine=None, account=None, *, fresh=False):
    previous = None if fresh else _selection.get()
    if previous is not None:
        selected = previous
    else:
        selected = {
            e: g['active'] for e, g in all_accounts(db).items()
            if g.get('active')
        }
    if engine is not None:
        selected = {**selected, engine: account or DEFAULT}
    token = _selection.set(selected)
    try:
        yield
    finally:
        _selection.reset(token)


def pinned(fn=None, *, fresh=False):
    if fn is None:
        return lambda fn: pinned(fn, fresh=fresh)
    @wraps(fn)
    async def run(self, *args, **kwargs):
        with bound(self.db, fresh=fresh):
            return await fn(self, *args, **kwargs)
    return run


def active(db, engine):
    selection = _selection.get()
    if selection is not None:
        return selection.get(engine) or DEFAULT
    return accounts(db, engine).get('active') or DEFAULT


def scoped(key, account):
    return key if not account or account == DEFAULT else f'{key}:{account}'


def home(engine, account, legacy):
    if not account or account == DEFAULT:
        return Path(legacy)
    if engine not in ENGINE_SPECS or not isinstance(account, str) or not re.fullmatch('[0-9a-f]{32}', account):
        raise ValueError('无效的引擎账号')
    return ROOT / engine / account


def export_selection(env):
    env['TAILAI_ENGINE_ACCOUNTS'] = json.dumps(_selection.get() or {})


@contextmanager
def inherited(db, env):
    # 跨外壳调用的子任务沿用父轮次选择；只接受已登记账号或空引擎的初始默认项。
    with bound(db):
        if 'TAILAI_ENGINE_ACCOUNTS' in env:
            try:
                ids = json.loads(env['TAILAI_ENGINE_ACCOUNTS'])
            except (TypeError, ValueError):
                raise ValueError('子任务账号选择无效') from None
            if not isinstance(ids, dict):
                raise ValueError('子任务账号选择无效')
            selected = {}
            for engine, account in ids.items():
                if engine not in ENGINE_SPECS:
                    continue
                try:
                    selected[engine] = choose(db, engine, account, allow_initial_default=True)
                except ValueError:
                    # 长会话可能持有已解绑账号；优先跟随当前激活账号，再回退初始默认项。
                    current = accounts(db, engine).get('active') or ''
                    selected[engine] = choose(
                        db, engine, current or DEFAULT, allow_initial_default=True,
                    )
            token = _selection.set(selected)
            try:
                yield
            finally:
                _selection.reset(token)
        else:
            yield


def environment(env, engine, account):
    env.setdefault('HOME', str(_default_home(engine)))
    if engine in ('pi', 'openclaw'):
        target = home(engine, account, env['HOME'])
        if account != DEFAULT and not target.is_dir():
            raise ValueError('账号目录不存在')
        if account != DEFAULT:
            for key in list(env):
                if key.startswith(('PI_', 'OPENCLAW_', 'XDG_')) or key.endswith(('_API_KEY', '_TOKEN', '_CREDENTIALS', '_BASE_URL')):
                    env.pop(key, None)
        env.update(HOME=str(target), NODE_USE_ENV_PROXY='1')
        if engine == 'pi':
            env.setdefault('PI_CODING_AGENT_DIR', str(target / '.pi/agent'))
        else:
            state = env.setdefault('OPENCLAW_STATE_DIR', str(target / '.openclaw'))
            env.setdefault('OPENCLAW_CONFIG_PATH', str(Path(state) / 'openclaw.json'))
        return env
    if account == DEFAULT:
        if engine == 'kimi':
            env['KIMI_CODE_HOME'] = str(Path(env['HOME']) / '.kimi-code')
            env['KIMI_CODE_TRUST_WORKSPACE'] = '1'
        return env
    target = home(engine, account, env['HOME'])
    if not target.is_dir():
        raise ValueError('账号目录不存在，请检查服务端账号存储')
    # 不继承指向其他账号的外部配置路径或认证覆盖变量。
    overrides = ('XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME XDG_STATE_HOME XDG_RUNTIME_DIR '
                 'CODEX_HOME CODEX_API_KEY OPENAI_API_KEY OPENAI_BASE_URL OPENAI_ORG_ID '
                 'CLAUDE_CONFIG_DIR CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR '
                 'ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL '
                 'KIMI_SHARE_DIR KIMI_CONFIG_FILE KIMI_API_KEY KIMI_BASE_URL MOONSHOT_API_KEY '
                 'KIMI_CODE_HOME KIMI_CODE_BASE_URL KIMI_CODE_OAUTH_HOST KIMI_OAUTH_HOST '
                 'KIMI_MODEL_NAME KIMI_MODEL_API_KEY KIMI_MODEL_PROVIDER_TYPE KIMI_MODEL_BASE_URL '
                 'KIMI_MODEL_MAX_CONTEXT_SIZE KIMI_MODEL_THINKING_EFFORT KIMI_MODEL_ADAPTIVE_THINKING '
                 'KIMI_MODEL_CAPABILITIES KIMI_MODEL_DISPLAY_NAME KIMI_MODEL_OUTPUT_FORMAT '
                 'KIMI_MODEL_REASONING_KEY '
                 'GEMINI_CLI_HOME GEMINI_API_KEY GOOGLE_API_KEY GOOGLE_APPLICATION_CREDENTIALS '
                 'FACTORY_API_KEY FACTORY_CONFIG_DIR CODEBUDDY_API_KEY CODEBUDDY_AUTH_TOKEN '
                 'CODEBUDDY_CONFIG_DIR WORKBUDDY_CONFIG_DIR MUSE_AUTH_PATH MUSE_API_KEY META_API_KEY '
                 'DSH_HOME DEEPSEEK_API_KEY')
    for name in overrides.split():
        env.pop(name, None)
    env.update(HOME=str(target), MUSE_NO_AUTO_UPDATE='1')
    if cli_platform.is_windows_platform():
        env['USERPROFILE'] = str(target)
    # DeepSeek 独立账号槽位：把 dsh 的配置根指向槽位内 .dsh，实现凭据隔离。
    if engine == 'deepseek':
        env['DSH_HOME'] = str(target / '.dsh')
    if engine == 'kimi':
        env['KIMI_CODE_HOME'] = str(target / '.kimi-code')
        env['KIMI_CODE_TRUST_WORKSPACE'] = '1'
    return env


def snapshot(owner, attr, key, ttl):
    # 默认组合沿用旧库键，其余组合用稳定摘要隔离磁盘记录和在途任务。
    from .swr import Snapshot
    selected = tuple(sorted((e, a) for e, a in (_selection.get() or {}).items() if a != DEFAULT))
    if not hasattr(owner, '_account_snapshots'):
        owner._account_snapshots = {}
    entries = owner._account_snapshots.setdefault(attr, {(): getattr(owner, attr)})
    if selected not in entries:
        sig = hashlib.sha256(json.dumps(selected, separators=(',', ':')).encode()).hexdigest()[:12]
        entries[selected] = Snapshot(f'{key}:{sig}', ttl, owner.db)
    snap = entries[selected]
    setattr(owner, attr, snap)
    return snap


def invalidate_snapshots(owner, attr):
    entries = getattr(owner, '_account_snapshots', {}).get(attr)
    for snap in entries.values() if entries else (getattr(owner, attr),):
        snap.invalidate()
