"""斜杠命令目录、运行时发现及压缩分流。"""
import asyncio
import json
import os
import re
import stat
import time
from functools import lru_cache
from pathlib import Path

from fastapi import HTTPException

from . import compaction_reader, engine_accounts as ea
from . import cli_platform
from .config import HOME_DIR, ENGINE_SPECS
import yaml
from .context_bridge import compact_history


WEB = 'model effort diff rules agents worktree dots delegate auto plan sub usage context new resume rename copy export theme help learn version'
# 官方上游命令基线：顺序必须与上游 available_commands_update 保持一致。
UPSTREAM_COMMANDS = {
    'agy': [('goal', 'native'), ('compact', 'native'), ('schedule', 'native'), ('browser', 'native'),
            ('plan', 'native'), ('grill-me', 'native'), ('teamwork', 'native'), ('learn', 'native'),
            ('boost', 'native'), ('agy-customizations', 'skill'), ('antigravity-guide', 'skill'),
            ('run-workflow', 'skill'), ('swarm', 'native')],
    'codex': [('init', 'native'), ('review', 'native'), ('compact', 'native'), ('goal', 'native')],
    'claude': [('init', 'native'), ('review', 'native'), ('compact', 'native'), ('goal', 'native')],
    'workbuddy': [('init', 'native'), ('security-review', 'native'), ('compact', 'native'), ('goal', 'native')],
    'kimi': [('yolo', 'native'), ('auto', 'native'), ('permission', 'native'), ('settings', 'native'),
            ('plan', 'native'), ('swarm', 'native'), ('tower', 'native'), ('model', 'native'),
            ('secondary-model', 'native'), ('effort', 'native'), ('provider', 'native'), ('btw', 'native'),
            ('help', 'native'), ('find', 'native'), ('new', 'native'), ('clear', 'native'),
            ('sessions', 'native'), ('worktree', 'native'), ('tasks', 'native'), ('mcp', 'native'),
            ('plugins', 'native'), ('add-dir', 'native'), ('lab', 'native'), ('reload', 'native'),
            ('reload-tui', 'native'), ('compact', 'native'), ('goal', 'native'), ('init', 'native'),
            ('fork', 'native'), ('title', 'native'), ('usage', 'native'), ('status', 'native'),
            ('workspace', 'native'), ('feedback', 'native'), ('undo', 'native'), ('editor', 'native'),
            ('theme', 'native'), ('logout', 'native'), ('login', 'native'), ('export-md', 'native'),
            ('export-debug-zip', 'native'), ('import-sessions', 'native'), ('copy', 'native'),
            ('web', 'native'), ('desktop', 'native'), ('remote-control', 'native'), ('exit', 'native'),
            ('version', 'native')],
    'droid': [('review', 'native'), ('compact', 'native')],
    'pi': [], 'deepseek': [], 'muse': [], 'openclaw': [],
}
UPSTREAM_ZH_DESCRIPTIONS = {
    'goal': '持续执行，直到指定目标完全达成。',
    'compact': '立即压缩当前会话（总结历史内容以释放上下文窗口）。',
    'schedule': '按周期计划或一次性定时执行指令。',
    'browser': '调用浏览器智能体处理网页任务。',
    'plan': '执行任务前先制定详细计划。',
    'grill-me': '通过交互式问答对齐方案细节。',
    'teamwork': '调用多智能体协作团队自主完成大型项目。',
    'learn': '总结近期经验或修正项，沉淀为可复用的技能或规则。',
    'boost': '调用 Boost 多智能体编排器深度处理复杂任务。',
    'agy-customizations': '加载 Antigravity 定制系统参考指南（规则、技能、插件、Hooks 与 MCP）。',
    'antigravity-guide': '查询 Google Antigravity（CLI、桌面端、IDE 与 SDK）官方使用与配置指南。',
    'run-workflow': '编写并运行编排多智能体并行与流水线任务的 Python 工作流脚本。',
    'swarm': '启动多智能体集群在共享消息板上并行协作与交叉核验。',
    'init': '初始化工作区 AGENTS.md 协作规则说明。',
    'review': '调用上游代码审查器检查当前工作区改动。',
    'security-review': '审查当前工作区代码的安全隐患。',
    'yolo': '按需询问：常规编辑与命令自动执行，风险操作、提问与计划仍会确认。',
    'auto': '永不询问：全部自动执行，仅计划模式中的计划等待审核。',
    'permission': '选择权限模式。',
    'settings': '打开终端界面设置。',
    'swarm': '切换集群模式，或以集群模式执行单个任务。',
    'tower': '查看 Tower 状态、切换 Tower 模式或指定基础分支启用。',
    'model': '切换大语言模型。',
    'secondary-model': '配置子智能体使用的次要模型。',
    'effort': '切换思考强度。',
    'provider': '管理 AI 提供商（添加、删除或刷新）。',
    'btw': '向分叉的侧边智能体提问。',
    'help': '显示可用命令与快捷键。',
    'find': '搜索会话内容。',
    'new': '在当前环境开始新会话。',
    'clear': '开始新会话（new 的别名）。',
    'sessions': '浏览并恢复历史会话。',
    'worktree': '打开、创建或删除当前仓库的 worktree。',
    'tasks': '浏览后台任务与运行中的前台智能体。',
    'mcp': '显示 MCP 服务器状态。',
    'plugins': '管理插件。',
    'add-dir': '添加或列出额外工作区目录。',
    'lab': '打开实验室管理 Beta 与实验功能。',
    'reload': '重新加载会话并应用 config.toml 与 tui.toml 设置。',
    'reload-tui': '仅重新加载 tui.toml 界面设置。',
    'title': '设置或显示会话标题。',
    'usage': '显示会话 Token、上下文窗口与套餐配额。',
    'status': '显示当前会话与运行时状态。',
    'workspace': '切换个人或企业工作区。',
    'feedback': '发送反馈帮助改进 CLI。',
    'undo': '撤回最近一次提问。',
    'editor': '设置 Ctrl-G 使用的外部编辑器。',
    'theme': '设置终端界面主题。',
    'logout': '退出已配置的提供商。',
    'login': '选择平台并完成认证。',
    'export-md': '将当前会话导出为 Markdown 文件。',
    'export-debug-zip': '将当前会话导出为调试 ZIP 压缩包。',
    'import-sessions': '导入近期 Claude Code 与 Codex 会话。',
    'copy': '复制最近一条助手消息。',
    'web': '启动新服务器并在 Web 界面打开当前会话。',
    'desktop': '在浏览器中打开桌面应用页面。',
    'remote-control': '通过远程控制打开当前会话。',
    'exit': '退出应用。',
    'version': '显示版本信息。',
}
# 兼容旧调用方；目录与直通判断只使用 UPSTREAM_COMMANDS。
NATIVE = {driver: ' '.join(name for name, _ in rows) for driver, rows in UPSTREAM_COMMANDS.items()}
TERMINAL = dict(codex='logout keymap', claude='login logout terminal-setup tui', kimi='editor logout',
                agy='keybindings logout', workbuddy='login logout terminal-setup', droid='vim tui login logout terminal-setup', muse='login logout')
