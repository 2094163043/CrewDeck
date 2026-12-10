"""WorkBuddy 多站点目录与单轮官方积分记录。"""
import json
import math
import re
from pathlib import Path
from urllib.parse import urlsplit

DEFAULT = {'id': '', 'label': 'WorkBuddy 默认模型'}
CACHE = '.codebuddy/local_storage/entry_d43e96994f944cfb77961c2ea7d04605.info'
ID = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}')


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


def _account_data(home, site=None, domain=''):
    """仅选择与当前账号唯一匹配的缓存记录，多记录歧义时留空。"""
    entries = read_json(home / CACHE)
    if isinstance(entries, list) and len(entries) == 1 and isinstance(entries[0], dict):
        data = entries[0].get('data')
        return data if isinstance(data, dict) else {}
    if not isinstance(entries, list) or len(entries) <= 1:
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
        candidates.append((entry, same_host, same_site))
    # 账号域名命中时不再混入同站点的其他账号记录。
    matches = [entry for entry, same_host, _ in candidates if same_host]
    if not matches:
        matches = [entry for entry, _, same_site in candidates if same_site]
    if len(matches) == 1:
        data = matches[0].get('data')
        return data if isinstance(data, dict) else {}
    return {}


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
    return {m['id']: m for m in source.get('models', []) if isinstance(m, dict) and isinstance(m.get('id'), str)}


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
    return _extract_model_efforts(current.get(key), reference.get(key))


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
        m, ref = current.get(key, {}), reference.get(key, {})
        tag = '倍率未返回'
        for source, label in [(m, '目录倍率'), (ref, '参考倍率')]:
            rate = re.fullmatch(r'x(\d+(?:\.\d+)?) credits', str(source.get('credits', '')))
            if rate:
                tag = f'{label} {float(rate[1]):g}×'
                break
        item = dict(id=key, label=m.get('name') or ref.get('name') or key, tag=tag)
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
        valid.update(mid for mid in _index(source) if ID.fullmatch(mid))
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
