'use strict';
// 主审子做 5 项增强三端（桌面/iPad/手机 + 浅深主题）真机无头 Chromium 验收脚本。
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '../static');

async function* scenario() {
  const check = (ok, msg) => { if (!ok) throw Error(msg); };
  async function until(test, label) {
    for (let i = 0; i < 100; i++) {
      if (test()) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw Error(label);
  }
  const one = (parent, sel) => { const el = parent.querySelector(sel); check(el, '找不到 ' + sel); return el; };

  const codexModels = [
    { id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gpt-5.3', label: 'GPT-5.3', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gpt-5.2', label: 'GPT-5.2', efforts: ['low', 'medium', 'high'] },
    { id: 'gpt-5.1', label: 'GPT-5.1', efforts: ['low', 'medium', 'high'] },
    { id: 'gpt-5.0', label: 'GPT-5.0', efforts: ['low', 'medium', 'high'] },
    { id: 'gpt-4.9', label: 'GPT-4.9', efforts: ['low', 'medium', 'high'] },
    { id: 'gpt-4.8', label: 'GPT-4.8', efforts: ['low', 'medium', 'high'] },
  ];
  const wbModels = [
    { id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'wb-flex', label: 'WB Flex', efforts: ['low', 'medium', 'high', 'max'] },
  ];
  const engines = [
    { id: 'codex', name: 'Codex', logged_in: true, installed: true, default_model: 'gpt-5.4', preset_models: codexModels, efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'claude', name: 'Claude', logged_in: true, installed: true, default_model: 'claude-4', preset_models: [{ id: 'claude-4', label: 'Claude 4', efforts: ['low', 'medium', 'high', 'max'] }], efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'workbuddy', name: 'WorkBuddy', logged_in: true, installed: true, default_model: 'deepseek-v4.1-flash', preset_models: wbModels, efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'agy', name: 'AGY', logged_in: true, installed: true, default_model: 'gemini-4-neon-high', preset_models: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }, { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (Extra)' }] },
  ];
  const liveRun = {
    id: 'sa_live_1', depth: 1, harness: 'workbuddy', harness_name: 'WorkBuddy', model: 'deepseek-v4.1-flash',
    effort: 'high', status: 'running', permission_mode: 'auto', round_index: 1, max_rounds: 3, tool_count: 12,
    duration_ms: 48000, task: '验证中途检查点与收口', ancestors: [{ id: 'sa_live_1', depth: 1 }],
    stage_metrics: {
      replan: { needed: true, reason: '连续 3 次测试失败', trigger: 'repeated_failure' },
      checkpoint: { step_count: 12, elapsed_sec: 48, budget_pct: 60, stopped: false, steer_note: '优先修接口', warning: '已耗时超预算 60%' },
    },
  };
  const prefs = [], stops = [], unexpected = [];
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, opts = {}) => {
    if (!String(input).startsWith('/api/')) return realFetch(input, opts);
    const method = opts.method || 'GET', body = opts.body && JSON.parse(opts.body);
    if (input === '/api/subagents/harnesses' && method === 'GET') return Response.json({ harnesses: engines });
    if (input === '/api/ui-prefs' && method === 'POST') { prefs.push(body); return Response.json({ ok: true, ui_prefs: state.uiPrefs }); }
    if (/^\/api\/threads\/[^/]+$/.test(String(input)) && method === 'PATCH') return Response.json({ ok: true });
    if (input === '/api/subagents/runs/sa_live_1' && method === 'GET') return Response.json({ ok: true, run: liveRun });
    if (input === '/api/subagents/runs/sa_live_1/checkpoint-stop' && method === 'POST') {
      stops.push({ input, body });
      return Response.json({ ok: true, run_id: 'sa_live_1', action: 'checkpoint_stop', note: '' });
    }
    unexpected.push(method + ' ' + input);
    return Response.json({}, { status: 404 });
  };

  sessionStorage.clear();
  state.threadSubagentOverrides = {};
  state.engines = engines;
  state.engineAccounts = {
    codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
    claude: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
    workbuddy: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
    agy: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
  };
  state.activeThreadId = 'thread-a';
  state.permissionMode = 'auto';
  state.selectedEngine = 'codex';
  state.selectedModel = 'gpt-5.4';
  state.selectedEffort = 'high';
  state.defaultSubagent = 'codex';
  Object.assign(state.uiPrefs, {
    default_subagent: 'codex', default_subagent_model: 'gpt-5.4', default_subagent_effort: 'high',
    subagent_escalate_effort: true, subagent_auto_route: true,
    subagent_models: { codex: { model: 'gpt-5.4', effort: 'high', account: 'default' } },
  });
  bindEvents();
  syncControlsUI();

  // 1. 5 视口 + 浅深主题检查模型浮层快捷组合条与模式浮层无溢出。
  for (const [width, height, theme] of [[1440, 900, 'light'], [1024, 768, 'dark'], [820, 1180, 'light'], [390, 844, 'light'], [360, 780, 'dark']]) {
    yield { width, height };
    await until(() => innerWidth === width && innerHeight === height, '视口未切换');
    document.documentElement.dataset.theme = theme;
    await new Promise(resolve => setTimeout(resolve, 50));

    $('modelChipBtn').click();
    const modelPop = $('modelPopover');
    check(!modelPop.hidden, width + ' 模型浮层未打开');
    const bar = one(modelPop, '.model-delegate-bar');
    const toggle = one(bar, '[data-toggle-delegate]');
    const tune = one(bar, '[data-open-delegate-config]');
    check(modelPop.scrollWidth <= modelPop.clientWidth + 1, width + ' 模型浮层横向溢出');
    check(one(modelPop, '.model-pop-list').clientHeight >= 128, width + ' 模型列表高度低于 128px');

    toggle.click();
    check(state.permissionMode === 'delegate', width + ' 快捷条未切为主审子做');
    check(!modelPop.hidden, width + ' 切模式后模型浮层意外关闭');
    one(modelPop, '[data-open-delegate-config]').click();
    check(modelPop.hidden && !$('modePopover').hidden, width + ' 调配按钮未无缝切开模式浮层');
    const modePop = $('modePopover');
    check(modePop.scrollWidth <= modePop.clientWidth + 1, width + ' 模式浮层横向溢出');
    closeModePopover();
    setPermissionMode('auto', true);
  }

  // 2. 桌面视口验证同模型提醒、单会话覆盖与先高后升。
  yield { width: 1440, height: 900 };
  await until(() => innerWidth === 1440 && innerHeight === 900, '恢复桌面视口失败');
  document.documentElement.dataset.theme = 'light';
  setPermissionMode('delegate', true);
  $('modeChipBtn').click();
  const modePop = $('modePopover');
  await until(() => modePop.querySelector('[data-harness="claude"]'), '子代理标签未加载');

  // 2a. 同模型同深度提醒与一键切读写执行。
  check(Boolean(modePop.querySelector('.mode-same-alert')), '同模型同深度时缺少提醒');
  one(modePop, '[data-switch-auto]').click();
  check(state.permissionMode === 'auto' && !modePop.querySelector('.mode-same-alert'), '切读写执行后提醒未消失');
  setPermissionMode('delegate', true);
  renderModePopover();

  // 2b. 单会话临时覆盖（不提交 /api/ui-prefs，且跨会话隔离）。
  check(one(modePop, '[data-subagent-scope="global"]').getAttribute('aria-pressed') === 'true', '默认应为全局作用域');
  one(modePop, '[data-subagent-scope="thread"]').click();
  const beforePrefs = prefs.length;
  one(modePop, '[data-harness="claude"]').click();
  await new Promise(resolve => setTimeout(resolve, 60));
  check(prefs.length === beforePrefs, '仅本会话修改不应写 /api/ui-prefs');
  check(subagentOptions().default_subagent === 'claude', '本会话覆盖未生效');
  check($('modeChipText').textContent.includes('· 本会话'), '模式胶囊未展示本会话标识');
  state.activeThreadId = 'thread-b';
  check(subagentOptions().default_subagent === 'codex', '切换到其他会话应回落全局默认');
  state.activeThreadId = 'thread-a';
  renderModePopover();
  one(modePop, '[data-clear-thread-subagent]').click();
  check(subagentOptions().default_subagent === 'codex' && !$('modeChipText').textContent.includes('· 本会话'), '恢复默认失败');

  // 2c. 首轮「先高后升」：在无默认深度的 WorkBuddy 模型上点选，应落到 high 而非 max。
  one(modePop, '[data-harness="workbuddy"]').click();
  state.uiPrefs.default_subagent_effort = '';
  state.uiPrefs.subagent_models.workbuddy = { model: '', effort: '', account: 'default' };
  renderModePopover();
  one(modePop, '[data-model="0"]').click();
  check(subagentOptions().default_subagent_effort === 'high', '首轮推荐深度应为 high，实际：' + subagentOptions().default_subagent_effort);
  closeModePopover();

  // 3. 子代理卡片早停标签与抽屉检查点/中途收口按钮。
  const msg = { id: 9, role: 'assistant', engine: 'codex', status: 'streaming', content: '执行中', subagent_runs: [liveRun] };
  state.messages = [msg];
  $('chatStream').innerHTML = renderCard(msg, 0);
  const card = one($('chatStream'), '.subagent-card');
  check(one(card, '.run-tag.is-replan').textContent === '回交主审', '卡片缺少回交主审标签');
  check(card.textContent.includes('已收到追加指令'), '卡片缺少运行中追加提示');
  card.click();
  const pane = $('subagentPane');
  await until(() => !pane.hidden && pane.querySelector('[data-checkpoint-stop="sa_live_1"]'), '抽屉未渲染中途收口按钮');
  const paneText = pane.textContent;
  check(paneText.includes('早停回交') && paneText.includes('阶段检查点') && paneText.includes('运行中追加'), '抽屉检查点元数据不全');
  one(pane, '[data-checkpoint-stop="sa_live_1"]').click();
  await until(() => stops.length === 1, '未发送 checkpoint-stop POST 请求');
  check(stops[0].input === '/api/subagents/runs/sa_live_1/checkpoint-stop', 'checkpoint-stop 路径错误');
  check(!unexpected.length, '出现意外请求：' + unexpected.join(', '));
}

const script = fs.readFileSync(path.join(root, 'app.js'), 'utf8').replace('  init();', () => `window.orchScenario=(${scenario.toString()})();`);
const page = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace('<head>', '<head><script>window.onerror=m=>{window.orchError=String(m);};</script>');
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/') res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
  else if (url === '/static/app.js') res.writeHead(200, { 'content-type': 'application/javascript' }).end(script);
  else if (url === '/static/app.css') res.writeHead(200, { 'content-type': 'text/css' }).end(fs.readFileSync(path.join(root, 'app.css')));
  else res.writeHead(404).end();
});