LAYOUT = dict(codex=('.codex/skills .codex/prompts .agents/skills', '.codex/skills .agents/skills'),
              claude=('.claude/commands .claude/skills .agents/skills', '.claude/commands .claude/skills'),
              agy=('.gemini/antigravity-cli/skills .gemini/antigravity-cli/commands', '.agent/skills .gemini/skills'),
              kimi=('.kimi-code/skills .kimi/skills .agents/skills', '.kimi-code/skills .kimi/skills'), workbuddy=('.codebuddy/commands .codebuddy/skills', '.codebuddy/commands .codebuddy/skills'),
              droid=('.factory/commands .factory/skills', '.factory/commands'), muse=('.agents/skills', '.agents/skills'),
              deepseek=('.dsh/skills', '.dsh/skills .agents/skills'))
VALID = re.compile(r'[a-zA-Z0-9][\w:-]{0,95}\Z')
TERMINAL.update(pi='login logout settings', openclaw='config', deepseek='login logout')
LAYOUT['pi'] = ('.pi/agent/skills', '.pi/skills')
_runtime = {}
DESCRIPTIONS = dict(UPSTREAM_ZH_DESCRIPTIONS)
# 引擎专属的中文对等释义避免把不同上游的同名命令描述混用。
DESCRIPTIONS_BY_ENGINE = {driver: dict(UPSTREAM_ZH_DESCRIPTIONS) for driver in UPSTREAM_COMMANDS}
DESCRIPTIONS_BY_ENGINE['claude'].update(init='初始化项目 CLAUDE.md 协作引导文件。', review='审查当前分支或工作区的代码变更。')
DESCRIPTIONS_BY_ENGINE['workbuddy'].update(init='初始化当前项目协作配置。')
DESCRIPTIONS_BY_ENGINE['kimi'].update(init='分析代码库并生成 AGENTS.md。')
DESCRIPTIONS_BY_ENGINE['droid'].update(review='审查当前工作区的代码变更。')
# 手动输入时可直达上游的 CLI 面板命令，不把这些面板命令展示为 ACP 菜单项。
CLI_DIRECT_COMMANDS = {
    'agy': frozenset('plugin changelog credits skills agents usage model effort'.split()),
    'codex': frozenset('model approval logout mcp status'.split()),
    'claude': frozenset('model permissions mcp login logout terminal-setup vim help cost status'.split()),
    'workbuddy': frozenset('model permissions login logout terminal-setup help status'.split()),
    'kimi': frozenset('yes config providers thinking task experiments experimental rename disconnect export install-desktop logout rc quit q h ?'.split()),
    'droid': frozenset('model vim tui login logout terminal-setup help status'.split()),
    'pi': frozenset('model settings login logout help status'.split()),
    'deepseek': frozenset('model login logout help status'.split()),
    'muse': frozenset('model login logout help status'.split()),
    'openclaw': frozenset('config help status'.split()),
}
# 识别上游常见英文默认描述；自定义描述（包括技能说明）始终原样保留。
_EN_DEFAULT_HINTS = {
    'goal': re.compile(r'\b(goal|keep (working|going)|continue)\b', re.I),
    'compact': re.compile(r'\b(compact|compaction|summari[sz]e)\b', re.I),
    'review': re.compile(r'\breview\b', re.I),
    'security-review': re.compile(r'\b(security|review)\b', re.I),
    'init': re.compile(r'\b(init|initialize|initialise|agents\.md|claude\.md)\b', re.I),
    'plan': re.compile(r'\bplan\b', re.I), 'grill-me': re.compile(r'\b(grill|question|interview)\b', re.I),
    'teamwork': re.compile(r'\b(team|multi.?agent|collaborat)', re.I), 'learn': re.compile(r'\blearn\b', re.I),
    'boost': re.compile(r'\bboost\b', re.I), 'browser': re.compile(r'\bbrowser\b', re.I),
    'schedule': re.compile(r'\bschedul', re.I), 'swarm': re.compile(r'\bswarm\b', re.I),
    'agy-customizations': re.compile(r'\b(customi[sz]|antigravity)\b', re.I),
    'antigravity-guide': re.compile(r'\b(antigravity|guide)\b', re.I),
    'run-workflow': re.compile(r'\bworkflow', re.I),
}
_probe_tasks = {}
ALIASES = {'usage':['/quota','/status'], 'new':['/clear']}
INTERACTIVE = 'hooks mcp settings config statusline permissions feedback fork'
# 受信任的外部技能目录：技能名 -> 相对 HOME_DIR 的目录路径；默认保留 WPS/kdocs 技能兼容。
DEFAULT_EXTRA_SKILL_DIRS = {'kdocs': '.local/share/kdocs-skill'}
_EXTRA_SKILL_NAME_RE = re.compile(r'[A-Za-z0-9._-]{1,64}\Z')
# 运行时通过 set_extra_skill_dirs() 覆盖的扩展映射层。
_extra_skill_dirs_runtime: dict[str, str] = {}


