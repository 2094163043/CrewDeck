  // ============================================================================
  // 41_settings_v2.js
  // CrewDeck Hub 设置弹窗 V2：左灰右白双栏、12 个正式子页、跨页搜索与列表卡片范式。
  // 本文件由 build_app_js.mjs 紧跟在 40_settings_history 之后拼入同一顶层 IIFE，
  // 因此可直接复用同闭包中的 state、$、escapeHtml、openSheet、guardSettingsLeave 等能力。
  // ============================================================================

  /* ==================== 一、V2 常量与基础数据 ==================== */

  // 12 个标准 V2 子页元信息：标题、一句说明与图标键。
  const V2_TAB_META = {
    general: { title: '工作台', desc: '推荐设置、侧栏分组、底栏监控、外链别名与终端快捷登录', icon: 'sliders', domain: 'preferences' },
    appearance: { title: '外观', desc: '界面主题、视觉风格、强调色与对话宽度', icon: 'palette', domain: 'preferences' },
    dialog: { title: '对话与思考', desc: '发送方式、思考过程、自动压缩、思考翻译与标题总结', icon: 'message', domain: 'preferences' },
    notify: { title: '提醒与推送', desc: '页面与桌面提醒、长任务催办阈值、Bark / Webhook 与后台推送', icon: 'bell', domain: 'preferences' },
    shortcuts: { title: '快捷键', desc: '全局与设置内常用快捷键速查', icon: 'keyboard', domain: 'preferences' },
    security: { title: '安全与客户端', desc: '管理工作台、登录密码与访问控制、多端客户端与 Hub 服务端更新', icon: 'shield', domain: 'preferences' },
    agents: { title: '引擎与账号', desc: 'CLI 引擎登录、多账号池管理、额度用尽自动切号与并发保底', icon: 'cpu', domain: 'runtime' },
    model_api: { title: 'API 与网关', desc: '自定义 API 渠道、本机网关对接与模型能力单价覆盖', icon: 'key', domain: 'runtime' },
    extensions: { title: '技能与 MCP', desc: 'Skills 技能、MCP 服务器与插件扩展市场', icon: 'puzzle', domain: 'runtime' },
    workflows: { title: '定时与接力', desc: '默认接力交接、跨会话接力规则与 Cron 定时任务模板', icon: 'clock', domain: 'runtime' },
    bots: { title: 'IM 机器人', desc: '个人微信、飞书、Telegram 双向机器人接入与会话路由', icon: 'bot', domain: 'runtime' },
    network_local: { title: '连接与代理', desc: '工作台切换、PC Bridge 本机连接、手机扫码接力与代理分流出口', icon: 'globe', domain: 'runtime' }
  };

  // 旧版 6 页签与 V2 子页的兼容映射：外部入口仍可能传入旧 key。
  const V2_LEGACY_TAB_MAP = {
    channels: 'notify',
    auth: 'agents',
    custom: 'model_api',
    cowork: 'extensions',
    network: 'network_local',
    system: 'security',
    roles: 'extensions'
  };

  // 两大域：上半区界面与偏好、下半区模型、扩展与连接。
  const V2_DOMAINS = [
    { id: 'preferences', title: '界面与偏好', tabs: ['general', 'appearance', 'dialog', 'notify', 'shortcuts', 'security'] },
    { id: 'runtime', title: '模型、扩展与连接', tabs: ['agents', 'model_api', 'extensions', 'workflows', 'bots', 'network_local'] }
  ];

  const V2_TAB_ORDER = V2_DOMAINS.flatMap(domain => domain.tabs);

  // 所有图标统一为单色线性 SVG，不依赖彩色 Emoji 或品牌彩色图标。
  const V2_SVG_OPEN = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">';
  const V2_ICONS = {
    sliders: `${V2_SVG_OPEN}<path d="M4 7h10M18 7h2M4 12h4M12 12h8M4 17h8M16 17h4"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="14" cy="17" r="2"/></svg>`,
    palette: `${V2_SVG_OPEN}<path d="M12 3a9 9 0 1 0 0 18h1.5a2 2 0 0 0 1.2-3.6 1.6 1.6 0 0 1 1-2.9H17a4 4 0 0 0 4-4A7.5 7.5 0 0 0 12 3Z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10" cy="7.5" r="1"/><circle cx="14" cy="7.5" r="1"/></svg>`,
    message: `${V2_SVG_OPEN}<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 4v-4H6.5A2.5 2.5 0 0 1 4 13.5Z"/><path d="M8 8.5h8M8 12h5"/></svg>`,
    bell: `${V2_SVG_OPEN}<path d="M6 16V10a6 6 0 0 1 12 0v6l2 2H4Z"/><path d="M10 20a2 2 0 0 0 4 0"/></svg>`,
    keyboard: `${V2_SVG_OPEN}<rect x="3" y="6" width="18" height="12" rx="2.5"/><path d="M6.5 10h1M10 10h1M13.5 10h1M17 10h1M7.5 14h9"/></svg>`,
    shield: `${V2_SVG_OPEN}<path d="M12 3 19 6v5c0 4.5-3 7.8-7 10-4-2.2-7-5.5-7-10V6Z"/><path d="m9 12 2.2 2.2L15 10.5"/></svg>`,
    lock: `${V2_SVG_OPEN}<rect x="5" y="10" width="14" height="11" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14.5v2.5"/></svg>`,
    cpu: `${V2_SVG_OPEN}<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M9.5 3v4M14.5 3v4M9.5 17v4M14.5 17v4M3 9.5h4M3 14.5h4M17 9.5h4M17 14.5h4"/></svg>`,
    users: `${V2_SVG_OPEN}<circle cx="9" cy="8" r="3"/><path d="M3.5 20a5.5 5.5 0 0 1 11 0"/><path d="M16 6.2a3 3 0 0 1 0 5.6M17 14.2a4.5 4.5 0 0 1 3.5 4.3"/></svg>`,
    key: `${V2_SVG_OPEN}<circle cx="7.5" cy="15.5" r="4"/><path d="m10.5 12.5 8-8M15 8l3 3"/></svg>`,
    puzzle: `${V2_SVG_OPEN}<path d="M9 4a2 2 0 0 1 4 0v1h3a2 2 0 0 1 2 2v3h1a2 2 0 0 1 0 4h-1v3a2 2 0 0 1-2 2h-3v-1a2 2 0 0 0-4 0v1H6a2 2 0 0 1-2-2v-3H3a2 2 0 0 1 0-4h1V7a2 2 0 0 1 2-2h3Z"/></svg>`,
    clock: `${V2_SVG_OPEN}<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>`,
    bot: `${V2_SVG_OPEN}<rect x="4" y="8" width="16" height="11" rx="3"/><path d="M12 4v4M9 12.5h.01M15 12.5h.01M9 16h6"/></svg>`,
    globe: `${V2_SVG_OPEN}<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.4 3.8 5.3 3.8 8.5s-1.3 6.1-3.8 8.5c-2.5-2.4-3.8-5.3-3.8-8.5s1.3-6.1 3.8-8.5Z"/></svg>`,
    search: `${V2_SVG_OPEN}<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>`,
    copy: `${V2_SVG_OPEN}<rect x="8" y="8" width="11" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h2"/></svg>`,
    trash: `${V2_SVG_OPEN}<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/></svg>`,
    edit: `${V2_SVG_OPEN}<path d="m4 16 12-12 4 4L8 20l-5 1Z"/><path d="m14 6 4 4"/></svg>`,
    folder: `${V2_SVG_OPEN}<path d="M3.5 7A2 2 0 0 1 5.5 5h4l2 2h7A2 2 0 0 1 20.5 9v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/></svg>`,
    external: `${V2_SVG_OPEN}<path d="M13 4h7v7M20 4l-9 9M10 6H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4"/></svg>`,
    terminal: `${V2_SVG_OPEN}<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="m7 9 3 3-3 3M12.5 15H17"/></svg>`,
    server: `${V2_SVG_OPEN}<rect x="4" y="4" width="16" height="6" rx="2"/><rect x="4" y="14" width="16" height="6" rx="2"/><path d="M8 7h.01M8 17h.01"/></svg>`,
    link: `${V2_SVG_OPEN}<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.5 1.5"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.5-1.5"/></svg>`,
    flask: `${V2_SVG_OPEN}<path d="M9 3h6M10 3v6l-5 8.5A2.3 2.3 0 0 0 7 21h10a2.3 2.3 0 0 0 2-3.5L14 9V3"/><path d="M7.5 16h9"/></svg>`,
    chat: `${V2_SVG_OPEN}<path d="M4 6a2.5 2.5 0 0 1 2.5-2.5h11A2.5 2.5 0 0 1 20 6v7a2.5 2.5 0 0 1-2.5 2.5H10L5.5 19v-3.5H6.5A2.5 2.5 0 0 1 4 13Z"/></svg>`,
    send: `${V2_SVG_OPEN}<path d="M21 4 3.5 11l6 2.2L19 7l-6.6 8.2-.3 4 3-2.7 3.8 2.7Z"/></svg>`,
    sparkles: `${V2_SVG_OPEN}<path d="m12 3 2 5.5L19.5 10 14 12l-2 5.5L10 12 4.5 10 10 8.5Z"/><path d="M18.5 16.5 19 18l1.5.5-1.5.5-.5 1.5-.5-1.5L16.5 19l1.5-.5Z"/></svg>`,
    close: `${V2_SVG_OPEN}<path d="m6 6 12 12M18 6 6 18"/></svg>`,
    refresh: `${V2_SVG_OPEN}<path d="M4 11a8 8 0 1 1 2.2 6.5M4 4v7h7"/></svg>`,
    cloud: `${V2_SVG_OPEN}<path d="M7 18a4.5 4.5 0 0 1-.8-8.9A5.5 5.5 0 0 1 17 8.5a4 4 0 0 1 0 9.5Z"/></svg>`,
    check: `${V2_SVG_OPEN}<path d="m5 12.5 4.5 4.5L19 7"/></svg>`,
    file: `${V2_SVG_OPEN}<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5M9 13h6M9 17h4"/></svg>`
  };

  // 角色内置只读模板兜底：后端 /api/assistants 不可用时仍可浏览与复制。
  const V2_ROLE_FALLBACK = [
    { id: 'explorer', name: '代码探索', icon: 'search', description: '快速定位文件、调用链与关键实现，只读探查不改代码。', system_prompt: '你是只读代码探索助手。先梳理目录与关键入口，再定位到具体文件与行号，避免修改任何文件。', default_skills: [], recommended_mode: 'cowork', builtin: true },
    { id: 'implementer', name: '功能实现', icon: 'code', description: '按需求完成实现与必要重构，遵循现有风格并给出验证方式。', system_prompt: '你是务实的实现工程师。修改前先阅读相关代码，只做必要改动，完成后说明改动点与验证方式。', default_skills: [], recommended_mode: 'code', builtin: true },
    { id: 'reviewer', name: '代码审查', icon: 'shield', description: '专注缺陷、安全与可维护性审查，给出文件与行号。', system_prompt: '你是挑剔但务实的审查员。优先指出会导致错误、安全或回归的问题，并给出文件与行号。', default_skills: [], recommended_mode: 'review', builtin: true }
  ];

  // 定时任务内置只读模板：复制为自定义后可在二级弹窗中微调并复制 /cron 指令。
  const V2_CRON_TEMPLATES = [
    { name: '每日晨报', expression: '0 8 * * *', prompt: '汇总昨日全部会话进展、未完成待办与今日建议优先处理事项。', pills: ['每日 08:00', '只读模板'] },
    { name: '每周复盘', expression: '0 18 * * 5', prompt: '整理本周关键交付、遗留风险与下周计划，按项目分组输出。', pills: ['每周五 18:00', '只读模板'] },
    { name: '定时巡检', expression: '0 */6 * * *', prompt: '检查当前工作区待处理事项与长任务状态，发现异常时给出处理建议。', pills: ['每 6 小时', '只读模板'] }
  ];

  // 跨全部分组的静态搜索索引：覆盖 12 个正式子页的设置项标题、说明与中英文同义词。
  const SETTINGS_V2_STATIC_INDEX = [
    // 通用
    { tab: 'general', anchor: 'onboarding_entry', title: '推荐设置向导', desc: '选择场景预设并微调运行偏好', keywords: ['推荐设置', '向导', '预设', '均衡省额', '极速开发', '无人值守', 'onboarding', '通用'] },
    { tab: 'general', anchor: 'sidebar_group_by', title: '侧栏默认分组', desc: '按项目目录、Git 仓库、运行环境或会话状态归类', keywords: ['侧栏', '分组', '项目', '仓库', '环境', '平铺', 'sidebar'] },
    { tab: 'general', anchor: 'hud_capsules', title: '底栏监控胶囊', desc: '选择底栏实时展示的上下文与阶段信息', keywords: ['底栏', '监控', '胶囊', '窗口占比', '缓存命中', '生成速率', 'hud'] },
    { tab: 'general', anchor: 'workbench_custom', title: '外链、技能目录与子代理别名', desc: '配置管理台外链、受信任外部技能目录、子代理别名与终端登录授权域名', keywords: ['高级配置', '高级通用化配置', '管理台外链', '外部技能目录', '子代理别名', '授权域名', '工作台'] },
    { tab: 'general', anchor: 'pty_logins', title: '终端快捷登录', desc: '自定义终端快捷登录按钮与执行命令', keywords: ['终端', '快捷登录', 'PTY', '登录命令', '按钮'] },
    // 外观
    { tab: 'appearance', anchor: 'theme', title: '界面主题', desc: '浅色或深色主题', keywords: ['主题', '浅色', '深色', '暗色', 'theme'] },
    { tab: 'appearance', anchor: 'theme_preset', title: '视觉风格', desc: '默认、冷静极客与温润纸张三种预设', keywords: ['视觉风格', '风格', '预设', '冷静极客', '温润纸张', 'theme_preset'] },
    { tab: 'appearance', anchor: 'theme_accent', title: '主题强调色', desc: '选择或自定义主题强调色', keywords: ['强调色', '主题色', '配色', 'accent', '自定义颜色'] },
    { tab: 'appearance', anchor: 'chat_width', title: '对话宽度', desc: '调整对话阅读区宽度', keywords: ['对话宽度', '宽度', '宽屏', '适中', 'chat_width'] },
    // 对话
    { tab: 'dialog', anchor: 'enter', title: '按 Enter 发送消息', desc: 'Enter 发送、Shift+Enter 换行；关闭后改用 Ctrl+Enter', keywords: ['Enter', '发送', '换行', '输入方式'] },
    { tab: 'dialog', anchor: 'send_next_mode', title: '待办发送后切换对话', desc: '回复后自动切至下一条待处理对话', keywords: ['待办', '切换对话', 'send_next_mode', 'Ctrl+Enter'] },
    { tab: 'dialog', anchor: 'thinking_display', title: '思考过程', desc: '自动收起、默认展开、紧凑阶段或隐藏', keywords: ['思考过程', '思考', '推理', '折叠', '隐藏', 'thinking'] },
    { tab: 'dialog', anchor: 'agy_auto_compact', title: '自动压缩阈值', desc: '按模型窗口比例设置全引擎自动压缩阈值', keywords: ['Antigravity', 'AGY', 'Codex', 'Claude', '自动压缩', '阈值', '窗口', 'compact'] },
    { tab: 'dialog', anchor: 'auto_translate_thinking', title: '英文思考自动附中文译文', desc: '展开英文推理过程时自动显示中文对照翻译', keywords: ['英文思考', '中文译文', '自动翻译', 'auto_translate_thinking'] },
    { tab: 'dialog', anchor: 'translate_config', title: '思考翻译与出口', desc: '配置 Google 翻译或自定义 API 渠道、模型与翻译出口', keywords: ['思考翻译', '翻译', '译文', 'Google 翻译', '翻译出口', 'translate'] },
    { tab: 'dialog', anchor: 'auto_title', title: '对话标题自动总结', desc: '自动同步或总结对话标题，配置总结渠道、模型与批量重新生成', keywords: ['对话标题', '标题总结', '自动同步', '总结模型', '批量重新生成', 'auto_title'] },
    // 通知
    { tab: 'notify', anchor: 'task_popup_notify', title: '页面内完成提醒', desc: '在页面右上角弹出轻提示', keywords: ['页面提醒', '完成提醒', '轻提示', 'task_popup_notify'] },
    { tab: 'notify', anchor: 'browser_notify', title: '系统桌面通知', desc: '窗口在后台时优先发送系统通知', keywords: ['系统通知', '桌面通知', '浏览器通知', 'browser_notify'] },
    { tab: 'notify', anchor: 'notify_bark', title: 'Bark 推送', desc: '推送到 iPhone / iPad 的 Bark 服务，支持分组、级别与铃声', keywords: ['Bark', '推送', '苹果推送', '分组', '铃声'] },
    { tab: 'notify', anchor: 'notify_webhook', title: 'Webhook 推送', desc: '通用 JSON、ntfy 与飞书机器人 Webhook', keywords: ['Webhook', '钩子', 'ntfy', '飞书', '通用 JSON'] },
    { tab: 'notify', anchor: 'push_channels', title: '外部通知渠道', desc: 'Bark 与 Webhook 渠道配置概览', keywords: ['外部通知', '通知渠道', 'Bark', 'Webhook', '推送通道'] },
    { tab: 'notify', anchor: 'push_settings', title: '本设备后台推送', desc: '开启关闭本设备推送、测试推送、推送事件范围与已订阅设备', keywords: ['后台推送', '本设备推送', 'Web Push', '推送事件', '订阅设备', 'push'] },
    { tab: 'notify', anchor: 'push_reminder_rules', title: '长任务提醒阈值', desc: '设置全局长任务提醒阈值（5–240 分钟），支持单会话覆盖；待回答出现即催办', keywords: ['长任务', '长对话', '阈值', '提醒设置', '待回答', '催办', '分钟', 'remind', 'long_task_threshold_min'] },
    { tab: 'notify', anchor: 'pushEventScopeFold', title: '通知事件范围', desc: '按对话任务与自动化协作分组管理 10 项后台推送开关', keywords: ['通知事件', '推送事件', '长任务提醒', '待回答催办', '任务完成', '待确认', '异常中断', '接力'] },
    // 快捷键
    { tab: 'shortcuts', anchor: 'shortcuts_cheatsheet', title: '快捷键速查', desc: '全局与设置内快捷键速查列表', keywords: ['快捷键', '速查', '键盘', 'Ctrl+F', 'Ctrl+K', 'Tab', 'Escape', 'shortcut'] },
    { tab: 'shortcuts', anchor: 'shortcut_search', title: '设置内跨页全局搜索', desc: 'Ctrl+F 聚焦设置搜索并跨全部子页检索', keywords: ['Ctrl+F', '跨页搜索', '设置搜索', '全局搜索'] },
    { tab: 'shortcuts', anchor: 'shortcut_palette', title: '全局命令面板', desc: 'Ctrl/Cmd+K 唤起全局命令面板', keywords: ['Ctrl+K', 'Cmd+K', '命令面板', 'palette'] },
    { tab: 'shortcuts', anchor: 'shortcut_tab', title: '运行中消息排队', desc: 'Tab 将输入内容排入运行中消息队列', keywords: ['Tab', '排队', '运行中', '消息队列'] },
    { tab: 'shortcuts', anchor: 'shortcut_preview', title: '新标签页打开文件预览', desc: 'Ctrl/中键点击文件在新标签页打开独立预览', keywords: ['文件预览', '新标签页', '中键', 'Ctrl 点击'] },
    // 账号与安全
    { tab: 'security', anchor: 'admin_panel', title: '管理工作台', desc: '在独立页面管理账号、节点订阅与服务状态', keywords: ['管理工作台', '管理台', '外链', '管理面板'] },
    { tab: 'security', anchor: 'security_access', title: '登录与访问控制', desc: '管理员用户名、密码、退出当前设备与注销全部公网设备', keywords: ['密码', '登录', '访问控制', '公网', '管理员', '注销', '退出登录', 'password', '账号与安全'] },
    { tab: 'security', anchor: 'client_apps', title: '客户端下载与更新源', desc: '多端客户端安装包、测试版通道与更新源配置', keywords: ['客户端', '下载', '更新源', '测试版', 'beta', '安装包', '多端'] },
    { tab: 'security', anchor: 'hub_update', title: 'Hub 服务端更新', desc: '检查 GitHub Release 新版本、自动检查开关、自定义仓库与一键升级命令', keywords: ['Hub 更新', 'Hub 服务端更新', '服务端版本', '新版本提醒', 'GitHub Release', 'upgrade.sh', '升级命令', '服务端更新', '版本更新', '更新', '版本', 'Hub', 'GitHub', '升级', 'git pull', 'docker compose'] },
    // 智能体与引擎
    { tab: 'agents', anchor: 'show_unauth_engines', title: '在选模菜单中显示未登录项', desc: '关闭后仅展示已完成登录或配置密钥的服务', keywords: ['未登录', '选模菜单', '显示未登录', 'show_unauth_engines'] },
    { tab: 'agents', anchor: 'auto_switch_account', title: '额度用尽自动切号', desc: '账号额度用完（如 429）时自动切换到同渠道其他有额度账号', keywords: ['自动切号', '429', '额度用尽', '限流', '切换账号', 'auto_switch_account'] },
    { tab: 'agents', anchor: 'prefer_expiring_credits', title: '积分制优先消耗即将到期账号', desc: '优先切换到最早到期且有余分的账号', keywords: ['即将到期', '积分', '到期账号', 'prefer_expiring_credits'] },
    { tab: 'agents', anchor: 'min_usable_credits', title: '付费模型最低可用积分（分渠道单独计算）', desc: '按 WB 国际、WB 国内、Qoder 与其他渠道分别设置最低可用积分水线（默认 10/36/15/15，填 0 单独关闭，0× 限免豁免，WB 双站按倍率缩放并封顶总容量 20%）', keywords: ['最低积分', '积分水线', '积分阈值', '残血', '自动切号', 'min_usable_credits', 'min_usable_credits_by_channel', 'qoder', '国际站', '国内站', '倍率', 'WB 国际', 'WB 国内', '分渠道'] },
    { tab: 'agents', anchor: 'subagent_account_concurrency_floor', title: '单账号并发保底', desc: '多账号并跑时每个账号至少保留的并发槽位（默认 4 路）', keywords: ['并发保底', '单账号并发', '并发', '4路', '多对话', 'subagent_account_concurrency_floor'] },
    { tab: 'agents', anchor: 'auto_refresh_models_daily', title: '账号每日首次使用自动拉取新模型', desc: '按东八区自然日去重，后台异步拉取最新模型列表', keywords: ['每日拉取', '刷新模型', '模型列表', 'auto_refresh_models_daily'] },
    { tab: 'agents', anchor: 'engines_list', title: '智能体与 CLI 引擎', desc: '内置 CLI 引擎账号管理与外部 CLI 发现开关', keywords: ['引擎', 'CLI', '智能体', '账号管理', 'Codex', 'Claude', 'Kimi', 'GLM', 'WorkBuddy', 'Antigravity', '智能体与引擎'] },
    // 模型 API
    { tab: 'model_api', anchor: 'show_local_gateways', title: '显示本机网关与发现', desc: '控制未接入本机服务是否在用量与账号列表展示', keywords: ['本机网关', '网关发现', 'show_local_gateways', '发现'] },
    { tab: 'model_api', anchor: 'providers_list', title: '自定义 API 渠道', desc: '管理 Base URL、API Key、协议与默认出口', keywords: ['API 渠道', '渠道', 'API Key', 'Base URL', '凭据池', 'provider', '模型 API'] },
    { tab: 'model_api', anchor: 'gateway_discover', title: '本机网关对接', desc: '发现并导入 Magpie、Sub2API 与通用本机网关', keywords: ['网关', 'Magpie', 'Sub2API', '本机网关', '导入'] },
    { tab: 'model_api', anchor: 'model_meta', title: '模型能力与单价覆盖', desc: '覆盖上下文窗口、最大输出、思考图片能力与单价', keywords: ['模型单价', '单价覆盖', '上下文窗口', '最大输出', '模型能力', 'model-meta'] },
    { tab: 'model_api', anchor: 'local_gateways', title: '通用本机网关配置', desc: '添加 Ollama、LM Studio 等回环地址与插件配置', keywords: ['通用本机网关', 'Ollama', 'LM Studio', '插件配置', 'local-gw'] },
    // 扩展
    { tab: 'extensions', anchor: 'skills_group', title: 'Skills 技能', desc: '管理全局与工作区技能，支持新建、编辑与复制为自定义', keywords: ['Skill', 'Skills', '技能', 'SKILL.md', '新建技能', '复制为自定义', '克隆', '扩展'] },
    { tab: 'extensions', anchor: 'mcp_group', title: 'MCP 服务器', desc: 'MCP 配置注册表落盘并自动同步至目标引擎 CLI', keywords: ['MCP', '服务器', 'transport', 'stdio', '同步引擎', 'MCP 中心'] },
    { tab: 'extensions', anchor: 'plugin_market', title: '插件与扩展市场', desc: '技能市场、MCP 市场与插件中心入口', keywords: ['插件', '扩展市场', '技能市场', 'MCP 市场', '插件中心'] },
    // 工作流
    { tab: 'workflows', anchor: 'default_relay_handoff_mode', title: '默认接力上下文交接模式', desc: '仅指令、附链接或附摘要', keywords: ['交接模式', '接力', '上下文', '仅指令', '附链接', '附摘要', 'handoff'] },
    { tab: 'workflows', anchor: 'relays_group', title: '跨会话接力规则（Relays）', desc: '查看上游到下游的接力规则、触发条件与状态', keywords: ['接力', 'Relay', 'Relays', '跨会话', '新建接力', '上游', '下游', '工作流'] },
    { tab: 'workflows', anchor: 'cron_tasks_group', title: '自定义定时任务', desc: '新建、自然语言速填、启停与管理后台常驻定时任务', keywords: ['Cron', '定时任务', '自定义定时', '常驻任务', 'Dots', '新建定时', '自然语言', '巡检'] },
    { tab: 'workflows', anchor: 'cron_templates', title: '定时任务（Cron）内置模板', desc: '每日晨报、每周复盘与定时巡检只读模板', keywords: ['Cron', '定时任务', '定时', '模板', '调度', '/cron', '速填器'] },
    // Bots 与通道
    { tab: 'bots', anchor: 'bots_overview', title: 'IM 机器人通道概览', desc: '微信、飞书与 Telegram 启用状态及默认路由', keywords: ['Bots', '机器人', 'IM', '微信', '飞书', 'Telegram', '通道', '路由', 'Bots 与通道'] },
    { tab: 'bots', anchor: 'im-wechat', title: '个人微信通道', desc: '独立扫码登录、白名单与上下文令牌', keywords: ['微信', '个人微信', '扫码', 'iLink', 'wechat'] },
    { tab: 'bots', anchor: 'im-feishu', title: '飞书通道', desc: '独立机器人凭据、配对与推送目标', keywords: ['飞书', 'Lark', '机器人', 'feishu'] },
    { tab: 'bots', anchor: 'im-telegram', title: 'Telegram 通道', desc: '独立机器人令牌、代理与配对', keywords: ['Telegram', '电报', 'Bot Token', 'telegram'] },
    { tab: 'bots', anchor: 'im_channels', title: 'IM 实例配置', desc: '完整配置每个通道实例、推送范围与模型执行路由', keywords: ['IM 实例', '通道配置', '推送范围', '模型路由', '配对码'] },
    // 网络与本机
    { tab: 'network_local', anchor: 'workbench_connection', title: '当前工作台连接', desc: '本机内置工作台或远程工作台连接切换', keywords: ['工作台连接', '本机', '远程', '切换工作台', '网络与本机'] },
    { tab: 'network_local', anchor: 'pc_bridge', title: '本机连接 PC Bridge', desc: '在线同步、本机执行模式与解锁 PIN', keywords: ['PC Bridge', '本机连接', '电脑', '同步', '本机执行', 'PIN'] },
    { tab: 'network_local', anchor: 'lan_pairing', title: '手机扫码接力', desc: '局域网或 Tailscale 手机扫码访问与配对', keywords: ['手机扫码', '局域网', 'Tailscale', '二维码', '配对', 'LAN'] },
    { tab: 'network_local', anchor: 'exit_network', title: '出口线路实况与默认分流规则', desc: '物理线路探测与各服务默认出口分流', keywords: ['出口线路', '分流规则', '物理线路', '连通性检测', 'reprobe'] },
    { tab: 'network_local', anchor: 'exits_group', title: '自定义代理出口', desc: '管理 socks5、http 与 direct 自定义出口及端口', keywords: ['出口', '代理', '自定义出口', 'socks5', 'http', '端口', 'clone'] }
  ];

  /* ==================== 二、V2 运行态 ==================== */

  // 四端二级推进视图状态：窄屏先展示左轨菜单，再推入子页详情。
  let v2Stage = 'detail';
  let v2SubModalKind = '';
  let v2SearchActiveIndex = -1;

  // 角色列表异步缓存：首次进入角色页自动拉取并局部刷新。
  const v2RolesState = { loaded: false, loading: false, error: '', assistants: [] };

  // 扩展页异步缓存：Skills、MCP 服务器与插件目录并发拉取。
  const v2ExtensionsState = { loaded: false, loading: false, error: '', skills: [], mcpServers: [], plugins: [], mcpTargetLabels: {} };

  // 工作流页接力规则缓存。
  const v2RelaysState = { loaded: false, loading: false, error: '', relays: [], titles: {} };

  // 工作流页自定义定时任务（/api/dots）列表缓存与交互状态。
  const v2DotsState = { loaded: false, loading: false, error: '', tasks: [], summary: {}, busyIds: new Set(), confirmDeleteId: '', confirmTimer: null };

  /* ==================== 三、通用工具函数 ==================== */

  // 安全取当前工作区目录，供文件预览链接与落盘路径提示共用。
  function getV2WorkspaceDir() {
    return String(
      (state && state.workspaceDir)
      || (state && state.selectedWorkspace && (state.selectedWorkspace.dir || state.selectedWorkspace.path))
      || ''
    ).trim();
  }

  // 生成独立文件预览地址，全部通过新标签页打开，不打断当前设置页。
  function v2FilePreviewUrl(path, workspaceDir) {
    const ws = workspaceDir !== undefined && workspaceDir !== null ? String(workspaceDir) : getV2WorkspaceDir();
    const rel = String(path || '');
    return `/file-preview?workspace=${encodeURIComponent(ws)}&path=${encodeURIComponent(rel)}`;
  }

  // 生成独立原始文件预览地址（用于技能 SKILL.md 查看）。
  function v2RawPreviewUrl(rawPath, workspaceDir) {
    const ws = workspaceDir !== undefined && workspaceDir !== null ? String(workspaceDir) : getV2WorkspaceDir();
    return `/file-preview?raw=${encodeURIComponent(String(rawPath || ''))}&workspace=${encodeURIComponent(ws)}`;
  }

  // 为所有外部链接补齐新标签页与 noopener，避免打断设置页。
  function ensureV2ExternalLinks(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    root.querySelectorAll('a[href^="http"]').forEach(link => {
      if (link.getAttribute('target') !== '_blank') link.setAttribute('target', '_blank');
      const rel = String(link.getAttribute('rel') || '').split(/\s+/).filter(Boolean);
      if (!rel.includes('noopener')) rel.push('noopener');
      link.setAttribute('rel', rel.join(' '));
    });
  }

  // 轻量属性转义，用于 data-v2-anchor 的精确查询。
  function v2EscapeAttr(value) {
    return String(value == null ? '' : value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  // 统一卡片右侧图标按钮：单色线性 SVG，附带 aria-label 与 title。
  function v2IconButton(label, iconSvg, attrs = '', extraClass = '') {
    return `<button type="button" class="soft-btn is-sm v2-card-icon-btn${extraClass ? ' ' + extraClass : ''}" ${attrs} aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${iconSvg}</button>`;
  }

  // 共享图标按钮反馈：纯图标按钮走 spinner→done/error，文字按钮先锁宽避免状态切换折行抖动。
  function v2IconFeedbackApi() {
    try {
      if (typeof window !== 'undefined' && window.IconButtonFeedback && typeof window.IconButtonFeedback.setBusy === 'function') return window.IconButtonFeedback;
      if (typeof globalThis !== 'undefined' && globalThis.IconButtonFeedback && typeof globalThis.IconButtonFeedback.setBusy === 'function') return globalThis.IconButtonFeedback;
    } catch (_) {}
    return null;
  }
  function v2IsFixedIconButton(button) {
    if (!button) return false;
    if (button.dataset?.iconOnly === '1' || button.getAttribute?.('data-icon-only') === '1') return true;
    return Boolean(
      button.classList?.contains?.('v2-card-icon-btn')
      || button.classList?.contains?.('usage-icon-btn')
      || button.classList?.contains?.('mcb-icon-btn')
      || button.classList?.contains?.('ghost-icon-btn')
    );
  }
  function v2LockButtonWidth(button) {
    if (!button?.style || v2IsFixedIconButton(button)) return;
    if (button.style.minWidth) return;
    const width = Math.ceil(Number(button.getBoundingClientRect?.().width || button.offsetWidth || 0));
    if (width > 0) button.style.minWidth = width + 'px';
  }
  function v2FeedbackBusy(button, title = '处理中…') {
    if (!button) return null;
    const feedback = v2IconFeedbackApi();
    v2LockButtonWidth(button);
    if (feedback) {
      try { feedback.setBusy(button, { busyTitle: title }); } catch (_) {}
      return feedback;
    }
    button.disabled = true;
    button.setAttribute?.('aria-busy', 'true');
    if (button.dataset) {
      if (!button.dataset.v2IdleText) button.dataset.v2IdleText = button.textContent || '';
      if (button.textContent !== title) button.textContent = title;
    }
    return null;
  }
  function v2FeedbackDone(button, title = '已完成') {
    if (!button) return null;
    const feedback = v2IconFeedbackApi();
    if (feedback) {
      try { feedback.setDone(button, { doneTitle: title, duration: 1200 }); } catch (_) {}
      return feedback;
    }
    if (button.isConnected) {
      button.disabled = false;
      button.removeAttribute?.('aria-busy');
      if (button.dataset?.v2IdleText) {
        button.textContent = button.dataset.v2IdleText;
        delete button.dataset.v2IdleText;
      }
    }
    return null;
  }
  function v2FeedbackError(button, title = '操作失败，请重试') {
    if (!button) return null;
    const feedback = v2IconFeedbackApi();
    if (feedback) {
      try { feedback.setError(button, { errorTitle: title }); } catch (_) {}
      return feedback;
    }
    if (button.isConnected) {
      button.disabled = false;
      button.removeAttribute?.('aria-busy');
      if (button.dataset?.v2IdleText) {
        button.textContent = button.dataset.v2IdleText;
        delete button.dataset.v2IdleText;
      }
    }
    return null;
  }

  // 搜索命中高亮：先按查询词切分原文再逐段转义，避免破坏 HTML。
  function v2HighlightHtml(text, query) {
    const raw = String(text == null ? '' : text);
    const terms = String(query || '').trim().split(/\s+/).filter(Boolean)
      .map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!terms.length) return escapeHtml(raw);
    const regex = new RegExp('(' + terms.join('|') + ')', 'gi');
    return raw.split(regex).map((part, index) => {
      if (!part) return '';
      return index % 2
        ? `<mark class="settings-search-mark">${escapeHtml(part)}</mark>`
        : escapeHtml(part);
    }).join('');
  }

  // 角色模型自配本地存储：{ [roleId]: { engine, model, effort, access_mode } }。
  function readV2RoleBindings() {
    try {
      const raw = localStorage.getItem('crewdeck_role_model_bindings_v1');
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function writeV2RoleBindings(map) {
    try {
      localStorage.setItem('crewdeck_role_model_bindings_v1', JSON.stringify(map && typeof map === 'object' ? map : {}));
    } catch (_) {}
  }

  // 复制文本：优先 Clipboard API，失败回退旧选区复制。
  async function copyV2Text(text) {
    const value = String(text || '');
    if (!value) return false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch (_) {}
    try {
      if (typeof copyTextSafe === 'function') return await copyTextSafe(value);
    } catch (_) {}
    return false;
  }

  /* ==================== 四、双层 Lab 开关 ==================== */

  // 旧测试期残留的本机关闭键清理：正式版默认启用，不再被历史 '0' 阻塞。
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem('crewdeck_lab_settings_v2') === '0') {
      localStorage.removeItem('crewdeck_lab_settings_v2');
    }
  } catch (_) {}

  // 判定顺序：紧急回退键 -> URL 调试参数 -> 本机开启键 -> 服务端 ui_prefs 默认启用。
  function isSettingsV2Enabled() {
    try {
      if (localStorage.getItem('crewdeck_settings_legacy_v1') === '1') return false;
    } catch (_) {}
    try {
      const search = String(location.search || '');
      if (/(?:^|[?&])(?:lab=1|settings_v2=1|lab_settings_v2=1)(?:&|$)/.test(search)) return true;
    } catch (_) {}
    try {
      if (localStorage.getItem('crewdeck_lab_settings_v2') === '1') return true;
    } catch (_) {}
    return Boolean(state && state.uiPrefs && state.uiPrefs.lab_settings_v2 === true);
  }

  // 切换本机预览与全局默认；若设置弹窗处于打开态则先走脏守卫再重开对应版本。
  function setSettingsV2LabEnabled(enabled, { persistRemote = false, reopen = true, clearLocal = false } = {}) {
    const next = Boolean(enabled);
    try {
      if (clearLocal) localStorage.removeItem('crewdeck_lab_settings_v2');
      else localStorage.setItem('crewdeck_lab_settings_v2', next ? '1' : '0');
    } catch (_) {}
    if (persistRemote && typeof saveUiPrefs === 'function') {
      try { saveUiPrefs({ lab_settings_v2: next }); } catch (_) {}
    }
    if (reopen && typeof isSettingsSheetOpen === 'function' && isSettingsSheetOpen()) {
      const proceed = () => {
        if (typeof openSettingsSheet === 'function') {
          openSettingsSheet('general', next ? {} : { forceLegacy: true });
        }
      };
      if (typeof guardSettingsLeave === 'function') guardSettingsLeave('切换设置版本', proceed);
      else proceed();
    }
  }

  /* ==================== 五、跨页搜索 ==================== */

  // 合并静态索引与当前运行态动态实体（角色、渠道、引擎、技能、MCP、接力、出口）。
  function collectV2SearchEntries() {
    const entries = SETTINGS_V2_STATIC_INDEX.map(item => ({ ...item, keywords: Array.isArray(item.keywords) ? item.keywords.slice() : [] }));
    try {
      (Array.isArray(state.customProviders) ? state.customProviders : []).forEach(provider => {
        if (!provider || !provider.id) return;
        entries.push({
          tab: 'model_api',
          anchor: 'provider-' + provider.id,
          title: provider.name || provider.id,
          desc: provider.base_url || '自定义 API 渠道',
          keywords: ['渠道', 'API', provider.id, provider.protocol || '']
        });
      });
      (Array.isArray(state.engines) ? state.engines : []).forEach(engine => {
        if (!engine || !engine.id) return;
        const title = typeof cleanEngineTitle === 'function' ? cleanEngineTitle(engine.id) : (engine.name || engine.id);
        entries.push({
          tab: 'agents',
          anchor: 'engine-' + engine.id,
          title,
          desc: engine.auth_detail || engine.login_hint || '内置 CLI 引擎',
          keywords: ['引擎', 'CLI', '账号', engine.id]
        });
      });
      if (typeof installedExternalClis === 'function') {
        const externalClis = installedExternalClis();
        // 已启用外部 CLI 已并入上方模型服务列表，索引锚点与主列表卡片一致。
        externalClis.filter(cli => cli && cli.id && cli.enabled !== false).forEach(cli => {
          const eid = 'ext:' + String(cli.id).replace(/^ext:/, '');
          entries.push({
            tab: 'agents',
            anchor: 'engine-' + eid,
            title: cli.name || cli.id,
            desc: cli.auth_detail || '外部 CLI 模型服务',
            keywords: ['引擎', 'CLI', '账号', '外部', eid, cli.id, cli.logged_in ? '已就绪' : '待授权']
          });
        });
        // 仅已停用外部 CLI 留在底部已停用区块，索引与底部卡片锚点保持一致。
        externalClis.filter(cli => cli && cli.id && cli.enabled === false).forEach(cli => {
          entries.push({
            tab: 'agents',
            anchor: 'cli-' + cli.id,
            title: cli.name || cli.id,
            desc: '本机已发现外部 CLI（已停用）',
            keywords: ['CLI', '外部', '已停用', cli.id]
          });
        });
      }
      (v2ExtensionsState.skills || []).forEach(skill => {
        const id = skill.slug || skill.id;
        if (!id) return;
        entries.push({
          tab: 'extensions',
          anchor: 'skill-' + id,
          title: skill.name || id,
          desc: skill.description || skill.summary || 'Skill 技能',
          keywords: ['Skill', '技能', id, skill.layer || '']
        });
      });
      (v2ExtensionsState.mcpServers || []).forEach(server => {
        if (!server || !server.id) return;
        entries.push({
          tab: 'extensions',
          anchor: 'mcp-' + server.id,
          title: server.name || server.id,
          desc: server.description || server.url || server.command || 'MCP 服务器',
          keywords: ['MCP', server.id, server.transport || '']
        });
      });
      (v2RelaysState.relays || []).forEach(relay => {
        if (!relay || !relay.id) return;
        const title = (v2RelaysState.titles && v2RelaysState.titles[relay.target_thread_id]) || relay.title || relay.name || ('接力 ' + relay.id);
        entries.push({
          tab: 'workflows',
          anchor: 'relay-' + relay.id,
          title,
          desc: relay.prompt || '跨会话接力规则',
          keywords: ['接力', 'Relay', 'Cron', relay.id]
        });
      });
      // 动态索引自定义定时任务，支持按任务名、表达式或目标关键词跳转定位。
      (v2DotsState.tasks || []).forEach(task => {
        if (!task || !task.id) return;
        entries.push({
          tab: 'workflows',
          anchor: 'cron-task-' + task.id,
          title: task.title || task.id,
          desc: '定时任务 · ' + (task.schedule_expr || '') + ' · ' + (task.goal_prompt || '').slice(0, 48),
          keywords: ['定时任务', 'cron', task.title || '', task.schedule_expr || '']
        });
      });
      const customExitIds = new Set(Object.keys(state.customExits || {}));
      (Array.isArray(state.exits) ? state.exits : []).filter(ex => ex && ex.id && customExitIds.has(ex.id)).forEach(ex => {
        entries.push({
          tab: 'network_local',
          anchor: 'exit-' + ex.id,
          title: ex.name || ex.id,
          desc: `${ex.mode || 'direct'}://${ex.upstream_host || ''}:${ex.upstream_port || ''}`,
          keywords: ['出口', '代理', ex.id, ex.mode || '']
        });
      });
    } catch (_) {}
    return entries.filter(entry => entry && entry.tab !== 'roles');
  }

  // 按查询词匹配全部静态与动态条目；多词按 AND 关系过滤。
  function queryV2SearchEntries(rawQuery) {
    const query = String(rawQuery || '').trim();
    if (!query) return [];
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const visible = new Set(getV2VisibleTabs());
    return collectV2SearchEntries().filter(entry => {
      if (!visible.has(entry.tab)) return false;
      const haystack = `${entry.title || ''} ${entry.desc || ''} ${(entry.keywords || []).join(' ')} ${V2_TAB_META[entry.tab]?.title || ''}`.toLowerCase();
      return terms.every(term => haystack.includes(term));
    });
  }

  // 渲染按子页分组的跨页搜索结果列表。
  function renderV2SearchResultsHtml(query, matches) {
    if (!matches.length) {
      return `<div class="v2-search-empty"><strong>没有匹配的设置项</strong><p>试试搜索「思考翻译」「Bark」「角色」「MCP」「Cron」「出口」等关键词。</p></div>`;
    }
    const groups = new Map();
    matches.forEach((entry, index) => {
      if (!groups.has(entry.tab)) groups.set(entry.tab, []);
      groups.get(entry.tab).push({ ...entry, index });
    });
    const sections = V2_TAB_ORDER.filter(tab => groups.has(tab)).map(tab => {
      const items = groups.get(tab).map(entry => `
        <button type="button" class="v2-search-hit-card" data-v2-search-jump="${escapeHtml(entry.tab)}" data-v2-search-anchor="${escapeHtml(entry.anchor)}" data-v2-search-index="${entry.index}">
          <span class="v2-search-hit-tab">${escapeHtml(V2_TAB_META[tab]?.title || tab)}</span>
          <strong class="v2-search-hit-title">${v2HighlightHtml(entry.title, query)}</strong>
          <span class="v2-search-hit-desc">${v2HighlightHtml(entry.desc || '', query)}</span>
        </button>`).join('');
      return `<section class="v2-search-result-group" data-v2-search-group="${escapeHtml(tab)}">
        <h5>${escapeHtml(V2_TAB_META[tab]?.title || tab)} <span class="v2-search-group-count">${groups.get(tab).length}</span></h5>
        <div class="v2-search-hit-list">${items}</div>
      </section>`;
    }).join('');
    return `<div class="v2-search-results-head"><strong>跨页搜索结果</strong><span>共 ${matches.length} 项 · ↑↓ 选择 · Enter 跳转 · Esc 清空</span></div>${sections}`;
  }

  // 实时搜索主流程：更新外壳标记、左轨命中计数与右侧结果视图。
  function applyV2Search(rawQuery) {
    const shell = document.querySelector('.settings-v2-shell');
    if (!shell) return;
    const query = String(rawQuery || '').trim();
    const matches = query ? queryV2SearchEntries(query) : [];
    v2SearchActiveIndex = -1;
    shell.dataset.v2Searching = query ? 'true' : 'false';
    const clearBtn = shell.querySelector('[data-v2-search-clear]');
    if (clearBtn) clearBtn.hidden = !query;
    shell.querySelectorAll('.v2-nav-item').forEach(btn => {
      const tab = btn.dataset.v2Tab || btn.dataset.settingsTab || '';
      const badge = btn.querySelector('.v2-nav-hit-badge');
      const count = query ? matches.filter(item => item.tab === tab).length : 0;
      if (badge) {
        badge.hidden = !count;
        badge.textContent = count ? String(count) : '';
      }
    });
    const resultsView = shell.querySelector('[data-v2-search-results]');
    const normal = shell.querySelector('[data-v2-normal-content]');
    const status = shell.querySelector('[data-settings-search-status]');
    if (!query) {
      if (resultsView) { resultsView.hidden = true; resultsView.innerHTML = ''; }
      if (normal) normal.hidden = false;
      if (status) status.textContent = '';
      return;
    }
    if (normal) normal.hidden = true;
    if (resultsView) {
      resultsView.hidden = false;
      resultsView.innerHTML = renderV2SearchResultsHtml(query, matches);
    }
    if (status) status.textContent = matches.length ? `${matches.length} 个跨页匹配项` : '没有匹配的设置项';
  }

  // 结果列表键盘导航：上下移动高亮项。
  function moveV2SearchActive(delta) {
    const shell = document.querySelector('.settings-v2-shell');
    if (!shell) return;
    const cards = Array.from(shell.querySelectorAll('.v2-search-hit-card'));
    if (!cards.length) return;
    v2SearchActiveIndex = (v2SearchActiveIndex + delta + cards.length) % cards.length;
    cards.forEach((card, index) => card.classList.toggle('is-active', index === v2SearchActiveIndex));
    const active = cards[v2SearchActiveIndex];
    if (active) {
      if (typeof scrollChildIntoContainer === 'function') scrollChildIntoContainer(null, active, { block: 'nearest' });
      else active.scrollIntoView?.({ block: 'nearest' });
    }
  }

  // 打开目标子页后定位并高亮对应设置项，自动展开父级折叠区。
  function applyV2AnchorHighlight(anchor) {
    const key = String(anchor || '').trim();
    if (!key) return;
    const run = () => {
      const pane = $('settingsPane');
      if (!pane) return;
      let target = null;
      try { target = pane.querySelector(`[data-v2-anchor="${v2EscapeAttr(key)}"]`); } catch (_) {}
      if (!target) {
        target = Array.from(pane.querySelectorAll('[data-v2-anchor]')).find(node => node.dataset.v2Anchor === key) || null;
      }
      // 兼容仅有元素 ID 的锚点（如 pushEventScopeFold），避免搜索跳转落空。
      if (!target) {
        const byId = (typeof document !== 'undefined' && typeof document.getElementById === 'function' ? document.getElementById(key) : null)
          || (() => { try { return pane.querySelector('#' + String(key).replace(/([^\w-])/g, '\\$1')); } catch (_) { return null; } })();
        if (byId && (!pane.contains || pane.contains(byId))) target = byId;
      }
      if (!target) return;
      const details = target.closest('details');
      if (details) details.open = true;
      if (typeof scrollChildIntoContainer === 'function') {
        scrollChildIntoContainer(null, target, { block: 'center' });
      } else {
        try { target.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch (_) {
          try { target.scrollIntoView({ block: 'center' }); } catch (_) {}
        }
      }
      target.classList.add('is-v2-search-highlight');
      if (typeof setTimeout === 'function') {
        setTimeout(() => { try { target.classList.remove('is-v2-search-highlight'); } catch (_) {} }, 2600);
      }
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else run();
  }

  /* ==================== 六、统一实体卡片渲染 ==================== */

  // 列表卡片统一结构：单色线性图标 + 名称与等宽标识 + 简介 + 能力胶囊 + 右侧固定操作区。
  function renderV2EntityCard({ id, anchor, iconSvg, name, slug, sourceBadge, desc, pills = [], primaryLabel, primaryAttrs = '', extraActionsHtml = '' }) {
    return `<article class="v2-entity-card" data-v2-card-id="${escapeHtml(id || '')}" data-v2-anchor="${escapeHtml(anchor || '')}">
      <div class="v2-card-icon">${iconSvg || V2_ICONS.sliders}</div>
      <div class="v2-card-body">
        <div class="v2-card-title-row">
          <strong class="v2-card-name">${escapeHtml(name || '')}</strong>
          ${slug ? `<code class="v2-slug-badge mono">${escapeHtml(slug)}</code>` : ''}
          ${sourceBadge ? `<span class="v2-source-badge">${escapeHtml(sourceBadge)}</span>` : ''}
        </div>
        <p class="v2-card-desc" title="${escapeHtml(desc || '')}">${escapeHtml(desc || '')}</p>
        ${pills.length ? `<div class="v2-cap-pills">${pills.map(p => {
          const label = p && typeof p === 'object' ? p.label : p;
          const nowrap = p && typeof p === 'object' && p.nowrap;
          return `<span class="v2-cap-pill"${nowrap ? ' style="flex-shrink:0;white-space:nowrap"' : ''}>${escapeHtml(label)}</span>`;
        }).join('')}</div>` : ''}
      </div>
      <div class="v2-card-actions">
        ${primaryLabel ? `<button type="button" class="soft-btn is-sm v2-card-edit-btn" style="white-space:nowrap;flex-shrink:0" ${primaryAttrs}>${escapeHtml(primaryLabel)}</button>` : ''}
        ${extraActionsHtml}
      </div>
    </article>`;
  }

  // 分组头：标题、数量与右侧组内操作。
  function renderV2GroupHead(title, count = '', actionsHtml = '') {
    return `<div class="v2-group-head">
      <div class="v2-group-title"><h4>${escapeHtml(title)}</h4>${count !== '' && count !== null && count !== undefined ? `<span class="v2-group-count">${escapeHtml(String(count))}</span>` : ''}</div>
      <div class="v2-group-actions">${actionsHtml}</div>
    </div>`;
  }

  // 落盘路径与覆盖说明透明条。
  function renderV2StorageNote(text) {
    return `<div class="v2-storage-path-note">${escapeHtml(text)}</div>`;
  }

  // 空态提示。
  function renderV2Empty(text) {
    return `<div class="quota-note v2-empty-note">${escapeHtml(text)}</div>`;
  }

  /* ==================== 七、二级弹窗表单模板 ==================== */

  // 通用表单字段渲染辅助。
  function v2Field(label, controlHtml, wide = false) {
    return `<label class="gen-field${wide ? ' is-wide' : ''}"><span class="field-label">${escapeHtml(label)}</span>${controlHtml}</label>`;
  }

  function v2SelectHtml(name, options, selected, extraAttrs = '') {
    const rows = (options || []).map(([value, label]) => `<option value="${escapeHtml(value)}"${String(value) === String(selected == null ? '' : selected) ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('');
    return `<select class="clean-input" name="${escapeHtml(name)}" ${extraAttrs}>${rows}</select>`;
  }

  function v2EngineOptions(selected) {
    const rows = [['', '跟随默认引擎']];
    (Array.isArray(state.engines) ? state.engines : []).forEach(engine => {
      if (!engine || !engine.id) return;
      const label = typeof cleanEngineTitle === 'function' ? cleanEngineTitle(engine.id) : (engine.name || engine.id);
      if (!rows.some(row => row[0] === engine.id)) rows.push([engine.id, label]);
    });
    (Array.isArray(state.customProviders) ? state.customProviders : []).forEach(provider => {
      if (!provider || !provider.id) return;
      if (!rows.some(row => row[0] === provider.id)) rows.push([provider.id, provider.name || provider.id]);
    });
    if (!rows.some(row => row[0] === 'local')) rows.push(['local', '本机模型（local）']);
    const current = String(selected || '');
    if (current && !rows.some(row => row[0] === current)) rows.push([current, current]);
    return rows;
  }

  // 外链、技能目录与子代理别名表单：保留原 data-wb-custom-form 与全部字段名。
  function renderV2WbCustomForm() {
    const wc = (state.workbenchCustomization && typeof state.workbenchCustomization === 'object') ? state.workbenchCustomization : {};
    const showAdminUrl = typeof serverSettingsVisible === 'function' ? serverSettingsVisible('show_admin_panel') : true;
    const skillLines = Object.entries(wc.extra_skill_dirs || {}).map(([name, rel]) => `${name}=${rel}`).join('\n');
    const aliasLines = Object.entries(wc.subagent_aliases || {}).map(([alias, target]) => `${alias}=${target}`).join('\n');
    const domains = Array.isArray(wc.extra_auth_domains) ? wc.extra_auth_domains.join(', ') : '';
    return `<form class="gen-form-grid" data-wb-custom-form data-v2-form-label="外链、技能目录与子代理别名">
      ${showAdminUrl
        ? `<label class="gen-field is-wide"><span class="field-label">管理台外链 URL</span><input class="clean-input mono" name="admin_panel_url" value="${escapeHtml(state.adminPanelUrl || wc.admin_panel_url || '')}" placeholder="留空则隐藏管理工作台入口" autocomplete="off" /></label>`
        : `<input type="hidden" name="admin_panel_url" value="${escapeHtml(state.adminPanelUrl || wc.admin_panel_url || '')}" />`}
      <label class="gen-field is-wide"><span class="field-label">受信任外部技能目录（每行 name=rel_path）</span><textarea class="clean-input mono gen-textarea" name="extra_skill_dirs" rows="3" placeholder="名称=相对路径（每行一条）">${escapeHtml(skillLines)}</textarea></label>
      <label class="gen-field is-wide"><span class="field-label">终端登录授权域名（逗号分隔）</span><input class="clean-input mono" name="extra_auth_domains" value="${escapeHtml(domains)}" placeholder="输入域名，逗号分隔" autocomplete="off" /></label>
      <label class="gen-field is-wide"><span class="field-label">子代理自定义别名（每行 alias=engine[:model]）</span><textarea class="clean-input mono gen-textarea" name="subagent_aliases" rows="3" placeholder="别名=引擎:模型（每行一条）">${escapeHtml(aliasLines)}</textarea></label>
      <div class="gen-form-actions"><button type="submit" class="soft-btn is-accent">保存高级配置</button></div>
    </form>`;
  }

  // 终端快捷登录表单：支持新增与编辑回填，沿用原 data-pty-login-form 契约。
  function renderV2PtyLoginForm(item = null) {
    const showExit = typeof serverSettingsVisible === 'function' ? serverSettingsVisible('show_exits') : true;
    const current = item && typeof item === 'object' ? item : {};
    const exitValue = current.exit_id || (typeof settingsDirectExitId === 'function' ? settingsDirectExitId() : '');
    const exitOptions = typeof settingsExitOptions === 'function' ? settingsExitOptions(exitValue, null) : '';
    return `<form class="gen-form-grid" data-pty-login-form data-v2-form-label="自定义终端快捷登录">
      <label class="gen-field"><span class="field-label">ID</span><input class="clean-input mono" name="id" value="${escapeHtml(current.id || '')}" placeholder="输入标识" pattern="[A-Za-z0-9_-]{1,32}" required autocomplete="off" /></label>
      <label class="gen-field"><span class="field-label">按钮名</span><input class="clean-input" name="label" value="${escapeHtml(current.label || '')}" placeholder="输入按钮名称" maxlength="32" required autocomplete="off" /></label>
      <label class="gen-field"><span class="field-label">登录命令</span><input class="clean-input mono" name="cmd" value="${escapeHtml(current.cmd || '')}" placeholder="输入执行命令" maxlength="200" required autocomplete="off" /></label>
      ${showExit
        ? `<label class="gen-field"><span class="field-label">出口</span><select class="clean-input" name="exit_id">${exitOptions}</select></label>`
        : `<input type="hidden" name="exit_id" value="${escapeHtml(exitValue)}" />`}
      <div class="gen-form-actions"><button type="submit" class="soft-btn is-accent">${current.id ? '保存快捷登录' : '添加登录按钮'}</button><span class="quota-note">保存后立即刷新终端登录菜单。</span></div>
    </form>`;
  }

  // 模型能力与单价覆盖表单：字段与后端 /api/settings/model-metadata 契约保持一致。
  function renderV2ModelMetaForm(entry = null) {
    const modelId = entry ? String(entry.modelId || '') : '';
    const meta = entry && entry.meta && typeof entry.meta === 'object' ? entry.meta : {};
    const windowSize = meta.context_window ?? meta.contextWindow ?? '';
    const maxTokens = meta.max_tokens ?? meta.maxTokens ?? '';
    const reasoning = meta.reasoning === true;
    const image = Array.isArray(meta.input) && meta.input.includes('image');
    return `<form class="gen-form-grid" data-model-meta-form data-v2-form-label="模型能力与单价覆盖">
      <label class="gen-field is-wide"><span class="field-label">模型 ID</span><input class="clean-input mono" name="model_id" value="${escapeHtml(modelId)}" placeholder="输入模型 ID" required autocomplete="off" /></label>
      <label class="gen-field"><span class="field-label">上下文窗口</span><input class="clean-input mono" name="context_window" type="number" min="1" value="${escapeHtml(String(windowSize ?? ''))}" placeholder="输入 token 数" /></label>
      <label class="gen-field"><span class="field-label">最大输出</span><input class="clean-input mono" name="max_tokens" type="number" min="1" value="${escapeHtml(String(maxTokens ?? ''))}" placeholder="输入 token 数" /></label>
      <label class="gen-field"><span class="field-label">输入 $/1M</span><input class="clean-input mono" name="in_per_1m" type="number" min="0" step="0.0001" value="${escapeHtml(String(meta.in_per_1m ?? ''))}" placeholder="输入单价" /></label>
      <label class="gen-field"><span class="field-label">缓存 $/1M</span><input class="clean-input mono" name="cache_per_1m" type="number" min="0" step="0.0001" value="${escapeHtml(String(meta.cache_per_1m ?? ''))}" placeholder="输入单价" /></label>
      <label class="gen-field"><span class="field-label">输出 $/1M</span><input class="clean-input mono" name="out_per_1m" type="number" min="0" step="0.0001" value="${escapeHtml(String(meta.out_per_1m ?? ''))}" placeholder="输入单价" /></label>
      <div class="gen-field is-wide"><span class="field-label">能力</span><div class="gen-check-row"><label><input type="checkbox" name="reasoning"${reasoning ? ' checked' : ''} /> 支持思考</label><label><input type="checkbox" name="image"${image ? ' checked' : ''} /> 支持图片</label></div></div>
      <div class="gen-form-actions"><button type="submit" class="soft-btn is-accent">保存覆盖</button><span class="quota-note">留空的字段保持原值；单价按每百万 Token 计。</span></div>
    </form>`;
  }

  // 通用本机网关表单。
  function renderV2LocalGwForm() {
    return `<form class="gen-form-grid" data-local-gw-form data-v2-form-label="通用本机网关">
      <label class="gen-field"><span class="field-label">名称</span><input class="clean-input" name="name" placeholder="输入网关名称" autocomplete="off" /></label>
      <label class="gen-field"><span class="field-label">地址</span><input class="clean-input mono" name="url" placeholder="输入接口地址" required autocomplete="off" /></label>
      <label class="gen-field"><span class="field-label">协议</span><select class="clean-input" name="protocol"><option value="openai">openai</option><option value="openai-responses">openai-responses</option><option value="anthropic">anthropic</option></select></label>
      <div class="gen-form-actions"><button type="submit" class="soft-btn is-accent">添加本机网关</button><span class="quota-note">仅支持本机地址（127.0.0.1）。</span></div>
    </form>`;
  }

  // 本机网关插件配置表单。
  function renderV2GwPluginForm() {
    const plugin = state.gatewayPluginConfig && typeof state.gatewayPluginConfig === 'object' ? state.gatewayPluginConfig : {};
    return `<form class="gen-form-grid gen-plugin-form" data-gw-plugin-form data-v2-form-label="网关插件配置">
      <label class="gen-field"><span class="field-label">面板地址</span><input class="clean-input mono" name="panel_url" value="${escapeHtml(plugin.panel_url || '')}" placeholder="输入服务地址" autocomplete="off" /></label>
      <label class="gen-field"><span class="field-label">面板 Host</span><input class="clean-input mono" name="panel_host" value="${escapeHtml(plugin.panel_host || '')}" placeholder="输入域名" autocomplete="off" /></label>
      <label class="gen-field"><span class="field-label">Sub2API 关注用户名</span><input class="clean-input mono" name="sub2api_admin_user" value="${escapeHtml(plugin.sub2api_admin_user || '')}" placeholder="留空或 * 显示全部" autocomplete="off" /></label>
      <div class="gen-form-actions"><button type="submit" class="soft-btn is-accent">保存插件配置</button></div>
    </form>`;
  }

  // 自定义代理出口表单：新增/编辑/复制共用，保留原 data-custom-exit-form 字段。
  function renderV2CustomExitForm(exit = null, mode = 'new') {
    const current = exit && typeof exit === 'object' ? exit : {};
    const exitMode = ['socks5', 'http', 'direct'].includes(current.mode) ? current.mode : 'socks5';
    const idReadonly = mode === 'edit' ? ' readonly' : '';
    return `<form class="gen-form-grid" data-custom-exit-form data-v2-form-label="自定义代理出口">
      <label class="gen-field"><span class="field-label">出口 ID</span><input class="clean-input mono" name="id" value="${escapeHtml(current.id || '')}" placeholder="输入出口标识" pattern="[A-Za-z0-9_-]{1,32}" required autocomplete="off"${idReadonly} /></label>
      <label class="gen-field"><span class="field-label">名称</span><input class="clean-input" name="name" value="${escapeHtml(current.name || '')}" placeholder="输入出口名称" autocomplete="off" /></label>
      <label class="gen-field"><span class="field-label">模式</span><select class="clean-input" name="mode"><option value="socks5"${exitMode === 'socks5' ? ' selected' : ''}>socks5</option><option value="http"${exitMode === 'http' ? ' selected' : ''}>http</option><option value="direct"${exitMode === 'direct' ? ' selected' : ''}>direct</option></select></label>
      <label class="gen-field"><span class="field-label">代理主机</span><input class="clean-input mono" name="upstream_host" value="${escapeHtml(current.upstream_host || '')}" placeholder="主机地址" autocomplete="off" /></label>
      <label class="gen-field"><span class="field-label">端口</span><input class="clean-input mono" name="upstream_port" type="number" min="1" max="65535" value="${escapeHtml(String(current.upstream_port ?? ''))}" placeholder="端口号" /></label>
      <div class="gen-form-actions"><button type="submit" class="soft-btn is-accent">保存出口</button><span class="quota-note">内置线路不可覆盖；同一标识会更新现有线路，直连无需填写主机与端口。</span></div>
    </form>`;
  }

  // 角色配置表单：字段完整覆盖名称、slug、简介、默认引擎/模型、思考深度、访问权限、Skills 与系统提示词。
  function renderV2RoleForm(mode, role, binding) {
    const current = role && typeof role === 'object' ? role : {};
    const bind = binding && typeof binding === 'object' ? binding : {};
    const skills = Array.isArray(current.default_skills) ? current.default_skills.join(', ') : String(current.default_skills || '');
    const slugReadonly = mode === 'edit' ? ' readonly' : '';
    const effortOptions = [['auto', '自动'], ['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '极高']];
    const access = bind.access_mode === 'read_only' ? 'read_only' : 'read_write';
    return `<form class="gen-form-grid" data-v2-entity-form="role" data-v2-form-label="角色配置" data-v2-role-mode="${escapeHtml(mode || 'new')}" data-v2-role-id="${escapeHtml(current.id || '')}">
      <label class="gen-field"><span class="field-label">角色名称</span><input class="clean-input" name="name" value="${escapeHtml(current.name || '')}" placeholder="输入角色名称" required autocomplete="off" /></label>
      <label class="gen-field"><span class="field-label">标识 Slug</span><input class="clean-input mono" name="slug" value="${escapeHtml(current.id || '')}" placeholder="小写字母、数字或短横线" pattern="[a-z0-9_-]{1,48}" required autocomplete="off"${slugReadonly} /></label>
      <label class="gen-field is-wide"><span class="field-label">简介</span><input class="clean-input" name="description" value="${escapeHtml(current.description || '')}" placeholder="一句话说明角色用途" autocomplete="off" /></label>
      <label class="gen-field"><span class="field-label">默认引擎</span>${v2SelectHtml('engine', v2EngineOptions(bind.engine || ''), bind.engine || '')}</label>
      <label class="gen-field"><span class="field-label">默认模型</span><input class="clean-input mono" name="model" value="${escapeHtml(bind.model || '')}" placeholder="留空跟随引擎默认模型" autocomplete="off" /></label>
      <label class="gen-field"><span class="field-label">思考深度</span>${v2SelectHtml('effort', effortOptions, bind.effort || 'auto')}</label>
      <label class="gen-field"><span class="field-label">访问权限</span><select class="clean-input" name="access_mode"><option value="read_only"${access === 'read_only' ? ' selected' : ''}>只读探查</option><option value="read_write"${access === 'read_write' ? ' selected' : ''}>读写执行</option></select></label>
      <label class="gen-field is-wide"><span class="field-label">默认 Skills（逗号分隔）</span><input class="clean-input mono" name="default_skills" value="${escapeHtml(skills)}" placeholder="例如 code-review, test-driven-development" autocomplete="off" /></label>
      <label class="gen-field is-wide"><span class="field-label">系统提示词 Markdown</span><textarea class="clean-input gen-textarea" name="system_prompt" rows="6" placeholder="填写角色系统提示词…">${escapeHtml(current.system_prompt || '')}</textarea></label>
    </form>`;
  }

  // 角色模型配置表单：用于内置模板卡片的「配置模型」入口，仅写本地绑定表。
  function renderV2RoleModelForm(role, binding) {
    const bind = binding && typeof binding === 'object' ? binding : {};
    const effortOptions = [['auto', '自动'], ['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '极高']];
    const access = bind.access_mode === 'read_only' ? 'read_only' : 'read_write';
    return `<form class="gen-form-grid" data-v2-entity-form="role-model" data-v2-form-label="角色模型配置" data-v2-role-id="${escapeHtml(role?.id || '')}">
      <div class="gen-field is-wide"><span class="field-label">角色</span><strong>${escapeHtml(role?.name || role?.id || '')}</strong><small class="quota-note">只读模板的模型绑定仅保存在当前浏览器，不影响内置模板本身。</small></div>
      <label class="gen-field"><span class="field-label">默认引擎</span>${v2SelectHtml('engine', v2EngineOptions(bind.engine || ''), bind.engine || '')}</label>
      <label class="gen-field"><span class="field-label">默认模型</span><input class="clean-input mono" name="model" value="${escapeHtml(bind.model || '')}" placeholder="留空跟随引擎默认模型" autocomplete="off" /></label>
      <label class="gen-field"><span class="field-label">思考深度</span>${v2SelectHtml('effort', effortOptions, bind.effort || 'auto')}</label>
      <label class="gen-field"><span class="field-label">访问权限</span><select class="clean-input" name="access_mode"><option value="read_only"${access === 'read_only' ? ' selected' : ''}>只读探查</option><option value="read_write"${access === 'read_write' ? ' selected' : ''}>读写执行</option></select></label>
    </form>`;
  }

  // 自定义技能编辑表单：新建、编辑与复制为自定义共用。
  function renderV2SkillForm(mode, data) {
    const current = data && typeof data === 'object' ? data : {};
    const tags = Array.isArray(current.tags) ? current.tags.join(', ') : String(current.tags || '');
    const slugReadonly = mode === 'edit' ? ' readonly' : '';
    return `<form class="gen-form-grid" data-v2-entity-form="skill" data-v2-form-label="自定义技能" data-v2-skill-mode="${escapeHtml(mode || 'new')}">
      <label class="gen-field"><span class="field-label">技能名称</span><input class="clean-input" name="name" value="${escapeHtml(current.name || '')}" placeholder="输入技能名称" required autocomplete="off" /></label>
      <label class="gen-field"><span class="field-label">标识 Slug</span><input class="clean-input mono" name="slug" value="${escapeHtml(current.slug || '')}" placeholder="小写字母、数字或短横线" required autocomplete="off"${slugReadonly} /></label>
      <label class="gen-field is-wide"><span class="field-label">简介</span><input class="clean-input" name="description" value="${escapeHtml(current.description || '')}" placeholder="一句话说明技能用途" autocomplete="off" /></label>
      <label class="gen-field is-wide"><span class="field-label">标签（逗号分隔）</span><input class="clean-input" name="tags" value="${escapeHtml(tags)}" placeholder="输入标签，逗号分隔" autocomplete="off" /></label>
      <label class="gen-field is-wide"><span class="field-label">正文 Markdown</span><textarea class="clean-input mono gen-textarea" name="body" rows="10" placeholder="填写技能说明与执行指令…">${escapeHtml(current.body || '')}</textarea></label>
    </form>`;
  }

  // Cron 模板复制为自定义表单：可微调表达式与提示词，并一键复制 /cron 指令。
  function renderV2CronForm(template) {
    const current = template && typeof template === 'object' ? template : V2_CRON_TEMPLATES[0];
    return `<form class="gen-form-grid" data-v2-entity-form="cron" data-v2-form-label="定时任务模板">
      <label class="gen-field is-wide"><span class="field-label">模板名称</span><input class="clean-input" name="name" value="${escapeHtml(current.name || '')}" placeholder="输入任务名称" autocomplete="off" /></label>
      <label class="gen-field is-wide"><span class="field-label">Cron 表达式</span><input class="clean-input mono" name="expression" value="${escapeHtml(current.expression || '')}" placeholder="例如 0 8 * * *" autocomplete="off" /></label>
      <label class="gen-field is-wide"><span class="field-label">提示词</span><textarea class="clean-input gen-textarea" name="prompt" rows="6" placeholder="填写定时任务提示词…">${escapeHtml(current.prompt || '')}</textarea></label>
      <div class="gen-form-actions"><button type="button" class="soft-btn" data-v2-cron-copy-command="1">复制 /cron 指令</button><span class="quota-note">可在对话输入框直接粘贴该指令创建或调整定时任务。</span></div>
    </form>`;
  }

  // 将秒级 Unix 时间戳格式化为 24 小时制「MM-DD HH:mm」本地时间。
  function formatV2CronNextTime(ts) {
    const num = Number(ts);
    if (!Number.isFinite(num) || num <= 0) return '';
    const date = new Date(num < 1e12 ? num * 1000 : num);
    if (Number.isNaN(date.getTime())) return '';
    const pad = value => String(value).padStart(2, '0');
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  // 列出可供常驻任务选择的原生 CLI 引擎（排除 custom_* 与 local），为空时回退内置三项。
  function v2CronNativeEngines() {
    let rows = [];
    if (typeof nativeCliEngines === 'function') {
      try { rows = nativeCliEngines() || []; } catch (_) { rows = []; }
    } else if (Array.isArray(state.engines)) {
      rows = state.engines.filter(engine => engine && engine.id && !String(engine.id).startsWith('custom_') && engine.id !== 'local');
    }
    const seen = new Set();
    const list = [];
    rows.forEach(row => {
      const id = String(row?.id || row?.engine || '').trim();
      if (!id || seen.has(id) || id.startsWith('custom_') || id === 'local') return;
      seen.add(id);
      const label = typeof cleanEngineTitle === 'function' ? cleanEngineTitle(id) : (row.name || id);
      list.push({ id, label: label || id });
    });
    if (!list.length) {
      [['agy', 'AGY'], ['codex', 'Codex'], ['claude', 'Claude Code']].forEach(([id, name]) => {
        if (seen.has(id)) return;
        seen.add(id);
        list.push({ id, label: typeof cleanEngineTitle === 'function' ? cleanEngineTitle(id) : name });
      });
    }
    return list;
  }

  // 按引擎账号池生成运行账号下拉选项，无记录时兜底默认账号。
  function v2CronAccountOptionsHtml(engine, selected) {
    const engineId = String(engine || 'agy').trim() || 'agy';
    const items = Array.isArray(state.engineAccounts?.[engineId]?.items) ? state.engineAccounts[engineId].items : [];
    const rows = [];
    items.forEach(item => {
      if (!item) return;
      const id = String(item.id || item.account_id || item.name || '').trim();
      if (!id || rows.some(row => row[0] === id)) return;
      const label = item.name || item.label || item.account_label || id;
      rows.push([id, label]);
    });
    if (!rows.length) rows.push(['default', '默认账号']);
    const current = selected == null ? '' : String(selected);
    // 编辑旧任务时若当前账号不在账号池内，保留该项避免值被静默覆盖。
    if (current && !rows.some(row => row[0] === current)) rows.unshift([current, current]);
    return rows.map(([value, label]) => `<option value="${escapeHtml(value)}"${value === current ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('');
  }

  // 构造新建/编辑/模板复制定时任务的默认草稿，工作区、引擎与账号默认自动跟随当前选择。
  function buildV2CronTaskDraft(overrides = {}) {
    let engine = 'agy';
    if (typeof restoreCliChoice === 'function') {
      try { engine = restoreCliChoice(state.selectedEngine || 'agy').engine || 'agy'; } catch (_) { engine = state.selectedEngine || 'agy'; }
    } else if (state.selectedEngine) {
      engine = state.selectedEngine;
    }
    engine = String(engine || 'agy').trim() || 'agy';
    if (engine.startsWith('custom_') || engine.startsWith('ext:') || engine === 'local') engine = 'agy';
    const account = (typeof engineGroup === 'function' && engineGroup(engine)?.active)
      || state.engineAccounts?.[engine]?.active
      || state.engineAccounts?.[engine]?.items?.[0]?.id
      || 'default';
    const workspaceDir = state.workspaceDir || state.workspaces?.[0]?.path || '/data/apps/crewdeck-hub/workspaces/default';
    return {
      id: '',
      title: '',
      schedule_kind: 'cron',
      schedule_expr: '0 8 * * *',
      goal_prompt: '',
      workspace_dir: workspaceDir,
      engine,
      account_id: account,
      permission_mode: 'delegate',
      default_subagent: '',
      notify_policy: 'important',
      thread_mode: 'reuse',
      quota_guard_pct: 90,
      enabled: true,
      ...overrides
    };
  }

  // 自定义定时任务表单：精简优先，直露名称/时间/目标，高级运行设置默认折叠。
  function renderV2CronTaskForm(draft = {}, mode = 'new') {
    const d = draft && typeof draft === 'object' ? draft : {};
    const kindRaw = String(d.schedule_kind || 'cron').toLowerCase();
    const kind = ['cron', 'daily', 'interval', 'once'].includes(kindRaw) ? kindRaw : 'cron';
    const engine = String(d.engine || 'agy');
    const engineOptions = v2CronNativeEngines();
    if (engine && !engineOptions.some(row => row.id === engine)) {
      engineOptions.unshift({ id: engine, label: typeof cleanEngineTitle === 'function' ? cleanEngineTitle(engine) : engine });
    }
    const engineSelectHtml = engineOptions.map(row => `<option value="${escapeHtml(row.id)}"${row.id === engine ? ' selected' : ''}>${escapeHtml(row.label || row.id)}</option>`).join('');

    const workspaceRows = [];
    (Array.isArray(state.workspaces) ? state.workspaces : []).forEach(ws => {
      if (!ws || !ws.path) return;
      if (workspaceRows.some(row => row[0] === ws.path)) return;
      workspaceRows.push([ws.path, ws.name ? `${ws.name} · ${ws.path}` : ws.path]);
    });
    const workspaceDir = String(d.workspace_dir || state.workspaceDir || state.workspaces?.[0]?.path || '/data/apps/crewdeck-hub/workspaces/default');
    if (workspaceDir && !workspaceRows.some(row => row[0] === workspaceDir)) workspaceRows.unshift([workspaceDir, workspaceDir]);
    if (!workspaceRows.length) workspaceRows.push([workspaceDir, workspaceDir]);
    const workspaceOptionsHtml = workspaceRows.map(([value, label]) => `<option value="${escapeHtml(value)}"${value === workspaceDir ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('');

    const permission = ['delegate', 'plan', 'auto'].includes(String(d.permission_mode || '')) ? String(d.permission_mode) : 'delegate';
    const notify = ['important', 'always'].includes(String(d.notify_policy || '')) ? String(d.notify_policy) : 'important';
    const threadMode = ['reuse', 'new_each'].includes(String(d.thread_mode || '')) ? String(d.thread_mode) : 'reuse';
    const quotaValue = d.quota_guard_pct == null ? '' : String(d.quota_guard_pct);
    const quickPresets = [
      ['每日 08:00', 'cron', '0 8 * * *'],
      ['工作日 09:30', 'cron', '30 9 * * 1-5'],
      ['每周五 18:00', 'cron', '0 18 * * 5'],
      ['每 6 小时', 'cron', '0 */6 * * *'],
      ['每 60 分钟', 'interval', '60m']
    ];
    const quickHtml = quickPresets.map(([label, qKind, qExpr]) => `<button type="button" class="soft-btn is-sm" style="white-space:nowrap;flex-shrink:0" data-v2-cron-quick-kind="${escapeHtml(qKind)}" data-v2-cron-quick-expr="${escapeHtml(qExpr)}">${escapeHtml(label)}</button>`).join('');
    const scheduleKindOptions = [
      ['cron', 'Cron 表达式'],
      ['daily', '每日定点 (HH:MM)'],
      ['interval', '固定间隔 (如 60m)'],
      ['once', '单次执行 (如 +30m)']
    ].map(([value, label]) => `<option value="${value}"${value === kind ? ' selected' : ''}>${label}</option>`).join('');

    return `<form class="gen-form-grid" data-v2-entity-form="cron-task" data-v2-form-label="定时任务" data-v2-task-id="${escapeHtml(d.id || '')}" data-v2-task-enabled="${d.enabled === false ? '0' : '1'}">
      <label class="gen-field is-wide"><span class="field-label">任务名称</span>
        <input class="clean-input" style="font-size:16px" name="title" maxlength="80" required value="${escapeHtml(d.title || '')}" placeholder="输入任务名称（例如：每日晨报 / 服务巡检）" autocomplete="off" />
      </label>
      <div class="gen-field is-wide">
        <span class="field-label">执行时间（支持自然语言一键生成或 Cron 表达式）</span>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <input class="clean-input" style="flex:1 1 210px;min-width:0;font-size:16px" name="natural_text" value="" placeholder="输入日常时间描述，如“每天早上 8 点半”或“每周五 18:00”" autocomplete="off" />
          <button type="button" class="soft-btn" style="white-space:nowrap;flex-shrink:0" data-v2-cron-nl-parse="1">智能解析</button>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px">${quickHtml}</div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px">
          <select class="clean-input" style="flex:0 0 auto;width:auto;min-width:132px;font-size:16px" name="schedule_kind" aria-label="调度类型">${scheduleKindOptions}</select>
          <input class="clean-input mono" style="flex:1 1 160px;min-width:0;font-size:16px" name="schedule_expr" required value="${escapeHtml(d.schedule_expr || '')}" placeholder="分 时 日 月 周，如 0 8 * * *" autocomplete="off" aria-label="调度表达式" />
          <button type="button" class="soft-btn" style="white-space:nowrap;flex-shrink:0" data-v2-cron-preview="1">试算</button>
        </div>
        <div class="quota-note" data-v2-cron-preview-box hidden style="margin-top:8px;padding:8px 10px;border-radius:8px;background:var(--surface-soft);border:1px solid var(--line);line-height:1.5"></div>
      </div>
      <label class="gen-field is-wide"><span class="field-label">任务目标与检查指令</span>
        <textarea class="clean-input gen-textarea" style="font-size:16px" name="goal_prompt" rows="4" required placeholder="填写到点后要执行的任务目标、检查要点与汇报方式…">${escapeHtml(d.goal_prompt || '')}</textarea>
      </label>
      <details class="gen-field is-wide" data-v2-cron-advanced="1" style="border:1px solid var(--line);border-radius:10px;padding:10px 12px;background:var(--surface-soft)">
        <summary style="cursor:pointer;font-size:13px;font-weight:500;color:var(--ink-2);user-select:none">高级运行设置（工作区、引擎账号、权限与提醒策略 · 默认自动跟随）</summary>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px;margin-top:10px">
          <label class="gen-field"><span class="field-label">执行工作区</span><select class="clean-input" style="font-size:16px" name="workspace_dir">${workspaceOptionsHtml}</select></label>
          <label class="gen-field"><span class="field-label">运行引擎</span><select class="clean-input" style="font-size:16px" name="engine">${engineSelectHtml}</select></label>
          <label class="gen-field"><span class="field-label">运行账号</span><select class="clean-input" style="font-size:16px" name="account_id">${v2CronAccountOptionsHtml(engine, d.account_id)}</select></label>
          <label class="gen-field"><span class="field-label">权限模式</span><select class="clean-input" style="font-size:16px" name="permission_mode"><option value="delegate"${permission === 'delegate' ? ' selected' : ''}>主审把关（推荐）</option><option value="plan"${permission === 'plan' ? ' selected' : ''}>只读巡检</option><option value="auto"${permission === 'auto' ? ' selected' : ''}>低风险自动执行</option></select></label>
          <label class="gen-field"><span class="field-label">提醒策略</span><select class="clean-input" style="font-size:16px" name="notify_policy"><option value="important"${notify === 'important' ? ' selected' : ''}>异常或待确认时提醒</option><option value="always"${notify === 'always' ? ' selected' : ''}>每次完成均提醒</option></select></label>
          <label class="gen-field"><span class="field-label">会话策略</span><select class="clean-input" style="font-size:16px" name="thread_mode"><option value="reuse"${threadMode === 'reuse' ? ' selected' : ''}>复用常驻会话</option><option value="new_each"${threadMode === 'new_each' ? ' selected' : ''}>每次新建会话</option></select></label>
          <label class="gen-field"><span class="field-label">配额保护阈值（%）</span><input class="clean-input mono" style="font-size:16px" type="number" min="0" max="100" name="quota_guard_pct" value="${escapeHtml(quotaValue)}" placeholder="默认 90，填 0 关闭" /></label>
        </div>
      </details>
      <div class="gen-form-actions"><button type="button" class="soft-btn is-sm" style="white-space:nowrap;flex:0 0 auto;width:auto" data-v2-cron-copy-command="1">仅复制 /cron 指令</button><span class="quota-note">点击右下角「${d.id ? '保存' : '创建任务'}」即可落库生效并自动按期运行。</span></div>
    </form>`;
  }

  // 打开定时任务新建/编辑/模板复制二级弹窗，并同步底部主按钮文案。
  function openV2CronTaskModal(mode = 'new', draftOverrides = {}) {
    const draft = buildV2CronTaskDraft(draftOverrides && typeof draftOverrides === 'object' ? draftOverrides : {});
    const titleText = mode === 'edit' ? '编辑定时任务' : mode === 'clone' ? '从模板创建定时任务' : '新建定时任务';
    openV2SubModal(titleText, renderV2CronTaskForm(draft, mode), 'cron-task');
    const saveBtn = $('v2SubModalSaveBtn');
    if (saveBtn) saveBtn.textContent = mode === 'edit' ? '保存' : '创建任务';
  }

  // 新建接力表单：从当前会话列表选择上游，填写提示词与交接方式。
  function renderV2RelayForm() {
    const threads = Array.isArray(state.threads) ? state.threads.filter(item => item && item.id) : [];
    const options = threads.slice(0, 80).map(thread => `<option value="${escapeHtml(thread.id)}">${escapeHtml(thread.title || thread.name || thread.id)}</option>`).join('');
    const handoff = ['none', 'links', 'summary'].includes(state.uiPrefs?.default_relay_handoff_mode) ? state.uiPrefs.default_relay_handoff_mode : 'none';
    return `<form class="gen-form-grid" data-v2-entity-form="relay" data-v2-form-label="新建接力">
      <label class="gen-field is-wide"><span class="field-label">上游会话（可多选）</span><select class="clean-input" name="watch_thread_ids" multiple size="6" required>${options || '<option value="" disabled>当前没有可选会话</option>'}</select></label>
      <label class="gen-field is-wide"><span class="field-label">下游提示词</span><textarea class="clean-input gen-textarea" name="prompt" rows="5" placeholder="填写上游完成后交给下游的指令…" required></textarea></label>
      <label class="gen-field"><span class="field-label">交接方式</span><select class="clean-input" name="handoff_mode"><option value="none"${handoff === 'none' ? ' selected' : ''}>仅指令</option><option value="links"${handoff === 'links' ? ' selected' : ''}>附链接</option><option value="summary"${handoff === 'summary' ? ' selected' : ''}>附摘要</option></select></label>
      <label class="gen-field"><span class="field-label">触发条件</span><select class="clean-input" name="trigger_on"><option value="done">上游完成</option><option value="needs_confirm">等待确认</option><option value="error">异常中断</option></select></label>
    </form>`;
  }

  /* ==================== 八、12 个正式子页内容渲染 ==================== */

  // (1) 工作台：推荐设置、侧栏分组、底栏监控胶囊、外链与路径扩展及终端快捷登录。
  function renderV2GeneralContent() {
    const wc = (state.workbenchCustomization && typeof state.workbenchCustomization === 'object') ? state.workbenchCustomization : {};
    const logins = Array.isArray(wc.custom_pty_logins) ? wc.custom_pty_logins : [];
    const showExit = typeof serverSettingsVisible === 'function' ? serverSettingsVisible('show_exits') : true;
    // 通用页的推荐设置入口已统一为页内首张卡片，顶栏不再重复显示按钮。
    const onboardingHtml = String(renderOnboardingEntry())
      .replace('id="openOnboardingGuideBtn"', 'id="openOnboardingGuideBtn" data-v2-onboarding-entry-btn="1"')
      .replace('class="soft-btn is-accent"', 'class="soft-btn is-sm v2-card-edit-btn v2-onboarding-primary-btn"')
      .replace('class="soft-btn" data-onboarding-restore', 'class="soft-btn is-sm v2-onboarding-restore-btn" data-onboarding-restore');
    const wbSummary = [
      (state.adminPanelUrl || wc.admin_panel_url) ? '已配置管理台外链' : '未配置管理台外链',
      `外部技能目录 ${Object.keys(wc.extra_skill_dirs || {}).length} 项`,
      `子代理别名 ${Object.keys(wc.subagent_aliases || {}).length} 项`,
      `授权域名 ${Array.isArray(wc.extra_auth_domains) ? wc.extra_auth_domains.length : 0} 项`
    ].join(' · ');
    const wbCard = renderV2EntityCard({
      id: 'workbench-custom',
      anchor: 'workbench_custom',
      iconSvg: V2_ICONS.sliders,
      name: '外链、技能目录与子代理别名',
      slug: 'workbench_custom',
      sourceBadge: '高级',
      desc: wbSummary,
      pills: ['管理台外链', '外部技能目录', '子代理别名', '终端授权域名'],
      primaryLabel: '编辑',
      primaryAttrs: 'data-v2-open-sub="workbench-custom"'
    });
    const ptyCards = logins.map(item => {
      const id = String(item.id || '');
      const desc = `${item.cmd || ''}${item.exit_id && showExit ? ' · 出口 ' + item.exit_id : ''}`;
      return renderV2EntityCard({
        id: 'pty-' + id,
        anchor: 'pty-' + id,
        iconSvg: V2_ICONS.terminal,
        name: item.label || id || '自定义登录',
        slug: id,
        sourceBadge: '终端快捷登录',
        desc,
        pills: ['登录按钮', item.exit_id ? '出口 ' + item.exit_id : '默认出口'],
        primaryLabel: '编辑',
        primaryAttrs: `data-v2-pty-edit="${escapeHtml(id)}"`,
        extraActionsHtml: v2IconButton('删除终端快捷登录', V2_ICONS.trash, `data-del-pty-login="${escapeHtml(id)}"`)
      });
    }).join('');
    return `<div data-v2-anchor="onboarding_entry">${onboardingHtml}</div>
      <div data-v2-anchor="sidebar_group_by">${settingChoice('侧栏默认分组', 'sidebar_group_by', typeof effectiveSidebarGroupBy === 'function' ? effectiveSidebarGroupBy() : 'project', typeof sidebarGroups !== 'undefined' ? sidebarGroups : [['project', '项目'], ['repo', 'Repo'], ['env', '环境'], ['status', '状态'], ['none', '无']], '按项目目录、Git 仓库、运行环境或会话状态归类，也可平铺展示')}</div>
      <div data-v2-anchor="hud_capsules"><article class="setting-row-card" data-setting-row-card><div class="setting-choice"><div class="setting-copy"><strong>底栏监控胶囊</strong><small>选择底栏实时展示的上下文与阶段信息，至少保留一项</small></div><div class="hud-capsule-picks" role="group" aria-label="底栏监控胶囊">${hudCapsuleChoices()}</div></div></article></div>
      <section class="v2-group" data-v2-anchor="workbench_custom">
        ${renderV2GroupHead('外链与路径扩展', '', '')}
        ${wbCard}
      </section>
      <section class="v2-group" data-v2-anchor="pty_logins">
        ${renderV2GroupHead('终端快捷登录', String(logins.length), '<button type="button" class="soft-btn is-sm" data-v2-pty-new="1">+ 新增</button>')}
        ${ptyCards || renderV2Empty('尚未添加自定义终端快捷登录。')}
      </section>`;
  }

  // (2) 外观：主题、视觉风格、强调色与对话宽度。
  function renderV2AppearanceContent() {
    const prefs = state.uiPrefs || {};
    return `<div data-v2-anchor="theme">${settingChoice('界面主题', 'theme', document.documentElement.dataset.theme || 'light', [['light', '浅色', 'sun'], ['dark', '深色', 'moon']], '')}</div>
      <div data-v2-anchor="theme_preset">${settingChoice('视觉风格', 'theme_preset', document.documentElement.dataset.themePreset || prefs.theme_preset || 'default', [['default', '默认'], ['linear', '冷静极客'], ['paper', '温润纸张']], '预设只调整视觉层级与氛围，不改变内容布局')}</div>
      <div data-v2-anchor="theme_accent">${themeAccentSetting()}</div>
      <div data-v2-anchor="chat_width">${settingChoice('对话宽度', 'chat_width', document.documentElement.dataset.chatWidth || 'full', [['full', '铺满'], ['wide', '宽屏'], ['standard', '适中']], '铺满更开阔；宽屏与适中会收窄阅读区')}</div>`;
  }

  // (3) 对话与思考：发送方式、思考过程、自动压缩、思考翻译与标题总结。
  function renderV2DialogContent() {
    const prefs = state.uiPrefs || {};
    const enterOn = (() => { try { return localStorage.getItem('tailai:enter') === 'on'; } catch (_) { return false; } })();
    const translateHtml = String(renderTranslateConfig()).replace('id="translateConfigFold"', 'id="translateConfigFold" open');
    return `<div data-v2-anchor="enter">${settingToggle('按 Enter 发送消息', 'enter', enterOn, 'Enter 发送，Shift+Enter 换行；关闭后改用 Ctrl+Enter')}</div>
      <div data-v2-anchor="send_next_mode">${settingChoice('待办发送后切换对话', 'send_next_mode', typeof getSendNextMode === 'function' ? getSendNextMode() : 'enter', [['enter', 'Enter'], ['ctrl_enter', 'Ctrl+Enter'], ['off', '关闭']], '回复后自动切至下一条待处理对话')}</div>
      <div data-v2-anchor="thinking_display">${settingChoice('思考过程', 'thinking_display', prefs.thinking_display || (prefs.hide_thinking ? 'hidden' : 'auto'), [['auto', '自动收起'], ['expanded', '默认展开'], ['compact', '紧凑阶段'], ['hidden', '隐藏']], '自动：过程展开、正文收起；紧凑：仅留阶段汇报与运行工具')}</div>
      <div data-v2-anchor="agy_auto_compact">${renderAgyAutoCompactSetting()}</div>
      <div data-v2-anchor="auto_translate_thinking">${settingToggle('英文思考自动附中文译文', 'auto_translate_thinking', prefs.auto_translate_thinking, '展开英文为主的推理过程时，自动在下方显示中文对照翻译', 'data-pref-toggle')}</div>
      <div data-v2-anchor="translate_config">${translateHtml}</div>
      <div data-v2-anchor="auto_title">
        <div class="setting-group-label">对话标题总结</div>
        <div class="setting-group title-settings">
          <p class="title-settings-note">Antigravity / Kimi 自动同步原 CLI 标题，不额外消耗；Codex / Claude / Pi / Droid 等首轮后用下方轻模型总结并回写同步。</p>
          ${settingToggle('自动同步 / 总结对话标题', 'auto_title_enabled', prefs.auto_title_enabled, '首轮回复后后台异步提炼标题，不覆盖手动重命名', 'data-pref-toggle')}
          <div id="titleHeavyNotice" data-title-heavy-notice>${titleHeavyNotice()}</div>
          <article class="setting-row-card" data-setting-row-card><label class="setting-choice"><span class="setting-copy"><strong>总结渠道</strong></span><select class="setting-select" id="autoTitleEngineSel" data-auto-title-engine>${titleEngineSelectOptions()}</select></label></article>
          <article class="setting-row-card" data-setting-row-card><label class="setting-choice"><span class="setting-copy"><strong>总结模型</strong></span><select class="setting-select" id="autoTitleModelSel" data-auto-title-model>${titleSelectOptions(titleSummaryModelOptions(prefs.auto_title_engine), prefs.auto_title_model)}</select></label></article>
          <article class="setting-row-card" data-setting-row-card><div class="setting-choice title-history-action"><div class="setting-copy"><strong>历史对话标题</strong><small>按批次补全历史旧标题</small></div><button type="button" class="soft-btn" id="openBatchRegenTitlesBtn">批量重新生成</button></div></article>
        </div>
      </div>`;
  }

  // (4) 通知：站内/桌面提醒、外部渠道概览与本设备后台推送。
  function renderV2NotifyContent() {
    const prefs = state.uiPrefs || {};
    const config = (state.pushConfig && typeof state.pushConfig === 'object') ? state.pushConfig : {};
    const bark = config.bark || {};
    const webhook = config.webhook || {};
    const channelCards = [
      { id: 'notify-bark', anchor: 'notify_bark', name: 'Bark', slug: 'bark', desc: '推送到 iPhone / iPad 的 Bark 服务，支持分组、级别与铃声', pills: [bark.enabled ? '已启用' : '未启用', bark.configured ? '已配置地址' : '未配置'], focus: 'bark' },
      { id: 'notify-webhook', anchor: 'notify_webhook', name: 'Webhook', slug: 'webhook', desc: '通用 JSON、ntfy 与飞书机器人 Webhook 推送', pills: [webhook.enabled ? '已启用' : '未启用', webhook.configured ? '已配置地址' : '未配置'], focus: 'webhook' }
    ].map(item => renderV2EntityCard({
      id: item.id,
      anchor: item.anchor,
      iconSvg: item.focus === 'bark' ? V2_ICONS.bell : V2_ICONS.link,
      name: item.name,
      slug: item.slug,
      sourceBadge: '外部渠道',
      desc: item.desc,
      pills: item.pills,
      primaryLabel: '配置',
      primaryAttrs: `data-v2-notify-focus="${item.focus}"`
    })).join('');
    return `<div data-v2-anchor="task_popup_notify">${settingToggle('页面内完成提醒', 'task_popup_notify', prefs.task_popup_notify, '在页面右上角弹出轻提示')}</div>
      <div data-v2-anchor="browser_notify">${settingToggle('系统桌面通知', 'browser_notify', prefs.browser_notify, '窗口在后台时优先发系统通知，不重复弹页面卡片')}</div>
      <section class="v2-group" data-v2-anchor="push_channels">
        ${renderV2GroupHead('外部通知渠道（Bark / Webhook）', String(channelCards ? 2 : 0), '')}
        ${channelCards}
      </section>
      <div data-v2-anchor="push_settings">
        <div id="pushSettingsBlock" class="push-settings-block">${renderPushSettingsBlock()}</div>
      </div>`;
  }

  // (5) 快捷键：仅保留全局与设置内快捷键速查。
  function renderV2ShortcutsContent() {
    const items = [
      { id: 'shortcut-search', anchor: 'shortcut_search', icon: V2_ICONS.search, name: '设置内跨页全局搜索', slug: 'Ctrl+F', desc: '在设置弹窗任意子页按下 Ctrl+F（macOS 为 Cmd+F），立即聚焦左栏搜索并跨全部设置项检索', pills: ['设置内', '跨页搜索'] },
      { id: 'shortcut-palette', anchor: 'shortcut_palette', icon: V2_ICONS.sliders, name: '全局命令面板', slug: 'Ctrl/Cmd+K', desc: '唤起全局命令面板，快速跳转会话、工作区与常用操作', pills: ['全局'] },
      { id: 'shortcut-enter', anchor: 'shortcut_enter', icon: V2_ICONS.keyboard, name: '发送与换行', slug: 'Enter / Shift+Enter', desc: 'Enter 发送消息，Shift+Enter 换行；关闭 Enter 发送后改用 Ctrl+Enter', pills: ['输入框'] },
      { id: 'shortcut-tab', anchor: 'shortcut_tab', icon: V2_ICONS.clock, name: '运行中消息排队', slug: 'Tab', desc: '在模型运行过程中按 Tab，将当前输入排入下一条消息队列', pills: ['运行中'] },
      { id: 'shortcut-preview', anchor: 'shortcut_preview', icon: V2_ICONS.external, name: '新标签页打开文件预览', slug: 'Ctrl/中键', desc: 'Ctrl 点击或鼠标中键点击文件预览入口，在新标签页打开独立预览', pills: ['文件预览', '新标签页'] },
      { id: 'shortcut-escape', anchor: 'shortcut_escape', icon: V2_ICONS.close, name: '关闭浮层', slug: 'Escape', desc: '关闭当前弹出层、二级编辑弹窗或清空设置内搜索关键词', pills: ['浮层'] }
    ].map(item => renderV2EntityCard({
      id: item.id,
      anchor: item.anchor,
      iconSvg: item.icon,
      name: item.name,
      slug: item.slug,
      sourceBadge: '快捷键',
      desc: item.desc,
      pills: item.pills
    })).join('');
    return `<section class="v2-group" data-v2-anchor="shortcuts_cheatsheet">
        ${renderV2GroupHead('快捷键速查', String(items ? 6 : 0), '')}
        ${items}
      </section>`;
  }

  // —— Hub 服务端更新卡片（与 82_native_client_bridge 的共享状态对接） ——
  function hubUpdateCardVersion(value) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return '';
    return /^v/i.test(raw) ? raw : `v${raw}`;
  }

  function hubUpdateCardSafeReleaseUrl(value) {
    if (typeof hubUpdateSafeReleaseUrl === 'function') return hubUpdateSafeReleaseUrl(value);
    const raw = String(value == null ? '' : value).trim();
    return /^https:\/\/github\.com\//i.test(raw) ? raw : '';
  }

  function hubUpdateCardStatus(data, loading) {
    if (loading) return { key: 'checking', label: '检查中…' };
    if (!data) return { key: 'idle', label: '尚未检查' };
    if (data.status === 'disabled') return { key: 'disabled', label: '未启用' };
    if (data.status === 'offline') return { key: 'offline', label: '离线未检' };
    if (data.status === 'rate_limited') return { key: 'error', label: 'GitHub 限流' };
    if (data.status === 'not_found') return { key: 'error', label: '未找到仓库' };
    if (data.status === 'error') return { key: 'error', label: '检查失败' };
    if (data.has_update === true && data.latest_version) {
      return { key: 'update', label: `发现新版本 ${hubUpdateCardVersion(data.latest_version)}` };
    }
    return { key: 'ok', label: '已是最新' };
  }

  function hubUpdateCardFormatCheckedAt(value) {
    const ts = Number(value) || 0;
    if (!ts) return '尚未检查';
    const ms = ts < 1e12 ? ts * 1000 : ts;
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return '尚未检查';
    try {
      const formatted = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false
      }).format(date);
      return `${formatted.replace(/\//g, '-')}（UTC+8）`;
    } catch (_) {
      const shifted = new Date(ms + 8 * 60 * 60 * 1000);
      const pad = num => String(num).padStart(2, '0');
      return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}（UTC+8）`;
    }
  }

  function hubUpdateCardNotesLines(data) {
    if (!data || typeof data !== 'object') return [];
    const stripListPrefix = line => {
      let s = String(line == null ? '' : line).trim();
      while (/^(?:[-*•]+|\d+[.)])\s+/.test(s)) s = s.replace(/^(?:[-*•]+|\d+[.)])\s+/, '').trim();
      return s;
    };
    const rawLines = Array.isArray(data.notes_lines) && data.notes_lines.length
      ? data.notes_lines
      : String(data.notes || '').split(/\r?\n/);
    return rawLines.map(stripListPrefix).filter(Boolean);
  }

  function renderHubUpdateCardBodyHtml() {
    const snapshot = (typeof getHubUpdateState === 'function' ? getHubUpdateState() : null) || {};
    const data = snapshot.data && typeof snapshot.data === 'object' ? snapshot.data : null;
    const loading = snapshot.loading === true;
    const status = hubUpdateCardStatus(data, loading);
    const current = hubUpdateCardVersion(data && data.current_version) || '—';
    const latest = hubUpdateCardVersion(data && data.latest_version) || '—';
    const checkedRaw = data && data.checked_at ? Number(data.checked_at) : (Number(snapshot.checkedAt) || 0);
    const checkedText = hubUpdateCardFormatCheckedAt(checkedRaw);
    const enabled = !data || data.enabled !== false;
    const repo = String((data && data.github_repo) || '2094163043/CrewDeck');
    const deployMode = String((data && data.deploy_mode) || 'archive');
    const dismissedRaw = String(snapshot.dismissedVersion || (typeof getHubUpdateDismissedVersion === 'function' ? getHubUpdateDismissedVersion() : '') || '').trim();
    const dismissed = dismissedRaw ? hubUpdateCardVersion(dismissedRaw) : '';
    const commandsRaw = data && data.upgrade_commands && typeof data.upgrade_commands === 'object' ? data.upgrade_commands : {};
    const commands = {
      script: String(commandsRaw.script || '').trim() || 'bash scripts/upgrade.sh',
      git: String(commandsRaw.git || '').trim() || 'git pull --ff-only && .venv/bin/pip install -r requirements.txt',
      docker: String(commandsRaw.docker || '').trim() || 'docker compose pull && docker compose up -d'
    };
    const recommended = deployMode === 'docker' ? 'docker' : deployMode === 'git' ? 'git' : 'script';
    const deployLabel = deployMode === 'docker' ? 'Docker' : deployMode === 'git' ? 'Git 源码' : '归档/脚本';
    const notesLines = hubUpdateCardNotesLines(data);
    const shownNotes = notesLines.slice(0, 20);
    const notesHtml = shownNotes.length
      ? `<ul class="hub-update-notes-list">${shownNotes.map(line => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`
      : '<p class="hub-update-notes-empty">暂无更新日志，可前往 GitHub Release 查看完整说明。</p>';
    const moreNotes = notesLines.length > shownNotes.length
      ? `<p class="hub-update-notes-more">其余 ${notesLines.length - shownNotes.length} 行请前往 GitHub Release 查看</p>` : '';
    const fallbackRepo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? repo : '2094163043/CrewDeck';
    const releaseUrl = hubUpdateCardSafeReleaseUrl(data && data.release_url) || `https://github.com/${fallbackRepo}/releases`;
    const commandItems = [
      ['script', '一键升级脚本', '适用于源码包 / 归档部署'],
      ['git', '源码升级', '适用于 Git 克隆部署'],
      ['docker', 'Docker 升级', '适用于 Docker Compose 部署']
    ].map(([key, label, hint]) => {
      const isRecommended = key === recommended;
      return `<div class="hub-update-command${isRecommended ? ' is-recommended' : ''}" data-hub-update-item="${key}">
        <div class="hub-update-command-head">
          <strong>${escapeHtml(label)}</strong>
          ${isRecommended ? '<span class="hub-update-recommend">推荐 · 当前部署方式</span>' : ''}
          <span class="hub-update-command-hint">${escapeHtml(hint)}</span>
          <button type="button" class="soft-btn is-sm hub-update-copy-btn" data-hub-update-copy="${key}">复制</button>
        </div>
        <pre class="hub-update-command-code"><code id="hubUpdateCommand-${key}">${escapeHtml(commands[key])}</code></pre>
      </div>`;
    }).join('');
    const ignoredHtml = dismissed
      ? `<div class="hub-update-ignored" id="hubUpdateIgnoredRow"><span>已忽略 ${escapeHtml(dismissed)}</span><button type="button" class="soft-btn is-xs" data-hub-update-action="restore-ignored">恢复提醒</button></div>`
      : '';
    const guideOpen = data && data.has_update === true ? ' open' : '';
    const releaseName = data && data.release_name
      ? data.release_name
      : (data && data.latest_version ? hubUpdateCardVersion(data.latest_version) : '更新日志');
    return `<div class="setting-card-head hub-update-head">
      <div class="hub-update-heading">
        <h4>Hub 服务端更新</h4>
        <p class="hub-update-lead">检查 GitHub Release 上的 Hub 服务端新版本，开源下载到本地或自建部署也可及时收到升级提示。</p>
      </div>
      <div class="setting-card-actions hub-update-head-actions">
        <span id="hubUpdateStatusBadge" class="hub-update-status is-${status.key}">${escapeHtml(status.label)}</span>
        <button type="button" id="hubUpdateCheckBtn" class="soft-btn hub-update-check-btn${loading ? ' is-loading' : ''}" data-hub-update-action="check"${loading ? ' disabled aria-busy="true"' : ''}><span data-hub-update-check-label>${loading ? '检查中…' : '立即检查'}</span></button>
      </div>
    </div>
    <div class="hub-update-meta" id="hubUpdateMeta">
      <span class="hub-update-meta-item"><small>当前版本</small><strong class="mono">${escapeHtml(current)}</strong></span>
      <span class="hub-update-meta-item"><small>最新版本</small><strong class="mono">${escapeHtml(latest)}</strong></span>
      <span class="hub-update-meta-item"><small>上次检查</small><strong>${escapeHtml(checkedText)}</strong></span>
      <span class="hub-update-meta-item"><small>部署方式</small><strong>${escapeHtml(deployLabel)}</strong></span>
    </div>
    ${ignoredHtml}
    <form class="hub-update-config" data-hub-update-form novalidate>
      <label class="hub-update-check"><input type="checkbox" id="hubUpdateEnabledInput" name="enabled"${enabled ? ' checked' : ''} /><span>自动检查新版本（登录后延迟 4 秒静默检查，之后每 6 小时复检）</span></label>
      <label class="hub-update-field"><span>GitHub 仓库</span><input class="soft-input mono" id="hubUpdateRepoInput" name="github_repo" type="text" value="${escapeHtml(repo)}" placeholder="2094163043/CrewDeck" pattern="[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+" autocomplete="off" spellcheck="false" /></label>
      <button type="submit" id="hubUpdateSaveBtn" class="soft-btn is-accent hub-update-save-btn" data-hub-update-action="save">保存</button>
    </form>
    <details class="hub-update-guide" id="hubUpdateGuideFold"${guideOpen}>
      <summary>更新内容与升级指引</summary>
      <div class="hub-update-guide-body">
        <div class="hub-update-release-row">
          <strong>${escapeHtml(releaseName)}</strong>
          <a class="soft-btn is-sm hub-update-release-link" id="hubUpdateReleaseLinkCard" href="${escapeHtml(releaseUrl)}" target="_blank" rel="noopener noreferrer">在新标签页查看 GitHub Release</a>
        </div>
        ${notesHtml}${moreNotes}
        <div class="hub-update-commands">${commandItems}</div>
      </div>
    </details>`;
  }

  function renderHubUpdateCardHtml() {
    return `<section id="hubUpdateCard" class="setting-card hub-update-card" data-v2-anchor="hub_update" tabindex="-1"><div id="hubUpdateCardBody">${renderHubUpdateCardBodyHtml()}</div></section>`;
  }

  function refreshHubUpdateCard() {
    const card = $('hubUpdateCard');
    if (!card) return;
    const body = card.querySelector('#hubUpdateCardBody');
    if (!body) return;
    const fold = card.querySelector('#hubUpdateGuideFold');
    const wasOpen = fold ? Boolean(fold.open) : null;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const activeId = active && card.contains && card.contains(active) ? active.id : '';
    body.innerHTML = renderHubUpdateCardBodyHtml();
    const nextFold = card.querySelector('#hubUpdateGuideFold');
    if (nextFold && wasOpen !== null) nextFold.open = wasOpen;
    if (typeof ensureV2ExternalLinks === 'function') ensureV2ExternalLinks(card);
    if (activeId) {
      const next = card.querySelector('#' + String(activeId).replace(/([^\w-])/g, '\\$1'));
      if (next && typeof next.focus === 'function') {
        try { next.focus({ preventScroll: true }); } catch (_) {}
      }
    }
  }

  async function hubUpdateSubmitForm(form) {
    if (!form) return;
    const button = form.querySelector('#hubUpdateSaveBtn');
    const enabledInput = form.querySelector('#hubUpdateEnabledInput');
    const repoInput = form.querySelector('#hubUpdateRepoInput');
    const enabled = enabledInput ? enabledInput.checked !== false : true;
    const repo = String(repoInput ? repoInput.value : '').trim();
    if (repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      if (typeof showToast === 'function') showToast('GitHub 仓库格式应为 owner/repo');
      try { if (repoInput && typeof repoInput.focus === 'function') repoInput.focus(); } catch (_) {}
      return;
    }
    if (button) {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      button.dataset.hubUpdateOriginalLabel = button.textContent;
      button.textContent = '保存中…';
    }
    try {
      if (typeof saveHubUpdateConfig === 'function') await saveHubUpdateConfig({ enabled, github_repo: repo });
      else if (typeof showToast === 'function') showToast('当前环境暂不支持保存 Hub 更新设置');
    } finally {
      if (button && button.isConnected !== false) {
        button.disabled = false;
        button.removeAttribute('aria-busy');
        button.textContent = button.dataset.hubUpdateOriginalLabel || '保存';
      }
    }
  }

  // (6) 安全与客户端：管理工作台、登录访问控制、客户端下载与 Hub 服务端更新。
  function renderV2SecurityContent() {
    const adminPanelUrl = String(state.adminPanelUrl || '').trim();
    const showAdminCard = (typeof serverSettingsVisible === 'function' ? serverSettingsVisible('show_admin_panel') : true) && /^https?:\/\//i.test(adminPanelUrl);
    const adminCard = showAdminCard
      ? `<section class="setting-card setting-link-card" data-v2-anchor="admin_panel"><div class="setting-copy"><h4>管理工作台</h4><p>在独立页面管理账号、节点订阅与服务状态。</p></div><a class="soft-btn is-accent" href="${escapeHtml(adminPanelUrl)}" target="_blank" rel="noopener">打开管理工作台</a></section>`
      : '';
    const clientPanel = typeof renderClientAppsPanel === 'function' ? renderClientAppsPanel() : '';
    const hubUpdateCard = typeof renderHubUpdateCardHtml === 'function' ? renderHubUpdateCardHtml() : '';
    return `${adminCard}
      <section class="setting-card" data-v2-anchor="security_access"><div class="setting-card-head"><h4>登录与访问控制</h4></div><div id="securityPaneBody">${securityContent()}</div></section>
      <div data-v2-anchor="client_apps">${clientPanel}</div>
      ${hubUpdateCard}`;
  }

  // 智能体引擎卡片统一渲染辅助：内置 CLI 与已启用外部 CLI 共用卡片范式。
  function renderV2EngineCardsHtml() {
    const nativeServices = typeof nativeCliEngines === 'function'
      ? nativeCliEngines()
      : (Array.isArray(state.engines) ? state.engines : []);
    const externalAll = typeof installedExternalClis === 'function' ? installedExternalClis() : [];
    const externalEnabled = externalAll
      .filter(cli => cli && cli.enabled !== false)
      .map(cli => (typeof externalCliService === 'function' ? externalCliService(cli) : {
        ...cli, id: 'ext:' + String(cli.id || '').replace(/^ext:/, ''), engine_id: 'ext:' + String(cli.id || '').replace(/^ext:/, ''),
        logged_in: Boolean(cli.logged_in), is_external: true, enabled: true
      }))
      .filter(Boolean);
    const seen = new Set();
    const services = [...nativeServices, ...externalEnabled].filter(engine => {
      const id = String(engine?.id || '');
      if (!id || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    const renderServiceCard = engine => {
      const id = String(engine.id || '');
      const title = typeof cleanEngineTitle === 'function' ? cleanEngineTitle(id) : (engine.name || id);
      const detail = String(engine.auth_detail || engine.login_hint
        || (engine.installed === false ? '未检测到安装' : (engine.is_external ? '本机外部 CLI' : '本机 CLI'))).trim();
      const accountLabel = typeof accountName === 'function' ? accountName(id, engineGroup(id).active) : '';
      const defaultModel = engine.default_model || (Array.isArray(engine.preset_models) && engine.preset_models[0] ? engine.preset_models[0].id : '') || '';
      const statusLabel = engine.logged_in === true ? '已就绪' : '待授权';
      const pills = [{ label: statusLabel, nowrap: true }];
      if (accountLabel) pills.push('当前账号 ' + accountLabel);
      if (defaultModel) pills.push('默认模型 ' + defaultModel);
      let primaryLabel = engine.logged_in ? '重登/查看' : '一键登录';
      let primaryAttrs = `data-login-engine="${escapeHtml(id)}"`;
      if (state.engineAccounts || engine.is_external) {
        primaryLabel = accountLabel ? '账号管理 · ' + accountLabel : '账号管理';
        primaryAttrs = `data-manage-accounts="${escapeHtml(id)}"`;
      } else if (id === 'glm') {
        primaryLabel = engine.logged_in ? '更换 Key' : '配置 Key';
        primaryAttrs = 'data-cfg-glm="1"';
      }
      const extraParts = [];
      if (id === 'kimi') extraParts.push('<button type="button" class="soft-btn is-sm v2-card-icon-btn" style="white-space:nowrap;flex-shrink:0" data-cfg-kimi="1">填 Key</button>');
      if (engine.is_external) {
        const cliId = id.replace(/^ext:/, '');
        extraParts.push(`<button type="button" class="setting-switch" role="switch" aria-checked="true" aria-label="停用 ${escapeHtml(title)}" title="停用外部 CLI" style="flex-shrink:0" data-discovered-cli-toggle="${escapeHtml(cliId)}" data-value="false"><span class="switch-thumb"></span></button>`);
      }
      return renderV2EntityCard({
        id: 'engine-' + id,
        anchor: 'engine-' + id,
        iconSvg: engine.is_external ? V2_ICONS.terminal : V2_ICONS.cpu,
        name: title,
        slug: id,
        sourceBadge: engine.is_external ? '外部 CLI' : '内置 CLI',
        desc: detail,
        pills,
        primaryLabel,
        primaryAttrs,
        extraActionsHtml: extraParts.join('')
      });
    };
    const readyList = services.filter(engine => engine.logged_in === true);
    const unauthList = services.filter(engine => engine.logged_in !== true);
    const readyCards = readyList.map(renderServiceCard).join('');
    const unauthCards = unauthList.map(renderServiceCard).join('');
    // 全未就绪时直接展开待授权项，便于一次性完成登录；存在就绪服务时折叠未登录项防刷屏。
    const mainCards = readyList.length ? readyCards : unauthCards;
    const unauthFold = readyList.length && unauthList.length
      ? `<details class="setting-fold auth-unauth-fold" data-v2-anchor="engines_unauth"><summary>待授权 / 未配置服务 <span class="gen-count">${unauthList.length}</span></summary><div class="v2-card-list" style="margin-top:8px">${unauthCards}</div></details>`
      : '';
    const disabledExternal = externalAll.filter(cli => cli && cli.enabled === false);
    const discoveredCards = disabledExternal.map(cli => {
      const id = String(cli.id || '').replace(/^ext:/, '');
      const name = cli.name || id;
      const protocol = String(cli.protocol || '').trim();
      const protocolLabel = protocol.toLowerCase() === 'acp' ? 'ACP' : protocol.toLowerCase() === 'headless' ? 'Headless' : protocol.toUpperCase();
      const meta = [cli.version, protocolLabel].filter(Boolean).join(' · ') || '本机外部 CLI';
      const detail = String(cli.auth_detail || '').trim();
      return renderV2EntityCard({
        id: 'cli-' + id,
        anchor: 'cli-' + id,
        iconSvg: V2_ICONS.terminal,
        name,
        slug: cli.engine_id || ('ext:' + id),
        sourceBadge: '外部 CLI',
        desc: detail ? `${meta} · ${detail}` : meta,
        pills: [{ label: '已停用', nowrap: true }, '本机发现'],
        extraActionsHtml: `<button type="button" class="setting-switch" role="switch" aria-checked="false" aria-label="${escapeHtml(name)}开关" style="flex-shrink:0" data-discovered-cli-toggle="${escapeHtml(id)}" data-value="true"><span class="switch-thumb"></span></button>`
      });
    }).join('');
    const total = services.length + disabledExternal.length;
    const mainHtml = (mainCards || unauthFold)
      ? `${mainCards}${unauthFold}`
      : (total ? '' : renderV2Empty('当前本机未检测到已安装的内置 CLI，可前往「CLI 发现」扫描或启用内置 Agent。'));
    return {
      total,
      html: mainHtml,
      disabledCount: disabledExternal.length,
      disabledHtml: discoveredCards
    };
  }

  // (7) 引擎与账号：调度开关与引擎卡片列表。
  function renderV2AgentsContent() {
    const prefs = state.uiPrefs || {};
    const engines = renderV2EngineCardsHtml();
    const disabledSection = engines.disabledHtml
      ? `<section class="v2-group" data-v2-anchor="engines_disabled_cli">
          ${renderV2GroupHead('本机已发现外部 CLI（已停用）', String(engines.disabledCount), '')}
          <div class="v2-card-list">${engines.disabledHtml}</div>
        </section>`
      : '';
    return `<div data-v2-anchor="show_unauth_engines">${settingToggle('在选模菜单中显示未登录项', 'show_unauth_engines', prefs.show_unauth_engines, '关闭后，模型选择列表仅展示已完成登录或配置密钥的服务')}</div>
      <div data-v2-anchor="auto_switch_account">${settingToggle('额度用尽自动切号', 'auto_switch_account', prefs.auto_switch_account !== false, '当前账号额度用完（如 429）时，自动切到同渠道其他有额度的已登录账号并按原模型继续', 'data-pref-toggle')}</div>
      <div data-v2-anchor="prefer_expiring_credits">${settingToggle('积分制优先消耗即将到期账号', 'prefer_expiring_credits', prefs.prefer_expiring_credits !== false, '多账号积分制渠道（如 WorkBuddy）在发消息、自动切号或快捷切号时，优先切到同站点最早到期且高于最低可用积分水线的账号', 'data-pref-toggle')}</div>
      <div data-v2-anchor="min_usable_credits">${renderMinUsableCreditsControl(prefs)}</div>
      <div data-v2-anchor="auto_refresh_models_daily">${settingToggle('账号每日首次使用自动拉取新模型', 'auto_refresh_models_daily', prefs.auto_refresh_models_daily !== false, '切到对应账号或当天首次发起对话时，后台异步拉取最新模型列表（按东八区自然日去重，不阻塞发消息）', 'data-pref-toggle')}</div>
      <div data-v2-anchor="subagent_account_concurrency_floor">${renderAccountConcurrencyFloorControl(prefs)}</div>
      <section id="authServices" class="v2-group" data-v2-anchor="engines_list">
        ${renderV2GroupHead('模型服务', String(engines.total - engines.disabledCount), '')}
        ${engines.html}
      </section>
      ${disabledSection}`;
  }

  // 当前可用角色列表：优先服务端缓存，未加载或失败时回退内置只读模板。
  function currentV2RoleAssistants() {
    if (v2RolesState.assistants.length) return v2RolesState.assistants;
    return V2_ROLE_FALLBACK;
  }

  // (8) 角色：自定义角色与内置只读模板两组卡片。
  function renderV2RolesContent() {
    const assistants = currentV2RoleAssistants();
    const bindings = readV2RoleBindings();
    const custom = assistants.filter(item => item && item.builtin === false);
    const builtin = assistants.filter(item => item && item.builtin !== false);
    const wsDir = getV2WorkspaceDir() || '当前工作区';
    const storageNote = `全局角色目录：~/.crewdeck/roles/*.md ｜ 工作区覆盖：${wsDir}/.crewdeck/roles/*.md（同名高优先级覆盖）`;
    const buildPills = (id) => {
      const bind = bindings[id] && typeof bindings[id] === 'object' ? bindings[id] : {};
      const accessLabel = bind.access_mode === 'read_only' ? '只读' : '读写';
      if (bind.engine && bind.model) return [bind.engine, bind.model, `思考 ${bind.effort || 'auto'}`, accessLabel];
      return ['待配置模型', accessLabel];
    };
    const customCards = custom.map(role => renderV2EntityCard({
      id: 'role-' + role.id,
      anchor: 'role-' + role.id,
      iconSvg: V2_ICONS.users,
      name: role.name || role.id,
      slug: role.id,
      sourceBadge: '自定义',
      desc: role.description || '自定义角色配置',
      pills: buildPills(role.id),
      primaryLabel: '编辑',
      primaryAttrs: `data-v2-role-edit="${escapeHtml(role.id)}"`,
      extraActionsHtml: `${v2IconButton('复制角色', V2_ICONS.copy, `data-v2-role-clone="${escapeHtml(role.id)}"`)}${v2IconButton('删除角色', V2_ICONS.trash, `data-v2-role-del="${escapeHtml(role.id)}"`)}`
    })).join('');
    const builtinCards = builtin.map(role => renderV2EntityCard({
      id: 'role-' + role.id,
      anchor: 'role-' + role.id,
      iconSvg: V2_ICONS.sparkles,
      name: role.name || role.id,
      slug: role.id,
      sourceBadge: '只读模板',
      desc: role.description || '内置只读角色模板',
      pills: buildPills(role.id),
      primaryLabel: '复制为自定义',
      primaryAttrs: `data-v2-role-clone="${escapeHtml(role.id)}"`,
      extraActionsHtml: v2IconButton('配置模型', V2_ICONS.sliders, `data-v2-role-model="${escapeHtml(role.id)}"`)
    })).join('');
    const statusNote = v2RolesState.loading && !v2RolesState.loaded
      ? renderV2Empty('正在读取角色列表…')
      : (v2RolesState.error ? renderV2Empty('角色列表读取失败，已展示内置只读模板兜底：' + v2RolesState.error) : '');
    return `${statusNote}
      <section class="v2-group" data-v2-anchor="roles_custom">
        ${renderV2GroupHead('自定义角色', String(custom.length), '')}
        ${renderV2StorageNote(storageNote)}
        ${customCards || renderV2Empty('暂无自定义角色，可从下方内置模板复制为自定义。')}
      </section>
      <section class="v2-group" data-v2-anchor="roles_builtin">
        ${renderV2GroupHead('内置模板', String(builtin.length), '')}
        ${builtinCards || renderV2Empty('暂无内置角色模板。')}
      </section>`;
  }

  // (9) API 与网关：开关、凭据路径提示、自定义渠道、模型覆盖与本机网关。
  function renderV2ModelApiContent() {
    const prefs = state.uiPrefs || {};
    const providers = Array.isArray(state.customProviders) ? state.customProviders : [];
    const providerCards = providers.map(provider => {
      const id = String(provider.id || '');
      const protocol = typeof normalizeGatewayProtocol === 'function' ? normalizeGatewayProtocol(provider.protocol) : (provider.protocol || 'openai');
      const protoLabel = typeof gatewayProtocols !== 'undefined'
        ? (gatewayProtocols.find(([pid]) => pid === protocol)?.[1] || protocol)
        : protocol;
      const modelCount = Array.isArray(provider.models) ? provider.models.length : 0;
      const exitRow = (Array.isArray(state.exits) ? state.exits : []).find(ex => ex && ex.id === provider.default_exit);
      const exitLabel = provider.default_exit
        ? (exitRow && typeof exitDisplayShortName === 'function' ? exitDisplayShortName(exitRow) : provider.default_exit)
        : '';
      const pills = [`${modelCount} 模型`, protoLabel];
      if (exitLabel) pills.push('出口 ' + exitLabel);
      const sourceLabel = provider.source ? ({ magpie: 'Magpie', sub2api: 'Sub2API' }[provider.source] || provider.source) : '';
      return renderV2EntityCard({
        id: 'provider-' + id,
        anchor: 'provider-' + id,
        iconSvg: V2_ICONS.key,
        name: provider.name || id,
        slug: id,
        sourceBadge: sourceLabel,
        desc: provider.base_url || '自定义 API 渠道',
        pills,
        primaryLabel: '编辑',
        primaryAttrs: `data-v2-provider-edit="${escapeHtml(id)}"`,
        extraActionsHtml: `${v2IconButton('复制渠道', V2_ICONS.copy, `data-v2-provider-clone="${escapeHtml(id)}"`)}${v2IconButton('删除渠道', V2_ICONS.trash, `data-del-custom="${escapeHtml(id)}"`)}`
      });
    }).join('');
    const metaEntries = Object.entries(state.modelMetadataOverrides || {});
    const metaCards = metaEntries.map(([modelId, rawMeta]) => {
      const meta = rawMeta && typeof rawMeta === 'object' ? rawMeta : {};
      const windowSize = meta.context_window ?? meta.contextWindow;
      const maxTokens = meta.max_tokens ?? meta.maxTokens;
      const image = Array.isArray(meta.input) && meta.input.includes('image');
      const pills = [`窗口 ${windowSize ?? '—'}`, `输出 ${maxTokens ?? '—'}`];
      if (meta.reasoning === true) pills.push('支持思考');
      if (image) pills.push('支持图片');
      const priceText = `输入 ${meta.in_per_1m ?? '—'} · 缓存 ${meta.cache_per_1m ?? '—'} · 输出 ${meta.out_per_1m ?? '—'} / 1M`;
      return renderV2EntityCard({
        id: 'model-meta-' + modelId,
        anchor: 'model-meta-' + modelId,
        iconSvg: V2_ICONS.cloud,
        name: modelId,
        slug: 'model-meta',
        sourceBadge: '单价覆盖',
        desc: priceText,
        pills,
        primaryLabel: '编辑',
        primaryAttrs: `data-v2-model-meta-edit="${escapeHtml(modelId)}"`,
        extraActionsHtml: v2IconButton('删除模型覆盖', V2_ICONS.trash, `data-del-model-meta="${escapeHtml(modelId)}"`)
      });
    }).join('');
    const gateways = Array.isArray(state.localGateways) ? state.localGateways : [];
    const protocolLabel = { openai: 'OpenAI /v1', 'openai-responses': 'OpenAI Responses', anthropic: 'Anthropic' };
    const gwCards = gateways.map(gw => {
      const id = String(gw.id || '');
      return renderV2EntityCard({
        id: 'local-gw-' + id,
        anchor: 'local-gw-' + id,
        iconSvg: V2_ICONS.server,
        name: gw.name || gw.id || '本机网关',
        slug: id,
        sourceBadge: '本机网关',
        desc: gw.url || '',
        pills: [protocolLabel[gw.protocol] || gw.protocol || 'openai', gw.enabled === false ? '已停用' : '已启用'],
        primaryLabel: '编辑',
        primaryAttrs: `data-v2-local-gw-edit="${escapeHtml(id)}"`,
        extraActionsHtml: v2IconButton('删除本机网关', V2_ICONS.trash, `data-del-local-gw="${escapeHtml(id)}"`)
      });
    }).join('');
    const showGateways = typeof showLocalGatewaysEnabled === 'function' ? showLocalGatewaysEnabled() : Boolean(prefs.show_local_gateways);
    return `<div data-v2-anchor="show_local_gateways">${settingToggle('显示本机网关与中转发现', 'show_local_gateways', prefs.show_local_gateways, '关闭后，未接入的本机服务不在用量与账号列表中展示，并停止后台检测')}</div>
      ${renderV2StorageNote('凭据安全存储：API Key 仅服务端脱敏落盘于 data/hub.db，前端仅回显掩码')}
      <section class="v2-group" data-v2-anchor="providers_list">
        ${renderV2GroupHead('自定义 API 渠道', String(providers.length), '')}
        ${providerCards || renderV2Empty('尚未添加渠道。点击右上角「+ 新增 API 渠道」创建。')}
      </section>
      ${showGateways ? `<section id="gatewayDiscoverCard" class="v2-group gw-card gw-v2-section" data-v2-anchor="gateway_discover">${typeof renderGatewayDiscover === 'function' ? renderGatewayDiscover() : ''}</section>` : ''}
      <section class="v2-group" data-v2-anchor="model_meta">
        ${renderV2GroupHead('模型能力与单价覆盖', String(metaEntries.length), '<button type="button" class="soft-btn is-sm" data-v2-open-sub="model-meta">+ 新增覆盖</button>')}
        ${metaCards || renderV2Empty('尚未覆盖模型能力或单价，计费与上下文窗口沿用内置目录。')}
      </section>
      <section class="v2-group" data-v2-anchor="local_gateways">
        ${renderV2GroupHead('通用本机网关配置', String(gateways.length), '<button type="button" class="soft-btn is-sm" data-v2-open-sub="local-gw">+ 新增网关</button><button type="button" class="soft-btn is-sm" data-v2-open-sub="gw-plugin">插件配置</button>')}
        ${gwCards || renderV2Empty('尚未配置通用本机网关，可添加 Ollama、LM Studio 等回环地址。')}
      </section>`;
  }

  // (10) 扩展：Skills、MCP 服务器与插件市场入口。
  function renderV2ExtensionsContent() {
    const wsDir = getV2WorkspaceDir();
    const wsLabel = wsDir || '当前工作区';
    const skills = v2ExtensionsState.skills || [];
    const mcpServers = v2ExtensionsState.mcpServers || [];
    const plugins = v2ExtensionsState.plugins || [];
    const layerLabels = { builtin: '内置', custom: '自定义', workspace: '工作区', local: '本机发现' };
    const skillCards = skills.map(skill => {
      const id = String(skill.slug || skill.id || '');
      const readonly = skill.readonly === true || skill.layer !== 'custom';
      const layerLabel = layerLabels[skill.layer] || skill.layer || '技能';
      const viewHref = skill.path
        ? v2RawPreviewUrl(skill.path, wsDir)
        : v2FilePreviewUrl(`.agents/skills/${id}/SKILL.md`, wsDir);
      const viewLink = `<a class="soft-btn is-sm v2-card-icon-btn" href="${viewHref}" target="_blank" rel="noopener" aria-label="在新标签页查看 SKILL.md" title="在新标签页查看 SKILL.md">${V2_ICONS.external}</a>`;
      const pills = [layerLabel];
      if (Array.isArray(skill.tags)) pills.push(...skill.tags.slice(0, 2));
      if (Array.isArray(skill.synced_targets) && skill.synced_targets.length) pills.push('已同步 ' + skill.synced_targets.join('/'));
      if (readonly) {
        return renderV2EntityCard({
          id: 'skill-' + id,
          anchor: 'skill-' + id,
          iconSvg: V2_ICONS.puzzle,
          name: skill.name || id,
          slug: id,
          sourceBadge: '只读模板',
          desc: skill.description || skill.summary || '',
          pills,
          primaryLabel: '复制为自定义',
          primaryAttrs: `data-v2-skill-clone="${escapeHtml(id)}"`,
          extraActionsHtml: viewLink
        });
      }
      return renderV2EntityCard({
        id: 'skill-' + id,
        anchor: 'skill-' + id,
        iconSvg: V2_ICONS.puzzle,
        name: skill.name || id,
        slug: id,
        sourceBadge: '自定义',
        desc: skill.description || skill.summary || '',
        pills,
        primaryLabel: '编辑',
        primaryAttrs: `data-v2-skill-edit="${escapeHtml(id)}"`,
        extraActionsHtml: `${v2IconButton('复制技能', V2_ICONS.copy, `data-v2-skill-clone="${escapeHtml(id)}"`)}${viewLink}${v2IconButton('删除技能', V2_ICONS.trash, `data-v2-skill-del="${escapeHtml(id)}"`)}`
      });
    }).join('');
    const mcpCards = mcpServers.map(server => {
      const id = String(server.id || '');
      const targets = Array.isArray(server.targets) ? server.targets : (server.target_cli ? [server.target_cli] : []);
      const targetLabels = targets.map(target => v2ExtensionsState.mcpTargetLabels[String(target)] || v2ExtensionsState.mcpTargetLabels[String(target).toLowerCase()] || String(target));
      const summary = [server.command || '', ...(Array.isArray(server.args) ? server.args : [])].filter(Boolean).join(' ') || server.url || '';
      const pills = [server.transport || 'stdio', server.enabled === false ? '已停用' : '已启用', ...targetLabels.slice(0, 3)];
      return renderV2EntityCard({
        id: 'mcp-' + id,
        anchor: 'mcp-' + id,
        iconSvg: V2_ICONS.server,
        name: server.name || id,
        slug: id,
        sourceBadge: server.transport || 'stdio',
        desc: summary || server.description || 'MCP 服务器',
        pills,
        primaryLabel: '管理',
        primaryAttrs: 'data-cowork-open="mcp"'
      });
    }).join('');
    const marketCards = [
      { id: 'market-skills', anchor: 'market_skills', icon: V2_ICONS.sparkles, name: '技能市场', slug: 'skill-market', desc: '浏览并安装社区 Skill 技能包', pills: ['扩展中心', 'Skills'], attrs: 'data-open-ext-hub="skill-market"' },
      { id: 'market-mcp', anchor: 'market_mcp', icon: V2_ICONS.server, name: 'MCP 市场', slug: 'mcp-market', desc: '发现并安装常用 MCP 服务器配置', pills: ['扩展中心', 'MCP'], attrs: 'data-open-ext-hub="mcp-market"' },
      { id: 'market-plugins', anchor: 'market_plugins', icon: V2_ICONS.puzzle, name: '插件中心', slug: 'plugins', desc: '管理多端原生插件与账号同步', pills: ['插件', `${plugins.length} 个插件`], attrs: 'data-cowork-open="plugins"' }
    ].map(item => renderV2EntityCard({
      id: item.id,
      anchor: item.anchor,
      iconSvg: item.icon,
      name: item.name,
      slug: item.slug,
      sourceBadge: '市场入口',
      desc: item.desc,
      pills: item.pills,
      primaryLabel: '打开',
      primaryAttrs: item.attrs
    })).join('');
    const loadingNote = v2ExtensionsState.loading && !v2ExtensionsState.loaded ? renderV2Empty('正在读取技能、MCP 与插件目录…') : '';
    const errorNote = v2ExtensionsState.error ? renderV2Empty('部分扩展数据读取失败：' + v2ExtensionsState.error) : '';
    return `${loadingNote}${errorNote}
      <section class="v2-group" data-v2-anchor="skills_group">
        ${renderV2GroupHead('Skills 技能', String(skills.length), '<button type="button" class="soft-btn is-sm" data-v2-skill-new="1">+ 新建技能</button>')}
        ${renderV2StorageNote(`全局技能目录：~/.agents/skills/<slug>/SKILL.md ｜ 工作区技能：${wsLabel}/.agents/skills/<slug>/SKILL.md`)}
        ${skillCards || renderV2Empty('尚未发现技能。点击「+ 新建技能」创建自定义技能，或从扩展中心安装。')}
      </section>
      <section class="v2-group" data-v2-anchor="mcp_group">
        ${renderV2GroupHead('MCP 服务器', String(mcpServers.length), '<button type="button" class="soft-btn is-sm" data-cowork-open="mcp">MCP 中心</button>')}
        ${renderV2StorageNote('MCP 配置注册表落盘并自动同步至目标引擎 CLI 配置文件')}
        ${mcpCards || renderV2Empty('尚未配置 MCP 服务器，可前往 MCP 中心新建或导入本机发现项。')}
      </section>
      <section class="v2-group" data-v2-anchor="plugin_market">
        ${renderV2GroupHead('插件与扩展市场', '3', '')}
        ${marketCards}
      </section>`;
  }

  // (11) 工作流：默认交接模式、接力规则、自定义定时任务与 Cron 只读模板。
  function renderV2WorkflowsContent() {
    const mode = ['none', 'links', 'summary'].includes(state.uiPrefs?.default_relay_handoff_mode)
      ? state.uiPrefs.default_relay_handoff_mode
      : 'none';
    const handoffChoices = [['none', '仅指令'], ['links', '附链接'], ['summary', '附摘要']];
    const relays = v2RelaysState.relays || [];
    const titles = v2RelaysState.titles || {};
    const relayCards = relays.map(relay => {
      const id = String(relay.id || '');
      const watch = Array.isArray(relay.watch_thread_ids) ? relay.watch_thread_ids : [];
      const target = String(relay.target_thread_id || '');
      const name = titles[target] || relay.title || relay.name || ('接力 ' + id.slice(0, 8));
      const prompt = String(relay.prompt || '');
      const status = String(relay.status || 'waiting');
      const statusLabel = ({ waiting: '等待中', triggered: '已触发', cancelled: '已取消', done: '已完成', error: '异常' })[status] || status;
      const desc = `上游 ${watch.length} 个会话 → 下游 ${titles[target] || target || '未指定'}${prompt ? ' · ' + prompt.slice(0, 80) : ''}`;
      return renderV2EntityCard({
        id: 'relay-' + id,
        anchor: 'relay-' + id,
        iconSvg: V2_ICONS.link,
        name,
        slug: id,
        sourceBadge: statusLabel,
        desc,
        pills: [`触发 ${relay.trigger_on || 'done'}`, `交接 ${relay.handoff_mode || 'none'}`, statusLabel]
      });
    }).join('');
    // 自定义定时任务卡片：展示调度表达式、引擎账号、权限与下次触发时间，并提供启停/试跑/编辑/删除。
    const dotsTasks = Array.isArray(v2DotsState.tasks) ? v2DotsState.tasks : [];
    const dotsCards = dotsTasks.map(task => {
      const id = String(task?.id || '');
      const kind = String(task?.schedule_kind || 'cron').toLowerCase();
      const expr = String(task?.schedule_expr || '');
      const slug = kind === 'daily' ? '每日 ' + expr
        : kind === 'interval' ? '间隔 ' + expr
        : kind === 'once' ? '单次 ' + expr
        : (expr ? 'cron · ' + expr : 'cron');
      const badge = !task?.enabled
        ? '已暂停'
        : (({ running: '运行中', needs_confirm: '待确认', error: '执行异常' })[task?.last_status] || '已启用');
      const engineLabel = typeof cleanEngineTitle === 'function' ? cleanEngineTitle(task?.engine || 'agy') : (task?.engine || 'agy');
      const permissionLabel = ({ delegate: '主审把关', plan: '只读巡检', auto: '自动执行' })[task?.permission_mode] || '主审把关';
      const nextPill = task?.enabled && Number(task?.next_run_at) > 0
        ? { label: '下次 ' + formatV2CronNextTime(task.next_run_at), nowrap: true }
        : { label: '已暂停调度', nowrap: true };
      const busy = v2DotsState.busyIds.has(id);
      const confirming = v2DotsState.confirmDeleteId === id;
      const extraActionsHtml = `<button type="button" class="soft-btn is-sm" style="white-space:nowrap;flex-shrink:0" data-v2-cron-task-toggle="${escapeHtml(id)}">${task?.enabled ? '暂停' : '启用'}</button><button type="button" class="soft-btn is-sm" style="white-space:nowrap;flex-shrink:0" data-v2-cron-task-run="${escapeHtml(id)}"${busy ? ' disabled' : ''}>${busy ? '运行中…' : '立即运行'}</button><button type="button" class="soft-btn is-sm${confirming ? ' is-danger' : ''}" style="white-space:nowrap;flex-shrink:0" data-v2-cron-task-delete="${escapeHtml(id)}">${confirming ? '确认删除' : '删除'}</button>`;
      return renderV2EntityCard({
        id: 'cron-task-' + id,
        anchor: 'cron-task-' + id,
        iconSvg: V2_ICONS.clock,
        name: task?.title || ('定时任务 ' + id.slice(0, 8)),
        slug,
        sourceBadge: badge,
        desc: String(task?.goal_prompt || ''),
        pills: [
          { label: engineLabel + (task?.account_id ? ' · ' + task.account_id : ''), nowrap: true },
          { label: permissionLabel, nowrap: true },
          nextPill
        ],
        primaryLabel: '编辑',
        primaryAttrs: `data-v2-cron-task-edit="${escapeHtml(id)}"`,
        extraActionsHtml
      });
    }).join('');
    const dotsErrorNote = v2DotsState.error ? renderV2Empty('定时任务读取失败：' + v2DotsState.error) : '';
    const dotsBody = !v2DotsState.loaded
      ? renderV2Empty('正在读取定时任务…')
      : (dotsCards || renderV2Empty('暂无自定义定时任务，点击右上角「+ 新建定时任务」或从下方内置模板一键复制创建。'));
    const cronCards = V2_CRON_TEMPLATES.map((template, index) => renderV2EntityCard({
      id: 'cron-template-' + index,
      anchor: 'cron-template-' + index,
      iconSvg: V2_ICONS.clock,
      name: template.name,
      slug: template.expression,
      sourceBadge: '只读模板',
      desc: template.prompt,
      pills: template.pills,
      primaryLabel: '复制为自定义',
      primaryAttrs: `data-v2-cron-clone="${index}"`
    })).join('');
    const relayStatus = v2RelaysState.loading && !v2RelaysState.loaded
      ? renderV2Empty('正在读取接力规则…')
      : (relayCards || renderV2Empty('暂无跨会话接力规则，可在对话中使用 /relay 或点击右上角「+ 新建接力」。'));
    return `<section class="v2-group" data-v2-anchor="default_relay_handoff_mode" style="scroll-margin-top:80px">
        ${renderV2GroupHead('默认接力上下文交接模式', '', '')}
        <article class="setting-row-card" data-setting-row-card><div class="setting-choice"><div class="setting-copy"><strong>新建接力默认交接方式</strong><small>新建跨会话接力时默认附带的上游上下文形式</small></div><div class="setting-seg" role="group" aria-label="默认接力上下文交接模式">${handoffChoices.map(([value, label]) => `<button type="button" data-v2-handoff-mode="${value}" aria-pressed="${mode === value}">${label}</button>`).join('')}</div></div></article>
      </section>
      <section class="v2-group" data-v2-anchor="relays_group" style="scroll-margin-top:80px">
        ${renderV2GroupHead('跨会话接力规则（Relays）', String(relays.length), '')}
        ${relayStatus}
      </section>
      <section class="v2-group" data-v2-anchor="cron_tasks_group" style="scroll-margin-top:80px">
        ${renderV2GroupHead('自定义定时任务', String(dotsTasks.length), '<button type="button" class="solid-btn is-sm" style="white-space:nowrap;flex-shrink:0" data-v2-cron-task-new="1">+ 新建定时任务</button>')}
        ${dotsErrorNote}
        ${dotsBody}
      </section>
      <section class="v2-group" data-v2-anchor="cron_templates" style="scroll-margin-top:80px">
        ${renderV2GroupHead('定时任务（Cron）内置模板', String(V2_CRON_TEMPLATES.length), '')}
        ${renderV2StorageNote('调度说明：内置模板为只读示例；点击「复制为自定义」可直接微调时间、自然语言解析并保存为后台常驻定时任务。')}
        ${cronCards}
      </section>`;
  }

  // IM 通道概览卡片：展示三类通道启用状态与默认路由胶囊。
  function renderV2BotsOverviewCards() {
    const instances = typeof imInstances === 'function' ? imInstances() : [];
    const names = { wechat: '个人微信', feishu: '飞书', telegram: 'Telegram' };
    const subtitles = { wechat: '独立扫码登录与上下文令牌', feishu: '独立机器人凭据与配对', telegram: '独立机器人令牌与配对' };
    const icons = { wechat: V2_ICONS.chat, feishu: V2_ICONS.send, telegram: V2_ICONS.bot };
    return ['wechat', 'feishu', 'telegram'].map(type => {
      const instance = instances.find(item => item && item.type === type) || { type, id: type, name: names[type], enabled: false, configured: false, route_defaults: {} };
      const runtime = typeof imRuntimeState === 'function' ? imRuntimeState(instance) : { label: instance.enabled ? '已启用' : '未启用' };
      const route = typeof imRouteSummary === 'function' ? imRouteSummary(instance) : '跟随网页设置';
      return renderV2EntityCard({
        id: 'im-' + type,
        anchor: 'im-' + type,
        iconSvg: icons[type],
        name: instance.name || names[type],
        slug: String(instance.id || type),
        sourceBadge: type,
        desc: subtitles[type],
        pills: [instance.enabled ? '已启用' : '未启用', runtime.label, route],
        primaryLabel: '配置',
        primaryAttrs: `data-v2-im-focus="${escapeHtml(String(instance.id || type))}"`
      });
    }).join('');
  }

  // (12) IM 机器人：概览卡片与完整 IM 通道区块。
  function renderV2BotsContent() {
    return `<section class="v2-group" data-v2-anchor="bots_overview">
        ${renderV2GroupHead('IM 机器人通道概览', '3', '')}
        <div id="v2ImOverview">${renderV2BotsOverviewCards()}</div>
      </section>
      <div data-v2-anchor="im_channels">
        <div id="imChannelsBlock" class="push-settings-block im-channels-block">${typeof renderImChannelsBlock === 'function' ? renderImChannelsBlock() : ''}</div>
      </div>`;
  }

  // (13) 连接与代理：工作台连接、PC Bridge、扫码接力、线路规则与自定义出口。
  function renderV2NetworkLocalContent() {
    if (typeof localBasicServerOptions === 'function' && localBasicServerOptions()) return '';
    const showExits = typeof serverSettingsVisible === 'function' ? serverSettingsVisible('show_exits') : true;
    const showPcBridge = typeof serverSettingsVisible === 'function' ? serverSettingsVisible('show_pc_bridge') : true;
    const parts = [];
    if (typeof renderNetworkWorkbenchCard === 'function') {
      const card = renderNetworkWorkbenchCard();
      if (card) parts.push(`<div data-v2-anchor="workbench_connection">${card}</div>`);
    }
    if (showPcBridge) {
      parts.push(`<section class="setting-card pc-bridge-setting-card" id="pcBridgeCard" data-v2-anchor="pc_bridge"><div class="setting-card-head"><h4>本机连接</h4></div>${typeof pcContent === 'function' ? pcContent() : ''}</section>`);
    }
    if (typeof renderLanPairingCard === 'function') {
      const lanCard = renderLanPairingCard();
      if (lanCard) parts.push(`<div data-v2-anchor="lan_pairing">${lanCard}</div>`);
    }
    if (showExits) {
      const exitCardHtml = String(renderExitNetworkCard()).replace('id="reprobeBtn"', 'data-v2-exit-reprobe-inline="1"');
      parts.push(`<div data-v2-anchor="exit_network">${exitCardHtml}</div>`);
      const customIds = new Set(Object.keys(state.customExits || {}));
      const exits = (Array.isArray(state.exits) ? state.exits : []).filter(ex => ex && ex.id && customIds.has(ex.id));
      const exitCards = exits.map(ex => {
        const id = String(ex.id || '');
        const mode = String(ex.mode || 'direct');
        const endpoint = mode === 'direct' ? 'direct://' : `${mode}://${ex.upstream_host || ''}:${ex.upstream_port || ''}`;
        const modeLabel = mode === 'socks5' ? 'SOCKS5' : mode === 'http' ? 'HTTP' : '直连';
        return renderV2EntityCard({
          id: 'exit-' + id,
          anchor: 'exit-' + id,
          iconSvg: V2_ICONS.globe,
          name: ex.name || id,
          slug: id,
          sourceBadge: '自定义出口',
          desc: endpoint,
          pills: [modeLabel, '自定义'],
          primaryLabel: '编辑',
          primaryAttrs: `data-v2-exit-edit="${escapeHtml(id)}"`,
          extraActionsHtml: `${v2IconButton('复制出口', V2_ICONS.copy, `data-v2-exit-clone="${escapeHtml(id)}"`)}${v2IconButton('删除出口', V2_ICONS.trash, `data-del-exit="${escapeHtml(id)}"`)}`
        });
      }).join('');
      parts.push(`<section class="v2-group" data-v2-anchor="exits_group">
        ${renderV2GroupHead('自定义代理出口', String(exits.length), '')}
        ${exitCards || renderV2Empty('尚未配置自定义代理出口。')}
      </section>`);
    }
    return parts.join('');
  }

  /* ==================== 九、双栏骨架、作用域头与二级推进 ==================== */

  // 归一化页签：支持标准 V2 key 与旧版 6 页签别名。
  function normalizeV2Tab(rawTab) {
    const raw = String(rawTab || 'general').trim();
    if (Object.prototype.hasOwnProperty.call(V2_TAB_META, raw)) return raw;
    if (Object.prototype.hasOwnProperty.call(V2_LEGACY_TAB_MAP, raw)) return V2_LEGACY_TAB_MAP[raw];
    return 'general';
  }

  // 当前可见的 V2 页签：local 基础模式隐藏网络与本机页。
  function getV2VisibleTabs() {
    const hideNetwork = typeof localBasicServerOptions === 'function' && localBasicServerOptions();
    return V2_TAB_ORDER.filter(key => !(hideNetwork && key === 'network_local'));
  }

  // 四端响应式阈值：覆盖 iPad 竖屏 768 与手机 390 宽度。
  function isCompactV2Viewport() {
    return typeof window !== 'undefined' && Number(window.innerWidth || 0) < 900;
  }

  // 同步二级推进状态到 DOM，横竖屏切换时确保不会卡在不可用阶段。
  function syncV2StageDom() {
    const shell = document.querySelector('.settings-v2-shell');
    if (!shell) return;
    if (!isCompactV2Viewport()) v2Stage = 'detail';
    if (v2Stage !== 'nav' && v2Stage !== 'detail') v2Stage = 'detail';
    shell.dataset.v2Stage = v2Stage;
  }

  // 中部作用域头：远程节点独立配置尚未定型，正式版暂不渲染预留位。
  function renderV2ScopeBar() {
    return '';
  }

  // 左轨：搜索框、两大域分组、作用域头与命中计数徽标。
  function renderV2Rail(activeTab) {
    const visible = new Set(getV2VisibleTabs());
    const renderGroup = domain => {
      const tabs = domain.tabs.filter(key => visible.has(key));
      if (!tabs.length) return '';
      const items = tabs.map(key => {
        const meta = V2_TAB_META[key];
        const active = key === activeTab;
        return `<button type="button" class="v2-nav-item" data-settings-tab="${key}" data-v2-tab="${key}" aria-pressed="${active ? 'true' : 'false'}">
          <span class="v2-nav-icon">${V2_ICONS[meta.icon] || V2_ICONS.sliders}</span>
          <span class="v2-nav-label">${escapeHtml(meta.title)}</span>
          <span class="v2-nav-hit-badge" hidden></span>
        </button>`;
      }).join('');
      return `<section class="settings-rail-group" data-v2-domain="${domain.id}">
        <div class="settings-rail-group-title">${escapeHtml(domain.title)}</div>
        <div class="settings-nav-list">${items}</div>
      </section>`;
    };
    const preferenceGroup = V2_DOMAINS.find(domain => domain.id === 'preferences');
    const runtimeGroup = V2_DOMAINS.find(domain => domain.id === 'runtime');
    return `<nav class="settings-nav settings-rail settings-v2-rail" aria-label="设置分组">
      <div class="settings-v2-search-wrap">
        <input type="search" class="settings-rail-search-input" data-settings-search placeholder="搜索全部设置…" autocomplete="off" aria-label="搜索全部设置" />
        <kbd class="v2-search-kbd">Ctrl+F</kbd>
        <button type="button" class="v2-search-clear-btn" data-v2-search-clear hidden aria-label="清空搜索">×</button>
      </div>
      <div class="settings-rail-nav" data-mc-slider-key="settings-nav">
        ${preferenceGroup ? renderGroup(preferenceGroup) : ''}
        ${renderV2ScopeBar()}
        ${runtimeGroup ? renderGroup(runtimeGroup) : ''}
      </div>
      <div class="settings-rail-search-status" data-settings-search-status role="status" aria-live="polite"></div>
    </nav>`;
  }

  // 右上角固定主次操作按钮：按子页给出对应入口。
  function renderV2PaneActions(tab) {
    const wsDir = getV2WorkspaceDir();
    switch (tab) {
      // 通用页推荐设置卡片已承载入口，顶栏右上角不再放置重复按钮。
      case 'general':
        return '';
      case 'agents':
        return '<button type="button" class="soft-btn is-sm" data-cowork-open="cli">CLI 发现</button><button type="button" class="soft-btn is-sm" id="refreshAuthBtn">刷新状态</button>';
      case 'roles':
        return `<a class="soft-btn is-sm" href="${v2FilePreviewUrl('.crewdeck/roles', wsDir)}" target="_blank" rel="noopener">查看目录</a><button type="button" class="solid-btn is-sm" data-v2-role-new="1">+ 新建角色</button>`;
      case 'model_api':
        return '<button type="button" class="soft-btn is-sm" data-v2-open-sub="model-meta">模型单价覆盖</button><button type="button" class="solid-btn is-sm" data-v2-provider-new="1">+ 新增 API 渠道</button>';
      case 'extensions':
        return `<a class="soft-btn is-sm" href="${v2FilePreviewUrl('.agents/skills', wsDir)}" target="_blank" rel="noopener">查看目录</a><button type="button" class="solid-btn is-sm" data-open-ext-hub="skills">打开扩展中心</button>`;
      case 'workflows':
        return '<button type="button" class="soft-btn is-sm" data-cowork-open="cron">Cron 速填器</button><button type="button" class="solid-btn is-sm" data-v2-relay-new="1">+ 新建接力</button>';
      case 'bots':
        return '<button type="button" class="soft-btn is-sm" data-im-action="refresh" data-v2-bots-action="refresh">刷新状态</button><button type="button" class="solid-btn is-sm" data-im-action="test" data-im-channel="all" data-v2-bots-action="test-all">全部连通测试</button>';
      case 'network_local':
        return '<button type="button" class="soft-btn is-sm" id="reprobeBtn">检测连通性</button><button type="button" class="solid-btn is-sm" data-v2-exit-new="1">+ 新增自定义出口</button>';
      default:
        return '';
    }
  }

  // 按子页分发内容渲染。
  function renderV2TabContent(tab) {
    switch (tab) {
      case 'general': return renderV2GeneralContent();
      case 'appearance': return renderV2AppearanceContent();
      case 'dialog': return renderV2DialogContent();
      case 'notify': return renderV2NotifyContent();
      case 'shortcuts': return renderV2ShortcutsContent();
      case 'security': return renderV2SecurityContent();
      case 'agents': return renderV2AgentsContent();
      case 'model_api': return renderV2ModelApiContent();
      case 'extensions': return renderV2ExtensionsContent();
      case 'workflows': return renderV2WorkflowsContent();
      case 'bots': return renderV2BotsContent();
      case 'network_local': return renderV2NetworkLocalContent();
      default: return renderV2GeneralContent();
    }
  }

  // 二级编辑弹窗外壳：位于设置面板内，统一承载各类复杂表单。
  function renderV2SubModalShell() {
    return `<div id="settingsV2SubModal" class="v2-submodal-overlay" hidden aria-hidden="true">
      <div class="v2-submodal-card" role="dialog" aria-modal="true" aria-labelledby="v2SubModalTitle">
        <header class="v2-submodal-head">
          <h4 id="v2SubModalTitle">编辑</h4>
          <button type="button" class="soft-btn is-sm v2-card-icon-btn" data-v2-submodal-close="1" aria-label="关闭编辑框" title="关闭编辑框">${V2_ICONS.close}</button>
        </header>
        <div id="v2SubModalBody" class="v2-submodal-body"></div>
        <footer class="v2-submodal-foot">
          <button type="button" class="soft-btn" data-v2-submodal-close="1">取消</button>
          <button type="button" class="solid-btn btn-mono-primary" id="v2SubModalSaveBtn">保存</button>
        </footer>
      </div>
    </div>`;
  }

  // 右主区：顶栏 + 搜索/正常内容双视图 + 本机服务开关 + 保存底栏。
  function renderV2Pane(tab) {
    const meta = V2_TAB_META[tab] || V2_TAB_META.general;
    return `<header class="settings-pane-head v2-pane-header">
        <div class="v2-pane-header-main">
          <button type="button" class="v2-mobile-back-btn" data-v2-back-nav="1">‹ 返回</button>
          <div class="v2-pane-title-wrap">
            <h3>${escapeHtml(meta.title)}</h3>
            <p>${escapeHtml(meta.desc)}</p>
          </div>
        </div>
        <div class="v2-pane-actions">${renderV2PaneActions(tab)}</div>
      </header>
      <div class="settings-pane-body v2-pane-body">
        <div class="v2-search-results-view" data-v2-search-results hidden></div>
        <div class="v2-pane-normal-content" data-v2-normal-content>${renderV2TabContent(tab)}</div>
        ${typeof renderLocalServerToggle === 'function' ? renderLocalServerToggle() : ''}
      </div>
      ${shouldRenderSettingsV2SaveBar(tab) ? renderSettingsSaveBar(tab) : ''}`;
  }

  // 保存底栏渲染判定：V2 所有子页与二级弹窗统一显示脏守卫底栏。
  function shouldRenderSettingsV2SaveBar(tab) {
    return true;
  }

  /* ==================== 十、异步数据加载与局部刷新 ==================== */

  // 局部刷新当前 V2 子页的正常内容区，保持滚动位置与底栏基线。
  function refreshV2TabContent(tab) {
    const pane = $('settingsPane');
    if (!pane || pane.dataset.tab !== tab) return;
    const host = pane.querySelector('[data-v2-normal-content]');
    if (!host) return;
    const scrollTop = Number(pane.scrollTop) || 0;
    host.innerHTML = renderV2TabContent(tab);
    if (typeof captureSettingsBaselines === 'function') captureSettingsBaselines(pane);
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
    ensureV2ExternalLinks(pane);
    pane.scrollTop = scrollTop;
    window.TailMotion?.syncSliders?.(true);
  }

  // 局部刷新 Bots 页顶部概览卡片，避免打断下方 IM 实例表单草稿。
  function refreshV2BotsOverview() {
    const host = $('v2ImOverview');
    if (!host) return;
    host.innerHTML = renderV2BotsOverviewCards();
  }

  // 角色列表加载：首次打开自动拉取，失败保留内置只读模板兜底。
  async function loadV2Roles(force = false) {
    if (v2RolesState.loading) return;
    if (v2RolesState.loaded && !force) return;
    v2RolesState.loading = true;
    v2RolesState.error = '';
    try {
      const res = await apiFetch('/api/assistants');
      const list = Array.isArray(res) ? res : (Array.isArray(res?.assistants) ? res.assistants : []);
      v2RolesState.assistants = list.filter(Boolean);
      v2RolesState.loaded = true;
    } catch (error) {
      v2RolesState.error = error?.message || '读取失败';
    } finally {
      v2RolesState.loading = false;
    }
    if ($('settingsPane')?.dataset.tab === 'roles' && $('settingsV2SubModal')?.hidden !== false) {
      refreshV2TabContent('roles');
    }
  }

  // 扩展数据加载：Skills、MCP 服务器与插件目录并发拉取。
  async function loadV2Extensions(force = false) {
    if (v2ExtensionsState.loading) return;
    if (v2ExtensionsState.loaded && !force) return;
    v2ExtensionsState.loading = true;
    v2ExtensionsState.error = '';
    try {
      const wsDir = getV2WorkspaceDir();
      const [skillRes, mcpRes, pluginRes] = await Promise.allSettled([
        apiFetch('/api/skills?workspace_dir=' + encodeURIComponent(wsDir)),
        apiFetch('/api/mcp/servers'),
        apiFetch('/api/plugins')
      ]);
      const errors = [];
      if (skillRes.status === 'fulfilled') {
        const value = skillRes.value;
        v2ExtensionsState.skills = (Array.isArray(value) ? value : (Array.isArray(value?.skills) ? value.skills : [])).filter(Boolean);
      } else {
        errors.push('技能目录');
      }
      if (mcpRes.status === 'fulfilled') {
        const value = mcpRes.value;
        v2ExtensionsState.mcpServers = (Array.isArray(value) ? value : (Array.isArray(value?.servers) ? value.servers : [])).filter(Boolean);
        v2ExtensionsState.mcpTargetLabels = value?.target_labels && typeof value.target_labels === 'object' ? value.target_labels : {};
      } else {
        errors.push('MCP 服务器');
      }
      if (pluginRes.status === 'fulfilled') {
        const value = pluginRes.value;
        v2ExtensionsState.plugins = (Array.isArray(value) ? value : (Array.isArray(value?.plugins) ? value.plugins : (Array.isArray(value?.items) ? value.items : []))).filter(Boolean);
      } else {
        errors.push('插件目录');
      }
      v2ExtensionsState.error = errors.length ? errors.join('、') + '读取失败' : '';
      v2ExtensionsState.loaded = true;
    } catch (error) {
      v2ExtensionsState.error = error?.message || '读取失败';
    } finally {
      v2ExtensionsState.loading = false;
    }
    if ($('settingsPane')?.dataset.tab === 'extensions' && $('settingsV2SubModal')?.hidden !== false) {
      refreshV2TabContent('extensions');
    }
  }

  // 接力规则加载：GET /api/relays 并缓存标题映射。
  async function loadV2Relays(force = false) {
    if (v2RelaysState.loading) return;
    if (v2RelaysState.loaded && !force) return;
    v2RelaysState.loading = true;
    try {
      const res = await apiFetch('/api/relays');
      v2RelaysState.relays = Array.isArray(res?.relays) ? res.relays.filter(Boolean) : [];
      v2RelaysState.titles = res?.titles && typeof res.titles === 'object' ? res.titles : {};
      v2RelaysState.loaded = true;
    } catch (error) {
      v2RelaysState.error = error?.message || '读取失败';
    } finally {
      v2RelaysState.loading = false;
    }
    if ($('settingsPane')?.dataset.tab === 'workflows' && $('settingsV2SubModal')?.hidden !== false) {
      refreshV2TabContent('workflows');
    }
  }

  // 自定义定时任务加载：GET /api/dots，同步缓存与全局 state，供工作流页与搜索索引共用。
  async function loadV2Dots(force = false) {
    if (v2DotsState.loading && !force) return;
    if (v2DotsState.loaded && !force) return;
    v2DotsState.loading = true;
    v2DotsState.error = '';
    try {
      const res = await apiFetch('/api/dots');
      const list = Array.isArray(res?.tasks) ? res.tasks : [];
      v2DotsState.tasks = list;
      state.dotsTasks = list;
      if (res?.summary) {
        v2DotsState.summary = res.summary;
        state.dotsSummary = res.summary;
      }
      v2DotsState.loaded = true;
    } catch (error) {
      v2DotsState.error = error?.message || '读取失败';
    } finally {
      v2DotsState.loading = false;
      if ($('settingsPane')?.dataset.tab === 'workflows' && $('settingsV2SubModal')?.hidden !== false) {
        refreshV2TabContent('workflows');
      }
    }
  }

  // 供外部（如主动任务面板）在任务变更后刷新自定义定时任务列表。
  if (typeof window !== 'undefined') {
    window.refreshV2CronTasks = () => loadV2Dots(true);
  }

  // 通知页推送区块刷新：兼容 V2 的 notify 页签并保护未保存表单。
  async function refreshV2NotifyPush(force = false) {
    let reminderTask = Promise.resolve(null);
    if (typeof loadReminderSettings === 'function') {
      try { reminderTask = Promise.resolve(loadReminderSettings(force)).catch(() => null); } catch (_) { reminderTask = Promise.resolve(null); }
    }
    if (typeof loadPushConfig === 'function') {
      try {
        const config = await loadPushConfig(force);
        if (config && typeof config === 'object') state.pushConfig = config;
      } catch (error) {
        if (force) showToast(error?.message || '推送配置读取失败');
      }
    }
    const block = $('pushSettingsBlock');
    if (!block || $('settingsPane')?.dataset.tab !== 'notify') {
      await reminderTask;
      return;
    }
    if (!force && typeof block.querySelectorAll === 'function' && Array.from(block.querySelectorAll('form')).some(form => isSettingsFormDirty(form))) {
      await reminderTask;
      return;
    }
    const openExternal = block.querySelector('#pushExternalChannels')?.open;
    const foldIds = ['pushEventScopeFold', 'pushBarkFold', 'pushWebhookFold'];
    const foldState = Object.fromEntries(foldIds.map(id => [id, block.querySelector('#' + id)?.open === true]));
    const eventFoldExists = Boolean(block.querySelector('#pushEventScopeFold'));
    const eventFoldOpen = eventFoldExists ? foldState.pushEventScopeFold : true;
    const focused = block.contains(document.activeElement) ? document.activeElement.id : '';
    block.innerHTML = renderPushSettingsBlock({ eventFoldOpen });
    if (openExternal) { const box = $('pushExternalChannels'); if (box) box.open = true; }
    for (const id of foldIds) { const box = $(id); if (box && foldState[id]) box.open = true; }
    if (focused) $(focused)?.focus?.({ preventScroll: true });
    if (typeof captureSettingsBaselines === 'function') captureSettingsBaselines(block, { force: true });
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
    await reminderTask;
    if (typeof syncReminderControlsUI === 'function') syncReminderControlsUI();
  }

  /* ==================== 十一、二级编辑弹窗与脏守卫 ==================== */

  // 打开二级编辑弹窗并立即登记表单基线。
  function openV2SubModal(title, bodyHtml, kind = '') {
    const sub = $('settingsV2SubModal');
    if (!sub) return;
    v2SubModalKind = kind || '';
    const titleEl = $('v2SubModalTitle');
    if (titleEl) titleEl.textContent = title || '编辑';
    const saveBtnReset = $('v2SubModalSaveBtn');
    if (saveBtnReset) saveBtnReset.textContent = '保存';
    const body = $('v2SubModalBody');
    if (body) body.innerHTML = bodyHtml || '';
    sub.hidden = false;
    sub.setAttribute('aria-hidden', 'false');
    const hasForm = Boolean(body?.querySelector('form'));
    if (hasForm && typeof captureSettingsBaselines === 'function') captureSettingsBaselines(sub, { force: true });
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
    window.TailMotion?.syncSliders?.(true);
    const first = body?.querySelector('input:not([type="hidden"]):not([readonly]),select,textarea');
    try { first?.focus?.({ preventScroll: true }); } catch (_) {}
  }

  // 关闭二级弹窗并清空内容；discard 用于区分保存后关闭与放弃关闭。
  function closeV2SubModal({ discard = true } = {}) {
    const sub = $('settingsV2SubModal');
    if (!sub) return;
    sub.hidden = true;
    sub.setAttribute('aria-hidden', 'true');
    const body = $('v2SubModalBody');
    if (body) body.innerHTML = '';
    const saveBtn = $('v2SubModalSaveBtn');
    if (saveBtn) saveBtn.textContent = '保存';
    if (discard && v2SubModalKind === 'provider' && typeof resetCustomDraft === 'function') {
      try { resetCustomDraft(); } catch (_) {}
    }
    v2SubModalKind = '';
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
  }

  // 对外暴露的放弃二级弹窗入口。
  function discardSettingsV2SubModal() {
    closeV2SubModal({ discard: true });
  }

  // 请求关闭二级弹窗：内部有脏表单时经 guardSettingsLeave 弹出未保存拦截层。
  function requestCloseV2SubModal() {
    const sub = $('settingsV2SubModal');
    if (!sub || sub.hidden) return;
    const dirty = Array.from(sub.querySelectorAll('form')).some(form => typeof isSettingsFormDirty === 'function' && isSettingsFormDirty(form));
    if (dirty && typeof guardSettingsLeave === 'function') {
      guardSettingsLeave('关闭编辑框', () => closeV2SubModal({ discard: true }));
    } else {
      closeV2SubModal({ discard: true });
    }
  }

  // 点击二级弹窗保存按钮：触发表单原生校验与提交。
  function submitV2SubModalForm() {
    const body = $('v2SubModalBody');
    const form = body?.querySelector('form');
    if (!form) {
      showToast('当前弹窗没有可保存的表单');
      return;
    }
    if (typeof form.requestSubmit === 'function') {
      form.requestSubmit();
    } else {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    }
  }

  /* ==================== 十二、二级弹窗各类实体表单提交 ==================== */

  // 保存角色表单：写入 /api/assistants 并同步本地模型绑定表。
  async function saveV2RoleForm(form, opts = {}) {
    const mode = form.dataset.v2RoleMode || 'new';
    const name = String(form.elements.name?.value || '').trim();
    const slug = String(form.elements.slug?.value || '').trim().toLowerCase();
    if (!name || !slug) { showToast('请填写角色名称与标识 Slug'); return false; }
    if (!/^[a-z0-9_-]{1,48}$/.test(slug)) { showToast('角色标识只能使用小写字母、数字、下划线和短横线'); return false; }
    const binding = {
      engine: String(form.elements.engine?.value || '').trim(),
      model: String(form.elements.model?.value || '').trim(),
      effort: String(form.elements.effort?.value || 'auto').trim() || 'auto',
      access_mode: String(form.elements.access_mode?.value || 'read_write') === 'read_only' ? 'read_only' : 'read_write'
    };
    const defaultSkills = String(form.elements.default_skills?.value || '')
      .split(/[,，\n]+/).map(item => item.trim()).filter(Boolean);
    const existing = currentV2RoleAssistants().find(item => String(item.id) === slug);
    const payload = {
      id: slug,
      name,
      description: String(form.elements.description?.value || '').trim(),
      default_skills: defaultSkills,
      system_prompt: String(form.elements.system_prompt?.value || ''),
      recommended_mode: existing?.recommended_mode || 'cowork'
    };
    await apiFetch('/api/assistants', { method: 'POST', body: JSON.stringify(payload) });
    const bindings = readV2RoleBindings();
    bindings[slug] = binding;
    writeV2RoleBindings(bindings);
    if (!opts.skipClose) closeV2SubModal({ discard: true });
    if (!opts.skipRefresh) await loadV2Roles(true);
    showToast(mode === 'edit' ? '角色配置已更新' : '角色已保存');
    return true;
  }

  // 保存内置模板的模型绑定：只写本地存储，不覆盖只读模板。
  function saveV2RoleModelForm(form, opts = {}) {
    const id = String(form.dataset.v2RoleId || '').trim();
    if (!id) { showToast('缺少角色标识'); return false; }
    const binding = {
      engine: String(form.elements.engine?.value || '').trim(),
      model: String(form.elements.model?.value || '').trim(),
      effort: String(form.elements.effort?.value || 'auto').trim() || 'auto',
      access_mode: String(form.elements.access_mode?.value || 'read_write') === 'read_only' ? 'read_only' : 'read_write'
    };
    const bindings = readV2RoleBindings();
    bindings[id] = binding;
    writeV2RoleBindings(bindings);
    if (!opts.skipClose) closeV2SubModal({ discard: true });
    if (!opts.skipRefresh) refreshV2TabContent('roles');
    showToast('角色模型绑定已保存');
    return true;
  }

  // 保存自定义技能：POST /api/skills/custom，并刷新扩展列表。
  async function saveV2SkillForm(form, opts = {}) {
    const mode = form.dataset.v2SkillMode || 'new';
    const name = String(form.elements.name?.value || '').trim();
    const slug = String(form.elements.slug?.value || '').trim().toLowerCase();
    if (!name || !slug) { showToast('请填写技能名称与标识 Slug'); return false; }
    const description = String(form.elements.description?.value || '').trim();
    const tags = String(form.elements.tags?.value || '').split(/[,，]/).map(item => item.trim()).filter(Boolean);
    const body = String(form.elements.body?.value || '');
    const existing = (v2ExtensionsState.skills || []).find(item => String(item.slug || item.id) === slug);
    const payload = {
      slug,
      name,
      description,
      body,
      content: body,
      tags,
      sync_cli_links: true,
      sync_targets: Array.isArray(existing?.synced_targets) ? existing.synced_targets : []
    };
    await apiFetch('/api/skills/custom', { method: 'POST', body: JSON.stringify(payload) });
    if (!opts.skipClose) closeV2SubModal({ discard: true });
    if (!opts.skipRefresh) await loadV2Extensions(true);
    showToast(mode === 'edit' ? '技能已更新' : '技能已创建');
    return true;
  }

  // 保存新建接力：POST /api/relays 并刷新规则列表。
  async function saveV2RelayForm(form, opts = {}) {
    const select = form.elements.watch_thread_ids;
    const watch = Array.from(select?.selectedOptions || []).map(option => option.value).filter(Boolean);
    const prompt = String(form.elements.prompt?.value || '').trim();
    if (!watch.length) { showToast('请选择至少一个上游会话'); return false; }
    if (!prompt) { showToast('请填写下游提示词'); return false; }
    const payload = {
      create_target: true,
      watch_thread_ids: watch,
      prompt,
      handoff_mode: String(form.elements.handoff_mode?.value || 'none'),
      trigger_on: String(form.elements.trigger_on?.value || 'done')
    };
    await apiFetch('/api/relays', { method: 'POST', body: JSON.stringify(payload) });
    if (!opts.skipClose) closeV2SubModal({ discard: true });
    if (!opts.skipRefresh) await loadV2Relays(true);
    showToast('接力规则已创建');
    return true;
  }

  // 生成 /cron 指令文本：同时兼容模板表单（expression/prompt）与自定义任务表单（schedule_expr/goal_prompt）。
  function buildV2CronCommand(form) {
    const expression = String(form.elements.expression?.value || form.elements.schedule_expr?.value || '').trim();
    const prompt = String(form.elements.prompt?.value || form.elements.goal_prompt?.value || '').trim();
    return `/cron ${expression} ${prompt}`.trim();
  }

  // 将试算/解析返回结果渲染进预览框并取消隐藏。
  function renderV2CronPreviewBox(form, res) {
    const box = form?.querySelector?.('[data-v2-cron-preview-box]');
    if (!box) return;
    const runs = Array.isArray(res?.next_runs) ? res.next_runs : [];
    const runsText = runs.slice(0, 3).map(run => run?.local_text || run?.iso || '').filter(Boolean).join(' · ');
    const desc = String(res?.human_desc || res?.schedule_expr || res?.expr || '');
    box.innerHTML = `<div>语义：${escapeHtml(desc)}</div>${runsText ? `<div>接下来触发：${escapeHtml(runsText)}</div>` : ''}`;
    box.hidden = false;
  }

  // 按后端 POST /api/cron/preview 真实契约组装参数并试算未来触发时间。
  async function runV2CronPreview(form) {
    if (!form) return;
    const kind = String(form.elements.schedule_kind?.value || 'cron').toLowerCase();
    const expr = String(form.elements.schedule_expr?.value || '').trim();
    const box = form.querySelector('[data-v2-cron-preview-box]');
    if (box) {
      box.hidden = false;
      box.textContent = '正在试算触发时间…';
    }
    let payload = { schedule_kind: kind };
    if (kind === 'cron') payload.cron_expr = expr;
    else if (kind === 'daily') payload.daily_time = expr;
    else if (kind === 'interval') payload.interval_minutes = parseInt(expr, 10) || expr;
    else if (kind === 'once') payload.run_at = expr;
    try {
      const res = await apiFetch('/api/cron/preview', { method: 'POST', body: JSON.stringify(payload) });
      if (res?.ok === false) throw new Error(res.error || '调度参数无效');
      renderV2CronPreviewBox(form, res);
    } catch (error) {
      if (box) {
        box.hidden = false;
        box.textContent = '试算失败：' + (error?.message || '调度参数无效');
      }
    }
  }

  // 自然语言一键解析：调用 POST /api/cron/parse-natural，回填调度字段并直接展示预览。
  async function runV2CronNaturalParse(form) {
    if (!form) return;
    const input = form.elements.natural_text;
    const text = String(input?.value || '').trim();
    if (!text) {
      showToast('请输入日常时间描述');
      return;
    }
    try {
      const res = await apiFetch('/api/cron/parse-natural', { method: 'POST', body: JSON.stringify({ text }) });
      const expr = res?.schedule_expr || res?.expr || '';
      if (res?.ok !== false && expr) {
        const kind = res?.schedule_kind || 'cron';
        if (form.elements.schedule_kind) {
          form.elements.schedule_kind.value = kind;
          form.elements.schedule_kind.dispatchEvent(new Event('change', { bubbles: true }));
        }
        if (form.elements.schedule_expr) {
          form.elements.schedule_expr.value = expr;
          form.elements.schedule_expr.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (res?.human_desc || Array.isArray(res?.next_runs)) {
          renderV2CronPreviewBox(form, { ...res, schedule_expr: expr });
        } else {
          await runV2CronPreview(form);
        }
        showToast('已解析：' + (res?.human_desc || expr));
      } else {
        showToast('解析失败：' + (res?.error || '未能识别时间描述'));
      }
    } catch (error) {
      showToast('解析失败：' + (error?.message || '未能识别时间描述'));
    }
  }

  // 保存自定义定时任务：新建走 POST /api/dots，编辑走 PATCH /api/dots/{id}。
  async function saveV2CronTaskForm(form, opts = {}) {
    const taskId = String(form.dataset.v2TaskId || '').trim();
    const title = String(form.elements.title?.value || '').trim().slice(0, 80);
    if (!title) { showToast('请填写任务名称'); return false; }
    const scheduleKind = String(form.elements.schedule_kind?.value || 'cron').trim() || 'cron';
    const scheduleExpr = String(form.elements.schedule_expr?.value || '').trim();
    if (!scheduleExpr) { showToast('请填写调度表达式或执行时间'); return false; }
    const goalPrompt = String(form.elements.goal_prompt?.value || '').trim();
    if (!goalPrompt) { showToast('请填写任务目标与检查指令'); return false; }
    const quotaRaw = String(form.elements.quota_guard_pct?.value ?? '').trim();
    let quotaGuardPct = null;
    if (quotaRaw !== '' && quotaRaw !== '0') {
      const parsed = Number(quotaRaw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        showToast('配额保护阈值需为 1~100 的整数，留空或填 0 可关闭');
        return false;
      }
      quotaGuardPct = parsed;
    }
    const defaultDraft = buildV2CronTaskDraft();
    const payload = {
      title,
      goal_prompt: goalPrompt,
      workspace_dir: String(form.elements.workspace_dir?.value || '').trim() || defaultDraft.workspace_dir,
      schedule_kind: scheduleKind,
      schedule_expr: scheduleExpr,
      engine: String(form.elements.engine?.value || 'agy').trim() || 'agy',
      account_id: String(form.elements.account_id?.value || 'default').trim() || 'default',
      permission_mode: String(form.elements.permission_mode?.value || 'delegate').trim() || 'delegate',
      default_subagent: '',
      notify_policy: String(form.elements.notify_policy?.value || 'important').trim() || 'important',
      thread_mode: String(form.elements.thread_mode?.value || 'reuse').trim() || 'reuse',
      quota_guard_pct: quotaGuardPct,
      enabled: taskId ? (form.dataset.v2TaskEnabled !== '0') : true
    };
    if (taskId) {
      await apiFetch('/api/dots/' + encodeURIComponent(taskId), { method: 'PATCH', body: JSON.stringify(payload) });
    } else {
      await apiFetch('/api/dots', { method: 'POST', body: JSON.stringify(payload) });
    }
    if (!opts.skipClose) closeV2SubModal({ discard: true });
    await loadV2Dots(true);
    if (typeof loadDotsTasks === 'function') {
      try { void loadDotsTasks(true); } catch (_) {}
    }
    showToast(taskId ? '定时任务已保存' : '定时任务已创建并启用');
    return true;
  }

  // 统一实体表单提交入口：供弹窗保存按钮、回车提交与外部钩子共用。
  async function submitSettingsV2EntityForm(form, opts = {}) {
    const type = form?.dataset?.v2EntityForm;
    if (!form || !type) return false;
    const button = form.querySelector('[type="submit"]');
    if (button?.disabled) return false;
    v2FeedbackBusy(button, '保存中…');
    let saved = false;
    try {
      if (type === 'role') saved = await saveV2RoleForm(form, opts);
      else if (type === 'role-model') saved = saveV2RoleModelForm(form, opts);
      else if (type === 'skill') saved = await saveV2SkillForm(form, opts);
      else if (type === 'relay') saved = await saveV2RelayForm(form, opts);
      else if (type === 'cron-task') saved = await saveV2CronTaskForm(form, opts);
      else if (type === 'cron') {
        const command = buildV2CronCommand(form);
        const copied = await copyV2Text(command);
        showToast(copied ? '已复制 /cron 指令' : '复制失败，请手动选择指令文本');
        if (!opts.skipClose) closeV2SubModal({ discard: true });
        saved = true;
      }
      if (saved) v2FeedbackDone(button, '已保存');
      else v2FeedbackError(button, '保存失败');
      return saved;
    } catch (error) {
      const message = error?.message || '保存失败，请稍后重试';
      v2FeedbackError(button, message);
      showToast(message);
      return false;
    } finally {
      if (button && button.isConnected && !v2IconFeedbackApi()) button.disabled = false;
    }
  }

  // 打开角色新建/编辑/复制/模型配置弹窗。
  function openV2RoleEditor(mode, roleId) {
    const roles = currentV2RoleAssistants();
    const role = roles.find(item => String(item.id) === String(roleId)) || null;
    const bindings = readV2RoleBindings();
    if (mode === 'new') {
      openV2SubModal('新建角色', renderV2RoleForm('new', { id: '', name: '', description: '', default_skills: [], system_prompt: '' }, {}), 'role');
      return;
    }
    if (!role) { showToast('未找到目标角色'); return; }
    const bind = bindings[role.id] && typeof bindings[role.id] === 'object' ? { ...bindings[role.id] } : {};
    if (mode === 'clone') {
      const baseId = String(role.id || 'role');
      const existingIds = new Set(roles.map(item => String(item.id)));
      let newId = (baseId + '-copy').slice(0, 48);
      let seq = 2;
      while (existingIds.has(newId)) {
        const suffix = '-' + seq++;
        newId = (baseId + '-copy').slice(0, 48 - suffix.length) + suffix;
      }
      openV2SubModal('复制为自定义角色', renderV2RoleForm('clone', { ...role, id: newId, name: (role.name || baseId) + ' 副本', builtin: false }, bind), 'role');
      return;
    }
    if (mode === 'model') {
      openV2SubModal('配置角色模型', renderV2RoleModelForm(role, bind), 'role-model');
      return;
    }
    openV2SubModal('编辑角色配置', renderV2RoleForm('edit', role, bind), 'role');
  }

  // 打开自定义技能新建/编辑/复制弹窗；编辑与复制会先拉取完整正文。
  async function openV2SkillEditor(mode, slug) {
    const baseSlug = String(slug || '');
    if (mode === 'new') {
      openV2SubModal('新建自定义技能', renderV2SkillForm('new', { slug: '', name: '', description: '', tags: [], body: '' }), 'skill');
      return;
    }
    const existing = (v2ExtensionsState.skills || []).find(item => String(item.slug || item.id) === baseSlug);
    let detail = existing || {};
    try {
      const wsDir = getV2WorkspaceDir();
      const fetched = await apiFetch('/api/skills/' + encodeURIComponent(baseSlug) + '?layer=' + encodeURIComponent(existing?.layer || 'custom') + '&workspace_dir=' + encodeURIComponent(wsDir));
      if (fetched && typeof fetched === 'object') detail = { ...detail, ...fetched };
    } catch (_) {
      if (!existing) { showToast('技能详情读取失败'); return; }
    }
    const current = {
      slug: detail.slug || detail.id || baseSlug,
      name: detail.name || baseSlug,
      description: detail.description || detail.summary || '',
      tags: Array.isArray(detail.tags) ? detail.tags : [],
      body: detail.body || detail.content || ''
    };
    if (mode === 'clone') {
      const ids = new Set((v2ExtensionsState.skills || []).map(item => String(item.slug || item.id)));
      let newSlug = (baseSlug + '-copy').slice(0, 48);
      let seq = 2;
      while (ids.has(newSlug)) {
        const suffix = '-' + seq++;
        newSlug = (baseSlug + '-copy').slice(0, 48 - suffix.length) + suffix;
      }
      openV2SubModal('复制为自定义技能', renderV2SkillForm('clone', { ...current, slug: newSlug, name: current.name + ' 副本' }), 'skill');
      return;
    }
    openV2SubModal('编辑自定义技能', renderV2SkillForm('edit', current), 'skill');
  }

  // 打开模型 API 渠道新建/编辑/复制弹窗，内部完整复用 #customProviderSlot 与既有渠道草稿。
  function openV2ProviderModal(mode, providerId) {
    const id = String(providerId || '');
    if (mode === 'new') {
      if (typeof resetCustomDraft === 'function') resetCustomDraft();
    } else {
      const source = (state.customProviders || []).find(item => String(item.id) === id);
      if (!source) { showToast('未找到目标渠道'); return; }
      if (mode === 'clone') {
        if (typeof resetCustomDraft === 'function') resetCustomDraft();
        state.customDraft = {
          ...state.customDraft,
          id: '',
          name: (source.name || source.id || '渠道') + ' 副本',
          protocol: source.protocol || 'openai',
          default_exit: source.default_exit || (typeof defaultDirectExitId === 'function' ? defaultDirectExitId() : ''),
          base_url: source.base_url || '',
          api_key: '',
          models: Array.isArray(source.models) ? [...source.models] : [],
          default_model: source.default_model || '',
          mount_pending: false,
          mount_status: ''
        };
      } else if (typeof loadCustomDraftFromId === 'function') {
        loadCustomDraftFromId(id);
      }
    }
    state.customFormOpen = true;
    const html = `<div id="customProviderSlot">${typeof renderCustomProviderForm === 'function' ? renderCustomProviderForm() : ''}</div>`;
    openV2SubModal(mode === 'new' ? '新增 API 渠道' : mode === 'clone' ? '复制 API 渠道' : '编辑 API 渠道', html, 'provider');
  }

  /* ==================== 十三、打开设置 V2 弹窗 ==================== */

  // 绑定 V2 外壳内的搜索输入与二级弹窗脏状态监听。
  function bindV2ShellEvents(root) {
    if (!root) return;
    const search = root.querySelector('[data-settings-search]');
    if (search) {
      search.addEventListener('input', () => applyV2Search(search.value));
      search.addEventListener('keydown', event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          moveV2SearchActive(event.key === 'ArrowDown' ? 1 : -1);
        } else if (event.key === 'Enter') {
          const cards = Array.from(root.querySelectorAll('.v2-search-hit-card'));
          if (!cards.length) return;
          event.preventDefault();
          (cards[v2SearchActiveIndex] || cards[0]).click();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          if (search.value) { search.value = ''; applyV2Search(''); }
          else search.blur();
        }
      });
    }
    const sub = root.querySelector('#settingsV2SubModal');
    if (sub) {
      const sync = () => { if (typeof isSettingsSheetOpen === 'function' && isSettingsSheetOpen()) syncSettingsSaveBar(); };
      sub.addEventListener('input', sync);
      sub.addEventListener('change', sync);
    }
  }

  // 子页打开后的异步数据加载与轮询生命周期。
  function afterV2TabOpen(tab) {
    if (tab === 'network_local') {
      if (state.runtimeProfile === 'local' && typeof loadLanPairingStatus === 'function') void loadLanPairingStatus();
    }
    if (tab === 'notify') {
      const run = async () => {
        try {
          if (typeof refreshPushSettingsBlock === 'function') await refreshPushSettingsBlock(false);
        } catch (_) {}
        await refreshV2NotifyPush(false);
      };
      void run();
    }
    if (tab === 'roles') void loadV2Roles(false);
    if (tab === 'model_api') {
      if (typeof showLocalGatewaysEnabled === 'function' && showLocalGatewaysEnabled() && typeof loadGatewayDiscover === 'function') {
        void loadGatewayDiscover();
      }
    }
    if (tab === 'extensions') void loadV2Extensions(false);
    if (tab === 'workflows') {
      void loadV2Relays(false);
      void loadV2Dots(false);
    }
    if (tab === 'bots') {
      if (typeof startImStatusPolling === 'function') startImStatusPolling();
      if (typeof loadImChannelsData === 'function') {
        void loadImChannelsData(false).then(() => refreshV2BotsOverview()).catch(() => {});
      }
    } else {
      if (typeof stopImStatusPolling === 'function') stopImStatusPolling();
      if (typeof stopImQrPolling === 'function') stopImQrPolling();
    }
    if (tab === 'security') {
      if (typeof refreshHubUpdateCard === 'function') refreshHubUpdateCard();
      if (typeof checkHubUpdate === 'function' && typeof getHubUpdateState === 'function') {
        const hubState = getHubUpdateState() || {};
        if (!hubState.data && !hubState.loading) void checkHubUpdate(false, { manual: false });
      }
      if (typeof loadClientAppsData === 'function') {
        void loadClientAppsData(false).then(() => ensureV2ExternalLinks($('clientAppsSection'))).catch(() => {});
      }
    }
    ensureV2ExternalLinks($('sheetPanel'));
  }

  // 打开设置 V2 弹窗：归一化页签、决定二级推进阶段、渲染双栏骨架并登记基线。
  function openSettingsV2Sheet(initialTab = 'general', opts = {}) {
    if (initialTab === 'usage') {
      if (typeof openUsageSheet === 'function') openUsageSheet(false, 'quotas');
      return;
    }
    const wasOpen = Boolean($('sheetOverlay') && !$('sheetOverlay').hidden);
    const rawInitial = String(initialTab || 'general');
    const normalized = normalizeV2Tab(rawInitial);
    const visibleTabs = getV2VisibleTabs();
    const tab = visibleTabs.includes(normalized) ? normalized : (visibleTabs[0] || 'general');
    if (isCompactV2Viewport()) {
      if (!wasOpen && !opts.pushDetail && rawInitial === 'general' && normalized === 'general') {
        v2Stage = 'nav';
      } else if (opts.pushDetail || rawInitial !== 'general' || normalized !== 'general') {
        v2Stage = 'detail';
      } else if (v2Stage !== 'nav' && v2Stage !== 'detail') {
        v2Stage = 'detail';
      }
    } else {
      v2Stage = 'detail';
    }
    const html = `<div class="settings-layout settings-layout-shell settings-v2-shell" data-v2-stage="${v2Stage}" data-v2-searching="false">${renderV2Rail(tab)}<section id="settingsPane" class="settings-main-col settings-v2-main" data-tab="${tab}">${renderV2Pane(tab)}</section>${renderV2SubModalShell()}</div>`;
    if (typeof openSheet === 'function') openSheet('设置', html, true);
    const panel = $('sheetPanel');
    if (panel?.classList) {
      panel.classList.add('is-settings');
      panel.classList.add('is-settings-v2');
    }
    const shell = document.querySelector('.settings-v2-shell');
    if (shell) shell.dataset.v2Stage = v2Stage;
    bindV2ShellEvents(panel);
    if (typeof captureSettingsBaselines === 'function') captureSettingsBaselines($('settingsPane'));
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
    afterV2TabOpen(tab);
    if (opts.highlightAnchor) applyV2AnchorHighlight(opts.highlightAnchor);
    window.TailMotion?.syncSliders?.(true);
  }

  /* ==================== 十四、全局事件委托（捕获阶段） ==================== */

  // 异步探测出口连通性并刷新网络与本机页。
  async function probeV2Exits(button) {
    if (button?.disabled) return;
    v2FeedbackBusy(button, '测速中…');
    try {
      const res = await apiFetch('/api/exits/probe', { method: 'POST' });
      state.exits = res.exits || state.exits;
      if (typeof syncControlsUI === 'function') syncControlsUI();
      v2FeedbackDone(button, '连通性检测完成');
      refreshV2TabContent('network_local');
      showToast('连通性检测完成');
    } catch (error) {
      const message = error?.message || '连通性检测失败';
      v2FeedbackError(button, message);
      showToast(message);
    }
  }

  // 删除类操作统一走 V2 局部刷新，避免旧处理器跳到旧页签。
  async function handleV2DeleteAction(button, attrName) {
    if (!button || button.disabled) return;
    const id = button.getAttribute(attrName) || '';
    if (!id) return;
    v2FeedbackBusy(button, '删除中…');
    try {
      if (attrName === 'data-del-custom') {
        const res = await apiFetch(`/api/custom-providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (state.customDraft?.id === id && typeof resetCustomDraft === 'function') resetCustomDraft();
        if (typeof applyGatewayResult === 'function') applyGatewayResult(res);
        refreshV2TabContent('model_api');
        showToast('渠道已删除');
      } else if (attrName === 'data-del-exit') {
        const res = await apiFetch(`/api/settings/exits/${encodeURIComponent(id)}`, { method: 'DELETE' });
        state.exits = res.exits || state.exits;
        state.customExits = res.custom_exits || {};
        if (state.selectedExit === id) state.selectedExit = 'auto';
        if (typeof syncControlsUI === 'function') syncControlsUI();
        refreshV2TabContent('network_local');
        showToast('出口已更新');
      } else if (attrName === 'data-del-model-meta') {
        const res = await apiFetch(`/api/settings/model-metadata/${encodeURIComponent(id)}`, { method: 'DELETE' });
        state.modelMetadataOverrides = res.overrides || {};
        if (res.context_windows) state.contextWindows = res.context_windows;
        if (res.model_pricing && typeof res.model_pricing === 'object') state.modelPricing = res.model_pricing;
        if (typeof invalidateStageCache === 'function') invalidateStageCache();
        if (typeof syncControlsUI === 'function') syncControlsUI();
        refreshV2TabContent('model_api');
        showToast('已删除模型覆盖');
      } else if (attrName === 'data-del-local-gw') {
        const nextList = (Array.isArray(state.localGateways) ? state.localGateways : []).filter(item => item && item.id !== id);
        const res = await apiFetch('/api/settings/local-gateways', { method: 'POST', body: JSON.stringify({ local_gateways: nextList }) });
        state.localGateways = res.local_gateways || [];
        state.gatewayPluginConfig = res.gateway_plugin_config || state.gatewayPluginConfig;
        state.gatewayDiscover = null;
        refreshV2TabContent('model_api');
        showToast('已删除本机网关');
      } else if (attrName === 'data-del-pty-login') {
        const nextList = (state.workbenchCustomization?.custom_pty_logins || []).filter(item => item && item.id !== id);
        const res = await apiFetch('/api/settings/workbench-customization', { method: 'POST', body: JSON.stringify({ custom_pty_logins: nextList }) });
        state.workbenchCustomization = res.workbench_customization || state.workbenchCustomization;
        if (typeof renderPtyLoginMenu === 'function') renderPtyLoginMenu();
        refreshV2TabContent('general');
        showToast('已移除快捷登录按钮');
      }
      v2FeedbackDone(button, '已删除');
    } catch (error) {
      const message = error?.message || '删除失败';
      v2FeedbackError(button, message);
      showToast(message);
    }
  }

  // 删除角色：调用 /api/assistants/{id} 并刷新角色页。
  async function deleteV2Role(button, roleId) {
    if (!button || button.disabled) return;
    const role = currentV2RoleAssistants().find(item => String(item.id) === String(roleId));
    if (!role) return;
    if (typeof window.confirm === 'function' && !window.confirm(`确认删除自定义角色「${role.name || role.id}」？`)) return;
    v2FeedbackBusy(button, '删除中…');
    try {
      await apiFetch('/api/assistants/' + encodeURIComponent(roleId), { method: 'DELETE' });
      const bindings = readV2RoleBindings();
      if (bindings[roleId]) { delete bindings[roleId]; writeV2RoleBindings(bindings); }
      await loadV2Roles(true);
      v2FeedbackDone(button, '角色已删除');
      showToast('角色已删除');
    } catch (error) {
      const message = error?.message || '删除角色失败';
      v2FeedbackError(button, message);
      showToast(message);
    }
  }

  // 删除自定义技能：调用 /api/skills/custom/{slug} 并刷新扩展页。
  async function deleteV2Skill(button, slug) {
    if (!button || button.disabled) return;
    if (typeof window.confirm === 'function' && !window.confirm('确认删除该自定义技能？')) return;
    v2FeedbackBusy(button, '删除中…');
    try {
      await apiFetch('/api/skills/custom/' + encodeURIComponent(slug), { method: 'DELETE' });
      await loadV2Extensions(true);
      v2FeedbackDone(button, '技能已删除');
      showToast('技能已删除');
    } catch (error) {
      const message = error?.message || '删除技能失败';
      v2FeedbackError(button, message);
      showToast(message);
    }
  }

  // 清除自定义定时任务删除二次确认的定时器。
  function clearV2CronConfirmTimer() {
    if (v2DotsState.confirmTimer) {
      clearTimeout(v2DotsState.confirmTimer);
      v2DotsState.confirmTimer = null;
    }
  }

  // 启停自定义定时任务：PATCH /api/dots/{id} 仅切换 enabled 并刷新列表。
  async function toggleV2CronTask(button, taskId) {
    const id = String(taskId || '');
    const task = (v2DotsState.tasks || []).find(item => String(item?.id || '') === id);
    if (!task) { showToast('未找到目标定时任务'); return; }
    const nextEnabled = !task.enabled;
    if (button) button.disabled = true;
    try {
      await apiFetch('/api/dots/' + encodeURIComponent(id), {
        method: 'PATCH',
        body: JSON.stringify({ enabled: nextEnabled })
      });
      task.enabled = nextEnabled;
      await loadV2Dots(true);
      showToast(nextEnabled ? '定时任务已启用' : '定时任务已暂停');
    } catch (error) {
      if (button) button.disabled = false;
      showToast(error?.message || '切换定时任务状态失败');
    }
  }

  // 立即运行自定义定时任务：防重入触发 run-now，并在按钮上展示运行中状态。
  async function runV2CronTaskNow(taskId) {
    const id = String(taskId || '');
    if (!id || v2DotsState.busyIds.has(id)) return;
    v2DotsState.busyIds.add(id);
    if ($('settingsPane')?.dataset.tab === 'workflows' && $('settingsV2SubModal')?.hidden !== false) {
      refreshV2TabContent('workflows');
    }
    try {
      await apiFetch('/api/dots/' + encodeURIComponent(id) + '/run-now', { method: 'POST', body: '{}' });
      showToast('已触发后台运行');
      await loadV2Dots(true);
    } catch (error) {
      showToast(error?.message || '触发后台运行失败');
    } finally {
      v2DotsState.busyIds.delete(id);
      if ($('settingsPane')?.dataset.tab === 'workflows' && $('settingsV2SubModal')?.hidden !== false) {
        refreshV2TabContent('workflows');
      }
    }
  }

  // 删除自定义定时任务：首次点击进入二次确认态，4 秒后自动取消，再次点击才真正 DELETE。
  async function handleV2CronTaskDelete(taskId) {
    const id = String(taskId || '');
    if (!id) return;
    if (v2DotsState.confirmDeleteId !== id) {
      v2DotsState.confirmDeleteId = id;
      clearV2CronConfirmTimer();
      v2DotsState.confirmTimer = setTimeout(() => {
        if (v2DotsState.confirmDeleteId === id) {
          v2DotsState.confirmDeleteId = '';
          if ($('settingsPane')?.dataset.tab === 'workflows' && $('settingsV2SubModal')?.hidden !== false) {
            refreshV2TabContent('workflows');
          }
        }
      }, 4000);
      if ($('settingsPane')?.dataset.tab === 'workflows' && $('settingsV2SubModal')?.hidden !== false) {
        refreshV2TabContent('workflows');
      }
      showToast('再次点击「确认删除」以移除该定时任务');
      return;
    }
    clearV2CronConfirmTimer();
    v2DotsState.confirmDeleteId = '';
    try {
      await apiFetch('/api/dots/' + encodeURIComponent(id), { method: 'DELETE' });
      await loadV2Dots(true);
      showToast('定时任务已删除');
    } catch (error) {
      showToast(error?.message || '删除定时任务失败');
    }
  }

  // 打开通知页外部渠道配置折叠区并滚动定位。
  function focusV2NotifyChannel(channel) {
    const block = $('pushSettingsBlock');
    if (!block) return;
    const external = block.querySelector('#pushExternalChannels');
    if (external) external.open = true;
    const fold = block.querySelector(channel === 'bark' ? '#pushBarkFold' : '#pushWebhookFold');
    if (fold) fold.open = true;
    const target = fold || block;
    if (typeof scrollChildIntoContainer === 'function') scrollChildIntoContainer(null, target, { block: 'center' });
    else target.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }

  // 文档级捕获点击委托：优先处理 V2 新交互，避免旧页签过滤逻辑干扰。
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('click', event => {
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;

      // 点击作用域头外部时收起浮层。
      const openPopover = document.querySelector('.settings-v2-scope-bar .v2-scope-popover:not([hidden])');
      if (openPopover && !target.closest('.settings-v2-scope-bar')) {
        openPopover.hidden = true;
        document.querySelector('[data-v2-scope-trigger]')?.setAttribute('aria-expanded', 'false');
      }

      // 双层 Lab 开关按钮：在经典与 V2 两种界面下都可响应。
      const labToggle = target.closest('[data-toggle-settings-v2]');
      if (labToggle) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const action = String(labToggle.dataset.toggleSettingsV2 || '');
        if (action === 'enable') setSettingsV2LabEnabled(true, { persistRemote: false, reopen: true });
        else if (action === 'disable') setSettingsV2LabEnabled(false, { persistRemote: false, reopen: true });
        else if (action === 'global-on') setSettingsV2LabEnabled(true, { persistRemote: true, reopen: true });
        else if (action === 'global-off') setSettingsV2LabEnabled(false, { persistRemote: true, reopen: true, clearLocal: true });
        return;
      }

      // Hub 服务端更新卡片：立即检查 / 恢复已忽略版本 / 保存设置 / 复制升级命令。
      const hubUpdateAction = target.closest('[data-hub-update-action]');
      if (hubUpdateAction) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const action = String(hubUpdateAction.dataset.hubUpdateAction || '');
        if (action === 'check') {
          if (hubUpdateAction.disabled) return;
          const label = hubUpdateAction.querySelector('[data-hub-update-check-label]');
          hubUpdateAction.disabled = true;
          hubUpdateAction.setAttribute('aria-busy', 'true');
          hubUpdateAction.classList.add('is-loading');
          if (label) label.textContent = '检查中…';
          void (async () => {
            try {
              if (typeof checkHubUpdate === 'function') await checkHubUpdate(true, { manual: true });
              else if (typeof showToast === 'function') showToast('当前环境暂不支持检查 Hub 更新');
            } finally {
              if (hubUpdateAction.isConnected !== false) {
                hubUpdateAction.disabled = false;
                hubUpdateAction.removeAttribute('aria-busy');
                hubUpdateAction.classList.remove('is-loading');
                if (label) label.textContent = '立即检查';
              }
            }
          })();
        } else if (action === 'restore-ignored') {
          if (typeof clearIgnoredHubVersion === 'function') clearIgnoredHubVersion();
          if (typeof showToast === 'function') showToast('已恢复该版本提醒');
        } else if (action === 'save') {
          void hubUpdateSubmitForm(hubUpdateAction.closest('form'));
        }
        return;
      }
      const hubUpdateCopy = target.closest('[data-hub-update-copy]');
      if (hubUpdateCopy) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const item = hubUpdateCopy.closest('[data-hub-update-item]');
        const code = item ? item.querySelector('code') : null;
        const text = code ? String(code.textContent || '') : '';
        if (!text) return;
        const original = hubUpdateCopy.dataset.hubUpdateCopyLabel || hubUpdateCopy.textContent;
        hubUpdateCopy.dataset.hubUpdateCopyLabel = original;
        const copiedTask = typeof copyV2Text === 'function' ? copyV2Text(text) : Promise.resolve(false);
        void Promise.resolve(copiedTask).then(copied => {
          hubUpdateCopy.textContent = copied ? '已复制 ✓' : '复制失败';
          hubUpdateCopy.classList.toggle('is-copied', Boolean(copied));
          if (typeof showToast === 'function') showToast(copied ? '已复制升级命令' : '复制失败，请手动选择命令文本');
          if (typeof setTimeout === 'function') {
            setTimeout(() => {
              if (hubUpdateCopy.isConnected === false) return;
              hubUpdateCopy.textContent = original;
              hubUpdateCopy.classList.remove('is-copied');
            }, 1800);
          }
        }).catch(() => {});
        return;
      }

      const v2Active = isSettingsV2Enabled() && typeof isSettingsSheetOpen === 'function' && isSettingsSheetOpen();
      const panel = $('sheetPanel');
      if (!v2Active || !panel || !panel.contains(target)) return;

      // 单账号并发保底分段按钮：V2 页内即时高亮并保存，复用统一偏好应用逻辑。
      const accountFloorBtn = target.closest('[data-account-concurrency-floor]');
      if (accountFloorBtn) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        applyAccountConcurrencyFloor(accountFloorBtn.dataset.accountConcurrencyFloor);
        return;
      }

      // 自动压缩阈值分段胶囊与内联编辑条：V2 页内即时高亮并保存，复用统一交互处理。
      const autoCompactBtn = target.closest('[data-auto-compact-scope] button');
      if (autoCompactBtn) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        if (typeof handleAutoCompactButtonClick === 'function') handleAutoCompactButtonClick(autoCompactBtn);
        return;
      }

      // 左轨子页导航：捕获阶段截断旧委托，避免旧 settingsVisibleTabs 过滤新 key。
      const navItem = target.closest('.v2-nav-item[data-v2-tab]');
      if (navItem) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const targetTab = navItem.dataset.v2Tab || navItem.dataset.settingsTab || 'general';
        if (typeof guardSettingsLeave === 'function') {
          guardSettingsLeave('切换', () => openSettingsV2Sheet(targetTab, { discardDirty: true, pushDetail: true }));
        } else {
          openSettingsV2Sheet(targetTab, { discardDirty: true, pushDetail: true });
        }
        return;
      }

      // 旧子视图内的页签返回按钮（如账号管理头部）：统一映射回 V2 子页，避免落回经典页签。
      const legacyTabBtn = target.closest('[data-settings-tab]');
      if (legacyTabBtn) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const rawTab = legacyTabBtn.dataset.settingsTab || 'general';
        const mappedTab = normalizeV2Tab(V2_LEGACY_TAB_MAP[rawTab] || rawTab);
        const proceed = () => openSettingsV2Sheet(mappedTab, { discardDirty: true, pushDetail: true });
        if (typeof guardSettingsLeave === 'function') guardSettingsLeave('切换', proceed);
        else proceed();
        return;
      }

      // 子页顶栏返回按钮：窄屏退回第一屏菜单。
      if (target.closest('[data-v2-back-nav]')) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const proceed = () => { v2Stage = 'nav'; syncV2StageDom(); };
        if (typeof guardSettingsLeave === 'function') guardSettingsLeave('返回设置菜单', proceed);
        else proceed();
        return;
      }

      // 作用域头下拉开关。
      if (target.closest('[data-v2-scope-trigger]')) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const popover = document.querySelector('.settings-v2-scope-bar .v2-scope-popover');
        if (popover) {
          const nextHidden = !popover.hidden;
          popover.hidden = nextHidden;
          target.closest('[data-v2-scope-trigger]')?.setAttribute('aria-expanded', String(!nextHidden));
        }
        return;
      }
      if (target.closest('.v2-scope-popover')) {
        event.stopPropagation();
        return;
      }

      // 搜索清空与跨页结果跳转。
      if (target.closest('[data-v2-search-clear]')) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const input = document.querySelector('.settings-v2-shell [data-settings-search]');
        if (input) { input.value = ''; input.focus(); applyV2Search(''); }
        return;
      }
      const hitCard = target.closest('.v2-search-hit-card[data-v2-search-jump]');
      if (hitCard) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const jumpTab = hitCard.dataset.v2SearchJump || 'general';
        const anchor = hitCard.dataset.v2SearchAnchor || '';
        const jump = () => openSettingsV2Sheet(jumpTab, { discardDirty: true, pushDetail: true, highlightAnchor: anchor });
        if (typeof guardSettingsLeave === 'function') guardSettingsLeave('跳转', jump);
        else jump();
        return;
      }

      // 二级弹窗关闭与保存。
      if (target.closest('[data-v2-submodal-close]')) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        requestCloseV2SubModal();
        return;
      }
      if (target.closest('#v2SubModalSaveBtn')) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        submitV2SubModalForm();
        return;
      }
      if (target.closest('[data-v2-cron-copy-command]')) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const form = target.closest('form');
        if (form) {
          void copyV2Text(buildV2CronCommand(form)).then(copied => {
            showToast(copied ? '已复制 /cron 指令' : '复制失败，请手动选择指令文本');
          });
        }
        return;
      }

      // 顶部「推荐设置向导」卡片内按钮代理。
      if (target.closest('[data-v2-onboarding-entry-btn]')) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const open = () => { if (typeof openOnboardingGuide === 'function') openOnboardingGuide(); };
        if (typeof guardSettingsLeave === 'function') guardSettingsLeave('打开向导', open);
        else open();
        return;
      }

      // 推荐设置卡片「还原上次」按钮代理：打开向导弹窗并直接展开还原确认栏。
      if (target.closest('[data-onboarding-restore]')) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const restore = () => {
          if (typeof openOnboardingGuide === 'function') openOnboardingGuide();
          const confirmBox = document.querySelector('#onboardingOverlay [data-rec-restore-confirm]');
          if (confirmBox) confirmBox.hidden = false;
        };
        if (typeof guardSettingsLeave === 'function') guardSettingsLeave('还原推荐设置', restore);
        else restore();
        return;
      }

      // 通用工具入口：查看目录类链接放行原生新标签页；其它统一拦截。
      const openSub = target.closest('[data-v2-open-sub]');
      if (openSub) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const kind = String(openSub.dataset.v2OpenSub || '');
        if (kind === 'workbench-custom') openV2SubModal('外链、技能目录与子代理别名', renderV2WbCustomForm(), 'wb-custom');
        else if (kind === 'model-meta') openV2SubModal('模型能力与单价覆盖', renderV2ModelMetaForm(null), 'model-meta');
        else if (kind === 'local-gw') openV2SubModal('通用本机网关', renderV2LocalGwForm(), 'local-gw');
        else if (kind === 'gw-plugin') openV2SubModal('网关插件配置', renderV2GwPluginForm(), 'gw-plugin');
        return;
      }

      // 通用与终端快捷登录弹窗入口。
      if (target.closest('[data-v2-pty-new]')) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        openV2SubModal('新增终端快捷登录', renderV2PtyLoginForm(null), 'pty-login');
        return;
      }
      const ptyEdit = target.closest('[data-v2-pty-edit]');
      if (ptyEdit) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        const id = ptyEdit.dataset.v2PtyEdit || '';
        const logins = Array.isArray(state.workbenchCustomization?.custom_pty_logins) ? state.workbenchCustomization.custom_pty_logins : [];
        const item = logins.find(row => String(row.id) === String(id)) || { id };
        openV2SubModal('编辑终端快捷登录', renderV2PtyLoginForm(item), 'pty-login');
        return;
      }

      // 模型覆盖与本机网关编辑弹窗入口。
      const metaEdit = target.closest('[data-v2-model-meta-edit]');
      if (metaEdit) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        const modelId = metaEdit.dataset.v2ModelMetaEdit || '';
        const meta = state.modelMetadataOverrides?.[modelId] || {};
        openV2SubModal('编辑模型能力与单价覆盖', renderV2ModelMetaForm({ modelId, meta }), 'model-meta');
        return;
      }
      const gwEdit = target.closest('[data-v2-local-gw-edit]');
      if (gwEdit) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        const id = gwEdit.dataset.v2LocalGwEdit || '';
        const gw = (state.localGateways || []).find(item => String(item.id) === String(id));
        if (!gw) { showToast('未找到目标本机网关'); return; }
        openV2SubModal('编辑本机网关', renderV2LocalGwForm(), 'local-gw');
        // 回填当前值，便于在既有表单上直接覆盖同名 ID。
        const form = $('v2SubModalBody')?.querySelector('form[data-local-gw-form]');
        if (form) {
          if (form.elements.name) form.elements.name.value = gw.name || '';
          if (form.elements.url) form.elements.url.value = gw.url || '';
          if (form.elements.protocol) form.elements.protocol.value = gw.protocol || 'openai';
          if (typeof captureSettingsBaselines === 'function') captureSettingsBaselines($('settingsV2SubModal'), { force: true });
          syncSettingsSaveBar();
        }
        return;
      }

      // 通知渠道概览定位。
      const notifyFocus = target.closest('[data-v2-notify-focus]');
      if (notifyFocus) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        focusV2NotifyChannel(notifyFocus.dataset.v2NotifyFocus === 'bark' ? 'bark' : 'webhook');
        return;
      }

      // 角色相关操作。
      const roleNew = target.closest('[data-v2-role-new]');
      if (roleNew) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        openV2RoleEditor('new');
        return;
      }
      const roleEdit = target.closest('[data-v2-role-edit]');
      if (roleEdit) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        openV2RoleEditor('edit', roleEdit.dataset.v2RoleEdit || '');
        return;
      }
      const roleClone = target.closest('[data-v2-role-clone]');
      if (roleClone) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        openV2RoleEditor('clone', roleClone.dataset.v2RoleClone || '');
        return;
      }
      const roleModel = target.closest('[data-v2-role-model]');
      if (roleModel) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        openV2RoleEditor('model', roleModel.dataset.v2RoleModel || '');
        return;
      }
      const roleDel = target.closest('[data-v2-role-del]');
      if (roleDel) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        void deleteV2Role(roleDel, roleDel.dataset.v2RoleDel || '');
        return;
      }

      // 模型 API 渠道操作。
      if (target.closest('[data-v2-provider-new]')) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        openV2ProviderModal('new');
        return;
      }
      const providerEdit = target.closest('[data-v2-provider-edit]');
      if (providerEdit) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        openV2ProviderModal('edit', providerEdit.dataset.v2ProviderEdit || '');
        return;
      }
      const providerClone = target.closest('[data-v2-provider-clone]');
      if (providerClone) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        openV2ProviderModal('clone', providerClone.dataset.v2ProviderClone || '');
        return;
      }

      // 外部发现 CLI 开关：V2 下刷新卡片列表，避免旧处理器把 #authServices 重绘成经典列表。
      const discoveredToggle = target.closest('[data-discovered-cli-toggle]');
      if (discoveredToggle) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        if (discoveredToggle.disabled) return;
        const cliId = discoveredToggle.dataset.discoveredCliToggle || '';
        const enabled = discoveredToggle.dataset.value === 'true';
        discoveredToggle.disabled = true;
        discoveredToggle.setAttribute('aria-checked', String(enabled));
        void (async () => {
          try {
            await apiFetch('/api/cli-discovery/toggle', { method: 'POST', body: JSON.stringify({ cli_id: cliId, enabled }) });
            if (typeof loadBootstrap === 'function') await loadBootstrap();
            if (typeof refreshAuthAccounts === 'function') refreshAuthAccounts('ext:' + cliId);
            if (typeof syncControlsUI === 'function') syncControlsUI();
            if ($('settingsPane')?.dataset.tab === 'agents') refreshV2TabContent('agents');
            showToast(enabled ? '已启用外部 CLI' : '已停用外部 CLI');
          } catch (err) {
            discoveredToggle.setAttribute('aria-checked', String(!enabled));
            discoveredToggle.disabled = false;
            showToast('切换失败：' + (err?.message || '未知错误'));
          }
        })();
        return;
      }

      // 扩展页技能操作。
      if (target.closest('[data-v2-skill-new]')) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        void openV2SkillEditor('new');
        return;
      }
      const skillEdit = target.closest('[data-v2-skill-edit]');
      if (skillEdit) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        void openV2SkillEditor('edit', skillEdit.dataset.v2SkillEdit || '');
        return;
      }
      const skillClone = target.closest('[data-v2-skill-clone]');
      if (skillClone) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        void openV2SkillEditor('clone', skillClone.dataset.v2SkillClone || '');
        return;
      }
      const skillDel = target.closest('[data-v2-skill-del]');
      if (skillDel) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        void deleteV2Skill(skillDel, skillDel.dataset.v2SkillDel || '');
        return;
      }

      // 工作流：默认交接模式、新建接力、Cron 模板复制。
      const handoffBtn = target.closest('[data-v2-handoff-mode]');
      if (handoffBtn) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        const value = handoffBtn.dataset.v2HandoffMode || 'none';
        if (typeof saveUiPrefs === 'function') saveUiPrefs({ default_relay_handoff_mode: ['none', 'links', 'summary'].includes(value) ? value : 'none' });
        refreshV2TabContent('workflows');
        if (typeof markSettingsSavedFlash === 'function') markSettingsSavedFlash('已即时保存');
        return;
      }
      if (target.closest('[data-v2-relay-new]')) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        openV2SubModal('新建跨会话接力', renderV2RelayForm(), 'relay');
        return;
      }
      const cronClone = target.closest('[data-v2-cron-clone]');
      if (cronClone) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        const index = Number(cronClone.dataset.v2CronClone);
        const template = V2_CRON_TEMPLATES[Number.isInteger(index) ? index : 0] || V2_CRON_TEMPLATES[0];
        openV2CronTaskModal('clone', {
          title: template.name,
          schedule_kind: 'cron',
          schedule_expr: template.expression,
          goal_prompt: template.prompt
        });
        return;
      }
      if (target.closest('[data-v2-cron-task-new]')) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        openV2CronTaskModal('new');
        return;
      }
      const cronTaskEdit = target.closest('[data-v2-cron-task-edit]');
      if (cronTaskEdit) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        const id = cronTaskEdit.dataset.v2CronTaskEdit || '';
        const task = (v2DotsState.tasks || []).find(item => String(item?.id || '') === String(id));
        if (!task) { showToast('未找到目标定时任务'); return; }
        openV2CronTaskModal('edit', { ...task });
        return;
      }
      const cronTaskToggle = target.closest('[data-v2-cron-task-toggle]');
      if (cronTaskToggle) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        void toggleV2CronTask(cronTaskToggle, cronTaskToggle.dataset.v2CronTaskToggle || '');
        return;
      }
      const cronTaskRun = target.closest('[data-v2-cron-task-run]');
      if (cronTaskRun) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        void runV2CronTaskNow(cronTaskRun.dataset.v2CronTaskRun || '');
        return;
      }
      const cronTaskDelete = target.closest('[data-v2-cron-task-delete]');
      if (cronTaskDelete) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        void handleV2CronTaskDelete(cronTaskDelete.dataset.v2CronTaskDelete || '');
        return;
      }
      if (target.closest('[data-v2-cron-preview]')) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        const form = target.closest('form[data-v2-entity-form="cron-task"]') || target.closest('form');
        if (form) void runV2CronPreview(form);
        return;
      }
      if (target.closest('[data-v2-cron-nl-parse]')) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        const form = target.closest('form[data-v2-entity-form="cron-task"]') || target.closest('form');
        if (form) void runV2CronNaturalParse(form);
        return;
      }
      const cronQuick = target.closest('[data-v2-cron-quick-kind]');
      if (cronQuick) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        const form = cronQuick.closest('form[data-v2-entity-form="cron-task"]') || cronQuick.closest('form');
        if (form) {
          if (form.elements.schedule_kind) {
            form.elements.schedule_kind.value = cronQuick.dataset.v2CronQuickKind || 'cron';
            form.elements.schedule_kind.dispatchEvent(new Event('change', { bubbles: true }));
          }
          if (form.elements.schedule_expr) {
            form.elements.schedule_expr.value = cronQuick.dataset.v2CronQuickExpr || '';
            form.elements.schedule_expr.dispatchEvent(new Event('input', { bubbles: true }));
          }
          void runV2CronPreview(form);
        }
        return;
      }

      // Bots 顶栏动作转发到 #imChannelsBlock 内对应按钮。
      const botsAction = target.closest('[data-v2-bots-action]');
      if (botsAction) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        const action = botsAction.dataset.v2BotsAction;
        const block = $('imChannelsBlock');
        const selector = action === 'test-all'
          ? '[data-im-action="test"][data-im-channel="all"]'
          : '[data-im-action="refresh"]';
        const realBtn = block?.querySelector(selector);
        if (realBtn) realBtn.click();
        else showToast('IM 通道区块尚未就绪');
        return;
      }
      const imFocus = target.closest('[data-v2-im-focus]');
      if (imFocus) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        const id = imFocus.dataset.v2ImFocus || '';
        const block = $('imChannelsBlock');
        if (block) {
          if (typeof scrollChildIntoContainer === 'function') scrollChildIntoContainer(null, block, { block: 'start' });
          else block.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
          const tabBtn = Array.from(block.querySelectorAll('[data-im-tab]')).find(btn => btn.dataset.imTab === id);
          if (tabBtn) tabBtn.click();
        }
        return;
      }

      // 网络与本机：连通性检测与出口弹窗。
      if (target.id === 'reprobeBtn' || target.closest('[data-v2-exit-reprobe-inline]')) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        const btn = target.id === 'reprobeBtn' ? target : target.closest('#reprobeBtn, [data-v2-exit-reprobe-inline]');
        void probeV2Exits(btn);
        return;
      }
      if (target.closest('[data-v2-exit-new]')) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        openV2SubModal('新增自定义出口', renderV2CustomExitForm(null, 'new'), 'exit');
        return;
      }
      const exitEdit = target.closest('[data-v2-exit-edit]');
      if (exitEdit) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        const id = exitEdit.dataset.v2ExitEdit || '';
        const row = (state.exits || []).find(item => item && String(item.id) === String(id));
        if (!row) { showToast('未找到目标出口'); return; }
        openV2SubModal('编辑自定义出口', renderV2CustomExitForm(row, 'edit'), 'exit');
        return;
      }
      const exitClone = target.closest('[data-v2-exit-clone]');
      if (exitClone) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        const id = exitClone.dataset.v2ExitClone || '';
        const row = (state.exits || []).find(item => item && String(item.id) === String(id));
        if (!row) { showToast('未找到目标出口'); return; }
        const base = String(row.id || 'exit');
        const cloneId = (base + '_copy').slice(0, 32);
        openV2SubModal('复制自定义出口', renderV2CustomExitForm({ ...row, id: cloneId, name: (row.name || base) + ' 副本' }, 'clone'), 'exit');
        return;
      }

      // 删除类按钮：按属性分发到 V2 局部刷新处理器。
      for (const attrName of ['data-del-custom', 'data-del-exit', 'data-del-model-meta', 'data-del-local-gw', 'data-del-pty-login']) {
        const delBtn = target.closest(`[${attrName}]`);
        if (delBtn) {
          event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
          void handleV2DeleteAction(delBtn, attrName);
          return;
        }
      }

      // 通知页桌面通知开关：V2 下需主动刷新当前子页状态。
      const browserNotifyBtn = target.closest('[data-setting="browser_notify"]');
      if (browserNotifyBtn) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        const next = browserNotifyBtn.dataset.value === 'true';
        void (async () => {
          if (state.uiPrefs.browser_notify !== next && typeof toggleInboxNotify === 'function') {
            await toggleInboxNotify();
            if ($('settingsPane')?.dataset.tab === 'notify') refreshV2TabContent('notify');
            if (typeof markSettingsSavedFlash === 'function') markSettingsSavedFlash('已即时保存');
          }
        })();
        return;
      }
    }, true);

    // 文档级捕获提交委托：统一处理 V2 二级弹窗与页内已知表单，避免旧处理器跳错页签。
    document.addEventListener('submit', event => {
      const form = event.target;
      if (!form || form.tagName !== 'FORM') return;
      if (form.matches('[data-hub-update-form]')) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        void hubUpdateSubmitForm(form);
        return;
      }
      if (!isSettingsV2Enabled() || typeof isSettingsSheetOpen !== 'function' || !isSettingsSheetOpen()) return;
      if (form.dataset.v2EntityForm) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        void submitSettingsV2EntityForm(form);
        return;
      }
      if (form.id === 'customProviderForm') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        void (async () => {
          const ok = await saveProviderWithMount(form, { skipRefresh: true });
          if (ok) {
            closeV2SubModal({ discard: true });
            refreshV2TabContent('model_api');
          }
        })();
        return;
      }
      const keepOnV2Page = form.matches('[data-wb-translate-form],[data-custom-exit-form],[data-model-meta-form],[data-local-gw-form],[data-gw-plugin-form],[data-wb-custom-form],[data-pty-login-form],[data-push-form]');
      if (keepOnV2Page) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        void (async () => {
          let ok = false;
          if (form.matches('[data-push-form]') && typeof handlePushSettingsForm === 'function') {
            ok = await handlePushSettingsForm(form, { skipRefresh: true });
            if (ok) await refreshV2NotifyPush(true);
          } else if (typeof submitSettingsKnownForm === 'function') {
            ok = await submitSettingsKnownForm(form, { skipRefresh: true });
          }
          if (ok) {
            const inModal = Boolean(form.closest('#settingsV2SubModal'));
            const currentTab = $('settingsPane')?.dataset.tab || 'general';
            if (inModal) closeV2SubModal({ discard: true });
            refreshV2TabContent(currentTab);
          }
        })();
      }
    }, true);

    // 文档级捕获键盘委托：Ctrl+F 聚焦搜索、二级弹窗 Escape 拦截与搜索清空。
    document.addEventListener('keydown', event => {
      if (typeof isSettingsSheetOpen !== 'function' || !isSettingsSheetOpen() || !isSettingsV2Enabled()) return;
      const key = String(event.key || '');
      const searchInput = document.querySelector('.settings-v2-shell [data-settings-search]');

      // 搜索框内 Escape：清空关键词并阻止关闭整个设置弹窗。
      if (key === 'Escape' && event.target && searchInput && event.target === searchInput) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        if (searchInput.value) { searchInput.value = ''; applyV2Search(''); }
        else searchInput.blur();
        return;
      }

      // 二级弹窗打开时 Escape 只关闭编辑框，不误关整个设置弹窗。
      const sub = $('settingsV2SubModal');
      if (key === 'Escape' && sub && !sub.hidden) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        requestCloseV2SubModal();
        return;
      }

      // 分渠道最低可用积分水线输入：捕获阶段优先处理 Enter 提交，避免误触发其他快捷键。
      if (event.target?.closest?.('[data-min-usable-credits-channel], [data-min-usable-credits-input]')
        && typeof handleMinUsableCreditsKeydown === 'function' && handleMinUsableCreditsKeydown(event)) return;

      // 自动压缩阈值内联输入：捕获阶段优先处理 Enter 提交与 Escape 取消，避免误关设置弹窗。
      if (event.target?.closest?.('[data-auto-compact-input]') && typeof handleAutoCompactKeydown === 'function' && handleAutoCompactKeydown(event)) return;

      // 定时任务自然语言输入框：Enter 仅触发智能解析，避免误提交整个表单。
      const cronNaturalInput = event.target?.closest?.('form[data-v2-entity-form="cron-task"] input[name="natural_text"]');
      if (cronNaturalInput && key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        void runV2CronNaturalParse(cronNaturalInput.closest('form'));
        return;
      }

      // Ctrl/Cmd+F 零延迟聚焦并全选设置搜索框。
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && key.toLowerCase() === 'f') {
        event.preventDefault();
        event.stopPropagation();
        if (searchInput) {
          searchInput.focus();
          searchInput.select?.();
        }
      }
    }, true);

    // 定时任务表单：切换运行引擎时动态刷新运行账号下拉选项。
    document.addEventListener('change', event => {
      // 分渠道最低可用积分水线输入：捕获阶段拦截，经典页与 V2 页共用同一提交处理并避免重复触发。
      const minCreditsInput = event.target?.closest?.('[data-min-usable-credits-channel], [data-min-usable-credits-input]');
      if (minCreditsInput) {
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        if (typeof handleMinUsableCreditsChange === 'function') handleMinUsableCreditsChange(minCreditsInput);
        return;
      }
      const select = event.target?.closest?.('form[data-v2-entity-form="cron-task"] select[name="engine"]');
      if (!select) return;
      const form = select.closest('form');
      const accountSelect = form?.querySelector('select[name="account_id"]');
      if (accountSelect) accountSelect.innerHTML = v2CronAccountOptionsHtml(select.value, '');
    }, true);

    // 窗口尺寸变化：桌面端始终详情态，窄屏保留合法阶段，避免横竖屏卡死。
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', () => {
        const shell = document.querySelector('.settings-v2-shell');
        if (!shell) return;
        if (!isCompactV2Viewport()) v2Stage = 'detail';
        if (v2Stage !== 'nav' && v2Stage !== 'detail') v2Stage = 'detail';
        shell.dataset.v2Stage = v2Stage;
      });
    }
  }

  /* ==================== 十五、兼容旧处理器的运行时适配层 ==================== */

  // 推送区块刷新适配：旧实现按 channels 页签判定，V2 下需补刷 notify 页。
  const v2LegacyRefreshPushSettingsBlock = typeof refreshPushSettingsBlock === 'function' ? refreshPushSettingsBlock : null;
  if (v2LegacyRefreshPushSettingsBlock) {
    refreshPushSettingsBlock = async function (force = false) {
      const block = $('pushSettingsBlock');
      const beforeHtml = block ? block.innerHTML : '';
      const result = await v2LegacyRefreshPushSettingsBlock(force);
      if (isSettingsV2Enabled() && $('settingsPane')?.dataset.tab === 'notify') {
        const currentBlock = $('pushSettingsBlock');
        if (currentBlock && currentBlock.innerHTML === beforeHtml) await refreshV2NotifyPush(force);
      }
      return result;
    };
  }

  // 自定义渠道面板刷新适配：V2 下局部重绘二级弹窗中的 #customProviderSlot。
  const v2LegacyRefreshCustomPane = typeof refreshCustomPane === 'function' ? refreshCustomPane : null;
  if (v2LegacyRefreshCustomPane) {
    refreshCustomPane = function () {
      const pane = $('settingsPane');
      const slot = $('customProviderSlot');
      if (isSettingsV2Enabled() && $('sheetOverlay') && !$('sheetOverlay').hidden && pane?.dataset.tab === 'model_api' && slot) {
        const detailsOpen = new Map();
        Array.from(slot.querySelectorAll('details')).forEach((el, index) => detailsOpen.set(el.id || `details:${index}`, el.open));
        slot.innerHTML = typeof renderCustomProviderSlot === 'function' ? renderCustomProviderSlot() : renderCustomProviderForm();
        Array.from(slot.querySelectorAll('details')).forEach((el, index) => {
          const key = el.id || `details:${index}`;
          if (detailsOpen.has(key)) el.open = detailsOpen.get(key);
        });
        if (typeof enhanceSettingsPrimaryActions === 'function') enhanceSettingsPrimaryActions($('settingsPane'));
        if (typeof captureSettingsBaselines === 'function') captureSettingsBaselines($('settingsV2SubModal') || $('settingsPane'));
        if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
        return;
      }
      return v2LegacyRefreshCustomPane();
    };
  }

  // 账号列表刷新适配：V2 下 agents 页签同样需要刷新账号面板或引擎卡片。
  const v2LegacyRefreshAuthAccounts = typeof refreshAuthAccounts === 'function' ? refreshAuthAccounts : null;
  if (v2LegacyRefreshAuthAccounts) {
    refreshAuthAccounts = function (engine) {
      const pane = $('settingsPane');
      if (isSettingsV2Enabled() && $('sheetOverlay') && !$('sheetOverlay').hidden && pane?.dataset.tab === 'agents') {
        const panel = $('accountPanel');
        if (panel && panel.dataset.engine === engine) {
          refreshAccountRows(panel, engineGroup(engine));
        } else if (!panel && $('settingsV2SubModal')?.hidden !== false) {
          refreshV2TabContent('agents');
        }
        return;
      }
      return v2LegacyRefreshAuthAccounts(engine);
    };
  }

  // 脏项收集适配：V2 二级弹窗表单与 notify 页 IM 草稿一并纳入底栏与离开守卫。
  const v2LegacyCollectSettingsDirtyItems = typeof collectSettingsDirtyItems === 'function' ? collectSettingsDirtyItems : null;
  if (v2LegacyCollectSettingsDirtyItems) {
    collectSettingsDirtyItems = function () {
      const items = v2LegacyCollectSettingsDirtyItems();
      const pane = $('settingsPane');
      if (!isSettingsV2Enabled() || !pane) return items;
      const seen = new Set(items.map(item => item && item.form).filter(Boolean));
      const sub = $('settingsV2SubModal');
      if (sub && !sub.hidden) {
        sub.querySelectorAll('form').forEach(form => {
          if (seen.has(form)) return;
          if (typeof isSettingsFormDirty === 'function' && isSettingsFormDirty(form)) {
            items.push({ form, label: form.dataset.v2FormLabel || (typeof describeSettingsForm === 'function' ? describeSettingsForm(form) : '编辑表单') });
          }
        });
      }
      if (pane.dataset.tab === 'notify' && typeof getImDirtyItems === 'function' && !items.some(item => item?.form?.dataset?.imForm)) {
        const imItems = getImDirtyItems();
        if (Array.isArray(imItems)) items.push(...imItems);
      }
      return items;
    };
  }

  // 批量保存适配：离开守卫点「保存并关闭」时同时保存二级弹窗内的脏表单。
  const v2LegacySaveAllSettingsDirtyForms = typeof saveAllSettingsDirtyForms === 'function' ? saveAllSettingsDirtyForms : null;
  if (v2LegacySaveAllSettingsDirtyForms) {
    saveAllSettingsDirtyForms = async function (opts = {}) {
      if (!isSettingsV2Enabled()) return v2LegacySaveAllSettingsDirtyForms(opts);
      const sub = $('settingsV2SubModal');
      if (sub && !sub.hidden) {
        const dirtyForms = Array.from(sub.querySelectorAll('form')).filter(form => typeof isSettingsFormDirty === 'function' && isSettingsFormDirty(form));
        for (const form of dirtyForms) {
          let ok = false;
          if (form.dataset.v2EntityForm) {
            ok = await submitSettingsV2EntityForm(form, { skipClose: true, skipRefresh: true });
          } else if (form.id === 'customProviderForm') {
            ok = await saveProviderWithMount(form, { skipRefresh: true });
          } else if (typeof submitSettingsKnownForm === 'function') {
            ok = await submitSettingsKnownForm(form, { skipRefresh: true });
          }
          if (ok === false) return false;
          if (typeof resetSettingsFormBaseline === 'function') resetSettingsFormBaseline(form);
        }
        if (dirtyForms.length) {
          const currentTab = $('settingsPane')?.dataset.tab || 'general';
          closeV2SubModal({ discard: true });
          refreshV2TabContent(currentTab);
        }
      }
      return v2LegacySaveAllSettingsDirtyForms(opts);
    };
  }

  // 放弃更改适配：V2 notify 页同样丢弃 IM 临时草稿。
  const v2LegacyDiscardSettingsDirtyForms = typeof discardSettingsDirtyForms === 'function' ? discardSettingsDirtyForms : null;
  if (v2LegacyDiscardSettingsDirtyForms) {
    discardSettingsDirtyForms = function () {
      if (isSettingsV2Enabled() && $('settingsPane')?.dataset.tab === 'notify' && typeof discardImChanges === 'function') {
        try { discardImChanges(); } catch (_) {}
      }
      return v2LegacyDiscardSettingsDirtyForms();
    };
  }

  // 账号管理入口适配：V2 下 accountPanel 与刷新按钮仍会调用 openAuthSheet，
  // 这里改为重绘 agents 子页（随后 accountPanel 会在新外壳内渲染账号面板），避免跳回经典 auth 页。
  const v2LegacyOpenAuthSheet = typeof openAuthSheet === 'function' ? openAuthSheet : null;
  if (v2LegacyOpenAuthSheet) {
    openAuthSheet = function () {
      if (isSettingsV2Enabled() && typeof isSettingsSheetOpen === 'function' && isSettingsSheetOpen() && $('sheetPanel')?.classList.contains('is-settings-v2')) {
        openSettingsV2Sheet('agents', { discardDirty: true, pushDetail: true });
        return;
      }
      return v2LegacyOpenAuthSheet();
    };
  }

  /* ==================== 十六、挂载全局钩子 ==================== */

  if (typeof window !== 'undefined') {
    window.isSettingsV2Enabled = isSettingsV2Enabled;
    window.setSettingsV2LabEnabled = setSettingsV2LabEnabled;
    window.shouldRenderSettingsV2SaveBar = shouldRenderSettingsV2SaveBar;
    window.openSettingsV2Sheet = openSettingsV2Sheet;
    window.submitSettingsV2EntityForm = submitSettingsV2EntityForm;
    window.discardSettingsV2SubModal = discardSettingsV2SubModal;
    window.renderV2EntityCard = renderV2EntityCard;
  }
