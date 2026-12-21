'use strict';
// 消耗统计排行分段控件专项真机验收：真实 static/ + 本地 mock + Chromium CDP。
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
const shotDir = path.resolve(__dirname, '../backups/usage-rank-seg-fix-20261217/qa-shots');
const mime = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};
const viewports = [
  [1440, 900, false, 'light', '桌面浅色', '01-desktop-1440x900-light.png'],
  [1440, 900, false, 'dark', '桌面深色', '02-desktop-1440x900-dark.png'],
  [1024, 768, false, 'light', 'iPad 横屏', '03-ipad-1024x768-landscape.png'],
  [768, 1024, false, 'light', 'iPad 竖屏', '04-ipad-768x1024-portrait.png'],
  [390, 844, true, 'light', '手机窄屏', '05-mobile-390x844.png'],
];

async function until(probe, label, timeout = 7000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    const value = await probe();
    if (value) return value;
    await wait(30);
  }
  throw new Error('等待超时：' + label);
}

const frame = (opcode, payload) => Buffer.concat([
  Buffer.from(payload.length < 126 ? [128 | opcode, payload.length] : [128 | opcode, 126, payload.length >> 8, payload.length & 255]),
  payload,
]);
const sendWs = (socket, message) => socket.write(frame(1, Buffer.from(JSON.stringify(message))));

const quotaWindow = label => ({ window: label.includes('周') ? 'weekly' : '5h', label, used_pct: 18 });
const quotas = () => [{
  engine: 'agy', name: 'AGY', installed: true, logged_in: true, plan: 'Ultra', account_count: 1,
  account: 'qa@example.com', windows: [quotaWindow('Gemini · 5h'), quotaWindow('Gemini · 周')],
}];
const customProviders = () => [{
  id: 'step', name: 'STEP', has_key: true, base_url: 'https://step.example.com/v1', protocol: 'openai',
  masked_key: 'sk-***', default_model: 'step-1', budget: { daily_limit_usd: 0, total_limit_usd: 0 },
}];

