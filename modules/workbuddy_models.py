"""WorkBuddy 多站点目录与单轮官方积分记录。"""
import json
import math
import re
from pathlib import Path
from urllib.parse import urlsplit

DEFAULT = {'id': '', 'label': '默认模型', 'tag': '默认'}
CACHE = '.codebuddy/local_storage/entry_d43e96994f944cfb77961c2ea7d04605.info'
ID = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}')
# 中国站已知零费率模型，参考表未收录时兜底为 0× 免费。
_KNOWN_CHINA_FREE_MODELS = frozenset({'hy4flash-free'})


_JSON_CACHE: dict[str, tuple[int, int, object]] = {}
_JSON_CACHE_MAX = 64


def read_json(path):
    try:
        st = path.stat()
        if st.st_size <= 4_000_000:
            key = str(path)
            sig = (st.st_mtime_ns, st.st_size)
            cached = _JSON_CACHE.get(key)
            if cached is not None and cached[0] == sig[0] and cached[1] == sig[1]:
                return cached[2]
            data = json.loads(path.read_bytes())
            if len(_JSON_CACHE) >= _JSON_CACHE_MAX and key not in _JSON_CACHE:
                _JSON_CACHE.pop(next(iter(_JSON_CACHE)))
            _JSON_CACHE[key] = (sig[0], sig[1], data)
            return data
    except (OSError, ValueError):
        pass
    return None


def _account_context(home, site=None, domain=''):
    """惰性读取账号站点，避免模块顶层与 usage_core 循环导入。"""
    auth = {}
    if site is None or not domain:
        from .usage_core import inspect_workbuddy_local_auth
        auth = inspect_workbuddy_local_auth(home)
    domain = str(domain or auth.get('domain') or auth.get('endpoint') or '').strip()
    if site is None:
        hosts = _hosts(domain)
        if any(_is_site_host(host, 'International') for host in hosts):
            site = 'International'
        elif hosts:
            site = 'China'
        else:
            site = auth.get('site') or 'China'
    return site, domain


def _hosts(value):
    """从域名或地址字段中提取小写主机名。"""
    hosts = set()
    if isinstance(value, dict):
        for key in ('domain', 'endpoint', 'url', 'key'):
            hosts.update(_hosts(value.get(key)))
    elif isinstance(value, list):
        for item in value:
            hosts.update(_hosts(item))
    elif isinstance(value, str) and value.strip():
        text = value.strip()
        try:
            host = urlsplit(text if '://' in text else '//' + text).hostname
        except ValueError:
            host = None
        if host:
            hosts.add(host.lower().rstrip('.'))
    return hosts


def _is_site_host(host, site):
    markers = ('codebuddy.ai', 'workbuddy.ai') if site == 'International' else (
        'copilot.tencent.com', 'codebuddy.cn', 'workbuddy.cn')
    return any(host == marker or host.endswith('.' + marker) for marker in markers)


def _normalize_model_id(value):
    """归一化模型 ID：忽略大小写、空白、厂商前缀与下划线差异。"""
    text = str(value or '').strip().lower()
    if not text:
        return ''
    if '/' in text:
        text = text.rsplit('/', 1)[-1].strip()
    return re.sub(r'[\s_]+', '-', text).strip('-')


def _model_aliases(row):
    """提取模型行中的别名列表（兼容字符串与列表写法）。"""
    if not isinstance(row, dict):
        return []
    raw = row.get('aliases', row.get('alias'))
    if isinstance(raw, str):
        items = re.split(r'[,;\s]+', raw)
    elif isinstance(raw, (list, tuple)):
        items = raw
    else:
        return []
    return [str(item).strip() for item in items if isinstance(item, str) and str(item).strip()]


