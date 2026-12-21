'use strict';

// 本机导入会话按需只读取件界面四端双主题真实浏览器验收：仅使用 Node 内置模块、本地接口桩与 Chromium CDP。
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: pause} = require('node:timers/promises');

const ROOT = path.resolve(__dirname, '..');
const STATIC_DIR = path.join(ROOT, 'static');
const CHROMIUM = process.env.CHROMIUM_BIN || '/tmp/chromium';
const SHOT_DIR = (process.env.PLF_SHOT_DIR || '/tmp/pc-local-files-verify').trim();
const THREAD_IMPORTED = '84be149575a1';
const THREAD_UPGRADE = 'a2b3c4d5e6f7';
const THREAD_NORMAL = 'c3d4e5f6a7b8';
const WORKSPACE = '/data/apps/tail-ai-hub/workspaces/default';
const ARTIFACT_NAME = '专家标书评审质询准备手册.md';
const ARTIFACT_TEXT = [
  '# 专家标书评审质询准备手册',
  '',
  '## 一、开场要点',
  '- 确认投标文件完整性',
  '- 核对交货周期与质保条款',
  '',
  '## 二、常见质询',
  '1. 请说明时间间隔测量仪的标定依据',
  '2. 请补充售后响应时限承诺',
  '',
].join('\n');
const REFERENCED_PATH = '时间间隔测量仪.pdf';
const QUOTA = {
  max_total_bytes: 512 * 1024 * 1024,
  max_file_bytes: 20 * 1024 * 1024,
  ttl_days: 7,
};
const VIEWPORTS = [
  {label: '桌面宽屏深色', width: 1440, height: 900, theme: 'dark', touch: false},
  {label: '桌面宽屏浅色', width: 1440, height: 900, theme: 'light', touch: false},
  {label: '桌面临界深色', width: 1180, height: 820, theme: 'dark', touch: false},
  {label: '桌面临界浅色', width: 1180, height: 820, theme: 'light', touch: false},
  {label: 'iPad 竖屏深色', width: 820, height: 1180, theme: 'dark', touch: true},
  {label: 'iPad 竖屏浅色', width: 820, height: 1180, theme: 'light', touch: true},
  {label: '手机窄屏深色', width: 390, height: 844, theme: 'dark', touch: true},
  {label: '手机窄屏浅色', width: 390, height: 844, theme: 'light', touch: true},
];

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json; charset=utf-8',
};

const clone = value => JSON.parse(JSON.stringify(value));

function makeThread(id, title, overrides = {}) {
  return {
    id,
    title,
    workspace_dir: WORKSPACE,
    pinned: 0,
    running: 0,
    compacting: false,
    queued_count: 0,
    unread_done: 0,
    last_status: 'done',
    last_started_at: 1796802000,
    last_done_at: 1796802600,
    created_at: 1796801900,
    updated_at: 1796803000,
    preferred_engine: 'codex',
    preferred_model: 'gpt-5-codex',
    preferred_effort: 'medium',
    preferred_exit: 'auto',
    permission_mode: 'auto',
    awaiting_input: false,
    pending_question: null,
    pending_question_count: 0,
    pending_question_mode: null,
    ...overrides,
  };
}

function makeMessages(threadId) {
  return [
    {
      id: 1,
      thread_id: threadId,
      role: 'user',
      engine: 'codex',
      model: 'gpt-5-codex',
      content: '请结合随行手册和本机测量仪资料准备专家质询。',
      status: 'done',
      created_at: 1796802100,
    },
    {
      id: 2,
      thread_id: threadId,
      role: 'assistant',
      engine: 'codex',
      model: 'gpt-5-codex',
      content: '已读取随行手册，等待按需拉取本机引用文件。',
      status: 'done',
      thinking: '',
      tool_events: [],
      created_at: 1796802200,
    },
  ];
}

function makeCapsule(threadId, mode) {
  if (mode === 'normal') return {ok: true, has_capsule: false};
  const upgrade = mode === 'upgrade';
  return {
    ok: true,
    has_capsule: true,
    thread_id: threadId,
    pc_session_id: `pc-${threadId}`,
    source_workspace_name: '标书评审项目',
    host_label: '评审工作站',
    host_online: true,
    ws_connected: true,
    can_fetch_files: !upgrade,
    agent_upgrade_needed: upgrade,
    artifacts_meta: [{name: ARTIFACT_NAME, bytes: Buffer.byteLength(ARTIFACT_TEXT, 'utf8'), mtime: 1796801000}],
    artifacts_omitted: 0,
    referenced_files: [
      {path: REFERENCED_PATH, kind: 'pdf', reason: 'binary'},
      {path: 'docs/测试原始记录表.xlsx', kind: 'xlsx', reason: 'binary'},
      {path: 'docs/客户需求澄清纪要.docx', kind: 'docx', reason: 'binary'},
    ],
    pulled_files: [],
    quota: clone(QUOTA),
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      if (!raw) return resolve(null);
      try { resolve(JSON.parse(raw)); } catch { resolve(raw); }
    });
    req.on('error', reject);
  });
}