def clear_slash_cache() -> None:
    """清理进程内运行时与文件扫描缓存。"""
    _runtime.clear()
    # 两个扫描函数均可能被测试或运行时替换，仅清理真实存在的缓存接口。
    clear_scan = getattr(_scan, "cache_clear", None)
    if callable(clear_scan):
        clear_scan()
    clear_plugin_scan = getattr(_plugin_skill_files, "cache_clear", None)
    if callable(clear_plugin_scan):
        clear_plugin_scan()


def _normalize_extra_skill_name(name) -> str:
    """校验外部技能名，只允许字母数字与 ._-，长度 1~64。"""
    text = str(name or '').strip()
    return text if _EXTRA_SKILL_NAME_RE.fullmatch(text) else ''


def _normalize_extra_skill_rel(value) -> str:
    """把外部技能目录规范为相对 HOME_DIR 的安全相对路径；拒绝绝对路径、盘符、..、空段与根目录。"""
    if not isinstance(value, str):
        return ''
    text = value.strip().replace('\\', '/')
    if not text or '\x00' in text or text.startswith('/') or re.match(r'^[A-Za-z]:', text):
        return ''
    parts = text.rstrip('/').split('/')
    if not parts or any(part in ('', '.', '..') for part in parts):
        return ''
    return '/'.join(parts)