def _rate_number(value):
    """解析常见倍率写法，无法识别时返回 None。

    兼容纯数字、x0.5 credits、x0.00、0x、0 credits、带括号说明与大小写差异。
    """
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        num = float(value)
        return num if math.isfinite(num) and num >= 0 else None
    if not isinstance(value, str):
        return None
    text = value.strip().lower().replace('×', 'x')
    if not text:
        return None
    # 去掉中英文括号内的说明文字（如「x0.5 credits (限时5折)」）。
    text = re.sub(r'[（(][^）)]*[）)]', ' ', text)
    text = re.sub(r'\s+', ' ', text).strip().strip('，,;；。')
    if not text:
        return None
    if text in ('free', '限免', '限时免费', '免费', '0x限免', '0x 限免'):
        return 0.0
    if text.endswith('%'):
        try:
            pct = float(text[:-1].strip())
        except ValueError:
            return None
        return pct / 100.0 if math.isfinite(pct) and pct >= 0 else None
    fold = re.fullmatch(r'(\d+(?:\.\d+)?)\s*折(?:\s*.*)?', text)
    if fold:
        num = float(fold.group(1)) / 10.0
        return num if math.isfinite(num) and num >= 0 else None
    # 允许数字后带 credits/credit 及任意后缀说明（如「x0.5 credits 限时5折」）。
    match = re.fullmatch(
        r'(?:x\s*)?(\d+(?:\.\d+)?)\s*(?:x)?\s*(?:credits?)?'
        r'(?:\s*[，,;；:：/·|\-]?\s*.*)?$',
        text,
    )
    if not match:
        return None
    num = float(match.group(1))
    return num if math.isfinite(num) and num >= 0 else None


_RATE_FIELDS = (
    'credits', 'credit', 'creditsPerRequest', 'credits_per_request',
    'creditPerRequest', 'credit_per_request', 'rate', 'multiplier',
    'creditRate', 'credit_rate', 'discount',
)
_RATE_FIELD_CANONICAL = (
    'credits', 'credit', 'creditsperrequest', 'creditperrequest',
    'creditrate', 'rate', 'multiplier', 'discount',
)
_RATE_FIELD_NORMALIZED = {
    re.sub(r'[^a-z0-9]+', '', field.lower()) for field in _RATE_FIELDS
}


def _normalize_field_name(key):
    return re.sub(r'[^a-z0-9]+', '', str(key or '').lower())


def _row_field_value(row, canonical_names):
    """按键名大小写/下划线无关方式读取首个有效字段值。"""
    if not isinstance(row, dict):
        return False, None
    found = {}
    for key, value in row.items():
        norm = _normalize_field_name(key)
        if norm in canonical_names and norm not in found:
            found[norm] = value
    for name in canonical_names:
        if name in found:
            return True, found[name]
    return False, None


def _rate_from_row(row):
    """从模型元数据行中提取倍率，兼容多种字段名与值格式。"""
    if not isinstance(row, dict):
        return None
    for canonical in _RATE_FIELD_CANONICAL:
        present, value = _row_field_value(row, (canonical,))
        if present:
            rate = _rate_number(value)
            if rate is not None:
                return rate
    present, raw = _row_field_value(row, ('free',))
    if present:
        if isinstance(raw, bool):
            if raw:
                return 0.0
        elif isinstance(raw, (int, float)) and not isinstance(raw, bool):
            if raw == 1:
                return 0.0
        elif isinstance(raw, str):
            text = raw.strip().lower()
            if text in ('true', '1', 'yes', '是', 'free', '限免', '限时免费', '免费'):
                return 0.0
            rate = _rate_number(raw)
            if rate is not None:
                return rate
    return None


def format_rate_tag(rate):
    """生成面向展示的简洁倍率标签。"""
    if rate is None:
        return '倍率未知'
    num = float(rate)
    if abs(num) < 1e-9:
        return '0× 限免'
    return f'{num:g}×'


def _is_auto_route_model(key, *rows):
    """判断模型是否为官方自动路由默认项（Auto / default-model）。"""
    if _normalize_model_id(key) == 'default-model':
        return True
    return any(isinstance(row, dict) and row.get('isDefault') is True for row in rows)


def _is_empty(value):
    return value is None or value == '' or value == [] or value == {}


