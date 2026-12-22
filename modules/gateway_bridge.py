"""本机网关发现、渠道导入和原生 CLI 独立账号。"""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import ipaddress
import json
import math
import os
import re
import sqlite3
import stat
import tempfile
import time
import tomllib
from copy import deepcopy
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from fastapi import HTTPException, Request

from . import custom_providers as cp
from . import engine_accounts as ea
from .turn_control import close_cli_pools
from .config import DATA_DIR, ENGINE_SPECS, HOME_DIR, get_default_direct_exit_id, resolve_effective_exit_id
from .pi_model_catalog import build_pi_model_entry, pi_model_efforts

PANEL = 'http://127.0.0.1:18788'
PANEL_HOST = 'panel.example.com'
MAGPIE = 'http://127.0.0.1:3425/v1'
# Magpie 公网模型接口地址，供渠道以公网入口接入时使用。
MAGPIE_PUBLIC = 'https://magpie.example.com/v1'
SUB2API_ADMIN_USER = "htw"
SUB_LOCAL = 'http://127.0.0.1:8080/v1'
SUB_PUBLIC = 'https://api.example.com/v1'
# 默认不启用任何通用本机网关，避免升级后自动探测现网机器的开放端口。
DEFAULT_GENERIC_LOCAL_GATEWAYS = ()
BINDINGS = 'engine_account_gateway_bindings_v1'
CONFIG = {'codex': '.codex/config.toml', 'claude': '.claude/settings.json',
          'droid': '.factory/settings.json', 'pi': '.pi/agent/models.json'}
KEY_ENV = 'TAILAI_GATEWAY_API_KEY'
OPENAI_PROTOCOLS = ('openai', 'responses', 'openai-responses')
GENERIC_PROTOCOLS = ('openai', 'openai-responses', 'anthropic')
GATEWAY_CONFIG_KEY = 'gateway_config'
LOCAL_GATEWAYS_KEY = 'local_gateways'
# 系统端口与面板管理端口不参与本机网关探测，防止误连数据库和内部服务。
LOCAL_GATEWAY_DENY_PORTS = frozenset({22, 53, 18788, 18880, 18881, 18882, 18891, 18892})
MAX_LOCAL_GATEWAYS = 20
LOCAL_GATEWAY_TIMEOUT = 2.0
_GATEWAY_ENV = {'panel_url': 'HUB_PANEL_URL', 'panel_host': 'HUB_PANEL_HOST',
                'magpie_url': 'HUB_MAGPIE_URL', 'magpie_public_url': 'HUB_MAGPIE_PUBLIC_URL',
                'sub2api_local_url': 'HUB_SUB2API_LOCAL_URL',
                'sub2api_public_url': 'HUB_SUB2API_PUBLIC_URL',
                'sub2api_admin_user': 'HUB_SUB2API_ADMIN_USER'}
_LOCAL_GATEWAY_URL = re.compile(r'^http://127\.0\.0\.1:(\d{1,5})(?:/v1)?/?$')
_GATEWAY_HOST = re.compile(r'^(?=.{1,253}$)(?!-)[A-Za-z0-9.-]+(?<!-)$')


def _gateway_defaults():
    return dict(panel_url=PANEL, panel_host=PANEL_HOST, magpie_url=MAGPIE,
                magpie_public_url=MAGPIE_PUBLIC,
                sub2api_local_url=SUB_LOCAL, sub2api_public_url=SUB_PUBLIC,
                sub2api_admin_user=SUB2API_ADMIN_USER)


def _plugin_url(value, field, local_only):
    text = str(value or '').strip()
    if not text or len(text) > 500:
        raise ValueError(f'{field} 不能为空')
    if not text.isprintable() or any(ch in text for ch in ('?', '#', '\\')):
        raise ValueError(f'{field} 不支持凭据、查询参数或片段')
    try:
        parsed = urlsplit(text)
        port = parsed.port
    except ValueError:
        raise ValueError(f'{field} 格式不合法') from None
    if parsed.scheme not in ('http', 'https') or not parsed.hostname:
        raise ValueError(f'{field} 格式不合法')
    if parsed.username is not None or parsed.password is not None:
        raise ValueError(f'{field} 不支持凭据、查询参数或片段')
    if '..' in parsed.path or (parsed.path not in ('', '/')
                               and not re.fullmatch(r'(/[A-Za-z0-9._~-]+)+/?', parsed.path)):
        raise ValueError(f'{field} 路径不合法')
    host = parsed.hostname.strip().lower().rstrip('.')
    if local_only:
        # 面板会话 Cookie 只会送往回环地址，禁止把管理凭据带到其他主机。
        if host != '127.0.0.1' or port is None:
            raise ValueError(f'{field} 仅支持 http://127.0.0.1:<端口>')
    else:
        if host == 'localhost' or host.endswith('.local'):
            raise ValueError(f'{field} 不允许本机或内网地址')
        try:
            addr = ipaddress.ip_address(host)
        except ValueError:
            pass
        else:
            if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped:
                addr = addr.ipv4_mapped
            if (addr.is_loopback or addr.is_private or addr.is_link_local
                    or addr.is_reserved or addr.is_unspecified):
                raise ValueError(f'{field} 不允许本机或内网地址')
    return text.rstrip('/')


def _plugin_host(value):
    text = str(value or '').strip()
    if not text or '..' in text or not _GATEWAY_HOST.fullmatch(text):
        raise ValueError('面板 Host 不合法')
    return text


def _plugin_admin_user(value):
    text = str(value or '').strip()
    if text in ('', '*'):
        return text
    if not re.fullmatch(r'[A-Za-z0-9_.@-]{1,80}', text):
        raise ValueError('Sub2API 管理员用户名不合法')
    return text


def _plugin_value(field, value):
    if field == 'panel_host':
        return _plugin_host(value)
    if field == 'sub2api_admin_user':
        return _plugin_admin_user(value)
    return _plugin_url(value, field, field not in ('sub2api_public_url', 'magpie_public_url'))


def _magpie_url_explicit(config=None, db=None):
    """判断 magpie_url 是否由环境变量 HUB_MAGPIE_URL 或数据库 gateway_config 显式覆盖。"""
    if db is not None:
        overrides = db.get_setting(GATEWAY_CONFIG_KEY)
        if isinstance(overrides, dict) and 'magpie_url' in overrides:
            try:
                _plugin_value('magpie_url', overrides['magpie_url'])
                return True
            except (ValueError, TypeError):
                pass
    raw = os.environ.get('HUB_MAGPIE_URL')
    if isinstance(raw, str) and raw.strip():
        try:
            _plugin_value('magpie_url', raw)
            return True
        except ValueError:
            pass
    if isinstance(config, dict):
        configured = config.get('magpie_url')
        if configured and configured != MAGPIE:
            return True
    return False


def _magpie_gateway_url(value):
    """严格校验 Magpie 上报的模型网关地址，仅接受合法回环端口并规范到 /v1。"""
    try:
        text = _plugin_url(value, 'gateway', local_only=True)
    except ValueError:
        return None
    parsed = urlsplit(text)
    if parsed.scheme != 'http':
        return None
    port = parsed.port
    if not port or port in LOCAL_GATEWAY_DENY_PORTS:
        return None
    path = parsed.path.rstrip('/')
    if not path.endswith('/v1'):
        path = path + '/v1' if path else '/v1'
    return f'http://127.0.0.1:{port}{path}'


def _gateway_port(url):
    """提取网关地址端口，格式非法时返回 None。"""
    try:
        return urlsplit(str(url or '')).port
    except (ValueError, TypeError):
        return None


def _gateway_plugin_explicit_fields(db=None) -> set[str]:
    """返回经环境变量或数据库 gateway_config 显式配置且校验合法的字段名集合。"""
    explicit = set()
    for field, env_key in _GATEWAY_ENV.items():
        raw = os.environ.get(env_key)
        if not isinstance(raw, str) or not raw.strip():
            continue
        try:
            _plugin_value(field, raw)
        except (ValueError, TypeError):
            continue
        explicit.add(field)
    if db is not None:
        overrides = db.get_setting(GATEWAY_CONFIG_KEY)
        if isinstance(overrides, dict):
            defaults = _gateway_defaults()
            for field in _GATEWAY_ENV:
                if field not in overrides:
                    continue
                try:
                    normalized = _plugin_value(field, overrides[field])
                except (ValueError, TypeError):
                    continue
                # 保存配置时会把默认值一并落库，仅与默认值不同的项才算显式覆盖。
                if normalized == _plugin_value(field, defaults[field]):
                    continue
                explicit.add(field)
    return explicit


def get_gateway_plugin_config(db=None) -> dict:
    """读取网关插件配置：模块常量 < 环境变量 < 数据库覆盖。"""
    config = _gateway_defaults()
    for field, env_key in _GATEWAY_ENV.items():
        raw = os.environ.get(env_key)
        if raw is None or not raw.strip():
            continue
        try:
            config[field] = _plugin_value(field, raw)
        except ValueError:
            continue
    overrides = db.get_setting(GATEWAY_CONFIG_KEY) if db is not None else None
    if isinstance(overrides, dict):
        for field in config:
            if field not in overrides:
                continue
            try:
                config[field] = _plugin_value(field, overrides[field])
            except (ValueError, TypeError):
                continue
    return config


def save_gateway_plugin_config(db, body) -> dict:
    if not isinstance(body, dict):
        raise ValueError('网关配置必须为对象')
    config = get_gateway_plugin_config(db)
    for field in config:
        if field in body:
            config[field] = _plugin_value(field, body[field])
    db.set_setting(GATEWAY_CONFIG_KEY, config)
    _invalidate_gateway_cache(db)
    return dict(config)


def _invalidate_gateway_cache(db):
    try:
        del db._gateway_discovery
    except (AttributeError, TypeError):
        pass


def _as_bool(value):
    if isinstance(value, str):
        return value.strip().lower() not in ('', '0', 'false', 'no', 'off')
    return bool(value)


