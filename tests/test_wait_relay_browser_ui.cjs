'use strict';
// 无头 Chromium 端到端验收：视觉重构后的 91_wait_relay.js 跨会话零耗接力交互闭环。
// 覆盖桌面/平板/手机 × 明暗主题实拍审图，以及 /relay、/remind 斜杠命令直弹、
// 等待横条停靠折叠、双行候选卡片摘要搜索与空白新对话 create_target 全链路。
// 实现：裸 Node + CDP（零第三方依赖），仿照同目录 live_tool_status_browser_ui.cjs 模板。

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');

const staticRoot = path.resolve(__dirname, '../static');
const shotDir = process.env.RELAY_SHOT_DIR ? path.resolve(process.env.RELAY_SHOT_DIR) : '/tmp/relay-ui-shots';
// Chromium 二进制：优先环境变量，其次安装目录，最后回退 /tmp/chromium。
const chromiumBin = process.env.CHROMIUM_BIN
  || (existsSync('/data/apps/tail-ai-hub/bin/chromium') ? '/data/apps/tail-ai-hub/bin/chromium' : '')
  || '/tmp/chromium';

// —— mock 会话 ID（全部 12 位十六进制，兼容 #thread= 深链正则）——
const TID_UP_RUNNING = 'a1b2c3d4e5f6'; // 运行中上游
const TID_UP_RUNNING_2 = 'a2b3c4d5e6f7'; // 第二个运行中上游：验证一键全选不是单选
const TID_UP_DONE = 'b2c3d4e5f6a1';    // 已完成上游（含甲骨文摘要）
const TID_UP_AWAIT = 'c3d4e5f6a1b2';   // 等待输入上游
const TID_DOWN = 'd4e5f6a1b2c3';       // 带 waiting_relay 的空闲下游
const TID_PLAIN = 'e5f6a1b2c3d4';      // 无首句需求的空闲会话

const UP_RUNNING_TITLE = '重构 /relay 交接弹窗的双行卡片和深浅双主题样式';
const UP_RUNNING_2_TITLE = '核对接力附件迁移与运行中会话全选回归';
const UP_DONE_TITLE = '排查甲骨文节点流量统计双倍计费并补单测';
const UP_AWAIT_TITLE = '核对生产 Caddy 路由与图标缓存版本';
const RELAY_PREVIEW = '待前置跑完后自动跑全量回归并输出发布说明';
const SUBMIT_PROMPT = '接力指令：前置会话完成后自动运行全量回归并输出发布说明';
const SEARCH_KEYWORD = '甲骨文节点流量';
const AGY_MODEL = 'gemini-4-neon-high';
const CODEX_MODEL = 'gpt-5-codex';
const AGY_ACCOUNT = 'a2';
const AGY_ACCOUNT_LABEL = 'Antigravity 账号乙';
const CODEX_ACCOUNT = 'x2';
const CODEX_ACCOUNT_LABEL = 'Codex 账号乙';

const modelEngines = () => [
  {
    id: 'agy', name: 'Antigravity', logged_in: true, installed: true, enabled: true,
    default_model: AGY_MODEL, supports_effort: false,
    preset_models: [
      { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon Low' },
      { id: AGY_MODEL, label: 'Gemini 4 Neon High' },
    ],
  },
  {
    id: 'codex', name: 'Codex', logged_in: true, installed: true, enabled: true,
    default_model: CODEX_MODEL, default_effort: 'high', supports_effort: true,
    efforts: ['low', 'medium', 'high'],
    preset_models: [
      { id: 'gpt-5-codex-mini', label: 'GPT-5 Codex Mini' },
      { id: CODEX_MODEL, label: 'GPT-5 Codex' },
    ],
  },
];

const engineAccounts = () => ({
  agy: { active: 'a1', items: [{ id: 'a1', name: 'Antigravity 账号甲' }, { id: AGY_ACCOUNT, name: AGY_ACCOUNT_LABEL }] },
  codex: { active: 'x1', items: [{ id: 'x1', name: 'Codex 账号甲' }, { id: CODEX_ACCOUNT, name: CODEX_ACCOUNT_LABEL }] },
});

const contentTypes = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

async function until(probe, label, timeout = 9000) {
  const deadline = performance.now() + timeout;
  let lastErr = null;
  while (performance.now() < deadline) {
    try {
      const val = await probe();
      if (val) return val;
    } catch (err) {
      lastErr = err; // 探针瞬时异常（如导航早期）允许重试
    }
    await pause(50);
  }
  throw new Error('等待超时：' + label + (lastErr ? '（最后异常：' + lastErr.message + '）' : ''));
}

// —— 极简 WebSocket 帧（服务端下行，无需掩码）——
function frame(opcode, payload) {
  const len = payload.length;
  const header = len < 126
    ? Buffer.from([128 | opcode, len])
    : len < 65536
      ? Buffer.from([128 | opcode, 126, len >> 8, len & 255])
      : Buffer.from([128 | opcode, 127, 0, 0, 0, 0, (len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255]);
  return Buffer.concat([header, payload]);
}
const wsSend = (sock, msg) => sock.write(frame(1, Buffer.from(JSON.stringify(msg))));
const closeFrame = code => frame(8, Buffer.from([code >> 8, code & 255]));

// —— mock 会话数据：覆盖运行中 / 已完成 / 等待输入 / 等待接力下游 / 无摘要空闲 五类 ——
function buildThreads() {
  const nowSec = Math.floor(Date.now() / 1000);
  const base = (id, title, extra) => Object.assign({
    id,
    title,
    workspace_dir: '/data/apps/tail-ai-hub/workspaces/default',
    preferred_engine: 'agy',
    preferred_model: AGY_MODEL,
    preferred_effort: 'high',
    preferred_account_mode: 'auto',
    preferred_account: '',
    permission_mode: 'auto',
    running: false,
    last_status: 'done',
    unread_done: 0,
    queued_count: 0,
    pinned: false,
    created_at: nowSec - 86400,
    updated_at: nowSec,
  }, extra);
  return [
    base(TID_DOWN, '发布回归下游会话', {
      last_done_at: nowSec - 3600,
      updated_at: nowSec - 3600,
      // 带 waiting_relay 的空闲下游：指向运行中上游 + 待发指令预览（触发侧栏常显徽标与停靠横条）。
      waiting_relay: {
        relay_id: 'rdown0001',
        status: 'waiting',
        watch_thread_ids: [TID_UP_RUNNING],
        titles: { [TID_UP_RUNNING]: UP_RUNNING_TITLE },
        watch_titles: [UP_RUNNING_TITLE],
        completed_ids: [],
        failed_ids: [],
        trigger_on: 'done',
        permission_mode: 'auto',
        attachments: [{ name: '接力说明.txt', rel_path: 'relay-files/rdown0001/接力说明.txt', size: 28, mime: 'text/plain' }],
        attachment_count: 1,
        prompt_preview: RELAY_PREVIEW,
      },
    }),
    base(TID_UP_RUNNING, UP_RUNNING_TITLE, {
      running: true,
      last_status: 'running',
      last_started_at: nowSec - 195, // 距今 3 分 15 秒
      first_user_head: UP_RUNNING_TITLE,
      updated_at: nowSec - 10,
    }),
    base(TID_UP_RUNNING_2, UP_RUNNING_2_TITLE, {
      running: true,
      last_status: 'running',
      last_started_at: nowSec - 120,
      first_user_head: UP_RUNNING_2_TITLE,
      updated_at: nowSec - 20,
    }),
    base(TID_UP_DONE, UP_DONE_TITLE, {
      last_status: 'done',
      last_duration_ms: 86000,
      last_done_at: nowSec - 600,
      first_user_head: UP_DONE_TITLE,
      updated_at: nowSec - 600,
    }),
    base(TID_UP_AWAIT, UP_AWAIT_TITLE, {
      awaiting_input: true,
      first_user_head: UP_AWAIT_TITLE,
      updated_at: nowSec - 900,
    }),
    base(TID_PLAIN, '随手记录的空白会话', {
      updated_at: nowSec - 7200, // 无 first_user_head：验证候选卡片回退文案
    }),
  ];
}

function buildBootstrap(memory) {
  return {
    threads: memory.threads,
    threads_version: 'v1',
    thread_history_enabled: true,
    workspaces: [{ path: '/data/apps/tail-ai-hub/workspaces/default', name: '默认远程 AI 空间' }],
    engines: modelEngines(),
    exits: [{ id: 'auto', short_name: '自动', name: '自动出口' }],
    context_windows: { 'agy:gemini-4-neon-high': 1000000, 'codex:gpt-5-codex': 1000000 },
    turn_controls: 1,
    slash_capabilities: {},
    custom_providers: [],
    engine_accounts: engineAccounts(),
    gateway_bindings: {},
    gateway_model_efforts: {},
    ui_prefs: {
      last_engine: 'agy', last_model: AGY_MODEL, last_effort: 'high',
      last_account_mode: 'auto', last_account: '',
    },
    model_pricing: {},
    default_account_meta: null,
  };
}

// —— mock POST /api/relays：记录请求体、新建下游会话并同步内存表 ——
function handleRelayCreate(memory, body, files = [], contentType = 'application/json') {
  memory.relayPosts.push({ ...body, files, contentType });
  const watchIds = Array.isArray(body.watch_thread_ids) ? body.watch_thread_ids.map(item => String(item)) : [];
  const titles = watchIds.map(id => {
    const row = memory.threads.find(item => item.id === id);
    return (row && row.title) || id;
  });
  const nowSec = Math.floor(Date.now() / 1000);
  const newTid = randomBytes(6).toString('hex');
  const rid = 'r' + newTid.slice(0, 7);
  const titlesMap = {};
  const attachments = (files.length ? files : (Array.isArray(body.attachments) ? body.attachments : [])).map((item) => ({
    name: String(item && item.name || '附件'),
    rel_path: 'relay-files/' + rid + '/' + String(item && item.name || 'attachment'),
    size: files.length ? Number(item.size) || 0 : Buffer.from(String(item && item.data || ''), 'base64').length,
    mime: files.length ? String(item.type || 'application/octet-stream') : 'application/octet-stream',
  }));
  watchIds.forEach((id, index) => { titlesMap[id] = titles[index]; });
  const relay = {
    id: rid,
    relay_id: rid,
    target_thread_id: newTid,
    thread_id: newTid,
    status: 'waiting',
    watch_thread_ids: watchIds,
    watch_titles: titles,
    titles: titlesMap,
    completed_ids: [],
    failed_ids: [],
    trigger_on: body.trigger_on === 'any_end' ? 'any_end' : 'done',
    auto_accept_recommended: body.auto_accept_recommended === true,
    handoff_mode: body.handoff_mode || 'none',
    permission_mode: body.permission_mode || 'auto',
    attachments,
    attachment_count: attachments.length,
    prompt_preview: String(body.prompt || ''),
    created_at: nowSec,
    updated_at: nowSec,
  };
  // 下游会话带完整 waiting_relay，确保紧随其后的 GET /api/threads/{newTid} 与 WS 快照都齐备。
  const target = {
    id: newTid,
    title: '接力下游 · ' + (titles[0] || '前置任务'),
    workspace_dir: '/data/apps/tail-ai-hub/workspaces/default',
    preferred_engine: String(body.engine || 'agy'),
    preferred_model: String(body.model || AGY_MODEL),
    preferred_effort: String(body.reasoning_effort || ''),
    preferred_account_mode: String(body.preferred_account_mode || 'auto'),
    preferred_account: String(body.preferred_account || ''),
    permission_mode: String(body.permission_mode || 'auto'),
    running: false,
    last_status: 'done',
    unread_done: 0,
    queued_count: 0,
    created_at: nowSec,
    updated_at: nowSec,
    waiting_relay: {
      relay_id: rid,
      status: 'waiting',
      watch_thread_ids: watchIds,
      watch_titles: titles,
      titles: titlesMap,
      completed_ids: [],
      failed_ids: [],
      trigger_on: relay.trigger_on,
      permission_mode: relay.permission_mode,
      attachments: relay.attachments,
      attachment_count: relay.attachment_count,
      prompt_preview: relay.prompt_preview,
    },
  };
  memory.threads.unshift(target);
  memory.relays.push(relay);
  memory.relayTargets.push(newTid);
  return { relay, target_thread: target };
}

const readBody = req => new Promise(resolve => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => resolve(Buffer.concat(chunks)));
  req.on('error', () => resolve(Buffer.alloc(0)));
});

function parseMultipart(raw, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ''));
  if (!match) throw new Error('multipart 请求缺少 boundary');
  const delimiter = Buffer.from('--' + (match[1] || match[2]));
  let payload = {}, files = [], cursor = raw.indexOf(delimiter);
  while (cursor >= 0) {
    cursor += delimiter.length;
    if (raw.subarray(cursor, cursor + 2).toString() === '--') break;
    if (raw.subarray(cursor, cursor + 2).toString() === '\r\n') cursor += 2;
    const end = raw.indexOf(delimiter, cursor);
    if (end < 0) throw new Error('multipart 分块未闭合');
    let part = raw.subarray(cursor, end);
    if (part.subarray(-2).toString() === '\r\n') part = part.subarray(0, -2);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd < 0) throw new Error('multipart 分块缺少头');
    const headers = part.subarray(0, headerEnd).toString('utf8');
    const content = part.subarray(headerEnd + 4);
    const name = /(?:^|\r\n)Content-Disposition:[^\r\n]*\bname="([^"]*)"/i.exec(headers)?.[1];
    const filename = /(?:^|\r\n)Content-Disposition:[^\r\n]*\bfilename="([^"]*)"/i.exec(headers)?.[1];
    const type = /(?:^|\r\n)Content-Type:\s*([^\r\n]+)/i.exec(headers)?.[1]?.trim() || 'application/octet-stream';
    if (name === 'payload') payload = JSON.parse(content.toString('utf8') || '{}');
    if (name === 'files') files.push({name:filename || 'attachment',type,size:content.length,data:content.toString('base64')});
    cursor = end;
  }
  return {body:payload,files,contentType:String(contentType || '')};
}

