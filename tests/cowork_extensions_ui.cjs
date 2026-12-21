'use strict';
// Cowork / MCP / CLI / Cron 三端 5 视口无头 Chromium 实测。
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '../static');

async function* scenario() {
  const check = (ok, msg) => { if (!ok) throw Error(msg); };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(test, label) {
    for (let i = 0; i < 150; i++) {
      if (test()) return;
      await sleep(20);
    }
    throw Error(label);
  }
  const one = (parent, sel) => { const el = parent.querySelector(sel); check(el, '找不到 ' + sel); return el; };
  const all = (parent, sel) => Array.from(parent.querySelectorAll(sel));
  const overflow = (el, label) => check(el.scrollWidth <= el.clientWidth, label + ' 横向溢出 ' + el.scrollWidth + '>' + el.clientWidth);
  const fontSize = (el, label) => check(parseFloat(getComputedStyle(el).fontSize) >= 16, label + ' 字号 < 16px');
  async function tap(el, label) {
    check(el && el.isConnected, label + ' 不存在');
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    await sleep(12);
    const r = el.getBoundingClientRect();
    check(r.width > 0 && r.height > 0 && r.left >= -1 && r.right <= innerWidth + 1 && r.top >= -1 && r.bottom <= innerHeight + 1,
      label + ' 不在可视区域内 ' + JSON.stringify({ left:r.left, right:r.right, top:r.top, bottom:r.bottom, width:innerWidth, height:innerHeight }));
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    check(hit && (hit === el || el.contains(hit)), label + ' 点击被遮挡：' + (hit && hit.outerHTML.slice(0, 160)));
    el.click();
    await sleep(15);
  }
  async function tapSel(sel, label, parent = document) { await tap(one(parent, sel), label); }
  const sheet = () => $('sheetPanel');
  const sheetBody = () => $('sheetBody');
  const sheetOpen = () => !$('sheetOverlay').hidden;
  const cleanSheet = () => { window.CoworkPreviewBoard?.stopPreviewTimer?.(); closeSheet(); };
  async function openSettingsForViewport(label) {
    if (innerWidth <= 860 && !$('sidebar').classList.contains('is-mobile-open')) {
      await tapSel('#toggleSidebarBtn', label + ' 展开移动侧栏');
      const deadline = Date.now() + 1500;
      while ($('sideSettingsBtn').getBoundingClientRect().left < 0 && Date.now() < deadline) await sleep(20);
      check($('sideSettingsBtn').getBoundingClientRect().left >= 0, label + ' 移动侧栏 1500ms 内未展开');
    }
    await tapSel('#sideSettingsBtn', label + ' 打开设置');
  }

  const assistants = [
    { id: 'general', name: '通用助手' },
    { id: 'coder', name: '编程助手' }
  ];
  let skills = [
    { slug: 'local-colab', name: '本机 Colab', layer: 'local', source: 'Claude', summary: '本机发现的 Colab 技能', tags: ['cloud'] },
    { slug: 'builtin-review', name: '代码审查', layer: 'builtin', description: '内置审查技能' },
    { slug: 'custom-write', name: '技术写作', layer: 'custom', description: '自定义写作技能' },
    { slug: 'workspace-test', name: '项目测试', layer: 'workspace', source: '工作区', description: '工作区测试技能' }
  ];
  let mcpServers = [
    { id: 'filesystem', name: '文件系统 MCP', transport: 'stdio', command: 'npx', args: ['-y', 'server-filesystem', '/tmp'], target_cli: 'Claude', enabled: true, env: { ROOT: '/tmp' }, targets: ['claude', 'gemini'] }
  ];
  const detectedMcp = {
    claude: [{ id: 'google-colab', name: 'Google Colab', transport: 'stdio', command: 'uvx', args: ['google-colab-mcp'], description: 'Colab MCP', source_path: '/home/mock/.claude.json' }],  // privacy-audit: ignore
    codex: [{ id: 'google-colab', name: 'Google Colab', transport: 'stdio', command: 'uvx', args: ['google-colab-mcp'], source_path: '/home/mock/.codex/config.toml' }],  // privacy-audit: ignore
    gemini: [{ id: 'google-colab', name: 'Google Colab', transport: 'stdio', command: 'uvx', args: ['google-colab-mcp'], source_path: '/home/mock/.gemini/settings.json' }],  // privacy-audit: ignore
    droid: [{ id: 'droid-extra', name: 'Droid 扩展', transport: 'http', url: 'https://example.test/mcp', targets: ['droid'] }]
  };
  const fileData = {
    'src/main.js': { content: "console.log('cowork preview');\n", etag: 'code-v1', mtime_ns: '1' },
    'README.md': { content: '# Cowork\n\n实时预览验证。', rendered_html: '<h1>Cowork</h1><p>实时预览验证。</p>', etag: 'md-v1', mtime_ns: '1' },
    'data/sample.csv': { csv_rows: [['名称', '状态'], ['MCP', '通过'], ['Cron', '通过']], etag: 'csv-v1', mtime_ns: '1' }
  };
  const calls = [];
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, opts = {}) => {
    const url = String(input), method = opts.method || 'GET';
    let body = null;
    try { body = opts.body ? JSON.parse(opts.body) : null; } catch (_) {}
    if (!url.startsWith('/api/')) return realFetch(input, opts);
    calls.push({ url, method, body });
    const json = data => Response.json(data);
    if (url === '/api/auth/status') return json({ unlocked: true, has_password: false, has_passcode: false, admin_node_bypass: false, username: '' });
    if (url === '/api/assistants') return json({ assistants });
    if (url.startsWith('/api/skills?')) return json({ skills });
    if (/^\/api\/skills\/[^/?]+(?:\?|$)/.test(url)) {
      const slug = decodeURIComponent(url.match(/^\/api\/skills\/([^/?]+)/)[1]);
      const item = skills.find(s => (s.slug || s.id) === slug) || {};
      return json({ ...item, body: '# ' + (item.name || slug) + '\n\n这是按需加载的完整正文。' });
    }
    if (url === '/api/skills/custom' && method === 'POST') {
      const created = { ...body, layer: 'custom' };
      skills.push(created);
      return json(created);
    }
    if (url.startsWith('/api/skills/custom/') && method === 'DELETE') {
      const slug = decodeURIComponent(url.split('/').pop());
      skills = skills.filter(s => (s.slug || s.id) !== slug);
      return json({ ok: true });
    }
    if (/^\/api\/threads\/[^/]+\/cowork$/.test(url) && method === 'PUT') return json({ ok: true });
    if (url === '/api/preview/tree') return json([
      { name: 'src', rel: 'src', type: 'dir', children: [{ name: 'main.js', rel: 'src/main.js', type: 'file' }] },
      { name: 'README.md', rel: 'README.md', type: 'file' },
      { name: 'data', rel: 'data', type: 'dir', children: [{ name: 'sample.csv', rel: 'data/sample.csv', type: 'file' }] }
    ]);
    if (url === '/api/preview/tools') return json({ office_cli: true, libreoffice: true });
    if (url.startsWith('/api/preview/file?path=')) {
      const rel = decodeURIComponent(url.split('path=')[1].split('&')[0]);
      return json(fileData[rel] || { content: rel, etag: 'v1', mtime_ns: '1' });
    }
    if (url.startsWith('/api/preview/stat?path=')) {
      const rel = decodeURIComponent(url.split('path=')[1].split('&')[0]);
      return json({ etag: (fileData[rel] || {}).etag || 'v1' });
    }
    if (url.startsWith('/api/preview/git-history?path=')) return json([
      { commit: 'abc123', message: '初始化预览样例', time: '2026-12-07 09:00' },
      { commit: 'def456', message: '更新文档', time: '2026-12-07 09:10' }
    ]);
    if (url.startsWith('/api/preview/git-revision?path=')) return json({ diff: '-旧内容\n+新内容', content: '新内容' });
    if (/^\/api\/threads\/[^/]+\/subagent-board$/.test(url)) return json({
      stats: { total: 4, running: 1, review: 1, done: 1, files_changed: 6, duration_ms: 120000, cost: 0.25 },
      tasks: [
        { run_id: 'run-1', title: '实现 MCP 配置中心', lane: 'running', status: 'running', files_changed: 2, duration_ms: 30000 },
        { run_id: 'run-2', title: '审查 CLI 自动发现', lane: 'review', status: 'awaiting_review', files_changed: 1, duration_ms: 45000 },
        { run_id: 'run-3', title: 'Cron 速填助手', lane: 'done', status: 'done', files_changed: 3, duration_ms: 45000 },
        { run_id: 'run-4', title: '旧接口迁移', lane: 'failed', status: 'failed', files_changed: 0, duration_ms: 10000 }
      ]
    });
    if (url === '/api/mcp/detect') return json(detectedMcp);
    if (url === '/api/mcp/servers' && method === 'GET') return json({ servers: mcpServers });
    if (url === '/api/mcp/servers' && method === 'POST') {
      if (!body?.dry_run) mcpServers.push({ ...body, enabled: true });
      return json({ ok: true, dry_run: !!body?.dry_run });
    }
    if (url === '/api/mcp/import-detected') return json({ imported: 1, skipped: 1, total: 2 });
    if (url === '/api/mcp/sync' && method === 'POST') return json({ results: [
      { target: 'Claude', ok: true, backup_path: '/tmp/claude.bak' },
      { cli: 'Codex', ok: true, backup_path: '/tmp/codex.bak' }
    ] });
    if (url === '/api/builtin-agent' && method === 'GET') return json({ enabled: true, provider: 'openai', model: 'gpt-4o' });
    if (url.startsWith('/api/cli-discovery')) return json({
      cores: [{ name: 'claude', version: '1.0', acp: true, enabled: true }, { name: 'codex', version: '2.0', enabled: true }],
      extras: [{ name: 'custom-cli', version: '0.1', custom: true, enabled: false }]
    });
    if (url === '/api/cron/presets') return json({ presets: [
      { label: '每天上午9点', expr: '0 9 * * *' }, { label: '每周一上午9点', expr: '0 9 * * 1' },
      { label: '每30分钟', expr: '*/30 * * * *' }, { label: '每小时', expr: '0 * * * *' },
      { label: '每天午夜', expr: '0 0 * * *' }, { label: '每周日晚上8点', expr: '0 20 * * 0' },
      { label: '每月1号', expr: '0 9 1 * *' }, { label: '工作日早上8点', expr: '0 8 * * 1-5' }
    ] });
    if (url === '/api/cron/parse-natural') return json({
      ok: true, schedule_kind: 'cron', schedule_expr: '0 9 * * 1', human_desc: '每周一 09:00 执行',
      next_runs: [{ local_text: '2026-12-28 09:00' }]
    });
    if (url === '/api/cron/preview') {
      // 对齐后端真实契约：按 schedule_kind 校验对应表达式字段
      const kind = body?.schedule_kind;
      const exprField = { cron: 'cron_expr', daily: 'daily_time', interval: 'interval_minutes', once: 'run_at' }[kind];
      if (!kind || !exprField || body?.[exprField] === undefined || body?.[exprField] === '') {
        return Response.json({ detail: '调度参数无效' }, { status: 400 });
      }
      return json({
        ok: true, schedule_kind: kind, schedule_expr: String(body?.[exprField] || ''),
        human_desc: '每周一 09:00 执行',
        next_runs: [{ local_text: '2026-12-28 09:00' }, { local_text: '2027-01-04 09:00' }]
      });
    }
    if (url === '/api/dots' && method === 'POST') {
      if (!body?.title || !body?.goal_prompt || !body?.schedule_kind || !body?.schedule_expr) {
        return Response.json({ detail: '任务字段不完整' }, { status: 400 });
      }
      return json({ ok: true, task: { id: 'dot_cron_1', title: body.title } });
    }
    return json({});
  };

  sessionStorage.clear();
  state.activeThreadId = 'cowork-ui-thread';
  state.threads = [];
  state.messages = [];
  state.engines = [
    { id: 'claude', name: 'Claude', logged_in: true, installed: true, preset_models: [{ id: 'claude-4', label: 'Claude 4' }] },
    { id: 'codex', name: 'Codex', installed: true },
    { id: 'gemini', name: 'Gemini', installed: false },
    { id: 'kimi', name: 'Kimi', installed: false },
    { id: 'workbuddy', name: 'WorkBuddy', installed: true }
  ];
  state.selectedEngine = 'claude';
  state.selectedModel = 'claude-4';
  state.selectedWorkspace = { dir: '/tmp/cowork-ui', path: '/tmp/cowork-ui', name: 'Cowork UI' };
  state.workspaceDir = '/tmp/cowork-ui';
  state.uiPrefs.drawer_open = false;
  state.uiPrefs.drawer_pinned = false;
  bindEvents();
  syncControlsUI();

  for (const [width, height, theme] of [[1440, 900, 'light'], [1024, 768, 'dark'], [820, 1180, 'light'], [390, 844, 'light'], [360, 780, 'dark']]) {
    yield { width, height };
    await until(() => innerWidth === width && innerHeight === height, '视口未切换');
    document.documentElement.dataset.theme = theme;
    cleanSheet();
    // 每个视口从同一份托管配置开始，避免上一视口的导入操作污染后续断言。
    mcpServers = [
      { id: 'filesystem', name: '文件系统 MCP', transport: 'stdio', command: 'npx', args: ['-y', 'server-filesystem', '/tmp'], target_cli: 'Claude', enabled: true, env: { ROOT: '/tmp' }, targets: ['claude', 'gemini'] }
    ];
    if (!$('overviewDrawer').hidden) $('drawerClose').click();
    if ($('sidebar').classList.contains('is-mobile-open')) $('sidebarBackdrop').click();
    await sleep(60);
    check(window.coworkConsoleErrors.length === 0, width + ' 首页 console error：' + window.coworkConsoleErrors.join(' | '));
    check(window.coworkPageErrors.length === 0, width + ' 首页 pageerror：' + window.coworkPageErrors.join(' | '));
    overflow(document.documentElement, width + ' 首页');

    // 输入栏已移除技能按钮，更多弹层仅保留出口切换；设置页入口另行验收。
    // 新四端设计：技能入口已上移到顶栏/更多抽屉，输入栏内不再保留重复的 coworkChipBtn。
    check(!document.querySelector('.composer-island #coworkChipBtn, .composer-bar #coworkChipBtn, .composer-input-shell #coworkChipBtn'), width + ' 输入栏仍存在 coworkChipBtn');
    one(document, '#exitChipBtn');
    one(document, '#composerMoreBtn');

    // 右侧抽屉：实时预览。
    if (width <= 640) {
      await tapSel('#topMoreBtn', width + ' 打开更多抽屉');
      await until(() => sheetOpen() && sheetBody().querySelector('.top-more-sheet'), width + ' 更多抽屉未打开');
      await tapSel('[data-more-proxy="toggleDrawerBtn"]', width + ' 更多抽屉-工作台概览', sheetBody());
    } else {
      await tapSel('#toggleDrawerBtn', width + ' 打开概览抽屉');
    }
    await until(() => !$('overviewDrawer').hidden, width + ' 概览抽屉未打开');
    overflow($('overviewDrawer'), width + ' 概览抽屉');
    await tapSel('[data-drawer-tool="preview"]', width + ' 实时预览入口', $('overviewDrawer'));
    await until(() => sheetOpen() && sheetBody().querySelectorAll('.ptree-file').length === 3, width + ' 预览目录树未加载；title=' + $('sheetTitle').textContent + '；pageErrors=' + window.coworkPageErrors.join('|') + '；previewCalls=' + JSON.stringify(calls.filter(c => c.url.includes('/api/preview/'))) + '；body=' + sheetBody().innerHTML.slice(0, 240));
    check(sheetBody().querySelectorAll('.ptree-dir').length === 2, width + ' 预览目录未展示');
    check(sheetBody().textContent.includes('OfficeCLI') && sheetBody().textContent.includes('LibreOffice'), width + ' Office 徽标缺失');
    check(sheetBody().querySelectorAll('.tool-badge.ok').length === 2, width + ' Office 徽标未就绪');
    for (const rel of ['src/main.js', 'README.md', 'data/sample.csv']) {
      await tapSel('[data-open="' + rel + '"]', width + ' 打开预览 ' + rel, sheetBody());
      await until(() => sheetBody().querySelector('.ptab.is-active')?.textContent.includes(rel.split('/').pop()), width + ' 预览标签未激活 ' + rel);
    }
    check(sheetBody().querySelector('.preview-csv'), width + ' CSV 内容未渲染');
    await tapSel('[data-tab="0"]', width + ' 切换代码标签', sheetBody());
    await until(() => sheetBody().querySelector('.preview-code'), width + ' 代码预览未渲染');
    await tapSel('#pvToggle', width + ' 切换编辑模式', sheetBody());
    check(sheetBody().querySelector('#previewEditor'), width + ' 编辑模式未打开');
    await tapSel('#pvToggle', width + ' 切回预览模式', sheetBody());
    await tapSel('#pvHistory', width + ' 版本历史', sheetBody());
    await until(() => sheetBody().querySelectorAll('[data-rev]').length === 2, width + ' 版本历史未加载');
    await tapSel('[data-rev="abc123"]', width + ' 查看版本差异', sheetBody());
    await until(() => sheetBody().querySelector('.prev-diff'), width + ' 版本差异未渲染');
    await tapSel('#pvAuto', width + ' 开启自动同步', sheetBody());
    check(CoworkPreviewBoard.preview.timer != null, width + ' 自动同步定时器未启动');
    overflow(sheet(), width + ' 实时预览弹窗');
    await tapSel('#sheetCloseBtn', width + ' 关闭实时预览');
    check(CoworkPreviewBoard.preview.timer === null, width + ' 关闭弹窗后自动同步定时器未清零');
    check(!sheetOpen(), width + ' 实时预览未关闭');

    // 右侧抽屉：并行看板。
    await tapSel('[data-drawer-tool="board"]', width + ' 并行看板入口', $('overviewDrawer'));
    await until(() => sheetOpen() && sheetBody().querySelectorAll('.blane').length === 4, width + ' 并行看板未加载');
    check(sheetBody().querySelectorAll('.bstat').length === 8, width + ' 看板汇总胶囊不完整');
    check(all(sheetBody(), '.blane-title').map(el => el.textContent.replace(/（\d+）$/, '')).join('|') === '运行中|回交主审|已完成|失败', width + ' 四泳道不完整');
    check(sheetBody().querySelectorAll('.bcard').length === 4, width + ' 看板任务卡片不完整');
    overflow(sheet(), width + ' 并行看板弹窗');
    await tapSel('#sheetCloseBtn', width + ' 关闭并行看板');
    await tapSel('#drawerClose', width + ' 关闭概览抽屉', $('overviewDrawer'));

    // 设置：扩展与自动化去重收口，仅保留 cli / cron 两张独立卡，其余入口收敛进顶部扩展中心横幅。
    await openSettingsForViewport(width);
    await until(() => sheetOpen() && sheetBody().querySelector('[data-settings-tab="cowork"]'), width + ' 设置弹窗未打开');
    await tapSel('[data-settings-tab="cowork"]', width + ' 扩展与自动化页签', sheetBody());
    check(all(sheetBody(), '.cowork-entry-card').length === 2, width + ' 扩展自动化卡片不是 2 张');
    check(all(sheetBody(), '[data-cowork-open]').map(el => el.dataset.coworkOpen).join('|') === 'cli|cron', width + ' 扩展自动化入口应为 cli|cron');
    check(!sheetBody().querySelector('[data-cowork-open="mcp"], [data-cowork-open="skills"], [data-cowork-open="plugins"]'), width + ' 仍渲染重复的 mcp/skills/plugins 卡');
    const hubBanner = one(sheetBody(), '.ext-hub-banner');
    check(all(hubBanner, '[data-open-ext-hub]').map(el => el.dataset.openExtHub).join('|') === 'skills', width + ' 扩展中心横幅快捷入口不完整');

    // 助手与 Skills：从顶部扩展中心汇总入口进入，验证对象解包、图层计数、筛选、启停、详情与搜索。
    await tapSel('.ext-hub-banner [data-open-ext-hub="skills"]', width + ' 扩展中心横幅进入助手与 Skills', sheetBody());
    await until(() => sheetOpen() && sheetBody().querySelectorAll('[data-asst]').length === 2, width + ' 助手技能弹窗未加载');
    check($('sheetTitle').textContent.includes('助手与技能'), width + ' 助手技能标题错误');
    check(all(sheetBody(), '[data-ext-tab]').map(el => el.dataset.extTab).join('|') === 'skills|skill-market|mcp|plugins', width + ' 扩展中心弹窗页签不完整');
    check(!sheetBody().querySelector('#goSkillMarketBtn'), width + ' 助手技能弹窗仍存在与顶部导航重复的 #goSkillMarketBtn');
    check(all(sheetBody(), '[data-layer]').map(el => el.dataset.layer).join('|') === 'all|local|builtin|custom|workspace', width + ' Skills 图层不完整');
    check(all(sheetBody(), '[data-layer]').map(el => el.textContent.trim()).join('|') === '全部 4|本机发现 1|内置 1|自定义 1|工作区 1', width + ' Skills 图层计数错误');
    await tapSel('[data-asst="coder"]', width + ' 切换助手', sheetBody());
    check(CoworkPreviewBoard.coworkState.assistantId === 'coder', width + ' 助手切换未生效');
    await tapSel('[data-layer="local"]', width + ' 筛选本机发现 Skills', sheetBody());
    check(all(sheetBody(), '.skill-row').length === 1 && sheetBody().textContent.includes('本机 Colab'), width + ' 本机发现筛选失败');
    check(one(sheetBody(), '.skill-row .skill-source').textContent === 'Claude', width + ' 技能来源徽章缺失');
    await tapSel('[data-layer="custom"]', width + ' 筛选自定义 Skills', sheetBody());
    check(all(sheetBody(), '.skill-row').length === 1 && sheetBody().textContent.includes('技术写作'), width + ' Skills 自定义筛选失败');

    // 新建自定义技能：纯中文使用时间戳 slug，英文名称转合法 slug；提交字段齐全并参与筛选。
    const newName = width === 1440 ? '验收技能' : 'Release Notes ' + width;
    const realConfirm = window.confirm;
    try {
      window.confirm = () => true;
      await tapSel('#skillNewBtn', width + ' 新建自定义技能', sheetBody());
      const editor = one(sheetBody(), '#skillEditorForm');
      const nameInput = one(editor, '#skillEdName');
      nameInput.value = newName;
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      one(editor, '#skillEdDesc').value = '浏览器验收描述';
      one(editor, '#skillEdBody').value = '# 验收正文';
      await until(() => /^[a-z0-9][a-z0-9-]*$/.test(one(editor, '#skillEdSlug').value), width + ' 新建技能 slug 未自动生成');
      overflow(editor, width + ' 技能内嵌编辑器');
      all(editor, 'input, textarea').forEach(el => fontSize(el, width + ' 技能编辑器输入框'));
      await tapSel('#skillEdSaveBtn', width + ' 保存新建技能', editor);
      await until(() => calls.some(c => c.url === '/api/skills/custom' && c.method === 'POST' && c.body?.name === newName), width + ' 新建技能请求未执行');
      const createdPayload = calls.find(c => c.url === '/api/skills/custom' && c.method === 'POST' && c.body?.name === newName).body;
      check(/^[a-z0-9][a-z0-9-]*$/.test(createdPayload.slug) && createdPayload.slug.length <= 48, width + ' 新建技能 slug 不合法');
      check(width === 1440 ? createdPayload.slug.startsWith('custom-') : createdPayload.slug === 'release-notes-' + width, width + ' 新建技能 slug 生成错误');
      check(createdPayload.description === '浏览器验收描述' && createdPayload.body === '# 验收正文' && createdPayload.content === '# 验收正文', width + ' 新建技能提交字段不完整');
      await until(() => all(sheetBody(), '.skill-row').some(row => row.textContent.includes(newName)), width + ' 新建技能未加入列表');
      const customSearch = one(sheetBody(), '.skill-kw');
      customSearch.value = createdPayload.slug;
      customSearch.dispatchEvent(new Event('input', { bubbles: true }));
      check(all(sheetBody(), '.skill-row').length === 1 && sheetBody().textContent.includes(newName), width + ' 新建技能 slug 搜索失败');
      customSearch.value = '';
      customSearch.dispatchEvent(new Event('input', { bubbles: true }));
      await tapSel('[data-del="' + createdPayload.slug + '"]', width + ' 删除新建技能', sheetBody());
      await until(() => calls.some(c => c.url === '/api/skills/custom/' + createdPayload.slug && c.method === 'DELETE'), width + ' 删除技能请求未执行');
      await until(() => !all(sheetBody(), '.skill-row').some(row => row.textContent.includes(newName)), width + ' 删除后技能仍在列表');
      check(one(sheetBody(), '[data-layer="custom"]').textContent.trim() === '自定义 1', width + ' 删除后图层计数未恢复');
    } finally {
      window.confirm = realConfirm;
    }
    await tapSel('[data-layer="all"]', width + ' 恢复全部 Skills', sheetBody());
    const skillToggle = one(sheetBody(), '[data-toggle="workspace-test"]');
    const beforeEnabled = CoworkPreviewBoard.coworkState.enabledSkills.includes('workspace-test');
    await tap(skillToggle, width + ' Skills 启停');
    check(CoworkPreviewBoard.coworkState.enabledSkills.includes('workspace-test') !== beforeEnabled, width + ' Skills 启停未生效');
    await tapSel('[data-detail="local-colab"]', width + ' 打开 Skills 详情', sheetBody());
    await until(() => sheetBody().querySelector('.skill-detail')?.textContent.includes('按需加载的完整正文'), width + ' Skills 详情正文未加载');
    check(calls.some(c => c.url.startsWith('/api/skills/local-colab?layer=local&workspace_dir=')), width + ' Skills 详情未携带图层与工作区参数');
    await tapSel('[data-detail-close]', width + ' 收起 Skills 详情', sheetBody());
    check(!sheetBody().querySelector('.skill-detail-wrap'), width + ' Skills 详情未关闭');
    await tapSel('[data-detail="local-colab"]', width + ' 再次打开 Skills 详情', sheetBody());
    check(sheetBody().querySelector('.skill-detail')?.textContent.includes('按需加载的完整正文'), width + ' Skills 详情缓存未生效');
    await tapSel('[data-detail="local-colab"]', width + ' 再次收起 Skills 详情', sheetBody());
    const skillSearch = one(sheetBody(), '.skill-kw');
    fontSize(skillSearch, width + ' Skills 搜索框');
    skillSearch.value = 'cloud';
    skillSearch.dispatchEvent(new Event('input', { bubbles: true }));
    check(all(sheetBody(), '.skill-row').length === 1 && sheetBody().textContent.includes('本机 Colab'), width + ' Skills 标签搜索失败');
    skillSearch.value = '';
    skillSearch.dispatchEvent(new Event('input', { bubbles: true }));
    overflow(sheet(), width + ' 助手技能弹窗');
    await tapSel('#sheetCloseBtn', width + ' 关闭助手技能');

    // 关闭子弹窗后重新进入设置页，再验证 MCP 入口。
    await openSettingsForViewport(width);
    await until(() => sheetOpen() && sheetBody().querySelector('[data-settings-tab="cowork"]'), width + ' 关闭 Skills 后设置页未恢复');
    await tapSel('[data-settings-tab="cowork"]', width + ' 返回扩展与自动化', sheetBody());

    // MCP 配置中心：经顶部扩展中心入口与弹窗 4 页签进入，自动发现、单条导入、列表、新建表单、dry-run 与同步回执。
    await tapSel('.ext-hub-banner [data-open-ext-hub="skills"]', width + ' 扩展中心入口', sheetBody());
    await until(() => sheetOpen() && sheetBody().querySelector('[data-ext-tab="mcp"]'), width + ' 扩展中心页签未加载');
    await tapSel('[data-ext-tab="mcp"]', width + ' MCP 中心页签', sheetBody());
    await until(() => sheetOpen() && sheetBody().querySelectorAll('.mcp-detected-card').length === 2, width + ' MCP 本机自动发现未加载');
    check(calls.some(c => c.url === '/api/mcp/servers') && calls.some(c => c.url === '/api/mcp/detect'), width + ' MCP 托管列表与本机发现未同时请求');
    check(sheetBody().textContent.includes('文件系统 MCP') && sheetBody().textContent.includes('已托管 MCP（1）'), width + ' MCP 列表内容缺失');
    check(!sheetBody().textContent.includes('通用'), width + ' MCP 卡片仍显示无意义的通用目标');
    const colabCard = all(sheetBody(), '.mcp-detected-card').find(card => card.textContent.includes('google-colab'));
    check(colabCard && all(colabCard, '.badge.is-source').map(el => el.textContent).join('|') === 'claude|codex|gemini', width + ' MCP 同 ID 来源 CLI 未聚合');
    check(all(colabCard, '.badge.is-imported').length === 0, width + ' MCP 未导入前被误标为已导入');
    const droidCard = all(sheetBody(), '.mcp-detected-card').find(card => card.textContent.includes('droid-extra'));
    await tap(one(droidCard, '.card-actions button'), width + ' 导入本机发现 MCP');
    await until(() => calls.some(c => c.url === '/api/mcp/servers' && c.method === 'POST' && c.body?.id === 'droid-extra'), width + ' 单条 MCP 导入未执行');
    const importedPayload = calls.find(c => c.url === '/api/mcp/servers' && c.body?.id === 'droid-extra').body;
    check(importedPayload.targets.length === 0, width + ' 单条 MCP 导入未过滤非法同步目标');
    await until(() => all(sheetBody(), '.mcp-detected-card').find(card => card.textContent.includes('droid-extra'))?.querySelector('.is-imported'), width + ' 单条 MCP 导入状态未更新');
    const firstManaged = one(sheetBody(), '.card-list .card');
    check(firstManaged.textContent.includes('npx -y server-filesystem /tmp'), width + ' MCP 命令与参数摘要缺失');
    await tapSel('.section-toolbar button:nth-child(2)', width + ' 新建 MCP', sheetBody());
    check(sheetBody().querySelector('.form-wrap'), width + ' MCP 新建表单未打开');
    const primaryTargets = one(sheetBody(), '.mcp-targets > .checkbox-group');
    const missingTargets = one(sheetBody(), '.mcp-missing-targets');
    check(all(primaryTargets, 'input[data-target]').map(el => el.dataset.target).join('|') === 'claude|codex|workbuddy', width + ' 已安装 MCP 目标未全部置顶');
    check(all(missingTargets, 'input[data-target]').map(el => el.dataset.target).join('|') === 'gemini|kimi', width + ' 未安装 MCP 目标未收进折叠区');
    check(!missingTargets.open && missingTargets.querySelector('summary').textContent.includes('未安装 CLI（2）'), width + ' MCP 未安装目标折叠区默认状态或标题错误');
    await tap(missingTargets.querySelector('summary'), width + ' 展开未安装 MCP 目标');
    check(missingTargets.open, width + ' MCP 未安装目标折叠区未展开');
    await tapSel('input[data-target="claude"]', width + ' 勾选已安装 MCP 目标', primaryTargets);
    await tapSel('input[data-target="kimi"]', width + ' 勾选折叠区 MCP 目标', missingTargets);
    const mcpInputs = all(sheetBody(), '.form-wrap input[type="text"], .form-wrap input:not([type])');
    mcpInputs.forEach((el, i) => fontSize(el, width + ' MCP 输入框 ' + i));
    await tapSel('.form-actions + button', width + ' MCP 试跑预览', sheetBody());
    await until(() => calls.some(c => c.url === '/api/mcp/servers' && c.method === 'POST' && c.body?.dry_run === true), width + ' MCP dry-run 未执行');
    check(calls.filter(c => c.url === '/api/mcp/servers' && c.method === 'POST').at(-1).body.targets.join('|') === 'claude|kimi', width + ' MCP 折叠区目标未随 buildPayload 提交');
    await tapSel('.form-actions + button + button + button + button', width + ' MCP 同步到 CLI', sheetBody());
    await until(() => sheetBody().querySelectorAll('.sync-line').length === 2, width + ' MCP 同步回执未展示');
    // 同步回执断言必须早于关闭/编辑触发的表单重绘，避免验证重绘后的旧状态。
    check(all(sheetBody(), '.sync-line')[0].textContent.includes('Claude') && !sheetBody().textContent.includes('undefined'), width + ' MCP 同步结果 target 字段展示错误');
    await tapSel('.form-actions + button + button + button', width + ' 关闭 MCP 新建表单返回列表', sheetBody());
    await until(() => sheetBody().querySelector('.card-actions button:nth-child(2)'), width + ' MCP 列表未恢复');
    await tapSel('.card-actions button:nth-child(2)', width + ' 编辑已保存 MCP', sheetBody());
    await until(() => sheetBody().querySelector('.form-wrap input')?.value === 'filesystem', width + ' MCP 编辑表单未打开');
    const editPrimary = one(sheetBody(), '.mcp-targets > .checkbox-group');
    check(editPrimary.querySelector('input[data-target="gemini"]')?.checked, width + ' 当前服务已勾选的未安装目标未保持主区可见');
    check(all(one(sheetBody(), '.mcp-missing-targets'), 'input[data-target]').map(el => el.dataset.target).join('|') === 'kimi', width + ' 编辑时未安装目标折叠分区错误');
    overflow(sheet(), width + ' MCP 弹窗');
    await tapSel('#sheetCloseBtn', width + ' 关闭 MCP');

    // CLI 自动发现与零配置内置 Agent。
    await openSettingsForViewport(width);
    await until(() => sheetBody().querySelector('[data-settings-tab="cowork"]'), width + ' 设置未恢复');
    await tapSel('[data-settings-tab="cowork"]', width + ' 再次进入扩展自动化', sheetBody());
    await tapSel('[data-cowork-open="cli"]', width + ' CLI 自动发现', sheetBody());
    await until(() => sheetBody().querySelectorAll('.cli-row').length === 3, width + ' CLI 发现列表未加载');
    check(sheetBody().textContent.includes('零配置内置默认 Agent') && sheetBody().textContent.includes('两层 CLI / ACP 自动发现'), width + ' CLI 两层内容缺失');
    check(sheetBody().querySelectorAll('.chip-group .chip').length === 8, width + ' 内置 Agent 预设不是 8 枚');
    await tapSel('.chip-group .chip:nth-child(2)', width + ' 切换 Agent 预设', sheetBody());
    check(sheetBody().querySelector('.chip-group .chip:nth-child(2)').classList.contains('solid-btn'), width + ' Agent 预设切换未生效');
    const apiKey = all(sheetBody(), 'input[type="password"]')[0];
    check(apiKey, width + ' API Key 输入框缺失'); fontSize(apiKey, width + ' API Key 输入框');
    await tapSel('.cli-actions + .section-toolbar button:nth-child(2), .section-toolbar button:nth-child(2)', width + ' 登记自定义 CLI', sheetBody());
    check(sheetBody().querySelector('.form-wrap') && sheetBody().textContent.includes('登记自定义 CLI'), width + ' 自定义 CLI 表单未打开');
    overflow(sheet(), width + ' CLI 弹窗');
    await tapSel('#sheetCloseBtn', width + ' 关闭 CLI');

    // Cron 速填：8 预设、自然语言解析、未来 5 次预览。
    await openSettingsForViewport(width);
    await until(() => sheetBody().querySelector('[data-settings-tab="cowork"]'), width + ' 设置未恢复');
    await tapSel('[data-settings-tab="cowork"]', width + ' 进入 Cron 设置', sheetBody());
    await tapSel('[data-cowork-open="cron"]', width + ' Cron 速填助手', sheetBody());
    await until(() => sheetBody().querySelectorAll('.chip-group .chip').length === 8, width + ' Cron 预设不是 8 枚');
    await tapSel('.chip-group .chip:nth-child(2)', width + ' Cron 预设胶囊', sheetBody());
    const cronInputs = all(sheetBody(), 'input.soft-input');
    check(cronInputs.length === 3, width + ' Cron 输入框数量错误');
    cronInputs.forEach((el, i) => fontSize(el, width + ' Cron 输入框 ' + i));
    cronInputs[0].value = '每周一上午9点';
    cronInputs[0].dispatchEvent(new Event('input', { bubbles: true }));
    await tapSel('button.soft-btn:not(.chip)', width + ' Cron 智能解析', sheetBody());
    await until(() => calls.some(c => c.url === '/api/cron/parse-natural' && c.body?.text === '每周一上午9点'), width + ' Cron 自然语言解析未执行');
    await until(() => calls.some(c => c.url === '/api/cron/preview' && c.body?.schedule_kind === 'cron' && c.body?.cron_expr === '0 9 * * 1'), width + ' Cron 试算请求未携带真实契约字段');
    await until(() => sheetBody().querySelectorAll('.next-list li').length === 2, width + ' Cron 未来触发时间预览未展示');
    check(cronInputs[1].value === '0 9 * * 1', width + ' Cron 解析表达式未回填');

    // 创建定时任务：请求体对齐 /api/dots 真实契约，重复点击不重复插入管理按钮。
    cronInputs[2].value = '汇总今日工作进展';
    cronInputs[2].dispatchEvent(new Event('input', { bubbles: true }));
    const dotsBefore = calls.filter(c => c.url === '/api/dots' && c.method === 'POST').length;
    const createCronBtn = all(sheetBody(), 'button').find(b => b.textContent === '创建定时任务');
    check(createCronBtn, width + ' 找不到创建定时任务按钮');
    await tap(createCronBtn, width + ' Cron 创建定时任务');
    await until(() => calls.filter(c => c.url === '/api/dots' && c.method === 'POST').length > dotsBefore, width + ' Cron 创建请求未执行');
    const dotPayload = calls.filter(c => c.url === '/api/dots' && c.method === 'POST').at(-1).body;
    check(dotPayload.title && dotPayload.title.length <= 80 && dotPayload.goal_prompt === '汇总今日工作进展' && dotPayload.schedule_kind === 'cron' && dotPayload.schedule_expr === '0 9 * * 1', width + ' Cron 创建请求字段不完整');
    check(dotPayload.engine === 'claude' && dotPayload.account_id === 'default' && dotPayload.enabled === true && dotPayload.workspace_dir === '/tmp/cowork-ui', width + ' Cron 创建未默认跟随引擎账号与工作区');
    await until(() => all(sheetBody(), '.cron-inline-row button').some(b => b.textContent === '管理全部定时任务'), width + ' Cron 创建后未插入管理全部定时任务按钮');
    await tap(createCronBtn, width + ' Cron 再次创建定时任务');
    await until(() => calls.filter(c => c.url === '/api/dots' && c.method === 'POST').length > dotsBefore + 1, width + ' Cron 再次创建请求未执行');
    check(all(sheetBody(), '.cron-inline-row button').filter(b => b.textContent === '管理全部定时任务').length === 1, width + ' Cron 重复点击插入了多个管理按钮');
    overflow(sheet(), width + ' Cron 弹窗');
    await tapSel('#sheetCloseBtn', width + ' 关闭 Cron');

    check(window.coworkConsoleErrors.length === 0, width + ' 结束 console error：' + window.coworkConsoleErrors.join(' | '));
    check(window.coworkPageErrors.length === 0, width + ' 结束 pageerror：' + window.coworkPageErrors.join(' | '));
    overflow(document.documentElement, width + ' 结束首页');
    console.log('PASS ' + width + '×' + height + ' ' + theme + '：首页 / 扩展中心去重入口 / Skills / 实时预览 / 并行看板 / MCP / CLI / Cron 全通过');
  }
}

