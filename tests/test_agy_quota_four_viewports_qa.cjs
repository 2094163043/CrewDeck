'use strict';
// Antigravity 双账号渐进刷新：四端真实无头 Chromium 目视实拍验收。
// 只访问随机端口本地 mock；不连接线上服务，也不读取真实账号数据库。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');

const ROOT = path.resolve(__dirname, '..');
const STATIC_ROOT = path.join(ROOT, 'static');
const CHROMIUM_BIN = process.env.CHROMIUM_BIN || '/tmp/chromium';
const OUTPUT_DIR = '/data/apps/tail-ai-hub/home/.engine-accounts/agy/c2696b3085554f1db894e08956e654fc/.gemini/antigravity-cli/brain/5a46bf1b-cf35-4c29-9029-fe9362a0f99b/scratch/agy-quota-qa';  // privacy-audit: ignore
const TIMEOUT_ERROR = 'Antigravity 配额查询超时，请稍后重试';
const VIEWPORTS = [
  { name: 'desktop', label: '桌面', width: 1440, height: 900, mobile: false },
  { name: 'ipad-landscape', label: 'iPad 横屏', width: 1024, height: 768, mobile: true },
  { name: 'ipad-portrait', label: 'iPad 竖屏', width: 768, height: 1024, mobile: true },
  { name: 'mobile', label: '手机', width: 390, height: 844, mobile: true },
];
const MIME = {
  '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.png': 'image/png', '.ico': 'image/x-icon',
};

const quotaWindow = (kind, used) => ({
  window: kind, label: kind === 'weekly' ? 'Gemini · weekly' : 'Gemini · 5h', used_pct: used,
});
// 每个响应都深拷贝，避免浏览器端状态意外污染 mock 的“旧快照”。
const initialAccounts = () => [
  {
    account_id: 'agy-20x', account_label: '20x 慢号', is_active: true, logged_in: true,
    plan: 'Ultra', account: '20x@example.com',
    windows: [quotaWindow('5h', 20), quotaWindow('weekly', 24)], updated_at: 1796793000,
  },
  {
    account_id: 'agy-5x', account_label: '5x 快号', is_active: false, logged_in: true,
    plan: 'Pro', account: '5x@example.com',
    windows: [quotaWindow('5h', 12), quotaWindow('weekly', 15)], updated_at: 1796793000,
  },
];
const freshAccounts = () => initialAccounts().map(account => ({
  ...account, windows: account.windows.map(item => ({ ...item })),
}));
const liveFastAccount = () => ({
  account_id: 'agy-5x', account_label: '5x 快号', is_active: false, logged_in: true,
  plan: 'Pro', account: '5x@example.com', updated_at: 1796793900,
  windows: [quotaWindow('5h', 33), quotaWindow('weekly', 27)],
});
const agyQuotaCard = () => ({
  engine: 'agy', name: 'Antigravity', installed: true, logged_in: true, live_query_supported: true,
  active_account_id: 'agy-20x', plan: 'Ultra', account_count: 2, windows: [],
  accounts_quotas: freshAccounts(),
});
const engines = () => [{
  id: 'agy', name: 'Antigravity', logged_in: true, installed: true, default_model: 'gemini-pro',
  preset_models: [{ id: 'gemini-pro', label: 'Gemini Pro' }], efforts: [''],
}];
const accountGroups = () => ({
  agy: {
    active: 'agy-20x',
    items: [
      { id: 'agy-20x', name: '20x 慢号', logged_in: true },
      { id: 'agy-5x', name: '5x 快号', logged_in: true },
    ],
  },
});
const usageSummary = () => ({
  cache_schema_version: 2,
  analytics: {
    days: 7,
    totals: { total_tokens: 12345, today_tokens: 345, cache_hit_pct: 62, cached_tokens: 7654, cost_usd: 1.23, turns: 7 },
    daily: [], by_engine: [], by_model: [],
  },
  // 强刷汇总故意仍返回旧值，用于验证实时快号结果不会被慢汇总覆盖。
  quotas: [agyQuotaCard()], custom_providers: [], gateways: [], exit_traffic: [],
});

