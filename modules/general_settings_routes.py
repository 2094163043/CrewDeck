"""通用配置清洗、启动热加载与 FastAPI 路由注册。

覆盖出口、模型元数据、本机网关、工作区规则锁以及工作台定制配置。
本模块只做校验、持久化与运行时同步，不直接承载引擎业务逻辑。
"""

from __future__ import annotations

import asyncio
import copy
import logging
import os
import re
from typing import Any, Callable
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from . import config
from . import custom_providers as cp
from . import gateway_bridge as gb
from . import pi_model_catalog
from . import provider_remote_quota
from . import pty_manager
from . import slash_commands
from . import subagent_harness
from . import telemetry_core
from . import thread_titles
from . import usage_core
from . import workbench_ops

LOG = logging.getLogger(__name__)

# 自定义终端登录项没有内置默认值，完全由用户在配置中自行添加。
DEFAULT_CUSTOM_PTY_LOGINS = ()
# 工作台定制的完整默认结构；admin_panel_url 为 None 表示未覆写。
DEFAULT_WORKBENCH_CUSTOMIZATION: dict[str, Any] = {
    'admin_panel_url': None,
    'custom_pty_logins': [],
    'extra_skill_dirs': {},
    'extra_auth_domains': [],
    'translate_mode': '',
    'translate_provider': '',
    'translate_model': '',
    'translate_exit': '',
    'subagent_aliases': {},
    'local_title_models': {},
}
_WORKBENCH_FIELDS = tuple(DEFAULT_WORKBENCH_CUSTOMIZATION)
_MODEL_METADATA_FIELDS = (
    'context_window',
    'max_tokens',
    'reasoning',
    'input',
    'thinking_level_map',
    'in_per_1m',
    'cache_per_1m',
    'out_per_1m',
)
_PTY_LOGIN_ID_RE = re.compile(r'^[a-zA-Z0-9_-]{1,32}$')
_ALIAS_KEY_RE = re.compile(r'^[a-zA-Z0-9._-]{1,64}$')
_CONTROL_RE = re.compile(r'[\x00-\x1f\x7f]')
_MAX_CUSTOM_PTY_LOGINS = 16


# ---------------------------------------------------------------------------
# 基础文本清洗
# ---------------------------------------------------------------------------


def _strict_text(value, limit: int, label: str, *, required: bool = False) -> str:
    """严格清洗文本：去首尾空白、拒绝控制字符与超长内容。"""
    if value is None:
        text = ''
    elif isinstance(value, str):
        text = value.strip()
    else:
        raise ValueError(f'{label}必须是字符串')
    if _CONTROL_RE.search(text):
        raise ValueError(f'{label}不能包含换行或控制字符')
    if len(text) > limit:
        raise ValueError(f'{label}长度不能超过 {limit}')
    if required and not text:
        raise ValueError(f'{label}不能为空')
    return text


def _clip_text(value, limit: int, label: str, *, required: bool = False) -> str:
    """清洗文本并按上限截断，适合名称、命令等展示字段。"""
    if value is None:
        text = ''
    elif isinstance(value, str):
        text = value.strip()
    else:
        raise ValueError(f'{label}必须是字符串')
    if _CONTROL_RE.search(text):
        raise ValueError(f'{label}不能包含换行或控制字符')
    if required and not text:
        raise ValueError(f'{label}不能为空')
    return text[:limit]


def _normalize_admin_panel_url(value) -> str | None:
    """校验管理工作台地址：None 表示未覆写，空串表示隐藏入口。"""
    if value is None:
        return None
    text = _strict_text(value, 512, '管理工作台地址')
    if not text:
        return ''
    parsed = urlsplit(text)
    if parsed.scheme not in ('http', 'https') or not parsed.hostname:
        raise ValueError('管理工作台地址仅支持 http(s) URL 或留空')
    return text