def _validated_extra_skill_dirs(mapping) -> dict[str, str]:
    """严格校验外部技能目录映射，任何非法条目都拒绝。"""
    if not isinstance(mapping, dict):
        raise ValueError('外部技能目录映射必须是 {技能名: 相对路径} 对象')
    result = {}
    for name, value in mapping.items():
        skill = _normalize_extra_skill_name(name)
        target = _normalize_extra_skill_rel(value)
        if not skill or not target:
            raise ValueError(f'非法的外部技能目录映射：{name!r}')
        result[skill] = target
    return result


def _parse_extra_skill_env(raw) -> dict[str, str]:
    """解析环境变量 HUB_EXTRA_SKILL_DIRS（JSON 对象或 name=rel_path 逗号分隔），跳过非法条目。"""
    text = str(raw or '').strip()
    if not text:
        return {}
    if text.startswith('{'):
        try:
            data = json.loads(text)
        except (ValueError, RecursionError):
            return {}
        rows = data.items() if isinstance(data, dict) else ()
    else:
        rows = []
        for part in text.split(','):
            name, sep, value = part.partition('=')
            if sep:
                rows.append((name, value))
    mapping = {}
    for name, value in rows:
        skill = _normalize_extra_skill_name(name)
        target = _normalize_extra_skill_rel(value)
        if skill and target:
            mapping[skill] = target
    return mapping


def set_extra_skill_dirs(mapping) -> dict[str, str]:
    """覆盖运行时扩展的外部技能目录映射，非法条目会被拒绝且不影响已有映射。"""
    validated = _validated_extra_skill_dirs(mapping)
    _extra_skill_dirs_runtime.clear()
    _extra_skill_dirs_runtime.update(validated)
    return get_extra_skill_dirs()


def get_extra_skill_dirs() -> dict[str, str]:
    """返回当前生效的外部技能目录映射，优先级：默认 < 环境变量 < 运行时设置。"""
    merged = dict(DEFAULT_EXTRA_SKILL_DIRS)
    merged.update(_parse_extra_skill_env(os.environ.get('HUB_EXTRA_SKILL_DIRS', '')))
    merged.update(_extra_skill_dirs_runtime)
    return merged


def _trusted_extra_targets(mapping=None) -> dict[str, Path]:
    """解析受信任外部技能目标；解析后必须位于 HOME_DIR 内且不是 HOME_DIR 本身。"""
    base = Path(HOME_DIR)
    try:
        root = base.resolve()
    except (OSError, RuntimeError):
        return {}
    targets = {}
    for name, value in (get_extra_skill_dirs() if mapping is None else mapping).items():
        skill = _normalize_extra_skill_name(name)
        target = _normalize_extra_skill_rel(value)
        if not skill or not target:
            continue
        try:
            resolved = (base / target).resolve()
        except (OSError, RuntimeError):
            continue
        if resolved == root or not resolved.is_relative_to(root):
            continue
        targets[skill] = resolved
    return targets


def _is_trusted_skill_link(root, relative, name, resolved: Path) -> bool:
    """只放行解析后仍指向受信任外部技能目录的软链接。"""
    link = Path(root) / relative / name
    try:
        return link.is_symlink() and link.resolve() == resolved
    except (OSError, RuntimeError):
        return False


def _read_external_skill(target: Path) -> str | None:
    """在受信任外部技能目录内只读取顶层 SKILL.md，逐级 O_NOFOLLOW，绝不跟随软链。"""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = None
    try:
        fd = os.open('/', flags)
        for part in target.parts[1:]:
            if part == '..':
                return None
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        stream = os.fdopen(os.open('SKILL.md', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), 'rb')
        with stream:
            meta = os.fstat(stream.fileno())
            if not stat.S_ISREG(meta.st_mode):
                return None
            return stream.read(8192).decode(errors='replace')
    except OSError:
        return None
    finally:
        if fd is not None:
            os.close(fd)


def scope(db, engine, workspace):
    account = ea.active(db, engine)
    driver = 'claude' if engine == 'glm' else engine
    return engine, driver, str(ea.home(engine, account, HOME_DIR)), str(Path(workspace).absolute())


def item(name, source, execution, description='', *, driver=''):
    fallback = DESCRIPTIONS_BY_ENGINE.get(driver, DESCRIPTIONS).get(name, '')
    return dict(name='/'+name, aliases=list(ALIASES.get(name, [])), description=description or fallback, source=source, execution=execution,
                accepts_args=execution not in ('web_action', 'terminal_only'))


def _upstream_description(key, name, source, description):
    """仅把上游英文默认描述换成官方对等中文，其余说明保持原样。"""
    text = str(description or '').strip()
    default = not text or (text.isascii() and bool(_EN_DEFAULT_HINTS.get(name, re.compile(r'(?!)')).search(text)))
    if default:
        return DESCRIPTIONS_BY_ENGINE.get(key[1], DESCRIPTIONS).get(name, text)
    return text