async function until(probe, label, timeout = 8000) {
  for (const deadline = performance.now() + timeout; performance.now() < deadline;) {
    const value = await probe();
    if (value) return value;
    await wait(25);
  }
  throw new Error('等待超时：' + label);
}
const readJson = req => new Promise(resolve => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
    catch { resolve({}); }
  });
});
const wsFrame = (opcode, payload) => Buffer.concat([
  Buffer.from(payload.length < 126 ? [128 | opcode, payload.length] : [128 | opcode, 126, payload.length >> 8, payload.length & 255]),
  payload,
]);

async function main() {
  await fs.access(CHROMIUM_BIN);
  await fs.mkdir(OUTPUT_DIR, { recursive: true });

  // 句柄在 try 头部预声明；任何失败路径都由 finally 统一关闭。
  let server;
  let browser;
  let cdp;
  let profile;
  let browserContextId;
  let browserExitPromise;
  let browserError;
  const sockets = new Set();
  const mockTimers = new Set();
  const queryRequests = [];
  const summaryRequests = [];
  const results = [];
  const delay = ms => new Promise(resolve => {
    const timer = setTimeout(() => { mockTimers.delete(timer); resolve(); }, ms);
    mockTimers.add(timer);
  });
  const json = (res, data, status = 200) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };

  try {
    server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url, 'http://127.0.0.1');
        const pathname = url.pathname;
        if (pathname === '/api/auth/status') return json(res, { unlocked: true, has_password: false });
        if (pathname === '/api/bootstrap') return json(res, {
          threads: [], thread_history_enabled: true,
          workspaces: [{ path: path.join(ROOT, 'workspaces/default'), name: '默认工作区' }],
          engines: engines(), engine_accounts: accountGroups(), default_account_meta: {},
          custom_providers: [], exits: [], context_windows: {}, ui_prefs: {},
        });
        if (pathname === '/api/threads') return json(res, { threads: [], thread_history_enabled: true });
        if (pathname === '/api/engines') return json(res, { engines: engines() });
        if (pathname === '/api/engine-accounts') return json(res, accountGroups());
        if (pathname === '/api/engine-accounts/agy') return json(res, accountGroups().agy);
        if (pathname === '/api/usage/summary') {
          summaryRequests.push({ force: url.searchParams.get('force_quota') === 'true', at: performance.now() });
          await delay(20);
          return json(res, usageSummary());
        }
        if (pathname === '/api/usage/agy/quota-query' && req.method === 'POST') {
          const body = await readJson(req);
          const record = {
            body, at: performance.now(), completedAt: null, account: String(body.account || ''),
            method: req.method, path: pathname,
          };
          queryRequests.push(record);
          if (record.account === 'agy-5x') {
            await delay(100); // 快号约 100ms 返回。
            record.completedAt = performance.now();
            return json(res, {
              ok: true, engine: 'agy', account: 'agy-5x', queried_model: 'gemini-pro', quota: liveFastAccount(),
            });
          }
          if (record.account === 'agy-20x') {
            await delay(550); // 慢号约 550ms 才返回，模拟查询超时。
            record.completedAt = performance.now();
            return json(res, { ok: false, engine: 'agy', account: 'agy-20x', error: TIMEOUT_ERROR });
          }
          record.completedAt = performance.now();
          return json(res, { ok: false, error: '未知 Antigravity 测试账号' }, 400);
        }
        if (pathname === '/api/ui-prefs') return json(res, { ui_prefs: {} });
        if (pathname === '/api/inbox') return json(res, { items: [] });
        if (pathname === '/sw.js') return res.writeHead(200, { 'Content-Type': MIME['.js'] }).end('// 本地测试占位');
        if (pathname.startsWith('/api/')) return json(res, { ok: true });

        const asset = pathname === '/' ? '/index.html' : pathname.startsWith('/static/') ? pathname.slice(7) : '';
        if (!asset) return res.writeHead(404).end('not found');
        const file = path.join(STATIC_ROOT, asset);
        if (!file.startsWith(STATIC_ROOT + path.sep)) return res.writeHead(403).end('forbidden');
        try {
          const content = await fs.readFile(file);
          return res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }).end(content);
        } catch {
          return res.writeHead(404).end('not found');
        }
      } catch (error) {
        return json(res, { ok: false, error: '本地 mock 异常：' + error.message }, 500);
      }
    });
    server.on('upgrade', (req, socket) => {
      if (new URL(req.url, 'http://127.0.0.1').pathname !== '/ws/events') return socket.destroy();
      const accept = createHash('sha1')
        .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      sockets.add(socket);
      socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
      socket.on('data', data => {
        if ((data[0] & 15) === 8 && !socket.writableEnded) socket.end(wsFrame(8, Buffer.from([3, 232])));
      });
      socket.write(wsFrame(1, Buffer.from(JSON.stringify({ type: 'events_snapshot', threads: [], context_windows: {} }))));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;

    profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-agy-quota-qa-'));
    browser = spawn(CHROMIUM_BIN, [
      '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: 'ignore', detached: true });
    browser.on('error', error => { browserError = error; });
    browserExitPromise = once(browser, 'close');
    const [debugPort, wsPath] = await until(async () => {
      if (browserError) throw browserError;
      if (browser.exitCode !== null) throw new Error('Chromium 提前退出：' + browser.exitCode);
      const text = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
      return text.trim() ? text.trim().split('\n') : null;
    }, 'Chromium 调试端口', 10000);

    cdp = new WebSocket(`ws://127.0.0.1:${debugPort}${wsPath}`);
    await once(cdp, 'open');
    let sequence = 0;
    const pending = new Map();
    const listeners = new Map();
    const consoleErrors = [];
    const pageErrors = [];
    cdp.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) {
        const handler = pending.get(message.id);
        if (handler) handler(message);
      } else if (message.sessionId && listeners.has(message.sessionId)) {
        listeners.get(message.sessionId)(message);
      }
    });
    const dev = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP 命令超时：' + method)); }, 10000);
      pending.set(id, response => {
        clearTimeout(timer);
        pending.delete(id);
        if (response.error) reject(new Error(method + '：' + response.error.message));
        else resolve(response.result);
      });
      cdp.send(JSON.stringify({ id, method, params, sessionId }));
    });
    ({ browserContextId } = await dev('Target.createBrowserContext'));
    const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true });
    const session = (method, params = {}) => dev(method, params, sessionId);
    listeners.set(sessionId, event => {
      if (event.method === 'Runtime.exceptionThrown') {
        const detail = event.params?.exceptionDetails;
        pageErrors.push(detail?.exception?.description || detail?.text || '未知运行时异常');
      }
      if (event.method === 'Runtime.consoleAPICalled' && event.params?.type === 'error') {
        consoleErrors.push((event.params.args || []).map(arg => arg.value ?? arg.description ?? '').join(' '));
      }
    });
    const evaluate = async expression => {
      const response = await session('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (response.exceptionDetails) {
        throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
      }
      return response.result.value;
    };
    await session('Runtime.enable');
    await session('Page.enable');
    await session('Page.addScriptToEvaluateOnNewDocument', {
      source: "localStorage.setItem('tailai:onboarding:v1',JSON.stringify({status:'skipped'}));window.__agyQaUncaught=[];window.addEventListener('error',e=>window.__agyQaUncaught.push(e.message||String(e)));window.addEventListener('unhandledrejection',e=>window.__agyQaUncaught.push(String(e.reason||e)));",
    });

    const rowState = accountId => evaluate(`(() => {
      const row = document.querySelector('[data-acct-card="agy:${accountId}"]');
      const detail = document.querySelector('[data-acct-detail-key="agy:${accountId}"]');
      return {
        text: row?.textContent || '',
        detailText: detail?.textContent || '',
        detailHidden: detail ? detail.hidden : null,
        issue: row?.querySelector('.multi-acct-issue-dot')?.getAttribute('title') || '',
        titles: [...(row?.querySelectorAll('.multi-acct-win-pill') || [])].map(p => p.title),
        queryDisabled: Boolean(detail?.querySelector('[data-quota-account="${accountId}"]')?.disabled),
      };
    })()`);
    const hitTest = async selector => {
      const result = await evaluate(`(async () => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { found: false, reason: '元素不存在' };
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        await new Promise(resolve => setTimeout(resolve, 80));
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        const hitRect = hit?.getBoundingClientRect();
        return {
          found: true, x, y, width: r.width, height: r.height,
          elRect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
          hitRect: hitRect ? { left: hitRect.left, top: hitRect.top, right: hitRect.right, bottom: hitRect.bottom, width: hitRect.width, height: hitRect.height } : null,
          inViewport: x >= 0 && y >= 0 && x < innerWidth && y < innerHeight,
          pass: Boolean(hit && (hit === el || el.contains(hit))),
          target: (el.textContent || '').trim().slice(0, 40), hit: hit?.tagName || null,
          hitId: hit?.id || null, hitClass: typeof hit?.className === 'string' ? hit.className : null,
        };
      })()`);
      assert.ok(result.found, `${selector} 不存在：${result.reason || ''}`);
      assert.ok(result.inViewport && result.width > 0 && result.height > 0, `${selector} 中心点不在视口内`);
      assert.ok(result.pass, `${selector} 中心点被 ${result.hit} 遮挡（目标：${result.target}）；命中诊断=${JSON.stringify(result)}`);
      return result;
    };
    const clickAtCenter = async selector => {
      const point = await hitTest(selector);
      await session('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
      await session('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    };

    for (const [index, viewport] of VIEWPORTS.entries()) {
      const startedAt = performance.now();
      consoleErrors.length = 0;
      pageErrors.length = 0;
      queryRequests.length = 0;
      summaryRequests.length = 0;
      try {
        if (index > 0) await evaluate("localStorage.removeItem('tailai:usage:v1'); localStorage.removeItem('tailai_theme');");
        await session('Emulation.setDeviceMetricsOverride', {
          width: viewport.width, height: viewport.height,
          deviceScaleFactor: viewport.mobile ? 2 : 1, mobile: viewport.mobile,
        });
        await session('Emulation.setTouchEmulationEnabled', { enabled: viewport.mobile, maxTouchPoints: 5 });
        await session('Emulation.setEmulatedMedia', { features: [
          { name: 'prefers-color-scheme', value: 'light' },
          { name: 'prefers-reduced-motion', value: 'reduce' },
        ] });
        await session('Page.navigate', { url: `${origin}/?agy-quota-qa=${index}` });
        await until(() => evaluate("document.querySelector('#workspaceName')?.textContent === '默认工作区' && document.querySelector('#topUsageBtn')"), '工作台初始化');
        await evaluate("window.__agyQaUncaught=[]; document.querySelector('#topUsageBtn').click()");
        await until(() => evaluate("document.querySelector('#sheetTitle')?.textContent === '用量与配额' && document.querySelectorAll('.multi-acct-quotas[data-multi-acct-engine=\"agy\"] .multi-acct-item').length === 2"), '用量弹窗与 Antigravity 双账号渲染');
        await until(async () => {
          const fast = await rowState('agy-5x'), slow = await rowState('agy-20x');
          return fast.titles.some(title => title.includes('已用 12%')) && slow.titles.some(title => title.includes('已用 20%'));
        }, 'Antigravity 双账号旧快照');

        await until(() => evaluate("document.querySelector('#onboardingOverlay')?.hidden === true"), '推荐设置引导浮层已关闭');
        await wait(150); // 等待弹窗进入过渡完成，再进行真实坐标命中与点击。
        // 顶部“↻ 刷新”触发逐账号并发 POST，而不是串行等待或整组覆盖。
        await clickAtCenter('#refreshUsageBtn');
        await until(() => queryRequests.length === 2, '两个 Antigravity 账号独立并发 POST');
        assert.deepEqual(queryRequests.map(item => item.path), ['/api/usage/agy/quota-query', '/api/usage/agy/quota-query'], '请求路径必须两次命中新版逐账号接口');
        assert.deepEqual(queryRequests.map(item => item.method), ['POST', 'POST'], '逐账号查询必须使用 POST');
        assert.deepEqual(queryRequests.map(item => item.body.account).sort(), ['agy-20x', 'agy-5x'], '两个请求必须各带一个不同账号');
        assert.equal(new Set(queryRequests.map(item => item.body.account)).size, 2, '不得重复查询同一账号');
        assert.ok(queryRequests[1].at - queryRequests[0].at < 250, '逐账号请求未并发发出');

        // 快号先回先显：观察时刻必须早于慢号 mock 响应完成时刻。
        await until(async () => (await rowState('agy-5x')).titles.some(title => title.includes('已用 33%')), '5x 快号新额度先显示');
        const fastObservedAt = performance.now();
        const slowRecord = queryRequests.find(item => item.account === 'agy-20x');
        const fastRecord = queryRequests.find(item => item.account === 'agy-5x');
        assert.equal(slowRecord.completedAt, null, '5x 显示新额度时 20x 竟已返回，未证明快号先显');
        // 先保存快号观察时刻；待慢号真正返回后再比较绝对时间，避免把 null 当作 0。
        await until(() => slowRecord.completedAt !== null, '20x 慢号返回');
        assert.ok(fastObservedAt < slowRecord.completedAt, '5x 先显时间必须早于 20x 返回');
        assert.ok(slowRecord.completedAt - fastRecord.completedAt >= 300, '快慢账号返回时序差不足');

        // 慢号失败只污染自己的账号行；其错误在展开详情中独立呈现。
        await until(async () => (await rowState('agy-20x')).issue.includes(TIMEOUT_ERROR), '20x 独立超时提示');
        await clickAtCenter('[data-acct-card="agy:agy-5x"] [data-acct-toggle]');
        await until(async () => (await rowState('agy-5x')).detailHidden === false, '展开 5x 账号详情');
        await clickAtCenter('[data-acct-card="agy:agy-20x"] [data-acct-toggle]');
        await until(async () => (await rowState('agy-20x')).detailHidden === false, '展开 20x 账号详情');
        const fastAfterFailure = await rowState('agy-5x');
        const slowAfterFailure = await rowState('agy-20x');
        assert.equal(fastAfterFailure.detailHidden, false, '展开 20x 后 5x 详情应保持展开，两个账号不能互斥隐藏');
        assert.ok(fastAfterFailure.titles.some(title => title.includes('已用 33%')), '20x 失败覆盖了 5x 新额度');
        assert.ok(fastAfterFailure.detailText.includes('Pro'), '5x 实时账号详情未保留');
        assert.ok(!fastAfterFailure.detailText.includes(TIMEOUT_ERROR), '5x 错误地显示了 20x 的失败提示');
        assert.ok(slowAfterFailure.detailText.includes(TIMEOUT_ERROR), '20x 展开详情未独立显示超时原因');
        assert.ok(slowAfterFailure.titles.some(title => title.includes('已用 20%')), '20x 失败后应保留自己的旧快照');

        // 展开态逐一验证关键交互按钮中心点命中，排除遮罩、伪元素和粘性顶栏遮挡。
        const hitSelectors = [
          '#refreshUsageBtn',
          '[data-acct-card="agy:agy-5x"] [data-acct-toggle]',
          '[data-acct-card="agy:agy-20x"] [data-acct-toggle]',
          '[data-acct-detail-key="agy:agy-5x"] [data-quota-account="agy-5x"]',
          '[data-acct-detail-key="agy:agy-20x"] [data-quota-account="agy-20x"]',
          '[data-acct-card="agy:agy-5x"] [data-usage-switch-acct="agy-5x"]',
        ];
        for (const selector of hitSelectors) await hitTest(selector);

        const layout = await evaluate(`(() => {
          const body = document.querySelector('#sheetBody');
          const panel = document.querySelector('#sheetPanel');
          const agy = document.querySelector('.multi-acct-quotas[data-multi-acct-engine="agy"]');
          const visibleInputs = [...document.querySelectorAll('input, textarea')].filter(el => {
            const s = getComputedStyle(el), r = el.getBoundingClientRect();
            return el.type !== 'hidden' && s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
          }).map(el => ({ id: el.id || el.name || el.tagName, fontSize: parseFloat(getComputedStyle(el).fontSize) || 0 }));
          return {
            viewport: [innerWidth, innerHeight],
            documentOverflow: document.documentElement.scrollWidth - innerWidth,
            panelOverflow: panel.scrollWidth - panel.clientWidth,
            bodyOverflow: body.scrollWidth - body.clientWidth,
            agyOverflow: agy.scrollWidth - agy.clientWidth,
            visibleInputs,
          };
        })()`);
        assert.ok(layout.documentOverflow <= 1, `页面横向溢出 ${layout.documentOverflow}px`);
        assert.ok(layout.panelOverflow <= 1, `弹窗容器横向溢出 ${layout.panelOverflow}px`);
        assert.ok(layout.bodyOverflow <= 1, `弹窗内容横向溢出 ${layout.bodyOverflow}px`);
        assert.ok(layout.agyOverflow <= 1, `Antigravity 卡片横向溢出 ${layout.agyOverflow}px`);
        assert.ok(layout.visibleInputs.length > 0, '未找到可见输入框，字号检查形同虚设');
        const smallInputs = layout.visibleInputs.filter(input => input.fontSize < 16);
        if (viewport.name === 'mobile') assert.deepEqual(smallInputs, [], `手机输入框字号小于 16px：${JSON.stringify(smallInputs)}`);

        await wait(150); // 等待最后的局部重绘与动效稳定后再实拍。
        const screenshotPath = path.join(OUTPUT_DIR, `${viewport.name}.png`);
        const screenshot = await session('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
        const png = Buffer.from(screenshot.data, 'base64');
        assert.equal(png.subarray(1, 4).toString(), 'PNG', '截图不是有效 PNG');
        await fs.writeFile(screenshotPath, png);
        const stat = await fs.stat(screenshotPath);
        assert.ok(stat.size > 1000, '截图为空或过小');

        const uncaught = await evaluate('window.__agyQaUncaught || []');
        assert.deepEqual(consoleErrors, [], `console.error：${consoleErrors.join('; ')}`);
        assert.deepEqual(pageErrors, [], `pageerror：${pageErrors.join('; ')}`);
        assert.deepEqual(uncaught, [], `未捕获异常：${uncaught.join('; ')}`);
        assert.equal(queryRequests.length, 2, '验收期间发生额外逐账号查询');
        assert.ok(summaryRequests.some(item => item.force), '顶部刷新未请求强刷汇总');

        const result = {
          viewport: viewport.name, size: `${viewport.width}x${viewport.height}`, screenshotPath, bytes: stat.size,
          accounts: queryRequests.map(item => item.body.account), concurrentGapMs: Math.round(queryRequests[1].at - queryRequests[0].at),
          fastBeforeSlow: true, consoleErrors: consoleErrors.length, pageErrors: pageErrors.length,
          documentOverflow: layout.documentOverflow, panelOverflow: layout.panelOverflow,
          centerHits: `${hitSelectors.length}/${hitSelectors.length}`,
          mobileInputFonts: viewport.name === 'mobile' ? layout.visibleInputs.map(input => input.fontSize) : null,
          elapsedMs: Math.round(performance.now() - startedAt),
        };
        results.push(result);
        console.log(`[通过] ${viewport.label} ${result.size}：逐号并发=${result.accounts.join(',')}（间隔 ${result.concurrentGapMs}ms），快号先显，慢号错误隔离，console/pageerror=0/0，横溢=${result.documentOverflow}/${result.panelOverflow}px，中心命中=${result.centerHits}${viewport.name === 'mobile' ? `，输入字号=${result.mobileInputFonts.join('/')}px` : ''}，截图=${result.bytes}B`);
      } catch (error) {
        throw new Error(`${viewport.label} ${viewport.width}x${viewport.height}：${error.message}`, { cause: error });
      }
    }

    assert.equal(results.length, 4, '四端验收结果不完整');
    for (const viewport of VIEWPORTS) {
      const file = path.join(OUTPUT_DIR, `${viewport.name}.png`);
      const stat = await fs.stat(file);
      assert.ok(stat.size > 1000, `截图不存在或为空：${file}`);
    }
    console.log('\n四端目视实拍截图（请主审官逐张审图）：');
    for (const result of results) console.log(`${result.viewport} ${result.size} -> ${result.screenshotPath} (${result.bytes} bytes)`);
    console.log('Antigravity 双账号渐进刷新四端真机验收全部通过。');
  } finally {
    // 先停页面连接，再关 CDP、浏览器进程组与 mock 服务，避免遗留孤儿进程。
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    if (cdp?.readyState === WebSocket.OPEN) cdp.close();
    for (const timer of mockTimers) clearTimeout(timer);
    mockTimers.clear();
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
      try { process.kill(-browser.pid, 'SIGTERM'); } catch { browser.kill('SIGTERM'); }
      const closed = await Promise.race([browserExitPromise, wait(3000).then(() => null)]);
      if (!closed) {
        try { process.kill(-browser.pid, 'SIGKILL'); } catch { /* 进程组已退出 */ }
        await Promise.race([browserExitPromise, wait(2000)]);
      }
    }
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    if (profile) await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(error => {
      if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
    });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
