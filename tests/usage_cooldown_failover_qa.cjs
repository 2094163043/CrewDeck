'use strict';
// 四端真实浏览器验收：用量与配额弹窗 429 冷却独立分桶 / 叠加态倒计时 / 状态胶囊 / 零溢出零遮挡零报错。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');

const rootDir = path.resolve(__dirname, '..');
const staticDir = path.join(rootDir, 'static');
// 截图归档：桌面、iPad 横竖屏、手机列表态与详情态，共 5 张。
const shotDir = path.join(rootDir, 'backups/cooldown-failover-usage-20261221/qa');
const chromiumBin = process.env.CHROMIUM_BIN || '/tmp/chromium';
const MIME = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

const FLASH_MODEL = 'deepseek-v4.1-flash';
const ACCOUNT_IDS = {
  accountLimited: 'intl-acct-1',
  exhaustedPartial: 'intl-acct-2',
  partialCreditsBucket: 'intl-acct-3',
  healthy: 'intl-acct-4',
};
const EXPECTED_PILL_ERR = '● 1 个整号 429 · 2 个已用完';
const EXPECTED_PILL_PARTIAL = '● 2 个部分模型 429';
const EXPECTED_QUOTA_TEXT = '0 积分 · 剩 5h 35m';

// 统一按 UTC+8 生成统计日期键，避免弹窗首帧被判跨天陈旧而触发额外刷新。
function getCnDateKey() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const pick = type => parts.find(part => part.type === type)?.value || '';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}
const isoAfter = seconds => new Date(Date.now() + seconds * 1000).toISOString();

// 四账号场景：整号 429+积分耗尽、积分耗尽+部分 429 叠加、可用积分+部分 429+__credits__ 桶、健康待命号。
function buildMockAccounts() {
  return [
    {
      account_id: ACCOUNT_IDS.accountLimited, account_label: '国际站 · 整号限流号', is_active: false, logged_in: true,
      display_mode: 'credits', plan: '国际站 · Pro', site: 'International', account: 'intl1@example.com', windows: [],
      credits_total: 0, credits_capacity: 9000, credits_used_pct: 100,
      rate_limited: true, account_rate_limited: true, partial_rate_limited: false,
      cooldowns: [{
        scope: 'account', bucket: 'all', model: '', until_iso: isoAfter(1800), remaining_sec: 1800,
        reason: '429 Too Many Requests', is_429: true, kind: 'rate_limit',
      }],
    },
    {
      account_id: ACCOUNT_IDS.exhaustedPartial, account_label: '国际站 · 积分耗尽叠加号', is_active: true, logged_in: true,
      display_mode: 'credits', plan: '国际站 · Pro', site: 'International', account: 'intl2@example.com', windows: [],
      credits_total: 0, credits_capacity: 9000, credits_used_pct: 100,
      rate_limited: true, account_rate_limited: false, partial_rate_limited: true,
      cooldowns: [{
        scope: 'model', bucket: FLASH_MODEL, model: FLASH_MODEL, until_iso: isoAfter(20100), remaining_sec: 20100,
        reason: '429 Too Many Requests', is_429: true, kind: 'rate_limit',
      }],
    },
    {
      account_id: ACCOUNT_IDS.partialCreditsBucket, account_label: '国际站 · 部分模型限流号', is_active: false, logged_in: true,
      display_mode: 'credits', plan: '国际站 · Pro', site: 'International', account: 'intl3@example.com', windows: [],
      credits_total: 206, credits_capacity: 9000, credits_used_pct: 97,
      rate_limited: true, account_rate_limited: false, partial_rate_limited: true,
      cooldowns: [{
        scope: 'model', bucket: FLASH_MODEL, model: FLASH_MODEL, until_iso: isoAfter(36600), remaining_sec: 36600,
        reason: '429 Too Many Requests', is_429: true, kind: 'rate_limit',
      }],
    },
    {
      account_id: ACCOUNT_IDS.healthy, account_label: '国际站 · 健康待命号', is_active: false, logged_in: true,
      display_mode: 'credits', plan: '国际站 · Pro', site: 'International', account: 'intl4@example.com', windows: [],
      credits_total: 500, credits_capacity: 1000, credits_used_pct: 50,
    },
  ];
}

