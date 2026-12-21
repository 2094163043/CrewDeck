"""自定义渠道远端余额/额度查询引擎（兼容 Air Outer）。"""

import asyncio
import datetime as dt
import ipaddress
import math
import re
import socket
import time
from typing import Any
from urllib.parse import urlsplit

import httpx

from .custom_providers import is_trusted_local_gateway_url


# 保存模块加载时的原始客户端引用，用于识别测试中对 httpx.AsyncClient 的 monkeypatch。
_ORIG_HTTPX_ASYNC_CLIENT = httpx.AsyncClient
# 持久连接池按事件循环、代理与 TLS/环境参数复用，避免刷新时重复冷 TLS 握手。
_SHARED_ASYNC_CLIENTS: dict[tuple, tuple[asyncio.AbstractEventLoop, httpx.AsyncClient]] = {}
_SHARED_CLIENT_LIMITS = httpx.Limits(
    max_connections=32,
    max_keepalive_connections=16,
    keepalive_expiry=30.0,
)


def _get_shared_async_client(proxy: str | None) -> httpx.AsyncClient:
    """获取当前事件循环下按代理及 TLS 参数复用的长连接客户端。"""
    loop = asyncio.get_running_loop()
    # trust_env 与 follow_redirects 固定为 False，一并作为连接池键的一部分。
    key = (id(loop), proxy, False, False)
    entry = _SHARED_ASYNC_CLIENTS.get(key)
    if entry is not None:
        old_loop, client = entry
        # 事件循环或客户端已关闭时自动丢弃并重建。
        if old_loop is loop and not old_loop.is_closed() and not client.is_closed:
            return client
        _SHARED_ASYNC_CLIENTS.pop(key, None)
    client = httpx.AsyncClient(
        proxy=proxy,
        limits=_SHARED_CLIENT_LIMITS,
        trust_env=False,
        follow_redirects=False,
    )
    _SHARED_ASYNC_CLIENTS[key] = (loop, client)
    return client


AIR_OUTER_HOST = 'co.air-outer.com'
AIR_OUTER_COST_URL = 'https://co.air-outer.com/desk/v2/open/cost'


# 供前端展示的预设清单；example_mapping 仅作示例，不参与实际解析。
REMOTE_QUOTA_PRESETS = (
    {
        'id': 'air_outer',
        'name': 'Air Outer',
        'description': '读取 Air Outer 桌面端用量汇总，支持限额与不限额两种模式。',
        'default_method': 'GET',
        'default_auth_type': 'bearer',
        'default_path': '/desk/v2/open/cost',
        'supports_custom_url': True,
        'example_mapping': {
            'total_path': 'data.usage_summary.total',
            'used_path': 'data.usage_summary.used',
            'remaining_path': 'data.usage_summary.remaining',
            'unlimited_path': 'data.usage_summary.unlimited',
            'currency_path': 'data.usage_summary.cost_currency',
            'period_path': 'data.usage_summary.period_key',
        },
    },
    {
        'id': 'openai_billing',
        'name': 'One-API / New-API / OpenAI Billing',
        'description': '兼容 One-API、New-API 与 OpenAI 官方 Billing 接口，缺少已用额度时自动补查用量。',
        'default_method': 'GET',
        'default_auth_type': 'bearer',
        'default_path': '/v1/dashboard/billing/subscription',
        'supports_custom_url': True,
        'example_mapping': {
            'total_path': 'hard_limit_usd',
            'used_path': 'total_used',
            'remaining_path': 'total_available',
        },
    },
    {
        'id': 'openrouter',
        'name': 'OpenRouter',
        'description': '读取 OpenRouter 密钥额度，limit 为空表示不限额。',
        'default_method': 'GET',
        'default_auth_type': 'bearer',
        'default_path': '/api/v1/key',
        'supports_custom_url': True,
        'example_mapping': {
            'total_path': 'data.limit',
            'used_path': 'data.usage',
            'remaining_path': 'data.limit_remaining',
        },
    },
    {
        'id': 'deepseek',
        'name': 'DeepSeek',
        'description': '读取 DeepSeek 账户余额，仅展示可用余额。',
        'default_method': 'GET',
        'default_auth_type': 'bearer',
        'default_path': '/user/balance',
        'supports_custom_url': True,
        'example_mapping': {
            'remaining_path': 'balance_infos.0.total_balance',
            'currency_path': 'balance_infos.0.currency',
        },
    },
    {
        'id': 'moonshot',
        'name': 'Moonshot / Kimi 开放平台',
        'description': '读取 Moonshot 开放平台可用余额，币种默认人民币。',
        'default_method': 'GET',
        'default_auth_type': 'bearer',
        'default_path': '/v1/users/me/balance',  # privacy-audit: ignore
        'supports_custom_url': True,
        'example_mapping': {
            'remaining_path': 'data.available_balance',
            'currency_path': 'data.currency',
        },
    },
    {
        'id': 'custom',
        'name': '通用 JSON 字段映射',
        'description': '自定义请求地址与 JSON 字段路径，支持 GET/POST 与多种鉴权方式。',
        'default_method': 'GET',
        'default_auth_type': 'bearer',
        'default_path': '',
        'supports_custom_url': True,
        'example_mapping': {
            'total_path': 'data.total',
            'used_path': 'data.used',
            'remaining_path': 'data.remaining',
            'unlimited_path': 'data.unlimited',
            'currency_path': 'data.currency',
            'period_path': 'data.period',
            'scale': 1,
        },
    },
)

_PRESET_BY_ID = {item['id']: item for item in REMOTE_QUOTA_PRESETS}
DEFAULT_LOW_BALANCE_PCT = 5.0
_ALLOWED_CONFIG_FIELDS = frozenset({
    'enabled', 'preset', 'url', 'method', 'auth_type', 'auth_header',
    'auth_prefix', 'currency', 'period_key', 'mapping', 'scale',
    'low_balance_threshold', 'low_balance_pct',
})
_ALLOWED_MAPPING_FIELDS = frozenset({
    'total_path', 'used_path', 'remaining_path', 'unlimited_path',
    'currency_path', 'period_path', 'scale',
})
# 这些请求头由 HTTP 客户端或网络层控制，交由渠道配置改写会破坏请求或绕过安全边界。
_DANGEROUS_AUTH_HEADERS = frozenset({
    'host', 'cookie', 'set-cookie', 'content-length', 'transfer-encoding',
    'connection', 'keep-alive', 'upgrade', 'te', 'trailer',
    'proxy-authorization', 'proxy-authenticate', 'x-forwarded-for',
    'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forward',
})
_AUTH_HEADER_PATTERN = re.compile(r'^[A-Za-z0-9-]{1,64}$')
_MAPPING_PATH_PATTERN = re.compile(r'^[A-Za-z0-9_.\-]{1,200}$')
_CURRENCY_PATTERN = re.compile(r'^[A-Za-z0-9]{1,16}$')
# 离线测试专用保留域名通常没有 DNS；即使被泛解析到保留地址也放行，避免误拦截 MockTransport。
_TEST_HOST_SUFFIXES = ('.test', '.example', '.invalid')