function fixtureServer() {
  const sockets = new Set();
  const hits = {};
  const requests = [];
  let capsules = {};

  const threads = [
    makeThread(THREAD_IMPORTED, '84be149575a1 标书评审接力'),
    makeThread(THREAD_UPGRADE, '标书评审（待更新取件插件）'),
    makeThread(THREAD_NORMAL, '普通云端会话'),
  ];
  const prefs = {thinking_display: 'auto', auto_translate_thinking: false};
  const hit = key => { hits[key] = (hits[key] || 0) + 1; };
  const json = (res, data, status = 200) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }).end(JSON.stringify(data));

  const resetState = () => {
    capsules = {
      [THREAD_IMPORTED]: makeCapsule(THREAD_IMPORTED, 'imported'),
      [THREAD_UPGRADE]: makeCapsule(THREAD_UPGRADE, 'upgrade'),
      [THREAD_NORMAL]: makeCapsule(THREAD_NORMAL, 'normal'),
    };
  };
  resetState();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/sw.js') {
      return res.writeHead(200, {'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store'}).end('');
    }
    if (pathname === '/api/bootstrap') {
      hit('bootstrap');
      return json(res, {
        threads: clone(threads),
        workspaces: [{path: WORKSPACE, name: 'default'}],
        engines: [
          {id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex'},
        ],
        exits: [],
        context_windows: {},
        engine_accounts: {
          codex: {active: 'default', items: [{id: 'default', name: '默认账号'}]},
        },
        gateway_bindings: {},
        thread_history_enabled: true,
        turn_controls: 1,
        slash_capabilities: {},
        pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
        ui_prefs: {...prefs},
        custom_providers: [],
        native_orchestrator: {},
        model_pricing: {},
      });
    }
    if (pathname === '/api/threads' && req.method === 'GET') {
      hit('threads');
      return json(res, {threads: clone(threads)});
    }
    const detailMatch = pathname.match(/^\/api\/threads\/([^/]+)$/);
    if (detailMatch && req.method === 'GET') {
      const tid = decodeURIComponent(detailMatch[1]);
      const thread = threads.find(item => item.id === tid);
      if (!thread) return json(res, {error: '会话不存在'}, 404);
      hit('threadDetail');
      return json(res, {
        thread: clone(thread),
        messages: makeMessages(tid),
        has_more_messages: false,
        queued_prompts: [],
        version: 'fixture-pc-local-files-v1',
      });
    }
    const capsuleMatch = pathname.match(/^\/api\/threads\/([^/]+)\/pc-capsule$/);
    if (capsuleMatch && req.method === 'GET') {
      const tid = decodeURIComponent(capsuleMatch[1]);
      hit('pcCapsule');
      return json(res, clone(capsules[tid] || {ok: true, has_capsule: false}));
    }
    const artifactMatch = pathname.match(/^\/api\/threads\/([^/]+)\/pc-capsule\/artifacts\/(.+)$/);
    if (artifactMatch && req.method === 'GET') {
      const tid = decodeURIComponent(artifactMatch[1]);
      const name = decodeURIComponent(artifactMatch[2]);
      hit('pcArtifact');
      if (!name || !(capsules[tid]?.artifacts_meta || []).some(item => item.name === name)) {
        return json(res, {detail: '胶囊产物不存在'}, 404);
      }
      return json(res, {
        ok: true,
        thread_id: tid,
        name,
        bytes: Buffer.byteLength(ARTIFACT_TEXT, 'utf8'),
        mtime: 1796801000,
        text: ARTIFACT_TEXT,
        content: ARTIFACT_TEXT,
      });
    }
    const listMatch = pathname.match(/^\/api\/threads\/([^/]+)\/pc-files\/list$/);
    if (listMatch && req.method === 'GET') {
      const tid = decodeURIComponent(listMatch[1]);
      const subpath = (url.searchParams.get('subpath') || '').replace(/\\/g, '/').replace(/^\/+/, '');
      hit('pcList');
      if (tid === THREAD_UPGRADE) {
        return json(res, {
          ok: false,
          code: 'agent_upgrade_required',
          error: '电脑端取件插件需要更新',
        }, 409);
      }
      if (subpath === '资料') {
        return json(res, {
          ok: true,
          thread_id: tid,
          subpath,
          entries: [
            {name: '标定证书.pdf', rel_path: '资料/标定证书.pdf', is_dir: false, size: 524288, mtime: 1796801000},
            {name: '现场照片.png', rel_path: '资料/现场照片.png', is_dir: false, size: 1048576, mtime: 1796801000},
          ],
        });
      }
      return json(res, {
        ok: true,
        thread_id: tid,
        subpath: '',
        entries: [
          {name: '资料', rel_path: '资料', is_dir: true, size: 0, mtime: 1796801000},
          {name: REFERENCED_PATH, rel_path: REFERENCED_PATH, is_dir: false, size: 245760, mtime: 1796801000},
          {name: '实验方案.docx', rel_path: '实验方案.docx', is_dir: false, size: 8192, mtime: 1796801000},
        ],
      });
    }
    const fetchMatch = pathname.match(/^\/api\/threads\/([^/]+)\/pc-files\/fetch$/);
    if (fetchMatch && req.method === 'POST') {
      const tid = decodeURIComponent(fetchMatch[1]);
      const body = await readBody(req);
      requests.push({path: pathname, method: req.method, thread_id: tid, body});
      hit('pcFetch');
      if (tid === THREAD_UPGRADE) {
        return json(res, {
          ok: false,
          code: 'agent_upgrade_required',
          error: '电脑端取件插件需要更新',
        }, 409);
      }
      if (!body || typeof body.rel_path !== 'string' || !body.rel_path.trim()) {
        return json(res, {detail: 'rel_path 不能为空'}, 400);
      }
      // 短暂延迟，便于观察真实网络往返后的原位刷新。
      await pause(120);
      const relPath = body.rel_path.replace(/\\/g, '/').replace(/^\/+/, '');
      const name = relPath.split('/').pop();
      const record = {
        name,
        source_rel_path: relPath,
        upload_rel_path: `tailai-files-${tid}/1-${encodeURIComponent(name)}`,
        preview_url: `/api/threads/${tid}/uploads/tailai-files-${tid}/1-${encodeURIComponent(name)}`,
        size: name === REFERENCED_PATH ? 245760 : 4096,
        mtime: 1796801000,
        fetched_at: Date.now() / 1000,
        cached_on_cloud: true,
      };
      const capsule = capsules[tid];
      if (capsule && capsule.has_capsule) {
        const list = Array.isArray(capsule.pulled_files) ? capsule.pulled_files.slice() : [];
        const index = list.findIndex(item => item.source_rel_path === relPath);
        if (index >= 0) list[index] = record;
        else list.push(record);
        capsule.pulled_files = list;
      }
      return json(res, {
        ok: true,
        reused: false,
        cached_on_cloud: true,
        ...record,
      });
    }
    if (pathname === '/api/ui-prefs') {
      if (req.method === 'PUT' || req.method === 'POST') {
        const body = await readBody(req);
        if (body && typeof body === 'object') Object.assign(prefs, body);
        return json(res, {ok: true, ui_prefs: prefs});
      }
      return json(res, {ui_prefs: prefs});
    }
    if (pathname.startsWith('/api/')) {
      hit('otherApi');
      return json(res, {});
    }
    if (pathname === '/static/app.js' || pathname === '/app.js') {
      try {
        const bytes = await fs.promises.readFile(path.join(STATIC_DIR, 'app.js'));
        return res.writeHead(200, {
          'Content-Type': CONTENT_TYPES['.js'],
          'Cache-Control': 'no-store',
        }).end(bytes);
      } catch {
        return res.writeHead(404).end('缺少 static/app.js');
      }
    }
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/(?:static\/)?/, '');
    const file = path.resolve(STATIC_DIR, decodeURIComponent(relative));
    if (!file.startsWith(STATIC_DIR + path.sep)) return res.writeHead(404).end();
    try {
      const bytes = await fs.promises.readFile(file);
      return res.writeHead(200, {
        'Content-Type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      }).end(bytes);
    } catch {
      res.writeHead(404).end();
    }
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) return socket.destroy();
    const accept = createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.setNoDelay(true);
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    // 浏览器心跳与关闭帧无需解析，保留数据监听即可避免 socket 暂停读取。
    socket.on('data', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  });

  return {
    server,
    hits,
    requests,
    reset() {
      resetState();
      requests.length = 0;
      for (const key of Object.keys(hits)) delete hits[key];
    },
    close() {
      return new Promise(resolve => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function connect(browser, onEvent) {
  let sequence = 0;
  let partial = '';
  const pending = new Map();
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const frames = (partial + chunk).split('\0');
    partial = frames.pop();
    for (const text of frames) {
      const message = JSON.parse(text);
      onEvent?.(message, message.sessionId);
      pending.get(message.id)?.(message);
    }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('调试命令超时：' + method));
    }, 10000);
    pending.set(id, message => {
      clearTimeout(timer);
      pending.delete(id);
      if (message.error) reject(new Error(method + ': ' + message.error.message));
      else resolve(message.result);
    });
    browser.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0');
  });
}