let script = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
// 仅注入测试场景，静态资源原样使用真实构建产物，不注入或替换任何业务源码。
script = script
  .replace('  init();', () => `window.coworkExtScenario=(${scenario.toString()})(); Object.assign(globalThis,{state,bindEvents,syncControlsUI,closeSheet,openSettingsSheet,CoworkPreviewBoard});`);
const page = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace('<head>', `<head><script>
window.coworkConsoleErrors=[];window.coworkPageErrors=[];
window.addEventListener('error',e=>window.coworkPageErrors.push(e.message||String(e.error)));
window.addEventListener('unhandledrejection',e=>window.coworkPageErrors.push('unhandledrejection: '+(e.reason?.message||e.reason)));
const coworkConsoleError=console.error.bind(console);console.error=(...args)=>{window.coworkConsoleErrors.push(args.map(String).join(' '));coworkConsoleError(...args);};
</script>`);
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/') res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
  else if (url === '/api/auth/status') res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({unlocked:true,has_password:false,has_passcode:false,admin_node_bypass:false,username:''}));
  else if (url === '/api/bootstrap') res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({runtime:{profile:'local'},ui_prefs:{}}));
  else if (url === '/static/app.js') res.writeHead(200, { 'content-type': 'application/javascript' }).end(script);
  else if (url === '/static/app.css') res.writeHead(200, { 'content-type': 'text/css' }).end(fs.readFileSync(path.join(root, 'app.css')));
  else res.writeHead(404).end();
});