async function readRequestBody(req) {
  const raw = await readBody(req);
  const contentType = String(req.headers['content-type'] || '');
  if (/multipart\/form-data/i.test(contentType)) return parseMultipart(raw, contentType);
  return {body:JSON.parse(raw.toString('utf8') || '{}'),files:[],contentType};
}

async function main() {
  // 服务端共享内存态（跨用例保留，relayPosts 断言依赖此前提）。
  const memory = { threads: buildThreads(), relays: [], relayPosts: [], relayPatches: [], relayTargets: [], reminderPosts: [] };
  let server = null;
  let browser = null;
  let cdp = null;
  let profileDir = null;
  let eventsSocket = null;
  const threadSockets = new Map();
  const sockets = new Set();
  // 断言记录：全部交互硬断言与视口硬指标，最终写入 report.json。
  const records = [];
  const viewports = [];
  const screenshots = [];
  const consoleErrors = [];
  const pageErrors = [];
  let finalOk = false;

  const record = (label, detail) => { records.push({ label, ok: true, detail: detail || '' }); };
  const must = (cond, label, detail) => {
    records.push({ label, ok: Boolean(cond), detail: detail || '' });
    assert.ok(cond, label + (detail ? ' :: ' + detail : ''));
  };

  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const json = (data, status = 200) => res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    }).end(JSON.stringify(data));
    try {
      if (pathname === '/api/bootstrap') return json(buildBootstrap(memory));
      if (pathname === '/api/auth/status') return json({
        unlocked: true, has_password: false, has_passcode: false, admin_node_bypass: false, username: '',
      });
      if (pathname === '/api/threads' && req.method === 'GET') return json({ threads: memory.threads });
      if (pathname === '/api/engines' && req.method === 'GET') return json({ engines: modelEngines() });
      const mAccounts = pathname.match(/^\/api\/engine-accounts\/(agy|codex)$/);
      if (mAccounts && req.method === 'GET') return json(engineAccounts()[mAccounts[1]]);
      const mDetail = pathname.match(/^\/api\/threads\/([0-9a-f]{12})$/);
      if (mDetail) {
        const row = memory.threads.find(item => item.id === mDetail[1]);
        return row ? json({ thread: row, messages: [], version: 'v1', compact_events: [], compaction_status: null })
          : json({ detail: '会话不存在' }, 404);
      }
      if (pathname === '/api/relays' && req.method === 'POST') {
        const {body,files,contentType} = await readRequestBody(req);
        return json(handleRelayCreate(memory, body, files, contentType));
      }
      const mRelayPatch = pathname.match(/^\/api\/threads\/([0-9a-f]{12})\/relays\/([^/]+)$/);
      if (mRelayPatch && req.method === 'PATCH') {
        const {body,files,contentType} = await readRequestBody(req);
        memory.relayPatches.push({ thread_id: mRelayPatch[1], relay_id: mRelayPatch[2], body, files, contentType });
        const target = memory.threads.find(item => item.id === mRelayPatch[1]);
        const relay = memory.relays.find(item => item.id === mRelayPatch[2] || item.relay_id === mRelayPatch[2]);
        const currentRelay = relay || (target && target.waiting_relay) || {};
        if (target) {
          target.preferred_engine = String(body.engine || target.preferred_engine || 'agy');
          target.preferred_model = String(body.model || target.preferred_model || AGY_MODEL);
          target.preferred_effort = String(body.reasoning_effort || '');
          target.preferred_account_mode = String(body.preferred_account_mode || 'auto');
          target.preferred_account = String(body.preferred_account || '');
          target.permission_mode = String(body.permission_mode || target.permission_mode || 'auto');
          if (target.waiting_relay) {
            target.waiting_relay.permission_mode = target.permission_mode;
            target.waiting_relay.prompt_preview = String(body.prompt || target.waiting_relay.prompt_preview || '');
            target.waiting_relay.watch_thread_ids = Array.isArray(body.watch_thread_ids) ? body.watch_thread_ids : target.waiting_relay.watch_thread_ids;
          }
        }
        if (relay) {
          relay.prompt = String(body.prompt || relay.prompt || '');
          relay.prompt_preview = relay.prompt;
          relay.watch_thread_ids = Array.isArray(body.watch_thread_ids) ? body.watch_thread_ids : relay.watch_thread_ids;
        }
        const savedRelay = Object.assign({}, currentRelay, {
          id: currentRelay.id || currentRelay.relay_id || mRelayPatch[2],
          relay_id: currentRelay.relay_id || currentRelay.id || mRelayPatch[2],
          target_thread_id: currentRelay.target_thread_id || mRelayPatch[1],
          status: currentRelay.status || 'waiting',
          watch_thread_ids: Array.isArray(body.watch_thread_ids) ? body.watch_thread_ids : (currentRelay.watch_thread_ids || []),
          watch_titles: Array.isArray(body.watch_titles) ? body.watch_titles : (currentRelay.watch_titles || []),
          completed_ids: Array.isArray(body.completed_ids) ? body.completed_ids : (currentRelay.completed_ids || []),
          failed_ids: Array.isArray(body.failed_ids) ? body.failed_ids : (currentRelay.failed_ids || []),
          trigger_on: body.trigger_on || currentRelay.trigger_on || 'done',
          auto_accept_recommended: body.auto_accept_recommended != null
            ? body.auto_accept_recommended === true : currentRelay.auto_accept_recommended === true,
          handoff_mode: body.handoff_mode != null ? body.handoff_mode : (currentRelay.handoff_mode || ''),
          permission_mode: body.permission_mode || currentRelay.permission_mode || 'auto',
          attachments: currentRelay.attachments || [],
          attachment_count: currentRelay.attachment_count || 0,
          prompt: body.prompt || currentRelay.prompt || '',
          prompt_preview: body.prompt || currentRelay.prompt_preview || currentRelay.prompt || '',
        });
        return json({ relay: savedRelay, target_thread: target });
      }
      if (pathname === '/api/reminders/settings') {
        return json(req.method === 'POST'
          ? { long_task_threshold_min: 30, question_timeout_min: 10 }
          : { long_task_threshold_min: 30, question_timeout_min: 10 });
      }
      const mRemind = pathname.match(/^\/api\/threads\/([0-9a-f]{12})\/reminder$/);
      if (mRemind && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse(await readBody(req) || '{}'); } catch (_) { body = {}; }
        memory.reminderPosts.push({ thread_id: mRemind[1], push_when_done: body.push_when_done === true });
        return json({ reminder: { thread_id: mRemind[1], push_when_done: body.push_when_done === true } });
      }
      if (pathname === '/api/inbox') return json({ counts: { all: 0 }, items: [] });
      if (pathname === '/api/ui-prefs') return json({ ui_prefs: {} });
      if (pathname.startsWith('/api/')) return json({ ok: true });
      // —— 静态资源：真实的 index.html / app.js / app.css / 字体 / 图标等 ——
      const relative = pathname === '/' ? 'index.html'
        : pathname === '/favicon.ico' ? 'icon.svg'
        : pathname.replace(/^\/(?:static\/)?/, '');
      const file = path.resolve(staticRoot, relative);
      if (!file.startsWith(staticRoot + path.sep)) return res.writeHead(404).end();
      try {
        const bytes = await fs.readFile(file);
        return res.writeHead(200, {
          'Content-Type': contentTypes[path.extname(file)] || 'application/octet-stream',
          'Cache-Control': 'no-store',
        }).end(bytes);
      } catch (_) {
        return res.writeHead(404).end();
      }
    } catch (err) {
      return json({ detail: String((err && err.message) || err) }, 500);
    }
  });

  server.on('upgrade', (req, socket) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname !== '/ws/events' && !pathname.startsWith('/ws/threads/')) return socket.destroy();
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    // 客户端心跳（ping 文本帧）无需回应；仅处理对端关闭帧。
    socket.on('data', bytes => { if ((bytes[0] & 15) === 8 && !socket.writableEnded) socket.end(closeFrame(1000)); });
    if (pathname === '/ws/events') {
      // 全量事件快照：携带完整线程对象（含 waiting_relay / first_user_head / last_status）。
      eventsSocket = socket;
      wsSend(socket, {
        type: 'events_snapshot',
        version: 'v1',
        threads: memory.threads,
        context_windows: { 'agy:gemini-4-neon-high': 1000000, 'codex:gpt-5-codex': 1000000 },
      });
    } else {
      const tid = decodeURIComponent(pathname.slice('/ws/threads/'.length));
      threadSockets.set(tid, socket);
      const row = memory.threads.find(item => item.id === tid) || null;
      wsSend(socket, { type: 'snapshot', thread: row, messages: [], compact_events: [], version: 'v1' });
    }
  });

  // —— 页面内探针（字符串常量，避免每处拼接转义出错）——
  // 等待横条停靠状态：宿主显隐、旧版残留、相邻关系、文案与折叠态。
  const BANNER_PROBE_JS = `(() => {
    const tray = document.getElementById('waitRelayTray');
    const banner = tray ? tray.querySelector('.wr-wait-banner') : null;
    const stream = document.getElementById('chatStream');
    const body = banner ? banner.querySelector('.wr-wait-body') : null;
    return {
      hasTray: Boolean(tray),
      trayHidden: tray ? tray.hidden : null,
      hasBanner: Boolean(banner),
      inStreamLegacy: Boolean(stream && stream.querySelector('.wr-wait-banner')),
      nextIsQueue: Boolean(tray && tray.nextElementSibling && tray.nextElementSibling.id === 'queueTray'),
      inIsland: Boolean(tray && tray.closest('.composer-island')),
      collapsed: Boolean(banner && banner.classList.contains('is-collapsed')),
      bodyDisplay: body ? getComputedStyle(body).display : null,
      titleText: banner && banner.querySelector('.wr-wait-title') ? banner.querySelector('.wr-wait-title').textContent : '',
      countText: banner && banner.querySelector('.wr-wait-count') ? banner.querySelector('.wr-wait-count').textContent : '',
      upstreams: banner ? Array.from(banner.querySelectorAll('.wr-wait-item')).map(item => ({
        name: item.querySelector('.wr-wait-name') ? item.querySelector('.wr-wait-name').textContent : '',
        status: item.querySelector('.wr-pill') ? item.querySelector('.wr-pill').textContent : '',
      })) : [],
      promptText: banner && banner.querySelector('.wr-wait-prompt') ? banner.querySelector('.wr-wait-prompt').textContent : '',
      modelText: banner && banner.querySelector('.wr-wait-model') ? banner.querySelector('.wr-wait-model').textContent : '',
      modelFull: banner && banner.querySelector('.wr-wait-model-full') ? banner.querySelector('.wr-wait-model-full').textContent : '',
      modelCompact: banner && banner.querySelector('.wr-wait-model-compact') ? banner.querySelector('.wr-wait-model-compact').textContent : '',
      modelVisible: banner && banner.querySelector('.wr-wait-model') ? (() => {
        const full = banner.querySelector('.wr-wait-model-full');
        const compact = banner.querySelector('.wr-wait-model-compact');
        const visible = el => el && getComputedStyle(el).display !== 'none' ? el.textContent : '';
        return visible(full) || visible(compact) || '';
      })() : '',
      permissionText: banner && banner.querySelector('.wr-wait-mode') ? banner.querySelector('.wr-wait-mode').textContent : '',
      attachmentText: banner && banner.querySelector('.wr-wait-att') ? banner.querySelector('.wr-wait-att').textContent : '',
      toggleText: banner && banner.querySelector('.wr-wait-toggle') ? banner.querySelector('.wr-wait-toggle').textContent : '',
      bannerRect: banner ? (r => ({ x: r.x, y: r.y, width: r.width, height: r.height }))(banner.getBoundingClientRect()) : null,
    };
  })()`;
  // 候选卡片探针：弹窗内双行卡片的结构化信息。
  const MODAL_PROBE_JS = `(() => {
    const modal = document.getElementById('wr-relay-modal');
    if (!modal) return null;
    const cards = Array.from(modal.querySelectorAll('.wr-cand'));
    return {
      exists: true,
      count: cards.length,
      cards: cards.map(c => ({
        id: c.getAttribute('data-wr-cand'),
        name: c.querySelector('.wr-cand-name') ? c.querySelector('.wr-cand-name').textContent : '',
        status: c.querySelector('.wr-cand-status') ? c.querySelector('.wr-cand-status').textContent : '',
        summary: c.querySelector('.wr-cand-row2') ? c.querySelector('.wr-cand-row2').textContent : '',
        selected: c.classList.contains('is-selected'),
      })),
      filterValue: modal.querySelector('.wr-filter') ? modal.querySelector('.wr-filter').value : '',
      emptyHint: modal.querySelector('.wr-cands-empty') ? modal.querySelector('.wr-cands-empty').textContent : '',
      subText: modal.querySelector('.wr-modal-sub') ? modal.querySelector('.wr-modal-sub').textContent : '',
      promptPlaceholder: modal.querySelector('.wr-prompt') ? modal.querySelector('.wr-prompt').placeholder : '',
      handoffLabel: Array.from(modal.querySelectorAll('.wr-field-label')).find(el => el.textContent === '发送内容') ? '发送内容' : '',
      handoffs: Array.from(modal.querySelectorAll('[data-wr-handoff]')).map(btn => ({
        value: btn.getAttribute('data-wr-handoff'),
        text: btn.textContent,
        selected: btn.classList.contains('is-selected'),
        rect: (r => ({ x: r.x, y: r.y, width: r.width, height: r.height, top: r.top, bottom: r.bottom }))(btn.getBoundingClientRect()),
      })),
      handoffHint: (() => {
        const seg = modal.querySelector('.wr-seg:has([data-wr-handoff])');
        const hint = seg && seg.parentElement ? seg.parentElement.querySelector('.wr-field-hint') : null;
        return hint ? hint.textContent : '';
      })(),
      selectRunning: (() => {
        const btn = modal.querySelector('[data-wr-action="select-running"]');
        return btn ? {
          text: btn.textContent, pressed: btn.getAttribute('aria-pressed'), disabled: btn.disabled,
          scrollWidth: btn.scrollWidth, clientWidth: btn.clientWidth,
          rect: (r => ({ x: r.x, y: r.y, width: r.width, height: r.height, top: r.top, bottom: r.bottom }))(btn.getBoundingClientRect()),
        } : null;
      })(),
      permissions: Array.from(modal.querySelectorAll('[data-wr-permission-mode]')).map(btn => ({
        value: btn.getAttribute('data-wr-permission-mode'), text: btn.textContent,
        selected: btn.classList.contains('is-selected'), pressed: btn.getAttribute('aria-pressed'),
        scrollWidth: btn.scrollWidth, clientWidth: btn.clientWidth,
        rect: (r => ({ x: r.x, y: r.y, width: r.width, height: r.height, top: r.top, bottom: r.bottom }))(btn.getBoundingClientRect()),
      })),
      permissionHint: (() => {
        const seg = modal.querySelector('.wr-permission-seg');
        const hint = seg && seg.parentElement ? seg.parentElement.querySelector('.wr-field-hint') : null;
        return hint ? hint.textContent : '';
      })(),
      attachmentBar: (() => {
        const bar = modal.querySelector('.wr-att-bar');
        return bar ? { text: bar.textContent, hasInput: Boolean(bar.querySelector('input[type="file"][multiple]')) } : null;
      })(),
      attachmentChips: Array.from(modal.querySelectorAll('.wr-att-chip')).map(chip => ({
        name: chip.querySelector('.wr-att-name') ? chip.querySelector('.wr-att-name').textContent : '',
        existing: chip.getAttribute('data-wr-existing'),
      })),
    };
  })()`;
  // 执行模型探针：折叠占位、引擎/分组档位/独立深度与账号锁的完整结构化状态。
  const MODEL_PROBE_JS = `(() => {
    const modal = document.getElementById('wr-relay-modal');
    if (!modal) return null;
    const panel = modal.querySelector('.wr-model-panel');
    const trigger = modal.querySelector('.wr-model-trigger');
    const accountBar = modal.querySelector('.wr-model-accounts');
    const accountRow = modal.querySelector('.wr-model-account-row');
    const pick = (sel, attr) => Array.from(modal.querySelectorAll(sel)).map(el => ({
      id: el.getAttribute(attr) || '', label: el.textContent || '', selected: el.classList.contains('is-selected'),
      expanded: el.getAttribute('aria-expanded'),
    }));
    const rect = el => el ? (r => ({ x: r.x, y: r.y, width: r.width, height: r.height, top: r.top, bottom: r.bottom }))(el.getBoundingClientRect()) : null;
    return {
      nativeSelects: modal.querySelectorAll('select').length,
      panelDisplay: panel ? getComputedStyle(panel).display : null,
      panelHeight: panel ? panel.getBoundingClientRect().height : null,
      panelOpen: panel ? panel.classList.contains('is-open') : false,
      panelRect: rect(panel),
      triggerExpanded: trigger ? trigger.getAttribute('aria-expanded') : null,
      triggerMain: trigger && trigger.querySelector('.wr-model-trigger-main') ? trigger.querySelector('.wr-model-trigger-main').textContent : '',
      triggerMainTitle: trigger && trigger.querySelector('.wr-model-trigger-main') ? trigger.querySelector('.wr-model-trigger-main').title : '',
      triggerState: trigger && trigger.querySelector('.wr-model-trigger-state') ? trigger.querySelector('.wr-model-trigger-state').textContent : '',
      accountBadge: trigger && trigger.querySelector('.wr-model-account-badge') ? trigger.querySelector('.wr-model-account-badge').textContent : '',
      accountBadgeHidden: trigger && trigger.querySelector('.wr-model-account-badge') ? trigger.querySelector('.wr-model-account-badge').hidden : null,
      engines: pick('[data-wr-engine]', 'data-wr-engine'),
      models: pick('[data-wr-model]', 'data-wr-model'),
      groups: pick('[data-wr-model-group]', 'data-wr-model-group'),
      efforts: pick('[data-wr-effort]', 'data-wr-effort'),
      effortBars: modal.querySelectorAll('.wr-model-efforts').length,
      levelBars: modal.querySelectorAll('.wr-model-levels').length,
      levelDisplay: modal.querySelector('.wr-model-levels') ? getComputedStyle(modal.querySelector('.wr-model-levels')).display : null,
      levelWrap: modal.querySelector('.wr-model-levels') ? getComputedStyle(modal.querySelector('.wr-model-levels')).flexWrap : null,
      levelAlign: modal.querySelector('.wr-model-levels') ? getComputedStyle(modal.querySelector('.wr-model-levels')).alignItems : null,
      levelGap: modal.querySelector('.wr-model-levels') ? getComputedStyle(modal.querySelector('.wr-model-levels')).gap : null,
      levelOptionCards: modal.querySelectorAll('.wr-model-levels .wr-model-option').length,
      levelPills: Array.from(modal.querySelectorAll('.wr-model-levels [data-wr-model]')).map(el => ({
        model: el.getAttribute('data-wr-model'),
        level: el.getAttribute('data-wr-level'),
        pill: el.classList.contains('wr-model-pill'),
        height: el.getBoundingClientRect().height,
        pressed: el.getAttribute('aria-pressed'),
        selected: el.classList.contains('is-selected'),
      })),
      accountsDisplay: accountBar ? getComputedStyle(accountBar).display : null,
      accountsHidden: accountBar ? accountBar.hidden : null,
      accounts: pick('[data-wr-account]', 'data-wr-account'),
      accountText: accountRow && accountRow.querySelector('.wr-model-account-text') ? accountRow.querySelector('.wr-model-account-text').textContent : '',
      accountAction: accountRow && accountRow.querySelector('[data-wr-account-action]') ? accountRow.querySelector('[data-wr-account-action]').textContent : '',
      subLabels: Array.from(modal.querySelectorAll('.wr-model-sub-label')).map(el => el.textContent),
    };
  })()`;
  // 视口硬指标探针：横向溢出 / 核心按钮视口裁切 / wr 系禁用 backdrop-filter。
  const UI_HEALTH_JS = `(() => {
    const issues = { overflows: [], clipped: [], backdrop: [] };
    const overflowSels = ['html', 'body', '#appShell', '#mainStage', '#chatScroll', '#chatStream',
      '.composer-stage', '.composer-inner', '.composer-island', '#waitRelayTray',
      '.wr-wait-banner', '.wr-wait-head', '.wr-wait-actions',
      '.wr-model-panel', '.wr-model-inner', '.wr-model-engines', '.wr-model-list',
      '.wr-model-efforts', '.wr-model-levels', '.wr-model-account-row', '.wr-model-accounts',
      '.wr-field-head', '.wr-permission-seg', '.wr-att-bar', '.wr-att-list',
      '#sidebar', '#threadList', '.wr-modal', '.wr-modal-body', '.wr-modal-foot', '.wr-cands', '.wr-seg'];
    for (const sel of overflowSels) {
      for (const el of document.querySelectorAll(sel)) {
        if (el.scrollWidth > el.clientWidth) issues.overflows.push(sel + ':' + el.scrollWidth + '>' + el.clientWidth);
      }
    }
    const checkSels = ['.wr-wait-toggle', '.wr-wait-actions .wr-btn', '#promptInput', '#sendBtn',
      '.wr-modal-close', '.wr-modal-foot [data-wr-action="submit"]', '.wr-modal-foot [data-wr-action="close"]', '.wr-search-clear',
      '[data-wr-handoff]', '[data-wr-permission-mode]', '.wr-model-trigger',
      '[data-wr-action="select-running"]', '[data-wr-action="pick-files"]', '.wr-att-chip', '.wr-att-remove'];
    for (const sel of checkSels) {
      for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      if (!el.getClientRects().length) continue; // 未渲染（如隐藏态）不参与裁切判定
      if (r.width <= 0 || r.height <= 0) { issues.clipped.push(sel + ':zero-size'); continue; }
      const scrollBody = el.closest('.wr-modal-body');
      const verticalScrollable = Boolean(scrollBody && scrollBody.scrollHeight > scrollBody.clientHeight);
      const horizontalOutside = r.left < -1 || r.right > window.innerWidth + 1;
      const verticalOutside = r.top < -1 || r.bottom > window.innerHeight + 1;
      // 弹窗正文是可滚动区域：展开模型面板后，下方发送内容/触发时机允许随滚动移出视口；
      // 固定头部/底部按钮与横向边界仍必须严格可见。
      if (horizontalOutside || (verticalOutside && !verticalScrollable)) {
        issues.clipped.push(sel + ':out-of-viewport(' + Math.round(r.left) + ',' + Math.round(r.right) + ',' + Math.round(r.top) + ',' + Math.round(r.bottom) + ')');
      }
      }
    }
    for (const el of document.querySelectorAll('[class*="wr-"]')) {
      const f = getComputedStyle(el).backdropFilter;
      if (f && f !== 'none') issues.backdrop.push(el.className + ':' + f);
    }
    return issues;
  })()`;

  const clickSelJs = sel => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`;
  const typeIntoJs = (sel, text) => `(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return false;
    el.value = ${JSON.stringify(text)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`;

  try {
    await fs.mkdir(shotDir, { recursive: true });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-wait-relay-ui-'));
    browser = spawn(chromiumBin, [
      '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`, 'about:blank',
    ], { stdio: 'ignore' });
    const [port, devtools] = await until(async () => {
      const text = await fs.readFile(path.join(profileDir, 'DevToolsActivePort'), 'utf8').catch(() => '');
      const lines = text.trim().split('\n').filter(Boolean);
      return lines.length === 2 ? lines : null;
    }, 'Chromium 调试端口', 15000);
    cdp = new WebSocket(`ws://127.0.0.1:${port}${devtools}`);
    await once(cdp, 'open');

    let seq = 0;
    const pending = new Map();
    const listeners = new Set();
    cdp.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id && pending.has(msg.id)) pending.get(msg.id)(msg);
      for (const fn of listeners) fn(msg);
    });
    const dev = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP 超时：' + method)); }, 15000);
      pending.set(id, resp => {
        clearTimeout(timer);
        pending.delete(id);
        if (resp.error) reject(new Error(method + ': ' + resp.error.message));
        else resolve(resp.result);
      });
      cdp.send(JSON.stringify({ id, method, params, sessionId }));
    });

    const origin = `http://127.0.0.1:${server.address().port}`;

    // —— 单用例上下文：独立浏览器上下文（隔离 sessionStorage / localStorage）+ CDP 会话 ——
    async function runCase(tc, flow) {
      // 每个用例重置会话表（保留 relayPosts / relayTargets 供跨用例全局断言），
      // 避免前一用例提交新建的下游会话污染后续候选清单数量。
      memory.threads = buildThreads();
      const { browserContextId } = await dev('Target.createBrowserContext');
      const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true });
      const session = (m, p) => dev(m, p, sessionId);
      const caseErrors = [];
      const caseConsole = [];
      const caseNetwork = [];
      const onEvent = msg => {
        if (msg.sessionId !== sessionId) return;
        if (msg.method === 'Runtime.exceptionThrown') {
          const detail = msg.params.exceptionDetails;
          const text = (detail.exception && detail.exception.description) || detail.text;
          caseErrors.push(text);
          pageErrors.push(tc.name + '：' + text);
        }
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
          const text = msg.params.args.map(a => a.value ?? a.description ?? '').join(' ');
          caseConsole.push(text);
          consoleErrors.push(tc.name + '：' + text);
        }
        if (msg.method === 'Network.responseReceived') {
          const r = msg.params.response;
          caseNetwork.push({ url: r.url, status: r.status, type: msg.params.type });
        }
        if (msg.method === 'Network.loadingFailed') {
          caseNetwork.push({ url: msg.params.requestId, error: msg.params.errorText, canceled: msg.params.canceled });
        }
      };
      listeners.add(onEvent);
      const evalJs = async expr => {
        const resp = await session('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
        if (resp.exceptionDetails) {
          throw new Error((resp.exceptionDetails.exception && resp.exceptionDetails.exception.description)
            || resp.exceptionDetails.text || '页面执行异常');
        }
        return resp.result.value;
      };
      const snap = async name => {
        const { data } = await session('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        const file = path.join(shotDir, name);
        await fs.writeFile(file, Buffer.from(data, 'base64'));
        screenshots.push(file);
        record('截图输出：' + name);
        return file;
      };
      const sendThreadSnapshot = async (thread, marker) => {
        const socket = await until(() => {
          const current = threadSockets.get(thread.id);
          return current && !current.destroyed ? current : null;
        }, tc.name + '：目标会话线程 WS 已连接', 6000);
        wsSend(socket, {
          type: 'snapshot', thread, version: 'v1', compact_events: [],
          messages: marker ? [{ id: marker, role: 'user', content: marker }] : [],
        });
      };
      const sendEvents = async msg => {
        const socket = await until(() => eventsSocket && !eventsSocket.destroyed ? eventsSocket : null,
          tc.name + '：全局事件 WS 已连接', 6000);
        wsSend(socket, msg);
      };
      const ctx = { tc, session, evalJs, snap, sendThreadSnapshot, sendEvents };
      const viewportEntry = {
        name: tc.name,
        width: tc.width,
        height: tc.height,
        theme: tc.theme,
        device_scale_factor: 2,
        overflows: [],
        clipped: [],
        backdrop: [],
        page_errors: [],
        console_errors: [],
        network_requests: [],
      };
      viewports.push(viewportEntry);
      try {
        await session('Page.enable');
        await session('Runtime.enable');
        await session('Network.enable');
        await session('Network.setBypassServiceWorker', { bypass: true });
        await session('Emulation.setDeviceMetricsOverride', {
          width: tc.width, height: tc.height, deviceScaleFactor: 2, mobile: tc.touch,
        });
        await session('Emulation.setTouchEmulationEnabled', { enabled: tc.touch, maxTouchPoints: 5 });
        await session('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: tc.theme }] });
        // 首次推荐设置向导由 tailai:onboarding:v1 的 skipped 记录拦截，避免遮挡接力实拍。
        await session('Page.addScriptToEvaluateOnNewDocument', {
          source: `localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status:'skipped',at:Date.now()}));`,
        });
        // 主题经 localStorage.tailai_theme 注入，保证 index.html 内联脚本先于应用生效。
        await session('Page.addScriptToEvaluateOnNewDocument', {
          source: `localStorage.setItem('tailai_theme', ${JSON.stringify(tc.theme)});`,
        });
        await session('Page.navigate', { url: origin + '/' });
        // —— 共享交互步骤（绑定当前用例的 evalJs / snap）——
        const step = makeSteps(ctx);
        await flow(step);
        viewportEntry.overflows = step.lastHealth.overflows || [];
        viewportEntry.clipped = step.lastHealth.clipped || [];
        viewportEntry.backdrop = step.lastHealth.backdrop || [];
        viewportEntry.page_errors = caseErrors.slice();
        viewportEntry.console_errors = caseConsole.slice();
        viewportEntry.network_requests = caseNetwork.slice();
        must(caseErrors.length === 0, `${tc.name}：无 pageerror`, caseErrors.join(' | '));
        must(caseConsole.length === 0, `${tc.name}：无 console.error`, caseConsole.join(' | '));
        console.log(`通过  ${tc.name}（${tc.width}×${tc.height} ${tc.theme}）`);
      } finally {
        listeners.delete(onEvent);
        await dev('Target.closeTarget', { targetId }).catch(() => {});
        await dev('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
      }
    }

    // —— 交互步骤工厂：所有用例共用同一套硬断言实现 ——
    function makeSteps(ctx) {
      const { evalJs, snap, tc, sendThreadSnapshot, sendEvents } = ctx;
      const badgeSel = `.thread-row[data-tid="${TID_DOWN}"] .wr-badge`;
      const lastHealth = { overflows: [], clipped: [], backdrop: [] };
      const step = {
        tc,
        lastHealth,
        // 0. 等应用启动并渲染侧栏等待徽标
        async waitAppReady() {
          try {
            await until(() => evalJs(`!!document.querySelector(${JSON.stringify(badgeSel)})`),
              tc.name + '：应用启动并渲染侧栏等待徽标', 15000);
          } catch (error) {
            // 启动失败时保留 URL/DOM/资源时序，区分鉴权夹具缺失与真实页面异常。
            const diagnostic = await evalJs(`(() => ({
              url: location.href,
              readyState: document.readyState,
              title: document.title,
              authLocked: document.documentElement.getAttribute('data-auth-locked'),
              lockHidden: document.getElementById('lockOverlay')?.hidden,
              threadRows: document.querySelectorAll('.thread-row').length,
              badges: document.querySelectorAll('.wr-badge').length,
              bodyText: document.body.innerText.slice(0, 1200),
              resources: performance.getEntriesByType('resource').map(item => ({
                name: item.name, duration: Math.round(item.duration), transferSize: item.transferSize,
              })),
            }))()`).catch(cause => ({ diagnosticError: String(cause) }));
            console.error(tc.name + ' 启动诊断：' + JSON.stringify(diagnostic));
            throw error;
          }
        },
        // 1. 侧栏空闲下游会话常显单行等待徽标
        async assertSidebarBadge() {
          const info = await until(async () => {
            const r = await evalJs(`(() => {
              const el = document.querySelector(${JSON.stringify(badgeSel)});
              if (!el) return null;
              const b = el.getBoundingClientRect();
              return { w: b.width, h: b.height, text: el.textContent || '' };
            })()`);
            return r && r.w > 0 && r.h > 0 ? r : null;
          }, tc.name + '：侧栏 .wr-badge 可见', 8000);
          must(info.text.indexOf('等 ') === 0, tc.name + '：徽标为「等 …」单行等待徽标', info.text);
          record(tc.name + '：侧栏 .wr-badge 常显且宽高>0', `w=${info.w.toFixed(1)} h=${info.h.toFixed(1)} text=${info.text}`);
        },
        // 2. 切入空闲下游会话，断言横条停靠 #waitRelayTray（紧贴 #queueTray 正上方）
        async openDownThreadAndAssertBanner() {
          const clicked = await evalJs(clickSelJs(`.thread-row[data-tid="${TID_DOWN}"]`));
          must(clicked === true, tc.name + '：侧栏下游会话行可点击');
          const probe = await until(async () => {
            const p = await evalJs(BANNER_PROBE_JS);
            return p && p.hasBanner && p.trayHidden === false && !p.inStreamLegacy ? p : null;
          }, tc.name + '：等待横条停靠 #waitRelayTray', 12000);
          must(probe.nextIsQueue, tc.name + '：#waitRelayTray 紧贴 #queueTray 正上方');
          must(probe.inIsland, tc.name + '：#waitRelayTray 位于 .composer-island 内');
          must(probe.titleText.includes('零耗等待'), tc.name + '：横条展开态标题文案', probe.titleText);
          must(probe.promptText.includes('待发指令') && probe.promptText.includes(RELAY_PREVIEW),
            tc.name + '：横条展示待发指令预览', probe.promptText);
          must(probe.modelFull.trim().length > 0 && probe.modelFull.includes(' · '),
            tc.name + '：展开态横条渲染非空完整目标模型摘要', probe.modelFull);
          must(probe.modelVisible === probe.modelFull,
            tc.name + '：展开态显示完整目标模型摘要', probe.modelVisible);
          must(probe.permissionText === '读写执行', tc.name + '：等待横条显示继承的执行模式', probe.permissionText);
          must(probe.attachmentText === '附件 1', tc.name + '：等待横条显示接力附件数量', probe.attachmentText);
          record(tc.name + '：等待横条位于 #waitRelayTray 且 hidden === false（不在 #chatStream）');
          return probe;
        },
        // 视口硬指标：零横向溢出 / 按钮在视口内 / 无 backdrop-filter
        async uiHealth(label) {
          const issues = await evalJs(UI_HEALTH_JS);
          must(issues.overflows.length === 0, `${tc.name}：${label} 零横向溢出`, issues.overflows.join(','));
          must(issues.clipped.length === 0, `${tc.name}：${label} 核心容器与按钮均在视口内`, issues.clipped.join(','));
          must(issues.backdrop.length === 0, `${tc.name}：${label} 无 backdrop-filter`, issues.backdrop.join(','));
          lastHealth.overflows = issues.overflows;
          lastHealth.clipped = issues.clipped;
          lastHealth.backdrop = issues.backdrop;
          return issues;
        },
        // 4. 折叠 / 展开等待横条
        async toggleBanner(collapse) {
          await evalJs(clickSelJs('.wr-wait-banner .wr-wait-toggle'));
          const probe = await until(async () => {
            const p = await evalJs(BANNER_PROBE_JS);
            return p && p.hasBanner && p.collapsed === collapse && p.bodyDisplay === (collapse ? 'none' : 'block') ? p : null;
          }, tc.name + (collapse ? '：横条进入折叠态' : '：横条恢复展开态'), 6000);
          must(probe.toggleText === (collapse ? '展开' : '折叠'), tc.name + '：折叠按钮文案互换', probe.toggleText);
          if (collapse) {
            must(probe.modelCompact.trim().length > 0 && probe.modelCompact.includes(' · '),
              tc.name + '：折叠态横条仍渲染非空紧凑目标模型摘要', probe.modelCompact);
            must(probe.modelVisible === probe.modelCompact,
              tc.name + '：折叠态显示紧凑目标模型摘要', probe.modelVisible);
          }
          record(tc.name + (collapse ? '：横条进入折叠态并拍图' : '：横条展开恢复'));
          return probe;
        },
        // 5. 清空切到空白新对话
        async openBlankNewChat() {
          const clicked = await evalJs(`(() => { const b = document.getElementById('newChatSideBtn'); if (!b) return false; b.click(); return true; })()`);
          must(clicked === true, tc.name + '：#newChatSideBtn 可点击');
          await until(() => evalJs(`document.querySelectorAll('.thread-row.is-active').length === 0`),
            tc.name + '：空白新对话就绪（无激活会话行）', 6000);
          record(tc.name + '：已切到空白新对话');
        },
        // 5. 输入斜杠命令并断言菜单
        async typeSlashAndAssertMenu(cmd) {
          const typed = await evalJs(typeIntoJs('#promptInput', cmd));
          must(typed === true, tc.name + '：#promptInput 输入 ' + cmd);
          const menuOk = await until(() => evalJs(`(() => {
            const m = document.getElementById('slashMenu');
            return m && !m.hidden && m.querySelector('[data-slash="${cmd}"]') ? true : false;
          })()`), tc.name + '：#slashMenu 弹出且含 ' + cmd, 6000);
          must(menuOk === true, tc.name + '：斜杠菜单实时弹出并命中 ' + cmd);
        },
        // 5. 斜杠命令直弹（Enter 或点菜单项，均无需二次回车）
        async acceptSlashDirect(cmd, via, modalId) {
          if (via === 'enter') {
            await evalJs(`(() => {
              const ta = document.getElementById('promptInput');
              ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
              return true;
            })()`);
          } else {
            const clicked = await evalJs(clickSelJs(`#slashMenu [data-slash="${cmd}"]`));
            must(clicked === true, tc.name + '：菜单项 ' + cmd + ' 可点击');
          }
          await until(() => evalJs(`!!document.getElementById(${JSON.stringify(modalId)})`),
            tc.name + '：' + cmd + ' ' + (via === 'enter' ? '回车' : '点菜单') + '直弹 ' + modalId, 6000);
          record(tc.name + `：${cmd} ${via === 'enter' ? '模拟 Enter' : '模拟鼠标点击菜单项'} 直弹 ${modalId}（无需二次回车）`);
        },
        async closeModal(modalId) {
          await evalJs(clickSelJs(`#${modalId} .wr-modal-close`));
          await until(() => evalJs(`!document.getElementById(${JSON.stringify(modalId)})`),
            tc.name + '：弹窗 ' + modalId + ' 已关闭', 6000);
        },
        // 弹窗入场动画（wr-modal-in / wr-sheet-in）落定后再探测与拍图，避免命中 translateY 中间帧
        async waitForModalSettled() {
          await until(() => evalJs(`(() => {
            const modal = document.querySelector('#wr-relay-modal .wr-modal');
            if (!modal) return false;
            const r = modal.getBoundingClientRect();
            return r.height > 0 && r.bottom <= window.innerHeight + 2 && r.top >= -2;
          })()`), tc.name + '：弹窗入场动画落定', 4000);
        },
        // 执行模型默认折叠：不得留下空白占位，也不得退回原生 select。
        async assertModelPanelCollapsed() {
          const probe = await evalJs(MODEL_PROBE_JS);
          must(probe && probe.nativeSelects === 0, tc.name + '：执行模型零原生 select', probe ? String(probe.nativeSelects) : 'null');
          must(probe && probe.panelDisplay === 'none' && probe.panelHeight === 0 && probe.panelOpen === false,
            tc.name + '：执行模型面板默认 display:none 且高度 0（无空白占位）', JSON.stringify(probe));
          must(probe && probe.triggerExpanded === 'false', tc.name + '：执行模型触发器默认 aria-expanded=false');
          record(tc.name + '：执行模型面板默认折叠且不占位');
          return probe;
        },
        // 展开执行模型并独立命名截图；滚动到面板中央，保证五端截图清晰覆盖核心控件。
        async expandModelPanel(name) {
          const clicked = await evalJs(clickSelJs('.wr-model-trigger'));
          must(clicked === true, tc.name + '：执行模型触发器可点击');
          const probe = await until(async () => {
            const p = await evalJs(MODEL_PROBE_JS);
            return p && p.panelOpen && p.panelDisplay === 'block' && p.panelHeight > 0 && p.engines.length >= 2 ? p : null;
          }, tc.name + '：执行模型面板展开并呈现多引擎目录', 8000);
          await evalJs(`(() => {
            const field = document.querySelector('#wr-relay-modal .wr-model-trigger')?.closest('.wr-field');
            if (field) field.scrollIntoView({ block: 'center' });
            return Boolean(field);
          })()`);
          await pause(250);
          must(probe.nativeSelects === 0, tc.name + '：展开后仍为零原生 select');
          await snap(name);
          await step.uiHealth('执行模型展开态');
          return probe;
        },
        // Antigravity 只有内嵌档位分组，不得出现独立思考深度栏；点击分组后档位胶囊可见。
        async assertAgYModelGroup() {
          const before = await evalJs(MODEL_PROBE_JS);
          must(before.engines.some(item => item.id === 'agy' && item.selected), tc.name + '：默认引擎为 Antigravity');
          must(before.effortBars === 0 && before.efforts.length === 0 && !before.subLabels.includes('思考深度'),
            tc.name + '：Antigravity 无多余独立思考深度栏', JSON.stringify(before));
          const group = before.groups.find(item => item.id === 'gemini-4-neon');
          must(Boolean(group), tc.name + '：Antigravity 模型按内嵌深度分组', JSON.stringify(before.groups));
          must(group && group.label === 'Gemini 4 Neon', tc.name + '：Antigravity 分组名不残留 Low / High 档位词', group && group.label);
          must(!before.triggerMain.startsWith('执行模型 · '), tc.name + '：触发按钮不重复执行模型字段标签', before.triggerMain);
          if (group && group.expanded !== 'true') {
            must(await evalJs(clickSelJs('[data-wr-model-group="gemini-4-neon"]')) === true,
              tc.name + '：Antigravity 分组可点击展开');
          }
          const opened = await until(async () => {
            const p = await evalJs(MODEL_PROBE_JS);
            return p && p.levelBars > 0 && p.models.some(item => item.id === 'gemini-4-neon-low')
              && p.models.some(item => item.id === AGY_MODEL) ? p : null;
          }, tc.name + '：Antigravity 分组展开 Low / High 档位胶囊', 6000);
          must(opened.groups.find(item => item.id === 'gemini-4-neon').expanded === 'true',
            tc.name + '：Antigravity 分组 aria-expanded=true');
          must(opened.levelDisplay === 'flex' && opened.levelWrap === 'wrap' && opened.levelAlign === 'center',
            tc.name + '：Antigravity 档位容器横向并排且允许换行', JSON.stringify(opened));
          must(opened.levelOptionCards === 0 && opened.levelPills.length === 2 && opened.levelPills.every(item => item.pill),
            tc.name + '：Antigravity 档位全部为胶囊而非整行卡片', JSON.stringify(opened.levelPills));
          must(opened.levelPills.every(item => item.height >= 40 && item.pressed === String(item.selected)),
            tc.name + '：Antigravity 档位胶囊保持触控高度与 aria-pressed 契约', JSON.stringify(opened.levelPills));
          must(opened.levelPills.find(item => item.model === 'gemini-4-neon-low')?.level === 'low'
            && opened.levelPills.find(item => item.model === AGY_MODEL)?.level === 'high',
            tc.name + '：Antigravity 胶囊 data-wr-model / data-wr-level 契约一致', JSON.stringify(opened.levelPills));
          must(await evalJs(clickSelJs(`[data-wr-model="${AGY_MODEL}"]`)) === true,
            tc.name + '：Antigravity High 档位胶囊可选择');
          const selected = await until(async () => {
            const p = await evalJs(MODEL_PROBE_JS);
            return p && p.models.find(item => item.id === AGY_MODEL && item.selected) ? p : null;
          }, tc.name + '：Antigravity High 档位选中', 4000);
          must(selected.triggerMain === 'Antigravity · Gemini 4 Neon · High'
            && selected.triggerMainTitle === selected.triggerMain,
            tc.name + '：Antigravity 触发器为干净模型名且不重复 High', selected.triggerMain);
          return selected;
        },
        // Antigravity → Codex：旧模型残留必须清空，独立思考深度胶囊必须出现。
        async switchToCodexAndAssert() {
          must(await evalJs(clickSelJs('[data-wr-engine="codex"]')) === true, tc.name + '：可切换 Codex 引擎');
          const probe = await until(async () => {
            const p = await evalJs(MODEL_PROBE_JS);
            return p && p.engines.some(item => item.id === 'codex' && item.selected)
              && p.models.some(item => item.id === CODEX_MODEL && item.selected)
              && p.effortBars === 1 && p.efforts.length === 3 ? p : null;
          }, tc.name + '：Codex 默认模型与独立思考深度加载', 8000);
          must(probe.models.every(item => !item.id.includes('gemini')),
            tc.name + '：切引擎后无旧 Antigravity 模型残留', JSON.stringify(probe.models));
          must(!probe.triggerMain.includes('Gemini') && probe.triggerMain.includes('Codex')
            && (probe.triggerMain.includes(CODEX_MODEL) || probe.triggerMain.includes('GPT-5 Codex')),
            tc.name + '：触发器摘要已切换 Codex 且无旧模型', probe.triggerMain);
          must(probe.subLabels.includes('思考深度'), tc.name + '：Codex 展示独立思考深度栏');
          must(await evalJs(clickSelJs('[data-wr-effort="high"]')) === true, tc.name + '：Codex High 深度胶囊可选择');
          const selected = await until(async () => {
            const p = await evalJs(MODEL_PROBE_JS);
            return p && p.efforts.find(item => item.id === 'high' && item.selected) ? p : null;
          }, tc.name + '：Codex High 深度选中', 4000);
          record(tc.name + '：Antigravity → Codex 清旧模型并展示独立 Low/Medium/High 深度');
          return selected;
        },
        async assertAutoAccountsHidden() {
          const probe = await evalJs(MODEL_PROBE_JS);
          must(probe.accounts.length >= 2, tc.name + '：模型目录包含多账号', JSON.stringify(probe.accounts));
          must(probe.accountsDisplay === 'none' && probe.accountsHidden === true,
            tc.name + '：自动账号模式 .wr-model-accounts computed display=none', JSON.stringify(probe));
          must(probe.accountAction === '锁定', tc.name + '：自动模式显示锁定按钮', probe.accountAction);
          return probe;
        },
        async lockAccount(accountId, accountLabel) {
          must(await evalJs(clickSelJs('[data-wr-account-action="lock"]')) === true, tc.name + '：锁定按钮可点击');
          const shown = await until(async () => {
            const p = await evalJs(MODEL_PROBE_JS);
            return p && p.accountsDisplay !== 'none' && p.accountsHidden === false ? p : null;
          }, tc.name + '：锁定后账号胶囊显示', 6000);
          must(shown.accountText.includes('已锁定'), tc.name + '：账号文案进入已锁定态', shown.accountText);
          must(await evalJs(clickSelJs(`[data-wr-account="${accountId}"]`)) === true,
            tc.name + '：可选择指定账号 ' + accountLabel);
          const selected = await until(async () => {
            const p = await evalJs(MODEL_PROBE_JS);
            return p && p.accounts.find(item => item.id === accountId && item.selected)
              && p.accountBadgeHidden === false ? p : null;
          }, tc.name + '：指定账号选中并显示锁定徽标', 6000);
          must(selected.accountBadge === '锁定 · ' + accountLabel,
            tc.name + '：触发器账号徽标为锁定 · ' + accountLabel, selected.accountBadge);
          must(!selected.triggerMain.includes('锁定 ·') && !selected.triggerMain.includes(accountLabel),
            tc.name + '：主摘要不重复账号锁文案', selected.triggerMain);
          record(tc.name + '：自动 → 锁定 → 指定账号完整交互通过');
          return selected;
        },
        async assertBannerModelSummary(parts, expandedShot, collapsedShot, compactParts = parts) {
          const expanded = await until(async () => {
            const p = await evalJs(BANNER_PROBE_JS);
            return p && p.hasBanner && !p.collapsed && parts.every(part => p.modelVisible.includes(part)) ? p : null;
          }, tc.name + '：等待横条展开态显示目标模型摘要', 6000);
          await snap(expandedShot);
          must(expanded.modelFull === expanded.modelVisible && expanded.modelFull.includes(' · '),
            tc.name + '：展开态使用完整摘要而非精简 compact', expanded.modelVisible);
          await step.uiHealth('目标模型横条展开态');
          await step.toggleBanner(true);
          const collapsed = await until(async () => {
            const p = await evalJs(BANNER_PROBE_JS);
            return p && p.hasBanner && p.collapsed && p.modelVisible === p.modelCompact
              && p.modelVisible === compactParts.join(' · ') && !p.modelVisible.includes('锁定') ? p : null;
          }, tc.name + '：等待横条折叠态仅显示精简摘要', 6000);
          await snap(collapsedShot);
          await step.uiHealth('目标模型横条折叠态');
          await step.toggleBanner(false);
          return { expanded, collapsed };
        },
        // 6. 断言双行候选卡片（标题 + 状态/耗时胶囊 + 首句需求摘要）
        async assertCandidates() {
          const probe = await evalJs(MODAL_PROBE_JS);
          must(probe && probe.count === memory.threads.length,
            tc.name + `：弹窗渲染全部 ${memory.threads.length} 张候选卡片`, probe ? String(probe.count) : 'null');
          const byId = {};
          for (const card of probe.cards) byId[card.id] = card;
          const run = byId[TID_UP_RUNNING];
          must(run && run.name === UP_RUNNING_TITLE, tc.name + '：运行中候选标题', run && run.name);
          must(/^运行中 · 3分\d+秒$/.test(run.status), tc.name + '：运行中候选按 last_started_at 实时换算耗时', run.status);
          must(run.summary === UP_RUNNING_TITLE, tc.name + '：运行中候选首句需求摘要', run.summary);
          const done = byId[TID_UP_DONE];
          must(done && done.status === '已完成 · 1分26秒', tc.name + '：已完成候选展示 last_duration_ms 耗时', done && done.status);
          must(done && done.summary === UP_DONE_TITLE, tc.name + '：已完成候选首句需求摘要', done && done.summary);
          const awaiting = byId[TID_UP_AWAIT];
          must(awaiting && awaiting.status === '等待输入', tc.name + '：等待输入候选状态胶囊', awaiting && awaiting.status);
          const plain = byId[TID_PLAIN];
          must(plain && plain.summary === '暂无首句需求', tc.name + '：无首句需求候选回退文案', plain && plain.summary);
          record(tc.name + '：双行候选卡片结构完整（第一行 标题+状态/耗时，第二行 首句摘要）');
          return probe;
        },
        // 新版接力增强：全选运行中、执行模式三段、附件栏；逐控件验证真实点击命中。
        async assertRelayEnhancements(prefix, exerciseAttachments = false) {
          const initial = await evalJs(MODAL_PROBE_JS);
          must(initial.permissions.length === 3, tc.name + '：执行模式渲染三段控件', String(initial.permissions.length));
          must(JSON.stringify(initial.permissions.map(item => item.value)) === JSON.stringify(['auto', 'plan', 'delegate']),
            tc.name + '：执行模式顺序为 auto / plan / delegate', JSON.stringify(initial.permissions));
          must(JSON.stringify(initial.permissions.map(item => item.text)) === JSON.stringify(['读写执行', '只读规划', '主审子做']),
            tc.name + '：执行模式三段文案完整', JSON.stringify(initial.permissions));
          must(initial.permissions[0].selected && initial.permissions[0].pressed === 'true',
            tc.name + '：执行模式默认选中读写执行', JSON.stringify(initial.permissions));
          must(initial.selectRunning && !initial.selectRunning.disabled && initial.selectRunning.text === '全选运行中 (2)',
            tc.name + '：全选运行中按钮统计两个运行中会话', JSON.stringify(initial.selectRunning));
          must(initial.selectRunning.scrollWidth <= initial.selectRunning.rect.width + 1,
            tc.name + '：全选运行中按钮文字无截断', JSON.stringify(initial.selectRunning));
          must(initial.attachmentBar && initial.attachmentBar.hasInput && initial.attachmentBar.text.includes('＋ 添加附件')
            && initial.attachmentBar.text.includes('支持粘贴图片、拖拽或选择文件，最多 8 个 / 200 MiB'),
            tc.name + '：添加附件条含多选文件入口与三种添加方式说明', JSON.stringify(initial.attachmentBar));
          const scrollTo = async (selector) => {
            must(await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.scrollIntoView({block:'center', inline:'nearest'}); return true; })()`) === true,
              tc.name + '：可滚动到 ' + selector);
            await pause(220);
          };
          const assertHit = async (selector, label) => {
            const hit = await evalJs(`(() => {
              const el = document.querySelector(${JSON.stringify(selector)});
              if (!el) return { ok: false, reason: 'missing' };
              const r = el.getBoundingClientRect();
              const x = r.left + r.width / 2, y = r.top + r.height / 2;
              const top = document.elementFromPoint(x, y);
              return { ok: Boolean(top && (el.contains(top) || top.contains(el))), reason: top ? top.outerHTML.slice(0, 240) : 'null',
                rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom }, x, y };
            })()`);
            must(hit.ok, tc.name + '：' + label + ' 中心点真实命中且无遮挡', JSON.stringify(hit));
          };

          await scrollTo('[data-wr-action="select-running"]');
          await assertHit('[data-wr-action="select-running"]', '全选运行中按钮');
          await snap(prefix + '_select_running.png');
          await step.uiHealth('全选运行中控件态');
          must(await evalJs(clickSelJs('[data-wr-action="select-running"]')) === true,
            tc.name + '：全选运行中按钮可点击');
          const allSelected = await until(async () => {
            const p = await evalJs(MODAL_PROBE_JS);
            return p && p.selectRunning.text === '已全选运行中 (2)' && p.selectRunning.pressed === 'true'
              && p.cards.filter(card => card.selected).map(card => card.id).sort().join(',') === [TID_UP_RUNNING, TID_UP_RUNNING_2].sort().join(',') ? p : null;
          }, tc.name + '：一键选中全部两个运行中会话且不选已完成/等待输入', 6000);
          record(tc.name + '：全选运行中精确选中两个 active 会话', JSON.stringify(allSelected.selectRunning));

          await scrollTo('.wr-att-add');
          await assertHit('[data-wr-action="pick-files"]', '添加附件按钮');
          await snap(prefix + '_attachments.png');
          await step.uiHealth('附件栏与执行模式控件态');
          for (const item of initial.permissions) {
            await scrollTo('[data-wr-permission-mode="' + item.value + '"]');
            await assertHit('[data-wr-permission-mode="' + item.value + '"]', '执行模式 ' + item.text);
            must(await evalJs(clickSelJs('[data-wr-permission-mode="' + item.value + '"]')) === true,
              tc.name + '：执行模式可切换到 ' + item.text);
            const picked = await until(async () => {
              const p = await evalJs(MODAL_PROBE_JS);
              const current = p.permissions.find(button => button.value === item.value);
              return p && current && current.selected && current.pressed === 'true'
                && p.permissions.filter(button => button.selected).length === 1 ? p : null;
            }, tc.name + '：执行模式 ' + item.text + ' 单选态', 4000);
            must(picked.permissions.every(button => button.rect.width >= 70 && button.scrollWidth <= button.rect.width + 1),
              tc.name + '：执行模式三段等分且文字不截断', JSON.stringify(picked.permissions));
          }
          await scrollTo('[data-wr-permission-mode="delegate"]');
          await snap(prefix + '_permission_delegate.png');
          await step.uiHealth('主审子做执行模式态');
          must(await evalJs(clickSelJs('[data-wr-permission-mode="auto"]')) === true,
            tc.name + '：恢复默认读写执行供提交断言');
          await until(async () => {
            const p = await evalJs(MODAL_PROBE_JS);
            return p && p.permissions[0].selected && p.permissionHint === '当前主模型直接读写工作区并执行命令' ? p : null;
          }, tc.name + '：执行模式说明随选择恢复', 4000);

          if (exerciseAttachments) {
            await scrollTo('.wr-prompt');
            const pasteCount = await evalJs(`(() => {
              const prompt = document.querySelector('#wr-relay-modal .wr-prompt');
              const transfer = new DataTransfer();
              transfer.items.add(new File(['接力粘贴附件'], 'relay-paste.txt', { type: 'text/plain' }));
              prompt.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));
              return transfer.files.length;
            })()`);
            must(pasteCount === 1, tc.name + '：构造真实 File 粘贴事件');
            await until(async () => (await evalJs(MODAL_PROBE_JS)).attachmentChips.length === 1,
              tc.name + '：粘贴附件进入接力队列', 4000);
            const dropCount = await evalJs(`(() => {
              const dialog = document.querySelector('#wr-relay-modal .wr-modal');
              const transfer = new DataTransfer();
              transfer.items.add(new File(['接力拖拽附件'], 'relay-drop.txt', { type: 'text/plain' }));
              dialog.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: transfer }));
              dialog.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }));
              dialog.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
              return transfer.files.length;
            })()`);
            must(dropCount === 1, tc.name + '：构造真实 File 拖拽事件');
            await until(async () => (await evalJs(MODAL_PROBE_JS)).attachmentChips.length === 2,
              tc.name + '：拖拽附件进入同一接力队列', 4000);
            const pickCount = await evalJs(`(() => {
              const input = document.querySelector('#wr-relay-modal .wr-att-input');
              const transfer = new DataTransfer();
              transfer.items.add(new File(['接力选文件附件'], 'relay-pick.txt', { type: 'text/plain' }));
              input.files = transfer.files;
              const count = input.files.length;
              input.dispatchEvent(new Event('change', { bubbles: true }));
              return count;
            })()`);
            must(pickCount === 1, tc.name + '：文件选择入口接收多选 FileList');
            const attached = await until(async () => {
              const p = await evalJs(MODAL_PROBE_JS);
              return p && p.attachmentChips.length === 3 ? p : null;
            }, tc.name + '：粘贴/拖拽/选文件三种入口均添加附件', 4000);
            must(JSON.stringify(attached.attachmentChips.map(item => item.name)) === JSON.stringify(['relay-paste.txt', 'relay-drop.txt', 'relay-pick.txt']),
              tc.name + '：三种附件入口按顺序进入队列', JSON.stringify(attached.attachmentChips));
            await snap(prefix + '_attachments_added.png');
            await step.uiHealth('粘贴拖拽选文件附件态');
            must(await evalJs(clickSelJs('[data-wr-remove-att="1"]')) === true, tc.name + '：附件可逐个移除');
            const removed = await until(async () => {
              const p = await evalJs(MODAL_PROBE_JS);
              return p && p.attachmentChips.length === 2 ? p : null;
            }, tc.name + '：移除后附件队列同步更新', 4000);
            must(JSON.stringify(removed.attachmentChips.map(item => item.name)) === JSON.stringify(['relay-paste.txt', 'relay-pick.txt']),
              tc.name + '：仅移除指定附件', JSON.stringify(removed.attachmentChips));
            record(tc.name + '：粘贴、拖拽、选文件、移除附件真实交互通过');
          }
          return initial;
        },
        // 6. 断言发送内容仅两项，默认 none，并核对副标题与占位文案。
        async assertHandoffDefault() {
          // 手机弹窗内容较高，先将发送内容滚入可视区域，确保断言与截图覆盖两个选项。
          await evalJs(`(() => {
            const btn = document.querySelector('#wr-relay-modal [data-wr-handoff]');
            const field = btn ? btn.closest('.wr-field') : null;
            if (field) field.scrollIntoView({ block: 'center' });
            return Boolean(field);
          })()`);
          await pause(250); // 等待滚动与既有过渡落定，避免截图命中中间帧。
          const probe = await evalJs(MODAL_PROBE_JS);
          must(probe && probe.handoffLabel === '发送内容', tc.name + '：字段标签为发送内容');
          must(probe.handoffs.length === 2, tc.name + '：发送内容仅渲染两个分段按钮', String(probe.handoffs.length));
          must(JSON.stringify(probe.handoffs.map(item => item.value)) === JSON.stringify(['none', 'links']),
            tc.name + '：发送内容选项依次为 none / links', JSON.stringify(probe.handoffs));
          must(JSON.stringify(probe.handoffs.map(item => item.text)) === JSON.stringify(['仅发指令', '附前置会话链接']),
            tc.name + '：发送内容文案为仅发指令 / 附前置会话链接', JSON.stringify(probe.handoffs));
          must(probe.handoffs[0].selected && !probe.handoffs[1].selected,
            tc.name + '：发送内容默认激活 none', JSON.stringify(probe.handoffs));
          must(probe.handoffHint === '上游结束后原样发送你的指令，不附加任何交接前缀。',
            tc.name + '：默认提示为仅发指令', probe.handoffHint);
          must(probe.subText === '保存后将自动新建会话并切入，待所选前置结束后自动接力。' && !probe.subText.includes('注入指令'),
            tc.name + '：blankTarget 副标题使用自然的发送指令文案', probe.subText);
          must(probe.promptPlaceholder === '输入前置结束后要发送的指令…',
            tc.name + '：指令框占位文案符合接力场景', probe.promptPlaceholder);
          // 两项按钮不得横向溢出或折行，并全部落在弹窗可视区域内。
          const modalRect = await evalJs(`(() => {
            const modal = document.querySelector('#wr-relay-modal .wr-modal');
            const r = modal.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
          })()`);
          probe.handoffs.forEach((item) => {
            must(item.rect.width > 0 && item.rect.height >= 40,
              tc.name + '：发送内容按钮 ' + item.value + ' 触控尺寸正常', JSON.stringify(item.rect));
            must(item.rect.x >= modalRect.left - 1 && item.rect.x + item.rect.width <= modalRect.right + 1,
              tc.name + '：发送内容按钮 ' + item.value + ' 未横向溢出', JSON.stringify(item.rect));
            if (item.value === 'links') {
              must(Math.abs(item.rect.y - probe.handoffs[0].rect.y) <= 1,
                tc.name + '：两个发送内容按钮保持同一行对齐', JSON.stringify(probe.handoffs));
            }
          });
          record(tc.name + '：发送内容两项分段按钮默认 none，文案与提示正确');
          return probe;
        },
        // 切换到附前置会话链接，核对选中态与提示并拍图。
        async switchHandoffLinks() {
          const clicked = await evalJs(clickSelJs('[data-wr-handoff="links"]'));
          must(clicked === true, tc.name + '：附前置会话链接按钮可点击');
          const probe = await until(async () => {
            const p = await evalJs(MODAL_PROBE_JS);
            return p && !p.handoffs[0].selected && p.handoffs[1].selected ? p : null;
          }, tc.name + '：附前置会话链接切换为选中态', 6000);
          must(probe.handoffHint === '仅在指令前附一行前置会话链接，需要看结果时可自行查阅，不拼摘要和文件清单。',
            tc.name + '：附前置会话链接提示同步更新', probe.handoffHint);
          record(tc.name + '：附前置会话链接选中态与提示更新');
          return probe;
        },
        // 切回默认 none，供随后提交默认 payload 与截图使用。
        async switchHandoffNone() {
          const clicked = await evalJs(clickSelJs('[data-wr-handoff="none"]'));
          must(clicked === true, tc.name + '：仅发指令按钮可点击');
          const probe = await until(async () => {
            const p = await evalJs(MODAL_PROBE_JS);
            return p && p.handoffs[0].selected && !p.handoffs[1].selected ? p : null;
          }, tc.name + '：仅发指令恢复选中态', 6000);
          must(probe.handoffHint === '上游结束后原样发送你的指令，不附加任何交接前缀。',
            tc.name + '：仅发指令提示同步恢复', probe.handoffHint);
          return probe;
        },
        // 7. 按首句摘要关键词实时过滤 / 一键清空恢复
        async assertSearchFilter() {
          const typed = await evalJs(typeIntoJs('.wr-filter', SEARCH_KEYWORD));
          must(typed === true, tc.name + '：弹窗搜索框输入「' + SEARCH_KEYWORD + '」');
          const filtered = await until(async () => {
            const p = await evalJs(MODAL_PROBE_JS);
            return p && p.count === 1 && p.cards[0].id === TID_UP_DONE ? p : null;
          }, tc.name + '：搜索实时过滤仅命中甲骨文候选', 6000);
          must(filtered.cards[0].summary === UP_DONE_TITLE, tc.name + '：命中卡片摘要完整', filtered.cards[0].summary);
          const cleared = await evalJs(clickSelJs('.wr-search-clear'));
          must(cleared === true, tc.name + '：点清空按钮');
          const restored = await until(async () => {
            const p = await evalJs(MODAL_PROBE_JS);
            return p && p.count === memory.threads.length && p.filterValue === '' ? p : null;
          }, tc.name + '：清空后候选列表恢复', 6000);
          record(tc.name + '：按摘要搜索过滤与一键清空恢复均通过', `过滤后 ${filtered.count} 张 → 恢复 ${restored.count} 张`);
        },
        // 8. 勾选前置会话、输入接力指令并提交（create_target 全链路）
        async submitRelayFromBlank() {
          const alreadySelected = await evalJs(`(() => {
            const ids = Array.from(document.querySelectorAll('#wr-relay-modal .wr-cand.is-selected')).map(el => el.getAttribute('data-wr-cand'));
            return ids.includes(${JSON.stringify(TID_UP_RUNNING)}) && ids.includes(${JSON.stringify(TID_UP_RUNNING_2)});
          })()`);
          must(alreadySelected === true, tc.name + '：提交前已通过全选运行中选中两个上游');
          const promptTyped = await evalJs(typeIntoJs('.wr-prompt', SUBMIT_PROMPT));
          must(promptTyped === true, tc.name + '：填写接力指令');
          const clicked = await evalJs(clickSelJs('#wr-relay-modal [data-wr-action="submit"]'));
          must(clicked === true, tc.name + '：点击提交按钮');
          await until(() => evalJs(`!document.getElementById('wr-relay-modal')`),
            tc.name + '：提交后弹窗关闭', 10000);
          must(memory.relayPosts.length >= 1, tc.name + '：发出了 POST /api/relays', JSON.stringify(memory.relayPosts));
          const post = memory.relayPosts[0];
          must(post.create_target === true, tc.name + '：请求体 create_target === true', JSON.stringify(post));
          must(Array.isArray(post.watch_thread_ids) && JSON.stringify(post.watch_thread_ids) === JSON.stringify([TID_UP_RUNNING, TID_UP_RUNNING_2]),
            tc.name + '：watch_thread_ids 含全选运行中的两个前置', JSON.stringify(post.watch_thread_ids));
          must(post.prompt === SUBMIT_PROMPT, tc.name + '：接力指令透传后端', post.prompt);
          must(post.permission_mode === 'auto', tc.name + '：提交体自动附带 permission_mode === auto', JSON.stringify(post));
          must(post.handoff_mode === 'none', tc.name + '：默认提交请求体 handoff_mode === none', JSON.stringify(post));
          const modelPayload = {
            engine: post.engine, model: post.model, reasoning_effort: post.reasoning_effort,
            preferred_account_mode: post.preferred_account_mode, preferred_account: post.preferred_account,
          };
          must(JSON.stringify(modelPayload) === JSON.stringify({
            engine: 'agy', model: AGY_MODEL, reasoning_effort: '',
            preferred_account_mode: 'fixed', preferred_account: AGY_ACCOUNT,
          }), tc.name + '：POST 实际请求体透传完整模型与账号锁五字段', JSON.stringify(modelPayload));
          must(JSON.stringify(post.files.map(item => item.name)) === JSON.stringify(['relay-paste.txt', 'relay-pick.txt']),
            tc.name + '：FormData files 透传保留附件的原始文件', JSON.stringify(post.files));
          must(post.attachments === undefined && post.contentType.startsWith('multipart/form-data; boundary='),
            tc.name + '：附件提交使用 multipart payload + files，不再走 Base64 JSON', JSON.stringify(post));
          const newTid = memory.relayTargets[0];
          // 提交后无需手动刷新：即刻切入新会话 + 横条立即显出 + 侧栏立即出现新会话徽标
          await until(() => evalJs(`location.hash === '#thread=${newTid}'`),
            tc.name + '：提交后即刻切入新下游会话', 10000);
          await until(async () => {
            const p = await evalJs(BANNER_PROBE_JS);
            return p && p.hasBanner && p.trayHidden === false && !p.inStreamLegacy ? p : null;
          }, tc.name + '：新会话等待横条零延迟显出', 10000);
          must(true, tc.name + '：提交后 #waitRelayTray 立即显出等待横条');
          const submittedBanner = await evalJs(BANNER_PROBE_JS);
          must(submittedBanner.permissionText === '读写执行' && submittedBanner.attachmentText === '附件 2',
            tc.name + '：新会话横条同步执行模式与两个附件', JSON.stringify(submittedBanner));
          const newBadge = await until(async () => {
            const r = await evalJs(`(() => {
              const el = document.querySelector('.thread-row[data-tid="${newTid}"] .wr-badge');
              if (!el) return null;
              const b = el.getBoundingClientRect();
              return { w: b.width, h: b.height, text: el.textContent || '' };
            })()`);
            return r && r.w > 0 && r.h > 0 ? r : null;
          }, tc.name + '：侧栏立即出现新会话常显等待徽标', 10000);
          record(tc.name + '：侧栏新会话徽标即时可见', `text=${newBadge.text}`);
          return newTid;
        },
        // 编辑已有等待接力：从横条进入弹窗，提交后必须发出带完整五字段的 PATCH。
        async submitRelayEditWithCodexAccount() {
          const before = memory.relayPatches.length;
          must(await evalJs(clickSelJs('.wr-wait-banner [data-wr-action="edit"]')) === true,
            tc.name + '：等待横条编辑按钮可点击');
          await until(() => evalJs(`!!document.getElementById('wr-relay-modal')`),
            tc.name + '：编辑接力弹窗打开', 6000);
          await step.waitForModalSettled();
          await step.assertModelPanelCollapsed();
          await step.expandModelPanel('model_desktop_dark.png');
          await step.assertAgYModelGroup();
          await step.switchToCodexAndAssert();
          await step.assertAutoAccountsHidden();
          await step.lockAccount(CODEX_ACCOUNT, CODEX_ACCOUNT_LABEL);
          must(await evalJs(clickSelJs('#wr-relay-modal [data-wr-action="submit"]')) === true,
            tc.name + '：点击保存修改');
          await until(() => evalJs(`!document.getElementById('wr-relay-modal')`),
            tc.name + '：PATCH 提交后弹窗关闭', 10000);
          must(memory.relayPatches.length === before + 1, tc.name + '：实际发出了 PATCH 编辑请求', JSON.stringify(memory.relayPatches));
          const patch = memory.relayPatches[before];
          must(patch.thread_id === TID_DOWN && patch.relay_id === 'rdown0001',
            tc.name + '：PATCH 路径命中目标会话与接力', JSON.stringify(patch));
          const modelPayload = {
            engine: patch.body.engine, model: patch.body.model, reasoning_effort: patch.body.reasoning_effort,
            preferred_account_mode: patch.body.preferred_account_mode, preferred_account: patch.body.preferred_account,
          };
          must(JSON.stringify(modelPayload) === JSON.stringify({
            engine: 'codex', model: CODEX_MODEL, reasoning_effort: 'high',
            preferred_account_mode: 'fixed', preferred_account: CODEX_ACCOUNT,
          }), tc.name + '：PATCH 实际请求体透传完整模型与账号锁五字段', JSON.stringify(modelPayload));
          must(patch.body.permission_mode === 'auto', tc.name + '：PATCH 提交体自动附带 permission_mode === auto', JSON.stringify(patch.body));
          await step.assertBannerModelSummary(['Codex', 'GPT-5 Codex', 'High', '锁定 · ' + CODEX_ACCOUNT_LABEL],
            'model_banner_desktop_dark_expanded.png', 'model_banner_desktop_dark_collapsed.png', ['Codex', 'GPT-5 Codex']);
        },
        // 场景 A：线程快照缺 waiting_relay 时保留横条；显式终态与显式 null 均移除。
        async assertSnapshotLifecycle() {
          const missingMarker = '缺字段快照已处理';
          await sendThreadSnapshot({ id: TID_DOWN, running: false, last_status: 'done' }, missingMarker);
          await until(() => evalJs(`document.getElementById('chatStream').textContent.includes(${JSON.stringify(missingMarker)})`),
            tc.name + '：缺 waiting_relay 的线程快照已由浏览器处理', 6000);
          const retained = await until(async () => {
            const p = await evalJs(BANNER_PROBE_JS);
            return p && p.hasBanner && p.trayHidden === false ? p : null;
          }, tc.name + '：缺字段快照后等待横条保持可见', 3000);
          must(retained.titleText.includes('零耗等待'), tc.name + '：缺字段快照不清空零耗等待横条', retained.titleText);
          record(tc.name + '：缺 waiting_relay 的线程 snapshot 保留等待横条');

          await sendEvents({ type: 'relay_updated', relay: {
            relay_id: 'rdown0001', target_thread_id: TID_DOWN, status: 'triggered',
          } });
          await until(async () => {
            const p = await evalJs(BANNER_PROBE_JS);
            return p && !p.hasBanner && p.trayHidden === true ? p : null;
          }, tc.name + '：显式终态 relay_updated 移除等待横条', 3000);
          record(tc.name + '：显式终态 relay_updated 正常移除等待横条');

          const initial = memory.threads.find(item => item.id === TID_DOWN).waiting_relay;
          await sendEvents({ type: 'relay_updated', relay: Object.assign({ target_thread_id: TID_DOWN }, initial) });
          await until(async () => {
            const p = await evalJs(BANNER_PROBE_JS);
            return p && p.hasBanner && p.trayHidden === false ? p : null;
          }, tc.name + '：恢复等待横条以验证显式 null', 3000);
          const nullMarker = '显式空值快照已处理';
          await sendThreadSnapshot({ id: TID_DOWN, running: false, last_status: 'done', waiting_relay: null }, nullMarker);
          await until(() => evalJs(`document.getElementById('chatStream').textContent.includes(${JSON.stringify(nullMarker)})`),
            tc.name + '：waiting_relay 为 null 的线程快照已由浏览器处理', 6000);
          await until(async () => {
            const p = await evalJs(BANNER_PROBE_JS);
            return p && !p.hasBanner && p.trayHidden === true ? p : null;
          }, tc.name + '：显式 waiting_relay null 移除等待横条', 3000);
          record(tc.name + '：显式 waiting_relay: null 的线程 snapshot 正常移除等待横条');
        },
        // 场景 B：多路上游完成其一后，该上游经 thread_state 重跑，胶囊与完成计数立即回退。
        async assertUpstreamRerunRollback() {
          await sendEvents({ type: 'relay_updated', relay: {
            relay_id: 'rdown0001', target_thread_id: TID_DOWN, status: 'waiting',
            watch_thread_ids: [TID_UP_RUNNING, TID_UP_DONE],
            watch_titles: [UP_RUNNING_TITLE, UP_DONE_TITLE],
            titles: { [TID_UP_RUNNING]: UP_RUNNING_TITLE, [TID_UP_DONE]: UP_DONE_TITLE },
            completed_ids: [TID_UP_DONE], failed_ids: [], trigger_on: 'done', prompt_preview: RELAY_PREVIEW,
          } });
          const completed = await until(async () => {
            const p = await evalJs(BANNER_PROBE_JS);
            return p && p.hasBanner && p.countText === '已完成 1 / 2' ? p : null;
          }, tc.name + '：多路上游先展示 1/2 完成进度', 3000);
          must(completed.upstreams[1] && completed.upstreams[1].status === '已完成',
            tc.name + '：第二路上游先展示已完成胶囊', JSON.stringify(completed.upstreams));

          await sendEvents({ type: 'thread_state', thread: {
            id: TID_UP_DONE, title: UP_DONE_TITLE, running: true, last_status: 'running',
            first_user_head: UP_DONE_TITLE,
          } });
          const rerun = await until(async () => {
            const p = await evalJs(BANNER_PROBE_JS);
            return p && p.hasBanner && p.countText === '已完成 0 / 2'
              && p.upstreams[1] && p.upstreams[1].status === '运行中' ? p : null;
          }, tc.name + '：已完成上游重跑后胶囊与计数立即回退', 3000);
          must(rerun.upstreams[1].status === '运行中', tc.name + '：重跑上游胶囊立即切回运行中', rerun.upstreams[1].status);
          must(rerun.countText === '已完成 0 / 2', tc.name + '：完成计数从 1/2 实时回退到 0/2', rerun.countText);
          record(tc.name + '：thread_state 重跑已即时回退上游胶囊与完成计数');
        },
        snap,
        evalJs,
      };
      return step;
    }

    // ================= 用例 1：桌面 1440×900 亮色 —— 全交互闭环 + 01/02/03 实拍 =================
    async function flowDesktopLight(step) {
      await step.waitAppReady();
      await step.assertSidebarBadge();
      await step.openDownThreadAndAssertBanner();
      await step.snap('01_desktop_light_banner.png');
      await step.uiHealth('横条停靠态');
      await step.toggleBanner(true);
      await step.snap('02_desktop_light_banner_collapsed.png');
      await step.uiHealth('横条折叠态');
      await step.toggleBanner(false);
      // 斜杠命令直弹闭环：Enter 直弹 / 点菜单直弹 / /remind 直弹
      await step.openBlankNewChat();
      await step.typeSlashAndAssertMenu('/relay');
      await step.acceptSlashDirect('/relay', 'enter', 'wr-relay-modal');
      await step.closeModal('wr-relay-modal');
      await step.typeSlashAndAssertMenu('/relay');
      await step.acceptSlashDirect('/relay', 'click', 'wr-relay-modal');
      await step.closeModal('wr-relay-modal');
      await step.typeSlashAndAssertMenu('/remind');
      await step.acceptSlashDirect('/remind', 'click', 'wr-reminder-modal');
      await step.closeModal('wr-reminder-modal');
      // 保持 /relay 弹窗打开：双行卡片 + 摘要搜索 + 提交全链路
      await step.typeSlashAndAssertMenu('/relay');
      await step.acceptSlashDirect('/relay', 'enter', 'wr-relay-modal');
      await step.waitForModalSettled();
      await step.assertCandidates();
      await step.assertHandoffDefault();
      await step.snap('03_desktop_light_modal.png');
      await step.uiHealth('接力弹窗默认态');
      await step.assertRelayEnhancements('desktop_light', true);
      await step.switchHandoffLinks();
      await step.snap('03b_desktop_light_modal_links.png');
      await step.uiHealth('接力弹窗附链接态');
      await step.switchHandoffNone();
      await step.assertSearchFilter();
      await step.assertModelPanelCollapsed();
      await step.expandModelPanel('model_desktop_light.png');
      await step.assertAgYModelGroup();
      await step.assertAutoAccountsHidden();
      await step.lockAccount(AGY_ACCOUNT, AGY_ACCOUNT_LABEL);
      await step.submitRelayFromBlank();
      await step.assertBannerModelSummary(['Antigravity', 'Gemini 4 Neon', 'High', '锁定 · ' + AGY_ACCOUNT_LABEL],
        'model_banner_desktop_light_expanded.png', 'model_banner_desktop_light_collapsed.png', ['Antigravity', 'Gemini 4 Neon']);
      await step.uiHealth('提交后新会话横条态');
    }

    // ================= 用例 2：桌面 1440×900 暗色 —— 徽标/横条 + 弹窗摘要搜索 04/05 =================
    async function flowDesktopDark(step) {
      await step.waitAppReady();
      await step.assertSidebarBadge();
      await step.openDownThreadAndAssertBanner();
      await step.snap('04_desktop_dark_banner.png');
      await step.uiHealth('暗色横条停靠态');
      await step.openBlankNewChat();
      await step.typeSlashAndAssertMenu('/relay');
      await step.acceptSlashDirect('/relay', 'enter', 'wr-relay-modal');
      await step.waitForModalSettled();
      await step.assertHandoffDefault();
      await step.snap('05_desktop_dark_modal.png');
      await step.uiHealth('暗色接力弹窗默认态');
      await step.assertRelayEnhancements('desktop_dark');
      await step.switchHandoffLinks();
      await step.snap('05b_desktop_dark_modal_links.png');
      await step.uiHealth('暗色接力弹窗附链接态');
      await step.switchHandoffNone();
      const typed = await step.evalJs(typeIntoJs('.wr-filter', SEARCH_KEYWORD));
      must(typed === true, step.tc.name + '：暗色弹窗搜索框输入摘要关键词');
      const filtered = await until(async () => {
        const p = await step.evalJs(MODAL_PROBE_JS);
        return p && p.count === 1 && p.cards[0].id === TID_UP_DONE ? p : null;
      }, step.tc.name + '：暗色弹窗按摘要过滤', 6000);
      must(filtered.cards[0].summary === UP_DONE_TITLE, step.tc.name + '：暗色过滤命中摘要', filtered.cards[0].summary);
      await step.snap('05_desktop_dark_modal_search.png');
      await step.uiHealth('暗色弹窗搜索过滤态');
      await step.closeModal('wr-relay-modal');
      await step.evalJs(clickSelJs(`.thread-row[data-tid="${TID_DOWN}"]`));
      await until(async () => {
        const p = await step.evalJs(BANNER_PROBE_JS);
        return p && p.hasBanner && p.trayHidden === false ? p : null;
      }, step.tc.name + '：返回下游会话等待横条', 8000);
      await step.submitRelayEditWithCodexAccount();
    }

    // ================= 用例 3：平板横屏 1024×768 亮色 —— /relay 弹窗 06 =================
    async function flowTabletLight(step) {
      await step.waitAppReady();
      await step.openDownThreadAndAssertBanner();
      await step.snap('06_tablet_light_banner.png');
      await step.uiHealth('平板横屏横条态');
      await step.openBlankNewChat();
      await step.typeSlashAndAssertMenu('/relay');
      await step.acceptSlashDirect('/relay', 'enter', 'wr-relay-modal');
      await step.waitForModalSettled();
      await step.assertCandidates();
      await step.assertHandoffDefault();
      await step.snap('06_tablet_light_modal.png');
      await step.uiHealth('平板横屏弹窗默认态');
      await step.assertRelayEnhancements('tablet_landscape');
      await step.switchHandoffLinks();
      await step.snap('06b_tablet_light_modal_links.png');
      await step.uiHealth('平板横屏弹窗附链接态');
      await step.switchHandoffNone();
    }

    // ================= 用例 4：平板竖屏 820×1180 暗色 —— 主界面、停靠横条与弹窗两态 07 =================
    async function flowTabletPortraitDark(step) {
      await step.waitAppReady();
      await step.assertSidebarBadge();
      await step.openDownThreadAndAssertBanner();
      await step.snap('07_tablet_portrait_dark.png');
      await step.uiHealth('平板竖屏暗色横条态');
      await step.openBlankNewChat();
      await step.typeSlashAndAssertMenu('/relay');
      await step.acceptSlashDirect('/relay', 'enter', 'wr-relay-modal');
      await step.waitForModalSettled();
      await step.assertHandoffDefault();
      await step.snap('07b_tablet_portrait_dark_modal.png');
      await step.uiHealth('平板竖屏暗色弹窗默认态');
      await step.switchHandoffLinks();
      await step.snap('07c_tablet_portrait_dark_modal_links.png');
      await step.uiHealth('平板竖屏暗色弹窗附链接态');
      await step.switchHandoffNone();
    }

    // ================= 用例 4b：平板竖屏 768×1024 暗色 —— 执行模型独立实拍 =================
    async function flowTabletPortrait768Dark(step) {
      await step.waitAppReady();
      await step.assertSidebarBadge();
      await step.openDownThreadAndAssertBanner();
      await step.snap('07b_tablet_768_dark_banner.png');
      await step.uiHealth('平板 768 竖屏暗色横条态');
      await step.openBlankNewChat();
      await step.typeSlashAndAssertMenu('/relay');
      await step.acceptSlashDirect('/relay', 'enter', 'wr-relay-modal');
      await step.waitForModalSettled();
      await step.assertHandoffDefault();
      await step.snap('07d_tablet_768_dark_modal.png');
      await step.uiHealth('平板 768 竖屏暗色弹窗默认态');
      await step.assertRelayEnhancements('tablet_portrait_768');
      await step.assertModelPanelCollapsed();
      await step.expandModelPanel('model_tablet_portrait_dark.png');
      await step.assertAgYModelGroup();
      await step.assertAutoAccountsHidden();
    }

    // ================= 用例 5：手机 390×844 亮色 —— /relay 底部抽屉 08 =================
    async function flowMobile390(step) {
      await step.waitAppReady();
      await step.openDownThreadAndAssertBanner();
      await step.snap('08_mobile_390_light_banner.png');
      await step.uiHealth('手机横条态');
      await step.openBlankNewChat();
      await step.typeSlashAndAssertMenu('/relay');
      await step.acceptSlashDirect('/relay', 'enter', 'wr-relay-modal');
      await step.waitForModalSettled();
      // ≤768px 断点：弹窗应切底部抽屉形态（遮罩底对齐）
      const sheet = await step.evalJs(`(() => {
        const mask = document.getElementById('wr-relay-modal');
        const modal = mask ? mask.querySelector('.wr-modal') : null;
        if (!mask || !modal) return null;
        const maskStyle = getComputedStyle(mask);
        const r = modal.getBoundingClientRect();
        return { alignItems: maskStyle.alignItems, bottom: Math.round(r.bottom), innerHeight: window.innerHeight };
      })()`);
      must(sheet && sheet.alignItems === 'flex-end' && Math.abs(sheet.bottom - sheet.innerHeight) <= 2,
        step.tc.name + '：/relay 弹窗呈底部抽屉（Bottom Sheet）形态', JSON.stringify(sheet));
      await step.assertHandoffDefault();
      await step.snap('08_mobile_390_light_sheet.png');
      await step.uiHealth('手机底部抽屉默认态');
      await step.assertRelayEnhancements('mobile_390');
      await step.switchHandoffLinks();
      await step.snap('08b_mobile_390_light_sheet_links.png');
      await step.uiHealth('手机底部抽屉附链接态');
      await step.switchHandoffNone();
      await step.assertModelPanelCollapsed();
      await step.expandModelPanel('model_mobile_390_light.png');
      await step.assertAgYModelGroup();
      await step.assertAutoAccountsHidden();
    }

    // ================= 用例 6：窄屏手机 320×640 暗色 —— 停靠横条 09 + 底部抽屉 10 =================
    async function flowMobile320(step) {
      await step.waitAppReady();
      await step.assertSidebarBadge();
      await step.openDownThreadAndAssertBanner();
      await step.snap('09_mobile_320_dark_banner.png');
      await step.uiHealth('窄屏暗色横条态');
      await step.openBlankNewChat();
      await step.typeSlashAndAssertMenu('/relay');
      await step.acceptSlashDirect('/relay', 'enter', 'wr-relay-modal');
      await step.waitForModalSettled();
      await step.assertHandoffDefault();
      await step.snap('10_mobile_320_dark_sheet.png');
      await step.uiHealth('窄屏暗色底部抽屉默认态');
      await step.switchHandoffLinks();
      await step.snap('10b_mobile_320_dark_sheet_links.png');
      await step.uiHealth('窄屏暗色底部抽屉附链接态');
      await step.switchHandoffNone();
      await step.assertModelPanelCollapsed();
      await step.expandModelPanel('model_mobile_320_dark.png');
      await step.assertAgYModelGroup();
      await step.assertAutoAccountsHidden();
    }

    // ================= 用例 7：真实线程 WS 缺字段/显式终态生命周期 =================
    async function flowSnapshotLifecycle(step) {
      await step.waitAppReady();
      await step.openDownThreadAndAssertBanner();
      await step.assertSnapshotLifecycle();
      await step.uiHealth('快照生命周期回归态');
    }

    // ================= 用例 8：真实全局 WS 驱动多路上游重跑回退 =================
    async function flowUpstreamRerun(step) {
      await step.waitAppReady();
      await step.openDownThreadAndAssertBanner();
      await step.assertUpstreamRerunRollback();
      await step.uiHealth('上游重跑回退态');
    }

    const cases = [
      { name: '桌面 1440×900 亮色', width: 1440, height: 900, touch: false, theme: 'light', flow: flowDesktopLight },
      { name: '桌面 1440×900 暗色', width: 1440, height: 900, touch: false, theme: 'dark', flow: flowDesktopDark },
      { name: '平板横屏 1024×768 亮色', width: 1024, height: 768, touch: true, theme: 'light', flow: flowTabletLight },
      { name: '平板竖屏 820×1180 暗色', width: 820, height: 1180, touch: true, theme: 'dark', flow: flowTabletPortraitDark },
      { name: '平板竖屏 768×1024 暗色', width: 768, height: 1024, touch: true, theme: 'dark', flow: flowTabletPortrait768Dark },
      { name: '手机 390×844 亮色', width: 390, height: 844, touch: true, theme: 'light', flow: flowMobile390 },
      { name: '窄屏手机 320×640 暗色', width: 320, height: 640, touch: true, theme: 'dark', flow: flowMobile320 },
      { name: '线程快照接力生命周期', width: 1440, height: 900, touch: false, theme: 'light', flow: flowSnapshotLifecycle },
      { name: '多路上游重跑进度回退', width: 1440, height: 900, touch: false, theme: 'light', flow: flowUpstreamRerun },
    ];

    for (const tc of cases) await runCase(tc, tc.flow);

    must(memory.relayPosts.length >= 1 && memory.relayPosts[0].create_target === true,
      '全局：POST /api/relays 已受理且 create_target === true', JSON.stringify(memory.relayPosts));
    must(memory.relayPosts[0].handoff_mode === 'none',
      '全局：默认提交 handoff_mode === none', JSON.stringify(memory.relayPosts[0]));
    must(memory.relayPatches.length === 1 && memory.relayPatches[0].body.preferred_account_mode === 'fixed',
      '全局：PATCH 编辑请求已透传账号锁', JSON.stringify(memory.relayPatches));
    finalOk = true;
    console.log('91_wait_relay 无头 Chromium 四端明暗实拍与端到端验收全部通过');
  } finally {
    // —— 彻底清理：WebSocket / CDP / Chromium / HTTP 服务 / 临时目录，逐项 try/catch 保护 ——
    const report = {
      ok: finalOk,
      generated_at: new Date().toISOString(),
      chromium_bin: chromiumBin,
      static_root: staticRoot,
      assertion_total: records.length,
      assertion_failed: records.filter(item => !item.ok).length,
      assertions: records,
      viewports,
      screenshots,
      relay_posts: memory.relayPosts,
      relay_patches: memory.relayPatches,
      console_errors: consoleErrors,
      page_errors: pageErrors,
    };
    try { await fs.writeFile(path.join(shotDir, 'report.json'), JSON.stringify(report, null, 2)); } catch (_) { /* 报告写出失败不阻断清理 */ }
    for (const s of sockets) { try { s.destroy(); } catch (_) {} }
    threadSockets.clear();
    eventsSocket = null;
    try { if (cdp) { cdp.close(); await Promise.race([once(cdp, 'close'), pause(1000)]); } } catch (_) {}
    try { if (browser && browser.exitCode === null) browser.kill('SIGKILL'); } catch (_) {}
    try { if (browser) await Promise.race([once(browser, 'exit'), pause(3000)]); } catch (_) {}
    try {
      if (server) {
        server.closeIdleConnections && server.closeIdleConnections();
        server.closeAllConnections && server.closeAllConnections();
        await Promise.race([new Promise(resolve => server.close(resolve)), pause(3000)]);
      }
    } catch (_) {}
    try { if (profileDir) await fs.rm(profileDir, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