async function until(probe, label, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await pause(50);
  }
  throw new Error('等待超时：' + label);
}

function stableClickPoint(selector, index = 0) {
  const node = document.querySelectorAll(selector)[index];
  if (!node || node.disabled || !node.getClientRects().length) return null;
  const style = getComputedStyle(node);
  if (style.display === 'none' || style.visibility === 'hidden') return null;
  node.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
  const box = node.getBoundingClientRect();
  if (!box.width || !box.height) return null;
  const x = Math.min(innerWidth - 1, Math.max(0, box.x + box.width / 2));
  const y = Math.min(innerHeight - 1, Math.max(0, box.y + box.height / 2));
  const hit = document.elementFromPoint(x, y);
  return hit && node.contains(hit) ? {x, y} : null;
}

function layoutSnapshot() {
  const rect = node => {
    const box = node.getBoundingClientRect();
    return {
      left: box.left, right: box.right, top: box.top, bottom: box.bottom,
      width: box.width, height: box.height,
      scrollWidth: node.scrollWidth, clientWidth: node.clientWidth,
    };
  };
  const isVisible = node => {
    if (!node?.getClientRects().length) return false;
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return Boolean(box.width && box.height && style.display !== 'none' && style.visibility !== 'hidden');
  };
  const island = document.querySelector('.composer-island');
  const tlf = document.getElementById('threadLocalFiles');
  const overlay = document.getElementById('tlfModalOverlay');
  const modal = overlay && !overlay.hidden ? overlay.querySelector('.tlf-modal') : null;
  return {
    innerWidth,
    innerHeight,
    rootClientWidth: document.documentElement.clientWidth,
    rootScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    island: island ? {...rect(island), visible: isVisible(island)} : null,
    tlf: tlf ? {
      ...rect(tlf),
      hidden: tlf.hidden,
      visible: isVisible(tlf),
      inIsland: Boolean(island && island.contains(tlf)),
    } : null,
    overlayVisible: Boolean(overlay && !overlay.hidden && isVisible(overlay)),
    modal: modal ? rect(modal) : null,
  };
}

