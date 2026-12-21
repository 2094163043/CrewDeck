'use strict';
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
  [820, 1180, 'light'],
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
// 第一部分：VM 静态与运行态契约断言（任何环境均必跑）
// ─────────────────────────────────────────────────────────────────────────────
async function runVmContractChecks() {
  const appSrc = fsSync.readFileSync(path.join(staticRoot, 'app.js'), 'utf8');
  const htmlSrc = fsSync.readFileSync(path.join(staticRoot, 'index.html'), 'utf8');
  const cssSrc = fsSync.readFileSync(path.join(staticRoot, 'app.css'), 'utf8');

  assert.match(htmlSrc, /id="topInboxBtn"/, 'index.html 缺少 #topInboxBtn');
  assert.match(htmlSrc, /id="topUsageBtn"/, 'index.html 缺少 #topUsageBtn');
  assert.match(htmlSrc, /id="toggleDrawerBtn"/, 'index.html 缺少 #toggleDrawerBtn');
  assert.ok(cssSrc.includes('.account-quota-strip') || appSrc.includes('account-quota-strip'), '缺少 .account-quota-strip 渲染契约');
  assert.ok(appSrc.includes('multi-acct-quotas'), '缺少 .multi-acct-quotas 渲染契约');

  const fetchCalls = [];
  const sheetNodes = {
    sheetOverlay: { hidden: false },
    sheetTitle: { textContent: 'Usage & Quotas' },
    sheetBody: { innerHTML: '', querySelector: () => ({ focus() {} }) },
    settingsPane: { dataset: { tab: 'auth' }, scrollTop: 0, querySelector: () => null },
    lockOverlay: { hidden: true },
    loadBar: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } },
    uxToast: { hidden: true, textContent: '' },
  };
  const ctx = {
    navigator: {},
    window: { innerWidth: 1440, innerHeight: 900 },
    innerWidth: 1440,
    innerHeight: 900,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    requestAnimationFrame() {},
    setTimeout,
    clearTimeout,
    fetch: async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          ok: true,
          active: 'muse_team2',
          items: [
            { id: 'default', name: '默认账号' },
            { id: 'muse_team2', name: 'Muse 二号研发' },
          ],
          accounts: [],
        }),
      };
    },
    document: {
      documentElement: {
        dataset: { theme: 'light', chatWidth: 'full' },
        style: { setProperty() {}, removeProperty() {} },
        classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
        setAttribute() {},
      },
      body: {
        classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      },
      getElementById: (id) => sheetNodes[id] || null,
      querySelector: () => null,
    },
  };

  vm.runInNewContext(
    appSrc.replace(
      '  init();',
      `Object.assign(globalThis, {
        state,
        handleUsageChoice,
        inboxDotsShellHtml,
        renderDotsHeaderHtml,
        renderDotsFormHtml,
        renderDotsListHtml,
        renderDotsRunsHtml,
        renderAccountRows,
        renderMultiAccountQuotaSublist,
        createDotsDraft
      });`
    ),
    ctx
  );

  // 1) 验证 handleUsageChoice 单次 closest 分发，不吞掉 usageMetric / usageEngineFilter
  ctx.state.usageMetric = 'cost_usd';
  const metricHandled = ctx.handleUsageChoice({
    closest: () => ({ dataset: { usageMetric: 'tokens' } }),
  });
  assert.equal(metricHandled, true);
  assert.equal(ctx.state.usageMetric, 'tokens', 'handleUsageChoice 不得提前吞掉 usageMetric');

  const filterHandled = ctx.handleUsageChoice({
    closest: () => ({ dataset: { usageEngineFilter: 'muse' } }),
  });
  assert.equal(filterHandled, true);
  assert.equal(ctx.state.usageEngineFilter, 'muse', 'handleUsageChoice 不得提前吞掉 usageEngineFilter');

  // 2) 验证 loadAcctQuotas 与 usageSwitchAcct 均走 apiFetch
  fetchCalls.length = 0;
  ctx.handleUsageChoice({
    closest: () => ({ dataset: { loadAcctQuotas: 'muse' } }),
  });
  assert.ok(
    fetchCalls.some((c) => c.url === '/api/engine-accounts/muse/quotas?force=1'),
    'loadAcctQuotas 应请求 /api/engine-accounts/muse/quotas?force=1'
  );

  fetchCalls.length = 0;
  const switchBtnStub = { dataset: { usageSwitchAcct: 'muse_team2', engine: 'muse' }, disabled: false };
  ctx.handleUsageChoice({ closest: () => switchBtnStub });
  await wait(10);
  assert.ok(
    fetchCalls.some((c) => c.url === '/api/engine-accounts/muse/switch' && c.opts.method === 'POST'),
    'usageSwitchAcct 应通过 apiFetch POST /api/engine-accounts/muse/switch'
  );

  // 3) 验证 Dots 表单与 Muse 多账号限额渲染契约
  ctx.state.engineAccounts = {
    muse: {
      active: 'default',
      items: [
        { id: 'default', name: '默认账号' },
        { id: 'muse_team2', name: 'Muse 二号研发' },
      ],
    },
  };
  ctx.state.dotsFormOpen = true;
  ctx.state.dotsDraft = ctx.createDotsDraft({ engine: 'muse', account_id: 'muse_team2' });
  const formHtml = ctx.renderDotsFormHtml();
  // 输入框统一使用 .clean-input 服从全局智能分端字号，不再写死内联 16px。
  assert.match(formHtml, /id="dotsTitleInp"[^>]*class="clean-input"/);
  assert.doesNotMatch(formHtml, /id="dotsTitleInp"[^>]*font-size:16px/);
  assert.match(formHtml, /id="dotsGoalInp"[^>]*class="clean-input"/);
  assert.doesNotMatch(formHtml, /id="dotsGoalInp"[^>]*font-size:16px/);
  assert.match(formHtml, /id="dotsSchedExprInp"[^>]*class="clean-input mono"/);
  assert.doesNotMatch(formHtml, /id="dotsSchedExprInp"[^>]*font-size:16px/);
  assert.match(formHtml, /id="dotsQuotaGuardInp"[^>]*class="clean-input mono"/);
  assert.doesNotMatch(formHtml, /id="dotsQuotaGuardInp"[^>]*font-size:16px/);
  assert.match(formHtml, /data-dots-account="muse_team2"/);

  const museAccounts = [
    {
      account_id: 'default',
      account_label: '默认账号',
      is_active: true,
      logged_in: true,
      plan: 'Muse Pro',
      account: 'main@meta.ai',
      windows: [
        { window: '5h', label: '5h 窗口', used_pct: 28 },
        { window: 'weekly', label: '7d 窗口', used_pct: 41 },
      ],
      forecasts: [
        { window: '5h', label: '5h 限额', est_limit_tokens: 1800000, est_remaining_tokens: 1296000 },
        { window: 'weekly', label: '7d 限额', est_limit_tokens: 12000000, est_remaining_tokens: 7080000 },
      ],
    },
    {
      account_id: 'muse_team2',
      account_label: 'Muse 二号研发',
      is_active: false,
      logged_in: true,
      plan: 'Muse Max',
      account: 'team2@meta.ai',
      windows: [
        { window: '5h', label: '5h 窗口', used_pct: 12 },
        { window: 'weekly', label: '7d 窗口', used_pct: 19 },
      ],
      forecasts: [
        { window: '5h', label: '5h 限额', est_limit_tokens: 3600000, est_remaining_tokens: 3168000 },
        { window: 'weekly', label: '7d 限额', est_limit_tokens: 24000000, est_remaining_tokens: 19440000 },
      ],
    },
  ];
  ctx.state.accountQuotas = { muse: { accounts: museAccounts, ts: Date.now() } };
  const rowsHtml = ctx.renderAccountRows('muse', ctx.state.engineAccounts.muse, 'official');
  assert.match(rowsHtml, /class="account-quota-strip"/);
  assert.match(rowsHtml, /5h容量上限 ≈/);
  assert.match(rowsHtml, /周容量上限 ≈/);

  const multiHtml = ctx.renderMultiAccountQuotaSublist({
    engine: 'muse',
    account_count: 2,
    accounts_quotas: museAccounts,
  });
  assert.match(multiHtml, /class="multi-acct-quotas"/);
  assert.match(multiHtml, /Muse 二号研发/);
}

