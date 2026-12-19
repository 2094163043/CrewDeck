'use strict';
// 统一扩展中心七种视口/主题组合的真实无头 Chromium 交互回归。
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '../static');
const shotDir = path.resolve(__dirname, '../backups/skill-mcp-marketplace-20261210/shots');
fs.mkdirSync(shotDir, { recursive: true });

async function* scenario() {
  const check = (ok, msg) => { if (!ok) throw Error(msg); };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function until(test, label) {
    for (let i = 0; i < 200; i++) { if (test()) return; await sleep(20); }
    throw Error(label + '；页面错误=' + window.coworkPageErrors.join('|') + '；控制台=' + window.coworkConsoleErrors.join('|') + '；弹窗=' + body().textContent.slice(0,500));
  }
  const one = (parent, sel) => { const el = parent.querySelector(sel); check(el, '找不到 ' + sel); return el; };
  const all = (parent, sel) => Array.from(parent.querySelectorAll(sel));
  const textButton = (parent, text) => all(parent, 'button').find(b => b.textContent.trim().replace(/^←\s*/, '') === text);
  const body = () => $('sheetBody'), panel = () => $('sheetPanel');
  const sheetOpen = () => !$('sheetOverlay').hidden;
  function strictLayout(label) {
    check(document.documentElement.scrollWidth <= innerWidth, label + ' 页面超出视口 ' + document.documentElement.scrollWidth + '>' + innerWidth);
    overflow(document.documentElement, label + ' 页面');
    overflow(panel(), label + ' 弹窗');
    overflow(body(), label + ' 弹窗内容');
    all(body(), 'input, textarea, select').filter(el => el.getClientRects().length && el.offsetParent !== null).forEach((el, i) => fontSize(el, label + ' 表单控件 ' + i));
  }
  function overflow(el, label) { check(el.scrollWidth <= el.clientWidth + 1, label + ' 横向溢出 ' + el.scrollWidth + '>' + el.clientWidth); }
  function fontSize(el, label) { check(parseFloat(getComputedStyle(el).fontSize) >= 16, label + ' 字号 < 16px'); }
  async function tap(el, label) {
    check(el && el.isConnected, label + ' 不存在');
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    await sleep(20);
    const r = el.getBoundingClientRect();
    check(r.width > 0 && r.height > 0 && r.left >= -1 && r.right <= innerWidth + 1 && r.top >= -1 && r.bottom <= innerHeight + 1,
      label + ' 不在可视区域 ' + JSON.stringify({ left:r.left, right:r.right, top:r.top, bottom:r.bottom, w:innerWidth, h:innerHeight }));
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    check(hit && (hit === el || el.contains(hit)), label + ' 点击被遮挡：' + (hit && hit.outerHTML.slice(0, 180)) + '；rect=' + JSON.stringify(r) + '；侧栏=' + $('sidebar').className);
    el.click(); await sleep(25);
  }
  async function tapSel(sel, label, parent = document) { await tap(one(parent, sel), label); }
  async function tapText(text, label, parent = body()) { const b = textButton(parent, text); check(b, label + ' 按钮不存在'); await tap(b, label); }
  async function input(el, value) { el.focus(); el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }
  async function sidebar(label) {
    const chip = $('coworkChipBtn');
    const chipRect = chip && chip.getClientRects().length ? chip.getBoundingClientRect() : null;
    if (chipRect && chipRect.width > 0) {
      await tapSel('#coworkChipBtn', label + ' 扩展中心直达');
    } else {
      await tapSel('#topMoreBtn', label + ' 打开更多菜单');
      await until(() => $('sheetBody').querySelector('[data-more-proxy="coworkChipBtn"]'), label + ' 技能入口未收录进更多菜单');
      await tapSel('#sheetBody [data-more-proxy="coworkChipBtn"]', label + ' 更多菜单扩展中心直达');
    }
    await until(() => sheetOpen() && body().querySelectorAll('.cowork-skills').length === 1, label + ' 技能页未打开');
    await tapText('返回扩展与自动化', label + ' 返回设置');
    await until(() => body().querySelector('[data-settings-tab="cowork"]'), label + ' 设置页未恢复');
    await tapSel('[data-settings-tab="cowork"]', label + ' 扩展与自动化页签');
    // 去重收口：设置页 cowork 仅剩 cli / cron 两张独立卡，其余入口收敛进顶部扩展中心横幅。
    check(all(body(), '[data-cowork-open]').map(el => el.dataset.coworkOpen).join('|') === 'cli|cron', label + ' 设置页 cowork 入口应为 cli|cron');
    check(!body().querySelector('[data-cowork-open="mcp"], [data-cowork-open="skills"], [data-cowork-open="plugins"]'), label + ' 设置页仍渲染重复的 mcp/skills/plugins 卡');
    check(body().querySelector('.ext-hub-banner [data-open-ext-hub="skills"]'), label + ' 设置页缺少顶部扩展中心汇总入口');
    await tapSel('.ext-hub-banner [data-open-ext-hub="skills"]', label + ' 扩展中心横幅');
    await until(() => body().querySelector('[data-ext-tab="skill-market"]'), label + ' 扩展中心页签未加载');
    await tapSel('[data-ext-tab="skill-market"]', label + ' 技能市场页签');
    await until(() => body().querySelector('.ext-skill-market'), label + ' 技能市场未打开');
    await tapText('返回扩展与自动化', label + ' 返回设置页');
    await tapSel('[data-settings-tab="cowork"]', label + ' 扩展与自动化页签');
    await tapSel('.ext-hub-banner [data-open-ext-hub="skills"]', label + ' 扩展中心横幅(MCP)');
    await until(() => body().querySelector('[data-ext-tab="mcp"]'), label + ' 扩展中心 MCP 页签未加载');
    await tapSel('[data-ext-tab="mcp"]', label + ' 进入 MCP 中心');
    await until(() => body().querySelector('.mcp-subtabs'), label + ' MCP 中心未加载');
    await tapSel('[data-mcp-subtab="market"]', label + ' MCP 市场子页签');
    await until(() => body().querySelector('.ext-mcp-market .ext-market-card'), label + ' MCP 市场未直达');
    await tapSel('[data-ext-tab="skills"]', label + ' 返回我的技能');
    await until(() => body().querySelector('.cowork-skills'), label + ' 我的技能未恢复');
  }
  async function skillChecks(label, screenshot) {
    await sidebar(label);
    check(one(body(), '[data-ext-tab="skills"]').classList.contains('is-active'), label + ' 我的技能激活态错误');
    // 四页签逐一往返，确保每次切换均重建且无横向溢出。
    for (const [id, marker] of [['skill-market','.ext-skill-market'],['mcp','#mcpServerForm,.mcp-subtabs'],['plugins','.plugins-center'],['skills','.cowork-skills']]) {
      await tapSel('[data-ext-tab="' + id + '"]', label + ' 切换 ' + id);
      await until(() => body().querySelector(marker), label + ' 页签内容未打开 ' + id);
      check(one(body(), '[data-ext-tab="' + id + '"]').getAttribute('aria-selected') === 'true', label + ' 页签激活态错误 ' + id);
      strictLayout(label + ' 页签 ' + id);
    }
    await tapSel('[data-layer="custom"]', label + ' 自定义技能筛选');
    check(all(body(), '.skill-row').length === 1, label + ' 自定义技能数量错误');
    await tapSel('[data-detail="custom-write"]', label + ' 展开技能详情');
    await until(() => body().querySelector('.skill-detail')?.textContent.includes('# 技术写作'), label + ' 技能正文未加载');
    check(body().querySelector('.skill-files .ext-file-list')?.textContent.includes('references/guide.md'), label + ' 技能附件清单缺失');
    await tapSel('[data-detail-close]', label + ' 收起详情');
    // 新建内嵌表单：八目标、标签、正文、slug 自动生成。
    await tapSel('#skillNewBtn', label + ' 新建技能');
    const form = one(body(), '#skillEditorForm');
    await input(one(form, '#skillEdName'), '统一扩展验收 ' + label);
    await input(one(form, '#skillEdDesc'), '专项验收简介');
    await input(one(form, '#skillEdTags'), '验收, 自动化');
    await input(one(form, '#skillEdBody'), '# 统一扩展验收\n\n内嵌表单正文。');
    await until(() => one(form, '#skillEdSlug').value, label + ' slug 未自动生成');
    const slug = one(form, '#skillEdSlug').value;
    check(/^[a-z0-9][a-z0-9-]*$/.test(slug), label + ' slug 不合法');
    const targets = all(form, 'input[data-skill-target]');
    check(targets.length === 8, label + ' 新建技能目标不是 8 个');
    const primary = one(form, '.checkbox-group');
    check(all(primary, 'input').map(e => e.dataset.skillTarget).join('|') === 'agy|codex|droid|pi|claude|workbuddy', label + ' 技能已安装目标分区错误');
    const missing = one(form, '.mcp-missing-targets');
    check(all(missing, 'input').map(e => e.dataset.skillTarget).join('|') === 'gemini|kimi', label + ' 技能折叠目标分区错误');
    all(form, 'input[data-skill-target]').forEach(e => { if (!e.checked) e.click(); });
    check(all(form, 'input[data-skill-target]').filter(e => e.checked).length === 8, label + ' 八目标无法全部勾选');
    strictLayout(label + ' 新建技能表单');
    if (screenshot) { await sleep(80); await __shot(screenshot); }
    await tapSel('#skillEdSaveBtn', label + ' 保存新建技能', form);
    await until(() => calls.some(c => c.url === '/api/skills/custom' && c.body?.name === '统一扩展验收 ' + label), label + ' 新建请求未执行');
    const payload = calls.find(c => c.url === '/api/skills/custom' && c.body?.name === '统一扩展验收 ' + label).body;
    check(payload.slug === slug && payload.tags.join('|') === '验收|自动化' && payload.body.includes('内嵌表单正文') && payload.sync_targets.length === 8, label + ' 新建字段不完整');
    await until(() => all(body(), '.skill-row').some(r => r.textContent.includes('统一扩展验收')), label + ' 新建技能未加入列表');
    const search = one(body(), '.skill-kw'); await input(search, slug);
    await until(() => all(body(), '.skill-row').length === 1, label + ' 新建技能搜索失败');
    await input(search, '');
    // 编辑已有自定义技能。
    await tapSel('[data-edit="custom-write"]', label + ' 编辑已有技能');
    await until(() => body().querySelector('#skillEdDesc')?.value.includes('自定义写作'), label + ' 编辑表单未预填');
    await input(one(body(), '#skillEdDesc'), '已编辑的专项技能简介');
    await tapSel('#skillEdSaveBtn', label + ' 保存编辑');
    await until(() => calls.some(c => c.url === '/api/skills/custom' && c.body?.slug === 'custom-write' && c.body?.description === '已编辑的专项技能简介'), label + ' 编辑保存未执行');
    await until(() => body().textContent.includes('已编辑的专项技能简介'), label + ' 编辑结果未展示');
    // 独立同步软链，不复用新建表单。
    await tapSel('[data-sync-skill="custom-write"]', label + ' 独立同步');
    const sync = one(body(), '.skill-sync-panel');
    check(sync && !sync.querySelector('#skillEditorForm'), label + ' 独立同步面板缺失或混入编辑器');
    await tapText('确认同步', label + ' 确认同步软链', sync);
    await until(() => calls.some(c => c.url === '/api/skills/custom/custom-write/sync'), label + ' 同步请求未执行');
    await until(() => one(body(), '[data-sync-skill="custom-write"]').closest('.skill-row').textContent.includes('已同步'), label + ' 同步徽标未刷新');
    strictLayout(label + ' 我的技能');
  }
  async function skillMarket(label, screenshot) {
    await tapSel('[data-ext-tab="skill-market"]', label + ' 技能市场');
    await until(() => body().querySelectorAll('.ext-market-card').length >= 2, label + ' 技能市场未加载');
    for (const source of ['curated', 'skills_sh', 'clawhub', 'all']) {
      await tapSel('[data-ext-source="' + source + '"]', label + ' 筛选 ' + source);
      await until(() => calls.some(c => c.url.includes('/api/market/skills?') && c.url.includes('source=' + source)), label + ' 来源筛选未请求 ' + source);
      await sleep(60);
    }
    const search = one(body(), '.ext-market-search'); await input(search, 'release');
    await until(() => calls.some(c => c.url.includes('/api/market/skills?') && c.url.includes('q=release')), label + ' 技能搜索未请求');
    await until(() => all(body(), '.ext-market-card').length === 1, label + ' 技能搜索结果错误');
    await input(search, '');
    await until(() => all(body(), '.ext-market-card').length >= 2, label + ' 清空搜索未恢复');
    const repo = one(body(), '.ext-repo-import-bar input'); await input(repo, 'https://github.com/example/skills');
    await tapText('扫描仓库', label + ' 扫描 GitHub 仓库');
    await until(() => body().querySelector('.ext-repo-section:not([hidden]) .ext-market-card'), label + ' 仓库扫描结果未展示');
    check(calls.some(c => c.url === '/api/market/skills/inspect-repo' && c.body.repo.includes('github.com/example/skills')), label + ' 仓库扫描请求字段错误');
    await tapText('清空扫描结果', label + ' 清空仓库扫描');
    const card = all(body(), '.ext-market-card').find(c => c.textContent.includes('发布助手'));
    check(card, label + ' 市场卡片缺失');
    await tapText('预览', label + ' 展开 Markdown 预览', card);
    await until(() => card.querySelector('.ext-markdown'), label + ' Markdown 预览未展示');
    check(card.querySelector('.ext-markdown').textContent.includes('Markdown 预览已验证'), label + ' Markdown 正文缺失');
    check(card.querySelector('.ext-file-list')?.textContent.includes('SKILL.md'), label + ' 预览文件列表缺失');
    if (screenshot) {
      card.scrollIntoView({ block:'start', behavior:'instant' });
      await sleep(120); await __shot(screenshot);
    }
    await tapText('安装', label + ' 展开安装面板', card);
    check(card.querySelector('.ext-install-fields input'), label + ' 安装字段缺失');
    check(card.querySelectorAll('.ext-install-target').length === 8, label + ' 安装目标不是 8 个');
    await tapText('确认安装', label + ' 确认安装', card);
    await until(() => calls.some(c => c.url === '/api/market/skills/install'), label + ' 安装请求未执行');
    await until(() => all(body(), '.ext-market-card').find(c => c.textContent.includes('发布助手'))?.querySelector('.is-imported'), label + ' 已安装徽标未刷新');
    strictLayout(label + ' 技能市场');
    await tapText('返回扩展与自动化', label + ' 返回设置');
    await tapSel('[data-settings-tab="cowork"]', label + ' 扩展与自动化');
    // MCP 中心改经顶部扩展中心横幅 + 弹窗 4 页签进入（设置页已无重复的 mcp 独立卡）。
    await tapSel('.ext-hub-banner [data-open-ext-hub="skills"]', label + ' 扩展中心横幅进入');
    await until(() => body().querySelector('[data-ext-tab="mcp"]'), label + ' 扩展中心页签未加载');
    await tapSel('[data-ext-tab="mcp"]', label + ' 页签进入 MCP 中心');
    await until(() => body().querySelector('.mcp-subtabs'), label + ' MCP 中心未加载');
  }
  async function mcp(label, screenshot) {
    // 列表顶栏同步回执必须呈现 Antigravity 多账号数。
    await tapText('同步全部到 CLI', label + ' MCP 列表同步');
    await until(() => body().querySelectorAll('.sync-line').length === 2, label + ' 列表同步回执缺失');
    check(body().querySelector('.sync-result').textContent.includes('Antigravity 账号 3'), label + ' Antigravity 账号数缺失');
    await tapText('新建 MCP', label + ' 新建 MCP');
    const form = one(body(), '#mcpServerForm');
    const inputs = all(form, 'input'); await input(inputs[0], '专项-' + label); await input(inputs[1], '专项 MCP');
    await input(one(form, '.mcp-args-input'), '--stdio\n--label 验收');
    const kv = all(form, '.kv-wrap');
    check(kv.length >= 2, label + ' args/headers 编辑区缺失');
    const envInputs = all(kv[0], 'input'), headerInputs = all(kv[1], 'input');
    if (!envInputs[0].value) await input(envInputs[0], 'TOKEN');
    if (envInputs[1] && !envInputs[1].value) await input(envInputs[1], 'demo');
    if (!headerInputs[0].value) await input(headerInputs[0], 'X-Api-Key');
    if (headerInputs[1] && !headerInputs[1].value) await input(headerInputs[1], 'demo-header');
    check(all(form, '.mcp-targets input[data-target]').length === 8, label + ' MCP 目标不是 8 个');
    const primary = one(form, '.mcp-targets > .checkbox-group');
    check(all(primary, 'input').map(e => e.dataset.target).join('|') === 'agy|codex|droid|pi|claude|workbuddy', label + ' MCP 已安装目标置顶错误');
    const fold = one(form, '.mcp-missing-targets');
    check(!fold.open && all(fold, 'input').map(e => e.dataset.target).join('|') === 'gemini|kimi', label + ' MCP 未安装目标折叠错误');
    strictLayout(label + ' MCP 表单');
    await tapText('同步到各 CLI', label + ' 表单同步', form);
    await until(() => body().querySelectorAll('.sync-line').length === 2, label + ' 表单同步回执缺失');
    check(body().textContent.includes('Antigravity 账号 3'), label + ' 表单 Antigravity 回执缺失');
    await tapText('保存', label + ' 保存 MCP', form);
    await until(() => calls.some(c => c.url === '/api/mcp/servers' && c.method === 'POST' && c.body?.name === '专项 MCP'), label + ' MCP 保存未执行');
    const saved = calls.find(c => c.url === '/api/mcp/servers' && c.method === 'POST' && c.body?.name === '专项 MCP').body;
    check(saved.args.join('|') === '--stdio|--label|验收' && saved.env.TOKEN === 'demo' && saved.headers['X-Api-Key'] === 'demo-header', label + ' MCP args/headers 未提交');
    await tapSel('[data-mcp-subtab="market"]', label + ' MCP 市场子页签');
    await until(() => body().querySelectorAll('.ext-mcp-market .ext-market-card').length >= 2, label + ' MCP 市场未加载');
    for (const source of ['curated', 'registry', 'all']) {
      await tapSel('[data-ext-source="' + source + '"]', label + ' MCP 来源 ' + source);
      await until(() => calls.some(c => c.url.includes('/api/market/mcp?') && c.url.includes('source=' + source)), label + ' MCP 来源未请求 ' + source);
      await sleep(50);
    }
    const search = one(body(), '.ext-market-search'); await input(search, '文件');
    await until(() => calls.some(c => c.url.includes('/api/market/mcp?') && c.url.includes('q=')), label + ' MCP 搜索未请求');
    await until(() => all(body(), '.ext-mcp-market .ext-market-card').length === 1, label + ' MCP 搜索结果错误');
    await input(search, '');
    await until(() => body().querySelectorAll('.ext-mcp-market .ext-market-card').length >= 2, label + ' MCP 搜索未恢复');
    await tapText('一键导入并同步', label + ' MCP 一键导入');
    await until(() => calls.some(c => c.url === '/api/market/mcp/install' && c.body?.sync_now === true), label + ' MCP 一键导入未同步');
    const secure = all(body(), '.ext-mcp-market .ext-market-card').find(c => c.textContent.includes('受护服务'));
    check(secure?.querySelector('.ext-prefill-hint')?.textContent.includes('SECRET_TOKEN'), label + ' MCP 必填提示缺失');
    await tapText('填写配置并导入', label + ' 必填模板预填', secure);
    await until(() => body().querySelector('#mcpServerForm .ext-prefill-hint'), label + ' 必填模板未跳转预填表单');
    check(body().querySelector('.ext-prefill-hint').textContent.includes('SECRET_TOKEN') && body().textContent.includes('X-Auth'), label + ' 必填 env/header 提示不完整');
    check(all(body(), '#mcpServerForm .kv-wrap')[0].querySelector('input').value === 'SECRET_TOKEN', label + ' 必填 env 未预填字段');
    check(all(body(), '#mcpServerForm .kv-wrap')[1].querySelector('input').value === 'X-Auth', label + ' 必填 header 未预填字段');
    strictLayout(label + ' MCP 市场');
    if (screenshot) { await sleep(100); await __shot(screenshot); }
  }
  async function plugins(label) {
    await tapSel('[data-ext-tab="plugins"]', label + ' 原生插件');
    await until(() => body().querySelector('.plugins-center .plugin-grid'), label + ' 原生插件页未打开');
    check(one(body(), '[data-ext-tab="plugins"]').getAttribute('aria-selected') === 'true', label + ' 原生插件激活态错误');
    strictLayout(label + ' 原生插件');
    await tapSel('[data-ext-tab="skills"]', label + ' 插件返回技能');
    await until(() => body().querySelector('.cowork-skills'), label + ' 插件返回技能失败');
  }
  const targets = ['agy','codex','droid','pi','claude','gemini','kimi','workbuddy'].map((id, i) => ({ id, label: {agy:'Antigravity',codex:'Codex',droid:'Droid',pi:'Pi',claude:'Claude',gemini:'Gemini',kimi:'Kimi',workbuddy:'WorkBuddy'}[id], installed: [0,1,2,3,4,7].includes(i), account_count: id === 'agy' ? 3 : undefined }));
  let skillRows = [
    { slug:'custom-write', name:'技术写作', layer:'custom', description:'自定义写作技能', tags:['写作'] },
    { slug:'local-review', name:'本机审查', layer:'local', description:'本机技能', tags:['cloud'] }
  ];
  const marketItems = [
    { id:'release', slug:'release-helper', name:'发布助手', market:'skills_sh', source_label:'skills.sh', description:'自动发布与变更记录', tags:['release'], stars:1200, url:'https://skills.sh/release-helper' },
    { id:'claw', slug:'claw-tool', name:'ClawHub 精选', market:'clawhub', source_label:'ClawHub', description:'精选效率技能', tags:['featured'] }
  ];
  const mcpItems = [
    { id:'filesystem', name:'文件系统 MCP', transport:'stdio', command:'npx', args:['-y','server-filesystem','/tmp'], market:'registry', source_label:'官方 Registry', category:'文件' },
    { id:'secure', name:'受护服务', transport:'http', url:'https://example.test/mcp', required_env:[{name:'SECRET_TOKEN',description:'访问令牌',required:true}], required_headers:['X-Auth'], market:'curated', source_label:'精选模板' }
  ];
  const calls = [];
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, opts = {}) => {
    const url = String(input), method = opts.method || 'GET'; let data = null;
    try { data = opts.body ? JSON.parse(opts.body) : null; } catch (_) {}
    if (!url.startsWith('/api/')) return realFetch(input, opts);
    calls.push({ url, method, body:data });
    const json = value => Response.json(value);
    if (url === '/api/assistants') return json({ assistants:[] });
    if (url.startsWith('/api/skills/targets')) return json({ targets });
    if (url.startsWith('/api/skills?')) return json({ skills: skillRows });
    if (/^\/api\/skills\/[^/?]+(?:\?|$)/.test(url)) {
      const slug = decodeURIComponent(url.match(/^\/api\/skills\/([^/?]+)/)[1]);
      return json({ ...(skillRows.find(s => s.slug === slug) || {}), body:'# ' + (slug === 'custom-write' ? '技术写作' : slug) + '\n\n完整正文', files:['SKILL.md','references/guide.md'] });
    }
    if (url === '/api/skills/custom' && method === 'POST') {
      const item = { ...data, layer:'custom', synced_targets:data.sync_targets || [], files:['SKILL.md'] };
      const i = skills.findIndex(s => s.slug === item.slug); if (i >= 0) skillRows[i] = { ...skillRows[i], ...item }; else skillRows.push(item);
      return json(item);
    }
    if (url.startsWith('/api/skills/custom/') && url.endsWith('/sync')) return json({ targets:data.targets, links:Object.fromEntries(data.targets.map(t => [t,true])) });
    if (url.startsWith('/api/skills/custom/')) { skillRows = skillRows.filter(s => s.slug !== decodeURIComponent(url.split('/').pop())); return json({ ok:true }); }
    if (url.startsWith('/api/market/skills?')) {
      const u = new URLSearchParams(url.split('?')[1] || ''); let items = marketItems.filter(i => (u.get('source') === 'all' || i.market === u.get('source')) && (!u.get('q') || (i.name+i.description+i.tags.join('')).toLowerCase().includes(u.get('q').toLowerCase())));
      return json({ items, total:items.length });
    }
    if (url === '/api/market/skills/inspect-repo') return json({ repo:data.repo, items:[{ id:'repo-skill', slug:'repo-skill', name:'仓库专项技能', market:'github', files:['SKILL.md'], description:'仓库扫描结果' }], total:1 });
    if (url === '/api/market/skills/preview') return json({ body:'# 发布助手\n\n**Markdown 预览已验证。**', files:['SKILL.md','scripts/release.js'] });
    if (url === '/api/market/skills/install') return json({ ok:true, slug:data.slug, links:{codex:'/tmp/codex/skills/'+data.slug} });
    if (url === '/api/mcp/targets') return json({ targets });
    if (url === '/api/mcp/servers' && method === 'GET') return json({ servers:[], target_labels:Object.fromEntries(targets.map(t => [t.id,t.label])) });
    if (url === '/api/mcp/servers' && method === 'POST') return json({ ok:true });
    if (url === '/api/mcp/detect') return json({});
    if (url === '/api/mcp/sync') return json({ results:[{ target:'Antigravity', ok:true, account_sync_count:3, synced_ids:['专项 MCP'] },{ target:'Codex', ok:true, synced_ids:['专项 MCP'] }] });
    if (url.startsWith('/api/market/mcp?')) {
      const u = new URLSearchParams(url.split('?')[1] || ''); const items = mcpItems.filter(i => (u.get('source') === 'all' || i.market === u.get('source')) && (!u.get('q') || i.name.includes(u.get('q'))));
      return json({ items, total:items.length });
    }
    if (url === '/api/market/mcp/install') return json({ ok:true });
    if (url.startsWith('/api/plugins?')) return json({ plugins:[], curated:[], engines:{}, sync_status:{ agy_accounts:3, in_sync:true } });
    return json({});
  };
  sessionStorage.clear(); state.activeThreadId = 'ext-hub-test'; state.threads = []; state.messages = []; state.uiPrefs.drawer_open = false;
  bindEvents(); syncControlsUI();
  const viewports = [
    [1440,900,'light','desktop-light-market.png'],
    [1440,900,'dark','desktop-dark-mcp.png'],
    [1024,768,'light','ipad-landscape-skills.png'],
    [820,1180,'light','ipad-portrait-market.png'],
    [390,844,'light','mobile-narrow-market.png'],
    [390,844,'dark',null],
    [360,780,'dark',null]
  ];
  for (const [width,height,theme,shot] of viewports) {
    yield { width,height,theme };
    document.documentElement.dataset.theme = theme;
    window.closeMobileSidebar?.(); closeSheet(); await sleep(350);
    const label = width + '×' + height + '-' + theme;
    check(window.coworkConsoleErrors.length === 0, label + ' console error：' + window.coworkConsoleErrors.join('|'));
    check(window.coworkPageErrors.length === 0, label + ' pageerror：' + window.coworkPageErrors.join('|'));
    overflow(document.documentElement, label + ' 首页');
    await skillChecks(label, shot === 'ipad-landscape-skills.png' ? shot : null);
    await skillMarket(label, ['desktop-light-market.png','ipad-portrait-market.png','mobile-narrow-market.png'].includes(shot) ? shot : null);
    await mcp(label, shot === 'desktop-dark-mcp.png' ? shot : null);
    await plugins(label);
    strictLayout(label + ' 最终');
    check(window.coworkConsoleErrors.length === 0, label + ' console error：' + window.coworkConsoleErrors.join('|'));
    check(window.coworkPageErrors.length === 0, label + ' pageerror：' + window.coworkPageErrors.join('|'));
  }
}

