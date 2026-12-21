'use strict';
// 消耗统计 7天/30天切换五视口真机验收：本地托管真实静态产物，并用纯 CDP 驱动 Chromium。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');

const staticRoot = path.resolve(__dirname, '../static');
const chromiumBin = process.env.CHROMIUM_BIN || '/tmp/chromium';
const shotDir = path.resolve(process.env.SHOT_DIR || path.join(__dirname, '../backups/usage-days-perf-20261209/shots'));
const mime = { '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const viewports = [
  [1440, 900, false, 'light', '桌面浅色', '01-desktop-light-30d.png'],
  [1440, 900, false, 'dark', '桌面深色', '02-desktop-dark-7d.png'],
  [1024, 768, false, 'light', 'iPad 横屏', '03-ipad-landscape-30d-bill.png'],
  [768, 1024, false, 'light', 'iPad 竖屏', '04-ipad-portrait-30d-daylock.png'],
  [390, 844, true, 'light', '手机窄屏', '05-mobile-390x844-30d.png'],
];

async function until(probe, label, timeout = 6000) {
  for (const end = performance.now() + timeout; performance.now() < end;) {
    const value = await probe();
    if (value) return value;
    await wait(30);
  }
  throw new Error('等待超时：' + label);
}

// 浏览器帧协议只用于维持事件连接，不参与业务断言。
const frame = (opcode, payload) => Buffer.concat([
  Buffer.from(payload.length < 126 ? [128 | opcode, payload.length] : [128 | opcode, 126, payload.length >> 8, payload.length & 255]),
  payload,
]);
const sendWs = (socket, message) => socket.write(frame(1, Buffer.from(JSON.stringify(message))));

const quotaWindow = label => ({ window: label.includes('周') ? 'weekly' : '5h', label, used_pct: 18 });
const quotas = () => [{
  engine: 'agy', name: 'AGY', installed: true, logged_in: true, plan: 'Ultra', account_count: 1,
  account: 'perf@example.com', windows: [quotaWindow('Gemini · 5h'), quotaWindow('Gemini · 周')],
}];
const customProviders = () => [{
  id: 'step', name: 'STEP', has_key: true, base_url: 'https://step.example.com/v1', protocol: 'openai',
  masked_key: 'sk-***', default_model: 'step-1', budget: { daily_limit_usd: 0, total_limit_usd: 0 },
}];