def _normalize_http_base_url(value) -> str:
    """校验渠道基础地址：仅允许不含凭据的 http(s) URL。"""
    text = _strict_text(value, 2048, '渠道地址', required=True)
    parsed = urlsplit(text)
    if (parsed.scheme not in ('http', 'https') or not parsed.hostname
            or parsed.username is not None or parsed.password is not None):
        raise ValueError('渠道地址仅支持不含凭据的 http(s) URL')
    return text


def _normalize_custom_pty_logins(value) -> list[dict[str, str]]:
    """校验自定义终端登录项，最多 16 条，ID 不可重复。"""
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError('自定义终端登录项必须是数组')
    if len(value) > _MAX_CUSTOM_PTY_LOGINS:
        raise ValueError(f'自定义终端登录项最多 {_MAX_CUSTOM_PTY_LOGINS} 个')
    result: list[dict[str, str]] = []
    seen: set[str] = set()
    for index, item in enumerate(value, 1):
        if not isinstance(item, dict):
            raise ValueError(f'第 {index} 个终端登录项必须是对象')
        login_id = _strict_text(item.get('id'), 32, '终端登录项 id', required=True)
        if not _PTY_LOGIN_ID_RE.fullmatch(login_id):
            raise ValueError('终端登录项 id 仅允许字母、数字、下划线、短横线，长度 1~32')
        if login_id in seen:
            raise ValueError(f'终端登录项 id 重复：{login_id}')
        label = _clip_text(item.get('label'), 32, '终端登录项名称', required=True)
        cmd = _clip_text(item.get('cmd'), 200, '终端登录命令', required=True)
        exit_id = _strict_text(item.get('exit_id'), 32, '终端登录项出口')
        if exit_id and not _PTY_LOGIN_ID_RE.fullmatch(exit_id):
            raise ValueError('终端登录项出口 ID 不合法')
        seen.add(login_id)
        result.append(dict(id=login_id, label=label, cmd=cmd, exit_id=exit_id))
    return result


def _normalize_extra_auth_domains(value) -> list[str]:
    """逐项清洗扩展授权域名，非法域名直接拒绝。"""
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError('扩展授权域名必须是数组')
    result: list[str] = []
    seen: set[str] = set()
    for item in value:
        if not isinstance(item, str):
            raise ValueError('扩展授权域名必须是字符串')
        text = item.strip()
        if not text:
            continue
        domain = pty_manager.normalize_auth_domain(text)
        if not domain:
            raise ValueError(f'非法的授权域名：{text}')
        if domain not in seen:
            seen.add(domain)
            result.append(domain)
    return result


def _normalize_translate_mode(value) -> str:
    """翻译模式仅允许留空、google 或 provider。"""
    mode = str(value or '').strip().lower()
    if mode not in ('', 'google', 'provider'):
        raise ValueError("翻译模式仅支持 ''、'google' 或 'provider'")
    return mode


def _normalize_subagent_aliases(value) -> dict[str, str]:
    """校验自定义子代理别名，复用 subagent_harness 的引擎与模型规则。"""
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError('自定义子代理别名必须是对象')
    result: dict[str, str] = {}
    for name, raw in value.items():
        alias = str(name or '').strip().lower()
        if not _ALIAS_KEY_RE.fullmatch(alias):
            raise ValueError(f'非法子代理别名：{name!r}（仅允许字母、数字与 ._-，长度 1~64）')
        text = _strict_text(raw, 128, f'子代理别名 {alias} 的映射值', required=True)
        if text.count(':') > 1:
            raise ValueError(f'子代理别名 {alias} 的映射值冒号格式不合法')
        entry = subagent_harness._normalize_alias_entry(alias, text)
        if entry is None:
            raise ValueError(f'子代理别名 {alias} 的映射值必须形如 engine 或 engine:model')
        result[entry[0]] = subagent_harness._format_alias(entry[1])
    return result