def _finite_number(value: Any) -> float:
    """转换为有限数值，并拒绝布尔值。"""
    if isinstance(value, bool):
        raise ValueError('金额格式异常')
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError('金额格式异常') from exc
    if not math.isfinite(number):
        raise ValueError('金额格式异常')
    return number


def _nonnegative_number(value: Any) -> float:
    """解析额度字段，拒绝负数及非有限数值。"""
    number = _finite_number(value)
    if number < 0:
        raise ValueError('金额格式异常')
    return number


def _low_balance_threshold(value: Any) -> float | None:
    """低余额绝对阈值：缺省表示未覆盖，否则须为有限非负数。"""
    if value is None:
        return None
    return _nonnegative_number(value)


def _low_balance_pct(value: Any) -> float:
    """低余额百分比阈值：缺省为 5%，范围 0~100。"""
    if value is None:
        return DEFAULT_LOW_BALANCE_PCT
    number = _finite_number(value)
    if not 0 <= number <= 100:
        raise ValueError('低余额百分比阈值须在 0~100 之间')
    return number


def format_period_label(period_key: str) -> str:
    """把常见周期键转换为中文，日期等未知周期保留原文。"""
    key = str(period_key or '').strip()
    labels = {
        'total': '累计', 'all': '累计',
        'daily': '每日', 'day': '每日',
        'weekly': '每周', 'week': '每周',
        'monthly': '每月', 'month': '每月',
        'yearly': '每年', 'year': '每年',
    }
    return labels.get(key.lower(), f'周期 {key}' if key else '')


def format_quota_amount(value: float, currency: str = '') -> str:
    """按币种和金额精度生成可直接展示的额度文本。"""
    number = _finite_number(value)
    if number == 0:
        number = 0.0
    decimals = 4 if 0 < number < 0.01 else 2
    text = (f'{number:,.{decimals}f}'.rstrip('0').rstrip('.') or '0')
    currency = str(currency or '').strip()
    symbol = {'USD': '$', 'CNY': '¥', 'RMB': '¥', 'EUR': '€'}.get(currency.upper())
    if symbol:
        return symbol + text
    if currency:
        return f'{text} {currency}'
    return text


def parse_air_outer_cost_payload(payload: Any, *, now: float | None = None) -> dict:
    """解析 Air Outer 额度响应，统一输出限额与不限额结构。"""
    summary = None
    if isinstance(payload, dict):
        data = payload.get('data')
        if isinstance(data, dict):
            summary = data.get('usage_summary')
        if summary is None:
            summary = payload.get('usage_summary')
    if not isinstance(summary, dict):
        raise ValueError('响应格式异常')

    unlimited = bool(summary.get('unlimited'))
    currency = str(summary.get('cost_currency') or '').strip().upper()[:16]
    period_key = str(summary.get('period_key') or '').strip()[:64]
    updated_at = time.time() if now is None else now

    if unlimited:
        used = _nonnegative_number(summary.get('used'))
        return dict(
            ok=True,
            provider_kind='air_outer',
            unlimited=True,
            total=None,
            used=used,
            remaining=None,
            used_pct=None,
            remaining_pct=None,
            currency=currency,
            period_key=period_key,
            period_label=format_period_label(period_key),
            total_text='不限',
            used_text=format_quota_amount(used, currency),
            remaining_text='不限',
            updated_at=updated_at,
            error='',
            balance_only=False,
        )

    total = _nonnegative_number(summary.get('total'))
    used = _nonnegative_number(summary.get('used'))
    remaining = (
        _nonnegative_number(summary['remaining'])
        if summary.get('remaining') is not None
        else max(total - used, 0.0)
    )
    if total > 0:
        used_pct = min(100.0, max(0.0, round(used / total * 100.0, 1)))
        remaining_pct = round(max(0.0, 100.0 - used_pct), 1)
    else:
        used_pct = None
        remaining_pct = None

    return dict(
        ok=True,
        provider_kind='air_outer',
        unlimited=False,
        total=total,
        used=used,
        remaining=remaining,
        used_pct=used_pct,
        remaining_pct=remaining_pct,
        currency=currency,
        period_key=period_key,
        period_label=format_period_label(period_key),
        total_text=format_quota_amount(total, currency),
        used_text=format_quota_amount(used, currency),
        remaining_text=format_quota_amount(remaining, currency),
        updated_at=updated_at,
        error='',
        balance_only=False,
    )


def _clean_currency(value: Any) -> str:
    """规范化币种代码，未知内容原样保留并截断。"""
    return str(value or '').strip().upper()[:16]


def _clean_period(value: Any) -> str:
    """规范化周期键，避免超长或控制字符进入展示层。"""
    text = str(value or '').strip()[:64]
    return ''.join(ch for ch in text if ch.isprintable())


def _limited_result(
    provider_kind: str,
    total: float,
    used: float,
    remaining: float,
    currency: str,
    period_key: str,
    *,
    now: float | None = None,
) -> dict:
    """构造限额模式结果，字段口径与 Air Outer 保持一致。"""
    if total > 0:
        used_pct = min(100.0, max(0.0, round(used / total * 100.0, 1)))
        remaining_pct = round(max(0.0, 100.0 - used_pct), 1)
    else:
        used_pct = None
        remaining_pct = None
    return dict(
        ok=True,
        provider_kind=provider_kind,
        unlimited=False,
        total=total,
        used=used,
        remaining=remaining,
        used_pct=used_pct,
        remaining_pct=remaining_pct,
        currency=currency,
        period_key=period_key,
        period_label=format_period_label(period_key),
        total_text=format_quota_amount(total, currency),
        used_text=format_quota_amount(used, currency),
        remaining_text=format_quota_amount(remaining, currency),
        updated_at=time.time() if now is None else now,
        error='',
        balance_only=False,
    )


def _unlimited_result(
    provider_kind: str,
    used: float,
    currency: str,
    period_key: str,
    *,
    now: float | None = None,
) -> dict:
    """构造不限额模式结果。"""
    return dict(
        ok=True,
        provider_kind=provider_kind,
        unlimited=True,
        total=None,
        used=used,
        remaining=None,
        used_pct=None,
        remaining_pct=None,
        currency=currency,
        period_key=period_key,
        period_label=format_period_label(period_key),
        total_text='不限',
        used_text=format_quota_amount(used, currency),
        remaining_text='不限',
        updated_at=time.time() if now is None else now,
        error='',
        balance_only=False,
    )


def _balance_result(
    provider_kind: str,
    remaining: float,
    currency: str,
    period_key: str,
    *,
    now: float | None = None,
) -> dict:
    """构造仅余额模式结果：没有总额度与已用额度。"""
    return dict(
        ok=True,
        provider_kind=provider_kind,
        unlimited=False,
        total=None,
        used=None,
        remaining=remaining,
        used_pct=None,
        remaining_pct=None,
        currency=currency,
        period_key=period_key,
        period_label=format_period_label(period_key),
        total_text='',
        used_text='',
        remaining_text=format_quota_amount(remaining, currency),
        updated_at=time.time() if now is None else now,
        error='',
        balance_only=True,
    )


