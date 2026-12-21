'use strict';
// 用量刷新全链路四视口真机验收：查余额 → 顶部刷新 → AGY 查询配额 → 消耗统计刷新（全中文输出）
const assert = require('node:assert/strict'); const { spawn } = require('node:child_process'); const { createHash } = require('node:crypto');
const fs = require('node:fs/promises'); const http = require('node:http'); const os = require('node:os'); const path = require('node:path'); const { once } = require('node:events'); const { setTimeout: wait } = require('node:timers/promises');
const staticRoot = path.resolve(__dirname, '../static');
const bin = process.env.CHROMIUM_BIN || '/tmp/chromium';
const MIME = { '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const win = (label, used) => ({ window: (label.includes('周') || /weekly/i.test(label)) ? 'weekly' : '5h', label, used_pct: used });
const AGY = used => [
  { account_id: 'agy-20x', account_label: '20X 活跃号', is_active: true, logged_in: true, plan: 'Ultra', account: '20x@example.com', windows: [win('Gemini · 5h', used), win('Gemini · weekly', used)] },
  { account_id: 'agy-5x', account_label: '5x 备用号', is_active: false, logged_in: true, plan: 'Pro', account: '5x@example.com', windows: [win('Gemini · 5h', used === 25 ? 18 : 5), win('Gemini · weekly', used === 25 ? 18 : 5)] },
];
const WB = refreshed => [
  { account_id: 'wb-sub', account_label: '小号活跃', is_active: true, logged_in: true, display_mode: 'credits', plan: '中国站', account: 'sub@example.com', credits_total: refreshed ? 1150 : 1200, credits_capacity: 5000, windows: [] },
  { account_id: 'wb-backup', account_label: '备用号', is_active: false, logged_in: true, display_mode: 'credits', plan: '中国站', account: 'backup@example.com', credits_total: 800, credits_capacity: 2000, windows: [] },
];
const STEP = refreshed => ({
  id: 'step', name: 'STEP', has_key: true, base_url: 'https://step.example.com/v1', protocol: 'openai', masked_key: 'sk-***', default_model: 'step-1',
  budget: { daily_limit_usd: 0, total_limit_usd: 0 }, remote_quota_effective: { enabled: true, auto: false, preset: 'step', label: 'STEP' },
  remote_quota: { ok: true, balance_only: true, remaining_text: refreshed ? '¥4,737.13' : '¥4,500', updated_at: refreshed ? 1796793800 : 1796793000 },
});

async function until(probe, label, timeout = 6000) {
  for (const end = performance.now() + timeout; performance.now() < end;) {
    const found = await probe();
    if (found) return found;
    await wait(40);
  }
  throw new Error('等待超时：' + label);
}
const frame = (opcode, payload) => Buffer.concat([Buffer.from(payload.length < 126 ? [128 | opcode, payload.length] : [128 | opcode, 126, payload.length >> 8, payload.length & 255]), payload]);
const sendWs = (socket, msg) => socket.write(frame(1, Buffer.from(JSON.stringify(msg))));
const readJson = req => new Promise(resolve => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve({}); } });
});