def normalize_local_gateway_item(raw) -> dict:
    """严格校验并补齐单个通用本机网关项。"""
    if isinstance(raw, str):
        name, sep, url = raw.partition('=')
        raw = dict(name=name, url=url) if sep else dict(url=raw)
    if not isinstance(raw, dict):
        raise ValueError('本机网关项格式不合法')
    url = str(raw.get('url') or '').strip()
    match = _LOCAL_GATEWAY_URL.fullmatch(url)
    if not match:
        raise ValueError('本机网关仅支持 http://127.0.0.1:<端口>[/v1]')
    port = int(match[1])
    if not 0 < port < 65536 or port in LOCAL_GATEWAY_DENY_PORTS:
        raise ValueError('本机网关端口不合法或属于系统端口')
    protocol = str(raw.get('protocol') or 'openai').strip().lower()
    if protocol not in GENERIC_PROTOCOLS:
        raise ValueError('本机网关协议不合法')
    name = str(raw.get('name') or '').strip()[:40]
    if any(not ch.isprintable() for ch in name):
        raise ValueError('本机网关名称包含不可见字符')
    raw_id = str(raw.get('id') or '').strip()
    if raw_id and not _id(raw_id):
        raise ValueError('本机网关 ID 不合法')
    canonical = f'http://127.0.0.1:{port}/v1'
    enabled = raw.get('enabled', True)
    return dict(id=raw_id or 'lg_' + hashlib.sha256(canonical.encode()).hexdigest()[:10],
                name=name or f'本机网关 {port}', url=canonical, protocol=protocol,
                enabled=True if enabled is None else _as_bool(enabled))


def _env_local_gateways():
    text = os.environ.get('HUB_LOCAL_GATEWAYS', '').strip()
    if not text:
        return []
    if text.startswith('['):
        try:
            data = json.loads(text)
        except ValueError:
            return []
        return data if isinstance(data, list) else []
    return [part for part in (chunk.strip() for chunk in text.split(',')) if part]


def list_local_gateways(db=None) -> list[dict]:
    """读取已配置的通用本机网关，单条非法配置跳过，避免阻断整体发现。"""
    items = None
    if db is not None:
        stored = db.get_setting(LOCAL_GATEWAYS_KEY)
        if isinstance(stored, list):
            items = stored
    if items is None:
        # 数据库显式空数组代表清空，仅在完全未配置时回落到环境变量或代码默认项。
        items = _env_local_gateways() or list(DEFAULT_GENERIC_LOCAL_GATEWAYS)
    result, seen_ids, seen_urls = [], set(), set()
    for raw in items:
        try:
            item = normalize_local_gateway_item(raw)
        except (ValueError, TypeError):
            continue
        if item['id'] in seen_ids or item['url'] in seen_urls:
            continue
        seen_ids.add(item['id'])
        seen_urls.add(item['url'])
        result.append(item)
        if len(result) >= MAX_LOCAL_GATEWAYS:
            break
    return result


def _sync_local_gateway_trust(db, urls):
    """把已配置/已导入的本机网关同步给渠道校验层，避免写入渠道时被误判为内网地址。"""
    register = getattr(cp, 'set_trusted_local_gateway_urls', None)
    if not callable(register):
        return
    trusted = {str(url).rstrip('/') for url in urls if url}
    if db is not None:
        for provider in cp.list_custom_providers(db):
            if provider.get('source') == 'local_gateway':
                trusted.add(provider['base_url'])
    # 合并既有运行时登记，避免 set_trusted_local_gateway_urls 覆盖其他已导入网关。
    current = getattr(cp, 'get_trusted_local_gateway_netlocs', None)
    if callable(current):
        trusted.update('http://' + netloc for netloc in current())
    register(sorted(trusted))


def save_local_gateways(db, items) -> list[dict]:
    if not isinstance(items, (list, tuple)):
        raise ValueError('本机网关配置必须为数组')
    result, seen_ids, seen_urls = [], set(), set()
    for raw in items:
        item = normalize_local_gateway_item(raw)
        if item['id'] in seen_ids:
            raise ValueError('本机网关 ID 重复')
        if item['url'] in seen_urls:
            raise ValueError('本机网关地址重复')
        seen_ids.add(item['id'])
        seen_urls.add(item['url'])
        result.append(item)
    if len(result) > MAX_LOCAL_GATEWAYS:
        raise ValueError(f'本机网关最多配置 {MAX_LOCAL_GATEWAYS} 个')
    db.set_setting(LOCAL_GATEWAYS_KEY, result)
    _sync_local_gateway_trust(db, [item['url'] for item in result])
    _invalidate_gateway_cache(db)
    return [dict(item) for item in result]


def bindings(db):
    return (db.get_setting(BINDINGS) or {}) if db else {}


def gateway_model_efforts(engine, raw_model, protocol='openai'):
    """返回网关绑定账号中单个模型真实支持的思考深度列表。"""
    if engine == 'pi':
        return pi_model_efforts(raw_model, _pi_api({'protocol': protocol}))
    if engine == 'droid':
        # 实测 Droid 1.30 对自定义网关模型所有档位都会静默压成 none，直接标为固定深度。
        return ['']
    if engine == 'codex':
        # 实测 Codex 对未知/自定义模型原样透传 low~max，不透传会压档的 ultra。
        return ['', 'low', 'medium', 'high', 'xhigh', 'max']
    if engine == 'claude':
        return ['', 'low', 'medium', 'high', 'max']
    return list(ENGINE_SPECS.get(engine, {}).get('efforts') or ['', 'low', 'medium', 'high'])


def public_model_efforts(db):
    """返回各网关绑定账号的单模型真实思考深度映射，不改变 gateway_bindings 原契约。"""
    raw_meta = bindings(db)
    if not isinstance(raw_meta, dict):
        return {}
    out = {}
    for engine, accounts in raw_meta.items():
        if not isinstance(accounts, dict):
            continue
        eng_out = {}
        for account_id, row in accounts.items():
            if not isinstance(row, dict):
                continue
            provider = cp.get_custom_provider(db, row.get('provider_id'), include_secret=False) if db else None
            models = _model_catalog(row) if engine == 'droid' else _model_catalog(row, provider['models'] if provider else None)
            protocol = row.get('protocol') or (provider.get('protocol') if provider else 'openai') or 'openai'
            eng_out[account_id] = {raw: gateway_model_efforts(engine, raw, protocol) for raw in models if raw}
        if eng_out:
            out[engine] = eng_out
    return out


def public_bindings(db):
    """返回附带 model_efforts 的绑定视图（保留向后兼容调用）。"""
    raw_meta = bindings(db)
    if not isinstance(raw_meta, dict):
        return {}
    efforts_map = public_model_efforts(db)
    out = {}
    for engine, accounts in raw_meta.items():
        if not isinstance(accounts, dict):
            continue
        out[engine] = {
            account_id: dict(row, model_efforts=efforts_map.get(engine, {}).get(account_id, {}))
            for account_id, row in accounts.items()
            if isinstance(row, dict)
        }
    return out


def _codex_local_provider(config_path):
    try:
        with config_path.open('rb') as config:
            data = tomllib.load(config)
        key = data.get('model_provider')
        providers = data.get('model_providers')
        if not isinstance(key, str) or not key.strip() or not isinstance(providers, dict):
            return None
        mp = providers.get(key)
        base = mp.get('base_url') if isinstance(mp, dict) else None
        if not isinstance(base, str) or not (base := base.strip()):
            return None
        # 本地配置不经过渠道表单校验，含凭据、查询参数或片段的地址不可公开。
        parsed = urlsplit(base)
        if (parsed.scheme not in ('https', 'http') or not parsed.hostname or parsed.username is not None
                or any(c in base for c in ('?', '#', '\\')) or not base.isprintable()):
            return None
        model = data.get('model')
        local_model = model.strip() if isinstance(model, str) else ''
        return str(mp.get('name') or key).strip(), cp.normalize_openai_v1_base(base), local_model
    except (OSError, ValueError, RecursionError):
        return None


def inspect_default_account(db, engine, home=None) -> dict | None:
    if engine != 'codex':
        return None
    home = Path(home) if home is not None else ea.home(engine, ea.DEFAULT, HOME_DIR)
    native_logged_in = (home / '.codex' / 'auth.json').is_file()
    local = _codex_local_provider(home / CONFIG[engine])
    bound = bindings(db).get(engine, {})
    if local is None and (native_logged_in or not bound):
        return None
    meta = dict(native_logged_in=native_logged_in, provider_id='', provider_name='', base_url='', local_model='',
                duplicate_of='', duplicate_name='', display_label='官方账号 · 未登录')
    if local is None:
        return meta
    name, base, local_model = local
    catalog = cp.list_custom_providers(db, include_secret=False) if db is not None else ()
    provider = next((row for row in catalog if row['base_url'].strip()
                     and cp.normalize_openai_v1_base(row['base_url']) == base), None)
    if provider:
        name = provider['name']
        meta['provider_id'] = provider['id']
        if not native_logged_in:
            matches = {key: row for key, row in bound.items() if row['provider_id'] == provider['id']}
            if matches:
                active = ea.active(db, engine)
                duplicate = active if active in matches else next(iter(matches))
                meta.update(duplicate_of=duplicate, duplicate_name=matches[duplicate]['name'])
    return dict(meta, provider_name=name, base_url=base, local_model=local_model, display_label=f'{name} · 本地')


def default_account_meta(db, engines=None) -> dict[str, dict]:
    return {engine: meta for engine in (CONFIG if engines is None else engines)
            if (meta := inspect_default_account(db, engine)) is not None}


def canonical_account(db, engine, account) -> str:
    if account == ea.DEFAULT:
        group = ea.accounts(db, engine) if engine in ENGINE_SPECS else None
        meta = inspect_default_account(db, engine)
        duplicate = meta['duplicate_of'] if meta else ''
        if duplicate and group and any(item['id'] == duplicate for item in group['items']):
            return duplicate
        if group and not any(item['id'] == ea.DEFAULT for item in group['items']) and group.get('active'):
            return group['active']
    return account


def local_provider_for_default(db, engine, home=None) -> dict | None:
    if engine in CONFIG and ea.active(db, engine) == ea.DEFAULT:
        meta = inspect_default_account(db, engine, home=home)
        if meta and meta['provider_id']:
            provider = cp.get_custom_provider(db, meta['provider_id'], include_secret=False)
            if provider:
                return dict(provider, local_model=meta['local_model'])
    return None


def local_billing_fields(db, engine, provider, model) -> dict:
    return dict(billing_provider_id=provider['id'], billing_provider_name=provider['name'],
                billing_model=model, account_id=ea.DEFAULT, executor='native-cli')


