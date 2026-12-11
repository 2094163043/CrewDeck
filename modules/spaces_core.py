"""动态项目空间引擎（Meta Muse Spaces）。

一句话目标快速生成开箱即用的结构化项目空间：
- normalize_card_data：按 card_type 严格白名单规范化卡片结构化字段，
  剥离任何 HTML/script/iframe 注入与脏数据，卡片零任意脚本执行；
- SpacesManager.create_space_from_goal：依据目标关键词自动装配
  状态总览卡 + 关键待办清单卡 + 动态进展流/监控卡（2~3 张初始卡片）；
- get_space_detail：聚合空间、卡片、会话、记忆、触发器与待审批数；
- update_or_upsert_watch_card：事件触发器巡检发现变化时自动刷新监控卡；
- toggle_checklist_item：前端直接勾选清单卡片项；
- build_space_context_prefix：会话归属空间时生成简洁上下文前缀（<=600 字）。

统一使用受控图标/色板白名单（compass/blue 等），严禁系统彩色 Emoji。
本模块通过鸭子类型调用 modules/db.py 的真实空间契约方法（create_space /
get_space / create_space_card / list_space_cards / update_space_card /
bind_thread_to_space / list_thread_space_ids 等），不修改 db.py。
"""
from __future__ import annotations

import re
import threading
import time
from typing import Any, Callable

# 受控图标白名单：空间标识只允许这些语义图标（由前端映射渲染，零 Emoji）。
ALLOWED_ICONS = (
    'compass', 'folder', 'sparkles', 'radar', 'briefcase',
    'book', 'shield', 'inbox', 'globe', 'clock',
)

# 受控色板白名单：色 token 由前端映射为主题色，杜绝任意颜色注入。
ALLOWED_COLORS = ('blue', 'teal', 'amber', 'rose', 'slate', 'violet')

# 卡片类型白名单：每种类型有独立的结构化字段规范。
ALLOWED_CARD_TYPES = (
    'status', 'metrics', 'checklist', 'feed', 'digest', 'web_watch',
)

# 各卡片类型的条目数上限，防止超大卡片数据。
_CARD_MAX_ITEMS = {
    'metrics': 12,
    'checklist': 30,
    'feed': 30,
    'digest': 10,  # highlights 上限
}

# 文本字段默认截断长度。
_TEXT_MAX_LEN = 300

# 监控卡 URL 字段截断长度。
_URL_MAX_LEN = 500

# feed 卡片允许的级别白名单。
_FEED_LEVELS = ('info', 'success', 'warn', 'error')

# 空间上下文前缀的最大字符数。
_CONTEXT_PREFIX_MAX_CHARS = 600

# 剥离 HTML 标签的正则（防 script/iframe/任意标签注入）。
_HTML_TAG_RE = re.compile(r'<[^>]*>')

# 目标关键词 -> 初始第三张卡类型（监控类目标用 web_watch，其余用 feed）。
_WATCH_GOAL_KEYWORDS = ('监控', '巡检', '盯', 'watch', '监视', '变化', '雷达')


def clean_text(value: Any, max_len: int = _TEXT_MAX_LEN) -> str:
    """文本清洗：转字符串、剥离全部 HTML 标签、截断到上限。"""
    text = str(value) if value is not None else ''
    text = _HTML_TAG_RE.sub('', text)
    return text.strip()[:max_len]


