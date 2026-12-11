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
  const HANDOFF_NAMES = { summary: '摘要交接', full: '完整交接', diff_only: '差异交接', minimal: '精简交接', auto: '自动交接' };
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
    degraded: false
  };

  const VIEW_KEY = 'tailai_monitor_view';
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
      if (v === 'orbit') url.searchParams.set('view', 'orbit');
      else url.searchParams.delete('view');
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
    } catch (_) {}
    return 'board';
  }

  /* ───────── 数据同步（只读） ───────── */
  async function fetchSnapshot() {
    let res;
    try {
      res = await fetch('/api/monitor/snapshot', {
        method: 'GET',
        headers: READONLY_HEADER,
        credentials: 'same-origin',
        cache: 'no-store'
      });
    } catch (_) {
      markChannel('down');
      return null;
    }
    if (!res.ok) { markChannel('down'); return null; }
    let data;
    try { data = await res.json(); } catch (_) { markChannel('down'); return null; }
    if (!data || data.ok !== true) { markChannel('down'); return null; }
    markChannel(state.ws && state.ws.readyState === 1 ? 'live' : 'poll');
    state.snapshot = data;
    renderAll();
    orbit.syncData(data);
    return data;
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
    const bar = $('#degradeBar');
    if (bar) bar.hidden = !(ch === 'down' || ch === 'poll');
  }

  // WS 推送 → 350ms 防抖增量刷新
  let pushDebounce = 0;
  function onWsPush() {
    clearTimeout(pushDebounce);
    pushDebounce = setTimeout(() => { fetchSnapshot(); }, 350);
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
    ws.onopen = () => {
      opened = true;
      state.wsRetry = 0;
      stopPolling();
      markChannel('live');
    };
    ws.onmessage = (ev) => {
      // 任何推送事件均触发防抖增量快照
      if (ev && ev.data) onWsPush();
    };
    ws.onclose = ws.onerror = () => {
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
    if (state.channel !== 'live') markChannel(state.snapshot ? 'poll' : 'down');
    startPolling();
  }

  function startPolling() {
    if (state.pollTimer) return;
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

  /* ───────── 本地读秒定时器：时钟 + elapsed_sec ───────── */
  function tickLocal() {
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
      const t = Math.min(1, (now - start) / dur);
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = String(Math.round(from + (target - from) * eased));
      if (t < 1) requestAnimationFrame(step);
      else tickerMap.set(el, target);
    };
    requestAnimationFrame(step);
    tickerMap.set(el, target);
  }

  /* ───────── 看板渲染 ───────── */
  const threadLink = (id, inner) =>
    '<a href="/?thread=' + encodeURIComponent(id) + '" target="_blank" rel="noopener noreferrer">' + inner + '</a>';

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
      html += '<article class="job-card' + wideClass + ' ' + (live ? 'is-live' : 'is-history') + ' ' + threadTone + '" data-thread="' + esc(t.id) + '">'
        + '<div class="job-head">'
        + '<span class="job-title">' + threadLink(t.id, esc(t.title || '未命名会话')) + '</span>'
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
    // 布局完成后测量子代理节点，绘制精准 SVG 树形分支
    requestAnimationFrame(() => drawJobTrees(wrap));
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
        html += '<div class="relay-upstream" title="' + esc(u.title || u.id || '上游') + '">'
          + '<i class="relay-state-dot' + upClass + '" aria-hidden="true"></i>'
          + '<span class="relay-upstream-title">' + esc(u.title || u.id || '上游') + '</span>'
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
        + '<span class="relay-downstream-title">' + esc(r.downstream && (r.downstream.title || r.downstream.id) || '下游') + '</span>'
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
        + '<a class="alert-open" href="/?thread=' + encodeURIComponent(a.thread_id || '') + '" target="_blank" rel="noopener noreferrer">主台处理</a>'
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
    renderKpis(s);
    renderJobs(s);
    renderRelays(s);
    renderEvents(s);
    renderAlerts(s);
    renderQuotas(s);
    renderHud(s);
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
    if (!canvas || !stage) return { start() {}, stop() {}, syncData() {}, applyTheme() {}, drawStaticIfIdle() {}, nodes: () => [] };

    const ctx = canvas.getContext('2d');
    let W = 0, H = 0, DPR = 1;
    let rafId = 0;
    let running = false;
    let paused = false;
    let pausedAt = 0;         // 暂停时刻：恢复时平移动画时间轴，避免星体跳变
    let startTs = performance.now();
    let lastFrame = 0;
    let idleMode = false;      // 空闲态：降速静默巡航
    let nodes = [];            // 命中检测用星体列表
    let data = null;

    // 深/浅主题各自专门调校的星盘配色
    const PALETTES = {
      dark: {
        dial: 'rgba(155,180,220,0.20)', dialStrong: 'rgba(175,200,240,0.38)',
        ring: 'rgba(155,180,220,0.12)', ringMid: 'rgba(155,180,220,0.18)',
        coreActive: '#4f8cff', coreAlert: '#f0a533', coreIdle: '#8ea6c8',
        coreGlow: ['79,140,255', '240,165,51', '142,166,200'],
        worker: '#26c281', workerRun: '#4f8cff', workerWarn: '#f0a533', workerError: '#ef5b5b', workerIdle: '#7b879b',
        workerGlow: ['79,140,255', '240,165,51', '239,91,91', '38,194,129'],
        relay: '#9d7bff', sentinel: '#f0a533', sentinelAlert: '#ef5b5b',
        text: '#eef2f8', textDim: 'rgba(238,242,248,0.55)',
        pulse: 'rgba(79,140,255,0.55)', ripple: 'rgba(239,91,91,0.5)', rippleWarn: 'rgba(240,165,51,0.5)'
      },
      light: {
        dial: 'rgba(17,24,39,0.14)', dialStrong: 'rgba(17,24,39,0.24)',
        ring: 'rgba(17,24,39,0.07)', ringMid: 'rgba(17,24,39,0.11)',
        coreActive: '#2f6fe4', coreAlert: '#c77f14', coreIdle: '#64748b',
        coreGlow: ['47,111,228', '199,127,20', '100,116,139'],
        worker: '#149a63', workerRun: '#2f6fe4', workerWarn: '#b77911', workerError: '#d94848', workerIdle: '#8a98ab',
        workerGlow: ['47,111,228', '199,127,20', '217,72,72', '20,154,99'],
        relay: '#6d4fd6', sentinel: '#c77f14', sentinelAlert: '#d94848',
        text: '#111827', textDim: 'rgba(17,24,39,0.55)',
        pulse: 'rgba(47,111,228,0.45)', ripple: 'rgba(217,72,72,0.4)', rippleWarn: 'rgba(199,127,20,0.4)'
      }
    };
    let pal = PALETTES.dark;
    function theme() { return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'; }

    // 尺寸自适应：DPR 上限 2，防超高刷屏发烫
    function resize() {
      const rect = stage.getBoundingClientRect();
      // 隐藏视图的 rect 为零；冷启动与隐藏测量均保持无尺寸，禁止进入绘制流程
      if (stage.hidden || !stage.offsetParent || rect.width < 80 || rect.height < 80) {
        W = 0; H = 0; DPR = 1;
        canvas.width = 1; canvas.height = 1;
        return false;
      }
      W = Math.round(rect.width);
      H = Math.round(rect.height);
      DPR = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(W * DPR);
      canvas.height = Math.round(H * DPR);
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
      return true;
    }

    /* ── 数据 → 星体布局 ── */
    const engineShort = (name) => {
      const s = String(name || '').toLowerCase();
      if (s.indexOf('claude') >= 0) return 'CL';
      if (s.indexOf('codex') >= 0 || s.indexOf('gpt') >= 0) return 'CX';
      if (s.indexOf('gemini') >= 0) return 'GM';
      if (s.indexOf('glm') >= 0 || s.indexOf('zhipu') >= 0) return 'GL';
      if (s.indexOf('deepseek') >= 0) return 'DS';
      if (s.indexOf('qwen') >= 0) return 'QW';
      return (String(name || 'EN').slice(0, 2)).toUpperCase();
    };

    function layout() {
      const o = (data && data.orbit) || {};
      const workers = o.workers || [];
      const links = o.relay_links || [];
      const sentinels = o.sentinels || [];
      const cx = W / 2, cy = H / 2;
      const base = Math.max(24, Math.min(W, H) / 2 - 34);
      const rInner = base * 0.5, rMid = base * 0.75, rOuter = base * 0.97;
      const list = [];
      // 内轨：活跃会话与子代理（按 thread 分组顺序排布）
      const n = Math.max(1, workers.length);
      workers.forEach((wk, i) => {
        const ang = -Math.PI / 2 + (i / n) * Math.PI * 2;
        list.push({
          id: wk.id, kind: 'worker', wkind: wk.kind || 'thread',
          label: String(wk.label || wk.id || '').slice(0, 18),
          sublabel: wk.sublabel || '',
          engine: wk.engine || '', status: wk.status || '',
          thread_id: wk.thread_id || '', alert: !!wk.alert,
          elapsed_sec: wk.elapsed_sec || 0,
          updated_at: wk.updated_at || 0, last_duration_ms: wk.last_duration_ms || 0,
          orbitR: rInner, ang, cx, cy,
          x: cx + Math.cos(ang) * rInner,
          y: cy + Math.sin(ang) * rInner,
          r: wk.kind === 'subagent' ? 6.5 : 9
        });
      });
      // 中轨：接力节点（每条链一枚桥接星）
      links.forEach((lk, i) => {
        const ang = -Math.PI / 2 + ((i + 0.5) / Math.max(1, links.length)) * Math.PI * 2 + Math.PI / links.length;
        list.push({
          id: 'relay-' + lk.id, kind: 'relay',
          label: String(lk.from_label || '') + ' → ' + String(lk.to_label || ''),
          status: lk.status || '', orbitR: rMid, ang, cx, cy,
          x: cx + Math.cos(ang) * rMid,
          y: cy + Math.sin(ang) * rMid,
          r: 6, link: lk
        });
      });
      // 外轨：3 枚哨兵，120° 均布
      const sents = sentinels.slice(0, 3);
      while (sents.length < 3) sents.push({ id: 'sent-empty-' + sents.length, role: ['advisor', 'keeper', 'approval'][sents.length], label: ['顾问把关', '主动管家', '审批待答'][sents.length], status: 'idle', count: 0, alert: false });
      sents.forEach((sn, i) => {
        const ang0 = -Math.PI / 2 + (i * Math.PI * 2) / 3;
        list.push({
          id: 'sentinel-' + (sn.id || i), kind: 'sentinel', role: sn.role || '',
          label: SENTINEL_NAMES[sn.role] || sn.label || '审批与待答', status: sn.status || '', count: sn.count || 0,
          alert: !!sn.alert, orbitR: rOuter, ang0, cx, cy,
          x: cx + Math.cos(ang0) * rOuter,
          y: cy + Math.sin(ang0) * rOuter,
          r: 7.5
        });
      });
      nodes = list;
      idleMode = !((data && data.active_threads) || []).some((t) => t.running || t.awaiting_input || t.needs_confirm);
      return { cx, cy, rInner, rMid, rOuter, base, links, workers, sentinels: sents };
    }

    /* ── 粒子系统（数量严格受控） ── */
    const pulses = [];   // 中心 → 活跃星体 光脉冲
    const beads = [];    // 接力弧上的流光珠
    const ripples = [];  // 哨兵告警雷达波纹
    let pulseClock = 0, beadClock = 0, rippleClock = 0;

    function spawnPulses(geo, t) {
      if (pulses.length >= 18) return; // 硬上限，克制
      // 仅向运行中的活跃星体发射柔和光脉冲
      const act = nodes.filter((nd) => nd.kind === 'worker' && /run|active/i.test(nd.status));
      if (!act.length) return;
      const nd = act[Math.floor(Math.random() * act.length)];
      // 二次贝塞尔控制点：中垂线外推
      const mx = (geo.cx + nd.x) / 2, my = (geo.cy + nd.y) / 2;
      const dx = nd.x - geo.cx, dy = nd.y - geo.cy;
      const len = Math.hypot(dx, dy) || 1;
      const px = mx - (dy / len) * len * 0.18, py = my + (dx / len) * len * 0.18;
      pulses.push({ x0: geo.cx, y0: geo.cy, x1: nd.x, y1: nd.y, cx: px, cy: py, t0: t, dur: 1400 + Math.random() * 500, target: nd.id });
    }

    function stepPulses(now, dt) {
      for (let i = pulses.length - 1; i >= 0; i--) {
        const p = pulses[i];
        const k = (now - p.t0) / p.dur;
        if (k >= 1) { pulses.splice(i, 1); continue; }
        const u = k;
        const a = (1 - u) * (1 - u), b = 2 * (1 - u) * u, c = u * u;
        p.x = a * p.x0 + b * p.cx + c * p.x1;
        p.y = a * p.y0 + b * p.cy + c * p.y1;
        p.alpha = 0.85 * (1 - Math.abs(u - 0.5) * 1.2);
      }
    }

    function stepBeads(now, dt) {
      beads.forEach((b) => { b.k = ((now - b.t0) / b.dur) % 1; });
      // 防泄漏：超过 3 个周期的流光珠回收
      for (let i = beads.length - 1; i >= 0; i--) {
        if (now - beads[i].t0 > beads[i].dur * 3) beads.splice(i, 1);
      }
      while (beads.length > 12) beads.shift();
    }
    function stepRipples(now) {
      for (let i = ripples.length - 1; i >= 0; i--) {
        const r = ripples[i];
        r.k = (now - r.t0) / 1600;
        if (r.k >= 1) ripples.splice(i, 1);
      }
    }

    /* ── 绘制 ── */
    function drawDial(geo, t) {
      const { cx, cy, base } = geo;
      // 外圈 72 格细分刻度
      ctx.save();
      ctx.translate(cx, cy);
      const tickR = base + 14;
      for (let i = 0; i < 72; i++) {
        const a = (i / 72) * Math.PI * 2;
        const long = i % 6 === 0;
        ctx.strokeStyle = long ? pal.dialStrong : pal.dial;
        ctx.lineWidth = long ? 1.4 : 1;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * tickR, Math.sin(a) * tickR);
        ctx.lineTo(Math.cos(a) * (tickR + (long ? 8 : 4)), Math.sin(a) * (tickR + (long ? 8 : 4)));
        ctx.stroke();
      }
      // 十字微标
      ctx.strokeStyle = pal.dialStrong;
      ctx.lineWidth = 1;
      for (const a of [0, Math.PI / 2, Math.PI, Math.PI * 1.5]) {
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * (tickR + 10), Math.sin(a) * (tickR + 10));
        ctx.lineTo(Math.cos(a) * (tickR + 16), Math.sin(a) * (tickR + 16));
        ctx.stroke();
      }
      // 3 条同心精密轨道环
      ctx.strokeStyle = pal.ring; ctx.lineWidth = 1;
      for (const r of [geo.rInner, geo.rMid, geo.rOuter]) {
        ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.stroke();
      }
      // 中轨微椭圆修饰
      ctx.strokeStyle = pal.ringMid;
      ctx.beginPath(); ctx.ellipse(0, 0, geo.rMid * 1.015, geo.rMid * 0.985, 0.12, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }

    function drawCore(geo, t, speedK) {
      const { cx, cy } = geo;
      const o = (data && data.orbit) || {};
      const core = o.core || {};
      const st = core.state || (idleMode ? 'idle' : 'active');
      const mainColor = st === 'alert' ? pal.coreAlert : st === 'active' ? pal.coreActive : pal.coreIdle;
      const rgb = st === 'alert' ? pal.coreGlow[1] : st === 'active' ? pal.coreGlow[0] : pal.coreGlow[2];
      // 呼吸内核
      const breath = 1 + Math.sin(t * (idleMode ? 0.9 : 1.6)) * 0.06;
      const coreR = 26 * breath;
      const glow = ctx.createRadialGradient(cx, cy, 2, cx, cy, coreR * 2.4);
      glow.addColorStop(0, 'rgba(' + rgb + ',0.30)');
      glow.addColorStop(1, 'rgba(' + rgb + ',0)');
      ctx.fillStyle = glow;
      ctx.beginPath(); ctx.arc(cx, cy, coreR * 2.4, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = mainColor;
      ctx.beginPath(); ctx.arc(cx, cy, coreR * 0.42, 0, Math.PI * 2); ctx.fill();
      // 双层反向旋转分段游标弧环
      const drawSeg = (radius, rot, segs, span, width, color, alpha) => {
        ctx.save();
        ctx.translate(cx, cy); ctx.rotate(rot);
        ctx.strokeStyle = color; ctx.globalAlpha = alpha; ctx.lineWidth = width; ctx.lineCap = 'round';
        for (let i = 0; i < segs; i++) {
          const a0 = (i / segs) * Math.PI * 2;
          ctx.beginPath(); ctx.arc(0, 0, radius, a0, a0 + span); ctx.stroke();
        }
        ctx.restore();
        ctx.globalAlpha = 1;
      };
      drawSeg(coreR * 1.9, t * 0.5 * speedK, 3, Math.PI * 0.42, 2.6, mainColor, 0.85);
      drawSeg(coreR * 2.5, -t * 0.32 * speedK, 5, Math.PI * 0.22, 1.6, mainColor, 0.45);
      // 先绘实底圆核与清晰描边，再绘数字，彻底隔开数字与呼吸光晕
      const bg = state.theme === 'light' ? '#ffffff' : '#101722';
      const edge = state.theme === 'light' ? '#cbd5e1' : 'rgba(175,200,240,0.55)';
      const diskR = 23;
      ctx.fillStyle = bg;
      ctx.beginPath(); ctx.arc(cx, cy, diskR, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = edge; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.arc(cx, cy, diskR, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = pal.text;
      ctx.font = '700 24px -apple-system, "Segoe UI", sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(core.active_count != null ? core.active_count : ((data && data.summary && data.summary.running_threads) || 0)), cx, cy - 1);
      ctx.fillStyle = pal.textDim;
      ctx.font = '11px -apple-system, "Segoe UI", sans-serif';
      ctx.fillText(core.label || '主审星枢', cx, cy + coreR * 0.42 + 14);
    }

    function drawWorkers(geo, t, speedK) {
      const wob = Math.sin(t * 0.7) * 1.5;
      nodes.filter((nd) => nd.kind === 'worker').forEach((nd, idx) => {
        // 微光环
        const st = String(nd.status || '').toLowerCase();
        const running = /run|active|working/.test(st);
        const waiting = nd.alert || /await|confirm|wait|pend/.test(st);
        const failed = /error|fail/.test(st);
        const col = failed ? pal.workerError : waiting ? pal.workerWarn : running ? pal.workerRun : st ? pal.worker : pal.workerIdle;
        const rgb = failed ? pal.workerGlow[2] : waiting ? pal.workerGlow[1] : running ? pal.workerGlow[0] : pal.workerGlow[3];
        ctx.save();
        ctx.translate(nd.x, nd.y);
        const glow = ctx.createRadialGradient(0, 0, 1, 0, 0, nd.r * 2.6);
        glow.addColorStop(0, 'rgba(' + rgb + ',0.28)');
        glow.addColorStop(1, 'rgba(' + rgb + ',0)');
        ctx.fillStyle = glow;
        ctx.beginPath(); ctx.arc(0, 0, nd.r * 2.6, 0, Math.PI * 2); ctx.fill();
        // 本体
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.arc(wob * 0.4, 0, nd.r, 0, Math.PI * 2); ctx.fill();
        // 运行中旋转扫描弧
        if (running) {
          ctx.strokeStyle = col; ctx.lineWidth = 1.6; ctx.globalAlpha = 0.8;
          ctx.beginPath();
          ctx.arc(0, 0, nd.r + 4.5, t * (2.4 + (idx % 3) * 0.4) * speedK, t * (2.4 + (idx % 3) * 0.4) * speedK + Math.PI * 0.62);
          ctx.stroke();
          ctx.globalAlpha = 1;
        }
        // 服务简称胶囊
        ctx.fillStyle = pal.textDim;
        ctx.font = '9.5px -apple-system, "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(engineShort(nd.engine || nd.wkind), 0, -nd.r - 8);
        // 清晰不重叠标签
        ctx.fillStyle = pal.text;
        const narrow = W < 460;
        ctx.font = (narrow ? 10 : 10.5) + 'px -apple-system, "Segoe UI", sans-serif';
        const labelLimit = narrow ? 6 : 14;
        const label = nd.label.length > labelLimit ? nd.label.slice(0, labelLimit - 1) + '…' : nd.label;
        ctx.fillText(label, 0, nd.r + 14);
        ctx.restore();
      });
    }

    function drawRelays(geo, t, now, speedK) {
      const links = geo.links || [];
      if (!links.length) return;
      // 只允许主线程参与索引，避免子代理覆盖同线程的连线端点
      const wmap = new Map(nodes.filter((nd) => nd.kind === 'worker' && nd.wkind !== 'subagent').map((nd) => [nd.thread_id || nd.id, nd]));
      links.forEach((lk, i) => {
        const from = wmap.get(lk.from_id) || nodes.find((nd) => nd.kind === 'relay' && nd.link === lk);
        const to = wmap.get(lk.to_id) || nodes.find((nd) => nd.kind === 'relay' && nd.link === lk);
        if (!from || !to) return;
        // 弧形传导轨：控制点外推
        const mx = (from.x + to.x) / 2, my = (from.y + to.y) / 2;
        const vx = to.x - from.x, vy = to.y - from.y;
        const cxp = mx - vy * 0.22, cyp = my + vx * 0.22;
        const waiting = /wait|pend/i.test(lk.status || '');
        ctx.strokeStyle = waiting ? pal.sentinel : pal.relay;
        ctx.globalAlpha = waiting ? 0.4 : 0.65;
        ctx.lineWidth = 1.5;
        ctx.setLineDash(waiting ? [3, 7] : [7, 5]);
        ctx.beginPath();
        ctx.moveTo(from.x, from.y);
        ctx.quadraticCurveTo(cxp, cyp, to.x, to.y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        // 定向流光珠
        if (!waiting && beads.filter((b) => b.link === lk).length < 2) {
          beads.push({ link: lk, x0: from.x, y0: from.y, cx: cxp, cy: cyp, x1: to.x, y1: to.y, t0: now, dur: 1800 });
        }
        // 方向箭头
        const ang = Math.atan2(to.y - cyp, to.x - cxp);
        ctx.save();
        ctx.translate(to.x - Math.cos(ang) * 10, to.y - Math.sin(ang) * 10);
        ctx.rotate(ang);
        ctx.fillStyle = pal.relay;
        ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(-7, -3.4); ctx.lineTo(-7, 3.4); ctx.closePath(); ctx.fill();
        ctx.restore();
      });
      // 流光珠渲染
      beads.forEach((b) => {
        const u = b.k;
        const a = (1 - u) * (1 - u), bb = 2 * (1 - u) * u, c = u * u;
        const x = a * b.x0 + bb * b.cx + c * b.x1;
        const y = a * b.y0 + bb * b.cy + c * b.y1;
        const g = ctx.createRadialGradient(x, y, 0, x, y, 7);
        g.addColorStop(0, pal.relay);
        g.addColorStop(1, 'rgba(157,123,255,0)');
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(x, y, 7, 0, Math.PI * 2); ctx.fill();
      });
    }

    function drawSentinels(geo, t, now, speedK) {
      nodes.filter((nd) => nd.kind === 'sentinel').forEach((nd, i) => {
        // 缓速巡航
        const ang = nd.ang0 + t * 0.06 * speedK;
        nd.x = nd.cx + Math.cos(ang) * nd.orbitR;
        nd.y = nd.cy + Math.sin(ang) * nd.orbitR;
        const active = nd.alert || nd.count > 0;
        const col = nd.alert ? pal.sentinelAlert : active ? pal.sentinel : pal.workerIdle;
        ctx.save();
        ctx.translate(nd.x, nd.y);
        // 同心雷达波纹（告警/计数>0 时持续散发）
        if (active) {
          if (now - rippleClock > 700 && ripples.filter((r) => r.sent === nd).length < 3) {
            ripples.push({ sent: nd, x: nd.x, y: nd.y, t0: now });
            rippleClock = now;
          }
        }
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.arc(0, 0, nd.r, 0, Math.PI * 2); ctx.fill();
        // 三角稳定外框
        ctx.strokeStyle = col; ctx.globalAlpha = 0.55; ctx.lineWidth = 1.2;
        ctx.beginPath();
        for (let k = 0; k < 3; k++) {
          const a = -Math.PI / 2 + (k / 3) * Math.PI * 2 + t * 0.3 * speedK;
          const px = Math.cos(a) * (nd.r + 6), py = Math.sin(a) * (nd.r + 6);
          if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        }
        ctx.closePath(); ctx.stroke();
        ctx.globalAlpha = 1;
        // 数字徽标与标签
        ctx.fillStyle = pal.text;
        ctx.font = '10.5px -apple-system, "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(nd.label, 0, nd.r + 16);
        if (nd.count > 0) {
          // 徽标固定落在星体右上偏移位，外描边与三角哨兵本体完全分离
          const bx = 12, by = -12, br = 7.5;
          ctx.fillStyle = nd.alert ? pal.sentinelAlert : pal.sentinel;
          ctx.strokeStyle = state.theme === 'light' ? '#ffffff' : '#0b0e14';
          ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(bx, by, br + 1, 0, Math.PI * 2); ctx.stroke();
          ctx.beginPath(); ctx.arc(bx, by, br - 0.5, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = '#fff';
          ctx.font = '600 9px sans-serif';
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillText(String(nd.count), bx, by + 0.5);
        }
        ctx.restore();
      });
      // 波纹环渲染
      ripples.forEach((r) => {
        const rr = 10 + r.k * 34;
        ctx.strokeStyle = (r.sent && r.sent.alert ? pal.ripple : pal.rippleWarn);
        ctx.globalAlpha = 0.7 * (1 - r.k);
        ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.arc(r.x, r.y, rr, 0, Math.PI * 2); ctx.stroke();
        ctx.globalAlpha = 1;
      });
    }

    function drawPulseDots() {
      pulses.forEach((p) => {
        if (p.x == null) return;
        const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, 5);
        g.addColorStop(0, pal.pulse);
        g.addColorStop(1, 'rgba(79,140,255,0)');
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(p.x, p.y, 5, 0, Math.PI * 2); ctx.fill();
      });
    }

    function frame(now) {
      if (W < 80 || H < 80 || !running || paused) return;
      const dt = Math.min(100, now - lastFrame);
      lastFrame = now;
      const t = (now - startTs) / 1000;
      // 空闲态：角速度降至 35% 静默巡航
      const speedK = idleMode ? 0.35 : 1;
      const geo = layout();
      // 粒子步进与发射节拍
      pulseClock += dt; beadClock += dt; rippleClock = rippleClock || 0;
      if (pulseClock > (idleMode ? 2200 : 900)) { pulseClock = 0; spawnPulses(geo, now); }
      stepPulses(now, dt);
      stepBeads(now, dt);
      stepRipples(now);
      // 清屏（实心底色，避免残影）
      ctx.clearRect(0, 0, W, H);
      drawDial(geo, t);
      drawRelays(geo, t, now, speedK);
      drawPulseDots();
      drawWorkers(geo, t, speedK);
      drawSentinels(geo, t, now, speedK);
      drawCore(geo, t, speedK);
      rafId = requestAnimationFrame(frame);
    }

    function drawStatic() {
      if (W < 80 || H < 80) return;
      // reduced-motion / 暂停：绘制一帧清晰静态构图
      const t = 1.2;
      const geo = layout();
      const speedK = idleMode ? 0.35 : 1;
      ctx.clearRect(0, 0, W, H);
      drawDial(geo, t);
      drawRelays(geo, t, 0, speedK);
      drawWorkers(geo, t, speedK);
      drawSentinels(geo, t, 0, speedK);
      drawCore(geo, t, speedK);
    }

    function start() {
      if (!canvas || document.hidden || state.view !== 'orbit') return;
      if (!resize()) return;
      if (REDUCED_MOTION.matches) { drawStatic(); return; } // 只绘一帧，不启动 rAF
      if (!running || paused) {
        const now = performance.now();
        // 从暂停恢复时补偿停绘时长；首次启动则重新建立动画时间基准
        if (paused && pausedAt > 0) startTs += now - pausedAt;
        else if (!running) startTs = now;
        pausedAt = 0;
        lastFrame = now;
        running = true;
        paused = false;
        rafId = requestAnimationFrame(frame);
      }
    }

    function stop() {
      running = false;
      paused = false;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    }

    function pause() {
      pausedAt = performance.now();
      paused = true;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    }

    function isPaused() {
      return paused || !running;
    }

    function applyTheme() { pal = PALETTES[theme()] || PALETTES.dark; }

    function drawStaticIfIdle() {
      if (state.view !== 'orbit' || (running && !REDUCED_MOTION.matches)) return;
      if (resize()) drawStatic();
    }

    function syncData(snap) {
      data = snap;
      if (state.view === 'orbit') {
        if (REDUCED_MOTION.matches) drawStatic();
        else if ((!running || paused) && !document.hidden) start();
      }
    }

    /* ── 交互：悬浮 / 触摸命中 → 只读详情浮卡 ── */
    function hitTest(px, py) {
      let best = null, bestD = 18 * 18;
      for (const nd of nodes) {
        const d = (nd.x - px) * (nd.x - px) + (nd.y - py) * (nd.y - py);
        const rad = Math.max(nd.r + 10, 16);
        if (d <= rad * rad && d < bestD) { best = nd; bestD = d; }
      }
      return best;
    }

    function showTip(nd, px, py) {
      if (!tooltip || !nd) return;
      const statusTxt = esc(statusDisplayName(nd.status));
      let rows = '';
      if (nd.kind === 'worker') {
        const running = /run|active|working/i.test(String(nd.status || ''));
        const timeText = running ? fmtSec(nd.elapsed_sec) : [durationText(nd.last_duration_ms) ? '耗时 ' + durationText(nd.last_duration_ms) : '', nd.updated_at ? '更新 ' + utc8Parts(nd.updated_at).hm : ''].filter(Boolean).join(' · ') || '—';
        rows = '<div class="tt-row"><span>类型</span><b>' + (nd.wkind === 'subagent' ? '并行子代理' : '会话') + '</b></div>'
          + '<div class="tt-row"><span>模型服务</span><b>' + esc(serviceDisplayName(nd.engine, '')) + '</b></div>'
          + '<div class="tt-row"><span>状态</span><b>' + statusTxt + '</b></div>'
          + '<div class="tt-row"><span>' + (running ? '运行耗时' : '耗时 / 更新时间') + '</span><b>' + esc(timeText) + '</b></div>';
      } else if (nd.kind === 'relay') {
        rows = '<div class="tt-row"><span>类型</span><b>跨会话接力</b></div>'
          + '<div class="tt-row"><span>状态</span><b>' + statusTxt + '</b></div>';
      } else {
        rows = '<div class="tt-row"><span>角色</span><b>' + esc(SENTINEL_NAMES[nd.role] || '审批与待答') + '</b></div>'
          + '<div class="tt-row"><span>状态</span><b>' + statusTxt + '</b></div>'
          + '<div class="tt-row"><span>计数</span><b>' + String(nd.count || 0) + '</b></div>';
      }
      let link = '';
      if (nd.kind === 'worker' && nd.thread_id) {
        link = '<a class="tt-link" href="/?thread=' + encodeURIComponent(nd.thread_id) + '" target="_blank" rel="noopener noreferrer">主台查看</a>';
      }
      tooltip.innerHTML = '<h4>' + esc(nd.label || nd.id || '') + '</h4>' + rows + link;
      tooltip.hidden = false;
      // 不越界定位
      const sr = stage.getBoundingClientRect();
      const tw = tooltip.offsetWidth || 240, th = tooltip.offsetHeight || 120;
      let tx = px + 16, ty = py + 14;
      if (tx + tw > sr.width - 8) tx = px - tw - 16;
      if (ty + th > sr.height - 8) ty = py - th - 14;
      tooltip.style.left = Math.max(8, tx) + 'px';
      tooltip.style.top = Math.max(8, ty) + 'px';
    }

    function hideTip() { if (tooltip) { tooltip.hidden = true; tooltip.innerHTML = ''; } }

    let hoverNd = null;
    function onPoint(ev) {
      const rect = canvas.getBoundingClientRect();
      const px = ev.clientX - rect.left, py = ev.clientY - rect.top;
      const nd = hitTest(px, py);
      if (nd) showTip(nd, px, py); else hideTip();
      hoverNd = nd;
    }
    canvas.addEventListener('mousemove', onPoint);
    canvas.addEventListener('click', onPoint);
    canvas.addEventListener('mouseleave', hideTip);
    canvas.addEventListener('touchstart', (ev) => {
      const t0 = ev.touches && ev.touches[0];
      if (t0) onPoint({ clientX: t0.clientX, clientY: t0.clientY });
    }, { passive: true });

    // 尺寸自适应
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => {
        if (state.view !== 'orbit') return;
        if (resize() && (REDUCED_MOTION.matches || !running)) drawStatic();
      }).observe(stage);
    }
    window.addEventListener('resize', () => {
      if (state.view !== 'orbit') return;
      if (resize() && (!running || REDUCED_MOTION.matches)) drawStatic();
    });

    applyTheme();

    return {
      start, stop, pause, isPaused, syncData, applyTheme, drawStaticIfIdle, resize,
      nodes: () => nodes.map((nd) => ({ id: nd.id, kind: nd.kind, label: nd.label, status: nd.status, x: Math.round(nd.x), y: Math.round(nd.y) })),
      isIdle: () => idleMode,
      hasHover: () => hoverNd != null
    };
  })();

  /* ───────── 可见性管理：切后台立即零开销 ───────── */
  function onVisibility() {
    if (document.hidden) {
      state.hidden = true;
      document.body.classList.add('mon-paused');
      orbit.pause();
      clearInterval(state.pollTimer); state.pollTimer = 0;
      clearInterval(state.clockTimer); state.clockTimer = 0;
    } else {
      state.hidden = false;
      document.body.classList.remove('mon-paused');
      // 切回立即静默拉取最新快照并恢复定时器
      fetchSnapshot();
      if (!state.clockTimer) state.clockTimer = setInterval(tickLocal, 1000);
      if (state.view === 'orbit') orbit.start();
      if (!state.ws) { connectWs(); startPolling(); }
    }
  }
  document.addEventListener('visibilitychange', onVisibility);

  /* ───────── 顶栏交互 ───────── */
  function bindTopbar() {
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
    getOrbitNodes: () => (orbit.nodes ? orbit.nodes() : [])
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
    state.clockTimer = setInterval(tickLocal, 1000);
    fetchSnapshot();
    connectWs();
    startPolling(); // WS 就绪后 onopen 会停掉轮询
    if (state.view === 'orbit') orbit.start();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