def record_upstream(key, commands, *, replace_native=True):
    """按上游原顺序缓存原生命令与技能，latest 更新可完整替换旧菜单。"""
    if not key or not isinstance(commands, list):
        return
    previous = _runtime.get(key, (0, {}))[1]
    rows = {} if replace_native else dict(previous)
    for value in commands[:512]:
        if not isinstance(value, dict):
            continue
        name = str(value.get('name') or '').strip().lstrip('/')
        if not VALID.fullmatch(name) or (key[1] == 'agy' and name in ('swarm_monitor', 'swarm_pane')):
            continue
        source = 'skill' if value.get('source') == 'skill' else 'native'
        description = _upstream_description(key, name, source, value.get('description'))[:300]
        execution = 'native_compact' if name == 'compact' else (
            'native_rpc' if key[1] == 'codex' and name == 'review' else 'native_passthrough')
        rows[name] = item(name, source, execution, description, driver=key[1])
    if len(_runtime) >= 128 and key not in _runtime:
        _runtime.pop(next(iter(_runtime)))
    _runtime[key] = time.monotonic() + 900, rows


def record(key, frame):
    if not key or not isinstance(frame, dict) or not (frame.get('type') in ('system:init','init') or
            frame.get('type') == 'system' and frame.get('subtype') == 'init'):
        return
    rows = {}
    for field, source in [('slash_commands','native'), ('skills','skill')]:
        values = frame.get(field)
        if not isinstance(values, list):
            continue
        for value in values[:512]:
            data = value if isinstance(value, dict) else {'name':value}
            name = str(data.get('name','')).lstrip('/')
            if VALID.fullmatch(name) and not (key[1]=='agy' and name in ('swarm_monitor','swarm_pane')):
                execution = 'native_compact' if name == 'compact' else ('native_rpc' if key[1] == 'codex' and name == 'review' else 'native_passthrough')
                rows[name] = item(name,source,execution,str(data.get('description') or '')[:300], driver=key[1])
    if rows:
        if len(_runtime) >= 128:
            _runtime.pop(next(iter(_runtime)))
        _runtime[key] = time.monotonic()+900, rows


def _files(root, relative, *, shared=False, extra_dirs=None):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    skill = relative == 'skills' or relative.endswith('/skills')
    # 仅共享（账号主目录）技能目录允许跟随指向受信任外部技能目录的软链。
    trusted = _trusted_extra_targets(extra_dirs) if shared and skill else {}
    def visit(fd, parts, depth):
        if depth > 10:
            return
        for name in os.listdir(fd)[:2048]:
            if name.startswith('.') or not re.fullmatch(r'[\w.:-]+', name):
                continue
            path = (*parts, name)
            if trusted and not parts and name in trusted and _is_trusted_skill_link(root, relative, name, trusted[name]):
                text = _read_external_skill(trusted[name])
                if text is not None:
                    yield name, text
                continue
            if (name == 'SKILL.md' and len(path)==2 if skill else name.endswith('.md')):
                try:
                    with os.fdopen(os.open(name, os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK, dir_fd=fd),'rb') as stream:
                        meta = os.fstat(stream.fileno())
                        if stat.S_ISREG(meta.st_mode):
                            yield (parts[0] if skill else ':'.join((*parts,name[:-3]))), stream.read(8192).decode(errors='replace')
                except OSError:
                    pass
            elif (skill and not parts) or relative.endswith('/commands'):
                try:
                    child = os.open(name,flags,dir_fd=fd)
                except OSError:
                    continue
                try:
                    yield from visit(child,path,depth+1)
                finally:
                    os.close(child)
    fd = None
    try:
        fd = os.open('/', flags)
        for part in (Path(root).absolute()/relative).parts[1:]:
            if part == '..':
                return
            child = os.open(part,flags,dir_fd=fd)
            os.close(fd)
            fd = child
        yield from visit(fd,(),0)
    except OSError:
        pass
    finally:
        if fd is not None:
            os.close(fd)