const script = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
// 仅在真实构建产物中暴露测试所需宿主对象，业务源码保持不变。
const injectedScript = script
  .replace('  init();', () => `window.extHubScenario=(${scenario.toString()})(); Object.assign(globalThis,{state,bindEvents,syncControlsUI,closeSheet,openSettingsSheet,CoworkPreviewBoard});`);
const basePage = fs.readFileSync(path.join(root,'index.html'),'utf8').replace('<head>', `<head><script>
window.coworkConsoleErrors=[];window.coworkPageErrors=[];
window.addEventListener('error',e=>window.coworkPageErrors.push(e.message||String(e.error)));
window.addEventListener('unhandledrejection',e=>window.coworkPageErrors.push('unhandledrejection: '+(e.reason?.message||e.reason)));
const _extConsoleError=console.error.bind(console);console.error=(...args)=>{window.coworkConsoleErrors.push(args.map(String).join(' '));_extConsoleError(...args);};
</script>`);
const page = basePage + `<script>
window.__shot = async name => { window.__shotRequest = name; while (!window.__shotDone) await new Promise(r => setTimeout(r, 10)); window.__shotDone = null; window.__shotRequest = null; };
window.__step = () => { window.__stepDone = false; window.__stepError = null; Promise.resolve(window.extHubScenario.next()).then(v => { window.__stepValue = v; window.__stepDone = true; }, e => { window.__stepError = String(e.stack || e); window.__stepDone = true; }); };
</script>`;
const server = http.createServer((req,res) => {
  const url = req.url.split('?')[0];
  if (url === '/') res.writeHead(200, {'content-type':'text/html; charset=utf-8'}).end(page);
  else if (url === '/api/auth/status') res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({ok:true, unlocked:true, has_password:false, username:'admin'}));
  else if (url === '/api/bootstrap') res.writeHead(200, {'content-type':'application/json'}).end('{}');
  else if (url === '/static/app.js') res.writeHead(200, {'content-type':'application/javascript'}).end(injectedScript);
  else if (url === '/static/app.css') res.writeHead(200, {'content-type':'text/css'}).end(fs.readFileSync(path.join(root,'app.css')));
  else if (url.startsWith('/static/')) {
    const file = path.resolve(root, '.' + decodeURIComponent(url));
    if (file.startsWith(root + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      const types = { '.js':'application/javascript', '.css':'text/css', '.woff2':'font/woff2', '.svg':'image/svg+xml' };
      res.writeHead(200, {'content-type':types[path.extname(file)] || 'application/octet-stream'}).end(fs.readFileSync(file));
    } else res.writeHead(404).end();
  }
  else res.writeHead(404).end();
});
async function runBrowser(origin) {
  const sleep = ms => new Promise(r => setTimeout(r,ms));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(),'ext-hub-'));
  const bin = process.env.CHROMIUM_BIN || ['/usr/bin/chromium','/usr/bin/chromium-browser','/tmp/chromium'].find(fs.existsSync) || 'chromium';
  const browser = spawn(bin,['--headless','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking','--remote-debugging-pipe','--window-size=1440,900','--user-data-dir='+profile,'about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});
  const closed = new Promise(r => browser.once('close',r)); const timer = setTimeout(() => browser.kill('SIGKILL'),180000);
  try {
    await require('node:events').once(browser,'spawn');
    async function* replies() { let partial=''; for await (const chunk of browser.stdio[4].setEncoding('utf8')) { const parts=(partial+chunk).split('\0');partial=parts.pop();for(const item of parts) yield JSON.parse(item); } }
    const messages=replies();let id=0;
    async function call(method,params={},sessionId) { browser.stdio[3].write(JSON.stringify({id:++id,method,params,sessionId})+'\0');while(true){const {value,done}=await messages.next();if(done)throw Error('浏览器管道关闭 '+method);if(value.id!==id)continue;if(value.error)throw Error(method+' '+value.error.message);return value.result;} }
    const {targetId}=await call('Target.createTarget',{url:'about:blank'}); const {sessionId}=await call('Target.attachToTarget',{targetId,flatten:true});
    const dev=(method,params)=>call(method,params,sessionId);
    async function evaluate(expression) { const r=await dev('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value; }
    await dev('Page.enable'); await dev('Runtime.enable');
    await dev('Page.navigate',{url:origin});
    await untilNode(() => evaluate('Boolean(window.extHubScenario)'),'场景未初始化');
    const savedShots = [];
    let viewport='';
    await evaluate('window.__step()');
    while(true) {
      const requested = await evaluate('window.__shotRequest || null').catch(() => null);
      if (requested) {
        const result = await dev('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
        const bytes = Buffer.from(result.data,'base64');
        if(bytes.length <= 10240) throw Error('截图体积过小：'+requested+' '+bytes.length);
        fs.writeFileSync(path.join(shotDir,requested),bytes); savedShots.push(requested);
        await evaluate('window.__shotDone = true');
        await untilNode(() => evaluate('window.__shotRequest === null'), '截图请求未清理');
        continue;
      }
      await sleep(20);
      if (!await evaluate('window.__stepDone')) continue;
      const stepError = await evaluate('window.__stepError');
      if (stepError) throw Error(viewport + ' ' + stepError);
      const {value,done}=await evaluate('window.__stepValue');
      if(done)break;
      if(value?.width){viewport=value.width+'×'+value.height+' '+value.theme;await dev('Emulation.setDeviceMetricsOverride',{width:value.width,height:value.height,deviceScaleFactor:1,mobile:value.width<=1024});await dev('Emulation.setTouchEmulationEnabled',{enabled:value.width<=1024});}
      await evaluate('window.__step()');
    }
    if(savedShots.length!==5)throw Error('截图数量不是 5 张：'+savedShots.length);
    console.log('统一扩展中心 7/7 视口与主题组合 100% 全绿，5 张实拍截图已归档');
  } finally {browser.kill();browser.stdio[3].destroy();browser.stdio[4].destroy();await closed;clearTimeout(timer);fs.rmSync(profile,{recursive:true,force:true,maxRetries:3});}
}
async function untilNode(test,label){for(let i=0;i<200;i++){if(await test())return;await new Promise(r=>setTimeout(r,25));}throw Error(label);}
server.listen(0,'127.0.0.1',async()=>{try{await runBrowser('http://127.0.0.1:'+server.address().port+'/');}catch(e){console.error(e);process.exitCode=1;}finally{server.close();server.closeAllConnections();}});
