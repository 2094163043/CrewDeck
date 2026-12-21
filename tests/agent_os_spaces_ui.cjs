'use strict';
/**
 * tests/agent_os_spaces_ui.cjs
 * W3-B：动态项目空间（Spaces）前端模块端到端验收。
 * 第一部分：VM 静态契约（任何环境必跑）——零 backdrop-filter、零彩色 Emoji、
 *          语法可编译、严格转义（escapeHtml）与导出 API 完整性。
 * 第二部分：真实无头 Chromium（CHROMIUM_BIN）+ 本地 mock HTTP/WS 服务，
 *          5 组视口（1440 浅/深、1024、768、390）全交互验收：
 *          打开/关闭不破坏主区、一句话目标新建空间并渲染自动卡片、6 类卡片完整渲染、
 *          清单勾选请求与状态同步、卡片新建/编辑/删除、关联会话绑定与跳转、
 *          WS space_card_update 局部刷新、XSS 载荷转义、零报错、零横向溢出、
 *          手机端输入框字号 >=16px。
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');

const staticRoot = path.resolve(__dirname, '../static');
const bin = process.env.CHROMIUM_BIN || '/tmp/chromium';
const viewports = [
  [1440, 900, 'light'],
  [1440, 900, 'dark'],
  [1024, 768, 'light'],
  [768, 1024, 'light'],
  [390, 844, 'light'],
];
const cssType = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
};

// ─────────────────────────────────────────────────────────────────────────────
// 第一部分：VM 静态契约断言
// ─────────────────────────────────────────────────────────────────────────────
function runStaticContractChecks() {
  const src = fsSync.readFileSync(path.join(staticRoot, 'src/93_spaces_workspace.js'), 'utf8');

  // 1) 语法可编译（node --check 之外的双保险）
  new vm.Script(src, { filename: '93_spaces_workspace.js' });

  // 2) 零 backdrop-filter（剥离注释后再检查，注释中的禁用声明不算违规）
  const srcNoComment = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  assert.ok(!srcNoComment.includes('backdrop-filter'), '模块源码禁止出现 backdrop-filter');

  // 3) 零系统彩色 Emoji（扫描常见 emoji 码位区间）
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{FE0F}\u{2B00}-\u{2BFF}]/u;
  assert.ok(!emoji.test(src), '模块源码禁止使用系统彩色 Emoji（应使用内联 SVG 图标）');

  // 4) 严格转义：escapeHtml 必须定义且被大量使用；禁止裸 eval / insertAdjacentHTML
  assert.ok(/function escapeHtml\s*\(/.test(src), '必须定义 escapeHtml');
  const escUses = (src.match(/escapeHtml\(/g) || []).length;
  assert.ok(escUses >= 40, 'escapeHtml 使用次数不足（要求 >=40）：' + escUses);
  assert.ok(!src.includes('insertAdjacentHTML'), '禁止 insertAdjacentHTML');
  assert.ok(!/\beval\s*\(/.test(src), '禁止 eval');

  // 5) 导出 API 完整性：init/open/close/toggle/isOpen/handleWsEvent/refresh
  const apiBlock = src.match(/const api = \{[\s\S]*?\};/);
  assert.ok(apiBlock, '缺少对外 api 导出块');
  for (const name of ['init', 'open', 'close', 'toggle', 'isOpen', 'handleWsEvent', 'refresh']) {
    assert.ok(new RegExp('\\b' + name + '\\b').test(apiBlock[0]), '缺少导出 ' + name);
  }
  assert.ok(src.includes('window.TailAISpacesWorkspace'), '必须导出 window.TailAISpacesWorkspace');

  // 6) 布局范式：覆盖挂载 #mainStage、顶栏按钮、6 类卡片、WS 事件、REST 路径
  assert.ok(src.includes("getElementById('mainStage')"), '主区必须挂载到 #mainStage（仿 86 范式）');
  assert.ok(src.includes("document.createElement('style')"), '样式必须自注入（仿 91 范式）');
  for (const t of ['status', 'metrics', 'checklist', 'feed', 'digest', 'web_watch']) {
    assert.ok(src.includes("'" + t + "'"), '缺少卡片类型 ' + t);
  }
  for (const ev of ['space_card_update', 'action_approval_update', 'event_trigger_update']) {
    assert.ok(src.includes(ev), '缺少 WS 事件 ' + ev);
  }
  for (const ep of [
    '/api/spaces',
    '/cards/',
    '/checklist-toggle',
    '/threads/',
  ]) {
    assert.ok(src.includes(ep), '缺少 REST 路径片段 ' + ep);
  }
  console.log('[静态契约] 通过：语法 / backdrop-filter / Emoji / 转义 / API 导出 / REST 路径');
}

// ─────────────────────────────────────────────────────────────────────────────
// 第二部分：mock 数据与 HTTP/WS 服务
// ─────────────────────────────────────────────────────────────────────────────

function createFixtureState() {
  const nowSec = Math.floor(Date.now() / 1000);
  const tid = 'thread_spaces_main';
  const tid2 = 'thread_spaces_second';
  const thread = {
    id: tid,
    title: 'Spaces 验收主会话',
    running: false,
    last_status: 'done',
    preferred_engine: 'agy',
    preferred_model: 'gemini-2.5-pro',
    workspace_dir: '/data/apps/tail-ai-hub/workspaces/default',
    created_at: nowSec - 300,
    updated_at: nowSec - 30,
  };
  const thread2 = {
    id: tid2,
    title: '后端联调会话',
    running: false,
    last_status: 'done',
    preferred_engine: 'agy',
    workspace_dir: '/data/apps/tail-ai-hub/workspaces/default',
    created_at: nowSec - 240,
    updated_at: nowSec - 90,
  };
  const messages = [
    { id: 1, role: 'user', content: '检查项目空间视图。', created_at: nowSec - 120 },
    { id: 2, role: 'assistant', status: 'done', engine: 'agy', content: 'Spaces 模块已就绪。', created_at: nowSec - 115 },
  ];

  // 种子空间：6 类卡片各一张（后端真实存储契约：{id, card_type, title, data:{...}}）
  const spaces = [
    {
      id: 'sp_seed',
      name: '官网改版',
      goal: '两周内上线新版官网并完成静态资源迁移',
      workspace_dir: '/data/apps/tail-ai-hub/workspaces/default',
      pending_approvals: 0,
      created_at: nowSec - 86400,
      updated_at: nowSec - 600,
      cards: [
        { id: 'card_status', card_type: 'status', title: '总体状态', data: { state: '正常', summary: '空间运行平稳，各项巡检通过。', next_step: '复核归档清单' } },
        { id: 'card_metrics', card_type: 'metrics', title: '周活跃用户', data: { items: [{ label: '周活跃用户', value: '8,642', delta: '+12%' }] } },
        { id: 'card_check', card_type: 'checklist', title: '发布清单', data: { items: [
          { id: 'ck1', text: '冻结主干分支', done: true },
          { id: 'ck2', text: '灰度发布验证', done: false },
          { id: 'ck3', text: '公告与周知', done: false },
        ] } },
        { id: 'card_feed', card_type: 'feed', title: '最新动态', data: { items: [
          { time: '12-11 08:00', title: '灰度 20% 完成', detail: '', level: 'info' },
          { time: '12-11 08:02', title: '错误率回落到基线', detail: '', level: 'success' },
          { time: '12-11 08:03', title: '发现慢查询告警', detail: '', level: 'warn' },
        ] } },
        { id: 'card_digest', card_type: 'digest', title: '进展摘要', data: { summary: '整体迁移按计划推进。', highlights: ['迁移脚本完成 80%', '回归用例全部通过', '下周进入压测阶段'] } },
        { id: 'card_watch', card_type: 'web_watch', title: '官网首页监控', data: { url: 'https://example.com/home', status: '无变化', last_change: '12-11 06:00', excerpt: '- Hero 文案：更快、更稳\n+ Hero 文案：更快、更稳、更省心' } },
      ],
      threads: [{ thread_id: tid, title: thread.title, updated_at: nowSec - 30 }],
      memories: [{ id: 'mem1', title: '品牌规范记忆', summary: '主色 #4f63eb；标题不超过 14 字。' }],
      triggers: [{ id: 'trg1', name: '夜间构建失败告警', enabled: true }, { id: 'trg2', name: '周报生成', enabled: false }],
    },
  ];

  let spaceSeq = 0;
  let cardSeq = 0;
  const apiCalls = []; // 记录 spaces 相关 API 调用路径、方法与请求体，供测试断言
  // failSpaces：'true' 时 GET /api/spaces 返回 404 {"detail":"Not Found"}；
  // 'empty' 时返回空列表 {ok, items:[]}； falsy 时正常返回。
  let failSpaces = false;

  return {
    tid,
    tid2,
    thread,
    thread2,
    detail: { thread, messages },
    spaces,
    apiCalls,
    get failSpaces() { return failSpaces; },
    set failSpaces(v) { failSpaces = v; },
    record(method, pathname, body) { apiCalls.push({ method, pathname, body }); },
    findSpace(id) { return spaces.find((s) => s.id === id); },
    nextSpaceId() { return 'sp_new_' + (++spaceSeq); },
    nextCardId() { return 'card_new_' + (++cardSeq); },
    // 按目标自动生成 6 类初始卡片（后端存储契约结构）
    autoCards(goal) {
      return [
        { id: 'auto_status', card_type: 'status', title: '空间状态', data: { state: '运行中', summary: '围绕目标自动建立初始视图。', next_step: '补充首个里程碑' } },
        { id: 'auto_metrics', card_type: 'metrics', title: '目标进度', data: { items: [{ label: '目标进度', value: '0', delta: '+0%' }] } },
        { id: 'auto_check', card_type: 'checklist', title: '启动清单', data: { items: [
          { id: 'ack1', text: '确认空间目标', done: true },
          { id: 'ack2', text: '拆解里程碑', done: false },
        ] } },
        { id: 'auto_feed', card_type: 'feed', title: '空间动态', data: { items: [{ time: '12-11 08:10', title: '空间已创建：' + goal, detail: '', level: 'info' }] } },
        { id: 'auto_digest', card_type: 'digest', title: '当前摘要', data: { summary: '', highlights: ['空间刚刚创建', '等待首个进展回填'] } },
        { id: 'auto_watch', card_type: 'web_watch', title: '关联页面监控', data: { url: 'https://example.com/', status: '无变化', last_change: '12-11 07:10', excerpt: '暂无差异' } },
      ];
    },
  };
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { resolve({}); }
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 无头 Chromium CDP 多视口验收
// ─────────────────────────────────────────────────────────────────────────────

async function until(probe, label, timeout = 9000) {
  for (const end = performance.now() + timeout; performance.now() < end; ) {
    const found = await probe();
    if (found) return found;
    await wait(45);
  }
  throw new Error('等待超时：' + label);
}

function frame(opcode, payload) {
  const len = payload.length;
  assert.ok(len < 65536);
  return Buffer.concat([
    Buffer.from(len < 126 ? [128 | opcode, len] : [128 | opcode, 126, len >> 8, len & 255]),
    payload,
  ]);
}
const sendWs = (socket, msg) => socket.write(frame(1, Buffer.from(JSON.stringify(msg))));
const closeFrame = (code) => frame(8, Buffer.from([code >> 8, code & 255]));

async function runBrowserMatrix() {
  let stateRef = createFixtureState();
  let browser, cdp, browserError;
  const sockets = new Set(); // 已升级的 WS socket（含 pathname 标记）

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const json = (data, status = 200) =>
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));

    if (pathname === '/fixture-storage') {
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<title>主题预置</title>');
    }
    // fixture 默认视为已通过生产登录锁，避免把 404/空态布局验收变成锁屏验收。
    if (pathname === '/api/auth/status') return json({ ok: true, enabled: false, unlocked: true, has_password: false });
    if (pathname === '/api/bootstrap') {
      return json({
        threads: [stateRef.thread, stateRef.thread2],
        thread_history_enabled: true,
        workspaces: [{ path: '/data/apps/tail-ai-hub/workspaces/default', name: '默认工作区' }],
        engines: [
          { id: 'agy', name: 'AGY (Gemini)', logged_in: true, models: ['gemini-2.5-pro'], default_model: 'gemini-2.5-pro', auth_detail: '已授权官方账号' },
        ],
        engine_accounts: { agy: { active: 'default', items: [{ id: 'default', name: '默认账号' }] } },
        exits: [{ id: 'home_att', name: '美国 AT&T 家宽', short_name: 'AT&T 家宽', active: true, ok: true }],
        context_windows: {},
      });
    }
    if (pathname === `/api/threads/${stateRef.tid}`) return json(stateRef.detail);
    if (pathname === `/api/threads/${stateRef.tid2}`) return json({ thread: stateRef.thread2, messages: [] });
    if (pathname === '/api/inbox') return json({ items: [] });

    // ── Spaces API 模拟（严格对齐 modules/agent_os_routes.py 组 3 真实契约） ──
    if (pathname === '/api/spaces' && req.method === 'GET') {
      stateRef.record('GET', '/api/spaces');
      if (stateRef.failSpaces === true) return json({ detail: 'Not Found' }, 404);
      if (stateRef.failSpaces === 'empty') {
        return json({ ok: true, items: [], meta: { icons: [], colors: [], card_types: ['status', 'metrics', 'checklist', 'feed', 'digest', 'web_watch'] } });
      }
      return json({
        ok: true,
        items: stateRef.spaces.map((s) => ({
          id: s.id, name: s.name, goal: s.goal, workspace_dir: s.workspace_dir,
          pending_approvals: s.pending_approvals || 0, archived: false,
          card_count: (s.cards || []).length, updated_at: s.updated_at,
        })),
        meta: { icons: ['compass'], colors: ['blue'], card_types: ['status', 'metrics', 'checklist', 'feed', 'digest', 'web_watch'] },
      });
    }
    if (pathname === '/api/spaces' && req.method === 'POST') {
      const body = await readJsonBody(req);
      stateRef.record('POST', '/api/spaces', body);
      const space = {
        id: stateRef.nextSpaceId(),
        name: body.name || '未命名空间',
        goal: body.goal || '',
        workspace_dir: '/data/apps/tail-ai-hub/workspaces/default',
        pending_approvals: 0,
        created_at: Math.floor(Date.now() / 1000),
        updated_at: Math.floor(Date.now() / 1000),
        cards: body.auto_cards === false ? [] : stateRef.autoCards(body.goal || ''),
        threads: [], memories: [], triggers: [],
      };
      stateRef.spaces.unshift(space);
      // 后端契约：{ok, space, cards}（space 不含卡片）
      const { cards, threads, memories, triggers, ...spaceOnly } = space;
      return json({ ok: true, space: spaceOnly, cards: space.cards });
    }
    const spaceMatch = pathname.match(/^\/api\/spaces\/([^/]+)$/);
    if (spaceMatch && req.method === 'GET') {
      const sp = stateRef.findSpace(decodeURIComponent(spaceMatch[1]));
      if (!sp) return json({ detail: '空间不存在: ' + decodeURIComponent(spaceMatch[1]) }, 404);
      // 后端契约：{ok, detail:{space, cards, threads, memories, triggers, pending_approvals}}
      const { cards, threads, memories, triggers, ...spaceOnly } = sp;
      return json({
        ok: true,
        detail: {
          space: spaceOnly,
          cards: sp.cards,
          threads: sp.threads,
          memories: sp.memories,
          triggers: sp.triggers,
          pending_approvals: sp.id === 'sp_seed' ? 2 : 0,
        },
      });
    }
    if (spaceMatch && req.method === 'PATCH') {
      const body = await readJsonBody(req);
      const sp = stateRef.findSpace(decodeURIComponent(spaceMatch[1]));
      if (!sp) return json({ detail: '空间不存在' }, 404);
      Object.assign(sp, body, { updated_at: Math.floor(Date.now() / 1000) });
      const { cards, threads, memories, triggers, ...spaceOnly } = sp;
      return json({ ok: true, space: spaceOnly });
    }
    if (spaceMatch && req.method === 'DELETE') {
      const idx = stateRef.spaces.findIndex((s) => s.id === decodeURIComponent(spaceMatch[1]));
      if (idx >= 0) stateRef.spaces.splice(idx, 1);
      return json({ ok: true, deleted: true });
    }
    const cardsMatch = pathname.match(/^\/api\/spaces\/([^/]+)\/cards$/);
    if (cardsMatch && req.method === 'POST') {
      const body = await readJsonBody(req);
      stateRef.record('POST', '/api/spaces/' + decodeURIComponent(cardsMatch[1]) + '/cards', body);
      const sp = stateRef.findSpace(decodeURIComponent(cardsMatch[1]));
      if (!sp) return json({ detail: '空间不存在' }, 404);
      // 后端契约：入参 {title, card_type, data:{...}}，存储结构一致
      const card = {
        id: stateRef.nextCardId(),
        space_id: sp.id,
        card_type: body.card_type || 'status',
        title: body.title || '',
        data: body.data && typeof body.data === 'object' ? body.data : {},
      };
      sp.cards.unshift(card);
      sp.updated_at = Math.floor(Date.now() / 1000);
      return json({ ok: true, card });
    }
    const cardMatch = pathname.match(/^\/api\/spaces\/([^/]+)\/cards\/([^/]+)$/);
    if (cardMatch && req.method === 'PATCH') {
      const body = await readJsonBody(req);
      stateRef.record('PATCH', '/api/spaces/' + decodeURIComponent(cardMatch[1]) + '/cards/' + decodeURIComponent(cardMatch[2]), body);
      const sp = stateRef.findSpace(decodeURIComponent(cardMatch[1]));
      const card = sp && sp.cards.find((c) => c.id === decodeURIComponent(cardMatch[2]));
      if (!card) return json({ detail: '卡片不存在' }, 404);
      if (typeof body.title === 'string') card.title = body.title;
      if (body.data && typeof body.data === 'object') Object.assign(card.data, body.data);
      return json({ ok: true, card });
    }
    if (cardMatch && req.method === 'DELETE') {
      stateRef.record('DELETE', '/api/spaces/' + decodeURIComponent(cardMatch[1]) + '/cards/' + decodeURIComponent(cardMatch[2]));
      const sp = stateRef.findSpace(decodeURIComponent(cardMatch[1]));
      if (sp) sp.cards = sp.cards.filter((c) => c.id !== decodeURIComponent(cardMatch[2]));
      return json({ ok: true, deleted: true });
    }
    const checkMatch = pathname.match(/^\/api\/spaces\/([^/]+)\/cards\/([^/]+)\/checklist-toggle$/);
    if (checkMatch && req.method === 'POST') {
      const body = await readJsonBody(req);
      stateRef.record('POST', '/api/spaces/' + decodeURIComponent(checkMatch[1]) + '/cards/' +
        decodeURIComponent(checkMatch[2]) + '/checklist-toggle', body);
      const sp = stateRef.findSpace(decodeURIComponent(checkMatch[1]));
      const card = sp && sp.cards.find((c) => c.id === decodeURIComponent(checkMatch[2]));
      const item = card && Array.isArray(card.data.items) && card.data.items.find((it) => it.id === body.item_id);
      if (!item) return json({ detail: '清单项不存在: ' + body.item_id }, 404);
      // 服务端权威翻转（done 为期望的新状态）
      item.done = body.done === undefined ? !item.done : Boolean(body.done);
      return json({ ok: true, card });
    }
    const threadBindMatch = pathname.match(/^\/api\/spaces\/([^/]+)\/threads\/([^/]+)$/);
    if (threadBindMatch && req.method === 'POST') {
      const sid = decodeURIComponent(threadBindMatch[1]);
      const tidBind = decodeURIComponent(threadBindMatch[2]);
      stateRef.record('POST', '/api/spaces/' + sid + '/threads/' + tidBind);
      const sp = stateRef.findSpace(sid);
      if (!sp) return json({ detail: '空间不存在' }, 404);
      if (!sp.threads.some((th) => th.thread_id === tidBind)) {
        const th = [stateRef.thread, stateRef.thread2].find((t) => t.id === tidBind);
        sp.threads.push({ thread_id: tidBind, title: th ? th.title : tidBind, updated_at: Math.floor(Date.now() / 1000) });
      }
      return json({ ok: true, bound: true });
    }
    if (threadBindMatch && req.method === 'DELETE') {
      const sid = decodeURIComponent(threadBindMatch[1]);
      const tidUn = decodeURIComponent(threadBindMatch[2]);
      stateRef.record('DELETE', '/api/spaces/' + sid + '/threads/' + tidUn);
      const sp = stateRef.findSpace(sid);
      if (sp) sp.threads = sp.threads.filter((th) => th.thread_id !== tidUn);
      return json({ ok: true, unbound: true });
    }

    if (pathname.startsWith('/api/')) return json({ ok: true });

    const asset = pathname === '/' ? '/index.html' : pathname.startsWith('/static/') ? pathname.slice(7) : '';
    if (asset) {
      try {
        const file = path.join(staticRoot, asset);
        const bytes = await fs.readFile(file);
        return res.writeHead(200, { 'Content-Type': cssType[path.extname(file)] || 'application/octet-stream' }).end(bytes);
      } catch {}
    }
    res.writeHead(404).end();
  });

  server.on('upgrade', (req, socket) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (!['/ws/events', `/ws/threads/${stateRef.tid}`].includes(pathname)) return socket.destroy();
    const key = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.__spwsPath = pathname;
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
        key + '\r\n\r\n'
    );
    socket.on('data', (data) => {
      if ((data[0] & 15) === 8 && !socket.writableEnded) socket.end(closeFrame(1000));
    });
    if (pathname === '/ws/events') {
      return sendWs(socket, {
        type: 'events_snapshot',
        threads: [stateRef.thread, stateRef.thread2],
        context_windows: {},
      });
    }
    sendWs(socket, { type: 'snapshot', ...stateRef.detail });
  });

  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-spaces-ui-'));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    browser = spawn(
      bin,
      [
        '--headless',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--disable-background-networking',
        '--no-first-run',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        'about:blank',
      ],
      { stdio: 'ignore' }
    );
    browser.on('error', (error) => { browserError = error; });
    const [port, devtoolsPath] = await until(async () => {
      if (browserError) throw browserError;
      if (browser.exitCode !== null) throw new Error('Chromium 提前退出：' + browser.exitCode);
      const value = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null);
      return value?.trim().split('\n');
    }, 'Chromium 调试端口', 10000);

    cdp = new WebSocket(`ws://127.0.0.1:${port}${devtoolsPath}`);
    await once(cdp, 'open');
    let id = 0;
    const pending = new Map();
    const sessionListeners = new Map();

    cdp.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) {
        pending.get(message.id)?.(message);
      } else if (message.sessionId && sessionListeners.has(message.sessionId)) {
        sessionListeners.get(message.sessionId)(message);
      }
    });

    function dev(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        const seq = ++id;
        const timer = setTimeout(() => {
          pending.delete(seq);
          reject(new Error('调试命令超时：' + method));
        }, 12000);
        pending.set(seq, (response) => {
          clearTimeout(timer);
          pending.delete(seq);
          if (response.error) reject(new Error(method + ': ' + response.error.message));
          else resolve(response.result);
        });
        cdp.send(JSON.stringify({ id: seq, method, params, sessionId }));
      });
    }

    const origin = `http://127.0.0.1:${server.address().port}`;

    for (const [width, height, theme] of viewports) {
      stateRef = createFixtureState();
      const touch = width <= 820;
      const label = `${width}×${height} ${theme === 'light' ? '浅色' : '深色'}`;
      const { browserContextId } = await dev('Target.createBrowserContext');
      const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
      const pageErrors = [];

      try {
        const { sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true });
        sessionListeners.set(sessionId, (evt) => {
          if (evt.method === 'Runtime.exceptionThrown') {
            const desc =
              evt.params?.exceptionDetails?.exception?.description ||
              evt.params?.exceptionDetails?.text ||
              'Unknown Runtime Exception';
            pageErrors.push(desc);
          }
        });
        const session = (method, params) => dev(method, params, sessionId);
        await session('Runtime.enable');
        await session('Page.enable');
        await session('Page.addScriptToEvaluateOnNewDocument', {
          source: `
            window.__uncaughtErrors = [];
            window.addEventListener('error', (e) => window.__uncaughtErrors.push(e.message || String(e)));
            window.addEventListener('unhandledrejection', (e) => window.__uncaughtErrors.push(String(e.reason || e)));
          `,
        });

        const evaluate = async (expression) => {
          const result = await session('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: false });
          if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
          }
          return result.result.value;
        };

        await session('Emulation.setDeviceMetricsOverride', {
          width, height,
          deviceScaleFactor: touch ? 2 : 1,
          mobile: touch,
        });
        await session('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: 5 });
        await session('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: theme }],
        });

        // 主题预置 -> 进入工作台
        await session('Page.navigate', { url: origin + '/fixture-storage' });
        await until(() => evaluate("location.pathname === '/fixture-storage' && document.readyState === 'complete'"), '主题预置页加载');
        await evaluate(`localStorage.setItem('tailai_theme', ${JSON.stringify(theme)}); localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status:'done',at:Date.now()}))`);
        await session('Page.navigate', { url: origin + '/#thread=' + stateRef.tid });
        await until(
          () => evaluate("Boolean(document.querySelector('#topInboxBtn')) && document.documentElement.dataset.theme === " + JSON.stringify(theme)),
          '工作台主界面就绪'
        );

        // 垫 window.state：生产装配进 app bundle 后裸 state 引用在闭包内可见；
        // 独立加载时通过 window 属性兜底（typeof state 会解析到 window.state）。
        await evaluate(`window.state = {
          threads: ${JSON.stringify([stateRef.thread, stateRef.thread2])},
          activeThreadId: ${JSON.stringify(stateRef.tid)}
        }`);
        // 注入 Spaces 模块（本单不装配进构建产物，由测试显式加载）
        await evaluate(`(() => {
          const s = document.createElement('script');
          s.src = '/static/src/93_spaces_workspace.js';
          document.head.appendChild(s);
        })()`);
        await until(() => evaluate("Boolean(window.TailAISpacesWorkspace && window.TailAISpacesWorkspace.__spacesReady)"), 'Spaces 模块加载');

        // 顶栏按钮已克制挂载
        assert.equal(await evaluate("Boolean(document.querySelector('#spwsTopBtn'))"), true, '顶栏「空间」按钮未挂载');
        assert.equal(await evaluate("document.querySelector('#onboardingOverlay')?.hidden === true && !document.body.classList.contains('onboarding-open')"), true, '首次访问新手引导应在 fixture 初始化阶段跳过');

        async function assertZeroOverflow(stage) {
          const info = await evaluate(`(() => {
            const docScroll = document.documentElement.scrollWidth;
            const winW = window.innerWidth;
            const view = document.querySelector('#tailaiSpacesView');
            const viewOverflow = view ? (view.scrollWidth - view.clientWidth) : 0;
            return { docScroll, winW, viewOverflow };
          })()`);
          assert.ok(info.docScroll <= info.winW, `[${label}][${stage}] 页面横向溢出：scrollWidth=${info.docScroll} > innerWidth=${info.winW}`);
          assert.ok(info.viewOverflow <= 1, `[${label}][${stage}] Spaces 视图横向溢出差值：${info.viewOverflow}px`);
        }

        async function click(selector) {
          const expr = `document.querySelector(${JSON.stringify(selector)})`;
          await until(() => evaluate(`Boolean(${expr})`), `等待节点出现 ${selector}`);
          // 手机端顶栏按钮可能被 app.css 的「更多」收纳控制器隐藏（display:none），
          // 坐标点击无法命中，此时退回真实 DOM click（同走事件委托与监听器）。
          const hidden = await evaluate(`(() => {
            const n = ${expr};
            return n && n.getClientRects().length ? false : true;
          })()`);
          if (hidden) {
            await evaluate(`${expr}.click()`);
            return;
          }
          await evaluate(`${expr}.scrollIntoView({ block: 'center', inline: 'nearest' })`);
          const point = await until(
            () => evaluate(`(() => {
              const node = ${expr};
              const b = node?.getBoundingClientRect();
              if (!b || b.width <= 0 || b.height <= 0) return null;
              const x = b.left + b.width / 2;
              const y = b.top + b.height / 2;
              if (x < 0 || x >= window.innerWidth || y < 0 || y >= window.innerHeight) return null;
              const hit = document.elementFromPoint(x, y);
              if (!hit || (!node.contains(hit) && !hit.contains(node))) return null;
              return { x, y };
            })()`),
            `点击区可见且无遮挡 ${selector}`
          ).catch(async (error) => {
            const diagnostic = await evaluate(`(() => {
              const node = ${expr};
              const b = node?.getBoundingClientRect();
              const x = b ? b.left + b.width / 2 : -1;
              const y = b ? b.top + b.height / 2 : -1;
              const hit = document.elementFromPoint(x, y);
              const style = node ? getComputedStyle(node) : null;
              const hitChain = [];
              for (let n = hit; n; n = n.parentElement) hitChain.push(n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (n.className && typeof n.className === 'string' ? '.' + n.className.trim().replace(/\s+/g, '.') : ''));
              const overlays = [...document.querySelectorAll('#lockOverlay,#sheetOverlay,#imageOverlay,#loadBar,.ux-palette,.top-more-sheet')].map(n => ({ id: n.id, className: n.className, hidden: n.hidden, display: getComputedStyle(n).display, visibility: getComputedStyle(n).visibility, opacity: getComputedStyle(n).opacity, rect: n.getBoundingClientRect().toJSON() }));
              return { rect: b?.toJSON(), point: [x, y], hit: hitChain, style: style && { display: style.display, visibility: style.visibility, opacity: style.opacity, pointerEvents: style.pointerEvents }, authLocked: document.documentElement.getAttribute('data-auth-locked'), scroll: [scrollX, scrollY], overlays };
            })()`);
            throw new Error(error.message + '；诊断=' + JSON.stringify(diagnostic), { cause: error });
          });
          await session('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
          await session('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
        }

        // 顶栏精简后桌面端 #spwsTopBtn 收进「…」更多菜单，统一通过更多菜单代理打开空间视图。
        async function openSpaces(stage) {
          const directVisible = await evaluate(`(() => {
            const b = document.querySelector('#spwsTopBtn');
            return !!(b && b.getClientRects().length);
          })()`);
          if (directVisible) {
            await click('#spwsTopBtn');
          } else {
            await click('#topMoreBtn');
            await until(() => evaluate(`Boolean(document.querySelector('#sheetBody [data-more-proxy="spwsTopBtn"]'))`), '更多菜单空间入口出现');
            await click('#sheetBody [data-more-proxy="spwsTopBtn"]');
          }
          await until(() => evaluate("document.querySelector('#tailaiSpacesView').classList.contains('is-open')"), `Spaces 打开（${stage}）`);
        }

        async function setInputValue(selector, value) {
          await evaluate(`(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            el.value = ${JSON.stringify(value)};
            el.dispatchEvent(new Event('input', { bubbles: true }));
          })()`);
        }

        // Spaces 打开期间顶栏不得被遮挡：视图顶部必须 >= .floating-header 底部 - 1
        async function assertHeaderNotCovered(stage) {
          const gap = await evaluate(`(() => {
            const view = document.querySelector('#tailaiSpacesView').getBoundingClientRect();
            const head = document.querySelector('#mainStage > .floating-header')
              || document.querySelector('#mainStage .floating-header')
              || document.querySelector('.floating-header');
            const hr = head.getBoundingClientRect();
            // 顶栏可见按钮必须可点（未被 Spaces 视图盖住）
            const btn = document.querySelector('#topInboxBtn') || document.querySelector('#spwsTopBtn');
            let btnHit = 'hidden';
            if (btn && btn.getClientRects().length) {
              const b = btn.getBoundingClientRect();
              const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
              btnHit = hit && (btn.contains(hit) || hit.contains(btn)) ? 'ok' : 'blocked';
            }
            return { viewTop: view.top, headBottom: hr.bottom, btnHit };
          })()`);
          assert.ok(gap.viewTop >= gap.headBottom - 1,
            `[${label}][${stage}] Spaces 视图遮挡顶栏：viewTop=${gap.viewTop} < headBottom=${gap.headBottom}`);
          assert.notEqual(gap.btnHit, 'blocked', `[${label}][${stage}] 顶栏按钮被 Spaces 视图遮挡，无法点击`);
        }

        async function assertBackButtonVisible(stage) {
          await until(() => evaluate("Boolean(document.querySelector('#spwsHead [data-spws-act=\"back\"]'))"), `头部「返回对话」按钮出现 ${stage}`);
          const ok = await until(() => evaluate(`(() => {
            const btn = document.querySelector('#spwsHead [data-spws-act="back"]');
            if (!btn) return false;
            const r = btn.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            const dock = document.querySelector('#rightDockTabs');
            const dockHidden = !dock || getComputedStyle(dock).display === 'none';
            return Boolean(dockHidden && hit && (btn.contains(hit) || hit.contains(btn)));
          })()`), `头部「返回对话」按钮可见、停靠条隐藏且无遮挡 ${stage}`).catch(async (error) => {
            const diagnostic = await evaluate(`(() => {
              const btn = document.querySelector('#spwsHead [data-spws-act="back"]');
              const r = btn?.getBoundingClientRect();
              const view = document.querySelector('#tailaiSpacesView');
              const style = view ? getComputedStyle(view) : null;
              const hit = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
              const hitChain = [];
              for (let n = hit; n; n = n.parentElement) hitChain.push(n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (n.className && typeof n.className === 'string' ? '.' + n.className.trim().replace(/\s+/g, '.') : ''));
              return {
                rect: r?.toJSON(), point: r ? [r.left + r.width / 2, r.top + r.height / 2] : null,
                hit: hitChain,
                view: style && { className: view.className, rect: view.getBoundingClientRect().toJSON(), display: style.display, visibility: style.visibility, opacity: style.opacity, transform: style.transform, pointerEvents: style.pointerEvents, zIndex: style.zIndex, transition: style.transition, top: style.top },
                animations: view?.getAnimations().map(a => ({ playState: a.playState, currentTime: a.currentTime, timing: a.effect?.getComputedTiming() })),
                overlays: [...document.querySelectorAll('.spws-mask,#lockOverlay,#sheetOverlay,#imageOverlay,#loadBar,.ux-palette,.top-more-sheet,.toast')].map(n => ({ id: n.id, className: n.className, hidden: n.hidden, display: getComputedStyle(n).display, visibility: getComputedStyle(n).visibility, opacity: getComputedStyle(n).opacity, pointerEvents: getComputedStyle(n).pointerEvents, rect: n.getBoundingClientRect().toJSON() }))
              };
            })()`);
            console.error('[返回按钮诊断]', JSON.stringify(diagnostic));
            throw new Error(error.message + '；诊断=' + JSON.stringify(diagnostic), { cause: error });
          });
          assert.equal(ok, true, `[${label}][${stage}] 头部「返回对话」按钮不可见或被遮挡`);
        }

        // ── (0) 回归：GET /api/spaces 404 → 头部关闭按钮仍在，主区有报错与「重试」 ──
        const dockDisplayBeforeOpen = await evaluate(`(() => {
          const dock = document.querySelector('#rightDockTabs');
          return dock ? getComputedStyle(dock).display : null;
        })()`);
        stateRef.failSpaces = true;
        await openSpaces('404 场景');
        const dockWhileOpen = await evaluate(`(() => ({
          display: document.querySelector('#rightDockTabs') ? getComputedStyle(document.querySelector('#rightDockTabs')).display : null,
          openMatches: Boolean(document.querySelector('body:has(#tailaiSpacesView.is-open)'))
        }))()`);
        assert.equal(dockWhileOpen.display, 'none', `${label} 打开 Spaces 时应隐藏悬浮停靠条`);
        assert.equal(dockWhileOpen.openMatches, true, `${label} 打开 Spaces 时 :has(#tailaiSpacesView.is-open) 应命中`);
        await assertBackButtonVisible('列表 404');
        await until(() => evaluate("Boolean(document.querySelector('#spwsBody [data-spws-act=\"retry-list\"]'))"), '主区列表报错重试按钮出现');
        assert.ok(
          (await evaluate("document.querySelector('#spwsBody').textContent")).includes('加载空间列表失败'),
          '主区缺少中文报错文案'
        );
        await assertZeroOverflow('列表 404 报错态');
        // 恢复 mock 后点击重试：列表恢复并自动选中首个空间
        stateRef.failSpaces = false;
        await click('#spwsBody [data-spws-act="retry-list"]');
        await until(() => evaluate("Boolean(document.querySelector('[data-space-id=\"sp_seed\"]'))"), '重试后列表恢复');
        // 收尾关闭，回到 (1) 的初始前置
        await click('[data-spws-act="back"]');
        await until(() => evaluate("document.querySelector('#tailaiSpacesView').hidden"), '404 场景后关闭');
        const dockAfterClose = await evaluate(`(() => ({
          display: document.querySelector('#rightDockTabs') ? getComputedStyle(document.querySelector('#rightDockTabs')).display : null,
          openMatches: Boolean(document.querySelector('body:has(#tailaiSpacesView.is-open)'))
        }))()`);
        if (dockAfterClose.openMatches || dockAfterClose.display !== dockDisplayBeforeOpen) {
          console.error('[停靠条恢复诊断]', JSON.stringify({ ...dockAfterClose, before: dockDisplayBeforeOpen }));
        }
        assert.equal(dockAfterClose.openMatches, false, `${label} 关闭 Spaces 后 :has(#tailaiSpacesView.is-open) 不应命中`);
        assert.equal(dockAfterClose.display, dockDisplayBeforeOpen,
          `${label} 关闭 Spaces 后停靠条 display 应恢复为打开前状态（${dockDisplayBeforeOpen}）`);

        // ── (0b) 回归：空列表 [] → 头部仍有「返回对话」且可关闭 ──
        stateRef.failSpaces = 'empty';
        await openSpaces('空列表场景');
        await until(() => evaluate("!document.querySelector('#spwsSideList [data-space-id]')"), '空列表侧栏无空间项');
        await assertBackButtonVisible('空列表');
        // 等待在途空间加载落定后空态出现（空间详情请求可能晚于列表返回）
        await until(() => evaluate("Boolean(document.querySelector('#spwsBody .spws-onboarding [data-spws-act=\"new-space\"]'))"), '空列表主区引导面板出现', 4000);
        const emptyHeadCount = await evaluate("document.querySelectorAll('#tailaiSpacesView .spws-head-name').length");
        if (emptyHeadCount !== 0) {
          console.error('[空态头部诊断]', JSON.stringify(await evaluate(`(() => ({
            head: document.querySelector('#spwsHead').innerHTML,
            view: document.querySelector('#tailaiSpacesView').className,
            state: window.TailAISpacesWorkspace.getState(),
            side: document.querySelector('#spwsSideList').innerHTML,
            body: document.querySelector('#spwsBody').innerHTML.slice(0, 500)
          }))()`)));
        }
        assert.equal(emptyHeadCount, 0, '空态不应保留重复的项目空间标题栏');
        assert.equal(await evaluate("document.querySelector('#spwsBody').textContent.includes('选择左侧空间')"), false, '空态不应再使用依赖左侧栏的误导文案');
        assert.equal(await evaluate("Boolean(document.querySelector('#spwsBody [data-spws-act=\"new-space\"]'))"), true, '空态应提供新建空间入口');
        await click('[data-spws-act="back"]');
        await until(() => evaluate("document.querySelector('#tailaiSpacesView').hidden"), '空列表场景后关闭');
        stateRef.failSpaces = false;

        // ── (1) 打开 Spaces：不破坏宿主主区 ──
        assert.equal(await evaluate("Boolean(document.querySelector('#promptInput'))"), true, '打开前宿主输入框应存在');
        await openSpaces('覆盖视图打开');
        assert.equal(await evaluate("Boolean(document.querySelector('#promptInput'))"), true, '打开 Spaces 后宿主输入框仍在（DOM 未破坏）');
        await assertZeroOverflow('Spaces 打开');
        // 四端不遮挡顶栏：视图紧贴 .floating-header 下方展开，顶栏按钮仍可点
        await assertHeaderNotCovered('Spaces 打开');
        await until(() => evaluate("Boolean(document.querySelector('[data-space-id=\"sp_seed\"]'))"), '空间列表加载完成');

        // 布局形态：桌面左 240px 列表；iPad/手机顶部水平胶囊条
        const layout = await evaluate(`(() => {
          const side = document.querySelector('.spws-side');
          const list = document.querySelector('.spws-side-list');
          return { width: side.getBoundingClientRect().width, dir: getComputedStyle(list).flexDirection };
        })()`);
        if (width >= 1181) {
          assert.ok(Math.abs(layout.width - 240) <= 8, '桌面侧栏应为 240px：实测 ' + layout.width);
          assert.equal(layout.dir, 'column', '桌面侧栏列表应为纵向');
        } else {
          assert.equal(layout.dir, 'row', '窄屏侧栏应为顶部水平胶囊条');
        }

        // ── (2) 选中种子空间，6 类卡片完整渲染 ──
        await click('[data-space-id="sp_seed"]');
        await until(() => evaluate("Boolean(document.querySelector('[data-card-id=\"card_status\"]'))"), '种子空间卡片渲染');
        for (const t of ['status', 'metrics', 'checklist', 'feed', 'digest', 'web_watch']) {
          assert.equal(
            await evaluate(`Boolean(document.querySelector('#spwsGrid [data-card-type="${t}"]'))`),
            true, `缺少 ${t} 类型卡片渲染`
          );
        }
        // metrics：tabular-nums 等宽数字
        const fv = await evaluate("getComputedStyle(document.querySelector('[data-card-id=\"card_metrics\"] .spws-metric-value')).fontVariantNumeric");
        assert.ok(String(fv).includes('tabular-nums'), '指标数字应为 tabular-nums：' + fv);
        // 头部元素：目标、目录徽章、待审批徽章
        assert.ok(await evaluate("document.querySelector('#spwsHead').textContent.includes('两周内上线新版官网')"), '空间目标未呈现');
        assert.equal(await evaluate("Boolean(document.querySelector('#spwsHead .spws-dir-badge'))"), true, '工作目录徽章缺失');
        assert.equal(await evaluate("document.querySelector('[data-spws-act=\"approvals\"]').textContent.includes('待审批 2')"), true, '待审批徽章计数错误');
        // 信息条：会话 / 记忆 / 触发器
        assert.equal(await evaluate("Boolean(document.querySelector('#spwsThreadsSection [data-thread-jump]'))"), true, '归属会话列表缺失');
        assert.equal(await evaluate("Boolean(document.querySelector('#spwsMemSection'))"), true, '空间记忆摘要缺失');
        assert.equal(await evaluate("Boolean(document.querySelector('#spwsTrigSection'))"), true, '触发器摘要缺失');
        await assertZeroOverflow('六类卡片渲染');

        // ── (3) 清单勾选：请求 + 状态同步 ──
        assert.equal(await evaluate("document.querySelector('[data-card-id=\"card_check\"] [data-check-item=\"ck2\"]').classList.contains('is-done')"), false, 'ck2 初始应为未完成');
        await click('[data-card-id="card_check"] [data-check-item="ck2"]');
        await until(
          () => stateRef.apiCalls.some((c) => c.method === 'POST' && c.pathname.endsWith('/cards/card_check/checklist-toggle')),
          'checklist-toggle 请求'
        );
        await until(
          () => evaluate("document.querySelector('[data-card-id=\"card_check\"] [data-check-item=\"ck2\"]').classList.contains('is-done')"),
          '勾选后状态同步为已完成'
        );
        const ck2Server = stateRef.findSpace('sp_seed').cards.find((c) => c.id === 'card_check').data.items.find((i) => i.id === 'ck2');
        assert.equal(ck2Server.done, true, '服务端清单状态未翻转');

        // ── (4) 新建卡片（XSS 载荷标题，验证严格转义 + 后端契约载荷） ──
        await click('[data-spws-act="new-card"]');
        await until(() => evaluate("Boolean(document.querySelector('#spwsCardTitle'))"), '新建卡片弹窗');
        // 类型切换：status -> metrics，验证动态表单（data.items 逐行「标签 | 数值 | 增减」）
        await click('.spws-type-opt[data-type="metrics"]');
        await until(() => evaluate("Boolean(document.querySelector('[data-f=\"metrics_lines\"]'))"), 'metrics 动态字段出现');
        await setInputValue('#spwsCardTitle', '<img src=x onerror="window.__spwsPwned=1">安全指标');
        await setInputValue('[data-f="metrics_lines"]', '安全巡检 | 1,024 | +3%');
        await click('#spwsCardGo');
        await until(() => evaluate("Boolean(document.querySelector('[data-card-id=\"card_new_1\"]'))"), '新卡片渲染');
        assert.equal(await evaluate("document.querySelectorAll('#spwsGrid img').length"), 0, '卡片网格内禁止出现 img（XSS 载荷必须转义）');
        assert.ok(
          (await evaluate("document.querySelector('[data-card-id=\"card_new_1\"] .spws-card-title').textContent")).includes('<img src=x'),
          'XSS 载荷应作为纯文本呈现'
        );
        assert.equal(await evaluate("window.__spwsPwned === undefined"), true, 'XSS 载荷被执行（onerror 触发）');
        assert.equal(
          await evaluate("document.querySelector('[data-card-id=\"card_new_1\"] .spws-metric-value').textContent"),
          '1,024', '新建 metrics 卡片数值未按 data.items 渲染'
        );

        // ── (5) 编辑卡片（PATCH，载荷严格含 card_type 与 data） ──
        await click('[data-card-id="card_metrics"] [data-card-act="edit"]');
        await until(() => evaluate("Boolean(document.querySelector('#spwsCardTitle'))"), '编辑卡片弹窗');
        assert.equal(await evaluate("document.querySelector('#spwsCardTitle').value"), '周活跃用户', '编辑弹窗应回填标题');
        assert.ok(
          (await evaluate("document.querySelector('[data-f=\"metrics_lines\"]').value")).includes('8,642'),
          '编辑弹窗应按 data.items 回填指标行'
        );
        await setInputValue('#spwsCardTitle', '周活跃用户（编辑后）');
        await click('#spwsCardGo');
        await until(
          () => stateRef.apiCalls.some((c) => c.method === 'PATCH' && c.pathname.endsWith('/cards/card_metrics')),
          'PATCH 卡片请求'
        );
        await until(
          () => evaluate("document.querySelector('[data-card-id=\"card_metrics\"] .spws-card-title').textContent.includes('编辑后')"),
          '编辑后标题同步'
        );

        // ── (6) 删除卡片（DELETE，含确认） ──
        await evaluate("window.confirm = () => true");
        await click('[data-card-id="card_new_1"] [data-card-act="del"]');
        await until(
          () => stateRef.apiCalls.some((c) => c.method === 'DELETE' && c.pathname.endsWith('/cards/card_new_1')),
          'DELETE 卡片请求'
        );
        await until(() => evaluate("!document.querySelector('[data-card-id=\"card_new_1\"]')"), '删除后卡片移除');

        // ── (7) 一句话目标新建空间（自动生成初始卡片） ──
        await click('[data-spws-act="new-space"]');
        await until(() => evaluate("Boolean(document.querySelector('#spwsNsName'))"), '新建空间向导');
        await setInputValue('#spwsNsName', '移动端提效专项');
        await setInputValue('#spwsNsGoal', '一个月内把移动端首屏耗时降低一半');
        assert.equal(await evaluate("document.querySelector('#spwsNsAuto').checked"), true, '自动生成初始卡片默认勾选');
        await click('#spwsNsGo');
        await until(
          () => stateRef.apiCalls.some((c) => c.method === 'POST' && c.pathname === '/api/spaces'),
          'POST /api/spaces 请求'
        );
        await until(() => evaluate("Boolean(document.querySelector('[data-space-id=\"sp_new_1\"]'))"), '新空间出现在侧栏');
        for (const t of ['status', 'metrics', 'checklist', 'feed', 'digest', 'web_watch']) {
          await until(
            () => evaluate(`Boolean(document.querySelector('#spwsGrid [data-card-type="${t}"]')) && document.querySelector('#spwsGrid [data-card-type="${t}"]').closest('#spwsGrid')`),
            `新空间自动卡片 ${t} 渲染`
          );
        }
        await assertZeroOverflow('新建空间后');

        // ── (8) 绑定已有会话（POST threads/{tid}） ──
        await click('[data-space-id="sp_seed"]');
        await until(() => evaluate("Boolean(document.querySelector('[data-card-id=\"card_status\"]'))"), '切回种子空间');
        await click('[data-spws-act="bind-thread"]');
        await until(() => evaluate("Boolean(document.querySelector('[data-bind-thread=\"thread_spaces_second\"]'))"), '绑定弹窗列出未绑定会话');
        await click('[data-bind-thread="thread_spaces_second"]');
        await until(
          () => stateRef.apiCalls.some((c) => c.method === 'POST' && c.pathname === '/api/spaces/sp_seed/threads/thread_spaces_second'),
          '绑定会话请求'
        );
        await until(
          () => evaluate("Boolean(document.querySelector('#spwsThreadsSection [data-thread-jump=\"thread_spaces_second\"]'))"),
          '绑定后归属会话列表更新'
        );

        // ── (9) 会话跳转：调用宿主选择会话并自动关闭 Spaces ──
        await click('#spwsThreadsSection [data-thread-jump="thread_spaces_main"]');
        await until(() => evaluate("!document.querySelector('#tailaiSpacesView').classList.contains('is-open')"), '跳转会话后 Spaces 关闭');
        assert.equal(await evaluate("Boolean(document.querySelector('#promptInput'))"), true, '跳转后宿主对话区完整');

        // ── (10) WS space_card_update 局部刷新（打开态） ──
        await openSpaces('重新打开');
        await until(() => evaluate("Boolean(document.querySelector('[data-card-id=\"card_metrics\"]'))"), '当前空间卡片就绪');
        const metricsBefore = await evaluate("document.querySelector('[data-card-id=\"card_metrics\"] .spws-metric-value').textContent");
        assert.equal(metricsBefore, '8,642', 'WS 刷新前指标值');
        // 等待在途的空间加载落定，避免整空间刷新覆盖 WS 局部更新
        await until(() => evaluate("window.TailAISpacesWorkspace.getState().spaceLoading === false && window.TailAISpacesWorkspace.getState().listLoading === false"), '空间加载落定');
        await evaluate(`window.TailAISpacesWorkspace.handleWsEvent({
          type: 'space_card_update',
          space_id: 'sp_seed',
          data: { card: { id: 'card_metrics', card_type: 'metrics', title: '周活跃用户（编辑后）', data: { items: [{ label: '周活跃用户', value: '9,872', delta: '+14%' }] } } }
        })`);
        await until(async () => (await evaluate("document.querySelector('[data-card-id=\"card_metrics\"] .spws-metric-value').textContent")) === '9,872', 'WS 局部刷新指标值（后端存储结构载荷归一化）');

        // ── (11) 返回对话：原对话主区完整恢复 ──
        await click('[data-spws-act="back"]');
        await until(() => evaluate("document.querySelector('#tailaiSpacesView').hidden"), 'Spaces 关闭后浮层隐藏');
        assert.equal(await evaluate("Boolean(document.querySelector('#promptInput'))"), true, '关闭后输入框仍在');
        assert.equal(await evaluate("Boolean(document.querySelector('#mainStage .floating-header'))"), true, '关闭后宿主头部仍在');
        await assertZeroOverflow('关闭恢复主区');

        // ── (12) 手机端输入框字号 >=16px ──
        if (width <= 640) {
          await openSpaces('复测打开');
          await click('[data-spws-act="new-space"]');
          await until(() => evaluate("Boolean(document.querySelector('#spwsNsName'))"), '向导弹窗（字号检查）');
          const fonts = await evaluate(`['#spwsNsName', '#spwsNsGoal'].map((sel) => {
            const el = document.querySelector(sel);
            return parseFloat(getComputedStyle(el).fontSize);
          })`);
          for (const px of fonts) assert.ok(px >= 16, '手机端弹窗输入框字号不足 16px：' + px);
          await evaluate("document.querySelector('[data-spws-modal-cancel]') && document.querySelector('[data-spws-modal-cancel]').click()");
          await click('[data-spws-act="back"]');
          await until(() => evaluate("document.querySelector('#tailaiSpacesView').hidden"), '字号检查后关闭');
        }

        // ── 零报错 ──
        const uncaught = await evaluate("window.__uncaughtErrors.slice(0, 5)");
        assert.deepEqual(uncaught, [], `[${label}] 页面未捕获错误：` + JSON.stringify(uncaught));
        assert.deepEqual(pageErrors, [], `[${label}] Runtime 异常：` + JSON.stringify(pageErrors.slice(0, 5)));
        console.log(`[视口 ${label}] 通过：开合 / 6 卡 / 勾选 / 卡片增改删 / XSS / 新建空间 / 绑定跳转 / WS 刷新 / 溢出 / 字号`);

        await dev('Target.closeTarget', { targetId });
        sessionListeners.delete(sessionId);
      } catch (err) {
        err.message = `[视口 ${label}] ` + err.message;
        throw err;
      } finally {
        await dev('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
      }
    }

    // 断言：REST 请求确实落到了约定的端点
    const paths = stateRef.apiCalls.map((c) => c.method + ' ' + c.pathname);
    for (const expect of [
      'POST /api/spaces',
      'POST /api/spaces/sp_seed/cards',
      'PATCH /api/spaces/sp_seed/cards/card_metrics',
      'DELETE /api/spaces/sp_seed/cards/card_new_1',
      'POST /api/spaces/sp_seed/cards/card_check/checklist-toggle',
      'POST /api/spaces/sp_seed/threads/thread_spaces_second',
    ]) {
      assert.ok(paths.includes(expect), '缺少 REST 调用：' + expect + '（实际：' + JSON.stringify(paths) + '）');
    }
    // 契约载荷断言：新建/编辑卡片请求体严格包含 card_type 与 data
    const postCard = stateRef.apiCalls.find((c) => c.method === 'POST' && c.pathname.endsWith('/cards') && c.body);
    assert.ok(postCard, '未记录到新建卡片请求体');
    assert.equal(postCard.body.card_type, 'metrics', '新建卡片请求体缺少 card_type');
    assert.ok(postCard.body.data && Array.isArray(postCard.body.data.items), '新建卡片请求体缺少 data.items');
    assert.equal(postCard.body.data.items[0].value, '1,024', '新建卡片 data.items 数值字段缺失');
    const patchCard = stateRef.apiCalls.find((c) => c.method === 'PATCH' && c.pathname.endsWith('/cards/card_metrics') && c.body);
    assert.ok(patchCard, '未记录到编辑卡片请求体');
    assert.equal(patchCard.body.card_type, 'metrics', '编辑卡片请求体缺少 card_type');
    assert.ok(patchCard.body.data && Array.isArray(patchCard.body.data.items), '编辑卡片请求体缺少 data.items');
    assert.equal(patchCard.body.title, '周活跃用户（编辑后）', '编辑卡片请求体标题字段缺失');
    const toggleBody = stateRef.apiCalls.find((c) => c.pathname.endsWith('/checklist-toggle') && c.body);
    assert.ok(toggleBody && typeof toggleBody.body.item_id === 'string', 'checklist-toggle 请求体缺少 item_id');
    console.log('[REST 契约] 通过：新建空间/卡片、PATCH、DELETE、checklist-toggle、threads 绑定均落到约定端点，载荷严格含 card_type 与 data');
  } finally {
    try { server.close(); } catch {}
    for (const socket of sockets) { try { socket.destroy(); } catch {} }
    try { if (cdp) cdp.close(); } catch {}
    try { if (browser) browser.kill(); } catch {}
    await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 入口
// ─────────────────────────────────────────────────────────────────────────────

(async () => {
  runStaticContractChecks();
  if (!fsSync.existsSync(bin)) {
    console.log('[浏览器矩阵] 跳过：未找到 CHROMIUM_BIN=' + bin);
    return;
  }
  await runBrowserMatrix();
  console.log('全部验收通过：静态契约 + 5 视口无头 Chromium 真机交互');
})().catch((err) => {
  console.error('[验收失败]', err && err.stack || err);
  process.exit(1);
});
