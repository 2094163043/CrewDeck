'use strict';
const assert = require('assert'), { spawn } = require('child_process'), { createHash } = require('crypto');
const fsp = require('fs/promises'), http = require('http'), os = require('os'), path = require('path');
const { once } = require('events'), { setTimeout: wait } = require('timers/promises');
const bin = process.env.CHROMIUM_BIN || '/tmp/chromium';
const staticRoot = path.resolve(__dirname, '../static');
const stateRef = { switchBodies: [], wbActive: 'default', refreshCalls: 0 };

const wbAcct = (id, name, active, total, cap) => ({ account_id: id, account_label: name, is_active: active, logged_in: true, display_mode: 'credits', site: 'China', plan: '中国站 · 体验版', credits_total: total, credits_capacity: cap, credits_used: +(cap - total).toFixed(2), credits_used_pct: +(((cap - total) / cap) * 100).toFixed(1), windows: [] });
const agyAcct = (id, name, active, used) => ({ account_id: id, account_label: name, is_active: active, logged_in: true, windows: [{ window: '5h', label: 'Gemini · 5 小时', used_pct: used }, { window: 'weekly', label: 'Gemini · 周额度', used_pct: Math.min(100, used + 20) }] });
const groups = () => ({ agy: { active: 'main', items: [{ id: 'main', name: '5x' }, { id: 'other', name: '20X' }] }, workbuddy: { active: stateRef.wbActive, items: [{ id: 'default', name: 'htw' }, { id: 'wb_small', name: '小号' }, { id: 'wb_ghx', name: 'ghx' }] } });
const engines = [{ id: 'agy', name: 'AGY', logged_in: true, installed: true, default_model: 'gemini-4-neon-xhigh', preset_models: [{ id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon' }], efforts: [''] }, { id: 'workbuddy', name: 'WorkBuddy', logged_in: true, installed: true, default_model: 'deepseek-v4.1-flash', preset_models: [{ id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' }], efforts: ['', 'max'] }];
// 新契约：默认自动选号；仅显式锁定时才写 default_subagent_account 与 subagent_account_locks。
const uiPrefs = { last_engine: 'agy', last_model: 'gemini-4-neon-xhigh', last_permission_mode: 'delegate', default_subagent: 'workbuddy', default_subagent_account: 'wb_small', default_subagent_model: 'deepseek-v4.1-flash', subagent_account_locks: { workbuddy: 'wb_small' }, subagent_models: { workbuddy: { model: 'deepseek-v4.1-flash', effort: 'max', account: 'wb_small' } } };
const bootstrap = { threads: [], thread_history_enabled: true, workspaces: [{ path: '/data/apps/tail-ai-hub/workspaces/default', name: '默认工作区' }], engines, engine_accounts: groups(), default_account_meta: {}, exits: [{ id: 'oracle_sg', name: '甲骨文直出', short_name: '直出', active: true, ok: true }], context_windows: {}, ui_prefs: uiPrefs };
const wbAccounts = () => [wbAcct('default', 'htw', stateRef.wbActive === 'default', 319.3, 2949), wbAcct('wb_small', '小号', stateRef.wbActive === 'wb_small', 1906.25, 2100), wbAcct('wb_ghx', 'ghx', stateRef.wbActive === 'wb_ghx', 760, 1200)];
const agyAccounts = () => [agyAcct('main', '5x', true, 35), agyAcct('other', '20X', false, 70)];
const card = (engine, accounts) => { const a = accounts.find(x => x.is_active) || accounts[0]; return { engine, logged_in: true, account: a.account_label, display_mode: engine === 'workbuddy' ? 'credits' : undefined, site: engine === 'workbuddy' ? 'China' : undefined, plan: engine === 'workbuddy' ? '中国站 · 体验版' : undefined, credits_total: a.credits_total, credits_capacity: a.credits_capacity, windows: a.windows, accounts_quotas: accounts, account_count: accounts.length }; };