def _merge_model_rows(rows):
    """按归一化模型 ID 合并多份模型行，缺失字段用后续有效值补齐。"""
    merged = []
    by_key = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        model_id = row.get('id')
        if not isinstance(model_id, str) or not model_id.strip():
            continue
        key = _normalize_model_id(model_id) or model_id.strip()
        if key not in by_key:
            copy = dict(row)
            by_key[key] = copy
            merged.append(copy)
            continue
        existing = by_key[key]
        if _rate_from_row(existing) is None and _rate_from_row(row) is not None:
            for field, value in row.items():
                norm = _normalize_field_name(field)
                if (norm in _RATE_FIELD_NORMALIZED or norm == 'free') and not _is_empty(value):
                    existing[field] = value
        for field, value in row.items():
            norm = _normalize_field_name(field)
            if norm in _RATE_FIELD_NORMALIZED or norm == 'free':
                continue
            if (field not in existing or _is_empty(existing.get(field))) and not _is_empty(value):
                existing[field] = value
    return merged


def _merge_account_data(entries):
    """合并多条账号缓存记录的 data，优先保留有效 models 元数据。"""
    merged = {}
    model_rows = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        data = entry.get('data')
        if not isinstance(data, dict):
            continue
        for key, value in data.items():
            if key == 'models':
                if isinstance(value, list):
                    model_rows.extend(row for row in value if isinstance(row, dict))
                continue
            if key not in merged or _is_empty(merged.get(key)):
                if not _is_empty(value):
                    merged[key] = value
    if model_rows:
        merged['models'] = _merge_model_rows(model_rows)
    return merged


def _account_data(home, site=None, domain=''):
    """读取当前账号缓存数据；同站点多条记录时合并有效模型元数据。"""
    entries = read_json(home / CACHE)
    if not isinstance(entries, list) or not entries:
        return {}
    if len(entries) == 1:
        if isinstance(entries[0], dict):
            data = entries[0].get('data')
            return data if isinstance(data, dict) else {}
        return {}
    site, domain = _account_context(home, site, domain)
    account_hosts = _hosts(domain)
    candidates = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        record_hosts = _hosts(entry) | _hosts(entry.get('data'))
        same_host = any(
            host == account or host.endswith('.' + account) or account.endswith('.' + host)
            for host in record_hosts for account in account_hosts)
        same_site = any(_is_site_host(host, site) for host in record_hosts)
        candidates.append((entry, same_host, same_site, record_hosts))
    # 账号域名命中时优先合并精确匹配记录；否则合并同站点记录。
    matches = [entry for entry, same_host, _, _ in candidates if same_host]
    if not matches:
        matches = [entry for entry, _, same_site, _ in candidates if same_site]
    if not matches and candidates and all(not hosts for _, _, _, hosts in candidates):
        # 旧版缓存记录不含 host 字段时无法按站点拆分，保留合并回退避免清空目录。
        matches = [entry for entry, _, _, _ in candidates]
    return _merge_account_data(matches)


def _bundled_sources(binary, site):
    """中国站优先使用内部参考表，国际站仅使用公共参考表。"""
    package = Path(binary).resolve().parent.parent
    public = read_json(package / 'product.json') or {}
    if site != 'China':
        return [public]
    internal = read_json(package / 'product.internal.json')
    # 内部表覆盖公共表，未提供的字段仍由公共表补齐。
    return [public, internal] if isinstance(internal, dict) else [public]


def _index(source):
    """按原始 ID、归一化 ID 与别名建立模型索引，真实 ID 优先于别名。"""
    index = {}
    rows = []
    if isinstance(source, dict) and isinstance(source.get('models'), list):
        rows = [row for row in source['models'] if isinstance(row, dict) and isinstance(row.get('id'), str)]
    for row in rows:
        model_id = row['id'].strip()
        if not model_id:
            continue
        index.setdefault(model_id, row)
        norm = _normalize_model_id(model_id)
        if norm:
            index.setdefault(norm, row)
    for row in rows:
        for alias in _model_aliases(row):
            index.setdefault(alias, row)
            norm = _normalize_model_id(alias)
            if norm:
                index.setdefault(norm, row)
    return index


