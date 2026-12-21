"""工作台共享的引擎账号索引；此处不存储登录凭据。"""
from contextlib import contextmanager
from contextvars import ContextVar
from copy import deepcopy
from functools import wraps
from pathlib import Path
from typing import Any
import hashlib
import json
import os
import re
import shutil
import threading
import time
import uuid

from .config import (
    ACCOUNT_EXIT_POLICIES,
    ENGINE_SPECS,
    HOME_DIR,
    WORKBUDDY_ENGINES,
    WORKBUDDY_MAX_ACCOUNTS_PER_IP,
    WORKBUDDY_POOL_EXCLUDED_EXITS,
    WORKBUDDY_SITE_EXIT_ORDER,
    get_account_exit_policy,
    is_workbuddy_engine,
    merge_exits,
    workbuddy_engine_site,
)
from . import cli_platform

_INIT_HOME_DIR = HOME_DIR
ROOT = HOME_DIR / '.engine-accounts'
INDEX = 'engine_accounts_v1'
DEFAULT = 'default'
SITES = ('China', 'International')
SITE_LABELS = {'China': '中国站', 'International': '国际站'}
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
    if is_workbuddy_engine(engine):
        invalidate_workbuddy_site_cache(acct_id)
    directory = home(engine, acct_id, ROOT)
    if not directory.exists() and not directory.is_symlink():
        return None
    trash_dir = _trash_root()
    trash_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    trash_dir.chmod(0o700)
    timestamp = int(time.time())
    prefix = _storage_engine(engine)
    destination = trash_dir / f'{prefix}-{acct_id}-{timestamp}'
    sequence = 1
    while destination.exists() or destination.is_symlink():
        destination = trash_dir / f'{prefix}-{acct_id}-{timestamp}-{sequence}'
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


_EXT_ENGINE_RE = re.compile(r'^ext:([a-z0-9][a-z0-9_-]{0,47})$')


def is_discovered_engine(engine: Any) -> bool:
    """严格校验外部发现引擎标识，仅接受 ext:<slug> 且 slug 符合目录命名约束。"""
    return isinstance(engine, str) and bool(_EXT_ENGINE_RE.fullmatch(engine))


def _is_known_engine(engine: Any) -> bool:
    """判断引擎是否属于内置 ENGINE_SPECS 或合法 ext:<slug> 外部引擎。"""
    return isinstance(engine, str) and (engine in ENGINE_SPECS or is_discovered_engine(engine))


def _discovered_cli_id(engine: str) -> str:
    """从合法 ext:<slug> 中提取外部 CLI 标识。"""
    match = _EXT_ENGINE_RE.fullmatch(engine) if isinstance(engine, str) else None
    return match.group(1) if match else ''


def _storage_engine(engine: str) -> str:
    """映射底层存储目录键：WorkBuddy 共享 workbuddy，外部引擎避免路径含冒号。"""
    if is_workbuddy_engine(engine):
        return 'workbuddy'
    if is_discovered_engine(engine):
        return 'ext_' + _discovered_cli_id(engine)
    return str(engine or '')


def _registry_key(engine: str) -> str:
    """映射账号索引中的对外键：WorkBuddy 共享 workbuddy，其余保持原引擎标识。"""
    if is_workbuddy_engine(engine):
        return 'workbuddy'
    return str(engine or '')


def _raw_group(raw: dict, engine: str):
    """读取账号组，兼容外部引擎历史 ext_<slug> 内部键回退。"""
    if is_workbuddy_engine(engine):
        return raw.get('workbuddy')
    group = raw.get(engine)
    if group is None and is_discovered_engine(engine):
        group = raw.get(_storage_engine(engine))
    return group


def _load_effective_exits(db, exits: dict[str, dict[str, Any]] | None = None) -> dict[str, dict[str, Any]]:
    """读取当前全部有效出口配置，供 WorkBuddy 账号固定出口分配与校验复用。"""
    if isinstance(exits, dict) and exits:
        return exits
    db_exits = None
    if db is not None and callable(getattr(db, 'get_setting', None)):
        try:
            raw_exits = db.get_setting('custom_exits')
            if isinstance(raw_exits, dict):
                db_exits = raw_exits
        except Exception:
            db_exits = None
    return merge_exits(db_exits)


def _valid_concrete_exit_id(exits_map: dict[str, dict[str, Any]], exit_id: Any) -> str:
    """校验出口是否为当前有效且非 auto 的具体出口。"""
    eid = str(exit_id or '').strip()
    if not eid or eid == 'auto':
        return ''
    spec = exits_map.get(eid)
    if isinstance(spec, dict) and str(spec.get('mode') or '') != 'auto':
        return eid
    return ''


def _workbuddy_pool_candidates(site: str, exits_map: dict[str, dict[str, Any]]) -> list[str]:
    """返回指定站点可用于 WorkBuddy 自动分配的服务器出口顺序（排除 auto 与家宽）。"""
    site_name = 'International' if site == 'International' else 'China'
    ordered: list[str] = []
    for eid in WORKBUDDY_SITE_EXIT_ORDER.get(site_name, ()):
        if eid in WORKBUDDY_POOL_EXCLUDED_EXITS:
            continue
        if _valid_concrete_exit_id(exits_map, eid) and eid not in ordered:
            ordered.append(eid)
    for eid, spec in exits_map.items():
        if eid in WORKBUDDY_POOL_EXCLUDED_EXITS or eid in ordered:
            continue
        if isinstance(spec, dict) and str(spec.get('mode') or '') != 'auto':
            ordered.append(eid)
    return ordered


def _workbuddy_row_site(row: dict[str, Any]) -> str:
    """将 WorkBuddy 账号站点归类为 China 或 International（未标记历史项默认归 China）。"""
    return 'International' if str((row or {}).get('site') or '') == 'International' else 'China'


def _assign_missing_workbuddy_exits(
    items: list[dict[str, Any]],
    exits_map: dict[str, dict[str, Any]],
) -> tuple[dict[str, int], bool]:
    """为缺失或失效出口的 WorkBuddy 账号按站分配固定出口（单 IP 最多 5 个），返回各出口计数与是否有变更。"""
    counts: dict[str, int] = {}
    changed = False
    pending: list[dict[str, Any]] = []
    for row in items:
        existing = _valid_concrete_exit_id(exits_map, row.get('exit_id'))
        if existing:
            row['exit_id'] = existing
            counts[existing] = counts.get(existing, 0) + 1
        else:
            if row.get('exit_id'):
                changed = True
            pending.append(row)
    capacity = max(1, int(get_account_exit_policy('workbuddy').get('capacity') or 1))
    # 先按站点顺序分配：国内优先新加坡→家人云→VMRACK，国际优先 VMRACK→家人云→新加坡。
    for row in pending:
        site = _workbuddy_row_site(row)
        candidates = _workbuddy_pool_candidates(site, exits_map)
        chosen = next((eid for eid in candidates if counts.get(eid, 0) < capacity), '')
        if not chosen:
            # 兜底：历史存量超 15 个且无新增出口时，挑选当前人数最少的候选出口，避免读取阶段崩溃。
            chosen = min(candidates, key=lambda eid: counts.get(eid, 0)) if candidates else (
                'vmrack_us' if site == 'International' else 'oracle_sg'
            )
        row['exit_id'] = chosen
        counts[chosen] = counts.get(chosen, 0) + 1
        changed = True
    return counts, changed


def _discovered_spec(db, engine: str) -> dict[str, Any]:
    """按外部引擎标识解析已发现 CLI 规格，供登录态探活使用。"""
    cli_id = _discovered_cli_id(engine)
    if not cli_id:
        return {}
    try:
        from . import cli_discovery as cd
        result = cd.scan_discovered_clis(db) if db is not None else cd.scan_discovered_clis(None)
        for row in result.get('items', []) + result.get('custom_clis', []):
            if row.get('id') == cli_id:
                return dict(row)
        for item in cd.CLI_CATALOG:
            if item.get('id') == cli_id:
                return dict(item)
    except Exception:
        pass
    return {'id': cli_id, 'binary': cli_id, 'binaries': [cli_id]}


def default_account_logged_in(db, engine: str, *, home: Path | None = None) -> bool:
    """判断内置或外部引擎的默认槽位（共享 HOME_DIR）是否已登录。

    Codex 与 usage_core.has_local_auth 一致，仅非空官方 auth.json 才算默认账号已登录；
    本地 config.toml provider 可用于默认渠道展示与计费，但不构成账号登录态。
    """
    if not _is_known_engine(engine):
        return False
    target_home = Path(home) if home is not None else _default_home(engine)
    if is_discovered_engine(engine):
        from . import cli_discovery as cd
        spec = _discovered_spec(db, engine)
        try:
            result = cd.inspect_discovered_cli_auth(spec, home_dir=target_home)
        except Exception:
            return False
        return bool(result.get('logged_in'))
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
    if is_workbuddy_engine(engine):
        from .usage_core import inspect_workbuddy_local_auth
        auth = inspect_workbuddy_local_auth(target_home)
        if not auth.get('logged_in'):
            return False
        site = str(auth.get('site') or 'China')
        if engine == 'workbuddy_intl':
            return site == 'International'
        return site != 'International'
    from .usage_core import has_local_auth
    return bool(has_local_auth(target_home, engine))


def normalize_site(value: object) -> str:
    """规范化 WorkBuddy 站点标识；空值返回空串，非法值拒绝。"""
    if value is None:
        return ''
    text = str(value).strip()
    if not text:
        return ''
    low = text.lower()
    if low in ('china', 'cn', '中国', '中国站'):
        return 'China'
    if low in ('international', 'intl', 'global', '国际', '国际站'):
        return 'International'
    raise ValueError('无效的 WorkBuddy 站点')


_WORKBUDDY_SITE_CACHE_TTL = 60.0
# 键为 (account_id, 槽位 home 字符串)，值为 (指纹, 写入时间戳, 识别站点)。
# 指纹仅含路径与 mtime/size 元数据；识别站点仅保存规范化站点字符串
# （"" / "China" / "International"，与 SITES 及 inspect_workbuddy_local_auth 口径一致），
# 不保存 auth 字典、access_token 或其他探测结果字段，也不写数据库（S7）。
_WORKBUDDY_SITE_CACHE: dict[tuple[str, str], tuple[tuple, float, str]] = {}
_WORKBUDDY_SITE_CACHE_SITE_VALUES = ('',) + SITES
_WORKBUDDY_SITE_CACHE_LOCK = threading.RLock()
_WORKBUDDY_SITE_CANDIDATE_PATTERNS = (
    '*auth*',
    '*cred*',
    '*.info',
    'local_storage/*.info',
    'settings.json',
    'settings.local.json',
)


def _workbuddy_path_fingerprint(path: Path) -> tuple:
    """记录单个候选路径的存在性与轻量 stat 指纹（不读取文件内容）。"""
    try:
        stat_result = path.stat()
    except OSError:
        return (str(path), None, None)
    return (str(path), int(stat_result.st_mtime_ns), int(stat_result.st_size))


def _workbuddy_site_fingerprint(slot_home: Path) -> tuple:
    """计算与 inspect_workbuddy_local_auth 扫描范围一致的轻量文件系统指纹。"""
    home_path = Path(slot_home)
    parts: list[tuple] = [('home', str(home_path))]
    ext_auth_dir = home_path / '.local' / 'share' / 'CodeBuddyExtension' / 'Data' / 'Public' / 'auth'
    parts.append(('dir', str(ext_auth_dir), ext_auth_dir.exists()))
    if ext_auth_dir.exists():
        try:
            for candidate in sorted(ext_auth_dir.glob('*'), key=lambda p: str(p)):
                parts.append(_workbuddy_path_fingerprint(candidate))
        except OSError:
            parts.append(('glob_error', str(ext_auth_dir)))
    for dirname in ('.codebuddy', '.workbuddy'):
        candidate_dir = home_path / dirname
        dir_exists = candidate_dir.exists()
        parts.append(('dir', str(candidate_dir), dir_exists))
        if not dir_exists:
            continue
        local_storage = candidate_dir / 'local_storage'
        parts.append(('dir', str(local_storage), local_storage.exists()))
        matched: dict[str, Path] = {}
        for pattern in _WORKBUDDY_SITE_CANDIDATE_PATTERNS:
            try:
                for candidate in candidate_dir.glob(pattern):
                    matched[str(candidate)] = candidate
            except OSError:
                parts.append(('glob_error', str(candidate_dir), pattern))
        for key in sorted(matched):
            parts.append(_workbuddy_path_fingerprint(matched[key]))
    parts.append(_workbuddy_path_fingerprint(home_path / '.codebuddy.json'))
    return tuple(parts)


