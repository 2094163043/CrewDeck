'use strict';
// iPad Safari 流式对话 19px 滚动往复跳动修复回归：
// 1. 验证 .chat-scroll 保留 overscroll-behavior:contain 且移除引发 WKChildScrollView 边界回钳的 contain:layout paint；
// 2. 验证 commitScrollBottomNow 仅写入精确 maxScrollTop（不写越界 scrollHeight），且已贴底时幂等零 setter 写入；
// 3. 验证流式静止期（estimated_body_tps 随耗时衰减的 turn_heartbeat + 纯子代理秒表 turn_update + thread_progress）
//    零冗余 scrollTop 写入，且子代理秒表文本仍原位更新；
// 4. 验证正文真实增长时立即精确贴底到新 maxScrollTop。

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const staticDir = path.join(root, 'static');
const chromiumBin = process.env.CHROMIUM_BIN || path.join(root, 'bin/chromium');
const { WebSocketServer } = require(process.env.GEOMETRY_WS_MODULE
  || path.join(root, '.node24-global/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/ws'));
const { chromium } = require(process.env.PLAYWRIGHT_MODULE
  || path.join(root, 'home/.local/mcp-tools/node_modules/playwright'));

const THREAD_ID = 'a1b2c3d4e5f6';
const MSG_ID = 3845;
const IPAD_UA = 'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7.5 Mobile/15E148 Safari/604.1';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.webmanifest': 'application/manifest+json',
};

function buildInitialAssistantMessage() {
  // 构造足够高的长思考轨迹 + 正文 + 运行中子代理卡片，复现真机 scrollHeight >> clientHeight 的几何形态
  const paragraphs = Array.from({ length: 85 }, (_, i) =>
    `### 阶段排查记录 ${i + 1}\n\n这里模拟长会话流式卡片内容，确保滚动容器高度远大于 iPad 横屏可视区高度，复现真机 scrollHeight >> clientHeight 的几何形态。`
  ).join('\n\n');
  const traceStream = [
    { id: 'th-1', kind: 'thinking', text: '先检查流式滚动容器与 iPadOS Safari 合成层边界约束。', ts_ms: 100 },
    { id: 'tl-1', kind: 'tool', tool_id: 'tool-sub-1', ts_ms: 400 },
  ];
  return {
    id: MSG_ID,
    thread_id: THREAD_ID,
    role: 'assistant',
    engine: 'agy',
    model: 'gemini-4-neon-high',
    status: 'streaming',
    created_at: Math.floor(Date.now() / 1000) - 60,
    thinking: '先检查流式滚动容器与 iPadOS Safari 合成层边界约束。',
    content: paragraphs,
    input_tokens: 42000,
    cached_tokens: 36000,
    output_tokens: 1800,
    tool_events: [
      { id: 'tool-sub-1', name: 'invoke_subagent', title: '调用子代理排查模块', status: 'running', detail: 'Codebase Researcher', output: '' },
    ],
    subagent_runs: [
      {
        id: 'sub-run-1',
        thread_id: THREAD_ID,
        message_id: MSG_ID,
        harness: 'codex',
        model: 'gpt-6.2-astra',
        title: '子代理只读核查',
        status: 'running',
        tool_count: 4,
        child_count: 0,
        duration_ms: 12000,
      },
    ],
    stage_metrics: {
      prompt_dispatched: true,
      current_phase: 'tools',
      first_body_ms: 1500,
      estimated_body_tps: 48.2,
      input_tokens: 42000,
      cached_tokens: 36000,
      output_tokens: 1800,
      total_tokens: 43800,
      trace_stream: traceStream,
    },
  };
}

async function waitFor(fn, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await fn();
    if (last && last.ok) return last.value;
    await pause(30);
  }
  throw new Error(`等待超时：${label}；最后状态=${JSON.stringify(last)}`);
}