def _lookup_model(index, key):
    """按原始/归一化 ID 查找模型行。"""
    if not index or not isinstance(key, str):
        return None
    text = key.strip()
    if not text:
        return None
    if text in index:
        return index[text]
    norm = _normalize_model_id(text)
    if norm and norm in index:
        return index[norm]
    return None


def _catalog_ids(help_text, data):
    match = re.search(r'^\s*--model <model>[^\n]*Currently supported:\s*\(([^)]+)\)', help_text, re.M)
    if match:
        return [x.strip() for x in match[1].split(',')]
    if help_text:
        return []
    return next((a.get('models', []) for a in data.get('agents', []) if isinstance(a, dict) and a.get('name') == 'cli'), [])


def catalog_windows(home, binary, site=None, domain=''):
    site, domain = _account_context(home, site, domain)
    account = _account_data(home, site, domain)
    windows = {}
    for source in [*_bundled_sources(binary, site), account]:
        rows = source.get('models') if isinstance(source, dict) else None
        for row in rows if isinstance(rows, list) else []:
            if not isinstance(row, dict):
                continue
            model, tokens = row.get('id'), row.get('maxInputTokens')
            if isinstance(model, str) and ID.fullmatch(model) and type(tokens) is int and 0 < tokens <= 2**53-1:
                windows[model] = tokens
    return windows


_WB_EFFORT_ORDER = ('minimal', 'low', 'medium', 'high', 'xhigh', 'max')
_WB_CLAMPED_DEFAULT_EFFORTS = ['', 'minimal', 'low', 'medium', 'high']


def _extract_model_efforts(primary, fallback=None):
    """按 codebuddy-headless.js 真实压档规则提取单模型支持的思考深度列表。"""
    sources = [src for src in (primary, fallback) if isinstance(src, dict) and src]
    if not sources:
        return None
    for src in sources:
        reasoning = src.get('reasoning')
        supported = reasoning.get('supportedEfforts') if isinstance(reasoning, dict) else None
        if isinstance(supported, list):
            allowed = {str(item).strip().lower() for item in supported if isinstance(item, str)}
            ordered = [level for level in _WB_EFFORT_ORDER if level in allowed]
            return ['', *ordered]
    for src in sources:
        tmap = src.get('thinkingLevelMap')
        if isinstance(tmap, dict) and tmap:
            levels = []
            for level in _WB_EFFORT_ORDER:
                if level in tmap and tmap[level] is None:
                    continue
                if level in ('xhigh', 'max') and level not in tmap:
                    continue
                levels.append(level)
            return ['', *levels]
    for src in sources:
        if 'supportsReasoning' in src:
            if src.get('supportsReasoning') is False:
                return ['']
            if src.get('supportsReasoning') is True:
                # 缺少 supportedEfforts 时 codebuddy-headless 会把 xhigh/max 静默压回 high。
                return list(_WB_CLAMPED_DEFAULT_EFFORTS)
    return None


def model_efforts(home, binary, model_id, site=None, domain=''):
    """返回指定 WorkBuddy 模型的真实思考深度列表；无元数据时返回 None。"""
    key = str(model_id or '').strip()
    if not key:
        return None
    site, domain = _account_context(home, site, domain)
    data = _account_data(home, site, domain)
    reference = {}
    for source in _bundled_sources(binary, site):
        reference.update(_index(source))
    current = _index(data)
    return _extract_model_efforts(_lookup_model(current, key), _lookup_model(reference, key))


def model_rate(home, binary, model_id, site=None, domain=''):
    """返回指定模型当前生效倍率；优先账号缓存，缺失时回退站点参考表。"""
    key = str(model_id or '').strip()
    if not key:
        return None
    site, domain = _account_context(home, site, domain)
    data = _account_data(home, site, domain)
    current = _index(data)
    reference = {}
    for source in _bundled_sources(binary, site):
        reference.update(_index(source))
    for row in (_lookup_model(current, key), _lookup_model(reference, key)):
        if row is not None:
            rate = _rate_from_row(row)
            if rate is not None:
                return rate
    return None


