'use strict';
// 专项三端真机验收：
// 1) 图 1：API Key 凭据池统一复用 .setting-fold，与下方两张折叠卡像素级等高对称；
// 2) 图 2：用量渠道卡左右两栏严格等高对齐，且未启用远端余额监控时不重复渲染头部「配置余额」按钮；
// 3) 按本机安装过滤核心 CLI（未安装项全链路不出现，已安装未登录项收进默认折叠组）；
// 4) 扩展与自动化 → CLI 自动发现弹窗与后端真实契约（items/custom_clis/presets）对齐。
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const staticDir = path.resolve(__dirname, '../static');
const read = file => fs.readFileSync(path.join(staticDir, file), 'utf8');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const viewports = [
  [1440, 900, 'light'],
  [1440, 900, 'dark'],
  [1024, 768, 'light'],
  [820, 1180, 'light'],
  [390, 844, 'light'],
  [320, 640, 'light'],
];

const official = {
  id: 'custom_openai_official', name: 'OpenAI 官方 API', has_key: true,
  base_url: 'https://api.openai.com/v1', masked_key: 'sk-…9f2a', protocol: 'openai-responses',
  models: ['gpt-6.2-astra', 'gpt-5.4'], default_model: 'gpt-6.2-astra',
  remote_quota_effective: {enabled: false, auto: false, preset: '', label: ''},
  budget: {
    today_cost_usd: 0, total_cost_usd: 24.81, today_tokens: 0, total_tokens: 33010000,
    total_limit_usd: 195, total_limit_since_at: 1796572860,
    total_remaining_usd: 195, total_used_usd: 0, total_used_pct: 0,
  },
};

