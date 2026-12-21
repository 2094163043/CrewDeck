// 无头 Chromium 多视口真机验收：验证单模型思考深度下发、非激活网关账号档位与运行时压档轻提示。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const staticRoot = path.join(root, 'static');
const shotDir = process.env.SHOT_DIR || '';

// 直接加载前端源码分片校验 WorkBuddy 原始模型 ID 与免费/付费倍率口径，不依赖尚未重新打包的 static/app.js。
function assertWorkbuddyModelRateContract() {
  const modules = ['00_state_markdown', '10_shell_threads', '20_messages_modes', '30_usage_analytics', '40_settings_history'];
  const source = '(() => {\n' + modules.map(name => fs.readFileSync(path.join(staticRoot, 'src', name + '.js'), 'utf8')).join('\n')
    + '\nObject.assign(globalThis,{state,groupEngineModels,modelRateSuffix,formatRecentModelLabel,compactRoleModelLabel,workbuddyNormalizeModelEntry});\n})();';
  const ctx = {
    navigator: {}, window: { addEventListener() {} }, innerWidth: 900, innerHeight: 720,
    localStorage: { getItem: () => null },
    document: { documentElement: { dataset: {} }, readyState: 'loading', addEventListener() {}, getElementById: () => null, querySelector: () => null },
  };
  vm.runInNewContext(source, ctx);
  const models = [
    { id: 'deepseek-v4.1-flash', label: 'Deepseek-V4.1-Flash', upstream_name: 'DeepSeek V4.1 Flash', tag: '0× 限免', rate: 0, limited_free: true, efforts: [''] },
    { id: 'deepseek-v4.1-flash-sg', label: 'Deepseek-V4.1-Flash', upstream_name: 'DeepSeek V4.1 Flash SG', tag: '0.03×', rate: 0.03, limited_free: false, efforts: [''] },
  ];
  ctx.state.engines = [{ id: 'workbuddy_intl', name: 'WorkBuddy 国际', logged_in: true, preset_models: models, efforts: [''] }];
  const spec = ctx.state.engines[0];
  const groups = Array.from(ctx.groupEngineModels('workbuddy_intl', models, spec));
  assert.deepEqual(groups.map(group => group.id), ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg'], 'WorkBuddy 国际应保留原始模型 ID');
  assert.deepEqual(groups.map(group => group.label), ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg'], 'WorkBuddy 国际展示名应为原始模型 ID');
  assert.deepEqual(groups.map(group => group.rate), ['免费 0×', '付费 0.03×'], 'WorkBuddy 免费/付费倍率标签错误');
  assert.match(groups[0].search, /DeepSeek V4\.1 Flash/, '搜索字段应包含上游别名');
  assert.match(groups[0].search, /Deepseek-V4\.1-Flash/, '搜索字段应包含旧缓存 label');
  assert.equal(ctx.modelRateSuffix('workbuddy_intl', models[0]), ' · 免费 0×');
  assert.equal(ctx.modelRateSuffix('workbuddy_intl', models[1]), ' · 付费 0.03×');
  assert.equal(ctx.formatRecentModelLabel({ engine: 'workbuddy_intl', model: 'deepseek-v4.1-flash-sg' }), 'WB国际 · deepseek-v4.1-flash-sg · 付费 0.03×');
  assert.equal(ctx.compactRoleModelLabel('workbuddy', 'deepseek-v4.1-flash-sg', spec), 'deepseek-v4.1-flash-sg');
  assert.equal(ctx.workbuddyNormalizeModelEntry({ id: 'deepseek-v4.1-flash', label: 'Deepseek-V4.1-Flash' }).label, 'deepseek-v4.1-flash');
}

function findBrowser() {
  for (const cand of [process.env.CHROMIUM_BIN, '/tmp/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
    if (cand && fs.existsSync(cand)) return cand;
  }
  throw new Error('未找到可用 Chromium 二进制');
}

function startStaticServer() {
  const bootstrapPayload = {
    context_windows: {},
    threads_version: 1,
    thread_history_enabled: true,
    turn_controls: 1,
    slash_capabilities: { compact: true, diff: true, native: true, discovery: true },
    engines: [
      {
        id: 'pi', name: 'Pi Coding Agent', installed: true, logged_in: true, default_exit: 'oracle_sg',
        default_model: 'google-ai-ultra/gemini-4-carbon',
        efforts: ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        preset_models: [
          { id: '', label: '原生默认模型', tag: '可自定义' },
          { id: 'google-ai-ultra/gemini-4-carbon', label: 'google-ai-ultra/gemini-4-carbon', tag: 'google-ai-ultra', efforts: ['', 'low', 'medium', 'high'] },
          { id: 'google-ai-ultra/gemini-4-neon', label: 'google-ai-ultra/gemini-4-neon', tag: 'google-ai-ultra', efforts: ['', 'low', 'medium', 'high', 'xhigh'] },
        ],
      },
      {
        id: 'codex', name: 'Codex', installed: true, logged_in: true, default_exit: 'oracle_sg',
        default_model: 'gpt-6.2-astra',
        efforts: ['', 'low', 'medium', 'high', 'xhigh', 'max'],
        preset_models: [
          { id: '', label: 'Codex 默认模型', tag: '自动' },
          { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', tag: '主力', efforts: ['', 'low', 'medium', 'high', 'xhigh', 'max'] },
          { id: 'o3', label: 'o3', tag: '深度推理', efforts: ['', 'low', 'medium', 'high'] },
        ],
      },
      {
        id: 'droid', name: 'Factory Droid', installed: true, logged_in: true, default_exit: 'oracle_sg',
        default_model: 'auto',
        efforts: ['', 'off', 'low', 'medium', 'high', 'xhigh', 'max'],
        preset_models: [
          { id: 'auto', label: 'Auto Model', efforts: [''] },
          { id: 'claude-opus-5-5', label: 'Opus 5.5 (default)', efforts: ['', 'low', 'medium', 'high', 'xhigh', 'max'] },
        ],
      },
      {
        id: 'workbuddy', name: 'WorkBuddy', installed: true, logged_in: true, default_exit: 'oracle_sg',
        default_model: 'deepseek-v4.1-flash',
        efforts: ['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        preset_models: [
          { id: '', label: 'WorkBuddy 默认模型' },
          { id: 'deepseek-v4.1-flash', label: 'Deepseek-V4.1-Flash', upstream_name: 'DeepSeek V4.1 Flash', tag: '0× 限免', rate: 0, limited_free: true, efforts: ['', 'minimal', 'low', 'medium', 'high'] },
          { id: 'deepseek-v4.1-flash-sg', label: 'Deepseek-V4.1-Flash', upstream_name: 'DeepSeek V4.1 Flash SG', tag: '0.03×', rate: 0.03, limited_free: false, efforts: ['', 'minimal', 'low', 'medium', 'high'] },
          { id: 'hy4-preview', label: 'Hy4 preview', tag: '目录倍率 1×', efforts: ['', 'high'] },
        ],
      },
    ],
    discovered_engines: [],
    builtin_agent: { configured: false, presets: [] },
    engine_accounts: {
      pi: { active: 'default', items: [{ id: 'default', name: '默认账号' }, { id: 'acc_step_pi', name: 'STEP' }] },
      codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
      droid: { active: 'default', items: [{ id: 'default', name: '默认账号' }, { id: 'acc_step_droid', name: 'STEP-Droid' }] },
      workbuddy: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
    },
    gateway_bindings: {
      pi: {
        acc_step_pi: {
          name: 'STEP', provider_id: 'custom_step', provider_name: 'STEP', protocol: 'openai',
          model: 'step-5', models: ['step-5', 'step-5-preview'],
        },
      },
      droid: {
        acc_step_droid: {
          name: 'STEP-Droid', provider_id: 'custom_step', provider_name: 'STEP', protocol: 'openai',
          model: 'step-5', models: ['step-5'],
        },
      },
    },
    gateway_model_efforts: {
      pi: {
        acc_step_pi: {
          'step-5': ['', 'low', 'medium', 'high', 'xhigh', 'max'],
          'step-5-preview': ['', 'low', 'medium', 'high'],
        },
      },
      droid: {
        acc_step_droid: { 'step-5': [''] },
      },
    },
    default_account_meta: {},
    custom_providers: [
      { id: 'custom_step', name: 'STEP', protocol: 'openai', default_model: 'step-5', models: ['step-5', 'step-5-preview'], has_key: true },
    ],
    exits: [{ id: 'oracle_sg', name: '新加坡直连', short_name: '新加坡', ok: true, mode: 'direct' }],
    workspaces: [{ id: 'default', name: '默认工作区', path: '/tmp/ws', description: '' }],
    threads: [
      { id: 'th_effort_01', title: '思考深度对齐验收', workspace_dir: '/tmp/ws', preferred_engine: 'pi', preferred_model: 'google-ai-ultra/gemini-4-carbon', preferred_effort: 'high', permission_mode: 'delegate', updated_at: Date.now() / 1000, created_at: Date.now() / 1000 },
    ],
    pc_status: { agents: [] },
    pty_exit_id: 'oracle_sg',
    peer: { ip: '127.0.0.1', node: 'local', user: 'test' },
    has_passcode: false,
    auth: { locked: false, has_password: false },
    ui_prefs: {
      last_engine: 'pi', last_model: 'google-ai-ultra/gemini-4-carbon', last_effort: 'high',
      last_permission_mode: 'delegate',
      default_subagent: 'pi', default_subagent_model: 'tailai_gateway/step-5', default_subagent_effort: 'high',
      default_subagent_account: 'acc_step_pi',
      subagent_account_locks: { pi: 'acc_step_pi' },
      subagent_models: { pi: { model: 'tailai_gateway/step-5', effort: 'high', account: 'acc_step_pi' } },
      subagent_escalate_effort: true,
    },
    model_metadata_overrides: {},
    model_pricing: {},
    subagent_runtime_defaults: { default_subagent_timeout: 300, delegate_review_rounds: 2, subagent_auto_continue: 1, subagent_continue_timeout: 240, subagent_idle_timeout: 90, delegate_direct_max_files: 2 },
    subagent_runtime_limits: { default_subagent_timeout: [60, 900], delegate_review_rounds: [1, 3], subagent_auto_continue: [0, 2], subagent_continue_timeout: [60, 600], subagent_idle_timeout: [0, 600], delegate_direct_max_files: [0, 3] },
    timezone: { name: 'Asia/Shanghai', offset_minutes: 480, label: '东八区' },
  };

  const sampleRun = {
    id: 'run_clamped_1', thread_id: 'th_effort_01', message_id: 2, parent_run_id: '', depth: 1,
    harness: 'pi', harness_name: 'Pi Coding Agent（STEP）', model: 'tailai_gateway/step-5-preview',
    effort: 'max', permission_mode: 'auto', exit_id: 'oracle_sg', status: 'done',
    task: '验收子代理思考深度压档展示', task_preview: '验收子代理思考深度压档展示',
    duration_ms: 4200, tool_count: 2, changed_files_count: 0, input_tokens: 1200, cached_tokens: 400,
    output_tokens: 260, reasoning_tokens: 110, cost_usd: 0.002,
    content: '已完成检查', thinking: '检查档位映射', tool_events: [], file_changes: [], ancestors: [{ id: 'run_clamped_1', depth: 1 }], children: [],
    stage_metrics: {
      account_id: 'acc_step_pi', account_label: 'STEP',
      effort_adjustment: { requested: 'max', effective: 'high', source: 'pi' },
    },
  };

  const threadDetail = {
    thread: bootstrapPayload.threads[0],
    messages: [
      { id: 1, role: 'user', content: '请检查思考深度', created_at: Date.now() / 1000 - 15 },
      {
        id: 2, role: 'assistant', engine: 'pi', model: 'google-ai-ultra/gemini-4-carbon', exit_id: 'oracle_sg',
        status: 'done', content: '已完成实测核对。', thinking: '核对思考深度映射', thinking_chars: 8,
        duration_ms: 3500, created_at: Date.now() / 1000 - 10, updated_at: Date.now() / 1000 - 6,
        stage_metrics: {
          total_tokens: 1800, cost_usd: 0.003, cost_known: true,
          effort_adjustment: { requested: 'max', effective: 'high', source: 'pi' },
        },
        subagent_runs: [sampleRun],
      },
    ],
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    const json = (obj) => {
      const buf = Buffer.from(JSON.stringify(obj));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length });
      res.end(buf);
    };
    if (pathname === '/api/auth/status') return json({ ok: true, unlocked: true, has_password: false, has_passcode: false, username: 'admin' });
    if (pathname === '/api/bootstrap') return json(bootstrapPayload);
    if (pathname === '/api/threads/th_effort_01') return json(threadDetail);
    if (pathname === '/api/subagents/harnesses') return json({ harnesses: bootstrapPayload.engines });
    if (pathname === '/api/subagents/runs/run_clamped_1') return json({ run: sampleRun });
    if (pathname === '/api/ui-prefs') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        try { Object.assign(bootstrapPayload.ui_prefs, JSON.parse(body || '{}')); } catch (_) {}
        json({ ok: true, ui_prefs: bootstrapPayload.ui_prefs });
      });
      return;
    }
    if (pathname.startsWith('/api/')) return json({ ok: true, items: [], threads: bootstrapPayload.threads });

    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/static\//, '').replace(/^\/+/, '');
    const filePath = path.join(staticRoot, rel);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404); res.end('Not Found'); return;
    }
    const ext = path.extname(filePath);
    const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.png': 'image/png' }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