def _plugin_skill_files(driver, home, workspace):
    """只读扫描已启用原生插件技能，插件禁用时不进入命令目录。"""
    if driver == 'agy':
        try:
            from . import plugins_hub as ph
            plugins = ph._discover_agy_plugins(workspace, home, active_home=home, use_cli=False)
        except (OSError, ValueError):
            return
        for plugin in plugins:
            if not plugin.get('enabled', True):
                continue
            root = Path(plugin.get('path') or '')
            if root.is_dir():
                for default, text in _files(root, 'skills'):
                    if default not in ('swarm_monitor', 'swarm_pane'):
                        yield str(plugin.get('name') or root.name), default, text
    elif driver == 'codex':
        root = Path(home) / '.codex/plugins'
        if not root.is_dir():
            return
        for plugin in sorted(root.glob('*/skills')):
            for default, text in _files(plugin.parent, 'skills'):
                yield '', default, text


@lru_cache(maxsize=128)
def _scan(driver, home, workspace, bucket, extra_key=()):
    rows = {}
    extra_dirs = dict(extra_key)
    layouts = LAYOUT.get(driver, ('',''))
    roots = [(home, layouts[0], True), (workspace, layouts[1], False)]
    if driver == 'agy' and home != str(HOME_DIR):
        roots.insert(0, (str(HOME_DIR), '.agents/skills', True))
    for root, layout, shared in roots:
        for relative in dict.fromkeys([*layout.split(), *(['.agents/skills'] if driver in NATIVE else [])]):
            files = _files(root, relative, shared=shared, extra_dirs=extra_dirs)
            for default, text in files:
                fields = {}
                if text.startswith('---\n'):
                    header, sep, _ = text[4:].partition('\n---')
                    if sep:
                        try:
                            data = yaml.safe_load(header)
                            if isinstance(data, dict):
                                fields = {k:v for k,v in data.items() if isinstance(v,str)}
                        except (yaml.YAMLError, RecursionError):
                            pass
                name = fields.get('name',default)
                heading = re.search(r'^#+\s+(.+)$',text,re.M)
                if VALID.fullmatch(name) and not (driver=='agy' and name in ('swarm_monitor','swarm_pane')):
                    rows[name] = item(name,'skill','native_passthrough',(fields.get('description') or (heading[1] if heading else name))[:300])
        for plugin_name, default, text in _plugin_skill_files(driver, home, workspace):
            fields = {}
            if text.startswith('---\n'):
                header, sep, _ = text[4:].partition('\n---')
                if sep:
                    try:
                        data = yaml.safe_load(header)
                        if isinstance(data, dict):
                            fields = {k:v for k,v in data.items() if isinstance(v,str)}
                    except (yaml.YAMLError, RecursionError):
                        pass
            name = fields.get('name', default)
            heading = re.search(r'^#+\s+(.+)$', text, re.M)
            description = (fields.get('description') or (heading[1] if heading else name))[:280]
            if VALID.fullmatch(name) and not (driver == 'agy' and name in ('swarm_monitor', 'swarm_pane')):
                prefix = f'[插件:{plugin_name}] ' if plugin_name else ''
                rows[name] = item(name, 'skill', 'native_passthrough', prefix + description)
    return rows


def _probe_home_allowed(driver, home):
    """仅预热真实账号目录，测试临时目录或尚未初始化的账号绝不拉起进程。"""
    path = Path(home)
    try:
        if not path.is_dir() or any(part.startswith('pytest-') for part in path.parts):
            return False
        marker = {'agy': '.gemini', 'deepseek': '.dsh', 'pi': '.pi'}.get(driver)
        return bool(marker and (path / marker).exists())
    except OSError:
        return False


async def _probe_upstream(key):
    """后台单飞读取一次官方命令；所有退出路径都回收子进程。"""
    engine, driver, home, workspace = key
    if driver == 'pi':
        from .pi_rpc_server import _PiConnection
        env = cli_platform.ensure_runner_env({**os.environ, 'HOME': home}, default_home=home)
        proc = await asyncio.create_subprocess_exec(
            *cli_platform.prepare_subprocess_command([ENGINE_SPECS[driver]['binary'], '--mode', 'rpc'], env=env),
            cwd=workspace, env=env, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE, **cli_platform.subprocess_kwargs())
        conn = _PiConnection(proc)
        try:
            request = conn.request('get_commands')
            async with asyncio.timeout(4):
                while True:
                    frame = await conn.read()
                    if conn.is_response(frame) and frame.get('id') == request:
                        commands = conn.result(frame).get('commands')
                        if isinstance(commands, list):
                            record_upstream(key, commands)
                        return
        finally:
            await _reap_probe(conn)
        return
    if driver == 'agy':
        from .agy_acp_server import _AgyConnection
        conn_type, argv = _AgyConnection, [ENGINE_SPECS[driver]['binary'], 'acp']
    elif driver == 'deepseek':
        from .dsh_acp_server import _DshConnection
        conn_type, argv = _DshConnection, [ENGINE_SPECS[driver]['binary'], '--profile', 'acp']
    else:
        return
    env = cli_platform.ensure_runner_env({**os.environ, 'HOME': home}, default_home=home)
    proc = await asyncio.create_subprocess_exec(
        *cli_platform.prepare_subprocess_command(argv, env=env), cwd=workspace, env=env,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        **cli_platform.subprocess_kwargs())
    conn = conn_type(proc, 'auto')
    try:
        first = conn.request('initialize', protocolVersion=1, clientCapabilities={}, clientInfo=dict(name='tailai', version='1.0'))
        second = None
        async with asyncio.timeout(4):
            while True:
                frame = await conn.read()
                if conn.is_response(frame):
                    if frame.get('id') == first:
                        second = conn.request('session/new', cwd=workspace, mcpServers=[])
                    # session/new 响应可能先于命令更新到达，继续读取后续通知。
                elif frame.get('method') == 'session/update':
                    update = (frame.get('params') or {}).get('update') or {}
                    if update.get('sessionUpdate') == 'available_commands_update' and isinstance(update.get('availableCommands'), list):
                        record_upstream(key, update['availableCommands'])
                        return
    finally:
        await _reap_probe(conn)