def _normalize_local_title_model(model_id: str, item) -> dict[str, Any]:
    """校验单个本机标题模型：地址必须是回环 http 服务，字数上限夹紧 200~4000。"""
    if not thread_titles._LOCAL_MODEL_ID.fullmatch(model_id):
        raise ValueError(f'本机标题模型 ID 不合法：{model_id or "(空)"}')
    if not isinstance(item, dict):
        raise ValueError(f'本机标题模型 {model_id} 的配置必须是对象')
    entry: dict[str, Any] = {}
    for key in ('base_url', 'url'):
        if key not in item or item[key] in (None, ''):
            continue
        url = thread_titles._local_base_url(item[key])
        if not url:
            raise ValueError(f'本机标题模型 {model_id} 仅支持 http://127.0.0.1:<端口> 或 http://localhost:<端口>')
        entry[key] = url
    if 'name' in item:
        entry['name'] = _clip_text(item.get('name'), 40, f'本机标题模型 {model_id} 的名称') or model_id
    if 'max_chars' in item:
        entry['max_chars'] = thread_titles._clamp_local_max_chars(
            item.get('max_chars'), thread_titles._LOCAL_DEFAULT_MAX_CHARS)
    if 'disable_thinking' in item:
        entry['disable_thinking'] = bool(item.get('disable_thinking'))
    return entry


def _normalize_local_title_models(value) -> dict[str, Any] | list[dict[str, Any]]:
    """校验本机标题模型，兼容 {模型: 配置} 与 [{id, ...}] 两种结构。"""
    if value is None:
        return {}
    if isinstance(value, dict):
        result: dict[str, Any] = {}
        for key, item in value.items():
            model_id = str(key or '').strip()
            if model_id in result:
                raise ValueError(f'本机标题模型 ID 重复：{model_id}')
            result[model_id] = _normalize_local_title_model(model_id, item)
        return result
    if isinstance(value, list):
        rows: list[dict[str, Any]] = []
        seen: set[str] = set()
        for index, item in enumerate(value, 1):
            if not isinstance(item, dict):
                raise ValueError(f'第 {index} 个本机标题模型必须是对象')
            model_id = str(item.get('id') or item.get('model') or '').strip()
            if model_id in seen:
                raise ValueError(f'本机标题模型 ID 重复：{model_id}')
            seen.add(model_id)
            rows.append(dict(id=model_id, **_normalize_local_title_model(model_id, item)))
        return rows
    raise ValueError('本机标题模型必须是对象或数组')


def _normalize_workbench_field(key: str, value):
    """按字段名分派工作台定制配置的清洗规则。"""
    if key == 'admin_panel_url':
        return _normalize_admin_panel_url(value)
    if key == 'custom_pty_logins':
        return _normalize_custom_pty_logins(value)
    if key == 'extra_skill_dirs':
        # 复用 slash_commands 的严格校验，拒绝绝对路径、.. 与非法技能名。
        return slash_commands._validated_extra_skill_dirs({} if value is None else value)
    if key == 'extra_auth_domains':
        return _normalize_extra_auth_domains(value)
    if key == 'translate_mode':
        return _normalize_translate_mode(value)
    if key == 'translate_provider':
        return _clip_text(value, 64, '翻译渠道')
    if key == 'translate_model':
        return _clip_text(value, 128, '翻译模型')
    if key == 'translate_exit':
        return _clip_text(value, 32, '翻译出口')
    if key == 'subagent_aliases':
        return _normalize_subagent_aliases(value)
    if key == 'local_title_models':
        return _normalize_local_title_models(value)
    raise ValueError(f'不支持的工作台定制字段：{key}')


def normalize_workbench_customization(raw, existing=None) -> dict:
    """校验并清洗工作台定制配置；支持以已有配置为底做局部 patch 合并。

    返回结果始终包含全部默认键。admin_panel_url 为 None 表示未覆写，
    空串表示明确隐藏入口；写入数据库前由路由去掉 None 键以保留回退语义。
    """
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise ValueError('工作台定制配置必须是 JSON 对象')
    if existing is not None and not isinstance(existing, dict):
        raise ValueError('已有工作台定制配置必须是 JSON 对象')
    merged = copy.deepcopy(DEFAULT_WORKBENCH_CUSTOMIZATION)
    # 旧数据中单个字段损坏时跳过该字段，不阻塞用户提交新的合法配置。
    if isinstance(existing, dict):
        for key in _WORKBENCH_FIELDS:
            if key not in existing:
                continue
            try:
                merged[key] = _normalize_workbench_field(key, existing[key])
            except ValueError:
                continue
    for key, value in raw.items():
        if key not in _WORKBENCH_FIELDS:
            raise ValueError(f'不支持的工作台定制字段：{key}')
        merged[key] = _normalize_workbench_field(key, value)
    return merged


