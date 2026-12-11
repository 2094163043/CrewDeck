# -*- coding: utf-8 -*-
"""跨会话长期记忆核心引擎（零外部依赖）。

本模块独立于 db.py / cli_runners.py，只依赖标准库，向上提供三类能力：
1. 敏感凭据检测护栏 contains_sensitive_secret()：任何疑似 API Key / Token /
   明文密码 / 私钥的文本绝不进入长期记忆（提炼阶段丢弃，检索阶段过滤）；
2. 记忆检索与上下文块构建 build_memory_context_block()：按作用域过滤、
   置顶加权、中英文关键词命中度、置信度与时效性综合打分排序，并在
   max_chars / max_items 预算内拼装结构化中文记忆块，同时生成稳定的
   SHA-256 前 16 位指纹（供 cli_runners.py 续聊时判断记忆是否变化、
   跳过重复注入）；
3. 显式记忆提炼器 extract_explicit_memories() / capture_explicit_memories()：
   识别「记住：… / 请记住… / 以后都… / 我的偏好是… / Remember that …」
   等明确长期偏好或规则语句，自动归类并落库（相似内容去重更新）。

约定依赖的 DB 接口（真实 db.py 与测试假桩二选一，引擎侧自适配签名）：
- db.list_user_memories：兼容 enabled_only=（假桩/新契约，False 表示不过滤）
  与 enabled=（真实库）两种参数名；
- db.create_user_memory：自适配真实签名 content + scope + scope_id +
  source_thread_id 与假桩签名 scope/space_id/workspace_dir 关键字形态；
- db.update_user_memory(memory_id, *, title=None, content=None) -> dict（可选，
  不存在时回退为新建）
- db.touch_user_memories(ids: list) -> None（更新命中统计）

记忆项字段契约（dict 或带同名属性的对象均可）：
id / scope('global'|'space'|'workspace') / space_id 或 scope_id /
workspace_dir（真实库行以 scope_id 承载，引擎侧自动回退读取）/
category(VALID_CATEGORIES) / title / content / pinned / enabled /
confidence(0~1) / updated_at(epoch 秒) / hit_count 或 use_count(int)
"""

import difflib
import hashlib
import re
import time

__all__ = [
    'VALID_SCOPES', 'VALID_CATEGORIES', 'DEFAULT_MAX_CHARS', 'DEFAULT_MAX_ITEMS',
    'CATEGORY_LABELS', 'MAX_TITLE_CHARS', 'MAX_CONTENT_CHARS',
    'contains_sensitive_secret', 'tokenize_query', 'score_memory_item',
    'memory_fingerprint', 'build_memory_context_block',
    'extract_explicit_memories', 'capture_explicit_memories',
    'normalize_memory_payload',
]

# ---------------------------------------------------------------------------
# 常量定义
# ---------------------------------------------------------------------------

# 合法作用域：全局 / 指定空间 / 指定工作目录
VALID_SCOPES = ('global', 'space', 'workspace')
# 合法分类：偏好 / 事实 / 项目 / 规则 / 进行中
VALID_CATEGORIES = ('preference', 'fact', 'project', 'rule', 'ongoing')
# 记忆块默认字符预算与条数预算
DEFAULT_MAX_CHARS = 1800
DEFAULT_MAX_ITEMS = 12

# 分类对应的中文标签（拼装记忆块时展示）
CATEGORY_LABELS = {
    'preference': '偏好',
    'fact': '事实',
    'project': '项目',
    'rule': '规则',
    'ongoing': '进行中',
}

# 归一化时的长度上限
MAX_TITLE_CHARS = 64
MAX_CONTENT_CHARS = 4000