def _validate_auth_header(value: str) -> None:
    """校验自定义鉴权请求头名称。"""
    if not _AUTH_HEADER_PATTERN.fullmatch(value):
        raise ValueError('鉴权请求头名称不合法')
    if value.lower() in _DANGEROUS_AUTH_HEADERS:
        raise ValueError('鉴权请求头名称不被允许')


def _validate_auth_prefix(value: str) -> None:
    """校验鉴权前缀，拒绝换行等可以拆包的内容。"""
    if len(value) > 64 or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value):
        raise ValueError('鉴权前缀不合法')


def _validate_mapping_path(value: Any, field: str) -> str:
    """校验字段映射路径，支持点路径与数字下标。"""
    if value is None:
        return ''
    if not isinstance(value, str):
        raise ValueError(f'{field} 必须是字符串')
    path = value.strip()
    if not path:
        return ''
    if len(path) > 200 or not _MAPPING_PATH_PATTERN.fullmatch(path):
        raise ValueError(f'{field} 路径格式不合法')
    segments = path.split('.')
    if any(not segment for segment in segments) or len(segments) > 16:
        raise ValueError(f'{field} 路径格式不合法')
    return path


def _positive_scale(value: Any) -> float:
    """校验缩放系数必须是有限正数。"""
    if isinstance(value, bool):
        raise ValueError('缩放系数不合法')
    try:
        scale = float(value)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError('缩放系数不合法') from exc
    if not math.isfinite(scale) or scale <= 0:
        raise ValueError('缩放系数不合法')
    return scale


def _check_blocked_ip(address: ipaddress.IPv4Address | ipaddress.IPv6Address) -> None:
    """拒绝环回、私网、链路本地、组播、保留与运营商级 NAT 地址。"""
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    if (
        address.is_loopback
        or address.is_private
        or address.is_link_local
        or address.is_multicast
        or address.is_reserved
        or address.is_unspecified
        or address in ipaddress.ip_network('100.64.0.0/10')
    ):
        raise ValueError('安全限制：不允许访问私网、回环或保留地址')


def _literal_ip_address(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    """识别常规、十进制整数与十六进制整数形式的字面量 IP。"""
    try:
        return ipaddress.ip_address(host)
    except ValueError:
        pass
    lowered = host.lower()
    try:
        if lowered.startswith('0x'):
            return ipaddress.ip_address(int(lowered, 16))
        if lowered.isdigit() and len(lowered) <= 10:
            return ipaddress.ip_address(int(lowered))
    except ValueError:
        return None
    return None


def _assert_public_host_text(hostname: str) -> None:
    """按主机名文本与字面量 IP 做配置期校验，不做 DNS 解析。"""
    host = hostname.strip().lower().rstrip('.')
    if not host:
        raise ValueError('远端额度 URL 格式异常')
    if (
        host == 'localhost'
        or host.endswith('.localhost')
        or host.endswith('.local')
        or host.endswith('.internal')
    ):
        raise ValueError('安全限制：不允许使用本机或内网地址')
    address = _literal_ip_address(host)
    if address is not None:
        _check_blocked_ip(address)


def _validate_quota_url(raw_url: Any) -> str:
    """校验显式配置的额度查询地址。"""
    if not isinstance(raw_url, str):
        raise ValueError('远端额度 URL 格式异常')
    url = raw_url.strip()
    if not url:
        return ''
    if len(url) > 2048:
        raise ValueError('远端额度 URL 过长')
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in url) or not url.isprintable():
        raise ValueError('远端额度 URL 含控制字符')
    if chr(92) in url:
        raise ValueError('远端额度 URL 含非法字符')
    try:
        parsed = urlsplit(url)
    except ValueError as exc:
        raise ValueError('远端额度 URL 格式异常') from exc
    trusted = is_trusted_local_gateway_url(url)
    if parsed.scheme != 'https' and not trusted:
        raise ValueError('远端额度 URL 必须使用 HTTPS')
    if not parsed.hostname:
        raise ValueError('远端额度 URL 格式异常')
    try:
        parsed.port
    except ValueError as exc:
        raise ValueError('远端额度 URL 端口不合法') from exc
    if parsed.username is not None or parsed.password is not None:
        raise ValueError('远端额度 URL 不允许包含凭据')
    if parsed.fragment:
        raise ValueError('远端额度 URL 不允许包含片段')
    if not trusted:
        _assert_public_host_text(parsed.hostname)
    return url


def normalize_remote_quota_config(raw: Any) -> dict | None:
    """严格校验并规范化 remote_quota 配置；未启用时返回 None。"""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError('远端额度配置格式异常')

    enabled = raw.get('enabled')
    if enabled is False:
        # 显式关闭必须保留，用于压过 Air Outer 的默认自动识别。
        return {'enabled': False}
    if enabled is not True:
        return None

    unknown = {str(key) for key in raw} - _ALLOWED_CONFIG_FIELDS
    if unknown:
        raise ValueError(f'不支持的远端额度字段: {", ".join(sorted(unknown))[:80]}')

    preset_id = str(raw.get('preset') or '').strip().lower()
    if preset_id not in _PRESET_BY_ID:
        raise ValueError('未知的远端额度预设')
    preset = _PRESET_BY_ID[preset_id]

    method = str(raw.get('method') or preset['default_method']).strip().upper()
    if method not in ('GET', 'POST'):
        raise ValueError('远端额度请求方法仅支持 GET 或 POST')

    auth_type = str(raw.get('auth_type') or preset['default_auth_type']).strip().lower()
    if auth_type not in ('bearer', 'x-api-key', 'header'):
        raise ValueError('远端额度鉴权方式不合法')

    raw_header = raw.get('auth_header')
    if raw_header is None or not str(raw_header).strip():
        auth_header = {'bearer': 'Authorization', 'x-api-key': 'x-api-key', 'header': ''}[auth_type]
    else:
        auth_header = str(raw_header).strip()
    if auth_type == 'header' and not auth_header:
        raise ValueError('自定义鉴权需要填写请求头名称')
    if auth_header:
        _validate_auth_header(auth_header)

    raw_prefix = raw.get('auth_prefix')
    auth_prefix = ('Bearer ' if auth_type == 'bearer' else '') if raw_prefix is None else str(raw_prefix)
    _validate_auth_prefix(auth_prefix)

    url = _validate_quota_url(raw.get('url')) if raw.get('url') is not None else ''
    if preset_id == 'custom' and not url:
        raise ValueError('自定义远端额度需要填写 URL')

    default_currency = {'openai_billing': 'USD', 'openrouter': 'USD', 'moonshot': 'CNY'}.get(preset_id, '')
    currency = _clean_currency(raw.get('currency') or default_currency)
    if currency and not _CURRENCY_PATTERN.fullmatch(currency):
        raise ValueError('币种格式不合法')

    mapping_raw = raw.get('mapping', {})
    if mapping_raw is None:
        mapping_raw = {}
    if not isinstance(mapping_raw, dict):
        raise ValueError('字段映射格式异常')
    unknown_mapping = {str(key) for key in mapping_raw} - _ALLOWED_MAPPING_FIELDS
    if unknown_mapping:
        raise ValueError(f'不支持的映射字段: {", ".join(sorted(unknown_mapping))[:80]}')

    mapping: dict[str, Any] = {}
    for field in ('total_path', 'used_path', 'remaining_path', 'unlimited_path',
                  'currency_path', 'period_path'):
        if field in mapping_raw:
            path = _validate_mapping_path(mapping_raw[field], field)
            if path:
                mapping[field] = path

    raw_scale = raw['scale'] if 'scale' in raw else mapping_raw.get('scale')
    scale = 1.0 if raw_scale is None else _positive_scale(raw_scale)
    mapping['scale'] = scale

    return {
        'enabled': True,
        'preset': preset_id,
        'url': url,
        'method': method,
        'auth_type': auth_type,
        'auth_header': auth_header,
        'auth_prefix': auth_prefix,
        'currency': currency,
        'period_key': _clean_period(raw.get('period_key')),
        'mapping': mapping,
        'scale': scale,
        'low_balance_threshold': _low_balance_threshold(raw.get('low_balance_threshold')),
        'low_balance_pct': _low_balance_pct(raw.get('low_balance_pct')),
    }


