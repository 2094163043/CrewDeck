'use strict';
// 三端真机验收：StepFun 历史未定价费用补算、子代理抽屉与用量模型账单。
// 仅使用本地静态服务和临时 Chromium 配置，不修改业务代码或构建产物。
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {setTimeout: sleep} = require('node:timers/promises');
const vm = require('node:vm');

const staticDir = path.resolve(__dirname, '../static');
const viewports = [[1440, 900, 'light'], [1440, 900, 'dark'], [1024, 768, 'light'],
  [820, 1180, 'light'], [390, 844, 'light'], [320, 640, 'light']];
const thread = {id: 'aabbccddeeff', title: 'StepFun 计费验收', preferred_engine: 'pi',
  preferred_model: 'tailai_gateway/step-5', workspace_dir: '/test/demo', running: false,
  created_at: 1796600000, updated_at: 1796600000};
const provider = {id: 'custom_e76ed0e1', name: 'STEP', has_key: true,
  base_url: 'https://co.provider.example/v1', masked_key: '已保存', protocol: 'openai',
  models: ['step-5'], default_model: 'step-5', today_cost_usd: 0.55, total_cost_usd: 12.34,
  today_tokens: 1100000, total_tokens: 22000000};
const subagent = {id: 'sa_step', parent_run_id: null, depth: 1, status: 'done',
  harness: 'tailai_gateway', harness_name: 'STEP', model: 'tailai_gateway/step-5',
  billing_model: 'step-5', permission_mode: 'auto', task: '核对 StepFun 历史用量', duration_ms: 1200,
  tool_count: 0, child_count: 0, content: '子代理已完成历史账单核对。', input_tokens: 1000000,
  cached_tokens: 800000, output_tokens: 100000, cost_usd: 0, stage_metrics: {
    cost_known: false, billing_model: 'step-5', pricing: {pricing_known: false, multiplier: 1}
  }};
const subagentDetail = {...subagent, ancestors: [{id: subagent.id, depth: 1}], children: []};
const message = {id: 12, role: 'assistant', status: 'done', engine: 'pi',
  model: 'tailai_gateway/step-5', content: '主回复已完成 StepFun 用量核对。',
  input_tokens: 1000000, cached_tokens: 800000, output_tokens: 100000, cost_usd: 0,
  duration_ms: 2400, created_at: 1796600000, subagent_runs: [subagent], stage_metrics: {
    cost_known: false, input_tokens: 1000000, cached_tokens: 800000, output_tokens: 100000,
    cost_usd: 0, pricing: {pricing_known: false, multiplier: 1}
  }};
const modelRow = {engine: 'pi', model: 'tailai_gateway/step-5', turns: 1,
  input_tokens: 1000000, cached_tokens: 800000, output_tokens: 100000,
  tokens: 1100000, cost_usd: 0.55, cost_known: true,
  pricing: {pricing_known: true, in_per_1m: 1, cache_per_1m: 0.1, out_per_1m: 2.7}};
const usage = {
  cache_schema_version: 2,
  quotas: [{engine: 'pi', name: 'Pi', logged_in: true, plan: 'Pi', is_gateway_binding: true,
    provider_id: provider.id, windows: [{label: '5 小时窗口', used_pct: 8}]}],
  exit_traffic: [], custom_providers: [provider], gateways: {},
  analytics: {days: 7, totals: {total_tokens: 1100000, today_tokens: 1100000,
    cached_tokens: 800000, cache_hit_pct: 72.7, cost_usd: 0.55, turns: 1}, daily: [],
    by_engine: [{engine: 'pi', today_tokens: 1100000, today_cost_usd: 0.55,
      tokens: 1100000, cost_usd: 0.55, share_pct: 100, turns: 1, avg_ms: 2400}],
    by_model: [modelRow], all_time_by_engine: {pi: {turns: 1}}}
};
const bootstrap = {threads: [thread], thread_history_enabled: true,
  workspaces: [{id: 'demo', name: '测试项目', path: '/test/demo'}], context_windows: {},
  engines: [{id: 'pi', name: 'Pi', logged_in: true, models: ['tailai_gateway/step-5'],
    default_model: 'tailai_gateway/step-5'}], exits: [], custom_providers: [provider],
  engine_accounts: {pi: {active: 'default', items: [{id: 'default', name: '默认账号'}]}},
  ui_prefs: {show_local_gateways: true}};
const types = {'.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
  '.html': 'text/html; charset=utf-8', '.webmanifest': 'application/manifest+json'};