async function runBrowser(origin) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-orch-'));
  const bin = process.env.CHROMIUM_BIN || [
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/tmp/chromium',
    '/data/apps/tail-ai-hub/home/.cache/ms-playwright/chromium-1179/chrome-linux/chrome',  // privacy-audit: ignore
  ].find(fs.existsSync) || 'chromium';
  const browser = spawn(bin, [
    '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
    '--remote-debugging-pipe', '--window-size=1440,900', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => browser.once('close', resolve));
  const timer = setTimeout(() => browser.kill('SIGKILL'), 45000);
  try {
    await require('node:events').once(browser, 'spawn');
    async function* replies() {
      let partial = '';
      for await (const chunk of browser.stdio[4].setEncoding('utf8')) {
        const parts = (partial + chunk).split('\0');
        partial = parts.pop();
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
    while (!await evaluate('if(window.orchError)throw Error(window.orchError); Boolean(window.orchScenario)')) {
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    let viewport = '';
    while (true) {
      const { value, done } = await evaluate('window.orchScenario.next()').catch(err => { throw Error(viewport + ' ' + err.message); });
      if (done) {
        const pageError = await evaluate('window.orchError');
        if (pageError) throw Error(pageError);
        break;
      }
      if (value?.width) {
        viewport = value.width + '×' + value.height;
        await dev('Emulation.setDeviceMetricsOverride', { width: value.width, height: value.height, deviceScaleFactor: 1, mobile: value.width <= 1024 });
        await dev('Emulation.setTouchEmulationEnabled', { enabled: value.width <= 1024 });
      }
    }
    console.log('主审子做 5 项增强三端 5/5 视口实测通过（快捷组合条、单会话覆盖、同模型提醒、先高后升、卡片早停与中途收口）');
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