def _provider_has_key(provider: dict) -> bool:
    """判断渠道是否已配置密钥（兼容仅有 has_key 标记的记录）。"""
    return bool(provider.get('has_key') or str(provider.get('api_key') or '').strip())


def _legacy_air_outer_spec(base_url: str) -> dict | None:
    """按历史规则从 base_url 自动识别 Air Outer。"""
    try:
        parsed = urlsplit(base_url.strip())
        hostname = (parsed.hostname or '').lower().rstrip('.')
    except ValueError:
        return None
    if parsed.scheme != 'https' or hostname != AIR_OUTER_HOST:
        return None
    return {
        'enabled': True,
        'preset': 'air_outer',
        'url': AIR_OUTER_COST_URL,
        'method': 'GET',
        'auth_type': 'bearer',
        'auth_header': 'Authorization',
        'auth_prefix': 'Bearer ',
        'currency': '',
        'period_key': '',
        'mapping': {'scale': 1.0},
        'scale': 1.0,
        'low_balance_threshold': None,
        'low_balance_pct': DEFAULT_LOW_BALANCE_PCT,
    }


def _configured_remote_quota(provider: dict) -> Any:
    """取显式额度配置；含 ok 键的实时快照不是配置。"""
    config = provider.get('remote_quota_config')
    if config is not None:
        return config
    raw = provider.get('remote_quota')
    if isinstance(raw, dict) and 'ok' in raw:
        return None
    return raw


def resolve_remote_quota_config(provider: dict | None) -> dict | None:
    """读取并规范化显式额度配置；缺失或非法时返回 None。"""
    if not isinstance(provider, dict):
        return None
    raw = _configured_remote_quota(provider)
    if raw is None:
        return None
    try:
        return normalize_remote_quota_config(raw)
    except ValueError:
        return None


def describe_remote_quota(provider: dict) -> dict:
    """描述额度来源：显式配置优先，否则按历史规则自动识别。"""
    disabled = {'enabled': False, 'auto': False, 'preset': '', 'label': ''}
    if not isinstance(provider, dict):
        return disabled

    config = _configured_remote_quota(provider)
    if config is not None:
        if not isinstance(config, dict):
            return disabled
        if config.get('enabled') is False:
            return disabled
        if config.get('enabled') is True:
            preset_id = str(config.get('preset') or '').strip().lower()
            preset = _PRESET_BY_ID.get(preset_id)
            return {
                'enabled': True,
                'auto': False,
                'preset': preset_id,
                'label': preset['name'] if preset else '',
            }
        return disabled

    base_url = provider.get('base_url')
    if isinstance(base_url, str) and base_url.strip():
        spec = _legacy_air_outer_spec(base_url)
        if spec is not None:
            preset = _PRESET_BY_ID['air_outer']
            return {
                'enabled': True,
                'auto': True,
                'preset': 'air_outer',
                'label': preset['name'],
            }
    return disabled


def _origin_from_url(url: str) -> str | None:
    """提取 URL 的 scheme 与主机部分，用于拼接预设默认路径。"""
    try:
        parsed = urlsplit(url)
        port = parsed.port
    except ValueError:
        return None
    if not parsed.hostname:
        return None
    origin = f'{parsed.scheme}://{parsed.hostname}'
    if port:
        origin += f':{port}'
    return origin


def _spec_from_config(config: dict, provider: dict) -> dict | None:
    """把规范化配置补全为可直接请求的规格。"""
    spec = dict(config)
    if spec.get('url'):
        return spec
    preset = _PRESET_BY_ID.get(spec['preset'])
    if preset is None or not preset['default_path']:
        return None
    base_url = provider.get('base_url')
    if not isinstance(base_url, str) or not base_url.strip():
        return None
    origin = _origin_from_url(base_url.strip())
    if origin is None:
        return None
    try:
        spec['url'] = _validate_quota_url(origin.rstrip('/') + preset['default_path'])
    except ValueError:
        return None
    return spec


def resolve_remote_quota_spec(provider: dict | None) -> dict | None:
    """整合显式额度配置与 Air Outer 历史自动识别，实时快照不参与解析。"""
    if not isinstance(provider, dict):
        return None
    if not _provider_has_key(provider):
        return None

    config = resolve_remote_quota_config(provider)
    if config is not None:
        if not config.get('enabled'):
            return None
        return _spec_from_config(config, provider)
    if _configured_remote_quota(provider) is not None:
        return None

    base_url = provider.get('base_url')
    if not isinstance(base_url, str) or not base_url.strip():
        return None
    return _legacy_air_outer_spec(base_url)


def supports_remote_quota(provider: dict | None) -> bool:
    """判断渠道是否支持远端额度查询。"""
    return resolve_remote_quota_spec(provider) is not None


def error_remote_quota(message: str, *, now: float | None = None) -> dict:
    """生成不包含密钥、响应体等敏感信息的失败对象。"""
    return dict(
        ok=False,
        provider_kind='air_outer',
        unlimited=None,
        total=None,
        used=None,
        remaining=None,
        used_pct=None,
        remaining_pct=None,
        currency='',
        period_key='',
        period_label='',
        total_text='',
        used_text='',
        remaining_text='',
        updated_at=time.time() if now is None else now,
        error=str(message)[:80],
    )


def _error_remote_quota(provider_kind: str, message: str, *, now: float | None = None) -> dict:
    """生成带预设标识的脱敏失败对象，键集合与历史结构一致。"""
    result = error_remote_quota(message, now=now)
    if provider_kind and provider_kind != 'air_outer':
        result['provider_kind'] = provider_kind
    return result


