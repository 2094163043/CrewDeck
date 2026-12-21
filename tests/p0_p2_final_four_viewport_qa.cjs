'use strict';
// P0~P2 最终收口四端真实 Chromium 几何与截图验收。
// 本地最小无鉴权 mock 服务托管真实 static/index.html、static/app.js、static/app.css；
// 覆盖桌面 1440x900、iPad 横屏 1024x768、iPad 竖屏 768x1024、手机 390x844。
// 全程 try/finally 清理浏览器、HTTP 服务与临时 profile，外部以 timeout 180 包裹运行。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const staticRoot = path.join(root, 'static');
const qaDir = path.join(root, 'backups/audit-p0-p2-20261221/qa');

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function findBrowser() {
  return [
    process.env.CHROMIUM_BIN,
    process.env.TAILAI_CHROMIUM,
    '/tmp/chromium',
    '/data/apps/crewdeck-hub/bin/chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].find(file => file && fsSync.existsSync(file));
}

function sendWs(socket, data) {
  const body = Buffer.from(JSON.stringify(data));
  const head = body.length < 126
    ? Buffer.from([129, body.length])
    : Buffer.from([129, 126, body.length >> 8, body.length & 255]);
  socket.write(Buffer.concat([head, body]));
}

function closeFrame(code) {
  return Buffer.from([136, 2, code >> 8, code & 255]);
}

async function until(fn, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(35);
  }
  throw lastError || new Error('等待超时：' + label);
}