_REFERENCE_INDEX_CACHE: dict[tuple[str, str], tuple[tuple, tuple[dict, ...]]] = {}
_REFERENCE_INDEX_CACHE_MAX = 16


def _bundled_reference_indexes(binary, site):
    """按站点读取并缓存捆绑参考表索引（中国站内部表优先于公共表）。"""
    text = str(binary or '').strip()
    if not text:
        return ()
    try:
        package = Path(text).resolve().parent.parent
    except OSError:
        return ()
    names = ('product.json', 'product.internal.json') if site == 'China' else ('product.json',)
    signature = []
    for name in names:
        path = package / name
        try:
            st = path.stat()
            signature.append((name, st.st_mtime_ns, st.st_size))
        except OSError:
            signature.append((name, None, None))
    key = (str(package), site)
    cached = _REFERENCE_INDEX_CACHE.get(key)
    if cached is not None and cached[0] == tuple(signature):
        return cached[1]
    indexes = []
    if site == 'China':
        internal = read_json(package / 'product.internal.json')
        if isinstance(internal, dict):
            indexes.append(_index(internal))
    public = read_json(package / 'product.json')
    if isinstance(public, dict):
        indexes.append(_index(public))
    result = tuple(indexes)
    if len(_REFERENCE_INDEX_CACHE) >= _REFERENCE_INDEX_CACHE_MAX and key not in _REFERENCE_INDEX_CACHE:
        _REFERENCE_INDEX_CACHE.pop(next(iter(_REFERENCE_INDEX_CACHE)))
    _REFERENCE_INDEX_CACHE[key] = (tuple(signature), result)
    return result


def _normalize_site(site):
    text = str(site or '').strip().lower()
    if text in ('international', 'intl', 'global', '国际', '国际站'):
        return 'International'
    if text in ('china', 'cn', '国内', '中国', '中国站'):
        return 'China'
    return ''


def _billing_fields(rate, auto_route=False):
    limited_free = bool(rate is not None and abs(float(rate)) < 1e-9)
    if limited_free:
        billing = 'free'
    elif rate is not None and float(rate) > 0:
        billing = 'paid'
    elif auto_route:
        billing = 'auto'
    else:
        billing = ''
    tag = format_rate_tag(rate)
    if rate is None and auto_route:
        tag = '自动路由'
    return {'billing': billing, 'limited_free': limited_free, 'rate_tag': tag}


def _known_china_free_rate(key, site, rate):
    if rate is None and site == 'China' and _normalize_model_id(key) in _KNOWN_CHINA_FREE_MODELS:
        return 0.0
    return rate


def resolve_model_billing_meta(model_id, site='', home='', binary=''):
    """解析指定 WorkBuddy 模型的计费元数据（账号缓存优先，回退站点参考表）。"""
    key = str(model_id or '').strip()
    if not key:
        return None
    site_name = _normalize_site(site)
    if not site_name:
        if home:
            try:
                site_name, _ = _account_context(Path(home), None, '')
            except Exception:
                site_name = ''
        site_name = _normalize_site(site_name) or 'China'
    current_row = None
    if home:
        try:
            current_row = _lookup_model(_index(_account_data(Path(home), site_name)), key)
        except Exception:
            current_row = None
    rows = [current_row] if isinstance(current_row, dict) else []
    for index in _bundled_reference_indexes(binary, site_name):
        row = _lookup_model(index, key)
        if isinstance(row, dict):
            rows.append(row)
    rate = None
    for row in rows:
        rate = _rate_from_row(row)
        if rate is not None:
            break
    rate = _known_china_free_rate(key, site_name, rate)
    auto_route = rate is None and _is_auto_route_model(key, *rows)
    meta = _billing_fields(rate, auto_route)
    return {
        'rate': rate,
        'limited_free': meta['limited_free'],
        'billing': meta['billing'],
        'rate_tag': meta['rate_tag'],
    }