async function createCdp(browserBin, url) {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-effort-ui-'));
  const proc = spawn(browserBin, [
    '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0',
    `--user-data-dir=${userDir}`, url,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  const wsUrl = await new Promise((resolve, reject) => {
    let err = '';
    const timer = setTimeout(() => reject(new Error('Chromium 启动超时: ' + err)), 15000);
    proc.stderr.on('data', (chunk) => {
      err += chunk.toString();
      const m = err.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error('Chromium 退出 ' + code + ': ' + err)); });
  });

  const listUrl = wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '/json/list');
  let target = null;
  for (let i = 0; i < 40; i++) {
    const items = await fetch(listUrl).then((r) => r.json());
    target = items.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    if (target) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(target, '未获取到页面 DevTools 目标');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

  let seq = 0;
  const pending = new Map();
  const pageErrors = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      pageErrors.push(msg.params?.exceptionDetails?.text || 'exception');
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await send('Page.enable');
  await send('Runtime.enable');
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ': ' + JSON.stringify(r.exceptionDetails.exception));
    return r.result?.value;
  };
  const close = async () => {
    try { ws.close(); } catch (_) {}
    try { proc.kill('SIGKILL'); } catch (_) {}
    await new Promise((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
      const timer = setTimeout(resolve, 1500);
      proc.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    // Chromium 刚退出时仍可能持有 profile 锁/写入临时文件，重试清理避免 ENOTEMPTY 让验收误报。
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try { fs.rmSync(userDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); return; }
      catch (_) { await new Promise((r) => setTimeout(r, 150)); }
    }
    try { fs.rmSync(userDir, { recursive: true, force: true }); } catch (_) {}
  };
  return { send, evaluate, pageErrors, close };
}