# 评分权重：置顶强加权（应用在置信度缩放之后，保证置顶一定优先）
PINNED_BONUS = 10.0
# 作用域加成：同 space > 同 workspace > global
SCOPE_BONUS = {'space': 3.0, 'workspace': 2.0, 'global': 1.0}
# 关键词命中度满分权重（全部 token 命中时得满分）
KEYWORD_WEIGHT = 4.0
# 时效性加成：新鲜记忆最高 +2，随每 30 天线性衰减到 0
RECENCY_MAX = 2.0
RECENCY_DECAY_DAYS = 30.0
# 历史命中次数加成上限（10 次命中打满）
HIT_BONUS_MAX = 0.5
# 去重相似度阈值（归一化文本相似比 >= 该值视为同一记忆，更新而非新建）
SIMILARITY_THRESHOLD = 0.85
# 每行提炼内容的最短长度（过短的命中视为噪音丢弃）
MIN_EXTRACT_CHARS = 4

# 记忆块固定表头（保持稳定，便于下游展示与指纹对齐）
_HEADER_TEXT = '【跨会话长期记忆】以下为用户长期偏好与既定规则，回答与执行时请遵循：'
# 预算裁剪后追加的省略号
_ELLIPSIS = '…'

# ---------------------------------------------------------------------------
# 敏感凭据检测护栏
# ---------------------------------------------------------------------------

# 常见凭据形态：API Key 前缀 / Token / 私钥头 / 明文密码赋值
_SECRET_PATTERNS = (
    re.compile(r'sk-[A-Za-z0-9_-]{8,}'),                      # OpenAI 风格 Key
    re.compile(r'ghp_[A-Za-z0-9]{16,}'),                      # GitHub PAT
    re.compile(r'gho_[A-Za-z0-9]{16,}'),                      # GitHub OAuth Token
    re.compile(r'github_pat_[A-Za-z0-9_]{16,}'),              # GitHub fine-grained PAT
    re.compile(r'AIza[0-9A-Za-z_-]{20,}'),                    # Google API Key
    re.compile(r'AKIA[0-9A-Z]{16}'),                          # AWS Access Key
    re.compile(r'xox[baprs]-[A-Za-z0-9-]{10,}'),              # Slack Token
    re.compile(r'glpat-[A-Za-z0-9_-]{10,}'),                  # GitLab PAT
    re.compile(r'Bearer\s+[A-Za-z0-9._~+/=-]{16,}', re.IGNORECASE),  # Bearer Token
    re.compile(r'-----BEGIN [A-Z ]*PRIVATE KEY-----'),        # 私钥头
    re.compile(r'(?:password|passwd|pwd|密码|口令)\s*[=:：]\s*\S{4,}', re.IGNORECASE),  # 明文密码赋值
)


def contains_sensitive_secret(text: str) -> bool:
    """检测文本是否疑似包含敏感凭据（API Key / Token / 明文密码 / 私钥）。

    命中任意一种形态即返回 True；提炼与检索阶段都以此为硬护栏。
    """
    if not text:
        return False
    for pattern in _SECRET_PATTERNS:
        if pattern.search(text):
            return True
    return False


# ---------------------------------------------------------------------------
# 分词与评分
# ---------------------------------------------------------------------------

# ASCII 词元（长度 >= 2 的英文/数字串）
_ASCII_TOKEN_RE = re.compile(r'[a-z0-9_]{2,}')
# 连续中日韩字符段（用于构造二元词元）
_CJK_RUN_RE = re.compile(r'[\u4e00-\u9fff]+')


def tokenize_query(prompt: str) -> list[str]:
    """把查询文本切成中英文混合词元列表（去重、保序）。

    英文/数字按连续词元切分；中文按连续段切二元词元（单字段保留单字），
    二元词元既能覆盖中文关键词命中，又能避免单字造成的噪音。
    """
    if not prompt:
        return []
    lowered = prompt.lower()
    tokens: list[str] = []
    seen: set[str] = set()
    for match in _ASCII_TOKEN_RE.findall(lowered):
        if match not in seen:
            seen.add(match)
            tokens.append(match)
    for run in _CJK_RUN_RE.findall(lowered):
        if len(run) == 1:
            parts = (run,)
        else:
            parts = (run[i:i + 2] for i in range(len(run) - 1))
        for part in parts:
            if part not in seen:
                seen.add(part)
                tokens.append(part)
    return tokens