def binding(db, engine):
    if engine in CONFIG and (account := ea.active(db, engine)) != ea.DEFAULT:
        return bindings(db).get(engine, {}).get(account)


def provider_for_engine(db, engine, include_secret=False):
    row = binding(db, engine)
    if row:
        return cp.get_custom_provider(db, row['provider_id'], include_secret=include_secret)


def local_gateway(db, engine, provider=None):
    row = provider or binding(db, engine)
    # 通用本机网关在导入前已严格校验为 127.0.0.1，与内置本机网关同等对待。
    return bool(row and (cp.is_trusted_local_gateway_url(row['base_url'])
                         or row.get('source') == 'local_gateway'))


# 自建与本机回环域名：默认自动分流时保持直连，避免绕行海外代理出口。
SELF_HOSTED_EXIT_HOSTS = frozenset({
    'api.example.com', 'sub.example.com', 'example.com', '127.0.0.1', 'localhost', '::1',
})


def is_self_hosted_provider_url(base_url: str) -> bool:
    """判断渠道地址是否指向本机回环或自建网关域名。"""
    raw = str(base_url or '').strip()
    if not raw:
        return False
    try:
        host = (urlsplit(raw).hostname or '').strip().lower().rstrip('.')
    except (ValueError, TypeError):
        return False
    if not host:
        return False
    if host in SELF_HOSTED_EXIT_HOSTS or host == 'example.com' or host.endswith('.example.com'):
        return True
    return cp.is_trusted_local_gateway_url(raw)


def _resolve_provider_exit(engine: str, row: dict, choice: str, direct_exit: str) -> str:
    """解析绑定渠道出口，并保护自建/本机回环渠道在自动模式下的默认直连。"""
    if choice == 'auto' and is_self_hosted_provider_url(str(row.get('base_url') or '')):
        configured = str(row.get('default_exit') or '').strip()
        if configured and configured not in ('auto', 'direct'):
            candidate = resolve_effective_exit_id(configured, engine)
            if candidate and candidate != direct_exit:
                return candidate
        return direct_exit
    if choice == 'auto':
        configured = str(row.get('default_exit') or '').strip()
        if engine.startswith('custom_') or str(row.get('id') or '').startswith('custom_'):
            return resolve_effective_exit_id(choice, row['id'], configured)
        if configured and configured not in ('auto', 'direct'):
            candidate = resolve_effective_exit_id(configured, engine)
            if candidate:
                return candidate
        return resolve_effective_exit_id(choice, engine)
    return resolve_effective_exit_id(choice, engine)


def resolve_account_fixed_exit(db, engine: str, account=None) -> str:
    """统一解析指定或活跃账号的固定出口；未绑定/非强制引擎返回空串。"""
    if db is None:
        return ''
    acct = str((account.get('id') if isinstance(account, dict) else account) or '').strip()
    try:
        if not acct:
            acct = ea.active(db, engine)
        return ea.account_exit_id(db, engine, acct) or ''
    except Exception:
        return ''


def resolve_exit_detail(db, engine, choice='auto', provider=None) -> dict[str, str]:
    """解析实际生效出口及原因，供状态展示与执行链路复用（保持 effective_exit 兼容）。"""
    row = provider or provider_for_engine(db, engine)
    choice_norm = str(choice or '').strip() or 'auto'
    direct_exit = get_default_direct_exit_id()
    if local_gateway(db, engine, row):
        return {'exit_id': direct_exit, 'reason': 'local_gateway_direct'}
    if row:
        # 已绑定渠道时始终优先消费渠道出口；顶栏或线程临时出口不能覆盖渠道绑定。
        exit_id = _resolve_provider_exit(engine, row, 'auto', direct_exit)
        reason = ('self_hosted_direct'
                  if is_self_hosted_provider_url(str(row.get('base_url') or ''))
                  and exit_id == direct_exit else
                  'self_hosted_provider_exit'
                  if is_self_hosted_provider_url(str(row.get('base_url') or '')) else
                  'provider_default_exit')
        return {'exit_id': exit_id, 'reason': reason}
    # 本机直连与渠道出口优先；其余所有原生引擎均消费账号固定出口，避免顶栏出口导致 IP 漂移。
    if db is not None:
        acct_exit = resolve_account_fixed_exit(db, engine)
        if acct_exit:
            reason = 'workbuddy_account_exit' if engine in ('workbuddy', 'workbuddy_intl') else 'account_fixed_exit'
            return {'exit_id': acct_exit, 'reason': reason}
    return {'exit_id': resolve_effective_exit_id(choice_norm, engine),
            'reason': 'engine_default' if choice_norm == 'auto' else 'explicit_exit'}


def effective_exit(db, engine, choice='auto', provider=None):
    return resolve_exit_detail(db, engine, choice, provider)['exit_id']


def account_note(row):
    # 渠道名与账号名一致时去重，避免卡片出现重复文案。
    if str(row.get('provider_name') or '').strip() == str(row.get('name') or '').strip():
        return f"{row.get('source') or '自定义渠道'} · {row['provider_name']}"
    return f"{row.get('source') or '自定义渠道'} · {row['provider_name']} · {row['name']}"


def direct_env(env):
    # 整个原生进程使用直连环境，兼容忽略 NO_PROXY 的客户端。
    for key in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'):
        env.pop(key, None)
        env.pop(key.lower(), None)
    env['NO_PROXY'] = env['no_proxy'] = '127.0.0.1,localhost,::1'
    return env


def _model_catalog(row, models=None):
    return list(dict.fromkeys([row['model'], *(models if models is not None else row.get('models', []))]))


def cli_model(engine, row, raw=None):
    raw = raw or row['model']
    if engine == 'droid':
        return f"custom:TailAI-Gateway-{_model_catalog(row).index(raw)}"
    if engine == 'pi':
        return 'tailai_gateway/' + raw
    return raw


def raw_model_for_binding(engine, row, model):
    """按账号实际安装的目录解析模型，兼容旧 Droid 序号。"""
    selected = (model or '').strip() or row['model']
    if engine == 'pi':
        return selected.removeprefix('tailai_gateway/').removeprefix('tailai-gateway/')
    if engine == 'droid':
        models = _model_catalog(row)
        if selected in models:
            return selected
        match = re.fullmatch(r'custom:TailAI-Gateway-([0-9]{1,8})', selected)
        if match and int(match[1]) < len(models):
            return models[int(match[1])]
        raise ValueError('所选 Droid 模型不在此账号绑定的渠道目录中')
    return selected


def resolve_raw_model(db, engine, model):
    row = binding(db, engine)
    return raw_model_for_binding(engine, row, model) if row else model


def resolve_main_account(db, engine, model, mode=None, account=''):
    """返回必须使用的账号；空串保留现有的兼容账号自动选择。"""
    mode = mode or ('fixed' if account else '')
    if mode not in ('', 'auto', 'fixed'):
        raise ValueError('账号策略应为 auto 或 fixed')
    if mode == 'fixed' and not account:
        raise ValueError('请为固定模式选择账号')
    if engine not in ENGINE_SPECS:
        if mode == 'fixed':
            raise ValueError('此引擎不支持独立账号')
        return ''
    if mode == 'fixed':
        ea.choose(db, engine, account, allow_initial_default=True)
    model = str(model or '').strip()
    if not model:
        return account if mode == 'fixed' else ''
    meta = bindings(db).get(engine, {}) if engine in CONFIG else {}
    namespaced = ((engine == 'pi' and model.startswith(('tailai_gateway/', 'tailai-gateway/')))
                  or (engine == 'droid' and model.startswith('custom:TailAI-Gateway-')))
    if not meta:
        if namespaced:
            raise ValueError('所选网关模型没有可用绑定账号')
        return account if mode == 'fixed' else ''

    group = ea.accounts(db, engine)
    active = ea.active(db, engine) or ea.DEFAULT
    accounts = [row['id'] for row in group['items']] or [active]
    eligible_gateways = []
    for candidate in accounts:
        row = meta.get(candidate)
        if not row or not cp.get_custom_provider(db, row.get('provider_id'), include_secret=False):
            continue
        try:
            raw = raw_model_for_binding(engine, row, model)
        except ValueError:
            continue
        if raw in _model_catalog(row):
            eligible_gateways.append(candidate)
    # Droid 的稳定原始型号可能与原生同名；保留真实原生目录中的型号。
    if engine == 'droid' and eligible_gateways and not namespaced:
        namespaced = model not in {row['id'] for row in _native_preset_models(db, engine)}
    eligible = [candidate for candidate in accounts if candidate in eligible_gateways
                or (candidate not in meta and not namespaced)]
    if mode == 'fixed':
        if account not in eligible:
            raise ValueError('指定账号不支持所选模型，请重新选择账号或模型')
        return account
    if not eligible:
        raise ValueError('没有与所选模型兼容的账号')
    if not mode and namespaced and len(eligible) > 1:
        raise ValueError('多个账号支持这个旧会话的模型，请在模型选择器中确认账号')
    locks = (db.get_setting('ui_prefs') or {}).get('account_locks') or {}
    candidate = locks.get(engine) or active
    return candidate if candidate in eligible else eligible[0]


def validate_main_effort(db, engine, model, effort, account):
    """有明确型号档位约束时才校验，兼容手工输入的原生模型。"""
    if not effort or not model or engine not in ENGINE_SPECS:
        return
    bound = bindings(db).get(engine, {}) if engine in CONFIG else {}
    row = bound.get(account or ea.active(db, engine)) if bound else None
    if row:
        levels = gateway_model_efforts(engine, raw_model_for_binding(engine, row, model), row.get('protocol', 'openai'))
    else:
        levels = next((item.get('efforts') for item in ENGINE_SPECS[engine].get('preset_models', [])
                       if item.get('id') == model), None)
    if levels is not None and effort not in levels:
        raise ValueError('所选模型不支持此思考深度，请重新选择')


def merge_discovered_models(presets, discovered):
    # 原生默认项排首位，探测目录优先于其余静态预设，重复 ID 保留首项。
    ordered = {}
    for model in [*presets[:1], *discovered, *presets[1:]]:
        ordered.setdefault(model['id'], model)
    return list(ordered.values())