def normalize_card_data(card_type: str, data: dict | None) -> dict:
    """按 card_type 白名单规范化卡片结构化数据（防注入与脏数据）。

    - 非白名单 card_type 直接抛 ValueError；
    - 只保留该类型白名单内的字段，多余字段一律丢弃；
    - 所有文本字段剥离 HTML 标签并截断；数值字段安全转型；
    - data 非法（None/非 dict）按空结构处理。
    """
    if card_type not in ALLOWED_CARD_TYPES:
        raise ValueError(f'非法卡片类型：{card_type!r}（白名单：{ALLOWED_CARD_TYPES}）')
    data = data if isinstance(data, dict) else {}
    max_items = _CARD_MAX_ITEMS.get(card_type, 10)

    if card_type == 'status':
        return {
            'state': clean_text(data.get('state'), 30) or '进行中',
            'summary': clean_text(data.get('summary')),
            'next_step': clean_text(data.get('next_step')),
        }
    if card_type == 'metrics':
        raw_items = data.get('items') if isinstance(data.get('items'), list) else []
        items = []
        for raw in raw_items[:max_items]:
            if not isinstance(raw, dict):
                continue
            items.append({
                'label': clean_text(raw.get('label'), 60),
                'value': _safe_number(raw.get('value')),
                'delta': _safe_number(raw.get('delta')),
            })
        return {'items': items}
    if card_type == 'checklist':
        raw_items = data.get('items') if isinstance(data.get('items'), list) else []
        items = []
        for raw in raw_items[:max_items]:
            if not isinstance(raw, dict):
                continue
            items.append({
                'id': clean_text(raw.get('id'), 60),
                'text': clean_text(raw.get('text'), 200),
                'done': bool(raw.get('done')),
            })
        return {'items': items}
    if card_type == 'feed':
        raw_items = data.get('items') if isinstance(data.get('items'), list) else []
        items = []
        for raw in raw_items[:max_items]:
            if not isinstance(raw, dict):
                continue
            level = clean_text(raw.get('level'), 10)
            items.append({
                'time': clean_text(raw.get('time'), 40),
                'title': clean_text(raw.get('title'), 120),
                'detail': clean_text(raw.get('detail')),
                'level': level if level in _FEED_LEVELS else 'info',
            })
        return {'items': items}
    if card_type == 'digest':
        raw_highlights = data.get('highlights') if isinstance(data.get('highlights'), list) else []
        highlights = [clean_text(item, 200) for item in raw_highlights[:max_items]]
        highlights = [item for item in highlights if item]
        return {'summary': clean_text(data.get('summary')), 'highlights': highlights}
    # web_watch：监控卡，字段为 url/status/last_change/excerpt。
    return {
        'url': clean_text(data.get('url'), _URL_MAX_LEN),
        'status': clean_text(data.get('status'), 60) or '未配置',
        'last_change': clean_text(data.get('last_change'), 120),
        'excerpt': clean_text(data.get('excerpt'), 500),
    }


def _safe_number(value: Any) -> Any:
    """数值安全转型：可转 float 的转 float，其余保留清洗后的字符串。"""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value
    try:
        return float(str(value))
    except (TypeError, ValueError):
        return clean_text(value, 60)