// 以东八区今日为基准生成连续日期桶，避免旧日期触发跨天淘汰影响双档缓存验收。
function cnTodayKey() {
  return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
}
// 每日数据与聚合数据使用同一组模型，保证真实页面可以渲染排行、费率与趋势。
function summary(days) {
  const [year, month, day] = cnTodayKey().split('-').map(Number);
  const end = Date.UTC(year, month - 1, day);
  const daily = Array.from({ length: days }, (_, index) => {
    const date = new Date(end - (days - 1 - index) * 86400000).toISOString().slice(0, 10);
    // 同一「今日」桶在 7/30 天窗口保持同值，保证同日双档归档可命中秒切。
    const slot = 30 - (days - 1 - index);
    const tokens = 1000 + slot * 37;
    const inputTokens = Math.round(tokens * 0.82);
    const cachedTokens = Math.round(inputTokens * 0.63);
    const outputTokens = tokens - inputTokens;
    const costUsd = Number((tokens / 100000).toFixed(6));
    const byModel = Array.from({ length: 10 }, (_, modelIndex) => {
      const modelTokens = Math.floor(tokens / 10) + (modelIndex < tokens % 10 ? 1 : 0);
      return {
        engine: modelIndex < 5 ? 'agy' : 'workbuddy', model: `验收模型-${modelIndex + 1}`,
        turns: modelIndex === 0 ? 2 : 1, tokens: modelTokens,
        input_tokens: Math.round(modelTokens * 0.82), cached_tokens: Math.round(modelTokens * 0.5),
        output_tokens: modelTokens - Math.round(modelTokens * 0.82), cost_usd: Number((modelTokens / 100000).toFixed(6)),
        cost_known: true, cache_hit_pct: 61,
        pricing: { pricing_known: true, in_per_1m: 2.5, cache_per_1m: 0.25, out_per_1m: 15 },
      };
    });
    return {
      date, tokens, input_tokens: inputTokens, cached_tokens: cachedTokens, output_tokens: outputTokens,
      cost_usd: costUsd, turns: 11,
      by_engine: [
        { engine: 'agy', turns: 6, avg_ms: 820, tokens: Math.round(tokens * 0.55), share_pct: 55, cost_usd: Number((costUsd * 0.55).toFixed(6)) },
        { engine: 'workbuddy', turns: 5, avg_ms: 910, tokens: tokens - Math.round(tokens * 0.55), share_pct: 45, cost_usd: Number((costUsd * 0.45).toFixed(6)) },
      ],
      by_model: byModel,
    };
  });
  const totals = daily.reduce((sum, day) => ({
    total_tokens: sum.total_tokens + day.tokens,
    today_tokens: day.tokens,
    input_tokens: sum.input_tokens + day.input_tokens,
    cached_tokens: sum.cached_tokens + day.cached_tokens,
    output_tokens: sum.output_tokens + day.output_tokens,
    cost_usd: Number((sum.cost_usd + day.cost_usd).toFixed(6)),
    turns: sum.turns + day.turns,
  }), { total_tokens: 0, today_tokens: 0, input_tokens: 0, cached_tokens: 0, output_tokens: 0, cost_usd: 0, turns: 0 });
  totals.cache_hit_pct = totals.input_tokens ? Number((totals.cached_tokens * 100 / totals.input_tokens).toFixed(1)) : 0;
  const byEngine = [
    { engine: 'agy', turns: days * 6, avg_ms: 820, tokens: daily.reduce((n, day) => n + Math.round(day.tokens * 0.55), 0), share_pct: 55, cost_usd: Number((totals.cost_usd * 0.55).toFixed(6)) },
    { engine: 'workbuddy', turns: days * 5, avg_ms: 910, tokens: daily.reduce((n, day) => n + day.tokens - Math.round(day.tokens * 0.55), 0), share_pct: 45, cost_usd: Number((totals.cost_usd * 0.45).toFixed(6)) },
  ];
  const byModel = Array.from({ length: 10 }, (_, index) => {
    const rows = daily.map(day => day.by_model[index]);
    const tokens = rows.reduce((n, row) => n + row.tokens, 0);
    return {
      engine: index < 5 ? 'agy' : 'workbuddy', model: `验收模型-${index + 1}`,
      turns: rows.reduce((n, row) => n + row.turns, 0), tokens,
      input_tokens: rows.reduce((n, row) => n + row.input_tokens, 0),
      cached_tokens: rows.reduce((n, row) => n + row.cached_tokens, 0),
      output_tokens: rows.reduce((n, row) => n + row.output_tokens, 0),
      cost_usd: Number(rows.reduce((n, row) => n + row.cost_usd, 0).toFixed(6)),
      cost_known: true, cache_hit_pct: 61,
      pricing: { pricing_known: true, in_per_1m: 2.5, cache_per_1m: 0.25, out_per_1m: 15 },
    };
  });
  return {
    analytics: { days, daily, totals, by_engine: byEngine, by_model: byModel, all_time_by_engine: { agy: { turns: days * 6 }, workbuddy: { turns: days * 5 } } },
    by_model: byModel, quotas: quotas(), custom_providers: customProviders(), gateways: [],
    exit_traffic: [{ id: 'home_att', name: '美国 AT&T 家宽', ip: '127.0.0.1', tx_bytes: 2048, rx_bytes: 4096, total_conns: 2, ok: true }],
  };
}

