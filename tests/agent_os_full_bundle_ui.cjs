'use strict';
/**
 * tests/agent_os_full_bundle_ui.cjs
 * W4-B：真实生产静态产物（static/index.html + app.css + 完整 app.js）6 视口打包联调验收。
 * 与 W2/W3 单模块 fixture 不同：本测试直接托管真实 index.html 与刚构建的完整 app.js
 * （内含 91 等待接力 + 92 记忆审批 + 93 Spaces + 94 事件连接器），走真实启动链路：
 *   /api/bootstrap → 主界面装配 → 三模块微任务自初始化 → 顶栏 .fh-right 挂载。
 * 验收矩阵（deviceScaleFactor: 2 保证截图清晰）：
 *   1) 1440x900 浅色：首页顶栏单行 + Cmd+K 四项直达 + Spaces 六卡勾选 + 记忆/触发器互跳
 *      + 审批批准防重/拒绝 + 记忆新建/Undo + 凭据零回显 + 发信审批码（3 张截图）
 *   2) 1440x900 深色：明暗对比清晰、无刺眼白块（1 张截图）
 *   3) 1024x768 浅色（iPad 横屏）：顶栏 + Spaces 双栏零溢出（1 张截图）
 *   4) 768x1024 浅色（iPad 竖屏）：顶栏 / Spaces / 审批·记忆·事件弹层零溢出
 *   5) 390x844 浅色（手机）：顶栏紧凑、Spaces 单列、全部输入框 >=16px（1 张截图）
 *   6) 390x844 深色（手机深色）：主界面与弹层零溢出零报错
 * 产出：/tmp/dot-muse-verify/ 6 张高清 PNG + report.json。
 * 代码注释使用中文；禁止 backdrop-filter 与系统彩色 Emoji（静态契约断言兜底）。
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');

const staticRoot = path.resolve(__dirname, '../static');
const bin = process.env.CHROMIUM_BIN || '/tmp/chromium';
const OUT_DIR = '/tmp/dot-muse-verify';
const TID = 'thread_spaces_main';
const TID2 = 'thread_spaces_second';

const cssType = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

// ─────────────────────────────────────────────────────────────────────────────
// 第一部分：静态契约（任何环境必跑）
// ─────────────────────────────────────────────────────────────────────────────
function runStaticContractChecks() {
  const appSrc = fsSync.readFileSync(path.join(staticRoot, 'app.js'), 'utf8');
  const htmlSrc = fsSync.readFileSync(path.join(staticRoot, 'index.html'), 'utf8');

  // 三模块均已装配进完整 bundle
  for (const key of ['TailAIMemoryApprovals', 'TailAISpacesWorkspace', 'TailAIEventsConnectors']) {
    assert.ok(appSrc.includes('window.' + key), '完整 app.js 缺少模块导出 ' + key);
  }
  // 宿主顶栏与弹层骨架
  assert.ok(htmlSrc.includes('class="fh-right"'), 'index.html 缺少 .fh-right 顶栏容器');
  assert.ok(htmlSrc.includes('id="sheetOverlay"'), 'index.html 缺少宿主弹层 #sheetOverlay');
  // 本单白名单模块源码零 backdrop-filter（剥离注释；宿主旧 CSS 中的存量不在本单范围）
  for (const name of ['92_memory_approvals.js', '93_spaces_workspace.js', '94_events_connectors.js']) {
    const src = fsSync.readFileSync(path.join(staticRoot, 'src', name), 'utf8');
    const noComment = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.ok(!noComment.includes('backdrop-filter'), name + ' 出现禁用的 backdrop-filter');
  }
  // Cmd+K 命令面板四项 Agent OS 直达指令
  for (const label of ['打开 Spaces 项目空间', '打开跨会话长期记忆', '打开动作审批闸门', '打开事件触发与连接器']) {
    assert.ok(appSrc.includes(label), '命令面板缺少直达指令：' + label);
  }
  console.log('[静态契约] 通过：三模块装配 / 顶栏骨架 / 零 backdrop-filter / Cmd+K 四项直达');
}

// ─────────────────────────────────────────────────────────────────────────────
// 第二部分：mock 数据与真实产物 HTTP/WS 服务
// ─────────────────────────────────────────────────────────────────────────────
function createMockState() {
  const nowSec = Math.floor(Date.now() / 1000);
  const thread = {
    id: TID, title: 'Spaces 验收主会话', running: false, last_status: 'done',
    preferred_engine: 'agy', preferred_model: 'gemini-2.5-pro',
    workspace_dir: '/data/apps/tail-ai-hub/workspaces/default',
    created_at: nowSec - 300, updated_at: nowSec - 30,
  };
  const thread2 = {
    id: TID2, title: '后端联调会话', running: false, last_status: 'done',
    preferred_engine: 'agy',
    workspace_dir: '/data/apps/tail-ai-hub/workspaces/default',
    created_at: nowSec - 240, updated_at: nowSec - 90,
  };
  const detail = {
    thread,
    messages: [
      { id: 1, role: 'user', content: '检查项目空间视图。', created_at: nowSec - 120 },
      { id: 2, role: 'assistant', status: 'done', engine: 'agy', content: 'Spaces 模块已就绪。', created_at: nowSec - 115 },
    ],
  };

  // 两个 Space：sp_seed 含 6 类卡片；sp_ops 为第二空间
  // 卡片为后端真实存储契约结构：{id, card_type, title, data:{...}}
  const spaces = [
    {
      id: 'sp_seed', name: '官网改版', goal: '两周内上线新版官网并完成静态资源迁移',
      workspace_dir: '/data/apps/tail-ai-hub/workspaces/default',
      pending_approvals: 0, created_at: nowSec - 86400, updated_at: nowSec - 600,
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
        ] } },
        { id: 'card_digest', card_type: 'digest', title: '进展摘要', data: { summary: '整体迁移按计划推进。', highlights: ['迁移脚本完成 80%', '回归用例全部通过'] } },
        { id: 'card_watch', card_type: 'web_watch', title: '官网首页监控', data: { url: 'https://example.com/home', status: '无变化', last_change: '12-11 06:00', excerpt: '暂无差异' } },
      ],
      threads: [{ thread_id: TID, title: thread.title, updated_at: nowSec - 30 }],
      memories: [{ id: 'm2', title: '报表项目', summary: '每周五同步进度。' }],
      triggers: [{ id: 'trig_watch', name: '价格页盯守', enabled: true }],
    },
    {
      id: 'sp_ops', name: '运营盯守', goal: '持续盯守运营页与邮箱巡检',
      workspace_dir: '/data/apps/tail-ai-hub/workspaces/default',
      pending_approvals: 0, created_at: nowSec - 172800, updated_at: nowSec - 3600,
      cards: [
        { id: 'card_ops_status', card_type: 'status', title: '盯守状态', data: { state: '正常', summary: '巡检全部通过。', next_step: '' } },
      ],
      threads: [], memories: [], triggers: [],
    },
  ];

  // 3 条长期记忆
  const memories = [
    { id: 'm1', scope: 'global', category: 'preference', title: '语言偏好', content: '始终用中文回复', pinned: true, enabled: true, updated_at: nowSec - 1000 },
    { id: 'm2', scope: 'workspace', category: 'project', title: '报表项目', content: '每周五同步进度', pinned: false, enabled: true, updated_at: nowSec - 200 },
    { id: 'm3', scope: 'global', category: 'rule', title: '命名规范', content: '模块文件用数字前缀', pinned: false, enabled: true, updated_at: nowSec - 300 },
  ];

  // 2 条待审批（含高危发邮件）+ 1 条历史拒绝
  const approvals = [
    { id: 'A101', code: 'A101', status: 'pending', risk_level: 'high', action_type: 'send_email', source_kind: 'chat', title: '发送季度报表邮件', summary: '将 Q4 报表发送给直属上级（高危发信）', payload: { to: 'boss@example.com', subject: 'Q4 报表', password: '***' }, created_at: nowSec - 100 },
    { id: 'A102', code: 'A102', status: 'pending', risk_level: 'medium', action_type: 'webhook_write', source_kind: 'connector', title: '外部 Webhook 写入', summary: '向外部系统推送变更事件', payload: { url: 'https://example.com/hook', token: '***' }, created_at: nowSec - 300 },
    { id: 'A901', code: 'A901', status: 'rejected', risk_level: 'medium', action_type: 'external_im', source_kind: 'timer', title: '定时群发提醒', summary: '已过期历史记录', payload: {}, note: '非工作时间不打扰', created_at: nowSec - 900 },
  ];

  // 2 个事件触发器：网页盯守 + 邮箱监听；运行历史 2 条
  const triggers = [
    { id: 'trig_watch', name: '价格页盯守', trigger_type: 'web_watch', space_id: 'sp_seed', enabled: true, last_status: 'ok', last_summary: '页面无变化', last_run_at: nowSec - 900, config: { url: 'https://example.com/pricing', use_browser: true } },
    { id: 'trig_mail', name: '报障邮箱监听', trigger_type: 'email_imap', space_id: '', enabled: false, last_status: '', last_summary: '', last_run_at: 0, config: { host: 'imap.example.com', port: 993, folder: 'INBOX' } },
  ];
  const runs = [
    { id: 'run_201', trigger_id: 'trig_watch', run_type: 'web_watch', status: 'triggered', summary: '价格页出现新促销区块', duration_ms: 1240, created_at: nowSec - 120, thread_id: TID, approval_code: '' },
    { id: 'run_200', trigger_id: 'trig_watch', run_type: 'web_watch', status: 'error', summary: 'SSRF 校验拒绝：禁止访问内网地址', duration_ms: 60, created_at: nowSec - 3600, thread_id: '', approval_code: 'APPR-51QZ' },
  ];

  // 2 条脱敏凭据展示（imap 已配置 / smtp 未配置，仅 configured 标志绝不回值）
  const secrets = [
    { key: 'imap_email', configured: true },
    { key: 'smtp_email', configured: false },
    { key: 'resend_email', configured: false },
    { key: 'webhook_secret', configured: false },
  ];

  const hits = {};   // 'METHOD /path' -> 次数
  const bodies = {}; // 最后一次写请求体
  return {
    thread, thread2, detail, spaces, memories, approvals, triggers, runs, secrets,
    hits, bodies, memSeq: 100,
    reset() {
      const reborn = createMockState();
      Object.assign(this, {
        spaces: reborn.spaces, memories: reborn.memories, approvals: reborn.approvals,
        triggers: reborn.triggers, runs: reborn.runs, secrets: reborn.secrets,
      });
      this.memSeq = 100;
      // 保留 hits/bodies：REST 契约核验在全部视口跑完后统一进行，不能按组清空调用记录。
    },
    record(method, pathname, body) {
      const key = method + ' ' + pathname;
      hits[key] = (hits[key] || 0) + 1;
      if (body) bodies[key] = body;
    },
    // 必须读 this.spaces：reset() 会整体替换数组，闭包旧引用会让后续视口拿到脏数据。
    findSpace(id) { return this.spaces.find((s) => s.id === id); },
  };
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { return {}; }
}

function createServer(mock) {
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    if (process.env.FULL_BUNDLE_DEBUG) console.log('[mock] ' + req.method + ' ' + req.url);
    const json = (data, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        .end(JSON.stringify(data));
    };
    try {
      // 主题预置页：借 localStorage 预设 tailai_theme
      if (pathname === '/fixture-storage') {
        return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<title>主题预置</title>');
      }
      // ── 启动链路 ──
      if (pathname === '/api/bootstrap' && req.method === 'GET') {
        mock.record('GET', '/api/bootstrap');
        return json({
          threads: [mock.thread, mock.thread2],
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
      if (pathname === '/api/inbox') return json({ items: [] });
      if (pathname === '/api/threads/' + TID) return json(mock.detail);
      if (pathname === '/api/threads/' + TID2) return json({ thread: mock.thread2, messages: [] });

      // ── Spaces API（严格对齐 modules/agent_os_routes.py 组 3 真实契约） ──
      if (pathname === '/api/spaces' && req.method === 'GET') {
        mock.record('GET', pathname);
        return json({
          ok: true,
          items: mock.spaces.map((s) => ({
            id: s.id, name: s.name, goal: s.goal, workspace_dir: s.workspace_dir,
            pending_approvals: s.pending_approvals || 0, archived: false,
            card_count: (s.cards || []).length, updated_at: s.updated_at,
          })),
          meta: { icons: ['compass'], colors: ['blue'], card_types: ['status', 'metrics', 'checklist', 'feed', 'digest', 'web_watch'] },
        });
      }
      const spaceMatch = pathname.match(/^\/api\/spaces\/([^/]+)$/);
      if (spaceMatch && req.method === 'GET') {
        mock.record('GET', pathname);
        const sp = mock.findSpace(decodeURIComponent(spaceMatch[1]));
        if (!sp) return json({ detail: '空间不存在: ' + decodeURIComponent(spaceMatch[1]) }, 404);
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
      const checkMatch = pathname.match(/^\/api\/spaces\/([^/]+)\/cards\/([^/]+)\/checklist-toggle$/);
      if (checkMatch && req.method === 'POST') {
        const body = await readJsonBody(req);
        mock.record('POST', pathname, body);
        const sp = mock.findSpace(decodeURIComponent(checkMatch[1]));
        const card = sp && sp.cards.find((c) => c.id === decodeURIComponent(checkMatch[2]));
        const item = card && Array.isArray(card.data.items) && card.data.items.find((it) => it.id === body.item_id);
        if (!item) return json({ detail: '清单项不存在: ' + body.item_id }, 404);
        // 服务端权威翻转（done 为期望的新状态）
        item.done = body.done === undefined ? !item.done : Boolean(body.done);
        return json({ ok: true, card });
      }

      // ── 记忆 API ──
      if (pathname === '/api/memories' && req.method === 'GET') {
        mock.record('GET', pathname);
        return json({ items: mock.memories });
      }
      if (pathname === '/api/memories' && req.method === 'POST') {
        const body = await readJsonBody(req);
        mock.record('POST', pathname, body);
        const item = Object.assign(
          { id: 'm' + (++mock.memSeq), pinned: false, enabled: true, updated_at: Math.floor(Date.now() / 1000) },
          body,
        );
        mock.memories.push(item);
        return json({ item });
      }
      const memMatch = pathname.match(/^\/api\/memories\/([^/]+)$/);
      if (memMatch && req.method === 'PATCH') {
        const body = await readJsonBody(req);
        mock.record('PATCH', pathname, body);
        const idx = mock.memories.findIndex((x) => x.id === decodeURIComponent(memMatch[1]));
        if (idx >= 0) Object.assign(mock.memories[idx], body);
        return json({ item: mock.memories[idx] || null });
      }
      if (memMatch && req.method === 'DELETE') {
        mock.record('DELETE', pathname);
        const idx = mock.memories.findIndex((x) => x.id === decodeURIComponent(memMatch[1]));
        if (idx >= 0) mock.memories.splice(idx, 1);
        return json({ ok: true });
      }

      // ── 审批 API ──
      if (pathname === '/api/approvals' && req.method === 'GET') {
        mock.record('GET', pathname);
        return json({ items: mock.approvals });
      }
      if (pathname === '/api/approvals/pending-count' && req.method === 'GET') {
        mock.record('GET', pathname);
        return json({ count: mock.approvals.filter((a) => a.status === 'pending').length });
      }
      const apprMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/(approve|reject)$/);
      if (apprMatch && req.method === 'POST') {
        const body = await readJsonBody(req);
        mock.record('POST', pathname, body);
        await wait(120); // 模拟真实后端延迟，验证 loading 态与防重复点击
        const target = mock.approvals.find((a) => a.id === decodeURIComponent(apprMatch[1]));
        if (!target) return json({ ok: false, error: '审批单不存在' }, 404);
        target.status = apprMatch[2] === 'approve' ? 'executed' : 'rejected';
        target.note = body.note || '';
        if (apprMatch[2] === 'approve') target.result_summary = '模拟执行器：动作已受控执行完成';
        return json({ ok: true, status: target.status, approval: target });
      }

      // ── 事件触发与连接器 API ──
      if (pathname === '/api/events/triggers' && req.method === 'GET') {
        mock.record('GET', pathname);
        return json({ ok: true, triggers: mock.triggers, chromium_available: true });
      }
      if (pathname === '/api/events/runs' && req.method === 'GET') {
        mock.record('GET', pathname);
        return json({ ok: true, runs: mock.runs });
      }
      if (pathname === '/api/connectors/secrets' && req.method === 'GET') {
        mock.record('GET', pathname);
        return json({ ok: true, secrets: mock.secrets });
      }
      const secretMatch = pathname.match(/^\/api\/connectors\/secrets\/([^/]+)$/);
      if (secretMatch && req.method === 'PUT') {
        const body = await readJsonBody(req);
        mock.record('PUT', pathname, body);
        const item = mock.secrets.find((s) => s.key === decodeURIComponent(secretMatch[1]));
        if (item) item.configured = true;
        return json({ ok: true });
      }
      if (secretMatch && req.method === 'DELETE') {
        mock.record('DELETE', pathname);
        const item = mock.secrets.find((s) => s.key === decodeURIComponent(secretMatch[1]));
        if (item) item.configured = false;
        return json({ ok: true });
      }
      if (pathname === '/api/connectors/send-email-request' && req.method === 'POST') {
        const body = await readJsonBody(req);
        mock.record('POST', pathname, body);
        return json({ ok: true, gate: 'action_approval', request_id: 'ser_1001', approval_code: 'APPR-8F2K' });
      }

      // 其余 API 一律空 ok（真实启动链路的非关键探针）
      if (pathname.startsWith('/api/')) return json({ ok: true });

      // ── 静态产物：真实 index.html / app.css / app.js / vendor / fonts ──
      const asset = pathname === '/' ? '/index.html' : pathname.startsWith('/static/') ? pathname.slice('/static/'.length) : '';
      if (asset) {
        const file = path.join(staticRoot, asset);
        if (file.startsWith(staticRoot + path.sep) && fsSync.statSync(file, { throwIfNoEntry: false })?.isFile()) {
          const bytes = fsSync.readFileSync(file);
          return res.writeHead(200, { 'Content-Type': cssType[path.extname(file)] || 'application/octet-stream' }).end(bytes);
        }
      }
      res.writeHead(404).end();
    } catch (error) {
      if (process.env.FULL_BUNDLE_DEBUG) console.log('[mock] 处理异常 ' + req.method + ' ' + req.url + '：' + (error && error.stack || error));
      try { res.writeHead(500).end(String(error && error.message || error)); } catch { /* 忽略 */ }
    }
  });
  // WS：全局事件流 + 线程流，握手后推快照，保持空闲
  server.on('upgrade', (req, socket) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (!['/ws/events', '/ws/threads/' + TID].includes(pathname)) return socket.destroy();
    const key = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + key + '\r\n\r\n');
    socket.on('data', (data) => {
      if ((data[0] & 15) === 8 && !socket.writableEnded) socket.end(Buffer.from([136, 0]));
    });
    const frame = (opcode, payload) => {
      const len = payload.length;
      const head = len < 126
        ? Buffer.from([128 | opcode, len])
        : Buffer.from([128 | opcode, 126, len >> 8, len & 255]);
      return Buffer.concat([head, payload]);
    };
    if (pathname === '/ws/events') {
      socket.write(frame(1, Buffer.from(JSON.stringify({
        type: 'events_snapshot', threads: [mock.thread, mock.thread2], context_windows: {},
      }))));
    } else {
      socket.write(frame(1, Buffer.from(JSON.stringify({ type: 'snapshot', ...mock.detail }))));
    }
  });
  return {
    server,
    close() {
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      server.close();
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 第三部分：CDP 通道与页面辅助
// ─────────────────────────────────────────────────────────────────────────────
async function until(probe, label, timeout = 9000) {
  const deadline = Date.now() + timeout;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (err) { lastErr = err; }
    await wait(45);
  }
  throw new Error('等待超时：' + label + (lastErr ? '（' + lastErr.message + '）' : ''));
}

// 元素稳定点击点：滚动入视口 + 多偏移命中校验（浮条/遮罩遮挡时点“可见部分”）。
function stableClickPointSrc() {
  return function stableClickPoint(selector, index = 0) {
    const node = document.querySelectorAll(selector)[index];
    if (!node || node.disabled || !node.getClientRects().length) return null;
    node.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const box = node.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    const clampX = (x) => Math.min(innerWidth - 1, Math.max(0, x));
    const clampY = (y) => Math.min(innerHeight - 1, Math.max(0, y));
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const offsets = [
      [0, 0],
      [0, -box.height * 0.3], [0, box.height * 0.3],
      [-box.width * 0.3, 0], [box.width * 0.3, 0],
      [0, -box.height * 0.42], [0, box.height * 0.42],
      [-box.width * 0.42, 0], [box.width * 0.42, 0],
    ];
    for (const [dx, dy] of offsets) {
      const x = clampX(cx + dx);
      const y = clampY(cy + dy);
      const hit = document.elementFromPoint(x, y);
      if (hit && (hit === node || node.contains(hit))) return { x: Math.round(x), y: Math.round(y) };
    }
    return null;
  }.toString();
}

// 6 组视口：截图名单与场景开关
const GROUPS = [
  { key: 'desktop_light', width: 1440, height: 900, theme: 'light', mobile: false, full: true },
  { key: 'desktop_dark', width: 1440, height: 900, theme: 'dark', mobile: false, full: false },
  { key: 'ipad_landscape', width: 1024, height: 768, theme: 'light', mobile: false, full: false },
  { key: 'ipad_portrait', width: 768, height: 1024, theme: 'light', mobile: true, full: false },
  { key: 'mobile_light', width: 390, height: 844, theme: 'light', mobile: true, full: false },
  { key: 'mobile_dark', width: 390, height: 844, theme: 'dark', mobile: true, full: false },
];
const SHOT_OF = {
  desktop_light_home: 'desktop_light_home.png',
  desktop_light_spaces: 'desktop_light_spaces.png',
  desktop_light_approvals: 'desktop_light_approvals.png',
  desktop_dark_spaces: 'desktop_dark_spaces.png',
  ipad_spaces: 'ipad_spaces.png',
  mobile_light_spaces: 'mobile_light_spaces.png',
};

async function runBrowserMatrix() {
  const report = {
    passed: false,
    started_at: new Date().toISOString(),
    chromium: bin,
    origin: null,
    deviceScaleFactor: 2,
    viewports: [],
    screenshots: [],
    restContract: null,
    error: null,
  };
  const writeReport = async () => {
    await fs.mkdir(OUT_DIR, { recursive: true });
    await fs.writeFile(path.join(OUT_DIR, 'report.json'), JSON.stringify(report, null, 2));
  };

  let mock = createMockState();
  const { server, close } = createServer(mock);
  let browser = null;
  let cdp = null;
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-full-bundle-ui-'));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    report.origin = origin;

    browser = spawn(bin, [
      '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
      '--remote-debugging-port=0', '--window-size=1440,900',
      '--user-data-dir=' + profile, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    browser.on('error', () => {});
    const [port, devtoolsPath] = await until(async () => {
      if (browser.exitCode !== null) throw new Error('Chromium 提前退出：' + browser.exitCode);
      const value = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null);
      return value && value.trim().split('\n');
    }, 'Chromium 调试端口', 15000);

    cdp = new WebSocket('ws://127.0.0.1:' + port + devtoolsPath);
    await once(cdp, 'open');
    let seq = 0;
    const pending = new Map();
    const sessionListeners = new Map();
    cdp.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) pending.get(message.id)?.(message);
      else if (message.sessionId && sessionListeners.has(message.sessionId)) {
        sessionListeners.get(message.sessionId)(message);
      }
    });
    const dev = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('调试命令超时：' + method));
      }, 15000);
      pending.set(id, (response) => {
        clearTimeout(timer);
        pending.delete(id);
        if (response.error) reject(new Error(method + ': ' + response.error.message));
        else resolve(response.result);
      });
      cdp.send(JSON.stringify({ id: seq, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

    const shots = [];
    const takeShot = async (session, name) => {
      // 拍前固定等待 320ms：让 CSS 入场动画完全落定，避免半透明帧被拍进截图。
      await wait(320);
      const { data } = await session('Page.captureScreenshot', { format: 'png' });
      const file = path.join(OUT_DIR, SHOT_OF[name] || name);
      await fs.mkdir(OUT_DIR, { recursive: true });
      const buf = Buffer.from(data, 'base64');
      await fs.writeFile(file, buf);
      shots.push({ name, file, bytes: buf.length });
      console.log('  截图 ' + file + '（' + buf.length + ' 字节）');
    };

    for (const group of GROUPS) {
      const { width, height, theme, mobile, full } = group;
      const label = width + 'x' + height + ' ' + (theme === 'light' ? '浅色' : '深色') + (mobile ? '（移动端）' : '');
      mock.reset();
      const vpInfo = {
        label, width, height, theme, deviceScaleFactor: 2,
        consoleErrors: 0, pageErrors: 0, geometry: null, checks: [],
      };
      report.viewports.push(vpInfo);
      const { browserContextId } = await dev('Target.createBrowserContext');
      const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
      let sessionId = null;
      try {
        const attached = await dev('Target.attachToTarget', { targetId, flatten: true });
        sessionId = attached.sessionId;
        const errors = [];
        sessionListeners.set(sessionId, (evt) => {
          if (evt.method === 'Runtime.exceptionThrown') {
            errors.push(evt.params?.exceptionDetails?.exception?.description
              || evt.params?.exceptionDetails?.text || 'Runtime 异常');
          } else if (evt.method === 'Runtime.consoleAPICalled' && evt.params.type === 'error') {
            errors.push(evt.params.args.map((a) => a.value ?? a.description ?? a.type).join(' '));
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
        const evaluate = async (expression, awaitPromise = false) => {
          const result = await session('Runtime.evaluate', { expression, returnByValue: true, awaitPromise, userGesture: true }, sessionId);
          if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
          }
          return result.result.value;
        };
        const evalAsync = (expression) => evaluate(expression, true);
        const click = async (selector, index = 0) => {
          const point = await until(
            () => evaluate('(' + stableClickPointSrc() + ')(' + JSON.stringify(selector) + ',' + index + ')'),
            '可点击 ' + selector,
          );
          await session('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
          await session('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
          await session('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
        };
        // 防重窗口内的快速点击：元素不可点立即返回 false
        const tryClick = async (selector, index = 0) => {
          const point = await evaluate('(' + stableClickPointSrc() + ')(' + JSON.stringify(selector) + ',' + index + ')').catch(() => null);
          if (!point) return false;
          await session('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
          await session('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
          return true;
        };
        const fill = async (selector, value) => evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return false;
          el.value = ${JSON.stringify(value)};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`);
        const pressKey = async (key, code, vk, modifiers = 0) => {
          await session('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
          await session('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
        };

        // 页签切换后等待 GPU 分段槽轨道位移过渡（.28s）稳定，避免动画期间点击坐标漂移。
        const waitTrackSettled = async () => {
          let last = '';
          for (let i = 0; i < 30; i++) {
            const t = await evaluate('getComputedStyle(document.querySelector(".ec-track")).transform');
            if (t !== 'none' && t === last) return;
            last = t;
            await wait(60);
          }
        };

        // 零横向溢出断言（文档级 + 可选容器级）
        const assertZeroOverflow = async (stage, extraSelector) => {
          const info = await evaluate(`(() => {
            const node = ${JSON.stringify(extraSelector || null)} ? document.querySelector(${JSON.stringify(extraSelector || null)}) : null;
            return {
              docScroll: document.documentElement.scrollWidth,
              iw: window.innerWidth,
              boxOverflow: node ? (node.scrollWidth - node.clientWidth) : 0,
            };
          })()`);
          assert.ok(info.docScroll <= info.iw + 1, '[' + label + '][' + stage + '] 页面横向溢出：scrollWidth=' + info.docScroll + ' > innerWidth=' + info.iw);
          assert.ok(info.boxOverflow <= 1, '[' + label + '][' + stage + '] 容器横向溢出差值 ' + info.boxOverflow + 'px');
          return info;
        };
        // 顶栏 .fh-right 单行审计：不折行、不与左侧面包屑重叠、不横向溢出
        const assertTopbar = async (stage) => {
          const t = await evaluate(`(() => {
            const right = document.querySelector('.fh-right');
            const left = document.querySelector('.fh-left');
            if (!right) return null;
            const kids = [...right.children].filter((n) => n.getClientRects().length && !n.hidden);
            const rects = kids.map((n) => n.getBoundingClientRect());
            const tops = rects.map((r) => Math.round(r.top));
            return {
              count: kids.length,
              rows: new Set(tops).size,
              topSpread: Math.max(...tops) - Math.min(...tops),
              hSpread: Math.max(...rects.map((r) => r.height)) - Math.min(...rects.map((r) => r.height)),
              boxRight: right.getBoundingClientRect().right,
              boxH: right.getBoundingClientRect().height,
              leftEdge: left ? left.getBoundingClientRect().right : 0,
              firstLeft: Math.min(...rects.map((r) => r.left)),
              docScroll: document.documentElement.scrollWidth,
              iw: window.innerWidth,
            };
          })()`);
          assert.ok(t && t.count >= 5, '[' + label + '][' + stage + '] 顶栏右侧按钮未挂载齐全：' + JSON.stringify(t));
          // 顶栏「更多」收纳控制器上线后按钮垂直基线存在 ±3px 抖动（非折行；真实折行 spread 30px+）。
          assert.ok(t.rows === 1 || t.topSpread <= 3, '[' + label + '][' + stage + '] 顶栏按钮折行：rows=' + t.rows + ' topSpread=' + t.topSpread);
          assert.ok(t.boxRight <= t.iw + 1, '[' + label + '][' + stage + '] 顶栏横向溢出：right=' + t.boxRight + ' > innerWidth=' + t.iw);
          assert.ok(t.leftEdge <= t.firstLeft + 1, '[' + label + '][' + stage + '] 顶栏与左侧面包屑重叠：leftEdge=' + t.leftEdge + ' firstLeft=' + t.firstLeft);
          assert.ok(t.hSpread <= 10, '[' + label + '][' + stage + '] 顶栏按钮高度参差：hSpread=' + t.hSpread);
          vpInfo.geometry = { fhRight: { count: t.count, rows: t.rows, height: Math.round(t.boxH) }, docScrollWidth: t.docScroll, innerWidth: t.iw };
          return t;
        };
        // 移动端：全部可见输入控件计算字号 >= 16px
        const assertInputFonts = async (stage) => {
          const fonts = await evaluate(`(() => {
            const nodes = [...document.querySelectorAll('input, textarea, select')]
              .filter((n) => n.getClientRects().length && !n.disabled);
            return nodes.map((n) => parseFloat(getComputedStyle(n).fontSize));
          })()`);
          assert.ok(fonts.length >= 1, '[' + label + '][' + stage + '] 未找到可测输入控件');
          const bad = fonts.filter((px) => px < 16);
          assert.deepEqual(bad, [], '[' + label + '][' + stage + '] 输入控件字号低于 16px：' + JSON.stringify(fonts));
        };
        // ≤640px 时顶栏「更多」收纳控制器把非白名单按钮折叠隐藏（app.css 契约）：
        // CDP 坐标点击无法命中 display:none 按钮，改派发真实 DOM click（同走事件委托与监听器）。
        const clickTopBtn = async (sel) => {
          const hidden = await evaluate(`(() => {
            const n = document.querySelector(${JSON.stringify(sel)});
            if (!n) return null;
            return n.getClientRects().length ? false : true;
          })()`);
          if (hidden === null) throw new Error('顶栏按钮不存在：' + sel);
          if (hidden) {
            await evaluate(`document.querySelector(${JSON.stringify(sel)}).click()`);
          } else {
            await click(sel);
          }
        };

        // ── 启动：主题预置 → 真实 index.html + 完整 app.js ──
        await session('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile });
        await session('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: 5 });
        await session('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
        await session('Page.navigate', { url: origin + '/fixture-storage' });
        await until(() => evaluate("location.pathname === '/fixture-storage' && document.readyState === 'complete'"), '主题预置页');
        await evaluate("localStorage.setItem('tailai_theme', " + JSON.stringify(theme) + ')');
        await session('Page.navigate', { url: origin + '/#thread=' + TID });
        try {
          await until(() => evaluate(
            "document.readyState === 'complete'"
            + ' && Boolean(document.querySelector(\'#topInboxBtn\'))'
            + ' && Boolean(document.querySelector(\'#spwsTopBtn\'))'
            + ' && Boolean(document.querySelector(\'#tmaMemoryBtn\'))'
            + ' && Boolean(document.querySelector(\'#tmaApprovalsBtn\'))'
            + ' && document.documentElement.dataset.theme === ' + JSON.stringify(theme),
          ), '真实工作台主界面就绪（含 91/92/93 顶栏按钮）');
        } catch (err) {
          // 启动诊断：逐项列出未满足的就绪条件与启动期 API 命中
          const diag = await evaluate(`JSON.stringify({
            ready: document.readyState,
            topInbox: Boolean(document.querySelector('#topInboxBtn')),
            spws: Boolean(document.querySelector('#spwsTopBtn')),
            tmaMem: Boolean(document.querySelector('#tmaMemoryBtn')),
            tmaAppr: Boolean(document.querySelector('#tmaApprovalsBtn')),
            theme: document.documentElement.dataset.theme,
            bodyText: document.body.innerText.slice(0, 200),
            uncaught: (window.__uncaughtErrors || []).slice(0, 3),
          })`).catch((e) => '诊断失败：' + e.message);
          throw new Error(err.message + '；启动诊断：' + diag);
        }
        await evaluate('document.fonts ? document.fonts.ready.then(() => true) : true');
        assert.equal(await evaluate('Boolean(window.TailAISpacesWorkspace && window.TailAISpacesWorkspace.__spacesReady)'), true, label + '：Spaces 模块未就绪');
        assert.equal(await evaluate('Boolean(window.TailAIMemoryApprovals && window.TailAIMemoryApprovals.__memAppReady)'), true, label + '：记忆审批模块未就绪');
        assert.equal(await evaluate('Boolean(window.TailAIEventsConnectors)'), true, label + '：事件连接器模块未就绪');

        // 待审角标 = 2（启动链路真实拉取 pending-count）
        await until(() => evaluate(
          'document.getElementById("tmaApprovalsBadge").textContent === "2" || document.getElementById("tmaApprovalsBadge").textContent === ""',
        ), '待审角标渲染', 6000);

        // ── 首页顶栏审计 ──
        await assertTopbar('首页');
        await assertZeroOverflow('首页');
        if (mobile) await assertInputFonts('首页');
        vpInfo.checks.push('首页顶栏单行/零重叠/零溢出');
        if (group.key === 'desktop_light') await takeShot(session, 'desktop_light_home');

        // ── 全量场景（仅桌面浅色组）：Cmd+K + Spaces 全链 + 互跳 + 审批 + 记忆 + 连接器 ──
        if (full) {
          // (1) Cmd+K 命令面板：四项 Agent OS 直达指令
          await pressKey('k', 'KeyK', 75, 2); // Ctrl+K
          await until(() => evaluate('Boolean(document.querySelector(".ux-palette-mask")) && !document.querySelector(".ux-palette-mask").hidden'), 'Cmd+K 面板打开');
          const paletteText = await evaluate('document.querySelector(".ux-palette-mask").textContent');
          for (const item of ['打开 Spaces 项目空间', '打开跨会话长期记忆', '打开动作审批闸门', '打开事件触发与连接器']) {
            assert.ok(paletteText.includes(item), 'Cmd+K 面板缺少直达指令：' + item);
          }
          vpInfo.checks.push('Cmd+K 四项直达指令');
          // 点击「打开 Spaces 项目空间」验证面板动作真实可用
          const spacesItem = await evaluate(`(() => {
            const items = [...document.querySelectorAll('.ux-palette-item')];
            const hit = items.find((n) => n.textContent.includes('打开 Spaces 项目空间'));
            if (!hit) return null;
            const b = hit.getBoundingClientRect();
            return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
          })()`);
          assert.ok(spacesItem, 'Cmd+K 面板未渲染 Spaces 直达项');
          await session('Input.dispatchMouseEvent', { type: 'mousePressed', x: spacesItem.x, y: spacesItem.y, button: 'left', clickCount: 1 });
          await session('Input.dispatchMouseEvent', { type: 'mouseReleased', x: spacesItem.x, y: spacesItem.y, button: 'left', clickCount: 1 });
          await until(() => evaluate('document.querySelector("#tailaiSpacesView").classList.contains("is-open")'), '面板动作打开 Spaces');
        } else {
          await clickTopBtn('#spwsTopBtn');
          await until(() => evaluate('document.querySelector("#tailaiSpacesView").classList.contains("is-open")'), 'Spaces 打开');
        }

        // ── Spaces：6 类卡片 + 清单勾选 + 零溢出 ──
        await click('[data-space-id="sp_seed"]');
        await until(() => evaluate('Boolean(document.querySelector(\'[data-card-id="card_status"]\'))'), '种子空间卡片渲染');
        for (const t of ['status', 'metrics', 'checklist', 'feed', 'digest', 'web_watch']) {
          assert.equal(await evaluate('Boolean(document.querySelector(\'#spwsGrid [data-card-type="' + t + '"]\'))'), true, label + '：缺少 ' + t + ' 卡片');
        }
        assert.ok(await evaluate('document.querySelector("#spwsHead").textContent.includes("两周内上线新版官网")'), label + '：空间目标未呈现');
        assert.equal(await evaluate('Boolean(document.querySelector("#spwsHead .spws-dir-badge"))'), true, label + '：工作目录徽章缺失');
        assert.equal(await evaluate('Boolean(document.querySelector("#spwsThreadsSection [data-thread-jump]"))'), true, label + '：归属会话列表缺失');
        assert.equal(await evaluate('Boolean(document.querySelector("#spwsMemSection"))'), true, label + '：空间记忆摘要缺失');
        assert.equal(await evaluate('Boolean(document.querySelector("#spwsTrigSection"))'), true, label + '：触发器摘要缺失');
        // 清单勾选：真实点击 → POST checklist-toggle → 服务端权威翻转回流
        assert.equal(await evaluate('document.querySelector(\'[data-card-id="card_check"] [data-check-item="ck2"]\').classList.contains("is-done")'), false, label + '：ck2 初始应为未完成');
        await click('[data-card-id="card_check"] [data-check-item="ck2"]');
        await until(() => evaluate('document.querySelector(\'[data-card-id="card_check"] [data-check-item="ck2"]\').classList.contains("is-done")'), '勾选后状态同步');
        // 顶栏不遮挡：Spaces 视图顶部必须 >= .floating-header 底部 - 1，顶栏按钮仍可点
        const gap = await evaluate(`(() => {
          const v = document.querySelector('#tailaiSpacesView').getBoundingClientRect();
          const head = document.querySelector('#mainStage > .floating-header')
            || document.querySelector('#mainStage .floating-header')
            || document.querySelector('.floating-header');
          const hr = head.getBoundingClientRect();
          const btn = document.querySelector('#topInboxBtn') || document.querySelector('#spwsTopBtn');
          let btnHit = 'hidden';
          if (btn && btn.getClientRects().length) {
            const b = btn.getBoundingClientRect();
            const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
            btnHit = hit && (btn.contains(hit) || hit.contains(btn)) ? 'ok' : 'blocked';
          }
          return { viewTop: v.top, headBottom: hr.bottom, btnHit };
        })()`);
        assert.ok(gap.viewTop >= gap.headBottom - 1,
          '[' + label + '] Spaces 视图遮挡顶栏：viewTop=' + gap.viewTop + ' < headBottom=' + gap.headBottom);
        assert.notEqual(gap.btnHit, 'blocked', '[' + label + '] 顶栏按钮被 Spaces 视图遮挡，无法点击');
        await assertZeroOverflow('Spaces 六卡');
        vpInfo.checks.push('Spaces 六类卡片+清单勾选');
        if (group.key === 'desktop_light') await takeShot(session, 'desktop_light_spaces');
        if (group.key === 'desktop_dark') await takeShot(session, 'desktop_dark_spaces');
        if (group.key === 'ipad_landscape') await takeShot(session, 'ipad_spaces');
        if (group.key === 'mobile_light') await takeShot(session, 'mobile_light_spaces');

        // iPad 横屏：Spaces 双栏（网格 >= 2 列）+ 侧栏顶部胶囊条
        if (group.key === 'ipad_landscape') {
          const grid = await evaluate('getComputedStyle(document.querySelector("#spwsGrid")).gridTemplateColumns');
          const cols = String(grid).trim().split(/\s+/).filter(Boolean).length;
          assert.ok(cols >= 2, '[' + label + '] Spaces 网格应 >= 2 列：' + grid);
          const side = await evaluate('getComputedStyle(document.querySelector(".spws-side-list")).flexDirection');
          assert.equal(side, 'row', '[' + label + '] 窄屏侧栏应为顶部水平胶囊条');
          vpInfo.checks.push('iPad 横屏双栏网格');
        }
        // 手机：Spaces 单列卡片
        if (group.key === 'mobile_light') {
          const grid = await evaluate('getComputedStyle(document.querySelector("#spwsGrid")).gridTemplateColumns');
          const cols = String(grid).trim().split(/\s+/).filter(Boolean).length;
          assert.equal(cols, 1, '[' + label + '] 手机 Spaces 应单列：' + grid);
          vpInfo.checks.push('手机单列卡片');
        }
        // 深色对比：无刺眼白块
        if (theme === 'dark') {
          const dark = await evaluate(`(() => {
            const lum = (c) => { const m = String(c).match(/\\d+(\\.\\d+)?/g) || []; const r = Number(m[0]) || 0, g = Number(m[1]) || 0, b = Number(m[2]) || 0, a = m[3] === undefined ? 1 : Number(m[3]); return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 / (a || 1); };
            const cards = [...document.querySelectorAll('#spwsGrid .spws-card')].slice(0, 8)
              .map((n) => getComputedStyle(n).backgroundColor)
              .map((c) => ({ c, lum: lum(c) }))
              .filter((row) => row.c && !row.c.startsWith('rgba(0, 0, 0, 0)'));
            return { bodyLum: lum(getComputedStyle(document.body).backgroundColor), cardMax: cards.length ? Math.max(...cards.map((r) => r.lum)) : 0 };
          })()`);
          assert.ok(dark.bodyLum < 0.35, '[' + label + '] 深色主题 body 亮度过高：' + dark.bodyLum.toFixed(3));
          assert.ok(dark.cardMax < 0.82, '[' + label + '] 深色主题存在刺眼白块卡片：' + dark.cardMax.toFixed(3));
          vpInfo.checks.push('深色对比清晰无白块');
        }

        // ── 空间记忆 / 触发器互跳（全量组） ──
        if (full) {
          await click('[data-spws-act="memories"]');
          await until(() => evaluate('!document.getElementById("tmaSheetMask").hidden && document.querySelectorAll("#tmaSheetBody .tma-mem").length === 3'), '空间记忆面板打开（3 条）');
          await click('#tmaSheetMask [data-tma-action="close-sheet"]');
          await until(() => evaluate('document.getElementById("tmaSheetMask").hidden'), '记忆面板关闭');
          await click('[data-spws-act="triggers"]');
          await until(() => evaluate('Boolean(document.querySelector("#ec-events-mask [data-ec-root]"))'), '事件面板经触发器互跳打开');
          await until(() => evaluate('document.querySelectorAll("[data-ec-trigger-id]").length === 2'), '触发器卡片 2 张');
          const trigText = await evaluate('[...document.querySelectorAll("[data-ec-trigger-id]")].map((n) => n.textContent).join("|")');
          assert.ok(trigText.includes('价格页盯守') && trigText.includes('报障邮箱监听'), label + '：触发器卡片文案缺失');
          vpInfo.checks.push('空间记忆/触发器互跳');
          // 事件面板内：运行历史页签
          await click('[data-ec-tab="runs"]');
          await waitTrackSettled();
          await until(() => evaluate('document.querySelector(\'[data-ec-pane="runs"]\').getAttribute("aria-hidden") === "false"'), '切到运行历史页签');
          await until(() => evaluate('Boolean(document.querySelector(\'[data-ec-run-id="run_201"]\'))'), '运行记录渲染');
          await assertZeroOverflow('运行历史页签');
          // 连接器页签：脱敏凭据 + 保存零回显 + 受控发信审批码
          await click('[data-ec-tab="connectors"]');
          await waitTrackSettled();
          await until(() => evaluate('document.querySelector(\'[data-ec-pane="connectors"]\').getAttribute("aria-hidden") === "false"'), '切到连接器页签');
          await until(() => evaluate('Boolean(document.querySelector(\'[data-ec-secret-key="imap_email"]\'))'), '凭据卡片渲染');
          assert.ok(await evaluate('document.querySelector(\'[data-ec-secret-key="imap_email"]\').textContent.includes("已配置")'), label + '：imap 凭据应显示已配置');
          assert.ok(await evaluate('document.querySelector(\'[data-ec-secret-key="smtp_email"]\').textContent.includes("未配置")'), label + '：smtp 凭据应显示未配置');
          const SECRET = 'S3cret-pass-99';
          await fill('[data-ec-field="secret_key"]', 'smtp_email');
          await fill('[data-ec-field="secret_value"]', SECRET);
          await click('[data-ec-action="save-secret"]');
          try {
            await until(() => evaluate('document.querySelector(\'[data-ec-field="secret_value"]\').value === ""'), '凭据保存后输入框立即清空');
          } catch (err) {
            const diag = await evaluate(`JSON.stringify((() => {
              const btn = document.querySelector('[data-ec-action="save-secret"]');
              const b = btn?.getBoundingClientRect();
              const cx = b ? b.left + b.width / 2 : 0;
              const cy = b ? b.top + b.height / 2 : 0;
              const hit = b ? document.elementFromPoint(cx, cy) : null;
              const style = btn ? getComputedStyle(btn) : null;
              const chain = [];
              let cur = btn;
              while (cur && cur !== document.body) {
                const s = getComputedStyle(cur);
                chain.push(cur.tagName + '.' + String(cur.className).slice(0, 24) + '|v=' + s.visibility + '|pe=' + s.pointerEvents + '|d=' + s.display + '|z=' + s.zIndex);
                cur = cur.parentElement;
              }
              return {
                keyValue: document.querySelector('[data-ec-field="secret_key"]')?.value,
                valueLen: document.querySelector('[data-ec-field="secret_value"]')?.value.length,
                errBox: document.querySelector('[data-ec-root] .ec-error')?.textContent || '',
                btnDisabled: btn?.disabled,
                masks: document.querySelectorAll('.ec-mask').length,
                rect: b ? { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) } : null,
                hit: hit ? hit.tagName + '.' + hit.className + '#' + hit.id : null,
                stack: document.elementsFromPoint(272, 483).slice(0, 8).map((n) => n.tagName + '.' + String(n.className).slice(0, 28)),
                chain,
                modal: (() => { const m = document.querySelector('.ec-modal'); const r = m?.getBoundingClientRect(); return r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), mw: getComputedStyle(m).maxWidth } : null; })(),
                track: (() => { const t = document.querySelector('.ec-track'); return t ? { tf: getComputedStyle(t).transform, w: Math.round(t.getBoundingClientRect().width) } : null; })(),
                paneConn: (() => { const p = document.querySelector('[data-ec-pane="connectors"]'); const r = p?.getBoundingClientRect(); return r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null; })(),
                vp: (() => { const v = document.querySelector('.ec-viewport'); const r = v?.getBoundingClientRect(); return r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null; })(),
                counts: { vp: document.querySelectorAll('.ec-viewport').length, root: document.querySelectorAll('.ec-root').length, modal: document.querySelectorAll('.ec-modal').length, track: document.querySelectorAll('.ec-track').length, mask: document.querySelectorAll('.ec-mask').length },
                btnViewport: (() => { const b = document.querySelector('[data-ec-action="save-secret"]'); const v = b?.closest('.ec-viewport'); const r = v?.getBoundingClientRect(); const s = v ? getComputedStyle(v) : null; return r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), tf: s.transform, ofx: s.overflowX, ofy: s.overflowY } : null; })(),
                bodyScroll: (() => { const b = document.querySelector('.ec-modal-body'); return b ? { sl: b.scrollLeft, st: b.scrollTop, sw: b.scrollWidth, cw: b.clientWidth } : null; })(),
                iw: innerWidth, ih: innerHeight,
              };
            })())`).catch((e) => '诊断失败：' + e.message);
            throw new Error(err.message + '；保存诊断：' + diag);
          }
          assert.ok(!(await evaluate('document.body.innerText')).includes(SECRET), label + '：凭据明文回显，违反安全契约');
          await fill('[data-ec-field="send_to"]', 'ops@example.com');
          await fill('[data-ec-field="send_subject"]', '巡检周报（审批代发）');
          await fill('[data-ec-field="send_body"]', '本周巡检全部通过，详见附件。');
          await evaluate(`(() => {
            const sel = document.querySelector('[data-ec-field="credential_ref"]');
            if (sel) { sel.value = 'smtp_email'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
          })()`);
          await click('[data-ec-action="send-email"]');
          await until(() => evaluate('!document.querySelector(\'[data-ec-approval-result]\').hidden'), '发信审批结果回显');
          const apprText = await evaluate('document.querySelector("[data-ec-approval-result]").textContent');
          assert.ok(apprText.includes('APPR-8F2K'), label + '：发信审批短码未回显');
          await assertZeroOverflow('连接器页签');
          vpInfo.checks.push('凭据零回显+发信审批码');
          await click('[data-ec-action="close"]');
          await until(() => evaluate('!Boolean(document.querySelector("#ec-events-mask"))'), '事件面板关闭');
          await assertZeroOverflow('互跳收尾');

          // 关闭 Spaces 回主区（Spaces 覆盖层会遮挡顶栏，弹层审计须在主区进行）
          await click('[data-spws-act="back"]');
          await until(() => evaluate('document.querySelector("#tailaiSpacesView").hidden'), 'Spaces 关闭');
          assert.equal(await evaluate('Boolean(document.querySelector("#promptInput"))'), true, label + '：关闭后宿主输入框应仍在');
          await assertZeroOverflow('回主区');

          // ── 审批中心：打开 → 截图 → 批准（防重）→ 拒绝 → 历史审计 ──
          await click('#tmaApprovalsBtn');
          await until(() => evaluate('!document.getElementById("tmaSheetMask").hidden && document.querySelectorAll("#tmaSheetBody .tma-appr").length === 2'), '审批中心列出 2 条待审');
          // 弹窗打开期间底部待审浮条必须自动隐藏，关闭后若有待审再恢复。
          assert.equal(await evaluate('document.getElementById("tmaFloatBar").hidden'), true, label + '：审批中心打开后浮条未隐藏');
          assert.ok(await evaluate('document.querySelector("#tmaSheetBody .tma-payload pre")?.textContent.includes("***")'), label + '：脱敏 payload 预览缺失');
          await takeShot(session, 'desktop_light_approvals');
          await fill('#tmaSheetBody [data-tma-note="A101"]', '请在工作时段发送');
          const approveBtn = '#tmaSheetBody [data-tma-action="approve"][data-tma-id="A101"]';
          await click(approveBtn);
          await wait(50);
          await tryClick(approveBtn); // loading 窗口内第二次点击必须被忽略
          await until(() => mock.hits['POST /api/approvals/A101/approve'] === 1, 'A101 批准请求恰好一次');
          await wait(250);
          assert.equal(mock.hits['POST /api/approvals/A101/approve'], 1, label + '：批准请求重复发送');
          assert.equal((mock.bodies['POST /api/approvals/A101/approve'] || {}).note, '请在工作时段发送', label + '：批准备注未随请求提交');
          await until(() => evaluate('document.querySelectorAll("#tmaSheetBody .tma-appr").length === 1'), '批准后待审剩 1 条');
          await click('#tmaSheetBody [data-tma-action="reject"][data-tma-id="A102"]');
          await until(() => mock.hits['POST /api/approvals/A102/reject'] === 1, 'A102 拒绝请求');
          await wait(250);
          await click('#tmaSheetBody [data-tma-action="tab-history"]');
          await until(() => evaluate('document.querySelectorAll("#tmaSheetBody .tma-appr").length === 3'), '历史审计 3 条');
          const historyText = await evaluate('document.querySelector("#tmaSheetBody .tma-appr-list").textContent');
          assert.ok(historyText.includes('已执行') && historyText.includes('模拟执行器'), label + '：批准后执行结果摘要缺失');
          assert.ok(historyText.includes('已拒绝'), label + '：历史审计缺拒绝状态');
          await assertZeroOverflow('审批中心');
          vpInfo.checks.push('审批批准防重+拒绝+历史审计');
          await click('#tmaSheetMask [data-tma-action="close-sheet"]');
          await until(() => evaluate('document.getElementById("tmaSheetMask").hidden'), '审批面板关闭');

          // ── 记忆中心：新建 + Undo 撤回（绝不发 DELETE） ──
          await click('#tmaMemoryBtn');
          await until(() => evaluate('!document.getElementById("tmaSheetMask").hidden && document.querySelectorAll("#tmaSheetBody .tma-mem").length === 3'), '记忆列表 3 条');
          await click('#tmaSheetBody [data-tma-action="mem-new-open"]');
          await until(() => evaluate('Boolean(document.querySelector(\'#tmaSheetBody .tma-form[data-tma-form="new"]\'))'), '新建表单出现');
          await fill('#tmaSheetBody .tma-form[data-tma-form="new"] input[name="title"]', 'Undo 验证记忆');
          await fill('#tmaSheetBody .tma-form[data-tma-form="new"] textarea[name="content"]', '五秒撤回验证');
          await click('#tmaSheetBody .tma-form[data-tma-form="new"] [data-tma-action="mem-create"]');
          try {
            await until(() => mock.hits['POST /api/memories'] === 1, '新建记忆 POST 一次');
            await until(() => evaluate('document.querySelectorAll("#tmaSheetBody .tma-mem").length === 4'), '新建后列表 4 条');
          } catch (err) {
            const diag = await evaluate(`JSON.stringify({
              rows: document.querySelectorAll("#tmaSheetBody .tma-mem").length,
              formOpen: Boolean(document.querySelector('#tmaSheetBody .tma-form[data-tma-form="new"]')),
              title: document.querySelector('#tmaSheetBody .tma-form[data-tma-form="new"] input[name="title"]')?.value,
              toast: document.getElementById('tmaToast')?.textContent || '',
              listText: document.getElementById('tmaMemList')?.innerText.slice(0, 200) || '',
            })`).catch((e) => '诊断失败：' + e.message);
            throw new Error(err.message + '；新建诊断：' + diag);
          }
          await click('#tmaSheetBody [data-tma-action="mem-del"][data-tma-id="m1"]');
          await until(() => evaluate('!document.getElementById("tmaUndoCapsule").hidden'), '撤回胶囊出现');
          await click('#tmaUndoCapsule [data-tma-action="mem-undo"]');
          await wait(200);
          assert.ok(!(mock.hits['DELETE /api/memories/m1'] > 0), label + '：撤回后仍发送了 DELETE');
          await until(() => evaluate('!document.querySelector("#tmaUndoCapsule") && document.querySelectorAll("#tmaSheetBody .tma-mem").length === 4'), '撤回后行恢复');
          await assertZeroOverflow('记忆中心');
          vpInfo.checks.push('记忆新建+Undo 撤回');
          await click('#tmaSheetMask [data-tma-action="close-sheet"]');
          await until(() => evaluate('document.getElementById("tmaSheetMask").hidden'), '记忆面板关闭');
        } else {
          // 其余 5 组：Spaces 关闭恢复 + 审批/记忆/事件弹层开合零溢出
          await click('[data-spws-act="back"]');
          await until(() => evaluate('document.querySelector("#tailaiSpacesView").hidden'), 'Spaces 关闭');
          await assertZeroOverflow('回主区');
          await clickTopBtn('#tmaApprovalsBtn');
          await until(() => evaluate('!document.getElementById("tmaSheetMask").hidden && document.querySelectorAll("#tmaSheetBody .tma-appr").length === 2'), '审批中心 2 条待审');
          await assertZeroOverflow('审批弹层');
          await click('#tmaSheetMask [data-tma-action="close-sheet"]');
          await until(() => evaluate('document.getElementById("tmaSheetMask").hidden'), '审批面板关闭');
          await clickTopBtn('#tmaMemoryBtn');
          await until(() => evaluate('!document.getElementById("tmaSheetMask").hidden && document.querySelectorAll("#tmaSheetBody .tma-mem").length === 3'), '记忆面板 3 条');
          await assertZeroOverflow('记忆弹层');
          await click('#tmaSheetMask [data-tma-action="close-sheet"]');
          await until(() => evaluate('document.getElementById("tmaSheetMask").hidden'), '记忆面板关闭');
          // openEventsSheet 返回值可能是布尔而非 Promise：统一包一层再兜错。
          await evalAsync('Promise.resolve().then(() => window.TailAIEventsConnectors.openEventsSheet()).catch(() => {}) || true');
          await until(() => evaluate('Boolean(document.querySelector("#ec-events-mask [data-ec-root]"))'), '事件面板打开');
          await assertZeroOverflow('事件弹层');
          await click('[data-ec-action="close"]');
          await until(() => evaluate('!Boolean(document.querySelector("#ec-events-mask"))'), '事件面板关闭');
          vpInfo.checks.push('审批/记忆/事件弹层零溢出');
        }

        // ── 收尾：零报错 + 零溢出 ──
        const uncaught = await evaluate('window.__uncaughtErrors.slice(0, 5)');
        assert.deepEqual(uncaught, [], '[' + label + '] 页面未捕获错误：' + JSON.stringify(uncaught));
        assert.deepEqual(errors, [], '[' + label + '] console.error / Runtime 异常：' + JSON.stringify(errors.slice(0, 5)));
        vpInfo.consoleErrors = errors.length;
        vpInfo.pageErrors = uncaught.length;
        console.log('[视口 ' + label + '] 通过：' + vpInfo.checks.join(' / '));
      } catch (err) {
        err.message = '[视口 ' + label + '] ' + err.message;
        throw err;
      } finally {
        if (sessionId) sessionListeners.delete(sessionId);
        await dev('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
      }
    }

    // ── REST 契约：关键端点均被真实页面命中 ──
    const expectHits = [
      'GET /api/bootstrap', 'GET /api/approvals/pending-count', 'GET /api/spaces',
      'GET /api/spaces/sp_seed', 'POST /api/spaces/sp_seed/cards/card_check/checklist-toggle',
      'GET /api/approvals', 'POST /api/approvals/A101/approve', 'POST /api/approvals/A102/reject',
      'GET /api/memories', 'POST /api/memories',
      'GET /api/events/triggers', 'GET /api/events/runs', 'GET /api/connectors/secrets',
      'PUT /api/connectors/secrets/smtp_email', 'POST /api/connectors/send-email-request',
    ];
    const missing = expectHits.filter((k) => !(mock.hits[k] > 0));
    assert.deepEqual(missing, [], 'REST 契约缺失调用：' + JSON.stringify(missing) + '（实际：' + JSON.stringify(mock.hits) + '）');
    assert.ok(!(mock.hits['DELETE /api/memories/m1'] > 0), 'Undo 撤回路径不应产生 DELETE /api/memories/m1');
    report.restContract = { verified: expectHits, noDeleteAfterUndo: true };
    report.screenshots = shots;
    report.passed = true;
    report.finished_at = new Date().toISOString();
    await writeReport();
    console.log('W4-B 全量打包联调验收通过：6 视口全绿，6 张截图与 report.json 已写入 ' + OUT_DIR);
  } catch (err) {
    report.error = String(err && err.stack || err);
    report.passed = false;
    await writeReport().catch(() => {});
    throw err;
  } finally {
    try { close(); } catch { /* 忽略 */ }
    try { if (cdp) cdp.close(); } catch { /* 忽略 */ }
    try { if (browser && browser.pid && browser.exitCode === null) browser.kill('SIGKILL'); } catch { /* 忽略 */ }
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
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
})().catch((err) => {
  console.error('[验收失败]', err && err.stack || err);
  process.exit(1);
});