def _field(item, name: str, default=None):
    """兼容 dict 与带属性对象两种记忆项形态的字段读取。"""
    if isinstance(item, dict):
        return item.get(name, default)
    return getattr(item, name, default)


def _scope_value(item, scope: str, name: str) -> str:
    """兼容读取作用域归属字段（space_id / workspace_dir）。

    真实 db.py 行只有 scope_id 列：scope=='space' 时 scope_id 即 space_id，
    scope=='workspace' 时 scope_id 即 workspace_dir；测试假桩与旧数据直接
    携带 space_id / workspace_dir 属性，优先读取显式属性。
    """
    value = _field(item, name, None)
    if value:
        return str(value)
    scope_id = str(_field(item, 'scope_id', '') or '')
    if scope == 'space' and name == 'space_id':
        return scope_id
    if scope == 'workspace' and name == 'workspace_dir':
        return scope_id
    return ''


def _list_memories(db, *, enabled_only: bool, limit: int = 200) -> list:
    """按启用态列出记忆：兼容 enabled_only（假桩/新契约）与 enabled（旧真实库）参数名。"""
    try:
        return list(db.list_user_memories(enabled_only=enabled_only, limit=limit))
    except TypeError:
        return list(db.list_user_memories(enabled=enabled_only, limit=limit))


def _create_memory(db, normalized: dict, source_thread_id: str = ''):
    """落库一条记忆：自适配两种 db 签名。

    - 真实 db.py：create_user_memory(content, *, scope, scope_id,
      source_thread_id, ...)，作用域归属折叠进 scope_id；
    - 测试假桩：create_user_memory(*, scope, space_id, workspace_dir, ...)，
      content 等字段全关键字形态。
    """
    scope = str(normalized.get('scope') or 'global')
    scope_id = ''
    if scope == 'space':
        scope_id = str(normalized.get('space_id') or '')
    elif scope == 'workspace':
        scope_id = str(normalized.get('workspace_dir') or '')
    try:
        return db.create_user_memory(
            str(normalized.get('content') or ''),
            scope=scope,
            scope_id=scope_id,
            category=str(normalized.get('category') or 'fact'),
            title=str(normalized.get('title') or ''),
            source_thread_id=str(source_thread_id or ''),
            pinned=bool(normalized.get('pinned')),
            confidence=float(normalized.get('confidence', 1.0)),
        )
    except TypeError:
        # 假桩契约：content / space_id / workspace_dir 关键字形态回退。
        return db.create_user_memory(
            scope=scope,
            space_id=str(normalized.get('space_id') or ''),
            workspace_dir=str(normalized.get('workspace_dir') or ''),
            category=str(normalized.get('category') or 'fact'),
            title=str(normalized.get('title') or ''),
            content=str(normalized.get('content') or ''),
            pinned=bool(normalized.get('pinned')),
            confidence=float(normalized.get('confidence', 1.0)),
        )