def _stored_customization_payload(normalized: dict) -> dict:
    """写入数据库前移除 admin_panel_url=None，避免被误判为隐藏入口。"""
    payload = dict(normalized)
    if payload.get('admin_panel_url') is None:
        payload.pop('admin_panel_url', None)
    return payload


def public_workbench_customization(db) -> dict:
    """返回工作台定制的公开展示对象，始终包含全部键并使用当前生效值。"""
    stored = None
    if db is not None:
        try:
            stored = db.get_setting('workbench_customization')
        except Exception:  # 数据库异常时不阻断设置页展示
            stored = None
    try:
        result = normalize_workbench_customization({}, stored if isinstance(stored, dict) else None)
    except ValueError:
        LOG.warning('数据库中的工作台定制配置不合法，已回退默认值')
        result = normalize_workbench_customization({})
    try:
        result['admin_panel_url'] = config.get_admin_panel_url(db)
    except ValueError:
        result['admin_panel_url'] = ''
    result['extra_skill_dirs'] = dict(slash_commands.get_extra_skill_dirs())
    result['extra_auth_domains'] = list(pty_manager.get_extra_auth_domains())
    result['local_title_models'] = thread_titles.list_local_title_models(db)
    return result


# ---------------------------------------------------------------------------
# 启动与保存后的运行时热加载
# ---------------------------------------------------------------------------


def _apply_custom_exits(db, exit_router) -> None:
    """数据库或环境变量存在出口扩展时，热重载出口表。"""
    stored = db.get_setting('custom_exits')
    env_extended = bool(
        (os.environ.get('HUB_EXITS_JSON') or '').strip()
        or (os.environ.get('HUB_UPSTREAM_PROXY') or '').strip()
    )
    if not ((isinstance(stored, dict) and stored) or env_extended):
        return
    try:
        exit_router.reload_exits(config.merge_exits(stored if isinstance(stored, dict) else None))
    except ValueError as exc:
        # 启动阶段不因单条历史脏配置阻断整个服务，保留明确日志便于排查。
        LOG.warning('数据库出口配置热加载失败：%s', exc)


def _apply_model_metadata(db) -> None:
    """把模型元数据覆盖同步到计费与能力目录运行时。"""
    raw = db.get_setting('model_metadata_overrides')
    normalized = telemetry_core.normalize_model_metadata_overrides(raw)
    telemetry_core.set_model_pricing_overrides(normalized)
    pi_model_catalog.set_model_capability_overrides(normalized)


def _apply_local_gateway_trust(db) -> None:
    """数据库存在本机网关配置时，重新登记受信任的本机网关地址。"""
    stored = db.get_setting('local_gateways')
    if not isinstance(stored, list):
        return
    trusted = {str(item.get('url') or '') for item in gb.list_local_gateways(db) if item.get('url')}
    for provider in cp.list_custom_providers(db):
        if provider.get('source') == 'local_gateway' and provider.get('base_url'):
            trusted.add(str(provider['base_url']))
    try:
        cp.set_trusted_local_gateway_urls(sorted(trusted))
    except (TypeError, ValueError) as exc:
        LOG.warning('本机网关信任地址同步失败：%s', exc)