async function runBrowser(origin) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-ext-'));
  const bin = process.env.CHROMIUM_BIN || [
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/tmp/chromium',
    '/data/apps/tail-ai-hub/home/.cache/ms-playwright/chromium-1179/chrome-linux/chrome',  // privacy-audit: ignore
  ].find(fs.existsSync) || 'chromium';
  const browser = spawn(bin, [
    '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
    '--remote-debugging-pipe', '--window-size=1440,900', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => browser.once('close', resolve));
  const timer = setTimeout(() => browser.kill('SIGKILL'), 120000);
  try {
    await require('node:events').once(browser, 'spawn');
    async function* replies() {
      let partial = '';
      for await (const chunk of browser.stdio[4].setEncoding('utf8')) {
        const parts = (partial + chunk).split('\0'); partial = parts.pop();
        for (const item of parts) yield JSON.parse(item);
      }
    }
    const messages = replies(); let id = 0;
    async function call(method, params = {}, sessionId) {
      browser.stdio[3].write(JSON.stringify({ id: ++id, method, params, sessionId }) + '\0');
      while (true) {
        const { value, done } = await messages.next();
        if (done) throw Error('浏览器管道关闭 ' + method);
        if (value.id !== id) continue;
        if (value.error) throw Error(method + ' ' + value.error.message);
        return value.result;
      }
    }
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    const dev = (method, params) => call(method, params, sessionId);
    async function evaluate(expression) {
      const result = await dev('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    }
    await dev('Page.navigate', { url: origin });
    while (!await evaluate('Boolean(window.coworkExtScenario)')) await new Promise(resolve => setTimeout(resolve, 40));
    let viewport = '';
    while (true) {
      const { value, done } = await evaluate('window.coworkExtScenario.next()').catch(err => { throw Error(viewport + ' ' + err.message); });
      if (done) {
        const errors = await evaluate('window.coworkPageErrors');
        if (errors.length) throw Error(errors.join(' | '));
        break;
      }
      if (value?.width) {
        viewport = value.width + '×' + value.height;
        await dev('Emulation.setDeviceMetricsOverride', { width: value.width, height: value.height, deviceScaleFactor: 1, mobile: value.width <= 1024 });
        await dev('Emulation.setTouchEmulationEnabled', { enabled: value.width <= 1024 });
      }
    }
    console.log('Cowork 扩展三端 5/5 视口 100% 全绿');
  } finally {
    browser.kill(); browser.stdio[3].destroy(); browser.stdio[4].destroy();
    await closed; clearTimeout(timer);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

server.listen(0, '127.0.0.1', async () => {
  try { await runBrowser(`http://127.0.0.1:${server.address().port}/`); }
  catch (error) { console.error(error); process.exitCode = 1; }
  finally { server.close(); server.closeAllConnections(); }
});