async function main() {
  if (!(await fs.access(bin).then(() => true, () => false))) throw new Error('未找到 Chromium：' + bin);
  let refreshed = false, hits = null;
  const reset = () => { refreshed = false; hits = { summary: [], agyQuota: 0, agyQuery: 0, check: 0 }; };
  const groups = () => ({ agy: { active: 'agy-20x', items: AGY(10).map(a => ({ id: a.account_id, name: a.account_label })) }, workbuddy: { active: 'wb-sub', items: WB(false).map(a => ({ id: a.account_id, name: a.account_label })) } });
  const engines = () => [
    { id: 'workbuddy', name: 'WorkBuddy', site: 'China', logged_in: true, installed: true, default_model: 'wb-model', preset_models: [{ id: 'wb-model', label: 'WorkBuddy 模型' }], efforts: [''] },
    { id: 'agy', name: 'AGY', logged_in: true, installed: true, default_model: 'gemini-pro', preset_models: [{ id: 'gemini-pro', label: 'Gemini Pro' }], efforts: [''] },
  ];
  const quotas = () => [
    { engine: 'agy', name: 'AGY', installed: true, logged_in: true, plan: 'Ultra', account_count: 2, windows: [], accounts_quotas: AGY(refreshed ? 25 : 10) },
    { engine: 'workbuddy', name: 'WorkBuddy', installed: true, logged_in: true, display_mode: 'credits', plan: '中国站', account: 'sub@example.com', account_count: 2, windows: [], accounts_quotas: WB(refreshed) },
  ];
  const summary = () => ({ analytics: { days: 7, totals: { total_tokens: 12345, today_tokens: 345, cache_hit_pct: 62, cached_tokens: 7654, cost_usd: 1.23, turns: 7 }, daily: [], by_engine: [], by_model: [] }, quotas: quotas(), custom_providers: [STEP(refreshed)], gateways: [], exit_traffic: [] });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1'), p = url.pathname;
    const json = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    if (p === '/api/auth/status') return json({ok: true, enabled: false, unlocked: true, has_password: false});
    if (p === '/api/bootstrap') return json({ threads: [], thread_history_enabled: true, workspaces: [{ path: '/data/apps/tail-ai-hub/workspaces/default', name: '默认工作区' }], engines: engines(), engine_accounts: groups(), default_account_meta: {}, custom_providers: [STEP(false)], exits: [{ id: 'home_att', name: '美国 AT&T 家宽', short_name: 'AT&T 家宽', active: true, ok: true }], context_windows: {}, ui_prefs: {} });
    if (p === '/api/usage/summary') { const force = url.searchParams.get('force_quota') === 'true'; if (force) refreshed = true; hits.summary.push({ force }); return json(summary()); }
    if (p === '/api/custom-providers/test-remote-quota' && req.method === 'POST') { hits.check += 1; await readJson(req); return json({ remote_quota: { ok: true, balance_only: true, remaining_text: '¥4,800', updated_at: 1796793600 } }); }
    if (p === '/api/engine-accounts/agy/quotas') { if (url.searchParams.get('force') === '1') { refreshed = true; hits.agyQuota += 1; } return json({ accounts: AGY(refreshed ? 25 : 10) }); }
    if (p === '/api/usage/agy-query' && req.method === 'POST') {
      hits.agyQuery += 1; await readJson(req);
      return json({ ok: true, queried_model: '', quota: { ...AGY(25)[0], windows: [win('Gemini · 5h', 33), win('Gemini · weekly', 33)], updated_at: 1796793900 } });
    }
    if (p === '/api/engines/refresh' && req.method === 'POST') return json({ engines: engines(), engine_accounts: groups(), ui_prefs: {} });
    if (p === '/api/engine-accounts/workbuddy') return json(groups().workbuddy);
    if (p === '/api/engine-accounts/agy') return json(groups().agy);
    if (p === '/api/ui-prefs') return json({ ui_prefs: {} });
    if (p === '/api/inbox') return json({ items: [] });
    if (p === '/sw.js') return res.writeHead(200, { 'Content-Type': MIME['.js'] }).end('// 测试占位');
    if (p.startsWith('/api/')) return json({ ok: true });
    const asset = p === '/' ? '/index.html' : p.startsWith('/static/') ? p.slice(7) : '';
    if (asset) {
      try { const file = path.join(staticRoot, asset); return res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }).end(await fs.readFile(file)); } catch { /* 静态资源缺失按 404 处理 */ }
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

  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-usage-refresh-'));
  let browser, cdp, browserError;
  const startedAt = performance.now();
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    browser = spawn(bin, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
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
    const pending = new Map(), listeners = new Map(), consoleErrors = [], pageErrors = [];
    cdp.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id) pending.get(msg.id)?.(msg); else if (msg.sessionId && listeners.has(msg.sessionId)) listeners.get(msg.sessionId)(msg);
    });
    const dev = (method, params = {}, sid) => new Promise((resolve, reject) => {
      const id = ++seq, timer = setTimeout(() => { pending.delete(id); reject(new Error('调试命令超时：' + method)); }, 10000);
      pending.set(id, response => {
        clearTimeout(timer); pending.delete(id);
        if (response.error) reject(new Error(method + ': ' + response.error.message)); else resolve(response.result);
      });
      cdp.send(JSON.stringify({ id, method, params, sessionId: sid }));
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const { browserContextId } = await dev('Target.createBrowserContext');
    const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true });
    const session = (method, params) => dev(method, params, sessionId);
    listeners.set(sessionId, evt => {
      if (evt.method === 'Runtime.exceptionThrown') pageErrors.push(evt.params?.exceptionDetails?.exception?.description || evt.params?.exceptionDetails?.text || '未知运行时异常');
      if (evt.method === 'Runtime.consoleAPICalled' && evt.params?.type === 'error') consoleErrors.push((evt.params.args || []).map(a => a.value ?? a.description ?? '').join(' '));
    });
    const evaluate = async expression => {
      const result = await session('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    await session('Runtime.enable');
    await session('Page.enable');

    const viewports = [[1440, 900, false, '桌面'], [1024, 768, false, 'iPad 横屏'], [820, 1180, false, 'iPad 竖屏'], [390, 844, true, '手机']];
    for (const [idx, [width, height, mobile, label]] of viewports.entries()) {
      reset(); consoleErrors.length = 0; pageErrors.length = 0;
      const viewportStart = performance.now();
      try {
        if (idx > 0) await evaluate("localStorage.removeItem('tailai:usage:v1')");
        await session('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
        await session('Emulation.setTouchEmulationEnabled', { enabled: width <= 1024, maxTouchPoints: 5 });
        await session('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
        await session('Page.navigate', { url: origin + '/?vp=' + idx });
        await until(() => evaluate("document.querySelector('#workspaceName')?.textContent === '默认工作区'"), '工作台初始化');
        await evaluate("document.querySelector('#topUsageBtn').click()");
        await until(() => evaluate("document.querySelectorAll('.multi-acct-quotas[data-multi-acct-engine=\"workbuddy\"] .multi-acct-item').length === 2 && document.querySelectorAll('.budget-cards [data-check-provider-quota]').length === 1"), '用量与配额弹窗渲染');
        const rowText = engine => evaluate(`[...document.querySelectorAll('.multi-acct-quotas[data-multi-acct-engine="${engine}"] .multi-acct-item')].map(item => ({ name: item.querySelector('.multi-acct-name')?.textContent || '', text: item.textContent || '', active: Boolean(item.querySelector('.multi-acct-inner.is-active')), titles: [...item.querySelectorAll('.multi-acct-win-pill')].map(p => p.title) }))`);
        const sheetHas = text => evaluate(`document.querySelector('#sheetBody').textContent.includes(${JSON.stringify(text)})`);
        await until(async () => {
          const rows = await rowText('agy');
          return rows[0]?.titles.some(t => t.includes('已用 10%')) && rows[1]?.titles.some(t => t.includes('已用 5%'));
        }, 'AGY 初始账号占用率渲染');
        const agy0 = await rowText('agy');
        assert.ok(agy0[0].titles.some(t => t.includes('已用 10%')), `${label} AGY 活跃号初始占用率应为 10%`);
        assert.ok(agy0[1].titles.some(t => t.includes('已用 5%')), `${label} AGY 备用号初始占用率应为 5%`);
        // b) 点击 STEP 查余额，弹窗立即出现 ¥4,800
        await evaluate("document.querySelector('.budget-cards [data-check-provider-quota]').click()");
        await until(() => hits.check === 1, 'STEP 查余额请求');
        await until(async () => await sheetHas('¥4,800'), 'STEP 余额 ¥4,800');
        // c) 顶部刷新：WorkBuddy 积分、STEP 余额、两个 AGY 账号占用率同时更新
        await evaluate("document.querySelector('#refreshUsageBtn').click()");
        await until(() => hits.summary.some(h => h.force) && hits.agyQuota >= 1, '顶部刷新请求');
        await until(async () => (await sheetHas('¥4,737.13')) && !(await sheetHas('¥4,800')), 'STEP 新余额覆盖旧 providerQuotaLive');
        await until(async () => {
          const wb = await rowText('workbuddy'), agy = await rowText('agy');
          return wb.some(r => r.text.includes('1,150') && r.text.includes('小号活跃')) && agy[0].titles.some(t => t.includes('已用 25%')) && agy[1].titles.some(t => t.includes('已用 18%'));
        }, 'WorkBuddy 积分与 AGY 双账号更新');
        const wb = await rowText('workbuddy'); let agy = await rowText('agy');
        assert.ok(wb.find(r => r.name.includes('小号活跃'))?.text.includes('1,150'), `${label} WorkBuddy 活跃号积分应更新为 1,150`);
        assert.ok(agy[0].text.includes('75%') && agy[0].titles.some(t => t.includes('已用 25%')), `${label} AGY 20X 应显示剩余 75% / 已用 25%`);
        assert.ok(agy[1].text.includes('82%') && agy[1].titles.some(t => t.includes('已用 18%')), `${label} AGY 5x 应显示剩余 82% / 已用 18%`);
        // d) AGY 查询配额：活跃账号 25% -> 33%
        await evaluate("document.querySelector('#agyQueryQuotaBtn').click()");
        await until(() => hits.agyQuery === 1, 'AGY 查询配额请求');
        await until(async () => (await rowText('agy')).some(r => r.active && r.titles.some(t => t.includes('已用 33%'))), 'AGY 活跃账号立即更新');
        agy = await rowText('agy');
        const active = agy.find(r => r.active);
        assert.ok(active.text.includes('67%') && active.titles.some(t => t.includes('已用 33%')), `${label} AGY 活跃账号应更新为剩余 67% / 已用 33%`);
        // e) 消耗统计页签刷新：force_quota=false 且页签正常展示
        const summaryBefore = hits.summary.length;
        await evaluate("document.querySelector('[data-usage-tab=\"analytics\"]')?.click()");
        await until(() => evaluate("Boolean(document.querySelector('.usage-summary-kpis')) && document.querySelector('[data-usage-tab=\"analytics\"]').classList.contains('is-active')"), '消耗统计页签');
        await evaluate("document.querySelector('#refreshUsageBtn').click()");
        await until(() => hits.summary.length > summaryBefore && hits.summary.at(-1).force === false, '消耗统计刷新 force_quota=false');
        await until(() => evaluate("Boolean(document.querySelector('.usage-summary-kpis')) && document.body.innerText.includes('每日用量趋势')"), '消耗统计刷新后正常展示');
        // f) 零横向溢出、刷新按钮与页签无重叠、零控制台错误
        const layout = await evaluate(`(() => {
          const refresh = document.querySelector('#refreshUsageBtn').getBoundingClientRect();
          const tabs = [...document.querySelectorAll('.seg-tab')].map(tab => { const r = tab.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, text: (tab.textContent || '').trim() }; });
          const overlaps = tabs.filter(t => refresh.right > t.left + 1 && t.right > refresh.left + 1 && refresh.bottom > t.top + 1 && t.bottom > refresh.top + 1).map(t => t.text);
          const inputs = [...document.querySelectorAll('textarea, input')].filter(el => el.type !== 'hidden' && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden').map(el => ({ tag: el.tagName, size: parseFloat(getComputedStyle(el).fontSize) || 0 }));
          return { overflow: document.documentElement.scrollWidth - window.innerWidth, overlaps, inputs };
        })()`);
        assert.ok(layout.overflow <= 1, `${label} 页面横向溢出 ${layout.overflow}px`);
        assert.deepEqual(layout.overlaps, [], `${label} 刷新按钮与页签重叠：${layout.overlaps.join('、')}`);
        if (mobile) assert.deepEqual(layout.inputs.filter(i => i.size < 16), [], `${label} 输入控件字号小于 16px`);
        assert.deepEqual(consoleErrors, [], `${label} 控制台错误：${consoleErrors.join('; ')}`);
        assert.deepEqual(pageErrors, [], `${label} 页面异常：${pageErrors.join('; ')}`);
        console.log(`${label} ${width}×${height}：查余额 ¥4,800 → 刷新 1,150 / ¥4,737.13 / AGY 25%·18% → 查询 33% → 统计刷新通过，零溢出零异常（${((performance.now() - viewportStart) / 1000).toFixed(2)}s）`);
      } catch (error) {
        throw new Error(`${label} ${width}×${height}：${error.message}`, { cause: error });
      }
    }
    await dev('Target.disposeBrowserContext', { browserContextId });
    cdp.close(); browser.kill(); await exited;
    console.log(`用量刷新全链路 ${viewports.length}/${viewports.length} 视口真机验收通过（总耗时 ${((performance.now() - startedAt) / 1000).toFixed(1)}s）`);
  } finally {
    if (cdp?.readyState === WebSocket.OPEN) cdp.close();
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) { const stopped = once(browser, 'close'); browser.kill(); await stopped; }
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(error => {
      if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error; // 忽略浏览器退出竞态
    });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