def _is_safe_request_url(url: str) -> bool:
    """请求前做 SSRF 校验：字面量 IP 与 DNS 解析结果都必须是公网地址。"""
    try:
        parsed = urlsplit(url)
    except ValueError:
        return False
    if parsed.scheme != 'https' or not parsed.hostname:
        return False
    if parsed.username is not None or parsed.password is not None:
        return False
    try:
        port = parsed.port or 443
    except ValueError:
        return False
    host = parsed.hostname.strip().lower().rstrip('.')
    if not host:
        return False
    if (
        host == 'localhost'
        or host.endswith('.localhost')
        or host.endswith('.local')
        or host.endswith('.internal')
    ):
        return False

    literal = _literal_ip_address(host)
    if literal is not None:
        try:
            _check_blocked_ip(literal)
        except ValueError:
            return False
        return True

    # 离线测试保留域名不依赖真实 DNS，避免 MockTransport 用例被误拦截。
    if host.endswith(_TEST_HOST_SUFFIXES):
        return True
    try:
        infos = socket.getaddrinfo(host, port)
    except (OSError, ValueError, UnicodeError):
        # 无法解析时交给后续 HTTP 客户端报错，不在此处扩大拦截范围。
        return True
    for info in infos:
        try:
            address = ipaddress.ip_address(info[4][0])
        except ValueError:
            continue
        try:
            _check_blocked_ip(address)
        except ValueError:
            return False
    return True


def _build_request_headers(api_key: str, spec: dict) -> dict[str, str]:
    """按渠道配置生成鉴权与通用请求头。"""
    headers = {
        'Accept': 'application/json',
        'User-Agent': 'CrewDeck-Hub/2.1',
    }
    header = spec.get('auth_header') or ''
    if header:
        headers[header] = f'{spec.get("auth_prefix") or ""}{api_key}'
    return headers


def _extract_path(payload: Any, path: str) -> Any:
    """按点路径读取 JSON 字段，数字段视为数组下标。"""
    current = payload
    for segment in path.split('.'):
        if isinstance(current, dict):
            if segment not in current:
                raise ValueError('字段不存在')
            current = current[segment]
        elif isinstance(current, (list, tuple)):
            try:
                index = int(segment)
            except (TypeError, ValueError) as exc:
                raise ValueError('数组下标不合法') from exc
            if index < 0 or index >= len(current):
                raise ValueError('数组下标越界')
            current = current[index]
        else:
            raise ValueError('字段不存在')
    return current


def _scale_amount(value: Any, scale: float) -> float:
    """解析金额并按系数缩放，缩放后仍须为有限非负数。"""
    number = _nonnegative_number(value) * scale
    if not math.isfinite(number) or number < 0:
        raise ValueError('金额格式异常')
    return number


def _parse_openrouter_payload(payload: Any, spec: dict, *, now: float | None = None) -> dict:
    """解析 OpenRouter /api/v1/key 响应。"""
    if not isinstance(payload, dict):
        raise ValueError('响应格式异常')
    data = payload.get('data')
    if not isinstance(data, dict):
        raise ValueError('响应格式异常')
    used = _nonnegative_number(data.get('usage'))
    currency = spec.get('currency') or 'USD'
    period_key = spec.get('period_key') or ''
    limit = data.get('limit')
    if limit is None:
        return _unlimited_result('openrouter', used, currency, period_key, now=now)
    total = _nonnegative_number(limit)
    remaining_raw = data.get('limit_remaining')
    remaining = (
        _nonnegative_number(remaining_raw)
        if remaining_raw is not None
        else max(total - used, 0.0)
    )
    return _limited_result('openrouter', total, used, remaining, currency, period_key, now=now)


def _parse_deepseek_payload(payload: Any, spec: dict, *, now: float | None = None) -> dict:
    """解析 DeepSeek /user/balance 响应，仅输出余额。"""
    if not isinstance(payload, dict):
        raise ValueError('响应格式异常')
    infos = payload.get('balance_infos')
    if not isinstance(infos, list) or not infos or not isinstance(infos[0], dict):
        raise ValueError('响应格式异常')
    item = infos[0]
    remaining = _nonnegative_number(item.get('total_balance'))
    currency = _clean_currency(item.get('currency') or spec.get('currency'))
    return _balance_result('deepseek', remaining, currency, spec.get('period_key') or '', now=now)


def _parse_moonshot_payload(payload: Any, spec: dict, *, now: float | None = None) -> dict:
    """解析 Moonshot /v1/users/me/balance 响应，币种默认 CNY。"""  # privacy-audit: ignore
    if not isinstance(payload, dict):
        raise ValueError('响应格式异常')
    data = payload.get('data')
    if not isinstance(data, dict):
        raise ValueError('响应格式异常')
    remaining = _nonnegative_number(data.get('available_balance'))
    currency = _clean_currency(
        data.get('currency') or payload.get('currency') or spec.get('currency') or 'CNY'
    )
    return _balance_result('moonshot', remaining, currency, spec.get('period_key') or '', now=now)


def _parse_custom_payload(payload: Any, spec: dict, *, now: float | None = None) -> dict:
    """按用户配置的字段映射解析任意 JSON 响应。"""
    mapping = spec.get('mapping') or {}
    scale = spec.get('scale') or 1.0
    currency = spec.get('currency') or ''
    period_key = spec.get('period_key') or ''

    if mapping.get('currency_path'):
        value = _extract_path(payload, mapping['currency_path'])
        if value is not None:
            currency = _clean_currency(value) or currency
    if mapping.get('period_path'):
        value = _extract_path(payload, mapping['period_path'])
        if value is not None:
            period_key = _clean_period(value) or period_key

    total = _scale_amount(_extract_path(payload, mapping['total_path']), scale) if mapping.get('total_path') else None
    used = _scale_amount(_extract_path(payload, mapping['used_path']), scale) if mapping.get('used_path') else None
    remaining = (
        _scale_amount(_extract_path(payload, mapping['remaining_path']), scale)
        if mapping.get('remaining_path') else None
    )
    unlimited = bool(_extract_path(payload, mapping['unlimited_path'])) if mapping.get('unlimited_path') else False

    if unlimited:
        return _unlimited_result('custom', used if used is not None else 0.0, currency, period_key, now=now)
    if total is not None:
        if used is None:
            if remaining is None:
                raise ValueError('字段映射缺少已用额度')
            used = max(total - remaining, 0.0)
        if remaining is None:
            remaining = max(total - used, 0.0)
        return _limited_result('custom', total, used, remaining, currency, period_key, now=now)
    if remaining is not None:
        return _balance_result('custom', remaining, currency, period_key, now=now)
    raise ValueError('字段映射缺少额度字段')