def _native_preset_models(db, engine):
    presets = ENGINE_SPECS[engine]['preset_models']
    if engine == 'droid':
        return list(db.get_setting('droid_last_discovered_models') or presets)
    if engine == 'pi':
        cached = db.get_setting(ea.scoped('pi_last_discovered_models', ea.DEFAULT)) or []
        return merge_discovered_models(presets, cached)
    return list(presets)


def engine_status(db, engine):
    row = binding(db, engine)
    if not row:
        return {}
    provider = provider_for_engine(db, engine)
    models = _model_catalog(row) if engine == 'droid' else _model_catalog(row, provider['models'] if provider else None)
    catalog_row = dict(row, models=models)
    protocol = row.get('protocol') or (provider.get('protocol') if provider else 'openai') or 'openai'
    preset = [
        dict(
            id=raw if engine == 'droid' else cli_model(engine, catalog_row, raw),
            label=raw,
            efforts=gateway_model_efforts(engine, raw, protocol),
        )
        for raw in models
    ]
    if len(preset) > 1:
        preset[0]['tag'] = '默认'
    public = {field: row.get(field, '') for field in ('name', 'provider_id', 'provider_name', 'protocol', 'source')}
    return dict(logged_in=True, auth_detail=account_note(row), default_model=row['model'] if engine == 'droid' else cli_model(engine, row),
                default_exit=effective_exit(db, engine, provider=provider),
                gateway_binding=dict(public, account_id=ea.active(db, engine)), preset_models=preset,
                native_preset_models=_native_preset_models(db, engine))


