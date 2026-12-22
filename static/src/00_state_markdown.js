  // 共享状态、偏好、正文排版与引用批注。
  // 极简单测 DOM 环境可能缺少 classList，补一个无副作用桩避免视口同步报错。
  if (typeof document !== 'undefined' && document.documentElement && !document.documentElement.classList) {
    document.documentElement.classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } };
  }
  // 部分单测不加载浏览器观察窗模块，提供最小事件订阅兜底，避免右侧工作台反复重试绑定定时器。
  if (typeof window !== 'undefined' && !window.TailAIBrowserPreview) {
    window.TailAIBrowserPreview = { onUpdate: () => () => {} };
  }

  const ICONS = {
    bell: '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 17h16l-2-3V9a6 6 0 0 0-12 0v5l-2 3zm6 3a2 2 0 0 0 4 0"/></svg>',
    settings: '<svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
    diff: '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M12 11v6M9 14h6"/></svg>',
    file: '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/></svg>',
    external: '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M13 4h7v7m0-7L10 14m0-9H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4"/></svg>',
    lock: '<svg aria-hidden="true" viewBox="0 0 24 24"><rect x="5" y="10" width="14" height="11" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/></svg>',
    pin: '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="m14 3 7 7-3 1-3 6-3-3-7 7 7-7-4-4 6-3z"/></svg>',
    flag: '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M5 21V4h11l-2 4.5L16 13H5"/></svg>',
    edit: '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="m4 16 12-12 4 4L8 20l-5 1zM14 6l4 4"/></svg>',
    archive: '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 9h16v11H4zM3 4h18v5H3zM10 13h4"/></svg>',
    trash: '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7"/></svg>',
    retry: '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 11a8 8 0 1 1 2 7M4 4v7h7"/></svg>',
    sidebar: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2.5"/><line x1="9" y1="4" x2="9" y2="20"/></svg>',
    panelRight: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2.5"/><line x1="15" y1="4" x2="15" y2="20"/><line x1="17.5" y1="9" x2="18.8" y2="9"/><line x1="17.5" y1="13" x2="18.8" y2="13"/></svg>',
    plus: '<svg viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
    folder: '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>',
    globe: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14.5 14.5 0 0 0 0 18 14.5 14.5 0 0 0 0-18"/></svg>',
    chart: '<svg viewBox="0 0 24 24"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>',
    key: '<svg viewBox="0 0 24 24"><circle cx="7.5" cy="15.5" r="4.5"/><path d="m21 3-9.3 9.3M15 8l3 3"/></svg>',
    terminal: '<svg viewBox="0 0 24 24"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
    download: '<svg viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    chevronDown: '<svg viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9"/></svg>',
    swap: '<svg viewBox="0 0 24 24"><path d="m16 3 4 4-4 4"/><path d="M20 7H4"/><path d="m8 21-4-4 4-4"/><path d="M4 17h16"/></svg>',
    arrowUp: '<svg viewBox="0 0 24 24"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="6 11 12 5 18 11"/></svg>',
    stop: '<svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none"/></svg>',
    sun: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
    moon: '<svg viewBox="0 0 24 24"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
    agy: '<svg viewBox="0 0 24 24"><path d="M12 2 C13.2 8.8 15.2 10.8 22 12 C15.2 13.2 13.2 15.2 12 22 C10.8 15.2 8.8 13.2 2 12 C8.8 10.8 10.8 8.8 12 2 Z" fill="#3b82f6" stroke="none"/></svg>',
    codex: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7.5" stroke="#10b981" stroke-width="2.2"/><circle cx="12" cy="12" r="2.6" fill="#10b981" stroke="none"/></svg>',
    claude: '<svg viewBox="0 0 24 24"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4" stroke="#d97757" stroke-width="2.15"/></svg>',
    kimi: '<svg viewBox="0 0 24 24"><path d="M7 5v14M16.5 5 9.5 12l7 7" stroke="#6366f1" stroke-width="2.2"/><circle cx="17.5" cy="6.5" r="2" fill="#0ea5e9" stroke="none"/></svg>',
    glm: '<svg viewBox="0 0 24 24"><polygon points="12 3 19.8 7.5 19.8 16.5 12 21 4.2 16.5 4.2 7.5" stroke="#2563eb" stroke-width="2"/><path d="M9 9.5h6l-6 5h6" stroke="#2563eb" stroke-width="1.9"/></svg>',
    muse: '<svg viewBox="0 0 24 24"><path d="M7.2 8.5C4.5 8.5 3 10.4 3 12.6c0 2.3 1.7 3.9 3.8 3.9 2.3 0 3.9-2.1 5.2-4.2 1.3 2.1 2.9 4.2 5.2 4.2 2.1 0 3.8-1.6 3.8-3.9 0-2.2-1.5-4.1-4.2-4.1-2.2 0-3.6 1.7-4.8 3.6-1.2-1.9-2.6-3.6-4.8-3.6Z" stroke="#8b5cf6" stroke-width="2.05"/></svg>',
    workbuddy: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="4.5" stroke="#06b6d4" stroke-width="2"/><path d="M7.8 9.8 10.2 14.5 12 11.2 13.8 14.5 16.2 9.8" stroke="#06b6d4" stroke-width="1.85"/></svg>',
    workbuddy_intl: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="4.5" stroke="#6366f1" stroke-width="2"/><path d="M7.8 9.8 10.2 14.5 12 11.2 13.8 14.5 16.2 9.8" stroke="#6366f1" stroke-width="1.85"/><circle cx="17.8" cy="6.2" r="2.1" fill="#38bdf8" stroke="none"/></svg>',
    droid: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="4" stroke="#ef792f"/><path d="M7 10h3m4 0h3M9 15h6" stroke="#ef792f" stroke-width="2.5"/></svg>',
    // DeepSeek：蓝色科技棱形 + 鲸鳍纹理，呼应其品牌色。
    deepseek: '<svg viewBox="0 0 24 24" fill="none" stroke="#4d6bfe" stroke-width="1.9" style="stroke:#4d6bfe;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.6 20 7.2v9.6L12 21.4 4 16.8V7.2z"/><path d="M8.2 9.2c2.2 1.5 5.4 1.5 7.6 0M8.2 14.2c2.2-1.5 5.4-1.5 7.6 0"/></svg>',
    // Pi Coding Agent：琥珀金色数学 π 符号，横梁饱满、双腿微曲，小尺寸下仍清晰居中。
    pi: '<svg viewBox="0 0 24 24" fill="none" stroke="#d97706" stroke-width="2.15" style="stroke:#d97706;stroke-width:2.15" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 7h14"/><path d="M9.3 7c-.2 3.4-.7 6.7-1.4 9.9"/><path d="M14.9 7c-.2 3.6.1 6.9.9 9.9"/></svg>',
    // OpenClaw：玫红色三道爪痕 + 弧形掌缘，区别于其他蓝/绿/紫/青/橙引擎。
    openclaw: '<svg viewBox="0 0 24 24" fill="none" stroke="#e11d48" stroke-width="2" style="stroke:#e11d48;stroke-width:2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.2 5c1.7 2.3 2.6 4.9 2.7 7.8"/><path d="M12 4c1.4 2.6 2 5.4 2.1 8.2"/><path d="M17.8 5c1.3 2.1 2 4.5 2.1 7.2"/><path d="M5.6 16.6c3.6 2.2 9.2 2.2 12.8 0"/></svg>',
    // 新增引擎 SVG 使用根节点内联描边样式，压过 .pc-row-ic svg 的 currentColor 规则，保证侧栏配色与线宽。
    // Qoder：翠绿色几何 Q 环配向右下延伸的箭头斜尾，小尺寸下仍有高辨识度。
    qoder: '<svg viewBox="0 0 24 24" fill="none" stroke="#059669" stroke-width="2" style="stroke:#059669;stroke-width:2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="7"/><path d="m14.8 14.8 5.4 5.4"/><path d="m16.8 13.2 3.4 3.4-3.4 3.4"/></svg>',
    // 内置 Agent：紫罗兰色四角星核与圆环节点，表达本地运行的内置智能体。
    builtin_agent: '<svg viewBox="0 0 24 24" fill="none" stroke="#7c3aed" stroke-width="1.9" style="stroke:#7c3aed;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 2.8 2.3 6 5.9 2.2-5.9 2.3-2.3 5.9-2.3-5.9-5.9-2.3 5.9-2.2z"/><circle cx="12" cy="11" r="2.4"/><path d="M12 18.2v3"/></svg>',
    // 通义千问 Code：紫色双折线 W，象征 Qwen 模型的多模态连接。
    qwen: '<svg viewBox="0 0 24 24" fill="none" stroke="#7c3aed" stroke-width="2" style="stroke:#7c3aed;stroke-width:2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 7 4.3 10L12 9.5l3.7 7.5L20 7"/><path d="M8.3 17h7.4"/></svg>',
    // OpenCode：深石板色圆角终端框与左右尖括号，突出开源编码工具属性。
    opencode: '<svg viewBox="0 0 24 24" fill="none" stroke="#475569" stroke-width="1.9" style="stroke:#475569;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3.5"/><path d="m9.5 9-3 3 3 3m5-6 3 3-3 3"/></svg>',
    // Goose：橙色抽象鹅头、长颈与双足，呼应 Block 的开源智能体。
    goose: '<svg viewBox="0 0 24 24" fill="none" stroke="#c2410c" stroke-width="1.9" style="stroke:#c2410c;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 17c-1.8-4.2.2-8.2 4.2-8.2 3 0 5 2.1 5 5l3.3-1-2 4H6Z"/><path d="M15.2 9c0-3.1 4.2-3.8 4.2-.8 0 2-2 3.2-4.2 3.2"/><path d="M7.5 17v3m7-3v3"/></svg>',
    // Gemini：蓝紫双色四芒星与核心圆点，区别于 AGY 的实心星形。
    gemini: '<svg viewBox="0 0 24 24" fill="none" stroke="#2563eb" stroke-width="1.8" style="stroke:#2563eb;stroke-width:1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3c1 5 4 8 9 9-5 1-8 4-9 9-1-5-4-8-9-9 5-1 8-4 9-9Z"/><circle cx="12" cy="12" r="2.2" fill="#7c3aed" stroke="none"/></svg>',
    // Cursor Agent：靛蓝色等距立方体，三条内棱构成立方光标。
    'cursor-agent': '<svg viewBox="0 0 24 24" fill="none" stroke="#4338ca" stroke-width="1.9" style="stroke:#4338ca;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 2.8 8 4.6v9.2l-8 4.6-8-4.6V7.4z"/><path d="M12 12.5v8.7M4 7.4l8 5.1 8-5.1"/></svg>',
    // GitHub Copilot：青色护目镜面罩与双眼，呈现终端助手的伙伴形象。
    copilot: '<svg viewBox="0 0 24 24" fill="none" stroke="#0e7490" stroke-width="1.9" style="stroke:#0e7490;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="18" height="13" rx="5"/><rect x="6" y="10" width="4" height="4" rx="1.3"/><rect x="14" y="10" width="4" height="4" rx="1.3"/><path d="M10 12h4M8 3.5 6.5 6M16 3.5 17.5 6"/></svg>',
    // Aider：绿色对话气泡包裹命令行提示符，表达结对编程语义。
    aider: '<svg viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="1.9" style="stroke:#15803d;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 11.5a7.5 7.5 0 0 1-7.5 7.5H8L3.5 22v-5.2a7.5 7.5 0 1 1 17-5.3Z"/><path d="m8.5 9.5 3 2.5-3 2.5m6 0h3"/></svg>',
    // Hermes：玫红色翼盔与中央菱面，象征赫尔墨斯的信使与速度。
    hermes: '<svg viewBox="0 0 24 24" fill="none" stroke="#be185d" stroke-width="1.9" style="stroke:#be185d;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3.5-8 4.5 3 9 5-3 5 3 3-9-8-4.5Z"/><path d="m8.5 8.8 3.5 3.5 3.5-3.5m-3.5 3.5v4.2"/></svg>',
    // Auggie：琥珀色嵌套菱环与加号，表现代码增强和任务聚焦。
    auggie: '<svg viewBox="0 0 24 24" fill="none" stroke="#a16207" stroke-width="1.9" style="stroke:#a16207;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 2.8 9.2 9.2-9.2 9.2L2.8 12z"/><path d="M9 12h6m-3-3v6"/></svg>',
    // Mistral Vibe：珊瑚色阶梯声波，表现 Mistral 模型的生成节奏。
    vibe: '<svg viewBox="0 0 24 24" fill="none" stroke="#dc5a3d" stroke-width="2.2" style="stroke:#dc5a3d;stroke-width:2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 9v6m5-9v12m5-10v8m5-6v4"/></svg>',
    // Amp：鲜蓝色斜置闪电徽记，强调高性能智能体放大的执行力。
    amp: '<svg viewBox="0 0 24 24" fill="none" stroke="#1d4ed8" stroke-width="1.9" style="stroke:#1d4ed8;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m14 2.8-8 11.1h5.2L10 21.2l8.3-11.5h-5.3z"/></svg>',
    // Cline：绿松石色机器人脸与天线，和终端类图标形成鲜明区分。
    cline: '<svg viewBox="0 0 24 24" fill="none" stroke="#0f766e" stroke-width="1.9" style="stroke:#0f766e;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="3.8" r="1.8"/><path d="M12 5.6V7"/><rect x="4" y="7" width="16" height="13" rx="4"/><path d="M8.5 11.5v.2m7-.2v.2M9 16h6M2.5 11v5m19-5v5" stroke-width="2.3"/></svg>',
    // Kiro：紫色小幽灵轮廓与双眼，对应 AWS Kiro 的友好 Agent 形象。
    kiro: '<svg viewBox="0 0 24 24" fill="none" stroke="#7e22ce" stroke-width="1.9" style="stroke:#7e22ce;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 20.5V10a7 7 0 0 1 14 0v10.5l-3.2-2-3.8 2-3.8-2z"/><circle cx="9.2" cy="10.5" r=".8" fill="#7e22ce" stroke="none"/><circle cx="14.8" cy="10.5" r=".8" fill="#7e22ce" stroke="none"/></svg>',
    // Devin：蓝色对话门形与前进箭头，表现自主工程 Agent 的协作入口。
    devin: '<svg viewBox="0 0 24 24" fill="none" stroke="#1d4ed8" stroke-width="1.9" style="stroke:#1d4ed8;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4h8.5a6 6 0 0 1 0 12H9l-4 4V4Z"/><path d="M9.5 8.5h5m-2.5-2.5L17 10l-5 4"/></svg>',
    // Grok Build：琥珀棕色三道斜线，呼应 xAI 的快速斜切品牌语言。
    grok: '<svg viewBox="0 0 24 24" fill="none" stroke="#92400e" stroke-width="2" style="stroke:#92400e;stroke-width:2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20 20 4M8 20l12-12M4 14 14 4"/></svg>',
    // MiniMax Code：玫红色双峰 M 山形，突出 MiniMax 的模型名称。
    minimax: '<svg viewBox="0 0 24 24" fill="none" stroke="#e11d48" stroke-width="1.9" style="stroke:#e11d48;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3.5 19 5.5-13L12 13l3-6 5.5 12H3.5Z"/><path d="M9 6v13"/></svg>',
    // GitLab Duo：橙色几何狐面，以菱面、耳尖与内棱呈现双心协同。
    'gitlab-duo': '<svg viewBox="0 0 24 24" fill="none" stroke="#c2410c" stroke-width="1.9" style="stroke:#c2410c;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 2.8 8.2 7.2L12 21.2 3.8 10z"/><path d="m3.8 10 8.2 3 8.2-3M8 5.2l4 7.8 4-7.8"/></svg>',
    // Junie：洋红色 J 字与四角星光，表达 JetBrains 编程助手。
    junie: '<svg viewBox="0 0 24 24" fill="none" stroke="#db2777" stroke-width="1.9" style="stroke:#db2777;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 4v10a5 5 0 0 1-10 0"/><path d="m18.5 2.5 1 2.5 2.5 1-2.5 1-1 2.5-1-2.5-2.5-1 2.5-1z"/></svg>',
    // Kilo Code：青柠绿色极简 K 字，突出 Kilo 开源编码身份。
    kilo: '<svg viewBox="0 0 24 24" fill="none" stroke="#4d7c0f" stroke-width="2.1" style="stroke:#4d7c0f;stroke-width:2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5v17M18 3.5 9 12l9 8.5"/></svg>',
    // Trae：青绿色山峰与 T 字，象征 Trae 的 AI 编程探索路径。
    trae: '<svg viewBox="0 0 24 24" fill="none" stroke="#0f766e" stroke-width="1.9" style="stroke:#0f766e;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 19 5.5-10 4 6.5 3-4L21 19H3Z"/><path d="M13 3.5h7.5M16.8 3.5v6"/></svg>',
    // Windsurf：天蓝色三道流风，表现 Codeium/Windsurf 的代码流。
    windsurf: '<svg viewBox="0 0 24 24" fill="none" stroke="#0369a1" stroke-width="1.9" style="stroke:#0369a1;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8h11a3 3 0 1 0-3-3M3 12h15a3 3 0 1 1-3 3M3 16h6"/></svg>',
    // Roo Code：紫色圆角 R 字与折耳，区分于其他终端和机器人图标。
    roo: '<svg viewBox="0 0 24 24" fill="none" stroke="#9333ea" stroke-width="1.9" style="stroke:#9333ea;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 20.5V3.5h6a5 5 0 0 1 0 10H8"/><path d="m17 14 4.5 6.5H16"/></svg>',
    // Continue：绿色续接箭头包裹代码尖括号，强调连续开发工作流。
    continue: '<svg viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="1.9" style="stroke:#15803d;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 8a8 8 0 1 0 0 8M20 3v5h-5"/><path d="m9 9 3 3-3 3"/></svg>',
    // Cody：石板青色对话气泡与 C 字，体现 Sourcegraph 的上下文助手。
    cody: '<svg viewBox="0 0 24 24" fill="none" stroke="#475569" stroke-width="1.9" style="stroke:#475569;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 11.5a7.5 7.5 0 0 1-7.5 7.5H8L3.5 22v-5.2a7.5 7.5 0 1 1 17-5.3Z"/><path d="M15 9a4 4 0 1 0 0 6"/></svg>',
    // Amazon Q：琥珀色云朵与微笑，表达 AWS 的智能问答助手。
    amazonq: '<svg viewBox="0 0 24 24" fill="none" stroke="#b45309" stroke-width="1.9" style="stroke:#b45309;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18h10a4 4 0 0 0 .5-8 6 6 0 0 0-11.4-1A4.5 4.5 0 0 0 7 18Z"/><path d="M9 14c1.5 1.5 4.5 1.5 6 0"/></svg>',
    // Zed：朱红色干脆 Z 字，呼应 Zed 编辑器的高速极简风格。
    zed: '<svg viewBox="0 0 24 24" fill="none" stroke="#dc2626" stroke-width="2.1" style="stroke:#dc2626;stroke-width:2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4.5h12L6 19.5h12"/></svg>',
    // Crush：橄榄绿爱心与交叉笔触，表现富个性的终端编码体验。
    crush: '<svg viewBox="0 0 24 24" fill="none" stroke="#4d7c0f" stroke-width="1.9" style="stroke:#4d7c0f;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20 4 12a4.5 4.5 0 0 1 8-2.8A4.5 4.5 0 0 1 20 12Z"/><path d="m9 8.5 6 7m0-7-6 7"/></svg>',
    // Ollama：灰色羊驼头、立耳与五官，保留轻量本地模型的亲和感。
    ollama: '<svg viewBox="0 0 24 24" fill="none" stroke="#6b7280" stroke-width="1.9" style="stroke:#6b7280;stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m8 8-2-5 4 3h4l4-3-2 5v7a5 5 0 0 1-10 0V8Z"/><path d="M10 12h.01M14 12h.01M10 16h4" stroke-width="2.3"/></svg>',
    // 两栏并排：多对话看板入口。
    columns: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="7.6" height="16" rx="1.6"/><rect x="13.4" y="4" width="7.6" height="16" rx="1.6"/></svg>',
    custom: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-12 0V8zm6 9v4"/></svg>',
    copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="12" height="12" rx="2.5"/><path d="M5 15H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1"/></svg>',
    check: '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>',
    quote: '<svg viewBox="0 0 24 24"><path d="M10 11H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.5-1.5 4-4 5"/><path d="M20 11h-4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.5-1.5 4-4 5"/></svg>',
    brain: '<svg viewBox="0 0 24 24"><path d="M9.5 3a3.5 3.5 0 0 0-3.3 4.7A3.8 3.8 0 0 0 4 11.2c0 1.5.9 2.8 2.2 3.4A3.5 3.5 0 0 0 9.5 20H11V3Z"/><path d="M14.5 3a3.5 3.5 0 0 1 3.3 4.7 3.8 3.8 0 0 1 2.2 3.5c0 1.5-.9 2.8-2.2 3.4A3.5 3.5 0 0 1 14.5 20H13V3Z"/></svg>',
    refresh: '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>',
    search: '<svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7.5"/><path d="m20 20-3.8-3.8"/></svg>',
    layers: '<svg aria-hidden="true" viewBox="0 0 24 24"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 12 12 17 22 12"/><polyline points="2 17 12 22 22 17"/></svg>',
    clock: '<svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>',
    sparkles: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z"/><path d="m19 15 .9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9Z"/></svg>',
    branch: '<svg aria-hidden="true" viewBox="0 0 24 24"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>',
    paperclip: '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>',
    zap: '<svg aria-hidden="true" viewBox="0 0 24 24"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
    more: '<svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/></svg>',
    puzzle: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3h3a2.5 2.5 0 1 1 5 0h2a2 2 0 0 1 2 2v3a2.5 2.5 0 1 0 0 5v4a2 2 0 0 1-2 2h-3a2.5 2.5 0 1 0-5 0H8a2 2 0 0 1-2-2v-3a2.5 2.5 0 1 1 0-5V5a2 2 0 0 1 2-2z"/></svg>',
    monitor: '<svg aria-hidden="true" viewBox="0 0 24 24"><rect x="2.5" y="4" width="19" height="13" rx="2.5"/><path d="M8 21h8M12 17v4"/></svg>'
  };

  // 引擎界面能力兜底表：后端未下发元数据或离线缓存下保持原有展示与判断。
  const DEFAULT_ENGINE_UI_META = {
    agy: {display_label: 'Antigravity', short_label: 'Antigravity', workbuddy_family: false, is_workbuddy_intl: false, checkin_supported: false, strip_depth_suffix: true, quota_family_mode: 'agy_split'},
    codex: {display_label: 'Codex', short_label: 'Codex', workbuddy_family: false, is_workbuddy_intl: false, checkin_supported: false, strip_depth_suffix: false, quota_family_mode: ''},
    claude: {display_label: 'Claude', short_label: 'Claude', workbuddy_family: false, is_workbuddy_intl: false, checkin_supported: false, strip_depth_suffix: false, quota_family_mode: 'claude_opus'},
    kimi: {display_label: 'Kimi Code', short_label: 'Kimi', workbuddy_family: false, is_workbuddy_intl: false, checkin_supported: false, strip_depth_suffix: false, quota_family_mode: ''},
    glm: {display_label: 'GLM Coding', short_label: 'GLM', workbuddy_family: false, is_workbuddy_intl: false, checkin_supported: false, strip_depth_suffix: false, quota_family_mode: ''},
    muse: {display_label: 'Meta Muse', short_label: 'Muse', workbuddy_family: false, is_workbuddy_intl: false, checkin_supported: false, strip_depth_suffix: false, quota_family_mode: ''},
    workbuddy: {display_label: 'WorkBuddy 国内', short_label: 'WB国内', workbuddy_family: true, is_workbuddy_intl: false, checkin_supported: true, strip_depth_suffix: false, quota_family_mode: ''},
    workbuddy_intl: {display_label: 'WorkBuddy 国际', short_label: 'WB国际', workbuddy_family: true, is_workbuddy_intl: true, checkin_supported: true, strip_depth_suffix: false, quota_family_mode: ''},
    droid: {display_label: 'Factory Droid', short_label: 'Factory Droid', workbuddy_family: false, is_workbuddy_intl: false, checkin_supported: false, strip_depth_suffix: false, quota_family_mode: ''},
    pi: {display_label: 'Pi Coding Agent', short_label: 'Pi Coding Agent', workbuddy_family: false, is_workbuddy_intl: false, checkin_supported: false, strip_depth_suffix: false, quota_family_mode: ''},
    openclaw: {display_label: 'OpenClaw', short_label: 'OpenClaw', workbuddy_family: false, is_workbuddy_intl: false, checkin_supported: false, strip_depth_suffix: false, quota_family_mode: ''},
    deepseek: {display_label: 'DeepSeek Harness', short_label: 'DeepSeek Harness', workbuddy_family: false, is_workbuddy_intl: false, checkin_supported: false, strip_depth_suffix: false, quota_family_mode: ''}
  };
  const ENGINE_UI_META_FIELDS = ['display_label', 'short_label', 'workbuddy_family', 'is_workbuddy_intl', 'checkin_supported', 'strip_depth_suffix', 'quota_family_mode'];
  // 后端能力逐字段覆盖兜底值，缺字段或空值均不会破坏旧版界面。
  function getEngineUiMeta(eid) {
    const key = String(eid || '').trim().toLowerCase();
    const fallback = DEFAULT_ENGINE_UI_META[key];
    const remote = state?.bootstrap?.engine_ui_meta?.[key];
    if (!fallback && (!remote || typeof remote !== 'object' || Array.isArray(remote))) return null;
    const meta = {...(fallback || {})};
    if (remote && typeof remote === 'object' && !Array.isArray(remote)) {
      for (const field of ENGINE_UI_META_FIELDS) {
        if (remote[field] !== undefined && remote[field] !== null && remote[field] !== '') meta[field] = remote[field];
      }
    }
    return meta;
  }
  function engineDisplayLabel(eid, fallback) {
    return getEngineUiMeta(eid)?.display_label || fallback || eid;
  }
  function engineShortLabel(eid, fallback) {
    return getEngineUiMeta(eid)?.short_label || fallback || eid;
  }
  function isWorkbuddyFamily(eid) { return getEngineUiMeta(eid)?.workbuddy_family === true; }
  function isWorkbuddyIntl(eid) { return getEngineUiMeta(eid)?.is_workbuddy_intl === true; }
  function isEngineCheckinSupported(eid) { return getEngineUiMeta(eid)?.checkin_supported === true; }
  function shouldStripEngineDepthSuffix(eid) { return getEngineUiMeta(eid)?.strip_depth_suffix === true; }
  function engineQuotaFamilyMode(eid) { return getEngineUiMeta(eid)?.quota_family_mode || ''; }

  // AGY 自动压缩档位：默认与 CLI 的 512k 水位对齐，理论上限保留 1.05M。
  const AGY_DEFAULT_AUTO_COMPACT_TOKENS = 512000, AGY_MIN_AUTO_COMPACT_TOKENS = 64000, AGY_THEORETICAL_MAX_TOKENS = 1048576;
  const AGY_AUTO_COMPACT_PRESETS = [[256000, '256k'], [512000, '512k'], [768000, '768k'], [900000, '900k'], [1048576, '1.05M']];
  function parseAgyAutoCompactTokens(raw) {
    if (typeof raw === 'boolean' || (raw && typeof raw === 'object')) return null;
    if (raw === null || raw === undefined || raw === '' || raw === 0 || raw === '0' || String(raw).trim().toLowerCase() === 'default') {
      return AGY_DEFAULT_AUTO_COMPACT_TOKENS;
    }
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw) || raw <= 0) return null;
      const scaled = (raw >= 64 && raw <= 1049) ? Math.round(raw * 1000) : Math.round(raw);
      return Math.max(AGY_MIN_AUTO_COMPACT_TOKENS, Math.min(AGY_THEORETICAL_MAX_TOKENS, scaled));
    }
    if (typeof raw === 'string') {
      const m = raw.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([km])?$/);
      if (!m) return null;
      const num = Number(m[1]), unit = m[2] || '';
      if (!Number.isFinite(num) || num <= 0) return null;
      let tokens;
      if (unit === 'k') tokens = Math.round(num * 1000);
      else if (unit === 'm') tokens = (Math.abs(num - 1.05) < 1e-6 || Math.round(num * 1000000) >= AGY_THEORETICAL_MAX_TOKENS)
        ? AGY_THEORETICAL_MAX_TOKENS : Math.round(num * 1000000);
      else tokens = (num >= 64 && num <= 1049) ? Math.round(num * 1000) : Math.round(num);
      return Math.max(AGY_MIN_AUTO_COMPACT_TOKENS, Math.min(AGY_THEORETICAL_MAX_TOKENS, tokens));
    }
    return null;
  }
  // 全引擎通用自动压缩阈值：0 表示跟随各引擎默认策略，其余为模型窗口百分比。
  const AUTO_COMPACT_PRESET_PCTS = Object.freeze([[0, '默认'], [50, '50%'], [75, '75%'], [85, '85%'], [95, '95%']]);
  // 解析自动压缩阈值比例：0/空值/默认/自动归零，25~100 之间的有限数值按整数百分比返回，其余非法值返回 null。
  function parseAutoCompactThresholdPct(raw) {
    if (typeof raw === 'boolean' || (raw && typeof raw === 'object')) return null;
    if (raw === null || raw === undefined || raw === 0 || raw === '0') return 0;
    if (typeof raw === 'string') {
      const text = raw.trim().toLowerCase();
      if (text === '' || text === '0' || text === 'default' || text === 'auto') return 0;
      const match = text.match(/^(\d+(?:\.\d+)?)\s*%?$/);
      if (!match) return null;
      const num = Number(match[1]);
      if (!Number.isFinite(num) || num < 25 || num > 100) return null;
      return Math.round(num);
    }
    if (typeof raw !== 'number') return null;
    if (!Number.isFinite(raw) || raw < 25 || raw > 100) return null;
    return Math.round(raw);
  }
  function getAutoCompactThresholdPct() {
    const localRaw = state.uiPrefs?.auto_compact_threshold_pct;
    const local = parseAutoCompactThresholdPct(localRaw);
    if (local !== null && localRaw !== undefined && localRaw !== null && localRaw !== '') return local;
    const remoteRaw = state.contextWindows?.auto_compact_threshold_pct;
    const remote = parseAutoCompactThresholdPct(remoteRaw);
    if (remote !== null && remoteRaw !== undefined && remoteRaw !== null && remoteRaw !== '') return remote;
    return 0;
  }
  function getAgyAutoCompactTokens() {
    const pct = getAutoCompactThresholdPct();
    if (pct > 0) return agyAutoCompactTokensForPct(pct);
    const local = parseAgyAutoCompactTokens(state.uiPrefs?.agy_auto_compact_tokens);
    if (local !== null) return local;
    const remote = parseAgyAutoCompactTokens(state.contextWindows?.agy_auto_compact_tokens);
    return remote !== null ? remote : AGY_DEFAULT_AUTO_COMPACT_TOKENS;
  }
  // 按百分比折算 AGY 等效自动压缩上限：100% 直接取理论上限，其余限制在最小水位与理论容量之间。
  function agyAutoCompactTokensForPct(pct) {
    if (pct >= 100) return AGY_THEORETICAL_MAX_TOKENS;
    return Math.max(AGY_MIN_AUTO_COMPACT_TOKENS, Math.min(AGY_THEORETICAL_MAX_TOKENS, Math.round(AGY_THEORETICAL_MAX_TOKENS * pct / 100)));
  }
  // 模型目录与用户覆盖共用候选键：兼容斜杠前缀、日期和思考档位后缀。
  function agyModelLookupKeys(model) {
    const raw = String(model || '').trim();
    if (!raw) return [];
    const keys = new Set([raw, raw.replace(/^\/+/, '')]);
    for (const seed of [...keys]) {
      let value = seed;
      for (let i = 0; i < 2; i++) {
        // 编排器名称必须保持完整身份，只允许剥离日期，不能误并思考档位。
        const dated = value.replace(/-\d{8}$/, '');
        const next = /orchestrator/i.test(seed) ? dated : dated.replace(/-(minimal|low|medium|high|xhigh|max|ultra)$/i, '');
        if (next === value) break;
        keys.add(next);
        value = next;
      }
    }
    return [...keys];
  }
  function userModelWindowOverride(model) {
    const overrides = state.modelMetadataOverrides;
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) || !Object.keys(overrides).length) return 0;
    const keys = agyModelLookupKeys(model);
    if (!keys.length) return 0;
    for (const table of [overrides, overrides.agy]) {
      if (!table || typeof table !== 'object' || Array.isArray(table)) continue;
      let meta = null;
      for (const key of keys) if (Object.hasOwn(table, key)) { meta = table[key]; break; }
      if (!meta) {
        const lowered = keys.map(key => key.toLowerCase());
        const name = Object.keys(table).find(key => lowered.includes(key.toLowerCase()));
        if (name) meta = table[name];
      }
      if (!meta || typeof meta !== 'object') continue;
      const raw = meta.context_window ?? meta.contextWindow;
      if (typeof raw === 'boolean' || raw === null || raw === undefined || raw === '') continue;
      const tokens = Number(raw);
      if (Number.isSafeInteger(tokens) && tokens > 0) return tokens;
    }
    return 0;
  }
  function lookupAgyCatalogRow(model) {
    const rows = state.contextWindows?.models?.agy;
    if (!rows || typeof rows !== 'object' || Array.isArray(rows)) return null;
    const keys = agyModelLookupKeys(model);
    if (!keys.length) return null;
    for (const key of keys) if (Object.hasOwn(rows, key)) return rows[key];
    const lowered = keys.map(key => key.toLowerCase());
    for (const [name, row] of Object.entries(rows)) if (lowered.includes(name.toLowerCase())) return row;
    return null;
  }
  function resolveAgyWindow(rawTheoretical = 0, model = state.selectedModel) {
    if (!model) return {tokens: 0, theoreticalTokens: 0, label: '窗口上限未知', known: false, approx: false};
    const row = lookupAgyCatalogRow(model);
    let theoretical = Number(rawTheoretical) > 0 ? Math.round(Number(rawTheoretical))
      : (Number(row?.theoretical_tokens) > 0 ? Math.round(Number(row.theoretical_tokens))
        : (row?.source === 'reported' && Number(row?.tokens) > 0 ? Math.round(Number(row.tokens)) : 0));
    if (!theoretical && !/claude/i.test(String(model))) {
      theoretical = Number(state.contextWindows?.agy_theoretical_tokens) > 0
        ? Math.round(Number(state.contextWindows.agy_theoretical_tokens)) : AGY_THEORETICAL_MAX_TOKENS;
    }
    const overrideTokens = userModelWindowOverride(model)
      || (row?.source === 'override' && Number(row?.tokens) > 0 ? Math.round(Number(row.tokens)) : 0);
    if (overrideTokens > 0) return {tokens: overrideTokens, theoreticalTokens: theoretical, label: '模型配置', known: true, approx: false};
    const limit = getAgyAutoCompactTokens();
    const effective = theoretical > 0 ? Math.min(limit, theoretical) : limit;
    const hasReported = Number(rawTheoretical) > 0 || row?.source === 'reported';
    const label = (theoretical > 0 && effective < theoretical) ? '自动压缩上限' : (hasReported ? '运行时上报' : '自动压缩上限');
    return {tokens: effective, theoreticalTokens: theoretical, label, known: true, approx: false};
  }
  function syncAgyAutoCompactCatalog(parsed) {
    if (!state.contextWindows || typeof state.contextWindows !== 'object') return;
    const pct = getAutoCompactThresholdPct();
    const effectiveLimit = pct > 0 ? agyAutoCompactTokensForPct(pct) : parsed;
    state.contextWindows.agy_auto_compact_tokens = effectiveLimit;
    const rows = state.contextWindows.models?.agy;
    if (!rows || typeof rows !== 'object' || Array.isArray(rows)) return;
    for (const row of Object.values(rows)) {
      if (!row || typeof row !== 'object' || row.source === 'override') continue;
      const theoretical = Number(row.theoretical_tokens) > 0 ? Math.round(Number(row.theoretical_tokens))
        : (Number(row.tokens) > 0 ? Math.round(Number(row.tokens)) : AGY_THEORETICAL_MAX_TOKENS);
      row.theoretical_tokens = theoretical;
      row.tokens = pct > 0
        ? Math.min(theoretical, Math.max(32000, Math.round(theoretical * pct / 100)))
        : Math.min(parsed, theoretical);
    }
  }
  function applyAutoCompactThresholdPct(raw, {silent = false} = {}) {
    const parsed = parseAutoCompactThresholdPct(raw);
    if (parsed === null) {
      if (!silent) showToast('请输入 25% ~ 100% 之间的有效比例');
      return null;
    }
    if (!state.uiPrefs || typeof state.uiPrefs !== 'object') state.uiPrefs = {};
    if (!state.contextWindows || typeof state.contextWindows !== 'object') state.contextWindows = {};
    state.uiPrefs.auto_compact_threshold_pct = parsed;
    state.contextWindows.auto_compact_threshold_pct = parsed;
    const agyTokens = parsed > 0 ? agyAutoCompactTokensForPct(parsed)
      : (parseAgyAutoCompactTokens(state.uiPrefs.agy_auto_compact_tokens) ?? AGY_DEFAULT_AUTO_COMPACT_TOKENS);
    syncAgyAutoCompactCatalog(agyTokens);
    saveUiPrefs({auto_compact_threshold_pct: parsed});
    if (typeof updateConversationMeters === 'function') {
      try { updateConversationMeters(); } catch (_) {}
    }
    if (typeof refreshOpenContextMeter === 'function') {
      try { refreshOpenContextMeter(); } catch (_) {}
    }
    if (typeof refreshAutoCompactControls === 'function') {
      try { refreshAutoCompactControls(parsed); } catch (_) {}
    }
    if (!silent && typeof showToast === 'function') {
      try { showToast(parsed === 0 ? '自动压缩阈值已恢复各引擎默认' : '自动压缩阈值已设为 ' + parsed + '%'); } catch (_) {}
    }
    return parsed;
  }
  // 自动压缩阈值说明文案：结合当前选中引擎与模型真实容量，分别生成设置页与底部浮层的紧凑文案。
  function describeAutoCompactThreshold(pct = getAutoCompactThresholdPct(), {compact = false} = {}) {
    const parsed = parseAutoCompactThresholdPct(pct);
    const value = parsed === null ? getAutoCompactThresholdPct() : parsed;
    const isAgy = state.selectedEngine === 'agy';
    let win = 0;
    if (isAgy) {
      const agyWin = selectedWindow();
      win = Number(agyWin?.theoreticalTokens) > 0 ? Math.round(Number(agyWin.theoreticalTokens)) : AGY_THEORETICAL_MAX_TOKENS;
    } else {
      const otherWin = selectedWindow();
      win = Number(otherWin?.tokens) > 0 ? Math.round(Number(otherWin.tokens)) : 0;
    }
    if (value === 0) {
      if (compact) {
        if (isAgy) return '默认约 ' + fmtWindowTokens(getAgyAutoCompactTokens()) + ' · 上限 ' + fmtWindowTokens(win);
        return win > 0 ? '跟随引擎默认 · 上限 ' + fmtWindowTokens(win) : '跟随引擎默认策略';
      }
      return '跟随各引擎默认策略（AGY 约 512k）；可按窗口比例统一自动压缩';
    }
    if (compact) {
      return win > 0
        ? '约 ' + fmtWindowTokens(Math.round(win * value / 100)) + ' 触发 · 上限 ' + fmtWindowTokens(win)
        : '达窗口 ' + value + '% 自动压缩';
    }
    return win > 0
      ? '达模型窗口 ' + value + '% 自动压缩（当前模型约 ' + fmtWindowTokens(Math.round(win * value / 100)) + ' / ' + fmtWindowTokens(win) + '）'
      : '达模型窗口 ' + value + '% 自动压缩；AGY / Codex / Claude 原生联动，其余回合后压缩';
  }
  // 同步单个自动压缩控件的选中态、自定义标签与说明文案。
  function syncAutoCompactControlScope(scope, pct = getAutoCompactThresholdPct()) {
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    const isPreset = AUTO_COMPACT_PRESET_PCTS.some(([value]) => value === pct);
    scope.querySelectorAll('[data-auto-compact-pct]').forEach(btn => {
      const active = Number(btn.dataset?.autoCompactPct) === pct;
      btn.setAttribute?.('aria-pressed', String(active));
    });
    const customBtn = scope.querySelector('[data-auto-compact-custom-open]');
    if (customBtn) {
      customBtn.setAttribute?.('aria-pressed', String(!isPreset));
      customBtn.textContent = !isPreset ? pct + '%' : '自定义';
    }
    const mode = scope.dataset?.autoCompactScope === 'popover' ? 'popover' : 'settings';
    const host = mode === 'settings'
      ? (scope.closest?.('[data-setting-row-card]') || scope.parentElement)
      : scope;
    const summary = host?.querySelector?.(`[data-auto-compact-summary="${mode}"]`);
    if (summary) summary.textContent = describeAutoCompactThreshold(pct, {compact: mode === 'popover'});
  }
  // 刷新页面上全部自动压缩阈值控件，设置弹窗与上下文浮层共用同一套状态。
  function refreshAutoCompactControls(pct = getAutoCompactThresholdPct()) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    document.querySelectorAll('[data-auto-compact-scope]').forEach(scope => syncAutoCompactControlScope(scope, pct));
  }
  // 在单行槽位内原地展开自定义百分比编辑条，并自动聚焦选中输入框。
  function openAutoCompactInlineEditor(scope) {
    if (!scope) return;
    const seg = scope.querySelector('.is-auto-compact-seg');
    const editor = scope.querySelector('[data-auto-compact-editor]');
    if (!seg || !editor) return;
    const pct = getAutoCompactThresholdPct();
    const isPreset = AUTO_COMPACT_PRESET_PCTS.some(([value]) => value === pct);
    const input = editor.querySelector('[data-auto-compact-input]');
    if (input) input.value = isPreset ? '' : String(pct);
    seg.hidden = true;
    editor.hidden = false;
    if (input) {
      try { input.focus?.(); input.select?.(); } catch (_) {}
    }
  }
  // 收起自定义编辑条并切回分段胶囊，保持同一槽位高度不变。
  function closeAutoCompactInlineEditor(scope) {
    if (!scope) return;
    const seg = scope.querySelector('.is-auto-compact-seg');
    const editor = scope.querySelector('[data-auto-compact-editor]');
    if (editor) editor.hidden = true;
    if (seg) seg.hidden = false;
    syncAutoCompactControlScope(scope);
  }
  // 提交自定义百分比：校验失败时保留编辑态并提示，成功后保存并切回分段胶囊。
  function submitAutoCompactInlineEditor(scope) {
    if (!scope) return false;
    const input = scope.querySelector('[data-auto-compact-input]');
    const raw = String(input?.value ?? '').trim();
    if (!raw) {
      if (typeof showToast === 'function') showToast('请输入 25% ~ 100% 之间的有效比例');
      return false;
    }
    const parsed = applyAutoCompactThresholdPct(raw);
    if (parsed === null) return false;
    closeAutoCompactInlineEditor(scope);
    refreshAutoCompactControls(parsed);
    if (scope.dataset?.autoCompactScope === 'settings' && typeof markSettingsSavedFlash === 'function') {
      markSettingsSavedFlash('已即时保存');
    }
    return true;
  }
  // 设置弹窗与上下文浮层共用的自动压缩按钮点击分发。
  function handleAutoCompactButtonClick(button) {
    if (!button || typeof button.closest !== 'function') return false;
    const scope = button.closest('[data-auto-compact-scope]');
    if (!scope) return false;
    const hasAttr = name => {
      if (typeof button.hasAttribute === 'function') return button.hasAttribute(name);
      if (typeof button.getAttribute === 'function') {
        const value = button.getAttribute(name);
        return value !== null && value !== undefined;
      }
      const camel = name.replace(/^data-/, '').replace(/-([a-z])/g, (_, char) => char.toUpperCase());
      return button.dataset?.[camel] !== undefined;
    };
    if (hasAttr('data-auto-compact-pct')) {
      const raw = button.getAttribute?.('data-auto-compact-pct') ?? button.dataset?.autoCompactPct;
      const parsed = parseAutoCompactThresholdPct(raw);
      if (parsed === null) return true;
      const res = applyAutoCompactThresholdPct(parsed);
      if (res !== null) {
        closeAutoCompactInlineEditor(scope);
        refreshAutoCompactControls(res);
        if (scope.dataset?.autoCompactScope === 'settings' && typeof markSettingsSavedFlash === 'function') markSettingsSavedFlash('已即时保存');
      }
      return true;
    }
    if (hasAttr('data-auto-compact-custom-open')) {
      openAutoCompactInlineEditor(scope);
      return true;
    }
    if (hasAttr('data-auto-compact-cancel')) {
      closeAutoCompactInlineEditor(scope);
      return true;
    }
    if (hasAttr('data-auto-compact-apply')) {
      submitAutoCompactInlineEditor(scope);
      return true;
    }
    return false;
  }
  // 自定义输入框键盘处理：Enter 提交，Escape 取消并切回分段胶囊。
  function handleAutoCompactKeydown(event) {
    const input = event?.target?.closest?.('[data-auto-compact-input]');
    if (!input) return false;
    const scope = input.closest('[data-auto-compact-scope]');
    if (!scope) return false;
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      event.stopPropagation();
      submitAutoCompactInlineEditor(scope);
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeAutoCompactInlineEditor(scope);
      return true;
    }
    return false;
  }
  function applyAgyAutoCompactTokens(raw, {silent = false} = {}) {
    const parsed = parseAgyAutoCompactTokens(raw);
    if (parsed === null) {
      if (!silent) showToast('请输入 64k ~ 1.05M 之间的有效窗口值');
      return null;
    }
    saveUiPrefs({agy_auto_compact_tokens: parsed});
    syncAgyAutoCompactCatalog(parsed);
    if (typeof updateConversationMeters === 'function' && typeof document !== 'undefined' && typeof document.getElementById === 'function') {
      try { updateConversationMeters(); } catch (_) {}
    }
    if (typeof refreshOpenContextMeter === 'function' && typeof document !== 'undefined' && typeof document.getElementById === 'function') {
      try { refreshOpenContextMeter(); } catch (_) {}
    }
    if (!silent && typeof document !== 'undefined' && typeof document.getElementById === 'function') {
      try { showToast('Antigravity 自动压缩窗口已设为 ' + fmtWindowTokens(parsed) + (parsed === AGY_DEFAULT_AUTO_COMPACT_TOKENS ? '（默认）' : '')); } catch (_) {}
    }
    return parsed;
  }
  function mergeAgyAutoCompactPref(remote, blocked = () => false) {
    if (!remote || typeof remote !== 'object' || !Object.hasOwn(remote, 'agy_auto_compact_tokens') || blocked('agy_auto_compact_tokens')) return false;
    const parsed = parseAgyAutoCompactTokens(remote.agy_auto_compact_tokens);
    if (parsed === null) return false;
    const changed = state.uiPrefs.agy_auto_compact_tokens !== parsed;
    state.uiPrefs.agy_auto_compact_tokens = parsed;
    syncAgyAutoCompactCatalog(parsed);
    return changed;
  }
  // 远端同步自动压缩阈值：本地无待发/在途改动时以服务端值为准，并同步刷新 AGY 等效上限。
  function mergeAutoCompactThresholdPref(remote, blocked = () => false) {
    if (!remote || typeof remote !== 'object' || !Object.hasOwn(remote, 'auto_compact_threshold_pct') || blocked('auto_compact_threshold_pct')) return false;
    const parsed = parseAutoCompactThresholdPct(remote.auto_compact_threshold_pct);
    if (parsed === null) return false;
    if (!state.uiPrefs || typeof state.uiPrefs !== 'object') state.uiPrefs = {};
    if (!state.contextWindows || typeof state.contextWindows !== 'object') state.contextWindows = {};
    const changed = state.uiPrefs.auto_compact_threshold_pct !== parsed;
    state.uiPrefs.auto_compact_threshold_pct = parsed;
    state.contextWindows.auto_compact_threshold_pct = parsed;
    syncAgyAutoCompactCatalog(getAgyAutoCompactTokens());
    return changed;
  }

  function selectedWindow() {
    if (state.selectedEngine === 'agy') return resolveAgyWindow(0, state.selectedModel);
    const table = state.contextWindows, engine = state.selectedEngine, model = state.selectedModel;
    const rows = table?.models?.[engine];
    const row = model && rows && Object.hasOwn(rows,model) && rows[model];
    if(Number.isSafeInteger(row?.tokens) && row.tokens>0) return {tokens:row.tokens,label:row.source==='reported'?'运行时上报':row.source==='catalog'?'模型目录':'模型配置',known:true,approx:false};
    return {tokens:0,label:'窗口上限未知',known:false,approx:false};
  }
  const UI_PREFS_STORAGE_KEY = 'tailai_ui_prefs_v1';
  // 草稿及尚未确认的子代理覆盖暂存当前标签页，已保存会话以云端状态为准。
  const THREAD_SUBAGENT_OVERRIDE_KEY = 'tailai_thread_subagent_overrides_v1';
  const UNSYNCED_THREAD_CHOICE_KEY = 'tailai_unsynced_thread_choices_v1';
  function loadThreadSubagentOverrides(storageKey=THREAD_SUBAGENT_OVERRIDE_KEY) {
    try {
      const raw = JSON.parse(sessionStorage.getItem(storageKey) || '{}');
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch (_) {
      return {};
    }
  }
  function saveThreadSubagentOverrides(map,storageKey=THREAD_SUBAGENT_OVERRIDE_KEY) {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(map || {}));
    } catch (_) {}
  }
  // 未落库的新会话共用草稿键，首条消息成功创建会话后再迁移。
  function activeThreadOverrideKey() {
    return state.activeThreadId || '__draft__';
  }
  function getThreadSubagentOverride(tid = activeThreadOverrideKey(), targetThread = null) {
    const row = targetThread || (state.activeThread?.id === tid ? state.activeThread : state.threads?.find(item => item.id === tid));
    const cache = state.threadSubagentOverrides || {};
    const entry = Object.hasOwn(cache, tid) ? cache[tid] : row?.subagent_override;
    if (!entry || typeof entry !== 'object') return null;
    const text = value => typeof value === 'string' ? value : '';
    const account = text(entry.account);
    // 旧条目没有 account_locked 字段时，按「填了账号即锁定」兼容迁移。
    const accountLocked = typeof entry.account_locked === 'boolean' ? entry.account_locked : Boolean(account);
    return {harness: text(entry.harness), model: text(entry.model), effort: text(entry.effort), account,
      account_locked: accountLocked};
  }
  function setThreadSubagentOverride(tid, entry) {
    const key = tid || activeThreadOverrideKey();
    if (!state.threadSubagentOverrides) state.threadSubagentOverrides = {};
    state.threadSubagentOverrides[key] = {
      harness: entry?.harness || '',
      model: entry?.model || '',
      effort: entry?.effort || '',
      account: entry?.account || '',
      // 显式记录锁定态，自动模式与「锁了空账号」不再混淆。
      account_locked: Boolean(entry?.account_locked)
    };
    saveThreadSubagentOverrides(state.threadSubagentOverrides);
    syncThreadSubagentOverride(key, state.threadSubagentOverrides[key]);
  }
  function syncThreadSubagentOverride(tid, entry) {
    if (tid === '__draft__' || state.pendingNewThreads?.has(tid)) return;
    // 与主模型 PATCH 共用同一会话的写入顺序，失败时保留本地意图，重新打开会话时重试。
    const cached = state.threadSubagentOverrides[tid];
    saveThreadChoice(tid, {subagent_override:entry}).then(saved => {
      if (!saved || state.threadSubagentOverrides[tid] !== cached) return;
      delete state.threadSubagentOverrides[tid];
      saveThreadSubagentOverrides(state.threadSubagentOverrides);
    });
  }
  function confirmThreadSubagentOverride(thread) {
    const tid=thread?.id;
    if (!Object.hasOwn(thread || {},'subagent_override') || !Object.hasOwn(state.threadSubagentOverrides || {}, tid) || pendingChoices.has(tid)) return;
    const local=state.threadSubagentOverrides[tid];
    const remote=thread.subagent_override;
    const same = !local && !remote || local && remote && ['harness','model','effort','account','account_locked'].every(key=>local[key]===remote[key]);
    if (!same) {
      syncThreadSubagentOverride(tid,local);
      return;
    }
    delete state.threadSubagentOverrides[tid];
    saveThreadSubagentOverrides(state.threadSubagentOverrides);
  }
  function clearThreadSubagentOverride(tid = activeThreadOverrideKey()) {
    if (!getThreadSubagentOverride(tid)) return;
    if (tid === '__draft__') delete state.threadSubagentOverrides[tid];
    else state.threadSubagentOverrides[tid] = null;
    saveThreadSubagentOverrides(state.threadSubagentOverrides);
    syncThreadSubagentOverride(tid, null);
  }
  function migrateDraftSubagentOverride(newThreadId) {
    if (!newThreadId || !state.threadSubagentOverrides?.['__draft__']) return;
    state.threadSubagentOverrides[newThreadId] = state.threadSubagentOverrides['__draft__'];
    delete state.threadSubagentOverrides['__draft__'];
    saveThreadSubagentOverrides(state.threadSubagentOverrides);
  }
  // 底栏监控胶囊：窗口占比、本步增量、缓存命中、生成速率、实时阶段秒表。
  const DEFAULT_HUD_CAPSULES = ['context', 'delta', 'cache', 'speed', 'phase'];
  const HUD_CAPSULE_KEYS = ['context', 'delta', 'cache', 'speed', 'phase'];
  function cleanHudCapsules(value) {
    if (!Array.isArray(value)) return [...DEFAULT_HUD_CAPSULES];
    return [...new Set(value.filter(key => HUD_CAPSULE_KEYS.includes(key)))];
  }
  // 读取用户勾选的胶囊集合；未配置时沿用默认五项。
  function hudCapsuleSet() {
    return new Set(cleanHudCapsules(state.uiPrefs?.hud_capsules));
  }
  // 账号锁定表清洗：只保留非空字符串值，最多 40 个引擎键，避免脏数据与无限膨胀。
  function cleanLockMap(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value !== 'string') continue;
      const engine = key.trim(), account = value.trim();
      if (!engine || !account) continue;
      out[engine] = account;
      if (Object.keys(out).length >= 40) break;
    }
    return out;
  }


  function loadLocalUiPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(UI_PREFS_STORAGE_KEY) || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch (_) {
      return {};
    }
  }

  const drawerPrefKeys=['show_unauth_engines','show_local_gateways','drawer_open','drawer_pinned'];
  const initPrefs = loadLocalUiPrefs();
  // 子代理运行参数键：出厂默认值由 bootstrap 下发（state.subagentRuntimeDefaults），前端不写死。
  const SUBAGENT_RUNTIME_KEYS = ['subagent_step_timeout', 'default_subagent_timeout', 'subagent_verify_rounds',
    'delegate_review_rounds', 'delegate_direct_max_files'];
  function runtimePref(key) {
    const value = state.uiPrefs?.[key];
    if (Number.isInteger(value)) return value;
    const fallback = state.subagentRuntimeDefaults?.[key];
    return Number.isInteger(fallback) ? fallback : null;
  }
  // 单账号并发保底归一化：非整数或缺省回退为 4 路，合法整数夹取到 1~8 路。
  function subagentAccountConcurrencyFloor(value) {
    const parsed = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : value;
    if (!Number.isInteger(parsed)) return 4;
    return Math.max(1, Math.min(8, parsed));
  }
  // 付费模型最低可用积分归一化：缺省、空值或布尔值回退为 20；非法数值同样回退 20；
  // 合法数值夹取到 0~1000 并保留最多 2 位小数，显式 0 必须原样保留（表示关闭水线）。
  function normalizeMinUsableCredits(val) {
    if (val === null || val === undefined || val === '' || typeof val === 'boolean') return 20;
    const n = Number(val);
    if (!Number.isFinite(n)) return 20;
    const clamped = Math.max(0, Math.min(1000, n));
    return Math.round(clamped * 100) / 100;
  }
  // 分渠道最低可用积分水线默认基准：WB 国际 0.03× 基准默认 10，WB 国内 0.11× 基准默认 36，
  // Qoder 与其他积分渠道默认 15；按渠道独立计算，避免倍率差异导致误判残血。
  const DEFAULT_MIN_USABLE_CREDITS_BY_CHANNEL = { workbuddy_intl: 10, workbuddy: 36, qoder: 15, other: 15 };
  const MIN_USABLE_CREDITS_CHANNEL_KEYS = ['workbuddy_intl', 'workbuddy', 'qoder', 'other'];
  // 单渠道水线归一化：空值、布尔值与非法数值回退 fallback；合法数值夹取 0~1000 并保留两位小数，
  // 显式 0 必须保留为 0（表示单独关闭该渠道水线）。
  function normalizeMinUsableCreditsChannelValue(val, fallback) {
    const safeFallback = normalizeMinUsableCredits(fallback);
    if (val === null || val === undefined || val === '' || typeof val === 'boolean') return safeFallback;
    const n = Number(val);
    if (!Number.isFinite(n)) return safeFallback;
    const clamped = Math.max(0, Math.min(1000, n));
    return Math.round(clamped * 100) / 100;
  }
  // 四渠道映射归一化：raw 为非空对象时逐键按默认映射回退，始终产出完整四键对象；
  // raw 缺省但旧单值偏好 legacySingle 为有效非布尔数值时，0 则四键全取 0，否则用该旧值覆盖四键；
  // 两者都未设置时严格回退默认映射 { workbuddy_intl: 10, workbuddy: 36, qoder: 15, other: 15 }。
  function normalizeMinUsableCreditsMap(raw, legacySingle) {
    const hasRawMap = raw && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length > 0;
    if (hasRawMap) {
      const out = {};
      for (const key of MIN_USABLE_CREDITS_CHANNEL_KEYS) {
        out[key] = normalizeMinUsableCreditsChannelValue(raw[key], DEFAULT_MIN_USABLE_CREDITS_BY_CHANNEL[key]);
      }
      return out;
    }
    const legacyValid = legacySingle !== null && legacySingle !== undefined && legacySingle !== ''
      && typeof legacySingle !== 'boolean' && Number.isFinite(Number(legacySingle));
    if (legacyValid) {
      const legacyValue = normalizeMinUsableCreditsChannelValue(legacySingle, 20);
      const out = {};
      for (const key of MIN_USABLE_CREDITS_CHANNEL_KEYS) {
        // 旧单值显式为 0 时四键全取 0；其余合法旧值统一迁移到四个渠道。
        out[key] = legacySingle === 0 || legacyValue === 0 ? 0 : legacyValue;
      }
      return out;
    }
    return { ...DEFAULT_MIN_USABLE_CREDITS_BY_CHANNEL };
  }
  const THINKING_DISPLAY_MODES = ['auto', 'expanded', 'compact', 'hidden'];
  function cleanThinkingDisplay(value, legacyHide = false) {
    return THINKING_DISPLAY_MODES.includes(value) ? value : legacyHide === true ? 'hidden' : 'auto';
  }
  // 思考显示模式与旧开关始终成对维护，避免远端只返回其中一个字段时状态分叉。
  function syncThinkingPrefs(prefs = state.uiPrefs) {
    prefs.thinking_display = cleanThinkingDisplay(prefs.thinking_display, prefs.hide_thinking === true);
    prefs.hide_thinking = prefs.thinking_display === 'hidden';
    return prefs;
  }
  function mergeThinkingDisplayPrefs(remote, blocked = () => false) {
    if (blocked('thinking_display') && blocked('hide_thinking')) return;
    if (THINKING_DISPLAY_MODES.includes(remote.thinking_display)) state.uiPrefs.thinking_display = remote.thinking_display;
    else if (typeof remote.hide_thinking === 'boolean') {
      // 旧服务端没有新模式字段时，按隐藏开关映射；显式模式优先。
      state.uiPrefs.thinking_display = remote.hide_thinking ? 'hidden' : 'auto';
    } else if (!Object.hasOwn(state.uiPrefs, 'thinking_display')) state.uiPrefs.thinking_display = 'auto';
    syncThinkingPrefs();
  }
  const initialThinkingDisplay = cleanThinkingDisplay(initPrefs.thinking_display, initPrefs.hide_thinking === true);
  const sidebarGroups = [['project','项目'],['repo','Repo'],['env','环境'],['status','状态'],['none','无']];
  const sidebarSorts = [['manual','手动排序'],['updated','最近更新'],['created','创建时间']];
  const sidebarChoice = (choices, value) => choices.some(([id]) => id === value);
  const sidebarGroupPatch = mode => ({sidebar_group_by:mode, sidebar_mode:mode === 'none' ? 'flat' : 'folders'});
  const initialGroup = sidebarChoice(sidebarGroups, initPrefs.sidebar_group_by) ? initPrefs.sidebar_group_by
    : !Object.hasOwn(initPrefs, 'sidebar_group_by') && initPrefs.sidebar_mode === 'flat' ? 'none' : 'project';
  function sidebarIdList(list, maxItems, maxLength) {
    const ids = new Set();
    if (Array.isArray(list)) for (const raw of list) {
      if (typeof raw !== 'string') continue;
      const id = raw.trim();
      if (id && id.length <= maxLength) ids.add(id);
      if (ids.size === maxItems) break;
    }
    return [...ids];
  }
  function effectiveSidebarGroupBy() {
    const {sidebar_mode:mode, sidebar_group_by:group} = state.uiPrefs;
    if (mode === 'flat' && group === 'project') return 'none';
    if (mode === 'folders' && group === 'none') return 'project';
    return sidebarChoice(sidebarGroups, group) ? group : 'project';
  }
  const effectiveSidebarSortBy = () => sidebarChoice(sidebarSorts, state.uiPrefs.sidebar_sort_by) ? state.uiPrefs.sidebar_sort_by : 'manual';
  const sidebarSyncKeys = ['sidebar_group_by','sidebar_mode','sidebar_sort_by','sidebar_archived_only','sidebar_manual_order','archived_threads',
    'auto_title_enabled','auto_title_engine','auto_title_model','auto_title_priority','auto_switch_account','prefer_expiring_credits',
    'min_usable_credits','min_usable_credits_by_channel','subagent_account_concurrency_floor',
    'account_locks','subagent_account_locks','thinking_display','hide_thinking','agy_auto_compact_tokens','auto_compact_threshold_pct'];
  const localSidebarEdits = new Set();
  function mergeSidebarPrefs(remote) {
    const group = remote.sidebar_group_by;
    if (!localSidebarEdits.has('sidebar_group_by') && !localSidebarEdits.has('sidebar_mode')) {
      if (sidebarChoice(sidebarGroups, group)) Object.assign(state.uiPrefs, sidebarGroupPatch(group));
      else if (!Object.hasOwn(initPrefs, 'sidebar_group_by') && !Object.hasOwn(initPrefs, 'sidebar_mode') && remote.sidebar_mode === 'flat') {
        Object.assign(state.uiPrefs, sidebarGroupPatch('none'));
      }
    }
    const merge = (key, valid, clean = value => value) => {
      if (!localSidebarEdits.has(key) && valid(remote[key])) state.uiPrefs[key] = clean(remote[key]);
    };
    merge('sidebar_sort_by', value => sidebarChoice(sidebarSorts, value));
    merge('sidebar_archived_only', value => typeof value === 'boolean');
    merge('sidebar_manual_order', Array.isArray, value => sidebarIdList(value, 200, 160));
    merge('archived_threads', Array.isArray, value => sidebarIdList(value, 300, 64));
    merge('auto_title_enabled', value => typeof value === 'boolean');
    merge('auto_title_engine', value => typeof value === 'string');
    merge('auto_title_model', value => typeof value === 'string');
    merge('auto_title_priority', Array.isArray, value => sidebarIdList(value, 20, 64));
    // 额度用尽自动切号偏好同样跨端同步；本地存在未发改动时保留本地值。
    if (typeof remote.auto_switch_account === 'boolean' && !localSidebarEdits.has('auto_switch_account')) {
      state.uiPrefs.auto_switch_account = remote.auto_switch_account;
    }
    // 积分制优先消耗即将到期账号偏好同样跨端同步，缺省保持开启。
    if (typeof remote.prefer_expiring_credits === 'boolean' && !localSidebarEdits.has('prefer_expiring_credits')) {
      state.uiPrefs.prefer_expiring_credits = remote.prefer_expiring_credits;
    }
    // 付费模型最低可用积分偏好同样跨端同步；显式 0 表示关闭水线，不得按默认 20 覆盖。
    if (remote.min_usable_credits !== undefined && !localSidebarEdits.has('min_usable_credits')) {
      state.uiPrefs.min_usable_credits = normalizeMinUsableCredits(remote.min_usable_credits);
    }
    // 分渠道最低可用积分水线同样跨端同步：本地有未同步编辑时保留本地四渠道映射，显式 0 不得被默认值覆盖。
    if ((remote.min_usable_credits_by_channel !== undefined || remote.min_usable_credits !== undefined)
      && !localSidebarEdits.has('min_usable_credits_by_channel')) {
      state.uiPrefs.min_usable_credits_by_channel = normalizeMinUsableCreditsMap(
        remote.min_usable_credits_by_channel, remote.min_usable_credits);
    }
    // 单账号并发保底偏好同样跨端同步；远端下发时统一按 1~8 路归一化。
    if (remote.subagent_account_concurrency_floor !== undefined && !localSidebarEdits.has('subagent_account_concurrency_floor')) {
      state.uiPrefs.subagent_account_concurrency_floor = subagentAccountConcurrencyFloor(remote.subagent_account_concurrency_floor);
    }
    // 账号锁表：本地没有未同步改动时完全以服务端远端值为准。
    // 另一端解锁后服务端会返回空对象，若仍与本地旧锁合并会导致锁永远解不开。
    const mergeLock = key => {
      const remoteLocks = remote[key];
      if (localSidebarEdits.has(key) || !remoteLocks || typeof remoteLocks !== 'object' || Array.isArray(remoteLocks)) return;
      state.uiPrefs[key] = cleanLockMap(remoteLocks);
    };
    mergeLock('account_locks');
    mergeLock('subagent_account_locks');
    // 底栏监控胶囊与思考译文偏好同样跨端同步；本地已保存则优先保留本地。
    if (Array.isArray(remote.hud_capsules) && !localSidebarEdits.has('hud_capsules')) {
      state.uiPrefs.hud_capsules = cleanHudCapsules(remote.hud_capsules);
    }
    if (typeof remote.auto_translate_thinking === 'boolean' && !localSidebarEdits.has('auto_translate_thinking')) {
      state.uiPrefs.auto_translate_thinking = remote.auto_translate_thinking;
    }
    mergeThinkingDisplayPrefs(remote, key => localSidebarEdits.has(key));
    mergeAgyAutoCompactPref(remote, key => localSidebarEdits.has(key));
    mergeAutoCompactThresholdPref(remote, key => localSidebarEdits.has(key));
  }

  const RUNTIME_PROFILE_DEFAULTS = {
    vps: {profile: 'vps', show_exits: true, show_pc_bridge: true, show_admin_panel: true, local_fs_picker: true, local_preview_annotate: true, allow_local_no_auth: false},
    local: {profile: 'local', show_exits: false, show_pc_bridge: false, show_admin_panel: false, local_fs_picker: true, local_preview_annotate: true, allow_local_no_auth: true}
  };
  const RUNTIME_CAPABILITY_KEYS = ['show_exits', 'show_pc_bridge', 'show_admin_panel', 'local_fs_picker', 'local_preview_annotate', 'allow_local_no_auth'];

  const state = {
    // 仅缓存 bootstrap 中的界面能力，避免重复保存整份启动数据。
    bootstrap: null,
    engines: [],
    customProviders: [],
    defaultAccountMeta: {},
    gatewayBindings: {},
    gatewayModelEfforts: {},
    gatewayDiscover: null,
    gatewayBusy: false,
    gatewayDiscoverLoading: false,
    gatewayError: '',
    gatewayBindModal: null,
    gatewaySubDraft: {group_id: '', endpoint_mode: 'local', protocol: '', key_source: 'new', reuse_provider_id: ''},
    gatewayMagpieDraft: {key_id: '', protocol: 'openai', endpoint_mode: 'local'},
    gatewayDiscoverTab: 'magpie',
    glmConfig: { site: 'cn', has_key: false, masked_key: '' },
    kimiConfig: { has_key: false, masked_key: '' },
    exits: [],
    // 通用化配置：全部由 /api/bootstrap 下发，缺省保持空值，兼容尚未升级的旧后端。
    nativeOrchestrator: null,
    timezone: { name: 'Asia/Shanghai', offset_minutes: 480, label: '东八区' },
    remoteQuotaPresets: [],
    providerPresets: [],
    localTitleModels: [],
    modelMetadataOverrides: {},
    localGateways: [],
    gatewayPluginConfig: {},
    customExits: {},
    adminPanelUrl: '',
    runtimeProfile: 'vps',
    runtimeCapabilities: {...RUNTIME_PROFILE_DEFAULTS.vps},
    showLocalServerAdvanced: false,
    workbenchCustomization: {},
    workspaces: [],
    threads: [],
    turnControls: false,
    activeThreadId: null,
    activeThread: null,
    messages: [],
    compactEvents: [], compactionStatus: null, compactingThreads: new Map(),
    // 本会话子代理覆盖表：键为会话 ID 或草稿占位 '__draft__'。
    threadSubagentOverrides: loadThreadSubagentOverrides(),
    unsyncedThreadChoices: loadThreadSubagentOverrides(UNSYNCED_THREAD_CHOICE_KEY),
    selectedEngine: initPrefs.last_engine || 'agy',
    selectedModel: initPrefs.last_model || '',
    selectedEffort: initPrefs.last_effort || '',
    selectedAccountMode: initPrefs.last_account_mode || '',
    selectedAccount: initPrefs.last_account || '',
    selectedExit: initPrefs.last_exit || 'auto',
    defaultSubagent: initPrefs.default_subagent || 'codex',
    permissionMode: initPrefs.last_permission_mode || 'auto',
    workspaceDir: initPrefs.last_workspace_dir || '',
    subagentRuntimeDefaults: {},
    subagentRuntimeLimits: {},
    uiPrefs: {
      theme_preset: normalizeThemePreset(readThemeStorage('tailai_theme_preset') ?? initPrefs.theme_preset
        ?? (typeof document !== 'undefined' ? document.documentElement?.dataset?.themePreset : '')),
      accent_color: normalizeAccentColor(readThemeStorage('tailai_accent_color') ?? initPrefs.accent_color ?? ''),
      browser_notify: initPrefs.browser_notify === true,
      task_popup_notify: initPrefs.task_popup_notify !== false,
      // 设置弹窗 V2 实验开关默认关闭，仅在显式开启时生效。
      lab_settings_v2: initPrefs.lab_settings_v2 === true,
      client_update_channel: initPrefs.client_update_channel === 'beta' ? 'beta' : 'stable',
      default_relay_handoff_mode: ['none', 'links', 'summary'].includes(initPrefs.default_relay_handoff_mode)
        ? initPrefs.default_relay_handoff_mode : 'none',
      subagent_escalate_effort: initPrefs.subagent_escalate_effort !== false,
      // 并行隔离写与冲突裁决：默认自动融合、新 AI 自动裁决；读取时统一做合法值归一化。
      subagent_isolation_mode: subagentIsolationMode(initPrefs.subagent_isolation_mode),
      subagent_conflict_policy: subagentConflictPolicy(initPrefs.subagent_conflict_policy),
      // AGY 同账号原生编排直通：旧偏好缺省时默认开启。
      agy_native_orchestrator: initPrefs.agy_native_orchestrator !== false,
      agy_auto_compact_tokens: parseAgyAutoCompactTokens(initPrefs.agy_auto_compact_tokens) ?? AGY_DEFAULT_AUTO_COMPACT_TOKENS,
      auto_compact_threshold_pct: parseAutoCompactThresholdPct(initPrefs.auto_compact_threshold_pct) ?? 0,
      default_subagent_model:initPrefs.default_subagent_model||'', default_subagent_effort:initPrefs.default_subagent_effort||'',
      // 子代理运行参数：null 表示跟随服务端下发的出厂默认值。
      ...Object.fromEntries(SUBAGENT_RUNTIME_KEYS.map(key => [key, Number.isInteger(initPrefs[key]) ? initPrefs[key] : null])),
      subagent_models:initPrefs.subagent_models||{},
      delegate_max_parallel:delegateMaxParallel(initPrefs.delegate_max_parallel),
      // 单账号并发保底：多账号并跑时每个账号至少保留的并发槽位，默认 4 路。
      subagent_account_concurrency_floor:subagentAccountConcurrencyFloor(initPrefs.subagent_account_concurrency_floor),
      subagent_lock_wait_sec:subagentLockWait(initPrefs.subagent_lock_wait_sec),
      // 旧版固定并发档位已改为自动耦合，初始化统一置空，避免旧偏好固化成数字。
      subagent_account_max_concurrency:null,
      default_subagent: initPrefs.default_subagent || 'codex',
      default_subagent_account: initPrefs.default_subagent_account || '',
      // 主模型与子代理的账号锁定表：值为空代表自动选号，落库前会清洗。
      account_locks: cleanLockMap(initPrefs.account_locks),
      subagent_account_locks: cleanLockMap(initPrefs.subagent_account_locks),
      last_engine: initPrefs.last_engine || '',
      last_account_mode: initPrefs.last_account_mode || '',
      last_account: initPrefs.last_account || '',
      last_model: initPrefs.last_model || '',
      last_effort: initPrefs.last_effort || '',
      last_exit: initPrefs.last_exit || 'auto',
      last_permission_mode: initPrefs.last_permission_mode || 'auto',
      last_workspace_dir: initPrefs.last_workspace_dir || '',
      engine_models: (initPrefs.engine_models && typeof initPrefs.engine_models === 'object') ? initPrefs.engine_models : {},
      ...Object.fromEntries(drawerPrefKeys.map(key=>[key,initPrefs[key]===true])),
      recent_models: Array.isArray(initPrefs.recent_models) ? initPrefs.recent_models : [],
      sidebar_folders: Array.isArray(initPrefs.sidebar_folders) ? initPrefs.sidebar_folders : [],
      collapsed_folders: Array.isArray(initPrefs.collapsed_folders) ? initPrefs.collapsed_folders : [],
      sidebar_expanded_folders: Array.isArray(initPrefs.sidebar_expanded_folders) ? initPrefs.sidebar_expanded_folders : [],
      ...sidebarGroupPatch(initialGroup),
      sidebar_sort_by: sidebarChoice(sidebarSorts, initPrefs.sidebar_sort_by) ? initPrefs.sidebar_sort_by : 'manual',
      sidebar_archived_only: initPrefs.sidebar_archived_only === true,
      sidebar_manual_order: sidebarIdList(initPrefs.sidebar_manual_order, 200, 160),
      archived_threads: sidebarIdList(initPrefs.archived_threads, 300, 64),
      thinking_display: initialThinkingDisplay,
      hide_thinking: initialThinkingDisplay === 'hidden',
      // 未配置时默认展示全部 5 个监控胶囊；允许用户自由增减。
      hud_capsules: cleanHudCapsules(initPrefs.hud_capsules),
      auto_translate_thinking: initPrefs.auto_translate_thinking === true,
      // 额度用尽自动切号默认开启，旧版本无该值时保持开启。
      auto_switch_account: initPrefs.auto_switch_account !== false,
      // 积分制优先消耗即将到期账号默认开启，旧版本无该值时保持开启。
      prefer_expiring_credits: initPrefs.prefer_expiring_credits !== false,
      // 付费模型最低可用积分：默认 20，范围 0~1000，显式 0 表示关闭水线。
      min_usable_credits: normalizeMinUsableCredits(initPrefs.min_usable_credits),
      // 分渠道最低可用积分水线：四渠道独立配置，兼容旧单值偏好迁移，显式 0 保留为 0。
      min_usable_credits_by_channel: normalizeMinUsableCreditsMap(initPrefs.min_usable_credits_by_channel, initPrefs.min_usable_credits),
      auto_title_enabled: initPrefs.auto_title_enabled !== false,
      auto_title_engine: typeof initPrefs.auto_title_engine === 'string' ? initPrefs.auto_title_engine : '',
      auto_title_model: typeof initPrefs.auto_title_model === 'string' ? initPrefs.auto_title_model : 'gpt-6-luna',
      auto_title_priority: sidebarIdList(initPrefs.auto_title_priority, 20, 64)
    },
    traceOpenOverrides: new Map(),
    // 思考译文内存缓存：键为「会话作用域:消息ID:think」，值为译文与展开状态。
    thinkTranslations: new Map(),
    thinkTranslatePending: new Set(),
    quotes: [],
    pendingSelection: null,
    ptyExitId: 'oracle_sg',
    peer: null,
    hasPasscode: false,
    authInfo: {
      access_mode: 'private',
      auth_required: false,
      has_password: false,
      username: 'admin',
      can_disable_password: true,
      min_password_len: 8
    },
    usageCache: null,
    usageStale: false,
    // 统计面板独立脏标记：配额预热/轻量刷新后仍需单独拉取最新 analytics。
    usageAnalyticsStale: true,
    usageTab: 'quotas',
    usageSelection: { kind: 'overview' },
    usageAcctDay: '',
    usageAcctScope: 'range',
    usageMobileDetailOpen: false,
    usageDays: 7,
    usageMetric: 'tokens',
    usageSelectedDate: '',
    usageEngineFilter: '',
    usageReqSeq: 0,
    // 自定义渠道表单：默认收起，已保存的渠道以列表呈现；余额查询结果按渠道暂存。
    customFormOpen: false,
    providerQuotaLive: {},
    providerQuotaChecking: {},
    customDraft: {
      id: '',
      name: '',
      protocol: 'openai',
      default_exit: 'oracle_sg',
      base_url: '',
      api_key: '',
      models: [],
      default_model: '',
      preset_id: '',
      // 远程额度预设与测试态：新建草稿时统一重置，避免带上一条渠道的试算结果。
      remote_quota: null,
      remote_quota_test: null,
      remote_quota_testing: false
    },
    glmDraftSite: 'cn',
    modelSearchQuery: '',
    sideScope: 'cloud',
    pcHosts: [],
    eventsWs: null, liveProgress: new Map(), pcUnreadDone: new Map(),
    pcSessions: [], pcSessionCount: null, pcSessionsDeferred: false, pcSessionsLoaded: false,
    pcFilterEngine: '',
    pcSearchQuery: '',
    activePcSessionId: null,
    activePcSession: null,
    pcTargetMode: 'A',
    pcWs: null,
    pcSyncInFlight: false,
    pcHandoffInFlight: false,
    threadWs: null,
    ptyWs: null,
    xterm: null,
    fitAddon: null,
    // 多终端会话池与右侧边停靠状态（ptyWs/xterm/fitAddon 始终同步指向当前激活终端）。
    ptySessions: [],
    ptySessionMap: {},
    activePtyId: '',
    ptyMaxSessions: 6,
    ptyDockTipShown: false,
    ptyLegacyMode: false,
    ptyHidden: true,
    // 常驻主动任务 (Dots) 与多账号配额状态
    dotsEnabled: true,
    dotsSummary: { total: 0, enabled: 0, running: 0, needs_confirm: 0, notified_today: 0, silent_today: 0 },
    dotsTasks: [],
    dotsLoading: false,
    dotsRunsMap: {},
    dotsFormOpen: false,
    dotsDraft: null,
    dotsConfirmDeleteId: '',
    inboxSheetTab: 'inbox',
    accountQuotas: {},
    acctQuotaLoading: {},
    // 账号固定出口策略按引擎维护；旧后端未下发时保持空表，由账号响应逐项合并。
    accountExitPolicies: {}
  };

  // 运行时能力画像：缺省按 vps 兜底，旧后端未下发 runtime 时保持既有完整布局。
  function defaultRuntimeCapabilities(profile = 'vps') {
    return {...(RUNTIME_PROFILE_DEFAULTS[profile === 'local' ? 'local' : 'vps'] || RUNTIME_PROFILE_DEFAULTS.vps)};
  }
  function applyRuntimeProfile(runtime) {
    const raw = runtime && typeof runtime === 'object' && !Array.isArray(runtime) ? runtime : null;
    const rawCaps = raw && raw.capabilities && typeof raw.capabilities === 'object' && !Array.isArray(raw.capabilities) ? raw.capabilities : {};
    const profile = (raw?.profile || rawCaps.profile) === 'local' ? 'local' : 'vps';
    const caps = defaultRuntimeCapabilities(profile);
    caps.profile = profile;
    for (const key of RUNTIME_CAPABILITY_KEYS) {
      if (typeof rawCaps[key] === 'boolean') caps[key] = rawCaps[key];
      else if (typeof raw?.[key] === 'boolean') caps[key] = raw[key];
    }
    state.runtimeProfile = profile;
    state.runtimeCapabilities = caps;
    try {
      if (typeof document !== 'undefined' && document.documentElement?.dataset) {
        document.documentElement.dataset.runtimeProfile = profile;
      }
    } catch (_) {}
    try {
      if (typeof window !== 'undefined') window.__tailaiHasCap = hasCap;
    } catch (_) {}
    return caps;
  }
  function hasCap(name) {
    const key = String(name || '').trim();
    if (!key) return false;
    if (key === 'profile') return state.runtimeProfile || 'vps';
    const caps = state.runtimeCapabilities && typeof state.runtimeCapabilities === 'object' ? state.runtimeCapabilities : null;
    if (caps && typeof caps[key] === 'boolean') return caps[key];
    const fallback = defaultRuntimeCapabilities(state.runtimeProfile || 'vps');
    if (typeof fallback[key] === 'boolean') return fallback[key];
    return state.runtimeProfile !== 'local';
  }
  try {
    if (typeof window !== 'undefined') {
      window.__tailaiHasCap = hasCap;
      window.__tailaiApplyRuntimeProfile = applyRuntimeProfile;
    }
  } catch (_) {}

  // 默认直连出口：从已加载出口中取首个 direct 出口；配置尚未加载完时回退历史默认值。
  function defaultDirectExitId() {
    const list = Array.isArray(state.exits) ? state.exits : [];
    const direct = list.find(item => item && item.id && item.mode === 'direct');
    return direct ? direct.id : 'oracle_sg';
  }

  // 出口展示兜底：接口未返回线路时仍能给出可读名称，避免把内部 ID 直接暴露给用户。
  const EXIT_FALLBACK_META = {
    oracle_sg: { name: '甲骨文新加坡直出', short: '新加坡直出' },
    home_att: { name: '美国 AT&T 家宽', short: 'AT&T 家宽' },
    vmrack_us: { name: 'VMRACK L2 美国', short: 'VMRACK L2' },
    vmrack_l3: { name: 'VMRACK L3 美国', short: 'VMRACK L3' },
    jiaren_us: { name: '家人云美国出口', short: '家人云出口' }
  };
  // 出口名称统一出口：智能分流不再沿用后端旧工程名，避免界面出现内部术语。
  function exitDisplayName(ex) {
    if (!ex) return '';
    if (ex.id === 'auto') return '智能分流';
    return String(ex.name || ex.short_name || ex.id || '').trim();
  }
  // 出口短名：顶栏与按钮统一展示口径，VMRACK 统一标注线路代号。
  function exitDisplayShortName(ex) {
    if (!ex) return '';
    if (ex.id === 'auto') return '智能';
    if (ex.id === 'vmrack_us') return 'VMRACK L2';
    if (ex.id === 'vmrack_l3') return 'VMRACK L3';
    return String(ex.short_name || ex.name || ex.id || '').replace(/\s*原生$/, '').trim();
  }
  // 探针健康态：只有明确 ok===true 才算正常，未返回探针时保持中性待测。
  function exitProbeState(ex) {
    const pr = ex && ex.probe;
    if (!pr || typeof pr.ok !== 'boolean') return 'pending';
    return pr.ok ? 'ok' : 'err';
  }
  function exitProbeDotClass(ex) {
    const status = exitProbeState(ex);
    return 'live-dot' + (status === 'ok' ? ' is-ok' : status === 'err' ? ' is-err' : '');
  }
  function exitProbeText(ex) {
    const pr = (ex && ex.probe) || {};
    const status = exitProbeState(ex);
    if (status === 'pending') return '待检测';
    if (status === 'err') return `探测异常（${pr.error || '不可达'}）`;
    const parts = [];
    if (pr.ip) parts.push(pr.ip);
    if (pr.loc) parts.push(pr.loc);
    if (pr.latency_ms !== undefined && pr.latency_ms !== null && Number.isFinite(Number(pr.latency_ms))) {
      parts.push(`${pr.latency_ms} ms`);
    }
    return parts.join(' · ') || '在线';
  }
  function exitFallbackLabel(id, short = false) {
    const meta = EXIT_FALLBACK_META[id];
    if (meta) return short ? meta.short : meta.name;
    return id || '';
  }
  // 路由到本机/内网中转的渠道路由判定：这些地址走本机直连，不再套代理链路。
  function exitBaseHost(url) {
    const match = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]+@)?(\[[^\]]+\]|[^:/?#]+)/i.exec(String(url || '').trim());
    return match ? match[1].toLowerCase().replace(/^\[|\]$/g, '') : '';
  }
  function isDirectGatewayHost(host) {
    return ['127.0.0.1', 'localhost', '::1', 'example.com', 'api.example.com'].includes(host) || host.endsWith('.example.com');
  }
  // 合并账号固定出口策略：兼容直接策略对象与 { exit_policy: {...} } 包装，缺失字段不覆盖旧值。
  function mergeAccountExitPolicy(engine, source) {
    const engineId = String(engine || '').trim();
    const raw = source && typeof source === 'object' ? source : null;
    const policy = raw && raw.exit_policy && typeof raw.exit_policy === 'object' ? raw.exit_policy : raw;
    if (!engineId || !policy || Array.isArray(policy)) return state.accountExitPolicies?.[engineId] || {};
    const known = ['enabled', 'allow_bind', 'capacity', 'usage', 'group', 'site_aware', 'pool_order', 'exclude', 'candidates'];
    const next = {...(state.accountExitPolicies?.[engineId] || {})};
    for (const key of known) if (policy[key] !== undefined) next[key] = policy[key];
    // 少数旧响应把占用计数放在分组外层，与 exit_policy 同级。
    if (next.usage === undefined && raw !== policy) {
      const usage = raw.exit_usage ?? raw.usage;
      if (usage && typeof usage === 'object' && !Array.isArray(usage)) next.usage = {...usage};
    }
    (state.accountExitPolicies ||= {})[engineId] = next;
    return next;
  }
  // 统一解析真实生效出口：本机直连 > 渠道/网关出口 > 账号固定出口 > 临时出口 > 引擎默认。
  function resolveEffectiveExitInfo(engineId, exitChoice, accountOverride) {
    const engine = String(engineId === undefined || engineId === null ? (state.selectedEngine || '') : engineId).trim();
    const rawChoice = exitChoice === undefined || exitChoice === null ? state.selectedExit : exitChoice;
    const choice = String(rawChoice || '').trim() || 'auto';
    const exits = Array.isArray(state.exits) ? state.exits : [];
    const byId = new Map(exits.filter(ex => ex && ex.id).map(ex => [ex.id, ex]));
    const directId = typeof defaultDirectExitId === 'function' ? defaultDirectExitId() : 'oracle_sg';
    const concrete = value => {
      const id = String(value || '').trim();
      if (!id || id === 'auto') return '';
      if (id === 'direct') return directId;
      const row = byId.get(id);
      if (row && row.mode === 'auto') return '';
      return id;
    };
    // 固定接管态元数据：本机网关 / 渠道默认 / 账号固定出口会屏蔽本对话临时出口。
    const buildInfo = (id, reason, lockScope = null) => {
      const exitId = id || directId;
      const exit = byId.get(exitId) || null;
      const name = exit ? exitDisplayName(exit) : exitFallbackLabel(exitId);
      const shortName = exit ? exitDisplayShortName(exit) : exitFallbackLabel(exitId, true);
      const mode = exit ? exit.mode : (exitId === directId ? 'direct' : '');
      const scope = lockScope === 'local_gateway' || lockScope === 'channel' || lockScope === 'account' ? lockScope : null;
      const lockHint = scope === 'local_gateway'
        ? '由本机网关直连接管，无法临时切线'
        : scope === 'channel'
          ? '由当前渠道默认出口接管，请前往设置 → 模型渠道修改'
          : scope === 'account'
            ? '由当前账号固定出口接管，请前往设置 → 账号管理修改'
            : '';
      return {
        id: exitId,
        exit,
        name,
        shortName,
        short_name: shortName,
        reason,
        mode,
        isDirect: mode === 'direct' || exitId === directId,
        locked: Boolean(scope),
        lockScope: scope,
        lockHint
      };
    };
    // 账号取当前显式固定账号，否则取该工具当前活跃账号。
    let account = String(accountOverride || '').trim();
    if (!account && engine) {
      if (engine === state.selectedEngine && state.selectedAccountMode === 'fixed' && state.selectedAccount) {
        account = String(state.selectedAccount).trim();
      } else if (typeof engineGroup === 'function') {
        account = String(engineGroup(engine)?.active || '').trim();
      }
    }
    const engines = Array.isArray(state.engines) ? state.engines : [];
    // 引擎元数据也可能携带策略；先合并，供账号固定出口的原因展示与设置面板共用。
    mergeAccountExitPolicy(engine, engines.find(row => row.id === engine)?.account_exit_policy
      || engines.find(row => row.id === engine)?.exit_policy);
    const binding = engine ? (typeof gatewayAccountBinding === 'function'
      ? gatewayAccountBinding(engine, account)
      : (state.gatewayBindings?.[engine]?.[account] ||
        engines.find(row => row.id === engine && row.gateway_binding?.account_id === account)?.gateway_binding)) : null;
    const isCustomEngine = engine.startsWith('custom_');
    const providers = Array.isArray(state.customProviders) ? state.customProviders : [];
    const provider = binding?.provider_id
      ? providers.find(row => row.id === binding.provider_id) || null
      : (isCustomEngine ? providers.find(row => row.id === engine) || null : null);
    const channel = (binding || provider) ? {
      source: binding?.source || provider?.source || '',
      base_url: binding?.base_url || provider?.base_url || '',
      default_exit: provider?.default_exit || binding?.default_exit || ''
    } : null;
    const host = exitBaseHost(channel?.base_url || '');
    const baseUrl = String(channel?.base_url || '').trim();
    const configuredLocal = (Array.isArray(state.localGateways) ? state.localGateways : [])
      .some(row => row && String(row.url || '').trim() && String(row.url || '').trim() === baseUrl);
    const trimSlash = value => String(value || '').trim().replace(/\/+$/, '');
    const normalizedBaseUrl = trimSlash(baseUrl);
    // 后端自动发现的 Magpie 真实本机端口可能动态漂移，同样视为本机网关直连。
    const discoveredMagpieLocal = [state.gatewayDiscover?.magpie?.local_url,
      state.gatewayDiscover?.plugin_config?.magpie_url, state.gatewayPluginConfig?.magpie_url]
      .some(url => {
        const localUrl = trimSlash(url);
        return Boolean(localUrl && normalizedBaseUrl && localUrl === normalizedBaseUrl);
      });
    const trustedLoopback = /^http:\/\/(?:127\.0\.0\.1:(?:3425|3430|8080))(?:[/?#]|$)/i.test(baseUrl)
      || discoveredMagpieLocal;
    // a) 命中本机网关：固定走默认直连出口。
    if (channel && (channel.source === 'local_gateway' || configuredLocal || trustedLoopback)) {
      return buildInfo(directId, '本机网关直连', 'local_gateway');
    }
    // b) 渠道/网关绑定出口优先于账号固定出口。
    if (channel) {
      const channelDefault = concrete(channel.default_exit);
      const directHost = isDirectGatewayHost(host);
      const channelRow = channelDefault ? byId.get(channelDefault) : null;
      const forcedProxy = Boolean(channelRow && channelRow.mode && channelRow.mode !== 'direct' && channelRow.mode !== 'auto');
      if (directHost && !forcedProxy) return buildInfo(directId, '跟随渠道默认', 'channel');
      if (channelDefault) return buildInfo(channelDefault, '跟随渠道默认', 'channel');
      if (engine === 'custom_openai_official') {
        const hasVmrack = byId.has('vmrack_us') || !byId.size;
        return buildInfo(hasVmrack ? 'vmrack_us' : directId, '跟随渠道默认', 'channel');
      }
      if (isCustomEngine) return buildInfo(directId, '跟随渠道默认', 'channel');
    }
    // c) 未绑定渠道时，任意引擎按策略/账号行复用固定出口；渠道出口绝不被账号出口覆盖。
    if (!channel) {
      const grp = typeof engineGroup === 'function' ? engineGroup(engine) : state.engineAccounts?.[engine];
      const acctRow = (grp?.items || []).find(item => item && item.id === account) || null;
      // 任意引擎的账号行均可携带固定出口；旧 fixed_exit_id 与行内策略继续兼容。
      const policy = mergeAccountExitPolicy(engine, acctRow?.exit_policy);
      const pinnedExit = concrete(acctRow?.exit_id || acctRow?.fixed_exit_id);
      if (pinnedExit) {
        const capacity = Number(policy.capacity) > 0 ? `（单 IP ≤ ${Number(policy.capacity)} 防风控）` : '（防风控）';
        return buildInfo(pinnedExit, `账号固定出口${capacity}`, 'account');
      }
    }
    // d) 未固定出口时，才允许本对话临时出口覆盖引擎默认出口。
    const chosen = concrete(choice);
    if (chosen) return buildInfo(chosen, '本对话临时指定');
    // e) OpenAI 官方 API 未指定出口时默认走 VMRACK 美国。
    if (engine === 'custom_openai_official') {
      const hasVmrack = byId.has('vmrack_us') || !byId.size;
      return buildInfo(hasVmrack ? 'vmrack_us' : directId, '智能分流');
    }
    // f) 其余自动模式：跟随当前工具默认出口。
    const spec = engines.find(row => row.id === engine) ||
      (typeof coworkEngineSpecs === 'function' ? coworkEngineSpecs().find(row => row.id === engine) : null) ||
      (typeof getEngineSpec === 'function' ? getEngineSpec(engine) : null);
    mergeAccountExitPolicy(engine, spec?.account_exit_policy || spec?.exit_policy);
    const defaultExit = concrete(spec?.default_exit) || directId;
    return buildInfo(defaultExit, '智能分流');
  }

  // 本地只保存用量汇总接口的公开快照；恢复后先显示，再异步核对。
  const usageStorageKey = 'tailai:usage:v1';
  try {
    const obj = JSON.parse(localStorage.getItem(usageStorageKey));
    if (obj && typeof obj === 'object') {
      // 兼容省略顶层 usage 的新快照与旧双副本快照，恢复后强制两别名同引用。
      if (!obj.usage && obj.analytics) obj.usage = obj.analytics;
      if (!obj.analytics && obj.usage) obj.analytics = obj.usage;
      if (obj.analytics && obj.usage && obj.analytics !== obj.usage) obj.usage = obj.analytics;
    }
    if (obj && Array.isArray(obj.quotas) && obj.analytics && typeof obj.analytics === 'object' && !Array.isArray(obj.analytics)) {
      state.usageCache = obj;
      const restoredDays = Number(obj.analytics?.days || obj.usage?.days);
      if ([7, 30].includes(restoredDays)) state.usageDays = restoredDays;
      const selectedDays = Number(obj.selected_days);
      if ([7, 30].includes(selectedDays)) {
        state.usageDays = selectedDays;
        const archived = obj.analytics_by_days?.[String(state.usageDays)];
        // 仅当归档为有效同档对象时，才把主统计对齐到用户上次选择的窗口。
        if (archived && typeof archived === 'object' && !Array.isArray(archived)
          && Number(archived.days) === Number(state.usageDays)) {
          obj.analytics = obj.usage = archived;
        }
      }
      state.usageStale = true;
      state.usageAnalyticsStale = true;
    }
  } catch (_) {}

  let prefsSaveTimer = null;
  // 待提交到服务端的严格增量表：只记录本次用户真正改过的键，绝不携带全量快照。
  const pendingRemotePrefs = {};
  // 正在发送中的键：记录 { seq, value }，收尾时按序号清理，并保护在途键不被旧快照回滚。
  const inFlightRemotePrefs = {};
  let remotePrefsSeq = 0;
  let toastTimer = null;
  // 需要按键浅合并的普通对象型偏好：一端只提交单个引擎时保留其它引擎记录。
  const MERGE_PREF_KEYS = ['subagent_models', 'engine_models', 'account_locks', 'subagent_account_locks'];
  // 锁表键：本地合入后立即剔除空值（解锁即时生效），待发表仍保留 '' 让后端删除对应键。
  const ACCOUNT_LOCK_KEYS = ['account_locks', 'subagent_account_locks'];

  function mergePrefObject(key, value) {
    const merged = Object.assign({}, (state.uiPrefs && state.uiPrefs[key]) || {}, value || {});
    if (!ACCOUNT_LOCK_KEYS.includes(key)) return merged;
    // 锁表空值代表解锁意图：本地合并后立即剔除，保证界面解锁即时生效。
    for (const engine of Object.keys(merged)) {
      const account = merged[engine];
      if (account === '' || account === null || account === undefined) delete merged[engine];
    }
    return merged;
  }

  function flushRemotePrefs() {
    prefsSaveTimer = null;
    const payload = {};
    for (const key of Object.keys(pendingRemotePrefs)) payload[key] = pendingRemotePrefs[key];
    const keys = Object.keys(payload);
    if (!keys.length) return;
    const seq = ++remotePrefsSeq;
    // 先把本批键标记为发送中再清空待发表；发送期间的新改动会重新进入待发表。
    for (const key of keys) {
      const previous = inFlightRemotePrefs[key];
      let value = payload[key];
      // 对象型偏好保留本次在途的合并结果，避免并发批次只带着后一批的引擎条目。
      if (MERGE_PREF_KEYS.includes(key) && previous && previous.value && typeof previous.value === 'object') {
        value = Object.assign({}, previous.value, value);
      }
      inFlightRemotePrefs[key] = { seq, value };
      delete pendingRemotePrefs[key];
    }
    apiFetch('/api/ui-prefs', {method:'POST', body:JSON.stringify(payload)}).then(res => {
      // 先清理本次请求的在途记录，再收敛服务端归一化值；新批次在途记录不被误删。
      for (const key of keys) if (inFlightRemotePrefs[key]?.seq === seq) delete inFlightRemotePrefs[key];
      // 服务端可能返回归一化后的偏好；合并时仍会保护待发键不被旧快照回滚。
      if (res && res.ui_prefs && typeof res.ui_prefs === 'object' && typeof applyRemoteUiPrefs === 'function') {
        applyRemoteUiPrefs(res.ui_prefs);
      }
    }).catch(() => {
      for (const key of keys) if (inFlightRemotePrefs[key]?.seq === seq) delete inFlightRemotePrefs[key];
    });
  }

  function saveUiPrefs(patch = {}, syncRemote = true) {
    const source = patch && typeof patch === 'object' ? patch : {};
    const keys = Object.keys(source).filter(key => source[key] !== undefined);
    // 先在本地落盘：对象型偏好按键浅合并，其余字段直接合入 state.uiPrefs。
    for (const key of keys) {
      if (MERGE_PREF_KEYS.includes(key) && source[key] && typeof source[key] === 'object') {
        state.uiPrefs[key] = mergePrefObject(key, source[key]);
      } else {
        state.uiPrefs[key] = source[key];
      }
    }
    // 旧调用方只提交隐藏开关时，显式映射到新模式；远端增量仍保留调用方原有键。
    if (Object.hasOwn(source, 'hide_thinking') && !Object.hasOwn(source, 'thinking_display')) {
      state.uiPrefs.thinking_display = source.hide_thinking === true ? 'hidden' : 'auto';
    }
    syncThinkingPrefs();
    try {
      localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify(state.uiPrefs));
    } catch (_) {}
    if (!syncRemote || !keys.length) return;
    // 只把本次实际改动的键写入待发增量表；对象型字段同样按键浅合并。
    // 锁表不剔除空串：本地 state 已即时删除该引擎键，待发表仍保留 '' 让后端按引擎删除锁定。
    for (const key of keys) {
      if (MERGE_PREF_KEYS.includes(key) && source[key] && typeof source[key] === 'object') {
        pendingRemotePrefs[key] = Object.assign({}, pendingRemotePrefs[key] || {}, source[key]);
      } else {
        pendingRemotePrefs[key] = source[key];
      }
      if (sidebarSyncKeys.includes(key)) localSidebarEdits.add(key);
    }
    if (prefsSaveTimer) clearTimeout(prefsSaveTimer);
    prefsSaveTimer = setTimeout(flushRemotePrefs, 320);
  }

  // 推荐设置等安全表单专用：绕过防抖，等待服务端确认后再报告成功。
  // remove_keys 转换为后端已有的 null 删除语义；响应缺失 ui_prefs 或 HTTP 失败均如实返回。
  async function saveUiPrefsNow(patch = {}, options = {}) {
    const source = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
    const removeKeys = [...new Set([...(Array.isArray(options?.remove_keys) ? options.remove_keys : []),
      ...(Array.isArray(options?.removeKeys) ? options.removeKeys : [])])].filter(key => typeof key === 'string' && key);
    const payload = Object.assign({}, source);
    for (const key of Object.keys(payload)) {
      if (MERGE_PREF_KEYS.includes(key) && payload[key] && typeof payload[key] === 'object') {
        payload[key] = Object.assign({}, pendingRemotePrefs[key] || {}, source[key] || {});
      }
      delete pendingRemotePrefs[key];
    }
    for (const key of removeKeys) { payload[key] = null; delete pendingRemotePrefs[key]; }
    if (prefsSaveTimer) { clearTimeout(prefsSaveTimer); prefsSaveTimer = null; }
    try {
      // 先提交本地快照；失败时仍保留用户输入，下一次重试可再次提交。
      saveUiPrefs(payload, false);
      const data = await apiFetch('/api/ui-prefs', {method:'POST', body:JSON.stringify(payload), silent:true});
      const prefs = data && data.ui_prefs;
      if (!data || data.ok === false || !prefs || typeof prefs !== 'object' || Array.isArray(prefs)) {
        throw new Error(data?.detail || data?.error || '服务端未返回有效的偏好确认');
      }
      for (const key of Object.keys(payload)) {
        if (MERGE_PREF_KEYS.includes(key) && prefs[key] && typeof prefs[key] === 'object') {
          state.uiPrefs[key] = Object.assign({}, state.uiPrefs[key] || {}, prefs[key]);
        } else if (Object.hasOwn(prefs, key)) state.uiPrefs[key] = prefs[key];
        else if (payload[key] === null) delete state.uiPrefs[key];
      }
      if (typeof applyRemoteUiPrefs === 'function') applyRemoteUiPrefs(prefs);
      try { localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify(state.uiPrefs)); } catch (_) {}
      return {ok:true, prefs, error:''};
    } catch (error) {
      return {ok:false, prefs:state.uiPrefs, error:error?.message || String(error || '偏好保存失败')};
    }
  }

  function mainAccountOptions(mode=state.selectedAccountMode, account=state.selectedAccount) {
    if (mode === 'fixed' && account) return {account_mode:'fixed',account};
    return mode === 'auto' ? {account_mode:'auto',account:''} : {};
  }

  function rememberModelChoice(syncThread=true, syncGlobalMode=false) {
    normalizeEffort();
    const eng = state.selectedEngine || 'agy';
    const mod = state.selectedModel || '';
    const eff = state.selectedEffort || '';
    const policy = mainAccountOptions();
    const rec = [
      { engine: eng, model: mod, effort: eff, ...policy },
      ...(state.uiPrefs.recent_models || []).filter((r) => !(r.engine === eng && (r.model || '') === mod && (r.effort || '') === eff && (r.account_mode || '') === (policy.account_mode || '') && (r.account || '') === (policy.account || '')))
    ].slice(0, 5);
    const inExistingSession = Boolean(state.activeThreadId || state.activePcSessionId);
    saveUiPrefs({
      last_engine: eng,
      last_account_mode: policy.account_mode || '', last_account: policy.account || '',
      last_model: mod,
      last_effort: eff,
      last_exit: state.selectedExit || 'auto',
      // 历史会话中选模、发消息或切出口不应以该会话的局部模式覆盖全局默认执行模式；
      // 仅在显式切换模式或处于空白新对话画布时同步 last_permission_mode。
      ...((syncGlobalMode || !inExistingSession) ? { last_permission_mode: state.permissionMode || 'auto' } : {}),
      last_workspace_dir: state.workspaceDir || '',
      // 只提交本次改动的单个引擎，由 saveUiPrefs 在本地与远端分别按键浅合并。
      engine_models: { [eng]: { model: mod, effort: eff, ...policy } },
      recent_models: rec
    });
    if (!syncThread) return;
    const choice = {preferred_engine: eng, preferred_model: mod, preferred_effort: eff,
      ...(policy.account_mode ? {preferred_account_mode:policy.account_mode,preferred_account:policy.account} : {}),
      preferred_exit: state.selectedExit || 'auto', permission_mode: state.permissionMode || 'auto'};
    if (state.activePcSessionId) pcChoices.set(state.activePcSessionId, choice);
    else if (state.activeThreadId) saveThreadChoice(state.activeThreadId, choice);
  }

  const pcChoices = new Map(), pendingChoices = new Map();
  const threadChoiceRetryAt = new Map();
  function acceptsThreadChoice(row,choice) {
    return ['preferred_account_mode','subagent_override'].every(key=>!Object.hasOwn(choice,key) || Object.hasOwn(row || {},key));
  }
  function overlayThreadChoice(thread,remote,canRetry=false) {
    const tid=thread.id, cached=state.unsyncedThreadChoices[tid], pending=pendingChoices.get(tid);
    if(cached && !pending && canRetry && acceptsThreadChoice(remote,cached) && Date.now()>=(threadChoiceRetryAt.get(tid)||0)){
      threadChoiceRetryAt.set(tid,Date.now()+5000);
      void saveThreadChoice(tid,cached);
    }
    return Object.assign(thread,cached,pending?.choice);
  }
  function saveThreadChoice(id, choice) {
    const previous = pendingChoices.get(id);
    if (state.activeThread?.id === id) Object.assign(state.activeThread, choice);
    const row = state.threads.find(t => t.id === id);
    if (row) Object.assign(row, choice);
    // 使用响应中的会话字段确认版本。旧排空槽的 200 只能证明请求已到达。
    const write = async () => {
      const cached=state.unsyncedThreadChoices[id];
      const patch={...cached,...choice};
      const localOverride=state.threadSubagentOverrides?.[id];
      let supported=false;
      try{
        const result=await apiFetch(`/api/threads/${encodeURIComponent(id)}`, {method:'PATCH',body:JSON.stringify(patch)});
        supported=acceptsThreadChoice(result?.thread,patch);
      }catch(_){}
      if(supported){
        delete state.unsyncedThreadChoices[id];
        threadChoiceRetryAt.delete(id);
        if(Object.hasOwn(patch,'subagent_override') && Object.hasOwn(state.threadSubagentOverrides || {},id)
            && state.threadSubagentOverrides[id]===localOverride && JSON.stringify(localOverride)===JSON.stringify(patch.subagent_override)){
          delete state.threadSubagentOverrides[id];
          saveThreadSubagentOverrides(state.threadSubagentOverrides);
        }
      }else{
        state.unsyncedThreadChoices[id]=patch;
        if(!cached && state.activeThreadId===id)showToast('当前选择已暂存，等待同步到云端');
      }
      saveThreadSubagentOverrides(state.unsyncedThreadChoices,UNSYNCED_THREAD_CHOICE_KEY);
      return supported;
    };
    const entry={choice:{...previous?.choice,...choice}};
    entry.done=(previous ? previous.done.then(write) : write()).finally(()=>{
      if(pendingChoices.get(id)===entry)pendingChoices.delete(id);
    });
    pendingChoices.set(id,entry);
    return entry.done;
  }

  const isNativeCli = row => Boolean(row?.id && !row.is_custom && !row.id.startsWith('custom_'));
  // 仅展示本机实际已安装的 CLI（单测或旧数据缺省 installed 字段时默认视为已安装）。
  const isInstalledCli = row => row?.installed !== false;
  const nativeCliEngines = () => state.engines.filter(row => isNativeCli(row) && isInstalledCli(row));
  const isLegacyProvider = id => String(id || '').startsWith('custom_');
  const legacyProviderName = id => state.customProviders.find(row => row.id === id)?.name || '旧 API 渠道';

  function legacyCliTarget(providerId) {
    const matches = nativeCliEngines().flatMap(({id: engine}) =>
      Object.entries(state.gatewayBindings?.[engine] || {}).flatMap(([account, binding]) =>
        binding.provider_id === providerId ? [{engine, account}] : []));
    return matches.find(({engine, account}) => engineGroup(engine).active === account) || matches[0];
  }

  function restoreCliChoice(engine, model='', effort='', notify=false) {
    // 冷启动快照可能早于原生引擎就绪，先恢复已启用的扩展执行器。
    if (String(engine || '').startsWith('ext:')) {
      const extension = (Array.isArray(state.discoveredEngines) ? state.discoveredEngines : []).find((row) =>
        row && row.enabled !== false && (row.engine_id === engine || 'ext:' + row.id === engine));
      if (extension) {
        const modelRows = Array.isArray(extension.models) ? extension.models : extension.preset_models;
        const models = (Array.isArray(modelRows) ? modelRows : []).map((row) =>
          typeof row === 'string' ? {id: row, label: row} : row).filter((row) => row && (row.id || row.model || row.name));
        const match = models.find((row) => [row.id, row.model, row.name, row.label].includes(model));
        const defaultModel = extension.default_model || models[0]?.id || models[0]?.model || models[0]?.name || '';
        const allowedEfforts = Array.isArray(extension.efforts) ? extension.efforts : match?.efforts;
        const restoredEffort = Array.isArray(allowedEfforts) && allowedEfforts.length && !allowedEfforts.includes(effort) ? '' : effort;
        return {engine, model:match?.id || match?.model || match?.name || defaultModel, effort:restoredEffort};
      }
    }
    const engines = nativeCliEngines();
    // 扩展已停用或缓存缺失时必须落到原生核心引擎，不能把失效 ext:* 直接交给执行器。
    if (!engines.length) return {engine: isLegacyProvider(engine) || String(engine || '').startsWith('ext:') ? 'codex' : engine, model:'', effort:''};
    const legacy = isLegacyProvider(engine), target = legacy && legacyCliTarget(engine);
    const spec = engines.find(row => row.id === (legacy ? target?.engine : engine));
    if (!spec) {
      const fallback = engines.find(row => row.logged_in && row.installed !== false) || engines[0];
      if (legacy && notify) showToast('旧渠道尚未挂载，请前往设置 → 模型与账号挂给 CLI', 3500);
      return {engine: fallback.id, model:fallback.default_model || '', effort:''};
    }
    if (!legacy) return {engine:spec.id, model, effort};
    const match = target.account === engineGroup(spec.id).active &&
      spec.preset_models?.find(row => row.id === model || row.label === model);
    if (notify && target.account !== engineGroup(spec.id).active)
      showToast('已切至 '+cleanEngineTitle(spec.id)+'，可在选模中切换到 '+accountName(spec.id,target.account), 3500);
    return {engine:spec.id, model:match?.id || spec.default_model || '', effort:match ? effort : ''};
  }

  function restoreComposerChoice(engine, model, effort, notify=false, accountMode='', account='') {
    const selected = restoreCliChoice(engine, model, effort, notify);
    state.selectedAccountMode = selected.engine === engine ? accountMode || '' : '';
    state.selectedAccount = state.selectedAccountMode === 'fixed' ? account || '' : '';
    state.selectedEngine = selected.engine;
    state.selectedModel = stableDroidModel(selected.engine, state.selectedAccount || engineGroup(selected.engine).active, selected.model);
    state.selectedEffort = selected.effort;
  }

  function chooseEngine(id) {
    if (state.selectedEngine === id || !nativeCliEngines().some(row => row.id === id)) return;
    const saved = state.uiPrefs.engine_models?.[id];
    restoreComposerChoice(id, saved?.model, saved?.effort, false, saved?.account_mode, saved?.account);
    rememberModelChoice();
    syncControlsUI();
  }

  function applyLastUsedModelPrefs(syncRemote = true) {
    const p = state.uiPrefs;
    const last = p.last_engine || state.selectedEngine;
    if (state.engines.length) {
      // 冷启动用本地旧缓存预渲染时不能弹误导 toast，也不能在 bootstrap 前回写服务端。
      restoreComposerChoice(last, p.last_model, p.last_effort, syncRemote, p.last_account_mode, p.last_account);
      if (isLegacyProvider(last)) saveUiPrefs({last_engine:state.selectedEngine,last_model:state.selectedModel,last_effort:state.selectedEffort}, syncRemote);
    }
    if (p.last_exit) state.selectedExit = p.last_exit;
    if (p.last_permission_mode) state.permissionMode = p.last_permission_mode;
    if (p.default_subagent) state.defaultSubagent = p.default_subagent;
  }

  // 子代理相关字段清单：用于同步与变更检测。
  const SUBAGENT_SYNC_KEYS = [
    'default_subagent', 'default_subagent_model', 'default_subagent_effort', 'default_subagent_account',
    ...SUBAGENT_RUNTIME_KEYS, 'delegate_max_parallel', 'subagent_account_concurrency_floor', 'min_usable_credits', 'min_usable_credits_by_channel', 'subagent_lock_wait_sec',
    'subagent_account_max_concurrency',
    'subagent_models', 'subagent_escalate_effort', 'agy_native_orchestrator',
    // 并行隔离写与冲突裁决偏好同样纳入快照，远端变更后触发浮层与胶囊重绘。
    'subagent_isolation_mode', 'subagent_conflict_policy',
    // 账号锁表变化同样影响胶囊与浮层摘要，纳入快照以触发安全重绘。
    'account_locks', 'subagent_account_locks'
  ];

  function subagentPrefSnapshot() {
    return JSON.stringify([state.defaultSubagent, ...SUBAGENT_SYNC_KEYS.map(key => state.uiPrefs[key])]);
  }

  // 非 bootstrap 路径的侧栏偏好合并：仅同步本地没有待发/在途改动的键。
  function mergeRemoteSidebarPrefs(rp, isProtected) {
    const blocked = key => isProtected(key);
    const group = rp.sidebar_group_by;
    if (sidebarChoice(sidebarGroups, group) && !blocked('sidebar_group_by') && !blocked('sidebar_mode')) {
      Object.assign(state.uiPrefs, sidebarGroupPatch(group));
    }
    const merge = (key, valid, clean = value => value) => {
      if (!blocked(key) && valid(rp[key])) state.uiPrefs[key] = clean(rp[key]);
    };
    merge('sidebar_sort_by', value => sidebarChoice(sidebarSorts, value));
    merge('sidebar_archived_only', value => typeof value === 'boolean');
    merge('sidebar_manual_order', Array.isArray, value => sidebarIdList(value, 200, 160));
    merge('archived_threads', Array.isArray, value => sidebarIdList(value, 300, 64));
    merge('auto_title_enabled', value => typeof value === 'boolean');
    merge('auto_title_engine', value => typeof value === 'string');
    merge('auto_title_model', value => typeof value === 'string');
    // 自动标题渠道优先级：仅接受字符串数组，供引擎下拉按用户顺序排序。
    merge('auto_title_priority', Array.isArray, value => value.filter(key => typeof key === 'string' && key.trim()).slice(0, 32));
    // 非首屏推送同样同步该偏好，但尊重本地待发或在途改动。
    if (typeof rp.auto_switch_account === 'boolean' && !blocked('auto_switch_account')) {
      state.uiPrefs.auto_switch_account = rp.auto_switch_account;
    }
    // 设置 V2 实验开关：远端布尔值同步，同样尊重本地待发或在途改动。
    if (typeof rp.lab_settings_v2 === 'boolean' && !blocked('lab_settings_v2')) {
      state.uiPrefs.lab_settings_v2 = rp.lab_settings_v2;
    }
    // 积分制优先消耗即将到期账号偏好：同样尊重本地待发或在途改动。
    if (typeof rp.prefer_expiring_credits === 'boolean' && !blocked('prefer_expiring_credits')) {
      state.uiPrefs.prefer_expiring_credits = rp.prefer_expiring_credits;
    }
    // 付费模型最低可用积分偏好：显式 0 表示关闭水线，同步时不得按默认 20 覆盖。
    if (rp.min_usable_credits !== undefined && !blocked('min_usable_credits')) {
      state.uiPrefs.min_usable_credits = normalizeMinUsableCredits(rp.min_usable_credits);
    }
    // 分渠道最低可用积分水线：本地待发/在途改动优先，远端值统一归一化为完整四渠道映射。
    if ((rp.min_usable_credits_by_channel !== undefined || rp.min_usable_credits !== undefined)
      && !blocked('min_usable_credits_by_channel')) {
      state.uiPrefs.min_usable_credits_by_channel = normalizeMinUsableCreditsMap(
        rp.min_usable_credits_by_channel, rp.min_usable_credits);
    }
    // 单账号并发保底偏好：远端变更同样尊重本地待发或在途改动。
    if (rp.subagent_account_concurrency_floor !== undefined && !blocked('subagent_account_concurrency_floor')) {
      state.uiPrefs.subagent_account_concurrency_floor = subagentAccountConcurrencyFloor(rp.subagent_account_concurrency_floor);
    }
    if (Array.isArray(rp.hud_capsules) && !blocked('hud_capsules')) {
      state.uiPrefs.hud_capsules = cleanHudCapsules(rp.hud_capsules);
    }
    if (typeof rp.auto_translate_thinking === 'boolean' && !blocked('auto_translate_thinking')) {
      state.uiPrefs.auto_translate_thinking = rp.auto_translate_thinking;
    }
    mergeThinkingDisplayPrefs(rp, blocked);
    mergeAgyAutoCompactPref(rp, blocked);
    mergeAutoCompactThresholdPref(rp, blocked);
  }

  // 读取某个对象型偏好在途值（发送中）与待发值（防抖期内），用于三段式叠加。
  function inFlightPrefValue(key) {
    const entry = inFlightRemotePrefs[key];
    return entry && entry.value && typeof entry.value === 'object' ? entry.value : null;
  }

  // 统一的远端偏好合并入口：bootstrap 首屏与非 bootstrap（WS 推送/切回前台）共用。
  function applyRemoteUiPrefs(rp, { fromBootstrap = false } = {}) {
    if (!rp || typeof rp !== 'object' || Array.isArray(rp)) return;
    // 待发（防抖期内）或在途（POST 传输中）的键都视为本地最新值，禁止被旧快照回滚。
    const isLocalProtected = key => Object.hasOwn(pendingRemotePrefs, key) || Object.hasOwn(inFlightRemotePrefs, key);
    const beforeSubagent = subagentPrefSnapshot();
    const beforeAgyCompact = state.uiPrefs.agy_auto_compact_tokens;
    const beforeAutoCompactPct = state.uiPrefs.auto_compact_threshold_pct;
    let themeAppearanceChanged = false;
    // 主题偏好仅在后端确实下发对应键时对齐；本地待发/在途选择仍优先，避免旧快照回滚。
    if (Object.hasOwn(rp, 'theme_preset') && !isLocalProtected('theme_preset')) {
      state.uiPrefs.theme_preset = normalizeThemePreset(rp.theme_preset);
      if (typeof applyThemePreset === 'function') applyThemePreset(state.uiPrefs.theme_preset, {persist: false, present: false});
      themeAppearanceChanged = true;
    }
    if (Object.hasOwn(rp, 'accent_color') && !isLocalProtected('accent_color')) {
      state.uiPrefs.accent_color = normalizeAccentColor(rp.accent_color);
      if (typeof applyAccentColor === 'function') applyAccentColor(state.uiPrefs.accent_color, {persist: false, present: false});
      themeAppearanceChanged = true;
    }
    // 设置 V2 实验开关：仅在远端显式下发布尔值且本地无待发/在途改动时同步。
    if (typeof rp.lab_settings_v2 === 'boolean' && !isLocalProtected('lab_settings_v2')) {
      state.uiPrefs.lab_settings_v2 = rp.lab_settings_v2;
    }

    // 子代理全套字段：本地待发/在途的新值优先。
    if (rp.default_subagent && !isLocalProtected('default_subagent')) {
      state.defaultSubagent = state.uiPrefs.default_subagent = rp.default_subagent;
    }
    for (const key of ['default_subagent_model', 'default_subagent_effort', 'default_subagent_account']) {
      if (key in rp && !isLocalProtected(key)) state.uiPrefs[key] = rp[key];
    }
    // 远端快照缺少运行参数即表示已恢复出厂默认，本地同步清空为跟随默认。
    for (const key of SUBAGENT_RUNTIME_KEYS) {
      if (!isLocalProtected(key)) state.uiPrefs[key] = Number.isInteger(rp[key]) ? rp[key] : null;
    }
    if ('delegate_max_parallel' in rp && !isLocalProtected('delegate_max_parallel')) {
      state.uiPrefs.delegate_max_parallel = delegateMaxParallel(rp.delegate_max_parallel);
    }
    // 付费模型最低可用积分同样纳入实时同步，本地待发/在途值优先，显式 0 表示关闭水线不得被默认值覆盖。
    if ('min_usable_credits' in rp && !isLocalProtected('min_usable_credits')) {
      state.uiPrefs.min_usable_credits = normalizeMinUsableCredits(rp.min_usable_credits);
    }
    // 分渠道最低可用积分水线：本地待发/在途优先，远端快照统一归一化为完整四渠道映射。
    if (('min_usable_credits_by_channel' in rp || 'min_usable_credits' in rp) && !isLocalProtected('min_usable_credits_by_channel')) {
      state.uiPrefs.min_usable_credits_by_channel = normalizeMinUsableCreditsMap(
        rp.min_usable_credits_by_channel, rp.min_usable_credits);
    }
    // 单账号并发保底同样纳入实时同步，本地待发/在途值优先，远端值统一归一化到 1~8 路。
    if ('subagent_account_concurrency_floor' in rp && !isLocalProtected('subagent_account_concurrency_floor')) {
      state.uiPrefs.subagent_account_concurrency_floor = subagentAccountConcurrencyFloor(rp.subagent_account_concurrency_floor);
    }
    if ('subagent_lock_wait_sec' in rp && !isLocalProtected('subagent_lock_wait_sec')) {
      state.uiPrefs.subagent_lock_wait_sec = subagentLockWait(rp.subagent_lock_wait_sec);
    }
    if ('subagent_account_max_concurrency' in rp && !isLocalProtected('subagent_account_max_concurrency')) {
      state.uiPrefs.subagent_account_max_concurrency = subagentAccountConcurrency(rp.subagent_account_max_concurrency);
    }
    // 隔离模式与裁决策略只接受后端约定枚举，非法值统一归一化回默认。
    if ('subagent_isolation_mode' in rp && !isLocalProtected('subagent_isolation_mode')) {
      state.uiPrefs.subagent_isolation_mode = subagentIsolationMode(rp.subagent_isolation_mode);
    }
    if ('subagent_conflict_policy' in rp && !isLocalProtected('subagent_conflict_policy')) {
      state.uiPrefs.subagent_conflict_policy = subagentConflictPolicy(rp.subagent_conflict_policy);
    }
    if ('subagent_models' in rp && rp.subagent_models && typeof rp.subagent_models === 'object') {
      // 三段式叠加：服务端基准 → 在途值 → 待发值；bootstrap 首屏不再保留服务端已删除的本地旧引擎。
      const base = fromBootstrap
        ? Object.assign({}, rp.subagent_models)
        : Object.assign({}, state.uiPrefs.subagent_models || {}, rp.subagent_models);
      state.uiPrefs.subagent_models = Object.assign({}, base,
        inFlightPrefValue('subagent_models') || {}, pendingRemotePrefs.subagent_models || {});
    }
    // 账号锁表按引擎粒度合并：本地没有待发/在途改动时完全以服务端为准（空对象代表另一端已解锁）；
    // 有本地意图时保留本端待发/在途的引擎键（含空串解锁），其余引擎键跟随远端。
    for (const key of ACCOUNT_LOCK_KEYS) {
      const remote = rp[key];
      if (!remote || typeof remote !== 'object' || Array.isArray(remote)) continue;
      if (!isLocalProtected(key)) {
        state.uiPrefs[key] = cleanLockMap(remote);
        continue;
      }
      const pending = pendingRemotePrefs[key] || {}, flight = inFlightPrefValue(key) || {};
      const merged = cleanLockMap(remote);
      for (const engine of new Set([...Object.keys(flight), ...Object.keys(pending)])) {
        // 待发值比在途值更新，同一引擎以 pending 为准；空串表示本端要解锁，直接从本地删除。
        const raw = Object.hasOwn(pending, engine) ? pending[engine] : flight[engine];
        const account = typeof raw === 'string' ? raw.trim() : '';
        if (account) merged[engine] = account;
        else delete merged[engine];
      }
      state.uiPrefs[key] = cleanLockMap(merged);
    }
    for (const key of ['subagent_escalate_effort', 'agy_native_orchestrator']) {
      if (key in rp && !isLocalProtected(key)) state.uiPrefs[key] = rp[key] !== false;
    }
    const subagentChanged = subagentPrefSnapshot() !== beforeSubagent;

    if (fromBootstrap) {
      // 完整保留原 loadBootstrap 的合并语义，确保既有单测兼容。
      mergeSidebarPrefs(rp);
      if (!state.uiPrefs.last_engine && rp.last_engine) {
        state.uiPrefs.last_engine = rp.last_engine;
        state.uiPrefs.last_account_mode = rp.last_account_mode || '';
        state.uiPrefs.last_account = rp.last_account || '';
        state.uiPrefs.last_model = rp.last_model || '';
        state.uiPrefs.last_effort = rp.last_effort || '';
        state.uiPrefs.last_exit = rp.last_exit || state.uiPrefs.last_exit;
        state.uiPrefs.last_permission_mode = rp.last_permission_mode || state.uiPrefs.last_permission_mode;
      }
      if (!state.uiPrefs.last_workspace_dir && rp.last_workspace_dir) {
        state.uiPrefs.last_workspace_dir = rp.last_workspace_dir;
      }
      if (rp.engine_models && typeof rp.engine_models === 'object') {
        state.uiPrefs.engine_models = Object.assign({}, rp.engine_models, state.uiPrefs.engine_models || {},
          inFlightPrefValue('engine_models') || {}, pendingRemotePrefs.engine_models || {});
      }
      if (!state.uiPrefs.recent_models.length && Array.isArray(rp.recent_models)) {
        state.uiPrefs.recent_models = rp.recent_models;
      }
      if (Array.isArray(rp.sidebar_folders) && rp.sidebar_folders.length) {
        const mergedFolders = [...state.uiPrefs.sidebar_folders];
        for (const fp of rp.sidebar_folders) {
          if (!mergedFolders.some(x => normWsPath(x) === normWsPath(fp))) mergedFolders.push(fp);
        }
        state.uiPrefs.sidebar_folders = mergedFolders;
      }
      if (!state.uiPrefs.collapsed_folders.length && Array.isArray(rp.collapsed_folders)) {
        state.uiPrefs.collapsed_folders = rp.collapsed_folders;
      }
      if (localStorage.getItem(UI_PREFS_STORAGE_KEY) === null) mergeThinkingDisplayPrefs(rp);
      const missingPrefs = {};
      for (const key of drawerPrefKeys) {
        if (typeof rp[key] === 'boolean') state.uiPrefs[key] = rp[key];
        else if (initPrefs[key] === true) missingPrefs[key] = true;
      }
      if (Object.keys(missingPrefs).length) {
        apiFetch('/api/ui-prefs', {method:'POST', body:JSON.stringify(missingPrefs), silent:true}).catch(() => {});
      }
      if (themeAppearanceChanged && typeof refreshThemePresentation === 'function') refreshThemePresentation();
      saveUiPrefs({}, false);
      return;
    }

    // 非 bootstrap：同步无冲突的跨端偏好，但不粗暴覆盖用户当前聊天对话的模型选择。
    const beforeShowLocalGateways = state.uiPrefs.show_local_gateways === true;
    mergeRemoteSidebarPrefs(rp, isLocalProtected);
    for (const key of drawerPrefKeys) {
      if (!isLocalProtected(key) && typeof rp[key] === 'boolean') state.uiPrefs[key] = rp[key];
    }
    const showLocalGatewaysChanged = beforeShowLocalGateways !== (state.uiPrefs.show_local_gateways === true);
    if (showLocalGatewaysChanged) {
      state.usageStale = true;
      // 关闭且没有已导入网关时，同步清除旧快照，避免本地缓存让网关区域闪现。
      if (state.uiPrefs.show_local_gateways !== true && state.usageCache &&
          typeof hasImportedGatewayProvider === 'function' && !hasImportedGatewayProvider()) {
        state.usageCache = {...state.usageCache, gateways: null};
        try { if (typeof persistUsageSnapshot === 'function') persistUsageSnapshot(); } catch (_) {}
      }
      // 无 DOM 单测环境直接跳过视图刷新；有 DOM 时仅重绘当前可见页面。
      try {
        if (typeof document !== 'undefined' && typeof $ === 'function') {
          if (!$('sheetOverlay')?.hidden && !$('accountPanel') && $('settingsPane')?.dataset.tab === 'auth' && typeof openSettingsSheet === 'function') {
            openSettingsSheet('auth');
          } else if (typeof usageVisible === 'function' && usageVisible() && typeof redrawUsageView === 'function') {
            redrawUsageView();
          }
        }
      } catch (_) {}
    }
    mergeThinkingDisplayPrefs(rp, isLocalProtected);
    if (rp.engine_models && typeof rp.engine_models === 'object') {
      state.uiPrefs.engine_models = Object.assign({}, state.uiPrefs.engine_models || {}, rp.engine_models,
        inFlightPrefValue('engine_models') || {}, pendingRemotePrefs.engine_models || {});
    }
    // 仅持久化到本地，绝不触发 POST，避免远端推送与回写形成回环。
    if (themeAppearanceChanged && typeof refreshThemePresentation === 'function') refreshThemePresentation();
    saveUiPrefs({}, false);
    if (beforeAgyCompact !== state.uiPrefs.agy_auto_compact_tokens
      || beforeAutoCompactPct !== state.uiPrefs.auto_compact_threshold_pct) {
      // 远端档位变化只刷新本地视图，不再回写服务端形成同步回环。
      try { if (typeof updateConversationMeters === 'function') updateConversationMeters(); } catch (_) {}
      try { if (typeof refreshOpenContextMeter === 'function') refreshOpenContextMeter(); } catch (_) {}
      try { if (typeof refreshAutoCompactControls === 'function') refreshAutoCompactControls(); } catch (_) {}
    }
    if (subagentChanged) {
      // 无 DOM 的单测环境中安全降级：同步模式胶囊与浮层内容。
      try { if (typeof syncModeChip === 'function') syncModeChip(); } catch (_) {}
      try { if (typeof renderModePopover === 'function') renderModePopover(); } catch (_) {}
      // 子代理相关偏好被远端改动时，打开中的用量页同步刷新「子代理在用」标识。
      try { if (typeof usageVisible === "function" && usageVisible() && typeof redrawUsageView === "function") redrawUsageView(); } catch (_) {}
    }
  }

  function normWsPath(p) {
    return String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  }

  function showToast(msg, durationMs=1700) {
    const el = $('uxToast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, durationMs);
  }

  async function copyTextSafe(text) {
    const str = String(text || '');
    if (!str) return false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {
        await navigator.clipboard.writeText(str);
        return true;
      }
    } catch (_) {}
    try {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', 'readonly');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, str.length);
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) return true;
    } catch (_) {}
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(str);
        return true;
      }
    } catch (_) {}
    return false;
  }

  function extractInlineThink(rawContent, rawThinking) {
    let body = String(rawContent || '');
    let think = String(rawThinking || '');
    const stripped = body.replace(/^\s+/, '');
    const low = stripped.toLowerCase();
    if (low.length > 0 && low.length < 7 && '<think>'.startsWith(low)) {
      return { content: '', thinking: think };
    }
    if (low.startsWith('<think>')) {
      const endIdx = low.indexOf('</think>');
      let inl = '';
      if (endIdx === -1) {
        inl = stripped.slice(7).replace(/^\r?\n/, '');
        body = '';
      } else {
        inl = stripped.slice(7, endIdx).trim();
        body = stripped.slice(endIdx + 8).replace(/^\r?\n/, '');
      }
      if (inl && !think.includes(inl)) {
        think = think ? `${think}\n${inl}` : inl;
      }
    }
    return { content: body, thinking: think };
  }

  // 轮次有效终态：与后端 inbox_core.effective_turn_outcome 对齐，纯读取、不读时钟也不改入参。
  // 优先级：显式异常 > 看门狗 > 计划异常 > 待输入/确认 > 完成；只有 done 且无异常才是有效完成。
  function effectiveTurnOutcome(msg, thread) {
    const message = msg && typeof msg === 'object' && !Array.isArray(msg) ? msg : null;
    const threadContext = thread && typeof thread === 'object' && !Array.isArray(thread) ? thread : null;
    // 侧栏/文件夹只有 thread 摘要时，last_status 等字段必须作为消息源读取。
    const source = message || threadContext || {};
    const ctx = threadContext || {};
    const text = value => String(value ?? '').trim().toLowerCase();
    const flag = value => typeof value === 'string' ? ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase()) : Boolean(value);
    const decode = value => {
      if (typeof value !== 'string') return value;
      try { return JSON.parse(value); } catch (_) { return null; }
    };
    const result = (outcome, reason) => ({
      outcome, reason,
      isEffectiveDone: outcome === 'completed',
      isInterrupted: outcome === 'interrupted',
      isFailed: outcome === 'failed',
      isAwaitingInput: outcome === 'awaiting_input',
    });
    const unanswered = value => {
      const resolved = new Set(['answered', 'resolved', 'closed', 'skipped', 'cancelled', 'canceled']);
      if (Array.isArray(value)) return value.some(item => {
        if (!item || typeof item !== 'object') return Boolean(item);
        return !resolved.has(text(item.status)) && !flag(item.answered) && !flag(item.resolved);
      });
      if (!value || typeof value !== 'object') return false;
      return !resolved.has(text(value.status)) && !flag(value.answered) && !flag(value.resolved);
    };
    const hasQuestion = value => {
      const count = Number(value?.pending_question_count);
      return unanswered(value?.pending_question) || Number.isFinite(count) && count > 0;
    };
    const status = text(source.status) || text(ctx.status) || text(source.last_status) || text(ctx.last_status);
    const statuses = new Set([text(source.status), text(ctx.status), text(source.last_status), text(ctx.last_status)].filter(Boolean));
    const failedStatuses = new Set(['error', 'failed']);
    const interruptedStatuses = new Set(['interrupted', 'stopped', 'cancelled', 'canceled']);
    const pendingQuestion = hasQuestion(ctx) || hasQuestion(source);
    const awaitingInput = flag(ctx.awaiting_input) || flag(source.awaiting_input) || status === 'awaiting_input';
    const inboxKinds = [text(ctx.inbox_kind), text(source.inbox_kind)];
    const inboxKind = inboxKinds.includes('interrupted') ? 'interrupted' : (inboxKinds.find(Boolean) || '');
    const error = String(source.error_text || ctx.error_text || '').trim();
    if (interruptedStatuses.has(status)) return result('interrupted', 'status_interrupted');
    if (failedStatuses.has(status)) return result('failed', 'status_failed');
    if ([...statuses].some(value => interruptedStatuses.has(value))) return result('interrupted', 'status_interrupted');
    if (inboxKind === 'interrupted') return result('interrupted', 'inbox_kind');
    if (error || [...statuses].some(value => failedStatuses.has(value)) || Number(ctx.unread_done) === 2 || Number(source.unread_done) === 2) {
      return result('interrupted', /中断|停止|取消|终止|中止|abort(?:ed)?|cancel(?:led|ed)|interrupt(?:ed)?|terminat(?:ed|ion)|stopped/i.test(error)
        ? 'interruption_error' : error ? 'error_text' : [...statuses].some(value => failedStatuses.has(value)) ? 'previous_status_failed' : 'unread_interrupted');
    }
    // 仅成功态允许从看门狗、存储计划与确认问句推导异常，避免运行中帧提前结束。
    if (status === 'done') {
      const watchdogState = text(source.silence_watchdog_state) || text(decode(source.stage_metrics)?.silence_watchdog?.state)
        || text(ctx.silence_watchdog_state) || text(decode(ctx.stage_metrics)?.silence_watchdog?.state);
      if (watchdogState === 'auto_ended') return result('interrupted', 'watchdog_auto_ended');
      const planState = raw => {
        const tools = decode(raw);
        if (!Array.isArray(tools)) return null;
        let steps = null;
        for (const tool of tools) {
          if (!tool || typeof tool !== 'object') continue;
          const names = ['name', 'tool_name', 'tool', 'title', 'kind'].map(key => text(tool[key]).replace(/^tool:/, ''));
          let detail = null;
          for (const key of ['detail', 'output']) {
            const payload = decode(tool[key]);
            if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
              const list = payload.steps ?? payload.todos;
              if (Array.isArray(list)) { detail = list; break; }
            }
          }
          if (detail && (names.some(name => ['plan', 'update_plan', 'update_steps', 'update_focus', 'todowrite'].includes(name)) || names.some(name => name))) steps = detail;
        }
        if (!steps) return null;
        const states = new Set(steps.map(step => text(step && typeof step === 'object' ? step.status : step)).filter(Boolean));
        if (states.has('failed')) return 'failed';
        if ([...states].some(value => ['pending', 'in_progress'].includes(value))) return 'unfinished';
        return states.size && [...states].every(value => ['done', 'completed', 'skipped'].includes(value)) ? 'complete' : null;
      };
      // stored_plans 是后端契约主源；旧/精简前端消息回退 tool_events，判定规则保持一致。
      const storedPlan = planState(source.stored_plans) || (source !== ctx ? planState(ctx.stored_plans) : null);
      const plan = storedPlan || planState(source.tool_events) || (source !== ctx ? planState(ctx.tool_events) : null);
      if (plan === 'failed') return result('interrupted', 'plan_failed');
      if (plan === 'unfinished') return result('interrupted', 'plan_unfinished');
    }
    if (pendingQuestion || awaitingInput || inboxKind === 'needs_confirm') return result('awaiting_input', 'awaiting_input');
    if (status === 'done') {
      const tail = String(source.content_tail || source.content || ctx.last_preview || '').replace(/\*\*|__|`+/g, '').trim().slice(-480);
      const sentences = tail.slice(-260).match(/[^。！？?!\n]+[。！？?!]?/g) || [];
      const final = sentences.at(-1)?.trim() || '';
      const ask = sentences.slice(-2).some(line => /^(?:请(?:你|您)?确认|确认后(?:继续|执行)|请回复.{0,6}确认)|[?？]$/.test(line.trim())
        && !/不(?:该|必|用|再|需要).{0,8}(?:问|确认)|(?:之前|此前|刚才|曾经).{0,6}(?:问|提到)|^(?:示例|例如|原话)[：:]/.test(line.trim()));
      if (ask && !(/审查结论[：:]\s*通过/.test(tail) && !/[?？]$/.test(final))) return result('awaiting_input', 'confirmation_question');
      return result('completed', 'completed');
    }
    if (['running', 'streaming', 'pending', 'queued', 'starting'].includes(status) || flag(ctx.running)) return result('pending', 'running');
    return result('pending', 'not_terminal');
  }

  // 提问生命周期公共原语：只处理普通对象，不访问 DOM、网络或全局会话状态。
  const RESOLVED_QUESTION_STATUSES = new Set(['answered', 'resolved', 'closed', 'skipped', 'cancelled', 'canceled']);
  function hasUnansweredQuestion(source) {
    if (!source || typeof source !== 'object') return false;
    const pending = source.pending_question;
    const resolved = item => item && typeof item === 'object'
      && (RESOLVED_QUESTION_STATUSES.has(String(item.status || '').trim().toLowerCase()) || questionStateFlag(item.answered) || questionStateFlag(item.resolved));
    const active = Array.isArray(pending) ? pending.some(item => !resolved(item)) : Boolean(pending) && !resolved(pending);
    return active || Number(source.pending_question_count) > 0;
  }
  function questionStateFlag(value) {
    return typeof value === 'string' ? ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase()) : Boolean(value);
  }
  function questionIdentityKey(pending, threadId = '') {
    const id = pending?.id ?? pending?.question_id;
    const identity = id ?? pending?.tool_id ?? pending?.message_id;
    return identity == null || identity === '' ? '' : `${threadId ?? ''}\0${String(identity)}`;
  }
  function activePendingQuestion(source) {
    const pending = source?.pending_question;
    if (Array.isArray(pending)) return pending.find(item => item && typeof item === 'object'
      && !RESOLVED_QUESTION_STATUSES.has(String(item.status || '').trim().toLowerCase())
      && !questionStateFlag(item.answered) && !questionStateFlag(item.resolved)) || null;
    if (!pending || typeof pending !== 'object' || RESOLVED_QUESTION_STATUSES.has(String(pending.status || '').trim().toLowerCase())
      || questionStateFlag(pending.answered) || questionStateFlag(pending.resolved)) return null;
    return pending;
  }
  function questionStateFromThread(source) {
    const pending = activePendingQuestion(source);
    return {
      awaiting_input: Boolean(pending || questionStateFlag(source?.awaiting_input)),
      pending_question: pending,
      pending_question_count: Number(source?.pending_question_count ?? pending?.questions?.length ?? (pending ? 1 : 0)) || 0,
      pending_question_mode: source?.pending_question_mode ?? pending?.mode ?? null,
    };
  }
  // 跨槽快照字段保留：缺字段不等于关闭；精简快照沿用旧载荷；显式关闭同步清空计数与模式。
  function applyThreadQuestionState(prev, update, {preserveWhenMissing = false} = {}) {
    if (!update || typeof update !== 'object') return {...prev};
    const hasFields = Object.hasOwn(update, 'awaiting_input') || Object.hasOwn(update, 'pending_question');
    if (preserveWhenMissing && !hasFields && (prev?.awaiting_input || prev?.pending_question)) return {...prev, ...update};
    const nextPending = activePendingQuestion(update);
    if (nextPending || questionStateFlag(update.awaiting_input)) {
      const pending = nextPending || prev?.pending_question || null;
      return {...prev, ...update, ...questionStateFromThread({...update, pending_question: pending})};
    }
    return {...prev, ...update, awaiting_input: false, pending_question: null, pending_question_count: 0, pending_question_mode: null};
  }
  function findQuestionOwnerMessage(messages, pending) {
    const list = Array.isArray(messages) ? messages : [];
    const hasMessageId = pending?.message_id != null && String(pending.message_id) !== '';
    const hasToolId = pending?.tool_id != null && String(pending.tool_id) !== '';
    // 新问题带显式归属时必须精确命中，不能回退到上一问的旧 assistant。
    if (hasMessageId) return list.find(item => item?.role === 'assistant' && String(item.id) === String(pending.message_id)) || null;
    if (hasToolId) return list.find(item => item?.role === 'assistant' && (item.tool_events || []).some(tool => String(tool?.id) === String(pending.tool_id))) || null;
    if (list[list.length - 1]?.role === 'assistant') return list[list.length - 1];
    return list.findLast(item => item?.role === 'assistant' && item.status === 'streaming') || null;
  }
  function resolveQuestionResolution(pending, {action, payload, answeredAt} = {}) {
    const actionKind = ['skip', 'skipped', 'decline', 'cancel', 'cancelled'].includes(String(action || '').toLowerCase()) ? 'skip' : 'answer';
    return {
      question_id: pending.id ?? pending.question_id ?? '',
      action: actionKind,
      answers: payload && typeof payload.answers === 'object' ? payload.answers : {},
      note: payload && typeof payload.note === 'string' ? payload.note : '',
      questions: Array.isArray(payload?.questions) ? payload.questions : (pending.questions || []),
      title: pending.title || pending.message || '',
      answered_at: answeredAt ?? Date.now() / 1000,
    };
  }
  function isQuestionToolEvent(tool) {
    return Boolean(tool && ['name', 'tool', 'title', 'kind'].some(field => /ask_?question|askuserquestion|request_?user_?input|requestuserinput|elicitation/i.test(String(tool[field] || ''))));
  }
  const FINISHED_QUESTION_STATUSES = new Set(['done', 'completed', 'success', 'cancelled', 'canceled', 'skipped']);
  function pendingQuestionIds(pending) {
    return new Set([pending?.id, pending?.question_id].map(value => String(value ?? '').trim()).filter(Boolean));
  }
  function questionSourceId(source, includeItemId = false) {
    return [source?.question_resolution?.question_id, source?.question_id, includeItemId ? source?.id : '']
      .map(value => String(value ?? '').trim()).find(Boolean) || '';
  }
  function questionToolCanCarryPending(tool, pending) {
    if (!isQuestionToolEvent(tool) || tool.question_resolution) return false;
    if (FINISHED_QUESTION_STATUSES.has(String(tool.status || '').trim().toLowerCase())) return false;
    const toolQuestionId = questionSourceId(tool), pendingIds = pendingQuestionIds(pending);
    return !toolQuestionId || !pendingIds.size || pendingIds.has(toolQuestionId);
  }
  function findPendingQuestionTool(tools, pending) {
    const list = Array.isArray(tools) ? tools : [], pendingToolId = String(pending?.tool_id ?? '').trim();
    if (pendingToolId) {
      const exact = list.find(item => String(item?.id ?? '').trim() === pendingToolId);
      if (questionToolCanCarryPending(exact, pending)) return exact;
    }
    return list.findLast(item => questionToolCanCarryPending(item, pending)) || null;
  }
  function questionTraceItemCanCarryPending(item, pending) {
    if (item?.kind !== 'question' || item.question_resolution) return false;
    if (FINISHED_QUESTION_STATUSES.has(String(item.status || '').trim().toLowerCase())) return false;
    const itemQuestionId = questionSourceId(item, true), pendingIds = pendingQuestionIds(pending);
    return !itemQuestionId || !pendingIds.size || pendingIds.has(itemQuestionId);
  }
  function applyQuestionResolutionToTrace(msg, pending, resolution) {
    const trace = msg?.stage_metrics?.trace_stream;
    if (!Array.isArray(trace)) return false;
    const pendingIds = pendingQuestionIds(pending), pendingToolId = String(pending?.tool_id ?? '').trim();
    const item = trace.find(entry => {
      if (entry?.kind !== 'question') return false;
      const entryQuestionId = questionSourceId(entry, true);
      if (entryQuestionId && pendingIds.size && !pendingIds.has(entryQuestionId)) return false;
      const byQuestionId = Boolean(entryQuestionId && pendingIds.has(entryQuestionId));
      const byToolId = Boolean(pendingToolId && String(entry.tool_id ?? '').trim() === pendingToolId);
      return (byQuestionId || byToolId) && (byQuestionId || questionTraceItemCanCarryPending(entry, pending));
    });
    if (!item) return false;
    item.status = resolution.action === 'skip' ? 'skipped' : 'answered';
    if (!item.question_resolution) item.question_resolution = resolution;
    return true;
  }
  // 工具/轨迹/兜底项共用同一回写入口，保留消息既有字段与旧题快照，避免多轮提问泄漏。
  function applyQuestionResolutionToMessage(msg, pending, resolution) {
    if (!msg || !pending) return false;
    const tool = findPendingQuestionTool(msg.tool_events, pending);
    const traceUpdated = applyQuestionResolutionToTrace(msg, pending, resolution);
    if (tool) {
      tool.question_resolution = resolution;
      if (tool.status === 'running') tool.status = resolution.action === 'skip' ? 'cancelled' : 'done';
    } else if (!traceUpdated) {
      const answeredList = Array.isArray(msg._inlineAnsweredQuestions) ? msg._inlineAnsweredQuestions : (msg._inlineAnsweredQuestions = []);
      const key = questionIdentityKey(resolution);
      const duplicate = answeredList.some(item => questionIdentityKey(item?.question_resolution) === key);
      if (!duplicate) answeredList.push({kind: 'question', tool_id: pending.tool_id ?? '', question_resolution: resolution});
    }
    return true;
  }

  const $ = (id) => document.getElementById(id);

  // 引擎图标白名单独立于 UI 图标字典，确保 plus/bell 等名称不会被误判为引擎图标。
  const ENGINE_ICONS = Object.freeze({
    agy: ICONS.agy, codex: ICONS.codex, claude: ICONS.claude, kimi: ICONS.kimi,
    glm: ICONS.glm, muse: ICONS.muse, workbuddy: ICONS.workbuddy,
    workbuddy_intl: ICONS.workbuddy_intl, droid: ICONS.droid, deepseek: ICONS.deepseek,
    pi: ICONS.pi, openclaw: ICONS.openclaw, qoder: ICONS.qoder, builtin_agent: ICONS.builtin_agent,
    qwen: ICONS.qwen, opencode: ICONS.opencode, goose: ICONS.goose, gemini: ICONS.gemini,
    'cursor-agent': ICONS['cursor-agent'], copilot: ICONS.copilot, aider: ICONS.aider,
    hermes: ICONS.hermes, auggie: ICONS.auggie, vibe: ICONS.vibe, amp: ICONS.amp,
    cline: ICONS.cline, kiro: ICONS.kiro,
    devin: ICONS.devin, grok: ICONS.grok, minimax: ICONS.minimax,
    'gitlab-duo': ICONS['gitlab-duo'], junie: ICONS.junie, kilo: ICONS.kilo,
    trae: ICONS.trae, windsurf: ICONS.windsurf, roo: ICONS.roo,
    continue: ICONS.continue, cody: ICONS.cody, amazonq: ICONS.amazonq,
    zed: ICONS.zed, crush: ICONS.crush, ollama: ICONS.ollama
  });

  // ACP Registry 与行业常见命名统一映射到品牌图标；键名使用连字符，匹配时兼容下划线。
  const ENGINE_ICON_ALIASES = Object.freeze({
    'amp-acp': 'amp',
    'antigravity-acp': 'agy', antigravity: 'agy',
    'claude-acp': 'claude', 'claude-code': 'claude',
    'codex-acp': 'codex',
    'codebuddy-code': 'workbuddy', codebuddy: 'workbuddy',
    cursor: 'cursor-agent',
    'factory-droid': 'droid',
    'github-copilot-cli': 'copilot', 'github-copilot': 'copilot',
    'glm-acp-agent': 'glm',
    'grok-build': 'grok',
    'kimi-code': 'kimi',
    kilocode: 'kilo', 'kilo-code': 'kilo',
    'minimax-code': 'minimax',
    'mistral-vibe': 'vibe',
    'muse-code': 'muse',
    'opencode-v2': 'opencode',
    'pi-acp': 'pi',
    'q-cli': 'amazonq', 'amazon-q': 'amazonq',
    qodercli: 'qoder', 'qoder-cli': 'qoder',
    'qwen-code': 'qwen',
    'roo-code': 'roo',
    codeium: 'windsurf',
    'zed-agent': 'zed'
  });

  function engineIconVariants(key) {
    return [...new Set([key, key.replace(/-/g, '_'), key.replace(/_/g, '-')])];
  }

  function findHandDrawnEngineIcon(key) {
    const lookup = candidate => {
      if (Object.prototype.hasOwnProperty.call(ENGINE_ICONS, candidate)) return ENGINE_ICONS[candidate];
      if (!Object.prototype.hasOwnProperty.call(ENGINE_ICON_ALIASES, candidate)) return '';
      return ENGINE_ICONS[ENGINE_ICON_ALIASES[candidate]] || '';
    };
    for (const candidate of engineIconVariants(key)) {
      const icon = lookup(candidate);
      if (icon) return icon;
    }
    // 未登记的组合式 ID 可逐级剥离常见尾缀，如 kiro-cli、nova-acp-cli。
    let stem = key;
    while (true) {
      const next = stem.replace(/-(?:acp|cli|agent|code)$/, '');
      if (next === stem) break;
      stem = next;
    }
    if (stem !== key) {
      for (const candidate of engineIconVariants(stem)) {
        const icon = lookup(candidate);
        if (icon) return icon;
      }
    }
    return '';
  }

  function normalizeEngineId(eid) {
    if (typeof eid !== 'string') return '';
    return eid.trim().toLowerCase().replace(/^(?:ext|acp):/, '');
  }

  // 明暗主题均保持高对比的精选色板；FNV-1a 哈希让同一引擎跨刷新获得同一配色。
  const FALLBACK_ENGINE_COLORS = Object.freeze([
    '#0369a1', '#7c3aed', '#c2410c', '#0f766e', '#be185d', '#4d7c0f',
    '#a16207', '#4338ca', '#b91c1c', '#0e7490', '#6d28d9', '#047857',
    '#a21caf', '#9f1239', '#1d4ed8', '#3f6212'
  ]);
  const fallbackEngineIconCache = new Map();

  function buildFallbackEngineIcon(engineId) {
    const key = normalizeEngineId(engineId);
    if (!key) return ICONS.custom;
    const cached = fallbackEngineIconCache.get(key);
    if (cached) return cached;
    // 仅截取 ASCII 字母数字作为缩写词，绝不把原始 ID 插入 SVG，避免 HTML/属性注入。
    const words = key.split(/[^a-z0-9]+/).filter(Boolean);
    const initials = words.length ? words.slice(0, 2).map(word => word[0].toUpperCase()).join('') : '?';
    let hash = 0x811c9dc5;
    for (let i = 0; i < key.length; i++) {
      hash ^= key.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    const color = FALLBACK_ENGINE_COLORS[hash % FALLBACK_ENGINE_COLORS.length];
    const shape = (hash >>> 8) % 4;
    // 不同哈希位选择外框，避免颜色与外框索引同步变化而产生固定组合。
    const shapes = [
      '<rect x="3.5" y="3.5" width="17" height="17" rx="4"/>',
      '<circle cx="12" cy="12" r="9"/>',
      '<path d="m12 2.8 8 4.6v9.2l-8 4.6-8-4.6V7.4z"/>',
      '<polygon points="8 3 16 3 21 8 21 16 16 21 8 21 3 16 3 8"/>'
    ];
    // 内联描边优先于侧栏 .pc-row-ic svg 的 currentColor 规则，保证动态外框显示哈希选中的颜色和线宽。
    const svg = '<svg viewBox="0 0 24 24" fill="none" stroke="' + color + '" stroke-width="1.9" style="stroke:' + color + ';stroke-width:1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + shapes[shape]
      + '<text x="12" y="12.4" text-anchor="middle" dominant-baseline="central" fill="' + color
      + '" stroke="none" font-family="ui-sans-serif,system-ui,-apple-system,sans-serif" font-size="'
      + (initials.length > 1 ? '9.5' : '12') + '" font-weight="700">' + initials + '</text></svg>';
    // 限制异常大量唯一 ID 的缓存体积，超限后整体清空，不影响任何既有图标的确定性。
    if (fallbackEngineIconCache.size >= 512) fallbackEngineIconCache.clear();
    fallbackEngineIconCache.set(key, svg);
    return svg;
  }

  function iconForEngine(eid) {
    const key = normalizeEngineId(eid);
    if (!key) return ICONS.custom;
    // 顺序：完整品牌 ID → ACP/CLI 别名 → 常见尾缀剥离；最后才生成动态徽标。
    return findHandDrawnEngineIcon(key) || buildFallbackEngineIcon(key);
  }

  // Token 数量格式化：万亿(T) / 十亿(B) / 百万(M) / 千(k)
  function fmtTokens(n) {
    const v = Number(n || 0);
    if (v >= 1_000_000_000_000) return (v / 1_000_000_000_000).toFixed(2) + 'T';
    if (v >= 1_000_000_000) return (v / 1_000_000_000).toFixed(2) + 'B';
    if (v >= 1_000_000) return (v / 1_000_000).toFixed(2) + 'M';
    if (v >= 1_000) return (v / 1_000).toFixed(1) + 'k';
    return String(v);
  }

  // 窗口展示用：去掉无意义的尾零（如 1.00B -> 1B、272.0k -> 272k）
  function fmtWindowTokens(n) {
    return fmtTokens(n).replace(/(\.\d*?[1-9])0+(?=[kMBT])|\.0+(?=[kMBT])/, '$1');
  }

  function fmtBytes(b) {
    const v = Number(b || 0);
    if (v >= 1073741824) return (v / 1073741824).toFixed(2) + ' GB';
    if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB';
    if (v >= 1024) return (v / 1024).toFixed(1) + ' KB';
    return v + ' B';
  }

  function fmtUsd(u) {
    const v = Number(u || 0);
    if (v <= 0) return '$0.00';
    if (v < 0.01) return '$' + v.toFixed(4);
    return '$' + v.toFixed(2);
  }

  const quotaClock = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });

  function quotaTimestamp(raw) {
    const text = String(raw ?? '').trim();
    const n = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : NaN;
    const ms = Number.isFinite(n) ? (n < 1e11 ? n * 1000 : n)
      : /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text) ? Date.parse(text) : NaN;
    // 排除纪元占位值、无效时间以及超出日期范围的数字。
    return ms >= Date.UTC(2000, 0, 1) && Number.isFinite(new Date(ms).valueOf()) ? ms : null;
  }

  function fmtCreditExpiry(ms) {
    const hours = Math.ceil((ms - Date.now()) / 3600000);
    const left = hours <= 0 ? '已到期' : hours >= 24 ? `约 ${Math.floor(hours / 24)} 天后` : `约 ${hours} 小时后`;
    return `${quotaClock.format(ms)}（本地时间）· ${left}`;
  }

  // 多账号紧凑行用的短到期标签：24 小时内按小时，7 天内按天，更久显示月-日。
  function fmtShortCreditExpiry(ms) {
    const remain = ms - Date.now();
    if (!Number.isFinite(ms) || remain <= 0) return '';
    const hours = Math.ceil(remain / 3600000);
    if (hours < 24) return `约 ${hours}h`;
    if (remain <= 7 * 86400000) return `约 ${Math.ceil(remain / 86400000)}天`;
    const d = new Date(ms);
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function fmtResetTime(win, credits = false) {
    // 旧积分快照混用了到期和重置时间，没有区分字段时不能标为刷新。
    const legacy = credits && !Object.hasOwn(win, 'expires_at_iso');
    const ms = legacy ? null : quotaTimestamp(win.reset_at) ?? quotaTimestamp(win.reset_at_iso);
    let text = `下次刷新：${!legacy && win.reset_text || '暂未提供'}`;
    if (ms !== null) {
      const mins = Math.ceil((ms - Date.now()) / 60000);
      const left = mins >= 1440 ? `${Math.floor(mins / 1440)} 天 ${Math.floor(mins % 1440 / 60)} 小时`
        : mins >= 60 ? `${Math.floor(mins / 60)} 小时 ${mins % 60} 分` : `${mins} 分钟`;
      const clock = `${quotaClock.format(ms)}（本地时间）`;
      text = mins > 0 ? `下次刷新：${clock} · 约 ${left}后` : `上次记录的刷新时间：${clock} · 已到，请重新查询`;
    }
    const expiry = quotaTimestamp(win.expires_at_iso);
    if (credits && !legacy && ms === null && !win.reset_text) text = '';
    if (expiry !== null) text += `${text ? ' · ' : ''}积分到期：${fmtCreditExpiry(expiry)}`;
    return text;
  }

  const tokenEstimates = new Map();
  function estCharsToTokens(str) {
    const s = String(str || '');
    if (!s) return 0;
    if(tokenEstimates.has(s))return tokenEstimates.get(s);
    let asc = 0;
    for (let i = 0; i < s.length; i++) {
      if (s.charCodeAt(i) < 128) asc++;
    }
    const estimate=Math.max(1, Math.ceil(asc / 3.8 + (s.length - asc) / 1.6));
    if(s.length<=32768){tokenEstimates.set(s,estimate);if(tokenEstimates.size>256)tokenEstimates.delete(tokenEstimates.keys().next().value);}
    return estimate;
  }

  window.__tailaiHandleBack = function () {
    if (!$('lockOverlay').hidden) return false;
    if (quoteEditor) { finishQuoteEditor('cancel'); return true; }
    if (!$('imageOverlay').hidden) { closeImagePreview(); return true; }
    if (!$('selectionPopover').hidden) { $('selectionPopover').hidden=true; return true; }
    if (meterMenu) { closeMeter(true); return true; }
    if (modelMenu) { closeModelMenu(true); return true; }
    if (modeMenu) { closeModePopover(true); return true; }
    if (typeof closeSideFilter === 'function' && closeSideFilter(true)) return true;
    // 返回键关闭面板时走统一守卫，避免静默丢弃设置页未保存改动
    if (!$('sheetOverlay').hidden) {
      if (typeof resetUsageWorkbenchShell === 'function') resetUsageWorkbenchShell();
      const beforeClose = () => {
        window.CoworkPreviewBoard?.stopPreviewTimer?.();
        if (typeof stopImQrPolling === 'function') stopImQrPolling();
      };
      if (typeof requestCloseSheet === 'function') requestCloseSheet(beforeClose);
      else { beforeClose(); closeSheet(); }
      return true;
    }
    if (!$('ptyLoginMenu').hidden) { $('ptyLoginMenuBtn').click(); return true; }
    if (!$('ptyOverlay').hidden) {
      if (typeof hidePtyDrawer === 'function') hidePtyDrawer();
      else closePtyDrawer();
      return true;
    }
    if (side) { closeBranch(); return true; }
    if (state.uiPrefs.drawer_open && (!state.uiPrefs.drawer_pinned || window.innerWidth <= 1180)) { setOverview(false); return true; }
    if ($('sidebar').classList.contains('is-mobile-open')) { toggleMobileSidebar(false); return true; }
    return false;
  };

  function injectIcons(root = document) {
    root.querySelectorAll('[data-ic]').forEach((el) => {
      const k = el.getAttribute('data-ic');
      if (ICONS[k]) el.innerHTML = ICONS[k];
    });
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  const wrappedCode = new Set();
  // 代码块换行状态变化时递增，使 renderMarkdown 缓存不会复用旧换行类名。
  let markdownRenderRevision = 0;
  const codeLanguages = new Set('js javascript ts typescript jsx tsx py python sh bash zsh shell json yaml yml toml ini sql css html xml go rust c cpp java'.split(' '));
  const keywords = new Set('const let var if elif else for while in of do done then fi case switch return break continue class def function func fn async await import from export default try except catch finally throw new this true false null none public private static void int string struct package use impl match mut select insert update delete where join as into create table and or not'.split(' '));
  function highlightCode(raw,lang) {
    const token=(kind,value)=>`<span class="${kind}">${escapeHtml(value)}</span>`;
    if (/^(diff|patch)$/.test(lang)) return raw.split('\n').map(line=>{
      const kind=line.startsWith('@@')?'tok-meta':line.startsWith('+')?'diff-add':line.startsWith('-')?'diff-del':'';
      return kind?token(kind,line):escapeHtml(line);
    }).join('\n');
    if (!codeLanguages.has(lang)) return escapeHtml(raw);
    const comments=/^(py|python|sh|bash|zsh|shell|yaml|yml|toml|ini)$/.test(lang)?'#[^\\n]*':lang==='sql'?'--[^\\n]*|/\\*[\\s\\S]*?(?:\\*/|$)':/^(html|xml)$/.test(lang)?'<!--[\\s\\S]*?(?:-->|$)':'//[^\\n]*|/\\*[\\s\\S]*?(?:\\*/|$)';
    const lexer=new RegExp(`(${comments})|("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\x60(?:\\\\.|[^\x60\\\\])*\x60)|(${/\b\d+(?:\.\d+)?\b/.source})|([a-zA-Z_$][\\w$]*)`,'g');
    let html='',offset=0;
    for(const match of raw.matchAll(lexer)) {
      const [value,comment,string,number,word]=match;
      const kind=comment?'tok-com':string?'tok-str':number?'tok-num':keywords.has(word.toLowerCase())?'tok-kw':'';
      html+=escapeHtml(raw.slice(offset,match.index))+(kind?token(kind,value):escapeHtml(value));offset=match.index+value.length;
    }
    return html+escapeHtml(raw.slice(offset));
  }
  function mathNode(raw,tex,block=false,protect) {
    const tag=block?'div':'span';
    return `<${tag} class="math-tex${block?' is-block':''}" data-display="${block?'1':'0'}" data-tex="${protect?protect('tex',tex):escapeHtml(tex)}">${escapeHtml(raw)}</${tag}>`;
  }
  function webLink(url,label) {
    return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  }
  function bareLink(raw) {
    let url=raw.replace(/[，。；！）、,.;!?]+$/u,'');
    let excess=(url.match(/\)/g)||[]).length-(url.match(/\(/g)||[]).length;
    while(excess-->0 && url.endsWith(')'))url=url.slice(0,-1);
    return webLink(url,escapeHtml(url))+escapeHtml(raw.slice(url.length));
  }
  function formatText(raw) {
    return escapeHtml(raw).replace(/\*\*(.+?)\*\*|__(.+?)__/g,(_,a,b)=>`<strong>${a||b}</strong>`).replace(/\*([^*]+)\*|(?:^|\b)_([^_]+)_(?=\b|$)/g,(_,a,b)=>`<em>${a||b}</em>`).replace(/~~(.+?)~~/g,'<del>$1</del>');
  }
  const inlineCode=raw=>`<code class="inline-code">${escapeHtml(raw.slice(1,-1))}</code>`;
  const linkLabel=raw=>raw.split(/(`[^`]+`)/g).map(part=>part.startsWith('`')&&part.endsWith('`')?inlineCode(part):formatText(part)).join('');
  const wrapKey = key => JSON.stringify([state.activePcSessionId || state.activeThreadId,key]);
  // 带容量上限的 LRU Map 写入工具，防止长会话或高频切换时内存缓存无限增长。
  function setBoundedMap(map, key, value, maxSize) {
    if (map.has(key)) map.delete(key);
    else if (map.size >= maxSize) map.delete(map.keys().next().value);
    map.set(key, value);
    return value;
  }
  const highlightCache=new Map();
  function cachedHighlight(src,lang) {
    const key=JSON.stringify([lang,src]);
    if(highlightCache.has(key)){
      const hit=highlightCache.get(key);
      highlightCache.delete(key);
      highlightCache.set(key,hit);
      return hit;
    }
    const html=highlightCode(src,lang);
    if(src.length<=64000)setBoundedMap(highlightCache,key,html,200);
    return html;
  }
  // 流式尾段末尾尚未写完的 Markdown 结构暂不渲染：半截链接会以长地址原文多折出一行，
  // 只有 -、*、=、#、1. * 这类标记的末行会被临时解析成空列表或 setext 标题；
  // 补全后结构变矮，贴底跟随时整片内容随之下跳。终态整篇渲染不经过这里。
  function trimStreamTail(text){
    let out=String(text||'');
    const lineStart=out.lastIndexOf('\n')+1, last=out.slice(lineStart);
    if(/\S/.test(last)&&/^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$))*[-*+=_#>~\x60|: \t]*$/.test(last))out=out.slice(0,lineStart);
    return out.replace(/(!?)\[([^[\]\n]*)\]\([^)\n]*$/,(_,bang,label)=>bang?'':label);
  }
  function streamParts(body,id,previous) {
    const start=previous?.end||0, rest=body.slice(start);
    let boundary=0;
    const tokens=/^[ \t]*(`{3,})[^\n]*|`[^`\n]+`|\\\\|\\\$|\$\$|\\\[|\n[ \t]*\r?\n/gm;
    for(let token;(token=tokens.exec(rest));){
      if(token[1]){
        const close=new RegExp('^[ \\t]*`{'+token[1].length+',}[ \\t]*\\r?$','gm');close.lastIndex=tokens.lastIndex;
        if(!close.exec(rest))break;
        tokens.lastIndex=close.lastIndex;
      }else if(token[0]==='$$'||token[0]==='\\['){
        const end=rest.indexOf(token[0]==='$$'?'$$':'\\]',tokens.lastIndex+1);
        if(end<0)break;
        tokens.lastIndex=end+2;
      }else if(token[0][0]==='\n')boundary=tokens.lastIndex;
    }
    const options={codeIndex:previous?.codeIndex||0,imgIndex:previous?.imgIndex||0,seenImages:new Map(previous?.seenImages||[])};
    const added=boundary?renderMarkdown(rest.slice(0,boundary),id,options):'';
    // 尾部用副本试渲染（图片去重表同样用副本），返回的槽位只推进到已稳定前缀，避免下一段重复占号。
    const tail=renderMarkdown(trimStreamTail(rest.slice(boundary)),id,{...options,seenImages:new Map(options.seenImages)});
    return {end:start+boundary,codeIndex:options.codeIndex,imgIndex:options.imgIndex,seenImages:options.seenImages,stable:(previous?.stable||'')+added,added,tail};
  }
  let markdownEngine, markdownLoading, usedFallback=false;
  function ensureMarkdownEngine(){
    return markdownLoading ||= Promise.all([loadRichAsset('/static/vendor/markdown-it.min.js'),loadRichAsset('/static/vendor/purify.min.js')]).then(()=>{
      if(!usedFallback)return;
      usedFallback=false;
      state.messages.forEach((msg,index)=>{
        const card=cards.get(msg.id);
        if(card?.node.isConnected && msg.status!=='streaming' && !selectionProtects(card.node)){card.sig=null;updateCard(msg,index);}
      });
      // 引擎异步就绪后重渲染会改变卡片高度，自动跟随时补一次贴底。
      if (typeof scrollBottom === 'function') scrollBottom();
    }).catch(()=>{});
  }
  function codeCard(src,lang,msgId,index,highlight=true,protect){
    const rawKey=`cb_${msgId}_${index}`,key=escapeHtml(rawKey),wrapped=wrappedCode.has(wrapKey(rawKey));
    const diagram=lang==='mermaid',svg=lang==='svg'||/^\s*<svg\b[\s\S]*<\/svg>\s*$/i.test(src);
    const button=diagram?`<button class="copy-btn" data-toggle-mermaid="${key}">图表 / 源码</button>`:svg?`<button class="copy-btn" data-preview-svg="${key}" aria-expanded="false">预览</button>`:'';
    const stage=diagram?`<div class="mermaid-stage" data-mermaid-src="${protect?protect('mermaid-src',src):escapeHtml(src)}"></div>`:'';
    return `<div class="code-card${diagram?' mermaid-card':''}"><div class="code-head"><span>${escapeHtml(lang||'code')}</span><div>${button}<button class="copy-btn" data-wrap-code="${key}" aria-pressed="${wrapped}">换行</button><button class="copy-btn" data-copy-code="${key}">复制</button></div></div>${stage}<pre${wrapped?' class="is-wrapped"':''}><code id="${key}">${highlight?cachedHighlight(src,lang):escapeHtml(src)}</code></pre></div>`;
  }
  // —— 本地图片预览：把本地路径图片统一转成 /api/local-image 缩略图卡片 ——
  const mdImageExt=/\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)(?:[?#][^)\s]*)?$/i;
  const mdWinPath=/^(?:file:\/\/\/?)?([A-Za-z]:[\\/][^?#\s]+)$/i;
  function mdDecode(value){try{return decodeURIComponent(value);}catch(_){return null;}}
  function mdHasDotDot(target){return /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(target);}
  function mdBadChars(target){return /[\x00-\x1f\x7f]/.test(target);}
  function mdBasename(target){
    const name=String(target||'').replace(/[?#].*$/,'').replace(/\\/g,'/');
    return name.slice(name.lastIndexOf('/')+1)||'';
  }
  const mdExtensionlessFiles=new Set(['makefile','dockerfile','caddyfile','license','readme','changelog','procfile','vagrantfile','gemfile','rakefile','brewfile','justfile','taskfile']);
  // 无扩展名且非常见文件名的末段按目录处理；带 #L 或 :行号 的链接永远按文件处理。
  function isLikelyDirPath(rawPath){
    const value=String(rawPath||'');
    if(/#L\d+(?:-L?\d+)?/i.test(value)||/:\d+(?:-\d+)?$/.test(value))return false;
    const path=value.replace(/[?#].*$/,'').replace(/\\/g,'/');
    if(/\/$/.test(path))return true;
    const base=path.slice(path.lastIndexOf('/')+1);
    return !!base&&!base.includes('.')&&!mdExtensionlessFiles.has(base.toLowerCase());
  }
  function currentImageThreadId(options){
    if(options&&options.threadId)return String(options.threadId);
    return typeof state!=='undefined'&&!state.activePcSessionId&&state.activeThreadId?state.activeThreadId:'';
  }
  function currentImageWorkspace(options){
    if(options&&options.workspace)return String(options.workspace);
    if(!currentImageThreadId(options)&&typeof state!=='undefined'&&state.activePcSessionId&&Array.isArray(state.pcSessions)){
      const item=state.pcSessions.find(item=>item&&item.id===state.activePcSessionId);
      return item&&item.workspace_dir?String(item.workspace_dir):'';
    }
    return '';
  }
  function localImageApiUrl(localPath,threadId,workspace){
    return '/api/local-image?path='+encodeURIComponent(localPath)+(threadId?'&thread_id='+encodeURIComponent(threadId):'')+(!threadId&&workspace?'&workspace='+encodeURIComponent(workspace):'');
  }
  function resolveImageSource(rawUrl,threadId,workspace){
    let url=String(rawUrl==null?'':rawUrl).trim();
    if(url.startsWith('<')&&url.endsWith('>'))url=url.slice(1,-1).trim();
    if(!url||mdBadChars(url)||/^(?:javascript|data|vbscript):/i.test(url))return null;
    if(/^https?:\/\//i.test(url)||/^\/(?:api|static)\//.test(url))return {kind:'img',src:url,origPath:''};
    const win=url.match(mdWinPath);
    if(win&&mdImageExt.test(win[1])){
      const winPath=mdDecode(win[1]);
      return winPath&&!mdBadChars(winPath)?{kind:'win-local',origPath:winPath}:null;
    }
    if(/^file:\/\//i.test(url)){
      const rawPath=url.slice(7).replace(/[?#].*$/,''),decoded=mdDecode(rawPath);
      if(!decoded||mdBadChars(decoded)||mdHasDotDot(decoded)||!/^\/(?!\/)/.test(decoded)||/^\/?[A-Za-z]:[\\/]/.test(decoded)||!mdImageExt.test(rawPath))return null;
      return {kind:'img',src:localImageApiUrl(decoded,threadId),origPath:decoded};
    }
    if(url.startsWith('/')&&!url.startsWith('//')){
      const rawPath=url.replace(/[?#].*$/,''),decoded=mdDecode(rawPath);
      if(!decoded||mdBadChars(decoded)||mdHasDotDot(decoded)||/^\/(?:api|static)\//.test(decoded)||!mdImageExt.test(rawPath))return null;
      return {kind:'img',src:localImageApiUrl(decoded,threadId),origPath:decoded};
    }
    if(!/:\/\//.test(url)&&!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url)&&!url.startsWith('#')&&mdImageExt.test(url)){
      const rawPath=url.replace(/[?#].*$/,''),decoded=mdDecode(rawPath);
      if(!decoded||mdBadChars(decoded)||mdHasDotDot(decoded))return null;
      return {kind:'img',src:localImageApiUrl(decoded,threadId,workspace),origPath:decoded};
    }
    return null;
  }
  // 分层取图：只对站内支持缩略图的接口追加宽度参数，矢量图与动图保留原图。
  function withImageWidth(url,width){
    const raw=String(url==null?'':url);
    if(!/^\/api\/(?:local-image\b|preview\/raw\b|threads\/[^/]+\/uploads\/)/.test(raw))return raw;
    if(/[?&]w=/.test(raw))return raw;
    // 路径可能以查询参数 ?path=... 的形式出现，也可能直接位于 URL 末尾，先解码再判断扩展名。
    const candidates=[raw.split('#')[0].split('?')[0]];
    const param=raw.match(/[?&]path=([^&#]*)/);
    if(param)candidates.push(param[1]);
    for(const value of candidates){
      let decoded=value;
      try{decoded=decodeURIComponent(value);}catch(_){}
      if(/\.(?:svg|gif|ico)$/i.test(decoded.replace(/[?#].*$/,'').trim()))return raw;
    }
    return raw+(raw.includes('?')?'&w=':'?w=')+width;
  }
  // 只用行内元素拼装，避免浏览器在 <p> 中自动拆分标签破坏流式 DOM 等价性。
  function renderImageCard(resolved,altText,inlineLink=false,slotKey=""){
    if(!resolved)return '';
    const label=String(altText==null?'':altText).trim()||mdBasename(resolved.origPath)||'图片';
    if(resolved.kind==='win-local'){
      const path=escapeHtml(resolved.origPath);
      return `<button class="md-file-chip file-badge is-local-win-img" type="button" data-copy-path="${path}" title="本机图片（未同步到服务端），点击复制：${path}">${escapeHtml(altText||mdBasename(resolved.origPath)||'图片')} <small>· 本机图片</small></button>`;
    }
    const fullSrc=resolved.src;
    // 常规正文图片默认 960 宽，紧凑内联图片默认 480 宽；按钮上同时保留高清与原图地址供灯箱按需升清。
    const thumbSrc=withImageWidth(fullSrc,inlineLink?480:960);
    const hdSrc=withImageWidth(fullSrc,1600);
    const sized=thumbSrc!==fullSrc?` data-full-src="${escapeHtml(fullSrc)}" data-hd-src="${escapeHtml(hdSrc)}"`:'';
    const wrap=`<button type="button" class="md-img-wrap" data-img-label="${escapeHtml(label)}"${resolved.origPath?` data-img-orig="${escapeHtml(resolved.origPath)}"`:''} title="点击查看大图详情"${sized} data-preview><img src="${escapeHtml(thumbSrc)}" alt="${escapeHtml(label)}" loading="lazy" decoding="async" data-md-img="1"></button>`;
    const bar=inlineLink||resolved.origPath?`<span class="md-img-bar"><span class="md-img-name" title="${escapeHtml(resolved.origPath||label)}">${escapeHtml(label)}</span>${resolved.origPath?`<button type="button" class="md-img-copy" data-copy-path="${escapeHtml(resolved.origPath)}" title="复制路径：${escapeHtml(resolved.origPath)}">复制路径</button>`:''}</span>`:'';
    return `<span class="md-img-card${inlineLink?' is-inline-link':''}"${slotKey&&resolved.kind!=='win-local'?` data-img-card-slot="${escapeHtml(slotKey)}"`:''}>${wrap}${bar}</span>`;
  }
  // 同一消息内的图片去重键：优先用原始本地路径，其次解码 local-image 的 path 参数，最后退回 src。
  function imageDedupKey(resolved){
    if(resolved?.kind!=='img')return '';
    if(resolved.origPath)return 'path:'+resolved.origPath;
    const src=String(resolved.src||'');
    if(/^\/api\/local-image\b/.test(src)&&/[?&]path=/.test(src)){
      const param=src.match(/[?&]path=([^&#]*)/);
      const decoded=param?mdDecode(param[1]):null;
      if(decoded)return 'path:'+decoded;
    }
    return src?'src:'+src:'';
  }
  // 重复引用胶囊：有槽位时指向已渲染卡片；无槽位时携带 ref-src 供前端定位原卡片。
  function renderImageInlineRef(resolved,altText,slotKey){
    const label=String(altText==null?'':altText).trim()||mdBasename(resolved.origPath)||'图片';
    const slotAttr=slotKey?` data-img-slot="${escapeHtml(slotKey)}"`:` data-img-ref-src="${escapeHtml(resolved.src||'')}"`;
    return `<button type="button" class="md-img-inline-ref"${slotAttr}${resolved.origPath?` data-img-orig="${escapeHtml(resolved.origPath)}"`:''} title="点击查看大图：${escapeHtml(label)}"><span aria-hidden="true">🖼</span> ${escapeHtml(label)}</button>`;
  }
  function buildMarkdown(factory){
    const engine=factory({html:false,linkify:true,typographer:false,breaks:true});
    const rules=engine.renderer.rules;
    rules.fence=(tokens,index,opts,env)=>codeCard(tokens[index].content.replace(/\n$/,''),tokens[index].info.trim().split(/\s+/)[0].toLowerCase(),env.msgId,env.options.codeIndex++,true,env.protect);
    rules.softbreak=rules.hardbreak=()=>'<br>';
    engine.block.ruler.before('fence','tailai_math_block',(state,start,end,silent)=>{
      if(state.sCount[start]-state.blkIndent>=4)return false;
      const lineAt=line=>state.src.slice(state.bMarks[line]+state.tShift[line],state.eMarks[line]);
      const first=lineAt(start),open=first.slice(0,2),close=open==='$$'?'$$':'\\]';
      if(open!=='$$' && open!=='\\[')return false;
      for(let line=start;line<end;line++){
        if(line>start && !state.isEmpty(line) && state.sCount[line]<state.blkIndent)break;
        const segment=line===start?first.slice(2):lineAt(line),at=segment.indexOf(close);
        if(at<0)continue;
        if(segment.slice(at+2).trim())return false;
        if(silent)return true;
        const raw=state.getLines(start,line+1,state.blkIndent,false).trim();
        const token=state.push('tailai_math_block','div',0);token.map=[start,line+1];token.content=raw;
        state.line=line+1;return true;
      }
      return false;
    },{alt:['paragraph','reference','blockquote','list']});
    rules.tailai_math_block=(tokens,index,opts,env)=>{const raw=tokens[index].content;return mathNode(raw,raw.slice(2,-2),true,env.protect);};
    rules.table_open=()=>'<div class="md-table-wrap"><table>';rules.table_close=()=>'</table></div>';
    rules.s_open=()=>'<del>';rules.s_close=()=>'</del>';
    rules.code_inline=(tokens,index)=>`<code class="inline-code">${escapeHtml(tokens[index].content)}</code>`;
    engine.inline.ruler.before('escape','tailai_inline',(state,silent)=>{
      const pos=state.pos,first=state.src[pos];
      if(!['$','\\','<'].includes(first))return false;
      const input=state.src.slice(pos,state.posMax);
      const match=input.match(/^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([^\n]+?)\\\)|\$(?![\s$])((?:\\.|[^$\n\\])+?)(?<!\s)\$(?!\d)|<kbd>([^<>\n]*)<\/kbd>|<br\s*\/?>)/i);
      if(!match || (match[4]!==undefined && !/[^\d\s.,]/.test(match[4])))return false;
      if(!silent){const token=state.push('tailai_inline','',0);token.content=match[5]!==undefined?`<kbd class="nc-kbd mono">${escapeHtml(match[5])}</kbd>`:first==='<'?'<br>':mathNode(match[0],match[1]??match[2]??match[3]??match[4],false,state.env.protect);}
      state.pos+=match[0].length;return true;
    });
    rules.tailai_inline=(tokens,index)=>tokens[index].content;
    engine.inline.ruler.before('emphasis','tailai_emphasis',(state,silent)=>{
      if(silent || state.src[state.pos]!=='*' || state.src[state.pos+1]!=='*')return false;
      const run=state.scanDelims(state.pos,true);if(run.length!==2)return false;
      const left=state.src[state.pos-1]||'',right=state.src[state.pos+2]||'';
      const opens=/[\p{L}\p{N}]/u.test(left)&&/\p{P}/u.test(right),closes=/\p{P}/u.test(left)&&/[\p{L}\p{N}]/u.test(right);
      if(!opens&&!closes)return false;
      for(let count=0;count<2;count++){state.push('text','',0).content='*';state.delimiters.push({marker:42,length:2,token:state.tokens.length-1,end:-1,open:opens||run.can_open,close:closes||run.can_close});}
      state.pos+=2;return true;
    });
    const alerts={note:'提示',tip:'技巧',important:'重要',warning:'注意',caution:'警告'};
    engine.core.ruler.before('inline','tailai_blocks',state=>{
      const tokens=state.tokens;
      tokens.forEach((token,index)=>{
        const paragraph=tokens[index+1],body=tokens[index+2];
        if(paragraph?.type!=='paragraph_open'||body?.type!=='inline')return;
        if(token.type==='blockquote_open'){
          const match=body.content.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+|$)/i);
          if(match){token.meta=match[1].toLowerCase();body.content=body.content.slice(match[0].length);if(!body.content)paragraph.hidden=tokens[index+3].hidden=true;}
        }else if(token.type==='list_item_open'){
          const match=body.content.match(/^\[([ xX])\]\s+/);if(match){token.attrSet('class','md-task-item');body.content=body.content.slice(match[0].length);body.meta={task:match[1]!==' '};}
        }
      });
    });
    rules.blockquote_open=(tokens,index)=>tokens[index].meta?`<blockquote class="md-alert is-${tokens[index].meta}"><div class="md-alert-title">${alerts[tokens[index].meta]}</div>`:'<blockquote>';
    engine.core.ruler.after('inline','tailai_task_inline',state=>{
      for(const body of state.tokens){
        if(body.type!=='inline'||typeof body.meta?.task!=='boolean')continue;
        const start=new state.Token('html_inline','',0),end=new state.Token('html_inline','',0);
        start.content=`<input type="checkbox" disabled${body.meta.task?' checked':''}><span>`;end.content='</span>';
        body.children.unshift(start);body.children.push(end);
      }
    });
    const filePattern=/^file:\/\/(\/(?!\/)[^?#\s\\]+)(?:#L(\d+)(?:-L?(\d+))?)?$/i;
    function fileTarget(url){const match=url.match(filePattern);if(!match)return null;
      try{const path=decodeURIComponent(match[1]).replace(/^\/(?=[A-Za-z]:\/)/,'');if(!/[\x00-\x1f\x7f]/.test(path))return {path:path+(match[2]?':'+match[2]+(match[3]?'-'+match[3]:''):''),line:match[2]?' · L'+match[2]+(match[3]?'–'+match[3]:''):''};}catch(_){}return null;
    }
    // 将「file:// 图片链接」折叠成单个缩略图 token，确保不残留重复文字或嵌套按钮。
    engine.core.ruler.after('inline','tailai_file_img_links',state=>{
      const labelOf=children=>children.map(token=>token.type==='text'||token.type==='code_inline'?token.content:token.type==='softbreak'||token.type==='hardbreak'?' ':token.type==='image'?(token.attrGet('alt')||''):'').join('');
      for(const body of state.tokens){
        if(body.type!=='inline'||!Array.isArray(body.children)||!body.children.length)continue;
        const kids=body.children,out=[];
        for(let index=0;index<kids.length;index++){
          const token=kids[index];
          if(token.type==='link_open'){
            const href=token.attrGet('href')||'',file=fileTarget(href);
            if(file&&!file.line){
              let depth=0,end=-1;
              for(let scan=index+1;scan<kids.length;scan++){
                if(kids[scan].type==='link_open')depth++;
                else if(kids[scan].type==='link_close'){
                  if(!depth){end=scan;break;}
                  depth--;
                }
              }
              if(end>index&&resolveImageSource(href,'')){
                const imageToken=new state.Token('tailai_file_image','',0);
                imageToken.meta={href,label:labelOf(kids.slice(index+1,end)).trim()};
                out.push(imageToken);index=end;continue;
              }
            }
          }
          out.push(token);
        }
        body.children=out;
      }
    });
    // 按软硬换行拆分逻辑行，纯图片行合并为卡片栈，混排行仍在原位保留图片引用；
    // 同一消息内已渲染过的图片（seenImages）不再生成重复卡片，只保留引用胶囊。
    engine.core.ruler.after('tailai_file_img_links','tailai_separate_mixed_images',state=>{
      const seenImages=state.env.seenImages instanceof Map?state.env.seenImages:new Map();
      const imageInfo=token=>{
        if(token.type!=='tailai_file_image'&&token.type!=='image')return null;
        const url=token.type==='image'?(token.attrGet('src')||''):(token.meta?.href||'');
        const resolved=resolveImageSource(url,state.env.threadId,state.env.workspace);
        return resolved?.kind==='img'?{resolved,key:imageDedupKey(resolved),token}:null;
      };
      // 仅当整组图片全部是新图（不在 seenImages 中且组内 key 互不重复）时返回条目，否则返回 null。
      const freshPureImageItems=children=>{
        const items=[];
        for(const token of children){
          if(token.type==='softbreak'||token.type==='hardbreak')continue;
          if(token.type==='text'&&!token.content.trim())continue;
          const image=imageInfo(token);
          if(!image)return null;
          if(!image.key||seenImages.has(image.key))return null;
          if(items.some(item=>item.key===image.key))return null;
          const inlineLink=token.type==='tailai_file_image';
          const label=inlineLink?(token.meta?.label||''):(token.attrGet('alt')||'');
          const href_or_src=inlineLink?token.meta?.href:token.attrGet('src');
          items.push({href_or_src,key:image.key,label,inlineLink,children:token.children||[],seqOffset:0,slotKey:'',isDup:false});
        }
        return items.length?items:null;
      };
      for(const body of state.tokens){
        if(body.type!=='inline'||!Array.isArray(body.children)||!body.children.length)continue;
        // 整段只有新图、换行和空白时，一次性去掉段内换行、登记去重表并生成无槽位卡片栈。
        const wholeItems=freshPureImageItems(body.children);
        if(wholeItems&&wholeItems.length>=2){
          wholeItems.forEach(item=>seenImages.set(item.key,''));
          const stack=new state.Token('tailai_img_stack','',0);stack.meta={items:wholeItems};
          body.children=[stack];continue;
        }
        const lines=[];let segment=[];
        for(const token of body.children){
          segment.push(token);
          if(token.type==='softbreak'||token.type==='hardbreak'){lines.push(segment);segment=[];}
        }
        if(segment.length)lines.push(segment);
        const out=[];
        for(const line of lines){
          const pureItems=freshPureImageItems(line);
          if(pureItems&&pureItems.length>=2){
            // 纯新图 >=2：登记后输出无槽位并排卡片栈。
            pureItems.forEach(item=>seenImages.set(item.key,''));
            const stack=new state.Token('tailai_img_stack','',0);stack.meta={items:pureItems};
            out.push(stack);
            const tailBreak=line.at(-1);
            if(tailBreak?.type==='softbreak'||tailBreak?.type==='hardbreak')out.push(tailBreak);
            continue;
          }
          if(pureItems&&pureItems.length===1){
            // 纯新图 ===1：登记后原样保留该行（由常规 image 规则渲染成无槽位卡片）。
            if(pureItems[0].key)seenImages.set(pureItems[0].key,'');
            out.push(...line);continue;
          }
          if(!line.some(token=>imageInfo(token))){out.push(...line);continue;}
          const items=[];
          // 软硬换行移到图片栈之后，由 CSS 吸收，避免文字与卡片之间出现空行。
          const tailBreak=line.at(-1);
          const hasTailBreak=tailBreak?.type==='softbreak'||tailBreak?.type==='hardbreak';
          for(const token of (hasTailBreak?line.slice(0,-1):line)){
            const image=imageInfo(token);
            if(!image){out.push(token);continue;}
            const inlineLink=token.type==='tailai_file_image';
            const label=inlineLink?(token.meta?.label||''):(token.attrGet('alt')||'');
            const href_or_src=inlineLink?token.meta?.href:token.attrGet('src');
            if(image.key&&seenImages.has(image.key)){
              // 已见图片：只输出引用胶囊（isDup），不并入图片栈、不生成重复卡片、不占新槽位。
              const ref=new state.Token('tailai_img_inline_ref','',0);
              ref.meta={item:{href_or_src,label,inlineLink,children:token.children||[],slotKey:seenImages.get(image.key)||'',isDup:true}};
              out.push(ref);
              continue;
            }
            const slotKey=`${state.env.msgId}_img_${state.env.options.imgIndex++}`;
            if(image.key)seenImages.set(image.key,slotKey);
            const item={href_or_src,label,inlineLink,children:token.children||[],seqOffset:0,slotKey,isDup:false};
            const ref=new state.Token('tailai_img_inline_ref','',0);ref.meta={item};
            items.push(item);out.push(ref);
          }
          // 仅在混排行里确实出现新图时才追加图片栈。
          if(items.length){
            const stack=new state.Token('tailai_img_stack','',0);stack.meta={items};
            out.push(stack);
          }
          if(hasTailBreak)out.push(tailBreak);
        }
        body.children=out;
      }
    });
    rules.tailai_img_inline_ref=(tokens,index,opts,env,renderer)=>{
      const item=tokens[index].meta?.item;
      const resolved=item&&resolveImageSource(item.href_or_src,env&&env.threadId,env&&env.workspace);
      if(!resolved)return '';
      // 重复引用与已预分配槽位的引用不再自增占号。
      if(!item.isDup&&!item.slotKey)item.slotKey=`${env.msgId}_img_${env.options.imgIndex++}`;
      const alt=item.inlineLink?item.label:renderer.renderInlineAsText(item.children||[],opts,env);
      return renderImageInlineRef(resolved,alt,item.slotKey);
    };
    rules.tailai_img_stack=(tokens,index,opts,env,renderer)=>{
      const items=tokens[index].meta?.items||[];
      const cards=items.map(item=>{
        const resolved=resolveImageSource(item.href_or_src,env&&env.threadId,env&&env.workspace);
        if(!resolved)return '';
        const alt=item.inlineLink?item.label:renderer.renderInlineAsText(item.children||[],opts,env);
        return renderImageCard(resolved,alt,item.inlineLink,item.slotKey);
      });
      return `<span class="md-img-stack">${cards.join('')}</span>`;
    };
    rules.tailai_file_image=(tokens,index,opts,env)=>{const meta=tokens[index].meta||{},resolved=resolveImageSource(meta.href,env&&env.threadId,env&&env.workspace);return resolved?renderImageCard(resolved,meta.label,true):escapeHtml(meta.label||'');};
    const conversation=/^conversation:\/\/[\w.:-]+$/i,web=/^https?:\/\//i,local=/^\/(?:api|static)\//;
    engine.validateLink=url=>!!fileTarget(url)||conversation.test(url)||web.test(url)||local.test(url)||!!resolveImageSource(url,'');
    rules.link_open=(tokens,index)=>{const url=tokens[index].attrGet('href'),file=fileTarget(url);
      if(file){
        const dir=isLikelyDirPath(url);
        const title=dir?`目录：${escapeHtml(file.path)}（点击复制路径）`:`点击预览 ${escapeHtml(file.path)}（Ctrl/中键新标签页打开，Shift+点击复制路径）`;
        return `<button class="md-file-chip file-badge"${dir?' data-file-kind="dir"':''} type="button" data-copy-path="${escapeHtml(file.path)}" title="${title}">`;
      }
      if(conversation.test(url))return `<a class="md-file-chip" href="${escapeHtml(url)}">`;
      return web.test(url)?`<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">`:'<span>';
    };
    rules.link_close=(tokens,index)=>{let open=index-1;while(open>=0&&tokens[open].type!=='link_open')open--;const url=tokens[open]?.attrGet('href')||'',file=fileTarget(url);
      return file?(file.line?`<small>${file.line}</small>`:'')+'</button>':conversation.test(url)||web.test(url)?'</a>':'</span>';
    };
    rules.image=(tokens,index,opts,env,renderer)=>{const token=tokens[index],url=token.attrGet('src')||'',rawAlt=renderer.renderInlineAsText(token.children||[],opts,env),resolved=resolveImageSource(url,env&&env.threadId,env&&env.workspace);return resolved?renderImageCard(resolved,rawAlt,false):escapeHtml(rawAlt);};
    return engine;
  }
  const markdownPolicy={ALLOWED_TAGS:'p div span br hr h1 h2 h3 h4 h5 h6 strong em del kbd blockquote ul ol li input button small pre code a img table thead tbody tr th td'.split(' '),ALLOWED_ATTR:'class id href src alt loading decoding target rel title start type disabled checked style'.split(' '),ADD_URI_SAFE_ATTR:['type','target','rel','loading','decoding','start','disabled','checked'],ALLOW_DATA_ATTR:true,ALLOW_ARIA_ATTR:true,ALLOWED_URI_REGEXP:/^(?:https?:\/\/|conversation:\/\/[\w.:-]+$|\/(?:api|static)\/)/i};
  // 渲染结果 LRU 缓存：键包含引擎就绪态、文本、消息槽位与影响输出的选项上下文，避免未加载引擎时的回退 HTML 被误缓存。
  const markdownRenderCache = new Map();
  const MARKDOWN_RENDER_CACHE_LIMIT = 400;
  function renderMarkdown(md,msgId='m0',options={}){
    const factory=window.markdownit||globalThis.markdownit;
    const purifier=window.DOMPurify||globalThis.DOMPurify;
    const engineReady=Boolean(factory&&purifier?.sanitize);
    if(!engineReady){usedFallback=true;return fallbackMarkdown(md,msgId,options);}
    markdownEngine ||= buildMarkdown(factory);options.codeIndex ||= 0;options.imgIndex ||= 0;
    // 图片去重表：由调用方（streamParts）跨片段续用；一次性渲染用私有表且不回写普通 options。
    const sharedSeen=options.seenImages instanceof Map;
    const seenImages=sharedSeen?options.seenImages:new Map();
    const text=String(md||'');
    const threadId=currentImageThreadId(options),workspace=currentImageWorkspace(options);
    const activeScope=typeof state!=='undefined'?(state.activePcSessionId||state.activeThreadId||''):'';
    // 跨片段共享去重表存在可变副作用，跳过缓存以确保图片槽位与去重结果准确。
    const cacheable=!sharedSeen;
    const cacheKey=cacheable?JSON.stringify([engineReady?1:0,msgId,text,options.codeIndex,options.imgIndex,threadId,workspace,activeScope,markdownRenderRevision]):'';
    if(cacheable&&markdownRenderCache.has(cacheKey)){
      const hit=markdownRenderCache.get(cacheKey);
      markdownRenderCache.delete(cacheKey);
      markdownRenderCache.set(cacheKey,hit);
      options.codeIndex=hit.codeIndex;
      options.imgIndex=hit.imgIndex;
      return hit.html;
    }
    const values=new Map();let prefix;
    const protect=(name,value)=>{
      prefix ||= 'tailaimd'+Array.from(crypto.getRandomValues(new Uint32Array(4)),n=>n.toString(16).padStart(8,'0')).join('')+'x';
      const key=prefix+values.size;values.set(`data-${name}="${key}"`,`data-${name}="${escapeHtml(value)}"`);return key;
    };
    const html=markdownEngine.render(text,{msgId,options,protect,threadId,workspace,seenImages});
    const clean=purifier.sanitize(html,markdownPolicy);
    const result=values.size?clean.replace(new RegExp(`data-(?:mermaid-src|tex)="${prefix}\\d+"`,'g'),attr=>values.get(attr)??attr):clean;
    if(cacheable)setBoundedMap(markdownRenderCache,cacheKey,{html:result,codeIndex:options.codeIndex,imgIndex:options.imgIndex},MARKDOWN_RENDER_CACHE_LIMIT);
    return result;
  }
  function fallbackMarkdown(md, msgId = 'm0', options={}) {
    const text=String(md || '').replace(/\r\n/g,'\n'), blocks=[];
    let marker='\uE000';while(text.includes(marker))marker+='\uE001';
    const lines=text.replace(/^[ \t]*(`{3,})[^\n]*(?:\n[\s\S]*?(?:^[ \t]*\1`*[ \t]*$|(?![\s\S])))?|`[^`\n]+`|\\\\|\\\$|\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/gm,(raw,fence,dollars,brackets)=>{
      if(dollars===undefined && brackets===undefined)return raw;
      blocks.push(mathNode(raw,dollars??brackets,true));return `\n${marker}${blocks.length-1}\n`;
    }).split('\n');
    const out = [], lists = [];
    let codeIndex = options.codeIndex||0, imgIndex = options.imgIndex||0;
    // 图片去重表：复用调用方传入的 Map，否则用私有表（不回写普通 options）。
    const seenImages = options.seenImages instanceof Map ? options.seenImages : new Map();
    const threadId = currentImageThreadId(options);
    const workspace = currentImageWorkspace(options);
    function inline(text) {
      const parts=String(text).split(/(`[^`\n]+`|\\\([^\n]+?\\\)|\\[\\$*_`~[\]<>!|]|\$(?![\s$])(?:\\.|[^$\n\\])+?(?<!\s)\$(?!\d)|!?\[[^\]\n]*\]\([^\s)]+\)|<br\s*\/?>|<kbd>.*?<\/kbd>|https?:\/\/[^\s<>"'`，。；！）]+)/gi).map((part,index) => {
        if (!(index%2)) return {html:formatText(part),visible:!!part.trim()};
        if(part.startsWith('`'))return {html:inlineCode(part),visible:true};
        if(part.startsWith('\\('))return {html:mathNode(part,part.slice(2,-2)),visible:true};
        if(part.startsWith('\\'))return {html:escapeHtml(part.slice(1)),visible:true};
        if(part.startsWith('$'))return {html:/[^\d\s.,]/.test(part.slice(1,-1))?mathNode(part,part.slice(1,-1)):escapeHtml(part),visible:true};
        if(/^<br/i.test(part))return {html:'<br>',visible:true};
        if(/^<kbd>/i.test(part))return {html:`<kbd class="nc-kbd mono">${escapeHtml(part.slice(5,-6))}</kbd>`,visible:true};
        if(/^https?:/i.test(part))return {html:bareLink(part),visible:true};
        const image=part.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
        if(image){const resolved=resolveImageSource(image[2],threadId,workspace);return {html:resolved?renderImageCard(resolved,image[1],false):escapeHtml(part),visible:true,image:resolved?.kind==='img'?{resolved,label:image[1],inlineLink:false}:null};}
        const conversation=part.match(/^\[([^\]]+)\]\((conversation:\/\/[\w.:-]+)\)$/);
        if(conversation)return {html:`<a class="md-file-chip" href="${escapeHtml(conversation[2])}">${linkLabel(conversation[1])}</a>`,visible:true};
        const fileImage=part.match(/^\[([^\]]+)\]\((file:\/\/\/?[^)\s]+)\)$/);
        if(fileImage&&!/#L\d+/i.test(fileImage[2])){
          const resolved=resolveImageSource(fileImage[2],threadId,workspace);
          if(resolved)return {html:renderImageCard(resolved,fileImage[1],true),visible:true,image:resolved.kind==='img'?{resolved,label:fileImage[1],inlineLink:true}:null};
        }
        const file = part.match(/^\[([^\]]+)\]\(file:\/\/(\/(?!\/)[^?#\s)]+)(?:#L(\d+)(?:-L?(\d+))?)?\)$/);
        if(file) try {
          const path=decodeURIComponent(file[2]).replace(/^\/(?=[A-Za-z]:\/)/,'');
          if(!/[\u0000-\u001f\u007f]/.test(path)) {
            const target=escapeHtml(path+(file[3]?':'+file[3]+(file[4]?'-'+file[4]:''):''));
            const isDir=!file[3]&&isLikelyDirPath(file[2]);
            const kind=isDir?' data-file-kind="dir"':'';
            const title=isDir?`目录：${target}（点击复制路径）`:`点击预览 ${target}（Ctrl/中键新标签页打开，Shift+点击复制路径）`;
            return {html:`<button class="md-file-chip file-badge"${kind} type="button" data-copy-path="${target}" title="${title}">${linkLabel(file[1])}${file[3]?` <small>· L${file[3]}${file[4]?'–'+file[4]:''}</small>`:''}</button>`,visible:true};
          }
        } catch (_) {}
        const link = part.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
        if (link) return {html:webLink(link[2],linkLabel(link[1])),visible:true};
        return {html:escapeHtml(part),visible:true};
      });
      const imageParts=parts.filter(part=>part.image);
      if(imageParts.length){
        // 整行全是未见且互不重复的纯图片：登记去重表后输出单卡或并排画廊。
        const wholeItems=parts.every(part=>part.image||!part.visible)
          ?imageParts.map(part=>({resolved:part.image.resolved,key:imageDedupKey(part.image.resolved),label:part.image.label,inlineLink:part.image.inlineLink}))
          :null;
        if(wholeItems&&wholeItems.every(item=>item.key&&!seenImages.has(item.key))
          &&wholeItems.every((item,index)=>wholeItems.findIndex(other=>other.key===item.key)===index)){
          wholeItems.forEach(item=>seenImages.set(item.key,''));
          const cards=wholeItems.map(item=>renderImageCard(item.resolved,item.label,item.inlineLink));
          return cards.length===1?cards[0]:`<span class="md-img-stack">${cards.join('')}</span>`;
        }
        // 其余含图片行按去重表处理：已见图片只留引用胶囊，新图分配槽位、登记并入图片栈。
        const stack=[];
        const body=parts.map(part=>{
          if(!part.image)return part.html;
          const key=imageDedupKey(part.image.resolved);
          if(key&&seenImages.has(key))return renderImageInlineRef(part.image.resolved,part.image.label,seenImages.get(key)||'');
          const slotKey=`${msgId}_img_${imgIndex++}`;
          if(key)seenImages.set(key,slotKey);
          stack.push(renderImageCard(part.image.resolved,part.image.label,part.image.inlineLink,slotKey));
          return renderImageInlineRef(part.image.resolved,part.image.label,slotKey);
        }).join('');
        // 仅在确实产生新图卡片时才追加图片栈。
        return stack.length?body+`<span class="md-img-stack">${stack.join('')}</span>`:body;
      }
      return parts.map(part=>part.html).join('');
    }
    // 无副作用解析：普通文本行仅由本地图片和空白组成时返回图片项数组（含去重键），否则返回 null。
    function parsePureImageLine(line) {
      if (typeof line !== 'string' || !line.trim() || /^\s*(?:[-*+]|\d+[.)])\s+/.test(line) || /^\s*#{1,6}(?:\s|$)/.test(line)
        || /^\s*>/.test(line) || /^\s*\|/.test(line) || /^\s*(?:`{3,}|~{3,})/.test(line)
        || /^\s*(?:-{3,}|\*{3,})\s*$/.test(line)) return null;
      const items = [], pattern = /!\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]+)\]\((file:\/\/\/?[^)\s]+)\)/gi;
      let end = 0;
      for (const match of line.matchAll(pattern)) {
        if (line.slice(end, match.index).trim()) return null;
        if (match[1] !== undefined) {
          const resolved = resolveImageSource(match[2], threadId, workspace);
          if (resolved?.kind !== 'img') return null;
          items.push({resolved, key: imageDedupKey(resolved), label: match[1], inlineLink: false});
        } else {
          if (/#L\d+/i.test(match[4])) return null;
          const resolved = resolveImageSource(match[4], threadId, workspace);
          if (resolved?.kind !== 'img') return null;
          items.push({resolved, key: imageDedupKey(resolved), label: match[3], inlineLink: true});
        }
        end = match.index + match[0].length;
      }
      return items.length && !line.slice(end).trim() ? items : null;
    }
    const closeList = () => out.push(`</li></${lists.pop().tag}>`);
    const cells = row => row.trim().replace(/^\||\|$/g,'').split(/(?<!\\)\|/).map(cell=>cell.trim().replace(/\\\|/g,'|'));
    for (let pos = 0; pos < lines.length; pos++) {
      const line = lines[pos];
      const list = line.match(/^(\s*)([-*+]|\d+\.)\s+(.+)/);
      if (list) {
        const indent = list[1].replace(/\t/g,'    ').length, tag = /\d/.test(list[2]) ? 'ol' : 'ul';
        while (lists.length && lists.at(-1).indent > indent) closeList();
        if (lists.length && lists.at(-1).indent === indent && lists.at(-1).tag !== tag) closeList();
        if (!lists.length || lists.at(-1).indent < indent) {
          lists.push({tag,indent}); out.push(`<${tag}${tag==='ol' ? ` start="${parseInt(list[2],10)}"` : ''}>`);
        } else out.push('</li>');
        const task=tag==='ul' && list[3].match(/^\[([ xX])\]\s+(.+)/);
        out.push(task?`<li class="md-task-item"><input type="checkbox" disabled${task[1]!==' '?' checked':''}><span>${inline(task[2])}</span>`:`<li>${inline(list[3])}`); continue;
      }
      while (lists.length) closeList();
      const fence = line.match(/^\s*(`{3,})(.*)$/), head = line.match(/^(#{1,6})\s+(.+)/);
      if(line.startsWith(marker)){out.push(blocks[Number(line.slice(marker.length))]);continue;}
      if (fence) {
        const buffer = [], end = new RegExp('^\\s*`{'+fence[1].length+',}\\s*$');
        while (++pos < lines.length && !end.test(lines[pos])) buffer.push(lines[pos]);
        out.push(codeCard(buffer.join('\n'),fence[2].trim().toLowerCase(),msgId,codeIndex++,pos<lines.length));
      } else if (line.includes('|') && lines[pos+1] && cells(lines[pos+1]).every(cell=>/^:?-{3,}:?$/.test(cell)) && cells(line).length===cells(lines[pos+1]).length) {
        const alignment = cells(lines[++pos]).map(cell=>cell.endsWith(':')?(cell.startsWith(':')?'center':'right'):'left');
        const row = (text,tag) => { const values=cells(text); return '<tr>'+alignment.map((align,index)=>`<${tag} style="text-align:${align}">${inline(values[index]||'')}</${tag}>`).join('')+'</tr>'; };
        out.push('<div class="md-table-wrap"><table><thead>'+row(line,'th')+'</thead><tbody>');
        while (lines[pos+1]?.includes('|')) out.push(row(lines[++pos],'td'));
        out.push('</tbody></table></div>');
      } else if (/^>/.test(line)) {
        const quoted=[line.replace(/^> ?/,'')]; while (/^>/.test(lines[pos+1]||'')) quoted.push(lines[++pos].replace(/^> ?/,''));
        const alert=quoted[0].match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
        if(alert){const type=alert[1].toLowerCase();quoted.shift();if(alert[2])quoted.unshift(alert[2]);
          out.push(`<blockquote class="md-alert is-${type}"><div class="md-alert-title">${({note:'提示',tip:'技巧',important:'重要',warning:'注意',caution:'警告'})[type]}</div><div>${quoted.map(inline).join('<br>')}</div></blockquote>`);
        }else out.push('<blockquote>'+quoted.map(inline).join('<br>')+'</blockquote>');
      } else if (head) out.push(`<h${head[1].length}>${inline(head[2])}</h${head[1].length}>`);
      else if (/^\s*(?:-{3,}|\*{3,})\s*$/.test(line)) out.push('<hr>');
      else if (line.trim()) {
        // 连续纯图片行：先无副作用收集原文与图片项，全部是新图且互不重复时登记并输出画廊，否则按混排行去重渲染。
        const rawLines = [line];
        let allItems = parsePureImageLine(line);
        if (allItems?.length) {
          for (let next; (next = parsePureImageLine(lines[pos + 1]))?.length;) { rawLines.push(lines[++pos]); allItems.push(...next); }
          const fresh = allItems.every(item => item.key && !seenImages.has(item.key))
            && allItems.every((item, index) => allItems.findIndex(other => other.key === item.key) === index);
          if (fresh) {
            allItems.forEach(item => seenImages.set(item.key, ''));
            const cards = allItems.map(item => renderImageCard(item.resolved, item.label, item.inlineLink));
            out.push(`<p>${cards.length === 1 ? cards[0] : `<span class="md-img-stack">${cards.join('')}</span>`}</p>`);
          } else out.push(`<p>${rawLines.map(row => inline(row)).join('<br>')}</p>`);
        } else out.push(`<p>${inline(line)}</p>`);
      }
    }
    while (lists.length) closeList();
    options.codeIndex=codeIndex;
    options.imgIndex=imgIndex;
    return out.join('');
  }

  const richAssets=new Map(), diagramJobs=new WeakMap();
  let diagramQueue=Promise.resolve(), diagramSequence=0, diagramTheme='';
  function loadRichAsset(path,style=false) {
    if(!richAssets.has(path))richAssets.set(path,new Promise((resolve,reject)=>{
      const element=document.createElement(style?'link':'script'), url=path+'?v=20261206-perf';
      if(style){element.rel='stylesheet';element.href=url;}else element.src=url;
      element.onload=resolve;element.onerror=()=>{element.remove();richAssets.delete(path);reject(new Error('本地渲染资源加载失败'));};
      document.head.append(element);
    }));
    return richAssets.get(path);
  }
  function renderDiagram(stage,force=false) {
    const src=stage.dataset.mermaidSrc, theme=document.documentElement.dataset.theme==='dark'?'dark':'neutral';
    const previous=diagramJobs.get(stage);
    if(!src || (!force && previous && previous.src===src && previous.theme===theme))return;
    const job={src,theme};diagramJobs.set(stage,job);
    const current=()=>stage.isConnected && diagramJobs.get(stage)===job && stage.dataset.mermaidSrc===src;
    diagramQueue=diagramQueue.then(async()=>{
      if(!current())return;
      await loadRichAsset('/static/vendor/mermaid.min.js');if(!current())return;
      const api=window.mermaid;
      if(diagramTheme!==theme){api.initialize({startOnLoad:false,securityLevel:'strict',theme});diagramTheme=theme;}
      const scratch=document.createElement('div');scratch.className='mermaid-scratch';document.body.append(scratch);
      try {
        const {svg}=await api.render(`tailai_diagram_${++diagramSequence}`,src,scratch);
        if(current()){stage.innerHTML=svg;if(typeof scrollBottom==='function')scrollBottom();}
      }finally{scratch.remove();}
    }).catch(()=>{if(current())stage.replaceChildren();});
  }
  // 收紧裸 12 位十六进制会话候选：排除路径/哈希边界字符与常见 commit/sha/container 前缀，
  // 避免将正文 commit hash 或容器 ID 误送到 /api/history/resolve 触发后端全表扫描。
  const convCandidates=/\b(?:pc:[\w.:-]{1,64}:[\w.:-]{1,32}:[\w.:-]{1,140}|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b|[\da-f]{12}\b)/gi;
  const convInlineMdLink=/^\[([^\]]+)\]\(conversation:\/\/([\w.:-]+)\)$/i;
  const convWholeCandidate=new RegExp('^(?:'+convCandidates.source+')$','i');
  const convBareHex12=/^[\da-f]{12}$/i;
  const convHexBoundary=/[-\/_.:#@=]/;
  const convHashContext=/(?:^|[\s([{"'`:=-])(?:commit|commits|sha|sha1|sha256|sha512|md5|hash|digest|container|image|docker|podman|git|rev|tag|0x)\s*[:=#-]?\s*$/i;
  const convLinks='a.md-file-chip[href^="conversation://"]',convExclude='pre,.math-tex,.mermaid-card,button,.attach-grid';
  const convCache=new Map(),convRoots=new Set();
  let convBusy=false,convRetryAt=0;
  function isLikelyBareConvRef(text, index, raw) {
    if (!convBareHex12.test(raw)) return true;
    // 12 位纯数字或纯字母几乎不是 12 位 hex 会话 ID（如时间戳/手机号/纯英文词）
    if (!(/\d/.test(raw) && /[a-f]/i.test(raw))) return false;
    const prev = index > 0 ? text[index - 1] : '';
    const next = text[index + raw.length] || '';
    if ((prev && convHexBoundary.test(prev)) || (next && convHexBoundary.test(next))) return false;
    const before = text.slice(Math.max(0, index - 24), index);
    if (convHashContext.test(before)) return false;
    return true;
  }
  function conversationIndex(){
    const index=new Map(),put=(key,item)=>{if(typeof key==='string'&&key&&!index.has(key.toLowerCase()))index.set(key.toLowerCase(),item);};
    for(const row of state.threads||[])put(row.id,{...row,kind:'cloud',engine:row.preferred_engine});
    for(const row of state.threads||[]){
      for(const [engine,record] of Object.entries(row.engine_sessions||{})){
        const item={...index.get(row.id.toLowerCase()),engine};
        for(const key of [record,record?.id,record?.session_id])put(key,item);
      }
    }
    for(const row of state.pcSessions||[]){
      const item=index.get(row.imported_thread_id?.toLowerCase())||(row.imported_thread_id?
        {...row,id:row.imported_thread_id,kind:'cloud',updated_at:row.source_updated_at}:{...row,kind:'pc',updated_at:row.source_updated_at});
      for(const key of [row.id,row.native_session_id,row.imported_thread_id])put(key,item);
    }
    return index;
  }
  function conversationChip(item,key,anchor=document.createElement('a')){
    const title=item.title||'未命名会话',label=anchor.textContent.trim().replace(/^`|`$/g,''),preview=item.preview||item.last_preview||item.inbox_excerpt;
    const raw=!label||[key,item.id].some(id=>id.toLowerCase().startsWith(label.toLowerCase().replace(/(?:…|\.\.\.)$/,'')))||new RegExp('^(?:'+convCandidates.source+')$','i').test(label);
    anchor.classList.add('md-file-chip','conversation-chip');anchor.dataset.convKind=item.kind;
    anchor.setAttribute('href','conversation://'+item.id);anchor.textContent=raw?title:label;
    anchor.title=[title,item.kind==='pc'?'本机会话':'云端对话','引擎：'+(item.engine||'未知'),'更新时间：'+(fmtFullTime(item.updated_at)||'未知'),'ID：'+item.id,...(key.toLowerCase()!==item.id.toLowerCase()?['引用 ID：'+key]:[]),preview].filter(Boolean).join('\n');
    return anchor;
  }
  async function openConversationChip(kind,id){
    if(kind!=='pc'&&state.threadHistoryEnabled&&/^[0-9a-f]{12}$/i.test(id)){
      await jumpHistory(id.toLowerCase());return;
    }
    closeSheet();closeBranch();state.sideScope=kind==='pc'?'pc':'cloud';renderThreads();
    if(kind==='pc')await selectPcSession(id,true);else await selectThread(id,true);
  }
  function scanConversationRefs(root,index,missing){
    let replaced=false;
    function lookup(key, allowRemote=true){
      const id=key.toLowerCase(),hit=index.get(id)||convCache.get(id);
      if(!hit&&allowRemote&&!convCache.has(id))missing.add(id);
      return hit;
    }
    for(const area of root.querySelectorAll('.md-prose,.user-pill')){
      for(const link of area.querySelectorAll(convLinks)){
        if(link.dataset.convKind||link.closest(convExclude))continue;
        const key=link.getAttribute('href').slice(15),hit=lookup(key,true);if(hit)conversationChip(hit,key,link);
      }
      const walker=document.createTreeWalker(area,NodeFilter.SHOW_TEXT),nodes=[];
      while(walker.nextNode())if(!walker.currentNode.parentElement.closest('a,'+convExclude))nodes.push(walker.currentNode);
      for(const node of nodes){
        const text=node.data,codeEl=node.parentElement;
        if(codeEl.matches('code')){
          if(codeEl.childNodes.length!==1||codeEl.firstChild!==node)continue;
          const trimmed=text.trim(),inline=trimmed.match(convInlineMdLink);
          if(inline){
            const label=inline[1],rawId=inline[2],hit=lookup(rawId,true);
            if(hit){
              const anchor=document.createElement('a');anchor.textContent=label;
              codeEl.replaceWith(conversationChip(hit,rawId,anchor));replaced=true;
            }
            continue;
          }
          if(convWholeCandidate.test(trimmed)&&isLikelyBareConvRef(trimmed,0,trimmed)){
            const hit=lookup(trimmed,true);
            if(hit){codeEl.replaceWith(conversationChip(hit,trimmed));replaced=true;}
          }
          continue;
        }
        const parts=[];let offset=0;
        for(const match of text.matchAll(convCandidates)){
          const rawId=match[0];
          if(!isLikelyBareConvRef(text,match.index,rawId))continue;
          const hit=lookup(rawId,true);if(!hit)continue;
          parts.push(text.slice(offset,match.index),conversationChip(hit,rawId));offset=match.index+rawId.length;
        }
        if(parts.length){node.replaceWith(...parts,text.slice(offset));replaced=true;}
      }
    }
    return replaced;
  }
  async function flushConversationRefs(){
    if(convBusy)return;convBusy=true;
    let replacedAny=false;
    try{while(convRoots.size){
      const roots=[...convRoots].filter(root=>root.isConnected),missing=new Set(),index=conversationIndex();convRoots.clear();
      for(const root of roots)if(scanConversationRefs(root,index,missing))replacedAny=true;
      if(Date.now()<convRetryAt||!missing.size)continue;
      const ids=[...missing];let received=false;
      for(let at=0;at<ids.length;at+=50){
        const batch=ids.slice(at,at+50);
        try{const {items}=await apiFetch('/api/history/resolve',{method:'POST',silent:true,body:JSON.stringify({ids:batch})});
          for(const key of batch)setBoundedMap(convCache,key,items[key]||null,500);received=true;
        }catch{convRetryAt=Date.now()+60000;break;}
      }
      if(received)for(const root of roots)if(root.isConnected&&scanConversationRefs(root,index,new Set()))replacedAny=true;
    }}finally{convBusy=false;}
    // 长 ID 换成标题芯片会改变行高，已贴底时补一次贴底，避免换行后脱离底部。
    if(replacedAny && state.messages.length && typeof scrollBottom==='function')scrollBottom();
  }
  function enhanceRichContent(root) {
    convRoots.add(root);if(convRoots.size===1)queueMicrotask(flushConversationRefs);
    const math=[...root.querySelectorAll('.math-tex')].filter(node=>!node.querySelector('.katex'));
    if(math.length)Promise.all([loadRichAsset('/static/vendor/katex/katex.min.css',true),loadRichAsset('/static/vendor/katex/katex.min.js')]).then(()=>{
      for(const node of math)if(node.isConnected && node.matches('.math-tex') && !node.querySelector('.katex'))node.innerHTML=window.katex.renderToString(node.dataset.tex,{displayMode:node.dataset.display==='1',throwOnError:false});
      // 公式异步排版改变高度后，仅在自动跟随时保持贴底。
      if(typeof scrollBottom==='function')scrollBottom();
    }).catch(()=>{});
    root.querySelectorAll('.mermaid-stage').forEach(stage=>renderDiagram(stage));
    // 兜底在 DOM 挂载前或快速 404 缓存中已完成失败的图片，补发友好占位降级。
    root.querySelectorAll('img[data-md-img]').forEach(img=>{
      if(img.complete && img.naturalWidth===0 && typeof markBrokenMdImage==='function') markBrokenMdImage(img);
    });
  }
  function renderUserBody(rest) {
    return rest.split(/(^[ \t]*`{3,}[^\n]*\n[\s\S]*?(?:^[ \t]*`{3,}[ \t]*$|(?![\s\S]))|`[^`\n]+`|https?:\/\/[^\s<>"'`，。；！）]+)/gm).map((part,index)=>{
      if(!(index%2))return escapeHtml(part);
      if(/^\s*```/.test(part)){const [header,...code]=part.split('\n');if(/^\s*`{3,}\s*$/.test(code.at(-1)))code.pop();return `<pre><code>${highlightCode(code.join('\n'),header.trim().replace(/^`+/,'').trim())}</code></pre>`;}
      return part.startsWith('`')?inlineCode(part):bareLink(part);
    }).join('');
  }
  function renderUserMessageHtml(rawText) {
    const groups=[]; let quote=[], body=[], fence=0;
    const flush=()=>{
      const reply=body.join('\n');
      groups.push(quote.length?`<div class="user-quote-group"><div class="user-quote-box">${escapeHtml(quote.join('\n'))}</div><div class="user-quote-reply">${renderUserBody(reply.replace(/^\n+|\n+$/g,''))}</div></div>`:renderUserBody(reply));
      quote=[];body=[];
    };
    for(const line of String(rawText||'').split(/\r?\n/)){
      const marker=line.match(/^\s*(`{3,})(.*)$/);
      if(fence){body.push(line);if(marker && marker[1].length>=fence && !marker[2].trim())fence=0;}
      else if(marker){body.push(line);fence=marker[1].length;}
      else if(/^\s*>/.test(line)){if(body.length)flush();quote.push(line.replace(/^\s*> ?/,''));}
      else if(line.trim()==='---'){flush();groups.push('<hr class="user-msg-sep">');}
      else body.push(line);
    }
    flush();return groups.join('');
  }
  function formatQuotePayload(snippets,rawDraft) {
    const annotated=[],plain=[];
    for(const snippet of snippets){
      const block=snippet.text.split(/\r?\n/).map(line=>'> '+line).join('\n');
      const comment=snippet.comment?.trim();
      if(comment)annotated.push(block+'\n\n'+comment);else plain.push(block);
    }
    const main=[plain.join('\n>\n'),String(rawDraft||'').trim() || (!annotated.length && plain.length?'请结合上述引用内容继续分析回答。':'')].filter(Boolean).join('\n\n');
    return [annotated.join('\n\n'),main].filter(Boolean).join('\n\n---\n\n');
  }

  function parsedReference(value) {
    return /^conversation:\/\/([0-9a-f]{12})$/i.exec(String(value).trim())?.[1].toLowerCase() || '';
  }
  function referenceLink(id,title) {
    // 引用芯片按会话 ID 取最新标题，避免改名后仍展示创建引用时的旧快照。
    const latest = state.threads.find(row => row.id === id)?.title;
    const label = String(latest || title || '').trim() || '未命名会话';
    return `<a class="md-file-chip" data-history-link="${escapeHtml(id)}" href="#thread=${escapeHtml(id)}">↗ ${escapeHtml(label)}</a>`;
  }
  function showHistoryMenu(id) {
    const t=state.threads.find(row=>row.id===id);
    if(!t)return;
    const manual = typeof isManualConfirm === 'function' && isManualConfirm(t);
    // 统一 14×14 线性图标，沿用按钮现有配色与禁用态。
    const historyIcon = paths => `<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
    const historyActionButton = (index,buttonId,label,paths,extraClass='',attrs='') => `<button type="button" class="soft-btn mc-stagger-item${extraClass?' '+extraClass:''}" style="--mc-i:${index}" id="${buttonId}"${attrs?' '+attrs:''}>${historyIcon(paths)}<span>${label}</span></button>`;
    const copyActions=state.threadHistoryEnabled?`<div class="history-id-bar" id="historyIdBar"><div class="history-id-meta" style="display:flex;align-items:center;gap:8px;min-width:0"><span class="history-id-dot" aria-hidden="true"></span><span class="history-id-lbl" style="flex:none;font-size:11px;font-weight:650;letter-spacing:.04em;color:var(--ink-3)">会话 ID</span><code class="history-id-code">${escapeHtml(id)}</code></div><div class="history-id-btns" style="display:flex;gap:6px;flex-wrap:wrap;margin-inline-start:auto"><button type="button" class="soft-btn is-sm" id="copyHistoryId">复制对话 ID</button><button type="button" class="soft-btn is-sm" id="copyHistoryRef">复制对话引用</button></div></div>`:'';
    // 暂搁操作组：未暂搁时提供三档快捷暂搁（1 小时/明早/无限期），已暂搁时提供一键取消；点击统一交给侧栏批复流出口。
    const triage=window.TailAISidebarTriage;
    const snoozed=typeof triage?.isThreadSnoozed==='function'&&triage.isThreadSnoozed(t);
    const snoozeBtn=(index,btnId,label,mode,paths)=>historyActionButton(index,btnId,label,paths,'',`data-snooze-mode="${mode}"`);
    const snoozeActions=snoozed
      ?`<section class="history-action-group" aria-label="暂搁"><span class="history-action-label">暂搁</span>${snoozeBtn(8,'historySnoozeClear','取消暂搁','clear','<circle cx="12" cy="12" r="9"/><path d="m9 9 6 6"/><path d="m15 9-6 6"/>')}</section>`
      :`<section class="history-action-group" aria-label="暂搁"><span class="history-action-label">暂搁</span>${snoozeBtn(8,'historySnooze1h','暂搁 1 小时','1h','<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>')}${snoozeBtn(9,'historySnoozeTomorrow','暂搁至明早','tomorrow','<path d="M12 3v2"/><path d="m5 8 1.4 1.4"/><path d="m19 8-1.4 1.4"/><path d="M3 17h18"/><path d="m8 21 4-6 4 6"/>')}${snoozeBtn(10,'historySnoozeIndefinite','暂搁','indefinite','<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>')}</section>`;
    openSheet(t.title, `<div class="history-actions" data-title-thread="${escapeHtml(id)}">${copyActions}<section class="history-action-group" aria-label="快捷操作"><span class="history-action-label">快捷操作</span>${historyActionButton(0,'historyRegenTitle','AI 总结标题','<path d="m12 3 1.2 3.8L17 8l-3.8 1.2L12 13l-1.2-3.8L7 8l3.8-1.2L12 3Z"/><path d="m5 14 .8 2.2L8 17l-2.2.8L5 20l-.8-2.2L2 17l2.2-.8L5 14Z"/>')}${historyActionButton(1,'historyManualConfirm',manual?'取消待确认':'设为待确认','<path d="M5 21V4"/><path d="M5 4h11l-2 4 2 4H5"/>',manual?'is-active':'',`data-manual-confirm-tid="${escapeHtml(id)}"`)}${historyActionButton(2,'historyArchive',isThreadArchived(id)?'取消归档':'归档','<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8"/><path d="M10 12h4"/>','',`data-archive-tid="${escapeHtml(id)}"`)}</section>${snoozeActions}<section class="history-action-group" aria-label="排序与管理"><span class="history-action-label">排序与管理</span>${historyActionButton(3,'historyMoveUp','上移','<path d="m6 15 6-6 6 6"/>','',sidebarMovePlan(id,-1)?'':'disabled')}${historyActionButton(4,'historyMoveDown','下移','<path d="m6 9 6 6 6-6"/>','',sidebarMovePlan(id,1)?'':'disabled')}<span class="history-touch-tools">${historyActionButton(5,'historyPin',t.pinned?'取消置顶':'置顶','<path d="M12 17v5"/><path d="M9 3h6l-1 6 3 3v2H7v-2l3-3-1-6Z"/>')}${historyActionButton(6,'historyRename','重命名','<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z"/>')}${historyActionButton(7,'historyDelete','删除','<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="m19 6-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/>','is-danger')}</span></section></div>`);
    $('historyRegenTitle').onclick=()=>regenerateThreadTitle(t.id, $('historyRegenTitle'));
    $('historyManualConfirm').onclick=()=>{closeSheet();void toggleManualConfirm(id);};
    // 暂搁菜单项：关闭面板后调用统一出口（1h/tomorrow/indefinite/clear），列表刷新由其内部完成。
    document.querySelectorAll('#sheetOverlay [data-snooze-mode]').forEach(btn=>{
      btn.onclick=()=>{closeSheet();void window.TailAISidebarTriage?.snoozeThread(id,btn.dataset.snoozeMode);};
    });
    const copy=async(value,label,button)=>{
      const bar=$('historyIdBar');
      const ok=await copyTextSafe(value);
      if(ok){
        // 先播标识条扫光与按钮绿勾，延迟关闭以便反馈完整可见。
        window.TailMotion?.markCopySuccess?.(button,bar);
      }
      showToast(ok?'已复制'+label:'复制失败，请检查剪贴板权限');
      if(ok){
        const closeAfterFeedback=()=>{if(!$('sheetOverlay')?.hidden&&$('historyIdBar')===bar)closeSheet();};
        if(typeof window.setTimeout==='function')window.setTimeout(closeAfterFeedback,360);else closeAfterFeedback();
      }
    };
    if(state.threadHistoryEnabled){
      $('copyHistoryId').onclick=event=>copy(id,'对话 ID',event.currentTarget);
      $('copyHistoryRef').onclick=event=>copy('conversation://'+id,'对话引用',event.currentTarget);
    }
    $('historyArchive').onclick=()=>{closeSheet();toggleThreadArchive(id);};
    $('historyMoveUp').onclick=()=>{closeSheet();moveSidebarThread(id,-1);};
    $('historyMoveDown').onclick=()=>{closeSheet();moveSidebarThread(id,1);};
    $('historyPin').onclick=async()=>{
      closeSheet();
      // 置顶会改变云端会话排序，沿用侧栏行的稳定标识做平滑重排。
      const flip=window.TailMotion?.captureFlip?.($('threadList'),'[data-tid]');
      try{await updateThreadMeta(id,{pinned:t.pinned?0:1});}catch(err){showToast(err.message);}finally{window.TailMotion?.playFlip?.(flip,$('threadList'),'[data-tid]');}
    };
    $('historyRename').onclick=()=>openRenameSheet(t);
    $('historyDelete').onclick=event=>confirmSidebarDelete(event.currentTarget,id,true);
  }
  function selectReference(id, existing=null) {
    if(state.activePcSessionId || !state.threadHistoryEnabled){showToast('请在云端对话中添加引用');return;}
    const origin=draftKey(), epoch=navigation, rows=new Map(), chosen=new Map((existing?.items||[]).map(i=>[i.id,i]));
    let title='', before=null, first=true, busy=false, limit=4;
    openSheet('选择要带给 AI 的消息', `<div id="refPicker"><p id="refHint" role="status">正在读取历史…</p><div id="refChoices"></div><div class="history-actions"><button class="soft-btn" id="refOlder" hidden>更早消息</button><button class="solid-btn" id="refUse" disabled>插入引用</button></div></div>`,true);
    const root=$('refPicker'), live=()=>root.isConnected && !$('sheetOverlay').hidden && origin===draftKey() && epoch===navigation;
    const verb=existing?'更新引用':state.quotes.some(q=>q.threadId)?'替换引用':'插入引用';
    const controls=()=>{const use=$('refUse');use.disabled=busy || !chosen.size || first;use.textContent=`${verb}（${chosen.size}/${limit}）`; $('refOlder').hidden=before==null;$('refOlder').disabled=busy;};
    const rowHtml=i=>`<label class="history-choice"><input type="checkbox" value="${Number(i.id)}" ${chosen.has(i.id)?'checked':''}><span><b>${i.role==='user'?'用户':'助手'} #${Number(i.id)}${i.clipped?' · 仅带入下方节选':''}</b><span class="history-excerpt">${escapeHtml(i.text)}</span></span></label>`;
    const load=async()=>{
      if(busy)return;busy=true;controls();
      try{
        const page=await apiFetch(`/api/threads/${id}/reference`+(before?'?before='+before:''),{silent:true});if(!live())return;
        title=page.title;limit=page.max_selected;before=page.before;
        for(const i of page.items){rows.set(i.id,i);if(chosen.has(i.id))chosen.set(i.id,i);}
        if(first && !existing)page.items.slice(0,limit).forEach(i=>chosen.set(i.id,i));
        first=false;
        $('refHint').textContent=`${title} · 仅发送勾选的正文，每条最多 ${page.excerpt_limit} 字；不含附件、工具记录或思考。`;
        const displayed=new Map([...chosen,...rows]);
        $('refChoices').innerHTML=[...displayed.values()].sort((a,b)=>b.id-a.id).map(rowHtml).join('') || '没有可引用的正文';
      }catch(err){if(live())$('refHint').textContent=err.message;}finally{busy=false;if(live())controls();}
    };
    root.onchange=e=>{const box=e.target;if(box.type!=='checkbox')return;const mid=Number(box.value);
      if(box.checked && chosen.size>=limit){box.checked=false;showToast(`最多选择 ${limit} 条，请先取消一条`);return;}
      if(box.checked)chosen.set(mid,rows.get(mid)||existing?.items.find(i=>i.id===mid));else chosen.delete(mid);controls();};
    $('refOlder').onclick=load;
    $('refUse').onclick=()=>{if(!live() || !chosen.size)return;
      state.quotes=state.quotes.filter(q=>!q.threadId);state.quotes.push({threadId:id,title,items:[...chosen.values()].sort((a,b)=>a.id-b.id)});
      storeDraft();renderQuoteTray();closeSheet();focusWithoutKeyboard($('promptInput'));};
    load();
  }
  async function jumpHistory(id, mid=0) {
    if(!/^[0-9a-f]{12}$/.test(id))return;
    closeSheet();closeBranch();state.sideScope='cloud';renderThreads();
    await selectThread(id,true);
    if(state.activeThread?.id!==id || !mid)return;
    const epoch=navigation;
    while(navigation===epoch && historyPage.before>mid && !state.messages.some(m=>m.id===mid)){
      const before=historyPage.before;await loadOlder();if(historyPage.before===before)break;
    }
    if(navigation!==epoch)return;
    const idx=state.messages.findIndex(m=>m.id===mid);
    if(idx>=0 && !cards.has(mid))renderStream();
    const el=cards.get(mid)?.node;
    if(el){follow=false;if(typeof markChatScrollIntent==='function')markChatScrollIntent(300);el.scrollIntoView({block:'center'});el.classList.add('branch-anchor');setTimeout(()=>el.classList.remove('branch-anchor'),1500);}
    else showToast('对话已打开，命中消息未能定位或已删除');
  }
  function openHistorySearch() {
    openSheet('搜索云端历史', `<input type="search" id="historyQuery" class="clean-input" maxlength="160" placeholder="对话标题、ID（含前缀/原生 UUID）或消息正文" aria-label="搜索云端历史"><p id="historyHint" role="status">输入关键词开始搜索</p><div id="historyHits"></div>`,true);
    const input=$('historyQuery'),hits=$('historyHits'),hint=$('historyHint');let timer,controller,seq=0;
    input.oninput=()=>{clearTimeout(timer);controller?.abort();const q=input.value.trim(), version=++seq;hits.replaceChildren();hint.textContent=q?'正在查找…':'输入关键词开始搜索';if(!q)return;
      timer=setTimeout(async()=>{if(!input.isConnected || $('sheetOverlay').hidden)return;controller=new AbortController();try{
        const data=await apiFetch('/api/history/search?q='+encodeURIComponent(q),{signal:controller.signal,silent:true,cache:'no-store'});
        if(version!==seq || !input.isConnected)return;
        hint.textContent=data.more?'仅显示最近更新的 30 个匹配对话，请缩小关键词':`${data.results.length} 个匹配对话`;
        hits.innerHTML=data.results.map(r=>`<button type="button" class="history-hit" data-hit="${escapeHtml(r.id)}" data-message="${Number(r.message_id)||0}"><b>${escapeHtml(r.title)}</b><small>${escapeHtml(fmtFullTime(r.updated_at))} · ${escapeHtml(r.id)}</small><span>${escapeHtml(r.snippet||'标题匹配')}</span></button>`).join('');
      }catch(err){if(version===seq && err.name!=='AbortError')hint.textContent=err.message;}},220);};
    hits.onclick=e=>{const hit=e.target.closest('[data-hit]');if(hit)jumpHistory(hit.dataset.hit,Number(hit.dataset.message)).catch(err=>showToast(err.message));};focusWithoutKeyboard(input);
  }
  function updateHistoryLocation(id) {
    if(!state.threadHistoryEnabled || typeof history==='undefined')return;
    if(id || location.hash.startsWith('#thread=')){
      const curState=(typeof history!=='undefined'&&history.state&&typeof history.state==='object')?history.state:null;
      history.replaceState(curState,'',location.pathname+location.search+(id?'#thread='+id:''));
    }
  }

  function renderQuoteTray() {
    syncComposerActions();
    const tray = $('quoteTray');
    if (!tray) return;
    if (!state.quotes.length) {
      tray.hidden = true;
      tray.innerHTML = '';
      return;
    }
    tray.hidden = false;
    tray.innerHTML = state.quotes.map((q, idx) => q.threadId ? `<div class="quote-card-item"><div class="quote-card-body">${referenceLink(q.threadId,state.threads.find(row => row.id === q.threadId)?.title || q.title)}<button type="button" class="soft-btn is-sm" data-edit-reference="${idx}">查看 / 修改 ${q.items.length} 条节选</button></div><button type="button" class="quote-card-del" data-del-quote="${idx}" aria-label="移除对话引用">✕</button></div>` : `
      <div class="quote-card-item">
        <div class="quote-card-body">
          <div class="quote-card-src">❝ 引用 ${escapeHtml(q.source || '回复')}</div>
          <div class="quote-card-txt">${escapeHtml(q.text)}</div>
          <div class="quote-card-comment">${q.comment?'批注：'+escapeHtml(q.comment):'无独立批注，随下方输入框发送'}</div>
        </div>
        <button type="button" class="soft-btn is-sm" data-edit-quote="${idx}">编辑</button>
        <button type="button" class="soft-btn is-sm" data-del-quote="${idx}">✕ 删除</button>
      </div>
    `).join('');
  }

  function cloneQuotes(quotes){return JSON.parse(JSON.stringify(quotes));}
  let quoteEditor=null, pendingQuoteSlots=null;
  function positionQuoteEditor(){
    if(!quoteEditor)return;
    const panel=$('inlineQuotePopover'),input=$('inlineQuoteInput'),view=window.visualViewport;
    const width=view?.width??window.innerWidth,height=view?.height??window.innerHeight;
    const left=view?.offsetLeft||0,top=view?.offsetTop||0,mobile=window.innerWidth<=640,gap=mobile?0:8;
    panel.style.width=Math.min(mobile?width:430,width-2*gap)+'px';panel.style.maxHeight=(height-2*gap)+'px';
    input.style.height='auto';input.style.height=Math.min(input.scrollHeight+2,height*.35)+'px';
    const rect=quoteEditor.rect,w=panel.offsetWidth,h=panel.offsetHeight;
    const x=rect?rect.left:(width-w)/2+left;
    const y=rect?(rect.bottom+h+2*gap<=top+height?rect.bottom+gap:rect.top-gap-h):(height-h)/2+top;
    panel.style.left=(mobile?left:Math.max(left+gap,Math.min(left+width-w-gap,x)))+'px';
    panel.style.top=(mobile?top+height-h:Math.max(top+gap,Math.min(top+height-h-gap,y)))+'px';
  }
  function openQuoteEditor(text,source,rect=null){
    text=String(text||'').trim().slice(0,2400);if(!text)return;
    const existing=state.quotes.find(item=>!item.threadId && item.text===text);
    quoteEditor={text,source:existing?.source||source||'助手回复',rect,key:draftKey()};
    $('inlineQuoteSource').textContent='❝ '+quoteEditor.source;$('inlineQuotePreview').textContent=text;
    $('inlineQuoteInput').value=existing?.comment||'';$('selectionPopover').hidden=true;
    $('inlineQuotePopover').hidden=false;positionQuoteEditor();focusWithoutKeyboard($('inlineQuoteInput'));
  }
  function closeQuoteEditor(){if(quoteEditor){quoteEditor=null;$('inlineQuotePopover').hidden=true;}}
  function finishQuoteEditor(action){
    if(!quoteEditor)return;
    if(action==='cancel'){closeQuoteEditor();return;}
    const {text,source,key}=quoteEditor;if(key!==draftKey()){closeQuoteEditor();return;}
    const input=$('inlineQuoteInput'),comment=action==='quote'?'':input.value.trim();
    if(action==='add' && !comment){showToast('请先填写批注，或选择「仅引用」');focusWithoutKeyboard(input);return;}
    const index=state.quotes.findIndex(item=>!item.threadId && item.text===text);
    const reserved=pendingQuoteSlots?.key===key?pendingQuoteSlots.texts:[];
    if(reserved.includes(text)){showToast('这段引用正在发送，请等待发送结果');return;}
    if(index>=0)state.quotes[index]={text,source,comment};
    else if(state.quotes.filter(item=>!item.threadId).length+reserved.length<8)state.quotes.push({text,source,comment});
    else {showToast('最多可添加 8 条划词引用，请先移除一条');return;}
    closeQuoteEditor();storeDraft();renderQuoteTray();
    if(action==='send')return sendOrStop();
    focusWithoutKeyboard($('promptInput'));
  }
  function bindQuoteEditor(){
    const panel=$('inlineQuotePopover'),input=$('inlineQuoteInput');
    input.addEventListener('input',positionQuoteEditor);
    panel.addEventListener('keydown',event=>{
      if(event.isComposing || event.keyCode===229)return;
      if(event.key==='Escape'){event.preventDefault();event.stopPropagation();finishQuoteEditor('cancel');}
      else if(event.target===input && event.key==='Enter' && !event.shiftKey && !event.altKey && enterSubmits(event)){event.preventDefault();event.stopPropagation();finishQuoteEditor(event.ctrlKey||event.metaKey?'send':'add');}
    });
    panel.addEventListener('click',event=>{const button=event.target.closest('[data-quote-action]');if(button)finishQuoteEditor(button.dataset.quoteAction);});
    document.addEventListener('click',event=>{
      if(!quoteEditor || panel.contains(event.target))return;
      if(!input.value.trim()){closeQuoteEditor();return;}
      event.preventDefault();event.stopImmediatePropagation();showToast('批注尚未提交，请先添加或取消');focusWithoutKeyboard(input);
    },true);
    window.addEventListener('resize',positionQuoteEditor);
    for(const event of ['resize','scroll'])window.visualViewport?.addEventListener(event,positionQuoteEditor);
  }

  // 纯图标刷新按钮共享反馈：只替换 SVG，完成态按 key 保活，重绘不延长 1200ms 窗口。
  const IconButtonFeedback = (() => {
    const DONE_MS = 1200;
    const buttonStates = new WeakMap();
    const activeByKey = new Map();
    const idleByKey = new Map();

    function normalizeKey(key) {
      if (key === undefined || key === null) return null;
      if (typeof key === 'string') return key.trim() || null;
      return key;
    }
    function reducedMotion() {
      try { return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true; }
      catch (_) { return false; }
    }
    function motionStyle() {
      return reducedMotion() ? ' style="animation:none;will-change:auto"' : '';
    }
    function refreshSvg(done = false, spinning = false) {
      const style = motionStyle();
      if (done) {
        return '<svg class="usage-refresh-ico usage-refresh-done-ico" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"' + style + '><path d="M3.5 8.5 6.5 11.5 12.5 5"/></svg>';
      }
      return '<svg class="usage-refresh-ico' + (spinning ? ' is-spinning' : '') + '" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"' + style + '><path d="M13.5 6.5A5.5 5.5 0 1 0 13 11"/><path d="M13.5 2.5v4h-4"/></svg>';
    }
    function hasDoneMarkup(html) {
      return String(html || '').includes('usage-refresh-done-ico');
    }
    function isDoneButton(btn) {
      return hasDoneMarkup(btn.innerHTML) || btn.classList?.contains?.('is-refresh-done') === true;
    }
    function clearStateClasses(btn) {
      btn.classList?.remove?.('is-busy', 'is-spinning', 'is-refresh-done', 'is-refresh-restoring', 'is-feedback-ok', 'is-feedback-error');
    }
    function remember(btn, opts, cacheKey = false) {
      let record = buttonStates.get(btn);
      const key = normalizeKey(opts.key === undefined ? record?.key : opts.key);
      const idleTitle = String(opts.idleTitle || btn.dataset?.iconIdleTitle || btn.getAttribute?.('title') || btn.getAttribute?.('aria-label') || '刷新');
      const cachedHtml = key !== null ? idleByKey.get(key) : '';
      const optionHtml = typeof opts.idleHtml === 'string' && opts.idleHtml.trim() && !hasDoneMarkup(opts.idleHtml)
        ? opts.idleHtml
        : '';
      const currentHtml = !isDoneButton(btn) ? String(btn.innerHTML || '') : '';
      const html = cachedHtml
        || (record && key !== record.key ? optionHtml : '')
        || record?.html
        || optionHtml
        || currentHtml
        || refreshSvg();
      if (record) {
        record.idleTitle = idleTitle;
        record.html = hasDoneMarkup(html) ? refreshSvg() : html;
      } else {
        record = {
          html: hasDoneMarkup(html) ? refreshSvg() : html,
          idleTitle,
          disabled: Boolean(btn.disabled),
          key: null,
          timer: null,
          until: 0,
        };
        buttonStates.set(btn, record);
      }
      if (btn.dataset) btn.dataset.iconIdleTitle = idleTitle;
      if (cacheKey && key !== null && !idleByKey.has(key)) idleByKey.set(key, record.html);
      return record;
    }
    function cancelKey(key, exceptButton = null) {
      if (key === null) return;
      const active = activeByKey.get(key);
      if (!active) {
        idleByKey.delete(key);
        return;
      }
      if (active.timer !== null) clearTimeout(active.timer);
      activeByKey.delete(key);
      for (const btn of active.buttons) {
        if (btn !== exceptButton) restoreButton(btn, false);
      }
      idleByKey.delete(key);
    }
    function restoreButton(btn, restoring) {
      const record = buttonStates.get(btn);
      if (!record) return btn;
      const cachedHtml = record.key !== null ? idleByKey.get(record.key) : '';
      if (cachedHtml) record.html = cachedHtml;
      if (hasDoneMarkup(record.html)) record.html = refreshSvg();
      if (record.timer !== null) clearTimeout(record.timer);
      buttonStates.delete(btn);
      record.key = null;
      clearStateClasses(btn);
      btn.classList?.toggle?.('is-refresh-restoring', Boolean(restoring));
      btn.disabled = record.disabled;
      btn.removeAttribute?.('aria-busy');
      btn.setAttribute?.('title', record.idleTitle);
      btn.setAttribute?.('aria-label', record.idleTitle);
      btn.innerHTML = record.html;
      if (record.html.includes('data-ic')) {
        if (typeof injectIcons === 'function') injectIcons(btn);
        else {
          const slot = btn.querySelector?.('span[data-ic="refresh"]');
          if (slot && !slot.querySelector?.('svg') && ICONS.refresh) slot.innerHTML = ICONS.refresh;
        }
      }
      return btn;
    }
    function finishKey(key, active) {
      if (activeByKey.get(key) !== active) return;
      if (active.timer !== null) clearTimeout(active.timer);
      activeByKey.delete(key);
      for (const btn of active.buttons) restoreButton(btn, true);
      idleByKey.delete(key);
    }
    function expireIfNeeded(key, active) {
      if (active.until > Date.now()) return false;
      finishKey(key, active);
      return true;
    }
    function setBusy(btn, opts = {}) {
      if (!btn || typeof btn !== 'object') return null;
      const options = opts && typeof opts === 'object' ? opts : {};
      const previous = buttonStates.get(btn);
      if (previous?.timer !== null && previous?.timer !== undefined) clearTimeout(previous.timer);
      if (previous) cancelKey(previous.key, btn);
      const record = remember(btn, options, true);
      record.timer = null;
      record.key = normalizeKey(options.key);
      record.phase = 'busy';
      clearStateClasses(btn);
      btn.classList?.add?.('is-busy', 'is-spinning');
      btn.disabled = true;
      btn.setAttribute?.('aria-busy', 'true');
      const tip = String(options.busyTitle || options.title || '刷新中…');
      btn.setAttribute?.('title', tip);
      btn.setAttribute?.('aria-label', tip);
      btn.innerHTML = refreshSvg(false, true);
      return btn;
    }
    function setDone(btn, opts = {}) {
      if (!btn || typeof btn !== 'object') return null;
      const options = opts && typeof opts === 'object' ? opts : {};
      const previous = buttonStates.get(btn);
      if (previous?.timer !== null && previous?.timer !== undefined) clearTimeout(previous.timer);
      if (previous) cancelKey(previous.key, btn);
      const record = remember(btn, options, true);
      record.timer = null;
      const key = normalizeKey(options.key === undefined ? record.key : options.key);
      record.key = key;
      record.phase = 'done';
      clearStateClasses(btn);
      btn.classList?.add?.('is-refresh-done');
      btn.disabled = false;
      btn.removeAttribute?.('aria-busy');
      const tip = String(options.doneTitle || options.title || '已刷新');
      btn.setAttribute?.('title', tip);
      btn.setAttribute?.('aria-label', tip);
      btn.innerHTML = refreshSvg(true);
      const requested = Number(options.duration ?? options.restoreMs ?? DONE_MS);
      const duration = Number.isFinite(requested) ? Math.max(0, requested) : DONE_MS;
      record.until = Date.now() + duration;
      if (key !== null) {
        const until = record.until;
        const active = { buttons: new Set([btn]), until, timer: null };
        activeByKey.set(key, active);
        active.timer = setTimeout(() => finishKey(key, active), duration);
      } else {
        record.timer = setTimeout(() => {
          if (buttonStates.get(btn) !== record || record.phase !== 'done') return;
          restoreButton(btn, true);
        }, duration);
      }
      return btn;
    }
    function setError(btn, opts = {}) {
      if (!btn || typeof btn !== 'object') return null;
      const options = opts && typeof opts === 'object' ? opts : {};
      const record = remember(btn, options);
      cancelKey(record.key, btn);
      record.key = null;
      record.phase = 'error';
      restoreButton(btn, false);
      btn.classList?.add?.('is-feedback-error');
      const tip = String(options.errorTitle || options.title || '刷新失败，请重试');
      btn.setAttribute?.('title', tip);
      btn.setAttribute?.('aria-label', tip);
      return btn;
    }
    function restore(btn, opts = {}) {
      if (!btn || typeof btn !== 'object') return null;
      const options = opts && typeof opts === 'object' ? opts : {};
      const record = buttonStates.get(btn);
      if (!record) return btn;
      const cachedHtml = record.key !== null ? idleByKey.get(record.key) : '';
      if (cachedHtml) record.html = cachedHtml;
      cancelKey(record.key, btn);
      record.key = null;
      return restoreButton(btn, options.restoring !== false);
    }
    function sync(btn, key, opts = {}) {
      if (!btn || typeof btn !== 'object') return false;
      const normalized = normalizeKey(key);
      if (normalized === null) return false;
      const active = activeByKey.get(normalized);
      if (!active) return false;
      if (expireIfNeeded(normalized, active)) return false;
      const options = opts && typeof opts === 'object' ? opts : {};
      const previous = buttonStates.get(btn);
      if (previous && previous.key !== normalized) cancelKey(previous.key, btn);
      const record = remember(btn, options);
      record.key = normalized;
      record.phase = 'done';
      active.buttons.add(btn);
      clearStateClasses(btn);
      btn.classList?.add?.('is-refresh-done');
      btn.disabled = false;
      btn.removeAttribute?.('aria-busy');
      const tip = String(options.doneTitle || options.title || '已刷新');
      btn.setAttribute?.('title', tip);
      btn.setAttribute?.('aria-label', tip);
      btn.innerHTML = refreshSvg(true);
      return true;
    }
    function isDoneActive(keyOrBtn) {
      if (!keyOrBtn) return false;
      let key = normalizeKey(keyOrBtn);
      if (keyOrBtn && typeof keyOrBtn === 'object') {
        const record = buttonStates.get(keyOrBtn);
        if (!record || record.phase !== 'done') return false;
        key = record.key;
        if (key === null) {
          if (record.until > Date.now()) return true;
          restoreButton(keyOrBtn, true);
          return false;
        }
      }
      if (key === null) return false;
      const active = activeByKey.get(key);
      if (!active) return false;
      if (expireIfNeeded(key, active)) return false;
      return typeof keyOrBtn !== 'object' || active.buttons.has(keyOrBtn);
    }
    return Object.freeze({ setBusy, setDone, setError, restore, sync, isDoneActive });
  })();
  if (typeof globalThis !== 'undefined') globalThis.IconButtonFeedback = IconButtonFeedback;
  if (typeof window !== 'undefined') window.IconButtonFeedback = IconButtonFeedback;