async def _reap_probe(conn):
    """先关闭标准输入，再限时等待，超时强杀并 wait，避免遗留僵尸进程。"""
    proc = conn.proc
    try:
        if not proc.stdin.is_closing():
            proc.stdin.close()
        try:
            await asyncio.wait_for(asyncio.shield(proc.wait()), 0.25)
        except TimeoutError:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()
    finally:
        # 公共运行时的 _stderr 是字节缓冲区，后台任务优先取 _stderr_task，仅回收可取消任务。
        stderr_task = getattr(conn, '_stderr_task', None)
        if stderr_task is None:
            stderr_task = getattr(conn, '_stderr', None)
        tasks = [task for task in (stderr_task, getattr(conn, '_flush_task', None))
                 if callable(getattr(task, 'cancel', None))]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def _maybe_probe_upstream(key):
    """同步 catalog 仅登记后台任务，命中缓存、无事件循环或无账号时立即返回。"""
    engine, driver, home, workspace = key
    if key in _runtime or key in _probe_tasks or driver not in ('agy', 'deepseek', 'pi'):
        return
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return
    if not _probe_home_allowed(driver, home):
        return
    binary = ENGINE_SPECS.get(driver, {}).get('binary')
    if not binary or not Path(binary).is_file() or not os.access(binary, os.X_OK):
        return

    def done(task):
        _probe_tasks.pop(key, None)
        # 探测失败不影响目录展示，同时消费任务异常避免事件循环告警。
        try:
            task.result()
        except (Exception, asyncio.CancelledError):
            pass

    try:
        _probe_tasks[key] = asyncio.create_task(_probe_upstream(key))
        _probe_tasks[key].add_done_callback(done)
    except RuntimeError:
        _probe_tasks.pop(key, None)