function assertLayout(snapshot, viewport, phase) {
  const label = `${viewport.label} / ${phase}`;
  assert.equal(snapshot.innerWidth, viewport.width, label + '：视口宽度漂移');
  assert.equal(snapshot.innerHeight, viewport.height, label + '：视口高度漂移');
  assert.ok(snapshot.rootScrollWidth <= snapshot.rootClientWidth + 1,
    `${label}：整页横向溢出 ${snapshot.rootScrollWidth}/${snapshot.rootClientWidth}`);
  assert.ok(snapshot.bodyScrollWidth <= viewport.width + 1,
    `${label}：页面主体横向溢出 ${snapshot.bodyScrollWidth}/${viewport.width}`);
  assert.ok(snapshot.island, label + '：缺少 .composer-island');
  assert.ok(snapshot.island.visible, label + '：.composer-island 不可见');
  assert.ok(snapshot.island.scrollWidth <= snapshot.island.clientWidth + 1,
    `${label}：.composer-island 横向溢出 ${snapshot.island.scrollWidth}/${snapshot.island.clientWidth}`);
  assert.ok(snapshot.island.left >= -1 && snapshot.island.right <= viewport.width + 1,
    `${label}：.composer-island 横向越界（${snapshot.island.left}/${snapshot.island.right}）`);
  if (snapshot.tlf && !snapshot.tlf.hidden) {
    assert.ok(snapshot.tlf.inIsland, label + '：#threadLocalFiles 不在 .composer-island 内');
    assert.ok(snapshot.tlf.visible, label + '：#threadLocalFiles 不可见');
    assert.ok(snapshot.tlf.scrollWidth <= snapshot.tlf.clientWidth + 1,
      `${label}：#threadLocalFiles 横向溢出 ${snapshot.tlf.scrollWidth}/${snapshot.tlf.clientWidth}`);
    assert.ok(snapshot.tlf.left >= snapshot.island.left - 1 && snapshot.tlf.right <= snapshot.island.right + 1,
      `${label}：#threadLocalFiles 越出 .composer-island`);
  }
  if (snapshot.overlayVisible && snapshot.modal) {
    assert.ok(snapshot.modal.scrollWidth <= snapshot.modal.clientWidth + 1,
      `${label}：浮层横向溢出 ${snapshot.modal.scrollWidth}/${snapshot.modal.clientWidth}`);
    assert.ok(snapshot.modal.left >= -1 && snapshot.modal.right <= viewport.width + 1,
      `${label}：浮层横向越界（${snapshot.modal.left}/${snapshot.modal.right}）`);
  }
}