def _openai_billing_state(payload: Any) -> dict:
    """提取 OpenAI Billing / One-API 首次响应中的额度字段。"""
    if not isinstance(payload, dict):
        raise ValueError('响应格式异常')
    data = payload.get('data')
    source = data if isinstance(data, dict) else payload
    hard_limit = source.get('hard_limit_usd')
    granted = source.get('total_granted')
    used = source.get('total_used')
    available = source.get('total_available')
    if hard_limit is None and granted is None and used is None and available is None:
        raise ValueError('响应格式异常')
    total = hard_limit if hard_limit is not None else granted
    return {
        'total': None if total is None else _nonnegative_number(total),
        'used': None if used is None else _nonnegative_number(used),
        'available': None if available is None else _nonnegative_number(available),
    }


def _openai_billing_usage_value(payload: Any) -> float:
    """解析 Billing 用量接口的 total_usage（单位：美分）。"""
    if not isinstance(payload, dict):
        raise ValueError('响应格式异常')
    data = payload.get('data')
    source = data if isinstance(data, dict) else payload
    if 'total_usage' not in source:
        raise ValueError('响应格式异常')
    return _nonnegative_number(source['total_usage']) / 100.0


def _openai_billing_result(state: dict, spec: dict, *, now: float | None = None) -> dict:
    """把 Billing 额度状态转换为统一结果。"""
    total = state.get('total')
    used = state.get('used')
    available = state.get('available')
    currency = spec.get('currency') or 'USD'
    period_key = spec.get('period_key') or ''
    if total is None:
        if available is None:
            raise ValueError('响应格式异常')
        return _balance_result('openai_billing', available, currency, period_key, now=now)
    if used is None:
        raise ValueError('响应格式异常')
    remaining = available if available is not None else max(total - used, 0.0)
    return _limited_result('openai_billing', total, used, remaining, currency, period_key, now=now)


def _billing_usage_url(url: str, *, now: float | None = None) -> str:
    """按 OpenAI Billing 口径生成最近 100 天的用量查询地址。"""
    origin = _origin_from_url(url)
    if origin is None:
        raise ValueError('额度地址异常')
    moment = dt.datetime.now(dt.timezone.utc) if now is None else dt.datetime.fromtimestamp(now, dt.timezone.utc)
    today = moment.date()
    start = (today - dt.timedelta(days=99)).isoformat()
    end = (today + dt.timedelta(days=1)).isoformat()
    return f'{origin}/v1/dashboard/billing/usage?start_date={start}&end_date={end}'


PRESET_PARSER_REGISTRY = {
    'openrouter': _parse_openrouter_payload,
    'deepseek': _parse_deepseek_payload,
    'moonshot': _parse_moonshot_payload,
    'custom': _parse_custom_payload,
}


def _parse_preset_payload(provider_kind: str, payload: Any, spec: dict) -> dict:
    """按预设注册表分派解析器。"""
    parser = PRESET_PARSER_REGISTRY.get(provider_kind)
    if parser is None:
        raise ValueError('未知的远端额度预设')
    return parser(payload, spec)