def _workbuddy_slot_home_for(account_id: str) -> Path | None:
    """解析 WorkBuddy 账号对应槽位目录；非法账号标识静默返回 None。"""
    try:
        legacy = _default_home('workbuddy')
        return Path(home('workbuddy', str(account_id), legacy))
    except Exception:
        return None


def invalidate_workbuddy_site_cache(
    home: Path | str | os.PathLike | None = None,
    *,
    account_id: str | None = None,
) -> None:
    """失效 WorkBuddy 站点识别缓存；不传参数清空全部。

    支持传槽位 home 目录精准失效，也兼容传纯账号 ID（匹配缓存账号键或解析其槽位 home）。
    """
    with _WORKBUDDY_SITE_CACHE_LOCK:
        if home is None and account_id is None:
            _WORKBUDDY_SITE_CACHE.clear()
            return
        target_homes: set[str] = set()
        target_accounts: set[str] = set()
        if account_id is not None:
            acct = str(account_id)
            target_accounts.add(acct)
            slot_home = _workbuddy_slot_home_for(acct)
            if slot_home is not None:
                target_homes.add(str(slot_home))
        if home is not None:
            try:
                raw_home = os.fspath(home)
            except TypeError:
                raw_home = str(home)
            if isinstance(raw_home, bytes):
                raw_home = raw_home.decode('utf-8', errors='replace')
            target_homes.add(str(raw_home))
            try:
                target_homes.add(str(Path(raw_home)))
            except (TypeError, ValueError):
                pass
            # 兼容旧调用传入纯账号 ID 字符串：同时按账号匹配并解析其槽位 home。
            target_accounts.add(str(raw_home))
            slot_home = _workbuddy_slot_home_for(str(raw_home))
            if slot_home is not None:
                target_homes.add(str(slot_home))
        for key in list(_WORKBUDDY_SITE_CACHE):
            key_account, key_home = key
            if key_account in target_accounts or key_home in target_homes:
                _WORKBUDDY_SITE_CACHE.pop(key, None)


def _detect_workbuddy_site(db, account_id: str) -> str:
    """从账号本地授权文件识别 WorkBuddy 站点，按 home 与候选文件指纹缓存，失败时返回空串。"""
    try:
        legacy = _default_home('workbuddy')
        slot_home = home('workbuddy', account_id, legacy)
        cache_key = (str(account_id), str(slot_home))
        fingerprint = _workbuddy_site_fingerprint(slot_home)
        with _WORKBUDDY_SITE_CACHE_LOCK:
            now = time.time()
            cached = _WORKBUDDY_SITE_CACHE.get(cache_key)
            if (
                cached is not None
                and cached[0] == fingerprint
                and 0 <= now - cached[1] < _WORKBUDDY_SITE_CACHE_TTL
            ):
                return cached[2]
            from .usage_core import inspect_workbuddy_local_auth
            auth = inspect_workbuddy_local_auth(slot_home)
            result = ''
            if auth.get('logged_in') is True and auth.get('site') in SITES:
                result = str(auth['site'])
            _WORKBUDDY_SITE_CACHE[cache_key] = (fingerprint, now, result)
            return result
    except Exception:
        pass
    return ''


def _sync_site_active(engine: str, group: dict, *, update_active: bool = False) -> None:
    """维护 WorkBuddy 双站各自默认激活记录。

    规范化读取时保留已有且有效的站点记录；仅显式切换激活账号时用全局 active 更新对应站点。
    """
    if engine != 'workbuddy':
        return
    items = [row for row in (group.get('items') or []) if isinstance(row, dict) and row.get('id')]
    sites_by_id = {str(row.get('id')): _workbuddy_row_site(row) for row in items}
    raw = group.get('site_active') if isinstance(group.get('site_active'), dict) else {}
    site_active: dict[str, str] = {}
    for site, acct in raw.items():
        site_name = normalize_site(site) if site else ''
        acct_id = str(acct or '')
        if site_name in SITES and sites_by_id.get(acct_id) == site_name:
            site_active[site_name] = acct_id
    if update_active:
        active_id = str(group.get('active') or '')
        active_site = sites_by_id.get(active_id)
        if active_site in SITES:
            site_active[active_site] = active_id
    has_site = any(site in SITES for site in sites_by_id.values()) or bool(site_active)
    if has_site:
        group['site_active'] = site_active
    else:
        group.pop('site_active', None)


def _resolve_site_active(group: dict, site_name: str) -> str:
    """在已规范化账号组内解析站点默认激活账号，绝不返回其他站点槽位。"""
    items = [row for row in (group.get('items') or []) if isinstance(row, dict) and row.get('id')]
    by_id = {str(row.get('id')): row for row in items}
    saved = str((group.get('site_active') or {}).get(site_name) or '')
    if saved and saved in by_id and _workbuddy_row_site(by_id[saved]) == site_name:
        return saved
    active_id = str(group.get('active') or '')
    if active_id in by_id and _workbuddy_row_site(by_id[active_id]) == site_name:
        return active_id
    for row in items:
        if _workbuddy_row_site(row) == site_name:
            return str(row.get('id'))
    return ''


def _normalize_workbuddy_storage(
    db,
    raw: dict | None,
    *,
    exits: dict[str, dict[str, Any]] | None = None,
    detected_sites: dict[str, str] | None = None,
) -> dict:
    """规范化共享的底层 WorkBuddy 全量账号表（含双站站点识别、双站激活与固定出口）。"""
    default_ready = default_account_logged_in(db, 'workbuddy') or default_account_logged_in(db, 'workbuddy_intl')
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
    site_cache = detected_sites if detected_sites is not None else {}
    for row in items:
        row_id = str(row['id'])
        if row_id not in site_cache:
            site_cache[row_id] = _detect_workbuddy_site(db, row_id)
        detected = site_cache[row_id]
        if detected in SITES:
            row['site'] = detected
        elif row.get('site') not in SITES:
            row.pop('site', None)
    exits_map = _load_effective_exits(db, exits)
    exit_usage, _ = _assign_missing_workbuddy_exits(items, exits_map)
    active_id = str(raw.get('active') or '') if isinstance(raw, dict) else ''
    item_ids = [row['id'] for row in items]
    if active_id not in item_ids:
        active_id = item_ids[0] if item_ids else ''
    group = {'active': active_id, 'items': items}
    if isinstance(raw, dict) and isinstance(raw.get('site_active'), dict):
        group['site_active'] = dict(raw['site_active'])
    _sync_site_active('workbuddy', group)
    site_active_ids: dict[str, str] = {}
    for site_name in SITES:
        resolved = _resolve_site_active(group, site_name)
        if not resolved and site_name == 'China':
            # 历史未标注站点的槽位默认归中国站。
            resolved = next((str(r['id']) for r in items if _workbuddy_row_site(r) == 'China'), '')
        site_active_ids[site_name] = resolved
    group['site_active_ids'] = site_active_ids
    effective_site_active = {site: acct for site, acct in site_active_ids.items() if acct}
    if effective_site_active:
        group['site_active'] = effective_site_active
    active_row = next((row for row in items if str(row.get('id')) == str(active_id)), None)
    group['active_site'] = _workbuddy_row_site(active_row) if active_row else ''
    group['workbuddy_exit_usage'] = exit_usage
    group['workbuddy_exit_limit'] = WORKBUDDY_MAX_ACCOUNTS_PER_IP
    for row in items:
        row_id = str(row.get('id') or '')
        row_site = _workbuddy_row_site(row)
        row['active'] = row_id == str(active_id)
        row['site_active'] = bool(str(site_active_ids.get(row_site) or '') == row_id)
    return group


def _workbuddy_engine_view(db, engine: str, storage: dict) -> dict:
    """从底层共享 WorkBuddy 全量表中切分出指定逻辑引擎（国内/国际）的独立账号视图。"""
    target_site = workbuddy_engine_site(engine) or 'China'
    all_items = storage.get('items') or []
    filtered = [dict(row) for row in all_items if _workbuddy_row_site(row) == target_site]
    filtered_ids = {str(row['id']) for row in filtered}
    site_active_ids = dict(storage.get('site_active_ids') or {})
    active_id = str(site_active_ids.get(target_site) or '')
    if active_id not in filtered_ids:
        storage_active = str(storage.get('active') or '')
        if storage_active in filtered_ids:
            active_id = storage_active
        else:
            active_id = str(filtered[0]['id']) if filtered else ''
    for row in filtered:
        row_id = str(row['id'])
        if row.get('site') not in SITES:
            row['site'] = target_site
        row['active'] = row_id == active_id
        row['site_active'] = row_id == active_id
    return {
        'active': active_id,
        'items': filtered,
        'site': target_site,
        'active_site': target_site if filtered else '',
        'site_active': dict(storage.get('site_active') or {}),
        'site_active_ids': site_active_ids,
        'workbuddy_exit_usage': dict(storage.get('workbuddy_exit_usage') or {}),
        'workbuddy_exit_limit': WORKBUDDY_MAX_ACCOUNTS_PER_IP,
    }


def _normalize_group(db, engine: str, raw: dict | None) -> dict:
    """收敛账号组：剔除未登录的默认占位项，补齐已登录默认项并修正 active。"""
    if is_workbuddy_engine(engine):
        storage = _normalize_workbuddy_storage(db, raw)
        return _workbuddy_engine_view(db, engine, storage)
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


def all_workbuddy_accounts(db, *, exits: dict[str, dict[str, Any]] | None = None) -> dict:
    """返回 WorkBuddy 国内与国际合并的底层规范化全量账号表。"""
    raw = _raw_registry(db)
    return _normalize_workbuddy_storage(db, raw.get('workbuddy'), exits=exits)


def _account_pool_candidates(engine: str, site: str | None, exits_map: dict[str, dict[str, Any]]) -> list[str]:
    """按引擎策略返回候选出口顺序，默认排除智能分流与家宽。"""
    policy = get_account_exit_policy(engine)
    excluded = {str(eid) for eid in (policy.get('exclude') or ())}
    site_name = 'International' if site == 'International' else 'China'
    order = policy.get('pool_order') or ()
    if isinstance(order, dict):
        order = order.get(site_name) or WORKBUDDY_SITE_EXIT_ORDER.get(site_name) or WORKBUDDY_SITE_EXIT_ORDER['China']
    ordered: list[str] = []
    for eid in order:
        if eid in excluded:
            continue
        if _valid_concrete_exit_id(exits_map, eid) and eid not in ordered:
            ordered.append(eid)
    for eid, spec in exits_map.items():
        if eid in excluded or eid in ordered:
            continue
        if isinstance(spec, dict) and str(spec.get('mode') or '') != 'auto':
            ordered.append(eid)
    return ordered


def account_exit_policy(engine: str, db=None) -> dict[str, Any]:
    """返回后端与前端共用的账号固定出口策略元数据。"""
    eid = str(engine or '').strip()
    policy = get_account_exit_policy(eid)
    exits_map = _load_effective_exits(db)
    site = workbuddy_engine_site(eid) or None
    return {
        'engine': eid,
        'enabled': bool(policy.get('enabled')),
        'allow_bind': bool(policy.get('allow_bind')),
        'capacity': max(1, int(policy.get('capacity') or 1)),
        'group': str(policy.get('group') or eid),
        'site_aware': bool(policy.get('site_aware')),
        'pool_order': deepcopy(policy.get('pool_order') or ()),
        'exclude': tuple(policy.get('exclude') or ()),
        'candidates': _account_pool_candidates(eid, site, exits_map),
    }