const json = (res, data) => res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'})
  .end(JSON.stringify(data));

// 直接按 scripts/build_app_js.mjs 的模块顺序拼接 static/src，验证“上游/服务端费率优先”语义；
// 浏览器验收仍加载构建产物 static/app.js，本段不依赖且不修改该产物。
function assertUpstreamTruth() {
  const modules = ['00_state_markdown', '10_shell_threads', '20_messages_modes', '30_usage_analytics',
    '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap', '90_events_init'];
  const source = "(() => {\n  'use strict';\n" + modules
    .map(name => fs.readFileSync(path.join(__dirname, '../static/src/' + name + '.js'), 'utf8'))
    .join('') + '})();\n';
  const sandbox = {
    window: {addEventListener() {}, removeEventListener() {}, innerWidth: 1440, innerHeight: 900,
      matchMedia: () => ({matches: false, addListener() {}, removeListener() {}}),
      requestIdleCallback: (callback, options) => setTimeout(() => callback({didTimeout: true, timeRemaining: () => 0}), Math.min(Number(options?.timeout) || 0, 0)),
      cancelIdleCallback: handle => clearTimeout(handle)},
    navigator: {}, console, queueMicrotask, AbortController, AbortSignal,
    localStorage: {getItem: () => null, setItem() {}, removeItem() {}},
    setTimeout, clearTimeout, setInterval, clearInterval,
  };
  vm.runInNewContext(source.replace('  init();',
    `Object.assign(globalThis, {state, computeStageMetrics, ensureStageMetrics, pricingFor, modelBill, invalidateStageCache});`),
    sandbox);
  const {state, computeStageMetrics, ensureStageMetrics, pricingFor, modelBill, invalidateStageCache} = sandbox;
  Object.assign(state, {modelPricing: {}, modelMetadataOverrides: {}});

  // 本地静态表作为最终回退，仅在 state.modelPricing 为空时生效。
  assert.equal(pricingFor('tailai_gateway/step-5').in_per_1m, 1, '静态表 step-5 输入价应为 1');
  state.modelPricing = {'step-5': [9, 0.9, 27]};
  assert.equal(pricingFor('tailai_gateway/step-5').in_per_1m, 9, 'state.modelPricing 应优先于静态表');

  const base = {role: 'assistant', engine: 'pi', model: 'tailai_gateway/step-5', status: 'done',
    input_tokens: 1000000, cached_tokens: 800000, output_tokens: 100000, content: '验收'};
  const savedMsg = {...base, cost_usd: 0.55, stage_metrics: {
    pricing: {pricing_known: true, in_per_1m: 2, cache_per_1m: 0.2, out_per_1m: 5, multiplier: 1},
    cost_usd: 0.55}};
  const savedMetrics = computeStageMetrics(savedMsg);
  assert.equal(savedMetrics.pricing.in_per_1m, 2, '服务端已落库单价不应被本地静态表覆盖');
  assert.equal(savedMetrics.cost_usd, 0.55, '服务端已落库费用应直接采用');

  // 用户显式覆写单价时改回后端有效费率（state.modelPricing）。
  state.modelMetadataOverrides = {'step-5': {in_per_1m: 3}};
  const overridden = computeStageMetrics(savedMsg);
  assert.equal(overridden.pricing.in_per_1m, 9, '用户覆写后应改用后端有效费率');
  assert.equal(overridden.cost_usd, 5.22, '用户覆写后费用应按后端有效费率折算');

  // 无服务端单价时使用后端同步费率；缓存失效后必须重新计算。
  state.modelMetadataOverrides = {};
  const localMsg = {...base, stage_metrics: {pricing: {pricing_known: false}}};
  assert.equal(ensureStageMetrics(localMsg).pricing.in_per_1m, 9, '无服务端单价时应使用后端费率');
  state.modelPricing = {'step-5': [5, 0.5, 15]};
  assert.equal(ensureStageMetrics(localMsg).pricing.in_per_1m, 9, '缓存未失效前应命中旧结果');
  invalidateStageCache();
  assert.equal(ensureStageMetrics(localMsg).pricing.in_per_1m, 5, '缓存失效后应使用新费率');

  // 用量模型账单同样采用服务端费率与费用。
  const html = modelBill([{engine: 'pi', model: 'tailai_gateway/step-5', turns: 1,
    input_tokens: 1000000, cached_tokens: 800000, output_tokens: 100000, tokens: 1100000,
    cost_usd: 0.55, cost_known: true,
    pricing: {pricing_known: true, in_per_1m: 2, cache_per_1m: 0.2, out_per_1m: 5}}]);
  assert.match(html, /2 \/ 0\.2 \/ 5/, '模型账单应展示服务端费率');
  assert.match(html, /\$0\.55/, '模型账单应展示服务端费用');
  console.log('上游真实费率断言通过：state.modelPricing 优先、服务端费用不被静态表覆盖、缓存失效生效');
}