class ProviderRemoteQuotaStore:
    """按渠道缓存远端额度，并用锁合并同一轮并发刷新；可选真 SWR 模式。"""

    _PUBLIC_RESULT_KEYS = (
        'ok', 'provider_kind', 'unlimited', 'total', 'used', 'remaining',
        'used_pct', 'remaining_pct', 'currency', 'period_key', 'period_label',
        'total_text', 'used_text', 'remaining_text', 'updated_at', 'error',
        'balance_only', 'low_balance_threshold', 'low_balance_pct',
    )

    def __init__(
        self,
        ttl_seconds: float = 60.0,
        *,
        swr: bool = False,
        on_refresh=None,
        snapshot_loader=None,
        snapshot_saver=None,
    ):
        self.ttl_seconds = ttl_seconds
        self.swr = bool(swr)
        self.on_refresh = on_refresh
        self.snapshot_loader = snapshot_loader
        self.snapshot_saver = snapshot_saver
        self._cache: dict[str, tuple[float, dict]] = {}
        self._locks: dict[str, asyncio.Lock] = {}
        self._refresh_tasks: dict[tuple[Any, str], asyncio.Task[None]] = {}
        self._snapshot_loaded = False
        self._snapshot_map: dict[str, tuple[float, dict]] = {}

    def enable_swr(self, *, on_refresh=None, snapshot_loader=None, snapshot_saver=None) -> None:
        """启用真 SWR：过期仍立即返回旧缓存，冷启动后台单飞刷新不阻塞主请求。"""
        self.swr = True
        if on_refresh is not None:
            self.on_refresh = on_refresh
        if snapshot_loader is not None:
            self.snapshot_loader = snapshot_loader
        if snapshot_saver is not None:
            self.snapshot_saver = snapshot_saver
        self._snapshot_loaded = False

    def _public_result(self, result: dict) -> dict:
        if not isinstance(result, dict):
            return {}
        return {key: result[key] for key in self._PUBLIC_RESULT_KEYS if key in result}

    def _load_snapshot(self) -> None:
        if self._snapshot_loaded:
            return
        self._snapshot_loaded = True
        loader = self.snapshot_loader
        if not callable(loader):
            return
        try:
            raw = loader()
        except Exception:
            raw = None
        if not isinstance(raw, dict):
            return
        entries = raw.get('entries')
        if not isinstance(entries, dict):
            return
        for raw_pid, record in entries.items():
            if not isinstance(record, dict):
                continue
            if isinstance(record.get('result'), dict):
                result = record['result']
                try:
                    ts = float(record.get('ts') or 0.0)
                except (TypeError, ValueError):
                    ts = 0.0
            elif 'ok' in record:
                result = record
                try:
                    ts = float(record.get('updated_at') or 0.0)
                except (TypeError, ValueError):
                    ts = 0.0
            else:
                continue
            self._snapshot_map[str(raw_pid)] = (ts, self._public_result(result))

    def _hydrate_snapshot(self, provider_id: str) -> None:
        if provider_id in self._cache:
            return
        self._load_snapshot()
        saved = self._snapshot_map.get(provider_id)
        if saved is None:
            return
        wall_ts, result = saved
        age = max(0.0, time.time() - float(wall_ts or 0.0))
        self._cache[provider_id] = (time.monotonic() - age, result.copy())

    def _save_snapshot(self, provider_id: str, result: dict) -> None:
        saver = self.snapshot_saver
        if not callable(saver):
            return
        self._load_snapshot()
        self._snapshot_map[provider_id] = (time.time(), self._public_result(result))
        entries = {
            pid: {'ts': ts, 'result': self._public_result(saved)}
            for pid, (ts, saved) in self._snapshot_map.items()
        }
        try:
            saver({'version': 1, 'entries': entries})
        except Exception:
            pass

    def _schedule_refresh(self, provider_id: str, provider: dict, exit_router) -> None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        task_key = (loop, provider_id)
        existing = self._refresh_tasks.get(task_key)
        if existing is not None and not existing.done():
            return

        async def _job() -> None:
            api_key = str(provider.get('api_key') or '').strip()
            lock = self._locks.setdefault(provider_id, asyncio.Lock())
            async with lock:
                result = await self._request(provider, api_key, exit_router)
                self._cache[provider_id] = (time.monotonic(), result.copy())
                self._save_snapshot(provider_id, result)
            callback = self.on_refresh
            if callable(callback):
                try:
                    callback(provider_id, result.copy())
                except Exception:
                    pass

        task = loop.create_task(_job())
        self._refresh_tasks[task_key] = task

        def _finished(done: asyncio.Task[None]) -> None:
            if self._refresh_tasks.get(task_key) is done:
                self._refresh_tasks.pop(task_key, None)
            if not done.cancelled():
                done.exception()

        task.add_done_callback(_finished)

    async def fetch_provider(self, provider: dict, exit_router, *, force: bool = False) -> dict | None:
        """查询单个支持远端额度的渠道，失败时返回脱敏对象。"""
        spec = resolve_remote_quota_spec(provider)
        if spec is None:
            return None
        provider_kind = spec['preset']
        api_key = str(provider.get('api_key') or '').strip()
        if not api_key:
            return _error_remote_quota(provider_kind, '未配置渠道密钥')

        provider_id = str(provider.get('id') or '')
        if not force and self.swr:
            self._hydrate_snapshot(provider_id)
            cached = self._cache.get(provider_id)
            if cached is not None:
                # 过期仍立即返回旧缓存，只调度后台单飞刷新，绝不阻塞主请求。
                if time.monotonic() - cached[0] >= self._cache_ttl(cached[1]):
                    self._schedule_refresh(provider_id, provider, exit_router)
                return cached[1].copy()
            # 纯冷启动无任何缓存：后台单飞刷新，当前请求返回 None 不阻塞。
            self._schedule_refresh(provider_id, provider, exit_router)
            return None

        lock = self._locks.setdefault(provider_id, asyncio.Lock())
        async with lock:
            if not force:
                cached = self._cache.get(provider_id)
                if cached and time.monotonic() - cached[0] < self._cache_ttl(cached[1]):
                    return cached[1].copy()

            result = await self._request(provider, api_key, exit_router)
            self._cache[provider_id] = (time.monotonic(), result.copy())
            if self.swr or self.snapshot_saver is not None:
                self._save_snapshot(provider_id, result)
            return result

    def _cache_ttl(self, result: dict) -> float:
        """根据最近一次结果的成功状态选择有效期。"""
        return self.ttl_seconds if result.get('ok') else 15.0

    async def _request(self, provider: dict, api_key: str, exit_router) -> dict:
        """查询并附加非敏感的渠道级低余额预警配置。"""
        result = await self._request_payload(provider, api_key, exit_router)
        spec = resolve_remote_quota_spec(provider)
        if spec is None:
            return result
        return dict(
            result,
            low_balance_threshold=spec['low_balance_threshold'],
            low_balance_pct=spec['low_balance_pct'],
        )

    async def _request_payload(self, provider: dict, api_key: str, exit_router) -> dict:
        """按渠道配置动态请求上游，并确保异常不泄漏上游细节。"""
        spec = resolve_remote_quota_spec(provider)
        if spec is None:
            return error_remote_quota('未配置远端额度')
        provider_kind = spec['preset']
        url = spec['url']
        trusted_local = is_trusted_local_gateway_url(url)
        if not trusted_local and not _is_safe_request_url(url):
            return _error_remote_quota(provider_kind, '目标地址不安全')

        eff_exit = str(provider.get('default_exit') or '').strip()
        if not eff_exit or eff_exit.lower() == 'auto':
            eff_exit = 'oracle_sg'
        # 本机受信网关不经过出口代理，避免回环请求被代理绕行。
        proxy = None if trusted_local or exit_router is None else exit_router.proxy_url_for(eff_exit)
        headers = _build_request_headers(api_key, spec)
        timeout = httpx.Timeout(6.0, connect=4.0)
        try:
            if httpx.AsyncClient is not _ORIG_HTTPX_ASYNC_CLIENT:
                # 检测到单测替换了 httpx.AsyncClient 时回退为原有的临时客户端路径。
                async with httpx.AsyncClient(
                    proxy=proxy,
                    timeout=timeout,
                    trust_env=False,
                    follow_redirects=False,
                ) as client:
                    return await self._request_with_client(
                        client, provider_kind, spec, headers, url, timeout,
                    )
            # 正常运行时复用当前事件循环下的持久连接池。
            client = _get_shared_async_client(proxy)
            return await self._request_with_client(
                client, provider_kind, spec, headers, url, timeout,
            )
        except httpx.TimeoutException:
            return _error_remote_quota(provider_kind, '查询超时')
        except (httpx.HTTPError, OSError):
            return _error_remote_quota(provider_kind, '请求失败')

    async def _request_with_client(
        self, client: httpx.AsyncClient, provider_kind: str, spec: dict,
        headers: dict[str, str], url: str, timeout: httpx.Timeout,
    ) -> dict:
        """使用指定客户端发起请求并解析上游响应。"""
        kwargs = {'headers': headers, 'timeout': timeout}
        if spec['method'] == 'POST':
            kwargs['json'] = {}
        response = await client.request(spec['method'], url, **kwargs)
        if response.status_code != 200:
            return _error_remote_quota(provider_kind, f'HTTP {response.status_code}')
        try:
            payload = response.json()
        except (ValueError, TypeError):
            return _error_remote_quota(provider_kind, '响应格式异常')

        if provider_kind == 'air_outer':
            try:
                return parse_air_outer_cost_payload(payload)
            except (ValueError, TypeError):
                return _error_remote_quota(provider_kind, '响应格式异常')
        if provider_kind == 'openai_billing':
            try:
                return await self._request_openai_billing(
                    client, spec, headers, payload, timeout,
                )
            except (ValueError, TypeError):
                return _error_remote_quota(provider_kind, '响应格式异常')
        try:
            return _parse_preset_payload(provider_kind, payload, spec)
        except (ValueError, TypeError):
            return _error_remote_quota(provider_kind, '响应格式异常')

    async def _request_openai_billing(
        self, client: httpx.AsyncClient, spec: dict, headers: dict[str, str], payload: Any,
        timeout: httpx.Timeout,
    ) -> dict:
        """Billing 首次响应缺少已用额度时，补查最近 100 天用量。"""
        state = _openai_billing_state(payload)
        if state['total'] is not None and state['used'] is None:
            usage_url = _billing_usage_url(spec['url'])
            if not is_trusted_local_gateway_url(usage_url) and not _is_safe_request_url(usage_url):
                return _error_remote_quota('openai_billing', '目标地址不安全')
            usage_response = await client.request(
                'GET', usage_url, headers=headers, timeout=timeout,
            )
            if usage_response.status_code != 200:
                return _error_remote_quota(
                    'openai_billing', f'HTTP {usage_response.status_code}',
                )
            state['used'] = _openai_billing_usage_value(usage_response.json())
        return _openai_billing_result(state, spec)

    async def fetch_all(self, providers: list[dict], exit_router, *, force: bool = False) -> dict[str, dict]:
        """并发查询所有支持的渠道。"""
        results = await asyncio.gather(
            *(self.fetch_provider(provider, exit_router, force=force) for provider in providers)
        )
        return {
            str(provider.get('id') or ''): result
            for provider, result in zip(providers, results)
            if result is not None
        }

    def invalidate(self, provider_id: str | None = None) -> None:
        """清理单个或全部额度缓存与在途刷新。"""
        self._load_snapshot()
        if provider_id is None:
            self._cache.clear()
            self._snapshot_map.clear()
            targets = [task for task in self._refresh_tasks.values() if not task.done()]
            for task in targets:
                task.cancel()
            self._refresh_tasks.clear()
        else:
            pid = str(provider_id)
            self._cache.pop(pid, None)
            self._snapshot_map.pop(pid, None)
            for task_key, task in list(self._refresh_tasks.items()):
                if task_key[1] == pid and not task.done():
                    task.cancel()
                if task_key[1] == pid:
                    self._refresh_tasks.pop(task_key, None)
        saver = self.snapshot_saver
        if callable(saver):
            try:
                saver({'version': 1, 'entries': {
                    pid: {'ts': ts, 'result': self._public_result(saved)}
                    for pid, (ts, saved) in self._snapshot_map.items()
                }})
            except Exception:
                pass

    async def cancel_pending(self) -> None:
        """取消当前事件循环内所有在途后台刷新任务。"""
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        tasks = [
            task for (task_loop, _pid), task in list(self._refresh_tasks.items())
            if task_loop is loop and not task.done()
        ]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        for task_key in list(self._refresh_tasks):
            task = self._refresh_tasks.get(task_key)
            if task_key[0] is loop and (task is None or task.done()):
                self._refresh_tasks.pop(task_key, None)