def score_memory_item(item, query_tokens, *, space_id: str = '', workspace_dir: str = '') -> float:
    """对单条记忆打分：置顶强加权 + 作用域匹配 + 关键词命中度 + 置信度 + 时效性。

    打分只读记忆项本身，不做作用域适用性过滤（过滤由调用方完成）。
    """
    title = str(_field(item, 'title', '') or '')
    content = str(_field(item, 'content', '') or '')
    haystack = (title + '\n' + content).lower()

    # 作用域加成：同 space > 同 workspace > global
    scope = str(_field(item, 'scope', 'global') or 'global')
    if scope == 'space':
        item_space = _scope_value(item, scope, 'space_id')
        scope_bonus = SCOPE_BONUS['space'] if (space_id and item_space == space_id) else 0.0
    elif scope == 'workspace':
        item_workspace = _scope_value(item, scope, 'workspace_dir')
        scope_bonus = SCOPE_BONUS['workspace'] if (workspace_dir and item_workspace == workspace_dir) else 0.0
    else:
        scope_bonus = SCOPE_BONUS['global']

    # 关键词命中度：命中 token 占查询 token 的比例
    if query_tokens:
        hits = sum(1 for token in query_tokens if token and token in haystack)
        keyword_score = (hits / len(query_tokens)) * KEYWORD_WEIGHT
    else:
        keyword_score = 0.0

    # 置信度缩放基础分（0~1，映射到 0.5~1.0 的乘区）
    try:
        confidence = float(_field(item, 'confidence', 1.0))
    except (TypeError, ValueError):
        confidence = 1.0
    confidence = min(1.0, max(0.0, confidence))
    score = (scope_bonus + keyword_score) * (0.5 + 0.5 * confidence)

    # 置顶强加权放在缩放之后，保证置顶记忆稳定优先
    if _field(item, 'pinned', False):
        score += PINNED_BONUS

    # 时效性：越新越高，按 30 天线性衰减
    updated_at = _field(item, 'updated_at', None)
    if isinstance(updated_at, (int, float)) and updated_at > 0:
        age_days = max(0.0, (time.time() - float(updated_at)) / 86400.0)
        score += max(0.0, RECENCY_MAX - age_days / RECENCY_DECAY_DAYS)

    # 历史命中加成：10 次命中打满（真实库行以 use_count 记录命中次数）
    try:
        hit_raw = _field(item, 'hit_count', None)
        if hit_raw is None:
            hit_raw = _field(item, 'use_count', 0)
        hit_count = max(0, int(hit_raw or 0))
    except (TypeError, ValueError):
        hit_count = 0
    score += HIT_BONUS_MAX * min(1.0, hit_count / 10.0)

    return round(score, 6)


def memory_fingerprint(selected_items) -> str:
    """对入选记忆生成稳定指纹：SHA-256 前 16 位十六进制字符。

    指纹只取决于入选记忆的 (category, title, content) 规范化序列，
    与展示格式无关；cli_runners.py 续聊时据此判断记忆是否变化。
    """
    parts = []
    for item in selected_items:
        category = str(_field(item, 'category', 'fact') or 'fact')
        title = str(_field(item, 'title', '') or '')
        content = str(_field(item, 'content', '') or '')
        parts.append(f'{category}|{title}|{content}')
    canonical = '\n'.join(parts)
    return hashlib.sha256(canonical.encode('utf-8')).hexdigest()[:16]


# ---------------------------------------------------------------------------
# 上下文记忆块构建
# ---------------------------------------------------------------------------