def _apply_workbench_runtime(db) -> None:
    """把工作台定制中的运行时扩展项同步到对应模块。"""
    stored = db.get_setting('workbench_customization')
    try:
        normalized = normalize_workbench_customization({}, stored if isinstance(stored, dict) else None)
    except ValueError:
        LOG.warning('数据库中的工作台定制配置不合法，跳过运行时同步')
        return
    try:
        # 三个扩展项均整体覆盖；空值表示清空运行时条目，环境变量仍会继续生效。
        slash_commands.set_extra_skill_dirs(normalized['extra_skill_dirs'])
        pty_manager.set_extra_auth_domains(normalized['extra_auth_domains'])
        subagent_harness.set_custom_subagent_aliases(normalized['subagent_aliases'])
    except ValueError as exc:
        LOG.warning('工作台定制运行时同步失败：%s', exc)


def apply_runtime_customizations(db, exit_router) -> None:
    """启动或保存配置后统一应用出口、模型元数据与工作台定制的运行时设置。"""
    if db is None:
        return
    _apply_custom_exits(db, exit_router)
    _apply_model_metadata(db)
    _apply_local_gateway_trust(db)
    _apply_workbench_runtime(db)


# ---------------------------------------------------------------------------
# 路由辅助
# ---------------------------------------------------------------------------


async def _json_object(request: Request, label: str = '请求体') -> dict:
    """读取并校验 JSON 对象请求体。"""
    try:
        body = await request.json()
    except ValueError as exc:
        raise HTTPException(400, f'{label}不是合法 JSON') from exc
    if not isinstance(body, dict):
        raise HTTPException(400, f'{label}必须是 JSON 对象')
    return body


def _stored_custom_exits(db) -> dict:
    """读取已保存的自定义出口表副本。"""
    raw = db.get_setting('custom_exits')
    return dict(raw) if isinstance(raw, dict) else {}


def _merge_custom_exit_input(exit_id: str, spec: dict) -> dict:
    """把用户提交的局部出口配置合并到内置默认值后做严格标准化。"""
    if exit_id == 'auto':
        raise ValueError('出口 ID 不能使用保留字 auto')
    payload = {key: value for key, value in spec.items() if key not in ('id', 'exit_id', 'deleted')}
    base = dict(config.DEFAULT_EXITS.get(exit_id) or {})
    base.update(payload)
    normalized = config.normalize_custom_exit(exit_id, base)
    if exit_id == config.DEFAULT_DIRECT_EXIT_ID and normalized.get('mode') != 'direct':
        raise ValueError(f'默认直连出口 {config.DEFAULT_DIRECT_EXIT_ID} 仅支持 direct 模式，不可改为代理出口')
    return normalized


def _model_metadata_response(db, overrides: dict) -> dict:
    """组装模型元数据保存后的统一响应。"""
    return {
        'ok': True,
        'overrides': overrides,
        'context_windows': usage_core.context_catalog(db),
        # 保存/删除后立即回传有效单价表，保证前端与后端计费口径实时一致。
        'model_pricing': telemetry_core.effective_model_pricing(db),
    }


# ---------------------------------------------------------------------------
# 路由注册
# ---------------------------------------------------------------------------