def catalog(key):
    engine, driver, home, workspace = key
    # 自定义 HTTP 渠道没有上游 CLI；Claude 驱动保留兼容的官方命令与技能。
    if driver not in ENGINE_SPECS and driver != 'claude':
        return dict(engine=engine, driver=driver, cli_label='自定义 API', discovery=dict(runtime=False, skills_count=0), commands=[])
    _maybe_probe_upstream(key)
    expires, live = _runtime.get(key, (0, {}))
    runtime = expires > time.monotonic()
    if runtime:
        # 实时上报是权威菜单，保持上游顺序，本地技能只补充缺席项。
        rows = dict(live)
    else:
        rows = {name: item(name, source, 'native_compact' if name == 'compact' else (
                    'native_rpc' if driver == 'codex' and name == 'review' else 'native_passthrough'),
                    driver=driver) for name, source in UPSTREAM_COMMANDS.get(driver, ())}
    # 外部技能目录映射参与扫描缓存键，运行时调整后自动失效。
    extra_key = tuple(sorted(get_extra_skill_dirs().items()))
    for name, row in _scan(driver, home, workspace, int(time.monotonic() // 12), extra_key).items():
        rows.setdefault(name, row)
    return dict(engine=engine, driver=driver, cli_label=ENGINE_SPECS.get(driver, {}).get('name', '自定义 API'),
                discovery=dict(runtime=runtime, skills_count=sum(r['source'] == 'skill' for r in rows.values())), commands=list(rows.values()))


def passthrough(key, text):
    engine, driver, _, _ = key
    token = text.split(None, 1)[0] if text.startswith('/') else ''
    if not token:
        return False
    if any(r['name'] == token and r['execution'] in ('native_rpc', 'native_passthrough') for r in catalog(key)['commands']):
        return True
    # 仅手动输入的合法 CLI 首词允许直通，不出现在 Hub 菜单中。
    return driver in ENGINE_SPECS and token[1:] in CLI_DIRECT_COMMANDS.get(driver, ())


async def compact(db, runner, tid, options):
    thread = db.get_thread(tid)
    if not thread:
        raise HTTPException(404,'对话不存在')
    if runner.is_running(tid):
        raise HTTPException(409,'请等当前回复完成后再压缩')
    engine = options.get('engine') or thread.get('last_engine') or thread.get('preferred_engine')
    sessions = thread.get('engine_sessions') or {}
    key = ea.scoped(engine, ea.active(db, engine)) if engine else ''
    session = sessions.get(key) or {}
    reason = '没有可恢复的原生会话'
    clock = time.perf_counter()
    started_at = time.time()
    runner._cancelled_threads.discard(tid)
    db.upsert_run_lease(tid)
    runner._compacting.add(tid)
    meta = runner._compacting_meta[tid] = dict(engine=engine, started_at=started_at, phase='正在准备压缩')
    result = dict(mode='error', engine=engine, message='上下文压缩未完成', summary='', reason='', compacted=False, started_at=started_at)

    def finish(mode, message, summary='', reason='', compacted=False):
        result.update(mode=mode, message=message, summary=summary or '', reason=reason, compacted=compacted)
        return result

    try:
        runner._broadcast(tid, dict(type='compact_started', thread_id=tid, compacting_meta=meta))
        runner.broadcast_global(dict(type='thread_state', thread=runner.enrich_thread_state(thread)))
        if engine in ('pi', 'openclaw'):
            reason = '嵌入式单轮入口不提供原生压缩确认'
        elif str(engine).startswith('custom_'):
            reason = '自定义 API 没有原生压缩接口'
        elif session.get('session_id'):
            try:
                async with asyncio.timeout(90):
                    sid, summary = await runner.native_compact(thread,engine,session['session_id'],options.get('instructions',''))
                if tid in runner._cancelled_threads:
                    return finish('cancelled', '已取消上下文压缩')
                if sid and sid != session['session_id']:
                    db.update_thread(tid,engine_sessions={**sessions,key:{**session,'session_id':sid}})
                db.clear_compact_checkpoint(tid)
                return finish('native','工具原生压缩已完成',summary,compacted=True)
            except (RuntimeError,OSError,ValueError,TimeoutError) as exc:
                if tid in runner._cancelled_threads:
                    return finish('cancelled','已取消上下文压缩')
                reason = '原生压缩超时' if isinstance(exc,TimeoutError) else '原生工具未确认压缩成功'
        if options.get('fallback_web') is False:
            finish('error',reason+'；未执行网页摘录',reason=reason)
            raise HTTPException(409,reason+'；未执行网页摘录')
        checkpoint = compact_history(db.list_messages(tid))
        message = '没有需要压缩的新历史，保留最近两轮原文。'
        changed = bool(checkpoint and checkpoint['cutoff'] != db.compact_checkpoint(tid).get('cutoff'))
        if changed:
            db.save_compact_checkpoint(tid,checkpoint['cutoff'],checkpoint['summary'])
            message = f"已整理较早的 {checkpoint['count']} 条消息，保留最近两轮。"
        return finish('web_fallback',f'网页本地摘录（{reason}）：{message}',checkpoint['summary'] if changed else '',reason,changed)
    finally:
        fresh = db.get_thread(tid)
        runner._compacting.discard(tid)
        runner._release_idle_lease(tid)
        runner._compacting_meta.pop(tid, None)
        result['duration_ms'] = int((time.perf_counter() - clock) * 1000)
        if fresh is not None:
            fields = ('mode','engine','message','summary','reason','duration_ms')
            result['event'] = db.add_compact_event(tid, **{field: result[field] for field in fields}) if result['compacted'] else None
            result['compact_events'] = db.list_compact_events(tid)
            result['compaction_status'] = compaction_reader.read_status(db, fresh, result['compact_events'], session_key=key)
            fresh = runner.enrich_thread_state(fresh)
            runner._broadcast(tid, dict(type='compact_done', thread=fresh, result=result, event=result['event'],
                                        compact_events=result['compact_events'], compaction_status=result['compaction_status']))
            runner.broadcast_global(dict(type='thread_state', thread=fresh, compact_result={k:v for k,v in result.items() if k!='compact_events'}))