def build_memory_context_block(db, prompt: str = '', *,
                               space_id: str = '', workspace_dir: str = '',
                               max_chars: int = DEFAULT_MAX_CHARS,
                               max_items: int = DEFAULT_MAX_ITEMS,
                               touch: bool = False) -> tuple[str, str]:
    """构建注入提示词的跨会话记忆块，返回 (记忆块文本, 稳定指纹)。

    - db 异常或无适用记忆时返回 ('', '')，对主流程零拖累；
    - 仅保留适用作用域的记忆（global + 匹配 space_id + 匹配 workspace_dir）；
    - 疑似敏感凭据的记忆一律过滤；
    - 在 max_chars / max_items 预算内按得分排序拼装，超预算时截断或停止；
    - touch=True 时回调 db.touch_user_memories 更新命中统计。
    """
    if db is None or max_items <= 0 or max_chars <= 0:
        return ('', '')
    try:
        items = _list_memories(db, enabled_only=True, limit=200)
    except Exception:
        # 记忆检索属于增强能力，任何 DB 异常都不应影响主流程
        return ('', '')
    if not items:
        return ('', '')

    tokens = tokenize_query(prompt)
    ranked = []
    for item in items:
        # 双保险：即使 DB 侧漏回禁用项也不注入
        if not _field(item, 'enabled', True):
            continue
        scope = str(_field(item, 'scope', 'global') or 'global')
        # 作用域适用性过滤：global 全适用，space/workspace 需精确匹配
        # （真实库行按 scope_id 回退读取归属，兼容假桩的显式属性）
        if scope == 'space':
            if not space_id or _scope_value(item, scope, 'space_id') != space_id:
                continue
        elif scope == 'workspace':
            if not workspace_dir or _scope_value(item, scope, 'workspace_dir') != workspace_dir:
                continue
        # 硬护栏：疑似凭据的记忆绝不进入上下文
        if contains_sensitive_secret(f"{_field(item, 'title', '') or ''}\n{_field(item, 'content', '') or ''}"):
            continue
        ranked.append((score_memory_item(item, tokens, space_id=space_id, workspace_dir=workspace_dir), item))

    if not ranked:
        return ('', '')

    # 得分降序，同分时按 id 稳定排序，保证指纹可复现
    ranked.sort(key=lambda pair: (-pair[0], str(_field(pair[1], 'id', '') or '')))

    lines = [_HEADER_TEXT]
    used = len(_HEADER_TEXT)
    selected_items = []
    for _score, item in ranked:
        if len(selected_items) >= max_items:
            break
        label = CATEGORY_LABELS.get(str(_field(item, 'category', 'fact') or 'fact'), '备忘')
        title_s = str(_field(item, 'title', '') or '').strip()
        content_flat = re.sub(r'\s+', ' ', str(_field(item, 'content', '') or '')).strip()
        if not title_s:
            title_s = content_flat[:20]
        prefix = f'- 【{label}】{title_s}：'
        full_line = prefix + content_flat
        if used + 1 + len(full_line) <= max_chars:
            line = full_line
        else:
            # 超预算：若剩余空间还能放下带省略号的精简片段则截断收尾，否则停止
            remain = max_chars - used - 1
            if remain - len(prefix) - len(_ELLIPSIS) >= 12:
                line = prefix + content_flat[:remain - len(prefix) - len(_ELLIPSIS)] + _ELLIPSIS
            else:
                break
        lines.append(line)
        used += 1 + len(line)
        selected_items.append({'category': str(_field(item, 'category', 'fact') or 'fact'),
                               'title': title_s,
                               'content': line[len(prefix):]})

    if len(lines) <= 1:
        return ('', '')

    block = '\n'.join(lines)
    fingerprint = memory_fingerprint(selected_items)

    if touch and selected_items:
        ids = [str(_field(item, 'id', '') or '') for item in
               [pair[1] for pair in ranked[:len(selected_items)]]]
        try:
            db.touch_user_memories(ids)
        except Exception:
            # 命中统计失败不影响记忆块返回
            pass
    return (block, fingerprint)


# ---------------------------------------------------------------------------
# 显式记忆提炼
# ---------------------------------------------------------------------------

# 逐行匹配的显式记忆触发句式：(正则, 分类提示或 None 表示自动推断)
_LINE_TRIGGERS = (
    (re.compile(r'^(?:请|帮我|麻烦|务必)?记住(?:[:：，,]|一下)?\s*(.+)$'), None),
    (re.compile(r'^以后(?:都|请|一律|务必|要|再)?\s*(.+)$'), 'rule'),
    (re.compile(r'^我的偏好(?:是|为)?[:：]?\s*(.+)$'), 'preference'),
    (re.compile(r'^我偏好[:：]?\s*(.+)$'), 'preference'),
    (re.compile(r'^我习惯(?:于)?[:：]?\s*(.+)$'), 'preference'),
    (re.compile(r'^remember that\s+(.+)$', re.IGNORECASE), None),
    (re.compile(r'^please remember(?: that)?[:，,]?\s*(.+)$', re.IGNORECASE), None),
    (re.compile(r'^from now on[,:：]?\s*(.+)$', re.IGNORECASE), 'rule'),
    (re.compile(r'^my preference is[: ]?\s*(.+)$', re.IGNORECASE), 'preference'),
    (re.compile(r'^always\s+(.+)$', re.IGNORECASE), 'rule'),
    (re.compile(r'^never\s+(.+)$', re.IGNORECASE), 'rule'),
)