function buildMockActiveCooldowns() {
  return [{
    engine: 'workbuddy_intl', account_id: ACCOUNT_IDS.partialCreditsBucket,
    scope: 'credits', bucket: '__credits__', model: 'deepseek-v4.1-flash-sg',
    until_iso: isoAfter(240), remaining_sec: 240, reason: 'credits exhausted', kind: 'exhausted',
  }];
}

function buildUsageSummary(mockAccounts, mockActiveCooldowns) {
  const quotas = [{
    engine: 'workbuddy_intl', name: 'WorkBuddy 国际', installed: true, logged_in: true,
    display_mode: 'credits', plan: '国际站', site: 'International',
    account: 'intl-main@example.com', active_account_id: ACCOUNT_IDS.accountLimited,
    account_count: mockAccounts.length, credits_total: 706, credits_capacity: 28000, credits_used_pct: 97,
    windows: [], accounts_quotas: mockAccounts,
  }];
  return {
    analytics: {
      days: 7, date_key: getCnDateKey(),
      totals: { total_tokens: 0, tokens: 0, cost_usd: 0, messages: 0, threads: 0, today_tokens: 0, cache_hit_pct: 0, turns: 0 },
      daily: [], by_engine: [], by_model: [], by_account: [],
    },
    quotas,
    active_cooldowns: mockActiveCooldowns,
    custom_providers: [],
    gateways: [],
    exit_traffic: [],
  };
}

const frame = (opcode, payload) => Buffer.concat([
  Buffer.from(payload.length < 126 ? [128 | opcode, payload.length] : [128 | opcode, 126, payload.length >> 8, payload.length & 255]),
  payload,
]);
const sendWs = (socket, message) => socket.write(frame(1, Buffer.from(JSON.stringify(message))));

async function until(probe, label, timeout = 8000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    const found = await probe();
    if (found) return found;
    await wait(35);
  }
  throw new Error('等待超时：' + label);
}

function assertNoHorizontalOverflow(metrics, label) {
  assert.ok(metrics.scrollWidth <= metrics.innerWidth + 1,
    `${label} 出现横向溢出：scrollWidth=${metrics.scrollWidth} innerWidth=${metrics.innerWidth}`);
}

