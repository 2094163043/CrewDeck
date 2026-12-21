/* ═══════════════════════════════════════════════════════════
   CrewDeck 副屏监工 · monitor.js
   只读数据同步 + 看板差量渲染 + 氛围星盘 Canvas 2D 动画
   红线：零写操作（fetch 均携带 X-TailAI-Monitor-Readonly: 1）；
        切后台立即停 rAF；prefers-reduced-motion 只绘静态帧。
   ═══════════════════════════════════════════════════════════ */
(() => {
  'use strict';

  /* ───────── 基础工具 ───────── */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const READONLY_HEADER = { 'X-TailAI-Monitor-Readonly': '1' };
  const REDUCED_MOTION = window.matchMedia('(prefers-reduced-motion: reduce)');

  // 服务标识到展示名的固定映射，未知名称保留可读兜底
  const SERVICE_NAMES = {
    agy: 'AGY (Gemini)', codex: 'Codex', claude: 'Claude', kimi: 'Kimi Code',
    glm: 'GLM Coding', workbuddy: 'WorkBuddy', droid: 'Factory Droid',
    pi: 'Pi Coding Agent', muse: 'Meta Muse', deepseek: 'DeepSeek', openclaw: 'OpenClaw',
    gemini: 'AGY (Gemini)'
  };
  function serviceDisplayName(id, fallbackName) {
    const key = String(id || '').trim().toLowerCase();
    if (SERVICE_NAMES[key]) return SERVICE_NAMES[key];
    return fallbackName || (key ? String(id) : '未命名服务');
  }
  function finiteNumber(value) {
    if (value == null || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }
  // 额度主环统一采用全池口径，并兼容尚未提供新字段的旧快照
  function quotaDisplayPct(q) {
    return finiteNumber(q && q.pool_remaining_pct) ?? finiteNumber(q && q.lowest_remaining_pct);
  }
  function loggedAccounts(q) {
    return Array.isArray(q && q.accounts)
      ? q.accounts.filter((a) => a && a.logged_in !== false)
      : [];
  }

  // 统一状态与业务枚举的中文展示
  const STATUS_NAMES = {
    running: '运行中', done: '已完成', idle: '空闲', error: '异常', failed: '异常',
    interrupted: '已中断', waiting: '等待中', needs_confirm: '待确认', awaiting_input: '待回答',
    triggered: '已触发', blocked: '已阻断', pending: '等待中',
    active: '运行中', working: '运行中', complete: '已完成', completed: '已完成', ok: '正常'
  };
  const ALERT_KIND_NAMES = {
    approval: '待审批', question: '待回答', awaiting_input: '待回答', needs_confirm: '待确认'
  };
  const EVENT_KIND_NAMES = {
    approval: '待审批', question: '待回答', awaiting_input: '待回答', needs_confirm: '待确认',
    relay: '跨会话接力', relay_triggered: '接力已触发', relay_failed: '接力异常', relay_blocked: '接力已阻断',
    tool: '工具调用', file: '文件变更', subagent: '子代理', done: '已完成', alert: '告警'
  };
  const TRIGGER_NAMES = { done: '完成后触发', any_end: '结束即触发' };
  const HANDOFF_NAMES = {
    none: '仅发指令', links: '附前置链接', summary: '摘要交接',
    full: '完整交接', diff_only: '差异交接', minimal: '精简交接', auto: '自动交接'
  };
  const SENTINEL_NAMES = { advisor: '顾问把关', keeper: '主动管家', approval: '审批与待答' };
  const statusDisplayName = (value) => STATUS_NAMES[String(value || '').toLowerCase()] || value || '—';
  const relayEnumName = (map, value) => map[String(value || '').toLowerCase()] || value || '';
  const eventKindName = (value) => EVENT_KIND_NAMES[String(value || '').toLowerCase()] || statusDisplayName(value);
  const eventDetailText = (value) => String(value || '')
    .replace(/接力triggered/g, '接力已触发').replace(/接力failed/g, '接力异常').replace(/接力blocked/g, '接力已阻断');
  const isLiveThread = (t) => !!(t && (t.running || t.awaiting_input || t.needs_confirm));

  // 历史耗时使用中文单位，不显示无意义的 00:00
  function durationText(ms) {
    const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
    if (!total) return '';
    const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    return [h ? h + ' 小时' : '', m ? m + ' 分' : '', s || !m ? s + ' 秒' : ''].filter(Boolean).join(' ');
  }

  // HTML 转义，所有服务端文本渲染前必须过一遍
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // 剥离自动生成会话标题开头的冗余品牌前缀（如 “CrewDeck Hub ”、“TailAI Hub：”）。
  // 与主对话 cleanSessionTitle 同口径：纯品牌名保留，剥离后有效字符不足 2 个则保留原文本。
  function stripRedundantTitlePrefix(title) {
    const prefixRe = /^(?:crewdeck(?:[\s\-_]*hub)?|tailai(?:[\s\-_]*hub)?)(?:[\s\-_]*(?:工作台|项目|应用))?(?:[\s:：\-—–/·|]+|的(?=\s*[\p{L}\p{N}]))/iu;
    const brandOnlyRe = /^(?:crewdeck(?:[\s\-_]*hub)?|tailai(?:[\s\-_]*hub)?)(?:[\s\-_]*(?:工作台|项目|应用))?$/iu;
    let current = String(title ?? '').trim();
    while (current) {
      if (brandOnlyRe.test(current)) break;
      const stripped = current.replace(prefixRe, '').trim();
      if (stripped === current) break;
      const normalized = stripped.replace(/^的(?=\s*[\p{L}\p{N}])/u, '').trim();
      const candidate = normalized || stripped;
      if ((candidate.match(/[\p{L}\p{N}]/gu) || []).length < 2) break;
      current = candidate;
    }
    return current;
  }

  function cleanMonitorTitle(title, fallback = '未命名会话') {
    const cleaned = String(title ?? '').replace(/^(?:\s*@\[Quote\])+\s*/i, '').trim();
    if (!cleaned) return fallback;
    return stripRedundantTitlePrefix(cleaned) || fallback;
  }

  // 统一东八区（UTC+8 / Asia/Shanghai）时间格式化
  function utc8Parts(ts) {
    // 服务端快照同时存在秒级与毫秒级时间戳，统一归一化后再转东八区
    const raw = Number(ts);
    const ms = Number.isFinite(raw) && raw > 0 ? (raw < 1e12 ? raw * 1000 : raw) : Date.now();
    const d = new Date(ms + 8 * 3600e3);
    const p2 = (n) => String(n).padStart(2, '0');
    return {
      hms: p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ':' + p2(d.getUTCSeconds()),
      hm: p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()),
      md: (d.getUTCMonth() + 1) + '月' + d.getUTCDate() + '日'
    };
  }
  function fmtSec(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const p2 = (n) => String(n).padStart(2, '0');
    return h > 0 ? h + ':' + p2(m) + ':' + p2(s) : p2(m) + ':' + p2(s);
  }

  /* ───────── 全局状态 ───────── */
  const state = {
    view: 'board',
    theme: 'dark',
    snapshot: null,
    channel: 'wait',        // wait | live | poll | down
    hidden: document.hidden,
    pollTimer: 0,
    clockTimer: 0,
    ws: null,
    wsRetry: 0,
    degraded: false,
    snapshotSeq: 0,
    snapshotRequest: null,
    snapshotAbort: null,
    lastUpdatedAt: 0
  };

  const VIEW_KEY = 'tailai_monitor_last_view';
  const LEGACY_VIEW_KEY = 'tailai_monitor_view';
  const THEME_KEY = 'tailai_monitor_theme';

  /* ───────── 主题与 URL / 视图管理 ───────── */
  function applyTheme(t) {
    state.theme = t === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', state.theme);
    const mc = $('#metaThemeColor');
    if (mc) mc.setAttribute('content', state.theme === 'dark' ? '#0a0e16' : '#edf1f6');
    const btn = $('#themeBtn');
    if (btn) btn.textContent = state.theme === 'dark' ? '亮' : '暗';
    try { localStorage.setItem(THEME_KEY, state.theme); } catch (_) {}
    orbit.applyTheme();
    orbit.drawStaticIfIdle();
  }

  function setTheme(t) {
    applyTheme(t === 'light' ? 'light' : 'dark');
  }

  // 分段弹簧滑块：随当前激活按钮平移（仅 transform，绝不重排）
  const segThumb = $('#segThumb');
  function syncSegThumb(animate) {
    const active = $('.seg-btn.is-active');
    const seg = $('#viewSeg');
    if (!active || !segThumb || !seg) return;
    const segRect = seg.getBoundingClientRect();
    const btnRect = active.getBoundingClientRect();
    const dx = btnRect.left - segRect.left - 3;
    const w = btnRect.width;
    if (!animate) segThumb.style.transition = 'none';
    segThumb.style.width = w + 'px';
    segThumb.style.transform = 'translateX(' + dx + 'px)';
    if (!animate) {
      // 强制回流后恢复弹簧过渡
      void segThumb.offsetWidth;
      segThumb.style.transition = '';
    }
  }

  function setView(v, opts) {
    v = v === 'orbit' ? 'orbit' : 'board';
    state.view = v;
    const board = $('#boardView'), orb = $('#orbitView');
    if (board) board.hidden = v !== 'board';
    if (orb) orb.hidden = v !== 'orbit';
    document.querySelectorAll('.seg-btn').forEach((b) => {
      const on = b.dataset.view === v;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    // 同步 URL（不刷页）
    try {
      const url = new URL(location.href);
      url.searchParams.set('view', v);
      history.replaceState(null, '', url.toString());
    } catch (_) {}
    try { localStorage.setItem(VIEW_KEY, v); } catch (_) {}
    syncSegThumb(!(opts && opts.noAnim));
    // 视图切换时严格管理星盘 rAF：不在隐藏画布上空转
    if (v === 'orbit') orbit.start();
    else orbit.stop();
    renderAll();
  }

  function getView() {
    try {
      const u = new URL(location.href);
      const q = (u.searchParams.get('view') || '').toLowerCase();
      if (q === 'orbit' || q === 'board') return q;
    } catch (_) {}
    try {
      const saved = localStorage.getItem(VIEW_KEY);
      if (saved === 'orbit' || saved === 'board') return saved;
      const legacy = localStorage.getItem(LEGACY_VIEW_KEY);
      if (legacy === 'orbit' || legacy === 'board') return legacy;
    } catch (_) {}
    return 'board';
  }

  /* ───────── 数据同步（只读） ───────── */
  async function fetchSnapshot() {
    // 单飞：轮询/推送并发时复用同一请求，避免慢响应反复覆盖新状态。
    if (state.snapshotRequest) return state.snapshotRequest;
    if (state.hidden || document.hidden) return null;
    const seq = ++state.snapshotSeq;
    const controller = new AbortController();
    state.snapshotAbort = controller;
    const request = (async () => {
      let res;
      try {
        res = await fetch('/api/monitor/snapshot', {
          method: 'GET', headers: READONLY_HEADER, credentials: 'same-origin', cache: 'no-store',
          signal: controller.signal
        });
      } catch (_) {
        if (seq === state.snapshotSeq && !state.hidden) markChannel('down');
        return null;
      }
      if (!res.ok) { if (seq === state.snapshotSeq && !state.hidden) markChannel('down'); return null; }
      let data;
      try { data = await res.json(); } catch (_) { if (seq === state.snapshotSeq && !state.hidden) markChannel('down'); return null; }
      // 序号+可见性双守卫：过期慢响应、隐藏期间响应一律丢弃。
      if (seq !== state.snapshotSeq || state.hidden || document.hidden) return null;
      if (!data || data.ok !== true) { markChannel('down'); return null; }
      markChannel(state.ws && state.ws.readyState === 1 ? 'live' : 'poll');
      state.snapshot = data;
      state.lastUpdatedAt = Date.now();
      renderAll();
      orbit.syncData(data);
      return data;
    })();
    state.snapshotRequest = request;
    try { return await request; } finally {
      if (state.snapshotRequest === request) {
        state.snapshotRequest = null;
        state.snapshotAbort = null;
      }
    }
  }

  function refresh() { return fetchSnapshot(); }

  function markChannel(ch) {
    state.channel = ch;
    const el = $('#chanState'), label = $('#chanLabel');
    if (el) {
      el.classList.remove('is-live', 'is-poll', 'is-wait', 'is-down');
      el.classList.add(ch === 'live' ? 'is-live' : ch === 'poll' ? 'is-poll' : ch === 'down' ? 'is-down' : 'is-wait');
    }
    if (label) {
      label.textContent = ch === 'live' ? 'WS 实时' : ch === 'poll' ? '轮询' : ch === 'down' ? '已断连' : '连接中';
    }
    updateFreshness();
    const bar = $('#degradeBar');
    if (bar) bar.hidden = !(ch === 'down' || ch === 'poll');
  }

  // WS 推送 → 350ms 防抖增量刷新
  let pushDebounce = 0;
  function onWsPush() {
    if (document.hidden || state.hidden) return;
    clearTimeout(pushDebounce);
    pushDebounce = setTimeout(() => {
      if (!document.hidden && !state.hidden) fetchSnapshot();
    }, 350);
  }

  function wsUrl() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return proto + '//' + location.host + '/ws/events';
  }

  function connectWs() {
    if (state.hidden) return;
    let ws;
    try { ws = new WebSocket(wsUrl()); } catch (_) { enterPollMode(); return; }
    state.ws = ws;
    let opened = false;
    let lastMessageAt = 0, heartbeatTimer = 0, watchdogTimer = 0;
    const clearWsTimers = () => { clearInterval(heartbeatTimer); clearInterval(watchdogTimer); heartbeatTimer = watchdogTimer = 0; };
    ws.onopen = () => {
      opened = true;
      state.wsRetry = 0;
      stopPolling();
      markChannel('live');
      lastMessageAt = Date.now();
      clearWsTimers();
      // 应用层心跳 + 任何消息/pong 活跃超期检测，25–30 秒无消息即降级。
      heartbeatTimer = setInterval(() => {
        if (state.hidden || ws.readyState !== 1) return;
        try { ws.send(JSON.stringify({type: 'ping', ts: Date.now()})); } catch (_) {}
      }, 10000);
      watchdogTimer = setInterval(() => {
        if (state.hidden || state.ws !== ws || ws.readyState !== 1) return;
        if (Date.now() - lastMessageAt > 28000) {
          try { ws.close(); } catch (_) {}
        }
      }, 5000);
    };
    ws.onmessage = (ev) => {
      lastMessageAt = Date.now();
      if (!state.hidden) state.lastUpdatedAt = lastMessageAt;
      // 任何推送事件均触发防抖增量快照；心跳 pong 只证明通道存活。
      if (ev && ev.data) onWsPush();
    };
    ws.onclose = ws.onerror = () => {
      clearWsTimers();
      if (state.ws === ws) state.ws = null;
      enterPollMode();
      scheduleWsReconnect();
    };
    // 兜底：8 秒仍未建立即降级轮询
    setTimeout(() => { if (!opened && state.ws === ws) { try { ws.close(); } catch (_) {} } }, 8000);
  }

  let wsReconnectTimer = 0;
  function scheduleWsReconnect() {
    clearTimeout(wsReconnectTimer);
    const delay = Math.min(30000, 2000 * Math.pow(2, state.wsRetry++)); // 指数退避
    wsReconnectTimer = setTimeout(() => { if (!state.hidden && !state.ws) connectWs(); }, delay);
  }

  function enterPollMode() {
    markChannel(state.snapshot ? 'poll' : 'down');
    startPolling();
  }

  function startPolling() {
    if (state.hidden || document.hidden || state.pollTimer) return;
    state.pollTimer = setInterval(() => {
      if (!state.hidden) fetchSnapshot();
    }, 4000); // 4 秒轮询
  }

  function stopPolling() {
    clearInterval(state.pollTimer);
    state.pollTimer = 0;
    const bar = $('#degradeBar');
    if (bar) bar.hidden = true;
  }

  function updateFreshness() {
    const el = $('#freshness');
    if (!el || state.hidden) return; // 后台冻结读数，回前台由 tickLocal 恢复
    el.textContent = state.hidden || !state.lastUpdatedAt ? '最后更新 —' : '最后更新 ' + Math.max(0, Math.floor((Date.now() - state.lastUpdatedAt) / 1000)) + ' 秒前';
  }

  /* ───────── 本地读秒定时器：时钟 + elapsed_sec ───────── */
  function tickLocal() {
    updateFreshness();
    const c = $('#monClock');
    if (c) c.textContent = utc8Parts(Date.now()).hms;
    document.querySelectorAll('.mon-elapsed[data-sec]').forEach((el) => {
      const s = parseInt(el.dataset.sec || '0', 10) + 1;
      el.dataset.sec = String(s);
      el.textContent = fmtSec(s);
    });
  }

  /* ───────── 数字滚动（320ms 平滑插值） ───────── */
  const tickerMap = new WeakMap();
  const tickerRafs = new Set();
  function tickNumber(el, target) {
    target = Math.max(0, Math.round(target || 0));
    const from = tickerMap.get(el);
    if (from == null || REDUCED_MOTION.matches || state.hidden) {
      el.textContent = String(target);
      tickerMap.set(el, target);
      return;
    }
    if (from === target) return;
    const start = performance.now(), dur = 320;
    const step = (now) => {
      tickerRafs.delete(step.rafId);
      const t = Math.min(1, (now - start) / dur);
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = String(Math.round(from + (target - from) * eased));
      if (t < 1) {
        step.rafId = requestAnimationFrame(step);
        tickerRafs.add(step.rafId);
      } else tickerMap.set(el, target);
    };
    const firstRaf = requestAnimationFrame(step);
    step.rafId = firstRaf;
    tickerRafs.add(firstRaf);
    tickerMap.set(el, target);
  }

  /* ───────── 看板渲染 ───────── */
  const threadLink = (id, inner) =>
    '<a href="/#thread=' + encodeURIComponent(id) + '" target="_blank" rel="noopener noreferrer">' + inner + '</a>';

  function statusClass(st) {
    st = (st || '').toLowerCase();
    if (/run|active|working/.test(st)) return 'is-running';
    if (/wait|pend|queue|input|confirm|approv/.test(st)) return 'is-warn';
    if (/done|finish|complete|ok/.test(st)) return 'is-ok';
    if (/error|fail|block/.test(st)) return 'is-danger';
    return '';
  }

  function renderKpis(s) {
    const sum = (s && s.summary) || {};
    tickNumber($('#kpiRunning .mon-kpi-num'), sum.running_threads || 0);
    tickNumber($('#kpiSubagents .mon-kpi-num'), sum.running_subagents || 0);
    tickNumber($('#kpiRelays .mon-kpi-num'), sum.waiting_relays || 0);
    tickNumber($('#kpiAlerts .mon-kpi-num'), sum.total_alerts || 0);
    const set = (id, txt) => { const e = $(id); if (e) e.textContent = txt; };
    set('#kpiRunningSub', '活跃 ' + ((s && s.active_threads) || []).length + ' 条会话');
    set('#kpiSubagentsSub', '随会话并行执行');
    set('#kpiRelaysSub', '跨会话流水线');
    set('#kpiAlertsSub', '待审批 / 待回答 / 待确认');
  }

  // 作业区：实时会话优先，历史会话柔和分层
  function renderJobs(s) {
    const wrap = $('#jobsWrap');
    if (!wrap) return;
    const list = ((s && s.active_threads) || []).slice().sort((a, b) => Number(isLiveThread(b)) - Number(isLiveThread(a)));
    const cap = $('#jobsCap');
    if (cap) cap.textContent = list.length ? list.length + ' 条会话' : '静默';
    if (!list.length) {
      wrap.innerHTML = '<div class="mon-empty">全线静默待命 · 当前没有会话任务</div>';
      return;
    }
    let html = '';
    for (const t of list) {
      const subs = t.subagents || [];
      const wideClass = subs.length ? ' is-wide' : '';
      const live = isLiveThread(t);
      const statusText = t.awaiting_input ? '待回答' : t.needs_confirm ? '待确认' : statusDisplayName(t.status);
      const threadTone = t.awaiting_input || t.needs_confirm ? 'is-warn' : statusClass(t.status);
      // 待确认/待回答即使快照残留 running 标志，也不显示蓝色运行脉冲或运行计时。
      const activelyRunning = t.running === true && !t.awaiting_input && !t.needs_confirm;
      const elapsed = activelyRunning
        ? '<span class="mon-elapsed" data-sec="' + (t.elapsed_sec || 0) + '">' + fmtSec(t.elapsed_sec) + '</span>'
        : '';
      const previous = !activelyRunning ? durationText(t.last_duration_ms) : '';
      const updated = t.updated_at ? utc8Parts(t.updated_at).hm : '';
      const waitingDot = !activelyRunning && (t.awaiting_input || t.needs_confirm)
        ? '<i class="job-state-dot is-wait" aria-hidden="true"></i>' : '';
      const timeHtml = activelyRunning
        ? '<span class="job-live-time"><i class="pulse-dot" aria-hidden="true"></i>' + elapsed + '</span>'
        : waitingDot + [previous ? '<span>耗时 ' + previous + '</span>' : '', updated ? '<span>更新 ' + updated + '</span>' : ''].filter(Boolean).join('<span class="job-time-sep">·</span>');
      const service = serviceDisplayName(t.engine, '');
      const serviceLine = [service, t.model || ''].filter(Boolean).join(' · ');
      const jobTitle = cleanMonitorTitle(t.title, '未命名会话');
      html += '<article class="job-card' + wideClass + ' ' + (live ? 'is-live' : 'is-history') + ' ' + threadTone + '" data-thread="' + esc(t.id) + '">'
        + '<div class="job-head">'
        + '<span class="job-title">' + threadLink(t.id, esc(jobTitle)) + '</span>'
        + '<span class="job-status-pill ' + threadTone + '">' + esc(statusText) + '</span>'
        + '</div>'
        + '<div class="job-meta">'
        + (t.current_tool ? '<span class="job-tool" title="' + esc(t.current_tool) + '">' + esc(t.current_tool) + '</span>' : '')
        + (t.queued_count ? '<span>队列 ' + t.queued_count + '</span>' : '')
        + '</div>'
        + '<div class="job-foot"><span class="job-service" title="' + esc(serviceLine) + '">' + esc(serviceLine) + '</span><span class="job-time">' + (timeHtml || '—') + '</span></div>';
      if (subs.length) {
        html += '<div class="job-tree"><div class="subagent-grid">';
        for (const sg of subs) {
          const subStatus = statusDisplayName(sg.status);
          const subMeta = [sg.model || '', (sg.max_rounds ? (sg.round_index || 0) + '/' + sg.max_rounds : ''), sg.duration_ms > 0 ? durationText(sg.duration_ms) : ''].filter(Boolean).join(' · ');
          html += '<div class="subagent-node">'
            + '<span class="job-status-pill ' + statusClass(sg.status) + '">' + esc(subStatus) + '</span>'
            + '<span class="subagent-name" title="' + esc(sg.task_preview || sg.id || '') + '">' + esc(sg.task_preview || sg.id || '') + '</span>'
            + '<span class="subagent-meta">' + esc(subMeta) + '</span>'
            + '</div>';
        }
        html += '</div></div>';
      }
      html += '</article>';
    }
    wrap.innerHTML = html;
    // reduced-motion 下同步测量，隐藏态不排队后台绘制任务。
    if (REDUCED_MOTION.matches) drawJobTrees(wrap);
    else if (!document.hidden) requestAnimationFrame(() => drawJobTrees(wrap));
  }

  // 为含子代理的会话绘制树形连接线（主分支 → 各子代理节点）
  function drawJobTrees(wrap) {
    wrap.querySelectorAll('.job-card').forEach((card) => {
      const grid = card.querySelector('.subagent-grid');
      if (!grid) return;
      grid.querySelectorAll('svg.tree-svg').forEach((x) => x.remove());
      const gRect = grid.getBoundingClientRect();
      if (!gRect.width) return;
      const nodes = Array.from(grid.querySelectorAll('.subagent-node'));
      if (!nodes.length) return;
      const w = Math.round(gRect.width), h = Math.round(gRect.height);
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('class', 'tree-svg');
      svg.setAttribute('width', w);
      svg.setAttribute('height', h);
      svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
      svg.style.position = 'absolute';
      svg.style.left = '0';
      svg.style.top = '0';
      svg.style.pointerEvents = 'none';
      grid.style.position = 'relative';
      // 树干起点：容器左缘中上
      const trunkX = 8, trunkY = 10;
      const running = card.querySelector('.job-status-pill.is-running') != null;
      let lastY = trunkY;
      nodes.forEach((node) => {
        const r = node.getBoundingClientRect();
        const ny = Math.round(r.top - gRect.top + r.height / 2);
        const nx = Math.round(r.left - gRect.left) - 2;
        const p = document.createElementNS(ns, 'path');
        // 二次贝塞尔：主干 → 节点左缘
        p.setAttribute('d', 'M' + trunkX + ' ' + lastY + ' L' + trunkX + ' ' + ny + ' Q' + (trunkX + 10) + ' ' + ny + ' ' + nx + ' ' + ny);
        p.setAttribute('class', 'tree-link' + (running ? ' is-running' : ''));
        svg.appendChild(p);
        lastY = ny;
      });
      grid.appendChild(svg);
    });
  }

  // 接力流水线：三栏语义布局（上游列表 → SVG 流光箭头 → 下游目标），多上游绝不叠字
  function renderRelays(s) {
    const wrap = $('#relayWrap');
    if (!wrap) return;
    const relays = (s && s.relays) || [];
    const panel = $('#relayPanel');
    if (panel) panel.classList.toggle('is-compact-empty', !relays.length);
    const cap = $('#relayCap');
    if (cap) cap.textContent = relays.length ? relays.length + ' 条链路' : '待命';
    if (!relays.length) {
      wrap.innerHTML = '<div class="compact-status"><i class="status-dot" aria-hidden="true"></i>跨会话接力待命中</div>';
      return;
    }
    let html = '<div class="relay-flow">';
    for (const r of relays) {
      const ups = (r.upstream || []).slice(0, 4);
      if (!ups.length) ups.push({ id: 'upstream-empty', title: '上游待定', done: false });
      const waiting = /wait|pend/i.test(r.status || '');
      const triggered = /trigger|done|complete/i.test(r.status || '');
      const bridgeText = waiting ? '等待接力' : triggered ? '已触发' : statusDisplayName(r.status);
      const bridgeClass = waiting ? ' is-waiting' : '';
      const triggerText = relayEnumName(TRIGGER_NAMES, r.trigger_on) || '自动接力';
      const handoffText = relayEnumName(HANDOFF_NAMES, r.handoff_mode);
      const relayMeta = [triggerText, handoffText].filter(Boolean).join(' · ');
      html += '<div class="relay-row" data-relay="' + esc(r.id || '') + '"><div class="relay-upstreams">';
      ups.forEach((u) => {
        const upWaiting = !u.done && waiting;
        const upClass = u.done ? ' is-done' : upWaiting ? ' is-waiting' : ' is-running';
        const stateText = u.done ? '已完成' : upWaiting ? '等待接力' : '进行中';
        const upTitle = cleanMonitorTitle(u.title || u.id || '上游', '上游');
        html += '<div class="relay-upstream" title="' + esc(upTitle) + '">'
          + '<i class="relay-state-dot' + upClass + '" aria-hidden="true"></i>'
          + '<span class="relay-upstream-title">' + esc(upTitle) + '</span>'
          + '<span class="relay-upstream-state' + upClass + '">' + stateText + '</span></div>';
      });
      html += '</div><div class="relay-bridge' + bridgeClass + '"><svg viewBox="0 0 96 56" preserveAspectRatio="none" aria-hidden="true">';
      ups.forEach((u, i) => {
        const uy = ups.length === 1 ? 28 : 10 + (i / (ups.length - 1)) * 36;
        html += '<path class="relay-link' + ((!u.done && waiting) ? ' is-waiting' : '') + '" d="M2 ' + uy + ' C 32 ' + uy + ', 60 28, 92 28"/>';
      });
      html += '<path class="relay-arrow-head" d="M85 22 L93 28 L85 34"/></svg>'
        + '<span class="relay-bridge-label">' + esc(bridgeText) + '</span></div>'
        + '<div class="relay-downstream" title="' + esc(relayMeta) + '">'
        + '<span class="relay-downstream-title">' + esc(cleanMonitorTitle(r.downstream && (r.downstream.title || r.downstream.id) || '下游', '下游')) + '</span>'
        + '<span class="relay-downstream-meta">' + esc(relayMeta) + '</span></div></div>';
    }
    wrap.innerHTML = html + '</div>';
  }

  // 最近实况动态流
  function renderEvents(s) {
    const wrap = $('#eventsWrap');
    if (!wrap) return;
    const events = (s && s.recent_events) || [];
    if (!events.length) {
      wrap.innerHTML = '<div class="mon-empty">暂无实况事件</div>';
      return;
    }
    let html = '';
    for (const ev of events.slice(0, 12)) {
      const t = utc8Parts(ev.ts || Date.now());
      const kind = String(ev.kind || '');
      const eventClass = /error|fail|danger/.test(kind) ? 'is-danger' : /alert|approval|question|awaiting|confirm|relay/.test(kind) ? 'is-warn' : /done|complete|ok/.test(kind) ? 'is-ok' : 'is-run';
      html += '<div class="event-item ' + eventClass + '">'
        + '<span class="event-ts">' + esc(t.hms) + '</span>'
        + '<span class="event-body"><span class="event-title">' + esc(ev.title || eventKindName(ev.kind)) + '</span>'
        + (ev.detail ? '<span class="event-detail">' + esc(eventDetailText(String(ev.detail).slice(0, 64))) + '</span>' : '')
        + '</span></div>';
    }
    wrap.innerHTML = html;
  }

  // 告警区：分级色条 + 呼吸点，仅跳转主台处理（零写操作）
  function renderAlerts(s) {
    const wrap = $('#alertsWrap');
    if (!wrap) return;
    const alerts = (s && s.alerts) || [];
    const panel = $('#alertsPanel');
    if (panel) panel.classList.toggle('is-compact-empty', !alerts.length);
    const cap = $('#alertsCap');
    if (cap) cap.textContent = alerts.length ? alerts.length + ' 项待处理' : '正常';
    if (!alerts.length) {
      wrap.innerHTML = '<div class="compact-status"><span class="compact-check" aria-hidden="true">✓</span>全部正常，当前无待审批或待回答项</div>';
      return;
    }
    let html = '';
    for (const a of alerts) {
      const sev = a.severity === 'high' ? 'sev-high' : 'sev-medium';
      const t = utc8Parts(a.created_at || Date.now());
      html += '<div class="alert-item ' + sev + '">'
        + '<span class="alert-dot" aria-hidden="true"></span>'
        + '<div class="alert-body">'
        + '<div class="alert-title">' + esc(a.title || '告警') + '</div>'
        + (a.summary ? '<div class="alert-summary">' + esc(a.summary) + '</div>' : '')
        + '<div class="alert-meta">'
        + '<span class="alert-kind-tag">' + esc(ALERT_KIND_NAMES[String(a.kind || '').toLowerCase()] || a.kind || '待处理') + '</span>'
        + (a.risk_level ? '<span>风险 ' + esc({ high: '高', medium: '中', low: '低' }[String(a.risk_level).toLowerCase()] || a.risk_level) + '</span>' : '')
        + (a.short_code ? '<span class="mono">' + esc(a.short_code) + '</span>' : '')
        + '<span>' + esc(t.hms) + '</span>'
        + '</div></div>'
        + '<a class="alert-open" href="/#thread=' + encodeURIComponent(a.thread_id || '') + '" target="_blank" rel="noopener noreferrer">主台处理</a>'
        + '</div>';
    }
    wrap.innerHTML = html;
  }

  // 额度环：SVG 主环进度 + 数字滚动剩余百分比 + 窗口与重置倒计时
  const RING_R = 22, RING_C = 2 * Math.PI * RING_R;
  function ringColor(pct) {
    if (pct <= 20) return 'var(--danger)';
    if (pct <= 35) return 'var(--warn)';
    return 'var(--ok)';
  }
  function ringSvg(pct, size) {
    const r = size === 'sm' ? 16 : RING_R;
    const c = 2 * Math.PI * r;
    const off = c * (1 - Math.min(100, Math.max(0, pct)) / 100);
    const sw = size === 'sm' ? 3.4 : 4;
    return '<svg width="' + (r * 2 + sw) + '" height="' + (r * 2 + sw) + '" viewBox="0 0 ' + (r * 2 + sw) + ' ' + (r * 2 + sw) + '">'
      + '<circle class="q-ring-track" cx="' + (r + sw / 2) + '" cy="' + (r + sw / 2) + '" r="' + r + '" stroke-width="' + sw + '"/>'
      + '<circle class="q-ring-val" cx="' + (r + sw / 2) + '" cy="' + (r + sw / 2) + '" r="' + r + '" stroke-width="' + sw + '" stroke="' + ringColor(pct) + '" stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + off.toFixed(1) + '"/>'
      + '</svg>';
  }
  function resetText(reset_at) {
    if (!reset_at) return '';
    const raw = typeof reset_at === 'number' ? reset_at : (/^\d+$/.test(String(reset_at)) ? Number(reset_at) : Date.parse(reset_at));
    // 十位秒级时间戳同样归一化为毫秒，避免倒计时误判为 1970 年
    const ts = typeof raw === 'number' && raw > 0 && raw < 1e12 ? raw * 1000 : raw;
    if (!ts || isNaN(ts)) return '';
    const diff = ts - Date.now();
    if (diff <= 0) return '已重置';
    return '重置 ' + fmtSec(diff / 1000);
  }
  function renderQuotas(s) {
    const wrap = $('#quotaWrap');
    if (!wrap) return;
    // 未登录通道不展示、不占位，也不参与任何百分比绘制
    const quotas = ((s && s.quotas) || []).filter((q) => q && q.logged_in !== false);
    const cap = $('#quotaCap');
    if (cap) cap.textContent = quotas.length ? quotas.length + ' 个已就绪' : '暂无已登录模型服务';
    if (!quotas.length) {
      wrap.innerHTML = '<div class="compact-status"><i class="status-dot" aria-hidden="true"></i>暂无已登录模型服务</div>';
      return;
    }
    const withWindow = [], ready = [];
    for (const q of quotas) {
      (quotaDisplayPct(q) != null ? withWindow : ready).push(q);
    }
    withWindow.sort((a, b) => quotaDisplayPct(a) - quotaDisplayPct(b));
    let html = '';
    for (const q of withWindow) {
      const displayPct = quotaDisplayPct(q);
      const pct = Math.round(displayPct);
      const serviceName = serviceDisplayName(q.engine, q.name);
      const accs = loggedAccounts(q);
      const isPool = accs.length > 1;
      let nameRow, subLine, windows = '', accounts = '';
      if (isPool) {
        const available = finiteNumber(q.pool_available_count);
        const badgeTitle = available == null ? accs.length + ' 个已登录账号' : '全池可用 ' + available + '/' + accs.length;
        nameRow = '<div class="q-name-row"><div class="q-name" title="' + esc(q.name || serviceName) + '">' + esc(serviceName)
          + '</div><span class="q-pool-badge" title="' + esc(badgeTitle) + '">' + accs.length + ' 个账号</span></div>';
        subLine = String(q.pool_summary || '').trim() || [q.active_account_label, q.plan].filter(Boolean).join(' · ');
        accounts = '<div class="q-accounts-grid">' + accs.map((a, index) => {
          const rawPct = finiteNumber(a.primary_remaining_pct);
          const hasPct = rawPct != null;
          const accountPct = hasPct ? Math.round(rawPct) : null;
          const level = !hasPct ? 'none' : (['ok', 'warn', 'danger'].includes(a.level) ? a.level : (accountPct <= 20 ? 'danger' : accountPct <= 35 ? 'warn' : 'ok'));
          const accountName = a.label || (a.is_active && q.active_account_label) || '账号 ' + (index + 1);
          const titleParts = [accountName + (a.is_active ? '（当前活跃）' : '')];
          if (a.remaining_text) titleParts.push('剩余 ' + a.remaining_text);
          const width = hasPct ? Math.min(100, Math.max(0, rawPct)) : 0;
          return '<div class="q-acc-chip' + (a.is_active ? ' is-active' : '') + ' lvl-' + level + '" title="' + esc(titleParts.join(' · ')) + '">'
            + '<div class="q-acc-head"><span class="q-acc-name">' + (a.is_active ? '<span class="q-acc-star" aria-hidden="true">★</span>' : '') + esc(accountName) + '</span>'
            + '<span class="q-acc-pct">' + (hasPct ? accountPct + '%' : '已就绪') + '</span></div>'
            + '<div class="q-acc-bar"><i style="width:' + width.toFixed(1) + '%"></i></div></div>';
        }).join('') + '</div>';
      } else {
        nameRow = '<div class="q-name" title="' + esc(q.name || serviceName) + '">' + esc(q.name || serviceName) + '</div>';
        subLine = [q.plan, q.account_masked, q.credits_text].filter(Boolean).join(' · ');
        const wins = (q.windows || []).map((w) => {
          const cls = w.level === 'danger' ? 'lvl-danger' : w.level === 'warn' ? 'lvl-warn' : '';
          const reset = resetText(w.reset_at);
          const windowPct = Number.isFinite(Number(w.remaining_pct)) ? Math.round(Number(w.remaining_pct)) : 0;
          const label = [String(w.label || '窗口'), windowPct + '%'].filter(Boolean).join(' ');
          // 无有效重置时间时不拼分隔符，避免窗口末尾留下孤立点号
          return '<span class="q-window ' + cls + '">' + esc(label) + (reset ? '<span class="q-window-reset"> · ' + esc(reset) + '</span>' : '') + '</span>';
        }).join('');
        windows = wins ? '<div class="q-windows">' + wins + '</div>' : '';
      }
      html += '<div class="quota-item' + (isPool ? ' is-pool' : '') + '">'
        + '<div class="q-ring-wrap">' + ringSvg(pct, 'md') + '<span class="q-num" style="color:' + ringColor(pct) + '">' + pct + '%</span></div>'
        + '<div class="q-info">' + nameRow
        + (subLine ? '<div class="q-sub">' + esc(subLine) + '</div>' : '')
        + windows + accounts
        + '</div></div>';
    }
    if (ready.length) {
      html += '<div class="quota-ready-section"><div class="quota-ready-title">已就绪 · 无周期限额</div><div class="quota-ready-list">'
        + ready.map((q) => {
          const name = serviceDisplayName(q.engine, q.name);
          const meta = q.source || q.plan || '已就绪';
          return '<span class="quota-ready-pill" title="' + esc(name + ' · ' + meta) + '"><i class="status-dot" aria-hidden="true"></i><b>' + esc(name) + '</b><span>' + esc(meta) + '</span></span>';
        }).join('') + '</div></div>';
    }
    wrap.innerHTML = html;
  }

  function renderAll() {
    const s = state.snapshot;
    // 轮询与 WS 都走这里：仅保存当前视图的独立滚动区，切视图时不串用旧位置。
    const view = state.view;
    const scrollPositions = [
      { view: 'board', elements: [$('#eventsWrap'), $('#quotaWrap')] },
      { view: 'orbit', elements: [$('#orbitHud'), $('#orbitTooltip')] },
    ].filter((group) => group.view === view)
      .reduce((all, group) => all.concat(group.elements), [])
      .filter((el) => el)
      .map((el) => ({ el, scrollTop: el.scrollTop }));
    try {
      renderKpis(s);
      renderJobs(s);
      renderRelays(s);
      renderEvents(s);
      renderAlerts(s);
      renderQuotas(s);
      renderHud(s);
    } finally {
      if (state.view === view) {
        scrollPositions.forEach(({ el, scrollTop }) => { el.scrollTop = scrollTop; });
      }
    }
  }

  /* ───────── 星盘实况条 ───────── */
  function renderHud(s) {
    const rings = $('#hudRings'), pills = $('#hudPills'), evBox = $('#hudEvents');
    if (!rings) return;
    const quotas = ((s && s.quotas) || [])
      .filter((q) => q && q.logged_in === true && quotaDisplayPct(q) != null)
      .sort((a, b) => quotaDisplayPct(a) - quotaDisplayPct(b))
      .slice(0, 4);
    rings.innerHTML = quotas.length ? quotas.map((q) => {
      const pct = Math.round(quotaDisplayPct(q));
      const name = serviceDisplayName(q.engine, q.name);
      const accs = loggedAccounts(q);
      let status;
      if (accs.length > 1) {
        const active = String(q.active_account_label || '').trim() || (accs.find((a) => a.is_active) || {}).label || '';
        const available = finiteNumber(q.pool_available_count);
        const suffix = active ? '活跃 ' + active : (available != null && available === accs.length ? '全池可用' : '');
        status = accs.length + ' 号池' + (suffix ? ' · ' + suffix : '');
      } else {
        status = '剩余额度 · ' + (q.plan || '周期窗口');
      }
      return '<div class="hud-ring">' + ringSvg(pct, 'sm')
        + '<div class="hud-ring-data"><div class="hud-ring-top"><span class="hud-ring-name">' + esc(name)
        + '</span><span class="hud-ring-remaining" style="color:' + ringColor(pct) + '">' + pct + '%</span></div>'
        + '<div class="hud-ring-status">' + esc(status) + '</div></div></div>';
    }).join('') : '<div class="hud-empty"><i class="status-dot" aria-hidden="true"></i>已就绪服务暂无周期限额</div>';
    const sum = (s && s.summary) || {};
    const orbitO = (s && s.orbit) || {};
    const core = orbitO.core || {};
    let pillHtml = '<span class="hud-pill">活跃 ' + (core.active_count != null ? core.active_count : (sum.running_threads || 0)) + '</span>'
      + '<span class="hud-pill">并行 ' + (sum.running_subagents || 0) + '</span>';
    if ((sum.total_alerts || 0) > 0) {
      pillHtml += '<span class="hud-pill is-alert"><i class="pulse-dot"></i>告警 ' + sum.total_alerts + '</span>';
    } else {
      pillHtml += '<span class="hud-pill">态势正常</span>';
    }
    if (pills) pills.innerHTML = pillHtml;
    const events = (s && s.recent_events) || [];
    if (evBox) {
      evBox.innerHTML = '<div class="hud-events-cap">最新实况</div>' + events.slice(0, 4).map((ev) => {
        const t = utc8Parts(ev.ts || Date.now());
        return '<div class="event-item"><span class="event-ts">' + esc(t.hms) + '</span><span class="event-title">' + esc(ev.title || eventKindName(ev.kind)) + '</span></div>';
      }).join('');
    }
  }

  /* ═══════════════════════════════════════════════════
     氛围星盘 Canvas 2D 精密动画
     ═══════════════════════════════════════════════════ */
  const orbit = (() => {
    const canvas = $('#orbitCanvas');
    const stage = $('#orbitStage');
    const tooltip = $('#orbitTooltip');
    if (!canvas || !stage) {
      return { start() {}, stop() {}, syncData() {}, applyTheme() {}, drawStaticIfIdle() {}, nodes: () => [], getSnapshot: () => ({ planets: [], satellites: [], streams: [] }) };
    }
    const ctx = canvas.getContext('2d');
    const TAU = Math.PI * 2;
    const MAX_PACKETS = 28, MAX_RIPPLES = 10, MAX_PLANETS = 6, MAX_SATELLITES = 96;
    const VIEW_MEMORY_KEY = 'tailai_monitor_last_view';
    let W = 0, H = 0, DPR = 1, rafId = 0, running = false;
    let data = null, snapshot = { planets: [], satellites: [], streams: [] };
    let nodes = [], planets = [], satellites = [], visibleSats = [], geo = null;
    let selectedId = null, hoverNd = null, tipNode = null, tipPlacementRaf = 0;
    let animTime = 0, lastFrame = 0, idleMode = true;
    const packets = [], ripples = [], seenStreams = new Map(), streamClock = new Map();
    const reduced = () => REDUCED_MOTION.matches;

    const PALETTES = {
      dark: {
        dial: 'rgba(151,177,211,0.16)', dialStrong: 'rgba(178,201,234,0.34)',
        ring: 'rgba(151,177,211,0.10)', ringMid: 'rgba(151,177,211,0.17)',
        text: '#eef4fc', textDim: '#9eacc1', faint: '#718198', disk: '#0d141f',
        dispatch: '#80c8ff', review: '#b39aff', rework: '#ffb45f', return: '#62dfae',
        failed: '#ff7f7f', relay: '#62d7df', alert: '#ffc45f', neutral: '#93a6bd'
      },
      light: {
        dial: 'rgba(30,48,72,0.15)', dialStrong: 'rgba(30,48,72,0.30)',
        ring: 'rgba(30,48,72,0.08)', ringMid: 'rgba(30,48,72,0.14)',
        text: '#101b2d', textDim: '#4b5e78', faint: '#6c7d94', disk: '#fbfdff',
        dispatch: '#166da8', review: '#7151bf', rework: '#a75b12', return: '#137c5a',
        failed: '#c33d4a', relay: '#087e8b', alert: '#9a650d', neutral: '#64778f'
      }
    };
    const BRAND = {
      dark: { agy: '#8dcfff', pi: '#e7bd6d', codex: '#6bd6b4', claude: '#df9b73', workbuddy: '#a99cf4', kimi: '#83b7ef', other: '#a9c3ce' },
      light: { agy: '#1674a8', pi: '#966515', codex: '#16775c', claude: '#a95d36', workbuddy: '#6551aa', kimi: '#2b639e', other: '#52707c' }
    };
    const STATE_NAMES = { busy: '执行中', reviewing: '盲审中', alert: '待处理', returning: '回传中', idle: '待命' };
    const STREAM_NAMES = { dispatch: '派单', review: '盲审验真', rework: '打回重做', return: '交卷回执', failed: '失败回执', relay: '跨会话接力', alert: '待确认' };
    let pal = PALETTES.dark, brands = BRAND.dark;
    function theme() { return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'; }
    function hash(s) { let h = 2166136261; s = String(s || ''); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967295; }
    function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
    function safeArray(v) { return Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []; }
    function engineKey(v) { return String(v || '').toLowerCase(); }
    function brandColor(engine) {
      const k = engineKey(engine);
      if (k.includes('agy') || k.includes('gemini') || k.includes('antigravity')) return brands.agy;
      if (k.includes('pi')) return brands.pi;
      if (k.includes('codex') || k.includes('gpt')) return brands.codex;
      if (k.includes('claude')) return brands.claude;
      if (k.includes('workbuddy')) return brands.workbuddy;
      if (k.includes('kimi')) return brands.kimi;
      return brands.other;
    }
    function shortLabel(p) {
      const known = { agy: 'AGY', pi: 'PI', codex: 'CX', claude: 'CL', workbuddy: 'WB', kimi: 'KI' };
      const k = engineKey(p.engine);
      if (p.short_label) return String(p.short_label).slice(0, 8);
      if (known[k]) return known[k];
      return String(p.label || k || 'CLI').slice(0, 4).toUpperCase();
    }
    function pidsEndpointOwner(id, ps, satOwners) {
      if (!id) return null;
      if (ps.some((p) => p.id === id)) return id;
      return satOwners.get(id) || null;
    }
    function normalize(snap) {
      const s = snap && typeof snap === 'object' ? snap : {};
      const rawOrbit = s.orbit && typeof s.orbit === 'object' ? s.orbit : {};
      let ps = safeArray(rawOrbit.planets);
      let ss = safeArray(rawOrbit.satellites);
      let fs = safeArray(rawOrbit.streams);
      if (!Array.isArray(rawOrbit.planets)) {
        // 旧快照兼容：由会话、子代理、额度和接力链合成同一星体模型。
        const workers = safeArray(rawOrbit.workers);
        const quotas = safeArray(s.quotas).filter((q) => q.logged_in !== false);
        const threads = safeArray(s.active_threads);
        const pmap = new Map(), smap = new Map(), threadPlanet = new Map();
        ps = []; ss = []; fs = [];
        const ensurePlanet = (engine, label) => {
          const key = engineKey(engine) || 'monitor';
          if (pmap.has(key)) return pmap.get(key);
          const q = quotas.find((x) => engineKey(x.engine) === key);
          const id = 'planet:' + key;
          const p = {
            id, engine: key, label: label || serviceDisplayName(engine, key), short_label: '',
            state: 'idle', active_threads: 0, running_subagents: 0, recent_returns: 0, alert_count: 0,
            quota_pct: q ? quotaDisplayPct(q) : null,
            quota_level: !q || quotaDisplayPct(q) == null ? 'none' : quotaDisplayPct(q) <= 20 ? 'low' : quotaDisplayPct(q) <= 35 ? 'warn' : 'ok',
            account_count: q ? loggedAccounts(q).length : 0, role_hint: '', models: []
          };
          pmap.set(key, p); ps.push(p); return p;
        };
        for (const q of quotas) ensurePlanet(q.engine, q.name);
        for (const t of threads) {
          const p = ensurePlanet(t.engine, serviceDisplayName(t.engine, ''));
          const id = 'sat:thread:' + (t.id || ss.length);
          const live = isLiveThread(t);
          smap.set(String(t.id), { id, kind: 'thread', planet_id: p.id, parent_planet_id: p.id, parent_sat_id: null, thread_id: t.id, run_id: '', label: cleanMonitorTitle(t.title, '会话'), engine: t.engine || p.engine, model: t.model || '', status: t.awaiting_input || t.needs_confirm ? 'waiting' : t.status || (live ? 'running' : 'idle'), task_kind: 'thread', round_index: 0, max_rounds: 0, is_rework: false, is_recent_terminal: !live && !!t.updated_at, alert: !!(t.awaiting_input || t.needs_confirm), tool_count: 0, changed_files_count: 0, elapsed_sec: t.elapsed_sec || 0, duration_ms: t.last_duration_ms || 0, activity_text: t.current_tool || '', created_at: t.created_at || 0, updated_at: t.updated_at || 0, finished_at: live ? null : t.updated_at });
          threadPlanet.set(String(t.id), p);
        }
        for (const wk of workers) {
          const parentId = String(wk.thread_id || '');
          const parent = ss.find((x) => String(x.thread_id) === parentId && x.kind === 'thread');
          const p = parent ? ps.find((x) => x.id === parent.planet_id) || ensurePlanet(wk.engine) : ensurePlanet(wk.engine);
          const isSub = wk.kind === 'subagent';
          const id = isSub ? 'sat:sub:' + (wk.id || ss.length) : 'sat:thread:' + (wk.thread_id || wk.id || ss.length);
          if (smap.has(id)) continue;
          const sat = { id, kind: isSub ? 'subagent' : 'thread', planet_id: p.id, parent_planet_id: p.id, parent_sat_id: parent ? parent.id : null, thread_id: wk.thread_id || '', run_id: '', label: wk.label || (isSub ? '子代理' : '会话'), engine: wk.engine || p.engine, model: '', status: wk.status || 'idle', task_kind: isSub ? 'subagent' : 'thread', round_index: 0, max_rounds: 0, is_rework: false, is_recent_terminal: /done|complete|finish/.test(String(wk.status || '')), alert: !!wk.alert, tool_count: 0, changed_files_count: 0, elapsed_sec: wk.elapsed_sec || 0, duration_ms: wk.last_duration_ms || 0, activity_text: wk.sublabel || '', created_at: wk.updated_at || 0, updated_at: wk.updated_at || 0, finished_at: null };
          smap.set(id, sat);
          if (parent && !parent.parent_sat_id) parent.parent_sat_id = parent.id;
        }
        for (const t of safeArray(s.active_threads)) for (const sub of safeArray(t.subagents)) {
          const parent = ss.find((x) => String(x.thread_id) === String(t.id) && x.kind === 'thread');
          if (!parent || ss.some((x) => x.id === 'sat:sub:' + sub.id)) continue;
          ss.push({ id: 'sat:sub:' + (sub.id || ss.length), kind: 'subagent', planet_id: parent.planet_id, parent_planet_id: parent.planet_id, parent_sat_id: parent.id, thread_id: t.id, run_id: '', label: sub.task_preview || '子代理', engine: t.engine, model: sub.model || '', status: sub.status || 'running', task_kind: 'subagent', round_index: sub.round_index || 0, max_rounds: sub.max_rounds || 0, is_rework: false, is_recent_terminal: /done|complete|finish/.test(String(sub.status || '')), alert: false, tool_count: 0, changed_files_count: 0, elapsed_sec: 0, duration_ms: sub.duration_ms || 0, activity_text: '', created_at: sub.updated_at || 0, updated_at: sub.updated_at || 0, finished_at: null });
        }
        ss = Array.from(smap.values()).concat(ss.filter((x) => !smap.has(x.id))).slice(0, MAX_SATELLITES);
        const active = (x) => x && /run|active|working/i.test(String(x.status || ''));
        for (const sat of ss) {
          const p = ps.find((x) => x.id === sat.planet_id) || ps[0];
          if (!p) continue;
          if (sat.kind !== 'thread') p.running_subagents++;
          else if (active(sat)) p.active_threads++;
          if (sat.alert) p.alert_count++;
          if (active(sat)) { p.state = 'busy'; fs.push({ id: 'legacy-dispatch:' + sat.id, from_id: p.id, to_id: sat.id, via_sat_id: sat.id, same_planet: true, kind: 'dispatch', label: '派单', active: true, ts: sat.updated_at || 0, thread_id: sat.thread_id || '', run_id: sat.run_id || '' }); }
        }
        for (const lk of safeArray(rawOrbit.relay_links)) {
          const fromSat = ss.find((x) => String(x.thread_id) === String(lk.from_id));
          const toSat = ss.find((x) => String(x.thread_id) === String(lk.to_id));
          const from = fromSat ? ps.find((p) => p.id === fromSat.planet_id) : ps.find((p) => p.id === lk.from_planet_id);
          const to = toSat ? ps.find((p) => p.id === toSat.planet_id) : ps.find((p) => p.id === lk.to_planet_id);
          if (from && to) fs.push({ id: 'legacy-relay:' + (lk.id || fs.length), from_id: from.id, to_id: to.id, via_sat_id: null, same_planet: from.id === to.id, kind: 'relay', label: lk.status || '接力', active: !/wait|pend/i.test(String(lk.status || '')), ts: lk.updated_at || Date.now(), thread_id: lk.from_id || '', run_id: '' });
        }
        for (const a of safeArray(s.alerts)) {
          const sat = ss.find((x) => String(x.thread_id) === String(a.thread_id));
          const p = sat ? ps.find((x) => x.id === sat.planet_id) : ps.find((x) => x.state !== 'idle' || x.active_threads > 0 || x.running_subagents > 0) || ps[0];
          if (p) fs.push({ id: 'legacy-alert:' + (a.id || fs.length), from_id: sat ? sat.id : p.id, to_id: sat ? p.id : p.id, via_sat_id: sat ? sat.id : null, same_planet: true, kind: 'alert', label: a.title || '待确认', active: true, ts: a.created_at || Date.now(), thread_id: a.thread_id || '', run_id: '' });
        }
        for (const p of ps) if (p.state === 'busy') p.state = 'busy';
        if (!ps.length) ps.push({ id: 'planet:monitor', engine: 'monitor', label: '监工星枢', short_label: 'MON', state: 'idle', active_threads: 0, running_subagents: 0, recent_returns: 0, alert_count: 0, quota_pct: null, quota_level: 'none', account_count: 0, role_hint: '等待 CLI 接入', models: [] });
      }
      const used = new Set();
      ps = ps.slice(0, MAX_PLANETS).map((p, i) => {
        let id = String(p.id || 'planet:' + i);
        while (used.has(id)) id += ':' + i;
        used.add(id);
        return { ...p, id, engine: String(p.engine || 'cli'), label: String(p.label || serviceDisplayName(p.engine, 'CLI')), state: STATE_NAMES[p.state] ? p.state : 'idle', quota_pct: finiteNumber(p.quota_pct) == null ? null : clamp(Number(p.quota_pct), 0, 100) };
      });
      // 只让真正有工作的主星上场；纯待命 CLI 不占画布、也不生成无意义光流。
      const streamEndpoints = new Set(fs.flatMap((f) => [f && f.from_id, f && f.to_id]));
      const satOwners = new Map(ss.map((s) => [String(s.id), s.planet_id]));
      const endpointOwners = new Set([...streamEndpoints].map((id) => pidsEndpointOwner(id, ps, satOwners)));
      ps = ps.filter((p) => p.state !== 'idle' || Number(p.active_threads) > 0 || Number(p.running_subagents) > 0
        || Number(p.recent_returns) > 0 || Number(p.alert_count) > 0 || endpointOwners.has(p.id));
      const pids = new Set(ps.map((p) => p.id));
      ss = ss.slice(0, MAX_SATELLITES).map((x, i) => ({ ...x, id: String(x.id || 'sat:' + i), planet_id: pids.has(x.planet_id) ? x.planet_id : ps[0]?.id, parent_planet_id: pids.has(x.parent_planet_id) ? x.parent_planet_id : ps[0]?.id, label: x.kind === 'thread' ? cleanMonitorTitle(x.label, '会话') : x.label }));
      ss = ss.filter((s) => pids.has(s.planet_id) && (isActiveStatus(s.status) || recentTerminal(s) || s.alert || streamEndpoints.has(s.id)));
      const sids = new Set(ss.map((x) => x.id));
      fs = fs.filter((f) => f && (pids.has(f.from_id) || sids.has(f.from_id)) && (pids.has(f.to_id) || sids.has(f.to_id))).slice(0, 128);
      if (!ps.length) ps.push({ id: 'planet:quiet', engine: 'quiet', label: '当前无活跃任务', short_label: '静', sublabel: '待命中', state: 'idle', active_threads: 0, running_subagents: 0, recent_returns: 0, alert_count: 0, quota_pct: null, quota_level: 'none', account_count: 0, isEmptyPlaceholder: true });
      return { planets: ps, satellites: ss, streams: fs };
    }

    function resize() {
      const rect = stage.getBoundingClientRect();
      if (stage.hidden || document.hidden || !stage.offsetParent || rect.width < 80 || rect.height < 80) {
        W = 0; H = 0; canvas.width = 1; canvas.height = 1; return false;
      }
      W = Math.round(rect.width); H = Math.round(rect.height); DPR = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
      return true;
    }
    function applyTheme() { const t = theme(); pal = PALETTES[t]; brands = BRAND[t]; }
    function quotaColor(p) {
      if (p.quota_pct == null) return pal.neutral;
      if (p.quota_level === 'low' || p.quota_pct <= 20) return pal.failed;
      if (p.quota_level === 'warn' || p.quota_pct <= 35) return pal.alert;
      return pal.return;
    }
    function isActiveStatus(st) { return /run|active|working|busy|review|return/i.test(String(st || '')); }
    function recentTerminal(s) { return !!s.is_recent_terminal; }
    function related(a, b) {
      if (!a || !b || a === b) return a === b;
      if (a.kind !== 'planet' && (a.parent_planet_id === b.id || a.parent_sat_id === b.id)) return true;
      if (b.kind !== 'planet' && (b.parent_planet_id === a.id || b.parent_sat_id === a.id)) return true;
      return snapshot.streams.some((f) => (f.from_id === a.id && f.to_id === b.id) || (f.to_id === a.id && f.from_id === b.id));
    }
    function relatedIds(a, b) {
      return related(nodes.find((n) => n.id === a), nodes.find((n) => n.id === b));
    }
    function nodeAlpha(nd) { return selectedId && !related(nd, nodes.find((x) => x.id === selectedId)) ? 0.24 : 1; }

    function layout() {
      const narrow = W < 560;
      const base = Math.max(50, Math.min(W * 0.43, H * 0.37));
      const cx = W / 2, cy = H / 2 - (narrow ? 6 : 2);
      geo = { cx, cy, base, narrow, rx: base, ry: base * 0.76 };
      planets = snapshot.planets.map((p, i, arr) => {
        const n = arr.length;
        let x = cx, y = cy, orbitR = 0, angle = 0;
        if (n === 2) {
          angle = i * Math.PI;
          orbitR = base * 0.52;
          x = cx + Math.cos(angle) * orbitR; y = cy + Math.sin(angle) * orbitR;
        } else if (n > 2) {
          angle = -Math.PI / 2 + (i / n) * TAU;
          orbitR = base * 0.78;
          x = cx + Math.cos(angle) * orbitR; y = cy + Math.sin(angle) * orbitR * 0.72;
        }
        const busy = p.state !== 'idle' || p.active_threads > 0 || p.running_subagents > 0;
        return { ...p, kind: 'planet', label: p.label || serviceDisplayName(p.engine, 'CLI'), x, y, orbitR, phase: angle, r: clamp(Math.min(W, H) * (n > 4 ? 0.037 : 0.046), 18, 29), color: brandColor(p.engine), active: busy };
      });
      const pmap = new Map(planets.map((p) => [p.id, p]));
      const linkedSatIds = new Set(snapshot.streams.filter((f) => f && f.active).flatMap((f) => [f.from_id, f.to_id]));
      visibleSats = [];
      for (const p of planets) {
        const all = snapshot.satellites.filter((s) => s.planet_id === p.id);
        const limit = narrow ? 3 : 4;
        const ranked = all.slice().sort((a, b) => {
          // 活跃光流端点（尤其近 60 秒回执与同 CLI 自派）必须保持可见，不能被普通卫星聚合挤出画布。
          const score = (s) => (s.alert ? 8 : 0) + (linkedSatIds.has(s.id) ? 6 : 0) + (isActiveStatus(s.status) ? 2 : 0) + (!recentTerminal(s) ? 1 : 0);
          return score(b) - score(a) || hash(a.id) - hash(b.id);
        });
        const shown = ranked.slice(0, limit), rest = ranked.slice(limit);
        p.allSats = all; p.hiddenSats = rest;
        shown.forEach((s, i) => {
          // 卫星只分布在主星上方与左右安全弧，避开正下方 55°–125° 的标题/副标题扇区。
          const safeStart = -215 * Math.PI / 180, safeSpan = 250 * Math.PI / 180;
          const slot = safeSpan / Math.max(1, shown.length);
          const a = safeStart + (i + 0.5) * slot;
          const rr = p.r + (narrow ? 26 : 30) + (i % 2) * 6;
          visibleSats.push({ ...s, kind: 'satellite', entity_kind: s.kind, label: String(s.label || s.id), parent: p, x: p.x + Math.cos(a) * rr, y: p.y + Math.sin(a) * rr * 0.82, r: s.kind === 'thread' ? 4.2 : 3.6, color: s.kind === 'thread' ? pal.text : brandColor(s.engine || p.engine) });
        });
        if (rest.length) {
          // 聚合点固定右上安全角，绝不公转穿过主星下方文字区。
          const a = -38 * Math.PI / 180, rr = p.r + 34;
          visibleSats.push({ id: 'aggregate:' + p.id, kind: 'aggregate', label: '+' + rest.length, planet_id: p.id, parent: p, parent_sat_id: p.id, count: rest.length, x: p.x + Math.cos(a) * rr, y: p.y + Math.sin(a) * rr * 0.82, r: 7.5, color: pal.textDim, status: 'idle' });
        }
      }
      nodes = planets.concat(visibleSats);
      return pmap;
    }

    function curveFor(f, pmap, nmap) {
      const from = pmap.get(f.from_id) || nmap.get(f.from_id);
      const to = pmap.get(f.to_id) || nmap.get(f.to_id);
      if (!from || !to) return null;
      const fp = pmap.get(from.planet_id || from.id) || from;
      const tp = pmap.get(to.planet_id || to.id) || to;
      const same = !!f.same_planet || fp.id === tp.id;
      const vx = to.x - from.x, vy = to.y - from.y, len = Math.hypot(vx, vy) || 1;
      // 使用规范化（小编号 → 大编号）弦法线，再按流向取正反侧。
      // 若直接用法线乘以流向符号，反向曲线的两个符号会相消，导致往返重叠。
      const forward = String(f.from_id) < String(f.to_id);
      const nx = (forward ? vy : -vy) / len, ny = (forward ? -vx : vx) / len;
      const side = forward ? 1 : -1;
      const bend = same ? clamp(len * 0.24, 10, 23) : clamp(len * 0.17, 24, Math.min(W, H) * 0.15);
      return { stream: f, from, to, same, side, x0: from.x, y0: from.y, x1: to.x, y1: to.y, cx: (from.x + to.x) / 2 + nx * bend * side, cy: (from.y + to.y) / 2 + ny * bend * side, color: pal[f.kind] || pal.neutral };
    }
    function curves(pmap) {
      const nmap = new Map(nodes.map((n) => [n.id, n]));
      return snapshot.streams.map((f) => curveFor(f, pmap, nmap)).filter(Boolean);
    }
    function quad(c, u) {
      const v = 1 - u;
      return { x: v * v * c.x0 + 2 * v * u * c.cx + u * u * c.x1, y: v * v * c.y0 + 2 * v * u * c.cy + u * u * c.y1 };
    }
    function spawnPacket(c, now, burst) {
      if (packets.length >= MAX_PACKETS) packets.shift();
      // 只保存流标识与进度；曲线坐标必须随每帧星体位置重新解析。
      packets.push({ streamId: c.stream.id, t0: now, dur: 2000 + hash(c.stream.id) * 200, burst });
    }
    function syncEvents(now, all) {
      const current = new Set();
      for (const c of all) {
        const f = c.stream, key = String(f.id) + '|' + String(f.ts == null ? '' : f.ts);
        current.add(key);
        if (!seenStreams.has(key)) {
          seenStreams.set(key, now);
          if (seenStreams.size > 512) { const first = seenStreams.keys().next().value; seenStreams.delete(first); }
          // 首次连接不补放历史首发；仅快照增量触发高能包。
          if (seenStreams.size > 1 && ['dispatch', 'rework', 'return', 'failed'].includes(f.kind)) spawnPacket(c, now, true);
        }
      }
      for (const key of seenStreams.keys()) if (!current.has(key) && now - seenStreams.get(key) > 120000) seenStreams.delete(key);
    }
    function stepEffects(dt, all, now) {
      const curveMap = new Map(all.map((c) => [c.stream.id, c]));
      for (let i = packets.length - 1; i >= 0; i--) {
        const p = packets[i], c = curveMap.get(p.streamId);
        // 流已退出快照时回收光包，绝不继续沿过期曲线飞行。
        if (!c) { packets.splice(i, 1); continue; }
        if (p.t0 > now) continue;
        if (now - p.t0 >= p.dur) {
          if (!p.arrived) {
            p.arrived = true;
            if (['return', 'failed', 'dispatch', 'rework'].includes(c.stream.kind) && ripples.length < MAX_RIPPLES) ripples.push({ x: c.to.x, y: c.to.y, t0: now, color: c.color });
          }
          packets.splice(i, 1);
        }
      }
      for (let i = ripples.length - 1; i >= 0; i--) if (now - ripples[i].t0 > 1400) ripples.splice(i, 1);
      for (const c of all) {
        if (!c.stream.active) continue;
        const id = c.stream.id;
        const last = streamClock.get(id) || 0;
        const period = 1900 + hash(id) * 300;
        if (now - last >= period && packets.length < MAX_PACKETS) {
          streamClock.set(id, now); spawnPacket(c, now, false);
        }
      }
      if (packets.length > MAX_PACKETS) packets.splice(0, packets.length - MAX_PACKETS);
      if (ripples.length > MAX_RIPPLES) ripples.splice(0, ripples.length - MAX_RIPPLES);
      if (!dt) for (const k of streamClock.keys()) if (!snapshot.streams.some((f) => f.id === k)) streamClock.delete(k);
    }

    function drawDial() {
      // 一条呼吸留白中的参考微轨；不再绘制刻度、轴线或多层圆环。
      const { cx, cy, base } = geo;
      ctx.save(); ctx.translate(cx, cy); ctx.lineWidth = 1; ctx.globalAlpha = 0.14;
      ctx.strokeStyle = pal.dial;
      ctx.beginPath(); ctx.ellipse(0, 0, base * (planets.length >= 2 ? 0.86 : 0.38), base * (planets.length >= 2 ? 0.64 : 0.30), 0, 0, TAU); ctx.stroke();
      ctx.restore();
    }
    function drawStream(c, now) {
      const active = !!c.stream.active;
      const waiting = c.stream.kind === 'relay' && /wait|pend/i.test(String(c.stream.label || ''));
      const rel = selectedId && !relatedIds(c.stream.from_id, c.stream.to_id);
      ctx.save(); ctx.globalAlpha = (rel ? 0.18 : 1) * (active ? 0.66 : 0.28);
      ctx.strokeStyle = c.color; ctx.lineWidth = active ? 1.35 : 1;
      ctx.setLineDash(waiting ? [3, 7] : c.stream.kind === 'review' ? [5, 4] : []);
      ctx.beginPath(); ctx.moveTo(c.x0, c.y0); ctx.quadraticCurveTo(c.cx, c.cy, c.x1, c.y1); ctx.stroke();
      ctx.setLineDash([]);
      if (reduced()) {
        const p = quad(c, 0.56), q = quad(c, 0.60), ang = Math.atan2(q.y - p.y, q.x - p.x);
        ctx.translate(p.x, p.y); ctx.rotate(ang); ctx.globalAlpha = 0.95;
        ctx.fillStyle = c.color; ctx.beginPath(); ctx.moveTo(5, 0); ctx.lineTo(-4, -3.5); ctx.lineTo(-4, 3.5); ctx.closePath(); ctx.fill();
        ctx.beginPath(); ctx.arc(10, 0, 1.8, 0, TAU); ctx.fill();
      }
      ctx.restore();
    }
    function drawEffects(now, curveMap) {
      for (const p of packets) {
        if (p.t0 > now) continue;
        const c = curveMap.get(p.streamId);
        if (!c) continue;
        const linked = !selectedId || relatedIds(c.stream.from_id, c.stream.to_id);
        if (!linked) continue;
        const u = clamp((now - p.t0) / p.dur, 0, 1), pt = quad(c, u);
        const tail = quad(c, Math.max(0, u - (p.burst ? 0.13 : 0.09)));
        const grad = ctx.createLinearGradient(tail.x, tail.y, pt.x, pt.y);
        grad.addColorStop(0, 'rgba(255,255,255,0)'); grad.addColorStop(1, c.color);
        ctx.save(); ctx.strokeStyle = grad; ctx.lineWidth = p.burst ? 3 : 2; ctx.lineCap = 'round';
        ctx.beginPath(); ctx.moveTo(tail.x, tail.y); ctx.lineTo(pt.x, pt.y); ctx.stroke();
        ctx.fillStyle = pal.disk; ctx.strokeStyle = c.color; ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.arc(pt.x, pt.y, p.burst ? 4 : 2.8, 0, TAU); ctx.fill(); ctx.stroke(); ctx.restore();
      }
      for (const r of ripples) {
        const k = (now - r.t0) / 1400;
        ctx.save(); ctx.globalAlpha = (1 - k) * (1 - k) * 0.36; ctx.strokeStyle = r.color; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.arc(r.x, r.y, 5 + k * 21, 0, TAU); ctx.stroke(); ctx.restore();
      }
    }
    function drawPlanet(p, now) {
      const selected = selectedId === p.id;
      const alpha = nodeAlpha(p);
      const quota = p.quota_pct;
      const quiet = !!p.isEmptyPlaceholder;
      const breath = quiet ? 0 : 0.5 + Math.sin(now / 3600 * TAU) * 0.5;
      ctx.save(); ctx.globalAlpha = alpha;
      if (p.active && !quiet) {
        const halo = ctx.createRadialGradient(p.x, p.y, p.r * 0.88, p.x, p.y, p.r + 8 + breath * 4);
        halo.addColorStop(0, p.color + '00'); halo.addColorStop(0.68, p.color + '18'); halo.addColorStop(1, p.color + '00');
        ctx.globalAlpha = alpha * (0.34 + breath * 0.30); ctx.fillStyle = halo;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r + 8 + breath * 4, 0, TAU); ctx.fill();
      } else if (quiet || p.state === 'alert' || p.alert_count > 0) {
        const k = (now / 3600) % 1;
        ctx.globalAlpha = alpha * (quiet ? 0.10 : (1 - k) * 0.30); ctx.strokeStyle = quiet ? pal.faint : pal.alert; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r + 7 + k * (quiet ? 4 : 17), 0, TAU); ctx.stroke();
      }
      const ambient = ctx.createRadialGradient(p.x, p.y, p.r * 0.5, p.x, p.y, p.r * 1.75);
      ambient.addColorStop(0, p.color + (quiet ? '0d' : '20')); ambient.addColorStop(1, p.color + '00');
      ctx.globalAlpha = alpha * (quiet ? 0.65 : 0.9); ctx.fillStyle = ambient;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r * 1.75, 0, TAU); ctx.fill();
      const disk = ctx.createRadialGradient(p.x - p.r * 0.28, p.y - p.r * 0.32, p.r * 0.08, p.x, p.y, p.r);
      disk.addColorStop(0, quiet ? pal.disk : p.color + '24'); disk.addColorStop(0.62, pal.disk); disk.addColorStop(1, p.color + (quiet ? '0d' : '29'));
      ctx.globalAlpha = alpha * (quiet ? 0.82 : 0.96); ctx.fillStyle = disk;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, TAU); ctx.fill();
      ctx.strokeStyle = selected ? pal.text : p.color; ctx.lineWidth = selected ? 1.4 : 0.9;
      ctx.globalAlpha = alpha * (selected ? 0.8 : quiet ? 0.26 : 0.48); ctx.stroke();
      if (quota != null && !quiet) {
        ctx.lineCap = 'round'; ctx.lineWidth = 1.8; ctx.strokeStyle = pal.faint; ctx.globalAlpha = alpha * 0.12;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r + 5, 0, TAU); ctx.stroke();
        ctx.strokeStyle = quotaColor(p); ctx.globalAlpha = alpha * 0.72;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r + 5, -Math.PI / 2, -Math.PI / 2 + TAU * quota / 100); ctx.stroke();
      }
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.globalAlpha = alpha * (quiet ? 0.56 : 0.92);
      ctx.fillStyle = quiet ? pal.faint : p.color;
      ctx.font = '600 ' + Math.max(10, p.r * 0.43) + 'px -apple-system, "Segoe UI", sans-serif'; ctx.fillText(shortLabel(p), p.x, p.y - 1);
      ctx.textBaseline = 'alphabetic'; ctx.fillStyle = quiet ? pal.textDim : pal.text;
      ctx.font = '500 ' + (geo.narrow ? 10 : 11) + 'px -apple-system, "PingFang SC", sans-serif';
      const name = geo.narrow && !quiet ? shortLabel(p) : String(p.label);
      ctx.fillText(name, p.x, p.y + p.r + (quiet ? 26 : 28));
      const meta = [];
      if (p.running_subagents) meta.push(p.running_subagents + ' 子代理');
      else if (p.active_threads) meta.push(p.active_threads + ' 会话');
      if (p.alert_count) meta.push(p.alert_count + ' 告警');
      if (quota != null) meta.push('余 ' + Math.round(quota) + '%');
      else if (!p.running_subagents && !p.active_threads && p.recent_returns) meta.push('已就绪');
      if (meta.length) {
        ctx.fillStyle = pal.textDim; ctx.globalAlpha = alpha * 0.72;
        ctx.font = '400 9px -apple-system, "PingFang SC", sans-serif'; ctx.fillText(meta.join(' · '), p.x, p.y + p.r + 41);
      } else if (quiet) {
        ctx.fillStyle = pal.faint; ctx.globalAlpha = alpha * 0.58;
        ctx.font = '400 9px -apple-system, "PingFang SC", sans-serif'; ctx.fillText(p.sublabel, p.x, p.y + p.r + 40);
      }
      ctx.restore();
    }
    function drawSatellite(s, now) {
      const p = s.parent;
      if (!p || p.isEmptyPlaceholder) return;
      const entityKind = s.entity_kind || s.kind;
      ctx.save(); ctx.globalAlpha = nodeAlpha(s);
      if (entityKind === 'aggregate') {
        ctx.fillStyle = pal.disk; ctx.strokeStyle = pal.textDim; ctx.lineWidth = 0.8; ctx.globalAlpha *= 0.55;
        ctx.beginPath(); ctx.roundRect(s.x - s.r, s.y - s.r, s.r * 2, s.r * 1.6, 5); ctx.fill(); ctx.stroke();
        ctx.fillStyle = pal.textDim; ctx.globalAlpha = nodeAlpha(s) * 0.76;
        ctx.font = '500 8px -apple-system, "Segoe UI", sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(s.label, s.x, s.y + 0.5); ctx.restore(); return;
      }
      ctx.globalAlpha = nodeAlpha(s) * (s.is_recent_terminal ? 0.38 : 0.88);
      ctx.strokeStyle = s.alert ? pal.alert : s.color; ctx.fillStyle = entityKind === 'thread' ? pal.disk : s.color;
      ctx.lineWidth = entityKind === 'thread' ? 1 : 0.8;
      if (entityKind !== 'thread') { ctx.shadowColor = s.color; ctx.shadowBlur = 5; }
      ctx.beginPath(); ctx.arc(s.x, s.y, s.r, 0, TAU); ctx.fill(); ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.restore();
    }
    function draw(now) {
      if (W < 80 || H < 80) return;
      // animTime 的单位永远是秒：rAF 时间戳为毫秒，必须显式换算，避免千倍转速。
      const dtMs = reduced() ? 0 : Math.min(80, Math.max(0, now - lastFrame));
      const dtSec = dtMs / 1000;
      lastFrame = now;
      animTime += dtSec;
      idleMode = !planets.some((p) => p.active || p.state === 'alert') && !satellites.some((s) => isActiveStatus(s.status));
      const pmap = layout();
      const all = curves(pmap);
      if (!reduced()) { syncEvents(now, all); stepEffects(dtSec, all, now); }
      ctx.clearRect(0, 0, W, H); drawDial();
      all.forEach((c) => drawStream(c, reduced() ? 0 : now));
      if (!reduced()) drawEffects(now, new Map(all.map((c) => [c.stream.id, c])));
      // 每颗有可见卫星的主星只绘一圈微轨，避免多卫星叠加透明度。
      planets.forEach((p) => {
        if (p.isEmptyPlaceholder || !visibleSats.some((s) => s.parent === p)) return;
        ctx.save(); ctx.strokeStyle = pal.dial; ctx.lineWidth = 0.8; ctx.globalAlpha = nodeAlpha(p) * 0.12;
        ctx.beginPath(); ctx.ellipse(p.x, p.y, p.r + 30, (p.r + 30) * 0.82, 0, 0, TAU); ctx.stroke(); ctx.restore();
      });
      visibleSats.forEach((s) => drawSatellite(s, reduced() ? 0 : now));
      planets.forEach((p) => drawPlanet(p, reduced() ? 0 : now));
      if (tipNode) positionTip(tipNode);
    }
    function frame(now) {
      if (!running || document.hidden || state.view !== 'orbit' || reduced()) { running = false; rafId = 0; return; }
      draw(now); rafId = requestAnimationFrame(frame);
    }
    function start() {
      if (document.hidden || state.view !== 'orbit') return;
      if (!resize()) return;
      if (reduced()) { running = false; if (rafId) cancelAnimationFrame(rafId); rafId = 0; draw(performance.now()); return; }
      if (running) return;
      running = true; lastFrame = performance.now(); rafId = requestAnimationFrame(frame);
    }
    function stop() { running = false; if (rafId) cancelAnimationFrame(rafId); rafId = 0; }
    function pause() { stop(); }
    function drawStatic() { if (resize()) draw(performance.now()); }
    function syncData(snap) {
      data = snap;
      try { snapshot = normalize(snap); } catch (_) { snapshot = { planets: [{ id: 'planet:monitor', engine: 'monitor', label: '监工星枢', short_label: 'MON', state: 'idle', quota_pct: null, quota_level: 'none', account_count: 0 }], satellites: [], streams: [] }; }
      const summary = $('#orbitSummary');
      if (summary) summary.textContent = snapshot.planets.length + ' 颗 CLI 主星，' + snapshot.satellites.length + ' 颗会话与子代理卫星，' + snapshot.streams.filter((f) => f.active).length + ' 条活跃光流。';
      if (state.view === 'orbit' && !document.hidden) {
        if (reduced()) drawStatic(); else if (!running) start();
        if (tipNode) { const nd = nodes.find((n) => n.id === tipNode.id); if (nd) showTip(nd, nd.x, nd.y); else hideTip(); }
      }
    }

    function hitTest(px, py) {
      let best = null, bestD = Infinity;
      for (const nd of nodes) {
        const rad = Math.max(nd.r + (nd.kind === 'planet' ? 12 : 8), 16);
        const d = (nd.x - px) ** 2 + (nd.y - py) ** 2;
        if (d <= rad * rad && d < bestD) { best = nd; bestD = d; }
      }
      return best;
    }
    function threadRows(s) {
      const p = planets.find((x) => x.id === s.planet_id);
      const all = p ? p.allSats || [] : [];
      if (!all.length) return '<div class="tt-row"><span>会话</span><b>暂无环绕任务</b></div>';
      return all.slice(0, 10).map((x) => {
        const label = x.kind === 'thread' ? cleanMonitorTitle(x.label, '会话') : String(x.label || '');
        return '<div class="tt-row"><span>' + esc(x.kind === 'thread' ? '会话' : x.kind === 'review_subagent' ? '盲审子代理' : '子代理') + '</span><b title="' + esc(label) + '">' + esc(label.slice(0, 18)) + ' · ' + esc(statusDisplayName(x.status)) + '</b></div>';
      }).join('')
        + (all.length > 10 ? '<div class="tt-row"><span>其余</span><b>+' + (all.length - 10) + '</b></div>' : '');
    }
    function streamRows(s) {
      const list = snapshot.streams.filter((f) => f.from_id === s.id || f.to_id === s.id).slice(-5).reverse();
      if (!list.length) return '<div class="tt-row"><span>光流</span><b>暂无收发</b></div>';
      const name = (id) => { const n = nodes.find((x) => x.id === id); return n ? shortLabel(n.parent || n) : '未知节点'; };
      return list.map((f) => '<div class="tt-row"><span>' + esc(STREAM_NAMES[f.kind] || f.kind) + '</span><b>' + (f.from_id === s.id ? '发出 → ' : '← 来自 ') + esc(name(f.from_id === s.id ? f.to_id : f.from_id)) + '</b></div>').join('');
    }
    function showTip(nd, px, py) {
      if (!tooltip || !nd) return;
      let body = '';
      if (nd.kind === 'planet') {
        body = '<div class="tt-section">态势</div><div class="tt-row"><span>状态</span><b>' + esc(STATE_NAMES[nd.state] || '待命') + '</b></div>'
          + '<div class="tt-row"><span>全池剩余</span><b>' + (nd.quota_pct == null ? '暂无周期额度' : Math.round(nd.quota_pct) + '%') + '</b></div>'
          + '<div class="tt-row"><span>账号池</span><b>' + Math.max(0, Number(nd.account_count) || 0) + ' 个账号</b></div>'
          + '<div class="tt-row"><span>活跃 / 子代理</span><b>' + Math.max(0, Number(nd.active_threads) || 0) + ' / ' + Math.max(0, Number(nd.running_subagents) || 0) + '</b></div>'
          + '<div class="tt-section">会话与子代理' + (nd.hiddenSats && nd.hiddenSats.length ? ' · 聚合 ' + nd.hiddenSats.length + ' 颗' : '') + '</div>' + threadRows(nd)
          + '<div class="tt-section">最近收发</div>' + streamRows(nd);
      } else {
        const running = isActiveStatus(nd.status);
        const elapsed = running ? fmtSec(nd.elapsed_sec) : durationText(nd.duration_ms) || '—';
        const rounds = nd.max_rounds ? (nd.round_index || 0) + ' / ' + nd.max_rounds : (nd.round_index ? 'R' + nd.round_index : '—');
        body = '<div class="tt-row"><span>归属主星</span><b>' + esc(nd.parent ? nd.parent.label : serviceDisplayName(nd.engine, 'CLI')) + '</b></div>'
          + '<div class="tt-row"><span>状态</span><b>' + esc(statusDisplayName(nd.status)) + '</b></div>'
          + '<div class="tt-row"><span>任务摘要</span><b title="' + esc(nd.activity_text || nd.label || '') + '">' + esc(String(nd.activity_text || nd.label || '—').slice(0, 24)) + '</b></div>'
          + '<div class="tt-row"><span>轮次</span><b>' + esc(rounds) + (nd.is_rework ? ' · 重做' : '') + '</b></div>'
          + '<div class="tt-row"><span>工具 / 变更文件</span><b>' + Math.max(0, Number(nd.tool_count) || 0) + ' / ' + Math.max(0, Number(nd.changed_files_count) || 0) + '</b></div>'
          + '<div class="tt-row"><span>' + (running ? '运行耗时' : '耗时') + '</span><b>' + esc(elapsed) + '</b></div>'
          + '<div class="tt-row"><span>主星额度</span><b>' + (nd.parent && nd.parent.quota_pct != null ? Math.round(nd.parent.quota_pct) + '%' : '暂无周期额度') + '</b></div>'
          + '<div class="tt-section">最近收发</div>' + streamRows(nd);
      }
      const link = nd.thread_id ? '<a class="tt-link" href="/#thread=' + encodeURIComponent(nd.thread_id) + '" target="_blank" rel="noopener noreferrer">在主工作台查看</a>' : '';
      tooltip.innerHTML = '<h4>' + esc(nd.kind === 'aggregate' ? nd.parent.label + ' · 聚合卫星' : nd.label || nd.id) + '</h4>' + body + link;
      tooltip.hidden = false; tipNode = nd; positionTip(nd);
    }
    function positionTip(nd) {
      if (!tooltip || tooltip.hidden) return;
      const sr = stage.getBoundingClientRect();
      const tw = tooltip.offsetWidth || 250, th = tooltip.offsetHeight || 140;
      let tx = nd.x + 18, ty = nd.y + 14;
      if (tx + tw > sr.width - 8) tx = nd.x - tw - 18;
      if (ty + th > sr.height - 8) ty = nd.y - th - 14;
      tooltip.style.left = clamp(tx, 8, Math.max(8, sr.width - tw - 8)) + 'px';
      tooltip.style.top = clamp(ty, 8, Math.max(8, sr.height - th - 8)) + 'px';
      // 浮卡内容可能在首次测量后完成换行/滚动区布局；按真实边界逐帧收敛到舞台内。
      if (!tipPlacementRaf) {
        const correct = (attempt) => {
          tipPlacementRaf = 0;
          if (!tooltip || tooltip.hidden || !tipNode) return;
          const stageRect = stage.getBoundingClientRect(), tipRect = tooltip.getBoundingClientRect();
          let dx = 0, dy = 0;
          if (tipRect.right > stageRect.right - 8) dx = stageRect.right - 8 - tipRect.right;
          else if (tipRect.left < stageRect.left + 8) dx = stageRect.left + 8 - tipRect.left;
          if (tipRect.bottom > stageRect.bottom - 8) dy = stageRect.bottom - 8 - tipRect.bottom;
          else if (tipRect.top < stageRect.top + 8) dy = stageRect.top + 8 - tipRect.top;
          if (dx || dy) {
            tooltip.style.left = (parseFloat(tooltip.style.left || '0') + dx) + 'px';
            tooltip.style.top = (parseFloat(tooltip.style.top || '0') + dy) + 'px';
            if (attempt < 3) tipPlacementRaf = requestAnimationFrame(() => correct(attempt + 1));
          }
        };
        tipPlacementRaf = requestAnimationFrame(() => correct(0));
      }
    }
    function hideTip() { if (tooltip) { tooltip.hidden = true; tooltip.innerHTML = ''; } tipNode = null; if (tipPlacementRaf) cancelAnimationFrame(tipPlacementRaf); tipPlacementRaf = 0; }
    function onPoint(ev) {
      const rect = canvas.getBoundingClientRect(), nd = hitTest(ev.clientX - rect.left, ev.clientY - rect.top);
      hoverNd = nd;
      if (nd) showTip(nd, nd.x, nd.y); else if (!selectedId) hideTip();
      canvas.style.cursor = nd ? 'pointer' : 'default';
    }
    function onClick(ev) {
      const rect = canvas.getBoundingClientRect(), nd = hitTest(ev.clientX - rect.left, ev.clientY - rect.top);
      if (!nd) {
        selectedId = null; hoverNd = null; hideTip();
        if (reduced()) drawStatic();
        return;
      }
      selectedId = selectedId === nd.id ? null : nd.id;
      showTip(nd, nd.x, nd.y);
      if (reduced()) drawStatic();
    }
    canvas.addEventListener('mousemove', onPoint);
    canvas.addEventListener('mouseleave', () => { hoverNd = null; canvas.style.cursor = 'default'; if (!selectedId) hideTip(); else { const nd = nodes.find((n) => n.id === selectedId); if (nd) showTip(nd, nd.x, nd.y); } });
    canvas.addEventListener('click', onClick);
    canvas.addEventListener('touchstart', (ev) => { const t = ev.touches && ev.touches[0]; if (t) onPoint({ clientX: t.clientX, clientY: t.clientY }); }, { passive: true });
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => { if (state.view === 'orbit' && !document.hidden) { resize(); if (reduced() || !running) drawStatic(); } }).observe(stage);
    window.addEventListener('resize', () => { if (state.view === 'orbit' && !document.hidden) { resize(); if (reduced() || !running) drawStatic(); } });

    const api = {
      start, stop, pause, isPaused: () => !running, syncData, applyTheme, drawStaticIfIdle: drawStatic, resize,
      nodes: () => nodes.map((n) => ({ id: n.id, kind: n.kind, label: n.label, status: n.status, planet_id: n.planet_id, x: Math.round(n.x), y: Math.round(n.y), radius: n.r })),
      isIdle: () => idleMode,
      hasHover: () => hoverNd != null,
      getSnapshot: () => ({ planets: planets.map((p) => ({ id: p.id, engine: p.engine, label: p.label, state: p.state, x: p.x, y: p.y, phase: p.phase, quota_pct: p.quota_pct, hidden_satellites: (p.hiddenSats || []).length, isEmptyPlaceholder: !!p.isEmptyPlaceholder })), satellites: snapshot.satellites, streams: snapshot.streams }),
      getStreamCurves: () => geo ? curves(new Map(planets.map((p) => [p.id, p]))) : [],
      getSelection: () => selectedId,
      selectNode: (id) => { selectedId = nodes.some((n) => n.id === id) ? id : null; if (reduced()) drawStatic(); },
      isReducedMotion: reduced,
      getAnimTime: () => animTime,
      getPacketCount: () => packets.length,
      getRippleCount: () => ripples.length,
      getViewMemoryKey: () => VIEW_MEMORY_KEY
    };
    window.__MONITOR_DEBUG__ = api;
    return api;
  })();

  /* ───────── 可见性管理：切后台立即零开销 ───────── */
  function onVisibility() {
    if (document.hidden) {
      state.hidden = true;
      document.body.classList.add('mon-paused');
      clearTimeout(pushDebounce);
      for (const id of tickerRafs) cancelAnimationFrame(id);
      tickerRafs.clear();
      orbit.pause();
      clearInterval(state.pollTimer); state.pollTimer = 0;
      clearInterval(state.clockTimer); state.clockTimer = 0;
      // 页面隐藏时取消在途快照并提升序号，隐藏期间的慢响应不能回写。
      state.snapshotSeq++;
      state.snapshotAbort?.abort();
      state.snapshotRequest = null;
      updateFreshness();
    } else {
      state.hidden = false;
      document.body.classList.remove('mon-paused');
      // 切回立即静默拉取最新快照并恢复定时器
      fetchSnapshot();
      if (!state.clockTimer) state.clockTimer = setInterval(tickLocal, 1000);
      if (state.view === 'orbit') orbit.start();
      if (state.ws?.readyState === 1) markChannel('live');
      else if (!state.ws) { connectWs(); startPolling(); }
    }
  }
  document.addEventListener('visibilitychange', onVisibility);

  /* ───────── 副屏手动刷新按钮：纯图标旋转 → 短暂绿勾 → 自动复原 ───────── */
  const REFRESH_FEEDBACK_STYLE_ID = 'mon-refresh-feedback-style';
  function ensureRefreshFeedbackStyle() {
    if (typeof document === 'undefined' || !document) return;
    if (document.getElementById && document.getElementById(REFRESH_FEEDBACK_STYLE_ID)) return;
    const head = document.head || document.documentElement;
    if (!head || !head.appendChild || !document.createElement) return;
    const style = document.createElement('style');
    style.id = REFRESH_FEEDBACK_STYLE_ID;
    style.textContent =
      '@keyframes monRefreshSpin{to{transform:rotate(360deg)}}' +
      '.mon-refresh-btn{width:28px;height:28px;min-width:28px;padding:0;display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;overflow:hidden}' +
      '.mon-refresh-btn .usage-refresh-ico{display:block;width:14px;height:14px;flex:0 0 auto}' +
      '.mon-refresh-btn .usage-refresh-ico.is-spinning{animation:monRefreshSpin .8s linear infinite;transform-origin:50% 50%}' +
      '.mon-refresh-btn.is-refresh-done{color:var(--ok);border-color:var(--ok)}' +
      '.mon-refresh-btn.is-refresh-restoring{transition:none}' +
      '@media (prefers-reduced-motion:reduce){.mon-refresh-btn .usage-refresh-ico.is-spinning{animation:none!important}}';
    head.appendChild(style);
  }

  // 对齐共享 IconButtonFeedback 的纯图标反馈：只替换 SVG、不改按钮尺寸、完成态短暂绿勾后自动复原。
  const monitorRefreshFeedback = (() => {
    const DONE_MS = 1200;
    const records = new WeakMap();
    const reduced = () => {
      try { return REDUCED_MOTION.matches === true; } catch (_) { return false; }
    };
    const motionStyle = () => (reduced() ? ' style="animation:none;will-change:auto"' : '');
    const refreshSvg = (done = false, spinning = false) => {
      const style = motionStyle();
      if (done) {
        return '<svg class="usage-refresh-ico usage-refresh-done-ico mon-refresh-ico" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"' + style + '><path d="M3.5 8.5 6.5 11.5 12.5 5"/></svg>';
      }
      return '<svg class="usage-refresh-ico mon-refresh-ico' + (spinning ? ' is-spinning' : '') + '" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"' + style + '><path d="M13.5 6.5A5.5 5.5 0 1 0 13 11"/><path d="M13.5 2.5v4h-4"/></svg>';
    };
    const clearClasses = (btn) => {
      btn.classList?.remove?.('is-busy', 'is-spinning', 'is-refresh-done', 'is-refresh-restoring', 'is-feedback-error');
    };
    const remember = (btn) => {
      let record = records.get(btn);
      if (!record) {
        record = {
          html: String(btn.innerHTML || '') || refreshSvg(),
          title: btn.getAttribute?.('title') || '手动刷新快照',
          aria: btn.getAttribute?.('aria-label') || '手动刷新快照',
          timer: 0
        };
        records.set(btn, record);
      }
      return record;
    };
    const restore = (btn, opts = {}) => {
      if (!btn || typeof btn !== 'object') return null;
      const record = remember(btn);
      if (record.timer) { clearTimeout(record.timer); record.timer = 0; }
      clearClasses(btn);
      btn.classList?.toggle?.('is-refresh-restoring', opts.restoring !== false);
      btn.disabled = false;
      btn.removeAttribute?.('aria-busy');
      btn.setAttribute?.('title', record.title);
      btn.setAttribute?.('aria-label', record.aria);
      btn.innerHTML = record.html;
      return btn;
    };
    const setBusy = (btn, opts = {}) => {
      if (!btn || typeof btn !== 'object') return null;
      const record = remember(btn);
      if (record.timer) { clearTimeout(record.timer); record.timer = 0; }
      clearClasses(btn);
      btn.classList?.add?.('is-busy', 'is-spinning');
      btn.disabled = true;
      btn.setAttribute?.('aria-busy', 'true');
      const tip = String(opts.busyTitle || '刷新中…');
      btn.setAttribute?.('title', tip);
      btn.setAttribute?.('aria-label', tip);
      btn.innerHTML = refreshSvg(false, true);
      return btn;
    };
    const setDone = (btn, opts = {}) => {
      if (!btn || typeof btn !== 'object') return null;
      const record = remember(btn);
      if (record.timer) { clearTimeout(record.timer); record.timer = 0; }
      clearClasses(btn);
      btn.classList?.add?.('is-refresh-done');
      btn.disabled = false;
      btn.removeAttribute?.('aria-busy');
      const tip = String(opts.doneTitle || '已刷新');
      btn.setAttribute?.('title', tip);
      btn.setAttribute?.('aria-label', tip);
      btn.innerHTML = refreshSvg(true);
      const requested = Number(opts.duration ?? opts.restoreMs ?? DONE_MS);
      const duration = Number.isFinite(requested) ? Math.max(0, requested) : DONE_MS;
      record.timer = setTimeout(() => {
        if (records.get(btn) !== record) return;
        restore(btn, { restoring: true });
      }, duration);
      return btn;
    };
    const setError = (btn, opts = {}) => {
      if (!btn || typeof btn !== 'object') return null;
      restore(btn, { restoring: false });
      btn.classList?.add?.('is-feedback-error');
      const tip = String(opts.errorTitle || opts.title || '刷新失败，请重试');
      btn.setAttribute?.('title', tip);
      btn.setAttribute?.('aria-label', tip);
      return btn;
    };
    return Object.freeze({ setBusy, setDone, setError, restore });
  })();

  function monitorRefreshFeedbackTool() {
    const shared = typeof globalThis !== 'undefined' ? globalThis.IconButtonFeedback : null;
    if (shared && typeof shared.setBusy === 'function' && typeof shared.setDone === 'function') return shared;
    return monitorRefreshFeedback;
  }

  function ensureMonitorRefreshButton() {
    if (typeof document === 'undefined' || !document) return null;
    let btn = document.getElementById ? document.getElementById('monRefreshBtn') : null;
    if (!btn && document.querySelector) btn = document.querySelector('#monRefreshBtn');
    if (!btn) {
      const host = document.querySelector ? document.querySelector('.mon-top-right') : null;
      if (!host || !document.createElement) return null;
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'monRefreshBtn';
      btn.className = 'mon-top-btn mon-refresh-btn';
      btn.setAttribute('title', '手动刷新快照');
      btn.setAttribute('aria-label', '手动刷新快照');
      btn.innerHTML = '<svg class="usage-refresh-ico mon-refresh-ico" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M13.5 6.5A5.5 5.5 0 1 0 13 11"/><path d="M13.5 2.5v4h-4"/></svg>';
      const anchor = document.getElementById ? document.getElementById('themeBtn') : null;
      if (anchor && anchor.parentNode && anchor.parentNode.insertBefore) anchor.parentNode.insertBefore(btn, anchor);
      else if (host.appendChild) host.appendChild(btn);
    }
    // 纯图标 + 固定尺寸：忙碌/完成/复原只替换同尺寸 SVG，不写入文字、不撑宽按钮。
    btn.setAttribute?.('data-icon-only', '1');
    if (btn.style) {
      btn.style.width = '28px';
      btn.style.height = '28px';
      btn.style.minWidth = '28px';
      btn.style.padding = '0';
      btn.style.display = 'inline-flex';
      btn.style.alignItems = 'center';
      btn.style.justifyContent = 'center';
      btn.style.flex = '0 0 auto';
      btn.style.overflow = 'hidden';
    }
    ensureRefreshFeedbackStyle();
    if (!btn.__monRefreshBound && btn.addEventListener) {
      btn.__monRefreshBound = true;
      btn.addEventListener('click', () => { runMonitorManualRefresh(btn); });
    }
    return btn;
  }

  async function runMonitorManualRefresh(btn) {
    if (!btn || btn.disabled) return false;
    const feedback = monitorRefreshFeedbackTool();
    feedback.setBusy(btn);
    let ok = false;
    try {
      const data = await refresh();
      ok = Boolean(data);
    } catch (_) { ok = false; }
    if (ok) feedback.setDone(btn, { duration: 1200 });
    else feedback.setError(btn, { errorTitle: '刷新失败，请重试' });
    return ok;
  }

  /* ───────── 顶栏交互 ───────── */
  function bindTopbar() {
    ensureMonitorRefreshButton();
    document.querySelectorAll('.seg-btn').forEach((b) => {
      b.addEventListener('click', () => setView(b.dataset.view));
    });
    $('#themeBtn').addEventListener('click', () => setTheme(state.theme === 'dark' ? 'light' : 'dark'));
    const fsBtn = $('#fsBtn');
    fsBtn.addEventListener('click', () => {
      if (document.fullscreenElement) { document.exitFullscreen && document.exitFullscreen(); }
      else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen();
    });
    document.addEventListener('fullscreenchange', () => {
      fsBtn.textContent = document.fullscreenElement ? '退出' : '全屏';
    });
    // 只读徽标提示卡
    const badge = $('#readonlyBadge'), card = $('#readonlyCard');
    if (badge && card) {
      badge.addEventListener('click', (e) => {
        e.stopPropagation();
        const open = card.hidden;
        card.hidden = !open;
        badge.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) {
          // 依据当前 URL 是否已带 lock_device 参数给出提示
          try {
            const u = new URL(location.href);
            const locked = u.searchParams.get('lock_device');
            const hint = $('#lockDeviceHint');
            if (hint) hint.textContent = locked === '1' ? '当前 URL 已请求启用整机只读锁。' : locked === '0' ? '当前 URL 已请求解除只读锁。' : '可对整机启用只读锁，锁住后副屏仅渲染、不可交互写入口。';
          } catch (_) {}
        }
      });
      $('#lockCardClose').addEventListener('click', () => { card.hidden = true; badge.setAttribute('aria-expanded', 'false'); });
      document.addEventListener('click', (e) => {
        if (!card.hidden && !card.contains(e.target) && e.target !== badge) {
          card.hidden = true;
          badge.setAttribute('aria-expanded', 'false');
        }
      });
    }
    // 视口变化时防滑块偏移
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => syncSegThumb(false)).observe($('#viewSeg'));
    window.addEventListener('resize', () => syncSegThumb(false));
    if (REDUCED_MOTION.addEventListener) {
      REDUCED_MOTION.addEventListener('change', () => {
        if (state.view === 'orbit') { orbit.stop(); orbit.start(); }
      });
    }
  }

  /* ───────── 对外 API（便于自动化测试核验） ───────── */
  window.TailMonitor = {
    getState() {
      return {
        view: state.view,
        theme: state.theme,
        channel: state.channel,
        hidden: state.hidden,
        idleMode: orbit.isIdle ? orbit.isIdle() : false,
        snapshotSeq: state.snapshotSeq,
        snapshotInFlight: Boolean(state.snapshotRequest),
        lastUpdatedAt: state.lastUpdatedAt,
        snapshot: state.snapshot
      };
    },
    setView,
    setTheme,
    refresh,
    isAnimationPaused: () => state.hidden
      || state.view !== 'orbit'
      || REDUCED_MOTION.matches
      || (orbit.isPaused ? orbit.isPaused() : true),
    getOrbitNodes: () => (orbit.nodes ? orbit.nodes() : []),
    getOrbitSnapshot: () => (orbit.getSnapshot ? orbit.getSnapshot() : { planets: [], satellites: [], streams: [] }),
    getOrbitStreamCurves: () => (orbit.getStreamCurves ? orbit.getStreamCurves() : []),
    getOrbitSelection: () => (orbit.getSelection ? orbit.getSelection() : null),
    selectOrbitNode: (id) => orbit.selectNode && orbit.selectNode(id),
    isReducedMotion: () => REDUCED_MOTION.matches,
    getAnimTime: () => (orbit.getAnimTime ? orbit.getAnimTime() : 0),
    getOrbitPacketCount: () => (orbit.getPacketCount ? orbit.getPacketCount() : 0),
    getOrbitRippleCount: () => (orbit.getRippleCount ? orbit.getRippleCount() : 0),
    getViewMemoryKey: () => 'tailai_monitor_last_view'
  };

  /* ───────── 启动 ───────── */
  function init() {
    state.view = getView();
    let saved = 'dark';
    try { saved = localStorage.getItem(THEME_KEY) || 'dark'; } catch (_) {}
    bindTopbar();
    // 先确定视图可见性，再应用主题；隐藏画布由尺寸守卫跳过，避免冷启动负半径
    setView(state.view, { noAnim: true });
    applyTheme(saved === 'light' ? 'light' : 'dark');
    syncSegThumb(false);
    tickLocal();
    if (!state.hidden && !document.hidden) {
      state.clockTimer = setInterval(tickLocal, 1000);
      fetchSnapshot();
      connectWs();
      startPolling(); // WS 就绪后 onopen 会停掉轮询
      if (state.view === 'orbit') orbit.start();
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