# 自动归类关键词（按优先级顺序匹配）
_CATEGORY_KEYWORDS = (
    ('preference', re.compile(r'偏好|喜欢|不喜欢|讨厌|习惯|风格|prefer|preference|favorite', re.IGNORECASE)),
    ('rule', re.compile(r'以后|一律|必须|不要|别|禁止|规则|默认|always|never|rule', re.IGNORECASE)),
    ('project', re.compile(r'项目|上线|发布|截止|排期|里程碑|交付|需求|deadline|release', re.IGNORECASE)),
    ('fact', re.compile(r'我是|我们是|公司在|岗位|负责|工作|名字|叫', re.IGNORECASE)),
)

# 内容尾部需要剥离的标点
_TRAIL_PUNCT_RE = re.compile(r'[\s。．.！!？?；;，,、]+$')
# 提炼标题时按分句切分
_TITLE_SPLIT_RE = re.compile(r'[。．.!！?？;；\n，,、]')
# 去重比对用的文本归一化（去空白与标点、转小写）
_NORM_RE = re.compile(r'[\s\W_]+', re.UNICODE)


def _infer_category(content: str, hint: str | None) -> str:
    """推断记忆分类：优先使用触发句式提示，否则按关键词优先级匹配。"""
    if hint in VALID_CATEGORIES:
        return hint
    for category, pattern in _CATEGORY_KEYWORDS:
        if pattern.search(content):
            return category
    return 'fact'


def _make_title(content: str) -> str:
    """从内容生成简洁标题：取第一个分句，最长 28 字（超出截断加省略号）。"""
    segment = _TITLE_SPLIT_RE.split(content.strip())[0].strip() if content.strip() else ''
    if len(segment) < 2:
        segment = content.strip()
    if len(segment) > 28:
        segment = segment[:27] + _ELLIPSIS
    return segment


def extract_explicit_memories(user_text: str) -> list[dict]:
    """从用户输入中提炼显式长期记忆，返回记忆载荷列表。

    识别「记住：… / 请记住… / 以后都… / 我的偏好是… / Remember that …」
    等明确语句；命中敏感凭据护栏的行直接丢弃，绝不外泄。
    """
    results: list[dict] = []
    if not user_text:
        return results
    for raw_line in user_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        for pattern, hint in _LINE_TRIGGERS:
            match = pattern.match(line)
            if not match:
                continue
            content = _TRAIL_PUNCT_RE.sub('', match.group(1).strip())
            if len(content) < MIN_EXTRACT_CHARS:
                break  # 触发了句式但内容过短，视为噪音
            # 硬护栏：疑似凭据绝不进入长期记忆
            if contains_sensitive_secret(content):
                break
            category = _infer_category(content, hint)
            results.append({
                'category': category,
                'title': _make_title(content),
                'content': content,
                'source': 'explicit',
            })
            break  # 每行只提炼一条，避免重复触发
    return results


def _norm_text(text: str) -> str:
    """去空白/标点并转小写，用于相似度归一化比对。"""
    return _NORM_RE.sub('', (text or '').lower())


def _find_similar(existing_items, content: str, title: str):
    """在已有记忆中查找相似项：归一化相似比达阈值或标题完全一致。"""
    norm_content = _norm_text(content)
    norm_title = _norm_text(title)
    if not norm_content:
        return None
    for item in existing_items:
        item_content = _norm_text(str(_field(item, 'content', '') or ''))
        item_title = _norm_text(str(_field(item, 'title', '') or ''))
        if item_title and norm_title and item_title == norm_title:
            return item
        if item_content:
            ratio = difflib.SequenceMatcher(None, norm_content, item_content).ratio()
            if ratio >= SIMILARITY_THRESHOLD:
                return item
    return None