const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const json = (res, obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
const send = async (res, file) => { try { const data = await fsp.readFile(file); res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream' }); res.end(data); } catch { res.writeHead(404); res.end('not found'); } };
const readBody = async req => { let s = ''; for await (const c of req) s += c; return s ? JSON.parse(s) : {}; };
const server = http.createServer(async (req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/' || p === '/index.html') return send(res, path.join(staticRoot, 'index.html'));
  if (p.startsWith('/static/')) { const f = path.resolve(staticRoot, '.' + p.slice(7)); return f.startsWith(staticRoot) ? send(res, f) : json(res, {}, 404); }
  if (p === '/api/bootstrap') return json(res, bootstrap);
  if (p === '/api/usage/summary') return json(res, { analytics: {}, quotas: [card('agy', agyAccounts()), card('workbuddy', wbAccounts())], custom_providers: [], gateways: [], exit_traffic: [] });
  if (p === '/api/engine-accounts/workbuddy/switch' && req.method === 'POST') {
    const b = await readBody(req); stateRef.switchBodies.push(b); if (b.account) stateRef.wbActive = b.account;
    // 模拟后端反向同步：非 WorkBuddy 主引擎触发的全局切号会把子代理账号一并改绑到新账号。
    if (b.sync_subagent !== false && b.main_engine !== 'workbuddy' && b.account) {
      // 新契约：显式锁定态反向同步时，锁表与默认账号一起跟随新账号。
      uiPrefs.default_subagent_account = b.account;
      uiPrefs.subagent_account_locks = { ...(uiPrefs.subagent_account_locks || {}), workbuddy: b.account };
      uiPrefs.subagent_models = { ...(uiPrefs.subagent_models || {}), workbuddy: { ...(uiPrefs.subagent_models?.workbuddy || {}), account: b.account } };
      return json(res, { ok: true, ...groups().workbuddy, ui_prefs: uiPrefs });
    }
    return json(res, { ok: true, ...groups().workbuddy });
  }
  if (p === '/api/engines/refresh') { stateRef.refreshCalls++; return json(res, { engines, engine_accounts: groups(), ui_prefs: uiPrefs }); }
  if (p === '/api/subagents/harnesses') return json(res, { harnesses: engines });
  if (p === '/api/ui-prefs') return json(res, { ui_prefs: uiPrefs });
  if (p === '/api/inbox') return json(res, { items: [] });
  if (p.startsWith('/api/')) return json(res, { ok: true });
  return json(res, {}, 404);
});
const sockets = new Set();
server.on('upgrade', (req, socket) => {
  if (!String(req.url).startsWith('/ws/events')) return socket.destroy();
  const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket)); sockets.add(socket);
});

let ws, chrome, tmpDir;
(async () => {
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'subagent-usage-'));
    chrome = spawn(bin, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0', '--user-data-dir=' + tmpDir, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    chrome.stderr.on('data', () => {});
    let devtools = '';
    for (let i = 0; i < 200 && !devtools; i++) { try { devtools = await fsp.readFile(path.join(tmpDir, 'DevToolsActivePort'), 'utf8'); } catch { await wait(100); } }
    assert(devtools, 'Chromium 未启动（缺少 DevToolsActivePort）');
    const [port, browserPath] = devtools.trim().split('\n');
    assert(port && browserPath, 'DevToolsActivePort 内容无效');
    ws = new WebSocket('ws://127.0.0.1:' + port + browserPath);
    await once(ws, 'open');
    let seq = 0; const pending = new Map(), pageErrors = [];
    ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(p.method + ': ' + m.error.message)) : p.resolve(m.result); } else if (m.method === 'Runtime.exceptionThrown') pageErrors.push(m.params.exceptionDetails?.text || 'exception'); });
    const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject, method }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
    const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
    await cdp('Page.enable', {}, sessionId); await cdp('Runtime.enable', {}, sessionId);
    const evaluate = async expression => { const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId); if (r.exceptionDetails) throw new Error('页面脚本异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value; };
    const waitFor = async (expr, label, timeout = 20000) => { const end = Date.now() + timeout; while (Date.now() < end) { try { if (await evaluate(expr)) return; } catch {} await wait(100); } throw new Error('等待超时: ' + label); };
    const booted = () => waitFor(`!!document.getElementById('promptInput') && ((document.getElementById('workspaceName')?.textContent || '').includes('默认工作区') || (document.getElementById('modeChipText')?.textContent || '').includes('WorkBuddy'))`, '页面启动');
    const openUsage = async width => {
      await booted(); let opened = false;
      for (let i = 0; i < 100 && !opened; i++) {
        opened = await evaluate(`(() => { const b = document.getElementById('sideUsageBtn') || document.getElementById('topUsageBtn'); if (${width} <= 640 && document.getElementById('sideUsageBtn')) document.getElementById('toggleSidebarBtn')?.click(); if (!b) return false; b.click(); const o = document.getElementById('sheetOverlay'); return !!o && !o.hidden; })()`);
        if (!opened) await wait(100);
      }
      assert(opened, '无法打开用量弹窗');
      await waitFor(`!!document.querySelector('[data-multi-acct-engine="workbuddy"] .multi-acct-item')`, 'WorkBuddy 账号列表');
    };
    const wbHead = () => evaluate(`document.querySelector('[data-multi-acct-engine="workbuddy"]')?.closest('.quota-card')?.querySelector('.quota-head')?.textContent || ''`);
    const headReady = label => waitFor(`(document.querySelector('[data-multi-acct-engine="workbuddy"]')?.closest('.quota-card')?.querySelector('.quota-head')?.textContent || '').includes('htw · 子代理：小号')`, label);

    for (const [width, height, label] of [[1440, 900, '桌面宽屏'], [1024, 768, 'iPad横屏'], [820, 1180, 'iPad竖屏'], [390, 844, '手机窄屏']]) {
      await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width <= 640 }, sessionId);
      await cdp('Page.navigate', { url: origin }, sessionId);
      await openUsage(width); await headReady(label + ' 抬头');
      const head = await wbHead(); assert(head.includes('htw · 子代理：小号'), label + ' 抬头=' + head);
      const badge = await evaluate(`(() => { const b = document.querySelector('[data-subagent-active-badge="1"]'); if (!b) return null; const s = getComputedStyle(b), r = b.getBoundingClientRect(); return { text: b.textContent.trim(), w: r.width, h: r.height, display: s.display, vis: s.visibility }; })()`);
      assert(badge && badge.w > 0 && badge.h > 0 && badge.display !== 'none' && badge.vis !== 'hidden' && badge.text === '子代理在用', label + ' 徽标 ' + JSON.stringify(badge));
      await evaluate(`document.querySelector('[data-acct-toggle="workbuddy:wb_small"]').click()`);
      await waitFor(`(() => { const d = document.getElementById('multi-acct-detail-workbuddy-wb_small'); return d && !d.hidden && d.offsetHeight > 0; })()`, label + ' 展开详情');
      await evaluate(`document.querySelector('[data-acct-toggle="workbuddy:wb_small"]').click()`);
      await waitFor(`document.getElementById('multi-acct-detail-workbuddy-wb_small')?.hidden === true`, label + ' 收起详情');
      const overflow = await evaluate(`(() => { const els = [document.documentElement, document.getElementById('sheetBody'), ...document.querySelectorAll('.quota-card'), ...document.querySelectorAll('.multi-acct-row')]; return els.filter(Boolean).map((el, i) => ({ i, sw: el.scrollWidth, cw: el.clientWidth })).filter(x => x.sw > x.cw + 1); })()`);
      assert.deepStrictEqual(overflow, [], label + ' 横向溢出 ' + JSON.stringify(overflow));
      const overlap = await evaluate(`(() => { const b = document.querySelector('[data-subagent-active-badge="1"]'), a = b?.closest('.multi-acct-row')?.querySelector('.multi-acct-actions'); if (!b || !a) return { ok: false, reason: 'missing' }; const x = b.getBoundingClientRect(), y = a.getBoundingClientRect(); const hit = x.left < y.right - .5 && y.left < x.right - .5 && x.top < y.bottom - .5 && y.top < x.bottom - .5; return { ok: !hit, badge: [x.left, x.top, x.right, x.bottom], actions: [y.left, y.top, y.right, y.bottom] }; })()`);
      assert(overlap.ok, label + ' 徽标与操作区重叠 ' + JSON.stringify(overlap));
      const font = await evaluate(`parseFloat(getComputedStyle(document.getElementById('promptInput')).fontSize)`);
      assert(font >= 16, label + ' promptInput 字号=' + font);
      console.log('✓ ' + label + ' 通过（' + width + 'x' + height + '）');
    }

    await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
    await cdp('Page.navigate', { url: origin }, sessionId);
    await openUsage(1440); await headReady('桌面初始抬头');
    await evaluate(`document.getElementById('sheetCloseBtn').click()`);
    await waitFor(`document.getElementById('sheetOverlay').hidden === true`, '关闭用量弹窗');
    await evaluate(`document.getElementById('modeChipBtn').click()`);
    await waitFor(`(() => { const p = document.getElementById('modePopover'); return p && !p.hidden && !!p.querySelector('details.mode-subagents'); })()`, '执行模式浮层');
    if (!(await evaluate(`document.querySelector('details.mode-subagents').open`))) await evaluate(`document.querySelector('details.mode-subagents summary').click()`);
    // 新契约：账号按钮排默认收起，需点 [data-account-picker-toggle] 展开；先验证自动态。
    assert.strictEqual(await evaluate(`!!document.querySelector('[data-subagent-account]')`), false, '子代理账号按钮排应默认收起');
    await evaluate(`document.querySelector('[data-account-picker-toggle="subagent-account"]').click()`);
    await waitFor(`!!document.querySelector('[data-subagent-account="__auto__"]')`, '展开子代理账号选择');
    await evaluate(`document.querySelector('[data-account-unlock="subagent-account"]').click()`);
    await waitFor(`(() => document.getElementById('modePopover').hidden === false && !document.querySelector('[data-subagent-account]'))()`, '恢复自动后账号排收起');
    const autoChip = await evaluate(`document.getElementById('modeChipText').textContent`);
    assert(!autoChip.includes('小号') && !autoChip.includes('锁:'), '自动态胶囊不应携带锁定账号: ' + autoChip);
    // 再展开并依次点账号完成显式锁定（默认 -> 小号），第二次点击触发全局切号同步。
    await evaluate(`document.querySelector('[data-account-picker-toggle="subagent-account"]').click()`);
    await waitFor(`!!document.querySelector('[data-subagent-account="default"]') && !!document.querySelector('[data-subagent-account="wb_small"]')`, '子代理账号选项');
    const refreshBase = stateRef.refreshCalls;
    await evaluate(`document.querySelector('[data-subagent-account="default"]').click()`); await wait(100);
    await evaluate(`document.querySelector('[data-account-picker-toggle="subagent-account"]').click()`);
    await waitFor(`!!document.querySelector('[data-subagent-account="wb_small"]')`, '再次展开子代理账号');
    await evaluate(`document.querySelector('[data-subagent-account="wb_small"]').click()`);
    const switchEnd = Date.now() + 20000;
    while (Date.now() < switchEnd && !(stateRef.switchBodies.at(-1)?.account === 'wb_small' && stateRef.refreshCalls > refreshBase)) await wait(100);
    assert.strictEqual(stateRef.switchBodies.at(-1)?.account, 'wb_small', '切号请求未送达'); assert(stateRef.refreshCalls > refreshBase, '切号后未刷新引擎');
    await evaluate(`document.getElementById('modeChipBtn').click()`);
    await waitFor(`document.getElementById('modePopover').hidden === true`, '关闭执行模式浮层');
    await openUsage(1440);
    await waitFor(`(document.querySelector('[data-multi-acct-engine="workbuddy"]')?.closest('.quota-card')?.querySelector('.quota-head')?.textContent || '').includes('小号')`, '同步后抬头');
    const finalHead = await wbHead();
    assert(finalHead.includes('小号') && !finalHead.includes('htw') && !finalHead.includes('子代理：'), '同步后抬头=' + finalHead);
    const finalState = await evaluate(`(() => { const row = [...document.querySelectorAll('[data-multi-acct-engine="workbuddy"] .multi-acct-item')].find(x => x.textContent.includes('小号')); return { row: row?.textContent || '', badge: !!document.querySelector('[data-subagent-active-badge="1"]') }; })()`);
    assert(finalState.row.includes('当前使用'), '小号行缺少当前使用'); assert(!finalState.badge, '同步后仍有子代理在用徽标');
    console.log('✓ 桌面切号联动通过：wb_small 已切换且用量页同步为「小号 · 当前使用」');
    // 反向闭环前重置为「全局小号 + 子代理小号」，保证每个视口都能从 wb_small 真实点击切到 ghx。
    const resetReverseBase = () => {
      stateRef.wbActive = 'wb_small';
      uiPrefs.default_subagent = 'workbuddy';
      uiPrefs.default_subagent_account = 'wb_small';
      uiPrefs.default_subagent_model = 'deepseek-v4.1-flash';
      uiPrefs.default_subagent_effort = 'max';
      uiPrefs.subagent_account_locks = { workbuddy: 'wb_small' };
      uiPrefs.subagent_models = { workbuddy: { model: 'deepseek-v4.1-flash', effort: 'max', account: 'wb_small' } };
    };
    // 用量页点击「切换使用」把 WorkBuddy 全局账号切到 ghx，验证后端反向同步与前端兜底闭环。
    const reverseSwitch = async (width, height, label) => {
      resetReverseBase();
      await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width <= 640 }, sessionId);
      await cdp('Page.navigate', { url: origin }, sessionId);
      await openUsage(width);
      await waitFor(`!!document.querySelector('[data-usage-switch-acct="wb_ghx"]')`, label + ' ghx 切换按钮');
      const bodyBase = stateRef.switchBodies.length;
      await evaluate(`document.querySelector('[data-usage-switch-acct="wb_ghx"]').click()`);
      const reverseEnd = Date.now() + 20000;
      while (Date.now() < reverseEnd && !(stateRef.switchBodies.length > bodyBase && stateRef.switchBodies.at(-1)?.account === 'wb_ghx')) await wait(100);
      const body = stateRef.switchBodies.at(-1);
      assert.strictEqual(body?.account, 'wb_ghx', label + ' 反向切号请求未送达');
      assert.strictEqual(body?.main_engine, 'agy', label + ' 反向切号 main_engine=' + body?.main_engine);
      await waitFor(`(document.querySelector('[data-multi-acct-engine="workbuddy"]')?.closest('.quota-card')?.querySelector('.quota-head')?.textContent || '').includes('ghx')`, label + ' ghx 抬头');
      const head = await wbHead();
      assert(head.includes('ghx') && !head.includes('子代理：'), label + ' 抬头=' + head);
      const rowState = await evaluate(`(() => { const rows = [...document.querySelectorAll('[data-multi-acct-engine="workbuddy"] .multi-acct-item')]; const row = rows.find(x => x.textContent.includes('ghx')); return { row: row?.textContent || '', badge: !!document.querySelector('[data-subagent-active-badge="1"]') }; })()`);
      assert(rowState.row.includes('当前使用'), label + ' ghx 行缺少当前使用: ' + rowState.row);
      assert(!rowState.badge, label + ' 反向同步后仍有子代理在用徽标');
      const chip = await evaluate(`document.getElementById('modeChipText').textContent`);
      assert(chip.includes('ghx') && chip.includes('deepseek-v4.1-flash'), label + ' 模式胶囊=' + chip);
      const overflow = await evaluate(`(() => { const els = [document.documentElement, document.getElementById('sheetBody'), ...document.querySelectorAll('.quota-card'), ...document.querySelectorAll('.multi-acct-row')]; return els.filter(Boolean).map((el, i) => ({ i, sw: el.scrollWidth, cw: el.clientWidth })).filter(x => x.sw > x.cw + 1); })()`);
      assert.deepStrictEqual(overflow, [], label + ' 横向溢出 ' + JSON.stringify(overflow));
      const overlap = await evaluate(`(() => { const btns = [...document.querySelectorAll('[data-multi-acct-engine="workbuddy"] button')].filter(b => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; }); const hits = []; for (let i = 0; i < btns.length; i++) for (let j = i + 1; j < btns.length; j++) { const a = btns[i].getBoundingClientRect(), c = btns[j].getBoundingClientRect(); const hit = a.left < c.right - .5 && c.left < a.right - .5 && a.top < c.bottom - .5 && c.top < a.bottom - .5; if (hit) hits.push([btns[i].textContent.trim(), btns[j].textContent.trim()]); } return hits; })()`);
      assert.deepStrictEqual(overlap, [], label + ' 按钮重叠 ' + JSON.stringify(overlap));
      await evaluate(`document.getElementById('sheetCloseBtn').click()`);
      await waitFor(`document.getElementById('sheetOverlay').hidden === true`, label + ' 关闭用量弹窗');
      await evaluate(`document.getElementById('modeChipBtn').click()`);
      await waitFor(`(() => { const p = document.getElementById('modePopover'); return p && !p.hidden && !!p.querySelector('details.mode-subagents'); })()`, label + ' 执行模式浮层');
      if (!(await evaluate(`document.querySelector('details.mode-subagents').open`))) await evaluate(`document.querySelector('details.mode-subagents summary').click()`);
      // 新契约：先展开账号按钮排，再校验反向同步后的锁定账号选中态。
      await evaluate(`document.querySelector('[data-account-picker-toggle="subagent-account"]').click()`);
      await waitFor(`!!document.querySelector('[data-subagent-account="wb_ghx"]')`, label + ' ghx 子代理选项');
      assert.strictEqual(await evaluate(`document.querySelector('[data-subagent-account="wb_ghx"]').getAttribute('aria-pressed')`), 'true', label + ' wb_ghx 未选中');
      assert(!(await evaluate(`document.querySelector('[data-subagent-account="wb_small"]')?.getAttribute('aria-pressed') === 'true'`)), label + ' wb_small 不应保持选中');
      console.log('✓ ' + label + ' 反向切号闭环通过（' + width + 'x' + height + '）');
    };
    await reverseSwitch(1440, 900, '桌面反向切号');
    await reverseSwitch(390, 844, '手机反向切号');
    assert.strictEqual(pageErrors.length, 0, '页面异常: ' + JSON.stringify(pageErrors));
    console.log('✅ 全部通过：4 个视口 + 桌面正向切号 + 桌面/手机反向切号闭环，pageErrors=0');
  } catch (err) {
    console.error('❌ 测试失败:', err && err.stack || err); process.exitCode = 1;
  } finally {
    try { ws?.close(); } catch {}
    try { chrome?.kill('SIGKILL'); } catch {}
    for (const s of sockets) s.destroy();
    if (server.listening) await new Promise(r => server.close(r));
    if (tmpDir) await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    process.exit(process.exitCode || 0);
  }
})();