function assertUsageLabels(labels, days, label, phase) {
  assert.ok(labels.ov.includes(`近 ${days} 天`), `${label} ${phase}左栏焦点总览副标题未显示近 ${days} 天：${labels.ov}`);
  assert.ok(labels.detail.includes(`近 ${days} 天`), `${label} ${phase}右标题副标题未显示近 ${days} 天：${labels.detail}`);
  assert.ok(labels.hero.includes(`近 ${days} 天累计`), `${label} ${phase}今日总消耗卡累计行未显示近 ${days} 天累计：${labels.hero}`);
  assert.equal(labels.trend, `${days}天汇总`, `${label} ${phase}趋势汇总徽章口径错误`);
  assert.equal(labels.rank, `${days}天汇总`, `${label} ${phase}排行汇总徽章口径错误`);
}

async function main() {
  if (!(await fs.access(chromiumBin).then(() => true, () => false))) throw new Error('未找到 Chromium：' + chromiumBin);
  await fs.mkdir(shotDir, { recursive: true });
  const summaryHits = [];
  const summaryDone = [];
  const engines = () => [
    { id: 'agy', name: 'AGY', installed: true, logged_in: true, default_model: 'gemini-pro', preset_models: [{ id: 'gemini-pro', label: 'Gemini Pro' }], efforts: [''] },
    { id: 'workbuddy', name: 'WorkBuddy', installed: true, logged_in: true, default_model: 'wb-model', preset_models: [{ id: 'wb-model', label: 'WorkBuddy 模型' }], efforts: [''] },
  ];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    if (url.pathname === '/api/auth/status') return json({ok: true, enabled: false, unlocked: true, has_password: false});
    if (url.pathname === '/api/bootstrap') return json({
      threads: [], thread_history_enabled: true,
      workspaces: [{ path: '/data/apps/tail-ai-hub/workspaces/default', name: '默认工作区' }],
      engines: engines(), engine_accounts: { agy: { active: 'agy-main', items: [{ id: 'agy-main', name: 'AGY 主号' }] }, workbuddy: { active: 'wb-main', items: [{ id: 'wb-main', name: 'WorkBuddy 主号' }] } },
      default_account_meta: {}, custom_providers: customProviders(),
      exits: [{ id: 'home_att', name: '美国 AT&T 家宽', short_name: 'AT&T 家宽', active: true, ok: true }], context_windows: {}, ui_prefs: {},
    });
    if (url.pathname === '/api/usage/summary') {
      const days = Number(url.searchParams.get('days') || 7);
      const hit = { days, at: performance.now() };
      summaryHits.push(hit);
      // 首次 7天请求立即返回；30天及后续切换请求统一延迟，验证冷切不白等与热切不等待。
      if (days === 30 || summaryHits.length > 1) await wait(3000);
      summaryDone.push(hit);
      return json(summary(days));
    }
    if (url.pathname === '/sw.js') return res.writeHead(200, { 'Content-Type': mime['.js'] }).end('// 真机验收不启用服务工作线程缓存');
    if (url.pathname.startsWith('/api/')) return json({ ok: true });
    const asset = url.pathname === '/' ? '/index.html' : url.pathname.startsWith('/static/') ? url.pathname.slice(7) : '';
    if (asset) {
      try {
        const file = path.join(staticRoot, asset);
        return res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' }).end(await fs.readFile(file));
      } catch { /* 缺失资源交给下方统一返回 404 */ }
    }
    res.writeHead(404).end();
  });

  const sockets = new Set();
  server.on('upgrade', (req, socket) => {
    if (new URL(req.url, 'http://127.0.0.1').pathname !== '/ws/events') return socket.destroy();
    const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    socket.on('data', data => { if ((data[0] & 15) === 8 && !socket.writableEnded) socket.end(frame(8, Buffer.from([1000 >> 8, 1000 & 255]))); });
    sendWs(socket, { type: 'events_snapshot', threads: [], context_windows: {} });
  });

  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-usage-days-'));
  let browser, cdp, browserError;
  const startedAt = performance.now();
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;

    // 首页必须引用带非空版本号的真实构建资源，并且两份资源均实际返回 200。
    const homepage = await (await fetch(origin + '/')).text();
    const jsVersion = homepage.match(/\/static\/app\.js\?v=([^"\s>]+)/)?.[1] || '';
    const cssVersion = homepage.match(/\/static\/app\.css\?v=([^"\s>]+)/)?.[1] || '';
    assert.ok(jsVersion, '首页 app.js 版本参数为空');
    assert.ok(cssVersion, '首页 app.css 版本参数为空');
    assert.equal((await fetch(`${origin}/static/app.js?v=${jsVersion}`)).status, 200, 'app.js 未返回 200');
    assert.equal((await fetch(`${origin}/static/app.css?v=${cssVersion}`)).status, 200, 'app.css 未返回 200');

    browser = spawn(chromiumBin, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
    browser.on('error', error => { browserError = error; });
    const exited = new Promise(resolve => browser.once('close', resolve));
    const [port, wsPath] = await until(async () => {
      if (browserError) throw browserError;
      if (browser.exitCode !== null) throw new Error('Chromium 提前退出：' + browser.exitCode);
      const value = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
      return value.trim() ? value.trim().split('\n') : null;
    }, 'Chromium 调试端口', 10000);
    cdp = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
    await once(cdp, 'open');

    let seq = 0;
    const pending = new Map();
    const listeners = new Map();
    const consoleErrors = [];
    const pageErrors = [];
    cdp.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) pending.get(message.id)?.(message);
      else if (message.sessionId && listeners.has(message.sessionId)) listeners.get(message.sessionId)(message);
    });
    const dev = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('调试命令超时：' + method)); }, 10000);
      pending.set(id, response => {
        clearTimeout(timer);
        pending.delete(id);
        if (response.error) reject(new Error(method + ': ' + response.error.message));
        else resolve(response.result);
      });
      cdp.send(JSON.stringify({ id, method, params, sessionId }));
    });
    const timings = [];
    for (const [index, [width, height, mobile, theme, label, filename]] of viewports.entries()) {
      // 每个视口使用独立存储上下文，并清空请求记录，避免在途响应串扰下一视口。
      summaryHits.length = 0;
      summaryDone.length = 0;
      consoleErrors.length = 0;
      pageErrors.length = 0;
      const { browserContextId } = await dev('Target.createBrowserContext');
      const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true });
      const session = (method, params) => dev(method, params, sessionId);
      listeners.set(sessionId, event => {
        if (event.method === 'Runtime.exceptionThrown') pageErrors.push(event.params?.exceptionDetails?.exception?.description || event.params?.exceptionDetails?.text || '未知运行时异常');
        if (event.method === 'Runtime.consoleAPICalled' && event.params?.type === 'error') consoleErrors.push((event.params.args || []).map(arg => arg.value ?? arg.description ?? '').join(' '));
      });
      const evaluate = async expression => {
        const result = await session('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        return result.result.value;
      };
      await session('Runtime.enable');
      await session('Page.enable');
      await session('Page.addScriptToEvaluateOnNewDocument', { source: "try{localStorage.setItem('tailai:onboarding:v1',JSON.stringify({status:'skipped',at:1}))}catch(e){}" });
      const viewportStart = performance.now();
      try {
        await session('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
        await session('Emulation.setTouchEmulationEnabled', { enabled: width <= 1024, maxTouchPoints: 5 });
        await session('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
        await session('Page.navigate', { url: `${origin}/?vp=${index}` });
        await until(() => evaluate("document.querySelector('#workspaceName')?.textContent === '默认工作区'"), label + ' 工作台初始化');
        if (theme === 'dark') await evaluate("localStorage.setItem('tailai_theme', 'dark'); document.documentElement.dataset.theme = 'dark'");
        else await evaluate("localStorage.setItem('tailai_theme', 'light'); document.documentElement.dataset.theme = 'light'");

        const inputFontSize = await evaluate("parseFloat(getComputedStyle(document.querySelector('#promptInput')).fontSize)");
        // 触屏视口输入字号须不小于 16px 防缩放，桌面端按设计允许 15px。
        const minInputFontSize = width <= 1024 ? 16 : 15;
        assert.ok(inputFontSize >= minInputFontSize, `${label} 首页输入字号 ${inputFontSize}px 小于 ${minInputFontSize}px`);
        await evaluate("document.querySelector('#topUsageBtn').click()");
        await evaluate(`window.__readUsageLabels = () => {
          const root = document.querySelector('[data-usage-workbench]');
          return {
            ov: root?.querySelector('[data-usage-select="overview"] .usage-ov-sub')?.textContent || '',
            detail: root?.querySelector('.usage-detail-sub')?.textContent || '',
            hero: Array.from(root?.querySelectorAll('.usage-hc-foot-line') || []).map(el => el.textContent).join(' | '),
            trend: root?.querySelector('.trend-selected')?.textContent || '',
            rank: root?.querySelector('.usage-scope-badge')?.textContent || '',
          };
        }; true`);
        const readUsageLabels = () => evaluate('window.__readUsageLabels()');
        await until(async () => {
          const labels = await readUsageLabels();
          return (await evaluate("Boolean(document.querySelector('[data-usage-workbench]'))")) && labels.ov.includes('近 7 天') && labels.trend === '7天汇总';
        }, label + ' 用量工作台');
        assert.equal(await evaluate("document.querySelector('[data-usage-days=\"7\"]').classList.contains('is-active')"), true, label + ' 默认未选中近 7 天');
        assertUsageLabels(await readUsageLabels(), 7, label, '初始');
        // 窄屏（≤860px）采用目录 + 详情抽屉布局，先点开焦点总览打开详情抽屉再做后续交互与截图。
        if (width <= 860) {
          await evaluate("document.querySelector('[data-usage-select=\"overview\"]').click()");
          await until(() => evaluate("document.querySelector('[data-usage-mobile-drawer]')?.classList.contains('is-open')"), label + ' 打开详情抽屉');
        }
        await evaluate("document.querySelector('[data-usage-rank-tab=\"model\"]').click()");
        await until(() => evaluate("document.querySelector('[data-usage-rank-tab=\"model\"]').classList.contains('is-active')"), label + ' 模型排行');

        await evaluate("document.querySelector('details.usage-bill-details > summary').click()");
        assert.equal(await evaluate("document.querySelector('details.usage-bill-details').open"), true, label + ' 计费折叠区未展开');
        assert.ok(await evaluate("document.querySelector('details.usage-bill-details').getBoundingClientRect().height > 0"), label + ' 计费表不可见');

        // 冷切：点击与 DOM 读取放在同一次同步执行中，确保 160ms 响应尚未返回。
        const cold = await evaluate(`(() => {
          const before = performance.now();
          document.querySelector('[data-usage-days="30"]').click();
          const elapsed = performance.now() - before;
          const thirty = document.querySelector('[data-usage-days="30"]');
          const seven = document.querySelector('[data-usage-days="7"]');
          return { elapsed, active: thirty.classList.contains('is-active'), pressed: thirty.getAttribute('aria-pressed'), sevenActive: seven.classList.contains('is-active') };
        })()`);
        assert.ok(cold.elapsed <= 1500, `${label} 冷切按钮反馈耗时 ${cold.elapsed.toFixed(2)}ms 超过 1500ms`);
        assert.equal(cold.active, true, label + ' 冷切 30天按钮未立即激活');
        assert.equal(cold.pressed, 'true', label + ' 冷切 30天 aria-pressed 未立即更新');
        assert.equal(cold.sevenActive, false, label + ' 冷切后 7天按钮仍为激活态');
        await until(async () => {
          const labels = await readUsageLabels();
          return (await evaluate("document.querySelectorAll('.trend-bar').length")) === 30
            && labels.ov.includes('近 30 天') && labels.detail.includes('近 30 天')
            && labels.hero.includes('近 30 天累计') && labels.trend === '30天汇总';
        }, label + ' 30天响应渲染');
        assertUsageLabels(await readUsageLabels(), 30, label, '冷切30天');
        assert.equal(await evaluate("document.querySelector('details.usage-bill-details').open"), true, label + ' 30天返回后计费折叠区闪合');

        // 热切：记录工作台根节点引用，验证热切只更新内部区域而不重建主从根节点。
        await evaluate("window.__workbenchRef = document.querySelector('[data-usage-workbench]')");
        // 同一次 evaluate 内完成点击、计时和结果读取，不允许等待网络。
        const hotSeven = await evaluate(`(() => {
          const before = performance.now();
          document.querySelector('[data-usage-days="7"]').click();
          const elapsed = performance.now() - before;
          return { elapsed, bars: document.querySelectorAll('.trend-bar').length, labels: window.__readUsageLabels() };
        })()`);
        assert.ok(hotSeven.elapsed < 2000, `${label} 热切 7天同步耗时 ${hotSeven.elapsed.toFixed(2)}ms 不少于 2000ms`);
        assert.equal(hotSeven.bars, 7, label + ' 热切 7天未同帧渲染');
        assertUsageLabels(hotSeven.labels, 7, label, '热切7天');
        assert.equal(await evaluate("document.querySelector('[data-usage-workbench]') === window.__workbenchRef"), true, label + ' 热切 7天销毁重建了工作台根节点');
        const hotThirty = await evaluate(`(() => {
          const before = performance.now();
          document.querySelector('[data-usage-days="30"]').click();
          const elapsed = performance.now() - before;
          return { elapsed, bars: document.querySelectorAll('.trend-bar').length, labels: window.__readUsageLabels() };
        })()`);
        assert.ok(hotThirty.elapsed < 2000, `${label} 热切 30天同步耗时 ${hotThirty.elapsed.toFixed(2)}ms 不少于 2000ms`);
        assert.equal(hotThirty.bars, 30, label + ' 热切 30天未同帧渲染');
        assertUsageLabels(hotThirty.labels, 30, label, '热切30天');
        assert.equal(await evaluate("document.querySelector('[data-usage-workbench]') === window.__workbenchRef"), true, label + ' 热切 30天销毁重建了工作台根节点');
        timings.push({ label, cold: cold.elapsed, seven: hotSeven.elapsed, thirty: hotThirty.elapsed });

        await evaluate("document.querySelector('.chart-pt:last-child').dispatchEvent(new MouseEvent('click', {bubbles:true}))");
        await until(() => evaluate("document.querySelector('#sheetBody').innerText.includes('已选') && document.querySelector('[data-usage-clear-day]') && !document.querySelector('[data-usage-clear-day]').hidden"), label + ' 单日锁定');
        assert.equal(await evaluate("document.querySelector('.chart-pt.is-locked') !== null"), true, label + ' 单日柱未锁定');

        if (label === 'iPad 竖屏') {
          await evaluate("document.querySelector('.usage-trend-card').scrollIntoView({block:'center'})");
        } else if (label === '桌面深色') {
          await evaluate("document.querySelector('[data-usage-clear-day]').click()");
          assert.equal(await evaluate("document.querySelector('[data-usage-clear-day]').hidden"), true, label + ' 返回汇总后按钮仍显示');
          await evaluate("document.querySelector('[data-usage-days=\"7\"]').click()");
          assert.equal(await evaluate("document.querySelectorAll('.trend-bar').length"), 7, label + ' 截图前未切回 7天');
          await evaluate("document.querySelector('.usage-trend-card').scrollIntoView({block:'start'})");
        } else {
          await evaluate("document.querySelector('[data-usage-clear-day]').click()");
          assert.equal(await evaluate("document.querySelector('[data-usage-clear-day]').hidden"), true, label + ' 返回汇总后按钮仍显示');
          if (label === 'iPad 横屏') await evaluate("document.querySelector('details.usage-bill-details').scrollIntoView({block:'center'})");
          else await evaluate("document.querySelector('.usage-trend-card').scrollIntoView({block:'start'})");
        }

        const screenshot = await session('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        await fs.writeFile(path.join(shotDir, filename), Buffer.from(screenshot.data, 'base64'));

        // 若当前仍锁定单日，截图后执行返回汇总并核验状态复原。
        if (await evaluate("!document.querySelector('[data-usage-clear-day]').hidden")) {
          await evaluate("document.querySelector('[data-usage-clear-day]').click()");
          assert.equal(await evaluate("document.querySelector('[data-usage-clear-day]').hidden"), true, label + ' 返回汇总后按钮仍显示');
        }

        // 几何检查前把切换按钮滚回可视区，保证 elementFromPoint 命中断言有效。
        await evaluate("document.querySelector('[data-usage-days=\"7\"]').scrollIntoView({block:'center', inline:'center'})");
        const geometry = await evaluate(`(() => {
          const seven = document.querySelector('[data-usage-days="7"]');
          const thirty = document.querySelector('[data-usage-days="30"]');
          const a = seven.getBoundingClientRect(), b = thirty.getBoundingClientRect();
          const centerHit = element => {
            const rect = element.getBoundingClientRect();
            const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            return Boolean(hit && (hit === element || element.contains(hit)));
          };
          const hitInfo = element => {
            const rect = element.getBoundingClientRect();
            const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            return hit ? (hit.tagName + '#' + hit.id + '.' + String(hit.className || '').slice(0,60)) : 'null';
          };
          const body = document.querySelector('#sheetBody');
          return {
            pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
            bodyOverflow: body.scrollWidth - body.clientWidth,
            seven: { width: a.width, height: a.height, hit: centerHit(seven), hitInfo: hitInfo(seven), top: a.top, left: a.left },
            thirty: { width: b.width, height: b.height, hit: centerHit(thirty), hitInfo: hitInfo(thirty), top: b.top, left: b.left },
            overlap: a.right > b.left + 1 && b.right > a.left + 1 && a.bottom > b.top + 1 && b.bottom > a.top + 1,
          };
        })()`);
        assert.ok(geometry.pageOverflow <= 1, `${label} 页面横向溢出 ${geometry.pageOverflow}px`);
        assert.ok(geometry.bodyOverflow <= 1, `${label} 弹窗横向溢出 ${geometry.bodyOverflow}px`);
        assert.ok(geometry.seven.width > 0 && geometry.seven.height > 0 && geometry.thirty.width > 0 && geometry.thirty.height > 0, label + ' 日期按钮尺寸为零');
        assert.equal(geometry.overlap, false, label + ' 日期按钮重叠');
        assert.equal(geometry.seven.hit, true, label + ' 7天按钮中心点被遮挡：' + JSON.stringify(geometry.seven));
        assert.equal(geometry.thirty.hit, true, label + ' 30天按钮中心点被遮挡：' + JSON.stringify(geometry.thirty));
        assert.deepEqual(consoleErrors, [], `${label} 控制台错误：${consoleErrors.join('; ')}`);
        assert.deepEqual(pageErrors, [], `${label} 页面异常：${pageErrors.join('; ')}`);
        console.log(`${label} ${width}×${height}：冷切 ${cold.elapsed.toFixed(2)}ms，热切 7天 ${hotSeven.elapsed.toFixed(2)}ms / 30天 ${hotThirty.elapsed.toFixed(2)}ms，截图 ${filename}，零溢出零报错（${((performance.now() - viewportStart) / 1000).toFixed(2)}s）`);
      } catch (error) {
        throw new Error(`${label} ${width}×${height}：${error.message}`, { cause: error });
      } finally {
        listeners.delete(sessionId);
        await dev('Target.disposeBrowserContext', { browserContextId });
      }
    }

    cdp.close();
    browser.kill();
    await exited;
    console.log(`消耗统计双档切换 ${viewports.length}/${viewports.length} 视口真机验收通过（总耗时 ${((performance.now() - startedAt) / 1000).toFixed(1)}s）`);
    console.log('同步切换耗时：' + timings.map(item => `${item.label} ${item.cold.toFixed(2)}/${item.seven.toFixed(2)}/${item.thirty.toFixed(2)}ms`).join('；'));
  } finally {
    if (cdp?.readyState === WebSocket.OPEN) cdp.close();
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
      const stopped = once(browser, 'close');
      browser.kill();
      await stopped;
    }
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(error => {
      if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
    });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