function createFixture() {
  const engines = [
    {
      id: 'agy', name: 'AGY (Gemini)', logged_in: true, installed: true,
      default_model: 'gemini-4-carbon-high',
      preset_models: [
        { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
        { id: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)' },
        { id: 'gemini-4-pro-high', label: 'Gemini 4 Pro (High)' },
      ],
      efforts: ['', 'low', 'high'],
    },
    {
      id: 'codex', name: 'Codex', logged_in: true, installed: true,
      default_model: 'gpt-5.4',
      preset_models: [
        { id: 'gpt-5.4', label: 'GPT-5.4' },
        { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini' },
      ],
      efforts: ['', 'low', 'medium', 'high'],
    },
  ];
  const engineAccounts = {
    agy: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
    codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
  };
  const exits = [
    { id: 'auto', name: '智能分流', short_name: '智能分流', probe: { ok: true, ip: '127.0.0.1', loc: 'SG', latency_ms: 12 } },
    { id: 'oracle_sg', name: '新加坡直连', short_name: '新加坡直连', mode: 'direct', probe: { ok: true, ip: '127.0.0.1', loc: 'SG', latency_ms: 18 } },
  ];
  const uiPrefs = {
    selected_engine: 'agy',
    selected_model: 'gemini-4-carbon-high',
    selected_effort: '',
    selected_exit: 'auto',
    show_unauth_engines: false,
    engine_models: {
      agy: { model: 'gemini-4-carbon-high', effort: '' },
      codex: { model: 'gpt-5.4', effort: 'high' },
    },
    sidebar_folders: ['/workspace/demo'],
    collapsed_folders: [],
  };
  return { engines, engineAccounts, exits, uiPrefs, tid: 'qa-empty-thread' };
}

async function main() {
  const bin = findBrowser();
  assert.ok(bin, '未找到 Chromium 可执行文件');
  await fs.mkdir(qaDir, { recursive: true });

  const html = await fs.readFile(path.join(staticRoot, 'index.html'), 'utf8');
  const appJs = await fs.readFile(path.join(staticRoot, 'app.js'));
  const appCss = await fs.readFile(path.join(staticRoot, 'app.css'));
  assert.ok(html.includes('/static/app.js?v='), 'index.html 未引用真实 app.js');
  assert.ok(html.includes('/static/app.css?v='), 'index.html 未引用真实 app.css');

  const state = createFixture();
  const sockets = new Set();
  let browser = null;
  let cdp = null;
  let profile = null;
  let server = null;

  server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const json = (body, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
      if (url.pathname === '/favicon.ico') return res.writeHead(204).end();
      if (url.pathname === '/api/auth/status') {
        return json({ access_mode: 'private', auth_required: false, has_password: false, has_passcode: false, unlocked: true, admin_node_bypass: false, username: '', can_disable_password: true, min_password_len: 8, retry_after: 0 });
      }
      if (url.pathname === '/api/bootstrap') {
        return json({
          ok: true, app_title: 'TailAI', auth_required: false, authenticated: true, tailnet_only: true,
          default_workspace: '/workspace/demo',
          workspaces: [{ name: '默认远程 Agent', path: '/workspace/demo' }],
          exits: state.exits,
          engines: state.engines,
          engine_accounts: state.engineAccounts,
          custom_providers: [],
          threads: [],
          pc_hosts: [], pc_sessions_deferred: true, ui_prefs: state.uiPrefs, active_runs: [], context_windows: {},
          engine_ui_meta: {}, discovered_engines: [], installed_discovered_clis: [], gateway_bindings: [],
          gateway_model_efforts: {}, default_account_meta: {}, dots_enabled: false, dots_summary: {},
          slash_capabilities: {}, model_pricing: {}, model_metadata_overrides: {}, local_gateways: [],
          gateway_plugin_config: {}, custom_exits: {}, remote_quota_presets: [], provider_presets: [],
          local_title_models: [], admin_panel_url: '', workbench_customization: {}, native_orchestrator: {},
          subagent_runtime_defaults: {}, subagent_runtime_limits: {}, timezone: { tz: 'Asia/Shanghai', offset_min: 480 },
        });
      }
      if (url.pathname === '/api/threads') return json({ threads: [], threads_version: 'qa-v1' });
      if (url.pathname === '/api/ui-prefs') {
        if (req.method === 'POST') {
          let raw = '';
          for await (const chunk of req) raw += chunk;
          try { Object.assign(state.uiPrefs, JSON.parse(raw || '{}')); } catch {}
          return json({ ok: true, ui_prefs: state.uiPrefs });
        }
        return json({ ui_prefs: state.uiPrefs });
      }
      if (url.pathname === '/api/inbox') return json({ ok: true, items: [], unread_count: 0 });
      if (url.pathname === '/api/dots/overview') return json({ ok: true, tasks: [], recent_runs: [] });
      if (url.pathname === '/api/usage') return json({ ok: true, quotas: [], analytics: { days: 7, totals: {}, daily: [], by_engine: [], by_model: [], recent_calls: [] } });
      if (url.pathname === '/api/usage/summary') return json({ ok: true, quotas: [], analytics: { days: 7, totals: {}, daily: [], by_engine: [], by_model: [], recent_calls: [] } });
      if (url.pathname === '/api/pty/sessions') return json({ ok: true, sessions: [] });
      if (url.pathname === '/api/skills') return json({ ok: true, skills: [] });
      if (url.pathname.startsWith('/api/')) return json({ ok: true });
      if (url.pathname === '/sw.js') {
        const sw = await fs.readFile(path.join(staticRoot, 'sw.js'));
        return res.writeHead(200, { 'Content-Type': mime['.js'], 'Cache-Control': 'no-store' }).end(sw);
      }
      if (url.pathname === '/manifest.webmanifest') {
        const manifest = await fs.readFile(path.join(staticRoot, 'manifest.webmanifest')).catch(() => null);
        if (manifest) return res.writeHead(200, { 'Content-Type': mime['.webmanifest'] }).end(manifest);
      }
      if (url.pathname === '/') return res.writeHead(200, { 'Content-Type': mime['.html'] }).end(html);
      if (url.pathname.startsWith('/static/')) {
        const file = path.resolve(staticRoot, '.' + url.pathname.slice('/static'.length));
        if (file.startsWith(staticRoot + path.sep)) {
          try {
            const bytes = await fs.readFile(file);
            return res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' }).end(bytes);
          } catch {}
        }
      }
      res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"detail":"Not Found"}');
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: String(error && error.message || error) }));
    }
  });

  server.on('upgrade', (req, socket) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (!['/ws/events', `/ws/threads/${state.tid}`].includes(pathname)) return socket.destroy();
    const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    socket.on('data', (data) => { if ((data[0] & 15) === 8 && !socket.writableEnded) socket.end(closeFrame(1000)); });
    if (pathname === '/ws/events') return sendWs(socket, { type: 'events_snapshot', threads: [], context_windows: {} });
    sendWs(socket, { type: 'snapshot', thread: null, messages: [], queued_prompts: [] });
  });

  const report = {
    ok: false,
    generatedAt: new Date().toISOString(),
    artifacts: {
      indexHtml: 'static/index.html',
      appJsSha256: createHash('sha256').update(appJs).digest('hex'),
      appCssSha256: createHash('sha256').update(appCss).digest('hex'),
      appJsBytes: appJs.length,
      appCssBytes: appCss.length,
    },
    viewports: [],
    consoleErrors: [],
    pageErrors: [],
  };

  try {
    profile = await fs.mkdtemp(path.join(os.tmpdir(), 'p0p2-final-qa-'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;

    browser = spawn(bin, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--disable-breakpad', '--disable-crash-reporter',
      '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: 'ignore', detached: true });
    await once(browser, 'spawn');

    const [port, devtoolsPath] = await until(async () => {
      const raw = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null);
      if (!raw) return null;
      const lines = raw.trim().split('\n');
      return lines.length >= 2 ? lines : null;
    }, 'Chromium 调试端口');
    cdp = new WebSocket(`ws://127.0.0.1:${port}${devtoolsPath}`);
    await once(cdp, 'open');

    let seq = 0;
    const pending = new Map();
    const sessionListeners = new Map();
    cdp.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id) pending.get(msg.id)?.(msg);
      else if (msg.sessionId && sessionListeners.has(msg.sessionId)) sessionListeners.get(msg.sessionId)(msg);
    });
    const dev = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP 超时：' + method)); }, 15000);
      pending.set(id, (resp) => {
        clearTimeout(timer); pending.delete(id);
        if (resp.error) reject(new Error(method + ': ' + resp.error.message));
        else resolve(resp.result);
      });
      cdp.send(JSON.stringify({ id, method, params, sessionId }));
    });

    const viewports = [
      { label: 'desktop-1440x900', width: 1440, height: 900, mobile: false, touch: false, file: 'desktop-1440x900.png' },
      { label: 'ipad-landscape-1024x768', width: 1024, height: 768, mobile: false, touch: true, file: 'ipad-landscape-1024x768.png' },
      { label: 'ipad-portrait-768x1024', width: 768, height: 1024, mobile: true, touch: true, file: 'ipad-portrait-768x1024.png' },
      { label: 'mobile-390x844', width: 390, height: 844, mobile: true, touch: true, file: 'mobile-390x844.png' },
    ];

    for (const vp of viewports) {
      const { browserContextId } = await dev('Target.createBrowserContext');
      const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
      const consoleErrors = [];
      const pageErrors = [];
      let sessionId = null;
      try {
        ({ sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true }));
        sessionListeners.set(sessionId, (evt) => {
          if (evt.method === 'Runtime.exceptionThrown') {
            const d = evt.params?.exceptionDetails;
            pageErrors.push(d?.exception?.description || d?.text || 'RuntimeException');
          }
          if (evt.method === 'Runtime.consoleAPICalled' && evt.params.type === 'error') {
            consoleErrors.push(evt.params.args.map(a => a.value ?? a.description ?? '').join(' '));
          }
          if (evt.method === 'Log.entryAdded' && evt.params?.entry?.level === 'error') {
            const entry = evt.params.entry;
            consoleErrors.push(`${entry.source || 'log'}: ${entry.text || ''}${entry.url ? ' (' + entry.url + ')' : ''}`);
          }
        });
        const session = (method, params) => dev(method, params, sessionId);
        const evaluate = async (expression) => {
          const result = await session('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
          if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
          return result.result.value;
        };
        await session('Runtime.enable');
        await session('Page.enable');
        await session('Log.enable');
        await session('Page.addScriptToEvaluateOnNewDocument', {
          source: `
            try {
              localStorage.setItem('tailai:onboarding:v1', JSON.stringify({ status: 'skipped', ts: Date.now() }));
              localStorage.setItem('tailai_theme', 'light');
            } catch (_) {}
            window.__qaUncaught = [];
            window.addEventListener('error', e => window.__qaUncaught.push(e.message || String(e)));
            window.addEventListener('unhandledrejection', e => window.__qaUncaught.push(String(e.reason || e)));
          `,
        });
        await session('Emulation.setDeviceMetricsOverride', {
          width: vp.width, height: vp.height, deviceScaleFactor: vp.touch ? 2 : 1, mobile: vp.mobile,
        });
        await session('Emulation.setTouchEmulationEnabled', { enabled: vp.touch, maxTouchPoints: vp.touch ? 5 : 1 });
        await session('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
        await session('Page.navigate', { url: origin + '/' });
        await until(() => evaluate("(document.querySelector('#workspaceName')?.textContent || '').includes('默认远程 Agent') && document.querySelector('#mainStage')?.classList.contains('is-empty')"), vp.label + ' 空白首屏就绪');
        await delay(260);

        const base = await evaluate(`(() => {
          const prompt = document.getElementById('promptInput');
          const hero = document.getElementById('emptyHero');
          const island = document.querySelector('.composer-island');
          const hr = hero ? hero.getBoundingClientRect() : null;
          const ir = island ? island.getBoundingClientRect() : null;
          return {
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            promptFontSize: parseFloat(getComputedStyle(prompt).fontSize),
            emptyHeroVisible: Boolean(hr && hr.width > 0 && hr.height > 0),
            heroRect: hr ? { left: hr.left, top: hr.top, right: hr.right, bottom: hr.bottom, width: hr.width, height: hr.height } : null,
            islandRect: ir ? { left: ir.left, top: ir.top, right: ir.right, bottom: ir.bottom, width: ir.width, height: ir.height } : null,
            onboardingHidden: document.getElementById('onboardingOverlay')?.hidden !== false,
            lockHidden: document.getElementById('lockOverlay')?.hidden !== false,
          };
        })()`);
        assert.equal(base.emptyHeroVisible, true, `${vp.label} #emptyHero 应可见`);
        assert.ok(base.scrollWidth <= base.innerWidth, `${vp.label} 横向溢出：${base.scrollWidth} > ${base.innerWidth}`);
        if (vp.touch) {
          assert.ok(base.promptFontSize >= 16, `${vp.label} 触控端输入框字号应 >= 16px，实际 ${base.promptFontSize}px`);
        }

        // 1) 选模浮层：空会话点开不遮挡 #emptyHero，且按钮中心点 elementFromPoint 命中自身。
        await evaluate("document.querySelector('#modelChipBtn').click()");
        await until(() => evaluate("!document.querySelector('#modelPopover').hidden"), vp.label + ' 选模浮层打开');
        await delay(220);
        const modelMetrics = await evaluate(`(() => {
          const pop = document.getElementById('modelPopover');
          const hero = document.getElementById('emptyHero');
          const island = document.querySelector('.composer-island');
          const pr = pop.getBoundingClientRect();
          const hr = hero.getBoundingClientRect();
          const ir = island.getBoundingClientRect();
          const pickBtn = () => {
            const sels = [
              '#modelPopover .model-role-tabs > button[aria-selected="true"]',
              '#modelPopover .model-tabs button[aria-pressed="true"]',
              '#modelPopover .mode-segments button[aria-pressed="true"]',
              '#modelPopover .model-depth-bar button[aria-pressed="true"]',
              '#modelPopover button',
            ];
            for (const sel of sels) {
              for (const el of pop.querySelectorAll(sel)) {
                const r = el.getBoundingClientRect();
                if (r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight) return el;
              }
            }
            return null;
          };
          const btn = pickBtn();
          let hit = null, hitInfo = null;
          if (btn) {
            const r = btn.getBoundingClientRect();
            const x = r.left + r.width / 2, y = r.top + r.height / 2;
            hit = document.elementFromPoint(x, y);
            hitInfo = {
              x, y,
              ok: Boolean(hit && (hit === btn || btn.contains(hit))),
              tag: hit ? hit.tagName + (hit.id ? '#' + hit.id : '') : null,
              btnRect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
              btnText: (btn.textContent || '').trim().slice(0, 40),
            };
          }
          const overlapsHero = !(pr.right <= hr.left || pr.left >= hr.right || pr.bottom <= hr.top || pr.top >= hr.bottom);
          return {
            visible: !pop.hidden,
            rect: { left: pr.left, top: pr.top, right: pr.right, bottom: pr.bottom, width: pr.width, height: pr.height },
            dir: pop.getAttribute('data-placement-dir') || '',
            mobileSheet: pop.classList.contains('is-mobile-sheet'),
            islandRect: { left: ir.left, top: ir.top, right: ir.right, bottom: ir.bottom },
            heroRect: { left: hr.left, top: hr.top, right: hr.right, bottom: hr.bottom },
            overlapsHero,
            inViewport: pr.left >= -0.5 && pr.right <= window.innerWidth + 0.5 && pr.top >= -0.5 && pr.bottom <= window.innerHeight + 0.5,
            buttonHit: hitInfo,
          };
        })()`);
        assert.equal(modelMetrics.visible, true, `${vp.label} 选模浮层应可见`);
        assert.equal(modelMetrics.overlapsHero, false, `${vp.label} 选模浮层遮挡了 #emptyHero：${JSON.stringify({ pop: modelMetrics.rect, hero: modelMetrics.heroRect })}`);
        assert.equal(modelMetrics.inViewport, true, `${vp.label} 选模浮层超出视口：${JSON.stringify(modelMetrics.rect)}`);
        assert.ok(modelMetrics.buttonHit && modelMetrics.buttonHit.ok, `${vp.label} 选模浮层按钮中心点未命中自身：${JSON.stringify(modelMetrics.buttonHit)}`);
        await session('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await session('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await until(() => evaluate("document.getElementById('modelPopover').hidden"), vp.label + ' 选模浮层关闭');
        await delay(120);

        // 2) 输入岛弹层（/ 斜杠命令菜单）：不遮挡 #emptyHero，首项按钮中心点命中自身。
        await evaluate(`(() => {
          const el = document.getElementById('promptInput');
          el.focus();
          el.value = '/';
          el.setSelectionRange(1, 1);
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '/' }));
        })()`);
        await until(() => evaluate("(() => { const s = document.getElementById('composerSuggest'); const m = document.getElementById('slashMenu'); return s && m && !s.hidden && !m.hidden && m.querySelectorAll('[data-slash]').length > 0; })()"), vp.label + ' 斜杠菜单展开');
        await delay(200);
        const slashMetrics = await evaluate(`(() => {
          const suggest = document.getElementById('composerSuggest');
          const menu = document.getElementById('slashMenu');
          const hero = document.getElementById('emptyHero');
          const sr = suggest.getBoundingClientRect();
          const mr = menu.getBoundingClientRect();
          const hr = hero.getBoundingClientRect();
          const btn = menu.querySelector('[data-slash]');
          const br = btn ? btn.getBoundingClientRect() : null;
          let hitInfo = null;
          if (btn) {
            const x = br.left + br.width / 2, y = br.top + br.height / 2;
            const hit = document.elementFromPoint(x, y);
            hitInfo = {
              x, y,
              ok: Boolean(hit && (hit === btn || btn.contains(hit))),
              tag: hit ? hit.tagName + (hit.id ? '#' + hit.id : '') : null,
              btnRect: { left: br.left, top: br.top, right: br.right, bottom: br.bottom },
            };
          }
          const overlapsHero = !(sr.right <= hr.left || sr.left >= hr.right || sr.bottom <= hr.top || sr.top >= hr.bottom);
          return {
            visible: !suggest.hidden && !menu.hidden,
            itemCount: menu.querySelectorAll('[data-slash]').length,
            rect: { left: sr.left, top: sr.top, right: sr.right, bottom: sr.bottom, width: sr.width, height: sr.height },
            heroRect: { left: hr.left, top: hr.top, right: hr.right, bottom: hr.bottom },
            overlapsHero,
            inViewport: sr.left >= -0.5 && sr.top >= -0.5 && sr.right <= window.innerWidth + 0.5 && sr.bottom <= window.innerHeight + 0.5,
            buttonHit: hitInfo,
          };
        })()`);
        assert.equal(slashMetrics.visible, true, `${vp.label} 斜杠菜单应可见`);
        assert.equal(slashMetrics.overlapsHero, false, `${vp.label} 斜杠菜单遮挡了 #emptyHero：${JSON.stringify({ menu: slashMetrics.rect, hero: slashMetrics.heroRect })}`);
        assert.equal(slashMetrics.inViewport, true, `${vp.label} 斜杠菜单超出视口：${JSON.stringify(slashMetrics.rect)}`);
        assert.ok(slashMetrics.buttonHit && slashMetrics.buttonHit.ok, `${vp.label} 斜杠菜单首项中心点未命中自身：${JSON.stringify(slashMetrics.buttonHit)}`);
        await evaluate(`(() => {
          const el = document.getElementById('promptInput');
          el.value = '';
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
          el.blur();
        })()`);
        await delay(120);
        await session('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await session('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await until(() => evaluate("document.getElementById('composerSuggest').hidden && document.getElementById('slashMenu').hidden"), vp.label + ' 斜杠菜单关闭');
        await delay(120);

        const finalMetrics = await evaluate(`(() => {
          const prompt = document.getElementById('promptInput');
          return {
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            promptFontSize: parseFloat(getComputedStyle(prompt).fontSize),
            uncaught: Array.isArray(window.__qaUncaught) ? window.__qaUncaught.slice() : [],
          };
        })()`);
        assert.ok(finalMetrics.scrollWidth <= finalMetrics.innerWidth, `${vp.label} 关闭弹层后横向溢出：${finalMetrics.scrollWidth} > ${finalMetrics.innerWidth}`);
        assert.deepEqual(finalMetrics.uncaught, [], `${vp.label} 页面存在未捕获异常：${finalMetrics.uncaught.join(' | ')}`);

        const shot = await session('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, fromSurface: true });
        const shotPath = path.join(qaDir, vp.file);
        const bytes = Buffer.from(shot.data, 'base64');
        await fs.writeFile(shotPath, bytes);
        assert.ok(bytes.length > 5000, `${vp.label} 截图无效（${bytes.length}B）`);

        assert.deepEqual(consoleErrors, [], `${vp.label} 存在 console.error：${consoleErrors.join(' | ')}`);
        assert.deepEqual(pageErrors, [], `${vp.label} 存在 pageerror：${pageErrors.join(' | ')}`);

        report.viewports.push({
          label: vp.label,
          file: vp.file,
          screenshot: shotPath,
          viewport: { width: vp.width, height: vp.height, mobile: vp.mobile, touch: vp.touch },
          scrollWidth: finalMetrics.scrollWidth,
          innerWidth: finalMetrics.innerWidth,
          zeroHorizontalOverflow: finalMetrics.scrollWidth <= finalMetrics.innerWidth,
          consoleErrors: consoleErrors.length,
          pageErrors: pageErrors.length,
          promptFontSize: finalMetrics.promptFontSize,
          touchFontSizeOk: vp.touch ? finalMetrics.promptFontSize >= 16 : true,
          modelPopover: {
            visible: modelMetrics.visible,
            dir: modelMetrics.dir,
            mobileSheet: modelMetrics.mobileSheet,
            overlapsEmptyHero: modelMetrics.overlapsHero,
            inViewport: modelMetrics.inViewport,
            buttonHitOk: modelMetrics.buttonHit.ok,
            buttonTag: modelMetrics.buttonHit.tag,
            rect: modelMetrics.rect,
            heroRect: modelMetrics.heroRect,
          },
          slashPopover: {
            visible: slashMetrics.visible,
            itemCount: slashMetrics.itemCount,
            overlapsEmptyHero: slashMetrics.overlapsHero,
            inViewport: slashMetrics.inViewport,
            buttonHitOk: slashMetrics.buttonHit.ok,
            rect: slashMetrics.rect,
            heroRect: slashMetrics.heroRect,
          },
          screenshotBytes: bytes.length,
        });
      } finally {
        try { if (sessionId) await dev('Target.closeTarget', { targetId }); } catch (_) {}
        try { await dev('Target.disposeBrowserContext', { browserContextId }); } catch (_) {}
        sessionListeners.delete(sessionId);
      }
    }

    report.ok = report.viewports.length === 4 && report.viewports.every(v =>
      v.zeroHorizontalOverflow && v.consoleErrors === 0 && v.pageErrors === 0 && v.touchFontSizeOk
      && v.modelPopover.buttonHitOk && !v.modelPopover.overlapsEmptyHero
      && v.slashPopover.buttonHitOk && !v.slashPopover.overlapsEmptyHero);
    report.consoleErrors = report.viewports.reduce((sum, v) => sum + v.consoleErrors, 0);
    report.pageErrors = report.viewports.reduce((sum, v) => sum + v.pageErrors, 0);
    assert.equal(report.ok, true, '四端 QA 存在未通过项：' + JSON.stringify(report.viewports));
    await fs.writeFile(path.join(qaDir, 'qa-report.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    try { cdp?.close(); } catch (_) {}
    try {
      if (browser && browser.pid) {
        try { process.kill(-browser.pid, 'SIGTERM'); } catch (_) {}
        await Promise.race([once(browser, 'exit').catch(() => {}), delay(1500)]);
        if (browser.exitCode === null) {
          try { process.kill(-browser.pid, 'SIGKILL'); } catch (_) {}
          try { browser.kill('SIGKILL'); } catch (_) {}
        }
      }
    } catch (_) {}
    for (const sock of [...sockets]) {
      try { sock.destroy(); } catch (_) {}
    }
    if (server) {
      try { server.closeAllConnections?.(); } catch (_) {}
      await new Promise(resolve => server.close(() => resolve()));
    }
    if (profile) {
      try { await fs.rm(profile, { recursive: true, force: true, maxRetries: 3 }); } catch (_) {}
    }
  }
}

main().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