async function verify(browser, origin, fixture) {
  let eventHandler = () => {};
  const call = connect(browser, (message, sessionId) => eventHandler(message, sessionId));
  try {
    for (const [viewportIndex, viewport] of VIEWPORTS.entries()) {
      fixture.reset();
      const {label, width, height, theme, touch} = viewport;
      const {browserContextId} = await call('Target.createBrowserContext');
      const {targetId} = await call('Target.createTarget', {url: 'about:blank', browserContextId});
      const {sessionId} = await call('Target.attachToTarget', {targetId, flatten: true});
      const dev = (method, params = {}) => call(method, params, sessionId);
      const errors = [];
      eventHandler = (message, eventSessionId) => {
        if (eventSessionId && eventSessionId !== sessionId) return;
        if (message.method === 'Runtime.exceptionThrown') {
          const detail = message.params.exceptionDetails;
          errors.push(detail.exception?.description || detail.text || '未知页面异常');
        } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
          errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
        }
      };
      const evaluate = async expression => {
        const {result, exceptionDetails} = await dev('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        if (exceptionDetails) {
          throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
        }
        return result.value;
      };
      const dispatchClick = async point => {
        if (touch) {
          await dev('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
          await pause(40);
          await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
        } else {
          await dev('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
          await dev('Input.dispatchMouseEvent', {type: 'mousePressed', ...point, button: 'left', clickCount: 1});
          await dev('Input.dispatchMouseEvent', {type: 'mouseReleased', ...point, button: 'left', clickCount: 1});
        }
      };
      const click = async (selector, index = 0) => {
        let prev = null;
        const current = await until(async () => {
          const point = await evaluate(`(${stableClickPoint})(${JSON.stringify(selector)}, ${index})`);
          if (!point) {
            prev = null;
            return null;
          }
          const settled = prev && Math.abs(point.x - prev.x) < 1 && Math.abs(point.y - prev.y) < 1;
          prev = point;
          return settled ? point : null;
        }, `稳定可点击 ${selector}[${index}]`);
        await dispatchClick(current);
      };
      const layoutState = () => evaluate(`(${layoutSnapshot})()`);
      const ensureSidebarOpen = async () => {
        if (width <= 860) {
          if (!await evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')")) {
            await click('#toggleSidebarBtn');
          }
          await until(() => evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')"
            + " && !document.querySelector('#sidebarBackdrop').hidden"), '侧栏抽屉打开');
        } else if (await evaluate("document.querySelector('#appShell').classList.contains('sidebar-collapsed')")) {
          await click('#toggleSidebarBtn');
          await until(() => evaluate("!document.querySelector('#appShell').classList.contains('sidebar-collapsed')"),
            '桌面侧栏展开');
        }
        await until(() => evaluate(`(() => {
          const row = document.querySelector('#threadList [data-tid="${THREAD_IMPORTED}"]');
          if (!row || !row.getClientRects().length) return false;
          const box = row.getBoundingClientRect();
          const style = getComputedStyle(row);
          return Boolean(box.width && box.height && style.display !== 'none' && style.visibility !== 'hidden');
        })()`), '侧栏会话行可见');
      };
      const closeMobileSidebar = async () => {
        if (width > 860) return;
        const open = await evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')");
        if (open) {
          await dispatchClick({x: width - 12, y: Math.round(height / 2)});
        }
        await until(() => evaluate("!document.querySelector('#sidebar').classList.contains('is-mobile-open')"
          + " && document.querySelector('#sidebarBackdrop').hidden"), '侧栏抽屉关闭');
      };
      const selectThread = async tid => {
        await ensureSidebarOpen();
        await click(`#threadList [data-tid="${tid}"]`);
        await closeMobileSidebar();
      };
      const capsuleVisible = `(() => {
        const el = document.getElementById('threadLocalFiles');
        if (!el || el.hidden) return false;
        return Boolean(el.querySelector('.tlf-shell'));
      })()`;

      try {
        await dev('Page.enable');
        await dev('Runtime.enable');
        await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass: true});
        await dev('Emulation.setDeviceMetricsOverride', {
          width,
          height,
          deviceScaleFactor: touch ? 2 : 1,
          mobile: touch,
        });
        await dev('Emulation.setTouchEmulationEnabled', {enabled: touch, maxTouchPoints: touch ? 5 : 1});
        await dev('Emulation.setEmulatedMedia', {features: [
          {name: 'prefers-color-scheme', value: theme},
          {name: 'prefers-reduced-motion', value: 'reduce'},
        ]});
        await dev('Page.addScriptToEvaluateOnNewDocument', {
          // 每个新上下文跳过首启推荐向导并固定主题，避免遮罩拦截真实点击。
          source: `try {
            localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});
            localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped', at: Date.now()}));
          } catch (_) {}`,
        });
        await dev('Page.navigate', {url: `${origin}/?pc-local-files=${width}x${height}-${theme}`});
        await until(() => evaluate(`document.readyState === 'complete'`
          + ` && document.querySelector('#threadList [data-tid="${THREAD_IMPORTED}"]') !== null`), '应用与导入会话首屏渲染');
        await evaluate('document.fonts.ready.then(() => true)');
        await pause(150);
        assert.equal(await evaluate('document.documentElement.dataset.theme'), theme, label + '：主题未生效');

        // a) 打开导入会话：#threadLocalFiles 可见、挂载在输入岛内、展开收起与随行文档浮层正常。
        await selectThread(THREAD_IMPORTED);
        await until(() => evaluate(capsuleVisible), '导入会话本机文件区显示');
        const initialCapsule = await evaluate(`(() => {
          const el = document.getElementById('threadLocalFiles');
          const body = el?.querySelector('.tlf-body');
          const docChip = el?.querySelector('[data-tlf-action="open-doc"]');
          const refBtn = [...(el?.querySelectorAll('[data-tlf-action="fetch-file"]') || [])]
            .find(node => node.getAttribute('data-rel-path') === ${JSON.stringify(REFERENCED_PATH)});
          return {
            text: (el?.textContent || '').replace(/\\s+/g, ' ').trim(),
            inIsland: Boolean(el && el.closest('.composer-island')),
            bodyHidden: body?.hidden ?? true,
            docName: docChip?.getAttribute('data-name') || '',
            docText: (docChip?.textContent || '').replace(/\\s+/g, ' ').trim(),
            refButtonExists: Boolean(refBtn),
            browseExists: Boolean(el?.querySelector('[data-tlf-action="browse-local"]')),
            toggleExists: Boolean(el?.querySelector('[data-tlf-action="toggle-expand"]')),
          };
        })()`);
        assert.equal(initialCapsule.inIsland, true, label + '：#threadLocalFiles 必须挂载在 .composer-island 内');
        assert.equal(initialCapsule.bodyHidden, false, label + '：导入会话默认应展开文件列表');
        assert.equal(initialCapsule.docName, ARTIFACT_NAME, label + '：随行文档名称错误');
        assert.ok(initialCapsule.docText.includes(ARTIFACT_NAME), label + '：随行文档胶囊缺少文件名');
        assert.equal(initialCapsule.refButtonExists, true, label + '：引用文件缺少拉取按钮');
        assert.equal(initialCapsule.browseExists, true, label + '：在线时应显示浏览本机目录按钮');
        assert.equal(initialCapsule.toggleExists, true, label + '：缺少展开收起按钮');
        assert.ok(initialCapsule.text.includes('本机接力 · 标书评审项目'), label + '：缺少源工作区摘要');
        assert.ok(initialCapsule.text.includes('本机在线 · 可按需取件'), label + '：缺少本机在线状态');
        assert.ok(initialCapsule.text.includes('随行文档 1'), label + '：随行文档计数错误');
        assert.ok(initialCapsule.text.includes('引用 3'), label + '：引用文件计数错误');
        assertLayout(await layoutState(), viewport, '导入会话初始布局');

        // 展开/收起按钮往返切换，校验交互顺畅。
        await click('#threadLocalFiles [data-tlf-action="toggle-expand"]');
        await until(() => evaluate("document.querySelector('#threadLocalFiles .tlf-body')?.hidden === true"),
          '收起文件列表');
        await click('#threadLocalFiles [data-tlf-action="toggle-expand"]');
        await until(() => evaluate("document.querySelector('#threadLocalFiles .tlf-body')?.hidden === false"),
          '重新展开文件列表');

        // 点击随行 .md 文档打开正文浮层并显示 Markdown 渲染内容。
        await click('#threadLocalFiles [data-tlf-action="open-doc"]');
        await until(() => evaluate(`(() => {
          const overlay = document.getElementById('tlfModalOverlay');
          return Boolean(overlay && !overlay.hidden
            && overlay.querySelector('.tlf-doc-body')
            && (overlay.querySelector('.tlf-doc-body')?.textContent || '').includes('标定依据'));
        })()`), '随行文档正文浮层显示');
        const docModal = await evaluate(`(() => {
          const overlay = document.getElementById('tlfModalOverlay');
          const body = overlay?.querySelector('.tlf-doc-body');
          return {
            title: document.getElementById('tlfModalTitle')?.textContent || '',
            text: (body?.textContent || '').replace(/\\s+/g, ' ').trim(),
            headings: body?.querySelectorAll('h1, h2, h3').length || 0,
          };
        })()`);
        assert.ok(docModal.title.includes(ARTIFACT_NAME), label + '：随行文档浮层标题错误');
        assert.ok(docModal.headings >= 2, label + '：随行文档未按 Markdown 标题渲染');
        for (const value of ['开场要点', '确认投标文件完整性', '标定依据', '售后响应时限承诺']) {
          assert.ok(docModal.text.includes(value), label + '：随行文档正文缺少 ' + value);
        }
        assertLayout(await layoutState(), viewport, '随行文档浮层布局');
        await click('#tlfModalOverlay [data-tlf-action="close-modal"]');
        await until(() => evaluate("document.getElementById('tlfModalOverlay')?.hidden === true"), '关闭随行文档浮层');

        // b) 点击时间间隔测量仪.pdf 拉取按钮：触发 POST，完成后原位变为已在云端。
        await click(`#threadLocalFiles [data-tlf-action="fetch-file"][data-rel-path="${REFERENCED_PATH}"]`);
        const fetchRecord = await until(() => fixture.requests.find(item => (
          item.path === `/api/threads/${THREAD_IMPORTED}/pc-files/fetch`
          && item.method === 'POST'
          && item.body?.rel_path === REFERENCED_PATH
        )), 'POST 按需拉取请求到达桩服务');
        assert.deepEqual(fetchRecord.body, {rel_path: REFERENCED_PATH, force: false}, label + '：拉取请求体错误');
        await until(() => evaluate(`(() => {
          const el = document.getElementById('threadLocalFiles');
          if (!el) return false;
          const chip = [...el.querySelectorAll('.tlf-file-chip.is-cached')]
            .find(node => node.textContent.includes(${JSON.stringify(REFERENCED_PATH)})
              && node.textContent.includes('已在云端'));
          const pendingButtons = [...el.querySelectorAll('[data-tlf-action="fetch-file"]')]
            .filter(node => node.getAttribute('data-rel-path') === ${JSON.stringify(REFERENCED_PATH)}
              && node.getAttribute('data-force') !== '1');
          return Boolean(chip) && pendingButtons.length === 0;
        })()`), '拉取完成后原位变为已在云端');
        const fetchedCapsule = await evaluate(`(() => {
          const el = document.getElementById('threadLocalFiles');
          const chip = [...(el?.querySelectorAll('.tlf-file-chip.is-cached') || [])]
            .find(node => node.textContent.includes(${JSON.stringify(REFERENCED_PATH)}));
          return {
            chipText: (chip?.textContent || '').replace(/\\s+/g, ' ').trim(),
            summary: (el?.textContent || '').replace(/\\s+/g, ' ').trim(),
          };
        })()`);
        assert.ok(fetchedCapsule.chipText.includes('已在云端'), label + '：拉取后缺少已在云端徽标');
        assert.ok(fetchedCapsule.chipText.includes(REFERENCED_PATH), label + '：拉取后缺少文件名');
        assert.ok(fetchedCapsule.summary.includes('已拉取 1'), label + '：已拉取计数错误');
        assert.ok(fetchedCapsule.summary.includes('引用 2'), label + '：拉取后引用计数未减少');
        assertLayout(await layoutState(), viewport, '拉取完成布局');

        // c) 点击浏览本机目录：打开目录抽屉，展示文件夹与文件大小。
        await click('#threadLocalFiles [data-tlf-action="browse-local"]');
        await until(() => evaluate(`(() => {
          const overlay = document.getElementById('tlfModalOverlay');
          if (!overlay || overlay.hidden) return false;
          if (!(document.getElementById('tlfModalTitle')?.textContent || '').includes('浏览本机目录')) return false;
          return Boolean(overlay.querySelector('.tlf-dir-row') && overlay.querySelector('.tlf-file-row'));
        })()`), '本机目录浮层展示文件夹与文件');
        const dirListCall = fixture.hits.pcList ? true : false;
        assert.equal(dirListCall, true, label + '：未请求本机目录列表接口');
        const dirModal = await evaluate(`(() => {
          const overlay = document.getElementById('tlfModalOverlay');
          return {
            title: document.getElementById('tlfModalTitle')?.textContent || '',
            text: (overlay?.textContent || '').replace(/\\s+/g, ' ').trim(),
            folders: [...(overlay?.querySelectorAll('.tlf-dir-row') || [])].map(node => node.textContent.trim()),
            sizes: [...(overlay?.querySelectorAll('.tlf-file-row .tlf-file-size') || [])].map(node => node.textContent.trim()),
          };
        })()`);
        assert.equal(dirModal.title, '浏览本机目录', label + '：目录浮层标题错误');
        assert.ok(dirModal.folders.some(text => text.includes('资料') && text.includes('文件夹')),
          label + '：目录抽屉缺少文件夹行');
        for (const value of ['时间间隔测量仪.pdf', '实验方案.docx', '240 KB', '8.0 KB']) {
          assert.ok(dirModal.text.includes(value), label + '：目录抽屉缺少 ' + value);
        }
        assert.deepEqual(dirModal.sizes, ['240 KB', '8.0 KB'], label + '：目录文件大小格式化错误');
        assertLayout(await layoutState(), viewport, '本机目录浮层布局');
        await click('#tlfModalOverlay [data-tlf-action="close-modal"]');
        await until(() => evaluate("document.getElementById('tlfModalOverlay')?.hidden === true"), '关闭本机目录浮层');

        // d) 切到待更新插件会话：显示更新提示与不含明文密钥的 PowerShell 升级命令。
        await selectThread(THREAD_UPGRADE);
        await until(() => evaluate(`(() => {
          const el = document.getElementById('threadLocalFiles');
          return Boolean(el && !el.hidden && el.querySelector('.tlf-upgrade-banner'));
        })()`), '待更新插件会话显示升级提示');
        const upgradeBanner = await evaluate(`(() => {
          const el = document.getElementById('threadLocalFiles');
          const banner = el?.querySelector('.tlf-upgrade-banner');
          return {
            text: (banner?.textContent || '').replace(/\\s+/g, ' ').trim(),
            browseExists: Boolean(el?.querySelector('[data-tlf-action="browse-local"]')),
          };
        })()`);
        assert.ok(upgradeBanner.text.includes('电脑端取件插件需要更新'), label + '：缺少插件更新标题');
        assert.ok(upgradeBanner.text.includes('按需拉取本机文件'), label + '：缺少插件更新说明');
        assert.equal(upgradeBanner.browseExists, false, label + '：待更新插件时不应显示浏览本机目录按钮');
        assertLayout(await layoutState(), viewport, '待更新插件提示布局');

        await click('#threadLocalFiles [data-tlf-action="upgrade-help"]');
        await until(() => evaluate(`(() => {
          const overlay = document.getElementById('tlfModalOverlay');
          const command = document.getElementById('tlfUpgradeCommand');
          return Boolean(overlay && !overlay.hidden && command && command.textContent.trim());
        })()`), '升级说明浮层显示升级命令');
        const upgradeHelp = await evaluate(`(() => {
          const overlay = document.getElementById('tlfModalOverlay');
          return {
            title: document.getElementById('tlfModalTitle')?.textContent || '',
            command: document.getElementById('tlfUpgradeCommand')?.textContent || '',
            text: (overlay?.textContent || '').replace(/\\s+/g, ' ').trim(),
          };
        })()`);
        assert.equal(upgradeHelp.title, '电脑端取件插件升级说明', label + '：升级说明标题错误');
        assert.ok(upgradeHelp.command.includes('Get-Content .\\config.json'), label + '：升级命令未从 config.json 读取配置');
        assert.ok(upgradeHelp.command.includes('$token = if ($cfg.token)'), label + '：升级命令应动态读取令牌变量');
        assert.ok(upgradeHelp.command.includes('Invoke-WebRequest'), label + '：升级命令应使用 PowerShell 下载');
        assert.ok(upgradeHelp.command.includes('X-TailAI-PC-Token'), label + '：升级命令缺少令牌请求头名');
        assert.ok(upgradeHelp.command.includes(`${origin}/api/pc/agent/file-addon.py`), label + '：升级命令下载地址错误');
        assert.ok(upgradeHelp.command.includes('pc_agent_file_addon.py --install .\\tailai_pc_agent.py'),
          label + '：升级命令未安装至现有本机守护脚本');
        assert.ok(!/Bearer\s+[A-Za-z0-9._-]{8,}/i.test(upgradeHelp.text), label + '：升级说明出现明文 Bearer 密钥');
        assert.ok(!/sk-[A-Za-z0-9_-]{10,}/.test(upgradeHelp.text), label + '：升级说明出现明文 sk 密钥');
        assert.ok(!/[A-Za-z0-9+/]{40,}={0,2}/.test(upgradeHelp.command), label + '：升级命令疑似包含硬编码长令牌');
        assertLayout(await layoutState(), viewport, '升级说明浮层布局');
        await click('#tlfModalOverlay [data-tlf-action="close-modal"]');
        await until(() => evaluate("document.getElementById('tlfModalOverlay')?.hidden === true"), '关闭升级说明浮层');

        // 切到普通非导入会话：#threadLocalFiles 自动隐藏。
        await selectThread(THREAD_NORMAL);
        await until(() => evaluate(`(() => {
          const el = document.getElementById('threadLocalFiles');
          return Boolean(el && el.hidden === true && el.innerHTML === '');
        })()`), '普通会话隐藏本机文件区');
        const normalCapsuleHit = await until(() => (
          fixture.hits.pcCapsule >= 2 ? true : false
        ), '普通会话查询胶囊接口');
        assert.equal(normalCapsuleHit, true, label + '：普通会话未查询胶囊接口');

        // 回到导入会话留证截图，并复核已完成拉取与布局红线。
        await selectThread(THREAD_IMPORTED);
        await until(() => evaluate(capsuleVisible), '回到导入会话显示本机文件区');
        const restored = await evaluate(`(() => {
          const el = document.getElementById('threadLocalFiles');
          const chip = [...(el?.querySelectorAll('.tlf-file-chip.is-cached') || [])]
            .find(node => node.textContent.includes(${JSON.stringify(REFERENCED_PATH)}));
          return Boolean(chip && chip.textContent.includes('已在云端'));
        })()`);
        assert.equal(restored, true, label + '：回到导入会话后已拉取记录丢失');
        assertLayout(await layoutState(), viewport, '提交截图前最终布局');

        await pause(120);
        assert.deepEqual(errors, [], label + '：console.error / pageerror 必须为空');
        const shotName = `${String(viewportIndex + 1).padStart(2, '0')}-${width}x${height}-${theme}.png`;
        const {data} = await dev('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
        fs.writeFileSync(path.join(SHOT_DIR, shotName), Buffer.from(data, 'base64'));
        console.log(`通过  ${label}｜导入胶囊/随行文档/按需拉取/目录抽屉/插件更新提示/普通会话隐藏/布局红线/控制台 0 错误｜${shotName}`);
      } catch (error) {
        const diagnostic = await evaluate(`(() => ({
          href: location.href,
          theme: document.documentElement.dataset.theme,
          readyState: document.readyState,
          bodyText: (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 1200),
          capsule: document.getElementById('threadLocalFiles')?.outerHTML.slice(0, 1200) || null,
          overlay: document.getElementById('tlfModalOverlay')?.hidden === false
            ? (document.getElementById('tlfModalOverlay')?.innerText || '').slice(0, 600) : null,
        }))()`).catch(() => ({}));
        throw new Error(`${label}：${error.message}\n请求命中：${JSON.stringify(fixture.hits)}`
          + `\n请求记录：${JSON.stringify(fixture.requests)}`
          + `\n页面诊断：${JSON.stringify(diagnostic)}\n控制台错误：${JSON.stringify(errors)}`, {cause: error});
      } finally {
        eventHandler = () => {};
        try { await call('Target.disposeBrowserContext', {browserContextId}); } catch (_) {}
      }
    }
  } finally {
    eventHandler = () => {};
  }
  console.log('本机导入会话按需取件四端双主题真实 Chromium 端到端验收全部通过');
}