def engine_exit_counts(
    db,
    engine: str,
    *,
    exits: dict[str, dict[str, Any]] | None = None,
    exclude_account: str = '',
) -> dict[str, int]:
    """按策略共享组统计槽位占用，并去重 WorkBuddy 等共享底层存储键。"""
    policy = get_account_exit_policy(engine)
    group_name = str(policy.get('group') or engine or '')
    group_engines = {
        name for name, candidate in ACCOUNT_EXIT_POLICIES.items()
        if str((candidate or {}).get('group') or name) == group_name
    }
    group_engines.add(str(engine or ''))
    exits_map = _load_effective_exits(db, exits)
    raw = _raw_registry(db)
    counts: dict[str, int] = {}
    excluded = str(exclude_account or '').strip()
    # 同一 group 可能包含多个逻辑引擎，但它们未必对应不同底层存储；先按存储键去重再计数。
    seen_storage: set[str] = set()
    for name in group_engines:
        if not name:
            continue
        storage_key = _storage_engine(name)
        if storage_key in seen_storage:
            continue
        seen_storage.add(storage_key)
        storage = _raw_group(raw, name) or {}
        for row in (storage.get('items') or []) if isinstance(storage, dict) else []:
            if not isinstance(row, dict) or (excluded and str(row.get('id') or '') == excluded):
                continue
            eid = _valid_concrete_exit_id(exits_map, row.get('exit_id'))
            if eid:
                counts[eid] = counts.get(eid, 0) + 1
    return counts


def pick_account_exit(
    db,
    engine: str,
    *,
    site: str | None = None,
    exits: dict[str, dict[str, Any]] | None = None,
    exclude_account: str = '',
    counts: dict[str, int] | None = None,
) -> str:
    """按引擎独立容量挑选未满候选出口，无可用槽位时明确拒绝。"""
    policy = get_account_exit_policy(engine)
    capacity = max(1, int(policy.get('capacity') or 1))
    exits_map = _load_effective_exits(db, exits)
    used = dict(counts) if counts is not None else engine_exit_counts(
        db, engine, exits=exits_map, exclude_account=exclude_account,
    )
    for eid in _account_pool_candidates(engine, site, exits_map):
        if used.get(eid, 0) < capacity:
            return eid
    label = 'WorkBuddy' if is_workbuddy_engine(engine) else str(engine)
    raise ValueError(
        f'所有可用服务器出口均已达到单 IP 最多 {capacity} 个 {label} 账号上限，请先新增独立出口或释放旧账号'
    )


def validate_account_exit_assignment(
    db,
    engine: str,
    exit_id: Any,
    *,
    exits: dict[str, dict[str, Any]] | None = None,
    exclude_account: str = '',
    counts: dict[str, int] | None = None,
    allow_empty: bool | None = None,
) -> str:
    """校验固定出口与独立容量；非强制引擎可按策略传空串解绑。"""
    policy = get_account_exit_policy(engine)
    if not policy.get('allow_bind'):
        raise ValueError(f'{engine} 不支持账号级固定出口设置')
    eid = str(exit_id or '').strip()
    can_unbind = bool(policy.get('enabled') is False and policy.get('allow_bind'))
    if allow_empty is not None:
        can_unbind = bool(allow_empty and can_unbind)
    # auto 永远不是具体固定出口，即使调用方允许空串解绑也必须拒绝。
    if eid == 'auto':
        raise ValueError(f'{engine} 账号必须绑定具体固定出口，不能设为智能分流')
    if not eid:
        if can_unbind:
            return ''
        raise ValueError(f'{engine} 账号必须绑定具体固定出口，不能设为智能分流')
    exits_map = _load_effective_exits(db, exits)
    if eid not in _account_pool_candidates(engine, None, exits_map):
        raise ValueError(f'无效的出口标识：{eid}')
    capacity = max(1, int(policy.get('capacity') or 1))
    used = dict(counts) if counts is not None else engine_exit_counts(
        db, engine, exits=exits_map, exclude_account=exclude_account,
    )
    current = used.get(eid, 0)
    if current >= capacity:
        label = str((exits_map.get(eid) or {}).get('name') or eid)
        engine_label = 'WorkBuddy' if is_workbuddy_engine(engine) else str(engine)
        raise ValueError(
            f'出口「{label}」已绑定 {current}/{capacity} 个 {engine_label} 账号，已达单 IP 防风控上限，请选择其他出口'
        )
    return eid


def _persist_lazy_account_exit(db, engine: str, account_id: str, eid: str) -> None:
    """仅强制自动分配引擎可调用：将懒分配结果写回原账号行。"""
    raw = _raw_registry(db)
    key = _registry_key(engine)
    group = _raw_group(raw, engine)
    if not isinstance(group, dict):
        return
    for row in group.get('items') or []:
        if isinstance(row, dict) and str(row.get('id') or '') == account_id:
            row['exit_id'] = eid
            db.set_setting(INDEX, raw)
            return


def account_exit_id(
    db,
    engine: str,
    account_id: str = '',
    *,
    exits: dict[str, dict[str, Any]] | None = None,
) -> str:
    """返回账号有效固定出口；非强制引擎未绑定时返回空串，保持原路由。"""
    policy = get_account_exit_policy(engine)
    if not is_workbuddy_engine(engine) and db is None:
        return ''
    exits_map = _load_effective_exits(db, exits)
    acct = str(account_id or '').strip()
    if not acct:
        acct = active(db, engine) if db is not None else ''
    if is_workbuddy_engine(engine):
        rows = (all_workbuddy_accounts(db, exits=exits_map).get('items') or []) if db is not None else []
    else:
        group = _raw_registry(db).get(_storage_engine(engine)) if db is not None else None
        rows = (group.get('items') or []) if isinstance(group, dict) else []
    for row in rows:
        if str(row.get('id') or '') == acct:
            valid = _valid_concrete_exit_id(exits_map, row.get('exit_id'))
            if valid:
                return valid
            break
    if not policy.get('enabled'):
        return ''
    if db is not None and acct:
        try:
            chosen = pick_account_exit(db, engine, site=workbuddy_engine_site(engine) or None,
                                       exits=exits_map, exclude_account=acct)
            _persist_lazy_account_exit(db, engine, acct, chosen)
            return chosen
        except ValueError:
            pass
    fallback = str((ENGINE_SPECS.get(engine) or {}).get('default_exit') or 'oracle_sg')
    return _valid_concrete_exit_id(exits_map, fallback) or 'oracle_sg'