async function main() {
  assert.ok(fs.existsSync(chromiumBin), `未找到 Chromium：${chromiumBin}`);

  // 顶部预声明所有句柄，确保 finally 块安全回收零泄漏
  let server = null;
  let wss = null;
  let browser = null;
  let context = null;

  const threadSockets = new Set();
  const eventSockets = new Set();
  const assistantMsg = buildInitialAssistantMessage();
  const nowSec = Math.floor(Date.now() / 1000);
  const auth = {
    access_mode: 'private', auth_required: false, has_password: false, has_passcode: false,
    unlocked: true, admin_node_bypass: false, username: '', can_disable_password: true, min_password_len: 8, retry_after: 0,
  };
  const uiPrefs = {
    thinking_display: 'auto', auto_translate_thinking: false, hide_thinking: false,
    sidebar_mode: 'flat', task_popup_notify: false, browser_notify: false,
  };
  const threadObj = {
    id: THREAD_ID,
    parent_thread_id: null,
    title: 'iPad 滚动边界振荡回归会话',
    workspace_dir: '/fixture/workspace',
    pinned: 0,
    running: 1,
    compacting: false,
    queued_count: 0,
    unread_done: 0,
    last_status: 'running',
    last_msg_id: MSG_ID,
    created_at: nowSec - 300,
    updated_at: nowSec,
    preferred_engine: 'agy',
    preferred_model: 'gemini-4-neon-high',
    preferred_effort: 'high',
    preferred_exit: 'auto',
    permission_mode: 'auto',
    active_turn_id: MSG_ID,
    supports_steer: true,
    supports_interrupt: true,
    running_input_mode: 'steer',
  };
  const initialMessages = [
    { id: 3844, thread_id: THREAD_ID, role: 'user', status: 'done', content: '请检查流式跳动问题', created_at: nowSec - 61 },
    assistantMsg,
  ];
  const json = (res, payload, code = 200) => res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }).end(JSON.stringify(payload));

  try {
    wss = new WebSocketServer({ noServer: true });
    server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;
      if (pathname === '/favicon.ico') return res.writeHead(204).end();
      if (pathname === '/sw.js') return res.writeHead(200, { 'Content-Type': MIME_TYPES['.js'] }).end('');
      if (pathname === '/api/auth/status') return json(res, auth);
      if (pathname === '/api/ui-prefs') return json(res, { ui_prefs: uiPrefs });
      if (pathname === '/api/threads' && req.method === 'GET') return json(res, { threads: [threadObj] });
      if (pathname === '/api/bootstrap') {
        return json(res, {
          engine_ui_meta: {}, context_windows: {}, threads_version: 'clamp-v1', thread_history_enabled: true, turn_controls: 1,
          slash_capabilities: {}, engines: [{ id: 'agy', name: 'AGY', logged_in: true, models: ['gemini-4-neon-high'], default_model: 'gemini-4-neon-high' }],
          discovered_engines: [], installed_discovered_clis: [], engine_accounts: [], gateway_bindings: {}, gateway_model_efforts: {},
          default_account_meta: {}, custom_providers: [], dots_enabled: false, dots_summary: {}, exits: [],
          workspaces: [{ name: 'Fixture', path: '/fixture/workspace' }], threads: [threadObj],
          pc_status: { hosts: [], sessions: [], session_count: 0, sessions_deferred: false }, peer: null, has_passcode: false, auth,
          ui_prefs: uiPrefs, remote_quota_presets: [], provider_presets: [], local_title_models: [], model_metadata_overrides: {},
          model_pricing: {}, local_gateways: {}, gateway_plugin_config: {}, custom_exits: {}, admin_panel_url: '',
          workbench_customization: {}, native_orchestrator: {},
        });
      }
      if (pathname === `/api/threads/${THREAD_ID}`) {
        return json(res, {
          thread: threadObj,
          messages: initialMessages,
          compact_events: [],
          compaction_status: null,
          has_more_messages: false,
          version: 'clamp-v1',
          before: null,
        });
      }
      if (pathname.startsWith('/api/')) return json(res, {});

      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/static\//, '');
      const filePath = path.resolve(staticDir, rel);
      if (!filePath.startsWith(staticDir + path.sep)) return res.writeHead(404).end();
      try {
        const bytes = fs.readFileSync(filePath);
        return res.writeHead(200, {
          'Content-Type': MIME_TYPES[path.extname(filePath)] || 'application/octet-stream',
          'Cache-Control': 'no-store',
        }).end(bytes);
      } catch {
        return res.writeHead(404).end();
      }
    });

    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      wss.handleUpgrade(req, socket, head, ws => {
        if (url.pathname.startsWith('/ws/threads/')) {
          threadSockets.add(ws);
          ws.on('close', () => threadSockets.delete(ws));
        } else if (url.pathname === '/ws/events') {
          eventSockets.add(ws);
          ws.on('close', () => eventSockets.delete(ws));
        }
      });
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;

    browser = await chromium.launch({
      executablePath: chromiumBin,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
    context = await browser.newContext({
      viewport: { width: 1180, height: 727 },
      deviceScaleFactor: 2,
      hasTouch: true,
      isMobile: false,
      userAgent: IPAD_UA,
      reducedMotion: 'no-preference',
    });

    const pageErrors = [];
    const page = await context.newPage();
    page.on('pageerror', err => pageErrors.push('pageerror: ' + String(err?.message || err)));
    page.on('console', msg => {
      if (msg.type() === 'error' && !/does not have a MIME type/.test(msg.text())) {
        pageErrors.push('console.error: ' + msg.text());
      }
    });

    // 在文档最早阶段拦截 Element.prototype.scrollTop setter，采集 #chatScroll 的每一次程序化写入
    await page.addInitScript(() => {
      try {
        localStorage.setItem('tailai:onboarding:v1', JSON.stringify({ status: 'skipped', at: Date.now() }));
        localStorage.setItem('tailai_ui_prefs_v1', JSON.stringify({ task_popup_notify: false, browser_notify: false }));
      } catch (_) {}
      const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
      const writes = [];
      Object.defineProperty(Element.prototype, 'scrollTop', {
        configurable: true,
        enumerable: desc.enumerable,
        get() { return desc.get.call(this); },
        set(val) {
          if (this && this.id === 'chatScroll') {
            writes.push({
              raw: Number(val),
              sh: this.scrollHeight,
              ch: this.clientHeight,
              maxTop: Math.max(0, this.scrollHeight - this.clientHeight),
              prev: desc.get.call(this),
            });
          }
          return desc.set.call(this, val);
        },
      });
      window.__scrollWriteProbe = {
        writes,
        clear() { writes.length = 0; },
        nativeSet(el, val) { return desc.set.call(el, val); },
      };
    });

    await page.goto(`${origin}/?thread=${THREAD_ID}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await waitFor(async () => {
      const snap = await page.evaluate(id => {
        const sc = document.getElementById('chatScroll');
        const card = document.querySelector(`#chatStream article[data-msg-id="${id}"]`);
        const positioning = sc?.classList.contains('is-positioning');
        return {
          hasCard: Boolean(card),
          positioning,
          sh: sc?.scrollHeight || 0,
          ch: sc?.clientHeight || 0,
          top: sc?.scrollTop || 0,
        };
      }, MSG_ID);
      return {
        ok: snap.hasCard && !snap.positioning && snap.sh > snap.ch + 1500 && (snap.sh - snap.ch - snap.top) <= 2,
        value: snap,
      };
    }, 'iPad 会话首屏渲染与精确贴底');

    await waitFor(async () => ({ ok: threadSockets.size > 0, value: threadSockets.size }), '会话 WebSocket 建立');

    // 断言 1：iPad Safari 环境识别与 .chat-scroll / .chat-stream CSS 契约
    const styleCheck = await page.evaluate(() => {
      const sc = document.getElementById('chatScroll');
      const stream = document.getElementById('chatStream');
      const cs = getComputedStyle(sc);
      const streamCs = getComputedStyle(stream);
      return {
        isAppleTouch: document.documentElement.classList.contains('is-apple-touch'),
        contain: cs.contain,
        overscrollBehaviorY: cs.overscrollBehaviorY,
        overflowAnchor: cs.overflowAnchor,
        scrollerPadBottom: parseFloat(cs.paddingBottom) || 0,
        streamPadBottom: parseFloat(streamCs.paddingBottom) || 0,
        scrollHeight: sc.scrollHeight,
        clientHeight: sc.clientHeight,
        scrollTop: sc.scrollTop,
        initialWrites: window.__scrollWriteProbe.writes.slice(),
      };
    });
    assert.equal(styleCheck.isAppleTouch, true, 'iPad UA 未命中 is-apple-touch');
    assert.equal(styleCheck.contain, 'none', `.chat-scroll 仍残留 contain 属性：${styleCheck.contain}`);
    assert.equal(styleCheck.overscrollBehaviorY, 'contain', '.chat-scroll 缺少 overscroll-behavior: contain');
    assert.equal(styleCheck.overflowAnchor, 'none', '.chat-scroll 缺少 overflow-anchor: none');
    assert.equal(styleCheck.scrollerPadBottom, 0, `.chat-scroll 自身不应保留 padding-bottom（避免 WKChildScrollView 回钳），实际=${styleCheck.scrollerPadBottom}`);
    assert.equal(styleCheck.streamPadBottom, 26, `.chat-stream 应承载底部 26px 实体留白，实际=${styleCheck.streamPadBottom}`);
    const expectedMaxTop = styleCheck.scrollHeight - styleCheck.clientHeight;
    assert.ok(Math.abs(styleCheck.scrollTop - expectedMaxTop) <= 1,
      `首帧未精确贴底：scrollTop=${styleCheck.scrollTop}, maxTop=${expectedMaxTop}`);
    for (const w of styleCheck.initialWrites) {
      assert.ok(w.raw <= w.maxTop + 1,
        `检测到越界 scrollTop 写入（raw=${w.raw} > maxTop=${w.maxTop}，scrollHeight=${w.sh}）`);
    }

    // 断言 2：流式静止期（心跳 estimated_body_tps 衰减 + 子代理秒表递增 + thread_progress）零 scrollTop 写入
    await pause(150);
    await page.evaluate(() => window.__scrollWriteProbe.clear());

    const broadcastThread = payload => {
      const data = JSON.stringify(payload);
      for (const ws of threadSockets) ws.send(data);
    };
    const broadcastGlobal = payload => {
      const data = JSON.stringify(payload);
      for (const ws of eventSockets) ws.send(data);
    };

    for (let step = 1; step <= 6; step++) {
      const elapsedMs = 60000 + step * 1000;
      const decayedTps = Number((48.2 - step * 1.35).toFixed(2));
      const subDurationMs = 12000 + step * 1500;

      broadcastThread({
        type: 'turn_heartbeat',
        thread_id: THREAD_ID,
        message_id: MSG_ID,
        telemetry: {
          elapsed_ms: elapsedMs,
          duration_ms: elapsedMs,
          thinking_ms: 14000,
          current_phase: 'tools',
          input_tokens: 42000,
          cached_tokens: 36000,
          output_tokens: 1800,
          total_tokens: 43800,
          stage_metrics: {
            prompt_dispatched: true,
            current_phase: 'tools',
            first_body_ms: 1500,
            estimated_body_tps: decayedTps,
            input_tokens: 42000,
            cached_tokens: 36000,
            output_tokens: 1800,
            total_tokens: 43800,
            silence_watchdog: { state: 'monitoring', idle_sec: 10 + step, running_tools: 1 },
          },
        },
      });

      broadcastThread({
        type: 'turn_update',
        thread_id: THREAD_ID,
        message_id: MSG_ID,
        subagent_runs: [
          {
            ...assistantMsg.subagent_runs[0],
            duration_ms: subDurationMs,
          },
        ],
      });

      broadcastGlobal({
        type: 'thread_progress',
        thread_id: THREAD_ID,
        running: true,
        message_id: MSG_ID,
        elapsed_ms: elapsedMs,
        phase: 'tools',
        tokens: 43800,
        main_tokens: 43800,
        subagent_tokens: 0,
        subagent_count: 1,
        subagent_running: 1,
      });

      await pause(80);
    }

    await pause(150);
    const idleCheck = await page.evaluate(() => {
      const sc = document.getElementById('chatScroll');
      const subStats = document.querySelector('.subagent-card[data-subagent-id="sub-run-1"] .subagent-card-stats')?.textContent || '';
      return {
        writes: window.__scrollWriteProbe.writes.slice(),
        scrollTop: sc.scrollTop,
        maxTop: sc.scrollHeight - sc.clientHeight,
        subStats,
      };
    });

    assert.equal(idleCheck.writes.length, 0,
      `静止流式心跳与子代理秒表期间不应重写 scrollTop，实际写入 ${idleCheck.writes.length} 次：${JSON.stringify(idleCheck.writes)}`);
    assert.equal(idleCheck.scrollTop, styleCheck.scrollTop, '静止期 scrollTop 发生意外漂移');
    assert.match(idleCheck.subStats, /21(\.0)?\s*(s|秒)/, `子代理秒表未在零调度下原位推进：${idleCheck.subStats}`);

    // 断言 3：真实正文增长时立即精确贴底，且写入值严格等于新 maxTop（无越界 scrollHeight）
    const extraContent = '\n\n' + Array.from({ length: 12 }, (_, i) =>
      `新增流式段落 ${i + 1}：验证真实高度增长时同帧精确落底且不写入越界 scrollHeight。`
    ).join('\n\n');
    broadcastThread({
      type: 'turn_update',
      thread_id: THREAD_ID,
      message_id: MSG_ID,
      content: assistantMsg.content + extraContent,
      telemetry: {
        current_phase: 'answer',
        output_tokens: 2150,
        stage_metrics: {
          prompt_dispatched: true,
          current_phase: 'answer',
          first_body_ms: 1500,
          estimated_body_tps: 45.0,
          input_tokens: 42000,
          cached_tokens: 36000,
          output_tokens: 2150,
          total_tokens: 44150,
        },
      },
    });

    const grownCheck = await waitFor(async () => {
      const snap = await page.evaluate(prevSh => {
        const sc = document.getElementById('chatScroll');
        const maxTop = sc.scrollHeight - sc.clientHeight;
        return {
          scrollHeight: sc.scrollHeight,
          scrollTop: sc.scrollTop,
          maxTop,
          writes: window.__scrollWriteProbe.writes.slice(),
          prevSh,
        };
      }, styleCheck.scrollHeight);
      return {
        ok: snap.scrollHeight > styleCheck.scrollHeight + 200 && Math.abs(snap.maxTop - snap.scrollTop) <= 1,
        value: snap,
      };
    }, '正文增长后精确贴底');

    assert.ok(grownCheck.writes.length >= 1, '正文增长后应触发精确贴底写入');
    for (const w of grownCheck.writes) {
      assert.equal(w.raw, w.maxTop, `贴底写入值应精确等于 maxTop(${w.maxTop}) 而非越界值(${w.raw})`);
    }

    // 断言 4：1:1 仿真 iPadOS WKChildScrollView 异步回钳 —— 自适应锁定后多段流式增长零回落、输入台伸缩恢复零二次回钳，且不阻断真实触控上滑
    await page.evaluate(() => {
      const sc = document.getElementById('chatScroll');
      const baseCh = sc.clientHeight;
      let nativeClamps = 0;
      // 模拟 UIProcess 在收到超过原生上限（默认 19px；输入台增高 58px 时扩大为 36px）的偏移时，异步钳回并触发原生 scroll 事件
      const currentSlackForCh = ch => (ch < baseCh - 30 ? 36 : 19);
      const checkClamp = () => {
        const rawMax = Math.max(0, sc.scrollHeight - sc.clientHeight);
        const slack = currentSlackForCh(sc.clientHeight);
        const nativeLimit = Math.max(0, rawMax - slack);
        if (sc.scrollTop > nativeLimit + 0.5) {
          nativeClamps++;
          window.__scrollWriteProbe.nativeSet(sc, nativeLimit);
          sc.dispatchEvent(new Event('scroll'));
        }
      };
      window.__wkClampSim = {
        baseCh,
        triggerOnce() { checkClamp(); },
        scheduleCheck() { setTimeout(checkClamp, 40); },
        getCount() { return nativeClamps; },
        resetCount() { nativeClamps = 0; },
      };
      // 先触发首次原生 -19px 回钳，供自适应逻辑学习余量
      window.__wkClampSim.triggerOnce();
    });
    await pause(60);
    await page.evaluate(() => {
      window.__scrollWriteProbe.clear();
      window.__wkClampSim.resetCount();
    });

    // 4a) 同高度下推送工具状态变更 turn_update：不得反推回 rawMaxTop（0 次乒乓）
    let currentBody = assistantMsg.content + extraContent;
    broadcastThread({
      type: 'turn_update',
      thread_id: THREAD_ID,
      message_id: MSG_ID,
      tool_events: [
        { id: 'tool-sub-1', name: 'invoke_subagent', title: '调用子代理排查模块', status: 'done', detail: 'Codebase Researcher', output: 'done' },
      ],
      telemetry: {
        current_phase: 'answer',
        output_tokens: 2180,
        stage_metrics: {
          prompt_dispatched: true, current_phase: 'answer', first_body_ms: 1500, estimated_body_tps: 44.5,
          input_tokens: 42000, cached_tokens: 36000, output_tokens: 2180, total_tokens: 44180,
        },
      },
    });
    await pause(110);

    // 4b) 连续推送 3 段流式正文增长：每次应一步直接写入 newRawMaxTop - 19，不再触发任何二次原生回钳
    for (let wave = 1; wave <= 3; wave++) {
      currentBody += `\n\n### 自适应贴底连续段落 ${wave}\n\n` + '流式增量文本用于推高卡片高度，检验一步到位落入原生静止位。\n\n'.repeat(4);
      broadcastThread({
        type: 'turn_update',
        thread_id: THREAD_ID,
        message_id: MSG_ID,
        content: currentBody,
        telemetry: {
          current_phase: 'answer',
          output_tokens: 2200 + wave * 80,
          stage_metrics: {
            prompt_dispatched: true, current_phase: 'answer', first_body_ms: 1500, estimated_body_tps: 44.0,
            input_tokens: 42000, cached_tokens: 36000, output_tokens: 2200 + wave * 80, total_tokens: 44200 + wave * 80,
          },
        },
      });
      await pause(80);
      await page.evaluate(() => window.__wkClampSim.scheduleCheck());
      await pause(70);
    }

    const simResult = await page.evaluate(() => {
      const sc = document.getElementById('chatScroll');
      const rawMax = Math.max(0, sc.scrollHeight - sc.clientHeight);
      return {
        clampsAfterAdapt: window.__wkClampSim.getCount(),
        writes: window.__scrollWriteProbe.writes.slice(),
        scrollTop: sc.scrollTop,
        expectedNativeTop: rawMax - 19,
      };
    });
    assert.equal(simResult.clampsAfterAdapt, 0,
      `自适应学习 19px 原生回钳后不应再发生任何二次回落，实际又回钳了 ${simResult.clampsAfterAdapt} 次`);
    assert.ok(Math.abs(simResult.scrollTop - simResult.expectedNativeTop) <= 1,
      `流式增长后应精确停在原生静止位 ${simResult.expectedNativeTop}，实际=${simResult.scrollTop}`);
    for (const w of simResult.writes) {
      assert.equal(w.raw, w.maxTop - 19, `自适应贴底每次写入值应直接为 rawMaxTop - 19 (${w.maxTop - 19})，实际写入=${w.raw}`);
    }

    // 4c) 模拟底部 .composer-stage 临时弹出横条（+58px，触发首次 -36px 回钳）再收起、再弹出：
    //     缩回原 clientHeight 与再次弹出均应同帧命中缓存余量（19px / 36px），不再发生任何二次原生回钳
    await page.evaluate(() => {
      const stage = document.querySelector('.composer-stage');
      let banner = document.getElementById('testTempComposerBanner');
      if (!banner) {
        banner = document.createElement('div');
        banner.id = 'testTempComposerBanner';
        banner.style.height = '58px';
        stage.prepend(banner);
      }
    });
    await pause(50);
    // 新 clientHeight (baseCh - 58) 首次出现时，允许发生 1 次 -36px 原生回钳供 Map 学习
    await page.evaluate(() => window.__wkClampSim.triggerOnce());
    await pause(50);
    await page.evaluate(() => {
      window.__wkClampSim.resetCount();
      window.__scrollWriteProbe.clear();
      // 收起横条，恢复原 clientHeight (baseCh)
      document.getElementById('testTempComposerBanner')?.remove();
    });
    await pause(60);
    await page.evaluate(() => window.__wkClampSim.triggerOnce());
    await pause(50);

    const shrinkBackCheck = await page.evaluate(() => {
      const sc = document.getElementById('chatScroll');
      const rawMax = Math.max(0, sc.scrollHeight - sc.clientHeight);
      return {
        ch: sc.clientHeight,
        baseCh: window.__wkClampSim.baseCh,
        clampsOnShrinkBack: window.__wkClampSim.getCount(),
        scrollTop: sc.scrollTop,
        expectedTop: rawMax - 19,
      };
    });
    assert.equal(shrinkBackCheck.ch, shrinkBackCheck.baseCh, '收起横条后 clientHeight 应恢复原值');
    assert.equal(shrinkBackCheck.clampsOnShrinkBack, 0,
      `输入台收起恢复原高度时应直接复用已记住的 19px 余量，不应再次发生原生回钳（实际=${shrinkBackCheck.clampsOnShrinkBack}）`);
    assert.ok(Math.abs(shrinkBackCheck.scrollTop - shrinkBackCheck.expectedTop) <= 1,
      `输入台收起后应同帧停在 rawMaxTop - 19 (${shrinkBackCheck.expectedTop})，实际=${shrinkBackCheck.scrollTop}`);

    // 再次弹出 58px 横条：此时 baseCh - 58 的 36px 余量也已缓存，同样必须 0 次原生回钳
    await page.evaluate(() => {
      window.__wkClampSim.resetCount();
      const stage = document.querySelector('.composer-stage');
      const banner = document.createElement('div');
      banner.id = 'testTempComposerBanner2';
      banner.style.height = '58px';
      stage.prepend(banner);
    });
    await pause(60);
    await page.evaluate(() => window.__wkClampSim.triggerOnce());
    await pause(40);
    const reExpandCheck = await page.evaluate(() => {
      const sc = document.getElementById('chatScroll');
      const rawMax = Math.max(0, sc.scrollHeight - sc.clientHeight);
      const res = {
        clampsOnReExpand: window.__wkClampSim.getCount(),
        scrollTop: sc.scrollTop,
        expectedTop: rawMax - 36,
      };
      document.getElementById('testTempComposerBanner2')?.remove();
      return res;
    });
    assert.equal(reExpandCheck.clampsOnReExpand, 0,
      `输入台再次弹出 58px 时应直接命中已记住的 36px 余量，实际回钳=${reExpandCheck.clampsOnReExpand}`);
    assert.ok(Math.abs(reExpandCheck.scrollTop - reExpandCheck.expectedTop) <= 1,
      `输入台再次弹出后应直接停在 rawMaxTop - 36 (${reExpandCheck.expectedTop})，实际=${reExpandCheck.scrollTop}`);
    await pause(40);

    // 4d) 真实用户触控上滑 140px：必须立即释放 follow 并显示 #backBottom，绝不误判为原生回钳
    const touchUp = await page.evaluate(async () => {
      const sc = document.getElementById('chatScroll');
      sc.dispatchEvent(new Event('touchstart', { bubbles: true }));
      sc.scrollTop = Math.max(0, sc.scrollTop - 140);
      sc.dispatchEvent(new Event('scroll'));
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      sc.dispatchEvent(new Event('touchend', { bubbles: true }));
      return {
        backBottomHidden: document.getElementById('backBottom')?.hidden,
      };
    });
    assert.equal(touchUp.backBottomHidden, false, '真实用户触控上滑后未释放跟随并显示回到底部按钮');

    assert.equal(pageErrors.length, 0, `页面存在异常或控制台错误：${pageErrors.join(' | ')}`);
    console.log('iPad Safari 滚动边界、子盒留白与原生 -19px 回钳自适应回归测试全部通过');
  } finally {
    try { if (context) await context.close(); } catch (_) {}
    try { if (browser) await browser.close(); } catch (_) {}
    try { if (wss) wss.close(); } catch (_) {}
    try { if (server) { server.close(); server.closeAllConnections?.(); } } catch (_) {}
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