async function stopBrowser(browser) {
  if (!browser?.pid) return;
  const waiting = browser.exitCode === null && !browser.signalCode ? once(browser, 'close') : null;
  try { process.kill(-browser.pid, 'SIGKILL'); }
  catch {
    try { browser.kill('SIGKILL'); } catch (_) {}
  }
  if (waiting) await Promise.race([waiting, pause(3000)]);
}

async function main() {
  assert.ok(fs.existsSync(CHROMIUM), 'Chromium 不存在：' + CHROMIUM);
  for (const name of ['index.html', 'app.js', 'app.css', 'sw.js']) {
    assert.ok(fs.existsSync(path.join(STATIC_DIR, name)), '缺少静态资源 static/' + name);
  }
  fs.mkdirSync(SHOT_DIR, {recursive: true});
  for (const name of fs.readdirSync(SHOT_DIR)) {
    if (name.endsWith('.png')) fs.rmSync(path.join(SHOT_DIR, name), {force: true});
  }
  const fixture = fixtureServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-local-files-browser-ui-'));
  let browser;
  try {
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    browser = spawn(CHROMIUM, [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-proxy-server',
      '--remote-debugging-pipe',
      '--user-data-dir=' + profile,
      'about:blank',
    ], {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: true});
    await once(browser, 'spawn');
    const origin = 'http://127.0.0.1:' + fixture.server.address().port;
    await verify(browser, origin, fixture);
  } finally {
    await stopBrowser(browser);
    await fixture.close();
    fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3});
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