async function runBrowserQa() {
  // 全部句柄在 try 头部预声明，任何阶段失败都走同一套幂等清理，避免遗留孤儿进程或监听端口。
  let server = null;
  const sockets = new Set();
  let browser = null;
  let browserExitPromise = null;
  let cdp = null;
  let tmpProfileDir = null;
  let failure = null;
  const cleanupErrors = [];
  const mockAccounts = buildMockAccounts();
  const mockActiveCooldowns = buildMockActiveCooldowns();
  const usageSummary = () => buildUsageSummary(mockAccounts, mockActiveCooldowns);

  const engineGroups = () => ({
    workbuddy_intl: {
      active: ACCOUNT_IDS.exhaustedPartial,
      items: mockAccounts.map(item => ({ id: item.account_id, name: item.account_label })),
    },
  });
  const engineRows = () => [{
    id: 'workbuddy_intl', name: 'WorkBuddy 国际', logged_in: true, installed: true,
    default_model: FLASH_MODEL, preset_models: [{ id: FLASH_MODEL, label: 'DeepSeek V4.1 Flash' }], efforts: [''],
  }];

  try {
    assert.ok(fs.existsSync(chromiumBin), '未找到 Chromium：' + chromiumBin);
    fs.mkdirSync(shotDir, { recursive: true });

    server = http.createServer(async (req, res) => {
      try {
        const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
        const json = (data, status = 200) => res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
        }).end(JSON.stringify(data));
        if (pathname === '/favicon.ico') return res.writeHead(204).end();
        if (pathname === '/api/bootstrap') {
          return json({
            threads: [], thread_history_enabled: true, threads_version: 'cooldown-qa-v1', turn_controls: 1,
            workspaces: [{ path: '/data/apps/tail-ai-hub/workspaces/default', name: '默认工作区' }],
            engines: engineRows(), discovered_engines: [], installed_discovered_clis: [],
            engine_accounts: engineGroups(), default_account_meta: {}, engine_ui_meta: {}, context_windows: {},
            exits: [{ id: 'home_att', name: '美国 AT&T 家宽', short_name: 'AT&T 家宽', active: true, ok: true }],
            ui_prefs: {}, slash_capabilities: {}, gateway_bindings: [], gateway_model_efforts: {},
            custom_providers: [], dots_enabled: false, dots_summary: {}, workspaces_meta: {},
            pc_status: {}, peer: { ip: '127.0.0.1', node: '', user: '' },
            has_passcode: false,
            auth: { access_mode: 'private', auth_required: false, has_password: false, has_passcode: false, unlocked: true, admin_node_bypass: false, username: '', can_disable_password: true, min_password_len: 8, retry_after: 0 },
            remote_quota_presets: [], provider_presets: [], local_title_models: [], model_metadata_overrides: {},
            model_pricing: {}, local_gateways: [], gateway_plugin_config: {}, custom_exits: {},
            admin_panel_url: '', workbench_customization: {}, native_orchestrator: {},
          });
        }
        if (pathname === '/api/auth/status') {
          return json({
            ok: true, access_mode: 'private', auth_required: false, has_password: false, has_passcode: false,
            unlocked: true, enabled: false, admin_node_bypass: false, username: '', can_disable_password: true,
            min_password_len: 8, retry_after: 0,
          });
        }
        if (pathname === '/api/usage/summary') return json(usageSummary());
        if (pathname === '/api/usage/quotas/refresh' && req.method === 'POST') {
          return json({ ok: true, quota: usageSummary().quotas[0] });
        }
        if (pathname.startsWith('/api/engine-accounts/') && pathname.endsWith('/quotas')) {
          return json({ accounts: mockAccounts, default_account_meta: {} });
        }
        if (pathname === '/api/engine-accounts/workbuddy_intl') return json(engineGroups().workbuddy_intl);
        if (pathname === '/api/engines/refresh' && req.method === 'POST') {
          return json({ engines: engineRows(), engine_accounts: engineGroups(), ui_prefs: {} });
        }
        if (pathname === '/api/ui-prefs') return json({ ui_prefs: {} });
        if (pathname === '/api/inbox') return json({ items: [] });
        if (pathname === '/api/threads') return json({ threads: [] });
        if (pathname.startsWith('/api/')) return json({ ok: true });

        let asset = '';
        if (pathname === '/') asset = 'index.html';
        else if (pathname === '/manifest.webmanifest') asset = 'manifest.webmanifest';
        else if (pathname.startsWith('/static/')) asset = pathname.slice('/static/'.length);
        if (asset) {
          const file = path.resolve(staticDir, asset);
          if (file.startsWith(staticDir + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
            return res.writeHead(200, {
              'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store',
            }).end(await fsp.readFile(file));
          }
        }
        return res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found');
      } catch (error) {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(String(error?.message || error));
      }
    });

    // 事件 WebSocket：与真实页面契约一致，仅回快照并响应关闭帧，避免前端反复重连报错。
    server.on('upgrade', (req, socket) => {
      try {
        const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
        if (pathname !== '/ws/events') return socket.destroy();
        const key = createHash('sha1')
          .update(String(req.headers['sec-websocket-key'] || '') + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
          .digest('base64');
        sockets.add(socket);
        socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
        socket.on('data', data => {
          if ((data[0] & 15) === 8 && !socket.writableEnded) socket.end(frame(8, Buffer.from([1000 >> 8, 1000 & 255])));
        });
        sendWs(socket, { type: 'events_snapshot', threads: [], context_windows: {} });
      } catch (_) {
        try { socket.destroy(); } catch (__) { /* 已断开 */ }
      }
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const origin = `http://127.0.0.1:${server.address().port}`;

    tmpProfileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tailai-usage-cooldown-qa-'));
    browser = spawn(chromiumBin, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--disable-breakpad', '--disable-crash-reporter',
      '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
      '--remote-debugging-port=0', `--user-data-dir=${tmpProfileDir}`, 'about:blank',
    ], { stdio: 'ignore', detached: process.platform !== 'win32' });
    browserExitPromise = new Promise(resolve => browser.once('close', resolve));
    // 进程异常退出兜底：仅同步结束 Chromium 进程组，不阻断正常 finally 的完整清理。
    process.on('exit', () => {
      if (!browser?.pid || browser.exitCode !== null || browser.signalCode !== null) return;
      try { process.kill(-browser.pid, 'SIGKILL'); } catch (_) { /* 已退出 */ }
    });
    await once(browser, 'spawn');

    const activePort = await until(async () => {
      if (browser.exitCode !== null) throw new Error('Chromium 提前退出：' + browser.exitCode);
      const content = await fsp.readFile(path.join(tmpProfileDir, 'DevToolsActivePort'), 'utf8').catch(() => '');
      const lines = content.trim().split('\n');
      return lines.length >= 2 ? lines : null;
    }, 'Chromium 调试端口', 10000);
    cdp = new WebSocket(`ws://127.0.0.1:${activePort[0]}${activePort[1]}`);
    await Promise.race([
      once(cdp, 'open'),
      once(cdp, 'error').then(([error]) => { throw error; }),
    ]);

    let sequence = 0;
    const pending = new Map();
    const listeners = new Map();
    cdp.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) {
        const waiter = pending.get(message.id);
        if (!waiter) return;
        pending.delete(message.id);
        clearTimeout(waiter.timer);
        if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
        else waiter.resolve(message.result);
      } else if (message.sessionId && listeners.has(message.sessionId)) {
        listeners.get(message.sessionId)(message);
      }
    });
    const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('调试命令超时：' + method)); }, 10000);
      pending.set(id, { resolve, reject, timer, method });
      cdp.send(JSON.stringify({ id, method, params, sessionId }));
    });

    const consoleErrors = [];
    const pageErrors = [];
    let currentViewport = '初始化';
    const { browserContextId } = await call('Target.createBrowserContext');
    const { targetId } = await call('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    listeners.set(sessionId, event => {
      if (event.method === 'Runtime.consoleAPICalled' && event.params?.type === 'error') {
        consoleErrors.push(`[${currentViewport}] ` + (event.params.args || []).map(arg => arg.value ?? arg.description ?? '').join(' '));
      }
      if (event.method === 'Runtime.exceptionThrown') {
        const detail = event.params?.exceptionDetails;
        pageErrors.push(`[${currentViewport}] ` + (detail?.exception?.description || detail?.text || '未知运行时异常'));
      }
    });
    const dev = (method, params = {}) => call(method, params, sessionId);
    const evaluate = async expression => {
      const { result, exceptionDetails } = await dev('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
      return result.value;
    };
    await dev('Runtime.enable');
    await dev('Page.enable');
    await dev('Network.enable');
    await dev('Network.setBypassServiceWorker', { bypass: true });
    await dev('Page.addScriptToEvaluateOnNewDocument', {
      source: "window.__uncaughtErrors=[];"
        + "window.addEventListener('error',e=>window.__uncaughtErrors.push(e.message||String(e)));"
        + "window.addEventListener('unhandledrejection',e=>window.__uncaughtErrors.push(String(e.reason||e)));"
        + "try{localStorage.setItem('tailai:onboarding:v1',JSON.stringify({status:'done',at:Date.now()}));}catch(_){}",
    });

    const viewports = [
      { name: '桌面 1440×900', slug: 'desktop', width: 1440, height: 900, mobile: false, touch: false, listShot: 'usage_desktop_1440x900.png' },
      { name: 'iPad 横屏 1024×768', slug: 'ipad-landscape', width: 1024, height: 768, mobile: false, touch: true, listShot: 'usage_ipad_landscape_1024x768.png' },
      { name: 'iPad 竖屏 768×1024', slug: 'ipad-portrait', width: 768, height: 1024, mobile: true, touch: true, listShot: 'usage_ipad_portrait_768x1024.png' },
      { name: '手机 390×844', slug: 'phone', width: 390, height: 844, mobile: true, touch: true, listShot: 'usage_mobile_list_390x844.png', detailShot: 'usage_mobile_detail_390x844.png' },
    ];

    const capture = async filename => {
      const shot = await dev('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const file = path.join(shotDir, filename);
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      assert.ok(fs.statSync(file).size > 1024, '截图文件异常：' + file);
      return file;
    };

    const readListState = () => evaluate(`(() => {
      const root = document.querySelector('[data-usage-workbench]');
      const body = document.getElementById('sheetBody');
      const pane = document.querySelector('[data-usage-master]');
      const paneRect = pane?.getBoundingClientRect();
      const navItems = pane ? [...pane.querySelectorAll('.usage-nav-item')] : [];
      const badCards = navItems.map(el => {
        const r = el.getBoundingClientRect();
        return {
          value: el.getAttribute('data-usage-select') || '',
          left: r.left, right: r.right, width: r.width,
          clientWidth: el.clientWidth, scrollWidth: el.scrollWidth,
          paneLeft: paneRect?.left, paneRight: paneRect?.right,
          overflowParent: Boolean(paneRect && (r.left < paneRect.left - 1 || r.right > paneRect.right + 1 || r.width > pane.clientWidth + 1)),
          overflowSelf: el.scrollWidth > el.clientWidth + 1,
        };
      }).filter(item => item.overflowParent || item.overflowSelf);
      const cardOf = id => {
        const el = document.querySelector('[data-usage-select="account:workbuddy_intl:' + id + '"]');
        if (!el) return null;
        const quota = el.querySelector('.usage-nav-quota');
        const row2 = el.querySelector('.usage-nav-row2');
        const quotaStyle = quota ? getComputedStyle(quota) : null;
        const quotaRect = quota?.getBoundingClientRect();
        const row2Rect = row2?.getBoundingClientRect();
        return {
          className: el.className,
          classes: [...el.classList],
          text: el.textContent.replace(/\\s+/g, ' ').trim(),
          tags: [...el.querySelectorAll('.usage-tag')].map(tag => tag.textContent.trim()),
          quotaText: quota?.textContent || '',
          quotaWhiteSpace: quotaStyle?.whiteSpace || '',
          quotaLineHeight: quotaStyle ? parseFloat(quotaStyle.lineHeight) || 0 : 0,
          quotaHeight: quotaRect?.height || 0,
          quotaClientRects: quota ? quota.getClientRects().length : 0,
          row2Height: row2Rect?.height || 0,
          cardHeight: el.getBoundingClientRect().height,
          cardWidth: el.getBoundingClientRect().width,
        };
      };
      const pills = [...document.querySelectorAll('.usage-status-pill')].map(el => ({
        text: el.textContent.replace(/\\s+/g, ' ').trim(),
        cls: el.className,
        tag: el.tagName,
        rect: (() => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; })(),
      }));
      const hits = [];
      for (const el of [...document.querySelectorAll('.usage-status-pill'), ...document.querySelectorAll('#refreshUsageBtn')]) {
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const hit = (r.width > 0 && r.height > 0 && x >= 0 && y >= 0 && x <= window.innerWidth && y <= window.innerHeight)
          ? document.elementFromPoint(x, y) : null;
        hits.push({
          selector: el.id ? '#' + el.id : '.usage-status-pill',
          text: el.textContent.replace(/\\s+/g, ' ').trim(),
          rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height },
          hit: Boolean(hit && (hit === el || el.contains(hit))),
          hitTag: hit?.tagName || '',
          hitId: hit?.id || '',
          hitClass: hit?.className || '',
        });
      }
      return {
        hasRoot: Boolean(root),
        innerWidth: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        sheetScrollWidth: body?.scrollWidth || 0,
        sheetClientWidth: body?.clientWidth || 0,
        workbenchScrollWidth: root?.scrollWidth || 0,
        workbenchClientWidth: root?.clientWidth || 0,
        bodyText: document.body.innerText || '',
        pills,
        hits,
        navCount: navItems.length,
        badCards,
        accounts: {
          one: cardOf(${JSON.stringify(ACCOUNT_IDS.accountLimited)}),
          two: cardOf(${JSON.stringify(ACCOUNT_IDS.exhaustedPartial)}),
          three: cardOf(${JSON.stringify(ACCOUNT_IDS.partialCreditsBucket)}),
          four: cardOf(${JSON.stringify(ACCOUNT_IDS.healthy)}),
        },
      };
    })()`);

    for (const viewport of viewports) {
      currentViewport = viewport.name;
      await dev('Emulation.setDeviceMetricsOverride', {
        width: viewport.width, height: viewport.height,
        deviceScaleFactor: viewport.touch ? 2 : 1, mobile: viewport.mobile,
      });
      await dev('Emulation.setTouchEmulationEnabled', { enabled: viewport.touch, maxTouchPoints: viewport.touch ? 5 : 1 });
      await dev('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
      await dev('Page.navigate', { url: origin + '/?qa=' + viewport.slug });
      await until(() => evaluate("document.readyState === 'complete' && document.querySelector('#workspaceName')?.textContent === '默认工作区'"), `${viewport.name} 工作台初始化`, 10000);
      await evaluate("document.querySelector('#topUsageBtn')?.click(); true");
      await until(() => evaluate(`(() => {
        if (!document.querySelector('[data-usage-workbench]')) return false;
        if (document.querySelectorAll('.usage-status-pill').length !== 2) return false;
        if (document.querySelectorAll('.usage-nav-item[data-usage-select^="account:workbuddy_intl:"]').length !== 4) return false;
        return Boolean(document.querySelector('#refreshUsageBtn'));
      })()`), `${viewport.name} 用量与配额弹窗渲染`);
      await evaluate('document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true');
      await wait(120);

      const list = await readListState();
      const label = viewport.name;
      assert.equal(list.hasRoot, true, `${label} 未渲染用量工作台`);
      assertNoHorizontalOverflow(list, label);
      assert.ok(list.sheetScrollWidth <= list.sheetClientWidth + 1,
        `${label} 弹窗主体横向溢出：${list.sheetScrollWidth}>${list.sheetClientWidth}`);
      assert.ok(list.workbenchScrollWidth <= list.workbenchClientWidth + 1,
        `${label} 工作台横向溢出：${list.workbenchScrollWidth}>${list.workbenchClientWidth}`);
      assert.equal(list.navCount, 4, `${label} 左栏应展示 4 个账号卡片`);
      assert.deepEqual(list.badCards, [], `${label} 存在横向溢出父容器的账号卡片：${JSON.stringify(list.badCards)}`);

      const pillTexts = list.pills.map(pill => pill.text);
      assert.ok(pillTexts.includes(EXPECTED_PILL_ERR), `${label} 顶部红色胶囊缺少整号 429 与已用完解耦计数：${JSON.stringify(pillTexts)}`);
      assert.ok(pillTexts.includes(EXPECTED_PILL_PARTIAL), `${label} 顶部琥珀胶囊缺少部分模型 429 计数：${JSON.stringify(pillTexts)}`);
      for (const pill of list.pills) {
        assert.ok(!pill.text.includes('号部分模型 429'), `${label} 胶囊仍残留旧文案：${pill.text}`);
      }
      assert.ok(!list.bodyText.includes('号部分模型 429'), `${label} 页面仍出现旧「号部分模型 429」胶囊文案`);

      assert.ok(list.accounts.one, `${label} 缺少账号 1 卡片`);
      assert.ok(list.accounts.one.classes.includes('is-critical'), `${label} 账号 1 应为红色 critical`);
      assert.ok(list.accounts.one.tags.includes('整号 429'), `${label} 账号 1 应标注整号 429：${JSON.stringify(list.accounts.one.tags)}`);
      assert.ok(list.accounts.one.tags.includes('积分已用完'), `${label} 账号 1 应同时标注积分已用完：${JSON.stringify(list.accounts.one.tags)}`);
      assert.match(list.accounts.one.quotaText, /0 积分 · 整号 429/, `${label} 账号 1 副文案应显示 0 积分 · 整号 429：${list.accounts.one.quotaText}`);

      assert.ok(list.accounts.two, `${label} 缺少账号 2 叠加态卡片`);
      assert.ok(list.accounts.two.tags.includes('部分 429'), `${label} 账号 2 应标注部分 429：${JSON.stringify(list.accounts.two.tags)}`);
      assert.ok(list.accounts.two.tags.includes('积分已用完'), `${label} 账号 2 应标注积分已用完：${JSON.stringify(list.accounts.two.tags)}`);
      assert.ok(list.accounts.two.quotaText.includes(EXPECTED_QUOTA_TEXT), `${label} 账号 2 应保留 0 积分 · 剩 5h 35m 倒计时：${list.accounts.two.quotaText}`);
      assert.equal(list.accounts.two.quotaWhiteSpace, 'nowrap', `${label} 账号 2 倒计时副文案应为单行不折行`);
      assert.ok(list.accounts.two.quotaClientRects <= 1, `${label} 账号 2 倒计时副文案折成多行：${list.accounts.two.quotaClientRects}`);
      assert.ok(list.accounts.two.row2Height <= (list.accounts.two.quotaLineHeight || 14) * 1.5 + 1.5,
        `${label} 账号 2 第二行被撑高：row2=${list.accounts.two.row2Height} lineHeight=${list.accounts.two.quotaLineHeight}`);
      assert.ok(!list.accounts.two.text.includes('整号 429'), `${label} 账号 2 叠加态不得误标整号 429`);

      assert.ok(list.accounts.three, `${label} 缺少账号 3 卡片`);
      assert.ok(list.accounts.three.classes.includes('is-partial'), `${label} 账号 3 含 __credits__ 桶应保持琥珀色 is-partial：${list.accounts.three.className}`);
      assert.ok(!list.accounts.three.classes.includes('is-critical'), `${label} 账号 3 不应被 __credits__ 桶带成 is-critical`);
      assert.ok(list.accounts.three.tags.includes('部分 429'), `${label} 账号 3 应标注部分 429`);
      assert.ok(!list.accounts.three.text.includes('整号 429'), `${label} 账号 3 不应误标整号 429`);
      assert.match(list.accounts.three.quotaText, /206 积分 · 其余可用/, `${label} 账号 3 副文案应显示 206 积分 · 其余可用：${list.accounts.three.quotaText}`);

      assert.ok(list.accounts.four, `${label} 缺少账号 4 健康卡片`);
      assert.ok(!list.accounts.four.classes.includes('is-critical') && !list.accounts.four.classes.includes('is-partial'),
        `${label} 账号 4 健康待命号不应带异常态：${list.accounts.four.className}`);
      assert.ok(!/429|已用完/.test(list.accounts.four.text), `${label} 账号 4 不应展示 429 或已用完：${list.accounts.four.text}`);
      assert.ok(list.accounts.four.classes.includes('is-idle'), `${label} 账号 4 应为健康待命态：${list.accounts.four.className}`);
      assert.ok(list.accounts.four.text.includes('待命'), `${label} 账号 4 应显示待命文案：${list.accounts.four.text}`);

      assert.equal(list.hits.length, 3, `${label} 顶部应命中 2 枚状态胶囊与 1 个刷新按钮`);
      for (const hit of list.hits) {
        assert.ok(hit.rect.width > 0 && hit.rect.height > 0, `${label} ${hit.selector} 尺寸异常：${JSON.stringify(hit.rect)}`);
        assert.ok(hit.hit, `${label} ${hit.selector} 中心点被遮挡或不可点击：${JSON.stringify(hit)}`);
      }

      const listShot = await capture(viewport.listShot);
      assert.ok(listShot.endsWith(viewport.listShot));

      if (viewport.detailShot) {
        await evaluate(`document.querySelector('[data-usage-select="account:workbuddy_intl:${ACCOUNT_IDS.exhaustedPartial}"]').click(); true`);
        await until(() => evaluate(`(() => {
          const drawer = document.querySelector('[data-usage-mobile-drawer]');
          const body = document.querySelector('.usage-mobile-sheet-body');
          return Boolean(drawer?.classList.contains('is-open') && body && body.textContent.includes('积分耗尽叠加号'));
        })()`), `${label} 叠加态账号详情抽屉展开`);
        await wait(360);
        const detail = await evaluate(`(() => {
          const drawer = document.querySelector('[data-usage-mobile-drawer]');
          const body = document.querySelector('.usage-mobile-sheet-body');
          const sheet = document.querySelector('.usage-mobile-sheet');
          const text = (body?.textContent || '').replace(/\\s+/g, ' ').trim();
          const rect = sheet?.getBoundingClientRect();
          return {
            innerWidth: window.innerWidth,
            scrollWidth: document.documentElement.scrollWidth,
            bodyScrollWidth: body?.scrollWidth || 0,
            bodyClientWidth: body?.clientWidth || 0,
            drawerOpen: Boolean(drawer?.classList.contains('is-open')),
            drawerHidden: drawer?.getAttribute('aria-hidden'),
            sheetRect: rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height } : null,
            text,
          };
        })()`);
        assert.equal(detail.drawerOpen, true, `${label} 详情抽屉未展开`);
        assert.equal(detail.drawerHidden, 'false', `${label} 详情抽屉 aria-hidden 应为 false`);
        assertNoHorizontalOverflow(detail, `${label} 详情态`);
        assert.ok(detail.bodyScrollWidth <= detail.bodyClientWidth + 1,
          `${label} 详情态主体横向溢出：${detail.bodyScrollWidth}>${detail.bodyClientWidth}`);
        assert.ok(detail.sheetRect && detail.sheetRect.left >= -1 && detail.sheetRect.right <= detail.innerWidth + 1,
          `${label} 详情抽屉超出视口：${JSON.stringify(detail.sheetRect)}`);
        assert.match(detail.text, /部分模型 429/, `${label} 叠加态详情应展示部分模型 429`);
        assert.match(detail.text, /积分已用完/, `${label} 叠加态详情应展示积分已用完`);
        assert.match(detail.text, /剩 5h 35m/, `${label} 叠加态详情应保留倒计时 剩 5h 35m`);
        assert.ok(!/整号 429/.test(detail.text), `${label} 叠加态详情不应误标整号 429`);
        const detailShot = await capture(viewport.detailShot);
        assert.ok(detailShot.endsWith(viewport.detailShot));
      }

      const uncaught = await evaluate('window.__uncaughtErrors || []');
      assert.deepEqual(uncaught, [], `${label} 捕获页面未处理异常：${uncaught.join(' | ')}`);
      assert.deepEqual(pageErrors, [], `${label} 捕获 pageerror：${pageErrors.join(' | ')}`);
      assert.deepEqual(consoleErrors, [], `${label} 捕获 console.error：${consoleErrors.join(' | ')}`);
      console.log(`通过：${label} 零横向溢出、状态胶囊双计数、账号 1/2/3/4 关键态、胶囊与刷新按钮命中、零控制台报错`);
    }

    await call('Target.disposeBrowserContext', { browserContextId });
    console.log(`四端真机验收全部通过，截图已归档至 ${shotDir}`);
  } catch (error) {
    failure = error;
  } finally {
    // 清理步骤彼此独立隔离，任一步失败都不阻断后续清理，确保零孤儿进程与零监听端口。
    try {
      if (cdp && cdp.readyState !== WebSocket.CLOSED) cdp.close();
    } catch (error) {
      cleanupErrors.push('关闭 CDP 失败：' + error.message);
    }
    try {
      if (browser?.pid) {
        try { process.kill(-browser.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
        if (browser.exitCode === null && browser.signalCode === null) browser.kill('SIGKILL');
        if (browserExitPromise) {
          await new Promise(resolve => {
            const timer = setTimeout(resolve, 2500);
            browserExitPromise.then(() => { clearTimeout(timer); resolve(); });
          });
        }
      }
    } catch (error) {
      cleanupErrors.push('终止 Chromium 失败：' + error.message);
    }
    try {
      for (const socket of sockets) {
        try { socket.destroy(); } catch (_) { /* 已断开 */ }
      }
      sockets.clear();
    } catch (error) {
      cleanupErrors.push('销毁 WebSocket 失败：' + error.message);
    }
    try {
      if (server) {
        await new Promise(resolve => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(done, 1500);
          try {
            server.close(done);
            server.closeAllConnections?.();
          } catch (_) {
            done();
          }
        });
      }
    } catch (error) {
      cleanupErrors.push('关闭 HTTP 服务失败：' + error.message);
    }
    try {
      if (tmpProfileDir) fs.rmSync(tmpProfileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      cleanupErrors.push('清理临时 profile 失败：' + error.message);
    }
  }
  if (failure) throw failure;
  if (cleanupErrors.length) throw new Error('资源清理未完全成功：' + cleanupErrors.join('；'));
}

runBrowserQa().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