// ─────────────────────────────────────────────────────────────────────────────
// 第二部分：无头 Chromium CDP 多视口真机点开验收
// ─────────────────────────────────────────────────────────────────────────────
async function until(probe, label, timeout = 8000) {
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

function createFixtureState() {
  const nowSec = Math.floor(Date.now() / 1000);
  const tid = 'thread_dots_muse';
  const thread = {
    id: tid,
    title: 'Dots 与 Muse 验收会话',
    running: false,
    last_status: 'done',
    preferred_engine: 'muse',
    preferred_model: 'muse-spark',
    workspace_dir: '/opt/crewdeck/workspaces/default',
    created_at: nowSec - 120,
    updated_at: nowSec - 30,
  };
  const messages = [
    { id: 1, role: 'user', content: '巡检集群与多账号额度状态。', created_at: nowSec - 60 },
    { id: 2, role: 'assistant', status: 'done', engine: 'muse', model: 'muse-spark', content: '各节点与账号状态正常。', created_at: nowSec - 55 },
  ];

  const museGroup = {
    active: 'default',
    items: [
      { id: 'default', name: '默认账号' },
      { id: 'muse_team2', name: 'Muse 二号研发' },
    ],
  };

  const makeMuseQuotas = () => [
    {
      account_id: 'default',
      account_label: '默认账号',
      is_active: museGroup.active === 'default',
      logged_in: true,
      plan: 'Muse Pro',
      account: 'main@meta.ai',
      windows: [
        { window: '5h', label: '5h 额度', used_pct: 28, remaining_pct: 72, reset_label: '3h 12m 后重置', is_primary: true },
        { window: 'weekly', label: '7d 周额度', used_pct: 41, remaining_pct: 59, reset_label: '4d 6h 后重置' },
      ],
      forecasts: [
        { window: '5h', label: '5h 限额', est_limit_tokens: 1800000, est_remaining_tokens: 1296000, window_tokens: 504000, used_pct: 28, method: 'window' },
        { window: 'weekly', label: '7d 限额', est_limit_tokens: 12000000, est_remaining_tokens: 7080000, window_tokens: 4920000, used_pct: 41, method: 'window' },
      ],
    },
    {
      account_id: 'muse_team2',
      account_label: 'Muse 二号研发',
      is_active: museGroup.active === 'muse_team2',
      logged_in: true,
      plan: 'Muse Max',
      account: 'team2@meta.ai',
      windows: [
        { window: '5h', label: '5h 额度', used_pct: 12, remaining_pct: 88, reset_label: '4h 40m 后重置', is_primary: true },
        { window: 'weekly', label: '7d 周额度', used_pct: 19, remaining_pct: 81, reset_label: '5d 18h 后重置' },
      ],
      forecasts: [
        { window: '5h', label: '5h 限额', est_limit_tokens: 3600000, est_remaining_tokens: 3168000, window_tokens: 432000, used_pct: 12, method: 'window' },
        { window: 'weekly', label: '7d 限额', est_limit_tokens: 24000000, est_remaining_tokens: 19440000, window_tokens: 4560000, used_pct: 19, method: 'window' },
      ],
    },
  ];

  const dotsTasks = [
    {
      id: 'dot_seed_keep',
      title: '基础网关连通性守护',
      goal_prompt: '每小时静默核验四机 WireGuard 与健康探针。',
      workspace_dir: '/opt/crewdeck/workspaces/default',
      schedule_kind: 'interval',
      schedule_expr: '60m',
      engine: 'agy',
      account_id: 'default',
      permission_mode: 'plan',
      default_subagent: '',
      notify_policy: 'important',
      thread_mode: 'reuse',
      enabled: true,
      last_status: 'ok_silent',
      last_summary: '四机节点探针全部 200 OK',
      run_count: 5,
      last_run_at: nowSec - 600,
      next_run_at: nowSec + 3000,
    },
  ];

  const computeDotsSummary = () => ({
    total: dotsTasks.length,
    enabled: dotsTasks.filter((t) => t.enabled).length,
    running: dotsTasks.filter((t) => t.last_status === 'running').length,
    needs_confirm: dotsTasks.filter((t) => t.last_status === 'needs_confirm').length,
    silent_today: 5,
    notified_today: 1,
  });

  let createdSeq = 0;
  return {
    tid,
    thread,
    detail: { thread, messages },
    museGroup,
    makeMuseQuotas,
    dotsTasks,
    computeDotsSummary,
    nextDotId: () => `dot_muse_${++createdSeq}`,
    nowSec,
  };
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

async function runBrowserMatrix() {
  let stateRef = createFixtureState();
  let browser, cdp, browserError;
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const json = (data, status = 200) =>
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));

    if (pathname === '/fixture-storage') {
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<title>主题预置</title>');
    }
    if (pathname === '/api/auth/status') {
      return json({ ok: true, unlocked: true, has_password: false, username: 'admin' });
    }
    if (pathname === '/api/bootstrap') {
      return json({
        threads: [stateRef.thread],
        thread_history_enabled: true,
        workspaces: [{ path: '/opt/crewdeck/workspaces/default', name: '默认工作区' }],
        engines: [
          { id: 'agy', name: 'AGY (Gemini)', logged_in: true, models: ['gemini-2.5-pro'], default_model: 'gemini-2.5-pro', auth_detail: '已授权官方账号' },
          { id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex', auth_detail: '已登录' },
          { id: 'muse', name: 'Meta Muse', logged_in: true, models: ['muse-spark', 'muse-1'], default_model: 'muse-spark', auth_detail: '已就绪 · 2 个账号' },
        ],
        engine_accounts: {
          agy: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
          codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
          muse: stateRef.museGroup,
        },
        muse_config: { has_key: false, logged_in: true, auth_mode: 'oauth' },
        dots_enabled: true,
        dots_summary: stateRef.computeDotsSummary(),
        exits: [{ id: 'residential', name: '美国 AT&T 家宽', short_name: 'AT&T 家宽', active: true, ok: true }],
        context_windows: {},
      });
    }
    if (pathname === `/api/threads/${stateRef.tid}`) return json(stateRef.detail);
    if (pathname === '/api/inbox') return json({ items: [] });

    // Dots API 模拟路由
    if (pathname === '/api/dots' && req.method === 'GET') {
      return json({ ok: true, tasks: stateRef.dotsTasks, summary: stateRef.computeDotsSummary() });
    }
    if (pathname === '/api/dots' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const task = {
        id: stateRef.nextDotId(),
        title: body.title || '未命名任务',
        goal_prompt: body.goal_prompt || '',
        workspace_dir: body.workspace_dir || '/opt/crewdeck/workspaces/default',
        schedule_kind: body.schedule_kind || 'interval',
        schedule_expr: body.schedule_expr || '60m',
        engine: body.engine || 'muse',
        account_id: body.account_id || 'default',
        permission_mode: body.permission_mode || 'delegate',
        default_subagent: body.default_subagent || '',
        notify_policy: body.notify_policy || 'important',
        thread_mode: body.thread_mode || 'reuse',
        enabled: true,
        last_status: 'ok_silent',
        last_summary: 'Muse 二号研发配额余量充足（剩余 88%）',
        run_count: 2,
        last_run_at: stateRef.nowSec - 180,
        next_run_at: stateRef.nowSec + 1800,
      };
      stateRef.dotsTasks.unshift(task);
      return json({ ok: true, task, summary: stateRef.computeDotsSummary() });
    }
    const runsMatch = pathname.match(/^\/api\/dots\/([^/]+)\/runs$/);
    if (runsMatch && req.method === 'GET') {
      return json({
        ok: true,
        runs: [
          {
            id: 'run_102',
            task_id: decodeURIComponent(runsMatch[1]),
            status: 'ok_silent',
            trigger_kind: 'schedule',
            started_at: stateRef.nowSec - 180,
            duration_ms: 3420,
            summary: '巡检完成：Muse 主副账号 5h/7d 余量均高于阈值，静默通过。',
          },
          {
            id: 'run_101',
            task_id: decodeURIComponent(runsMatch[1]),
            status: 'notified',
            trigger_kind: 'manual',
            started_at: stateRef.nowSec - 3900,
            duration_ms: 4850,
            summary: '首次手动基线校准完成并同步配额快照。',
          },
        ],
      });
    }
    const dotItemMatch = pathname.match(/^\/api\/dots\/([^/]+)$/);
    if (dotItemMatch && req.method === 'DELETE') {
      const targetId = decodeURIComponent(dotItemMatch[1]);
      const idx = stateRef.dotsTasks.findIndex((t) => t.id === targetId);
      if (idx >= 0) stateRef.dotsTasks.splice(idx, 1);
      return json({ ok: true, summary: stateRef.computeDotsSummary() });
    }
    if (dotItemMatch && req.method === 'PATCH') {
      const targetId = decodeURIComponent(dotItemMatch[1]);
      const body = await readJsonBody(req);
      const task = stateRef.dotsTasks.find((t) => t.id === targetId);
      if (task) Object.assign(task, body);
      return json({ ok: true, task, summary: stateRef.computeDotsSummary() });
    }

    // Meta Muse 多账号与配额 API 模拟路由
    if (pathname === '/api/engine-accounts/muse' && req.method === 'GET') {
      return json(stateRef.museGroup);
    }
    if (pathname === '/api/engine-accounts/muse/quotas' && req.method === 'GET') {
      return json({ ok: true, engine: 'muse', accounts: stateRef.makeMuseQuotas() });
    }
    const museKeyMatch = pathname.match(/^\/api\/engine-accounts\/muse\/([^/]+)\/key-config$/);
    if (museKeyMatch && req.method === 'GET') {
      return json({
        ok: true,
        engine: 'muse',
        account: decodeURIComponent(museKeyMatch[1]),
        has_key: false,
        masked_key: '',
        logged_in: true,
        auth_mode: 'oauth',
      });
    }
    if (pathname === '/api/engine-accounts/muse/switch' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body.account) stateRef.museGroup.active = body.account;
      return json({ ok: true, ...stateRef.museGroup });
    }
    if (pathname === '/api/engines/refresh' && req.method === 'POST') {
      return json({
        engines: [
          { id: 'agy', name: 'AGY (Gemini)', logged_in: true, models: ['gemini-2.5-pro'], default_model: 'gemini-2.5-pro' },
          { id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex' },
          { id: 'muse', name: 'Meta Muse', logged_in: true, models: ['muse-spark', 'muse-1'], default_model: 'muse-spark' },
        ],
        engine_accounts: {
          agy: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
          codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
          muse: stateRef.museGroup,
        },
        muse_config: { has_key: false, logged_in: true, auth_mode: 'oauth' },
      });
    }
    if (pathname === '/api/usage/summary') {
      const museQuotas = stateRef.makeMuseQuotas();
      const activeAcct = museQuotas.find((a) => a.is_active) || museQuotas[0];
      return json({
        analytics: {
          days: 7,
          totals: { tokens: 3240000, cost_usd: 4.82, messages: 26, threads: 4 },
          daily: [],
          by_engine: [{ engine: 'muse', tokens: 3240000, cost_usd: 4.82, messages: 26 }],
          by_model: [{ model: 'muse-spark', engine: 'muse', tokens: 3240000, cost_usd: 4.82 }],
        },
        quotas: [
          {
            engine: 'muse',
            name: 'Meta Muse',
            logged_in: true,
            plan: activeAcct.plan,
            account: activeAcct.account,
            account_count: museQuotas.length,
            windows: activeAcct.windows,
            forecasts: activeAcct.forecasts,
            accounts_quotas: museQuotas,
          },
        ],
      });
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
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
        key +
        '\r\n\r\n'
    );
    socket.on('data', (data) => {
      if ((data[0] & 15) === 8 && !socket.writableEnded) socket.end(closeFrame(1000));
    });
    if (pathname === '/ws/events') {
      return sendWs(socket, {
        type: 'events_snapshot',
        threads: [stateRef.thread],
        dots_summary: stateRef.computeDotsSummary(),
        context_windows: {},
      });
    }
    sendWs(socket, { type: 'snapshot', ...stateRef.detail });
  });

  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-dots-muse-ui-'));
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
    browser.on('error', (error) => {
      browserError = error;
    });
    const exited = new Promise((resolve) => browser.once('close', resolve));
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
        }, 10000);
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
      let attachedSessionId = null;

      try {
        const { sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true });
        attachedSessionId = sessionId;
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
          width,
          height,
          deviceScaleFactor: touch ? 2 : 1,
          mobile: touch,
        });
        await session('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: 5 });
        await session('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: theme }],
        });

        await session('Page.navigate', { url: origin + '/fixture-storage' });
        await until(
          () => evaluate("location.pathname === '/fixture-storage' && document.readyState === 'complete'"),
          '主题预置页加载'
        );
        await evaluate(`localStorage.setItem('tailai_theme', ${JSON.stringify(theme)})`);

        await session('Page.navigate', { url: origin + '/#thread=' + stateRef.tid });
        await until(
          () => evaluate("Boolean(document.querySelector('#topInboxBtn')?.onclick) && document.documentElement.dataset.theme === " + JSON.stringify(theme)),
          '工作台主界面就绪'
        );

        assert.deepEqual(
          await evaluate('[window.innerWidth, window.innerHeight, document.documentElement.dataset.theme]'),
          [width, height, theme]
        );

        // 零横向溢出断言辅助函数
        async function assertZeroOverflow(stage) {
          const info = await evaluate(`(() => {
            const docScroll = document.documentElement.scrollWidth;
            const winW = window.innerWidth;
            const sheet = document.querySelector('#sheetPanel');
            const sheetOpen = !document.querySelector('#sheetOverlay')?.hidden;
            const sheetOverflow = sheetOpen && sheet ? (sheet.scrollWidth - sheet.clientWidth) : 0;
            return { docScroll, winW, sheetOverflow };
          })()`);
          assert.ok(
            info.docScroll <= info.winW,
            `[${stage}] 页面横向溢出：scrollWidth=${info.docScroll} > innerWidth=${info.winW}`
          );
          assert.ok(
            info.sheetOverflow <= 1,
            `[${stage}] 弹窗横向溢出差值：${info.sheetOverflow}px`
          );
        }

        // 操作按钮无重叠断言辅助函数
        async function assertNoButtonOverlap(scopeSelector, stage) {
          const overlap = await evaluate(`(() => {
            const root = document.querySelector(${JSON.stringify(scopeSelector)});
            if (!root) return '缺少容器 ' + ${JSON.stringify(scopeSelector)};
            const btns = [...root.querySelectorAll('button:not([hidden])')].filter((b) => {
              const st = getComputedStyle(b);
              if (st.display === 'none' || st.visibility === 'hidden') return false;
              const r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            for (let i = 0; i < btns.length; i++) {
              const a = btns[i].getBoundingClientRect();
              for (let j = i + 1; j < btns.length; j++) {
                const b = btns[j].getBoundingClientRect();
                const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left);
                const iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
                if (ix > 1.5 && iy > 1.5) {
                  return '按钮重叠：' + (btns[i].textContent || '').trim() + ' vs ' + (btns[j].textContent || '').trim();
                }
              }
            }
            return null;
          })()`);
          assert.equal(overlap, null, `[${stage}] ${overlap}`);
        }

        // 无遮挡真实点击辅助函数
        async function click(selector, scroll = true) {
          const expr = `document.querySelector(${JSON.stringify(selector)})`;
          if (scroll) {
            await until(() => evaluate(`Boolean(${expr})`), `等待节点出现 ${selector}`);
            await evaluate(`${expr}.scrollIntoView({ block: 'center', inline: 'nearest' })`);
          }
          const point = await until(
            () =>
              evaluate(`(() => {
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
          );
          await session('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: point.x,
            y: point.y,
            button: 'left',
            clickCount: 1,
          });
          await session('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: point.x,
            y: point.y,
            button: 'left',
            clickCount: 1,
          });
        }

        // 顶栏入口在窄屏可能收进「更多」抽屉，按可见性自动走直点或代理点击。
        async function openTopEntry(id) {
          const visible = await evaluate(`(() => {
            const el = document.getElementById(${JSON.stringify(id)});
            if (!el) return false;
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
          })()`);
          if (visible) {
            await click('#' + id, false);
            return;
          }
          await click('#topMoreBtn', false);
          await until(
            () => evaluate(`Boolean(document.querySelector('[data-more-proxy=${JSON.stringify(id)}]'))`),
            `更多功能抽屉展示 ${id} 入口`
          );
          await click(`[data-more-proxy=${JSON.stringify(id)}]`, false);
        }

        await assertZeroOverflow('初始主界面');

        // ─────────────────────────────────────────────────────────────
        // (a) 顶栏 #topInboxBtn -> 常驻主动任务 (Dots) -> 模板/新建 -> 字号>=16px
        //     -> muse + 非默认账号 -> 提交创建 -> 运行记录 -> 二次确认删除 -> /dots & 概览入口
        // ─────────────────────────────────────────────────────────────
        await openTopEntry('topInboxBtn');
        await until(
          () => evaluate("!document.querySelector('#sheetOverlay').hidden && Boolean(document.querySelector('[data-inbox-tab=\"dots\"]'))"),
          '打开待办与常驻任务弹窗'
        );
        await click('[data-inbox-tab="dots"]', false);
        await until(
          () => evaluate("Boolean(document.querySelector('#dotsPanel:not([hidden]) [data-dots-id=\"dot_seed_keep\"]'))"),
          '切换到 Dots 页签并完成初始加载'
        );
        await assertZeroOverflow('Dots 列表页');
        await assertNoButtonOverlap('#dotsPanel .dots-overview-bar', 'Dots 顶栏操作按钮');

        // 先点 + 新建常驻任务并收起，再点预设模板，验证两条入口均可用
        await click('[data-dots-action="new"]');
        await until(() => evaluate("Boolean(document.querySelector('#dotsTaskForm'))"), '展开新建常驻任务表单');
        await click('[data-dots-action="cancel-form"]');
        await until(() => evaluate("!document.querySelector('#dotsTaskForm')"), '收起新建常驻任务表单');
        await click('[data-dots-preset="quotas"]');
        await until(
          () => evaluate("document.querySelector('#dotsTitleInp')?.value.includes('配额')"),
          '预设模板填充表单'
        );

        const inputFonts = await evaluate(`['#dotsTitleInp', '#dotsGoalInp', '#dotsSchedExprInp'].map((sel) => {
          const el = document.querySelector(sel);
          return [sel, el ? parseFloat(getComputedStyle(el).fontSize) : 0];
        })`);
        const expectedFont = await evaluate(`(() => {
          if (document.documentElement.classList.contains('is-apple-touch')) return 16;
          if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return 13.5;
          return 13;
        })()`);
        for (const [sel, px] of inputFonts) {
          assert.ok(Math.abs(px - expectedFont) < 0.6,
            `${sel} 计算字号不符合智能分端自适应契约：期望 ${expectedFont}px，实测 ${px}px`);
        }

        // 选择 muse 引擎与非默认账号胶囊 muse_team2
        await click('[data-dots-engine="muse"]');
        await until(
          () => evaluate("Boolean(document.querySelector('[data-dots-account=\"muse_team2\"]'))"),
          '渲染 Muse 多账号胶囊'
        );
        await click('[data-dots-account="muse_team2"]');
        await until(
          () => evaluate("document.querySelector('[data-dots-account=\"muse_team2\"]')?.classList.contains('is-active')"),
          '选中 Muse 非默认账号胶囊'
        );

        await evaluate(`(() => {
          const title = document.querySelector('#dotsTitleInp');
          title.value = 'Muse 双号余量主动巡检';
          title.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);

        await assertZeroOverflow('Dots 新建表单');
        await assertNoButtonOverlap('#dotsTaskForm .quota-actions', 'Dots 表单底部按钮');

        // 提交创建任务
        await click('#dotsTaskForm button[type="submit"]');
        await until(
          () => evaluate("Boolean(document.querySelector('[data-dots-id=\"dot_muse_1\"]'))"),
          '新创建的 Muse 常驻任务卡片渲染'
        );
        const cardText = await evaluate("document.querySelector('[data-dots-id=\"dot_muse_1\"]').textContent");
        assert.match(cardText, /Muse 双号余量主动巡检/);
        assert.match(cardText, /Meta Muse · Muse 二号研发/);
        await assertNoButtonOverlap('[data-dots-id="dot_muse_1"] .inbox-card-actions', 'Dots 卡片操作按钮');

        // 点开运行记录
        await click('[data-dots-id="dot_muse_1"] [data-dots-action="runs"]');
        await until(
          () => evaluate("document.querySelectorAll('[data-dots-id=\"dot_muse_1\"] .dots-runs-box .dots-run-row').length === 2"),
          '展开最近运行记录明细'
        );
        await assertZeroOverflow('Dots 展开运行记录');

        // 内联二次确认删除
        await click('[data-dots-id="dot_muse_1"] [data-dots-action="delete"]');
        await until(
          () => evaluate("Boolean(document.querySelector('[data-dots-id=\"dot_muse_1\"] [data-dots-action=\"confirm-delete\"]'))"),
          '显示内联二次确认删除按钮'
        );
        await assertNoButtonOverlap('[data-dots-id="dot_muse_1"] .inbox-card-actions', 'Dots 二次确认删除按钮');
        await click('[data-dots-id="dot_muse_1"] [data-dots-action="confirm-delete"]');
        await until(
          () => evaluate("!document.querySelector('[data-dots-id=\"dot_muse_1\"]')"),
          '确认删除后移除任务卡片'
        );

        await click('#sheetCloseBtn', false);
        await until(() => evaluate("document.querySelector('#sheetOverlay').hidden"), '关闭 Dots 弹窗');

        // 验证全局常驻任务入口（openDotsSheet）可直接打开面板
        await evaluate("window.openDotsSheet && window.openDotsSheet()");
        await until(
          () => evaluate("!document.querySelector('#sheetOverlay').hidden && Boolean(document.querySelector('#dotsPanel:not([hidden])'))"),
          'openDotsSheet 打开常驻任务面板'
        );
        await click('#sheetCloseBtn', false);
        await until(() => evaluate("document.querySelector('#sheetOverlay').hidden"), '关闭 /dots 弹窗');

        // 验证概览抽屉 [data-drawer-tool="dots"] 入口
        await openTopEntry('toggleDrawerBtn');
        await until(
          () => evaluate("!document.querySelector('#overviewDrawer').hidden && Boolean(document.querySelector('[data-drawer-tool=\"dots\"]'))"),
          '打开概览抽屉并展示 Dots 入口'
        );
        await assertZeroOverflow('概览抽屉展开态');
        await click('[data-drawer-tool="dots"]');
        await until(
          () => evaluate("!document.querySelector('#sheetOverlay').hidden && Boolean(document.querySelector('#dotsPanel:not([hidden])'))"),
          '从概览抽屉打开 Dots 面板'
        );
        await click('#sheetCloseBtn', false);
        await until(() => evaluate("document.querySelector('#sheetOverlay').hidden"), '关闭抽屉唤起的 Dots 面板');
        if (await evaluate("!document.querySelector('#overviewDrawer').hidden")) {
          await click('#drawerClose', false);
          await until(() => evaluate("document.querySelector('#overviewDrawer').hidden"), '收起概览抽屉');
        }

        // ─────────────────────────────────────────────────────────────
        // (b) 设置「模型与账号」-> Meta Muse 账号管理 -> .account-quota-strip
        //     -> API Key / 网关接入 -> 用量与配额 .multi-acct-quotas
        // ─────────────────────────────────────────────────────────────
        const sideVisible = await evaluate(`(() => {
          const b = document.querySelector('#sideSettingsBtn')?.getBoundingClientRect();
          return Boolean(b && b.width > 0 && b.left >= 0 && b.right <= window.innerWidth);
        })()`);
        if (!sideVisible) {
          await click('#toggleSidebarBtn', false);
          await until(
            () =>
              evaluate(`(() => {
                const b = document.querySelector('#sideSettingsBtn')?.getBoundingClientRect();
                return Boolean(b && b.width > 0 && b.left >= 0);
              })()`),
            '展开移动端/平板侧栏显示设置按钮'
          );
        }
        await click('#sideSettingsBtn', false);
        await until(() => evaluate("Boolean(document.querySelector('#settingsPane'))"), '打开设置弹窗');
        await click('[data-settings-tab="auth"]', false);
        await until(
          () => evaluate("Boolean(document.querySelector('[data-manage-accounts=\"muse\"]'))"),
          '切换到模型与账号分组'
        );
        await assertZeroOverflow('设置-模型与账号');

        await click('[data-manage-accounts="muse"]');
        await until(
          () =>
            evaluate(`(() => {
              const strips = document.querySelectorAll('#accountPanel[data-engine="muse"] .account-quota-strip');
              return strips.length === 2 && document.querySelectorAll('#accountPanel[data-engine="muse"] .account-quota-strip .quota-bar-fill').length === 4;
            })()`),
          '加载 Meta Muse 双账号限额条与 5h/7d 进度条'
        );
        const stripSummary = await evaluate(`(() => {
          const strips = [...document.querySelectorAll('#accountPanel[data-engine="muse"] .account-quota-strip')];
          return {
            count: strips.length,
            bars: document.querySelectorAll('#accountPanel[data-engine="muse"] .account-quota-strip .quota-bar-fill').length,
            text: strips.map((s) => s.textContent).join(' || '),
          };
        })()`);
        assert.equal(stripSummary.count, 2);
        assert.equal(stripSummary.bars, 4, '两个 Muse 账号应各自渲染 5h 与 7d 进度条（共 4 条）');
        assert.match(stripSummary.text, /5h 额度/);
        assert.match(stripSummary.text, /7d 周额度/);
        assert.match(stripSummary.text, /5h容量上限 ≈ 1\.80?M/);
        assert.match(stripSummary.text, /周容量上限 ≈ 24\.00?M/);
        await assertZeroOverflow('Muse 账号管理官方登录页');
        await assertNoButtonOverlap('#accountPanel .account-note-bar', 'Muse 账号说明栏按钮');

        // 切换到 API Key / 网关接入
        await click('[data-account-mode="key"]');
        await until(
          () => evaluate("Boolean(document.querySelector('#accountKeyForm[data-engine=\"muse\"] input[name=\"api_key\"]'))"),
          '切换到 Muse 专属 API Key 表单'
        );
        const keyFormText = await evaluate("document.querySelector('#accountKeyForm[data-engine=\"muse\"]').textContent");
        assert.match(keyFormText, /默认账号 · 专属 API Key/);
        assert.match(keyFormText, /保存密钥/);
        await assertZeroOverflow('Muse API Key 表单页');
        await assertNoButtonOverlap('#accountKeyForm .quota-actions', 'Muse Key 表单操作按钮');

        await click('#sheetCloseBtn', false);
        await until(() => evaluate("document.querySelector('#sheetOverlay').hidden"), '关闭设置弹窗');
        if (await evaluate("!document.querySelector('#sidebarBackdrop').hidden")) {
          const bx = width - 24;
          const by = Math.round(height / 2);
          await session('Input.dispatchMouseEvent', { type: 'mousePressed', x: bx, y: by, button: 'left', clickCount: 1 });
          await session('Input.dispatchMouseEvent', { type: 'mouseReleased', x: bx, y: by, button: 'left', clickCount: 1 });
          await until(() => evaluate("document.querySelector('#sidebarBackdrop').hidden"), '收起移动端/平板侧栏遮罩');
        }

        // 各端都从顶栏或窄屏「更多」抽屉进入用量弹窗。
        assert.ok(
          await evaluate(`(() => {
            const usageBtn = document.querySelector('#topUsageBtn');
            const moreBtn = document.querySelector('#topMoreBtn');
            const visible = (el) => Boolean(el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0);
            return Boolean(usageBtn) && (visible(usageBtn) || visible(moreBtn));
          })()`),
          '顶栏或更多抽屉应提供用量与配额入口'
        );
        await openTopEntry('topUsageBtn');
        assert.equal(await evaluate("document.querySelector('#sheetTitle').textContent"), '用量与配额');

        await until(
          () => evaluate("document.querySelectorAll('[data-usage-master] [data-usage-select^=\"account:muse:\"]').length === 2"),
          '打开用量与配额并渲染 Muse 双账号导航明细'
        );
        const museNav = await evaluate(`(() => {
          const btns = [...document.querySelectorAll('[data-usage-master] [data-usage-select^="account:muse:"]')];
          return {
            count: btns.length,
            text: btns.map((b) => b.textContent.replace(/\\s+/g, ' ').trim()).join(' || '),
            active: btns.filter((b) => b.classList.contains('is-active-acct')).map((b) => b.dataset.usageSelect),
          };
        })()`);
        assert.equal(museNav.count, 2);
        assert.match(museNav.text, /默认账号/);
        assert.match(museNav.text, /Muse 二号研发/);
        assert.match(museNav.text, /59%/);
        assert.match(museNav.text, /81%/);
        assert.deepEqual(museNav.active, ['account:muse:default'], 'Muse 默认账号应标记为当前使用');

        // 选中默认账号，确认双窗口额度进度完整渲染
        await click('[data-usage-select="account:muse:default"]');
        await until(
          () => evaluate("Boolean(document.querySelector('.usage-acct-detail[data-usage-acct-detail=\"muse:default\"]'))"),
          '用量工作台渲染 Muse 默认账号详情'
        );
        await wait(350);
        const defaultDetail = await evaluate(`(() => {
          const detail = document.querySelector('.usage-acct-detail');
          return {
            text: detail?.textContent?.replace(/\\s+/g, ' ').trim() || '',
            bars: detail ? detail.querySelectorAll('.usage-qm-track').length : 0,
          };
        })()`);
        assert.match(defaultDetail.text, /默认账号/);
        assert.match(defaultDetail.text, /5h 额度/);
        assert.match(defaultDetail.text, /7d 周额度/);
        assert.match(defaultDetail.text, /72%/);
        assert.match(defaultDetail.text, /59%/);
        assert.equal(defaultDetail.bars, 2, 'Muse 默认账号详情应展示 5h 与 7d 两条额度进度');

        // 移动端/平板点击账号会打开详情抽屉，先收起抽屉再切换账号
        if (await evaluate("Boolean(document.querySelector('[data-usage-mobile-drawer].is-open'))")) {
          await wait(350);
          await click('.usage-mobile-sheet .usage-mobile-close', false);
          await until(
            () => evaluate("!document.querySelector('[data-usage-mobile-drawer]')?.classList.contains('is-open')"),
            '收起用量移动端详情抽屉'
          );
        }

        // 选中 Muse 二号研发，确认独立窗口数据
        await click('[data-usage-select="account:muse:muse_team2"]');
        await until(
          () => evaluate("Boolean(document.querySelector('.usage-acct-detail[data-usage-acct-detail=\"muse:muse_team2\"]'))"),
          '用量工作台渲染 Muse 二号研发详情'
        );
        await wait(350);
        const teamDetail = await evaluate(`(() => {
          const detail = document.querySelector('.usage-acct-detail');
          return {
            text: detail?.textContent?.replace(/\\s+/g, ' ').trim() || '',
            bars: detail ? detail.querySelectorAll('.usage-qm-track').length : 0,
          };
        })()`);
        assert.match(teamDetail.text, /Muse 二号研发/);
        assert.match(teamDetail.text, /88%/);
        assert.match(teamDetail.text, /81%/);
        assert.equal(teamDetail.bars, 2, 'Muse 二号研发详情应展示 5h 与 7d 两条额度进度');

        // 真机点按详情头部切换使用按钮，验证 apiFetch 账号切换闭环
        await click('[data-usage-switch-acct="muse_team2"][data-engine="muse"]');
        await until(
          () => evaluate("document.querySelector('[data-usage-select=\"account:muse:muse_team2\"]')?.classList.contains('is-active-acct') && document.querySelector('[data-usage-select=\"account:muse:default\"]')?.classList.contains('is-idle')"),
          '在配额详情内成功切换到 Muse 二号研发账号'
        );

        await assertZeroOverflow('用量与配额面板');
        await assertNoButtonOverlap('.usage-detail-actions', 'Muse 配额详情头部按钮');

        if (await evaluate("Boolean(document.querySelector('[data-usage-mobile-drawer].is-open'))")) {
          await wait(350);
          await click('.usage-mobile-sheet .usage-mobile-close', false);
          await until(
            () => evaluate("!document.querySelector('[data-usage-mobile-drawer]')?.classList.contains('is-open')"),
            '关闭用量移动端详情抽屉后再关弹窗'
          );
        }
        await click('#sheetCloseBtn', false);
        await until(() => evaluate("document.querySelector('#sheetOverlay').hidden"), '关闭用量与配额弹窗');
        await assertZeroOverflow('收尾主画布');

        // ─────────────────────────────────────────────────────────────
        // (c) 零未捕获 pageerror / unhandledrejection
        // ─────────────────────────────────────────────────────────────
        const domUncaught = await evaluate('window.__uncaughtErrors || []');
        assert.deepEqual(pageErrors, [], `[${label}] 捕获到 Runtime.exceptionThrown: ${pageErrors.join('; ')}`);
        assert.deepEqual(domUncaught, [], `[${label}] 捕获到未处理页面异常: ${domUncaught.join('; ')}`);

        console.log(
          `${label}：通过（表单字号 ${inputFonts.map(([, s]) => s + 'px').join('/')}，Muse 账号条 ${stripSummary.bars} 条，零溢出，零异常）`
        );
      } catch (error) {
        throw new Error(`${label}：${error.message}`, { cause: error });
      } finally {
        if (attachedSessionId) sessionListeners.delete(attachedSessionId);
        await dev('Target.disposeBrowserContext', { browserContextId });
      }
    }

    cdp.close();
    browser.kill();
    await exited;
    console.log(`Dots 常驻任务与 Meta Muse 多账号限额 ${viewports.length}/${viewports.length} 视口真机浏览器验收全部通过`);
  } finally {
    if (cdp?.readyState === WebSocket.OPEN) cdp.close();
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
      const stopped = once(browser, 'close');
      browser.kill();
      await stopped;
    }
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function main() {
  await runVmContractChecks();
  console.log('VM 静态与运行态契约断言通过');
  if (!fsSync.existsSync(bin)) {
    console.log(`未检测到 ${bin}，已完成全部 VM 契约断言并正常退出`);
    return;
  }
  await runBrowserMatrix();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