// 页面内审计统一返回问题数组，避免断言只覆盖文档而漏掉弹窗容器。
function layoutAudit() {
  const problems = [];
  const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const check = (el, name) => {
    if (!el || !visible(el)) return;
    if (el.scrollWidth > el.clientWidth + 1)
      problems.push(`${name} 横向溢出 ${el.scrollWidth}>${el.clientWidth}`);
    const rect = el.getBoundingClientRect();
    if (rect.left < -1 || rect.right > document.documentElement.clientWidth + 1)
      problems.push(`${name} 水平越界 ${Math.round(rect.left)}~${Math.round(rect.right)}`);
  };
  const doc = document.documentElement;
  check(doc, '页面');
  check(document.body, '页面主体');
  check(document.querySelector('#chatScroll'), '消息滚动区');
  check(document.querySelector('#chatStream'), '消息列表');
  check(document.querySelector('#sheetOverlay'), '弹窗遮罩');
  check(document.querySelector('#sheetPanel'), '弹窗面板');
  check(document.querySelector('#sheetBody'), '弹窗内容');
  check(document.querySelector('#subagentPane'), '子代理抽屉');
  check(document.querySelector('#subagentBody'), '子代理内容');
  for (const el of document.querySelectorAll('.turn-assistant, .stage-breakdown-box, .subagent-meta'))
    check(el, el.className);
  return problems;
}
function fontAudit() {
  const bad = [];
  // 16px 防自动放大约束仅针对手机端；桌面/平板允许紧凑排版。
  if (window.innerWidth > 640) return bad;
  const selector = 'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), select, textarea';
  for (const el of document.querySelectorAll(selector)) {
    if (!el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') continue;
    const size = parseFloat(getComputedStyle(el).fontSize);
    if (!Number.isFinite(size) || size < 16) bad.push(`${el.id || el.name || el.tagName}:${size}`);
  }
  return bad;
}

function fixture(theme) {
  const index = fs.readFileSync(path.join(staticDir, 'index.html'), 'utf8');
  return index.replace('<head>', `<head><script>
    try {
      localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});
      localStorage.setItem('tailai:usage:v1', ${JSON.stringify(JSON.stringify(usage))});
      window.__billingErrors = [];
      const nativeError = console.error.bind(console);
      console.error = (...args) => {
        window.__billingErrors.push(args.map(arg => (arg && arg.stack) || String(arg)).join(' '));
        nativeError(...args);
      };
      addEventListener('error', event => window.__billingErrors.push(String(event.message || event.error)));
      addEventListener('unhandledrejection', event => window.__billingErrors.push(
        String((event.reason && (event.reason.stack || event.reason.message)) || event.reason)));
    } catch (error) { window.__billingErrors = [String(error)]; }
  </script>`);
}

function createServer() {
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://localhost');
    try {
      for await (const chunk of req) { /* 消费请求体，保持测试服务与生产接口一致。 */ }
      if (pathname === '/fixture/page') return res.writeHead(200, {'Content-Type': types['.html']})
        .end(fixture(new URL(req.url, 'http://localhost').searchParams.get('theme') || 'light'));
      if (pathname === '/api/bootstrap') return json(res, bootstrap);
      if (pathname === '/api/auth/status') return json(res, {unlocked: true, has_password: false});
      if (pathname === `/api/threads/${thread.id}`)
        return json(res, {thread, messages: [message], page: 1, has_more: false, total: 1});
      if (pathname === `/api/subagents/runs/${subagent.id}`) return json(res, {run: subagentDetail});
      if (pathname === '/api/usage' || pathname === '/api/usage/summary') return json(res, usage);
      if (pathname === '/api/ui-prefs') return json(res, {ui_prefs: bootstrap.ui_prefs});
      if (pathname === '/sw.js') return res.writeHead(200, {'Content-Type': types['.js']})
        .end(fs.readFileSync(path.join(staticDir, 'sw.js')));
      if (pathname === '/manifest.webmanifest') return res.writeHead(200, {'Content-Type': types['.webmanifest']})
        .end(fs.readFileSync(path.join(staticDir, 'manifest.webmanifest')));
      let asset = '';
      if (pathname === '/') asset = 'index.html';
      else if (pathname.startsWith('/static/')) asset = pathname.slice('/static/'.length);
      if (asset) {
        const file = path.resolve(staticDir, asset);
        if (file.startsWith(staticDir + path.sep) && fs.statSync(file, {throwIfNoEntry: false})?.isFile())
          return res.writeHead(200, {'Content-Type': types[path.extname(file)] || 'application/octet-stream'})
            .end(fs.readFileSync(file));
      }
      if (pathname.startsWith('/api/')) return json(res, {});
      res.writeHead(404).end();
    } catch (error) { res.destroy(error); }
  });
  // 保持事件与线程 WebSocket 空闲，避免测试被实时消息干扰。
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key']
      + '258FAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', bytes => {
      if ((bytes[0] & 15) === 8 && !socket.writableEnded) socket.end(Buffer.from([136, 0]));
    });
  });
  return {server, close() {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    server.close();
  }};
}