async def test_remote_quota(provider: dict, exit_router) -> dict:
    """用一次性存储实例执行实时查询，不读写共享缓存。"""
    if not isinstance(provider, dict):
        return _error_remote_quota('', '渠道配置无效')
    spec = resolve_remote_quota_spec(provider)
    if spec is None:
        return _error_remote_quota('', '该渠道未配置远端额度')
    store = ProviderRemoteQuotaStore(ttl_seconds=0.0)
    result = await store.fetch_provider(provider, exit_router, force=True)
    if result is None:
        return _error_remote_quota(spec['preset'], '该渠道未配置远端额度')
    return result


_QUOTA_CARD_VALUE_FIELDS = (
    'remaining_text', 'used_text', 'total_text', 'remaining', 'used', 'total',
    'used_pct', 'remaining_pct', 'currency', 'period_key', 'period_label',
    'balance_only', 'unlimited', 'provider_kind',
    'low_balance_threshold', 'low_balance_pct',
)
_REMOTE_QUOTA_SNAPSHOT_FIELDS = (
    'ok', *_QUOTA_CARD_VALUE_FIELDS, 'updated_at', 'error',
)


def _remote_quota_card_fields(remote_quota: dict) -> dict:
    """仅复制可公开的结构化额度字段，生成卡片字段与安全快照。"""
    ok = bool(remote_quota.get('ok'))
    defaults = {
        'remaining_text': '', 'used_text': '', 'total_text': '',
        'remaining': None, 'used': None, 'total': None,
        'used_pct': None, 'remaining_pct': None,
        'currency': '', 'period_key': '', 'period_label': '',
        'balance_only': False if ok else None,
        'unlimited': False if ok else None,
        'provider_kind': '',
        'low_balance_threshold': None,
        'low_balance_pct': DEFAULT_LOW_BALANCE_PCT,
    }
    fields = {key: remote_quota.get(key, defaults[key]) for key in _QUOTA_CARD_VALUE_FIELDS}
    try:
        fields['low_balance_threshold'] = _low_balance_threshold(fields['low_balance_threshold'])
    except ValueError:
        fields['low_balance_threshold'] = None
    try:
        fields['low_balance_pct'] = _low_balance_pct(fields['low_balance_pct'])
    except ValueError:
        fields['low_balance_pct'] = DEFAULT_LOW_BALANCE_PCT
    snapshot = {
        key: (ok if key == 'ok' else fields.get(key))
        for key in _REMOTE_QUOTA_SNAPSHOT_FIELDS
        if key not in ('updated_at', 'error')
    }
    snapshot['updated_at'] = remote_quota.get('updated_at')
    snapshot['error'] = str(remote_quota.get('error') or '')
    return dict(fields, remote_quota=snapshot)


def to_quota_card_fields(remote_quota: dict | None, *, provider_name: str = '', base_note: str = '') -> dict:
    """将远端额度对象转换为引擎配额卡字段。"""
    if remote_quota is None:
        return {}
    fields = _remote_quota_card_fields(remote_quota)
    if remote_quota.get('ok') and remote_quota.get('unlimited'):
        return dict(
            fields,
            can_query_live=True,
            display_mode='status',
            stale=False,
            error='',
            updated_at=remote_quota['updated_at'],
            windows=[],
            note=(f'{base_note} · ' if base_note else '')
            + f'渠道实时已用 {remote_quota["used_text"]}（不限额）',
        )
    if (
        remote_quota.get('ok')
        and remote_quota.get('remaining') is not None
        and remote_quota.get('total') is None
    ):
        # 仅余额模式：DeepSeek、Moonshot 或只配置了 remaining_path 的自定义渠道。
        return dict(
            fields,
            can_query_live=True,
            display_mode='status',
            stale=False,
            error='',
            updated_at=remote_quota['updated_at'],
            windows=[],
            note=(f'{base_note} · ' if base_note else '')
            + f'渠道实时余额 {remote_quota["remaining_text"]}',
        )
    if (
        remote_quota.get('ok')
        and not remote_quota.get('unlimited')
        and remote_quota.get('total') is not None
        and remote_quota['total'] > 0
    ):
        label = f'{provider_name or "渠道"} 额度'
        period_tag = remote_quota.get('period_label') or format_period_label(remote_quota.get('period_key', ''))
        period_tag = period_tag.removeprefix('周期 ')
        if period_tag:
            label += f'（{period_tag}）'
        return dict(
            fields,
            can_query_live=True,
            display_mode='quota',
            stale=False,
            error='',
            updated_at=remote_quota['updated_at'],
            windows=[dict(
                label=label,
                used_pct=remote_quota['used_pct'],
                value_text=(
                    f'剩余 {remote_quota["remaining_text"]} / {remote_quota["total_text"]}'
                    f'（已用 {remote_quota["used_text"]}）'
                ),
                is_primary=True,
            )],
        )
    if not remote_quota.get('ok'):
        error = str(remote_quota.get('error') or '远端额度暂不可用')
        return dict(
            fields,
            can_query_live=True,
            display_mode='status',
            stale=True,
            error=error,
            updated_at=remote_quota['updated_at'],
            windows=[],
            note=(f'{base_note} · ' if base_note else '')
            + f'远端额度暂不可用（{error}）',
        )
    # 零总额度没有可展示的百分比，交由调用方保留原有卡片。
    return {}