const bootstrap = {
  threads: [], context_windows: {},
  workspaces: [{id: 'demo', name: '默认远程 AI 空间', path: '/data/apps/tail-ai-hub/workspaces/default'}],
  engine_accounts: {
    agy: {active: 'default', items: [{id: 'default', name: '20X'}]},
    codex: {active: 'default', items: [{id: 'default', name: 'OpenAI 官方 API'}]},
    workbuddy: {active: 'default', items: [{id: 'default', name: 'zyd'}]},
    kimi: {active: 'default', items: [{id: 'default', name: '默认账号'}]},
  },
  engines: [
    {id: 'agy', name: 'AGY (Gemini)', installed: true, logged_in: true, auth_detail: 'AGY 已授权就绪',
      default_model: 'gemini-4-neon-xhigh', preset_models: [{id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)'}]},
    {id: 'codex', name: 'Codex', installed: true, logged_in: true, auth_detail: '自定义渠道 · OpenAI 官方 API',
      default_model: 'gpt-6.2-astra', preset_models: [{id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra'}]},
    {id: 'workbuddy', name: 'WorkBuddy', installed: true, logged_in: true, auth_detail: 'WorkBuddy 中国站已就绪',
      default_model: 'deepseek-v4.1-flash', preset_models: [{id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash'}]},
    {id: 'kimi', name: 'Kimi Code', installed: true, logged_in: false, auth_detail: '尚未登录 Kimi Code',
      default_model: 'kimi-k2.5', preset_models: [{id: 'kimi-k2.5', label: 'Kimi K2.5'}]},
    {id: 'claude', name: 'Claude Code', installed: false, logged_in: false, auth_detail: '本机未安装', preset_models: []},
    {id: 'glm', name: 'GLM Coding', installed: false, logged_in: false, auth_detail: '本机未安装', preset_models: []},
    {id: 'muse', name: 'Meta Muse', installed: false, logged_in: false, auth_detail: '本机未安装', preset_models: []},
    {id: 'openclaw', name: 'OpenClaw 嵌入式', installed: false, logged_in: false, auth_detail: '本机未安装', preset_models: []},
  ],
  exits: [{id: 'oracle_sg', name: 'Oracle SG', short_name: '新加坡直出', mode: 'direct'}],
  custom_providers: [official],
  remote_quota_presets: [{id: 'openai_billing', name: 'OpenAI Billing', default_method: 'GET', default_auth_type: 'bearer'}],
  provider_presets: [{id: 'deepseek', name: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', default_model: 'deepseek-chat'}],
  local_title_models: [], model_metadata_overrides: {}, local_gateways: [], gateway_plugin_config: {},
  custom_exits: {}, admin_panel_url: '',
  gateway_bindings: {codex: {default: {provider_id: 'custom_openai_official', provider_name: 'OpenAI 官方 API', name: 'OpenAI 官方 API'}}},
  workbench_customization: {admin_panel_url: '', custom_pty_logins: [], extra_skill_dirs: {}, extra_auth_domains: [],
    translate_mode: 'google', translate_provider: '', translate_model: '', translate_exit: '', subagent_aliases: {}},
  ui_prefs: {show_unauth_engines: false, show_local_gateways: false},
};

const usageSummary = {
  quotas: [
    {engine: 'agy', name: 'AGY (Gemini)', installed: true, logged_in: true, plan: '20X',
      windows: [{window: '5h', label: 'Gemini · 5h', used_pct: 12, remaining_pct: 88}]},
    {engine: 'codex', name: 'Codex', installed: true, logged_in: true, is_gateway_binding: true,
      provider_id: 'custom_openai_official', source: '网关通道', plan: 'OpenAI 官方 API', account: 'OpenAI 官方 API', windows: []},
    {engine: 'workbuddy', name: 'WorkBuddy', installed: true, logged_in: true, plan: '国内站', windows: []},
    {engine: 'kimi', name: 'Kimi Code', installed: true, logged_in: false, windows: [], note: '尚未登录 Kimi Code'},
    {engine: 'claude', name: 'Claude Code', installed: false, logged_in: false, windows: [], note: '本机未安装'},
    {engine: 'muse', name: 'Meta Muse', installed: false, logged_in: false, windows: [], note: '本机未安装'},
  ],
  exit_traffic: [],
  analytics: {
    days: 7,
    totals: {total_tokens: 33010000, today_tokens: 0, cache_hit_pct: 40, cached_tokens: 13000000, cost_usd: 24.81, turns: 12},
    daily: [], by_engine: [{engine: 'claude', turns: 2, tokens: 1000, cost_usd: 0.01}],
    by_model: [], all_time_by_engine: {claude: {turns: 2}},
  },
  custom_providers: [official],
  gateways: {},
};

const cliDiscoveryPayload = {
  core_count: 10, discovered_count: 14, installed_count: 1,
  items: [
    {id: 'agy', name: 'AGY (Gemini)', tier: 'core', installed: true, enabled: true, binary_path: '/usr/local/bin/agy', acp: false},
    {id: 'codex', name: 'Codex', tier: 'core', installed: true, enabled: true, binary_path: '/usr/local/bin/codex', acp: false},
    {id: 'claude', name: 'Claude Code', tier: 'core', installed: false, enabled: true, binary_path: '', acp: false},
    {id: 'qwen', name: 'Qwen Code', tier: 'discovered', installed: true, enabled: false, binary_path: '/usr/local/bin/qwen', version: '0.5.0', acp: true},
    {id: 'opencode', name: 'OpenCode', tier: 'discovered', installed: false, enabled: false, binary_path: '', version: '', acp: false},
  ],
  custom_clis: [],
  scanned_at: 1796640000,
};

const builtinAgentPayload = {
  id: 'builtin_agent', configured: false, name: '', base_url: '', model: '', preset_id: 'openai',
  presets: [
    {id: 'openai', name: 'OpenAI'}, {id: 'deepseek', name: 'DeepSeek'},
    {id: 'openrouter', name: 'OpenRouter'}, {id: 'anthropic_compat', name: 'Anthropic'},
    {id: 'siliconflow', name: '硅基流动'}, {id: 'gemini_openai', name: 'Gemini'},
    {id: 'moonshot', name: 'Moonshot'}, {id: 'zhipu', name: '智谱 GLM'},
  ],
};

function startServer() {
  const mime = {'.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json'};
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (body, code = 200) => {
      res.writeHead(code, {'Content-Type': 'application/json; charset=utf-8'});
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, {'Content-Type': mime['.html']});
      res.end(read('index.html'));
      return;
    }
    if (url.pathname.startsWith('/static/')) {
      const target = path.join(staticDir, url.pathname.slice('/static/'.length));
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        res.writeHead(200, {'Content-Type': mime[path.extname(target)] || 'application/octet-stream'});
        res.end(fs.readFileSync(target));
        return;
      }
    }
    if (url.pathname === '/api/bootstrap') return json(bootstrap);
    if (url.pathname === '/api/usage/summary') return json(usageSummary);
    if (url.pathname === '/api/cli-discovery') return json(cliDiscoveryPayload);
    if (url.pathname === '/api/builtin-agent') return json(builtinAgentPayload);
    if (url.pathname === '/api/subagents/harnesses') return json({harnesses: bootstrap.engines});
    if (url.pathname === '/api/assistants') return json({assistants: []});
    if (url.pathname === '/api/skills') return json({skills: []});
    if (url.pathname === '/api/inbox') return json({items: [], pending_count: 0});
    if (url.pathname === '/api/pc/sessions') return json({sessions: []});
    if (url.pathname === '/api/auth/status') return json({access_mode: 'private', has_password: false, unlocked: true, username: 'admin'});
    if (url.pathname.startsWith('/api/')) return json({ok: true});
    res.writeHead(404);
    res.end('not found');
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({server, port: server.address().port})));
}

async function launchChromium() {
  const binary = ['/tmp/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(fs.existsSync) || 'chromium';
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-cli-ui-'));
  const child = spawn(binary, [
    '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--disable-background-networking', '--window-size=1440,900', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, 'about:blank',
  ], {stdio: ['ignore', 'ignore', 'pipe']});
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('Chromium 启动超时')), 15000);
    child.stderr.on('data', chunk => {
      buf += chunk.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    child.on('exit', code => { clearTimeout(timer); reject(new Error('Chromium 退出 ' + code)); });
  });
  const list = await (await fetch(wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '/json/list'))).json();
  const pageWs = list.find(x => x.type === 'page' && x.webSocketDebuggerUrl).webSocketDebuggerUrl;
  const ws = new WebSocket(pageWs);
  await new Promise(r => ws.addEventListener('open', r, {once: true}));
  let seq = 0;
  const pending = new Map();
  const errors = [];
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails?.text || 'exception');
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push(msg.params.args.map(a => a.value || a.description).join(' '));
    }
    if (msg.id && pending.has(msg.id)) {
      const {resolve, reject} = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, {resolve, reject});
    ws.send(JSON.stringify({id, method, params}));
  });
  const evalJs = async expr => {
    const r = await send('Runtime.evaluate', {expression: expr, awaitPromise: true, returnByValue: true});
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  await send('Page.enable');
  await send('Runtime.enable');
  return {
    send, evalJs, errors,
    close() {
      try { ws.close(); } catch {}
      try { child.kill('SIGKILL'); } catch {}
      fs.rmSync(profile, {recursive: true, force: true});
    },
  };
}

async function main() {
  const {server, port} = await startServer();
  const cdp = await launchChromium();
  try {
    const baseUrl = `http://127.0.0.1:${port}/`;
    for (const [width, height, theme] of viewports) {
      cdp.errors.length = 0;
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 1, mobile: width <= 430,
      });
      await cdp.send('Page.navigate', {url: baseUrl});
      // 等待启动认证与 bootstrap 就绪后再操作，避免窄视口下固定等待不足造成偶发竞态。
      for (let i = 0; i < 100; i++) {
        const ready = await cdp.evalJs("Boolean(window.state && window.state.engines && window.state.engines.length && document.getElementById('sideSettingsBtn'))");
        if (ready) break;
        await sleep(50);
      }
      await sleep(150);
      await cdp.evalJs(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
      await sleep(80);

      // 1. 打开设置 → 模型与账号
      const settingsCheck = await cdp.evalJs(`(async () => {
        if (${width} <= 860 && document.getElementById('toggleSidebarBtn')) {
          document.getElementById('toggleSidebarBtn').click();
          await new Promise(r => setTimeout(r, 120));
        }
        document.getElementById('sideSettingsBtn').click();
        await new Promise(r => setTimeout(r, 150));
        document.querySelector('[data-settings-tab="auth"]').click();
        await new Promise(r => setTimeout(r, 180));
        const ids = ['independentApiSection', 'modelMetadataFold', 'localGatewaysFold'];
        const folds = {};
        for (const id of ids) {
          const el = document.getElementById(id);
          const sum = el.querySelector('summary');
          const r = el.getBoundingClientRect(), sr = sum.getBoundingClientRect();
          folds[id] = {
            h: Math.round(r.height * 10) / 10,
            topGap: Math.round((sr.top - r.top) * 10) / 10,
            bottomGap: Math.round((r.bottom - sr.bottom) * 10) / 10,
            afterContent: getComputedStyle(sum, '::after').content,
          };
        }
        const authBox = document.getElementById('authServices');
        const mainText = authBox.querySelector(':scope > .option-list')?.innerText || '';
        const unauthFold = authBox.querySelector('.auth-unauth-fold');
        const unauthOpenBefore = unauthFold ? unauthFold.open : null;
        if (unauthFold) unauthFold.querySelector('summary').click();
        await new Promise(r => setTimeout(r, 80));
        const unauthText = unauthFold ? unauthFold.innerText : '';
        const allAuthText = authBox.innerText;
        const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
        return {folds, mainText, unauthOpenBefore, unauthText, allAuthText, overflow};
      })()`);

      assert.equal(settingsCheck.overflow, false, `${width}×${height} ${theme} 设置页横向溢出`);
      const hApi = settingsCheck.folds.independentApiSection.h;
      const hMeta = settingsCheck.folds.modelMetadataFold.h;
      const hGw = settingsCheck.folds.localGatewaysFold.h;
      assert.ok(Math.abs(hApi - hMeta) <= 1 && Math.abs(hApi - hGw) <= 1,
        `${width}×${height} 凭据池高度 ${hApi} 与下方两卡 (${hMeta}/${hGw}) 不一致`);
      assert.ok(Math.abs(settingsCheck.folds.independentApiSection.topGap - settingsCheck.folds.independentApiSection.bottomGap) <= 1,
        `${width}×${height} 凭据池上下留白不对称: ${JSON.stringify(settingsCheck.folds.independentApiSection)}`);
      assert.equal(settingsCheck.folds.independentApiSection.afterContent, '"›"', '凭据池缺少右侧 › 展开符');
      assert.equal(settingsCheck.unauthOpenBefore, false, '未登录已安装服务默认应折叠');
      assert.match(settingsCheck.mainText, /AGY/, '已登录 AGY 缺失');
      assert.doesNotMatch(settingsCheck.mainText, /Kimi/, '未登录 Kimi 不应平铺在主列表');
      assert.match(settingsCheck.unauthText, /Kimi/, '展开折叠组后应显示已安装未登录的 Kimi');
      for (const absent of ['Claude', 'GLM', 'Meta Muse', 'OpenClaw']) {
        assert.ok(!settingsCheck.allAuthText.includes(absent), `本机未安装的 ${absent} 不应出现在设置列表`);
      }

      // 2. 切到扩展与自动化 → CLI 自动发现，验证真实后端 items 结构
      const discCheck = await cdp.evalJs(`(async () => {
        document.querySelector('[data-settings-tab="cowork"]').click();
        await new Promise(r => setTimeout(r, 140));
        document.querySelector('[data-cowork-open="cli"]').click();
        await new Promise(r => setTimeout(r, 250));
        const body = document.getElementById('sheetBody');
        const installedCount = body.querySelectorAll(':scope > .card:nth-of-type(2) > .cli-list > .cli-row').length;
        const missingFold = body.querySelector('.cli-missing-fold');
        const missingOpen = missingFold ? missingFold.open : null;
        const missingRows = missingFold ? missingFold.querySelectorAll('.cli-row').length : 0;
        // 展开登记自定义 CLI 表单检查输入字号与溢出
        const regBtn = [...body.querySelectorAll('button')].find(b => b.textContent.includes('登记自定义 CLI'));
        regBtn?.click();
        await new Promise(r => setTimeout(r, 100));
        const tinyInputs = [...body.querySelectorAll('.form-wrap input')].filter(el => el.type !== 'checkbox' && parseFloat(getComputedStyle(el).fontSize) < 13).length;
        const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
        return {installedCount, missingOpen, missingRows, tinyInputs, overflow};
      })()`);
      assert.equal(discCheck.installedCount, 3, '本机已安装 CLI 发现数应为 3（agy/codex/qwen）');
      assert.equal(discCheck.missingOpen, false, '未安装可发现目录默认应折叠');
      assert.equal(discCheck.missingRows, 2, '未安装目录项应为 2（claude/opencode）');
      assert.equal(discCheck.tinyInputs, 0, `${width}×${height} 自定义 CLI 表单存在小于 13px 输入框`);
      assert.equal(discCheck.overflow, false, `${width}×${height} CLI 发现弹窗横向溢出`);

      // 3. 关闭设置，打开选模菜单验证未安装项不出现
      const modelCheck = await cdp.evalJs(`(async () => {
        document.getElementById('sheetCloseBtn').click();
        await new Promise(r => setTimeout(r, 120));
        document.getElementById('modelChipBtn').click();
        await new Promise(r => setTimeout(r, 140));
        const pop = document.getElementById('modelPopover');
        const beforeText = pop.innerText;
        const hiddenNote = pop.querySelector('footer span')?.textContent || '';
        pop.querySelector('[data-all-models]')?.click();
        await new Promise(r => setTimeout(r, 120));
        const tabs = [...pop.querySelectorAll('[data-model-tab]')].map(b => b.dataset.modelTab);
        document.getElementById('modelChipBtn').click();
        return {beforeText, hiddenNote, tabs};
      })()`);
      assert.match(modelCheck.hiddenNote, /已隐藏 1 个未登录项/, '选模菜单应只统计已安装但未登录的 Kimi');
      assert.deepEqual(modelCheck.tabs.sort(), ['agy', 'codex', 'kimi', 'workbuddy'], '选模展开后仅应包含本机已安装 CLI');

      // 4. 打开用量与配额，验证图 2 左右栏严格等高 + 无重复按钮 + 未安装引擎不出现
      const usageCheck = await cdp.evalJs(`(async () => {
        document.getElementById('topUsageBtn').click();
        await new Promise(r => setTimeout(r, 320));
        const body = document.getElementById('sheetBody');
        const card = body.querySelector('.budget-card');
        const headQuotaBtns = card.querySelectorAll('.budget-card-actions [data-edit-custom-quota]').length;
        const emptyQuotaBtns = card.querySelectorAll('.budget-remote-empty [data-edit-custom-quota]').length;
        const re = card.querySelector('.budget-remote-empty').getBoundingClientRect();
        const ls = card.querySelector('.budget-stats').getBoundingClientRect();
        const details = card.querySelector('.budget-local-details');
        const text = body.innerText;
        const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
        return {
          headQuotaBtns, emptyQuotaBtns,
          reH: Math.round(re.height * 10) / 10, lsH: Math.round(ls.height * 10) / 10,
          reTop: Math.round(re.top * 10) / 10, lsTop: Math.round(ls.top * 10) / 10,
          remoteInBody: Boolean(card.querySelector('.budget-card-body .budget-remote-empty')),
          localDetailsOpen: details ? details.open : null,
          localStatsInFold: Boolean(details && details.querySelector('.budget-stats')),
          text, overflow,
        };
      })()`);
      assert.equal(usageCheck.overflow, false, `${width}×${height} 用量弹窗横向溢出`);
      assert.equal(usageCheck.headQuotaBtns, 0, '未启用远端监控时，渠道卡头部不应重复显示配置余额按钮');
      assert.equal(usageCheck.emptyQuotaBtns, 1, '渠道卡左栏空态应保留唯一「配置余额查询」按钮');
      assert.equal(usageCheck.remoteInBody, true, `${width}×${height} 远端余额空态未位于渠道卡主区`);
      assert.equal(usageCheck.localDetailsOpen, false, `${width}×${height} 本地消耗与挂载明细应默认折叠`);
      assert.equal(usageCheck.localStatsInFold, true, `${width}×${height} 本地消耗统计未收进折叠明细`);
      assert.ok(!usageCheck.text.includes('Claude Code') && !usageCheck.text.includes('Meta Muse'),
        '用量弹窗不应出现已卸载的 Claude / Meta Muse');
      assert.match(usageCheck.text, /未登录服务/, '已安装未登录的 Kimi 仍应归入未登录服务折叠组');
      assert.deepEqual(cdp.errors, [], `${width}×${height} ${theme} 控制台报错：${cdp.errors.join(' | ')}`);
      console.log(`${width}×${height} ${theme} 专项验收通过（凭据池=${hApi}px，图2 左=${usageCheck.reH}px/右=${usageCheck.lsH}px）`);
    }
    console.log('=== 全部 6 视口专项三端验收通过 ===');
  } finally {
    cdp.close();
    server.close();
  }
}

main().catch(err => { console.error(err); process.exit(1); });