def catalog(home, binary, help_text='', site=None, domain=''):
    site, domain = _account_context(home, site, domain)
    data = _account_data(home, site, domain)
    ids = _catalog_ids(help_text, data)
    # 无缓存且无帮助文本时保留原有仅返回默认模型的行为。
    if not ids:
        return [DEFAULT.copy()]
    rows = [DEFAULT.copy()]
    reference = {}
    for source in _bundled_sources(binary, site):
        reference.update(_index(source))
    current = _index(data)
    for key in dict.fromkeys(x for x in ids if isinstance(x, str) and ID.fullmatch(x)):
        m = _lookup_model(current, key) or {}
        ref = _lookup_model(reference, key) or {}
        rate = _rate_from_row(m)
        if rate is None:
            rate = _rate_from_row(ref)
        rate = _known_china_free_rate(key, site, rate)
        auto_route = rate is None and _is_auto_route_model(key, m, ref)
        meta = _billing_fields(rate, auto_route)
        item = dict(id=key, label=key, upstream_name=m.get('name') or ref.get('name') or key,
                    tag=meta['rate_tag'], rate=rate, limited_free=meta['limited_free'],
                    billing=meta['billing'])
        efforts = _extract_model_efforts(m, ref)
        if efforts is not None:
            item['efforts'] = efforts
        rows.append(item)
    return rows


def catalog_model_ids(home, binary, help_text='', site=None, domain='') -> set[str]:
    """返回当前账号支持的模型 ID，无目录信息时回退到站点参考表。"""
    site, domain = _account_context(home, site, domain)
    data = _account_data(home, site, domain)
    ids = _catalog_ids(help_text, data)
    valid = {x for x in ids if isinstance(x, str) and ID.fullmatch(x)}
    if valid or help_text:
        return valid
    # 中国站存在有效内部模型时，仅使用内部表，避免混入国际站独有模型。
    for source in reversed(_bundled_sources(binary, site)):
        rows = source.get('models') if isinstance(source, dict) else None
        for row in rows if isinstance(rows, list) else []:
            mid = row.get('id') if isinstance(row, dict) else None
            if isinstance(mid, str):
                mid = mid.strip()
                if ID.fullmatch(mid):
                    valid.add(mid)
        if valid:
            break
    return valid


def transcript(home, workspace, session):
    if not isinstance(session, str) or not ID.fullmatch(session):
        return None
    project = '-'.join(Path(workspace).resolve().parts[1:])
    return home / '.codebuddy/projects' / project / (session + '.jsonl')


def checkpoint(path):
    try:
        st = path.stat()
        return st.st_ino, st.st_size
    except (OSError, AttributeError):
        return None


def turn_credits(path, mark, started_ms):
    """只接受本次新增的单个请求，按官方的消息/阶段标识去重。"""
    if path is None:
        return None
    try:
        with path.open('rb') as f:
            if mark:
                if checkpoint(path)[0] != mark[0]:
                    return None
                f.seek(mark[1])
            rows = {}
            requests = set()
            charged_steps = set()
            expected_steps = set()
            for n, line in enumerate(f):
                a = json.loads(line)
                if a.get('sessionId') != path.stem or (a.get('timestamp') or 0) < started_ms:
                    continue
                pd = a.get('providerData') or {}
                rid = pd.get('conversationRequestId') or pd.get('requestId')
                if a.get('role') == 'user' and rid:
                    requests.add(rid)
                stage = a.get('type') == 'credit-usage'
                mid = pd.get('stageId' if stage else 'messageId')
                if not rid:
                    continue
                if not stage and mid and a.get('type') in ('message', 'function_call', 'reasoning') and a.get('role') != 'user':
                    expected_steps.add((rid, mid))
                value = pd.get('credit') if stage else (pd.get('rawUsage') or {}).get('credit')
                if type(value) in (int, float) and math.isfinite(value) and value >= 0:
                    rows[rid, stage, mid or n] = value
                    if not stage:
                        charged_steps.add((rid, mid))
            if len(requests) == 1 and rows and all(k[0] in requests for k in rows) and expected_steps <= charged_steps:
                return round(sum(rows.values()), 2)
    except (OSError, ValueError, TypeError, AttributeError, IndexError):
        pass
    return None