async function until(fn, msg, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('等待超时: ' + msg);
}

(async () => {
  assertWorkbuddyModelRateContract();
  const { server, port } = await startStaticServer();
  const baseUrl = `http://127.0.0.1:${port}/`;
  const bin = findBrowser();
  const viewports = [
    { name: 'desktop-light', width: 1440, height: 900, dark: false },
    { name: 'desktop-dark', width: 1440, height: 900, dark: true },
    { name: 'ipad-landscape', width: 1024, height: 768, dark: false },
    { name: 'ipad-portrait', width: 820, height: 1180, dark: false },
    { name: 'mobile-390', width: 390, height: 844, dark: false },
  ];
  try {
    for (const vp of viewports) {
      const cdp = await createCdp(bin, baseUrl);
      try {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: vp.width, height: vp.height, deviceScaleFactor: 2, mobile: vp.width <= 480,
        });
        await cdp.send('Page.navigate', { url: baseUrl });
        await until(() => cdp.evaluate("Boolean(document.querySelector('#modelChipBtn') && document.querySelector('#promptInput'))"), `${vp.name} 首屏加载`);
        if (vp.dark) {
          await cdp.evaluate("document.documentElement.dataset.theme='dark'");
        }
        // 窄屏/竖屏先展开侧栏，等待示例会话渲染后再点击进入
        await cdp.evaluate("if (!document.querySelector('[data-tid=\"th_effort_01\"]')) document.querySelector('#menuBtn')?.click()");
        await until(() => cdp.evaluate("Boolean(document.querySelector('[data-tid=\"th_effort_01\"]'))"), `${vp.name} 侧栏示例会话未出现`);
        await cdp.evaluate("document.querySelector('[data-tid=\"th_effort_01\"]')?.click()");
        await until(() => cdp.evaluate("Boolean(document.querySelector('[data-effort-adjust-banner=\"1\"]'))"), `${vp.name} 思考深度调整提示条未渲染`);
        await cdp.evaluate("document.querySelector('.turn-assistant details.codex-worklog > summary')?.click()");
        await until(() => cdp.evaluate("Boolean(document.querySelector('.run-tag.is-effort-clamped'))"), `${vp.name} 子代理卡片压档标签未渲染`);
        const bannerCheck = await cdp.evaluate(`(() => {
          const b = document.querySelector('[data-effort-adjust-banner="1"]');
          const tag = document.querySelector('.run-tag.is-effort-clamped');
          const inp = document.querySelector('#promptInput');
          const fontSize = inp ? parseFloat(getComputedStyle(inp).fontSize) : 0;
          const overflow = Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth);
          return {
            bannerText: b?.textContent?.trim() || '',
            tagText: tag?.textContent?.trim() || '',
            fontSize, overflow
          };
        })()`);
        assert.match(bannerCheck.bannerText, /思考深度已由引擎调整：Max → High/, `${vp.name} 主回复压档文案异常: ${bannerCheck.bannerText}`);
        assert.equal(bannerCheck.tagText, '实效 High', `${vp.name} 子代理卡片压档标签异常: ${bannerCheck.tagText}`);
        const minInputFont = vp.width <= 640 ? 16 : 15;
        assert.ok(bannerCheck.fontSize >= minInputFont, `${vp.name} 输入框字号低于 ${minInputFont}px: ${bannerCheck.fontSize}`);
        assert.equal(bannerCheck.overflow, 0, `${vp.name} 页面存在横向溢出: ${bannerCheck.overflow}px`);

        // 点开子代理详情抽屉核验思考深度行
        await cdp.evaluate("document.querySelector('[data-subagent-id=\"run_clamped_1\"]')?.click()");
        await until(() => cdp.evaluate("Boolean(document.querySelector('#subagentBody .subagent-meta'))"), `${vp.name} 子代理详情抽屉未打开`);
        const drawerDepth = await cdp.evaluate(`(() => {
          const rows = [...document.querySelectorAll('#subagentBody .subagent-meta > div')];
          const hit = rows.find(d => d.querySelector('dt')?.textContent?.trim() === '思考深度');
          return hit?.querySelector('dd')?.textContent?.trim() || '';
        })()`);
        assert.equal(drawerDepth, 'Max → 实效 High', `${vp.name} 子代理抽屉思考深度异常: ${drawerDepth}`);
        if (shotDir && vp.name === 'desktop-light') {
          fs.mkdirSync(shotDir, { recursive: true });
          const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(path.join(shotDir, `${vp.name}-drawer.png`), Buffer.from(shot.data, 'base64'));
        }
        await cdp.evaluate("document.querySelector('#subagentClose')?.click()");

        // 打开主模型浮层核验 Pi / Codex / Droid 单模型档位
        await cdp.evaluate("document.querySelector('#modelChipBtn')?.click()");
        await until(() => cdp.evaluate("Boolean(document.querySelector('#modelPopover:not([hidden])'))"), `${vp.name} 模型浮层未打开`);
        const piPills = await cdp.evaluate("[...document.querySelectorAll('#modelPopover .model-depth-pill')].map(b => b.textContent.trim())");
        assert.deepEqual(piPills, ['默认', 'Low', 'Medium', 'High'], `${vp.name} Pi gemini-4-carbon 档位错误: ${JSON.stringify(piPills)}`);

        // 切 WorkBuddy 核验同名的 flash 与 flash-sg 直接展示原始模型 ID 与免费/付费倍率角标。
        await cdp.evaluate("document.querySelector('#modelPopover [data-model-tab=\"workbuddy\"]')?.click()");
        await until(() => cdp.evaluate("[...document.querySelectorAll('#modelPopover .model-opt-row')].some(r => r.textContent.includes('deepseek-v4.1-flash-sg'))"), `${vp.name} WorkBuddy 原始模型 ID 未展示`);
        const wbMainRows = await cdp.evaluate(`(() => [...document.querySelectorAll('#modelPopover .model-opt-row')].map(r => {
          const badge = r.querySelector('.model-rate-badge');
          return { text: r.textContent.trim(), badge: badge?.textContent?.trim() || '', badgeClass: badge?.className || '' };
        }))()`);
        const wbFlashRow = wbMainRows.find(r => r.text.includes('deepseek-v4.1-flash') && !r.text.includes('deepseek-v4.1-flash-sg'));
        const wbSgRow = wbMainRows.find(r => r.text.includes('deepseek-v4.1-flash-sg'));
        assert.ok(wbFlashRow, `${vp.name} 主选模器缺少 deepseek-v4.1-flash: ${JSON.stringify(wbMainRows)}`);
        assert.equal(wbFlashRow.badge, '免费 0×', `${vp.name} deepseek-v4.1-flash 免费倍率角标异常: ${wbFlashRow.badge}`);
        assert.match(wbFlashRow.badgeClass, /is-free/, `${vp.name} deepseek-v4.1-flash 缺少 is-free 语义类: ${wbFlashRow.badgeClass}`);
        assert.ok(wbSgRow, `${vp.name} 主选模器缺少 deepseek-v4.1-flash-sg: ${JSON.stringify(wbMainRows)}`);
        assert.equal(wbSgRow.badge, '付费 0.03×', `${vp.name} deepseek-v4.1-flash-sg 付费倍率角标异常: ${wbSgRow.badge}`);
        assert.match(wbSgRow.badgeClass, /is-paid/, `${vp.name} deepseek-v4.1-flash-sg 缺少 is-paid 语义类: ${wbSgRow.badgeClass}`);

        // 选中 flash-sg 后底部模型按钮应保留 -sg 后缀与付费倍率，而非被同名 label 覆盖。
        await cdp.evaluate("[...document.querySelectorAll('#modelPopover .model-opt-row')].find(r => r.textContent.includes('deepseek-v4.1-flash-sg'))?.click()");
        await until(() => cdp.evaluate("document.querySelector('#modelChipLabel')?.textContent?.includes('deepseek-v4.1-flash-sg')"), `${vp.name} 底部模型按钮未展示原始模型 ID`);
        const wbChipText = await cdp.evaluate("document.querySelector('#modelChipLabel')?.textContent?.trim() || ''");
        assert.match(wbChipText, /deepseek-v4\.1-flash-sg · 付费 0\.03×/, `${vp.name} 底部模型按钮文案异常: ${wbChipText}`);
        await cdp.evaluate("document.querySelector('#modelChipBtn')?.click()");
        await until(() => cdp.evaluate("Boolean(document.querySelector('#modelPopover:not([hidden])'))"), `${vp.name} 模型浮层未重新打开`);

        // 切 Codex 核验 gpt-6.2-astra 已解锁 Max
        await cdp.evaluate("document.querySelector('#modelPopover [data-model-tab=\"codex\"]')?.click()");
        await until(() => cdp.evaluate("[...document.querySelectorAll('#modelPopover .model-depth-pill')].some(b => b.textContent.trim() === 'Max')"), `${vp.name} Codex 未展示 Max`);

        // 切 Droid 核验 auto 展示固定深度
        await cdp.evaluate("document.querySelector('#modelPopover [data-model-tab=\"droid\"]')?.click()");
        await until(() => cdp.evaluate("Boolean(document.querySelector('#modelPopover .mode-depth-fixed'))"), `${vp.name} Droid auto 未显示固定深度`);

        // 切子代理页签核验非激活网关账号 STEP (step-5) 精确五档
        await cdp.evaluate("document.querySelector('#modelPopover [data-popover-tab=\"subagent\"]')?.click()");
        await until(() => cdp.evaluate("[...document.querySelectorAll('#modelPopover .mode-efforts button[data-level]')].length === 6"), `${vp.name} 子代理 STEP step-5 档位数不对`);
        const subPills = await cdp.evaluate("[...document.querySelectorAll('#modelPopover .mode-efforts button[data-level]')].map(b => b.textContent.trim())");
        assert.deepEqual(subPills, ['默认', 'Low', 'Medium', 'High', 'XHigh', 'Max'], `${vp.name} 子代理 STEP step-5 档位不对`);

        // 子代理切 WorkBuddy 核验同名模型直接展示原始 ID 且免费/付费徽标各只出现一次。
        await cdp.evaluate("document.querySelector('#modelPopover .model-tabs [data-harness=\"workbuddy\"]')?.click()");
        await until(() => cdp.evaluate("[...document.querySelectorAll('#modelPopover .mode-models button[data-model]')].some(b => b.textContent.includes('deepseek-v4.1-flash-sg'))"), `${vp.name} 子代理 WorkBuddy 原始模型 ID 未展示`);
        const wbSubRows = await cdp.evaluate(`(() => [...document.querySelectorAll('#modelPopover .mode-models button[data-model]')].map(b => ({
          text: b.textContent.trim(),
          badges: [...b.querySelectorAll('small.mono')].map(s => ({ text: s.textContent.trim(), cls: s.className })),
        })))()`);
        const wbSubFlash = wbSubRows.find(r => r.text.includes('deepseek-v4.1-flash') && !r.text.includes('deepseek-v4.1-flash-sg'));
        const wbSubSg = wbSubRows.find(r => r.text.includes('deepseek-v4.1-flash-sg'));
        assert.ok(wbSubFlash, `${vp.name} 子代理选模缺少 deepseek-v4.1-flash: ${JSON.stringify(wbSubRows)}`);
        assert.equal(wbSubFlash.badges.length, 1, `${vp.name} deepseek-v4.1-flash 倍率徽标重复: ${JSON.stringify(wbSubFlash.badges)}`);
        assert.equal(wbSubFlash.badges[0].text, '免费 0×', `${vp.name} 子代理 deepseek-v4.1-flash 免费徽标异常: ${wbSubFlash.badges[0].text}`);
        assert.match(wbSubFlash.badges[0].cls, /is-free/, `${vp.name} 子代理 deepseek-v4.1-flash 缺少 is-free: ${wbSubFlash.badges[0].cls}`);
        assert.ok(wbSubSg, `${vp.name} 子代理选模缺少 deepseek-v4.1-flash-sg: ${JSON.stringify(wbSubRows)}`);
        assert.equal(wbSubSg.badges.length, 1, `${vp.name} deepseek-v4.1-flash-sg 倍率徽标重复: ${JSON.stringify(wbSubSg.badges)}`);
        assert.equal(wbSubSg.badges[0].text, '付费 0.03×', `${vp.name} 子代理 deepseek-v4.1-flash-sg 付费徽标异常: ${wbSubSg.badges[0].text}`);
        assert.match(wbSubSg.badges[0].cls, /is-paid/, `${vp.name} 子代理 deepseek-v4.1-flash-sg 缺少 is-paid: ${wbSubSg.badges[0].cls}`);

        const popOverflow = await cdp.evaluate(`(() => {
          const pop = document.querySelector('#modelPopover');
          const r = pop.getBoundingClientRect();
          return {
            rightOver: Math.max(0, Math.round(r.right - window.innerWidth)),
            scrollOver: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
          };
        })()`);
        assert.equal(popOverflow.rightOver, 0, `${vp.name} 浮层右侧越界`);
        assert.equal(popOverflow.scrollOver, 0, `${vp.name} 浮层展开后页面横向溢出`);

        if (shotDir) {
          fs.mkdirSync(shotDir, { recursive: true });
          const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(path.join(shotDir, `${vp.name}-popover.png`), Buffer.from(shot.data, 'base64'));
        }
        assert.equal(cdp.pageErrors.length, 0, `${vp.name} 存在页面异常: ${cdp.pageErrors.join('; ')}`);
        console.log(`PASS [${vp.name}] banner="${bannerCheck.bannerText}" subPills=${subPills.join('/')} drawer="${drawerDepth}"`);
      } finally {
        await cdp.close();
      }
    }
    console.log('ALL 5 VIEWPORTS PASSED');
  } finally {
    server.close();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