class SpacesManager:
    """动态项目空间管理器：空间创建 / 聚合视图 / 动态卡片 / 会话上下文。"""

    def __init__(
        self,
        db: Any,
        *,
        broadcast_fn: Callable[[dict], Any] | None = None,
    ) -> None:
        self.db = db
        self.broadcast_fn = broadcast_fn
        # 进程内锁：串行化卡片勾选与监控卡刷新，避免并发写丢更新。
        self._lock = threading.RLock()

    def _broadcast(self, event: dict) -> None:
        """广播 WS 事件；广播失败不阻断主流程。"""
        if self.broadcast_fn is None:
            return
        try:
            self.broadcast_fn(event)
        except Exception:
            pass

    # ------------------------------------------------------------------
    # 空间创建
    # ------------------------------------------------------------------
    def create_space_from_goal(
        self,
        name: str,
        goal: str = '',
        *,
        icon: str = 'compass',
        color_token: str = 'blue',
        description: str = '',
        workspace_dir: str = '',
        default_engine: str = '',
        default_model: str = '',
    ) -> dict:
        """一句话目标快速创建空间，并自动装配 2~3 张初始结构化卡片。

        初始卡片装配策略：
        - 状态总览卡（status）+ 关键待办清单卡（checklist）固定装配；
        - 第三张卡按目标关键词选择：命中监控类关键词（监控/巡检/watch 等）
          装配 web_watch 监控卡，否则装配 feed 动态进展流卡。
        非法 icon/color 一律回退到白名单默认值，保证受控标识。
        """
        if icon not in ALLOWED_ICONS:
            icon = 'compass'
        if color_token not in ALLOWED_COLORS:
            color_token = 'blue'
        goal_text = clean_text(goal, 500)
        space = self.db.create_space(
            name=clean_text(name, 80),
            goal=goal_text,
            icon=icon,
            color_token=color_token,
            description=clean_text(description, 300),
            workspace_dir=clean_text(workspace_dir, 300),
            default_engine=clean_text(default_engine, 60),
            default_model=clean_text(default_model, 120),
        )
        space_id = str(space.get('id') or '')
        # 卡片一：状态总览卡（置顶）。
        self.db.create_space_card(space_id, '状态总览', card_type='status', pinned=True, sort_order=0, data=normalize_card_data('status', {
            'state': '进行中',
            'summary': goal_text or '空间已创建，等待首次更新。',
            'next_step': '确认目标与关键结果，推进首项待办。',
        }))
        # 卡片二：关键待办清单卡。
        self.db.create_space_card(space_id, '关键待办', card_type='checklist', pinned=False, sort_order=1, data=normalize_card_data('checklist', {
            'items': [
                {'id': 'todo-1', 'text': '明确空间目标与验收标准', 'done': False},
                {'id': 'todo-2', 'text': '梳理当前进展与阻塞点', 'done': False},
                {'id': 'todo-3', 'text': '规划并执行下一步行动', 'done': False},
            ],
        }))
        # 卡片三：按目标关键词选择监控卡或动态进展流卡。
        lowered = goal_text.lower()
        if any(keyword in lowered or keyword in goal_text for keyword in _WATCH_GOAL_KEYWORDS):
            self.db.create_space_card(space_id, '动态监控看板', card_type='web_watch', pinned=False, sort_order=2, data=normalize_card_data('web_watch', {
                'status': '待配置监控目标',
                'last_change': '',
                'excerpt': '填入监控地址后，事件触发器会自动巡检并刷新本卡。',
            }))
        else:
            self.db.create_space_card(space_id, '动态进展流', card_type='feed', pinned=False, sort_order=2, data=normalize_card_data('feed', {
                'items': [{
                    'time': '',
                    'title': '空间已创建',
                    'detail': goal_text or '从这里开始记录项目动态。',
                    'level': 'info',
                }],
            }))
        self._broadcast({'type': 'space_update', 'space_id': space_id, 'action': 'created'})
        return space

    # ------------------------------------------------------------------
    # 聚合视图
    # ------------------------------------------------------------------
    def get_space_detail(self, space_id: str) -> dict | None:
        """聚合空间详情：space / cards / threads / memories / triggers / pending_approvals。

        空间不存在时返回 None；各子域查询失败按空值兜底，不阻断整体视图。
        """
        space = self.db.get_space(space_id)
        if not space:
            return None
        cards = self.db.list_space_cards(space_id)
        # 会话摘要：按空间归属的会话 id 列表逐个取线程概要。
        threads = []
        for thread_id in self.db.list_space_thread_ids(space_id):
            thread = self.db.get_thread(thread_id) or {}
            threads.append({
                'thread_id': thread_id,
                'title': thread.get('title') or thread_id,
                'updated_at': thread.get('updated_at') or '',
            })
        memories = self.db.list_user_memories(scope='space', scope_id=space_id)
        triggers = self.db.list_event_triggers(space_id=space_id)
        pending_approvals = self.db.count_pending_action_approvals(space_id=space_id)
        return {
            'space': space,
            'cards': cards,
            'threads': threads,
            'memories': memories,
            'triggers': triggers,
            'pending_approvals': pending_approvals,
        }

    def list_spaces_with_summary(self) -> list[dict]:
        """列出全部空间并附带侧栏聚合计数（card_count / thread_count / pending_approvals）。

        供前端侧栏一次性渲染：每个 space 字典上追加三个计数字段，
        任一子域查询失败按 0 兜底，不阻断整体列表。
        """
        summary: list[dict] = []
        for space in self.db.list_spaces():
            space_id = str(space.get('id') or '')
            try:
                card_count = len(self.db.list_space_cards(space_id))
            except Exception:
                card_count = 0
            try:
                thread_count = len(self.db.list_space_thread_ids(space_id))
            except Exception:
                thread_count = 0
            try:
                pending = int(self.db.count_pending_action_approvals(space_id=space_id))
            except Exception:
                pending = 0
            item = dict(space)
            item['card_count'] = card_count
            item['thread_count'] = thread_count
            item['pending_approvals'] = pending
            summary.append(item)
        return summary

    # ------------------------------------------------------------------
    # 动态监控卡与清单卡
    # ------------------------------------------------------------------
    def update_or_upsert_watch_card(
        self,
        space_id: str,
        trigger_id: str,
        title: str,
        watch_data: dict,
    ) -> dict:
        """事件触发器巡检出变化时自动刷新（或新建）Space 的 web_watch 卡。

        通过 list_space_cards 按 refresh_source='trigger' 且
        refresh_ref_id==trigger_id 查找现有监控卡：存在则原位
        update_space_card，不存在则 create_space_card 新建。
        watch_data 经白名单规范化后落卡，并广播 WS 通知前端刷新。
        """
        data = normalize_card_data('web_watch', watch_data)
        data['trigger_id'] = clean_text(trigger_id, 60)
        trig_id = clean_text(trigger_id, 60)
        title_text = clean_text(title, 120) or '动态监控看板'
        # 按触发器引用定位现有监控卡（db 以 refresh_source/refresh_ref_id 记录归属）。
        existing = None
        for card in self.db.list_space_cards(space_id):
            if card.get('refresh_source') == 'trigger' and \
                    card.get('refresh_ref_id') == trig_id:
                existing = card
                break
        if existing is not None:
            # 原位更新：不新增卡片，刷新标题/数据与最近刷新时间。
            card = self.db.update_space_card(
                str(existing.get('id') or ''),
                title=title_text,
                data=data,
                refresh_source='trigger',
                refresh_ref_id=trig_id,
                last_refreshed_at=time.time(),
            )
        else:
            card = self.db.create_space_card(
                space_id,
                title_text,
                card_type='web_watch',
                data=data,
                refresh_source='trigger',
                refresh_ref_id=trig_id,
            )
        self._broadcast({'type': 'space_card_update', 'space_id': space_id, 'card': card})
        return card

    def toggle_checklist_item(self, card_id: str, item_id: str, done: bool) -> dict | None:
        """勾选/取消勾选清单卡片项；卡片不存在或类型不符返回 None。

        直接改写卡内 items 中对应项的 done 字段并广播 WS。
        """
        with self._lock:
            card = self.db.get_space_card(card_id)
            if not card or card.get('card_type') != 'checklist':
                return None
            data = card.get('data') if isinstance(card.get('data'), dict) else {}
            items = data.get('items') if isinstance(data.get('items'), list) else []
            hit = False
            new_items = []
            for item in items:
                if isinstance(item, dict) and item.get('id') == item_id:
                    item = dict(item)
                    item['done'] = bool(done)
                    hit = True
                new_items.append(item)
            if not hit:
                return None
            new_data = normalize_card_data('checklist', {'items': new_items})
            updated = self.db.update_space_card(card_id, data=new_data)
            self._broadcast({
                'type': 'space_card_update',
                'space_id': str(card.get('space_id') or ''),
                'card': updated,
            })
            return updated

    # ------------------------------------------------------------------
    # 会话上下文前缀
    # ------------------------------------------------------------------
    def build_space_context_prefix(self, thread_id: str) -> str:
        """会话归属空间时生成简洁上下文前缀（<=600 字），未归属返回空串。

        内容包含：空间名称与目标、置顶状态卡片的当前状态/摘要/下一步。
        """
        thread = self.db.get_thread(thread_id) or {}
        # 真实库中会话与空间的绑定关系在 space_threads 表，通过
        # list_thread_space_ids 反查；取绑定时间最早的第一个空间。
        space_ids = self.db.list_thread_space_ids(thread_id)
        space_id = str(space_ids[0]) if space_ids else str(thread.get('space_id') or '')
        if not space_id:
            return ''
        space = self.db.get_space(space_id)
        if not space:
            return ''
        lines = [
            f'【当前空间】{clean_text(space.get("name"), 40)}'
            f'｜目标：{clean_text(space.get("goal"), 200)}',
        ]
        # 置顶状态卡片：取第一张 status 类型卡片作为当前状态摘要。
        for card in self.db.list_space_cards(space_id):
            if card.get('card_type') != 'status':
                continue
            data = card.get('data') if isinstance(card.get('data'), dict) else {}
            state = clean_text(data.get('state'), 30)
            summary = clean_text(data.get('summary'), 200)
            next_step = clean_text(data.get('next_step'), 120)
            lines.append(f'【空间状态】{state}｜{summary}｜下一步：{next_step}')
            break
        prefix = '\n'.join(lines)
        if len(prefix) > _CONTEXT_PREFIX_MAX_CHARS:
            prefix = prefix[:_CONTEXT_PREFIX_MAX_CHARS] + '…'
        return prefix