async function launchChromium() {
  const binary = process.env.CHROMIUM_BIN
    || ['/tmp/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(fs.existsSync)
    || 'chromium';
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-step-billing-'));
  const child = spawn(binary, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--disable-background-networking', '--no-first-run', '--window-size=1440,900',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'],
    {stdio: ['ignore', 'ignore', 'pipe']});
  child.on('error', () => {});
  const endpoint = new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('Chromium DevTools 启动超时')), 15000);
    child.stderr.on('data', chunk => {
      buffer += chunk;
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(buffer);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error('Chromium 提前退出：' + code));
    });
  });
  return {child, profile, endpoint};
}

async function connectCdp(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let sequence = 0;
  const pending = new Map();
  const listeners = [];
  socket.addEventListener('message', event => {
    const data = JSON.parse(event.data);
    if (data.id) {
      const entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      data.error ? entry.reject(new Error(data.error.message)) : entry.resolve(data.result);
    } else {
      for (const listener of listeners) listener(data);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, {resolve, reject});
    socket.send(JSON.stringify({id, method, params, ...(sessionId ? {sessionId} : {})}));
  });
  return {socket, send, listeners};
}

async function runViewport(send, sessionId, evaluate, waitFor, click, origin, width, height, theme, cdpErrors) {
  const label = `${width}×${height} ${theme}`;
  cdpErrors.length = 0;
  await send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1,
    mobile: false, screenWidth: width, screenHeight: height}, sessionId);
  await send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: theme}]}, sessionId);
  await send('Page.navigate', {url: `${origin}/fixture/page?theme=${theme}&w=${width}&h=${height}#thread=${thread.id}`}, sessionId);
  await waitFor(`document.readyState === 'complete' && !!document.querySelector('#topUsageBtn')
    && document.querySelectorAll('#chatStream .turn-assistant').length === 1`, label + ' 首屏');
  assert.equal(await evaluate('document.documentElement.dataset.theme'), theme, label + ' 主题未生效');
  await evaluate('document.fonts.ready.then(() => true)');

  // 先展开完成轮汇报，再展开其中的阶段计费明细。
  await click(`#chatStream .turn-assistant [data-trace-key$=":report"] > summary`);
  await waitFor(`!!document.querySelector('#chatStream [data-trace-key$=":stages"] > summary')`, label + ' 阶段分组');
  await click(`#chatStream .turn-assistant [data-trace-key$=":stages"] > summary`);
  await waitFor(`!!document.querySelector('#chatStream .stage-breakdown-box')`, label + ' 阶段明细');
  const stage = await evaluate(`(() => {
    const article = document.querySelector('#chatStream .turn-assistant');
    const detail = article.querySelector('.stage-breakdown-box');
    return {article: article.innerText, detail: detail.innerText, stages: detail.querySelectorAll('.stage-grid > div').length};
  })()`);
  assert.match(stage.detail, /step-5/, label + ' 阶段缺少 step-5 单价');
  assert.match(stage.detail, /输入 \$1\/M · 缓存 \$0\.1\/M · 输出 \$2\.7\/M/, label + ' 阶段费率不正确');
  assert.match(stage.article, /\$0\.55/, label + ' 主消息未显示补算费用 $0.55');
  assert.equal(stage.stages, 4, label + ' 四阶段明细不完整');
  assert.doesNotMatch(stage.detail, /费用未知|未定价/, label + ' 阶段仍显示未定价');
  assert.deepEqual(await evaluate(`(${layoutAudit})()`), [], label + ' 主消息布局异常');
  console.log(`${label} 主消息阶段计费通过（$0.55 / 四阶段）`);

  // 完成轮的子代理分组按需挂载，先展开思考工作流再点击其中的子代理卡片。
  await click('#chatStream .codex-worklog > summary');
  await waitFor(`!!document.querySelector('#chatStream .subagent-card[data-subagent-id="${subagent.id}"]')`, label + ' 子代理卡片');
  // 点击主回复下的子代理卡片，验证详情按 billing_model 自动补算。
  await click(`#chatStream .subagent-card[data-subagent-id="${subagent.id}"]`);
  await waitFor(`document.querySelector('#subagentPane:not([hidden]) #subagentBody .subagent-meta') !== null
    && document.querySelector('#subagentBody').innerText.includes('参考费用')`, label + ' 子代理抽屉');
  await evaluate('Promise.all((document.getElementById("subagentPane")?.getAnimations({subtree:true}) || []).map(a => a.finished.catch(() => {})))', true);
  await waitFor(`document.querySelector('#subagentPane').getBoundingClientRect().right <= document.documentElement.clientWidth + 1
    && document.querySelector('#subagentPane').getBoundingClientRect().left >= -1`, label + ' 抽屉动画结束');
  const drawer = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('#subagentBody .subagent-meta > div')];
    const fee = rows.find(row => row.querySelector('dt')?.textContent === '参考费用');
    return {label: fee?.querySelector('dt')?.textContent || '', fee: fee?.querySelector('dd')?.textContent || '',
      text: document.querySelector('#subagentBody').innerText};
  })()`);
  assert.equal(drawer.label, '参考费用', label + ' 抽屉缺少参考费用');
  assert.match(drawer.fee, /^\$0\.55$/, label + ' 子代理参考费用不是 $0.55：' + drawer.fee);
  assert.doesNotMatch(drawer.text, /未定价|费用未知/, label + ' 抽屉仍显示未定价');
  assert.deepEqual(await evaluate(`(${layoutAudit})()`), [], label + ' 子代理抽屉布局异常');
  await click('#subagentClose');
  await waitFor(`document.querySelector('#subagentPane')?.hidden === true`, label + ' 关闭子代理抽屉');
  console.log(`${label} 子代理抽屉通过（参考费用 $0.55 / 无未定价）`);

  // 用量弹窗先验渠道余额，再验消耗统计中的模型单价与费用。
  await click('#topUsageBtn');
  await waitFor(`document.querySelector('#sheetTitle')?.textContent === '用量与配额'
    && !!document.querySelector('.usage-top-row')`, label + ' 用量弹窗');
  await evaluate('Promise.all((document.getElementById("sheetPanel")?.getAnimations({subtree:true}) || []).map(a => a.finished.catch(() => {})))', true);
  await waitFor(`document.querySelector('#sheetPanel').getBoundingClientRect().right <= document.documentElement.clientWidth + 1
    && document.querySelector('#sheetPanel').getBoundingClientRect().left >= -1`, label + ' 用量弹窗动画结束');
  await waitFor(`document.querySelector('#sheetBody').innerText.includes('$12.34')
    && document.querySelector('#sheetBody').innerText.includes('$0.55')`, label + ' STEP 渠道费用');
  assert.match(await evaluate(`document.querySelector('#sheetBody').innerText`), /STEP/, label + ' 缺少 STEP 渠道');
  assert.deepEqual(await evaluate(`(${layoutAudit})()`), [], label + ' 用量渠道页布局异常');
  await click('[data-usage-tab="analytics"]');
  await waitFor(`document.querySelector('[data-usage-tab="analytics"]')?.classList.contains('is-active')
    && !!document.querySelector('.usage-bill-details')`, label + ' 消耗统计');
  await click('.usage-bill-details > summary');
  await waitFor(`document.querySelector('.usage-bill-details')?.open === true`, label + ' 模型账单展开');
  const bill = await evaluate(`(() => {
    const details = document.querySelector('.usage-bill-details');
    const row = [...details.querySelectorAll('tbody tr')].find(node => node.innerText.includes('tailai_gateway/step-5'));
    return {text: details.innerText, row: row?.innerText || '', open: details.open,
      scroll: document.querySelector('#sheetBody').scrollWidth,
      client: document.querySelector('#sheetBody').clientWidth};
  })()`);
  assert.equal(bill.open, true, label + ' 模型账单未展开');
  assert.match(bill.row, /step-5/, label + ' 模型账单缺少 step-5');
  assert.match(bill.row, /1 \/ 0\.1 \/ 2\.7/, label + ' 模型账单单价不正确');
  assert.match(bill.row, /\$0\.55/, label + ' 模型账单费用不是 $0.55');
  assert.doesNotMatch(bill.text, /费用未知|未定价/, label + ' 模型账单仍显示未定价');
  assert.ok(bill.scroll <= bill.client + 1, label + ` 用量弹窗横向溢出 ${bill.scroll}>${bill.client}`);
  assert.deepEqual(await evaluate(`(${layoutAudit})()`), [], label + ' 模型账单布局异常');
  assert.deepEqual(await evaluate(`(${fontAudit})()`), [], label + ' 可见输入控件字号不足 16px');
  assert.deepEqual(await evaluate('window.__billingErrors.slice()'), [], label + ' 页面 console/pageerror');
  assert.deepEqual(cdpErrors, [], label + ' CDP console/pageerror');
  await click('#sheetCloseBtn');
  await waitFor(`document.querySelector('#sheetOverlay')?.hidden === true`, label + ' 关闭用量弹窗');
  console.log(`${label} 用量模型账单通过（step-5 / $0.55 / 无溢出）`);
}

(async () => {
  assertUpstreamTruth();
  const fixtureServer = createServer();
  let browser;
  let socket;
  try {
    fixtureServer.server.listen(0, '127.0.0.1');
    await once(fixtureServer.server, 'listening');
    const origin = 'http://127.0.0.1:' + fixtureServer.server.address().port;
    browser = await launchChromium();
    const cdp = await connectCdp(await browser.endpoint);
    socket = cdp.socket;
    const {targetId} = await cdp.send('Target.createTarget', {url: 'about:blank'});
    const {sessionId} = await cdp.send('Target.attachToTarget', {targetId, flatten: true});
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    const cdpErrors = [];
    cdp.listeners.push(data => {
      if (data.sessionId !== sessionId) return;
      if (data.method === 'Runtime.exceptionThrown')
        cdpErrors.push(data.params.exceptionDetails.exception?.description || data.params.exceptionDetails.text);
      if (data.method === 'Runtime.consoleAPICalled' && data.params.type === 'error')
        cdpErrors.push(data.params.args.map(arg => arg.value ?? arg.description ?? arg.type).join(' '));
    });
    async function evaluate(expression, awaitPromise = false) {
      const result = await cdp.send('Runtime.evaluate', {expression, returnByValue: true,
        awaitPromise, userGesture: true}, sessionId);
      if (result.exceptionDetails)
        throw new Error('页面执行失败：' + (result.exceptionDetails.exception?.description || result.exceptionDetails.text));
      return result.result?.value;
    }
    async function waitFor(expression, label, timeout = 8000) {
      for (const end = Date.now() + timeout; Date.now() < end;) {
        if (await evaluate(`Boolean(${expression})`)) return;
        await sleep(50);
      }
      throw new Error('等待超时：' + label);
    }
    async function click(selector) {
      await evaluate(`(() => {
        const node = document.querySelector(${JSON.stringify(selector)});
        if (!node) throw new Error('控件不存在：' + ${JSON.stringify(selector)});
        node.scrollIntoView({block: 'nearest', inline: 'nearest', behavior: 'instant'});
        node.click();
        return true;
      })()`);
    }
    for (const [width, height, theme] of viewports) {
      try {
        await runViewport(cdp.send, sessionId, evaluate, waitFor, click, origin, width, height, theme, cdpErrors);
      } catch (error) {
        throw new Error(`${width}×${height} ${theme} 验收失败：${error.message}`, {cause: error});
      }
    }
    console.log('StepFun 三端验收通过：6 视口 × 主题 × 主消息 / 子代理 / 用量账单');
  } finally {
    try { socket?.close(); } catch (_) {}
    if (browser && browser.child.pid && browser.child.exitCode === null && !browser.child.signalCode) {
      const closed = once(browser.child, 'close');
      browser.child.kill('SIGKILL');
      await closed;
    }
    if (browser) fs.rmSync(browser.profile, {recursive: true, force: true, maxRetries: 3});
    fixtureServer.close();
    await Promise.race([once(fixtureServer.server, 'close'), sleep(2000)]);
  }
})().catch(error => { console.error(error); process.exit(1); });