def ensure_account_exits(
    db,
    *,
    exits: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """幂等持久化所有强制自动分配引擎的存量固定出口，不触碰非强制引擎。"""
    if db is None:
        return {}
    raw = _raw_registry(db)
    exits_map = _load_effective_exits(db, exits)
    result: dict[str, Any] = {}
    wb = ensure_workbuddy_account_exits(db, exits=exits_map)
    if wb is not None:
        result['workbuddy'] = wb
    for engine in ENGINE_SPECS:
        policy = get_account_exit_policy(engine)
        if not policy.get('enabled') or is_workbuddy_engine(engine):
            continue
        group = _raw_group(raw, engine)
        if not isinstance(group, dict):
            continue
        rows = [dict(row) for row in (group.get('items') or []) if isinstance(row, dict)]
        changed = False
        used = engine_exit_counts(db, engine, exits=exits_map)
        capacity = max(1, int(policy.get('capacity') or 1))
        for row in rows:
            if _valid_concrete_exit_id(exits_map, row.get('exit_id')):
                continue
            chosen = next((eid for eid in _account_pool_candidates(engine, None, exits_map)
                           if used.get(eid, 0) < capacity), '')
            if chosen:
                row['exit_id'] = chosen
                used[chosen] = used.get(chosen, 0) + 1
                changed = True
            # 历史超容量数据保留原值，避免启动读取崩溃；后续显式写入仍会硬拦截。
        if changed:
            raw[_registry_key(engine)] = {**group, 'items': rows}
            db.set_setting(INDEX, raw)
            group = raw[_registry_key(engine)]
        result[engine] = group
    return result


def workbuddy_exit_counts(
    db,
    *,
    exits: dict[str, dict[str, Any]] | None = None,
    exclude_account: str = '',
) -> dict[str, int]:
    """兼容包装：合并统计国内与国际全部 WorkBuddy 账号占用数。"""
    storage = all_workbuddy_accounts(db, exits=exits)
    counts: dict[str, int] = {}
    excluded = str(exclude_account or '').strip()
    for row in storage.get('items') or []:
        if excluded and str(row.get('id') or '') == excluded:
            continue
        eid = str(row.get('exit_id') or '').strip()
        if eid:
            counts[eid] = counts.get(eid, 0) + 1
    return counts


def pick_workbuddy_exit(
    db,
    site: str,
    *,
    exits: dict[str, dict[str, Any]] | None = None,
    exclude_account: str = '',
    counts: dict[str, int] | None = None,
) -> str:
    """兼容包装：保持 WorkBuddy 原站点顺序与单 IP 五个账号语义。"""
    return pick_account_exit(db, 'workbuddy', site=site, exits=exits,
                             exclude_account=exclude_account, counts=counts)


def validate_workbuddy_exit_assignment(
    db,
    exit_id: Any,
    *,
    exits: dict[str, dict[str, Any]] | None = None,
    exclude_account: str = '',
    counts: dict[str, int] | None = None,
) -> str:
    """兼容包装：WorkBuddy 固定出口必须具体且共享组不超过五个。"""
    return validate_account_exit_assignment(db, 'workbuddy', exit_id, exits=exits,
        exclude_account=exclude_account, counts=counts, allow_empty=False)


def ensure_workbuddy_account_exits(
    db,
    *,
    exits: dict[str, dict[str, Any]] | None = None,
) -> dict | None:
    """兼容包装：幂等持久化 WorkBuddy 双站存量固定出口。"""
    if db is None:
        return None
    raw = _raw_registry(db)
    group = raw.get('workbuddy')
    if not isinstance(group, dict):
        return None
    exits_map = _load_effective_exits(db, exits)
    raw_items = {str(r.get('id') or ''): r for r in (group.get('items') or []) if isinstance(r, dict)}
    normalized = _normalize_workbuddy_storage(db, group, exits=exits_map)
    changed = False
    for row in normalized.get('items') or []:
        orig = raw_items.get(str(row.get('id') or '')) or {}
        if row.get('exit_id') != orig.get('exit_id') or row.get('site') != orig.get('site'):
            changed = True
            break
    if changed or normalized.get('site_active') != group.get('site_active'):
        persisted = {
            'active': normalized['active'],
            'items': normalized['items'],
            **({'site_active': normalized['site_active']} if normalized.get('site_active') else {}),
        }
        raw['workbuddy'] = persisted
        db.set_setting(INDEX, raw)
        invalidate_workbuddy_site_cache()
    return normalized


def sync_workbuddy_account_sites(db):
    """将各 WorkBuddy 槽位从本地授权识别到的站点及固定出口写回账号索引。"""
    if db is None:
        return None
    raw = _raw_registry(db)
    group = raw.get('workbuddy')
    if not isinstance(group, dict):
        return None
    raw_items = {str(row.get('id') or ''): row for row in (group.get('items') or [])
                 if isinstance(row, dict)}
    detected_sites: dict[str, str] = {}
    normalized = _normalize_workbuddy_storage(db, group, detected_sites=detected_sites)
    changed = False
    rows = []
    cooldown_changed = []
    for row in normalized.get('items') or []:
        item = dict(row)
        if item.get('id'):
            row_id = str(item['id'])
            detected = detected_sites.get(row_id)
            if detected is None:
                detected = _detect_workbuddy_site(db, row_id)
                detected_sites[row_id] = detected
            original = raw_items.get(row_id) or {}
            if detected and item.get('site') != detected:
                item['site'] = detected
                cooldown_changed.append(row_id)
            if item.get('site') != original.get('site') or item.get('exit_id') != original.get('exit_id'):
                changed = True
        rows.append(item)
    if changed:
        persisted = {
            'active': normalized['active'],
            'items': rows,
            **({'site_active': normalized.get('site_active') or {}} if normalized.get('site_active') else {}),
        }
        _sync_site_active('workbuddy', persisted)
        raw['workbuddy'] = persisted
        db.set_setting(INDEX, raw)
        normalized = _normalize_workbuddy_storage(db, persisted, detected_sites=detected_sites)
    for acct_id in cooldown_changed:
        clear_account_cooldown(db, 'workbuddy', acct_id)
    invalidate_workbuddy_site_cache()
    return normalized


def _safe_slot_file(slot_home: Path, rel: str | Path) -> Path | None:
    """严格校验槽位目录内真实普通文件，拒绝符号链接逃逸与目录外路径。"""
    try:
        root = Path(slot_home).resolve()
    except (OSError, RuntimeError):
        return None
    rel_path = Path(rel)
    if rel_path.is_absolute() or not rel_path.parts or any(
            part in ('', '.', '..') for part in rel_path.parts):
        return None
    path = Path(slot_home) / rel_path
    try:
        current = Path(slot_home)
        for part in rel_path.parts:
            current = current / part
            if current.is_symlink():
                return None
        if not path.is_file():
            return None
        resolved = path.resolve()
        if resolved == root or root not in resolved.parents:
            return None
        return path
    except (OSError, RuntimeError):
        return None


def _create_trash_dir(prefix: str) -> Path:
    """创建 0700 权限的回收站归档目录，名称冲突时追加序号。"""
    trash_root = _trash_root()
    trash_root.mkdir(mode=0o700, parents=True, exist_ok=True)
    trash_root.chmod(0o700)
    timestamp = int(time.time())
    base_name = f'{prefix}-{timestamp}'
    dest_dir = trash_root / base_name
    sequence = 1
    while dest_dir.exists() or dest_dir.is_symlink():
        dest_dir = trash_root / f'{base_name}-{sequence}'
        sequence += 1
    dest_dir.mkdir(mode=0o700)
    dest_dir.chmod(0o700)
    return dest_dir


def _move_file_to_trash(src: Path, rel: Path, dest_dir: Path) -> Path:
    """将槽位内文件安全移入回收站归档目录，归档文件收紧为 0600。"""
    dest = dest_dir / rel
    dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        dest.parent.chmod(0o700)
    except OSError:
        pass
    shutil.move(str(src), str(dest))
    if dest.exists():
        dest.chmod(0o600)
    return dest


def _backup_file_to_trash(src: Path, rel: Path, dest_dir: Path) -> Path:
    """备份混合配置文件原件到回收站，不移动原文件。"""
    dest = dest_dir / rel
    dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        dest.parent.chmod(0o700)
    except OSError:
        pass
    shutil.copy2(str(src), str(dest))
    dest.chmod(0o600)
    return dest


def _atomic_write_text(path: Path, text: str, *, mode: int = 0o600) -> None:
    """以临时文件 + os.replace 原子写回文本，避免半写入损坏混合配置。"""
    tmp = path.parent / f'.{path.name}.tmp.{uuid.uuid4().hex}'
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8', newline='') as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(str(tmp), mode)
        os.replace(str(tmp), str(path))
    except Exception:
        try:
            os.unlink(str(tmp))
        except OSError:
            pass
        raise


def _contains_workbuddy_auth_token(value: Any) -> bool:
    """递归判断 JSON 结构是否包含非空 WorkBuddy 认证令牌字段。"""
    token_keys = ('accessToken', 'access_token', 'refreshToken', 'refresh_code',
                  'apiKey', 'api_key', 'token')
    if isinstance(value, dict):
        for key, item in value.items():
            if key in token_keys and isinstance(item, str) and item.strip():
                return True
            if _contains_workbuddy_auth_token(item):
                return True
    elif isinstance(value, list):
        return any(_contains_workbuddy_auth_token(item) for item in value)
    return False


def _collect_workbuddy_auth_files(slot_home: Path) -> list[Path]:
    """按白名单收集槽位内待归档的 WorkBuddy 授权凭据文件。"""
    slot_home = Path(slot_home)
    try:
        slot_root = slot_home.resolve()
    except OSError:
        return []
    found: dict[Path, Path] = {}

    def _is_safe_file(path: Path) -> bool:
        """仅接受槽位目录内真实普通文件，避免误移符号链接或目录外文件。"""
        try:
            if not path.is_file() or path.is_symlink():
                return False
            resolved = path.resolve()
            return resolved != slot_root and slot_root in resolved.parents
        except OSError:
            return False

    # 优先收集 CodeBuddyExtension 授权目录下的全部文件（如腾讯云登录凭据）。
    ext_auth_dir = slot_home / '.local' / 'share' / 'CodeBuddyExtension' / 'Data' / 'Public' / 'auth'
    if ext_auth_dir.is_dir():
        try:
            for fp in sorted(ext_auth_dir.rglob('*')):
                if _is_safe_file(fp):
                    found[fp.relative_to(slot_home)] = fp
        except OSError:
            pass

    # 仅归档真实含认证令牌的 .info / auth / cred 文件，绝不触碰模型目录缓存。
    for dirname in ('.codebuddy', '.workbuddy'):
        base = slot_home / dirname
        if not base.is_dir():
            continue
        candidates: list[Path] = []
        try:
            candidates.extend(sorted(base.glob('*.info')))
            candidates.extend(sorted(base.glob('*auth*')))
            candidates.extend(sorted(base.glob('*cred*')))
            local_storage = base / 'local_storage'
            if local_storage.is_dir():
                candidates.extend(sorted(local_storage.rglob('*.info')))
        except OSError:
            continue
        for fp in candidates:
            if not _is_safe_file(fp):
                continue
            try:
                parsed = json.loads(fp.read_text(encoding='utf-8', errors='replace'))
            except (OSError, ValueError):
                continue
            if _contains_workbuddy_auth_token(parsed):
                found[fp.relative_to(slot_home)] = fp

    return [found[rel] for rel in sorted(found, key=lambda p: p.as_posix())]


def archive_workbuddy_account_auth(db, account_id: str, *, engine: str = 'workbuddy') -> dict:
    """将 WorkBuddy（国内或国际）指定槽位的本地授权凭据归档到回收站，保留槽位、固定出口与模型缓存。"""
    target_id = str(account_id or '').strip()
    if is_workbuddy_engine(engine):
        storage = all_workbuddy_accounts(db)
        if any(row['id'] == target_id for row in storage.get('items') or []):
            acct_id = target_id
        else:
            acct_id = choose(db, engine, target_id)
    else:
        acct_id = choose(db, 'workbuddy', target_id)
    if acct_id == DEFAULT:
        raise ValueError('默认账号槽位不支持换绑清理，请新建独立账号槽位')
    slot_home = home('workbuddy', acct_id, _default_home('workbuddy'))
    invalidate_workbuddy_site_cache(acct_id)
    targets = _collect_workbuddy_auth_files(slot_home)
    if not targets:
        return {'archived': False, 'files': []}

    dest_dir = _create_trash_dir(f'workbuddy-auth-{acct_id}')

    moved: list[str] = []
    for src in targets:
        rel = src.relative_to(slot_home)
        _move_file_to_trash(src, rel, dest_dir)
        moved.append(rel.as_posix())

    # 凭据移出后同步站点识别结果；无落盘凭据的槽位会保留原有人工指定站点与固定出口。
    sync_workbuddy_account_sites(db)
    return {'archived': True, 'trash_dir': str(dest_dir), 'files': moved}


class _LogoutArchive:
    """一次退出登录操作的回收站归档会话：无凭据时保持惰性，不创建空回收站目录。"""

    def __init__(self, engine: str, account_id: str, slot_home: Path):
        self.engine = engine
        self.account_id = account_id
        self.slot_home = Path(slot_home)
        self.prefix = f'{_storage_engine(engine)}-logout-{account_id}'
        self.trash_dir: Path | None = None
        self.files: list[str] = []
        self._seen: set[str] = set()
        self.moved = False
        self.cleaned = False

    def _ensure_dir(self) -> Path:
        if self.trash_dir is None:
            self.trash_dir = _create_trash_dir(self.prefix)
        return self.trash_dir

    def _record(self, rel: Path) -> None:
        key = rel.as_posix()
        if key not in self._seen:
            self._seen.add(key)
            self.files.append(key)

    def archive_rel(self, rel: str | Path) -> bool:
        rel_path = Path(rel)
        path = _safe_slot_file(self.slot_home, rel_path)
        if path is None:
            return False
        dest_dir = self._ensure_dir()
        _move_file_to_trash(path, rel_path, dest_dir)
        self._record(rel_path)
        self.moved = True
        return True

    def archive_rels(self, rels) -> list[str]:
        done: list[str] = []
        for rel in rels:
            if self.archive_rel(rel):
                done.append(Path(rel).as_posix())
        return done

    def archive_glob(self, rel_dir: str, pattern: str) -> list[str]:
        base = self.slot_home / rel_dir
        if not base.is_dir():
            return []
        try:
            candidates = sorted(base.glob(pattern))
        except OSError:
            return []
        done: list[str] = []
        for fp in candidates:
            try:
                rel = fp.relative_to(self.slot_home)
            except ValueError:
                continue
            if self.archive_rel(rel):
                done.append(rel.as_posix())
        return done

    def backup_and_rewrite(self, rel: str | Path, transform) -> bool:
        rel_path = Path(rel)
        path = _safe_slot_file(self.slot_home, rel_path)
        if path is None:
            return False
        try:
            raw = path.read_text(encoding='utf-8', errors='replace')
        except OSError:
            return False
        try:
            new_text = transform(raw)
        except Exception:
            return False
        if new_text is None or new_text == raw:
            return False
        dest_dir = self._ensure_dir()
        _backup_file_to_trash(path, rel_path, dest_dir)
        _atomic_write_text(path, new_text)
        self._record(rel_path)
        self.cleaned = True
        return True


def _json_clean_transform(cleaner):
    """构造仅对 dict 型 JSON 做字段级清理的转换器，无变更时返回 None。"""
    def transform(raw: str) -> str | None:
        try:
            data = json.loads(raw)
        except (TypeError, ValueError):
            return None
        if not isinstance(data, dict):
            return None
        if not cleaner(data):
            return None
        return json.dumps(data, ensure_ascii=False, indent=2) + '\n'
    return transform


def _contains_nonempty_key(value: Any, keys: tuple[str, ...]) -> bool:
    """递归判断 JSON 结构是否含指定键的非空字符串值。"""
    if isinstance(value, dict):
        for key, item in value.items():
            if key in keys and isinstance(item, str) and item.strip():
                return True
            if _contains_nonempty_key(item, keys):
                return True
    elif isinstance(value, list):
        return any(_contains_nonempty_key(item, keys) for item in value)
    return False


def _strip_api_key_toml_lines(raw: str) -> str | None:
    """移除 config.toml 中非空 api_key 赋值行，保留其他配置。"""
    out: list[str] = []
    changed = False
    for line in raw.splitlines(keepends=True):
        body = line.rstrip('\r\n')
        match = re.match(r'^\s*api_key\s*=\s*(.+)$', body)
        if match:
            value = match.group(1).split('#', 1)[0].strip().strip('"\'').strip()
            if value:
                changed = True
                continue
        out.append(line)
    return ''.join(out) if changed else None


def _strip_env_key_lines(raw: str, key: str) -> str | None:
    """移除 .env 中指定键的非空赋值行。"""
    pattern = re.compile(r'^\s*(?:export\s+)?' + re.escape(key) + r'\s*=\s*(.*)$')
    out: list[str] = []
    changed = False
    for line in raw.splitlines(keepends=True):
        body = line.rstrip('\r\n')
        match = pattern.match(body)
        if match:
            value = match.group(1).split('#', 1)[0].strip().strip('"\'').strip()
            if value:
                changed = True
                continue
        out.append(line)
    return ''.join(out) if changed else None


def _clean_claude_json(data: dict) -> bool:
    if data.get('oauthAccount'):
        data.pop('oauthAccount', None)
        return True
    return False


def _clean_workbuddy_mixed_config(data: dict) -> bool:
    changed = False

    def walk(node: dict) -> None:
        nonlocal changed
        for key in ('apiKey', 'accessToken', 'access_token'):
            if key in node:
                del node[key]
                changed = True
        env = node.get('env')
        if isinstance(env, dict) and 'CODEBUDDY_API_KEY' in env:
            del env['CODEBUDDY_API_KEY']
            changed = True
        for child in list(node.values()):
            if isinstance(child, dict):
                walk(child)

    walk(data)
    return changed


def _clean_pi_models(data: dict) -> bool:
    changed = False
    providers = data.get('providers')
    items = (providers.values() if isinstance(providers, dict)
             else providers if isinstance(providers, list) else ())
    for provider in items:
        if isinstance(provider, dict) and 'apiKey' in provider:
            del provider['apiKey']
            changed = True
    return changed


def _kimi_db_has_api_key(db, account_id: str) -> bool:
    """检测该账号在 Hub DB 中是否仍配置专属 kimi_config api_key。"""
    if db is None or not callable(getattr(db, 'get_setting', None)):
        return False
    try:
        from .custom_providers import KIMI_CONFIG_KEY
    except Exception:
        KIMI_CONFIG_KEY = 'kimi_coding_config'
    try:
        raw = db.get_setting(scoped(KIMI_CONFIG_KEY, account_id)) or {}
    except Exception:
        return False
    return isinstance(raw, dict) and bool(str(raw.get('api_key') or '').strip())


def _resolve_logout_slot(db, engine: str, account_id: str) -> tuple[str, Path]:
    """解析退出登录目标槽位：显式放行 default，多账号槽位走独立目录。"""
    target_id = str(account_id or '').strip()
    if not target_id:
        raise ValueError('请指定要退出登录的账号')
    if is_workbuddy_engine(engine):
        storage = all_workbuddy_accounts(db) if db is not None else {'items': []}
        if target_id == DEFAULT:
            acct_id = DEFAULT
        elif any(str(row.get('id') or '') == target_id for row in storage.get('items') or []):
            acct_id = target_id
        else:
            acct_id = choose(db, engine, target_id)
        legacy = _default_home('workbuddy')
        slot_home = legacy if acct_id == DEFAULT else home('workbuddy', acct_id, legacy)
        return acct_id, Path(slot_home)
    if target_id == DEFAULT:
        acct_id = DEFAULT
    else:
        acct_id = choose(db, engine, target_id)
    legacy = _default_home(engine)
    slot_home = legacy if acct_id == DEFAULT else home(engine, acct_id, legacy)
    return acct_id, Path(slot_home)


def logout_engine_account(db, engine: str, account_id: str) -> dict:
    """将指定槽位本地登录凭据安全归档到回收站并做混合配置字段级清理，保留账号槽位。"""
    if not _is_known_engine(engine):
        raise ValueError('仅内置或外部发现引擎支持账号切换')
    if engine == 'glm':
        raise ValueError('智谱使用专属 API Key 认证，请在 API Key 配置中清除密钥')
    acct_id, slot_home = _resolve_logout_slot(db, engine, account_id)
    try:
        from .account_keys import account_has_stored_key
        has_api_key = bool(account_has_stored_key(db, engine, acct_id))
    except Exception:
        has_api_key = False
    if engine == 'kimi':
        has_api_key = has_api_key or _kimi_db_has_api_key(db, acct_id)
    archive = _LogoutArchive(engine, acct_id, slot_home)

    if engine == 'codex':
        archive.archive_rel('.codex/auth.json')
    elif engine == 'agy':
        archive.archive_rels((
            '.gemini/antigravity-cli/antigravity-oauth-token',
            '.gemini/antigravity-cli/antigravity-oauth-token-unified',
            '.gemini/oauth_creds.json',
        ))
    elif engine == 'droid':
        archive.archive_rels((
            '.factory/auth.v2.file',
            '.factory/auth.v2.key',
            '.factory/auth.json',
            '.factory/auth.encrypted',
            '.factory/credentials.json',
        ))
    elif engine == 'claude':
        archive.archive_rel('.claude/.credentials.json')
        archive.backup_and_rewrite('.claude.json', _json_clean_transform(_clean_claude_json))
    elif engine == 'kimi':
        archive.archive_glob('.kimi-code/credentials', '*.json')
        archive.archive_glob('.kimi/credentials', '*.json')
        kimi_dir = slot_home / '.kimi'
        if kimi_dir.is_dir():
            try:
                candidates = sorted(kimi_dir.glob('*.json'))
            except OSError:
                candidates = []
            for fp in candidates:
                try:
                    rel = fp.relative_to(slot_home)
                except ValueError:
                    continue
                path = _safe_slot_file(slot_home, rel)
                if path is None:
                    continue
                try:
                    parsed = json.loads(path.read_text(encoding='utf-8', errors='replace'))
                except (OSError, ValueError):
                    continue
                if _contains_nonempty_key(
                        parsed, ('access_token', 'accessToken', 'api_key', 'token')):
                    archive.archive_rel(rel)
        archive.backup_and_rewrite('.kimi-code/config.toml', _strip_api_key_toml_lines)
    elif is_workbuddy_engine(engine):
        for fp in _collect_workbuddy_auth_files(slot_home):
            try:
                rel = fp.relative_to(slot_home)
            except ValueError:
                continue
            archive.archive_rel(rel)
        for rel in ('.codebuddy/settings.json', '.codebuddy/settings.local.json',
                    '.codebuddy.json'):
            archive.backup_and_rewrite(
                rel, _json_clean_transform(_clean_workbuddy_mixed_config))
        invalidate_workbuddy_site_cache(acct_id)
        if archive.moved or archive.cleaned:
            sync_workbuddy_account_sites(db)
    elif engine == 'deepseek':
        archive.archive_rel('.dsh/.credentials.yaml')
        archive.backup_and_rewrite(
            '.dsh/.env', lambda raw: _strip_env_key_lines(raw, 'DEEPSEEK_API_KEY'))
    elif engine == 'pi':
        archive.archive_rel('.pi/agent/auth.json')
        archive.backup_and_rewrite('.pi/agent/models.json', _json_clean_transform(_clean_pi_models))
    elif is_discovered_engine(engine):
        cli_id = _discovered_cli_id(engine)
        archive.archive_rels((
            f'.{cli_id}/auth.json', f'.{cli_id}/credentials.json', f'.{cli_id}/token',
            f'.{cli_id}/token.json', f'.{cli_id}/oauth_creds.json', f'.{cli_id}/session.json',
            f'.config/{cli_id}/auth.json', f'.config/{cli_id}/credentials.json',
            f'.config/{cli_id}/token', f'.config/{cli_id}/oauth_creds.json',
            f'.local/share/{cli_id}/auth.json', f'.local/share/{cli_id}/credentials.json',
            f'.local/share/{cli_id}/token',
        ))
        for rel_dir in (f'.{cli_id}', f'.config/{cli_id}', f'.local/share/{cli_id}'):
            for pattern in ('*auth*', '*cred*', '*token*', '*session*'):
                archive.archive_glob(rel_dir, pattern)

    logged_out = bool(archive.moved or archive.cleaned)
    if logged_out:
        clear_account_cooldown(db, engine, acct_id)
    return {
        'logged_out': logged_out,
        'archived': logged_out,
        'files': list(archive.files),
        'trash_dir': str(archive.trash_dir) if archive.trash_dir is not None else '',
        'has_api_key': bool(has_api_key),
    }


def _identity_digest(engine: str, kind: str, value: object, *, lower: bool = False) -> tuple[str, str]:
    """将原始登录身份归一化后做单向哈希，仅返回分类与摘要，绝不外泄明文身份。"""
    text = str(value or '').strip()
    if not text:
        return '', ''
    if lower:
        text = text.lower()
    payload = f'{engine}\x00{kind}\x00{text}'.encode('utf-8')
    return kind, hashlib.sha256(payload).hexdigest()


def _identity_slot_home(engine: str, account_id: str) -> Path | None:
    """解析账号槽位 HOME；非法账号标识静默返回 None。"""
    acct = str(account_id or '').strip() or DEFAULT
    legacy = _default_home(engine)
    if acct == DEFAULT:
        return Path(legacy)
    try:
        return home(engine, acct, legacy)
    except Exception:
        return None


def _read_identity_text(slot_home: Path, rel: str) -> str:
    """在槽位目录安全边界内只读读取文本文件，异常静默回空。"""
    path = _safe_slot_file(slot_home, rel)
    if path is None:
        return ''
    try:
        return path.read_text(encoding='utf-8', errors='replace').strip()
    except OSError:
        return ''


def _read_identity_bytes(slot_home: Path, rel: str) -> bytes:
    """在槽位目录安全边界内只读读取原始字节，异常静默回空。"""
    path = _safe_slot_file(slot_home, rel)
    if path is None:
        return b''
    try:
        return path.read_bytes()
    except OSError:
        return b''


def _identity_json(slot_home: Path, rel: str) -> dict[str, Any]:
    """解析槽位内 JSON 对象，解析失败或非对象静默回空字典。"""
    raw = _read_identity_text(slot_home, rel)
    if not raw:
        return {}
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _jwt_claims(token: object) -> dict[str, Any]:
    """仅在内存中解码 JWT 载荷用于身份比对，不校验签名也不落盘。"""
    try:
        from .usage_core import _decode_jwt_payload
        claims = _decode_jwt_payload(str(token or '').strip())
        return claims if isinstance(claims, dict) else {}
    except Exception:
        return {}


def _find_json_string(obj: Any, keys: tuple[str, ...], *, depth: int = 0) -> str:
    """递归查找 JSON 中指定键的首个非空字符串值，限制深度避免异常结构耗时。"""
    if depth > 5:
        return ''
    if isinstance(obj, dict):
        for key in keys:
            value = obj.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        for key in ('minted_key', 'MintedKey'):
            nested = obj.get(key)
            if isinstance(nested, dict):
                value = nested.get('key')
                if isinstance(value, str) and value.strip():
                    return value.strip()
        for value in obj.values():
            if isinstance(value, (dict, list)):
                found = _find_json_string(value, keys, depth=depth + 1)
                if found:
                    return found
    elif isinstance(obj, list):
        for item in obj[:16]:
            if isinstance(item, (dict, list)):
                found = _find_json_string(item, keys, depth=depth + 1)
                if found:
                    return found
    return ''


def _identity_from_token(engine: str, token: object, *, token_kind: str = 'token') -> tuple[str, str]:
    """优先提取 JWT 的邮箱/sub 等稳定标识，无可用声明时回退令牌指纹哈希。"""
    text = str(token or '').strip()
    if not text:
        return '', ''
    claims = _jwt_claims(text)
    if claims:
        email = claims.get('email')
        if isinstance(email, str) and email.strip():
            return _identity_digest(engine, 'email', email, lower=True)
        for key in ('sub', 'account_id', 'user_id'):
            value = claims.get(key)
            if isinstance(value, str) and value.strip():
                return _identity_digest(engine, key, value)
    return _identity_digest(engine, token_kind, text)


def _decrypt_droid_v2(key_bytes: bytes, file_bytes: bytes) -> str:
    """只读解密 Droid keyfile-v2 本地授权，返回原始令牌字符串；失败静默回空。"""
    try:
        import base64
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        parts = file_bytes.decode('ascii', errors='ignore').strip().split(':')
        if len(parts) != 3:
            return ''
        iv, tag, cipher = (base64.b64decode(part) for part in parts)
        key = base64.b64decode(key_bytes)
        if len(key) != 32:
            text = key_bytes.decode('utf-8', errors='ignore').strip()
            key = base64.b64decode(text)
        if len(key) != 32:
            return ''
        plain = AESGCM(key).decrypt(iv, cipher + tag, None).decode('utf-8', errors='ignore').strip()
        if not plain:
            return ''
        if plain[0] in '{["':
            try:
                data = json.loads(plain)
            except (TypeError, ValueError):
                data = plain
        else:
            data = plain
        if isinstance(data, str):
            return data.strip()
        if isinstance(data, dict):
            auth = data.get('tokens') or data.get('auth') or data
            if isinstance(auth, dict):
                for key_name in ('access_token', 'accessToken', 'token'):
                    value = auth.get(key_name)
                    if isinstance(value, str) and value.strip():
                        return value.strip()
        return ''
    except Exception:
        return ''


def account_identity(db, engine: str, account_id: str) -> tuple[str, str]:
    """返回槽位登录身份的稳定哈希标识（分类, 摘要），任何异常或未登录均静默返回空元组。

    严禁向调用方或前端返回原始邮箱、uid、token 或 API Key 明文；同一账号出现在多个
    槽位时返回相同摘要，用于重复绑定检测。
    """
    try:
        engine_name = str(engine or '').strip()
        if not _is_known_engine(engine_name) or is_discovered_engine(engine_name):
            return '', ''
        slot_home = _identity_slot_home(engine_name, account_id)
        if slot_home is None:
            return '', ''

        if is_workbuddy_engine(engine_name):
            from .usage_core import inspect_workbuddy_local_auth
            auth = inspect_workbuddy_local_auth(slot_home)
            if not auth.get('logged_in'):
                return '', ''
            site = str(auth.get('site') or workbuddy_engine_site(engine_name) or 'China')
            uid = str(auth.get('uid') or '').strip()
            if uid:
                return _identity_digest(engine_name, 'uid', f'{site}\x00{uid}')
            account = str(auth.get('account') or '').strip()
            if account:
                return _identity_digest(engine_name, 'account', f'{site}\x00{account.lower()}')
            return '', ''

        if engine_name == 'codex':
            data = _identity_json(slot_home, '.codex/auth.json')
            if not data:
                return '', ''
            tokens = data.get('tokens') if isinstance(data.get('tokens'), dict) else {}
            account_id_value = str(tokens.get('account_id') or data.get('account_id') or '').strip()
            if account_id_value:
                return _identity_digest('codex', 'account_id', account_id_value)
            id_token = str(tokens.get('id_token') or '')
            claims = _jwt_claims(id_token) or _jwt_claims(tokens.get('access_token'))
            if claims:
                email = claims.get('email')
                if isinstance(email, str) and email.strip():
                    return _identity_digest('codex', 'email', email, lower=True)
                oai_auth = claims.get('https://api.openai.com/auth')
                oai_auth = oai_auth if isinstance(oai_auth, dict) else {}
                chatgpt_id = oai_auth.get('chatgpt_account_id') or claims.get('chatgpt_account_id')
                if isinstance(chatgpt_id, str) and chatgpt_id.strip():
                    return _identity_digest('codex', 'chatgpt_account_id', chatgpt_id)
            api_key = str(data.get('OPENAI_API_KEY') or '').strip()
            if api_key:
                return _identity_digest('codex', 'apikey', api_key)
            return '', ''

        if engine_name == 'claude':
            data = _identity_json(slot_home, '.claude.json')
            oauth = data.get('oauthAccount') if isinstance(data.get('oauthAccount'), dict) else {}
            for key in ('emailAddress', 'email'):
                value = oauth.get(key) or data.get(key)
                if isinstance(value, str) and value.strip():
                    return _identity_digest('claude', 'email', value, lower=True)
            for key in ('accountUuid', 'account_uuid'):
                value = oauth.get(key) or data.get(key)
                if isinstance(value, str) and value.strip():
                    return _identity_digest('claude', 'account_uuid', value)
            for key in ('organizationUuid', 'organization_uuid'):
                value = oauth.get(key) or data.get(key)
                if isinstance(value, str) and value.strip():
                    return _identity_digest('claude', 'organization_uuid', value)
            creds = _identity_json(slot_home, '.claude/.credentials.json')
            if creds:
                oauth2 = creds.get('claudeAiOauth') if isinstance(creds.get('claudeAiOauth'), dict) else creds
                for source in (oauth2, creds):
                    for key in ('emailAddress', 'email'):
                        value = source.get(key)
                        if isinstance(value, str) and value.strip():
                            return _identity_digest('claude', 'email', value, lower=True)
                token = _find_json_string(creds, ('accessToken', 'access_token'))
                if token:
                    return _identity_digest('claude', 'token', token)
            return '', ''

        if engine_name == 'agy':
            candidates = (
                '.gemini/antigravity-cli/antigravity-oauth-token',
                '.gemini/antigravity-cli/antigravity-oauth-token-unified',
                '.gemini/oauth_creds.json',
            )
            for rel in candidates:
                raw = _read_identity_text(slot_home, rel)
                if not raw:
                    continue
                parsed: Any = None
                try:
                    parsed = json.loads(raw)
                except (TypeError, ValueError):
                    parsed = None
                if isinstance(parsed, dict):
                    for key in ('email', 'emailAddress', 'account', 'sub', 'account_id', 'user_id'):
                        value = parsed.get(key)
                        if isinstance(value, dict):
                            value = value.get('email') or value.get('id') or value.get('sub')
                        if isinstance(value, str) and value.strip():
                            return _identity_digest(
                                'agy', key, value, lower=key in ('email', 'emailAddress', 'account'))
                    for key in ('token', 'access_token', 'accessToken', 'id_token'):
                        value = parsed.get(key)
                        if isinstance(value, str) and value.strip():
                            result = _identity_from_token('agy', value)
                            if result[1]:
                                return result
                else:
                    result = _identity_from_token('agy', raw)
                    if result[1]:
                        return result
            return '', ''

        if engine_name == 'kimi':
            from .usage_core import inspect_kimi_local_auth
            acct_id = str(account_id or '').strip() or DEFAULT
            previous = _selection.get()
            token_ctx = _selection.set({**(previous or {}), 'kimi': acct_id})
            try:
                auth = inspect_kimi_local_auth(slot_home, db)
            finally:
                _selection.reset(token_ctx)
            if not auth.get('logged_in'):
                return '', ''
            token_value = str(auth.get('token') or '').strip()
            mode = str(auth.get('mode') or '').strip().lower()
            account = str(auth.get('account') or '').strip()
            if mode == 'api_key':
                if token_value:
                    return _identity_digest('kimi', 'apikey', token_value)
                return '', ''
            if account:
                return _identity_digest('kimi', 'oauth_account', account, lower=True)
            if token_value:
                return _identity_digest('kimi', 'oauth_token', token_value)
            return '', ''

        if engine_name == 'droid':
            data = _identity_json(slot_home, '.factory/auth.json') or _identity_json(
                slot_home, '.factory/credentials.json')
            if data:
                for key in ('email', 'emailAddress'):
                    value = data.get(key)
                    if isinstance(value, str) and value.strip():
                        return _identity_digest('droid', 'email', value, lower=True)
                token_value = _find_json_string(data, ('access_token', 'accessToken', 'token'))
                if token_value:
                    result = _identity_from_token('droid', token_value)
                    if result[1]:
                        return result
            key_bytes = _read_identity_bytes(slot_home, '.factory/auth.v2.key')
            file_bytes = _read_identity_bytes(slot_home, '.factory/auth.v2.file')
            if key_bytes and file_bytes:
                token_value = _decrypt_droid_v2(key_bytes, file_bytes)
                if token_value:
                    result = _identity_from_token('droid', token_value)
                    if result[1]:
                        return result
                digest = hashlib.sha256(key_bytes + b'\x00' + file_bytes).hexdigest()
                return _identity_digest('droid', 'encrypted_auth', digest)
            return '', ''

        if engine_name == 'glm':
            if db is None or not callable(getattr(db, 'get_setting', None)):
                return '', ''
            acct_id = str(account_id or '').strip() or DEFAULT
            raw = db.get_setting(scoped('glm_coding_config', acct_id)) or {}
            if not isinstance(raw, dict):
                return '', ''
            api_key = str(raw.get('api_key') or '').strip()
            if not api_key:
                return '', ''
            site = str(raw.get('site') or '').strip().lower()
            return _identity_digest('glm', 'apikey', f'{site}\x00{api_key}')

        return '', ''
    except Exception:
        return '', ''


def account_identity_fp(db, engine: str, account_id: str) -> str:
    """返回登录身份的 kind:digest 单向摘要，供冷却生命周期复用。"""
    canonical = 'workbuddy' if is_workbuddy_engine(engine) else str(engine or '')
    try:
        kind, digest = account_identity(db, canonical, account_id)
    except Exception:
        return ''
    return f'{kind}:{digest}' if kind and digest else ''


def clear_account_cooldown(db, engine: str, account_id: str, *,
                           clear_identity_baseline: bool = True) -> None:
    """账号退出/删除/换绑时清理全桶冷却与旧身份基线（延迟导入避免循环）。"""
    if db is None:
        return
    try:
        from . import account_failover as af
        af.clear_account_cooldown(db, engine, account_id,
                                  clear_identity_baseline=clear_identity_baseline)
    except Exception:
        pass


def rebind_engine_account(db, engine: str, account_id: str) -> dict:
    """一步换绑：清理指定槽位旧登录凭据并返回统一结果，供前端随后弹出登录终端。"""
    if not _is_known_engine(engine):
        raise ValueError('仅内置或外部发现引擎支持账号切换')
    if engine == 'glm':
        raise ValueError('智谱使用专属 API Key 认证，请在 API Key 配置中清除密钥')
    spec = ENGINE_SPECS.get(engine) or {}
    rebind_cfg = spec.get('rebind') if isinstance(spec.get('rebind'), dict) else {}
    if not rebind_cfg.get('enabled'):
        raise ValueError('当前引擎不支持换绑清理')
    target = str(account_id or '').strip()
    if is_workbuddy_engine(engine):
        result = archive_workbuddy_account_auth(db, target, engine=engine)
        archived = bool(result.get('archived'))
        invalidate_workbuddy_site_cache(target)
        clear_account_cooldown(db, engine, target)
        return {
            'logged_out': archived,
            'archived': archived,
            'files': list(result.get('files') or []),
            'trash_dir': str(result.get('trash_dir') or ''),
            'has_api_key': False,
        }
    if target == DEFAULT and not bool(rebind_cfg.get('allow_default')):
        raise ValueError('默认账号槽位不支持换绑清理，请新建独立账号槽位')
    result = logout_engine_account(db, engine, target)
    return {
        'logged_out': bool(result.get('logged_out')),
        'archived': bool(result.get('archived')),
        'files': list(result.get('files') or []),
        'trash_dir': str(result.get('trash_dir') or ''),
        'has_api_key': bool(result.get('has_api_key')),
    }


def account_site(db, engine: str, account_id: str) -> str:
    """读取账号显式站点标识；缺失时回退本地授权识别结果。"""
    if not is_workbuddy_engine(engine):
        return ''
    acct = str(account_id or '')
    if db is not None:
        raw = _raw_registry(db).get('workbuddy')
        if isinstance(raw, dict):
            for row in raw.get('items') or []:
                if isinstance(row, dict) and str(row.get('id') or '') == acct:
                    site = row.get('site')
                    if site in SITES:
                        return str(site)
                    break
    detected = _detect_workbuddy_site(db, acct)
    if detected in SITES:
        return detected
    return workbuddy_engine_site(engine) if engine == 'workbuddy_intl' else ''


def active_for_site(db, engine: str, site: str) -> str:
    """返回指定站点的默认激活账号：优先记录值，其次全局激活同站，最后该站首个槽位。"""
    site_name = normalize_site(site) if site else ''
    if not site_name:
        return ''
    if is_workbuddy_engine(engine):
        storage = all_workbuddy_accounts(db)
        resolved = _resolve_site_active(storage, site_name)
        if resolved:
            return resolved
        if site_name == 'China':
            return next((str(r['id']) for r in storage.get('items') or [] if _workbuddy_row_site(r) == 'China'), '')
        return ''
    group = accounts(db, engine)
    return _resolve_site_active(group, site_name)


def _workbuddy_site_probe_home(db, site: str) -> Path:
    """返回指定站点用于读取模型目录的代表账号 HOME，缺失时回退默认 HOME。"""
    acct = active_for_site(db, 'workbuddy', site) if db is not None else ''
    legacy = _default_home('workbuddy')
    if acct:
        try:
            return home('workbuddy', acct, legacy)
        except ValueError:
            pass
    return legacy


def workbuddy_model_sites(db, model: str) -> set[str]:
    """返回包含指定模型的 WorkBuddy 站点集合，用于识别站点专属模型。"""
    key = str(model or '').strip()
    if not key or key in ('default', 'default-model'):
        return set()
    try:
        from .config import ENGINE_SPECS
        from . import workbuddy_models as wb
    except Exception:
        return set()
    binary = str((ENGINE_SPECS.get('workbuddy') or {}).get('binary') or '')
    sites: set[str] = set()
    for site in SITES:
        probe_home = _workbuddy_site_probe_home(db, site)
        # 优先使用账号级/可注入的 catalog 结果；无有效目录时再读取站点内置参考表。
        row_ids: set[str] = set()
        try:
            try:
                rows = wb.catalog(probe_home, binary, '', site=site)
            except TypeError:
                rows = wb.catalog(probe_home, binary)
            row_ids = {
                str(row.get('id') or '') for row in rows or []
                if isinstance(row, dict) and str(row.get('id') or '') not in ('', 'default', 'default-model')
            }
        except Exception:
            row_ids = set()
        if row_ids:
            if key in row_ids:
                sites.add(site)
            continue
        ids: set[str] = set()
        try:
            try:
                ids = {str(item) for item in wb.catalog_model_ids(probe_home, binary, site=site)}
            except TypeError:
                ids = {str(item) for item in wb.catalog_model_ids(probe_home, binary)}
        except Exception:
            ids = set()
        if key in ids:
            sites.add(site)
    return sites


def workbuddy_model_site(db, model: str) -> str:
    """仅在模型明确属于单一站点时返回该站点，公共模型或未知模型返回空串。"""
    sites = workbuddy_model_sites(db, model)
    if len(sites) == 1:
        return next(iter(sites))
    return ''


def raw_registry(db):
    return _raw_registry(db)


def registry(db):
    return all_accounts(db)


def _ext_engine_ids(db, raw: dict) -> list[str]:
    """汇总当前已安装且已启用的外部引擎，以及 DB 中已有记录的 ext:* 引擎。"""
    ids: list[str] = []
    try:
        from . import cli_discovery as cd
        for spec in cd.get_enabled_discovered_engines(db):
            engine = str(spec.get('engine_id') or '')
            if is_discovered_engine(engine) and engine not in ids:
                ids.append(engine)
    except Exception:
        pass
    for key in raw:
        if not isinstance(key, str):
            continue
        engine = key if is_discovered_engine(key) else ''
        if not engine and key.startswith('ext_'):
            candidate = 'ext:' + key[4:]
            if is_discovered_engine(candidate):
                engine = candidate
        if engine and engine not in ids:
            ids.append(engine)
    return ids


def all_accounts(db):
    """返回全部内置及外部发现引擎规范化后的账号组（含已自动剔除未登录默认项的状态）。"""
    raw = _raw_registry(db)
    wb_storage = _normalize_workbuddy_storage(db, raw.get('workbuddy'))
    out = {}
    engine_ids = list(ENGINE_SPECS)
    for engine in _ext_engine_ids(db, raw):
        if engine not in out and engine not in engine_ids:
            engine_ids.append(engine)
    for engine in engine_ids:
        if is_workbuddy_engine(engine):
            out[engine] = _workbuddy_engine_view(db, engine, wb_storage)
        else:
            out[engine] = _normalize_group(db, engine, _raw_group(raw, engine))
    return out


def sync_engine(db, engine: str):
    """按当前真实登录态同步并持久化单个引擎的已存储账号组。"""
    if not _is_known_engine(engine):
        raise ValueError('仅内置或外部发现引擎支持账号切换')
    raw = _raw_registry(db)
    if is_workbuddy_engine(engine):
        storage = _normalize_workbuddy_storage(db, raw.get('workbuddy'))
        persisted = {
            'active': storage['active'],
            'items': storage['items'],
            **({'site_active': storage['site_active']} if storage.get('site_active') else {}),
        }
        if db is not None and 'workbuddy' in raw and raw['workbuddy'] != persisted:
            raw['workbuddy'] = persisted
            db.set_setting(INDEX, raw)
        return _workbuddy_engine_view(db, engine, storage)
    group = _normalize_group(db, engine, _raw_group(raw, engine))
    raw_key = _registry_key(engine)
    if db is not None and raw_key in raw and raw[raw_key] != group:
        raw[raw_key] = group
        db.set_setting(INDEX, raw)
    return group


def prune_unlogged_defaults(db):
    """清理数据库中残存的未登录默认账号记录，返回清理后的全量账号组。"""
    raw = _raw_registry(db)
    changed = False
    for engine in list(raw):
        if not _is_known_engine(engine):
            continue
        if is_workbuddy_engine(engine):
            if engine == 'workbuddy_intl':
                # 兼容极少数外部误写键：合并入统一 workbuddy 底层表。
                extra_items = [r for r in (raw[engine].get('items') or []) if isinstance(r, dict) and r.get('id')]
                wb_raw = dict(raw.get('workbuddy') or {'active': '', 'items': []})
                seen_ids = {str(r.get('id')) for r in wb_raw.get('items') or [] if isinstance(r, dict)}
                wb_items = list(wb_raw.get('items') or [])
                for row in extra_items:
                    if str(row['id']) not in seen_ids:
                        wb_items.append({**row, 'site': 'International'})
                wb_raw['items'] = wb_items
                raw['workbuddy'] = wb_raw
                raw.pop('workbuddy_intl', None)
                changed = True
                continue
            storage = _normalize_workbuddy_storage(db, raw.get('workbuddy'))
            persisted = {
                'active': storage['active'],
                'items': storage['items'],
                **({'site_active': storage['site_active']} if storage.get('site_active') else {}),
            }
            if persisted != raw['workbuddy']:
                raw['workbuddy'] = persisted
                changed = True
            continue
        normalized = _normalize_group(db, engine, _raw_group(raw, engine))
        if normalized != raw[engine]:
            raw[engine] = normalized
            changed = True
    if db is not None and changed:
        db.set_setting(INDEX, raw)
    if db is not None:
        try:
            from . import account_failover as af
            af.reconcile_account_cooldowns(db)
        except Exception:
            pass
    return all_accounts(db)


def accounts(db, engine):
    if not _is_known_engine(engine):
        raise ValueError('仅内置或外部发现引擎支持账号切换')
    raw = _raw_registry(db)
    if is_workbuddy_engine(engine):
        storage = _normalize_workbuddy_storage(db, raw.get('workbuddy'))
        return _workbuddy_engine_view(db, engine, storage)
    return _normalize_group(db, engine, _raw_group(raw, engine))


def choose(db, engine, account, *, allow_initial_default=False):
    group = accounts(db, engine)
    if any(row['id'] == account for row in group['items']):
        return account
    if allow_initial_default and account == DEFAULT and not group['items']:
        return DEFAULT
    raise ValueError('该引擎下没有这个账号')


def _apply_workbuddy_site(db, engine: str, row: dict, raw_site: Any) -> str:
    """写入或修正槽位站点：无凭据时保留人工指定，有落盘凭据时以识别站点为准。"""
    if not is_workbuddy_engine(engine):
        if raw_site is None:
            return ''
        return ''
    requested = normalize_site(raw_site)
    detected = _detect_workbuddy_site(db, str(row.get('id') or ''))
    final = detected if detected in SITES else requested
    if final in SITES:
        row['site'] = final
    else:
        row.pop('site', None)
    return final if final in SITES else ''


def change(
    db,
    engine,
    *,
    name=None,
    activate=None,
    rename=None,
    remove=None,
    site=None,
    exit_id=None,
    set_exit=None,
    action=None,
    account_id=None,
    account=None,
    edit=None,
    new_name=None,
    set_site=None,
):
    # 路由在单工作进程内同步完成读改写，中间不让出事件循环。
    if not _is_known_engine(engine):
        raise ValueError('仅内置或外部发现引擎支持账号切换')
    index = _raw_registry(db)
    wb_mode = is_workbuddy_engine(engine)
    group = all_workbuddy_accounts(db) if wb_mode else accounts(db, engine)
    action_name = str(action or '').strip().lower()
    touched_sites: set[str] = set()
    cooldown_cleanup: set[str] = set()
    old_site = ''
    if (action_name == 'set_site' or set_site is not None or rename is not None or edit is not None):
        target = account_id or account or (rename[0] if isinstance(rename, (tuple, list)) and rename else '')
        try:
            found = next(row for row in group['items'] if row['id'] == str(target or ''))
            old_site = _workbuddy_row_site(found) if wb_mode else ''
        except (StopIteration, TypeError):
            old_site = ''
    activated = False

    def _find_row(acct_id: str) -> dict:
        for row in group['items']:
            if row['id'] == acct_id:
                return row
        raise ValueError('该引擎下没有这个账号')

    def _resolve_wb_target(raw_id: Any) -> str:
        tid = str(raw_id or '').strip()
        if not tid:
            raise ValueError('该引擎下没有这个账号')
        if any(row['id'] == tid for row in group['items']):
            return tid
        return choose(db, engine, tid)

    def _wb_same_site_items(target_site: str) -> list[dict]:
        return [r for r in group['items'] if _workbuddy_row_site(r) == target_site]

    if action_name == 'set_exit' or set_exit is not None:
        policy = get_account_exit_policy(engine)
        if not policy.get('allow_bind'):
            raise ValueError(f'当前 {engine} 不支持账号级固定出口设置')
        if isinstance(set_exit, (tuple, list)) and len(set_exit) == 2:
            account_id = account_id or account or set_exit[0]
            if exit_id is None:
                exit_id = set_exit[1]
        target = account_id or account or (set_exit if not isinstance(set_exit, (tuple, list)) else '')
        if not target:
            raise ValueError('请指定要修改出口的账号')
        acct_id = _resolve_wb_target(target) if wb_mode else choose(db, engine, target)
        row = _find_row(acct_id)
        row['exit_id'] = validate_account_exit_assignment(
            db, engine, exit_id, exclude_account=acct_id, allow_empty=not policy.get('enabled'),
        )
    elif action_name == 'set_site' or set_site is not None:
        if isinstance(set_site, (tuple, list)) and len(set_site) == 2:
            account_id = account_id or account or set_site[0]
            if site is None:
                site = set_site[1]
        target = account_id or account or (set_site if not isinstance(set_site, (tuple, list)) else '')
        if not wb_mode:
            raise ValueError('仅 WorkBuddy 支持站点设置')
        if not target:
            raise ValueError('请指定要修改站点的账号')
        acct_id = _resolve_wb_target(target)
        row = _find_row(acct_id)
        final_site = _apply_workbuddy_site(db, engine, row, site)
        if final_site:
            touched_sites.add(final_site)
            if old_site and old_site != final_site:
                cooldown_cleanup.add(acct_id)
    elif edit is not None or (action_name == 'edit' and (rename is not None or new_name is not None)):
        # edit 与 rename 共用改名逻辑，可同时携带 site / exit_id 修改。
        if edit is not None:
            if not isinstance(edit, (tuple, list)) or len(edit) != 2:
                raise ValueError('账号编辑参数无效')
            rename = tuple(edit)
        elif rename is None and new_name is not None:
            rename = (account_id or account, new_name)
        if rename is None:
            raise ValueError('账号编辑参数无效')
        acct_id, target_name = rename
        acct_id = _resolve_wb_target(acct_id) if wb_mode else choose(db, engine, acct_id)
        if not isinstance(target_name, str) or not 1 <= len(target_name.strip()) <= 48 or not target_name.strip().isprintable():
            raise ValueError('请填写 1 到 48 字的账号备注')
        clean_name = target_name.strip()
        row = _find_row(acct_id)
        scope_items = _wb_same_site_items(_workbuddy_row_site(row)) if wb_mode else group['items']
        if any(item['id'] != acct_id and item['name'] == clean_name for item in scope_items):
            raise ValueError('备注已存在或账号数已达 32 个')
        row['name'] = clean_name
        if wb_mode and site is not None:
            final_site = _apply_workbuddy_site(db, engine, row, site)
            if final_site:
                touched_sites.add(final_site)
                if old_site and old_site != final_site:
                    cooldown_cleanup.add(acct_id)
        if exit_id is not None:
            row['exit_id'] = validate_account_exit_assignment(
                db, engine, exit_id, exclude_account=acct_id,
                allow_empty=not get_account_exit_policy(engine).get('enabled'),
            )
        gw_meta = (db.get_setting('engine_account_gateway_bindings_v1') or {}) if db else {}
        store_key = _registry_key(engine)
        if isinstance(gw_meta, dict) and acct_id in (gw_meta.get(store_key) or {}):
            gw_meta[store_key][acct_id]['name'] = clean_name
            db.set_setting('engine_account_gateway_bindings_v1', gw_meta)
    elif name is not None:
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 48 or not name.strip().isprintable():
            raise ValueError('请填写 1 到 48 字的账号备注')
        clean_name = name.strip()
        policy = get_account_exit_policy(engine)
        if wb_mode:
            norm_site = normalize_site(site) if (site is not None and str(site).strip()) else (
                workbuddy_engine_site(engine) or 'China'
            )
            scope_items = _wb_same_site_items(norm_site)
            if len(group['items']) >= 32 or any(row['name'] == clean_name for row in scope_items):
                raise ValueError('备注已存在或账号数已达 32 个')
            # 显式出口与自动分配共用引擎策略和共享组容量校验。
            if exit_id is not None:
                assigned_exit = validate_account_exit_assignment(db, engine, exit_id)
            else:
                assigned_exit = pick_account_exit(db, engine, site=norm_site)
        else:
            norm_site = ''
            if len(group['items']) >= 32 or any(row['name'] == clean_name for row in group['items']):
                raise ValueError('备注已存在或账号数已达 32 个')
            if exit_id is not None:
                assigned_exit = validate_account_exit_assignment(
                    db, engine, exit_id, allow_empty=not policy.get('enabled'),
                )
            elif policy.get('enabled'):
                assigned_exit = pick_account_exit(db, engine)
            else:
                # 非强制引擎的存量与新建未绑定账号保持原路由，不擅自分配出口。
                assigned_exit = ''
        key = uuid.uuid4().hex
        directory = home(engine, key, ROOT)
        ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
        directory.parent.mkdir(mode=0o700, exist_ok=True)
        directory.mkdir(mode=0o700)
        row = {'id': key, 'name': clean_name}
        if wb_mode:
            row['site'] = norm_site
        if assigned_exit or wb_mode or exit_id is not None:
            # 未显式绑定且未自动分配的非强制账号不新增空字段，保持既有接口与读取形状。
            row['exit_id'] = assigned_exit
        group['items'].append(row)
        # 首个账号自动激活，不再留空或回退到未登录默认项。
        if not group.get('active'):
            group['active'] = key
            activated = True
        if wb_mode:
            _sync_site_active('workbuddy', group, update_active=activated)
            touched_sites.add(norm_site)
            if not (group.get('site_active') or {}).get(norm_site):
                group.setdefault('site_active', {})[norm_site] = key
    elif rename is not None:
        # 支持默认账号与扩展账号修改备注名
        if not isinstance(rename, (tuple, list)) or len(rename) != 2:
            raise ValueError('账号改名参数无效')
        acct_id, target_name = rename
        acct_id = _resolve_wb_target(acct_id) if wb_mode else choose(db, engine, acct_id)
        if not isinstance(target_name, str) or not 1 <= len(target_name.strip()) <= 48 or not target_name.strip().isprintable():
            raise ValueError('请填写 1 到 48 字的账号备注')
        clean_name = target_name.strip()
        row = _find_row(acct_id)
        scope_items = _wb_same_site_items(_workbuddy_row_site(row)) if wb_mode else group['items']
        if any(item['id'] != acct_id and item['name'] == clean_name for item in scope_items):
            raise ValueError('备注已存在或账号数已达 32 个')
        row['name'] = clean_name
        if wb_mode and site is not None:
            final_site = _apply_workbuddy_site(db, engine, row, site)
            if final_site:
                touched_sites.add(final_site)
                if old_site and old_site != final_site:
                    cooldown_cleanup.add(acct_id)
        if exit_id is not None:
            row['exit_id'] = validate_account_exit_assignment(
                db, engine, exit_id, exclude_account=acct_id,
                allow_empty=not get_account_exit_policy(engine).get('enabled'),
            )
        gw_meta = (db.get_setting('engine_account_gateway_bindings_v1') or {}) if db else {}
        store_key = _registry_key(engine)
        if isinstance(gw_meta, dict) and acct_id in (gw_meta.get(store_key) or {}):
            gw_meta[store_key][acct_id]['name'] = clean_name
            db.set_setting('engine_account_gateway_bindings_v1', gw_meta)
    elif remove is not None:
        # 安全移除账号：已登录默认账号禁止移除；未登录默认项仅清索引，绝不触碰共享 HOME_DIR。
        if not isinstance(remove, str) or not remove.strip():
            raise ValueError('请指定要移除的账号')
        if remove == DEFAULT:
            if default_account_logged_in(db, engine):
                raise ValueError('禁止移除已登录的默认账号')
            cooldown_cleanup.add(DEFAULT)
            group['items'] = [row for row in group['items'] if row['id'] != DEFAULT]
            if group.get('active') == DEFAULT or group.get('active') not in {row['id'] for row in group['items']}:
                group['active'] = group['items'][0]['id'] if group['items'] else ''
        else:
            acct_id = _resolve_wb_target(remove) if wb_mode else choose(db, engine, remove)
            cooldown_cleanup.add(acct_id)
            move_account_dir_to_trash(engine, acct_id)
            group['items'] = [row for row in group['items'] if row['id'] != acct_id]
            if group.get('active') == acct_id:
                group['active'] = group['items'][0]['id'] if group['items'] else ''
            gw_meta = (db.get_setting('engine_account_gateway_bindings_v1') or {}) if db else {}
            store_key = _registry_key(engine)
            if isinstance(gw_meta, dict) and acct_id in (gw_meta.get(store_key) or {}):
                gw_meta[store_key].pop(acct_id, None)
                db.set_setting('engine_account_gateway_bindings_v1', gw_meta)
    else:
        if wb_mode:
            acct_id = choose(db, engine, activate)
            target_site = _workbuddy_row_site(_find_row(acct_id))
            group.setdefault('site_active', {})[target_site] = acct_id
            if engine == 'workbuddy':
                group['active'] = acct_id
                activated = True
        else:
            group['active'] = choose(db, engine, activate)
            activated = True
    if wb_mode:
        _sync_site_active('workbuddy', group, update_active=activated)
        # 确保每个有槽位的站点都存在有效的 site_active 记录。
        for site_name in SITES:
            resolved = _resolve_site_active(group, site_name)
            if not resolved and site_name == 'China':
                resolved = next((str(r['id']) for r in group['items'] if _workbuddy_row_site(r) == 'China'), '')
            if resolved:
                group.setdefault('site_active', {})[site_name] = resolved
        for site_name in touched_sites:
            resolved = _resolve_site_active(group, site_name)
            if resolved:
                group.setdefault('site_active', {})[site_name] = resolved
        persisted = {
            'active': group['active'],
            'items': [
                {k: v for k, v in row.items() if k not in ('active', 'site_active')}
                for row in group['items']
            ],
            **({'site_active': group['site_active']} if group.get('site_active') else {}),
        }
        index['workbuddy'] = persisted
        index.pop('workbuddy_intl', None)
        db.set_setting(INDEX, index)
        for acct_id in cooldown_cleanup:
            clear_account_cooldown(db, engine, acct_id)
        result = accounts(db, engine)
        invalidate_workbuddy_site_cache()
        return result
    index[engine] = group
    if is_discovered_engine(engine):
        index.pop(_storage_engine(engine), None)
    db.set_setting(INDEX, index)
    for acct_id in cooldown_cleanup:
        clear_account_cooldown(db, engine, acct_id)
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
    if selection is not None and engine in selection:
        return selection.get(engine) or DEFAULT
    # 未知引擎保持默认占位作用域；内置与合法 ext:* 引擎统一走多账号表。
    if not _is_known_engine(engine):
        return DEFAULT
    return accounts(db, engine).get('active') or DEFAULT


def scoped(key, account):
    return key if not account or account == DEFAULT else f'{key}:{account}'


def home(engine, account, legacy):
    if not account or account == DEFAULT:
        return Path(legacy)
    if not _is_known_engine(engine) or not isinstance(account, str) or not re.fullmatch('[0-9a-f]{32}', account):
        raise ValueError('无效的引擎账号')
    return ROOT / _storage_engine(engine) / account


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
                if not _is_known_engine(engine):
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


def _is_under_root(path: Path) -> bool:
    """判断路径是否位于账号隔离根目录 ROOT 之下（用于识别嵌套子代理传入的隔离 HOME）。"""
    try:
        path.resolve(strict=False).relative_to(ROOT.resolve(strict=False))
        return True
    except ValueError:
        return False


def _inherit_host_git_gh_env(
    env: dict[str, str],
    target: Path,
    original_home: str | Path | None,
    default_home: Path,
) -> None:
    """在账号隔离 HOME 下默认继承宿主主目录的 gh 与全局 git 配置，避免引擎会话丢失 GitHub 授权。"""
    candidates: list[Path] = []
    if original_home:
        orig_path = Path(original_home)
        if _is_under_root(orig_path):
            # 嵌套子代理的原始 HOME 仍是隔离槽位目录，回退宿主默认主目录查找共享凭据。
            candidates.append(default_home)
        else:
            candidates.append(orig_path)
    else:
        candidates.append(default_home)

    target_key = str(target)
    host_homes: list[Path] = []
    seen: set[str] = set()
    for base in candidates:
        key = str(base)
        if key == target_key or key in seen:
            continue
        seen.add(key)
        host_homes.append(base)
    if not host_homes:
        return

    # 仅在调用方未显式覆盖且隔离账号没有独立 gh 凭据时，透传宿主主目录的 .config/gh。
    if not str(env.get('GH_CONFIG_DIR') or '').strip() and not (target / '.config' / 'gh' / 'hosts.yml').is_file():
        for base in host_homes:
            gh_dir = base / '.config' / 'gh'
            if (gh_dir / 'hosts.yml').is_file():
                env['GH_CONFIG_DIR'] = str(gh_dir)
                break
    # 仅在调用方未显式覆盖且隔离账号没有独立 .gitconfig 时，透传宿主主目录的全局 git 配置。
    if not str(env.get('GIT_CONFIG_GLOBAL') or '').strip() and not (target / '.gitconfig').is_file():
        for base in host_homes:
            gitconfig = base / '.gitconfig'
            if gitconfig.is_file():
                env['GIT_CONFIG_GLOBAL'] = str(gitconfig)
                break


_DISCOVERED_AUTH_OVERRIDE_KEYS = frozenset({
    'QODER_PERSONAL_ACCESS_TOKEN', 'QODER_API_KEY', 'QODER_TOKEN',
    'QWEN_API_KEY', 'QWEN_ACCESS_TOKEN', 'DASHSCOPE_API_KEY',
    'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
    'COPILOT_GITHUB_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'CURSOR_API_KEY',
    'AUGMENT_SESSION_AUTH', 'AUGMENT_API_TOKEN', 'AUGGIE_API_KEY', 'AMP_API_KEY',
    'CLINE_API_KEY', 'KIRO_API_KEY', 'OPENCODE_API_KEY', 'MISTRAL_API_KEY',
    'GOOSE_API_KEY', 'HERMES_API_KEY', 'AIDER_API_KEY',
    'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID',
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
    'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CODEX_API_KEY',
    'KIMI_SHARE_DIR', 'KIMI_CONFIG_FILE', 'KIMI_CODE_HOME', 'MOONSHOT_API_KEY',
    'PI_CODING_AGENT_DIR', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH',
})


def _isolate_discovered_environment(env, engine, account, default_home, original_home):
    """外部发现引擎环境隔离：非默认账号注入独立 HOME 与 XDG_* 并清理串号认证变量。"""
    env.setdefault('HOME', str(default_home))
    if account == DEFAULT:
        _inherit_host_git_gh_env(env, Path(env['HOME']), original_home, default_home)
        return env
    target = home(engine, account, env['HOME'])
    if not target.is_dir():
        raise ValueError('账号目录不存在，请检查服务端账号存储')
    for key in list(env):
        upper = str(key).upper()
        if (upper.startswith('XDG_') or upper in _DISCOVERED_AUTH_OVERRIDE_KEYS
                or upper.endswith(('_API_KEY', '_ACCESS_TOKEN', '_AUTH_TOKEN',
                                   '_PERSONAL_ACCESS_TOKEN', '_CREDENTIALS'))):
            env.pop(key, None)
    env.update(
        HOME=str(target),
        XDG_CONFIG_HOME=str(target / '.config'),
        XDG_DATA_HOME=str(target / '.local' / 'share'),
        XDG_CACHE_HOME=str(target / '.cache'),
        XDG_STATE_HOME=str(target / '.local' / 'state'),
        NODE_USE_ENV_PROXY='1',
    )
    _inherit_host_git_gh_env(env, target, original_home, default_home)
    if cli_platform.is_windows_platform():
        env['USERPROFILE'] = str(target)
    return env


def environment(env, engine, account):
    default_home = _default_home(engine)
    original_home = env.get('HOME')
    if is_discovered_engine(engine):
        return _isolate_discovered_environment(env, engine, account, default_home, original_home)
    env.setdefault('HOME', str(default_home))
    if engine == 'pi':
        target = home(engine, account, env['HOME'])
        if account != DEFAULT and not target.is_dir():
            raise ValueError('账号目录不存在')
        if account != DEFAULT:
            for key in list(env):
                if key.startswith(('PI_', 'XDG_')) or key.endswith(('_API_KEY', '_TOKEN', '_CREDENTIALS', '_BASE_URL')):
                    env.pop(key, None)
        env.update(HOME=str(target), NODE_USE_ENV_PROXY='1')
        _inherit_host_git_gh_env(env, target, original_home, default_home)
        env.setdefault('PI_CODING_AGENT_DIR', str(target / '.pi/agent'))
        return env
    if account == DEFAULT:
        if engine == 'kimi':
            env['KIMI_CODE_HOME'] = str(Path(env['HOME']) / '.kimi-code')
            env['KIMI_CODE_TRUST_WORKSPACE'] = '1'
        _inherit_host_git_gh_env(env, Path(env['HOME']), original_home, default_home)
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
                 'CODEBUDDY_CONFIG_DIR WORKBUDDY_CONFIG_DIR '
                 'DSH_HOME DEEPSEEK_API_KEY')
    for name in overrides.split():
        env.pop(name, None)
    env.update(HOME=str(target))
    _inherit_host_git_gh_env(env, target, original_home, default_home)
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