def capture_explicit_memories(db, user_text: str, *, thread_id: str = '',
                              space_id: str = '', workspace_dir: str = '') -> list[dict]:
    """提炼并落库显式记忆，返回本次新增/更新的记忆载荷列表。

    - 作用域判定：给了 workspace_dir 记 workspace，给了 space_id 记 space，
      否则记 global；
    - 相似内容已存在时更新既有记忆（防重复堆积），否则新建；
    - thread_id 仅作为调用方上下文保留，不参与落库。
    """
    extracted = extract_explicit_memories(user_text)
    if not extracted or db is None:
        return []

    if workspace_dir:
        scope = 'workspace'
    elif space_id:
        scope = 'space'
    else:
        scope = 'global'

    try:
        existing = _list_memories(db, enabled_only=False, limit=200)
    except Exception:
        existing = []

    results = []
    for payload in extracted:
        normalized = normalize_memory_payload({
            'scope': scope,
            'space_id': space_id,
            'workspace_dir': workspace_dir,
            'category': payload['category'],
            'title': payload['title'],
            'content': payload['content'],
            'pinned': False,
            'confidence': 1.0,
        })
        duplicate = _find_similar(existing, normalized['content'], normalized['title'])
        if duplicate is not None:
            dup_id = str(_field(duplicate, 'id', '') or '')
            updater = getattr(db, 'update_user_memory', None)
            if callable(updater) and dup_id:
                updater(dup_id, title=normalized['title'], content=normalized['content'])
                # 同步本地缓存，避免同批次内对同一记忆重复更新
                if isinstance(duplicate, dict):
                    duplicate['title'] = normalized['title']
                    duplicate['content'] = normalized['content']
                results.append({**normalized, 'id': dup_id, 'action': 'updated'})
            else:
                # DB 侧无更新接口时回退为新建
                created = _create_memory(db, normalized)
                existing.append(created)
                results.append({**normalized, 'id': str(_field(created, 'id', '') or ''), 'action': 'created'})
        else:
            created = _create_memory(db, normalized, source_thread_id=thread_id)
            existing.append(created)
            results.append({**normalized, 'id': str(_field(created, 'id', '') or ''), 'action': 'created'})
    return results


# ---------------------------------------------------------------------------
# 载荷校验
# ---------------------------------------------------------------------------

def normalize_memory_payload(data: dict) -> dict:
    """校验并归一化记忆载荷，非法输入抛 ValueError。

    - scope 缺省为 global，但出现非法值直接拒绝；
    - category 出现非法值直接拒绝；
    - 内容为空、或命中敏感凭据护栏的一律拒绝；
    - title 缺省时从内容自动提炼，超长截断；content 超长截断；
    - confidence 夹取到 0~1，pinned/enabled 强制布尔。
    """
    if not isinstance(data, dict):
        raise ValueError('记忆载荷必须是 dict')

    scope = str(data.get('scope') or 'global').strip()
    if scope not in VALID_SCOPES:
        raise ValueError(f'非法 scope：{scope}')

    category = str(data.get('category') or 'fact').strip()
    if category not in VALID_CATEGORIES:
        raise ValueError(f'非法 category：{category}')

    content = str(data.get('content') or '').strip()
    if not content:
        raise ValueError('记忆内容不能为空')
    if contains_sensitive_secret(content) or contains_sensitive_secret(str(data.get('title') or '')):
        raise ValueError('记忆内容疑似包含敏感凭据，已拒绝写入')

    content = re.sub(r'\s+', ' ', content)
    if len(content) > MAX_CONTENT_CHARS:
        content = content[:MAX_CONTENT_CHARS - len(_ELLIPSIS)] + _ELLIPSIS

    title = str(data.get('title') or '').strip()
    if not title:
        title = _make_title(content)
    if len(title) > MAX_TITLE_CHARS:
        title = title[:MAX_TITLE_CHARS - len(_ELLIPSIS)] + _ELLIPSIS

    try:
        confidence = float(data.get('confidence', 1.0))
    except (TypeError, ValueError):
        confidence = 1.0
    confidence = min(1.0, max(0.0, confidence))

    return {
        'scope': scope,
        'space_id': str(data.get('space_id') or '').strip(),
        'workspace_dir': str(data.get('workspace_dir') or '').strip(),
        'category': category,
        'title': title,
        'content': content,
        'pinned': bool(data.get('pinned', False)),
        'enabled': bool(data.get('enabled', True)),
        'confidence': confidence,
    }