def register_general_settings_routes(
    app: FastAPI,
    db,
    exit_router,
    runner,
    quota_inspector,
    usage_gateways,
    invalidate_quota_caches: Callable[[], None],
    registered_workspaces_fn: Callable[[], list[dict]],
) -> None:
    """注册通用设置、本机网关与工作区规则锁相关路由。"""

    @app.post('/api/custom-providers/test-remote-quota')
    async def api_test_remote_quota(request: Request):
        """使用已保存渠道或草稿配置实时探测远端额度，响应绝不包含密钥与上游正文。"""
        body = await _json_object(request, '远端额度测试请求')
        provider_id = str(body.get('provider_id') or '').strip()
        try:
            if provider_id:
                provider = cp.get_custom_provider(db, provider_id, include_secret=True)
                if not provider:
                    raise ValueError('渠道不存在')
                # 显式传入配置时按草稿试测，否则沿用已保存渠道并依赖自动识别。
                explicit_quota = 'remote_quota' in body and body.get('remote_quota') is not None
                if 'remote_quota' in body:
                    provider = dict(provider)
                    if body.get('remote_quota') is None:
                        provider.pop('remote_quota', None)
                    else:
                        provider['remote_quota'] = body['remote_quota']
                if not str(provider.get('api_key') or '').strip():
                    raise ValueError('该渠道尚未配置密钥')
                if not explicit_quota and not provider_remote_quota.supports_remote_quota(provider):
                    # 既没有显式配置也无法自动识别渠道类型，直接提示前端未配置。
                    return JSONResponse(status_code=400, content={
                        'ok': False,
                        'remote_quota': {'ok': False, 'error': '该渠道尚未配置远端余额查询'},
                    })
            else:
                base_url = str(body.get('base_url') or '').strip()
                api_key = str(body.get('api_key') or '').strip()
                remote_quota = body.get('remote_quota')
                if not base_url:
                    raise ValueError('请填写渠道地址')
                if not _normalize_http_base_url(base_url):
                    raise ValueError('渠道地址不合法')
                if not api_key:
                    raise ValueError('请填写 API Key')
                if _CONTROL_RE.search(api_key):
                    raise ValueError('API Key 不能包含控制字符')
                if not isinstance(remote_quota, dict):
                    raise ValueError('请填写远端额度配置')
                default_exit = str(body.get('default_exit') or 'oracle_sg').strip()
                provider = dict(
                    id='draft_remote_quota',
                    name='草稿渠道',
                    protocol='openai',
                    base_url=base_url,
                    api_key=api_key,
                    default_exit=default_exit or 'oracle_sg',
                    remote_quota=remote_quota,
                    has_key=True,
                )
            result = await provider_remote_quota.test_remote_quota(provider, exit_router)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        if not isinstance(result, dict):
            raise HTTPException(400, '远端额度查询未返回有效结果')
        if not result.get('ok'):
            # 上游失败也只回传已脱敏的额度对象，前端可直接展示错误原因。
            return JSONResponse(status_code=400, content={'ok': False, 'remote_quota': result})
        return {'ok': True, 'remote_quota': result}

    @app.get('/api/settings/exits')
    async def api_get_settings_exits():
        """返回出口状态、自定义出口覆盖表与默认直连出口 ID。"""
        exits = await exit_router.list_exits_with_status(force_probe=False)
        return {
            'exits': exits,
            'custom_exits': _stored_custom_exits(db),
            'default_direct_exit': config.get_default_direct_exit_id(exit_router.exits),
        }

    @app.post('/api/settings/exits')
    async def api_save_settings_exits(request: Request):
        """校验并保存自定义出口，随后热重载出口表。"""
        body = await _json_object(request, '出口配置')
        current = _stored_custom_exits(db)
        try:
            if 'custom_exits' in body:
                raw_map = body.get('custom_exits')
                if not isinstance(raw_map, dict):
                    raise ValueError('custom_exits 必须是按出口 ID 索引的对象')
                current = {}
                for exit_id, spec in raw_map.items():
                    if str(exit_id or '').strip() == 'auto':
                        raise ValueError('出口 auto 为内置智能分流配置，不可作为自定义出口保存')
                    if not isinstance(spec, dict):
                        raise ValueError(f'出口 {exit_id} 的配置必须是对象')
                    current[str(exit_id)] = _merge_custom_exit_input(str(exit_id or '').strip(), spec)
            else:
                items = body.get('exits')
                if items is None:
                    exit_id = str(body.get('id') or body.get('exit_id') or '').strip()
                    if not exit_id:
                        raise ValueError('缺少出口 ID')
                    items = {exit_id: body}
                if not isinstance(items, dict):
                    raise ValueError('出口配置必须是按出口 ID 索引的对象')
                for exit_id, spec in items.items():
                    if str(exit_id or '').strip() == 'auto':
                        raise ValueError('出口 auto 为内置智能分流配置，不可作为自定义出口保存')
                    if not isinstance(spec, dict):
                        raise ValueError(f'出口 {exit_id} 的配置必须是对象')
                    current[str(exit_id)] = _merge_custom_exit_input(str(exit_id or '').strip(), spec)
            exit_router.reload_exits(config.merge_exits(current))
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        db.set_setting('custom_exits', current)
        exits = await exit_router.list_exits_with_status(force_probe=False)
        return {'ok': True, 'exits': exits, 'custom_exits': current}

    @app.delete('/api/settings/exits/{exit_id}')
    async def api_delete_settings_exit(exit_id: str):
        """删除自定义出口或隐藏内置非直连出口，auto 与默认直连出口不可删除。"""
        eid = str(exit_id or '').strip()
        if not eid:
            raise HTTPException(400, '缺少出口 ID')
        if eid == 'auto' or eid == config.get_default_direct_exit_id(exit_router.exits):
            raise HTTPException(400, '默认自动出口与直连出口不可删除')
        default_spec = config.DEFAULT_EXITS.get(eid)
        if isinstance(default_spec, dict) and default_spec.get('mode') == 'direct':
            raise HTTPException(400, '默认直连出口不可删除')
        current = _stored_custom_exits(db)
        if eid in current:
            current.pop(eid, None)
        elif eid in exit_router.exits:
            current[eid] = {'deleted': True}
        else:
            raise HTTPException(404, '出口不存在')
        try:
            exit_router.reload_exits(config.merge_exits(current))
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        db.set_setting('custom_exits', current)
        exits = await exit_router.list_exits_with_status(force_probe=False)
        return {'ok': True, 'exits': exits, 'custom_exits': current}

    @app.get('/api/settings/model-metadata')
    async def api_get_model_metadata():
        """返回当前模型元数据覆盖与内置计费条目数量。"""
        overrides = telemetry_core.normalize_model_metadata_overrides(
            db.get_setting('model_metadata_overrides'))
        return {
            'overrides': overrides,
            'builtin_pricing_count': len(telemetry_core.MODEL_PRICING_PER_1M),
            'model_pricing': telemetry_core.effective_model_pricing(db),
        }

    @app.post('/api/settings/model-metadata')
    async def api_save_model_metadata(request: Request):
        """单条合并或批量整体替换模型元数据，并立即热更新计费与能力目录。"""
        body = await _json_object(request, '模型元数据')
        current = telemetry_core.normalize_model_metadata_overrides(
            db.get_setting('model_metadata_overrides'))
        try:
            if 'overrides' in body:
                raw = body.get('overrides')
                if not isinstance(raw, dict):
                    raise ValueError('overrides 必须是按模型 ID 索引的对象')
                saved = telemetry_core.normalize_model_metadata_overrides(raw)
                if raw and not saved:
                    raise ValueError('没有可保存的模型元数据')
            else:
                model_id = str(body.get('model_id') or '').strip()
                if not model_id:
                    raise ValueError('缺少模型 ID')
                unknown = set(body) - {'model_id', *_MODEL_METADATA_FIELDS}
                if unknown:
                    raise ValueError(f'不支持的模型元数据字段：{", ".join(sorted(unknown))}')
                metadata = {key: body[key] for key in _MODEL_METADATA_FIELDS if key in body}
                patch = telemetry_core.normalize_model_metadata_overrides({model_id: metadata})
                if not patch:
                    raise ValueError('没有可保存的模型元数据')
                current.update(patch)
                saved = current
            db.set_setting('model_metadata_overrides', saved)
            telemetry_core.set_model_pricing_overrides(saved)
            pi_model_catalog.set_model_capability_overrides(saved)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        invalidate_quota_caches()
        return _model_metadata_response(db, saved)

    @app.delete('/api/settings/model-metadata/{model_id:path}')
    async def api_delete_model_metadata(model_id: str):
        """删除指定模型的元数据覆盖并立即热生效。"""
        key = str(model_id or '').strip().lower()
        current = telemetry_core.normalize_model_metadata_overrides(
            db.get_setting('model_metadata_overrides'))
        if not key or key not in current:
            raise HTTPException(404, '模型元数据覆盖不存在')
        current.pop(key, None)
        db.set_setting('model_metadata_overrides', current)
        telemetry_core.set_model_pricing_overrides(current)
        pi_model_catalog.set_model_capability_overrides(current)
        invalidate_quota_caches()
        return _model_metadata_response(db, current)

    @app.get('/api/settings/local-gateways')
    async def api_get_local_gateways():
        """返回本机网关列表与网关插件配置。"""
        return {
            'ok': True,
            'local_gateways': gb.list_local_gateways(db),
            'gateway_plugin_config': gb.get_gateway_plugin_config(db),
        }

    @app.post('/api/settings/local-gateways')
    async def api_save_local_gateways(request: Request):
        """保存本机网关列表或网关插件配置，并作废相关缓存。"""
        body = await _json_object(request, '本机网关配置')
        try:
            handled = False
            if 'local_gateways' in body:
                gb.save_local_gateways(db, body['local_gateways'])
                handled = True
            if 'gateway_plugin_config' in body:
                gb.save_gateway_plugin_config(db, body['gateway_plugin_config'])
                handled = True
            if not handled:
                # 兼容直接提交插件配置字段的旧调用方式。
                gb.save_gateway_plugin_config(db, body)
        except (TypeError, ValueError) as exc:
            raise HTTPException(400, str(exc)) from exc
        usage_gateways.invalidate()
        try:
            del db._gateway_discovery
        except (AttributeError, TypeError):
            pass
        invalidate_quota_caches()
        return {
            'ok': True,
            'local_gateways': gb.list_local_gateways(db),
            'gateway_plugin_config': gb.get_gateway_plugin_config(db),
        }

    @app.post('/api/workspaces/rule-lock')
    async def api_set_workspace_rule_lock(request: Request):
        """写入或移除工作区规则锁标记，返回最新的规则检查结果。"""
        body = await _json_object(request, '规则锁请求')
        workspace_dir = str(body.get('workspace_dir') or '').strip()
        if not workspace_dir:
            raise HTTPException(400, '缺少工作区目录')
        locked = bool(body.get('locked'))
        try:
            bundle = await asyncio.to_thread(
                workbench_ops.set_workspace_rule_lock,
                workspace_dir,
                registered_workspaces_fn(),
                locked,
            )
        except (OSError, ValueError) as exc:
            raise HTTPException(400, str(exc)) from exc
        return {'ok': True, **bundle}

    @app.get('/api/settings/workbench-customization')
    async def api_get_workbench_customization():
        """返回工作台定制配置，并确保运行时扩展项与数据库保持一致。"""
        apply_runtime_customizations(db, exit_router)
        data = public_workbench_customization(db)
        return {
            'ok': True,
            'workbench_customization': data,
            'admin_panel_url': data['admin_panel_url'],
            'local_title_models': data['local_title_models'],
        }

    @app.post('/api/settings/workbench-customization')
    async def api_save_workbench_customization(request: Request):
        """局部合并保存工作台定制配置，并立即同步运行时扩展。"""
        body = await _json_object(request, '工作台定制配置')
        # 兼容前端以 {workbench_customization: {...}} 包装提交的写法。
        if set(body) == {'workbench_customization'}:
            patch = body.get('workbench_customization')
            if not isinstance(patch, dict):
                raise HTTPException(400, 'workbench_customization 必须是 JSON 对象')
            body = patch
        stored = db.get_setting('workbench_customization')
        try:
            normalized = normalize_workbench_customization(
                body, stored if isinstance(stored, dict) else None)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        db.set_setting('workbench_customization', _stored_customization_payload(normalized))
        apply_runtime_customizations(db, exit_router)
        data = public_workbench_customization(db)
        return {
            'ok': True,
            'workbench_customization': data,
            'admin_panel_url': data['admin_panel_url'],
            'local_title_models': data['local_title_models'],
        }


__all__ = [
    'DEFAULT_CUSTOM_PTY_LOGINS',
    'DEFAULT_WORKBENCH_CUSTOMIZATION',
    'apply_runtime_customizations',
    'normalize_workbench_customization',
    'public_workbench_customization',
    'register_general_settings_routes',
]