function summary(days, analyticsOnly = false) {
  const end = Date.UTC(2026, 11, 9);
  const daily = Array.from({ length: days }, (_, index) => {
    const date = new Date(end - (days - 1 - index) * 86400000).toISOString().slice(0, 10);
    const tokens = 120000 + index * 3700;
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
    const byAccount = [
      {
        engine: 'agy', account_id: 'agy-main', account_name: 'AGY 验收主号',
        total_tokens: Math.round(tokens * 0.55), input_tokens: Math.round(inputTokens * 0.55),
        cached_tokens: Math.round(cachedTokens * 0.55), output_tokens: Math.round(outputTokens * 0.55),
        cost_usd: Number((costUsd * 0.55).toFixed(6)), turns: 6, calls: 6,
        models: byModel.slice(0, 5).map(model => ({
          model: model.model, input_tokens: model.input_tokens, cached_tokens: model.cached_tokens,
          output_tokens: model.output_tokens, total_tokens: model.tokens,
        })),
      },
      {
        engine: 'workbuddy', account_id: 'wb-main', account_name: 'WorkBuddy 验收号',
        total_tokens: tokens - Math.round(tokens * 0.55), input_tokens: inputTokens - Math.round(inputTokens * 0.55),
        cached_tokens: cachedTokens - Math.round(cachedTokens * 0.55), output_tokens: outputTokens - Math.round(outputTokens * 0.55),
        cost_usd: Number((costUsd * 0.45).toFixed(6)), turns: 5, calls: 5,
        models: byModel.slice(5).map(model => ({
          model: model.model, input_tokens: model.input_tokens, cached_tokens: model.cached_tokens,
          output_tokens: model.output_tokens, total_tokens: model.tokens,
        })),
      },
    ];
    return {
      date, tokens, input_tokens: inputTokens, cached_tokens: cachedTokens, output_tokens: outputTokens,
      cost_usd: costUsd, turns: 11, by_account: byAccount,
      by_engine: [
        { engine: 'agy', turns: 6, avg_ms: 820, tokens: byAccount[0].total_tokens, share_pct: 55, cost_usd: byAccount[0].cost_usd },
        { engine: 'workbuddy', turns: 5, avg_ms: 910, tokens: byAccount[1].total_tokens, share_pct: 45, cost_usd: byAccount[1].cost_usd },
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
    { engine: 'agy', turns: days * 6, avg_ms: 820, tokens: daily.reduce((n, day) => n + day.by_account[0].total_tokens, 0), share_pct: 55, cost_usd: Number((totals.cost_usd * 0.55).toFixed(6)) },
    { engine: 'workbuddy', turns: days * 5, avg_ms: 910, tokens: daily.reduce((n, day) => n + day.by_account[1].total_tokens, 0), share_pct: 45, cost_usd: Number((totals.cost_usd * 0.45).toFixed(6)) },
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
  const byAccount = daily.flatMap(day => day.by_account);
  const analytics = {
    days, daily, totals, by_engine: byEngine, by_model: byModel, by_account: byAccount, all_time_by_engine: { agy: { turns: days * 6 }, workbuddy: { turns: days * 5 } },
  };
  if (analyticsOnly) return {ok: true, days, analytics, usage: analytics, analytics_only: true};
  return {
    analytics, usage: analytics, by_model: byModel, quotas: quotas(), custom_providers: customProviders(), gateways: [],
    exit_traffic: [{ id: 'home_att', name: '美国 AT&T 家宽', ip: '127.0.0.1', tx_bytes: 2048, rx_bytes: 4096, total_conns: 2, ok: true }],
  };
}

function isDeepDark(rgba) {
  if (!rgba || rgba[3] < 24) return false;
  const [r, g, b] = rgba;
  return r <= 24 && g <= 24 && b <= 32;
}

function sameColor(a, b, tolerance = 1) {
  return Boolean(a && b && a.length === b.length && a.every((value, index) => Math.abs(value - b[index]) <= tolerance));
}

function formatTokens(n) {
  const value = Number(n || 0);
  if (value >= 1_000_000_000_000) return (value / 1_000_000_000_000).toFixed(2) + 'T';
  if (value >= 1_000_000_000) return (value / 1_000_000_000).toFixed(2) + 'B';
  if (value >= 1_000_000) return (value / 1_000_000).toFixed(2) + 'M';
  if (value >= 1_000) return (value / 1_000).toFixed(1) + 'k';
  return String(value);
}

function assertSliderSamples(samples, theme, days, label) {
  assert.ok(samples.length >= 4, `${label} 采样帧不足`);
  const isSoftDarkPill = rgba => rgba && rgba[0] >= 24 && rgba[0] <= 60 && rgba[0] === rgba[1] && rgba[1] === rgba[2];
  const pillColors = new Set();
  for (const [index, sample] of samples.entries()) {
    assert.equal(sample.rank.sliderActive, '1', `${label} 第 ${index} 帧排行滑块接管标记丢失`);
    assert.equal(sample.trend.sliderActive, '1', `${label} 第 ${index} 帧日期滑块接管标记丢失`);
    assert.equal(sample.rank.activeId, 'model', `${label} 第 ${index} 帧排行激活项异常`);
    assert.equal(String(sample.trend.activeId), String(days), `${label} 第 ${index} 帧日期激活项异常`);
    assert.equal(isDeepDark(sample.rank.activeBg), false, `${label} 第 ${index} 帧排行激活项回退深黑`);
    assert.equal(isDeepDark(sample.rank.pillBg), false, `${label} 第 ${index} 帧排行滑块回退深黑`);
    assert.equal(isDeepDark(sample.trend.activeBg), false, `${label} 第 ${index} 帧日期激活项回退深黑`);
    assert.equal(isDeepDark(sample.trend.pillBg), false, `${label} 第 ${index} 帧日期滑块回退深黑`);
    assert.equal(sameColor(sample.rank.activeBg, sample.orbBg), false, `${label} 第 ${index} 帧排行激活项命中 --orb-bg`);
    assert.equal(sameColor(sample.trend.activeBg, sample.orbBg), false, `${label} 第 ${index} 帧日期激活项命中 --orb-bg`);
    if (theme === 'dark') {
      assert.ok(sameColor(sample.rank.pillBg, sample.trend.pillBg), `${label} 第 ${index} 帧排行滑块与日期滑块背景不一致：${sample.rank.pillBg}`);
      assert.ok(isSoftDarkPill(sample.rank.pillBg), `${label} 第 ${index} 帧排行滑块背景异常：${sample.rank.pillBg}`);
      assert.equal(sameColor(sample.rank.pillBg, sample.orbBg), false, `${label} 第 ${index} 帧排行滑块命中 --orb-bg`);
    } else {
      assert.ok(sameColor(sample.rank.pillBg, [255, 255, 255, 255]), `${label} 第 ${index} 帧排行滑块背景异常：${sample.rank.pillBg}`);
    }
    assert.ok(sample.rank.pillOpacity > 0.95, `${label} 第 ${index} 帧排行滑块透明度异常：${sample.rank.pillOpacity}`);
    assert.equal(sample.rank.pillAnimated, false, `${label} 第 ${index} 帧排行滑块触发 mc-sl-animate 动画`);
    pillColors.add(JSON.stringify(sample.rank.pillBg));
  }
  assert.equal(pillColors.size, 1, `${label} 排行滑块采样期间出现灰蓝/深浅闪烁：${[...pillColors].join(' -> ')}`);
  for (const key of ['x', 'y', 'width', 'height']) {
    const values = samples.map(sample => sample.rank.pillRect[key]);
    assert.ok(Math.max(...values) - Math.min(...values) <= 1.5, `${label} 排行滑块 ${key} 采样期间跳变：${Math.min(...values)} -> ${Math.max(...values)}`);
  }
}

async function main() {
  if (!(await fs.access(chromiumBin).then(() => true, () => false))) throw new Error('未找到 Chromium：' + chromiumBin);
  await fs.mkdir(shotDir, { recursive: true });
  const summaryHits = [];
  const engines = () => [
    { id: 'agy', name: 'AGY', installed: true, logged_in: true, default_model: 'gemini-pro', preset_models: [{ id: 'gemini-pro', label: 'Gemini Pro' }], efforts: [''] },
    { id: 'workbuddy', name: 'WorkBuddy', installed: true, logged_in: true, default_model: 'wb-model', preset_models: [{ id: 'wb-model', label: 'WorkBuddy 模型' }], efforts: [''] },
  ];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    if (url.pathname === '/api/auth/status') return json({ unlocked: true, has_password: false });
    if (url.pathname === '/api/bootstrap') return json({
      threads: [], thread_history_enabled: true,
      workspaces: [{ path: '/data/apps/tail-ai-hub/workspaces/default', name: '默认工作区' }],
      engines: engines(), engine_accounts: { agy: { active: 'agy-main', items: [{ id: 'agy-main', name: 'AGY 主号' }] }, workbuddy: { active: 'wb-main', items: [{ id: 'wb-main', name: 'WorkBuddy 主号' }] } },
      default_account_meta: {}, custom_providers: customProviders(),
      exits: [{ id: 'home_att', name: '美国 AT&T 家宽', short_name: 'AT&T 家宽', active: true, ok: true }], context_windows: {}, ui_prefs: {},
    });
    if (url.pathname === '/api/usage/summary') {
      const days = Number(url.searchParams.get('days')) === 30 ? 30 : 7;
      const analyticsOnly = url.searchParams.get('analytics_only') === '1';
      summaryHits.push({ days, analyticsOnly, at: performance.now() });
      // 30天冷切故意延迟，确保“同步瞬间/下一帧/稳定后”覆盖在途响应。
      if (days === 30) await wait(140);
      return json(summary(days, analyticsOnly));
    }
    if (url.pathname === '/sw.js') return res.writeHead(200, { 'Content-Type': mime['.js'] }).end('// 真机验收不启用服务工作线程缓存');
    if (url.pathname.startsWith('/api/')) return json({ ok: true });
    const asset = url.pathname === '/' ? '/index.html' : url.pathname.startsWith('/static/') ? url.pathname.slice(7) : '';
    if (asset) {
      try {
        const file = path.join(staticRoot, asset);
        return res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' }).end(await fs.readFile(file));
      } catch { /* 缺失资源统一返回 404 */ }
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

  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-usage-rank-seg-'));
  let browser, cdp, browserError;
  const startedAt = performance.now();
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;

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
    cdp.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) pending.get(message.id)?.(message);
      else if (message.sessionId && listeners.has(message.sessionId)) listeners.get(message.sessionId)(message);
    });

    for (const [index, [width, height, mobile, theme, label, filename]] of viewports.entries()) {
      summaryHits.length = 0;
      const consoleErrors = [];
      const pageErrors = [];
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
      const viewportStart = performance.now();
      try {
        await session('Runtime.enable');
        await session('Page.enable');
        await session('Page.addScriptToEvaluateOnNewDocument', { source: "try{localStorage.setItem('tailai:onboarding:v1',JSON.stringify({status:'skipped',at:1}))}catch(e){}" });
        await session('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
        await session('Emulation.setTouchEmulationEnabled', { enabled: width <= 1024, maxTouchPoints: 5 });
        await session('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
        await session('Page.navigate', { url: `${origin}/?vp=${index}` });
        await until(() => evaluate("document.querySelector('#workspaceName')?.textContent === '默认工作区'"), label + ' 工作台初始化');
        await evaluate(`localStorage.setItem('tailai_theme', ${JSON.stringify(theme)}); document.documentElement.dataset.theme = ${JSON.stringify(theme)};`);
        await evaluate("document.querySelector('#topUsageBtn').click()");
        await until(() => evaluate("Boolean(document.querySelector('[data-usage-tab=\"analytics\"]')) && document.body.innerText.includes('额度与余额')"), label + ' 用量弹窗');
        await evaluate("document.querySelector('[data-usage-tab=\"analytics\"]').click()");
        await until(() => evaluate("Boolean(document.querySelector('.usage-ranking-card')) && Boolean(document.querySelector('.usage-rank-tabs[data-mc-slider-active=\"1\"]')) && document.querySelectorAll('.trend-bar').length === 7"), label + ' 消耗统计与滑块接管');
        await wait(220);
        if (!(await evaluate("document.querySelector('[data-usage-rank-tab=\"model\"]').classList.contains('is-active')"))) {
          await evaluate("document.querySelector('[data-usage-rank-tab=\"model\"]').click()");
        }
        await until(() => evaluate("document.querySelector('[data-usage-rank-tab=\"model\"]').getAttribute('aria-selected') === 'true'"), label + ' 模型排行');

        // 统一颜色归一化与采样工具，避免把 color-mix() 的字符串格式误判为黑色。
        await evaluate(`(() => {
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 1;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          window.__qaRgba = css => {
            ctx.clearRect(0, 0, 1, 1);
            ctx.fillStyle = css;
            ctx.fillRect(0, 0, 1, 1);
            return Array.from(ctx.getImageData(0, 0, 1, 1).data);
          };
          window.__qaReadSegments = () => {
            const read = host => {
              const active = host.querySelector('.mini-seg.is-active');
              const pill = host.querySelector(':scope > .mc-pill-slider');
              const hostRect = host.getBoundingClientRect();
              const pillRect = pill.getBoundingClientRect();
              return {
                sliderActive: host.getAttribute('data-mc-slider-active'),
                activeBg: window.__qaRgba(getComputedStyle(active).backgroundColor),
                pillBg: window.__qaRgba(getComputedStyle(pill).backgroundColor),
                pillOpacity: Number(getComputedStyle(pill).opacity),
                pillAnimated: pill.classList.contains('mc-sl-animate'),
                pillRect: {
                  x: pillRect.left - hostRect.left,
                  y: pillRect.top - hostRect.top,
                  width: pillRect.width,
                  height: pillRect.height,
                },
                activeId: active.dataset.usageRankTab || active.dataset.usageDays || '',
              };
            };
            return {
              rank: read(document.querySelector('.usage-rank-tabs')),
              trend: read(document.querySelector('.usage-trend-card .effort-pills.is-seg-group')),
              orbBg: window.__qaRgba(getComputedStyle(document.documentElement).getPropertyValue('--orb-bg').trim()),
            };
          };
          window.__qaCaptureRefs = () => {
            window.__segRefs = {
              topTabs: document.querySelector('.usage-top-row .seg-tabs'),
              topQuotas: document.querySelector('[data-usage-tab="quotas"]'),
              topAnalytics: document.querySelector('[data-usage-tab="analytics"]'),
              rankHost: document.querySelector('.usage-rank-tabs'),
              rankModel: document.querySelector('[data-usage-rank-tab="model"]'),
              rankAccount: document.querySelector('[data-usage-rank-tab="account"]'),
              trendHost: document.querySelector('.usage-trend-card .effort-pills.is-seg-group'),
              trendSeven: document.querySelector('[data-usage-days="7"]'),
              trendThirty: document.querySelector('[data-usage-days="30"]'),
            };
          };
          window.__qaRefsSame = () => {
            const refs = window.__segRefs;
            return Boolean(refs && refs.topTabs === document.querySelector('.usage-top-row .seg-tabs')
              && refs.topQuotas === document.querySelector('[data-usage-tab="quotas"]')
              && refs.topAnalytics === document.querySelector('[data-usage-tab="analytics"]')
              && refs.rankHost === document.querySelector('.usage-rank-tabs')
              && refs.rankModel === document.querySelector('[data-usage-rank-tab="model"]')
              && refs.rankAccount === document.querySelector('[data-usage-rank-tab="account"]')
              && refs.trendHost === document.querySelector('.usage-trend-card .effort-pills.is-seg-group')
              && refs.trendSeven === document.querySelector('[data-usage-days="7"]')
              && refs.trendThirty === document.querySelector('[data-usage-days="30"]'));
          };
          window.__qaRankMutation = record => {
            const host = document.querySelector('.usage-rank-tabs');
            const target = record.target;
            if (record.type === 'childList') {
              return record.target === host ? {
                type: record.type,
                target: 'usage-rank-tabs',
                added: record.addedNodes.length,
                removed: record.removedNodes.length,
              } : null;
            }
            if (record.type !== 'attributes') return null;
            if (target === host && record.attributeName === 'data-mc-slider-active') {
              return { type: record.type, target: 'usage-rank-tabs', attribute: record.attributeName, oldValue: record.oldValue };
            }
            if (target instanceof Element && target.matches('.mini-seg') && ['class', 'aria-selected', 'aria-pressed'].includes(record.attributeName)) {
              return { type: record.type, target: target.textContent.trim(), attribute: record.attributeName, oldValue: record.oldValue };
            }
            // .mc-pill-slider 的 mc-no-anim/mc-sl-animate 属于内部静默对齐，不参与业务 DOM 判重。
            return null;
          };
          window.__qaObserveRank = () => {
            window.__rankObserver?.disconnect();
            window.__rankMutations = [];
            window.__rankObserver = new MutationObserver(records => window.__rankMutations.push(...records));
            window.__rankObserver.observe(document.querySelector('.usage-rank-tabs'), {
              subtree: true, childList: true, attributes: true, attributeOldValue: true,
              attributeFilter: ['class', 'aria-selected', 'aria-pressed', 'data-mc-slider-active'],
            });
          };
          window.__qaTakeRankMutations = () => {
            const records = window.__rankMutations.concat(window.__rankObserver.takeRecords());
            window.__rankObserver.disconnect();
            return records.map(window.__qaRankMutation).filter(Boolean);
          };
          window.__qaClickDays = async (days, expectedTokensText) => {
            // 先让排行滑块回到静默对齐态，再校验切换期间不会触发滑块动画。
            window.TailMotion.syncSliders(true);
            const quietDeadline = performance.now() + 1500;
            while (document.querySelector('.usage-rank-tabs > .mc-pill-slider').classList.contains('mc-sl-animate')) {
              if (performance.now() > quietDeadline) throw new Error('排行滑块未能进入静默对齐态');
              await new Promise(resolve => setTimeout(resolve, 20));
            }
            const started = performance.now();
            window.__qaObserveRank();
            document.querySelector('[data-usage-days="' + days + '"]').click();
            const samples = [window.__qaReadSegments()];
            await new Promise(resolve => requestAnimationFrame(() => { samples.push(window.__qaReadSegments()); resolve(); }));
            await new Promise(resolve => {
              let count = 0;
              const tick = () => {
                samples.push(window.__qaReadSegments());
                if (++count >= 24) resolve();
                else requestAnimationFrame(tick);
              };
              requestAnimationFrame(tick);
            });
            const deadline = performance.now() + 5000;
            while (performance.now() < deadline) {
              const trendBadge = document.querySelector('.usage-trend-card .trend-selected')?.textContent.trim();
              const rankBadge = document.querySelector('.usage-scope-badge')?.textContent.trim();
              const tokensText = document.querySelector('#chartHoverLabel .trend-stat-tokens strong')?.textContent.trim();
              const active = document.querySelector('[data-usage-days="' + days + '"]');
              if (document.querySelectorAll('.trend-bar').length === days
                && trendBadge === days + '天汇总'
                && rankBadge === days + '天汇总'
                && tokensText === expectedTokensText
                && active?.classList.contains('is-active')
                && active?.getAttribute('aria-pressed') === 'true') break;
              await new Promise(resolve => setTimeout(resolve, 30));
            }
            await new Promise(resolve => setTimeout(resolve, 220));
            samples.push(window.__qaReadSegments());
            const active = document.querySelector('[data-usage-days="' + days + '"]');
            const trendBadge = document.querySelector('.usage-trend-card .trend-selected')?.textContent.trim() || '';
            const rankBadge = document.querySelector('.usage-scope-badge')?.textContent.trim() || '';
            const tokensText = document.querySelector('#chartHoverLabel .trend-stat-tokens strong')?.textContent.trim() || '';
            return {
              elapsed: performance.now() - started,
              samples,
              mutations: window.__qaTakeRankMutations(),
              refsSame: window.__qaRefsSame(),
              bars: document.querySelectorAll('.trend-bar').length,
              trendBadge,
              rankBadge,
              tokensText,
              expectedTokensText,
              activeDays: Boolean(active?.classList.contains('is-active') && active?.getAttribute('aria-pressed') === 'true'),
              usageAliasSynced: (() => {
                const cache = JSON.parse(localStorage.getItem('tailai:usage:v1') || 'null');
                return cache?.usage?.days === days && JSON.stringify(cache?.usage) === JSON.stringify(cache?.analytics);
              })(),
            };
          };
          window.__qaTopTabRoundTrip = async () => {
            document.querySelector('[data-usage-tab="quotas"]').click();
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const quotasActive = document.querySelector('[data-usage-tab="quotas"]').getAttribute('aria-pressed') === 'true';
            document.querySelector('[data-usage-tab="analytics"]').click();
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const analyticsActive = document.querySelector('[data-usage-tab="analytics"]').getAttribute('aria-pressed') === 'true';
            const refs = window.__segRefs;
            const refsSame = Boolean(refs && refs.topTabs === document.querySelector('.usage-top-row .seg-tabs')
              && refs.topQuotas === document.querySelector('[data-usage-tab="quotas"]')
              && refs.topAnalytics === document.querySelector('[data-usage-tab="analytics"]'));
            return {quotasActive, analyticsActive, refsSame};
          };
          window.__qaFallback = () => {
            const rankHost = document.querySelector('.usage-rank-tabs');
            const trendHost = document.querySelector('.usage-trend-card .effort-pills.is-seg-group');
            const rank = rankHost.querySelector('.mini-seg.is-active');
            const trend = trendHost.querySelector('.mini-seg.is-active');
            rank.style.transition = 'none';
            trend.style.transition = 'none';
            try {
              rankHost.removeAttribute('data-mc-slider-active');
              trendHost.removeAttribute('data-mc-slider-active');
              void rank.offsetWidth;
              return {
                rankBg: window.__qaRgba(getComputedStyle(rank).backgroundColor),
                trendBg: window.__qaRgba(getComputedStyle(trend).backgroundColor),
                orbBg: window.__qaRgba(getComputedStyle(document.documentElement).getPropertyValue('--orb-bg').trim()),
              };
            } finally {
              rank.style.transition = '';
              trend.style.transition = '';
            }
          };
          window.__qaGeometry = () => {
            const body = document.querySelector('#sheetBody');
            body.style.scrollBehavior = 'auto';
            const inspect = host => {
              host.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
              const buttons = Array.from(host.querySelectorAll('.mini-seg'));
              const boxes = buttons.map(button => {
                const rect = button.getBoundingClientRect();
                const range = document.createRange();
                range.selectNodeContents(button);
                const text = range.getBoundingClientRect();
                const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
                return {
                  label: button.textContent.trim(), left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
                  width: rect.width, height: rect.height, hit: Boolean(hit && (hit === button || button.contains(hit))),
                  textInside: text.left >= rect.left - 1 && text.right <= rect.right + 1 && text.top >= rect.top - 1 && text.bottom <= rect.bottom + 1,
                  noTextClip: button.scrollWidth <= button.clientWidth + 1 && button.scrollHeight <= button.clientHeight + 1,
                };
              });
              return {
                boxes,
                sameRow: Math.max(...boxes.map(box => box.top)) - Math.min(...boxes.map(box => box.top)) <= 1,
                overlap: boxes.some((a, i) => boxes.some((b, j) => j > i && a.right > b.left + 1 && b.right > a.left + 1 && a.bottom > b.top + 1 && b.bottom > a.top + 1)),
                hostOverflow: host.scrollWidth - host.clientWidth,
              };
            };
            return {
              pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
              bodyOverflow: body.scrollWidth - body.clientWidth,
              trend: inspect(document.querySelector('.usage-trend-card .effort-pills.is-seg-group')),
              rank: inspect(document.querySelector('.usage-rank-tabs')),
            };
          };
          window.__qaCaptureRefs();
        })()`);

        const expected30Tokens = formatTokens(summary(30).analytics.totals.total_tokens);
        const click30 = await evaluate('window.__qaClickDays(30, ' + JSON.stringify(expected30Tokens) + ')');
        assert.equal(click30.refsSame, true, label + ' 点击30天后上下分段控件 DOM 被重建');
        assert.equal(click30.bars, 30, label + ' 点击30天后日期柱数量不是30');
        assert.equal(click30.trendBadge, '30天汇总', label + ' 点击30天后趋势区范围徽章未更新');
        assert.equal(click30.rankBadge, '30天汇总', label + ' 点击30天后排行区范围徽章未更新');
        assert.equal(click30.activeDays, true, label + ' 点击30天后日期按钮未激活');
        assert.equal(click30.usageAliasSynced, true, label + ' 点击30天后 usage/analytics 双字段分叉');
        assert.equal(click30.tokensText, expected30Tokens, label + ' 点击30天后总 Tokens 与窗口汇总不一致');
        assert.deepEqual(click30.mutations, [], label + ' 点击30天触发排行分段控件无谓 DOM mutation');
        assertSliderSamples(click30.samples, theme, 30, label + ' 点击30天');

        const expected7Tokens = formatTokens(summary(7).analytics.totals.total_tokens);
        const click7 = await evaluate('window.__qaClickDays(7, ' + JSON.stringify(expected7Tokens) + ')');
        assert.equal(click7.refsSame, true, label + ' 点击7天后上下分段控件 DOM 被重建');
        assert.equal(click7.bars, 7, label + ' 点击7天后日期柱数量不是7');
        assert.equal(click7.trendBadge, '7天汇总', label + ' 点击7天后趋势区范围徽章未更新');
        assert.equal(click7.rankBadge, '7天汇总', label + ' 点击7天后排行区范围徽章未更新');
        assert.equal(click7.activeDays, true, label + ' 点击7天后日期按钮未激活');
        assert.equal(click7.usageAliasSynced, true, label + ' 点击7天后 usage/analytics 双字段分叉');
        assert.equal(click7.tokensText, expected7Tokens, label + ' 点击7天后总 Tokens 与窗口汇总不一致');
        assert.deepEqual(click7.mutations, [], label + ' 点击7天触发排行分段控件无谓 DOM mutation');
        assertSliderSamples(click7.samples, theme, 7, label + ' 点击7天');

        const topTabs = await evaluate('window.__qaTopTabRoundTrip()');
        assert.equal(topTabs.quotasActive, true, label + ' 切到额度页签后激活态错误');
        assert.equal(topTabs.analyticsActive, true, label + ' 切回统计页签后激活态错误');
        assert.equal(topTabs.refsSame, true, label + ' 顶部额度/统计页签 DOM 节点被重建');
        assert.ok(summaryHits.some(hit => hit.days === 30 && hit.analyticsOnly), label + ' 30天切换未请求 analytics_only=1');
        assert.ok(summaryHits.some(hit => hit.days === 7 && hit.analyticsOnly), label + ' 7天切换未请求 analytics_only=1');

        // 顶栏往返会按预期重建统计内容；随后以新节点为基线验证日期/排行原位更新。
        await evaluate('window.__qaCaptureRefs()');
        await evaluate("document.querySelector('.chart-pt:last-child').dispatchEvent(new MouseEvent('click', { bubbles: true }))");
        await until(() => evaluate("Boolean(document.querySelector('.chart-pt.is-locked')) && !document.querySelector('[data-usage-clear-day]').hidden"), label + ' 日期柱锁定');
        await wait(180);
        const dayState = await evaluate('window.__qaReadSegments()');
        assert.equal(dayState.rank.sliderActive, '1', label + ' 点击日期柱后排行滑块退出接管');
        assert.equal(isDeepDark(dayState.rank.activeBg), false, label + ' 点击日期柱后排行激活项回退深黑');
        assert.equal(isDeepDark(dayState.rank.pillBg), false, label + ' 点击日期柱后排行滑块回退深黑');
        assert.equal(await evaluate('window.__qaRefsSame()'), true, label + ' 点击日期柱后排行分段控件 DOM 被重建');
        await evaluate("document.querySelector('[data-usage-clear-day]').click()");
        await until(() => evaluate("document.querySelector('[data-usage-clear-day]').hidden"), label + ' 日期柱解锁');

        await evaluate("document.querySelector('[data-usage-rank-tab=\"account\"]').click()");
        await until(() => evaluate("document.querySelector('[data-usage-rank-tab=\"account\"]').getAttribute('aria-selected') === 'true' && document.querySelector('.usage-ranking-body').innerText.includes('AGY 验收主号')"), label + ' 按账号排行');
        await wait(180);
        const accountState = await evaluate('window.__qaReadSegments()');
        assert.equal(accountState.rank.sliderActive, '1', label + ' 切到按账号后滑块退出接管');
        assert.equal(accountState.rank.activeId, 'account', label + ' 按账号未激活');
        assert.equal(isDeepDark(accountState.rank.activeBg), false, label + ' 按账号激活项回退深黑');
        assert.equal(isDeepDark(accountState.rank.pillBg), false, label + ' 按账号滑块回退深黑');
        assert.equal(await evaluate('window.__qaRefsSame()'), true, label + ' 切到按账号后排行分段控件 DOM 被重建');

        await evaluate("document.querySelector('[data-usage-rank-tab=\"model\"]').click()");
        await until(() => evaluate("document.querySelector('[data-usage-rank-tab=\"model\"]').getAttribute('aria-selected') === 'true' && document.querySelector('.usage-ranking-body').innerText.includes('验收模型-1')"), label + ' 切回按模型排行');
        await wait(180);
        const modelState = await evaluate('window.__qaReadSegments()');
        assert.equal(modelState.rank.sliderActive, '1', label + ' 切回按模型后滑块退出接管');
        assert.equal(modelState.rank.activeId, 'model', label + ' 按模型未激活');
        assert.equal(isDeepDark(modelState.rank.activeBg), false, label + ' 按模型激活项回退深黑');
        assert.equal(isDeepDark(modelState.rank.pillBg), false, label + ' 按模型滑块回退深黑');
        assert.equal(await evaluate('window.__qaRefsSame()'), true, label + ' 切回按模型后排行分段控件 DOM 被重建');

        const fallback = await evaluate('window.__qaFallback()');
        assert.ok(sameColor(fallback.rankBg, fallback.trendBg), `${label} 排行与日期分段控件回退背景不一致：${fallback.rankBg} / ${fallback.trendBg}`);
        assert.equal(sameColor(fallback.rankBg, fallback.orbBg), false, label + ' CSS 回退态命中 --orb-bg');
        assert.equal(isDeepDark(fallback.rankBg), false, label + ' CSS 回退态为深黑');
        if (theme === 'light') {
          assert.ok(sameColor(fallback.rankBg, [255, 255, 255, 255]), `${label} 浅色回退态不是白底：${fallback.rankBg}`);
        } else {
          const [r, g, b] = fallback.rankBg;
          assert.ok(r >= 24 && r <= 100 && g >= 24 && g <= 100 && b >= 24 && b <= 100 && Math.max(r, g, b) - Math.min(r, g, b) <= 8, `${label} 深色回退态不是柔和暗底：${fallback.rankBg}`);
        }
        await evaluate('window.TailMotion.syncSliders(true)');
        await until(() => evaluate("document.querySelector('.usage-rank-tabs').getAttribute('data-mc-slider-active') === '1'"), label + ' 回退态恢复滑块接管');

        // 截图前固定为 7天/按模型，并让排行控件位于视口中央。
        await evaluate("document.querySelector('.usage-ranking-head').scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })");
        await wait(160);
        const screenshot = await session('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        await fs.writeFile(path.join(shotDir, filename), Buffer.from(screenshot.data, 'base64'));

        const geometry = await evaluate('window.__qaGeometry()');
        assert.ok(geometry.pageOverflow <= 1, `${label} 页面横向溢出 ${geometry.pageOverflow}px`);
        assert.ok(geometry.bodyOverflow <= 1, `${label} 弹层横向溢出 ${geometry.bodyOverflow}px`);
        for (const [groupName, group] of [['日期', geometry.trend], ['排行', geometry.rank]]) {
          assert.equal(group.sameRow, true, `${label} ${groupName}分段控件折行`);
          assert.equal(group.overlap, false, `${label} ${groupName}分段控件按钮重叠`);
          assert.ok(group.hostOverflow <= 1, `${label} ${groupName}分段控件外槽溢出 ${group.hostOverflow}px`);
          for (const box of group.boxes) {
            assert.ok(box.width > 0 && box.height >= 24, `${label} ${groupName}${box.label}按钮尺寸异常`);
            if (mobile) assert.ok(box.height >= 32, `${label} 手机${groupName}${box.label}按钮触控高度不足`);
            assert.equal(box.hit, true, `${label} ${groupName}${box.label}按钮中心点被遮挡`);
            assert.equal(box.textInside, true, `${label} ${groupName}${box.label}按钮文字越界`);
            assert.equal(box.noTextClip, true, `${label} ${groupName}${box.label}按钮文字被裁切`);
            assert.ok(box.left >= -1 && box.right <= width + 1 && box.top >= -1 && box.bottom <= height + 1, `${label} ${groupName}${box.label}按钮不在视口内`);
          }
        }
        assert.deepEqual(consoleErrors, [], `${label} 控制台错误：${consoleErrors.join('; ')}`);
        assert.deepEqual(pageErrors, [], `${label} 页面异常：${pageErrors.join('; ')}`);

        console.log(`${label} ${width}×${height}：DOM 原地保活=是，30天/7天 mutation=0/0，滑块持续接管=是，回退背景=${fallback.rankBg.join(',')}，横向溢出=${geometry.pageOverflow}px，点击命中=4/4，console/pageerror=0/0，截图=${filename}（${((performance.now() - viewportStart) / 1000).toFixed(2)}s）`);
      } catch (error) {
        throw new Error(`${label} ${width}×${height}：${error.message}`, { cause: error });
      } finally {
        listeners.delete(sessionId);
        await dev('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
      }
    }

    cdp.close();
    browser.kill();
    await exited;
    console.log(`消耗统计排行分段控件 ${viewports.length}/${viewports.length} 视口真机验收通过（总耗时 ${((performance.now() - startedAt) / 1000).toFixed(1)}s，summary 请求 ${summaryHits.length} 次）`);
  } finally {
    if (cdp?.readyState === WebSocket.OPEN) cdp.close();
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
      const stopped = once(browser, 'close');
      browser.kill();
      await stopped;
    }
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections?.();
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