def configure_env(db, engine, env, model):
    row = binding(db, engine)
    if not row:
        return model
    provider = provider_for_engine(db, engine, include_secret=True)
    if not provider or not provider['api_key']:
        raise ValueError('绑定渠道已失效')
    if any(row[field] != provider[field] for field in ('base_url', 'protocol')):
        raise ValueError('绑定渠道的地址或协议已变更，请先同步账号配置')
    validate_protocol(engine, row['protocol'])
    selected = cli_model(engine, row, resolve_raw_model(db, engine, model))
    if engine == 'pi':
        env['TAILAI_GATEWAY_REV'] = f"{row['provider_id']}:{row.get('updated_at', 0)}:{_pi_config_digest(row)}"
    else:
        env['TAILAI_GATEWAY_REV'] = f"{row['provider_id']}:{row.get('updated_at', 0)}"
    if engine == 'claude':
        env.update(CLAUDE_CONFIG_DIR=str(Path(env['HOME']) / '.claude'),
                   ANTHROPIC_BASE_URL=cp.normalize_anthropic_base(row['base_url']),
                   ANTHROPIC_AUTH_TOKEN=provider['api_key'], CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1')
    else:
        env[KEY_ENV] = provider['api_key']
    if engine == 'codex':
        for key in ('OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'CODEX_API_KEY'):
            env.pop(key, None)
        env['CODEX_HOME'] = str(Path(env['HOME']) / '.codex')
    if engine == 'pi':
        _ensure_pi_models_config(ea.active(db, engine), row, db)
    return selected


def billing_fields(db, engine, provider, model):
    return dict(billing_provider_id=provider['id'], billing_provider_name=provider['name'],
                billing_model=model, account_id=ea.active(db, engine), executor=f'{engine}-cli')


def _pi_api(row):
    protocol = row['protocol']
    if protocol == 'anthropic':
        return 'anthropic-messages'
    if protocol in ('openai-responses', 'responses'):
        return 'openai-responses'
    return 'openai-completions'


def _config(engine, row, key=None):
    model, base, proto = row['model'], row['base_url'], row['protocol']
    anthropic = proto == 'anthropic'
    responses = proto in ('openai-responses', 'responses')
    url = cp.normalize_anthropic_base(base) if anthropic else cp.normalize_openai_v1_base(base)
    if engine == 'codex':
        return (f'model = {json.dumps(model, ensure_ascii=False)}\nmodel_provider = "tailai_gateway"\n'
                '\n[model_providers.tailai_gateway]\nname = "CrewDeck Gateway"\n'
                f'base_url = {json.dumps(cp.normalize_openai_v1_base(base), ensure_ascii=False)}\n'
                'wire_api = "responses"\nsupports_websockets = false\nenv_key = "TAILAI_GATEWAY_API_KEY"\n')
    if engine == 'claude':
        obj = {'hasCompletedOnboarding': True}
    elif engine == 'pi':
        api = _pi_api(row)
        # Pi 1.7 起按 shell 模板解析密钥，需写成 $VAR 才会读取环境变量。
        obj = {'providers': {'tailai_gateway': {'baseUrl': url, 'apiKey': f'${KEY_ENV}', 'api': api,
                                                'models': [build_pi_model_entry(raw, api)
                                                           for raw in _model_catalog(row)]}}}
    else:
        api = 'anthropic' if anthropic else 'openai' if responses else 'generic-chat-completion-api'
        obj = {'customModels': [{'displayName': 'CrewDeck Gateway', 'model': raw, 'baseUrl': url,
                                 'apiKeyHelper': f'/usr/bin/printenv {KEY_ENV}', 'provider': api}
                                for raw in _model_catalog(row)]}
    return json.dumps(obj, indent=2, ensure_ascii=False) + '\n'


def _paths(engine, account):
    if engine not in CONFIG or account == ea.DEFAULT:
        raise ValueError('请选择独立网关账号')
    home = ea.home(engine, account, HOME_DIR)
    path = home / CONFIG[engine]
    if path.parent.resolve() != path.parent or path.is_symlink():
        raise ValueError('网关配置路径含异常软链')
    return home, path


def _write_config(engine, account, row):
    home, path = _paths(engine, account)
    directory = home
    for part in path.parent.relative_to(home).parts:
        directory = directory / part
        directory.mkdir(exist_ok=True, mode=0o700)
        directory.chmod(0o700)
    rule = {'codex': 'AGENTS.md', 'claude': 'CLAUDE.md'}.get(engine)
    if rule:
        link = path.parent / rule
        target = HOME_DIR / '.agents/AGENTS.md'
        if not link.is_symlink() and not link.exists():
            link.symlink_to(target)
        if not link.is_symlink() or link.readlink() != target:
            raise ValueError('账号规则路径已被占用')
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf8', dir=path.parent, delete=False) as tmp:
        try:
            tmp.write(_config(engine, row))
            tmp.flush()
            os.fchmod(tmp.fileno(), 0o600)
            os.fsync(tmp.fileno())
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def _pi_config_digest(row):
    return hashlib.sha256(_config('pi', row).encode('utf8')).hexdigest()[:12]


def _clear_stale_pi_reported_windows(db, row):
    if db is None or getattr(db, 'read_only', False):
        return
    expected = {}
    for raw in _model_catalog(row):
        window = build_pi_model_entry(raw, _pi_api(row)).get('contextWindow')
        if type(window) is int and window > 0:
            expected[raw] = window
            expected[cli_model('pi', row, raw)] = window
    try:
        reported = list(db.reported_windows())
    except sqlite3.OperationalError:
        # 表锁或只读库无法清理缓存时，不能阻断模型配置自愈。
        return
    for engine, model, tokens in reported:
        if engine == 'pi' and model in expected and tokens != expected[model]:
            try:
                db.delete_reported_window(engine, model)
            except sqlite3.OperationalError:
                continue


def _ensure_pi_models_config(account, row, db=None):
    _, path = _paths('pi', account)
    try:
        current = json.loads(path.read_text(encoding='utf8'))
    except (OSError, UnicodeError, ValueError, RecursionError):
        current = None
        rewrite = True
    else:
        rewrite = current != json.loads(_config('pi', row))
    if rewrite:
        _write_config('pi', account, row)
    else:
        # 内容相同也纠正旧文件权限，避免后续读取或替换扩大访问范围。
        if stat.S_IMODE(path.stat().st_mode) != 0o600:
            path.chmod(0o600)
    # 即使只读子代理已提前写好配置，也要清理旧缺省窗口；只读数据库会在方法内部跳过。
    _clear_stale_pi_reported_windows(db, row)
    return rewrite


def pi_catalog_windows(db) -> dict[str, int]:
    row = binding(db, 'pi')
    if not row:
        return {}
    result = {}
    for raw in _model_catalog(row):
        window = build_pi_model_entry(raw, _pi_api(row)).get('contextWindow')
        if type(window) is int and window > 0:
            result[cli_model('pi', row, raw)] = window
    return result


def validate_protocol(engine, protocol):
    if engine == 'codex' and protocol not in OPENAI_PROTOCOLS:
        raise ValueError('Codex 仅支持 OpenAI / Responses 协议，无法绑定此渠道')
    if engine == 'claude' and protocol != 'anthropic':
        raise ValueError('Claude 仅支持 Anthropic 协议，无法绑定此渠道')
    if protocol not in (*OPENAI_PROTOCOLS, 'anthropic'):
        raise ValueError('不支持的渠道协议')


def _binding_models(row):
    """返回绑定实际提供的模型集合，并兼容旧行缺少 models 的情况。"""
    models = row.get('models') if isinstance(row, dict) else None
    values = list(models) if isinstance(models, list) else []
    if row and row.get('model'):
        values.append(row['model'])
    return {value for value in values if isinstance(value, str) and value}


def _sync_unbound_subagent_prefs(db, engine, account, row, before_active):
    """解绑网关账号后清理失效模型，并在同渠道仍绑定时迁移默认子代理。"""
    current_active = ea.accounts(db, engine).get('active') or ''
    ea.sync_subagent_prefs_on_account_change(
        db, engine, current_active, previous_account=before_active, removed_account=account,
    )
    original = db.get_setting('ui_prefs')
    prefs = deepcopy(original) if isinstance(original, dict) else {}
    if not prefs:
        return None
    provider_id = row.get('provider_id') or ''
    remaining_rows = list(bindings(db).get(engine, {}).values())
    available = set().union(*(_binding_models(other) for other in remaining_rows)) if remaining_rows else set()
    removed_models = _binding_models(row) - available
    invalid = set()
    for model in removed_models:
        if engine == 'pi':
            invalid.add(model)
            invalid.add(f'tailai_gateway/{model}')
        else:
            invalid.add(model)
    for field in ('subagent_models', 'engine_models'):
        entries = prefs.get(field)
        entry = entries.get(engine) if isinstance(entries, dict) else None
        if not isinstance(entry, dict):
            continue
        model = str(entry.get('model') or '')
        if model not in invalid:
            continue
        if str(entry.get('account') or '') in ('', account):
            entry['model'] = ''
    is_default = str(prefs.get('default_subagent') or '') == engine
    default_model = str(prefs.get('default_subagent_model') or '')
    if not is_default or default_model not in invalid:
        if prefs != (original if isinstance(original, dict) else {}):
            db.set_setting('ui_prefs', prefs)
            return prefs
        return None
    alternatives = [
        (target_engine, target_account, target_row)
        for target_engine, target_account, target_row in find_bindings_for_provider(db, provider_id)
        if target_engine != engine
    ]
    effort = str(prefs.get('default_subagent_effort') or '')
    if alternatives:
        target_engine, target_account, target_row = max(
            alternatives, key=lambda item: float(item[2].get('updated_at') or 0),
        )
        target_model = target_row.get('model') or ''
        if target_engine == 'pi':
            target_model = f'tailai_gateway/{target_model}'
        target_active = ea.accounts(db, target_engine).get('active') or ''
        target_prefs_account = '' if target_account == target_active else target_account
        if effort not in ENGINE_SPECS.get(target_engine, {}).get('efforts', []):
            existing = (prefs.get('subagent_models') or {}).get(target_engine, {})
            effort = existing.get('effort', '') if isinstance(existing, dict) else ''
        prefs['default_subagent'] = target_engine
        prefs['default_subagent_model'] = target_model
        prefs['default_subagent_account'] = target_prefs_account
        prefs['default_subagent_effort'] = effort
        entries = prefs.get('subagent_models')
        if not isinstance(entries, dict):
            entries = prefs['subagent_models'] = {}
        entry = entries.get(target_engine)
        if not isinstance(entry, dict):
            entry = entries[target_engine] = {}
        entry.update(model=target_model, effort=effort, account=target_prefs_account)
    else:
        prefs['default_subagent_model'] = ''
        db.set_setting('last_unbound_subagent_gateway_v1', {
            'provider_id': provider_id, 'from_engine': engine, 'effort': effort, 'ts': time.time(),
        })
    if prefs != (original if isinstance(original, dict) else {}):
        db.set_setting('ui_prefs', prefs)
        return prefs
    return None


def _sync_bound_subagent_prefs(db, engine, account, provider, before_active, model):
    """绑定网关账号后同步激活账号，并消费一小时内的换绑迁移上下文。"""
    current_active = ea.accounts(db, engine).get('active') or ''
    if current_active != before_active:
        ea.sync_subagent_prefs_on_account_change(
            db, engine, current_active, previous_account=before_active,
        )
    migration = db.get_setting('last_unbound_subagent_gateway_v1')
    if not isinstance(migration, dict) or migration.get('provider_id') != provider.get('id'):
        return None
    timestamp = migration.get('ts')
    if isinstance(timestamp, bool) or not isinstance(timestamp, (int, float)) or not 0 <= time.time() - timestamp <= 3600:
        return None
    original = db.get_setting('ui_prefs')
    prefs = deepcopy(original) if isinstance(original, dict) else {}
    from_engine = str(migration.get('from_engine') or '')
    cur_default_model = str(prefs.get('default_subagent_model') or '')
    if str(prefs.get('default_subagent') or '') != from_engine:
        return None
    if cur_default_model and not (from_engine == 'pi' and cur_default_model.startswith('tailai_gateway/')):
        return None
    target_model = ('tailai_gateway/' + model) if engine == 'pi' else model
    effort = str(migration.get('effort') or '')
    if effort not in ENGINE_SPECS.get(engine, {}).get('efforts', []):
        existing = (prefs.get('subagent_models') or {}).get(engine, {})
        effort = existing.get('effort', '') if isinstance(existing, dict) else ''
    target_active = ea.accounts(db, engine).get('active') or ''
    target_account = '' if account == target_active else account
    prefs['default_subagent'] = engine
    prefs['default_subagent_model'] = target_model
    prefs['default_subagent_account'] = target_account
    prefs['default_subagent_effort'] = effort
    entries = prefs.get('subagent_models')
    if not isinstance(entries, dict):
        entries = prefs['subagent_models'] = {}
    entry = entries.get(engine)
    if not isinstance(entry, dict):
        entry = entries[engine] = {}
    entry.update(model=target_model, effort=effort, account=target_account)
    db.set_setting('last_unbound_subagent_gateway_v1', {})
    db.set_setting('ui_prefs', prefs)
    return prefs


def _gateway_identity_fp(provider) -> str:
    """网关账号凭据指纹；只保存单向摘要，不记录 Key 明文。"""
    payload = '\x00'.join(str(provider.get(key) or '') for key in
                         ('protocol', 'base_url', 'api_key')).encode('utf-8')
    return 'gateway:' + hashlib.sha256(payload).hexdigest()


def _gateway_baseline(db, engine, account):
    try:
        from . import account_failover as af
        raw = db.get_setting(af.IDENTITY_FP_SETTING_KEY) or {}
        return af._baseline_get({af.IDENTITY_FP_SETTING_KEY: raw}, engine, account)
    except Exception:
        return ''


def _set_gateway_baseline(db, engine, account, fp):
    try:
        from . import account_failover as af
        def _update(values):
            af._baseline_set(values, engine, account, fp)
        af._mutate_settings(db, (af.IDENTITY_FP_SETTING_KEY,), _update)
    except Exception:
        pass


def bind_cli(db, body, *, with_prefs=False):
    engine = body.get('engine')
    if not isinstance(engine, str) or engine not in CONFIG:
        raise ValueError('不支持的 CLI 引擎')
    if body.get('account_id') == ea.DEFAULT or body.get('account') == ea.DEFAULT:
        raise ValueError('请选择独立网关账号')
    provider = cp.get_custom_provider(db, body.get('provider_id'))
    if not provider:
        raise ValueError('渠道不存在')
    validate_protocol(engine, provider['protocol'])
    name = str(body.get('name') or provider['name']).strip()
    explicit_model = str(body.get('model') or '').strip()
    models = provider['models']
    model = explicit_model or provider['default_model'].strip() or next(iter(models), '')
    if not model or (explicit_model and models and model not in models):
        raise ValueError('请先同步模型或指定渠道支持的模型')
    if not provider['api_key']:
        raise ValueError('渠道尚未配置密钥')
    if any(provider['api_key'] in text for text in (model, name, provider['name'], provider['base_url'], *models)):
        raise ValueError('账号公开字段包含凭据')
    meta = bindings(db)
    group = ea.accounts(db, engine)
    before_active = group.get('active') or ''
    item = next((item for item in group['items'] if item['name'] == name), None)
    if item and (item['id'] == ea.DEFAULT or item['id'] not in meta.get(engine, {})):
        raise ValueError('该备注属于其他账号，请使用独立备注')
    if item and meta[engine][item['id']]['provider_id'] != provider['id']:
        raise ValueError('该账号已绑定其他渠道')
    created = item is None
    previous_identity = ea.account_identity_fp(db, engine, item['id']) if item else ''
    if item:
        previous_identity = _gateway_baseline(db, engine, item['id']) or previous_identity
    old_index = ea.raw_registry(db)
    if not item:
        item = ea.change(db, engine, name=name)['items'][-1]
    account = item['id']
    row = dict(name=name, provider_id=provider['id'], provider_name=provider['name'], source=provider.get('source', ''),
               protocol=provider['protocol'], base_url=provider['base_url'], model=model,
               models=list(dict.fromkeys([model, *models])), default_exit=provider['default_exit'], updated_at=time.time())
    try:
        _write_config(engine, account, row)
        current_identity = _gateway_identity_fp(provider)
        from . import account_failover as af
        if created or (previous_identity and current_identity != previous_identity):
            af.clear_account_cooldown(db, engine, account, clear_identity_baseline=True)
        elif not previous_identity and current_identity:
            af.reconcile_account_cooldowns(db, engine=engine, account_id=account)
        _set_gateway_baseline(db, engine, account, current_identity)
        if engine == 'pi':
            _clear_stale_pi_reported_windows(db, row)
        meta.setdefault(engine, {})[account] = row
        db.set_setting(BINDINGS, meta)
    except Exception:
        if created:
            db.set_setting(ea.INDEX, old_index)
        raise
    if body.get('activate') is True:
        ea.change(db, engine, activate=account)
    prefs = _sync_bound_subagent_prefs(db, engine, account, provider, before_active, model)
    return (account, prefs) if with_prefs else account


def rebind_cli(db, body, *, with_prefs=False):
    """原子换绑网关账号：目标引擎先挂载成功，再清理原引擎绑定。"""
    from_engine = str(body.get('from_engine') or '').strip()
    from_account = str(body.get('from_account') or '').strip()
    to_engine = str(body.get('to_engine') or body.get('engine') or '').strip()
    if from_engine not in CONFIG or to_engine not in CONFIG:
        raise ValueError('原网关绑定不存在')
    current_bindings = bindings(db)
    if from_account == ea.DEFAULT or from_account not in current_bindings.get(from_engine, {}):
        raise ValueError('原网关绑定不存在')
    from_row = current_bindings[from_engine][from_account]
    provider_id = from_row['provider_id']
    model = str(body.get('model') or from_row.get('model') or '').strip()
    name = str(body.get('name') or from_row.get('name') or '').strip()
    activate = body.get('activate') is not False
    bind_body = dict(engine=to_engine, provider_id=provider_id, name=name, model=model, activate=activate)
    if to_engine == from_engine:
        account, prefs = bind_cli(db, bind_body, with_prefs=True)
    else:
        original_prefs = deepcopy(db.get_setting('ui_prefs'))
        account, _ = bind_cli(db, bind_body, with_prefs=True)
        unbind_cli(db, from_engine, from_account, with_prefs=True)
        latest_prefs = db.get_setting('ui_prefs')
        prefs = latest_prefs if latest_prefs != original_prefs else None
    return (account, prefs) if with_prefs else account


def unbind_cli(db, engine, account, *, with_prefs=False):
    meta = bindings(db)
    if account == ea.DEFAULT or account not in meta.get(engine, {}):
        raise ValueError('网关绑定不存在')
    row = meta[engine][account]
    _, path = _paths(engine, account)
    path.unlink(missing_ok=True)
    ea.move_account_dir_to_trash(engine, account)
    index = ea.raw_registry(db)
    group = ea.accounts(db, engine)
    before_active = group.get('active') or ''
    group['items'] = [item for item in group['items'] if item['id'] != account]
    if group['active'] == account:
        group['active'] = group['items'][0]['id'] if group['items'] else ''
    index[engine] = group
    db.set_setting(ea.INDEX, index)
    del meta[engine][account]
    db.set_setting(BINDINGS, meta)
    prefs = _sync_unbound_subagent_prefs(db, engine, account, row, before_active)
    try:
        from . import account_failover as af
        af.clear_account_cooldown(db, engine, account, clear_identity_baseline=True)
    except Exception:
        pass
    return prefs if with_prefs else None


def find_bindings_for_provider(db, provider_id):
    return [(engine, account, row) for engine, accounts in bindings(db).items()
            for account, row in accounts.items() if row['provider_id'] == provider_id]


def unbind_provider(db, provider_id, *, with_prefs=False):
    matches = find_bindings_for_provider(db, provider_id)
    prefs = None
    for engine, account, _ in matches:
        _paths(engine, account)
    for engine, account, _ in matches:
        current = unbind_cli(db, engine, account, with_prefs=True)
        if current is not None:
            prefs = current
    engines = list(dict.fromkeys(engine for engine, _, _ in matches))
    return (engines, prefs) if with_prefs else engines


def sync_accounts(db, provider):
    matches = find_bindings_for_provider(db, provider['id'])
    for engine, account, _ in matches:
        validate_protocol(engine, provider['protocol'])
        _paths(engine, account)
    for engine, _, row in matches:
        models = provider['models']
        model = row['model']
        if models and model not in models:
            model = provider['default_model'] if provider['default_model'] in models else models[0]
        bind_cli(db, dict(engine=engine, provider_id=provider['id'], name=row['name'], model=model))
        try:
            from . import account_failover as af
            af.reconcile_account_cooldowns(db, engine=engine, active_only=True)
        except Exception:
            pass


class PanelError(ValueError):
    pass


def _panel_cookie():
    # 会话由面板正常签发，仅接受工作台运行用户持有的私有文件。
    try:
        fd = os.open(DATA_DIR / 'gateway-panel-session', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return ''
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise PanelError('面板会话文件权限无效')
        cookie = stream.read(4097).decode('ascii').strip()
        if not cookie.isprintable() or len(cookie) > 4096:
            raise PanelError('面板会话格式无效')
        return cookie


async def panel(client, path, body=None, config=None):
    config = config or get_gateway_plugin_config()
    headers = {'Host': config['panel_host'], 'X-Sub-Panel-Admin-Node': '1', 'Accept': 'application/json'}
    cookie = _panel_cookie()
    if cookie:
        headers['Cookie'] = cookie
    if body is not None:
        headers['Origin'] = 'https://' + config['panel_host']
    try:
        response = await client.request('GET' if body is None else 'POST', config['panel_url'] + path,
                                        headers=headers, json=body, follow_redirects=False, timeout=4)
        if response.status_code in (301, 302, 303, 401, 403):
            raise PanelError('面板未授权，请检查服务端面板会话')
        if response.status_code != 200:
            raise PanelError(f'面板返回 HTTP {response.status_code}')
        data = response.json()
        if isinstance(data, dict):
            if data.get('success') is False or data.get('ok') is False or data.get('code') not in (None, 0, 200):
                raise PanelError('面板拒绝该请求')
            return data.get('data', data)
        return data
    except (httpx.HTTPError, UnicodeError, json.JSONDecodeError):
        raise PanelError('面板请求失败或响应无效') from None


def _rows(value, *names):
    if isinstance(value, dict):
        value = next((value[k] for k in (*names, 'items', 'list') if isinstance(value.get(k), list)), [])
    return [v for v in value if isinstance(v, dict)] if isinstance(value, list) else []


def _id(value):
    text = str(value or '')
    return text if re.fullmatch(r'[A-Za-z0-9_.-]{1,80}', text) else ''


def _num(obj, *names):
    for name in names:
        try:
            n = float(obj[name])
            if math.isfinite(n):
                return n
        except (KeyError, TypeError, ValueError, OverflowError):
            pass
    return None


def _numbers(obj, fields):
    return {key: _num(obj, *names.split()) for key, names in fields.items()}


def _label(obj, fallback):
    return str(obj.get('name') or obj.get('label') or fallback)[:80]


def _masked_key(item):
    text = str(item.get('masked') or '')
    match = re.fullmatch(r'(sk-[\w-]{1,16})(?:…+|\.{3,}|[•*]{2,})([\w-]{0,6})', text)
    if match:
        return match[1] + '…' + match[2]
    prefix = str(item.get('prefix') or item.get('keyPrefix') or '')
    return (prefix[:4] if len(prefix) > 6 else '') + '••••'


async def _magpie(client, config=None, db=None):
    config = config or get_gateway_plugin_config(db)
    root = '/magpie-panel/api/'
    keys, models, groups, usage, state = await asyncio.gather(*(panel(client, root + suffix, config=config) for suffix in
        ('caller-keys', 'caller-keys/models', 'groups', 'usage?period=today', 'state')), return_exceptions=True)
    if isinstance(keys, Exception):
        raise keys
    callers = []
    for item in _rows(keys, 'keys', 'callerKeys', 'caller_keys'):
        kid = _id(item.get('id'))
        if kid:
            masked = _masked_key(item)
            callers.append(dict(id=kid, name=_label(item, '调用 Key'), off=bool(item.get('off')),
                                lan=bool(item.get('lan')), quotas=bool(item.get('quotas')),
                                masked=masked, prefix=masked))
    raw = usage if isinstance(usage, dict) else {}
    totals = raw.get('summary') or raw.get('totals') or raw.get('total') or raw
    stats = _numbers(totals, dict(requests='requests calls totalRequests total_requests', errors='errors errorCount error_count',
        input_tokens='input inputTokens input_tokens', output_tokens='output outputTokens output_tokens',
        cache_read='cache_read cacheRead cacheReadTokens', cache_write='cache_write cacheWrite cacheWriteTokens',
        cache_tokens='cacheTokens cachedTokens cache_tokens', reasoning_tokens='reasoning reasoningTokens reasoning_tokens',
        cost='cost costUsd cost_usd'))
    if stats['cache_tokens'] is None and (stats['cache_read'] is not None or stats['cache_write'] is not None):
        stats['cache_tokens'] = (stats['cache_read'] or 0) + (stats['cache_write'] or 0)
    model_list = models.get('models', []) if isinstance(models, dict) else models
    # /api/state 是可选增强接口：失败或格式异常时静默降级，不影响主数据与 partial 状态。
    gateway_url, lan, tunnels = None, None, None
    if isinstance(state, dict):
        gateway_url = _magpie_gateway_url(state.get('gateway'))
        settings = state.get('settings')
        if isinstance(settings, dict):
            # 只读取共享开关两个布尔字段，绝不接触 lanKey 等密钥配置。
            lan = settings.get('lan') if isinstance(settings.get('lan'), bool) else None
            tunnels = settings.get('tunnels') if isinstance(settings.get('tunnels'), bool) else None
    configured_url = config.get('magpie_url') or MAGPIE
    if _magpie_url_explicit(config, db):
        local_url = configured_url
    else:
        local_url = gateway_url or configured_url
    return dict(caller_keys=callers, enabled=sum(not k['off'] for k in callers), disabled=sum(k['off'] for k in callers),
                model_count=len(model_list) if isinstance(model_list, list) else None,
                group_count=len(_rows(groups, 'groups')) if not isinstance(groups, Exception) else None, today=stats,
                gateway_url=gateway_url, local_url=local_url, lan=lan, tunnels=tunnels,
                partial=any(isinstance(x, Exception) for x in (usage, groups, models)))


async def _sub2api(client, config=None):
    root = '/internal/sub2api/admin/'
    admin_user = (config or {}).get('sub2api_admin_user', SUB2API_ADMIN_USER)
    admin_user = str(SUB2API_ADMIN_USER if admin_user is None else admin_user).strip()
    # 通配模式取首屏 20 个用户；指定用户名时保持原有精确搜索行为。
    wildcard = admin_user in ('', '*')
    query = 'users?page=1&page_size=' + ('20' if wildcard else '50') + ('' if wildcard else '&search=' + admin_user)
    dashboard, groups, users = await asyncio.gather(*(panel(client, root + suffix, config=config) for suffix in
        ('dashboard/stats', 'groups?page=1&page_size=50', query)), return_exceptions=True)
    if all(isinstance(x, Exception) for x in (dashboard, groups, users)):
        raise dashboard
    partial = any(isinstance(x, Exception) for x in (dashboard, groups, users))
    stats = dashboard if isinstance(dashboard, dict) else {}
    health = _numbers(stats, dict(normal='normal_accounts normal_account_count', ratelimit='rate_limited_accounts ratelimit_accounts',
                                  overload='overload_accounts overloaded_accounts', error='error_accounts', rpm='rpm current_rpm'))
    today = _numbers(stats, dict(cost='today_actual_cost today_cost today_cost_usd', requests='today_requests', tokens='today_tokens today_total_tokens'))
    group_rows = _rows(groups, 'groups')
    if isinstance(groups, dict):
        for page in range(2, int(_num(groups, 'pages') or 1) + 1):
            group_rows.extend(_rows(await panel(client, f'{root}groups?page={page}&page_size=50', config=config), 'groups'))
    lines = [dict(id=_id(g.get('id')), name=_label(g, '分组'), platform=str(g.get('platform') or '')[:24],
                  status=str(g.get('status') or '')[:24], rate_multiplier=_num(g, 'rate_multiplier'),
                  subscription_type=str(g.get('subscription_type') or '')[:32])
             for g in group_rows if _id(g.get('id'))]

    async def user_info(u):
        uid = _id(u.get('id'))
        balance = _num(u, 'balance')
        row = dict(id=uid, name=str(u.get('username') or u.get('name') or f'用户 {uid}')[:64], balance=balance,
                   key_count=None, subscriptions=[])
        keys, subs = await asyncio.gather(*(panel(client, f'{root}users/{uid}/{suffix}', config=config) for suffix in
                                           ('api-keys', 'subscriptions')), return_exceptions=True)
        if not isinstance(keys, Exception):
            row['key_count'] = len(_rows(keys, 'keys', 'api_keys'))
        for sub in _rows(subs, 'subscriptions'):
            if sub.get('status', 'active') != 'active':
                continue
            group = sub.get('group') or {}
            windows = []
            for period in ('daily', 'weekly', 'monthly'):
                limit = _num(group, period + '_limit_usd') or _num(sub, period + '_limit_usd')
                used = _num(sub, period + '_usage_usd')
                if limit and limit > 0 and used is not None:
                    windows.append(dict(period=period, used=used, limit=limit))
            row['subscriptions'].append(dict(name=_label(group, '订阅'), windows=windows))
        return row, isinstance(keys, Exception) or isinstance(subs, Exception)

    user_rows = [u for u in _rows(users, 'users') if _id(u.get('id'))]
    if wildcard:
        details = []
        for u in user_rows[:20]:
            uid = _id(u.get('id'))
            details.append((dict(id=uid, name=str(u.get('username') or u.get('name') or f'用户 {uid}')[:64],
                                 balance=_num(u, 'balance'), key_count=None, subscriptions=[]), False))
    else:
        admin = next((u for u in user_rows if str(u.get('username') or u.get('name') or ''
                                                  ).strip().lower() == admin_user.lower()), None)
        details = [await user_info(admin)] if admin else []
    return dict(groups=lines, users=[row for row, _ in details], health=health, today=today,
                partial=partial or any(failed for _, failed in details))


async def _collect(client, fetch):
    try:
        async with asyncio.timeout(4):
            data = await fetch(client)
        if data.get('partial'):
            return dict(data, ok=False, error='部分面板数据暂时不可用')
        return dict(data, ok=True, error='')
    except PanelError as exc:
        return dict(ok=False, error=str(exc))
    except (httpx.TimeoutException, TimeoutError):
        return dict(ok=False, error='网关查询超时')
    except (ValueError, OSError, httpx.HTTPError, TypeError, KeyError, AttributeError):
        return dict(ok=False, error='无法读取网关状态')


async def discover_generic_gateways(db) -> list[dict]:
    """直连探测已启用的通用本机网关，错误只保留状态码，不回传上游响应体。"""
    items = [item for item in list_local_gateways(db) if item['enabled']]
    if not items:
        return []
    counts = {}
    for provider in cp.list_custom_providers(db):
        if provider.get('source') != 'local_gateway':
            continue
        gateway_id = (provider.get('gateway_meta') or {}).get('gateway_id')
        if gateway_id:
            counts[gateway_id] = counts.get(gateway_id, 0) + 1

    async def probe(item):
        try:
            models = await _local_gateway_models(item['url'], timeout=LOCAL_GATEWAY_TIMEOUT)
        except PanelError as exc:
            models, error = [], str(exc)
        except (ValueError, OSError, httpx.HTTPError, TypeError):
            models, error = [], '无法读取本机网关'
        else:
            error = ''
        return dict(id=item['id'], name=item['name'], url=item['url'], protocol=item['protocol'],
                    ok=not error, models=models, model_count=len(models), error=error,
                    imported_count=counts.get(item['id'], 0))

    return list(await asyncio.gather(*(probe(item) for item in items)))


async def discover_gateways(db, force=False):
    config = get_gateway_plugin_config(db)
    cached = getattr(db, '_gateway_discovery', None)
    if force or cached is None or time.monotonic() - cached[0] >= 20:
        async with httpx.AsyncClient(timeout=4, trust_env=False, follow_redirects=False) as client:
            magpie, sub2api = await asyncio.gather(
                _collect(client, lambda c: _magpie(c, config, db)),
                _collect(client, lambda c: _sub2api(c, config)))
        generic = await discover_generic_gateways(db)
        db._gateway_discovery = (time.monotonic(), magpie, sub2api, generic)
    else:
        _, magpie, sub2api, *extra = cached
        if extra:
            generic = extra[0]
        else:
            generic = await discover_generic_gateways(db)
            db._gateway_discovery = (cached[0], magpie, sub2api, generic)
    local_url = magpie.get('local_url') if isinstance(magpie, dict) else None
    if isinstance(local_url, str) and _magpie_gateway_url(local_url):
        # 动态发现的回环端口同步进可信本机网关白名单，避免后续导入/同步被 SSRF 校验拦截。
        _sync_local_gateway_trust(db, [local_url])
    # 每次返回时实时计算显式配置状态，确保缓存命中时也能反映最新插件配置。
    explicit = _gateway_plugin_explicit_fields(db)
    magpie_configured = bool(explicit & {'panel_url', 'panel_host', 'magpie_url', 'magpie_public_url'})
    sub2api_configured = bool(explicit & {'panel_url', 'panel_host', 'sub2api_local_url',
                                          'sub2api_public_url', 'sub2api_admin_user'})
    providers = [row for row in cp.list_custom_providers(db) if row.get('source') in ('magpie', 'sub2api')]
    return dict(magpie=dict(magpie, imported_count=sum(p['source'] == 'magpie' for p in providers),
                            configured=magpie_configured),
                sub2api=dict(sub2api, imported_count=sum(p['source'] == 'sub2api' for p in providers),
                             configured=sub2api_configured),
                generic=generic, imported=providers, gateway_bindings=bindings(db), gateway_model_efforts=public_model_efforts(db),
                plugin_config=config)


async def usage_gateways_snapshot(db, force=False):
    result = await discover_gateways(db, force)
    magpie, sub2api = dict(result['magpie']), dict(result['sub2api'])
    key_fields = ('id', 'name', 'off', 'lan', 'quotas', 'masked')
    if 'caller_keys' in magpie:
        magpie['caller_keys'] = [{k: row[k] for k in key_fields} for row in magpie['caller_keys']]
    return dict(magpie=magpie, sub2api=sub2api, generic=result.get('generic', []))


def _lookup(rows, row_id, message):
    for row in rows:
        if row['id'] == str(row_id):
            return row
    raise ValueError(message)


async def _models(base, key, router, exit_id):
    try:
        async with asyncio.timeout(4):
            return await cp.fetch_remote_models(base, key, router, exit_id)
    except TimeoutError:
        raise PanelError('拉取模型列表超时') from None
    except (ValueError, RuntimeError, httpx.HTTPError) as exc:
        # 不回传上游响应、异常文本或请求头。
        status = re.fullmatch(r'拉取模型列表失败：HTTP (\d{3})', str(exc))
        reason = 'HTTP ' + status[1] if status else '请检查渠道连通性、Key 权限和可用模型'
        raise PanelError('拉取模型列表失败：' + reason) from None


def _model_ids(payload):
    if isinstance(payload, dict):
        items = payload.get('data')
        if not isinstance(items, list):
            items = payload.get('models')
    else:
        items = payload
    result = []
    for item in items if isinstance(items, list) else ():
        value = item.get('id') if isinstance(item, dict) else item
        if not isinstance(value, str):
            continue
        value = value.strip()
        if value and value not in result:
            result.append(value)
        if len(result) >= 300:
            break
    return result


async def _local_gateway_models(base, key='', timeout=4.0):
    """直连本机网关拉取模型，不经过出口代理，也不回传上游响应体。"""
    headers = {'Accept': 'application/json', 'User-Agent': 'CrewDeck-Hub/2.1'}
    if key:
        headers.update({'Authorization': f'Bearer {key}', 'x-api-key': key})
    clean = base.rstrip('/')
    targets = [clean + '/models']
    root = clean.removesuffix('/v1')
    if root != clean:
        targets.append(root + '/models')
    last_status = 0
    async with httpx.AsyncClient(timeout=timeout, trust_env=False, follow_redirects=False) as client:
        for target in targets:
            try:
                async with asyncio.timeout(timeout):
                    response = await client.get(target, headers=headers)
            except (httpx.TimeoutException, TimeoutError):
                raise PanelError('本机网关响应超时') from None
            except (httpx.HTTPError, OSError, ValueError):
                raise PanelError('无法连接本机网关') from None
            last_status = response.status_code
            if response.status_code == 200:
                try:
                    return _model_ids(response.json())
                except (ValueError, UnicodeError):
                    raise PanelError('本机网关模型列表格式不合法') from None
            if response.status_code not in (404, 405):
                break
    raise PanelError('拉取模型列表失败：' + (f'HTTP {last_status}' if last_status else '本机网关未提供模型接口'))


@contextlib.contextmanager
def _allow_local_gateway_url(db, url):
    """写入渠道期间放行本模块已严格校验的本机网关地址。

    custom_providers 提供登记入口时合并已导入网关后持久登记；
    未提供时只临时包装校验函数，其他地址仍走原有公网安全校验。
    """
    clean = url.rstrip('/')
    register = getattr(cp, 'set_trusted_local_gateway_urls', None)
    if callable(register):
        _sync_local_gateway_trust(db, [clean])
        yield
        return
    original = cp.validate_public_base_url

    def validate(raw_url):
        return clean if str(raw_url or '').strip().rstrip('/') == clean else original(raw_url)

    cp.validate_public_base_url = validate
    try:
        yield
    finally:
        cp.validate_public_base_url = original


async def import_gateway_provider(db, exit_router, body):
    source = body.get('source')
    if source not in ('magpie', 'sub2api', 'local_gateway'):
        raise ValueError('请选择有效网关')
    config = get_gateway_plugin_config(db)
    allow_local = source == 'local_gateway'
    if source == 'local_gateway':
        gateway_id = str(body.get('gateway_id') or '').strip()
        item = next((row for row in list_local_gateways(db) if row['id'] == gateway_id), None)
        if item is None:
            raise ValueError('本机网关不存在')
        if not item['enabled']:
            raise ValueError('本机网关已停用')
        # 本机无鉴权网关闭时使用占位 Key，满足渠道记录与原生 CLI 的环境变量要求。
        key = str(body.get('api_key') or '').strip() or 'local-no-auth'
        base, default_protocol = item['url'], item['protocol']
        meta = dict(gateway_id=item['id'], gateway_name=item['name'])
    else:
        state = (await discover_gateways(db))[source]
        if source == 'magpie':
            # 默认保持本机直连，显式指定公网时使用 Magpie 公网接口地址。
            mode = body.get('endpoint_mode', 'local')
            if mode not in ('local', 'public'):
                raise ValueError('未知的 Magpie 接入方式')
            item = _lookup(state.get('caller_keys', ()), body.get('key_id'), state['error'] or '调用 Key 不存在')
            async with httpx.AsyncClient(timeout=4, trust_env=False, follow_redirects=False) as client:
                result = await panel(client, '/magpie-panel/api/caller-keys/copy-key', {'key': item['id']}, config)
            key = result
            if isinstance(result, dict):
                key = next((result[k] for k in ('api_key', 'apiKey', 'value', 'secret', 'plainKey', 'token', 'key')
                            if isinstance(result.get(k), str) and result[k].strip()), '')
            base = (state.get('local_url') or config['magpie_url']) if mode == 'local' else config['magpie_public_url']
            if mode == 'local':
                allow_local = True
            default_protocol = 'openai'
            meta = dict(key_id=item['id'], key_name=item['name'], off=item['off'], endpoint_mode=mode)
        else:
            item = _lookup(state.get('groups', ()), body.get('group_id'), state['error'] or '分组不存在')
            mode = body.get('endpoint_mode', 'local')
            if mode not in ('local', 'public'):
                raise ValueError('未知的 Sub2API 接入方式')
            base = config['sub2api_local_url'] if mode == 'local' else config['sub2api_public_url']
            default_protocol = 'anthropic' if item['platform'].lower() == 'anthropic' else 'openai'
            meta = dict(group_id=item['id'], group_name=item['name'], platform=item['platform'], endpoint_mode=mode)
            key = body.get('api_key', '')
            if body.get('reuse_provider_id'):
                existing = cp.get_custom_provider(db, body['reuse_provider_id'])
                if not existing or not existing['api_key']:
                    raise ValueError('复用渠道不存在或未配置密钥')
                key = existing['api_key']
    if not isinstance(key, str) or not key.strip() or not key.strip().isascii() or not key.strip().isprintable():
        raise ValueError('未取得有效的网关密钥')
    key = key.strip()
    protocol = body.get('protocol') or default_protocol
    if protocol not in GENERIC_PROTOCOLS:
        raise ValueError('不支持的网关协议')
    exit_id = body.get('default_exit') or 'oracle_sg'
    if not isinstance(exit_id, str):
        raise ValueError('无效的出口')
    name = str(body.get('name') or item['name'])
    if any(key in str(value) for value in (name, *meta.values())):
        raise ValueError('渠道公开字段包含凭据')
    warning = ''
    try:
        if source == 'local_gateway':
            models = await _local_gateway_models(base, key)
        else:
            # Magpie 本机动态端口在拉取模型前先登记可信白名单，避免被回环校验拦截。
            context = _allow_local_gateway_url(db, base) if allow_local else contextlib.nullcontext()
            with context:
                models = await _models(base, key, exit_router, exit_id)
    except PanelError as exc:
        if source != 'magpie':
            raise
        hint = ''
        if 'HTTP 403' in str(exc):
            if mode == 'public' and (state.get('lan') is False or state.get('tunnels') is False):
                hint = '请在 Magpie「网络与共享」开启共享与隧道。'
            elif mode == 'local':
                target_port = _gateway_port(base)
                gateway_port = _gateway_port(state.get('gateway_url'))
                if target_port == 3430 or (gateway_port is not None and target_port != gateway_port):
                    hint = 'Magpie Web 管理端口未开启共享，建议改用模型网关端口（如 3425）或在 Magpie 开启共享。'
        warning = ('调用 Key 已停用。' if meta['off'] else '') + str(exc) + ((' ' + hint) if hint else '')
        models = []

    def same_source(provider):
        if (provider.get('source') != source or provider['base_url'] != base
                or provider['protocol'] != protocol):
            return False
        gateway = provider.get('gateway_meta') or {}
        if source == 'magpie':
            return gateway.get('key_id') == item['id']
        if source == 'sub2api':
            return gateway.get('group_id') == item['id'] and provider['api_key'] == key
        return gateway.get('gateway_id') == item['id']

    # 重试同一凭据和协议的导入时更新原渠道。不同订阅可共享分组。
    previous = next((p for p in cp.list_custom_providers(db, include_secret=True) if same_source(p)), {})
    models = models or previous.get('models', [])
    default = previous.get('default_model', '')
    context = _allow_local_gateway_url(db, base) if allow_local else contextlib.nullcontext()
    with context:
        saved = cp.upsert_custom_provider(db, name, base, key, protocol, exit_id, models,
                                          default if default in models else '', previous.get('id', ''),
                                          source=source, gateway_meta=meta)
    sync_accounts(db, saved)
    return dict(ok=True, provider=saved, warning=warning)


async def sync_gateway_provider(db, exit_router, provider_id):
    provider = cp.get_custom_provider(db, provider_id)
    if not provider or provider.get('source') not in ('magpie', 'sub2api', 'local_gateway'):
        raise ValueError('找不到已导入的网关渠道')
    local = provider['source'] == 'local_gateway'
    allow_local = local
    if not local and provider['source'] == 'magpie' and _magpie_gateway_url(provider['base_url']):
        # 已导入的 Magpie 本机渠道（含动态漂移端口）在同步时重新登记可信白名单。
        allow_local = True
    if local:
        # 再次严格校验地址，避免数据库被篡改后把任意地址当成可信本机网关。
        base = normalize_local_gateway_item(dict(url=provider['base_url'], protocol=provider['protocol']))['url']
        models = await _local_gateway_models(base, provider['api_key'])
    else:
        base = provider['base_url']
        context = _allow_local_gateway_url(db, base) if allow_local else contextlib.nullcontext()
        with context:
            models = await _models(base, provider['api_key'], exit_router, provider['default_exit'])
    if cp.get_custom_provider(db, provider_id) != provider:
        raise ValueError('同步期间渠道已变更，请重试')
    default = provider['default_model']
    context = _allow_local_gateway_url(db, base) if allow_local else contextlib.nullcontext()
    with context:
        saved = cp.upsert_custom_provider(db, provider['name'], provider['base_url'], provider['api_key'],
                                          provider['protocol'], provider['default_exit'], models,
                                          default if default in models else '', provider_id)
    sync_accounts(db, saved)
    return dict(ok=True, provider=saved, gateway_bindings=bindings(db), gateway_model_efforts=public_model_efforts(db))


def register_gateway_routes(app, db, runner, quota_inspector, exit_router, usage_gateways):
    async def mutation_response(result, switched_engine=None):
        await close_cli_pools()
        usage_gateways.invalidate()
        runner.invalidate_auth_cache()
        quota_inspector.invalidate_cache()
        if switched_engine:
            engines = [switched_engine] if isinstance(switched_engine, str) else list(dict.fromkeys(switched_engine))
            for engine in engines:
                runner.broadcast_global(dict(type='engine_account_changed', engine=engine,
                                             group=ea.accounts(db, engine)))
        engines = await runner.inspect_engines_status(force=True)
        return dict(result, custom_providers=cp.list_custom_providers(db, include_secret=False),
                    engine_accounts=ea.all_accounts(db), gateway_bindings=bindings(db),
                    gateway_model_efforts=public_model_efforts(db), default_account_meta=default_account_meta(db), engines=engines)

    async def payload(request):
        try:
            body = await request.json()
        except ValueError:
            body = None
        if not isinstance(body, dict):
            raise HTTPException(400, '请求体必须为 JSON 对象')
        return body

    def attach_ui_prefs(result, prefs):
        """偏好发生变化时广播给已打开页面，并随接口响应返回。"""
        if prefs is not None:
            runner.broadcast_global(dict(type='ui_prefs_updated', ui_prefs=prefs))
            result['ui_prefs'] = prefs
        return result

    @app.get('/api/gateways/discover')
    async def discover(force: bool = False):
        return dict(await discover_gateways(db, force), default_account_meta=default_account_meta(db))

    @app.post('/api/gateways/import')
    async def import_provider(request: Request):
        try:
            result = await import_gateway_provider(db, exit_router, await payload(request))
        except PanelError as exc:
            raise HTTPException(502, str(exc)) from None
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from None
        return await mutation_response(result)

    @app.post('/api/gateways/sync/{provider_id}')
    async def sync(provider_id: str):
        try:
            result = await sync_gateway_provider(db, exit_router, provider_id)
        except PanelError as exc:
            raise HTTPException(502, str(exc)) from None
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from None
        return await mutation_response(result)

    @app.post('/api/gateways/bind-cli')
    async def bind(request: Request):
        try:
            body = await payload(request)
            engine = body.get('engine')
            before_active = ea.accounts(db, engine)['active'] if isinstance(engine, str) and engine in CONFIG else ''
            account, prefs = bind_cli(db, body, with_prefs=True)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from None
        engine = body['engine']
        switched = before_active != ea.accounts(db, engine)['active']
        result = await mutation_response(dict(ok=True, account_id=account), engine if switched else None)
        return attach_ui_prefs(result, prefs)

    @app.post('/api/gateways/rebind-cli')
    async def rebind(request: Request):
        try:
            body = await payload(request)
            from_engine = str(body.get('from_engine') or '').strip()
            to_engine = str(body.get('to_engine') or body.get('engine') or '').strip()
            before_active = ea.accounts(db, from_engine)['active'] if from_engine == to_engine and from_engine in CONFIG else None
            account, prefs = rebind_cli(db, body, with_prefs=True)
            affected_engines = list(dict.fromkeys(e for e in (from_engine, to_engine) if e in CONFIG))
            if from_engine == to_engine and ea.accounts(db, from_engine)['active'] == before_active:
                affected_engines = []
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from None
        result = await mutation_response(
            dict(ok=True, account_id=account, from_engine=from_engine, to_engine=to_engine),
            affected_engines,
        )
        return attach_ui_prefs(result, prefs)

    @app.delete('/api/gateways/bind-cli/{engine}/{account_id}')
    async def unbind(engine: str, account_id: str):
        try:
            before_active = ea.accounts(db, engine)['active']
            prefs = unbind_cli(db, engine, account_id, with_prefs=True)
            switched = before_active != ea.accounts(db, engine)['active']
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from None
        result = await mutation_response(dict(ok=True), engine if switched else None)
        return attach_ui_prefs(result, prefs)
