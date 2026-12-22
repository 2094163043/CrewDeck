  // 部分无浏览器环境的测试沙箱未注入 queueMicrotask；仅在缺失时提供最小兜底，浏览器原生实现保持优先。
  if (typeof globalThis !== 'undefined' && typeof globalThis.queueMicrotask !== 'function') {
    globalThis.queueMicrotask = callback => Promise.resolve().then(callback);
  }
  // 跨槽快照缺少轮次字段时，保留当前运行轮已知的同轮追加控制态。
  function mergeThreadKeepingTurnControl(prev, update) {
    const keepTurnControl = prev && update && update.running && !update.compacting && prev.active_turn_id != null && update.active_turn_id == null;
    const merged = {...prev, ...update};
    if (keepTurnControl) Object.assign(merged, {
      active_turn_id: prev.active_turn_id,
      running_input_mode: prev.running_input_mode,
      supports_steer: Boolean(prev.supports_steer),
      supports_interrupt: Boolean(prev.supports_interrupt),
    });
    // 提问缺字段、载荷沿用与显式关闭统一交给公共原语，跨槽同步不再各自拼装字段。
    return applyThreadQuestionState(merged, update, {preserveWhenMissing: keepTurnControl});
  }

  let authRetryTimer = null, authRetryUntil = 0;

  function setAuthLockedAttribute(locked) {
    if (typeof document === 'undefined') return;
    if (locked) document.documentElement.setAttribute('data-auth-locked', '1');
    else {
      document.documentElement.removeAttribute('data-auth-locked');
      stopLockScreenProbe();
    }
  }

  function isAuthLocked() {
    return typeof document !== 'undefined' && document.documentElement?.getAttribute?.('data-auth-locked') === '1';
  }

  // 锁屏时立即移除工作台中的敏感显示，避免遮罩出现前的短暂残留。
  function clearLockedSensitiveDom() {
    if (typeof document === 'undefined') return;

    const clearChildren = node => {
      if (!node) return;
      try {
        if (typeof node.replaceChildren === 'function') {
          node.replaceChildren();
          if (typeof node.textContent === 'string') node.textContent = '';
          return;
        }
        if (typeof node.removeChild === 'function' && node.childNodes && typeof node.childNodes.length === 'number') {
          while (node.firstChild) node.removeChild(node.firstChild);
          if (typeof node.textContent === 'string') node.textContent = '';
          return;
        }
        if (Array.isArray(node.children)) {
          node.children = [];
          if (typeof node.textContent === 'string') node.textContent = '';
          return;
        }
        if ('innerHTML' in node) { node.innerHTML = ''; return; }
        node.textContent = '';
      } catch (_) {
        try { node.textContent = ''; } catch (_) {}
      }
    };
    const readId = el => {
      if (!el || typeof el !== 'object') return '';
      try {
        const id = el.id ?? el.getAttribute?.('id');
        return id == null ? '' : String(id);
      } catch (_) { return ''; }
    };
    const readClass = el => {
      if (!el || typeof el !== 'object') return '';
      try {
        if (typeof el.className === 'string') return el.className;
        return String(el.getAttribute?.('class') || '');
      } catch (_) { return ''; }
    };
    // 动态消息 / 列表项节点允许随容器整体清空；带 id 的固定壳节点需要保留以维护静态监听。
    const isDynamicItem = el => {
      const id = readId(el);
      if (!id) return true;
      if (/^(?:\d+|[0-9a-f]{8,}|slash-opt-|(?:opt|msg|message|thread|task|row|item|turn|line|q|entry|pending|tool|attach|pv|dyn)[-_])/i.test(id)) return true;
      if (readClass(el).match(/\b(?:msg|message|thread-row|thread-item|task-card|slash-opt|slash-option|ux-palette-item|pv-code-line|q-quick-item|inbox-card|dots-card|chat-msg|turn-user|turn-assistant)\b/i)) return true;
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'LI' || tag === 'TR' || tag === 'OPTION') return true;
      const role = String(el.getAttribute?.('role') || el.role || '');
      if (/^(?:option|listitem|row)$/i.test(role)) return true;
      const ds = el.dataset;
      if (ds && (ds.msgId != null || ds.tid != null || ds.pcsid != null || ds.qIndex != null || ds.slash != null)) return true;
      return false;
    };
    const collectIdNodes = root => {
      const out = [], seen = new Set();
      const add = el => {
        if (!el || el === root || seen.has(el)) return;
        if (!readId(el)) return;
        seen.add(el);
        out.push(el);
      };
      try {
        if (typeof root.querySelectorAll === 'function') {
          for (const el of root.querySelectorAll('[id]')) add(el);
        }
      } catch (_) {}
      const walk = (node, depth) => {
        if (!node || depth > 24) return;
        let kids = null;
        try { kids = node.children || node.childNodes; } catch (_) {}
        if (!kids || typeof kids.length !== 'number') return;
        for (let i = 0; i < kids.length; i++) {
          const child = kids[i];
          if (!child || typeof child !== 'object') continue;
          add(child);
          walk(child, depth + 1);
        }
      };
      walk(root, 0);
      return out;
    };
    const fixedIdNodes = root => collectIdNodes(root).filter(el => !isDynamicItem(el));
    // 若容器下存在固定子 [id] 节点，仅清其叶内容并保留静态节点，避免 replaceChildren 破坏静态监听。
    const clearProtected = (node, depth = 0) => {
      if (!node || depth > 12) return;
      const fixed = fixedIdNodes(node);
      if (!fixed.length) { clearChildren(node); return; }
      const keepSet = new Set(fixed);
      for (const el of fixed) {
        let parent = el.parentNode || el.parentElement || null;
        let guard = 0;
        while (parent && parent !== node && guard++ < 64) {
          keepSet.add(parent);
          parent = parent.parentNode || parent.parentElement || null;
        }
      }
      let handledDom = false;
      try {
        if (node.childNodes && typeof node.removeChild === 'function' && typeof node.childNodes.length === 'number') {
          for (const child of Array.from(node.childNodes)) {
            if (child && child.nodeType === 1 && keepSet.has(child)) continue;
            try { node.removeChild(child); } catch (_) {}
          }
          for (const child of Array.from(node.childNodes)) {
            if (child && child.nodeType === 1 && keepSet.has(child)) clearProtected(child, depth + 1);
          }
          handledDom = true;
        }
      } catch (_) {}
      if (handledDom) return;
      if (Array.isArray(node.children)) {
        const kept = [];
        for (const child of node.children) {
          if (child && typeof child === 'object' && keepSet.has(child)) kept.push(child);
        }
        node.children = kept;
        for (const child of kept) clearProtected(child, depth + 1);
        if (typeof node.textContent === 'string') node.textContent = '';
        return;
      }
      // 无法安全遍历时退化为仅清文本，绝不整块替换含固定 id 的父壳。
      if (typeof node.textContent === 'string') node.textContent = '';
    };

    // 必须先清输入值再移除容器，否则 sheetBody 内的密码字段会成为无法再按 ID 取到的 detached 节点。
    for (const id of ['promptInput', 'branchInput', 'curPassInp', 'passInp', 'unlockInput',
      'inlineQuoteInput', 'ptyAuthCodeInput', 'ptyCmdLabelInp', 'ptyCmdTextInp']) {
      const node = document.getElementById(id);
      if (node) node.value = '';
    }
    if (typeof document.querySelectorAll === 'function') {
      for (const field of document.querySelectorAll('input, textarea')) {
        if (field.id === 'unlockUser') continue;
        field.value = '';
        if (field.type === 'checkbox' || field.type === 'radio') field.checked = false;
      }
    }

    for (const id of ['threadList', 'chatStream', 'msgNavList', 'msgNavTrack', 'attachmentList',
      'queueTray', 'quoteTray', 'waitRelayTray', 'pcHandoffFileHint',
      // 仅清空 #slashMenu 候选项，保留固定子容器节点及其在初始化时绑定的 mousedown/click 监听器。
      'slashMenu',
      'sideActiveFilterChips', 'sideFilterChoices', 'branchLog', 'subagentBody', 'subagentCrumbs',
      'sheetBody', 'drawerQuotas', 'drawerTasks', 'drawerProgress', 'drawerHostMetrics',
      'drawerSubagentTree', 'taskPopupStack', 'inlineQuoteSource', 'inlineQuotePreview', 'ptyCustomCmds',
      'ptyTabList', 'questionQuickList']) {
      const node = document.getElementById(id);
      if (!node) continue;
      clearProtected(node);
      // 消息导航空列表的 CSS ::before 会暴露「没有匹配的消息」，登录门禁时一并隐藏。
      if (id === 'msgNavList') { node.hidden = true; node.setAttribute('aria-hidden', 'true'); }
      // 概览区用 _overviewHtml 做 diff，清 DOM 时必须同步失效，否则下次同内容不会重绘。
      delete node._overviewHtml;
    }

    // 声明式清理：统一处理 [data-lock-clear]（children / value / text）。
    if (typeof document.querySelectorAll === 'function') {
      let declaredNodes = [];
      try { declaredNodes = Array.from(document.querySelectorAll('[data-lock-clear]') || []); } catch (_) { declaredNodes = []; }
      for (const node of declaredNodes) {
        if (!node) continue;
        let raw = '';
        try { raw = String(node.getAttribute?.('data-lock-clear') ?? node.dataset?.lockClear ?? '').trim().toLowerCase(); } catch (_) { raw = ''; }
        const modes = raw ? raw.split(/\s+/).filter(Boolean) : ['children'];
        const explicitChildren = modes.includes('children');
        for (const mode of modes) {
          if (mode === 'value') {
            const clearField = field => {
              if (!field || typeof field !== 'object' || field.id === 'unlockUser') return;
              try { if ('value' in field || typeof field.value === 'string') field.value = ''; } catch (_) {}
              try { if (field.type === 'checkbox' || field.type === 'radio' || field.checked) field.checked = false; } catch (_) {}
            };
            clearField(node);
            try {
              if (typeof node.querySelectorAll === 'function') {
                for (const field of node.querySelectorAll('input, textarea, select')) clearField(field);
              }
            } catch (_) {}
          } else if (mode === 'text') {
            if (fixedIdNodes(node).length) clearProtected(node);
            else {
              try { node.textContent = ''; } catch (_) {}
            }
          } else if (mode === 'children') {
            // 显式 data-lock-clear="children" 放行整容器清空；其余仍走静态子节点保护。
            if (explicitChildren) clearChildren(node);
            else clearProtected(node);
          }
        }
      }
    }

    for (const [id, text] of Object.entries({
      workspaceName: '', branchTitle: '侧边对话', subagentTitle: '执行详情', sheetTitle: '选择',
      branchStatus: '', subagentNotice: '', msgNavCount: '0 / 0', msgNavStats: '',
      cloudThreadCount: '0', pcSessionCount: '0', taskCount: '0', quotaCount: '0',
      questionQuickCount: '',
      ptyCwdChip: '', ptyAuthCode: '', ptyAuthStatusText: '', ptyAuthIncognitoTip: '',
      ptyConnState: '未连接', ptyDockCount: '0', ptyDockTip: '', topPtyBadge: ''
    })) {
      const node = document.getElementById(id);
      if (node) node.textContent = text;
    }
    const ptyHeading = document.querySelector?.('.pty-heading');
    if (ptyHeading) ptyHeading.textContent = '原生终端';
    const ptyCwd = $('ptyCwdChip');
    if (ptyCwd) ptyCwd.title = '';

    // 清掉授权码、授权链接及复制按钮上的关联数据，避免 detached 属性继续泄露。
    const copyCode = $('ptyCopyCodeBtn'), openUrl = $('ptyOpenUrlBtn'), copyUrl = $('ptyCopyUrlBtn');
    if (copyCode) { delete copyCode.dataset.code; copyCode.textContent = '复制验证码'; }
    if (openUrl) openUrl.setAttribute('href', '#');
    if (copyUrl) { delete copyUrl.dataset.url; copyUrl.textContent = '复制链接'; }

    for (const id of ['overviewDrawer', 'drawerShade', 'subagentPane', 'subagentShade',
      'branchPane', 'branchShade', 'sheetOverlay', 'ptyOverlay', 'inlineQuotePopover',
      'selectionPopover', 'msgNavPanel', 'imageOverlay', 'onboardingOverlay', 'modePopover',
      'contextPopover', 'statsPopover', 'modelPopover', 'sideFilterPopover',
      // 无论 hideSlashMenu 是否可用，锁屏时都必须隐藏建议浮层与内层列表，避免残留空框或敏感候选。
      'composerSuggest', 'slashMenu', 'taskPopupStack',
      'questionQuickSheet', 'questionQuickBackdrop',
      'drawerHostMetrics', 'drawerSubagentTree', 'ptyAuthBar', 'ptyAuthCodeBox',
      'ptyCopyCodeBtn', 'ptyOpenUrlBtn', 'ptyCopyUrlBtn', 'ptyAuthPasteForm', 'ptyQuickForm',
      'ptyCwdChip', 'sidebarBackdrop', 'ptySideDock', 'ptyDockUnread', 'topPtyBadge']) {
      const node = document.getElementById(id);
      if (!node) continue;
      node.hidden = true;
      if (node.matches?.('[role="dialog"], .sheet-overlay, .pty-overlay')) node.setAttribute('aria-hidden', 'true');
    }
    syncShellOverlayStateClasses();

    // 清理任务卡片定时器、分支/子代理请求、引用批注及概览轮询等关联内存。
    if (typeof taskCards !== 'undefined') {
      for (const card of [...taskCards]) { try { card.remove?.(); } catch (_) {} }
      taskCards.clear();
    }
    for (const value of [
      typeof notifiedPopup !== 'undefined' ? notifiedPopup : null,
      typeof notifiedInbox !== 'undefined' ? notifiedInbox : null,
      typeof busyInbox !== 'undefined' ? busyInbox : null,
      typeof swSystemNotifiedAt !== 'undefined' ? swSystemNotifiedAt : null,
      typeof runningViewOrder !== 'undefined' ? runningViewOrder : null,
      typeof doneReadInView !== 'undefined' ? doneReadInView : null,
      typeof contextAlertDismissed !== 'undefined' ? contextAlertDismissed : null,
      typeof sidebarExpandedFolderSet !== 'undefined' ? sidebarExpandedFolderSet : null
    ]) value?.clear?.();
    if (typeof side !== 'undefined' && side) {
      clearTimeout(side.retry);
      try { side.socket?.close(); } catch (_) {}
      side = null;
    }
    if (typeof sideDrafts !== 'undefined') sideDrafts.clear();
    if (typeof subagentView !== 'undefined' && subagentView) {
      clearTimeout(subagentView.timer);
      try { subagentView.request?.abort(); } catch (_) {}
      subagentView = null;
    }
    // 同步清空建议菜单内存态（slashItems、mentionKey、防抖定时器）与输入框 aria-activedescendant。
    if (typeof hideSlashMenu === 'function') hideSlashMenu();
    if (typeof closeQuoteEditor === 'function') closeQuoteEditor();
    if (typeof quoteEditor !== 'undefined') quoteEditor = null;
    if (typeof pendingQuoteSlots !== 'undefined') pendingQuoteSlots = null;
    if (typeof stopDrawerHostMetricsTimer === 'function') stopDrawerHostMetricsTimer();
    if (typeof stopDrawerSubagentTimer === 'function') stopDrawerSubagentTimer();
    if (typeof drawerHostMetricsCache !== 'undefined') drawerHostMetricsCache = null;
    if (typeof drawerSaTreeCache !== 'undefined') drawerSaTreeCache = null;
    if (typeof overviewBusy !== 'undefined') overviewBusy = false;
    if (typeof overviewError !== 'undefined') overviewError = '';
    if (typeof inboxRemote !== 'undefined') inboxRemote = null;
    if (typeof inboxAcks !== 'undefined') inboxAcks = {};
    if (typeof prefetches !== 'undefined') prefetches.clear?.();

    state.activeThreadId = null;
    state.currentThreadId = null;
    state.activePcSessionId = '';
    state.quotes = [];
    state.pendingSelection = null;
    state.traceOpenOverrides?.clear?.();
    state.thinkTranslations?.clear?.();
    state.thinkTranslatePending?.clear?.();
    state.threadSubagentOverrides?.clear?.();
    state.unsyncedThreadChoices?.clear?.();
    state.compactingThreads?.clear?.();
    state.liveProgress?.clear?.();
    try { state.xterm?.clear?.(); } catch (_) {}
  }

  function applyAuthStatus(status) {
    if (!status || typeof status !== 'object') return status;
    state.authInfo = Object.assign({}, state.authInfo, status);
    state.hasPasscode = Boolean(status.has_password || status.has_passcode);
    if (status.unlocked === true) setAuthLockedAttribute(false);
    else if (status.unlocked === false) setAuthLockedAttribute(true);
    return status;
  }

  function requestAuthStatus() {
    return fetch('/api/auth/status', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    }).then(async resp => {
      const status = await resp.json().catch(() => null);
      if (!resp.ok || !status || typeof status.unlocked !== 'boolean') throw new Error('登录状态暂不可用');
      return status;
    });
  }

  // 启动阶段复用页面头部预取；缺失或失效时只补查一次，不提前拉取 bootstrap。
  async function waitForStartupAuthStatus() {
    let status = null;
    const early = typeof window !== 'undefined' ? window.__TAILAI_EARLY_AUTH_PROMISE__ : null;
    if (early && typeof early.then === 'function') {
      try { status = await early; } catch (_) {}
    }
    if (!status || typeof status.unlocked !== 'boolean') status = await requestAuthStatus();
    return applyAuthStatus(status);
  }

  function clearAuthRetry() {
    authRetryUntil = 0;
    if (authRetryTimer) clearInterval(authRetryTimer);
    authRetryTimer = null;
    const errBox = $('unlockErr'), submitBtn = $('unlockSubmitBtn');
    if (errBox) errBox.hidden = true;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = '登录';
      submitBtn.removeAttribute('aria-busy');
    }
  }

  function showAuthRetry(seconds) {
    const total = Math.max(0, Math.ceil(Number(seconds) || 0));
    const errBox = $('unlockErr'), submitBtn = $('unlockSubmitBtn');
    if (authRetryTimer) clearInterval(authRetryTimer);
    authRetryTimer = null;
    if (!total) {
      clearAuthRetry();
      return;
    }
    authRetryUntil = Date.now() + total * 1000;
    let remaining = total;
    const render = () => {
      if (!errBox) return;
      errBox.textContent = `尝试次数过多，请 ${remaining} 秒后再试`;
      errBox.hidden = false;
    };
    render();
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = '请稍候…';
      submitBtn.removeAttribute('aria-busy');
    }
    authRetryTimer = setInterval(() => {
      remaining -= 1;
      if (remaining > 0) render();
      else {
        if (authRetryTimer) clearInterval(authRetryTimer);
        authRetryTimer = null;
        authRetryUntil = 0;
        if (errBox) {
          errBox.textContent = '现在可以重新登录';
          errBox.hidden = false;
        }
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = '登录';
        }
      }
    }, 1000);
  }

  const LOCK_PROBE_INTERVAL_MS = 3000;
  const LOCK_PROBE_MIN_GAP_MS = 800;
  let lockProbeTimer = null;
  let lockProbeListening = false;
  let lockProbeInFlight = false;
  let lockProbeLastAt = 0;
  let lockProbeCooldownUntil = 0;
  let authUnlockPromise = null;

  function isLockScreenProbeActive() {
    if (typeof document === 'undefined' || typeof window === 'undefined') return false;
    if (document.documentElement?.getAttribute?.('data-auth-locked') !== '1') return false;
    const overlay = document.getElementById?.('lockOverlay');
    return Boolean(overlay && !overlay.hidden);
  }

  function onLockProbeVisibility() {
    if (typeof document !== 'undefined' && document.hidden) return;
    void triggerLockScreenProbe('auto-probe');
  }

  function onLockProbeFocus() { void triggerLockScreenProbe('auto-probe'); }
  function onLockProbePageShow() { void triggerLockScreenProbe('auto-probe'); }
  function onLockProbeOnline() { void triggerLockScreenProbe('auto-probe'); }

  function stopLockScreenProbe() {
    if (lockProbeTimer !== null) {
      try { clearInterval(lockProbeTimer); } catch (_) {}
      lockProbeTimer = null;
    }
    lockProbeInFlight = false;
    if (lockProbeListening) {
      lockProbeListening = false;
      if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', onLockProbeVisibility);
      if (typeof window !== 'undefined') {
        window.removeEventListener?.('focus', onLockProbeFocus);
        window.removeEventListener?.('pageshow', onLockProbePageShow);
        window.removeEventListener?.('online', onLockProbeOnline);
      }
    }
  }

  function startLockScreenProbe() {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    if (!isLockScreenProbeActive()) return;
    if (!lockProbeListening) {
      document.addEventListener?.('visibilitychange', onLockProbeVisibility);
      window.addEventListener?.('focus', onLockProbeFocus);
      window.addEventListener?.('pageshow', onLockProbePageShow);
      window.addEventListener?.('online', onLockProbeOnline);
      lockProbeListening = true;
    }
    if (lockProbeTimer === null) {
      lockProbeTimer = setInterval(() => {
        if (!isLockScreenProbeActive()) { stopLockScreenProbe(); return; }
        if (document.hidden) return;
        void triggerLockScreenProbe('auto-probe');
      }, LOCK_PROBE_INTERVAL_MS);
      try {
        if (lockProbeTimer && typeof lockProbeTimer.unref === 'function') lockProbeTimer.unref();
      } catch (_) {}
    }
  }

  function triggerLockScreenProbe(source = 'auto-probe') {
    if (!isLockScreenProbeActive()) { stopLockScreenProbe(); return Promise.resolve(null); }
    if (typeof document !== 'undefined' && document.hidden) return Promise.resolve(null);
    const now = Date.now();
    if (now < lockProbeCooldownUntil) return Promise.resolve(null);
    if (now - lockProbeLastAt < LOCK_PROBE_MIN_GAP_MS) return Promise.resolve(null);
    if (lockProbeInFlight) return Promise.resolve(null);
    lockProbeLastAt = now;
    return runLockScreenProbe(source);
  }

  async function runLockScreenProbe(source = 'auto-probe') {
    if (!isLockScreenProbeActive() || lockProbeInFlight) return null;
    if (typeof document !== 'undefined' && document.hidden) return null;
    if (Date.now() < lockProbeCooldownUntil) return null;
    lockProbeInFlight = true;
    try {
      const status = await requestAuthStatus();
      if (!isLockScreenProbeActive()) return status;
      if (status && status.unlocked === true) {
        await completeAuthUnlock(status, { source });
        return status;
      }
      if (status && typeof status === 'object') {
        applyAuthStatus(status);
        if (Number(status.retry_after) > 0 && authRetryUntil <= Date.now()) showAuthRetry(status.retry_after);
      }
      return status;
    } catch (_) {
      // 自动探测遇到网络抖动时保持锁屏现状，不打扰正在输入的用户。
      return null;
    } finally {
      lockProbeInFlight = false;
    }
  }

  function resetUnlockProbeUi() {
    const btn = $('unlockProbeBtn');
    if (btn) {
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    }
    const label = $('unlockProbeLabel');
    if (label) label.textContent = '检测节点 / 刷新';
    const statusEl = $('unlockProbeStatus');
    if (statusEl) {
      statusEl.hidden = true;
      statusEl.textContent = '';
    }
  }

  async function completeAuthUnlock(status, options = {}) {
    if (authUnlockPromise) return authUnlockPromise;
    const source = options && options.source ? options.source : 'login';
    const fromProbe = source === 'auto-probe' || source === 'manual-probe';
    if (!isAuthLocked() && state.authInfo?.unlocked === true && !pendingStartupCompletion) {
      const overlay = $('lockOverlay');
      if (overlay) { overlay.hidden = true; overlay.setAttribute('aria-hidden', 'true'); }
      stopLockScreenProbe();
      resetUnlockProbeUi();
      return Promise.resolve();
    }
    authUnlockPromise = (async () => {
      stopLockScreenProbe();
      if (status && typeof status === 'object') applyAuthStatus(status);
      setAuthLockedAttribute(false);
      try { if (typeof window !== 'undefined') window.scrollTo?.(0, 0); } catch (_) {}
      // 解锁进入工作台后触发一次安全视口同步（仅独立 PWA 苹果触控设备生效），防止残留放大或偏移。
      try { if (typeof window !== 'undefined' && typeof window.__tailaiScheduleViewportSync === 'function') window.__tailaiScheduleViewportSync(); } catch (_) {}
      clearAuthRetry();
      resetUnlockProbeUi();
      const pwdInp = $('unlockInput');
      if (pwdInp) { pwdInp.value = ''; pwdInp.type = 'password'; }
      const toggleBtn = $('unlockTogglePwd');
      if (toggleBtn) {
        toggleBtn.textContent = '显示';
        toggleBtn.setAttribute('aria-pressed', 'false');
      }
      const overlay = $('lockOverlay');
      if (overlay) {
        overlay.hidden = true;
        overlay.setAttribute('aria-hidden', 'true');
      }
      // 登录恢复后的扩展角标延后到空闲帧初始化；旧构建/测试注入本段时仍可回落到微任务。
      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(() => initUnlockedExtensions(), { timeout: 600 });
      } else {
        Promise.resolve().then(() => initUnlockedExtensions());
      }
      try {
        await loadBootstrap();
        lockProbeCooldownUntil = 0;
        if (pendingStartupCompletion) {
          restoreDraft('new');
          if (typeof initNativeClientBridge === 'function') void initNativeClientBridge();
          const complete = pendingStartupCompletion;
          pendingStartupCompletion = null;
          complete();
        }
      } catch (err) {
        if (err?.authLocked || err?.status === 401 || err?.message === '需要登录验证') {
          lockProbeCooldownUntil = Date.now() + 4000;
          return;
        }
        showToast(err?.message || '登录成功，但工作台加载失败，请刷新重试');
        return;
      }
      if (fromProbe) {
        const bypass = status && status.admin_node_bypass === true;
        if (typeof showToast === 'function') showToast(bypass ? '已识别管理员节点，已自动登录' : '已恢复登录状态');
      }
    })().finally(() => { authUnlockPromise = null; });
    return authUnlockPromise;
  }

  // 统一唤起管理员登录页；预期锁屏不输出 console.error。
  function openLockScreen(customHint, authStatus, skipStatusFetch = false) {
    if (typeof document === 'undefined') return;
    const overlay = $('lockOverlay');
    if (!overlay) return;
    setAuthLockedAttribute(true);
    clearLockedSensitiveDom();
    if (typeof stopIdleDetail === 'function') stopIdleDetail();
    if (typeof clearDetailCache === 'function') clearDetailCache();
    else if (typeof detailCache !== 'undefined' && detailCache && typeof detailCache.clear === 'function') detailCache.clear();
    if (typeof closeSheet === 'function') closeSheet();
    const ptyOverlay = $('ptyOverlay');
    if (ptyOverlay) ptyOverlay.hidden = true;
    // 锁屏时仅断开前端 WebSocket 连接与隐藏侧边停靠条，不销毁服务端后台终端进程。
    if (Array.isArray(state.ptySessions)) {
      for (const entry of state.ptySessions) {
        if (entry?.delayedSlashTimer) clearTimeout(entry.delayedSlashTimer);
        if (entry?.ws) { try { entry.ws.close(); } catch (_) {} entry.ws = null; }
      }
      state.ptySessions = [];
    }
    state.ptySessionMap = {};
    state.activePtyId = '';
    state.ptyHidden = true;
    if (state.ptyWs) { try { state.ptyWs.close(); } catch (_) {} state.ptyWs = null; }
    state.ptyNeedsRefresh = false;
    state.returnAccountPanel = '';
    state.ptyAccountEngine = '';
    state.ptyAccountId = '';
    if (typeof syncPtyDockAndBadge === 'function') syncPtyDockAndBadge();
    if (state.eventsWs) { try { state.eventsWs.close(); } catch (_) {} state.eventsWs = null; }
    state.threads = [];
    state.workspaces = [];
    state.messages = [];
    state.activeThread = null;
    state.activePcSessionId = '';
    state.workspaceDir = '';
    try { state.liveProgress?.clear?.(); } catch (_) {}

    clearAuthRetry();
    const hintEl = $('unlockHint'), titleEl = $('unlockTitle');
    if (titleEl) titleEl.textContent = '登录 CrewDeck';
    if (hintEl) hintEl.textContent = customHint || '请输入管理员账号与密码';
    overlay.hidden = false;
    overlay.setAttribute('aria-hidden', 'false');

    const userInp = $('unlockUser'), pwdInp = $('unlockInput');
    if (pwdInp) pwdInp.value = '';
    const rememberedUser = state.authInfo?.unlocked === true ? String(state.authInfo?.username || '').trim() : '';
    if (userInp && !userInp.value.trim() && rememberedUser) userInp.value = rememberedUser;
    if (typeof focusWithoutKeyboard === 'function') focusWithoutKeyboard(userInp && !userInp.value.trim() ? userInp : pwdInp);

    const applyStatus = status => {
      if (!status || typeof status !== 'object') return;
      applyAuthStatus(status);
      if (status.retry_after > 0) showAuthRetry(status.retry_after);
    };
    if (authStatus) applyStatus(authStatus);
    else if (!skipStatusFetch) {
      // 运行中 401 必须重新探测，不能复用启动时可能已过期的 unlocked 结果。
      requestAuthStatus().then(applyStatus).catch(() => {});
    }
    if (isAuthLocked()) startLockScreenProbe();
  }

  // 附件统一限制，供上传、预览与接力提示等分片共享。
  const ATTACHMENT_MAX_COUNT = 8;
  const ATTACHMENT_MAX_BYTES = 200 * 1024 * 1024;
  const ATTACHMENT_MAX_LABEL = '200 MiB';

  // 同时识别浏览器 File 与后端附件元数据中的视频类型和扩展名。
  function isVideoAttachment(item) {
    if (!item) return false;
    if (item.is_video === true || item.is_video === 1 || item.is_video === '1' || item.is_video === 'true') return true;
    if ([item.mime, item.type].some(value => String(value || '').trim().toLowerCase().startsWith('video/'))) return true;
    return [item.name, item.rel_path].some(value => {
      const path = String(value || '').trim().toLowerCase();
      return /\.(mp4|mov|webm|m4v|mkv|3gp|avi|ogv)(?:[?#].*)?$/.test(path);
    });
  }

  // 将字节数格式化为简洁的 KB/MB 等展示文本。
  function formatAttachmentSize(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let size = value;
    let unitIndex = 0;
    while (size >= 1024 && unitIndex < units.length - 1) {
      size /= 1024;
      unitIndex += 1;
    }
    const digits = unitIndex === 0 || size >= 100 ? 0 : 1;
    return `${Number(size.toFixed(digits))} ${units[unitIndex]}`;
  }

  // 按统一接口构造 multipart 请求，载荷与文件分别放入约定字段。
  function buildAttachmentFormData(payload, files) {
    const formData = new FormData();
    formData.append('payload', JSON.stringify(payload || {}));
    for (const file of Array.from(files || [])) {
      formData.append('files', file, file.name || 'attachment');
    }
    return formData;
  }

  // 请求、界面状态、上下文指标与会话导航。
  async function apiFetch(path, opts = {}) {
    const finish=opts.silent ? ()=>{} : requestFeedback(opts.method && opts.method!=='GET');
    // 仅为显式声明有限正超时的请求创建控制器，普通请求与长流式请求保持原有行为。
    const timeoutMs = Number(opts.timeoutMs);
    const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
    const controller = hasTimeout ? new AbortController() : null;
    const externalSignal = opts.signal;
    let timer = null, timedOut = false;
    const abortFromExternal = () => controller?.abort();
    if (controller) {
      if (externalSignal?.aborted) controller.abort();
      else externalSignal?.addEventListener?.('abort', abortFromExternal, {once:true});
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }
    const {timeoutMs: _timeoutMs, timeoutMessage: _timeoutMessage, ...fetchOpts} = opts;
    if (controller) fetchOpts.signal = controller.signal;
    try {
    const isFormData = typeof FormData !== 'undefined' && opts.body instanceof FormData;
    const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    // multipart 边界必须由浏览器生成，不能保留调用方误设的 JSON Content-Type。
    if (isFormData) {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'content-type') delete headers[key];
      }
    }
    const resp = await fetch(path, Object.assign({ credentials: 'same-origin' }, fetchOpts, { headers }));
    if (resp.status === 401) {
      // 401 是预期锁屏：清理敏感显示并静默打开登录页。
      openLockScreen();
      throw Object.assign(new Error('需要登录验证'), { status: 401, authLocked: true });
    }
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const retryAfter = Number(resp.headers?.get?.('Retry-After'));
      throw Object.assign(new Error(data.detail || data.error || `HTTP ${resp.status}`), {
        status: resp.status,
        retryAfter: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 0
      });
    }
    // 启动响应只保留引擎界面能力，供各分片统一读取且不重复缓存整份 bootstrap。
    if (String(path).split('?')[0] === '/api/bootstrap' && data && typeof data === 'object' && !Array.isArray(data)) {
      if (typeof applyRuntimeProfile === 'function') applyRuntimeProfile(data.runtime);
      state.bootstrap = {engine_ui_meta: data.engine_ui_meta && typeof data.engine_ui_meta === 'object' && !Array.isArray(data.engine_ui_meta) ? data.engine_ui_meta : {}};
    }
    const liveStamp = resp.headers?.get?.('X-TailAI-Live-Stamp');
    if (liveStamp && data && typeof data === 'object' && !Array.isArray(data)) {
      Object.defineProperty(data, '_liveStamp', { value: liveStamp, enumerable: false, configurable: true });
    }
    return data;
    } catch (err) {
      // 只转换本请求超时导致的取消；调用方主动取消仍保留原始 AbortError。
      if (timedOut && err?.name === 'AbortError') {
        const timeoutError = new Error(opts.timeoutMessage || '请求超时，请稍后重试');
        timeoutError.code = 'TIMEOUT';
        if (!opts.silent && typeof showToast === 'function') showToast(timeoutError.message);
        throw timeoutError;
      }
      throw err;
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (controller) externalSignal?.removeEventListener?.('abort', abortFromExternal);
      finish();
    }
  }

  // 推送环境检测：兼容 iPadOS 桌面 UA，并对极简测试沙盒保持无副作用。
  function detectPushEnv() {
    const nav = typeof navigator !== 'undefined' ? navigator : undefined;
    const win = typeof window !== 'undefined' ? window : undefined;
    const platform = String(nav?.platform || win?.navigator?.platform || '');
    const ua = String(nav?.userAgent || win?.navigator?.userAgent || '');
    const maxTouchPoints = Number(nav?.maxTouchPoints || win?.navigator?.maxTouchPoints || 0);
    const isAppleTouch = /iPad|iPhone|iPod/i.test(ua) || (platform === 'MacIntel' && maxTouchPoints > 1);
    let isStandalone = nav?.standalone === true;
    try {
      isStandalone = isStandalone || (typeof win?.matchMedia === 'function' && win.matchMedia('(display-mode: standalone)').matches === true);
    } catch (_) {}
    const isSecureContext = win?.isSecureContext === true || globalThis.isSecureContext === true;
    const notificationCtor = typeof Notification !== 'undefined' ? Notification : win?.Notification;
    const hasNotification = typeof notificationCtor === 'function' || (typeof notificationCtor === 'object' && notificationCtor !== null);
    const hasServiceWorker = Boolean(nav?.serviceWorker);
    const hasPushManager = typeof win?.PushManager === 'function' || typeof PushManager === 'function';
    const canWebPush = isSecureContext && hasNotification && hasServiceWorker && hasPushManager;
    const reasonCode = isAppleTouch && !isStandalone ? 'ios_need_pwa'
      : !isSecureContext ? 'need_https'
        : !canWebPush ? 'unsupported' : 'ok';
    const reasonText = {
      ok: '当前环境支持 Web Push 系统推送',
      ios_need_pwa: 'iPad/iPhone 请用 Safari 点「分享 → 添加到主屏幕」后打开以开启锁屏推送',
      need_https: '需通过 HTTPS 地址（如 https://ai.example.com）打开才支持系统推送',
      unsupported: '当前浏览器不支持系统推送，可配置 Bark 作为备用通知渠道'
    }[reasonCode];
    const deviceLabel = isAppleTouch ? 'iPad/iPhone' : platform ? platform + ' 浏览器' : '未知设备';
    return {isAppleTouch, isStandalone, isSecureContext, hasNotification, hasServiceWorker, hasPushManager, canWebPush, reasonCode, reasonText, deviceLabel, platform, notificationPermission: notificationCtor?.permission || 'unsupported'};
  }

  // 权限请求必须由用户手势同步发起，并兼容 Promise 与旧版回调两种签名。
  function requestNotificationPermission(notificationCtor) {
    if (notificationCtor?.permission === 'granted') return {permission: 'granted', error: ''};
    if (notificationCtor?.permission === 'denied') return {permission: 'denied', error: ''};
    const requestPermission = notificationCtor?.requestPermission;
    if (typeof requestPermission !== 'function') {
      return {permission: notificationCtor?.permission || 'denied', error: '当前浏览器不支持请求通知权限'};
    }
    const failure = err => ({permission: notificationCtor?.permission || 'denied', error: err?.message || String(err)});
    // 统一在 Promise 执行器内同步发起，只调用一次并同时接收回调、返回值与 Promise。
    return new Promise(resolve => {
      let settled = false;
      const finish = permission => {
        if (settled) return;
        settled = true;
        const finalPermission = typeof permission === 'string' ? permission : notificationCtor?.permission || 'denied';
        resolve({permission: finalPermission, error: ''});
      };
      try {
        const result = requestPermission.call(notificationCtor, finish);
        if (result && typeof result.then === 'function') Promise.resolve(result).then(finish, err => {
          if (settled) return;
          settled = true;
          resolve(failure(err));
        });
        else if (typeof result === 'string') finish(result);
      } catch (err) {
        if (!settled) {
          settled = true;
          resolve(failure(err));
        }
      }
    });
  }

  // 权限说明按设备与失败类型区分，避免苹果主屏应用被误判为浏览器设置问题。
  function notificationPermissionErrorText(env, permResult) {
    if (permResult?.error) return `通知权限申请失败：${permResult.error}，请直接点击重试`;
    if (permResult?.permission === 'denied') {
      return env?.isAppleTouch
        ? '通知权限已被 iPad/iPhone 系统拒绝，请在「设置 → 通知 → CrewDeck」开启允许通知；若列表无 CrewDeck 或仍受限，请移除主屏图标后用 Safari 重新「添加到主屏幕」'
        : '通知权限已被浏览器阻止，请点击地址栏站点图标允许通知后重试';
    }
    if (permResult?.permission === 'default') {
      return env?.isAppleTouch
        ? '请在 iPad/iPhone 系统授权弹窗中点「允许」；若主屏应用未弹出授权，请移除主屏图标后用 Safari 重新「添加到主屏幕」'
        : '请在浏览器通知授权弹窗中点「允许」后重试';
    }
    return '未获得通知权限，请直接点击重试';
  }

  // 应用角标属可选能力，异步拒绝与沙盒缺省均不能影响待办界面。
  function syncAppBadge(count) {
    try {
      const nav = typeof navigator !== 'undefined' ? navigator : undefined;
      const value = Number(count);
      const normalized = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
      let operation;
      if (normalized > 0 && typeof nav?.setAppBadge === 'function') operation = nav.setAppBadge(normalized);
      else if (normalized === 0 && typeof nav?.clearAppBadge === 'function') operation = nav.clearAppBadge();
      if (operation && typeof operation.then === 'function') Promise.resolve(operation).catch(() => {});
    } catch (_) {}
  }

  // 解码 VAPID 所需的 base64url 公钥，不依赖 Node 的 Buffer。
  function urlBase64ToUint8Array(base64String) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const input = String(base64String || '').replace(/\s+/g, '').replace(/=+$/, '');
    if (!input || /[^A-Za-z0-9_-]/.test(input)) throw new Error('VAPID 公钥格式无效');
    const output = [];
    let buffer = 0, bits = 0;
    for (const char of input) {
      const value = alphabet.indexOf(char);
      if (value < 0) throw new Error('VAPID 公钥格式无效');
      buffer = (buffer << 6) | value;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        output.push((buffer >> bits) & 255);
      }
    }
    return new Uint8Array(output);
  }

  // 当前设备订阅 ID 同时保存在内存与本地存储，供多台苹果设备精准区分。
  function setLocalPushSubId(id) {
    const value = id == null || id === '' ? '' : id;
    state.localPushSubId = value;
    try {
      if (typeof localStorage !== 'undefined') {
        if (value) localStorage.setItem('tailai_push_sub_id', String(value));
        else if (typeof localStorage.removeItem === 'function') localStorage.removeItem('tailai_push_sub_id');
        else localStorage.setItem('tailai_push_sub_id', '');
      }
    } catch (_) {}
  }

  // 将 Safari / WebKit 返回的订阅密钥字节转换为 base64url 字符串。
  function pushKeyToBase64Url(value) {
    if (!value) return '';
    const bytes = ArrayBuffer.isView?.(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      : value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let output = '', buffer = 0, bits = 0;
    for (const byte of bytes) {
      buffer = (buffer << 8) | byte;
      bits += 8;
      while (bits >= 6) {
        bits -= 6;
        output += alphabet[(buffer >> bits) & 63];
      }
    }
    if (bits) output += alphabet[(buffer << (6 - bits)) & 63];
    return output;
  }

  // 读取当前浏览器订阅并同步本地端点，注册表不可用时按无订阅处理。
  async function refreshLocalPushEndpoint() {
    let subscription = null;
    try {
      const container = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
      if (container) {
        let registration;
        if (typeof container.getRegistration === 'function') registration = await container.getRegistration();
        else if (typeof container.ready?.then === 'function') registration = await container.ready;
        if (typeof registration?.pushManager?.getSubscription === 'function') subscription = await registration.pushManager.getSubscription();
      }
    } catch (_) {}
    state.localPushEndpoint = typeof subscription?.endpoint === 'string' ? subscription.endpoint : '';
    let storedSubId = '';
    try {
      if (typeof localStorage !== 'undefined') storedSubId = localStorage.getItem('tailai_push_sub_id') || '';
    } catch (_) {}
    // 本地仍有订阅时恢复设备 ID，无订阅时彻底清除，避免误删其他设备记录。
    setLocalPushSubId(subscription ? (storedSubId || state.localPushSubId || '') : '');
    return subscription;
  }

  // 推送配置按页面会话缓存，force 用于订阅变更后立即拉取服务端最新列表。
  async function loadPushConfig(force = false) {
    if (!force && state.pushConfig && typeof state.pushConfig === 'object') {
      await refreshLocalPushEndpoint();
      return state.pushConfig;
    }
    const config = await apiFetch('/api/push/config', {silent: true});
    state.pushConfig = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
    await refreshLocalPushEndpoint();
    return state.pushConfig;
  }

  // 权限申请保留在用户点击调用链中，注册成功后再同步桌面通知偏好。
  async function subscribeWebPush(options = {}) {
    const {skipPermissionRequest = false, silentPermissionToast = false} = options;
    state.lastPushPermissionError = '';
    const env = detectPushEnv();
    if (env.reasonCode !== 'ok') {
      showToast(env.reasonCode === 'ios_need_pwa'
        ? 'iPad/iPhone 请用 Safari 点「分享 → 添加到主屏幕」后打开以开启锁屏推送，或先在设置中配置 Bark'
        : env.reasonCode === 'need_https'
          ? '需通过 HTTPS 地址（如 https://ai.example.com）打开才支持系统推送，或先在设置中配置 Bark'
          : env.reasonText);
      return null;
    }
    const notificationCtor = typeof Notification !== 'undefined' ? Notification : window?.Notification;
    let permResult = {permission: notificationCtor?.permission, error: ''};
    // 此调用必须发生在首个 await 之前，确保 iPad 保留用户手势上下文。
    if (notificationCtor?.permission !== 'granted') {
      if (skipPermissionRequest) {
        // 调用方刚在用户手势中获得授权，除明确拒绝外均沿用该授权结果。
        permResult = notificationCtor?.permission === 'denied'
          ? {permission: 'denied', error: ''}
          : {permission: 'granted', error: ''};
      } else {
        permResult = await requestNotificationPermission(notificationCtor);
      }
    }
    if (permResult.permission !== 'granted') {
      const msg = notificationPermissionErrorText(env, permResult);
      state.lastPushPermissionError = msg;
      if (!silentPermissionToast) showToast(msg);
      return null;
    }
    const config = state.pushConfig?.vapid_public_key ? state.pushConfig : await loadPushConfig(true);
    const vapidKey = config?.vapid_public_key;
    if (!vapidKey) throw new Error('服务端尚未配置 VAPID 公钥');
    const applicationServerKey = urlBase64ToUint8Array(vapidKey);
    const container = navigator.serviceWorker;
    if (typeof container?.ready?.then !== 'function' || typeof window.PushManager !== 'function') throw new Error('当前浏览器无法创建 Web Push 订阅');
    let registration = typeof container.getRegistration === 'function' ? await container.getRegistration() : undefined;
    // iPadOS 可能已有注册记录但尚未进入 ready，先主动注册可避免空等。
    if (!registration && typeof container.register === 'function') registration = await container.register('/sw.js');
    // 冷启动注册对象可能尚未激活，必须等待 active 注册完成后再访问 pushManager。
    if (!registration?.active && typeof container.ready?.then === 'function') registration = await container.ready;
    if (typeof registration?.pushManager?.subscribe !== 'function') throw new Error('当前浏览器无法创建 Web Push 订阅');
    const readSubscriptionKeys = subscription => subscription.toJSON?.()?.keys || {
      p256dh: pushKeyToBase64Url(subscription.getKey?.('p256dh')),
      auth: pushKeyToBase64Url(subscription.getKey?.('auth'))
    };
    let subscription = typeof registration.pushManager.getSubscription === 'function'
      ? await registration.pushManager.getSubscription() : null;
    let keys = subscription ? readSubscriptionKeys(subscription) : null;
    // 已有完整订阅直接复用，只有缺少密钥时才退订重建，避免 InvalidStateError。
    if (subscription?.endpoint && (!keys?.p256dh || !keys?.auth)) {
      if (typeof subscription.unsubscribe === 'function') await subscription.unsubscribe();
      subscription = null;
      keys = null;
    }
    if (!subscription?.endpoint) {
      subscription = await registration.pushManager.subscribe({userVisibleOnly: true, applicationServerKey});
      keys = readSubscriptionKeys(subscription);
    }
    let replaceSubId = '';
    try {
      if (typeof localStorage !== 'undefined') replaceSubId = localStorage.getItem('tailai_push_sub_id') || '';
    } catch (_) {}
    const pushDeviceId = typeof getLocalPushDeviceId === 'function' ? getLocalPushDeviceId() : '';
    const res = await apiFetch('/api/push/subscriptions', {method: 'POST', silent: true, body: JSON.stringify({
      endpoint: subscription.endpoint,
      keys,
      user_agent: navigator.userAgent || '',
      label: env.deviceLabel,
      platform: env.platform,
      device_id: pushDeviceId,
      replace_id: replaceSubId
    })});
    state.localPushEndpoint = subscription.endpoint || '';
    if (typeof computePushEndpointHash === 'function') {
      state.localPushEndpointHash = subscription.endpoint ? await computePushEndpointHash(subscription.endpoint) : '';
    }
    setLocalPushSubId(res?.subscription?.id);
    saveUiPrefs({browser_notify: true});
    await loadPushConfig(true);
    // 新订阅可能被服务端配置开关暂时禁用，注册成功后自动开启。
    if (state.pushConfig?.web_push_enabled === false) await savePushSettings({web_push_enabled: true});
    return subscription;
  }

  // 取消本机订阅并通知服务端删除，服务端已失效时仍完成本地清理。
  async function unsubscribeWebPush() {
    const subscription = await refreshLocalPushEndpoint();
    const endpoint = subscription?.endpoint || state.localPushEndpoint || '';
    if (subscription && typeof subscription.unsubscribe === 'function') await subscription.unsubscribe();
    state.localPushEndpoint = '';
    state.localPushEndpointHash = '';
    setLocalPushSubId('');
    await apiFetch('/api/push/unsubscribe', {method: 'POST', silent: true, body: JSON.stringify({endpoint})});
    await loadPushConfig(true);
  }

  // 设置页可删除服务端保存的任意设备订阅。
  async function removePushSubscription(subId) {
    await apiFetch('/api/push/subscriptions/' + encodeURIComponent(subId), {method: 'DELETE', silent: true});
    await loadPushConfig(true);
  }

  // 保存 Bark、Webhook 等服务端推送配置。
  async function savePushSettings(patch) {
    const config = await apiFetch('/api/push/config', {method: 'POST', silent: true, body: JSON.stringify(patch || {})});
    state.pushConfig = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
    await refreshLocalPushEndpoint();
    return state.pushConfig;
  }

  // 发送测试推送并保留服务端回执供设置页展示。
  async function sendPushTest(channel = 'all', subscriptionId = '') {
    return apiFetch('/api/push/test', {method: 'POST', silent: true, body: JSON.stringify({channel, subscription_id: subscriptionId})});
  }

  // 主题预设与强调色的统一色值工具：首屏脚本使用同一套 WCAG 相对亮度规则。
  const THEME_PRESET_BACKGROUNDS = Object.freeze({
    default: Object.freeze({light: '#f6f7fa', dark: '#181818'}),
    linear: Object.freeze({light: '#f8f9fb', dark: '#0b0d10'}),
    paper: Object.freeze({light: '#faf9f6', dark: '#161513'}),
  });
  function readThemeStorage(key) {
    try { return localStorage.getItem(key); } catch (_) { return null; }
  }
  function writeThemeStorage(key, value) {
    try { localStorage.setItem(key, value); } catch (_) {}
  }
  function normalizeThemePreset(value) {
    return value === 'linear' || value === 'paper' ? value : 'default';
  }
  function parseAccentColor(value) {
    if (typeof value !== 'string') return '';
    const hex = value.trim().toLowerCase();
    return /^#[0-9a-f]{6}$/.test(hex) ? hex : '';
  }
  function normalizeAccentColor(value) { return parseAccentColor(value); }
  function relativeLuminance(hex) {
    const channels = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255)
      .map(value => value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4));
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  }
  function contrastRatio(first, second) {
    const a = relativeLuminance(first), b = relativeLuminance(second);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }
  function accentInkColor(hex) {
    return contrastRatio(hex, '#ffffff') >= 4.5 ? '#ffffff' : '#111111';
  }
  function accentRingColor(hex, theme) {
    const target = theme === 'dark' ? '#ffffff' : '#111111';
    const mixed = [1, 3, 5].map(index => {
      const base = parseInt(hex.slice(index, index + 2), 16);
      const edge = parseInt(target.slice(index, index + 2), 16);
      return Math.round(base * 0.62 + edge * 0.38).toString(16).padStart(2, '0');
    }).join('');
    return `#${mixed}`;
  }
  function currentThemeBackground() {
    const root = document.documentElement;
    const theme = root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    const preset = normalizeThemePreset(root.getAttribute('data-theme-preset'));
    try {
      const value = String((typeof getComputedStyle === 'function' ? getComputedStyle(root) : window.getComputedStyle?.(root))?.getPropertyValue?.('--bg') || '').trim().toLowerCase();
      if (/^#[0-9a-f]{6}$/.test(value)) return value;
    } catch (_) {}
    return THEME_PRESET_BACKGROUNDS[preset][theme];
  }
  function refreshThemePresentation() {
    const root = document.documentElement;
    const theme = root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    const themeBtn = $('themeBtn');
    if (themeBtn) themeBtn.innerHTML = `<span>${theme === 'dark' ? ICONS.sun : ICONS.moon}</span>`;
    const meta = $('metaThemeColor');
    if (meta) meta.setAttribute('content', currentThemeBackground());
    if (typeof document.querySelectorAll === 'function' && typeof renderDiagram === 'function') {
      document.querySelectorAll('.mermaid-stage').forEach(stage => renderDiagram(stage));
    }
    if (typeof syncThemeToNativeShell === 'function') syncThemeToNativeShell(theme, currentThemeBackground());
  }
  function applyTheme(t) {
    const theme = t === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', theme);
    writeThemeStorage('tailai_theme', theme);
    // 自定义强调色的柔光透明度与焦点环保留值随明暗模式重新派生，但不触发远端回写。
    const accent = typeof state !== 'undefined' ? normalizeAccentColor(state.uiPrefs?.accent_color) : '';
    if (accent) applyAccentColor(accent, {persist: false, present: false});
    refreshThemePresentation();
  }
  function applyThemePreset(preset, {persist = true, present = true} = {}) {
    const value = normalizeThemePreset(preset);
    document.documentElement.setAttribute('data-theme-preset', value);
    writeThemeStorage('tailai_theme_preset', value);
    if (typeof state !== 'undefined' && state.uiPrefs) state.uiPrefs.theme_preset = value;
    if (persist && typeof saveUiPrefs === 'function') saveUiPrefs({theme_preset: value});
    if (present) refreshThemePresentation();
    return value;
  }
  function applyAccentColor(hex, {persist = true, present = true} = {}) {
    const value = normalizeAccentColor(hex);
    const root = document.documentElement;
    writeThemeStorage('tailai_accent_color', value);
    if (typeof state !== 'undefined' && state.uiPrefs) state.uiPrefs.accent_color = value;
    if (value) {
      const theme = root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
      const rgb = [1, 3, 5].map(index => parseInt(value.slice(index, index + 2), 16));
      root.setAttribute('data-custom-accent', '1');
      root.style.setProperty('--accent', value);
      root.style.setProperty('--accent-soft', `rgba(${rgb.join(', ')}, ${theme === 'dark' ? '0.20' : '0.10'})`);
      root.style.setProperty('--accent-ring', accentRingColor(value, theme));
      root.style.setProperty('--accent-ink', accentInkColor(value));
    } else {
      root.removeAttribute('data-custom-accent');
      for (const name of ['--accent', '--accent-soft', '--accent-ring', '--accent-ink']) root.style.removeProperty(name);
    }
    if (persist && typeof saveUiPrefs === 'function') saveUiPrefs({accent_color: value});
    if (present) refreshThemePresentation();
    return value;
  }
  function applyChatWidth(mode) {
    const val = mode === 'wide' || mode === 'standard' ? mode : 'full';
    document.documentElement.setAttribute('data-chat-width', val);
    try { localStorage.setItem('tailai_chat_width', val); } catch (_) {}
  }

  function isTouchLayout(){return typeof matchMedia==='function' && matchMedia('(pointer: coarse)').matches;}
  function focusWithoutKeyboard(element){if(!isTouchLayout())element?.focus?.({preventScroll:true});}
  function floatingSidebar(){return window.innerWidth<=860 || (window.innerHeight<=500 && window.innerWidth>window.innerHeight);}
  function popoverBounds(){
    const view=window.visualViewport, left=view?.offsetLeft||0, top=view?.offsetTop||0;
    const right=left+(view?.width||innerWidth),bottom=top+(view?.height||innerHeight);
    return {left:left+8,right:right-8,top:Math.min(bottom-8,Math.max(top,document.querySelector?.('.floating-header')?.getBoundingClientRect().bottom||0)+8),bottom:bottom-8};
  }
  function isZeroRect(rect){return !rect || ((Number(rect.width)||0)===0 && (Number(rect.height)||0)===0);}
  // 通用局部滚动：仅在指定或最近的可滚祖先容器内调整 scrollTop/scrollLeft，
  // 绝不调用原生整页滚动定位牵动外层弹窗或页面滚动；mock 环境缺几何信息时静默降级。
  function scrollChildIntoContainer(container, child, opts = {}) {
    // 兼容只传目标子节点（自动向上寻找最近可滚祖先）的调用形式。
    if (child == null) { child = container; container = null; }
    else if (container && typeof container === 'object' && child && typeof child === 'object' &&
      typeof child.getBoundingClientRect !== 'function' && !child.nodeType && !child.parentElement && !child.parentNode) {
      opts = child; child = container; container = null;
    }
    if (!child || typeof child !== 'object') return false;
    const options = opts && typeof opts === 'object' ? opts : {};
    const styleOf = el => {
      try { if (typeof getComputedStyle === 'function') return getComputedStyle(el); } catch (_) {}
      return el?.style || {};
    };
    const isScrollable = el => {
      if (!el || typeof el !== 'object') return false;
      const style = styleOf(el);
      const overflowY = String(style?.overflowY || style?.overflow || '');
      if (!/(auto|scroll|overlay)/i.test(overflowY)) return false;
      const scrollHeight = Number(el.scrollHeight), clientHeight = Number(el.clientHeight);
      if (!Number.isFinite(scrollHeight) || !Number.isFinite(clientHeight)) return true;
      return scrollHeight > clientHeight;
    };
    const doc = typeof document !== 'undefined' ? document : null;
    if (!container) {
      let parent = child.parentElement || child.parentNode || null;
      while (parent && parent !== doc?.body && parent !== doc?.documentElement && parent !== doc) {
        if (isScrollable(parent)) { container = parent; break; }
        parent = parent.parentElement || parent.parentNode || null;
      }
    }
    if (!container || typeof container !== 'object') return false;
    const readRect = el => {
      try {
        if (el && typeof el.getBoundingClientRect === 'function') {
          const rect = el.getBoundingClientRect();
          if (rect && Number.isFinite(Number(rect.top)) && Number.isFinite(Number(rect.bottom)) &&
            Number.isFinite(Number(rect.left)) && Number.isFinite(Number(rect.right))) {
            const left = Number(rect.left), right = Number(rect.right), top = Number(rect.top), bottom = Number(rect.bottom);
            return {
              top, bottom, left, right,
              width: Number.isFinite(Number(rect.width)) ? Number(rect.width) : right - left,
              height: Number.isFinite(Number(rect.height)) ? Number(rect.height) : bottom - top
            };
          }
        }
      } catch (_) {}
      return null;
    };
    const childRect = readRect(child), boxRect = readRect(container);
    if (!childRect || !boxRect) {
      // 非标准 mock 缺少 getBoundingClientRect 时退化为 offset 计算，仍只改目标容器。
      if (typeof child.offsetTop === 'number' && typeof container.scrollTop === 'number') {
        const block = String(options.block || 'nearest').toLowerCase();
        const viewport = Number(container.clientHeight) || 0;
        const height = Number(child.offsetHeight) || 0;
        const current = Number(container.scrollTop) || 0;
        const offset = Number(child.offsetTop) || 0;
        let next = current;
        if (block === 'center') next = Math.max(0, offset - Math.max(0, (viewport - height) / 2));
        else if (block === 'start') next = Math.max(0, offset);
        else if (offset < current) next = Math.max(0, offset);
        else if (viewport && offset + height > current + viewport) next = Math.max(0, offset + height - viewport);
        if (Number.isFinite(next) && Math.abs(next - current) > 0.5) container.scrollTop = next;
        return true;
      }
      return false;
    }
    const block = String(options.block || 'nearest').toLowerCase();
    const inline = String(options.inline || 'nearest').toLowerCase();
    const currentTop = Number(container.scrollTop) || 0;
    let deltaTop = 0;
    if (block === 'center') deltaTop = (childRect.top - boxRect.top) - ((boxRect.height - childRect.height) / 2);
    else if (block === 'start') deltaTop = childRect.top - boxRect.top;
    else if (childRect.top < boxRect.top) deltaTop = childRect.top - boxRect.top;
    else if (childRect.bottom > boxRect.bottom) deltaTop = childRect.bottom - boxRect.bottom;
    let nextTop = currentTop + deltaTop;
    const maxTop = Number(container.scrollHeight) - Number(container.clientHeight);
    if (Number.isFinite(maxTop) && Number(container.clientHeight) > 0) nextTop = Math.min(maxTop, nextTop);
    nextTop = Math.max(0, nextTop);
    if (Number.isFinite(nextTop) && Math.abs(nextTop - currentTop) > 0.5) container.scrollTop = nextTop;

    const currentLeft = Number(container.scrollLeft) || 0;
    let deltaLeft = 0;
    if (inline === 'center') deltaLeft = (childRect.left - boxRect.left) - ((boxRect.width - childRect.width) / 2);
    else if (inline === 'start') deltaLeft = childRect.left - boxRect.left;
    else if (childRect.left < boxRect.left) deltaLeft = childRect.left - boxRect.left;
    else if (childRect.right > boxRect.right) deltaLeft = childRect.right - boxRect.right;
    if (deltaLeft !== 0) {
      let nextLeft = currentLeft + deltaLeft;
      const maxLeft = Number(container.scrollWidth) - Number(container.clientWidth);
      if (Number.isFinite(maxLeft) && Number(container.clientWidth) > 0) nextLeft = Math.min(maxLeft, nextLeft);
      nextLeft = Math.max(0, nextLeft);
      if (Number.isFinite(nextLeft) && Math.abs(nextLeft - currentLeft) > 0.5) container.scrollLeft = nextLeft;
    }
    return true;
  }
  if (typeof window !== 'undefined') window.scrollChildIntoContainer = scrollChildIntoContainer;
  // 隐藏锚点兜底：锚点按钮被响应式样式收起时，按可视视口居中并贴近输入岛上方安全定位，绝不落到左上角。
  function placeHiddenAnchorPopover(pop,dock=false){
    const bounds=popoverBounds(),view=window.visualViewport;
    const vw=view?.width||innerWidth||document.documentElement?.clientWidth||390;
    const vh=view?.height||innerHeight||document.documentElement?.clientHeight||844;
    const vLeft=view?.offsetLeft||0,vTop=view?.offsetTop||0;
    const island=document.querySelector?.('.composer-island')?.getBoundingClientRect?.();
    const hasIsland=island && !isZeroRect(island);
    const safeBottom=Math.max(bounds.top+120,Math.min(bounds.bottom,hasIsland?island.top-8:vTop+vh-12));
    const height=Math.max(120,Math.min(Math.round((dock?vh*.78:vh*.72)),Math.round(safeBottom-bounds.top)));
    const width=Math.min(pop.offsetWidth||Math.min(360,Math.max(0,vw-16)),Math.max(0,vw-16));
    const left=Math.max(bounds.left,Math.round(vLeft+Math.max(8,(vw-width)/2)));
    const bottom=Math.max(8,Math.round((innerHeight||vh)-safeBottom));
    Object.assign(pop.style,{left:left+'px',maxHeight:height+'px',top:'auto',bottom:bottom+'px'});
  }
  function placeComposerPopover(pop,button,anchor=button,dock=false){
    const buttonRect=button && typeof button.getBoundingClientRect==='function'?button.getBoundingClientRect():button;
    let anchorRect=anchor && typeof anchor.getBoundingClientRect==='function'?anchor.getBoundingClientRect():anchor;
    const clearPlacementDir=()=>{try{pop.removeAttribute?.('data-placement-dir');}catch(_){}};
    if(isZeroRect(buttonRect)||isZeroRect(anchorRect)){clearPlacementDir();placeHiddenAnchorPopover(pop,dock);return;}
    const doc=typeof document!=='undefined'?document:null;
    const mainStage=doc?.getElementById?.('mainStage')||doc?.querySelector?.('#mainStage');
    clearPlacementDir();
    const bounds=popoverBounds();
    // 空白首屏下移让位期间，外部响应式重定位可能传入未偏移的真实输入岛矩形：
    // 此处按目标位移与当前实时位移之差补偿，已显式传入偏移矩形时由 WeakSet 标记跳过，绝不重复累加。
    if(!dock && mainStage?.classList?.contains?.('is-empty-popover-open') && anchorRect
      && typeof emptyShiftedRects!=='undefined' && !emptyShiftedRects.has(anchor)){
      const island=doc?.querySelector?.('.composer-island');
      const liveIsland=island && typeof island.getBoundingClientRect==='function'?island.getBoundingClientRect():null;
      if(liveIsland && Math.abs(Number(anchorRect.top)-Number(liveIsland.top))<1 && Math.abs(Number(anchorRect.left)-Number(liveIsland.left))<1){
        const targetShift=parseFloat(mainStage.style?.getPropertyValue?.('--empty-popover-shift'))||0;
        // 实际挂载 transform 的是 .composer-inner，优先读取它的实时位移，缺失时回退到输入岛。
        const shiftHost=mainStage.querySelector?.('.composer-inner') || island;
        const currentTy=typeof readCurrentTranslateY==='function'?readCurrentTranslateY(shiftHost,mainStage):0;
        const delta=targetShift-currentTy;
        if(Math.abs(delta)>0.01){
          const top=Number(anchorRect.top)||0,bottom=Number(anchorRect.bottom)||0,y=Number.isFinite(Number(anchorRect.y))?Number(anchorRect.y):top;
          anchorRect={...anchorRect,top:top+delta,bottom:bottom+delta,y:y+delta};
        }
      }
    }
    // 统一以锚点上沿上方 8px 作为浮层底边，始终朝上展开且绝不插进输入框半中间遮挡文字。
    const edge=Math.min(bounds.bottom,Number(anchorRect.top)-8);
    const start=Math.max(bounds.top,(buttonRect.bottom??buttonRect.top)+8);
    const above=Math.max(0,edge-bounds.top),below=Math.max(0,bounds.bottom-start);
    // 上方空间充足时一律朝上展开；仅极端超矮窗口才翻转朝下并标记 data-placement-dir="below"。
    const up=dock||above>=260||above>=below;
    const height=Math.max(0,dock?Math.min(Math.round((window.visualViewport?.height||innerHeight)*.78),bounds.bottom-bounds.top):up?above:below);
    if(!dock){
      if(up){try{pop.removeAttribute?.('data-placement-dir');}catch(_){}}
      else{try{pop.setAttribute?.('data-placement-dir','below');}catch(_){}}
    }
    Object.assign(pop.style,{left:Math.max(bounds.left,Math.min(bounds.right-pop.offsetWidth,buttonRect.left))+'px',maxHeight:height+'px',bottom:'auto'});
    pop.style.top=up?'auto':start+'px';
    pop.style.bottom=up?(innerHeight-(dock?bounds.bottom:edge))+'px':'auto';
  }
  function syncSidebarToggleAria() {
    const btn = $('toggleSidebarBtn');
    if (!btn) return;
    const open = floatingSidebar()
      ? $('sidebar').classList.contains('is-mobile-open')
      : !$('appShell').classList.contains('sidebar-collapsed');
    btn.setAttribute('aria-expanded', String(open));
  }

  function toggleMobileSidebar(force) {
    const wasOpen = $('sidebar').classList.contains('is-mobile-open');
    const open = typeof force === 'boolean' ? force : !wasOpen;
    if(open){if(side)closeBranch();if(state.uiPrefs.drawer_open)setOverview(false);}
    else if (wasOpen && typeof closeSideFilter === 'function') closeSideFilter();
    $('sidebar').classList.toggle('is-mobile-open', open);
    $('sidebarBackdrop').hidden = !open;
    syncSidebarToggleAria();
  }

  function handleSidebarToggle() {
    if (floatingSidebar()) toggleMobileSidebar();
    else if ($('appShell').classList.toggle('sidebar-collapsed')) closeSideFilter();
    syncSidebarToggleAria();
  }

  // ==================== 宽屏右侧三栏 Dock 控制器 ====================
  // 仅负责宽屏布局与页签联动；窄屏继续复用既有概览抽屉、文件弹窗与子代理面板合约。
  const RIGHT_DOCK_STORAGE_KEY = 'tailai_right_dock_pinned';
  const RIGHT_DOCK_MIN_WIDTH = 1280;
  let rightDockPinned = false;
  let rightDockMode = 'overview';
  let rightDockInitialized = false;
  let rightDockTabs = null;
  let rightDockSheetObserver = null;
  let rightDockDrawerPinnedBefore = null;
  let shellOverlayStateObserver = null;
  let rightDockBrowserThreadId = '';
  let rightDockBrowserUnsubscribe = null;
  let rightDockBrowserBindTimer = null;

  // 用轻状态类替代全局 :has(#overviewDrawer/#branchPane/#imageOverlay/#msgNav) 选择器，
  // 避免每次 DOM/属性变化触发整棵文档的 :has 重算。状态类同时写到 body 与 #appShell。
  function syncShellOverlayStateClasses() {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const body = document.body;
    const shell = document.getElementById('appShell');
    const main = document.getElementById('mainStage');
    const image = document.getElementById('imageOverlay');
    const drawer = document.getElementById('overviewDrawer');
    const branch = document.getElementById('branchPane');
    const msgNav = document.getElementById('msgNav');
    const imageOpen = Boolean(image && !image.hidden);
    const drawerOpen = Boolean(drawer && !drawer.hidden);
    const branchOpen = Boolean(branch && !branch.hidden);
    const msgNavOpen = Boolean(msgNav && !msgNav.hidden);
    root?.classList?.toggle?.('has-image-overlay', imageOpen);
    shell?.classList?.toggle?.('has-overview-drawer', drawerOpen);
    shell?.classList?.toggle?.('has-branch-pane', branchOpen);
    body?.classList?.toggle?.('has-overview-drawer', drawerOpen);
    body?.classList?.toggle?.('has-branch-pane', branchOpen);
    main?.classList?.toggle?.('has-msg-nav', msgNavOpen);
  }

  function initShellOverlayStateObserver() {
    syncShellOverlayStateClasses();
    if (shellOverlayStateObserver || typeof document === 'undefined' || typeof MutationObserver !== 'function') return;
    shellOverlayStateObserver = new MutationObserver(() => syncShellOverlayStateClasses());
    for (const id of ['imageOverlay', 'overviewDrawer', 'branchPane', 'msgNav']) {
      const el = document.getElementById(id);
      if (el) shellOverlayStateObserver.observe(el, { attributes: true, attributeFilter: ['hidden'] });
    }
  }

  function readRightDockPinned() {
    try {
      const raw = localStorage.getItem(RIGHT_DOCK_STORAGE_KEY);
      if (raw === null) localStorage.setItem(RIGHT_DOCK_STORAGE_KEY, 'false');
      return raw === 'true';
    } catch (_) { return false; }
  }

  function writeRightDockPinned(value) {
    rightDockPinned = Boolean(value);
    try { localStorage.setItem(RIGHT_DOCK_STORAGE_KEY, String(rightDockPinned)); }
    catch (_) { /* 隐私模式下保留当前页状态即可 */ }
  }

  function isRightDockWide() {
    return typeof window !== 'undefined' && window.innerWidth >= RIGHT_DOCK_MIN_WIDTH;
  }

  function isRightDockExpanded() {
    return rightDockInitialized && rightDockPinned && isRightDockWide();
  }

  function ensureRightDockStyles() {
    if (typeof document === 'undefined') return;
    if (document.getElementById('tailai-right-dock-style')) return;
    const style = document.createElement('style');
    style.id = 'tailai-right-dock-style';
    style.textContent = [
      ':root{--right-dock-width:clamp(360px,30vw,440px);--right-dock-top:104px}',
      '#rightDockTabs{position:fixed;top:60px;right:12px;z-index:70;box-sizing:border-box;display:flex;align-items:center;gap:3px;width:var(--right-dock-width);max-width:calc(100vw - 24px);padding:4px;border:1px solid var(--line-strong,#d8dde6);border-radius:12px;background:var(--surface,#fff);box-shadow:0 8px 24px #00000014;color:var(--ink-2,#4a5060);font-size:12px}',
      '#rightDockTabs:not(.is-active){display:none}',
      '#rightDockTabs:not(.is-active) [data-dock-mode]{display:none}',
      'body.has-overview-drawer #rightDockTabs:not(.is-active){right:336px}',
      '#rightDockTabs button{min-height:28px;padding:3px 8px;border:0;border-radius:8px;background:transparent;color:inherit;white-space:nowrap;font:inherit}',
      '#rightDockTabs button:hover,#rightDockTabs button:focus-visible{background:var(--hover,#eef1f6);color:var(--ink,#141824);outline:none}',
      '#rightDockTabs [data-dock-mode][aria-selected="true"]{background:var(--accent-soft,rgba(76,125,255,.1));color:var(--accent,#4c7dff);font-weight:600}',
      '#rightDockTabs [data-dock-pin-btn]{margin-inline-start:auto;border-inline-start:1px solid var(--line,#e4e7ee);border-radius:0 8px 8px 0;padding-inline:10px}',
      'body.is-right-dock-pinned #mainStage{margin-right:var(--right-dock-width);transition:margin-right .22s cubic-bezier(.22,1,.36,1)}',
      'body.is-right-dock-pinned #overviewDrawer{top:var(--right-dock-top);right:12px;bottom:12px;width:var(--right-dock-width);z-index:60;transition:top .2s ease,right .2s ease,bottom .2s ease,width .2s ease}',
      'body.is-right-dock-pinned[data-dock-mode="files"] #overviewDrawer,body.is-right-dock-pinned[data-dock-mode="subagent"] #overviewDrawer,body.is-right-dock-pinned[data-dock-mode="browser"] #overviewDrawer{display:none}',
      '#rightDockTabs [data-dock-mode="browser"][data-has-activity="true"]::after{content:"";display:inline-block;width:6px;height:6px;margin-left:5px;border-radius:50%;background:var(--accent,#4c7dff);vertical-align:middle}',
      '#rightDockBrowserPane{display:none;position:fixed;top:var(--right-dock-top);right:12px;bottom:12px;width:var(--right-dock-width);box-sizing:border-box;z-index:62;padding:12px;border:1px solid var(--line-strong,#d8dde6);border-radius:14px;background:var(--surface,#fff);box-shadow:var(--menu-shadow,0 12px 34px #0000001f);overflow:auto;overscroll-behavior:contain}',
      'body.is-right-dock-pinned[data-dock-mode="browser"] #rightDockBrowserPane{display:block}',
      'body.is-right-dock-pinned[data-dock-mode="browser"] #sheetOverlay.is-dock-surface{display:none}',
      'body.is-right-dock-pinned #drawerShade,body.is-right-dock-pinned #subagentShade{display:none!important}',
      'body.is-right-dock-pinned #drawerPin{display:none}',
      'body.is-right-dock-pinned #sheetOverlay.is-dock-surface{inset:var(--right-dock-top) 12px 12px auto;width:var(--right-dock-width);height:auto;padding:0;background:transparent;z-index:61;display:flex;align-items:stretch;justify-content:stretch}',
      'body.is-right-dock-pinned #sheetOverlay.is-dock-surface #sheetPanel{width:100%;height:100%;max-height:none;border-radius:14px;box-shadow:var(--menu-shadow,0 12px 34px #0000001f)}',
      'body.is-right-dock-pinned #sheetOverlay.is-dock-surface .sheet-drag-handle{display:none}',
      'body.is-right-dock-pinned #sheetOverlay.is-dock-surface .preview-board{grid-template-columns:150px minmax(0,1fr)}',
      'body.is-right-dock-pinned[data-dock-mode="subagent"] #subagentPane{top:var(--right-dock-top);right:12px;bottom:12px;width:var(--right-dock-width);height:auto;z-index:62;border-radius:14px;overflow:hidden;box-shadow:var(--menu-shadow,0 12px 34px #0000001f);transition:top .2s ease,right .2s ease,bottom .2s ease,width .2s ease}',
      '@media(max-width:1279px){#rightDockTabs{display:none}}',
      '@media(prefers-reduced-motion:reduce){#rightDockTabs,#overviewDrawer,#subagentPane,#sheetOverlay.is-dock-surface,body.is-right-dock-pinned #mainStage{transition:none!important;animation:none!important}}'
    ].join('\n');
    document.head.appendChild(style);
  }

  function ensureRightDockTabs() {
    if (typeof document === 'undefined') return null;
    if (rightDockTabs && rightDockTabs.isConnected) return rightDockTabs;
    const host = document.getElementById('appShell') || document.body;
    if (!host) return null;
    rightDockTabs = document.createElement('div');
    rightDockTabs.id = 'rightDockTabs';
    rightDockTabs.className = 'dock-mode-tabs';
    rightDockTabs.setAttribute('role', 'tablist');
    rightDockTabs.setAttribute('aria-label', '右侧工作台页签');
    rightDockTabs.innerHTML = [
      ['overview', '概览与任务'],
      ['files', '文件与 Diff'],
      ['subagent', '子代理详情'],
      ['browser', '观察窗']
    ].map(([mode, label]) => '<button type="button" data-dock-mode="' + mode + '" role="tab" aria-selected="false">' + label + '</button>').join('')
      + '<button type="button" data-dock-pin-btn aria-pressed="false">钉住三栏</button>';
    host.appendChild(rightDockTabs);
    rightDockTabs.addEventListener('click', event => {
      const modeButton = event.target.closest?.('[data-dock-mode]');
      if (modeButton) showRightDockMode(modeButton.dataset.dockMode);
    });
    bindRightDockBrowserUpdates();
    return rightDockTabs;
  }

  function hasBrowserDockActivity() {
    if (typeof window === 'undefined') return false;
    const api = window.TailAIBrowserPreview;
    const tid = state?.activeThreadId || '';
    if (!api || !tid || typeof api.hasActivity !== 'function') return false;
    try { return Boolean(api.hasActivity(tid)); } catch (_) { return false; }
  }

  function bindRightDockBrowserUpdates(attempt = 0) {
    if (typeof window === 'undefined' || rightDockBrowserUnsubscribe) return;
    const api = window.TailAIBrowserPreview;
    if (!api || typeof api.onUpdate !== 'function') {
      if (typeof setTimeout === 'function' && attempt < 8 && !rightDockBrowserBindTimer) {
        rightDockBrowserBindTimer = setTimeout(() => {
          rightDockBrowserBindTimer = null;
          bindRightDockBrowserUpdates(attempt + 1);
        }, 250);
      }
      return;
    }
    try {
      const off = api.onUpdate(() => {
        updateRightDockTabs();
        if (isRightDockExpanded() && rightDockMode === 'browser') refreshRightDockBrowser(false);
      });
      rightDockBrowserUnsubscribe = typeof off === 'function' ? off : () => {};
    } catch (_) { /* 观察窗模块异常不影响 Dock 其它页签 */ }
  }

  function ensureRightDockBrowserPane() {
    if (typeof document === 'undefined') return null;
    let pane = document.getElementById('rightDockBrowserPane');
    if (pane) return pane;
    const host = document.getElementById('appShell') || document.body;
    if (!host) return null;
    pane = document.createElement('section');
    pane.id = 'rightDockBrowserPane';
    pane.className = 'right-dock-browser-pane';
    pane.hidden = true;
    pane.setAttribute('aria-label', '浏览器观察窗');
    const mountEl = document.createElement('div');
    mountEl.id = 'rightDockBrowserMount';
    mountEl.className = 'right-dock-browser-mount';
    mountEl.style.minWidth = '0';
    if (typeof pane.appendChild === 'function') pane.appendChild(mountEl);
    else pane.innerHTML = '<div id="rightDockBrowserMount" class="right-dock-browser-mount" style="min-width:0"></div>';
    pane._mountEl = mountEl;
    if (typeof host.appendChild === 'function') host.appendChild(pane);
    return pane;
  }

  function refreshRightDockBrowser(forceLoad = false) {
    bindRightDockBrowserUpdates();
    const pane = ensureRightDockBrowserPane();
    if (!pane) return null;
    const show = isRightDockExpanded() && rightDockMode === 'browser';
    pane.hidden = !show;
    pane.setAttribute('aria-hidden', String(!show));
    if (!show) return pane;
    const mountEl = pane._mountEl || document.getElementById('rightDockBrowserMount');
    if (!mountEl) return pane;
    const tid = state?.activeThreadId || '';
    const api = typeof window !== 'undefined' ? window.TailAIBrowserPreview : null;
    if (!tid) {
      // 空白新会话只展示干净空态，不残留上一会话观察内容。
      if (typeof mountEl === 'object') {
        mountEl.innerHTML = '<div class="tbp-empty" role="status"><b>暂无浏览器观察画面</b><p>智能体按需截图时会自动展示在此，不占用主对话空间。</p></div>';
      }
      rightDockBrowserThreadId = '';
      return pane;
    }
    if (typeof api?.mount === 'function') {
      try { api.mount(mountEl, tid); } catch (_) {}
    }
    if (typeof api?.loadThread === 'function' && (forceLoad || rightDockBrowserThreadId !== tid)) {
      rightDockBrowserThreadId = tid;
      try {
        const pending = api.loadThread(tid);
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      } catch (_) {}
    }
    return pane;
  }

  function updateRightDockTabs() {
    const tabs = ensureRightDockTabs();
    if (!tabs) return;
    const expanded = isRightDockExpanded();
    tabs.classList.toggle('is-active', expanded);
    for (const button of tabs.querySelectorAll('[data-dock-mode]')) {
      const selected = expanded && button.dataset.dockMode === rightDockMode;
      button.setAttribute('aria-selected', String(selected));
      if (button.dataset.dockMode === 'browser') button.dataset.hasActivity = String(hasBrowserDockActivity());
      button.tabIndex = expanded ? 0 : -1;
    }
    for (const button of document.querySelectorAll('[data-dock-pin-btn]')) {
      button.setAttribute('aria-pressed', String(expanded));
      button.setAttribute('title', expanded ? '取消钉住并回到清爽两栏' : '宽屏钉住右侧三栏 Dock');
      button.setAttribute('aria-label', expanded ? '折叠三栏 Dock' : '钉住宽屏三栏 Dock');
    }
    const pin = tabs.querySelector('[data-dock-pin-btn]');
    if (pin) {
      pin.textContent = expanded ? '折叠三栏' : '钉住三栏';
      pin.setAttribute('aria-pressed', String(expanded));
      pin.setAttribute('title', expanded ? '取消钉住并回到清爽两栏' : '宽屏钉住右侧三栏 Dock');
      pin.tabIndex = expanded || isRightDockWide() ? 0 : -1;
    }
  }

  function emitRightDockChange() {
    const shell = document.getElementById('appShell');
    shell?.dispatchEvent?.(new CustomEvent('tailai:right-dock-change', {
      bubbles: true,
      detail: { pinned: rightDockPinned, expanded: isRightDockExpanded(), mode: rightDockMode }
    }));
  }

  function ensureRightDockOverviewHost() {
    if (!isRightDockExpanded()) return;
    const drawer = document.getElementById('overviewDrawer');
    const shade = document.getElementById('drawerShade');
    let synced = false;
    if (state.uiPrefs && !state.uiPrefs.drawer_open && typeof setOverview === 'function') {
      setOverview(true);
      synced = true;
    } else if (state.uiPrefs) {
      state.uiPrefs.drawer_pinned = true;
      if (typeof refreshOverview === 'function') { refreshOverview(); synced = true; }
    }
    // setOverview/refreshOverview 已同步写 hidden；这里只收口真实 DOM，不重复刷新概览。
    if (drawer) drawer.hidden = false;
    if (shade) shade.hidden = true;
    if (!synced && typeof refreshOverview === 'function') refreshOverview();
    syncShellOverlayStateClasses();
  }

  function syncRightDockSheetSurface() {
    const sheet = document.getElementById('sheetOverlay');
    if (!sheet) return;
    const fileSurface = Boolean(sheet.querySelector?.('.preview-board, #diffPane'));
    const dockSurface = isRightDockExpanded() && rightDockMode === 'files' && fileSurface && !sheet.hidden;
    sheet.classList.toggle('is-dock-surface', dockSurface);
  }

  function closeRightDockFileSurface() {
    const sheet = document.getElementById('sheetOverlay');
    if (sheet && !sheet.hidden && sheet.querySelector?.('.preview-board, #diffPane') && typeof closeSheet === 'function') closeSheet();
    sheet?.classList.remove('is-dock-surface');
  }

  function activateRightDockMode(mode) {
    if (!isRightDockExpanded()) return;
    const next = ['overview', 'files', 'subagent', 'browser'].includes(mode) ? mode : 'overview';
    if (next === 'files' && document.getElementById('subagentPane')?.hidden === false && typeof closeSubagent === 'function') closeSubagent();
    if (next === 'subagent') closeRightDockFileSurface();
    if (next === 'browser') {
      closeRightDockFileSurface();
      if (document.getElementById('subagentPane')?.hidden === false && typeof closeSubagent === 'function') closeSubagent();
    }
    rightDockMode = next;
    document.body.classList.add('is-right-dock-pinned');
    document.body.dataset.dockMode = next;
    document.getElementById('appShell')?.setAttribute('data-dock-mode', next);
    if (next === 'browser') refreshRightDockBrowser(true);
    else {
      ensureRightDockOverviewHost();
      refreshRightDockBrowser(false);
    }
    updateRightDockTabs();
    syncRightDockSheetSurface();
    emitRightDockChange();
  }

  function showRightDockMode(mode) {
    if (!isRightDockExpanded()) return;
    if (mode === 'overview') {
      closeRightDockFileSurface();
      if (document.getElementById('subagentPane')?.hidden === false && typeof closeSubagent === 'function') closeSubagent();
      activateRightDockMode('overview');
      return;
    }
    if (mode === 'files') {
      activateRightDockMode('files');
      const sheet = document.getElementById('sheetOverlay');
      if (!sheet || sheet.hidden || !sheet.querySelector?.('.preview-board, #diffPane')) {
        if (typeof openPreviewSheet === 'function') void openPreviewSheet();
      }
      return;
    }
    if (mode === 'subagent') {
      activateRightDockMode('subagent');
      if (document.getElementById('subagentPane')?.hidden !== false && typeof openSubagentBoardSheet === 'function') {
        void openSubagentBoardSheet();
        queueMicrotask(() => {
          if (isRightDockExpanded() && rightDockMode === 'subagent'
            && document.getElementById('subagentPane')?.hidden !== false
            && document.getElementById('sheetOverlay')?.hidden) activateRightDockMode('overview');
        });
      }
      return;
    }
    if (mode === 'browser') {
      activateRightDockMode('browser');
    }
  }

  function applyRightDockState() {
    const expanded = isRightDockExpanded();
    const shell = document.getElementById('appShell');
    shell?.classList.toggle('is-dock-pinned', expanded);
    document.body.classList.toggle('is-right-dock-pinned', expanded);
    if (expanded) {
      // 既有概览抽屉用 drawer_pinned 阻止主画布点击关闭；Dock 展开期间临时借用该状态，退出时原样恢复。
      if (rightDockDrawerPinnedBefore === null) rightDockDrawerPinnedBefore = Boolean(state.uiPrefs?.drawer_pinned);
      if (state.uiPrefs) state.uiPrefs.drawer_pinned = true;
      document.body.dataset.dockMode = rightDockMode;
      shell?.setAttribute('data-dock-mode', rightDockMode);
      if (rightDockMode === 'browser') refreshRightDockBrowser(false);
      else ensureRightDockOverviewHost();
    } else {
      if (rightDockDrawerPinnedBefore !== null) {
        const previous = rightDockDrawerPinnedBefore;
        rightDockDrawerPinnedBefore = null;
        const changed = state.uiPrefs?.drawer_pinned !== previous;
        if (state.uiPrefs) state.uiPrefs.drawer_pinned = previous;
        if (changed && typeof saveUiPrefs === 'function') saveUiPrefs({ drawer_pinned: previous });
        if (typeof refreshOverview === 'function') refreshOverview();
      }
      delete document.body.dataset.dockMode;
      shell?.removeAttribute('data-dock-mode');
    }
    updateRightDockTabs();
    syncRightDockSheetSurface();
    refreshRightDockBrowser(false);
    emitRightDockChange();
  }

  function setRightDockPinned(value) {
    const pinned = Boolean(value);
    writeRightDockPinned(pinned);
    if (!pinned) rightDockMode = 'overview';
    // 先同步布局与持久化状态，再调用旧抽屉/弹窗清理；避免旧回调抛错或重入时残留 Dock 类名。
    applyRightDockState();
    if (!pinned) {
      closeRightDockFileSurface();
      if (document.getElementById('subagentPane')?.hidden === false && typeof closeSubagent === 'function') closeSubagent();
      if (typeof setOverview === 'function') setOverview(false);
      const drawer = document.getElementById('overviewDrawer');
      if (drawer) drawer.hidden = true;
    }
  }

  function initRightDockController() {
    // 最小测试沙箱可能缺少 createElement/body/querySelectorAll，此时跳过右侧工作台挂载，避免微任务抛错中断单测。
    if (typeof document === 'undefined' || typeof document.createElement !== 'function' || typeof document.querySelectorAll !== 'function' || !document.body || typeof document.body.classList?.toggle !== 'function' || rightDockInitialized) return;
    rightDockInitialized = true;
    rightDockPinned = readRightDockPinned();
    initShellOverlayStateObserver();
    ensureRightDockStyles();
    ensureRightDockTabs();
    bindRightDockBrowserUpdates();
    applyRightDockState();
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('tailai:active-thread-changed', () => {
        if (isRightDockExpanded() && rightDockMode === 'browser') refreshRightDockBrowser(true);
        updateRightDockTabs();
      });
    }
    window.addEventListener('resize', applyRightDockState, { passive: true });
    document.addEventListener('click', event => {
      const pin = event.target.closest?.('[data-dock-pin-btn]');
      if (!pin) return;
      event.preventDefault();
      event.stopPropagation();
      setRightDockPinned(!isRightDockExpanded());
    });
    // Dock 展开时，顶栏/抽屉关闭入口统一折叠回两栏；子代理关闭则回到概览页。
    document.addEventListener('click', event => {
      if (!isRightDockExpanded()) return;
      if (event.target.closest?.('#toggleDrawerBtn, #drawerClose, #drawerShade')) {
        event.preventDefault();
        event.stopImmediatePropagation();
        setRightDockPinned(false);
        return;
      }
      if (event.target.closest?.('#subagentClose')) queueMicrotask(() => activateRightDockMode('overview'));
    }, true);
    // 子代理卡片/层级导航在既有处理器之后切到详情页，保持原有点击与刷新合约。
    document.addEventListener('click', event => {
      if (!isRightDockExpanded()) return;
      if (!event.target.closest?.('[data-sa-open], [data-subagent-id], [data-run]')) return;
      queueMicrotask(() => {
        if (isRightDockExpanded()) activateRightDockMode('subagent');
      });
    }, true);
    const sheet = document.getElementById('sheetOverlay');
    const body = document.getElementById('sheetBody');
    if (sheet && typeof MutationObserver === 'function') {
      rightDockSheetObserver = new MutationObserver(() => {
        syncRightDockSheetSurface();
        if (!sheet.hidden || !isRightDockExpanded()) return;
        if (rightDockMode === 'files') activateRightDockMode('overview');
        else if (rightDockMode === 'subagent' && document.getElementById('subagentPane')?.hidden !== false) {
          activateRightDockMode('overview');
        }
      });
      rightDockSheetObserver.observe(sheet, { attributes: true, attributeFilter: ['hidden'] });
      if (body) rightDockSheetObserver.observe(body, { childList: true, subtree: true });
    }
  }

  window.TailAIRightDock = {
    init: initRightDockController,
    setPinned: setRightDockPinned,
    setMode: showRightDockMode,
    getState: () => ({ pinned: rightDockPinned, expanded: isRightDockExpanded(), mode: rightDockMode }),
    refreshBrowser: refreshRightDockBrowser,
    hasBrowserActivity: hasBrowserDockActivity
  };

  function coworkModelList(models) {
    return (Array.isArray(models) ? models : []).map(model => {
      if (typeof model === 'string') return { id: model, label: model };
      if (!model || typeof model !== 'object') return null;
      const id = model.id || model.model || model.name;
      return id ? { ...model, id: String(id), label: model.label || model.name || String(id) } : null;
    }).filter(Boolean);
  }

  // 选模目录只纳入已配置的内置 Agent 与已启用的扩展执行器。
  function coworkEngineSpecs() {
    const specs = [];
    const builtin = state.builtinAgent;
    if (builtin && builtin.configured === true) {
      const models = coworkModelList(builtin.models);
      const defaultModel = builtin.default_model || models[0]?.id || '';
      specs.push({ ...builtin, id: 'builtin_agent', engine_id: 'builtin_agent', name: builtin.name || '内置 Agent',
        default_model: defaultModel, preset_models: models.length ? models : (defaultModel ? [{ id: defaultModel, label: defaultModel }] : []),
        logged_in: builtin.logged_in !== undefined ? Boolean(builtin.logged_in) : builtin.configured === true,
        installed: true, is_cowork: true });
    }
    const seen = new Set(specs.map(row => row.id));
    for (const engine of (Array.isArray(state.discoveredEngines) ? state.discoveredEngines : [])) {
      if (!engine || engine.enabled === false) continue;
      const id = engine.engine_id || (engine.id ? 'ext:' + engine.id : '');
      if (!id.startsWith('ext:') || seen.has(id)) continue;
      const models = coworkModelList(engine.models || engine.preset_models);
      const defaultModel = engine.default_model || models[0]?.id || '';
      specs.push({ ...engine, id, engine_id: id, name: engine.name || engine.id || id,
        default_model: defaultModel, preset_models: models.length ? models : (defaultModel ? [{ id: defaultModel, label: defaultModel }] : []),
        logged_in: Boolean(engine.logged_in),
        auth_detail: String(engine.auth_detail || ''),
        login_cmd: String(engine.login_cmd || ''),
        version: engine.version || engine.registry_version || '',
        protocol: String(engine.protocol || ''),
        enabled: engine.enabled !== false,
        installed: true, is_cowork: true });
      seen.add(id);
    }
    // 旧缓存或启用瞬间可能只有已安装外部 CLI 摘要，补齐后仍可解析名称与登录态。
    for (const cli of (Array.isArray(state.installedDiscoveredClis) ? state.installedDiscoveredClis : [])) {
      if (!cli || cli.installed === false || cli.enabled === false) continue;
      const rawId = String(cli.id || cli.engine_id || '').replace(/^ext:/, '');
      if (!rawId) continue;
      const id = 'ext:' + rawId;
      if (seen.has(id)) continue;
      const models = coworkModelList(cli.models || cli.preset_models);
      const defaultModel = cli.default_model || models[0]?.id || '';
      specs.push({ ...cli, id, engine_id: id, name: cli.name || rawId,
        default_model: defaultModel, preset_models: models.length ? models : (defaultModel ? [{ id: defaultModel, label: defaultModel }] : []),
        logged_in: Boolean(cli.logged_in),
        auth_detail: String(cli.auth_detail || ''),
        login_cmd: String(cli.login_cmd || ''),
        version: cli.version || cli.registry_version || '',
        protocol: String(cli.protocol || ''),
        enabled: cli.enabled !== false,
        installed: true, is_cowork: true });
      seen.add(id);
    }
    return specs;
  }

  function isCoworkEngine(eid) {
    return eid === 'builtin_agent' || String(eid || '').startsWith('ext:');
  }

  function getEngineSpec(eid) {
    const id = String(eid || '');
    const found = coworkEngineSpecs().find(e => e.id === eid) || (Array.isArray(state.engines) ? state.engines.find((e) => e.id === eid) : null);
    if (found) return found;
    // 外部 CLI 缺少目录记录时按 ext:<id> 生成最小规格，避免回落到无关引擎。
    if (id.startsWith('ext:')) {
      const rawId = id.slice(4);
      const raw = [...(Array.isArray(state.discoveredEngines) ? state.discoveredEngines : []),
        ...(Array.isArray(state.installedDiscoveredClis) ? state.installedDiscoveredClis : [])]
        .find(row => row && (row.engine_id === id || 'ext:' + (row.id || '') === id || row.id === rawId));
      const models = coworkModelList(raw?.models || raw?.preset_models);
      const defaultModel = raw?.default_model || models[0]?.id || '';
      return raw
        ? { ...raw, id, engine_id: id, name: raw.name || rawId,
            default_model: defaultModel, preset_models: models.length ? models : (defaultModel ? [{ id: defaultModel, label: defaultModel }] : []),
            logged_in: Boolean(raw.logged_in), auth_detail: String(raw.auth_detail || ''),
            login_cmd: String(raw.login_cmd || ''), version: raw.version || raw.registry_version || '',
            protocol: String(raw.protocol || ''), enabled: raw.enabled !== false }
        : { id, engine_id: id, name: rawId, preset_models: [], logged_in: false };
    }
    return state.engines[0] || { id: eid, name: eid, preset_models: [] };
  }

  // 单分片沙箱可能缺少共享能力层，此处包装保证零 ReferenceError。
  const engineStripsDepth = eid => typeof shouldStripEngineDepthSuffix === 'function' && shouldStripEngineDepthSuffix(eid);
  const engineIsWorkbuddyIntl = eid => typeof isWorkbuddyIntl === 'function' && isWorkbuddyIntl(eid);

  function cleanEngineTitle(eid) {
    const found = coworkEngineSpecs().find((e) => e.id === eid)
      || (Array.isArray(state.engines) ? state.engines.find((e) => e.id === eid) : null)
      || (String(eid || '').startsWith('ext:') ? getEngineSpec(eid) : null);
    const fallback = found?.name || (isLegacyProvider(eid) ? legacyProviderName(eid) : eid);
    // 兼容只加载本分片的测试沙箱，共享能力层缺席时沿用引擎目录回退。
    return typeof engineDisplayLabel === 'function' ? engineDisplayLabel(eid, fallback) : fallback;
  }

  function shortTabTitle(eid) {
    const found = coworkEngineSpecs().find((e) => e.id === eid)
      || (Array.isArray(state.engines) ? state.engines.find((e) => e.id === eid) : null)
      || (String(eid || '').startsWith('ext:') ? getEngineSpec(eid) : null);
    const fallback = found?.name || (isLegacyProvider(eid) ? legacyProviderName(eid) : eid);
    return typeof engineShortLabel === 'function' ? engineShortLabel(eid, fallback) : fallback;
  }

  // 重叠引擎图标栈：会话曾切换过引擎（engine_history 去重保序后仍 ≥2 个）时渲染层叠图标，
  // 最多取最近 4 个有效引擎 ID；单引擎时完全维持原 iconForEngine 的图标结构，不引入额外包装节点。
  function renderEngineIconStack(thread) {
    const history = Array.isArray(thread?.engine_history) ? thread.engine_history : [];
    const valid = [];
    for (const item of history) {
      const id = typeof item === 'string' ? item.trim()
        : (item && typeof item === 'object' ? String(item.engine_id || item.id || item.engine || '').trim() : '');
      if (!id || valid.includes(id)) continue;
      valid.push(id);
    }
    const recent = valid.slice(-4);
    if (recent.length < 2) return iconForEngine(thread?.engine || recent[0] || '');
    const title = `已切换引擎：${recent.map(id => shortTabTitle(id)).join(' → ')}`;
    return `<span class="engine-icon-stack" title="${escapeHtml(title)}">${recent.map(id => `<span class="engine-stack-item">${iconForEngine(id)}</span>`).join('')}</span>`;
  }

  function resolveEffectiveExit() {
    const info = typeof resolveEffectiveExitInfo === 'function' ? resolveEffectiveExitInfo() : null;
    if (info?.exit) return info.exit;
    let tid = state.selectedExit;
    if (!tid || tid === 'auto') {
      tid = getEngineSpec(state.selectedEngine).default_exit || 'oracle_sg';
    }
    return state.exits.find((x) => x.id === tid) || state.exits[0];
  }

  // 统一解析出口接管态：本机网关直连、渠道绑定出口与账号固定出口均不允许临时切换。
  function exitEffectiveLockState(info) {
    const src = info && typeof info === 'object' ? info : {};
    const reason = String(src.reason || src.lockHint || src.lock_hint || '');
    const locked = src.locked === true || src.exit?.locked === true || /本机网关直连|跟随渠道默认|账号固定出口/.test(reason);
    if (!locked) return { locked: false, lockHint: '', reason };
    const shortName = src.shortName || src.short_name || src.name || src.exit?.short_name || src.exit?.name || src.id || '当前出口';
    const lockHint = String(src.lockHint || src.lock_hint || (reason
      ? `当前出口已被${reason}接管（${shortName}），无法临时切换`
      : `当前出口已被接管（${shortName}），无法临时切换`));
    return { locked: true, lockHint, reason, shortName };
  }

  const FRONTEND_MODEL_PRICING = {
    "gpt-5.4": [2.5, 0.25, 15.0],
    "gpt-5.4-codex": [2.5, 0.25, 15.0],
    "gpt-5.3-codex": [2.0, 0.2, 8.0],
    "gpt-5.1-codex": [2.0, 0.2, 8.0],
    "gpt-5": [1.25, 0.125, 10.0],
    "gpt-5.4-mini": [0.4, 0.04, 1.6],
    "gpt-4.1": [2.00, 0.50, 8.00],
    "gpt-4.1-mini": [0.40, 0.10, 1.60],
    "gpt-4.1-nano": [0.10, 0.025, 0.40],
    "gpt-4o": [2.50, 1.25, 10.00],
    "gpt-4o-mini": [0.15, 0.075, 0.60],
    "o1": [15.00, 7.50, 60.00],
    "o3": [2.0, 0.5, 8.0],
    "o3-mini": [1.10, 0.55, 4.40],
    "o4-mini": [1.1, 0.275, 4.4],
    "claude-fable-5.2": [8, 0.20, 40],
    "claude-fable-5-2": [8, 0.20, 40],
    "claude-fable-5.1": [10, 0.25, 50],
    "claude-fable-5": [10, 1, 50],
    "claude-opus-5": [5, 0.5, 25],
    "claude-opus-4-8": [5, 0.5, 25],
    "claude-opus-4-7": [5, 0.5, 25],
    "claude-opus-4-6": [5, 0.5, 25],
    "claude-opus-4-5": [5, 0.5, 25],
    "claude-opus-4-1": [15.0, 1.5, 75.0],
    "opus": [5, 0.5, 25],
    "claude-sonnet-5": [2, 0.1, 10],
    "claude-sonnet-4-6": [3.0, 0.3, 15.0],
    "claude-sonnet-4-5": [3.0, 0.3, 15.0],
    "claude-sonnet-4": [3.0, 0.3, 15.0],
    "sonnet": [3.0, 0.3, 15.0],
    "claude-haiku-5-5": [0.1, 0.01, 0.5],
    "claude-haiku-4-5": [1, 0.1, 5],
    "haiku": [1, 0.1, 5],
    "gemini-2.5-pro": [1.25, 0.31, 10.0],
    "gemini-2.5-flash": [0.3, 0.075, 2.5],
    "kimi-for-coding": [0.6, 0.1, 2.5],
    "kimi-k2.5": [0.6, 0.1, 2.4],
    "muse-spark-1.3": [1.25, 0.15, 4.25],
    "muse-spark-1.2": [1.25, 0.15, 4.25],
    "muse-wonder": [3.5, 0.4, 14.0],
    "deepseek-v4.1-flash": [0.14, 0.02, 0.28],
    "hy4-preview": [0.8, 0.16, 2.0],
    "hy3": [0.4, 0.08, 1.0],
    "hy4flash-free": [0.0, 0.0, 0.0],
    "kimi-k3": [3, 0.3, 15],
    "kimi-k2.8-preview": [0.6, 0.12, 2.0],
    "kimi-k2.6": [0.55, 0.1, 1.8],
    "glm-5.3": [1.40, 0.14, 4.40],
    "glm-5.3-flash": [0.1, 0.02, 0.3],
    "glm-5.2": [0.5, 0.1, 1.5],
    "glm-5.1": [0.5, 0.1, 1.5],
    "glm-4.7": [0.35, 0.07, 1.0],
    "gpt-6.2-astra": [8, 0.4, 40],
    "gpt-6.2-sol": [2, 0.1, 10],
    "gpt-6-astra": [10, 0.5, 50],
    "gpt-6.1-terra": [1, 0.05, 5],
    "gpt-6.1-sol": [2, 0.1, 10],
    "gpt-6-sol": [2, 0.1, 10],
    "gpt-6-luna": [0.1, 0.01, 0.5],
    "gpt-6": [2, 0.1, 10],
    "gpt-5.6-terra": [1.6, 0.16, 8],
    "gpt-5.6-sol": [4, 0.4, 20],
    "gpt-5.6-luna": [0.2, 0.02, 1],
    "gpt-5.6": [4, 0.4, 20],
    "gpt-5.3-codex-spark": [2, 0.2, 8],
    "codex-auto-review": [2, 0.2, 8],
    "gpt-5.2": [1.75, 0.175, 7],
    "gemini-4-carbon-high": [4, 0.20, 20],
    "gemini-4-carbon": [4, 0.20, 20],
    "gemini-4-argon": [4, 0.20, 20],
    "gemini-4-neon": [3, 0.15, 15],
    "gemini-4-hydrogen": [1.50, 0.075, 7.50],
    "kimi-k3.1-pro": [2, 0.2, 10],
    "gemini-4-pro": [3, 0.15, 15],
    "gemini-4-flash": [1.50, 0.075, 7.50],
    "gemini-3.1-pro": [1.5, 0.15, 10],
    "gemini-3-pro": [1.5, 0.15, 10],
    "claude-opus-5-5": [4, 0.20, 20],
    "claude-sonnet-5-5": [2, 0.1, 10],
    "kimi-k2-thinking": [0.6, 0.1, 2.5],
    "step-5": [1.0, 0.1, 2.7],
    "step-5-preview": [1.0, 0.1, 2.7],
    "step-3.7-flash": [0.2, 0.04, 1.15],
    "step-3.5-flash": [0.1, 0.02, 0.3],
  };
  const phaseKeys = ['context_input','thinking','tools','answer'];
  const phaseLabels = ['输入与上下文','深度思考','工具调用与回传','最终正文'];
  const positive = value => Number.isFinite(Number(value)) ? Math.max(0,Number(value)) : 0;
  function pricingFor(model,engine) {
    const raw=String(model||'').trim().toLowerCase();
    const table=state.modelPricing && Object.keys(state.modelPricing).length ? state.modelPricing : FRONTEND_MODEL_PRICING;
    const lookup=k=>{
      if(!k||!Object.prototype.hasOwnProperty.call(table,k))return null;
      const entry=table[k];
      return Array.isArray(entry)?entry:[entry.in_per_1m,entry.cache_per_1m,entry.out_per_1m];
    };
    const candidates=raw.includes('/')?[raw,raw.slice(raw.lastIndexOf('/')+1)]:[raw];
    let key='', rates=null;
    for(const cand of candidates){
      if(!cand)continue;
      if((rates=lookup(cand))){key=cand;break;}
      let cur=cand;
      for(let i=0;i<3;i++){
        const nxt=cur.replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/,'').replace(/-(?:low|medium|high|xhigh)$/,'');
        if(nxt===cur)break;
        cur=nxt;
        if((rates=lookup(cur))){key=cur;break;}
      }
      if(rates)break;
    }
    const known=Boolean(rates);
    const [in_per_1m,cache_per_1m,out_per_1m]=known?rates:[0,0,0];
    return {pricing_known:known,matched_model:known?key:'',in_per_1m,cache_per_1m,out_per_1m,multiplier:1,usd_to_cny:7.25};
  }
  // 判断用户是否在模型元数据里为该模型显式覆写了单价，此时不能用服务端旧费率覆盖用户设置。
  function hasUserPriceOverride(model) {
    const overrides = state.modelMetadataOverrides;
    if (!overrides || typeof overrides !== 'object') return false;
    const raw = String(model || '').trim().toLowerCase();
    if (!raw) return false;
    const candidates = raw.includes('/') ? [raw, raw.slice(raw.lastIndexOf('/') + 1)] : [raw];
    for (const base of candidates) {
      let cur = base;
      for (let i = 0; i < 4; i++) {
        const entry = overrides[cur];
        if (entry && typeof entry === 'object') {
          const hasRate = ['in_per_1m', 'cache_per_1m', 'out_per_1m'].some(field =>
            entry[field] != null && entry[field] !== '' && Number.isFinite(Number(entry[field])));
          if (hasRate) return true;
        }
        const next = cur.replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/, '').replace(/-(?:minimal|low|medium|high|xhigh|max|ultra)$/, '');
        if (next === cur) break;
        cur = next;
      }
    }
    return false;
  }
  function scalePricing(pricing, multiplier) {
    if (multiplier === 1) return pricing;
    return {...pricing,multiplier,in_per_1m:pricing.in_per_1m*multiplier,
      cache_per_1m:pricing.cache_per_1m*multiplier,out_per_1m:pricing.out_per_1m*multiplier};
  }
  function referenceCost(pricing, input, cached, output) {
    const cache=Math.min(input,cached);
    return ((input-cache)*positive(pricing.in_per_1m)+cache*positive(pricing.cache_per_1m)+output*positive(pricing.out_per_1m))/1e6;
  }
  function calcModelCostUsd(model, engine, inputTokens, cachedTokens, outputTokens, storedCost = 0) {
    const pricing = pricingFor(model, engine);
    const cost = pricing.pricing_known
      ? referenceCost(pricing,positive(inputTokens),positive(cachedTokens),positive(outputTokens))
      : positive(storedCost);
    return { cost: Number(cost.toFixed(6)), known: pricing.pricing_known || cost > 0, pricing };
  }
  function usageLabel(sm) {
    if(sm.agy_usage_scope==='prompt')return sm.exact_usage?'本轮回执实报':'本轮用量估算';
    return sm.exact_usage?'接口实报':sm.usage_source==='mixed'?'部分实报，其余估算':'本地估算';
  }
  function costLabel(cost,known=true) { return known?'≈ '+fmtUsd(cost):'费用未知'; }
  // 主/子代理合并口径统一用于静态顶栏、流式顶栏和展开报告，避免重复统计或漏算。
  // 统一的主/子代理 Token 紧凑拆分格式：有子代理消耗时拆分展示，否则保持单数字。
  function formatMainSubTokens(mainTokens, subTokens, opts) {
    const unit = opts?.unit ? ' ' + opts.unit : '';
    return subTokens > 0
      ? '主 ' + fmtTokens(mainTokens) + ' + 子 ' + fmtTokens(subTokens) + unit
      : fmtTokens(mainTokens) + unit;
  }
  // 全站统一的双色 Token 微胶囊：有子代理消耗时并排展示主/子两枚胶囊，否则按需回落单胶囊或纯文本。
  function renderMainSubBadgesHtml(mainTokens, subTokens, opts) {
    const main = Number(mainTokens) || 0;
    const sub = Number(subTokens) || 0;
    if (sub > 0) {
      return `<span class="tok-badge is-main"><b>主</b> ${fmtTokens(main)}</span><span class="tok-badge is-sub"><b>子</b> ${fmtTokens(sub)}</span>`;
    }
    if (main > 0 && opts?.singleBadge) {
      return `<span class="tok-badge is-solo">${fmtTokens(main)}${opts?.unit ? ' ' + opts.unit : ''}</span>`;
    }
    return fmtTokens(main) + (opts?.unit ? ' ' + opts.unit : '');
  }
  function computeTurnCombinedUsage(msg, sm) {
    const mainTokens = Number(sm?.total_tokens) || 0;
    const mainCost = Number(sm?.cost_usd) || 0;
    const mainCostKnown = Boolean(sm?.cost_known);
    const mainLimitedFree = isWorkbuddyLimitedFree(msg, sm);
    let subTokens = 0, subCost = 0, subCount = 0;
    for (const run of Array.isArray(msg?.subagent_runs) ? msg.subagent_runs : []) {
      // 失败态子代理不纳入有效消耗；缺失 status 的旧数据按有效处理。
      // 部分只加载源码分片的测试环境不含 30_usage_analytics.js，此处安全兜底避免 ReferenceError。
      if (typeof isFailedUsageStatus === 'function' ? isFailedUsageStatus(run?.status) : ['error','failed'].includes(String(run?.status || '').trim().toLowerCase())) continue;
      subCount++;
      subTokens += Math.max((Number(run?.input_tokens) || 0) + (Number(run?.output_tokens) || 0), Number(run?.stage_metrics?.total_tokens) || 0);
      subCost += Number(run?.cost_usd) || 0;
    }
    return {mainTokens, mainCost, mainCostKnown, mainLimitedFree, subTokens, subCost, subCount,
      hasSubUsage: subCount > 0 && (subTokens > 0 || subCost > 0)};
  }
  function renderTurnUsageInfo(msg, sm, hasUsage = true) {
    if (!hasUsage) return [];
    const usage = computeTurnCombinedUsage(msg, sm);
    const {mainTokens, mainCost, mainCostKnown, mainLimitedFree, subTokens, subCost, subCount, hasSubUsage} = usage;
    const totalTokens = mainTokens + (hasSubUsage ? subTokens : 0);
    const totalCost = mainCost + subCost;
    let tokenHtml = `<span data-tel-key="usage-token">${fmtTokens(totalTokens)} tok</span>`;
    if (hasSubUsage) {
      const detail = `总计 ${fmtTokens(totalTokens)} tok（主模型 ${fmtTokens(mainTokens)} + ${subCount} 个子代理 ${fmtTokens(subTokens)}）`;
      // 有子代理 Token 时用双色微胶囊保持外层单 span，兼容流式顶栏按 data-tel-key 原位刷新。
      const inner = subTokens > 0
        ? renderMainSubBadgesHtml(mainTokens, subTokens)
        : formatMainSubTokens(mainTokens, subTokens, {unit: 'tok'});
      tokenHtml = `<span class="msg-tok-combined" data-tel-key="usage-token" title="${escapeHtml(detail)}">${inner}</span>`;
    }
    let costHtml = '';
    if (hasSubUsage) {
      const costDetail = `总计 ${costLabel(totalCost, mainCostKnown || subCost > 0)}（主代理 ${mainLimitedFree ? '0× 限免' : costLabel(mainCost, mainCostKnown)} + 子代理 ${subCost > 0 ? '≈ ' + fmtUsd(subCost) : costLabel(0, mainCostKnown)}）`;
      if (mainLimitedFree && subCost > 0) costHtml = `<span class="msg-cost-combined" data-tel-key="usage-cost" title="${escapeHtml(costDetail)}">主 0× 限免 + 子 ≈ ${fmtUsd(subCost)}</span>`;
      else if (mainLimitedFree && subCost === 0) costHtml = `<span data-tel-key="usage-cost">0× 限免</span>`;
      else if (mainCostKnown || subCost > 0) costHtml = `<span class="msg-cost-combined" data-tel-key="usage-cost" title="${escapeHtml(costDetail)}">≈ ${fmtUsd(totalCost)}</span>`;
    } else costHtml = mainLimitedFree ? `<span data-tel-key="usage-cost">0× 限免</span>` : (mainCostKnown ? `<span data-tel-key="usage-cost">≈ ${fmtUsd(mainCost)}</span>` : '');
    return [tokenHtml, costHtml].filter(Boolean);
  }
  // 阶段指标缓存：后端有效费率或用户覆盖变化时整体重建，避免继续使用旧单价。
  let stageCache=new WeakMap();
  function invalidateStageCache() { stageCache=new WeakMap(); }
  function ensureStageMetrics(msg) {
    if(msg.status==='streaming')return computeStageMetrics(msg);
    const hit=stageCache.get(msg);if(hit)return hit;
    const result=computeStageMetrics(msg);stageCache.set(msg,result);return result;
  }
  function legacyAgyStepCounts(msg, saved) {
    const steps=saved.api_steps;
    // 流式快照可能只保留末步；不能把裁剪后的明细当成全轮用量。
    if(msg.engine!=='agy' || agyPromptUsage(msg) || !Array.isArray(steps) || !steps.length || saved.ctx_stats?.[1]>steps.length)return null;
    const totals={input_tokens:0,cached_tokens:0,output_tokens:0,reasoning_tokens:0};
    for(const step of steps){
      if(step?.exact_usage!==true)return null;
      for(const key of Object.keys(totals)){
        const count=Object.hasOwn(step,key)?step[key]:key==='cached_tokens'||key==='reasoning_tokens'?0:undefined;
        if(!Number.isInteger(count)||count<0)return null;
        totals[key]+=count;
      }
    }
    // 早期 AGY 续聊可能把整场会话的累计用量写成单轮用量。
    return totals.input_tokens>0 && (saved.input_tokens??msg.input_tokens)>totals.input_tokens &&
      (saved.output_tokens??msg.output_tokens)>totals.output_tokens ? totals : null;
  }
  function repriceModelBreakdown(items, engine, multiplier) {
    return items.map(item=>{
      // 服务端已落库的已知单价与费用优先，用户未覆写时不再用本地静态表重算。
      if(item.pricing?.pricing_known===true && typeof item.cost_usd==='number' && !hasUserPriceOverride(item.model))
        return item;
      const pricing=scalePricing(pricingFor(item.model,engine),multiplier);
      const cost=referenceCost(pricing,positive(item.input_tokens),positive(item.cached_tokens),positive(item.output_tokens));
      return {...item,pricing,cost_known:pricing.pricing_known,cost_usd:Number(cost.toFixed(6))};
    });
  }
  function computeStageMetrics(msg) {
    const saved=msg.stage_metrics || {}, local=pricingFor(msg.model,msg.engine);
    const multiplier=positive(saved.pricing?.multiplier)||1;
    const localScaled=local.pricing_known?scalePricing(local,multiplier):local;
    // 服务端已落库的已知单价优先；仅当用户对该模型显式覆写单价时才改回本地有效费率。
    const serverPricingKnown=saved.pricing?.pricing_known===true && !hasUserPriceOverride(msg.model);
    const pricing=serverPricingKnown?saved.pricing:(local.pricing_known?localScaled:(saved.pricing?.pricing_known!=null?saved.pricing:local));
    const exact=legacyAgyStepCounts(msg,saved);
    const count=(key,fallback=0)=>exact?.[key] ?? (saved[key]!=null || saved.exact_usage
      ? positive(saved[key]??msg[key]) : positive(msg[key])||fallback);
    const text=extractInlineThink(msg.content,msg.thinking);
    const steps=(msg.tool_events||[]).map((event,index)=>({index:index+1,title:event.title||'工具',status:event.status,arg_tokens:estCharsToTokens(event.detail),output_tokens:estCharsToTokens(event.output),duration_ms:positive(event.duration_ms)}));
    const sum=key=>steps.reduce((acc,step)=>acc+step[key],0);
    const savedTools=saved.phases?.tools;
    const args=sum('arg_tokens'),results=positive(savedTools?.result_tokens??sum('output_tokens'));
    const input=count('input_tokens',results),cached=Math.min(input,count('cached_tokens'));
    const thought=count('reasoning_tokens',positive(saved.phases?.thinking?.tokens??estCharsToTokens(text.thinking)));
    const output=count('output_tokens',thought+args+estCharsToTokens(text.content));
    const toolIn=Math.min(input,positive(savedTools?.feed_input_tokens??results)),reason=Math.min(output,thought);
    const calls=positive(savedTools?.call_tokens??args),savedAnswer=positive(saved.phases?.answer?.tokens);
    const toolOut=Math.min(output-reason,exact && savedAnswer ? Math.round((output-reason)*calls/(calls+savedAnswer)) : calls);
    const counts=[input-toolIn,reason,toolIn+toolOut,output-reason-toolOut];
    const contextCache=Math.min(cached,counts[0]);
    const weights=[referenceCost(pricing,counts[0],contextCache,0),referenceCost(pricing,0,0,reason),
      referenceCost(pricing,toolIn,cached-contextCache,toolOut),referenceCost(pricing,0,0,counts[3])];
    const weightTotal=weights.reduce((a,b)=>a+b,0);
    // 服务端条目已有已知单价与费用时保持原值，仅补算用户覆写或缺失单价的条目。
    const needsReprice = Array.isArray(saved.model_breakdown) && (serverPricingKnown || local.pricing_known)
      && saved.model_breakdown.some(item => hasUserPriceOverride(item.model) || item.pricing?.pricing_known !== true);
    const breakdown = Array.isArray(saved.model_breakdown)
      ? (needsReprice ? repriceModelBreakdown(saved.model_breakdown,msg.engine,multiplier) : saved.model_breakdown) : null;
    const reference=breakdown?.some(item=>item.cost_known) ? breakdown.reduce((total,item)=>total+item.cost_usd,0)
      : referenceCost(pricing,input,cached,output);
    const savedCostValid = typeof saved.cost_usd === 'number' && Number.isFinite(saved.cost_usd) && saved.cost_usd >= 0;
    // 服务端已落库的已知单价场景直接采用 saved.cost_usd；旧版 AGY 用量修正时改按费率折算。
    const cost = serverPricingKnown
      ? (savedCostValid && !exact ? saved.cost_usd : Number(reference.toFixed(6)))
      : (local.pricing_known ? Number(reference.toFixed(6))
        : (savedCostValid ? saved.cost_usd : (positive(msg.cost_usd) || Number(reference.toFixed(6)))));
    const phaseCost=index=>weightTotal?cost*(weights[index]/weightTotal):(index===3?cost:0);
    const phases=Object.fromEntries(phaseKeys.map((key,index)=>[key,{label:phaseLabels[index],tokens:counts[index],estimated:true,cost_usd:phaseCost(index)}]));
    const toolsMs=Math.min(positive(msg.duration_ms),sum('duration_ms'));
    const restMs=Math.max(0,positive(msg.duration_ms)-toolsMs), thinkMs=Math.round(restMs*reason/Math.max(1,reason+counts[3]));
    Object.assign(phases.context_input,{cached_tokens:contextCache,prompt_tokens:counts[0],history_tokens:0});
    Object.assign(phases.thinking,{chars:text.thinking.length,duration_ms:thinkMs});
    Object.assign(phases.answer,{chars:text.content.length,duration_ms:restMs-thinkMs});
    Object.assign(phases.tools,{step_count:steps.length,call_tokens:toolOut,result_tokens:results,feed_input_tokens:toolIn,cached_tokens:cached-contextCache,duration_ms:toolsMs,steps});
    for(const key of phaseKeys) Object.assign(phases[key],saved.phases?.[key]);
    const tools=phases.tools;
    if(local.pricing_known || exact){
      phaseKeys.forEach((key,index)=>{phases[key].tokens=counts[index];});
      const prompt=Math.min(counts[0],positive(phases.context_input.prompt_tokens));
      Object.assign(phases.context_input,{cached_tokens:contextCache,prompt_tokens:prompt,history_tokens:counts[0]-prompt});
      Object.assign(tools,{call_tokens:toolOut,feed_input_tokens:toolIn,cached_tokens:cached-contextCache});
    }
    // 历史快照保留完整返回量；只把分摊给工具的输入计入阶段合计。
    tools.tokens=positive(tools.call_tokens)+positive(tools.feed_input_tokens);
    if(local.pricing_known)phaseKeys.forEach((key,index)=>{phases[key].cost_usd=phaseCost(index);});
    if(local.pricing_known || !savedTools?.steps){
      const toolSteps=Array.isArray(tools.steps)?tools.steps:[];
      const stepWeight=step=>positive(step.arg_tokens)+positive(step.output_tokens);
      const stepTotal=toolSteps.reduce((total,step)=>total+stepWeight(step),0);
      tools.steps=toolSteps.map(step=>({...step,cost_usd:stepTotal?tools.cost_usd*(stepWeight(step)/stepTotal):0}));
    }
    return {exact_usage:false,current_phase:msg.status==='streaming'?(text.content?'answer':steps.length?'tools':'thinking'):'done',
      api_steps:[],...saved,...(exact?{exact_usage:true,usage_source:'reported'}:{}),
      ...(agyPromptUsage(msg)?{agy_usage_scope:'prompt',agy_prompt_usage:saved.agy_prompt_usage||saved.api_steps||[],api_steps:[]}:{}),
      ...(breakdown?{model_breakdown:breakdown}:{}),input_tokens:input,cached_tokens:exact?.cached_tokens??cached,
      output_tokens:output,reasoning_tokens:exact?.reasoning_tokens??reason,total_tokens:input+output,
      pricing,phases,cost_known:pricing.pricing_known || cost > 0,cost_usd:(pricing.pricing_known || cost > 0) ? cost : 0};
  }
  function fmtDuration(ms) {
    const sec=Math.floor(positive(ms)/1000);
    if(sec>=3600){const h=Math.floor(sec/3600),m=Math.floor(sec%3600/60),s=sec%60;return s?`${h}h ${m}m ${s}s`:m?`${h}h ${m}m`:`${h}h`;}
    return sec>=60?`${Math.floor(sec/60)}m ${sec%60}s`:`${sec}s`;
  }
  // 统一中文时长格式化：按毫秒自动换算为 ms / 秒 / 分 / 小时，避免长耗时仍显示几百几千秒。
  function fmtZhDuration(ms, opts = {}) {
    const v = Math.max(0, Number(ms) || 0);
    if (opts.subSecondMs && Math.round(v) < 1000) return `${Math.round(v)} ms`;
    if (opts.integerUnderMin && Math.round(v / 1000) < 60) return `${Math.round(v / 1000)} 秒`;
    if (v < 59950) return `${(v / 1000).toFixed(1)} 秒`;
    const sec = Math.max(60, Math.round(v / 1000));
    if (sec < 3600) {
      const m = Math.floor(sec / 60), s = sec % 60;
      return s ? `${m} 分 ${s} 秒` : `${m} 分`;
    }
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    if (m === 0 && s === 0) return `${h} 小时`;
    if (s === 0) return `${h} 小时 ${m} 分`;
    return `${h} 小时 ${m} 分 ${s} 秒`;
  }
  function fmtFullTime(ts) {
    if(!positive(ts)) return '';
    const date=new Date(ts*1000),pad=value=>String(value).padStart(2,'0');
    return `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }
  function fmtMsgTime(ts) { return fmtFullTime(ts).slice(5); }
  function fmtShortTime(ts) {
    const full=fmtFullTime(ts); if(!full)return '';
    // 统一用同一时间戳构造基准时钟，保证「刚刚」判定与日期比较口径一致。
    const nowMs=Date.now(),now=new Date(nowMs),yesterday=new Date(now); yesterday.setDate(now.getDate()-1);
    if(nowMs>=ts*1000 && nowMs-ts*1000<60000)return '刚刚';
    if(full.slice(0,10)===fmtFullTime(+now/1000).slice(0,10))return full.slice(11,16);
    if(full.slice(0,10)===fmtFullTime(+yesterday/1000).slice(0,10))return '昨天 '+full.slice(11,16);
    return full.startsWith(String(now.getFullYear()))?full.slice(5,16):full.slice(0,10);
  }
  // 悬停显示的完成时间：当天只给时分，非当天补上日期。
  function fmtDoneClock(ts) {
    const full=fmtFullTime(ts); if(!full)return '';
    const nowMs=Date.now(),now=new Date(nowMs);
    if(full.slice(0,10)===fmtFullTime(nowMs/1000).slice(0,10))return full.slice(11,16);
    return full.startsWith(String(now.getFullYear()))?full.slice(5,16):full.slice(0,16);
  }
  // WorkBuddy 限免判定：仅当遥测明确透传模型 0× 倍率或限免标记时展示 0× 限免，不按站点一刀切。
  function isWorkbuddyLimitedFree(msg, sm = msg?.stage_metrics) {
    const metrics = sm && typeof sm === 'object' ? sm : (msg?.stage_metrics || {});
    if (metrics.workbuddy_limited_free === true) return true;
    if (metrics.workbuddy_limited_free === false) return false;
    const rawRate = metrics.workbuddy_model_rate ?? msg?.stage_metrics?.workbuddy_model_rate;
    if (rawRate !== null && rawRate !== undefined && rawRate !== '' && Number.isFinite(Number(rawRate))) {
      return Math.abs(Number(rawRate)) < 1e-9;
    }
    const tag = String(metrics.workbuddy_rate_tag || msg?.stage_metrics?.workbuddy_rate_tag || '').trim();
    return /^0(?:\.0+)?\s*[×x]\s*限免$/i.test(tag);
  }
  // WorkBuddy 国际站轮次判定：优先 stage_metrics 站点，历史消息按关联账号槽位兜底反查。
  function isWorkbuddyIntlMessage(msg, sm = msg?.stage_metrics) {
    if (engineIsWorkbuddyIntl(msg?.engine)) return true;
    if (typeof isWorkbuddyFamily !== 'function' || !isWorkbuddyFamily(msg?.engine) || engineIsWorkbuddyIntl(msg?.engine)) return false;
    const site = String(sm?.workbuddy_site ?? msg?.workbuddy_site ?? msg?.stage_metrics?.workbuddy_site ?? '').trim();
    if (site) return site === 'International';
    const accountId = String(msg?.account_id ?? sm?.account_id ?? '').trim();
    const accountName = String(msg?.account_name ?? msg?.account_label ?? sm?.account_name ?? sm?.account_label ?? '').trim();
    if (!accountId && !accountName) return false;
    const accounts = [];
    for (const wbKey of ['workbuddy', 'workbuddy_intl']) {
      const wbGroup = state?.engineAccounts?.[wbKey];
      if (Array.isArray(wbGroup?.items)) accounts.push(...wbGroup.items);
      const quotaAccounts = state?.accountQuotas?.[wbKey]?.accounts;
      if (Array.isArray(quotaAccounts)) accounts.push(...quotaAccounts);
    }
    const engine = (state?.engines || []).find(row => row && row.id === 'workbuddy');
    for (const key of ['accounts', 'items', 'slots', 'account_slots']) {
      if (Array.isArray(engine?.[key])) accounts.push(...engine[key]);
    }
    if (Array.isArray(state?.engines)) {
      for (const row of state.engines) {
        if (row && typeof row === 'object' && typeof isWorkbuddyFamily === 'function' && isWorkbuddyFamily(row.engine || row.engine_id)) accounts.push(row);
      }
    }
    const matched = accounts.find(item => item && (
      (accountId && String(item.id ?? item.account_id ?? '') === accountId) ||
      (accountName && [item.name, item.account_label, item.label, item.account].some(value => value && String(value) === accountName))
    ));
    return Boolean(matched) && String(matched.site || '') === 'International';
  }
  function stageGrid(phases,known=true,free=false) {
    const total=phaseKeys.reduce((sum,key)=>sum+positive(phases[key].tokens),0);
    return `<div class="stage-bar" aria-hidden="true">${phaseKeys.map(key=>`<i class="stage-${key}" style="width:${100*positive(phases[key].tokens)/Math.max(1,total)}%"></i>`).join('')}</div><div class="stage-grid">${phaseKeys.map((key,index)=>{
      const item=phases[key]; return `<div><strong>${phaseLabels[index]}</strong> <small>阶段估算</small><br>${fmtTokens(item.tokens)} tok · ${free?'0× 限免':costLabel(item.cost_usd,known)}${item.cached_tokens?' · 缓存 '+fmtTokens(item.cached_tokens):''}${item.duration_ms?' · '+fmtDuration(item.duration_ms):''}</div>`;
    }).join('')}</div>`;
  }
  function stageDetail(sm,msg) {
    const {phases,pricing}=sm;
    const steps=phases.tools.steps||[],api=sm.api_steps||[],receipts=sm.agy_prompt_usage||[];
    const receiptRows=receipts.length>1?'<strong>本轮各请求回执（聚合用量）</strong>'+receipts.map((item,index)=>
      `<div>回执 ${index+1} · 输入 ${fmtTokens(item.input_tokens)} / 缓存 ${fmtTokens(item.cached_tokens)} / 输出 ${fmtTokens(item.output_tokens)}</div>`).join(''):'';
    const wbIntlTurn = isWorkbuddyLimitedFree(msg, sm);
    const combined = computeTurnCombinedUsage(msg, sm);
    const combinedRow = combined.hasSubUsage ? `<div class="stage-subagent-total">主模型 ${fmtTokens(combined.mainTokens)} tok · ${combined.subCount} 个子代理合计 ${fmtTokens(combined.subTokens)} tok${combined.subCost > 0 ? ' · ≈ ' + fmtUsd(combined.subCost) : ''}</div>` : '';
    return `<div class="stage-breakdown-box"><div class="stage-meta">${[msg.exit_ip,`${fmtTokens(sm.input_tokens)} in / ${fmtTokens(sm.output_tokens)} out`,usageLabel(sm),wbIntlTurn?'0× 限免':(sm.cost_known?'参考费率估算':'费用未知'),msg.engine==='workbuddy' && !wbIntlTurn && Number.isFinite(sm.workbuddy_credits)?`本轮消耗 ${sm.workbuddy_credits} 积分`:''].filter(Boolean).map(escapeHtml).join(' · ')}</div>${stageGrid(phases,sm.cost_known,wbIntlTurn)}${steps.length?`<div>工具返回约 ${fmtTokens(phases.tools.result_tokens)} tok，本轮归入工具输入 ${fmtTokens(phases.tools.feed_input_tokens)} tok</div>`:''}${steps.length?'<strong>各步工具消耗估算</strong>':''}${steps.map((step,index)=>`<div>#${index+1} ${escapeHtml(step.title)} · 参数 ${fmtTokens(step.arg_tokens)} / 返回 ${fmtTokens(step.output_tokens)} tok · ${fmtDuration(step.duration_ms)} · ${wbIntlTurn?'0× 限免':costLabel(step.cost_usd,sm.cost_known)}</div>`).join('')}${api.length>1?'<strong>多步模型请求账单</strong>'+api.map((step,index)=>`<div>第 ${index+1} 步 · 输入 ${fmtTokens(step.input_tokens)} / 缓存 ${fmtTokens(step.cached_tokens)} / 输出 ${fmtTokens(step.output_tokens)} · ${step.exact_usage?'接口实报':'本地估算'}</div>`).join(''):''}${receiptRows}${combinedRow}<small>${wbIntlTurn?'':(!sm.cost_known?'费用未知：没有该模型的参考费率':`按该模型参考费率估算：${escapeHtml(pricing.matched_model)}（输入 $${positive(pricing.in_per_1m)}/M · 缓存 $${positive(pricing.cache_per_1m)}/M · 输出 $${positive(pricing.out_per_1m)}/M，约合 ¥${(sm.cost_usd*positive(pricing.usd_to_cny)).toFixed(4)}）`)}</small></div>`;
  }
  function lastUsage(message){
    if(agyPromptUsage(message)||legacySlimAgyMulti(message))return null;
    const metrics=message?.stage_metrics||{}, summary=metrics.ctx_stats;
    // 流式心跳把最近一步放在顶层，优先使用，避免短会话未裁剪时缺 ctx_stats。
    const liveStep=message?._lastApiStep;
    if(liveStep && positive(liveStep.input_tokens)>0)return liveStep;
    return metrics.api_steps?.findLast(step=>positive(step?.input_tokens)>0) || (summary?.[2]>0 ?
      {input_tokens:summary[2],output_tokens:summary[3],cached_tokens:summary[4],cache_reported:summary[4]!=null} : null);
  }
  function legacySlimAgyMulti(msg){
    const metrics=msg?.stage_metrics;
    // 旧槽的精简多步数据没有每步耗时，无法区分 ACP 多份回执和真实分步。
    return msg?.engine==='agy'&&!metrics?.agy_usage_scope&&metrics?.exact_usage===true&&
      metrics.ctx_stats?.[1]>1&&!msg.tool_events?.some(tool=>String(tool?.id||'').startsWith('agy-step-'))&&
      (!Array.isArray(metrics.api_steps)||metrics.api_steps.length<metrics.ctx_stats[1]);
  }
  function agyPromptUsage(msg){
    if(msg?.engine!=='agy')return false;
    const metrics=msg.stage_metrics||{};
    if(metrics.agy_usage_scope)return metrics.agy_usage_scope==='prompt';
    if(msg.status==='streaming'&&state.activeThread?.supports_steer&&state.activeThread.active_turn_id===msg.id)return true;
    // 兼容未升级的槽位。旧回执的计数和耗时覆盖整轮，旧 stream-json 工具自带步编号。
    if(!positive(msg.context_window)||!positive(msg.duration_ms)||metrics.exact_usage!==true||
       msg.tool_events?.some(tool=>String(tool?.id||'').startsWith('agy-step-')))return false;
    const keys=['input_tokens','output_tokens','cached_tokens'],steps=metrics.api_steps;
    if(!Array.isArray(steps)||!steps.length){
      const brief=metrics.ctx_stats;
      return brief?.[1]===1&&keys.every((key,index)=>brief[index+2]!=null&&brief[index+2]===metrics[key]&&metrics[key]===msg[key]);
    }
    if(!steps.every(step=>step?.exact_usage===true&&step.cache_reported===true&&Number.isSafeInteger(step.duration_ms)&&
        step.duration_ms>=0&&keys.every(key=>Number.isSafeInteger(step[key])&&step[key]>=0)))return false;
    const gap=msg.duration_ms-steps.reduce((sum,step)=>sum+step.duration_ms,0);
    return gap>=0&&gap<=steps.length+1&&keys.every(key=>metrics[key]===msg[key]&&metrics[key]===steps.reduce((sum,step)=>sum+step[key],0));
  }
  // 思考档位后缀不影响基础模型身份，编排器模型仍按完整名称严格匹配。
  const agyDepthSuffix = /-(minimal|low|medium|high|xhigh|max|ultra)$/i;
  function agyBaseModel(model){
    if(typeof model !== 'string' || !model || /orchestrator/i.test(model))return model || '';
    return model.replace(agyDepthSuffix, '');
  }
  function agyModelMatches(expected, actual){
    if(!expected)return true;
    if(!actual)return false;
    return expected === actual || agyBaseModel(expected).toLowerCase() === agyBaseModel(actual).toLowerCase();
  }
  function agyWindowSnapshot(msg,matchSelection=true){
    const snap=msg.stage_metrics?.context_snapshot,status=state.compactionStatus;
    if(!snap||!['agy_acp','agy_native_step'].includes(snap.source)||!snap.session_id||
       !Number.isSafeInteger(snap.used)||snap.used<0||!Number.isSafeInteger(snap.size)||snap.size<=0||
       !Number.isFinite(snap.observed_at)||snap.observed_at<=0||
       !agyModelMatches(msg.model,snap.model))return null;
    if(matchSelection&&state.selectedEngine&&(state.selectedEngine!=='agy'||!agyModelMatches(state.selectedModel,snap.model)))return null;
    const cutoff=status?.last_compacted_at;
    if(status?.engine==='agy'&&status.session_id===snap.session_id&&Number.isFinite(cutoff)&&
       snap.observed_at<cutoff+(snap.source==='agy_acp'&&Number.isInteger(cutoff)?1:0))return null;
    return snap;
  }
  function latestContextRequest(messages){
    for(let i=messages.length-1;i>=0;i--){
      const msg=messages[i];if(msg.role!=='assistant')continue;
      if(agyPromptUsage(msg)||legacySlimAgyMulti(msg)){
        const active=messages.slice(i+1).some(item=>item.role==='assistant'&&item.status==='streaming');
        return {msg,index:i,agy:true,snapshot:active?null:agyWindowSnapshot(msg)};
      }
      const metrics=msg.stage_metrics,step=lastUsage(msg);
      if(step && step.exact_usage!==false)return {msg,step,index:i};
      // 流式占位的阶段估算不代表请求已经上报用量。
      if(msg.status==='streaming'&&metrics?.usage_source==='estimated')continue;
      if(positive(metrics?.input_tokens)||positive(msg.input_tokens))return {msg,step,index:i};
    }
    return null;
  }
  function mergeAgyWindowMetrics(next,known){
    if(known?.agy_usage_scope!=='prompt')return next;
    if(next?.agy_usage_scope!=='prompt')return known;
    const stamp=metrics=>positive(metrics.agy_context_updated_at??metrics.context_snapshot?.observed_at);
    if(stamp(next)>stamp(known))return next;
    return {...next,context_snapshot:known.context_snapshot,agy_context_size:known.agy_context_size,
      agy_context_updated_at:known.agy_context_updated_at};
  }
  const finishedAgyTurn=msg=>['done','error','cancelled','interrupted'].includes(msg?.status);
  function mergeLiveMessages(fetched,live=state.messages,agyOnly=false){
    const current=new Map(live.filter(msg=>msg.id!=null).map(msg=>[msg.id,msg]));
    const ids=new Set(fetched.map(msg=>msg.id));
    const merged=fetched.map(msg=>{
      const fresh=current.get(msg.id);
      const acp=msg.engine==='agy'&&fresh&&(agyPromptUsage(msg)||agyPromptUsage(fresh)||legacySlimAgyMulti(msg));
      // 轮末 slim 快照只负责更新标量；内存中的完整轨迹仍就地保留，避免完成瞬间洗空思考。
      if(msg?.status!=='streaming'&&msg?.trace_deferred===true&&fresh?.role==='assistant'&&!fresh.trace_deferred&&
        (fresh.thinking||fresh.stage_metrics?.trace_stream?.length||fresh.stage_metrics?.phases||(fresh.tool_events?.length||0)>(msg.tool_events?.length||0))){
        const wasTrimmed=Boolean(fresh._traceNeedsFullUpgrade||(fresh.tool_events||[]).some(t=>t?.output_truncated)||
          (fresh.stage_metrics?.trace_stream||[]).some(e=>e?.truncated)||
          (Array.isArray(msg.stage_metrics?.ctx_stats)&&Array.isArray(fresh.stage_metrics?.api_steps)&&msg.stage_metrics.ctx_stats[1]>fresh.stage_metrics.api_steps.length));
        // 服务端最新标量为权威；较新的上下文窗口与内存延迟大字段按边界补回。
        let mergedSm=acp?mergeAgyWindowMetrics(msg.stage_metrics,fresh.stage_metrics):{...msg.stage_metrics};
        for(const field of ['trace_stream','phases','steps'])if(fresh.stage_metrics?.[field])mergedSm[field]=fresh.stage_metrics[field];
        if(!wasTrimmed&&fresh.stage_metrics?.api_steps?.length)mergedSm.api_steps=fresh.stage_metrics.api_steps;
        return {...msg,thinking:fresh.thinking||msg.thinking,
          tool_events:(fresh.tool_events?.length||0)>=(msg.tool_events?.length||0)?fresh.tool_events:msg.tool_events,
          stage_metrics:mergedSm,trace_deferred:false,...(wasTrimmed?{_traceNeedsFullUpgrade:true}:{})};
      }
      if(agyOnly&&!acp){
        // 云端重连/详情刷新会返回同 ID 的非 AGY 瘦身流式快照：标量仍以快照为准，
        // 只补回内存中更完整的思考与轨迹，避免 WS 重连把长思考冲短。
        if(fresh?.role==='assistant'&&msg?.status==='streaming'&&fresh.status==='streaming'){
          const merged={...msg};
          const liveThinking=String(fresh.thinking||''),snapshotThinking=String(msg.thinking||'');
          if(liveThinking.length>snapshotThinking.length)merged.thinking=fresh.thinking;
          const prevSm=fresh.stage_metrics;
          if(prevSm&&Array.isArray(prevSm.trace_stream)&&prevSm.trace_stream.length){
            const nextSm=msg.stage_metrics??{};
            const snapshotTrace=nextSm.trace_stream;
            const traceTextLength=trace=>Array.isArray(trace)?trace.reduce((total,entry)=>total+String(entry?.text||'').length,0):0;
            // 缺少合并助手时保守沿用内存轨迹；仅接受明显更长且文本未缩水的快照。
            const standaloneTrace=Array.isArray(snapshotTrace)&&snapshotTrace.length>prevSm.trace_stream.length
              &&traceTextLength(snapshotTrace)>=traceTextLength(prevSm.trace_stream)?snapshotTrace:prevSm.trace_stream;
            let mergedSm=typeof preserveTraceStreamFullText==='function'
              ? preserveTraceStreamFullText(nextSm,prevSm)
              : {...nextSm,trace_stream:standaloneTrace};
            const mergedTrace=mergedSm?.trace_stream;
            if(!Array.isArray(mergedTrace)||mergedTrace.length<prevSm.trace_stream.length){
              mergedSm={...mergedSm,trace_stream:prevSm.trace_stream};
            }
            if(mergedSm!==msg.stage_metrics)merged.stage_metrics=mergedSm;
          }
          return merged;
        }
        return msg;
      }
      if(acp&&finishedAgyTurn(msg)&&fresh.status==='streaming')return msg;
      if(fresh?.status!=='streaming'&&(msg.status!=='streaming'||!fresh))return msg;
      const merged={...msg,...fresh};
      if(acp&&msg.status==='streaming'&&fresh.status==='streaming'){
        merged.stage_metrics=mergeAgyWindowMetrics(fresh.stage_metrics,msg.stage_metrics);
        if(merged.stage_metrics!==fresh.stage_metrics&&msg.model){
          merged.model=msg.model;
        }
      }
      return merged;
    });
    // 快照可能早于新一轮入库，同步带上它的用户消息与活跃回复。
    if(!agyOnly&&live.at(-1)?.status==='streaming'){
      const lastMatch=live.findLastIndex(msg=>ids.has(msg.id));
      const tail=lastMatch<0&&fetched.length?live.filter(msg=>msg.id>fetched.at(-1).id):live.slice(lastMatch+1);
      for(const msg of tail)if(!ids.has(msg.id))merged.push(msg);
    }
    return merged;
  }
  const latestCompactEvent=()=>state.compactEvents.findLast(event=>!event.status||event.status==='done');
  function activeContextMessages(messages,partial){
    const status=state.compactionStatus,event=latestCompactEvent();
    const currentEvent=event && (status?.source!=='native_transcript'||(
      event.mode==='native' && (!event.engine||event.engine===status.engine) &&
      positive(event.created_at)>=positive(status.last_compacted_at)));
    const cutoff=positive(status?.after_msg_id)||(currentEvent?positive(event.after_msg_id):0);
    if(cutoff)return messages.filter(msg=>Number(msg.id)>cutoff);
    if(partial||!(status?.compacted_turns>0))return messages;
    let remaining=status.compacted_turns;
    const end=messages.findIndex(msg=>msg.role==='assistant'&&msg.status!=='streaming'&&--remaining===0);
    return end<0?messages:messages.slice(end+1);
  }
  function cacheSample(message,step){
    if((agyPromptUsage(message)||legacySlimAgyMulti(message))&&step?.source!=='agy_native_step')return null;
    const metrics=message.stage_metrics||{}, usage=step||metrics;
    const input=positive(usage.input_tokens??message.input_tokens),cached=positive(usage.cached_tokens??(!step?message.cached_tokens:0));
    if(!input || cached>input || usage.cache_reported===false || (!cached && usage.cache_reported!==true))return null;
    if(message.engine==='agy' && usage.cache_reported==null && cached===input)return null;
    return {input,cached,pct:100*cached/input};
  }
  const statsTokens=value=>value>=1e6?(value/1e6).toFixed(1)+'M':value>=1000?(value/1000).toFixed(1)+'k':String(Math.round(value));
  const statsTime=value=>fmtZhDuration(value);
  const statsPair=(label,value)=>`<div class="stats-pair"><span>${label}</span><b>${value}</b></div>`;
  // 上下文占用与快捷压缩共用同一套阈值和命令权限。
  const contextWarnings={warn:'已达 70%+，长对话可考虑适时压缩',danger:'已达 85%+，建议执行 /compact 压缩较早对话',critical:'已达 95%+ 临界上限，强烈建议立即压缩避免截断'};
  function contextWarningLevel(pct){return pct>=95?'critical':pct>=85?'danger':pct>=70?'warn':'';}
  const compactReason=()=>slashReason({name:'/compact',execution:'native_compact'});
  function contextCard(messages,partial=false,opts=null){
    const ctx=computeActiveContextStats(messages),sample=ctx.contextSample;
    const values=[0,0,0,0];
    for(const msg of activeContextMessages(messages,partial)){
      if(msg.role==='user'){values[0]+=estCharsToTokens(msg.content);continue;}
      if(msg.role!=='assistant')continue;
      const phases=ensureStageMetrics(msg).phases,summary=msg.stage_metrics?.ctx_stats;
      values[1]+=positive(summary?.[8]??phases.answer.tokens);values[2]+=positive(summary?.[6]??phases.thinking.tokens);values[3]+=positive(summary?.[7]??phases.tools.tokens);
    }
    const estimated=values.reduce((sum,n)=>sum+n,0),used=ctx.activeUsed,base=ctx.ctxLimit||used;
    const scaled=used!=null&&estimated>used;
    if(scaled){let total=0,prev=0;values.forEach((value,index)=>{total+=value;const end=Math.round(used*total/estimated);values[index]=end-prev;prev=end;});}
    values.push(Math.max(0,used-estimated));if(ctx.ctxLimit)values.push(Math.max(0,ctx.ctxLimit-used));
    const labels=['用户消息','助手正文','深度思考','工具调用与回传','系统与其他上下文','剩余空间'];
    const bar=(nums,den,colors)=>{const width=Math.max(den||1,nums.reduce((sum,value)=>sum+value,0)||1);return `<div class="ctx-bar">${nums.map((v,i)=>`<i style="background:var(--ctx-${colors[i]});width:${100*v/width}%"></i>`).join('')}</div>`;};
    const row=(label,n,den,color)=>`<div class="ctx-row"><i class="${color===5?'ctx-remaining':''}" style="--dot:var(--ctx-${color})"></i><span>${label}</span><b>${statsTokens(n)}</b><small>${(100*n/(den||1)).toFixed(1)}%</small></div>`;
    const level=contextWarningLevel(ctx.pct);
    const theo=positive(ctx.win?.theoreticalTokens),windowSummary=ctx.ctxLimit
      ?statsTokens(used)+' / '+fmtWindowTokens(base)+(theo?' · 理论容量 '+fmtWindowTokens(theo):'')
      :'窗口上限未知';
    const breakdown=used==null?'<p>当前轮暂无已验证的窗口样本，缓存与步增量未知。</p>':
      `<div class="ctx-heading"><strong>已使用 ${ctx.ctxLimit?ctx.pct.toFixed(1)+'%':statsTokens(used)}</strong><small>${windowSummary}</small></div>${bar(values,base,[0,1,2,3,4,5])}${values.map((n,i)=>row(labels[i],n,base,i)).join('')}<small>消息分项为估算${scaled?(ctx.contextSource==='agy_acp'?'，按上报占用等比分摊':'，按末步占用等比分摊'):''}</small>${sample?`<hr><strong>缓存复用上下文 vs 本步新增输入</strong>${bar([sample.cached,sample.input-sample.cached],sample.input,[0,6])}${row('缓存复用上下文',sample.cached,sample.input,0)}${row('本步新增输入',sample.input-sample.cached,sample.input,6)}`:''}`;
    // 自动压缩阈值对所有引擎开放：单行分段胶囊 + 原地内联编辑，与设置页「思考过程」视觉统一。
    const autoCompactPct=getAutoCompactThresholdPct();
    const autoCompactPreset=AUTO_COMPACT_PRESET_PCTS.some(([value])=>value===autoCompactPct);
    const autoCompactSummary=describeAutoCompactThreshold(autoCompactPct,{compact:true});
    const autoCompactPicks=AUTO_COMPACT_PRESET_PCTS.map(([value,label])=>`<button type="button" data-auto-compact-pct="${value}" aria-pressed="${autoCompactPct===value}">${label}</button>`).join('');
    const autoCompactCustomLabel=autoCompactPreset?'自定义':autoCompactPct+'%';
    const autoCompactPicker=`<hr><div class="ctx-auto-compact" data-auto-compact-scope="popover"><div class="ctx-heading"><strong>自动压缩阈值</strong><small class="ctx-theo-pill" data-auto-compact-summary="popover">${autoCompactSummary}</small></div><div class="auto-compact-control"><div class="setting-seg is-auto-compact-seg" role="group" aria-label="自动压缩阈值" data-mc-slider-key="setting-seg-auto_compact_threshold_popover">${autoCompactPicks}<button type="button" data-auto-compact-custom-open="1" aria-pressed="${!autoCompactPreset}">${autoCompactCustomLabel}</button></div><div class="auto-compact-inline-editor" data-auto-compact-editor="1" hidden><button type="button" class="auto-compact-inline-back" data-auto-compact-cancel="1" aria-label="返回预设档位">‹</button><input type="text" class="auto-compact-inline-input" data-auto-compact-input="1" data-settings-ignore-dirty="1" inputmode="numeric" enterkeyhint="done" placeholder="25~100" aria-label="自定义自动压缩阈值百分比" autocomplete="off" spellcheck="false" /><span class="auto-compact-inline-unit">%</span><button type="button" class="auto-compact-inline-apply" data-auto-compact-apply="1">确定</button></div></div></div>`;
    const header=`<header class="meter-pop-head"><div class="meter-pop-lead">${opts?.returnToMobileComposer ? '<button type="button" class="overlay-back-btn" data-meter-back="1" aria-label="返回输入与工具">← 返回</button>' : ''}<strong>上下文窗口</strong></div><button type="button" class="overlay-close-btn dialog-close-btn" data-meter-close="1" aria-label="关闭">✕</button></header>`;
    return `${header}${level?`<p class="ctx-alert ${level}">${contextWarnings[level]}</p>`:''}${breakdown}${autoCompactPicker}`;
  }
  function speedChart(points){
    const recent=points.slice(-18),count=recent.length,mean=recent.reduce((sum,p)=>sum+p.speed,0)/(count||1),top=Math.max(1,...recent.map(p=>p.speed));
    const xy=recent.map((p,i)=>({...p,x:count===1?150:6+288*i/(count-1),y:78-68*p.speed/top}));
    const path=xy.map((p,i)=>`${i?'L':'M'}${p.x},${p.y}`).join(' '),last=xy.at(-1);
    const green=xy.map((p,i)=>p.cache==null?'':`${i&&xy[i-1].cache!=null?'L':'M'}${p.x},${78-.68*p.cache}`).join(' ');
    const caption=`近 ${count} 次${count?' 均值 '+mean.toFixed(1)+' tok/s':''}`;
    return `<div class="stats-chart"><div class="ctx-heading"><strong>近期吞吐与缓存</strong><small data-caption="${caption}">${caption}</small></div>${last?`<svg viewBox="0 0 300 85" role="group" aria-label="近期速度与缓存折线图"><defs><linearGradient id="ctxSpeedFill" x2="0" y2="1"><stop stop-color="var(--ctx-0)" stop-opacity=".32"/><stop offset="1" stop-color="var(--ctx-0)" stop-opacity="0"/></linearGradient></defs>${count>1?`<path d="${path} L${last.x},78 L${xy[0].x},78 Z" fill="url(#ctxSpeedFill)"/>`:''}<path d="M6,${78-68*mean/top}h288" stroke="var(--ctx-0)" stroke-dasharray="3 4" opacity=".5"/>${count>1?`<path d="${path}" fill="none" stroke="var(--ctx-0)" stroke-width="2"/>`:''}${count>1&&green.trim()?`<path d="${green}" fill="none" stroke="var(--ctx-1)" stroke-width="2"/>`:''}<circle cx="${last.x}" cy="${last.y}" r="3" fill="var(--ctx-0)"/>${xy.map(p=>`${p.cache==null?'':`<circle cx="${p.x}" cy="${78-.68*p.cache}" r="2" fill="var(--ctx-1)"/>`}<rect data-chart-hit tabindex="0" aria-label="第 ${p.turn} 轮 · ${p.speed.toFixed(1)} tok/s · ${p.cache==null?'未上报缓存':p.cache.toFixed(1)+'% 缓存'}" x="${count===1?0:p.x-7}" width="${count===1?300:14}" height="85" fill="transparent"><title>第 ${p.turn} 轮 · ${p.speed.toFixed(1)} tok/s · ${p.cache==null?'未上报缓存':p.cache.toFixed(1)+'% 缓存'}</title></rect>`).join('')}</svg>`:'<p>暂无速度采样</p>'}<small><i>●</i> 速度 (tok/s)　<em>●</em> 缓存命中率 (%)${xy.some(p=>p.cache!=null)?'':' · 无缓存数据'}</small></div>`;
  }
  function latestSpeed(messages){return messages.findLast(message=>message.role==='assistant' && positive(message.stage_metrics?.estimated_body_tps)>0)?.stage_metrics.estimated_body_tps;}
  function statsCard(messages,more,opts=null){
    const turns=messages.filter(m=>m.role==='assistant'),points=[];
    let steps=0,tokens=0,cost=0,known=true,duration=0,tools=0,ttft=null,inputs=0,cached=0,stepsKnown=true;
    turns.forEach((msg,index)=>{const sm=ensureStageMetrics(msg),raw=msg.stage_metrics||{},brief=raw.ctx_stats,aggregate=agyPromptUsage(msg);
      const sample=cacheSample(msg,aggregate?agyWindowSnapshot(msg,false):null);
      if(aggregate||legacySlimAgyMulti(msg))stepsKnown=false;
      else steps+=raw.api_steps?.length||brief?.[1]||1+(msg.tool_count??msg.tool_events?.length??0);
      tokens+=positive(raw.input_tokens??msg.input_tokens)+positive(raw.output_tokens??msg.output_tokens);
      cost+=sm.cost_usd;known&&=sm.cost_known;duration+=positive(msg.duration_ms);tools+=positive(brief?.[0]??sm.phases.tools.duration_ms);
      ttft=raw.ttft_ms??raw.first_body_ms??ttft;if(sample){inputs+=sample.input;cached+=sample.cached;}
      if(positive(raw.estimated_body_tps))points.push({turn:index+1,speed:positive(raw.estimated_body_tps),cache:sample?.pct});});
    const speeds=points.map(p=>p.speed),rate=n=>n==null?'未记录':n.toFixed(1)+' tok/s';
    const header=`<header class="meter-pop-head"><div class="meter-pop-lead">${opts?.returnToMobileComposer ? '<button type="button" class="overlay-back-btn" data-meter-back="1" aria-label="返回输入与工具">← 返回</button>' : ''}<strong>会话统计</strong></div><button type="button" class="overlay-close-btn dialog-close-btn" data-meter-close="1" aria-label="关闭">✕</button></header>`;
    return `${header}${statsPair('轮次 / 步数',turns.length+' / '+(stepsKnown?steps:'未完整上报'))}${statsPair('累计 Token',statsTokens(tokens))}${statsPair('API 参考费用',turns.length&&known?'$'+cost.toFixed(2):cost>0?'$'+cost.toFixed(2)+'（含未知）':'未知')}${statsPair('平均速度',rate(speeds.length?speeds.reduce((a,b)=>a+b,0)/speeds.length:null))}${statsPair('峰值速度',rate(speeds.length?speeds.reduce((a,b)=>Math.max(a,b),0):null))}${statsPair('最近速度',rate(speeds.at(-1)))}${speedChart(points)}${statsPair('缓存命中',inputs?(100*cached/inputs).toFixed(1)+'%':'未上报')}<button data-more aria-expanded="${more}">更多统计 ${more?'⌄':'›'}</button><div class="stats-more" ${more?'':'hidden'}>${statsPair('模型用时',statsTime(Math.max(0,duration-tools)))}${statsPair('工具用时',statsTime(tools))}${statsPair('首 Token 延迟',ttft==null?'未记录':statsTime(positive(ttft)))}</div><button type="button" class="soft-btn is-sm diag-open-btn" data-cli-diag="1">CLI 逐跳监控与异常诊断 ↗</button>`;
  }
  let meterMenu=null, ctxHoverViewportBound=false;
  // 上下文圆环悬停气泡：优先置于胶囊正上方 8px，空间不足时翻转到下方，并按视口左右 12px 夹紧。
  function positionContextHoverTip(){
    const btn=$('contextChipBtn'), tip=$('contextHoverTip');
    if(!btn||!tip||typeof btn.getBoundingClientRect!=='function'||typeof tip.getBoundingClientRect!=='function')return;
    const btnRect=btn.getBoundingClientRect?.(), tipRect=tip.getBoundingClientRect?.();
    if(!btnRect||!tipRect)return;
    const tipWidth=Number(tipRect.width)||0, tipHeight=Number(tipRect.height)||0;
    const btnLeft=Number(btnRect.left)||0, btnTop=Number(btnRect.top)||0;
    const btnWidth=Number(btnRect.width)||0, btnBottom=Number(btnRect.bottom)||0;
    let top=btnTop-tipHeight-8;
    if(top<12)top=btnBottom+8;
    let left=btnLeft+btnWidth/2-tipWidth/2;
    const viewportWidth=typeof window!=='undefined'&&typeof window.innerWidth==='number'?window.innerWidth:0;
    if(viewportWidth>0)left=Math.max(12,Math.min(viewportWidth-tipWidth-12,left));
    if(tip.style){tip.style.left=`${left}px`;tip.style.top=`${top}px`;}
  }
  // 显示上下文悬停气泡：弹层打开、按钮隐藏或节点缺失时直接收起；悬停期间暂存原生 title 防重影。
  function showContextHoverTip(){
    const btn=$('contextChipBtn'), tip=$('contextHoverTip'), pop=$('contextPopover');
    if(!btn||btn.hidden||!tip||(pop&&!pop.hidden)){hideContextHoverTip();return;}
    const pctEl=$('contextHoverTipPct'), tokensEl=$('contextHoverTipTokens');
    if(pctEl&&btn.dataset?.tipPct!=null)pctEl.textContent=btn.dataset.tipPct;
    if(tokensEl&&btn.dataset?.tipTokens!=null)tokensEl.textContent=btn.dataset.tipTokens;
    if(btn.dataset){
      const titleText=(typeof btn.getAttribute==='function'?btn.getAttribute('title'):'')||btn.title||'';
      if(titleText){
        btn.dataset.savedTitle=titleText;
        btn.removeAttribute?.('title');
      }
      btn.dataset.tipActive='1';
    }
    tip.hidden=false;
    tip.setAttribute?.('aria-hidden','false');
    positionContextHoverTip();
    tip.classList?.add?.('is-visible');
  }
  // 收起上下文悬停气泡：恢复原生 title 并清理激活标记，保证点击打开浮层后不残留。
  function hideContextHoverTip(){
    const btn=$('contextChipBtn'), tip=$('contextHoverTip');
    if(btn?.dataset?.tipActive==='1'){
      const savedTitle=btn.dataset.savedTitle||'';
      if(typeof btn.setAttribute==='function')btn.setAttribute('title',savedTitle);
      else btn.title=savedTitle;
      delete btn.dataset.tipActive;
    }
    if(tip){
      tip.classList?.remove?.('is-visible');
      tip.setAttribute?.('aria-hidden','true');
      tip.hidden=true;
    }
  }
  function closeMeter(opts=null){
    hideContextHoverTip();
    if(!meterMenu)return;
    const wasReturn=Boolean(meterMenu?.returnToMobileComposer);
    if(!opts?.fromPop && !opts?.keepOverlayStack){
      if(wasReturn)window.CrewDeckOverlayNav?.remove?.('mobile-composer');
      else window.CrewDeckOverlayNav?.remove?.('meter-popover');
    }
    const {pop,chip}=meterMenu;meterMenu=null;blurPopoverChip();pop.hidden=true;chip.setAttribute('aria-expanded','false');
  }
  function positionMeter(){
    if(!meterMenu)return;
    const rect=meterMenu.chip?.getBoundingClientRect?.();
    if(isZeroRect(rect)){placeHiddenAnchorPopover(meterMenu.pop,false);return;}
    placeComposerPopover(meterMenu.pop,rect);
  }
  // 档位即时保存后重绘已打开的上下文气泡，不改变其展开状态。
  function refreshOpenContextMeter(){if(meterMenu&&meterMenu.kind==='context'){meterMenu.html=null;drawMeter(meterMenu);}}
  // 压缩后是否仍在等待新一轮实报刷新：上下文占比条与高占用提示条共用同一判定口径。
  function isAwaitingCompactRefresh(messages=state.messages){
    const status=state.compactionStatus;
    if(status)return status.refreshed_after_compact===false;
    const event=latestCompactEvent();
    if(!event)return false;
    return !messages.some(msg=>
      msg.role==='assistant'&&Number(msg.id)>Number(event.after_msg_id)&&(!msg.status||msg.status==='done')&&
      (msg.content?.trim()||lastUsage(msg)||positive(msg.stage_metrics?.input_tokens)||positive(msg.input_tokens)));
  }
  function compactMeterNote(messages){
    if(!state.activeThreadId)return '';
    const event=latestCompactEvent(),status=state.compactionStatus;
    if(!status&&!event)return '';
    const parts=[compactMode(status||event)];
    const count=status?.compact_count??state.compactEvents.filter(item=>!item.status||item.status==='done').length;
    if(count>0)parts.push(`共 ${count} 次`);
    let turns=status?.compacted_turns!=null?`已压缩前 ${status.compacted_turns} 轮`:'';
    const pre=status?.pre_tokens,post=status?.post_tokens;
    if(pre!=null&&post!=null)turns+=`（${statsTokens(pre)} → ${statsTokens(post)}）`;
    else if(pre!=null)turns+=`（压缩前 ${statsTokens(pre)}）`;
    else if(post!=null)turns+=`（压缩后 ${statsTokens(post)}）`;
    if(turns)parts.push(turns);
    const at=positive(status?.last_compacted_at??event?.created_at);
    if(at)parts.push(new Date(at*1000).toLocaleString('zh-CN'));
    const waiting=isAwaitingCompactRefresh(messages);
    return `<p class="ctx-compact-note">最近压缩：${parts.join(' · ')}${waiting?'；下轮对话后刷新上下文占比。':''}</p>`;
  }
  function drawMeter(menu){
    const meterOpts={ returnToMobileComposer: Boolean(menu?.returnToMobileComposer) };
    const html=menu.kind==='context'?contextCard(menu.messages,menu.partial,meterOpts)+compactMeterNote(menu.messages):statsCard(menu.messages,menu.more,meterOpts);
    if(menu.html!==html){menu.html=html;const top=menu.pop.scrollTop;menu.pop.innerHTML=html;menu.pop.scrollTop=top;}
    positionMeter();
  }
  function mergeMeterDetail(data){
    state.compactionStatus=data.compaction_status??state.compactionStatus;
    if(Array.isArray(data.compact_events))state.compactEvents=data.compact_events;
    return mergeLiveMessages(data.messages||state.messages);
  }
  async function toggleMeter(kind,opts=null){const same=meterMenu?.kind===kind;closeMeter();if(same)return;
    closeModelMenu();closeModePopover();hideContextHoverTip();const chip=$(kind==='context'?'contextChipBtn':'speedChip'),pop=$(kind+'Popover');
    const returnToMobileComposer=Boolean(opts?.returnToMobileComposer);
    const menu=meterMenu={kind,chip,pop,messages:state.messages,partial:historyPage.before!=null,more:false,returnToMobileComposer};pop.hidden=false;chip.setAttribute('aria-expanded','true');drawMeter(menu);pop.tabIndex=-1;pop.focus();
    window.CrewDeckOverlayNav?.push?.('meter-popover', () => {
      if(returnToMobileComposer){
        closeMeter({ fromPop: true });
        if(typeof openMobileComposerSheet==='function') openMobileComposerSheet({ fromPop: true });
      }else{
        closeMeter({ fromPop: true });
      }
    });
    if(menu.partial || state.messages.some(m=>m.trace_deferred&&!m.stage_metrics?.ctx_stats) || (kind==='context'&&state.activeThreadId)){
      const epoch=navigation,path=historyPath(),full=menu.partial||state.messages.some(m=>legacySlimAgyMulti(m)||(m.trace_deferred&&!m.stage_metrics?.ctx_stats));
      try {
        const data=await apiFetch(path+(full?'?peek=1':'?peek=1&page=1&slim=1'),{silent:true});
        if(menu!==meterMenu||epoch!==navigation||path!==historyPath()||!Array.isArray(data.messages))return;
        menu.messages=mergeMeterDetail(data);menu.partial=data.before!=null;drawMeter(menu);
      }catch{ /* 保留已有摘要 */ }
    }
  }
  function bindMeters(){for(const [kind,id] of [['context','contextChipBtn'],['stats','speedChip']]){
    const chip=$(id);if(chip)chip.addEventListener('click',()=>toggleMeter(kind));
    // 上下文胶囊悬停与键盘聚焦气泡：仅绑定一次，触摸指针不触发悬停气泡。
    if(kind==='context'&&chip&&!chip._ctxHoverBound){
      chip._ctxHoverBound=true;
      chip.addEventListener?.('pointerenter',event=>{
        if(event?.pointerType==='touch')return;
        showContextHoverTip();
      });
      chip.addEventListener?.('pointerleave',()=>hideContextHoverTip());
      chip.addEventListener?.('pointerdown',()=>hideContextHoverTip());
      chip.addEventListener?.('focus',()=>{
        if(chip.matches?.(':focus-visible'))showContextHoverTip();
      });
      chip.addEventListener?.('blur',()=>hideContextHoverTip());
    }$(kind+'Popover').addEventListener('click',event=>{
      if(event.target.closest?.('[data-meter-back]')){
        const back=Boolean(meterMenu?.returnToMobileComposer);
        window.CrewDeckOverlayNav?.removeTopIf?.('meter-popover');
        closeMeter({ keepOverlayStack: true });
        if(back && typeof openMobileComposerSheet==='function') openMobileComposerSheet({ fromBack: true });
        return;
      }
      if(event.target.closest?.('[data-meter-close]')){
        closeMeter();
        return;
      }
      // 自动压缩阈值分段胶囊与内联编辑条统一交给共享交互处理。
      const autoCompactBtn=event.target?.closest?.('[data-auto-compact-scope] button');
      if(autoCompactBtn&&typeof handleAutoCompactButtonClick==='function'&&handleAutoCompactButtonClick(autoCompactBtn))return;
      const hit=event.target.closest('[data-chart-hit]'),caption=hit&&$('statsPopover').querySelector('[data-caption]');
      if(caption)caption.textContent=hit.getAttribute('aria-label');
      if(event.target.closest('[data-ctx-compact]')&&!compactReason()){closeMeter();compactFromComposer();return;}
      if(event.target.closest('[data-bill]')){closeMeter();openContextBreakdownSheet();}
      if(event.target.closest('[data-cli-diag]')){closeMeter();void openCliDiagnosticsSheet();return;}
      if(event.target.closest('[data-more]')&&meterMenu){const btn=event.target.closest('[data-more]');meterMenu.more=!meterMenu.more;meterMenu.html=null;btn.setAttribute('aria-expanded',String(meterMenu.more));btn.textContent='更多统计 '+(meterMenu.more?'⌄':'›');btn.nextElementSibling.hidden=!meterMenu.more;positionMeter();}
    });}
    $('contextPopover').addEventListener('keydown',event=>{
      if(typeof handleAutoCompactKeydown==='function'&&handleAutoCompactKeydown(event))return;
    });
    const stats=$('statsPopover');
    for(const type of ['mouseenter','focus','pointerdown','mouseleave','blur'])stats.addEventListener(type,event=>{
      const hit=event.target.closest?.('[data-chart-hit]'),caption=hit&&stats.querySelector('[data-caption]');
      if(caption)caption.textContent=type!=='mouseleave'&&type!=='blur'?hit.getAttribute('aria-label'):caption.dataset.caption;
    },true);
    document.addEventListener('pointerdown',e=>{if(meterMenu&&!meterMenu.pop.contains(e.target)&&!meterMenu.chip.contains(e.target))closeMeter();});
    document.addEventListener('keydown',e=>{if(meterMenu&&e.key==='Escape'){e.preventDefault();closeMeter();}});window.addEventListener('resize',positionMeter);
    // 视口滚动或缩放时同步重定位已显示的上下文悬停气泡，避免浮层错位；全局仅绑定一次。
    if(!ctxHoverViewportBound&&typeof window!=='undefined'&&typeof window.addEventListener==='function'){
      ctxHoverViewportBound=true;
      const repositionContextHoverTip=()=>{const tip=$('contextHoverTip');if(tip&&!tip.hidden)positionContextHoverTip();};
      window.addEventListener('scroll',repositionContextHoverTip,true);
      window.addEventListener('resize',repositionContextHoverTip);
    }
    // 高占用提示条：压缩按钮直接复用 /compact 入口，关闭按钮按当前会话与消息轮次记忆。
    const compactBtn=$('contextAlertCompactBtn');
    if(compactBtn?.addEventListener)compactBtn.addEventListener('click',()=>{
      if(compactBtn.disabled)return;
      compactFromComposer();
    });
    const dismissBtn=$('contextAlertDismissBtn');
    if(dismissBtn?.addEventListener)dismissBtn.addEventListener('click',()=>{
      const tid=state.activeThreadId,banner=$('contextAlertBanner');
      const ctx=state.messages.length?computeActiveContextStats():null;
      if(tid&&ctx?.verified===true&&ctx.verifiedPct>=85){
        contextAlertDismissed.set(tid,{msgId:ctx.verifiedMsgId??null,
          level:ctx.verifiedPct>=95?'critical':'danger'});
      }
      if(banner)banner.hidden=true;
    });
  }

  // -------------------------------------------------------------------------
  // CLI 逐跳监控与 9 类异常诊断：底栏气泡 / 概览抽屉 / 斜杠命令共用同一弹窗
  // -------------------------------------------------------------------------
  let cliDiagState=null;
  const CLI_DIAG_ANOMALIES=[
    ['cache_drop','缓存骤降'],['cache_miss','大输入零缓存'],['context_spike','单步上下文暴涨'],
    ['context_high','窗口高水位'],['slow_ttft','慢首字延迟'],['low_tps','低生成吞吐'],
    ['slow_tool','慢工具调用'],['tool_error','工具执行报错'],['quota_or_api_error','配额或接口异常']
  ];
  const CLI_DIAG_ANOMALY_LABELS=Object.fromEntries(CLI_DIAG_ANOMALIES);
  function cliDiagFilterSteps(report,filter){
    const steps=report?.steps||[];
    if(filter==='main')return steps.filter(step=>step.source==='main');
    if(filter==='sub')return steps.filter(step=>step.source==='subagent');
    if(filter&&filter!=='all')return steps.filter(step=>(step.anomalies||[]).includes(filter));
    return steps;
  }
  function cliDiagTokens(value){return positive(value)?fmtTokens(value):'—';}
  function cliDiagPct(value){return value==null?'—':Number(value).toFixed(1)+'%';}
  function cliDiagSeconds(ms){const v=positive(ms);if(!v)return '—';return v<59950?(v/1000).toFixed(1)+'s':fmtDuration(v);}
  function cliDiagMoney(value){return Number.isFinite(Number(value))&&Number(value)>0?'$'+Number(value).toFixed(4):'—';}
  function renderCliDiagFilters(report,active){
    const summary=report?.anomalies_summary||{},steps=report?.steps||[];
    const main=steps.filter(step=>step.source==='main').length,sub=steps.filter(step=>step.source==='subagent').length;
    const chip=(key,label,count)=>{
      const on=key===active;
      return `<button type="button" data-diag-filter="${key}" aria-pressed="${on}"${count===0&&key!=='all'?' class="is-dim"':''}>${escapeHtml(label)} <b>${count}</b></button>`;
    };
    const anomalies=CLI_DIAG_ANOMALIES.map(([key,label])=>[key,label,summary[key]?.count||0])
      .sort((a,b)=>b[2]-a[2]);
    return `<div class="cli-diag-filters" role="toolbar" aria-label="逐跳筛选">${chip('all','全部',steps.length)}${chip('main','仅主对话',main)}${chip('sub','仅子代理',sub)}${anomalies.map(([key,label,count])=>chip(key,label,count)).join('')}</div>`;
  }
  function renderCliDiagModelTable(report){
    const rows=report?.model_summaries||[];
    if(!rows.length)return '<p class="cli-diag-empty">暂无模型用量记录</p>';
    return `<div class="cli-diag-table-wrap"><table class="cli-diag-table"><thead><tr><th>模型</th><th>步数</th><th>输入 / 缓存 / 输出</th><th>平均命中</th><th>平均 TPS</th><th>平均首字</th><th>参考费用</th></tr></thead><tbody>${rows.map(row=>`<tr>
      <td data-label="模型"><span class="cli-diag-model">${escapeHtml(row.model||'unknown')}</span><small>${escapeHtml(row.engine||'')}</small></td>
      <td data-label="步数">${Number(row.calls||0)}</td>
      <td data-label="输入 / 缓存 / 输出" class="mono">${cliDiagTokens(row.input_tokens)} / ${cliDiagTokens(row.cached_tokens)} / ${cliDiagTokens(row.output_tokens)}</td>
      <td data-label="平均命中">${cliDiagPct(row.cache_hit_pct)}</td>
      <td data-label="平均 TPS">${row.avg_tps==null?'—':Number(row.avg_tps).toFixed(1)}</td>
      <td data-label="平均首字">${cliDiagSeconds(row.avg_ttft_ms)}</td>
      <td data-label="参考费用">${cliDiagMoney(row.cost_usd)}</td></tr>`).join('')}</tbody></table></div>`;
  }
  function renderCliDiagStepRows(report,filter){
    const steps=cliDiagFilterSteps(report,filter);
    if(!steps.length)return `<tr class="cli-diag-empty-row"><td colspan="7">当前筛选下没有步骤</td></tr>`;
    return steps.map(step=>{
      const badges=(step.anomalies||[]).map(key=>`<span class="cli-diag-badge">${escapeHtml(CLI_DIAG_ANOMALY_LABELS[key]||key)}</span>`).join('');
      const jump=positive(step.message_id);
      const source=step.source==='subagent'?'<span class="cli-diag-src is-sub">子代理</span>':'<span class="cli-diag-src is-main">主对话</span>';
      const idCell=jump?`<button type="button" class="cli-diag-stepno" data-diag-jump="${step.message_id}" title="定位到对应消息">#${step.step_no} · 第${step.turn_index}轮</button>`:`<span class="cli-diag-stepno">#${step.step_no} · 第${step.turn_index}轮</span>`;
      return `<tr data-step="${step.step_no}" data-source="${step.source}">
        <td data-label="步号">${idCell}</td>
        <td data-label="来源">${source}</td>
        <td data-label="模型"><span class="cli-diag-model">${escapeHtml(step.model||'unknown')}</span></td>
        <td data-label="输入 / 缓存 / +Δ / 输出" class="mono">${cliDiagTokens(step.input_tokens)} / ${cliDiagTokens(step.cached_tokens)} / ${step.delta_tokens==null?'—':'+'+fmtTokens(step.delta_tokens)} / ${cliDiagTokens(step.output_tokens)}</td>
        <td data-label="命中率">${cliDiagPct(step.cache_hit_pct)}</td>
        <td data-label="耗时 / TTFT / TPS">${cliDiagSeconds(step.duration_ms)} / ${cliDiagSeconds(step.ttft_ms)} / ${step.tps==null?'—':Number(step.tps).toFixed(1)}</td>
        <td data-label="工具与异常" class="cli-diag-flags"><small>${escapeHtml(step.tool_summary||'')}</small><div class="cli-diag-badges">${badges||'<span class="cli-diag-ok">正常</span>'}</div></td></tr>`;
    }).join('');
  }
  function renderCliDiagSheet(st){
    const report=st.report||{},win=report.latest_window||{},totals=report.totals||{};
    const cmd=st.isPc?`tailai-cli-monitor --session ${st.sid}`:`tailai-cli-monitor --thread ${st.tid}`;
    const used=win.used_tokens,limit=win.window_tokens;
    const water=used?(limit?`${fmtTokens(used)} / ${fmtTokens(limit)} · ${cliDiagPct(win.window_pct)}`:`${fmtTokens(used)} · 窗口未知`):'暂无用量';
    const delta=win.delta_tokens!=null?(win.delta_tokens>=0?'+':'')+fmtTokens(win.delta_tokens):'—';
    const anomalyCount=totals.anomalies||0;
    const cards=`<div class="kpi-grid-3 cli-diag-kpis">
      <div class="kpi-box"><div class="kpi-label">最新窗口水位</div><div class="kpi-val is-compact mono">${water}</div><small>较上步 Δ ${delta}${positive(win.theoretical_window_tokens)>positive(limit)?' · 理论容量 '+fmtWindowTokens(win.theoretical_window_tokens):''}</small></div>
      <div class="kpi-box"><div class="kpi-label">缓存命中</div><div class="kpi-val is-compact mono">${cliDiagPct(win.cache_hit_pct)}</div><small>主对话 + 子代理共 ${totals.steps||0} 步</small></div>
      <div class="kpi-box is-alert"><div class="kpi-label">异常诊断</div><div class="kpi-val is-compact mono">${anomalyCount} 处</div><small>${escapeHtml(win.model||'')}</small></div></div>
      <div class="cli-diag-command"><code>${escapeHtml(cmd)}</code><button type="button" class="soft-btn is-sm" data-diag-copy="${escapeHtml(cmd)}">复制命令</button></div>`;
    return `<div class="cli-diag" data-diag-scope="${st.isPc?'pc':'cloud'}">${cards}
      <div class="cli-diag-filterbar">${renderCliDiagFilters(report,st.filter)}<button type="button" class="soft-btn is-sm" data-diag-refresh="1"><span data-ic>${ICONS.retry}</span><span>刷新</span></button></div>
      <section class="chart-card"><h4>分模型吞吐与费用</h4>${renderCliDiagModelTable(report)}</section>
      <section class="chart-card"><h4>逐跳明细 <small id="cliDiagVisibleCount">${cliDiagFilterSteps(report,st.filter).length} / ${report.steps?.length||0} 步</small></h4>
        <div class="cli-diag-table-wrap"><table class="cli-diag-table is-steps"><thead><tr><th>步号</th><th>来源</th><th>模型</th><th>输入 / 缓存 / +Δ / 输出</th><th>命中率</th><th>耗时 / TTFT / TPS</th><th>工具与异常</th></tr></thead>
        <tbody id="cliDiagStepsBody">${renderCliDiagStepRows(report,st.filter)}</tbody></table></div></section></div>`;
  }
  async function loadCliDiagnostics(){
    const st=cliDiagState;if(!st)return;
    const body=$('sheetBody');
    // 仅同页刷新保留滚动位置；首次打开仍由 openSheet 从顶部开始。
    const sameView=!!body?.querySelector('.cli-diag');
    const prevScrollTop=sameView?body.scrollTop:0;
    try{
      const report=await apiFetch(st.url,{silent:true});
      if(st!==cliDiagState||$('sheetOverlay').hidden)return;
      st.report=report||{steps:[]};
      body.innerHTML=renderCliDiagSheet(st);
      if(sameView)body.scrollTop=prevScrollTop;
    }catch(err){
      if(st!==cliDiagState||$('sheetOverlay').hidden)return;
      body.innerHTML=`<div class="cli-diag"><p class="cli-diag-empty">读取逐跳数据失败：${escapeHtml(err.message||'未知错误')}</p><button type="button" class="soft-btn is-sm" data-diag-refresh="1"><span data-ic>${ICONS.retry}</span><span>重试</span></button></div>`;
      if(sameView)body.scrollTop=prevScrollTop;
    }
  }
  async function openCliDiagnosticsSheet(initialFilter='all'){
    const tid=state.activeThreadId,sid=state.activePcSessionId;
    if(!tid&&!sid){showToast('请先打开一个会话或发起对话');return;}
    const isPc=Boolean(sid);
    cliDiagState={tid:isPc?'':tid,sid:isPc?sid:'',isPc,filter:initialFilter||'all',report:null,
      url:isPc?`/api/pc/sessions/${encodeURIComponent(sid)}/cli-diagnostics`:`/api/threads/${encodeURIComponent(tid)}/cli-diagnostics`};
    openSheet('CLI 逐跳监控与异常诊断',`<div class="cli-diag"><p class="cli-diag-loading">正在读取逐跳数据…</p></div>`,true);
    await loadCliDiagnostics();
  }
  function applyCliDiagFilter(filter){
    const st=cliDiagState;if(!st?.report)return;
    st.filter=filter;
    const body=$('cliDiagStepsBody');
    if(body)body.innerHTML=renderCliDiagStepRows(st.report,filter);
    const count=$('cliDiagVisibleCount');
    if(count)count.textContent=`${cliDiagFilterSteps(st.report,filter).length} / ${st.report.steps?.length||0} 步`;
    document.querySelectorAll('[data-diag-filter]').forEach(btn=>btn.setAttribute('aria-pressed',String(btn.dataset.diagFilter===filter)));
  }
  function jumpToCliDiagMessage(id){
    closeSheet();
    const card=document.querySelector(`[data-msg-id="${CSS.escape(String(id))}"]`);
    if(!card){showToast('对应消息不在当前视图中');return;}
    if(typeof markChatScrollIntent==='function')markChatScrollIntent();
    card.scrollIntoView({block:'center',behavior:'smooth'});
    card.classList.add('is-diag-target');
    setTimeout(()=>card.classList.remove('is-diag-target'),1600);
  }

  function computeActiveContextStats(messages=state.messages) {
    let userTok = 0;
    let asstTok = 0;
    let toolTok = 0;
    let totalCost = 0, costKnown = true;
    let win = selectedWindow();

    for (const m of messages) {
      if (m.role === 'user') {
        userTok += estCharsToTokens(m.content);
      } else {
        const outT = Number(m.output_tokens || 0) || estCharsToTokens((m.content || '') + (m.thinking || ''));
        asstTok += outT;
        if (Array.isArray(m.tool_events)) {
          for (const te of m.tool_events) {
            toolTok += estCharsToTokens((te.detail || '') + (te.output || ''));
          }
        }
        const sm=ensureStageMetrics(m); totalCost += sm.cost_usd; costKnown &&= sm.cost_known;
      }
    }
    const request=latestContextRequest(messages),last=request?.msg,step=request?.step;
    const metrics=last?.stage_metrics,snapshot=request?.snapshot;
    if(snapshot){
      if(request?.agy){
        const agyWin=resolveAgyWindow(snapshot.size,snapshot.model||last?.model);
        win={...agyWin,label:(agyWin.theoreticalTokens>0&&agyWin.tokens<agyWin.theoreticalTokens)?'自动压缩上限':(snapshot.source==='agy_acp'?'运行时上报':'已验证原生末步')};
      }else win={tokens:snapshot.size,label:snapshot.source==='agy_acp'?'运行时上报':'已验证原生末步',known:true};
    }
    const ctxLimit=win.tokens;
    const input=step?positive(step.input_tokens):positive(metrics?.input_tokens)||positive(last?.input_tokens);
    const output=step?positive(step.output_tokens):positive(metrics?.output_tokens)||positive(last?.output_tokens);
    const pending=request?messages.slice(request.index+1).reduce((total,m)=>{
      if(m.role==='user')return total+estCharsToTokens(m.content);
      if(m.role!=='assistant'||m.status!=='streaming')return total;
      return total+estCharsToTokens(m.content)+estCharsToTokens(m.thinking)+(m.tool_events||[]).reduce(
        (tokens,tool)=>tokens+estCharsToTokens(tool.detail)+estCharsToTokens(tool.output),0);
    },0):0;
    const activeUsed = request?.agy?snapshot?.used??null:input+output>0?input+output+pending:userTok+asstTok+toolTok;
    const pct = ctxLimit && activeUsed!=null ? activeUsed * 100 / ctxLimit : null;
    // 本步增量：优先用最近有效步与上一有效步（或上一轮末步）的输入差；
    // 新一步尚未上报时，用本轮待入上下文估算增量并标记为估算。
    let deltaTokens=null, deltaEstimated=false, cacheHitPct=null;
    const sample=request?cacheSample(request.msg,request.agy?snapshot:step):null;
    if(sample)cacheHitPct=sample.pct;
    if(request?.agy){
      if(snapshot?.source==='agy_native_step'&&Number.isSafeInteger(snapshot.prev_input_tokens))deltaTokens=snapshot.input_tokens-snapshot.prev_input_tokens;
    }else if(request && step){
      const stepInput=positive(step.input_tokens);
      let prev=last?._prevApiStepInput;
      if(prev==null)prev=metrics?.prev_api_step_input;
      if(prev==null && Array.isArray(metrics?.api_steps)){
        const at=metrics.api_steps.lastIndexOf(step);
        for(let i=at-1;i>=0;i--){const cand=metrics.api_steps[i];if(positive(cand?.input_tokens)>0){prev=positive(cand.input_tokens);break;}}
      }
      if(prev==null){
        // 跨轮兜底：取上一条助手消息的有效步输入量。
        for(let i=request.index-1;i>=0;i--){
          if(messages[i].role!=='assistant')continue;
          if(agyPromptUsage(messages[i])||legacySlimAgyMulti(messages[i]))break;
          const usage=lastUsage(messages[i]);
          if(usage&&positive(usage.input_tokens)>0){prev=positive(usage.input_tokens);break;}
        }
      }
      if(prev!=null && stepInput>0)deltaTokens=Math.max(0,stepInput-prev);
      else if(pending>0){deltaTokens=pending;deltaEstimated=true;}
    }else if(pending>0){deltaTokens=pending;deltaEstimated=true;}
    // —— 极精准实报上下文：高占用提示条只接受可验证的末步实报或 AGY 已验证窗口快照。
    // 字符估算、流式 pending、多步累计 input_tokens 与压缩前旧占用一律不得进入 verifiedUsed。
    const compactEvent=latestCompactEvent();
    const awaitingCompactRefresh=isAwaitingCompactRefresh(messages);
    const staleAfterCompact=awaitingCompactRefresh || Boolean(
      compactEvent&&positive(compactEvent.after_msg_id)>0&&last?.id!=null&&
      Number(last.id)<=Number(compactEvent.after_msg_id));
    const engineSwitched=Boolean(last?.engine&&state.selectedEngine&&last.engine!==state.selectedEngine);
    let verifiedUsed=null, verifiedSource='';
    if(request&&!staleAfterCompact&&!engineSwitched){
      if(request.agy){
        // AGY 仅认运行时/原生末步快照；快照已由 agyWindowSnapshot 完成模型、会话与时效校验。
        const snap=request.snapshot;
        if(snap&&snap.size>0){verifiedUsed=snap.used;verifiedSource=snap.source;}
      }else if(win.known===true&&ctxLimit>0){
        // 优先使用已实报的末步；ctx_stats 摘要缺 exact_usage 时必须由整轮 exact_usage 兜底。
        const validStep=step&&positive(step.input_tokens)>0&&step.exact_usage!==false&&
          metrics?.usage_source!=='estimated'&&(step.exact_usage!==undefined||metrics?.exact_usage!==false);
        if(validStep){
          verifiedUsed=positive(step.input_tokens)+positive(step.output_tokens);
          verifiedSource='api_step';
        }else if(!step){
          // 无分步 step 时只接受单步精确实报；多步工具累计值与字符估算均不可信。
          const reportedInput=positive(metrics?.input_tokens)||positive(last?.input_tokens);
          const reportedOutput=positive(metrics?.output_tokens)||positive(last?.output_tokens);
          const singleExact=reportedInput>0&&metrics?.exact_usage===true&&metrics?.usage_source!=='estimated'&&
            !(metrics?.ctx_stats?.[1]>1)&&!(Array.isArray(last?.tool_events)&&last.tool_events.length>0);
          if(singleExact){verifiedUsed=reportedInput+reportedOutput;verifiedSource='single_turn_reported';}
        }
      }
    }
    const verifiedPct=verifiedUsed!=null&&ctxLimit>0&&win.known===true?verifiedUsed*100/ctxLimit:null;

    // 末条助手消息仍在流式时，提取中文阶段名、已运行秒数与工具步数。
    const tail=messages.at(-1);
    let liveMsg=null;
    if(tail?.role==='assistant' && tail.status==='streaming'){
      const activeThread=state.activeThread?.id===state.activeThreadId?state.activeThread:state.threads?.find(item=>item.id===state.activeThreadId);
      const awaitingInput=Boolean(!state.activePcSessionId&&(activeThread?.awaiting_input||activeThread?.pending_question));
      const phaseKey=awaitingInput?'awaiting':tail._livePhase || tail.stage_metrics?.current_phase || (tail.content?'answer':tail.thinking?'thinking':((tail.tool_events||[]).length?'tools':'connecting'));
      const labels={connecting:'思考中',thinking:'思考中',tools:'工具执行',answer:'生成中',awaiting:'待回答'};
      const elapsedMs=Number.isFinite(tail._liveElapsedMs)?tail._liveElapsedMs
        :(positive(tail.created_at)?Date.now()-tail.created_at*1000:0);
      liveMsg={phase:labels[phaseKey]||'运行中',phaseKey,liveSec:Math.max(0,Math.round(elapsedMs/1000)),
        tools:(tail.tool_events||[]).length,ttft:positive(tail.stage_metrics?.ttft_ms)||null};
    }
    return { userTok, asstTok, toolTok, activeUsed, ctxLimit, win, pct, totalCost, costKnown, deltaTokens, deltaEstimated, cacheHitPct, liveMsg,
      contextSample:sample, contextSource:snapshot?.source,
      awaitingCompactRefresh, verifiedUsed, verifiedPct, verified:verifiedPct!=null,
      verifiedMsgId:last?.id??null, verifiedSource,
      turns: messages.filter((x) => x.role === 'assistant').length };
  }

  // 上下文圆环周长（对应半径 r=6.5），用于换算 stroke-dasharray 进度弧长。
  const RING_CIRC=40.84;
  function renderContextChip(ctx) {
    const btn=$('contextChipBtn'), used=ctx.activeUsed==null?'占用未知':fmtTokens(ctx.activeUsed), pct=ctx.pct;
    const caps=hudCapsuleSet();
    // 百万级窗口下整数百分比过于粗糙（每 1 万词元才跳 1%），该量级保留 1 位小数；
    // 常规窗口沿用整数百分比，小于 1% 时显示 <1%。
    const wideWindow=positive(ctx.ctxLimit)>=1000000;
    let pctText='';
    if(pct!=null){
      if(pct>0&&pct<1)pctText='<1';
      else if(wideWindow&&pct>0)pctText=pct.toFixed(1);
      else pctText=String(Math.round(pct));
    }
    // 底栏保留已用上下文用量主文案，并在有占比时追加百分比，兼顾既有胶囊单测与紧凑展示。
    $('contextChipText').textContent=pct!=null?`已用 ${used} · ${pctText}%`:`已用 ${used}`;
    // 增量与缓存率只保留在 title 明细中；#contextChipExtra 始终置空隐藏，不在底栏追加尾巴。
    const extras=[];
    if(caps.has('delta') && ctx.deltaTokens)extras.push(`${ctx.deltaTokens>0?'+':'−'}${ctx.deltaEstimated?'~':''}${fmtTokens(Math.abs(ctx.deltaTokens))}`);
    if(caps.has('cache') && ctx.cacheHitPct!=null)extras.push(`缓 ${Math.round(ctx.cacheHitPct)}%`);
    const extraEl=$('contextChipExtra');
    if(extraEl){extraEl.textContent='';extraEl.hidden=true;}
    const level=contextWarningLevel(pct);
    $('contextChipText').classList?.toggle('is-ctx-critical',level==='critical');
    btn.classList.toggle('is-ctx-warn',level==='warn');
    btn.classList.toggle('is-ctx-danger',pct>=85);
    // 圆环进度弧按已用占比更新，未知窗口时归零并标记降级状态类。
    const arc=$('contextWindowArc');
    if(arc&&typeof arc.setAttribute==='function'){
      if(pct!=null){
        const clamped=Math.max(0,Math.min(100,Number(pct)||0));
        const arcLen=clamped<=0?0:Math.max(1.2,Number((clamped*RING_CIRC/100).toFixed(2)));
        arc.setAttribute('stroke-dasharray',`${arcLen} ${RING_CIRC}`);
      }else{
        arc.setAttribute('stroke-dasharray',`0 ${RING_CIRC}`);
      }
    }
    btn.classList?.toggle('is-ctx-unknown',pct==null);
    const detail=[used,pct!=null?fmtWindowTokens(ctx.ctxLimit)+' · '+pctText+'%':''].filter(Boolean).join(' / ')
      +(positive(ctx.win?.theoreticalTokens)>0?`（${ctx.win.label} · 理论容量 ${fmtWindowTokens(ctx.win.theoreticalTokens)}）`:`（${ctx.win.label}）`);
    // 悬停气泡两行动态文案：第二行展示已用与剩余占比，第三行展示 Token 明细。
    let remText='';
    if(pct!=null){
      if(pct>=100)remText='0';
      else if(pct>0&&pct<1)remText='>99';
      else if(wideWindow&&pct>0)remText=Math.max(0,100-pct).toFixed(1);
      else remText=String(Math.max(0,100-Math.round(pct)));
    }
    const tipPctLine=pct!=null?`${pctText}% 已用（剩余 ${remText}%）`:'窗口上限未知';
    const limitStr=positive(ctx.ctxLimit)>0?fmtWindowTokens(ctx.ctxLimit):'';
    let tipTokensLine;
    if(ctx.activeUsed==null)tipTokensLine=limitStr?`占用未知，共 ${limitStr}`:'暂未上报 Token 用量';
    else tipTokensLine=limitStr?`已用 ${used} Tokens，共 ${limitStr}`:`已用 ${used} Tokens`;
    if(btn.dataset){
      btn.dataset.tipPct=tipPctLine;
      btn.dataset.tipTokens=tipTokensLine;
    }
    const tipPctEl=$('contextHoverTipPct');
    if(tipPctEl)tipPctEl.textContent=tipPctLine;
    const tipTokensEl=$('contextHoverTipTokens');
    if(tipTokensEl)tipTokensEl.textContent=tipTokensLine;
    const fullTitle=`${historyPage.before!=null?'已载部分 · ':''}${detail} · ${costLabel(ctx.totalCost,ctx.costKnown)}${extras.length?' · '+extras.join(' · '):''}${level?' · '+contextWarnings[level]+(level==='critical'?' /compact':''):''}`;
    // 悬停气泡激活期间不直接写入原生 title，改存暂存位，避免与自定义气泡双重提示。
    if(btn.dataset?.tipActive==='1'){
      if(btn.dataset)btn.dataset.savedTitle=fullTitle;
    }else{
      btn.title=fullTitle;
    }
    btn.setAttribute?.('aria-label',`${used} / ${pct!=null?fmtWindowTokens(ctx.ctxLimit):'窗口未知'}${pct!=null?' · '+pctText+'%':''}，查看上下文窗口拆解`);
    // 上下文增长时给底栏胶囊一次柔和微亮提示，尊重减少动态效果偏好。
    const lastUsed=Number(state._ctxLastUsed)||0;
    if(lastUsed>0 && ctx.activeUsed>lastUsed){
      btn.classList.toggle('is-ctx-bumped',false);
      void btn.offsetWidth;
      btn.classList.toggle('is-ctx-bumped',true);
      if(typeof clearTimeout==='function')clearTimeout(renderContextChip._bumpTimer);
      if(typeof setTimeout==='function')renderContextChip._bumpTimer=setTimeout(()=>btn.classList.toggle('is-ctx-bumped',false),380);
    }
    state._ctxLastUsed=ctx.activeUsed;
  }

  // 手动关闭记忆：按会话记录关闭时的消息与级别，仅在新消息或升级到 critical 时重新提醒。
  const contextAlertDismissed=new Map();
  // 允许无参调用：未传上下文时按当前消息现算，供运行结束/压缩状态变化时安全刷新。
  function renderContextAlertBanner(ctx = state.messages.length ? computeActiveContextStats() : null){
    const banner=$('contextAlertBanner');
    if(!banner)return;
    const tid=state.activeThreadId;
    const pct=ctx?.verified===true&&Number.isFinite(ctx.verifiedPct)?ctx.verifiedPct:null;
    const level=pct==null?'':pct>=95?'critical':pct>=85?'danger':'';
    // 占比回落到阈值以下时清除关闭记忆，下一次重新高占用仍会精准提醒。
    if(tid&&pct!=null&&pct<85)contextAlertDismissed.delete(tid);
    const dismissed=tid?contextAlertDismissed.get(tid):null;
    const stillDismissed=Boolean(dismissed&&dismissed.msgId===ctx?.verifiedMsgId&&
      !(dismissed.level==='danger'&&level==='critical'));
    const compacting=Boolean(state.compactingThreads?.has?.(tid)||state.activeThread?.compacting);
    const show=Boolean(tid)&&!state.activePcSessionId&&!compacting&&ctx?.verified===true&&level!=='';
    if(!show||stillDismissed){banner.hidden=true;return;}
    // 提示条显示时同步点亮状态圆点：临界用错误色，预警/危险用警告色。
    const dotEl=$('contextAlertDot');
    if(dotEl)dotEl.className='live-dot '+(level==='critical'?'is-err':'is-warn');
    // 出现新一轮消息或级别升级即重新提醒，并让旧的关闭记忆失效。
    if(tid)contextAlertDismissed.delete(tid);
    const supports=Boolean(state.slashCaps?.compact);
    const pctText=pct.toFixed(1);
    const advice=supports?(level==='critical'?'建议立即执行 /compact':'建议执行 /compact'):'建议适时新开会话';
    const text=`${level==='critical'?'上下文已达临界':'上下文已用'} ${fmtTokens(ctx.verifiedUsed)} / ${fmtWindowTokens(ctx.ctxLimit)}（${pctText}%），${advice}`;
    const textEl=$('contextAlertText');
    if(textEl)textEl.textContent=text;
    banner.classList?.toggle?.('is-danger',level==='danger');
    banner.classList?.toggle?.('is-critical',level==='critical');
    const compactBtn=$('contextAlertCompactBtn');
    if(compactBtn){
      if(!supports){
        compactBtn.hidden=true;compactBtn.disabled=true;compactBtn.textContent='执行 /compact';compactBtn.title='';
      }else{
        // 运行中禁用并说明原因，运行结束由 syncComposerActions 立即恢复为可点。
        const reason=compactReason(),running=isConversationRunning();
        compactBtn.hidden=false;
        compactBtn.disabled=Boolean(reason);
        compactBtn.textContent=running&&reason?'结束后可压缩':'执行 /compact';
        compactBtn.title=reason||'';
      }
    }
    banner.hidden=false;
  }

  // 流式阶段仅节流刷新速度与上下文芯片，避免每帧触发整栏控件与托盘重绘。
  let streamMeterTimer = null, streamMeterAt = 0;
  function updateConversationMeters() {
    const caps=hudCapsuleSet();
    const ctx=state.messages.length?computeActiveContextStats():null;
    const speed=latestSpeed(state.messages);
    const speedEl=$('speedChip');
    if (speedEl) {
      const live=ctx?.liveMsg;
      const compactMobile=typeof window!=='undefined'&&((typeof window.matchMedia==='function'&&window.matchMedia('(max-width: 640px)').matches)||(typeof window.innerWidth==='number'&&window.innerWidth<=640));
      const compactSpeed=typeof window!=='undefined'&&((typeof window.matchMedia==='function'&&window.matchMedia('(max-width: 1120px)').matches)||(typeof window.innerWidth==='number'&&window.innerWidth<=1120));
      // 运行中即使还没有正文字符，也必须显示阶段秒表，避免底栏长时间静止。
      const showLive=Boolean(live)&&(caps.has('phase')||caps.has('speed'));
      const showIdle=positive(speed)>0&&caps.has('speed');
      speedEl.hidden=!(showLive||showIdle);
      if(!showLive&&speedEl.lastElementChild?.dataset?.liveHoldKey)releaseLiveWidth(speedEl.lastElementChild,speedEl.lastElementChild.dataset.liveHoldKey);
      if(showLive){
        const liveDur=fmtDuration(live.liveSec*1000);
        let label;
        if(positive(speed)>0&&caps.has('speed'))label=compactSpeed?`${Number(speed).toFixed(1)} tok/s`:`${Number(speed).toFixed(1)} tok/s · ${liveDur}`;
        else if(live.phaseKey==='tools')label=compactMobile?`工具 #${Math.max(1,live.tools)}`:`工具 #${Math.max(1,live.tools)} · ${liveDur}`;
        else label=compactMobile?live.phase:`${live.phase} ${liveDur}`;
        if(speedEl.lastElementChild){
          speedEl.lastElementChild.textContent=label;
          if(compactSpeed){
            if(speedEl.lastElementChild.dataset?.liveHoldKey)releaseLiveWidth(speedEl.lastElementChild,speedEl.lastElementChild.dataset.liveHoldKey);
          }else{
            holdLiveWidth(speedEl.lastElementChild,'speed:'+(state.activePcSessionId||state.activeThreadId||''));
          }
        }
        speedEl.title=`${live.phase} · 已运行 ${fmtZhDuration(live.liveSec*1000,{integerUnderMin:true})}${live.tools?` · 工具 ${live.tools} 步`:''}${live.ttft?` · 首字 ${fmtZhDuration(live.ttft)}`:''}`;
      }else if(showIdle){
        if(speedEl.lastElementChild)speedEl.lastElementChild.textContent=Number(speed).toFixed(1)+' tok/s';
        speedEl.title='最近生成速率';
      }
    }
    const ctxBtn=$('contextChipBtn');
    if (ctxBtn) {
      if (ctx) {
        ctxBtn.hidden = false;
        renderContextChip(ctx);
      } else {
        ctxBtn.hidden = true;
        hideContextHoverTip();
      }
    }
    if(meterMenu){meterMenu.messages=mergeLiveMessages(meterMenu.messages);drawMeter(meterMenu);}
    // 底栏刷新与高占用提示条共用同一次实报统计，避免两处口径漂移。
    renderContextAlertBanner(ctx);
  }
  function syncStreamingMeters(force = false) {
    const now = performance.now ? performance.now() : Date.now();
    if (force || now - streamMeterAt >= 360) {
      if (streamMeterTimer) { clearTimeout(streamMeterTimer); streamMeterTimer = null; }
      streamMeterAt = now;
      updateConversationMeters();
      return;
    }
    if (!streamMeterTimer) {
      streamMeterTimer = setTimeout(() => {
        streamMeterTimer = null;
        streamMeterAt = performance.now ? performance.now() : Date.now();
        updateConversationMeters();
      }, 360 - (now - streamMeterAt));
    }
  }

  // 本机会话处于模式 A 时，发送会转为云端接力；模式 B 仍走本机真机执行。
  function isActivePcModeA() {
    return Boolean(state.activePcSessionId && state.pcTargetMode !== 'B');
  }

  // 读取当前激活的本机会话对象，优先使用完整详情，缺失时回退侧栏列表行。
  function activePcSessionForHint() {
    if (!state.activePcSessionId) return null;
    if (state.activePcSession && state.activePcSession.id === state.activePcSessionId) return state.activePcSession;
    return (state.pcSessions || []).find(row => row && row.id === state.activePcSessionId) || state.activePcSession || null;
  }

  // 提取用于紧凑展示的引用文件名，仅展示末尾名称，避免在提示条暴露本机绝对路径。
  function handoffRefDisplayName(item) {
    if (typeof item === 'string') return item.trim().split(/[\\/]/).filter(Boolean).pop() || '';
    if (!item || typeof item !== 'object') return '';
    const raw = String(item.path || item.name || '').trim();
    return raw ? (raw.split(/[\\/]/).filter(Boolean).pop() || raw) : '';
  }

  // 更新本机会话转云端文件提示条：仅模式 A 显示，如实区分已随行文本产物与未上云引用原文件。
  function updatePcHandoffFileHint() {
    const el = $('pcHandoffFileHint');
    if (!el) return;
    if (!isActivePcModeA()) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    const session = activePcSessionForHint();
    const meta = Array.isArray(session?.artifacts_meta) ? session.artifacts_meta : [];
    const rawCount = Number(session?.artifact_count);
    const artifactCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : meta.length;
    const referenced = Array.isArray(session?.referenced_files) ? session.referenced_files : [];
    const names = [];
    for (const item of referenced) {
      const name = handoffRefDisplayName(item);
      if (name && !names.includes(name)) names.push(name);
    }
    if (!artifactCount && !names.length) {
      el.textContent = '转云端继续时不会自动上传本机工作区文件，如需核对原文可点左下角附件按需添加';
      el.hidden = false;
      return;
    }
    const shown = names.slice(0, 4);
    const quoted = shown.length ? `（曾引用：${shown.join('、')}${names.length > 1 ? ' 等' : ''}）` : '';
    const prefix = artifactCount > 0 ? `已随行 ${artifactCount} 份会话文本产物；` : '未随行会话文本产物；';
    el.textContent = `${prefix}本机原文件未上云${quoted}，如需核对原文可点附件手动添加`;
    el.hidden = false;
  }

  // 同步模式 A 的附件入口与提示条；模式 B 隐藏附件入口并在存在待发附件时给出提醒。
  function syncPcHandoffAttachUI() {
    const pcModeA = isActivePcModeA();
    const attachBtn = $('attachBtn');
    if (attachBtn) {
      attachBtn.hidden = Boolean(state.activePcSessionId) && !pcModeA;
      const title = pcModeA ? '按需附带转云端所需文件（≤200 MiB）' : '添加附件或粘贴图片';
      attachBtn.title = title;
      attachBtn.setAttribute?.('aria-label', title);
    }
    if (typeof syncPcModeBFileWarning === 'function') syncPcModeBFileWarning();
    updatePcHandoffFileHint();
    // 会话激活或切换时同步本机接力文件区（含随行文档、引用文件与后台静默刷新）。
    if (typeof syncThreadLocalFilesUI === 'function') {
      syncThreadLocalFilesUI(state.activePcSessionId ? '' : (state.currentThreadId || state.activeThreadId || ''));
    }
  }

  function syncControlsUI() {
    // 会话已切到非空态时立即清除空首屏让位状态，避免残留位移或隐藏欢迎标题。
    if (typeof resetEmptyStagePopoverShift === 'function' && !$('mainStage')?.classList?.contains?.('is-empty')) {
      resetEmptyStagePopoverShift();
    }
    syncThreadHeaderTitle();
    normalizeEffort();
    syncPcHandoffAttachUI();
    if (state.engines.length && !isCoworkEngine(state.selectedEngine) && !nativeCliEngines().some(row => row.id === state.selectedEngine))
      restoreComposerChoice(state.selectedEngine,state.selectedModel,state.selectedEffort);
    const spec = state.selectedAccountMode==='fixed' && state.selectedAccount ? subagentAccountSpec(state.selectedEngine,state.selectedAccount) : getEngineSpec(state.selectedEngine);
    const chipIc = $('modelChipIcon');
    if (chipIc && chipIc.dataset?.icEngine !== state.selectedEngine) {
      chipIc.innerHTML = iconForEngine(state.selectedEngine);
      if (chipIc.dataset) chipIc.dataset.icEngine = state.selectedEngine;
    }

    const engine = state.selectedEngine, account = state.selectedAccountMode==='fixed'?state.selectedAccount:engineGroup(engine).active;
    const bound = gatewayAccountBinding(engine,account);
    const effModel = state.selectedModel || (bound ? spec.default_model : '');
    const found=spec?.preset_models?.find(model=>model.id===effModel);
    const level=(engineStripsDepth(engine) && effModel?.match(depthSuffix)?.[1]?.toLowerCase()) || state.selectedEffort;
    const isWorkbuddySelection=engine==='workbuddy' || engine==='workbuddy_intl';
    const modelBase=isWorkbuddySelection && String(effModel||'').trim()
      ? String(effModel).trim()
      : cleanModelName(found?.label||effModel||cleanEngineTitle(engine)).replace(level && engineStripsDepth(engine)?depthSuffix:/$^/,'');
    const modelLabel=modelBase+modelRateSuffix(engine,found || (isWorkbuddySelection && effModel ? {id:effModel} : null));
    const accountLabel=bound ? cleanEngineTitle(engine)+' · '+accountName(engine,account) : '';
    $('modelChipLabel').textContent=accountLabel || modelLabel;
    $('modelChipDepth').textContent=depthName(level);$('modelChipDepth').hidden=!level;
    const modelTitle=[accountLabel,modelLabel].filter(Boolean).join(' · ');
    // 委派模式下把实际执行子代理的摘要并入悬浮提示，aria-label 仍保持纯模型名。
    let modelBtnTitle=modelTitle;
    if(state.permissionMode==='delegate' && typeof subagentShortSummary==='function')modelBtnTitle=`${modelTitle} · 主审子做 → ${subagentShortSummary()}`;
    $('modelChipBtn').title=modelBtnTitle;
    $('modelChipBtn').setAttribute('aria-label',modelTitle);

    // 手机顶栏极简模型入口：同步紧凑短名、引擎圆点与当前模型+模式提示。
    const mobileModelBtn=$('mobileTopModelBtn'),mobileModelLabel=$('mobileTopModelLabel'),mobileModelDot=$('mobileTopModelDot');
    if(mobileModelLabel){
      const rawLabel=accountLabel || modelLabel || cleanEngineTitle(state.selectedEngine) || '模型';
      const compactLabel=rawLabel.length>12?rawLabel.slice(0,11).trimEnd()+'…':rawLabel;
      mobileModelLabel.textContent=compactLabel;
    }
    if(mobileModelDot){
      const dotClass=chipIc?.className || 'provider-dot';
      const dotHtml=chipIc?.innerHTML || (typeof iconForEngine==='function'?iconForEngine(state.selectedEngine):'');
      if(mobileModelDot.className!==dotClass) mobileModelDot.className=dotClass;
      if(mobileModelDot.innerHTML!==dotHtml) mobileModelDot.innerHTML=dotHtml;
      if(chipIc?.dataset?.icEngine && mobileModelDot.dataset) mobileModelDot.dataset.icEngine=chipIc.dataset.icEngine;
    }
    if(mobileModelBtn){
      const modeLabel=typeof modeLabels!=='undefined'?(modeLabels[state.permissionMode]||state.permissionMode||''):({auto:'读写执行',plan:'只读规划',delegate:'主审子做'}[state.permissionMode]||state.permissionMode||'');
      const mobileTitle=`当前模型：${modelTitle}${modeLabel?` · 模式：${modeLabel}`:''}`;
      mobileModelBtn.title=mobileTitle;
      mobileModelBtn.setAttribute('aria-label',mobileTitle);
    }

    const exitInfo = typeof resolveEffectiveExitInfo === 'function'
      ? resolveEffectiveExitInfo()
      : { exit: resolveEffectiveExit(), name: '', shortName: '', reason: '' };
    const effExit = exitInfo?.exit || null;
    if (effExit || exitInfo?.id) {
      const pr = effExit?.probe || {};
      $('exitChipDot').className = typeof exitProbeDotClass === 'function' ? exitProbeDotClass(effExit) : 'live-dot';
      const shortName = exitInfo?.shortName || (effExit && typeof exitDisplayShortName === 'function' ? exitDisplayShortName(effExit) : (effExit?.short_name || exitInfo?.id || ''));
      const autoSelected = !state.selectedExit || state.selectedExit === 'auto';
      const autoLabel='智能';
      const sameLabel=String(shortName||'').trim().toLowerCase()===autoLabel;
      $('exitChipLabel').textContent = autoSelected && shortName && !sameLabel ? `${autoLabel} · ${shortName}` : (shortName || (autoSelected ? autoLabel : ''));
      const titleParts = [exitInfo?.name || effExit?.name || shortName, pr.ip ? `(${pr.ip})` : '', exitInfo?.reason ? `· ${exitInfo.reason}` : ''].filter(Boolean);
      $('exitChipBtn').title = titleParts.join(' ');
    }
    if (typeof syncModelPopoverEgress === 'function') syncModelPopoverEgress();

    syncModeChip();

    const curWs = state.workspaces.find((w) => w.path === state.workspaceDir) || state.workspaces[0];
    if (curWs) {
      state.workspaceDir = curWs.path;
      $('workspaceName').textContent = workspaceDisplayName(curWs.name);
    }
    refreshSlashDirectory();
    scheduleDiff();

    if (spec && !spec.logged_in) {
      $('quickAuthBanner').hidden = false;
      $('quickAuthChipText').textContent = `${cleanEngineTitle(spec.id)} 尚未完成授权或密钥配置`;
    } else {
      $('quickAuthBanner').hidden = true;
    }

    updateConversationMeters();

    const lastAsst = state.messages.findLast((m) => m.role === 'assistant' && m.engine);
    if (lastAsst && lastAsst.engine !== state.selectedEngine) {
      $('handoffHint').hidden = false;
      $('handoffHintText').textContent = `已切至 ${cleanEngineTitle(state.selectedEngine)} / 发送时自动接力前序 ${cleanEngineTitle(lastAsst.engine)} 上下文`;
    } else {
      $('handoffHint').hidden = true;
    }

    const ptyEx = state.exits.find((x) => x.id === state.ptyExitId);
    if (ptyEx) $('ptyExitLabel').textContent = typeof exitDisplayShortName === 'function' ? exitDisplayShortName(ptyEx) : ptyEx.short_name;
    const thinkingDisplay = state.uiPrefs.thinking_display || (state.uiPrefs.hide_thinking ? 'hidden' : 'auto');
    if ($('chatStream')) {
      $('chatStream').classList.toggle('is-hide-thinking', thinkingDisplay === 'hidden');
      $('chatStream').dataset.thinkingDisplay = thinkingDisplay;
    }
    // 切换/刷新当前会话时同步渲染零耗等待接力横条（无接力或本机会话时自动清理）。
    renderWaitRelayBanner();
    syncSideFilterUI();
    renderQuoteTray();
    syncPcStatusUI();
    // 本机状态同步可能把模式 B 回退为模式 A，收尾再同步一次附件入口与提示条。
    syncPcHandoffAttachUI();
    syncCoworkThread();
  }

  let coworkThreadLoaded = null;
  function syncCoworkThread() {
    const threadId = state.activeThreadId || null;
    if (threadId === coworkThreadLoaded) {
      if (typeof syncCoworkChip === 'function') syncCoworkChip();
      return;
    }
    coworkThreadLoaded = threadId;
    if (!threadId || typeof loadCoworkState !== 'function') {
      if (typeof syncCoworkChip === 'function') syncCoworkChip();
      return;
    }
    void loadCoworkState().then(() => {
      if (threadId === state.activeThreadId && typeof syncCoworkChip === 'function') syncCoworkChip();
    });
  }

  function primaryPcHost() {
    return (state.pcHosts || [])[0] || null;
  }

  function basenamePath(p) {
    const clean = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (!clean) return '';
    const parts = clean.split('/');
    return parts[parts.length - 1] || clean;
  }

  function syncPcStatusUI() {
    const cloudCnt = $('cloudThreadCount');
    if (cloudCnt) cloudCnt.textContent = String(state.threads.filter(t => !isThreadArchived(t.id)).length);
    const pcCnt = $('pcSessionCount');
    const host = primaryPcHost();
    const totalPc = state.pcSessionCount ?? host?.session_count ?? state.pcSessions.length;
    if (pcCnt) pcCnt.textContent = String(totalPc);

    const sideDot = $('pcSideDot');
    const topDot = $('topPcDot');
    const topLbl = $('topPcLabel');
    const topBtn = $('topPcModeBtn');
    const isOnline = Boolean(host && host.online);
    const isModeB = Boolean(host && host.mode === 'B' && host.ws_connected);

    const topCombo = $('topPcCombo');
    if (topCombo) topCombo.hidden = !(state.sideScope === 'pc' || state.activePcSession || state.activePcSessionId || isModeB);

    const dotCls = isModeB ? 'live-dot is-ok' : (isOnline ? 'live-dot is-ok' : 'live-dot');
    if (sideDot) sideDot.className = dotCls;
    if (topDot) topDot.className = dotCls;
    if (topBtn) topBtn.classList.toggle('is-mode-b', isModeB);
    if (topLbl) topLbl.textContent=isModeB?'本机 B':'本机 A';
    if (topBtn) topBtn.title=!host?'尚未绑定电脑':isModeB?'本机 B · 已解锁真机执行':isOnline?'本机 A · 在线只读同步':'本机 A · 离线，可读取缓存';

    if ($('scopeCloudTab')) $('scopeCloudTab').classList.toggle('is-active', state.sideScope === 'cloud');
    if ($('scopePcTab')) $('scopePcTab').classList.toggle('is-active', state.sideScope === 'pc');
    if ($('historySearchBtn')) $('historySearchBtn').hidden=!state.threadHistoryEnabled || state.sideScope==='pc';
    if ($('pcFilterBox')) $('pcFilterBox').hidden = state.sideScope !== 'pc';

    const bar = $('pcSessionBar');
    if (!bar) return;
    if (!state.activePcSession) {
      bar.hidden = true;
      syncComposerActions();
      return;
    }
    bar.hidden = false;
    const s = state.activePcSession;
    $('pcsOriginBadge').textContent = `💻 本机 ${cleanEngineTitle(s.engine)}`;
    $('pcsWorkspaceLabel').textContent = s.workspace_dir || '';
    $('pcsWorkspaceLabel').title = s.workspace_dir || '';

    const jumpBtn = $('pcsJumpThreadBtn');
    if (jumpBtn) {
      jumpBtn.hidden = !s.imported_thread_id;
      jumpBtn.dataset.jumpTid = s.imported_thread_id || '';
    }

    if (state.pcTargetMode === 'B' && !isModeB) {
      state.pcTargetMode = 'A';
    }
    const btnA = $('pcsModeABtn');
    const btnB = $('pcsModeBBtn');
    const lockBtn = $('pcsLockABtn');
    const pcRunning = Boolean(s.running || state.messages.some((m) => m.status === 'streaming'));
    const handingOff = Boolean(state.pcHandoffInFlight);
    btnA.disabled = handingOff;
    btnA.classList.toggle('is-active', state.pcTargetMode === 'A' || handingOff);
    btnA.textContent = handingOff
      ? '正在转入云端…'
      : (pcRunning ? '立即转云端继续 (A)' : '立即云端接力 (A)');
    btnA.title = pcRunning
      ? '立即停止本机运行并转至甲骨文云端接着执行'
      : '立即导入当前本机会话并跳转云端（若末尾为未回复消息将自动接着跑）';
    btnB.classList.toggle('is-mode-b', true);
    btnB.classList.toggle('is-active', state.pcTargetMode === 'B');
    btnB.textContent = isModeB
      ? `💻 本机执行中 (B)`
      : (isOnline ? '💻 解锁本机执行 (B)' : '💻 本机离线 (仅云端 A)');
    if (lockBtn) lockBtn.hidden = !isModeB;

    syncComposerActions(); renderQueueTray();
  }

  function workspaceDisplayName(name) {
    return name === '全能运维管家 (三机联动)' ? '全能运维管家 (四机联动)' : name;
  }

  function workspaceLabelForPath(p) {
    const np = normWsPath(p);
    const hit = (state.workspaces || []).find((w) => normWsPath(w.path) === np);
    if (hit && hit.name) return workspaceDisplayName(hit.name);
    return basenamePath(np) || np;
  }

  const visiblePage=()=>typeof document==='undefined'||document.visibilityState==='visible';
  function isFolderUnreadDone(item, pc = false) {
    return Boolean(item) && !item.running && unreadOf(item, pc) === 1 && !isUnsuccessful(item) && (pc || !isInterruptedInboxThread(item));
  }
  function rowSubBadgeFlags(subHtml) {
    const text = String(subHtml || '');
    return {
      live: /run-live-pill|done-unread-pill|err-unread-pill/.test(text),
      subBadge: /wr-badge|wr-bell-wrap/.test(text),
    };
  }
  function clearRowUnread(id,pc=false,wasFolderUnreadDone){
    syncQuickFilters();
    const box=$('threadList');if(!box?.childElementCount)return;
    const row=box.querySelector(`[${pc?'data-pcsid':'data-tid'}="${CSS.escape(String(id))}"]`);
    const item=(pc?state.pcSessions:state.threads).find(item=>item.id===id);
    if(wasFolderUnreadDone===undefined)wasFolderUnreadDone=isFolderUnreadDone(item,pc);
    const stateNode=row?.querySelector('.thread-state-ic');
    if(stateNode)stateNode.outerHTML=item?rowState(item,pc):'';
    const sub=row?.querySelector('.thread-row-sub');
    if(sub&&item){
      const subHtml=rowSub(item,pc);
      sub.outerHTML=subHtml;
      if(row?.classList){
        const flags=rowSubBadgeFlags(subHtml);
        row.classList.toggle('has-live-badge',flags.live);
        row.classList.toggle('has-sub-badge',flags.subBadge);
      }
    }
    const folder = row || (item && box.querySelector(`[data-toggle-folder="${CSS.escape(threadFolderKey(item, pc))}"]`));
    const badge=folder?.closest('.folder-group')?.querySelector('.folder-unread-badge');
    if(wasFolderUnreadDone&&badge){const count=Number(badge.textContent.replace(/\D/g,''))-1;if(count>0)badge.textContent='✓ '+count;else badge.remove();}
  }
  function clearThreadUnread(thread) {
    if (!thread?.unread_done) return false;
    const wasFolderUnreadDone=isFolderUnreadDone(thread);
    rememberDoneRead(thread);
    thread.unread_done = 0;
    clearRowUnread(thread.id,false,wasFolderUnreadDone);
    // 刷新时侧栏会先画本地快照，避免旧快照短暂恢复已读绿标。
    try {
      const key = 'tailai:shell:v17', shell = JSON.parse(localStorage.getItem(key) || 'null');
      const cached = shell?.threads?.find(item => item.id === thread.id);
      if (cached?.unread_done) {
        cached.unread_done = 0;
        localStorage.setItem(key, JSON.stringify(shell));
      }
    } catch (_) {}
    return true;
  }
  function markThreadRead(id, options = {}) {
    // 透传保留任务卡片选项，避免自动已读把右上角刚弹出的完成卡片秒缩回去。
    closeSystemNotificationsForTarget('cloud', id, options);
    if (!clearThreadUnread(state.threads.find(item=>item.id===id))) return;
    apiFetch('/api/threads/'+encodeURIComponent(id)+'/read',{method:'POST',body:'{}',silent:true}).catch(()=>{});
  }
  function clearPcSessionUnread(id) {
    closeSystemNotificationsForTarget('pc', id);
    if (!state.pcUnreadDone.has(id)) return;
    const item=state.pcSessions.find(item => item.id === id),wasFolderUnreadDone=isFolderUnreadDone(item,true);
    rememberDoneRead(item, true);
    state.pcUnreadDone.delete(id);
    clearRowUnread(id, true,wasFolderUnreadDone);
  }

  function activeConversationTitle() {
    if (state.activePcSessionId) {
      const session = state.activePcSession?.id === state.activePcSessionId ? state.activePcSession
        : state.pcSessions.find(row => row.id === state.activePcSessionId);
      return cleanSessionTitle(session?.title || session?.name || state.activeThread?.title, '未命名会话', { titleSource: session?.title_source ?? state.activeThread?.title_source });
    }
    const thread = state.activeThread?.id === state.activeThreadId ? state.activeThread
      : state.threads.find(row => row.id === state.activeThreadId);
    return cleanSessionTitle(thread?.title, '未命名会话', { titleSource: thread?.title_source });
  }

  function syncDocumentTitle() {
    if (typeof document === 'undefined') return;
    // 空白画布与无标题会话都有明确语义，绝不把内部 thread_id 当作标题暴露。
    const blank = !state.activeThreadId && !state.activePcSessionId;
    document.title = blank ? '新对话 · CrewDeck' : activeConversationTitle() + ' · CrewDeck';
  }

  // IM 来源只展示通道类型与用户可见实例名，绝不读取 peer/chat ID。
  const threadImChannelMeta = {
    wechat: { label: '微信', icon: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 4.5C5.9 4.5 3 7 3 10.1c0 1.8 1 3.4 2.5 4.4L4.8 17l2.6-1.3c.7.2 1.4.3 2.1.3"/><path d="M15.2 9.5c-3.2 0-5.8 2.2-5.8 4.9 0 2.7 2.6 4.9 5.8 4.9.7 0 1.4-.1 2-.3l2.3 1.1-.6-2.1c1.3-.9 2.1-2.2 2.1-3.6 0-2.7-2.6-4.9-5.8-4.9Z"/></svg>' },
    feishu: { label: '飞书', icon: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5 19.5 11 11 14.2 4 5.5Z"/><path d="M11 14.2 19.5 11 13.8 19.5 11 14.2Z"/><path d="M4 13.5 9.2 15.8 7 19.5 4 13.5Z"/></svg>' },
    telegram: { label: 'Telegram', icon: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M21 4.5 3.5 11.4l6.2 2.2L19 7l-6.7 8.4-.3 4.1 3.1-2.8 3.9 2.8L21 4.5Z"/></svg>' },
  };
  function formatThreadImSourceBadge(thread, { compact = false } = {}) {
    const source = thread?.im_source;
    if (!source || typeof source !== 'object' || Array.isArray(source)) return '';
    const channel = String(source.channel || '').trim().toLowerCase();
    if (!channel) return '';
    const meta = threadImChannelMeta[channel] || { label: 'IM', icon: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4V5Z"/></svg>' };
    const instanceName = typeof source.instance_name === 'string' ? source.instance_name.trim() : '';
    const label = instanceName ? `${meta.label} · ${instanceName}` : meta.label;
    return `<span class="thread-im-source-badge${compact ? ' is-compact' : ''}" style="min-width:0" title="${escapeHtml(label)}"><span class="thread-im-source-icon" aria-hidden="true">${meta.icon}</span><span class="thread-im-source-label">${escapeHtml(label)}</span></span>`;
  }
  function renderThreadImSourceControls(thread) {
    if (!formatThreadImSourceBadge(thread) || !thread?.id) return '';
    return `<span class="thread-im-source-controls" style="min-width:0">${formatThreadImSourceBadge(thread)}<button type="button" class="thread-im-unbind" data-action="unbind-thread-im" data-thread-id="${escapeHtml(thread.id)}" title="解除该对话的通道绑定" aria-label="解除该对话的通道绑定">解绑通道</button></span>`;
  }
  async function unbindThreadImSource(threadId) {
    const id = String(threadId ?? '');
    if (!id) return;
    try {
      await apiFetch(`/api/threads/${encodeURIComponent(id)}/im-binding`, { method: 'DELETE', silent: true });
      const clearSource = thread => { if (thread && String(thread.id) === id) thread.im_source = null; };
      for (const thread of state.threads || []) clearSource(thread);
      clearSource(state.activeThread);
      for (const key of detailCache?.keys?.() || []) {
        if (key === '/api/threads/' + encodeURIComponent(id)) clearSource(detailCache.get(key)?.thread);
      }
      renderThreads(new Set([id]));
      if (String(state.activeThreadId) === id) syncThreadHeaderTitle();
      showToast('已解除该对话的通道绑定');
    } catch (err) {
      showToast(err.message || '解除通道绑定失败');
    }
  }

  function syncThreadHeaderTitle() {
    syncDocumentTitle();
    const blank = !state.activeThreadId && !state.activePcSessionId;
    const title = blank ? '' : activeConversationTitle();
    let label = $('activeThreadTitle');
    if (!title) {
      if (label) label.hidden = true;
      $('activeThreadImSource')?.remove();
      if (typeof syncHeaderQuestionTrigger === 'function') syncHeaderQuestionTrigger();
      return;
    }
    if (!label) {
      label = document.createElement('span');
      label.id = 'activeThreadTitle';
      $('workspaceBtn').after(label);
    }
    label.hidden = false;
    if (label.title !== title) label.textContent = label.title = title;
    let sourceControls = $('activeThreadImSource');
    const thread = state.activeThread?.id === state.activeThreadId ? state.activeThread
      : state.threads.find(row => String(row.id) === String(state.activeThreadId));
    const sourceHtml = !state.activePcSessionId ? renderThreadImSourceControls(thread) : '';
    if (!sourceHtml) {
      sourceControls?.remove();
    } else if (!sourceControls) {
      sourceControls = document.createElement('span');
      sourceControls.id = 'activeThreadImSource';
      sourceControls.className = 'fh-im-source';
      label.after(sourceControls);
      sourceControls.innerHTML = sourceHtml;
    } else if (sourceControls.innerHTML !== sourceHtml) {
      sourceControls.innerHTML = sourceHtml;
    }
    if (typeof syncHeaderQuestionTrigger === 'function') syncHeaderQuestionTrigger();
  }

  function applyUpdatedThreadTitle(thread) {
    if (!thread?.id || typeof thread.title !== 'string') return;
    const {id, title} = thread;
    const patch = {title};
    if (typeof thread.title_source === 'string') patch.title_source = thread.title_source;
    const row = state.threads.find(item => item.id === id);
    if (row) Object.assign(row, patch);
    else state.threads.unshift({...thread});
    const cached = detailCache.get('/api/threads/' + encodeURIComponent(id));
    if (cached?.thread) Object.assign(cached.thread, patch);
    if (state.activeThreadId === id && !state.activePcSessionId) {
      if (state.activeThread) Object.assign(state.activeThread, patch);
      syncThreadHeaderTitle();
    }
    const element = $('threadList').querySelector(`[data-tid="${CSS.escape(id)}"]`);
    if (element) {
      const display = cleanSessionTitle(title, '未命名会话', { titleSource: thread?.title_source || row?.title_source });
      element.title = display;
      const titleNode = element.querySelector('[data-thread-title-text]');
      if (titleNode) titleNode.textContent = display;
    } else if (!row && state.sideScope === 'cloud') renderThreads(new Set([id]));
    if ($('historyRegenTitle')?.closest('[data-title-thread]')?.dataset.titleThread === id) $('sheetTitle').textContent = title;
    // 标题是跨视图共享数据：看板、引用芯片、概览、收件箱和分支同步失效重绘。
    window.MultiChatBoard?.refreshThreadTitle?.(id);
    for (const quote of state.quotes) if (quote.threadId === id) quote.title = title;
    renderQuoteTray();
    const remote = inboxRemote?.get(id);
    if (remote) { remote.title = title; if (!$('sheetOverlay')?.hidden && $('inboxPanel')) paintInbox(false); }
    refreshOverview();
    if (side?.thread?.id === id) {
      side.thread.title = title;
      const branchTitle = $('branchTitle');
      if (branchTitle) branchTitle.textContent = title;
    }
  }

  const titleApiModels = ['gpt-6-luna','gpt-5.6-luna','gpt-5.4-nano','gpt-4.1-nano','gpt-4o-mini','gpt-5.4-mini'];
  const titleCliModels = {
    workbuddy: ['hy4flash-free','hy4flash','glm-5.3-flash','deepseek-v4.1-flash'],
    workbuddy_intl: ['deepseek-v4.1-flash','hy3','glm-5.3-flash','gpt-5.6-luna'],
    agy: ['gemini-2.5-flash','gemini-helium-low','gemini-4-hydrogen-low','gemini-4-carbon-low']
  };
  // 优先按站点标识判断；旧版未下发 site 时，仅凭国际站模型目录兜底。
  function isWorkbuddyInternational(engine) {
    if (engine?.site) return engine.site === 'International';
    const catalog = engine?.preset_models;
    if (!Array.isArray(catalog) || catalog.some(model => model?.id === 'hy4flash-free')) return false;
    return catalog.some(model => model?.id === 'gpt-6-astra' || model?.id === 'gpt-5.6-luna');
  }
  // 国际站使用独立推荐目录，避免把国内站免费模型带入标题配置。
  function titleCliRecommendedModels(engineId) {
    if (engineIsWorkbuddyIntl(engineId) || (engineId === 'workbuddy' && isWorkbuddyInternational(state.engines.find(engine => engine.id === engineId)))) {
      return ['deepseek-v4.1-flash','hy3','glm-5.3-flash','gpt-5.6-luna'];
    }
    if (engineId === 'agy') {
      const base = titleCliModels.agy;
      const engine = state.engines.find(item => item.id === 'agy');
      // 兼容字符串与 {id} 对象两种目录格式，过滤空项。
      const catalog = (engine?.preset_models || [])
        .map(item => typeof item === 'string' ? item : item?.id)
        .filter(Boolean);
      if (!catalog.length) return base;
      const isLight = id => /(?:^|[-_])(?:low|flash|mini|lite)(?:$|[-_])/i.test(id);
      // 推荐列表中真实存在于目录的轻量模型优先排前，其余推荐项按原顺序跟随。
      const matched = base.filter(id => catalog.includes(id) && isLight(id));
      if (matched.length) return [...matched, ...base.filter(id => !matched.includes(id))];
      // 推荐项都不在目录中时，退回目录中的轻量项；目录也无轻量项则保留原列表。
      const light = catalog.filter(isLight);
      return light.length ? [...light, ...base] : base;
    }
    return titleCliModels[engineId];
  }
  // 兜底的本机标题模型（旧后端未下发 local_title_models 时保持原有行为）。
  const titleLocalModels = [
    ["lfm25-q8_0", "LFM2.5-350M · 极速档"],
    ["qwen35-q4_0", "Qwen3.5-0.8B · 稳准档"],
  ];
  // 动态读取后端下发的本机标题模型 [{id, name}]，为空时回退内置两项。
  function titleLocalModelsList() {
    const configured = Array.isArray(state.localTitleModels) ? state.localTitleModels : [];
    const rows = configured
      .filter(item => item && typeof item.id === 'string' && item.id)
      .map(item => [item.id, item.name ? String(item.name) : item.id]);
    return rows.length ? rows : titleLocalModels;
  }
  function titleLocalModelLabel(model) {
    return titleLocalModelsList().find(([id]) => id === model)?.[1] || model;
  }
  function titleProviderRank(provider) {
    if (provider.name?.trim().toLowerCase() === 'example' || /^https?:\/\/api\.example\.com(?:[:/]|$)/i.test(provider.base_url)) return 0;
    return provider.id === 'custom_openai_official' ? 1 : 2;
  }
  // 用户显式配置 auto_title_priority 时按列表顺序排，未匹配的渠道排在末尾并保持原顺序。
  function titlePriorityRank(priority) {
    return provider => {
      const id = String(provider.id || '').toLowerCase();
      const name = String(provider.name || '').trim().toLowerCase();
      for (let index = 0; index < priority.length; index++) {
        const key = priority[index].trim().toLowerCase();
        if (key && (key === id || key === name)) return index;
      }
      return priority.length;
    };
  }
  function titleSummaryEngineOptions() {
    const providers = state.customProviders.filter(p => p.has_key && isLegacyProvider(p.id));
    const priority = Array.isArray(state.uiPrefs.auto_title_priority)
      ? state.uiPrefs.auto_title_priority.filter(key => typeof key === 'string' && key.trim())
      : [];
    const rank = priority.length ? titlePriorityRank(priority) : titleProviderRank;
    const options = [['', '自动优先 · 按已配置渠道回退'],
      ...providers.sort((a,b) => rank(a) - rank(b)).map(p => [p.id, p.name])];
    for (const [id, label] of [['workbuddy','WorkBuddy 国内 · 零积分可选'], ['workbuddy_intl','WorkBuddy 国际 · 积分 / 0× 限免'], ['agy','Antigravity · 共用 Gemini 额度']]) {
      if (state.engines.some(engine => engine.id === id && engine.logged_in)) options.push([id, label]);
    }
    options.push(['local', '本机模型 · 免费离线']);
    return options;
  }
  function titleSummaryModelOptions(engineId, savedModel = state.uiPrefs.auto_title_model) {
    const provider = state.customProviders.find(p => p.id === engineId && p.has_key);
    let models;
    if (engineId === 'local') {
      const localModels = titleLocalModelsList();
      const options = [['','使用渠道推荐模型'], ...localModels];
      if (savedModel && !localModels.some(([id]) => id === savedModel)) options.push([savedModel, savedModel]);
      return options;
    } else if (titleCliModels[engineId]) {
      const engine = state.engines.find(e => e.id === engineId);
      const catalog = engine?.preset_models || [];
      models = [...titleCliRecommendedModels(engineId), ...catalog.map(m => m.id)];
      // 清理目录可能残留的国内站模型，不改变用户已保存的历史选择。
      if (engineIsWorkbuddyIntl(engineId) || (engineId === 'workbuddy' && isWorkbuddyInternational(engine))) {
        models = models.filter(id => id !== 'hy4flash-free' && id !== 'hy4flash');
      }
    } else if (engineId) {
      const catalog = [...(provider?.models || []), provider?.default_model].filter(Boolean);
      models = [...titleApiModels.filter(id => catalog.includes(id)), ...catalog];
    } else {
      const available = new Set(state.customProviders.filter(p => p.has_key && isLegacyProvider(p.id))
        .flatMap(p => [...(p.models || []), p.default_model]));
      models = titleApiModels.filter(id => id !== 'gpt-4.1-nano' && available.has(id));
    }
    const ids = new Set(models.filter(id => id && !/^gpt-image-/i.test(id)));
    if (savedModel) ids.add(savedModel);
    return [['','使用渠道推荐模型'], ...[...ids].map(id => [id, id +
      (id === 'gpt-6-luna' ? ' · 推荐 · 极低价' : id === 'hy4flash-free' ? ' · 0× 免费' : '')])];
  }

  function isHeavyTitleModel(engine, model) {
    const id = String(model || '').toLowerCase();
    if (!id) return false;
    // 高思考强度与慢速旗舰模型不适合 25 秒超时的后台标题任务。
    return /xhigh|max|opus|gpt-6\.2|hydrogen|neon|carbon/i.test(id)
      || (engine === 'agy' && /(?:^|[-_])(?:high|max)(?:$|[-_])/i.test(id));
  }

  function recommendedTitleModel(engine = state.uiPrefs.auto_title_engine) {
    if (engine === 'agy') {
      const recommended = titleCliRecommendedModels('agy') || [];
      // 优先读取当前 AGY 引擎实际下发的模型目录，避免推荐目录中已下线的旧模型。
      const catalog = (state.engines.find(item => item.id === 'agy')?.preset_models || [])
        .map(item => typeof item === 'string' ? item : item?.id)
        .filter(Boolean);
      if (catalog.length) {
        const matched = recommended.filter(id => catalog.includes(id));
        if (matched.length) return matched[0];
        // 推荐项都不在目录中时，退回目录里的轻量模型或原列表首项。
        return catalog.find(id => /(?:^|[-_])(?:low|flash|mini|lite)(?:$|[-_])/i.test(id))
          || catalog[0]
          || recommended[0]
          || 'gemini-2.5-flash';
      }
      return recommended[0] || 'gemini-2.5-flash';
    }
    if (engine === 'local') return titleLocalModelsList()[0]?.[0] || '';
    if (titleCliModels[engine]) return titleCliRecommendedModels(engine)?.[0] || '';
    const provider = state.customProviders.find(item => item.id === engine && item.has_key);
    const catalog = [...(provider?.models || []), provider?.default_model || '']
      .filter(id => id && !/^gpt-image-/i.test(id));
    return ['gpt-5.4-nano', 'gpt-6-luna', 'gpt-4.1-nano', 'gpt-4o-mini']
      .find(id => catalog.includes(id)) || titleSummaryModelOptions(engine, '')[1]?.[0] || '';
  }

  function titleSummarySelection() {
    return {engine:state.uiPrefs.auto_title_engine, model:state.uiPrefs.auto_title_model};
  }
  const pendingTitleRequests = new Set();
  async function regenerateThreadTitle(threadId, btnEl) {
    if (pendingTitleRequests.has(threadId)) return;
    pendingTitleRequests.add(threadId);
    // 进入加载态前克隆保存原节点快照，兼容真实 DOM 与单测轻量 stub 对象。
    const label = btnEl.textContent;
    const originalClone = typeof btnEl.cloneNode === 'function' ? btnEl.cloneNode(true) : null;
    const originalChildren = originalClone?.childNodes?.length
      ? Array.from(originalClone.childNodes, node => typeof node?.cloneNode === 'function' ? node.cloneNode(true) : node)
      : null;
    // 状态切换按钮锁定当前宽度，避免 loading 文案替换时发生布局抖动。
    const previousMinWidth = btnEl.style?.minWidth || '';
    // 优先使用不受 CSS 缩放变换影响的 offsetWidth，缺失时回退包围盒宽度。
    const measuredWidth = Math.ceil(Number(btnEl.offsetWidth || btnEl.getBoundingClientRect?.().width || 0));
    if (btnEl.style && measuredWidth > 0) btnEl.style.minWidth = measuredWidth + 'px';
    // 加载态屏蔽按下缩放残留，保证锁定宽度与静态态一致。
    const previousTransform = btnEl.style?.transform || '';
    btnEl.style?.setProperty?.('transform', 'none', 'important');
    btnEl.disabled = true;
    btnEl.setAttribute('aria-busy','true');
    btnEl.innerHTML = '<i class="spin-ring" aria-hidden="true"></i> 生成中…';
    try {
      const result = await apiFetch('/api/threads/' + encodeURIComponent(threadId) + '/regenerate-title', {
        method:'POST', silent:true, body:JSON.stringify({...titleSummarySelection(), force:true})
      });
      if (!result.ok || !result.thread?.title) throw Error(result.error || '服务未返回新标题');
      applyUpdatedThreadTitle(result.thread);
      const modelName = titleLocalModelsList().some(([id]) => id === result.model) ? titleLocalModelLabel(result.model) : result.model;
      showToast(`已生成「${result.thread.title}」${modelName ? ' · ' + modelName : ''}`, 3200);
      return result.thread;
    } catch (err) {
      showToast('标题生成失败：' + err.message, 4200);
    } finally {
      pendingTitleRequests.delete(threadId);
      btnEl.disabled = false;
      btnEl.removeAttribute('aria-busy');
      if (btnEl.style) btnEl.style.minWidth = previousMinWidth;
      if (btnEl.style) {
        if (previousTransform) btnEl.style.transform = previousTransform;
        else btnEl.style.removeProperty?.('transform');
      }
      if (originalChildren?.length && typeof btnEl.replaceChildren === 'function') {
        // 优先用克隆子节点完整恢复原有内联 SVG 与文字。
        btnEl.replaceChildren(...originalChildren.map(node => typeof node?.cloneNode === 'function' ? node.cloneNode(true) : node));
      } else if (originalClone && 'innerHTML' in btnEl && typeof originalClone.innerHTML === 'string') {
        btnEl.innerHTML = originalClone.innerHTML;
      } else {
        // 非完整 DOM stub 无克隆节点时退回纯文本。
        btnEl.textContent = label;
      }
    }
  }

  function batchTitleCandidates(scope) {
    return state.threads.filter(t => t.id && t.message_count !== 0 && t.title_source !== 'manual' &&
      (scope === 'non_manual' || !t.title_source || t.title_source === 'heuristic'));
  }

  let activeTitleBatch = null;
  function openBatchRegenTitlesSheet() {
    const prior = activeTitleBatch;
    openSheet('批量重新生成历史标题', `<section id="batchTitlePanel" class="batch-title-panel">
      <div class="cowork-subhead"><button type="button" class="cowork-back-btn" id="batchTitleBackBtn">← 返回通用与外观</button><span class="cowork-subhead-hint">按当前标题总结模型分批更新</span></div>
      <fieldset><legend>当前云端列表</legend>
        <label><input type="radio" name="batchTitleScope" value="heuristic" checked><span>仅未用 AI 总结的对话<small>推荐</small></span><b data-count="heuristic"></b></label>
        <label><input type="radio" name="batchTitleScope" value="non_manual"><span>全部非手动改名对话<small>跳过手动改名</small></span><b data-count="non_manual"></b></label>
      </fieldset>
      <p class="batch-title-config" data-batch-config></p>
      <div class="batch-title-progress" hidden>
        <strong data-progress-label></strong><progress value="0" max="1" aria-label="历史标题生成进度"></progress>
        <div class="batch-title-counts" role="status"></div>
        <p data-example hidden></p><p data-error role="alert" hidden></p>
      </div>
      <div class="title-actions"><button type="button" class="soft-btn" data-batch-stop hidden>停止</button>
        <button type="button" class="solid-btn" data-batch-start>开始批量生成</button></div></section>`);
    const root = $('batchTitlePanel'), find = selector => root.querySelector(selector);
    // 返回「通用与外观」设置页
    const backBtn = find('#batchTitleBackBtn');
    if (backBtn) backBtn.onclick = () => { if (typeof openSettingsSheet === 'function') openSettingsSheet('general'); };
    const ranges = [...root.querySelectorAll('[name="batchTitleScope"]')];
    const start = find('[data-batch-start]'), stop = find('[data-batch-stop]');
    const selectedScope = () => ranges.find(input => input.checked).value;
    function paint(run) {
      if (!root.isConnected) return;
      for (const input of ranges) {
        find(`[data-count="${input.value}"]`).textContent = batchTitleCandidates(input.value).length + ' 条';
        input.disabled = Boolean(run?.running);
      }
      const {engine, model} = run?.selection || titleSummarySelection();
      const name = titleSummaryEngineOptions().find(([id]) => id === engine)?.[1] || engine;
      const modelName = titleLocalModelsList().some(([id]) => id === model) ? titleLocalModelLabel(model) : (model || '使用渠道推荐模型');
      find('[data-batch-config]').textContent = name + ' · ' + modelName;
      start.disabled = Boolean(run?.running) || !batchTitleCandidates(selectedScope()).length;
      stop.hidden = !run?.running;
      stop.disabled = Boolean(run?.stopping);
      if (!run) return;
      find('.batch-title-progress').hidden = false;
      const status = run.running ? (run.stopping ? '正在停止' : '生成中') : run.error ? '已中断' : run.done < run.ids.length ? '已停止' : '已完成';
      find('[data-progress-label]').textContent = `${status} · ${run.done} / ${run.ids.length}`;
      const progress = find('progress');
      progress.max = run.ids.length;
      progress.value = run.done;
      find('.batch-title-counts').textContent = `已更新 ${run.updated}　跳过 ${run.skipped}　失败 ${run.failed}`;
      const example = find('[data-example]'), error = find('[data-error]');
      example.hidden = !run.example;
      example.textContent = run.example && '最新标题 · ' + run.example;
      error.hidden = !run.error;
      error.textContent = run.error;
      start.textContent = run.running ? '生成中…' : '开始批量生成';
    }
    if (prior) ranges.find(input => input.value === prior.scope).checked = true;
    paint(prior);
    if (prior) prior.paint = () => paint(prior);
    root.onchange = () => {
      find('.batch-title-progress').hidden = true;
      paint(null);
    };
    stop.onclick = () => {
      if (activeTitleBatch) {activeTitleBatch.stopping = true; activeTitleBatch.paint();}
    };
    start.onclick = async () => {
      if (activeTitleBatch) return;
      const scope = selectedScope(), ids = batchTitleCandidates(scope).map(t => t.id);
      if (!ids.length) return;
      const run = {scope, ids, selection:titleSummarySelection(), running:true, stopping:false,
        done:0, updated:0, skipped:0, failed:0, example:'', error:''};
      activeTitleBatch = run;
      run.paint = () => paint(run);
      run.paint();
      try {
        while (run.done < ids.length && !run.stopping) {
          const thread_ids = ids.slice(run.done, run.done + 5);
          const result = await apiFetch('/api/threads/regenerate-titles-batch', {method:'POST', silent:true,
            body:JSON.stringify({thread_ids, scope, limit:thread_ids.length, ...run.selection})});
          if (!result.ok) throw Error(result.error || '服务未返回批次结果');
          run.updated += result.updated;
          run.skipped += result.skipped;
          run.failed += result.failed;
          run.done += thread_ids.length;
          for (const item of result.items || []) {
            if (item.status !== 'updated' || !item.new_title) continue;
            applyUpdatedThreadTitle({id:item.id, title:item.new_title, title_source:'ai'});
            run.example = item.new_title;
          }
          run.paint();
          // 关闭面板后只收取在途结果，避免继续提交下一批。
          if (!$('batchTitlePanel') || $('sheetOverlay').hidden) break;
        }
      } catch (err) {
        run.error = '本批结果未确认：' + err.message;
      } finally {
        run.running = false;
        activeTitleBatch = null;
        run.paint();
      }
    };
  }

  // 将统一实时进度还原成线程快照，确保侧栏行与活动会话都持有同一份最新用量。
  function sidebarLiveSnapshot(progress, updatedAtMs) {
    const snapshot = {
      phase: progress.phase,
      tokens: Number(progress.tokens) || 0,
      main_tokens: Number(progress.mainTokens) || 0,
      subagent_tokens: Number(progress.subagentTokens) || 0,
      subagent_count: Number(progress.subagentCount) || 0,
      cost_usd: Number(progress.costUsd) || 0,
      started_at_ms: Number(progress.startedAtMs) || 0,
      elapsed_ms: Number(progress.elapsedMs) || 0,
    };
    const stamp = positive(updatedAtMs);
    if (stamp) snapshot.updated_at_ms = stamp;
    return snapshot;
  }

  // 将 /api/threads、bootstrap 及推送快照中的实时进度落到统一状态，后续进度事件在其上增量合并。
  function syncSidebarLiveProgress(thread) {
    if (!thread?.id) return;
    if (!thread.running) { state.liveProgress.delete(thread.id); return; }
    if (!thread.live_progress || typeof thread.live_progress !== 'object') return;
    const live = thread.live_progress, previous = state.liveProgress.get(thread.id) || {};
    const nowMs = Date.now(), snapshotUpdatedAtMs = positive(live.updated_at_ms);
    const snapshotTokens = Number(live.tokens) || 0, previousTokens = Number(previous.tokens) || 0;
    if (state.liveProgress.has(thread.id)) {
      const previousLiveUpdatedAtMs = positive(previous.liveUpdatedAtMs ?? previous.updated_at_ms);
      const explicitlyNewer = snapshotUpdatedAtMs > previousLiveUpdatedAtMs;
      const largerSameRun = previous.source !== 'event' && snapshotTokens > previousTokens &&
        (!positive(live.started_at_ms) || !positive(previous.startedAtMs) || positive(live.started_at_ms) >= positive(previous.startedAtMs));
      // 事件进度之后，无时间戳或更旧的列表快照只能回写最新进度，不能覆盖阶段、用量与计时基准。
      if (!explicitlyNewer && !largerSameRun) {
        thread.live_progress = {...thread.live_progress, ...sidebarLiveSnapshot(previous, previous.liveUpdatedAtMs)};
        return;
      }
    }
    const elapsedMs = positive(live.elapsed_ms ?? previous.elapsedMs);
    const startedAtMs = positive(live.started_at_ms) || positive(previous.startedAtMs) || (positive(thread.last_started_at) * 1000) || (elapsedMs ? nowMs - elapsedMs : 0) || nowMs;
    const updatedAtMs = Math.max(nowMs, snapshotUpdatedAtMs, positive(previous.updatedAtMs));
    const next = {...previous, ...live, source: 'snapshot', liveUpdatedAtMs: snapshotUpdatedAtMs, updatedAtMs, startedAtMs,
      elapsedMs, tokens: Number(live.tokens ?? previous.tokens) || 0,
      mainTokens: Number(live.main_tokens ?? previous.mainTokens) || 0,
      subagentTokens: Number(live.subagent_tokens ?? previous.subagentTokens) || 0,
      subagentCount: Number(live.subagent_count ?? previous.subagentCount) || 0,
      costUsd: Number(live.cost_usd ?? previous.costUsd) || 0};
    state.liveProgress.set(thread.id, next);
    thread.live_progress = {...live, ...sidebarLiveSnapshot(next, snapshotUpdatedAtMs)};
  }

  function applyThreadEvent(msg) {
    // 另一台手机或 PC 修改偏好后由服务端广播，实时对齐但不触发回写。
    if (msg.type === 'ui_prefs_updated') {
      if (msg.ui_prefs && typeof msg.ui_prefs === 'object' && typeof applyRemoteUiPrefs === 'function') {
        applyRemoteUiPrefs(msg.ui_prefs);
      }
      return;
    }
    if (msg.type === 'thread_state' && msg.title_updated === true) {
      state.threadsVersion = '';
      applyUpdatedThreadTitle(msg.thread);
      return;
    }
    if (handleUsageEvent(msg)) return;
    if(msg.type==='inbox_updated'){refreshInbox();return;}
    if(msg.type==='inbox_ack'){
      // 跨设备已确认回执：合并远端 ack 并撤回本机残留通知与待办项。
      const ackedIds=new Set();
      const mergeAck=(threadId,info)=>{
        const tid=String(threadId || '');
        if(!tid)return;
        let ack=null;
        if(info && typeof info==='object' && !Array.isArray(info)){
          const mid=info.mid ?? info.message_id ?? info.last_msg_id ?? null;
          const ts=info.ts ?? info.updated_at ?? msg.updated_at ?? null;
          ack={mid,ts};
        }else if(info !== undefined && info !== null && info !== ''){
          ack={mid:info,ts:msg.updated_at ?? null};
        }else if(msg.message_id !== undefined || msg.last_msg_id !== undefined || msg.updated_at !== undefined){
          ack={mid:msg.message_id ?? msg.last_msg_id ?? null,ts:msg.updated_at ?? null};
        }
        if(ack)inboxAcks[tid]=ack;
        ackedIds.add(tid);
        const row=state.threads.find(item=>item.id===tid);
        if(row){
          row.inbox_manual=false;
          if('inbox_kind' in row && (row.last_msg_id == null || ack?.mid == null || row.last_msg_id === ack.mid)){
            row.inbox_kind=null;
            row.inbox_excerpt='';
          }
          if(msg.mark_read===true || msg.markRead===true)row.unread_done=0;
        }
      };
      if(msg.acks && typeof msg.acks==='object' && !Array.isArray(msg.acks)){
        for(const [tid,info] of Object.entries(msg.acks))mergeAck(tid,info);
      }else if(Array.isArray(msg.acks)){
        for(const item of msg.acks)if(item)mergeAck(item.thread_id ?? item.id,item);
      }
      if(Array.isArray(msg.items)){
        for(const item of msg.items)if(item)mergeAck(item.thread_id ?? item.id,item);
      }
      if(Array.isArray(msg.thread_ids)){
        for(const tid of msg.thread_ids)mergeAck(tid,msg);
      }
      if(msg.thread_id)mergeAck(msg.thread_id,msg);
      if(!ackedIds.size && msg.id)mergeAck(msg.id,msg);
      try{localStorage.setItem(inboxAckKey,JSON.stringify(inboxAcks));}catch(_){}
      for(const tid of ackedIds)inboxRemote?.delete(tid);
      if(ackedIds.size)closeSystemNotificationsForTargets('cloud',ackedIds);
      paintInbox();
      return;
    }
    // 处理常驻主动任务 (Dots) 状态变更广播，实时刷新概览与已打开的面板
    if(msg.type==='dots_updated'){
      if(msg.summary) state.dotsSummary = msg.summary;
      const dotsCnt = typeof document !== 'undefined' && document.querySelector ? document.querySelector('#dotsTabCnt') : null;
      if(dotsCnt) dotsCnt.textContent = String(Number(state.dotsSummary?.enabled || 0));
      if(typeof refreshOverview === 'function') refreshOverview();
      const dotsPanel = typeof document !== 'undefined' && document.querySelector ? document.querySelector('#dotsPanel') : null;
      if(dotsPanel && !dotsPanel.hidden && !$('sheetOverlay')?.hidden){
        void loadDotsTasks(true);
      }
      return;
    }
    if(msg.type==='engine_models_updated'){
      if(msg.engine && msg.account_id && state.engineAccounts?.[msg.engine]?.items){
        for(const item of state.engineAccounts[msg.engine].items){
          if(item && item.id===msg.account_id){
            item.model_sync={
              ...(item.model_sync&&typeof item.model_sync==='object'?item.model_sync:{}),
              supported:true,
              synced_today:true,
              last_sync_date:msg.synced_date||'',
              last_synced_at:msg.synced_at||null,
              model_count:msg.count??item.model_sync?.model_count??null,
            };
          }
        }
      }
      if(typeof applyGatewayResult==='function')applyGatewayResult(msg,{resetModel:false,clearUsage:false});
      if(typeof syncControlsUI==='function')syncControlsUI();
      if(msg.engine && typeof refreshAuthAccounts==='function')refreshAuthAccounts(msg.engine);
      if(msg.trigger==='daily_first_use' && Number(msg.added_count||0)>0){
        const title=msg.engine?cleanEngineTitle(msg.engine):'模型服务';
        const acct=msg.account_label||msg.account_id||'';
        showToast(`${title}${acct?`「${acct}」`:''}已自动发现 ${msg.added_count} 个新模型`,3200);
      }
      return;
    }
    if(msg.type==='engine_account_changed'){
      // 后端额度触顶自动切号时带标记：保留当前模型，并给一条说明来源与目标的轻提示。
      accountChanged(msg.engine,msg.group,{preserveModel:Boolean(msg.preserve_model||msg.auto_switched)});
      if(msg.auto_switched){
        // 积分制因即将到期而优先消耗时使用专门文案；其余触发条件维持原额度用尽说明。
        if(msg.trigger==='expiring_credits'){
          showToast(`${cleanEngineTitle(msg.engine)}优先消耗即将到期积分，已自动切至「${msg.to_label||msg.to_account||'备用账号'}」按原模型继续`);
        }else{
          showToast(`${cleanEngineTitle(msg.engine)}「${msg.from_label||msg.from_account||'原账号'}」额度已用完，已自动切至「${msg.to_label||msg.to_account||'备用账号'}」按原模型继续`);
        }
      }
      return;
    }
    if(msg.context_windows){state.contextWindows=msg.context_windows;syncControlsUI();}
    if(msg.type==='thread_progress'){
      const nowMs=Date.now(),previous=state.liveProgress.get(msg.thread_id)||{};
      const updatedAtMs=Math.max(nowMs,positive(previous.updatedAtMs));
      const liveUpdatedAtMs=positive(msg.updated_at_ms)||updatedAtMs;
      const elapsedMs=positive(msg.elapsed_ms??previous.elapsedMs);
      const startedAtMs=positive(msg.started_at_ms)||positive(previous.startedAtMs)||(elapsedMs?updatedAtMs-elapsedMs:0)||updatedAtMs;
      const next={...previous,source:'event',liveUpdatedAtMs,updatedAtMs,startedAtMs,elapsedMs,
        phase:msg.phase??previous.phase,tokens:Number(msg.tokens??previous.tokens)||0,costUsd:Number(msg.cost_usd??previous.costUsd)||0,
        mainTokens:Number(msg.main_tokens??previous.mainTokens)||0,subagentTokens:Number(msg.subagent_tokens??previous.subagentTokens)||0,
        subagentCount:Number(msg.subagent_count??previous.subagentCount)||0};
      state.liveProgress.set(msg.thread_id,next);
      const liveSnapshot=sidebarLiveSnapshot(next,liveUpdatedAtMs);
      // 事件可能先于 HTTP 快照到达：同步列表行与活动会话，避免任意 renderThreads() 重绘读回旧进度。
      for(const thread of state.threads||[])if(thread.id===msg.thread_id)thread.live_progress={...thread.live_progress,...liveSnapshot};
      if(state.activeThread?.id===msg.thread_id)state.activeThread.live_progress={...state.activeThread.live_progress,...liveSnapshot};
      const questionKeys=['awaiting_input','pending_question','pending_question_count','pending_question_mode'];
      if(questionKeys.some(key=>Object.hasOwn(msg,key))){
        // 新版后端的进度心跳会携带提问标量，精简载荷不得冲掉已有选项全文。
        const questionUpdate={id:msg.thread_id,running:true,compacting:false};
        for(const key of questionKeys)if(Object.hasOwn(msg,key))questionUpdate[key]=msg[key];
        for(const thread of state.threads||[])if(thread.id===msg.thread_id)Object.assign(thread,mergeThreadKeepingTurnControl(thread,questionUpdate));
        if(state.activeThread?.id===msg.thread_id)Object.assign(state.activeThread,mergeThreadKeepingTurnControl(state.activeThread,questionUpdate));
        renderThreads(new Set([msg.thread_id]));
        if(state.activeThread?.id===msg.thread_id)syncComposerActions();
      }
      if(visiblePage()){
        // 仅定位侧栏对应会话行，避免每次进度心跳全文档扫描所有时钟与 Token 行。
        const sidebar=$('threadList');
        const rawId=String(msg.thread_id);
        const escapedId=typeof CSS!=='undefined'&&typeof CSS.escape==='function'?CSS.escape(rawId):rawId.replace(/["\\]/g,'\\$&');
        const row=sidebar?.querySelector?.(`[data-tid="${escapedId}"], [data-pcsid="${escapedId}"]`);
        const clock=row?.querySelector?.('[data-run-clock]');
        if(clock)updateClock(clock);
        const tokenRow=row?.querySelector?.('[data-run-token-row]');
        if(tokenRow)syncLiveTokenRow(tokenRow,rawId);
      }
      return;
    }
    if(msg.type==='events_snapshot'){state.threadsVersion=msg.version||state.threadsVersion;if(msg.unchanged)return;}
    if(msg.type==='thread_state')state.threadsVersion='';
    const changedRows = new Set();
    if(msg.type==='thread_read'){
      if(msg.thread_id){
        // 当前聚焦会话的已读回声来自本页自动标已读，保留右上角任务卡片避免刚弹出就缩回。
        const focusedEcho=msg.thread_id===state.activeThreadId&&pageFocused();
        closeSystemNotificationsForTarget('cloud',msg.thread_id,{keepTaskPopups:focusedEcho});
      }
      const target = state.threads.find(item=>item.id===msg.thread_id);
      if (clearThreadUnread(target)) {
        if (target && target.inbox_kind === 'unread_done') {
          target.inbox_kind = null;
          target.inbox_excerpt = '';
        }
        if (inboxRemote && inboxRemote.get(msg.thread_id)?.kind === 'unread_done') {
          inboxRemote.delete(msg.thread_id);
        }
        paintInbox();refreshOverview();
      }
      return;
    }else if(msg.type==='events_snapshot'||msg.type==='thread_state'){
      const updatedThreads = [];
      for(const update of (msg.type==='events_snapshot'?msg.threads:[msg.thread])||[]){
        if(!update?.id)continue;
        let thread=state.threads.find(item=>item.id===update.id);
        if (!thread || msg.type === 'thread_state' || Object.keys(update).some(key => thread[key] !== update[key])) changedRows.add(update.id);
        // 压缩同步也会改写会话运行态，必须先记录完整的上一状态。
        const prevRunning = isThreadRunning(thread, false);
        if(msg.compact_result){handleCompactResult(update,msg.compact_result);if(update.id===state.activeThreadId)renderStream();}
        else if(update.compacting||state.compactingThreads.has(update.id)){syncCompactThread(update);if(update.id===state.activeThreadId)renderStream();}
        const wasTurnRunning=thread?.running;
        const upgradingPending = Boolean(thread?.optimistic || state.pendingNewThreads?.has(update.id));
        if(thread){delete thread.optimistic;Object.assign(thread,mergeThreadKeepingTurnControl(thread,update));}else state.threads.unshift(thread={...update});
        // 全局推送可能先于 HTTP 回执：原地清除乐观标记，活动视图也同步升级，避免重复行与闪烁。
        if (upgradingPending && state.activeThread?.id === update.id) {
          delete state.activeThread.optimistic; Object.assign(state.activeThread, mergeThreadKeepingTurnControl(state.activeThread, update));
        }
        if (runningOnly && quickFilterScope === 'cloud' && prevRunning && !isThreadRunning(thread, false) && !runningViewOrder.has(thread.id)) {
          runningViewOrder.set(thread.id, false);
        }
        if(msg.type==='thread_state'&&!msg.compact_result){
          const finishedSignal=msg.finished_status||(wasTurnRunning&&!thread.running?thread.last_status:null);
          if(finishedSignal)notifyInbox(thread,finishedSignal);
        }
        syncSidebarLiveProgress(thread);
        // 仅窗口真正聚焦时才自动标已读，且保留右上角任务卡片让其停留满倒计时。
        if(thread.id===state.activeThreadId && pageFocused())markThreadRead(thread.id,{keepTaskPopups:true});
        updatedThreads.push(thread);
      }
      // 直接复用随 events_snapshot / thread_state 下发的 inbox_kind/inbox_excerpt，消除每次事件反打 /api/inbox。
      syncInboxFromThreads(updatedThreads, msg.type === 'events_snapshot');
      if(msg.type==='events_snapshot'){
        // 全量快照里的已读会话统一批量清理系统通知栏残留。
        const readIds=updatedThreads
          .filter(item=>item?.id && Number(item.unread_done)===0 && !inferredInbox(item))
          .map(item=>String(item.id));
        if(readIds.length)closeSystemNotificationsForTargets('cloud',readIds);
      }
    }else return;
    renderThreads(changedRows);
  }
  let eventsDelay=1000;
  const inboxLabels={needs_confirm:'待确认',interrupted:'中断/异常',unread_done:'跑完未看'};
  const inboxPrompts={needs_confirm:'确认，请按此方案直接执行并验证。',interrupted:'上一轮中途中断了，请核对当前状态并接着继续完成。'};
  const inboxAckKey='tailai_inbox_acks', notifiedInboxKey='tailai_notified_inbox_v1', busyInbox=new Set();
  // 启动时恢复最近已弹键，避免刷新后把其他设备已读的旧消息重新补弹。
  const notifiedInbox=new Set();
  try{
    const saved=JSON.parse(localStorage.getItem(notifiedInboxKey)||'[]');
    if(Array.isArray(saved)){
      for(const key of saved.slice(-256))if(typeof key==='string'&&key)notifiedInbox.add(key);
    }
  }catch(_){}
  let inboxAcks={}, inboxRemote=null, inboxEpoch=0, inboxFilter='all', inboxOnly=false;
  let runningOnly = false, doneOnly = false, quickFilterScope = state.sideScope;
  const runningViewOrder = new Map(), doneReadInView = new Set();
  const runningEmpty = '<div style="padding:12px 10px;font-size:12.5px;color:var(--ink-3);">暂无运行中会话</div>';
  const doneEmpty = '<div style="padding:12px 10px;font-size:12.5px;color:var(--ink-3);">暂无已完成会话</div>';
  try{inboxAcks=JSON.parse(localStorage.getItem(inboxAckKey))||{};}catch{}
  function isManualConfirm(thread){
    return Boolean(thread?.inbox_manual || inboxRemote?.get(thread?.id)?.manual_confirm);
  }
  function inferredInbox(thread){
    if(thread.running)return null;
    // 已暂搁会话自动退出待办判断，避免收件箱红点对暂搁项持续打扰。
    if(isThreadSnoozed(thread))return null;
    const preview=(thread.last_preview||'').trim();
    if(thread.inbox_manual)return {...thread,thread_id:thread.id,kind:'needs_confirm',manual_confirm:true,excerpt:thread.inbox_excerpt||preview||'手动标记为待确认，等待继续处理'};
    if(thread.last_status==='cancelled'&&thread.inbox_kind!=='interrupted')return null;
    const unread=Number(thread.unread_done);
    const turnOutcome=effectiveTurnOutcome(thread);
    const kind='inbox_kind' in thread?thread.inbox_kind:
      turnOutcome.isInterrupted||turnOutcome.isFailed?'interrupted':
      turnOutcome.isAwaitingInput?'needs_confirm':unread===1?'unread_done':null;
    if(!inboxLabels[kind])return null;
    return {...thread,thread_id:thread.id,kind,manual_confirm:Boolean(thread.inbox_manual),excerpt:thread.inbox_excerpt||preview};
  }
  function isInterruptedInboxThread(thread){
    if(!thread)return false;
    if(thread.inbox_kind==='interrupted'||inboxRemote?.get(thread.id)?.kind==='interrupted')return true;
    const outcome=effectiveTurnOutcome(thread);
    return outcome.isInterrupted||outcome.isFailed;
  }
  function syncInboxFromThreads(threads, fullSnapshot = false) {
    if (!inboxRemote) return;
    const seen = new Set();
    for (const thread of threads || []) {
      if (!thread?.id) continue;
      seen.add(thread.id);
      const item = inferredInbox(thread);
      if (item && !localAckMatches(item)) inboxRemote.set(thread.id, item);
      else inboxRemote.delete(thread.id);
    }
    if (fullSnapshot && Array.isArray(threads) && threads.length < 100) {
      for (const tid of [...inboxRemote.keys()]) {
        if (!seen.has(tid)) inboxRemote.delete(tid);
      }
    }
  }
  function localAckMatches(item){
    if(item?.manual_confirm)return false;
    const ack=inboxAcks[item.thread_id];
    return ack && (ack.mid!=null && item.last_msg_id!=null?ack.mid===item.last_msg_id:ack.ts!=null && ack.ts===item.updated_at);
  }
  function inboxItems(){return (inboxRemote?Array.from(inboxRemote.values()):state.threads.map(inferredInbox).filter(item=>item&&!localAckMatches(item))).filter(item=>!isThreadArchived(item.thread_id));}
  function inboxSideBadge(thread){
    // 已暂搁会话不再计入「需处理」徽标与未确认筛选，改由行内暂搁徽标提示。
    if(isThreadSnoozed(thread))return '';
    if(!thread.running&&isInterruptedInboxThread(thread)){
      const inferred=inferredInbox(thread);
      if(!inboxRemote&&inferred&&localAckMatches(inferred))return '';
      return '<small class="inbox-tag interrupted">中断</small>';
    }
    const item=inboxRemote?inboxRemote.get(thread.id):inferredInbox(thread);
    if(!item||(!inboxRemote&&localAckMatches(item))||item.kind==='unread_done')return '';
    const title=item.manual_confirm?' title="手动标记为待确认（发新消息后自动解除）"':'';
    return `<small class="inbox-tag ${item.kind}"${title}>${item.kind==='interrupted'?'中断':'待确认'}</small>`;
  }
  // 待办弹窗按钮：opts.chip 时加 is-toggle-chip 与状态点（开关态一眼可辨），opts.danger 时加 is-danger-ghost（危险动作分层）。
  function inboxButton(attr,text,pressed,opts){
    const {chip=false,danger=false}=opts||{};
    const dot=chip?'<i class="inbox-toggle-dot" aria-hidden="true"></i>':'';
    const cls=`soft-btn${chip?' is-toggle-chip':''}${danger?' is-danger-ghost':''}`;
    return `<button type="button" class="${cls}" ${attr}${pressed===undefined?'':` aria-pressed="${pressed}"`}>${dot}${text}</button>`;
  }
  function inboxContent(items){
    const filters=Object.entries({all:'全部',...inboxLabels,unread_done:'未读完成'}).map(([key,label])=>inboxButton(`data-inbox-filter="${key}"`,`${label} ${key==='all'?items.length:items.filter(item=>item.kind===key).length}`,key===inboxFilter)).join('');
    // 通知开关组与「全部忽略」之间加分隔线：开关态（带状态点）与危险动作视觉分层。
    const buttons=inboxButton('data-inbox-action="notify"','桌面提醒',state.uiPrefs.browser_notify,{chip:true})
      +inboxButton('data-inbox-action="popup"','完成弹窗',state.uiPrefs.task_popup_notify,{chip:true})
      +'<span class="inbox-opt-sep" aria-hidden="true"></span>'
      +inboxButton('data-inbox-action="all"','全部忽略',undefined,{danger:true});
    const rows=items.filter(item=>inboxFilter==='all'||item.kind===inboxFilter).map(item=>{
      const action=(key,label)=>inboxButton(`data-inbox-action="${key}"`,label);
      const manual=Boolean(item.manual_confirm);
      const actions=manual?action('open','打开')+action('unconfirm','取消待确认'):`${item.kind==='unread_done'?'':action('run',item.kind==='needs_confirm'?'✓ 确认执行':`<span data-ic>${ICONS.retry}</span><span>继续推进</span>`)}${action('open',item.kind==='unread_done'?'查看':'打开')}${action('ignore','忽略')}`;
      return `<article class="inbox-card is-${item.kind}" data-inbox-id="${escapeHtml(item.thread_id)}" tabindex="0"><div class="inbox-card-head"><small class="inbox-tag ${item.kind}">${inboxLabels[item.kind]}</small><strong>${escapeHtml(item.title||'未命名会话')}</strong></div><p class="inbox-meta mono">${manual?'手动标记 · ':''}${escapeHtml(fmtFullTime(item.updated_at))} · ${escapeHtml(item.workspace_dir||'默认工作区')}</p><p class="inbox-excerpt">${escapeHtml(item.excerpt||'暂无摘要')}</p><div class="inbox-tools inbox-card-actions">${actions}</div></article>`;
    }).join('');
    return `<div class="inbox-bar"><div class="inbox-tools inbox-filters">${filters}</div><div class="inbox-tools inbox-options">${buttons}</div></div>${rows||'<div class="inbox-empty">暂无此类待办</div>'}`;
  }
  function resetQuickFilterRows() {
    runningViewOrder.clear();
    doneReadInView.clear();
  }
  function syncQuickFilters() {
    const pc = state.sideScope === 'pc';
    if (quickFilterScope !== state.sideScope) {
      quickFilterScope = state.sideScope;
      resetQuickFilterRows();
    }
    if (pc) inboxOnly = false;
    const items = pc ? (state.pcSessions || []) : visibleCloudThreads();
    const done = pc ? isPcSessionDone : isCloudThreadDone;
    function syncButton(key, active, count, hidden = false) {
      const button = $(key + 'OnlyBtn'), badge = $(key + 'OnlyCnt');
      if (button) { button.hidden = hidden; button.setAttribute('aria-pressed', String(active)); }
      if (badge) { badge.textContent = String(count); badge.hidden = count === 0; }
    }
    const counts = {
      running:items.filter(item => isThreadRunning(item, pc)).length,
      inbox:pc ? 0 : items.filter(thread => inboxSideBadge(thread)).length,
      done:items.filter(item => unreadOf(item, pc) === 1 && done(item)).length
    };
    syncButton('running', runningOnly, counts.running);
    syncButton('inbox', inboxOnly, counts.inbox, pc);
    syncButton('done', doneOnly, counts.done);
    syncSideFilterUI(counts);
  }
  function paintInbox(syncFilters = true){
    if (typeof document === 'undefined') return;
    if (syncFilters) syncQuickFilters();
    const items=inboxItems(), badge=$('topInboxBadge');
    if(badge){badge.textContent=String(items.length);badge.hidden=!items.length;$('topInboxBtn').classList.toggle('is-urgent',items.some(item=>item.kind!=='unread_done'));}
    const inboxCnt = typeof document !== 'undefined' && document.querySelector ? document.querySelector('#inboxTabCnt') : null;
    if(inboxCnt) inboxCnt.textContent = String(items.length);
    const panel=$('inboxPanel');if(panel&&!$('sheetOverlay').hidden){const html=inboxContent(items);if(panel._content!==html){panel.innerHTML=html;panel._content=html;}}
    syncAppBadge(items.length);
  }
  async function refreshInbox(){
    const epoch=++inboxEpoch;
    const previous = inboxRemote;
    try{
      let data=await apiFetch('/api/inbox',{silent:true});
      if(epoch!==inboxEpoch)return;
      if(data.counts.all>data.items.length)data=await apiFetch('/api/inbox?limit='+data.counts.all,{silent:true});
      if(epoch!==inboxEpoch)return;
      const pending=data.items.filter(localAckMatches);
      if(pending.length)await postInboxAck(pending,false);
      if(epoch!==inboxEpoch)return;
      inboxRemote=new Map(data.items.filter(item=>!localAckMatches(item)).map(item=>[item.thread_id,item]));
    }catch(err){if(epoch!==inboxEpoch)return;if(err.status===404)inboxRemote=null;else{if($('inboxPanel'))showToast('待办刷新失败：'+err.message);return;}}
    renderThreads(new Set([...(previous?.keys() || []), ...(inboxRemote?.keys() || [])]));
  }
  function postInboxAck(items,read){return apiFetch('/api/inbox/ack',{method:'POST',silent:true,body:JSON.stringify({items:items.map(item=>({thread_id:item.thread_id,message_id:item.last_msg_id??null})),mark_read:read})});}
  async function ackInbox(items,read=false){
    if(!items.length)return;
    if(items.every(item=>item.last_msg_id == null || Number.isInteger(item.last_msg_id))){
      try{await postInboxAck(items,read);}catch(err){if(err.status!==404)throw err;inboxRemote=null;}
    }
    ++inboxEpoch;
    for(const item of items){
      inboxRemote?.delete(item.thread_id);
      inboxAcks[item.thread_id]={mid:item.last_msg_id,ts:item.updated_at};
      const row = state.threads.find(t => t.id === item.thread_id);
      if (row) {
        row.inbox_manual = false;
        if ('inbox_kind' in row && (row.last_msg_id == null || row.last_msg_id === item.last_msg_id)) {
          row.inbox_kind = null;
          row.inbox_excerpt = '';
        }
        if (read) row.unread_done = 0;
      }
    }
    try{localStorage.setItem(inboxAckKey,JSON.stringify(inboxAcks));}catch{showToast('此浏览器无法保存本地忽略记录');}
    renderThreads();if(inboxRemote)void refreshInbox();
  }
  async function setThreadManualConfirm(id, enabled){
    if(busyInbox.has(id))return false;
    busyInbox.add(id);
    const nextEnabled=Boolean(enabled);
    try{
      const data=await apiFetch('/api/inbox/manual-confirm',{method:'POST',body:JSON.stringify({thread_id:id,enabled:nextEnabled})});
      // 手动标记落库后立即使更早发起的待办刷新失效，避免旧响应覆盖最新状态。
      ++inboxEpoch;
      const row=state.threads.find(item=>item.id===id);
      const active=state.activeThread?.id===id?state.activeThread:null;
      const base=row||active||inboxRemote?.get(id);
      const remoteThread=data?.thread&&typeof data.thread==='object'&&!Array.isArray(data.thread)?data.thread:{};
      const fallback={
        inbox_manual:nextEnabled,
        inbox_kind:nextEnabled?'needs_confirm':null,
        inbox_excerpt:nextEnabled?(base?.inbox_excerpt||base?.last_preview||'手动标记为待确认，等待继续处理'):'',
        last_msg_id:base?.last_msg_id??null
      };
      const patch={...fallback,...remoteThread};
      if(row)Object.assign(row,patch);
      if(active)Object.assign(active,patch);
      if(nextEnabled){
        delete inboxAcks[id];
        try{localStorage.setItem(inboxAckKey,JSON.stringify(inboxAcks));}catch{showToast('此浏览器无法保存本地忽略记录');}
      }
      const latest=row||active||(base?{...base,...patch,id}:null);
      if(inboxRemote){
        if(latest?.inbox_kind){
          const item=inferredInbox(latest);
          if(item)inboxRemote.set(id,item);else inboxRemote.delete(id);
        }else inboxRemote.delete(id);
      }
      renderThreads(new Set([id]));
      paintInbox();
      showToast(nextEnabled?'已设为待确认':'已取消待确认');
      return true;
    }catch(err){
      showToast('待确认操作失败：'+err.message);
      return false;
    }finally{busyInbox.delete(id);}
  }
  function toggleManualConfirm(id){
    const thread=state.threads.find(item=>item.id===id)||{id};
    return setThreadManualConfirm(id,!isManualConfirm(thread));
  }

  // ===== 侧栏多会话批复流：暂搁（Snooze）与连续批复跳转（Send & Next）=====
  // 模式与后端 /api/threads/{id}/snooze 契约一致：1h / tomorrow / indefinite / clear / custom。
  const SNOOZE_TOASTS={ '1h':'已暂搁 1 小时', tomorrow:'已暂搁至明早 09:00', indefinite:'已暂搁', clear:'已取消暂搁' };
  // 前端本地兜底估算到期时间；真实值以服务端响应 snooze_until 为准。
  function snoozeUntilFor(mode){
    if(mode==='1h')return Date.now()/1000+3600;
    if(mode==='tomorrow'){const d=new Date(Date.now()+86400000);d.setHours(9,0,0,0);return d.getTime()/1000;}
    if(mode==='indefinite')return -1;
    return 0;
  }
  // 与后端口径一致：is_snoozed 为真，或 snooze_until 为 -1（无限期）/ 仍大于当前时间。
  function isThreadSnoozed(t){
    if(!t||typeof t!=='object')return false;
    if(t.is_snoozed===true)return true;
    const until=Number(t.snooze_until);
    if(!Number.isFinite(until))return false;
    return until<0||until>Date.now()/1000;
  }
  // 会话行副信息中的柔和暂搁徽标：带到期简短时间，点击即可一键取消暂搁。
  function snoozePillHtml(t){
    if(!isThreadSnoozed(t))return '';
    const until=Number(t?.snooze_until);
    const due=Number.isFinite(until)&&until>0?fmtFullTime(until).slice(11,16):'';
    return `<span class="snooze-pill" data-unsnooze-tid="${escapeHtml(t.id)}" title="${due?'已暂搁 '+due:'已暂搁'}，点击取消暂搁">${due?'已暂搁 '+due:'已暂搁'}</span>`;
  }
  async function snoozeThread(tid,mode){
    const m=String(mode||'indefinite').trim().toLowerCase()||'indefinite';
    if(!tid)return false;
    try{
      const data=await apiFetch('/api/threads/'+encodeURIComponent(tid)+'/snooze',{method:'POST',body:JSON.stringify({mode:m})});
      const until=Number(data?.snooze_until);
      const snoozed=data?.is_snoozed!=null?Boolean(data.is_snoozed):m!=='clear';
      const patch={snooze_until:Number.isFinite(until)?until:snoozeUntilFor(m),is_snoozed:snoozed};
      const row=state.threads.find(t=>t.id===tid);
      if(row)Object.assign(row,patch);
      if(state.activeThread?.id===tid)Object.assign(state.activeThread,patch);
      if(inboxRemote?.has(tid)&&snoozed)inboxRemote.delete(tid);
      renderThreads(new Set([tid]));
      paintInbox();
      showToast(SNOOZE_TOASTS[m]||(snoozed?'已暂搁':'已取消暂搁'));
      return true;
    }catch(err){
      showToast('暂搁操作失败：'+(err?.message||err));
      return false;
    }
  }
  // 暂搁徽标一键取消：捕获阶段拦截行点击，避免误触发行打开。
  if(typeof document!=='undefined'&&typeof document.addEventListener==='function'){
    document.addEventListener('click',event=>{
      const pill=event.target&&typeof event.target.closest==='function'?event.target.closest('[data-unsnooze-tid]'):null;
      if(!pill)return;
      event.preventDefault();
      event.stopPropagation();
      const tid=pill.dataset?.unsnoozeTid||pill.getAttribute('data-unsnooze-tid')||'';
      if(tid)void snoozeThread(tid,'clear');
    },true);
  }
  // 当前选中会话 ID：兼容 currentThreadId 命名，实际回落到 activeThreadId。
  const currentThreadId=()=>state.currentThreadId||state.activeThreadId||'';
  // 连续批复跳转（Send & Next）：跳过排除项与已暂搁会话，优先待回答，其次待确认。
  function getNextPendingTriageThread(excludeTid){
    const threads=Array.isArray(state.threads)?state.threads:[];
    const candidates=threads.filter(t=>t&&t.id&&t.id!==excludeTid&&!isThreadSnoozed(t)&&!isThreadArchived(t.id));
    return candidates.find(t=>t.awaiting_input||t.pending_question)||
      candidates.find(t=>isManualConfirm(t)||(!t.running&&inferredInbox(t)?.kind==='needs_confirm'))||null;
  }
  // Send & Next 跳转：无 opts 时与原行为完全一致（立即查候选并 selectThread）。
  // opts: { delayMs, sentNotice, toastMs, guard } —— 极速轻提示后短暂等待，再校验 guard 与候选兜底后跳转。
  async function jumpToNextPendingTriage(excludeTid, opts){
    const o=opts||{};
    const sentNotice=Boolean(o.sentNotice);
    const toastMs=Number(o.toastMs)||0;
    const next=getNextPendingTriageThread(excludeTid);
    if(!next){
      // 无候选：立即提示，绝不空等 delayMs。
      if(sentNotice)showToast('已发送，待处理会话已全部清零',Math.max(toastMs||1100,1100));
      else showToast('待处理会话已全部清零');
      return null;
    }
    const delayMs=Math.min(2000,Math.max(0,Number(o.delayMs)||0));
    if(delayMs>0){
      // 先立即弹快速轻提示，再等待极短延迟，让用户感知「已发送」而不拖慢节奏。
      showToast(sentNotice?'已发送，切至下一条…':'正切至下一条…',toastMs||1000);
      await new Promise(resolve=>setTimeout(resolve,delayMs));
      // 等待期间用户可能已手动切走或输入了新草稿：guard 不通过则取消跳转。
      if(typeof o.guard==='function'&&!o.guard())return null;
      // 延迟期间候选可能被处理掉：兜底重查一次，已无候选则放弃。
      const target=getNextPendingTriageThread(excludeTid);
      if(!target)return null;
      await selectThread(target.id);
      return target;
    }
    await selectThread(next.id);
    return next;
  }
  async function openInboxThread(id){closeSheet();state.sideScope='cloud';await selectThread(id);}
  async function runInboxAction(item,action){
    const id=item.thread_id;
    if(action==='unconfirm'){await setThreadManualConfirm(id,false);return;}
    if(busyInbox.has(id))return;busyInbox.add(id);
    try{
      if(action!=='open'||item.kind==='unread_done')await ackInbox([item],action==='open');
      if(action==='ignore')return;
      await openInboxThread(id);
      if(action!=='run')return;
      if(state.activeThread?.id!==id||state.activeThreadId!==id||isConversationRunning()||(item.last_msg_id!=null && state.messages.at(-1)?.id!==item.last_msg_id))throw Error('会话状态已变化，请查看最新消息');
      await apiFetch(`/api/threads/${encodeURIComponent(id)}/send`,{method:'POST',body:JSON.stringify({text:inboxPrompts[item.kind],mode:'start',engine:state.selectedEngine,model:state.selectedModel,effort:state.selectedEffort,...mainAccountOptions(),exit_id:state.selectedExit,workspace_dir:state.workspaceDir,permission_mode:item.kind==='needs_confirm' && state.permissionMode==='plan' ? 'auto' :state.permissionMode,...subagentOptions()})});
      if(state.activeThreadId===id)await loadThread(id,false);
    }catch(err){showToast('待办操作失败：'+err.message);}finally{busyInbox.delete(id);}
  }
  async function toggleInboxNotify(){
    if(state.uiPrefs.browser_notify)saveUiPrefs({browser_notify:false});
    else {
      if (typeof getNativeShell === 'function') {
        const shell = getNativeShell();
        if (shell.active && shell.capabilities && shell.capabilities.notify) {
          saveUiPrefs({browser_notify: true});
          paintInbox();
          return;
        }
      }
      const env = detectPushEnv();
      if(env.reasonCode === 'ios_need_pwa')showToast('iPad/iPhone 请用 Safari 点「分享 → 添加到主屏幕」后打开以开启锁屏推送，或先在设置中配置 Bark');
      else if(env.reasonCode === 'need_https')showToast('需通过 HTTPS 地址（如 https://ai.example.com）打开才支持系统推送，或先在设置中配置 Bark');
      else if(!env.hasNotification)showToast('此浏览器不支持桌面提醒');
      else {
        const notificationCtor = typeof Notification !== 'undefined' ? Notification : window?.Notification;
        let granted = notificationCtor?.permission === 'granted';
        let permResult = {permission: notificationCtor?.permission || 'default', error: ''};
        if (!granted) permResult = await requestNotificationPermission(notificationCtor);
        granted = permResult.permission === 'granted';
        if(granted) {
          saveUiPrefs({browser_notify: true});
          // Web Push 仅作增强；沿用本次手势已获得的权限，不再异步二次申请。
          if(env.canWebPush && env.hasPushManager)void subscribeWebPush({skipPermissionRequest: true, silentPermissionToast: true}).then(sub => {
            if (sub && typeof refreshPushSettingsBlock === 'function' && $('settingsPane')?.dataset.tab === 'channels') void refreshPushSettingsBlock(true);
          }).catch(() => {});
        } else {
          const msg = notificationPermissionErrorText(env, permResult);
          state.lastPushPermissionError = msg;
          showToast(msg);
        }
      }
    }
    paintInbox();
  }
  const notifiedPopup=new Set(), taskCards=new Set();
  const pageFocused=()=>typeof document==='undefined'||(!document.hidden&&(typeof document.hasFocus!=='function'||document.hasFocus()));
  // 判断页面当前是否正聚焦查看指定目标会话，供 Service Worker 无 URL hash 时实时询问免弹。
  function isViewingNotificationTarget(scope,id){
    if(!pageFocused())return false;
    if(scope==='cloud')return !state.activePcSessionId&&String(state.activeThreadId||'')===String(id);
    if(scope==='pc')return String(state.activePcSessionId||'')===String(id);
    return false;
  }
  // 窗口重新获得焦点时自动消除当前活跃会话未读绿点与系统通知栏残留，但保留右上角任务卡片。
  if(typeof window!=='undefined'&&typeof window.addEventListener==='function'){
    window.addEventListener('focus',()=>{
      const id=state.activeThreadId;
      if(!id||state.activePcSessionId||!pageFocused())return;
      const thread=state.threads.find(item=>item.id===id)||(state.activeThread?.id===id?state.activeThread:null);
      if(Number(thread?.unread_done)>0)markThreadRead(id,{keepTaskPopups:true});
    });
  }
  // 已弹记录统一维护：notifiedInbox 额外持久化最近 256 条，避免刷新后重复补弹旧消息。
  function rememberTask(seen,key){
    if(seen===notifiedInbox&&seen.has(key))seen.delete(key);
    seen.add(key);
    if(seen.size>512)seen.delete(seen.values().next().value);
    if(seen===notifiedInbox){
      while(seen.size>256)seen.delete(seen.values().next().value);
      try{
        if(typeof localStorage!=='undefined'&&typeof localStorage.setItem==='function'){
          localStorage.setItem(notifiedInboxKey,JSON.stringify(Array.from(seen)));
        }
      }catch(_){}
    }
  }
  function persistNotifiedInbox(){
    try{
      if(typeof localStorage!=='undefined'&&typeof localStorage.setItem==='function'){
        localStorage.setItem(notifiedInboxKey,JSON.stringify(Array.from(notifiedInbox)));
      }
    }catch(_){}
  }
  function dismissTaskPopups(scope,id){for(const card of taskCards)if(card.scope===scope&&card.id===id)card.remove();}
  const SYSTEM_NOTIFY_BANNER_GRACE_MS=8000;
  // 批量撤回指定目标的系统通知与右上角卡片，只发起一次 getNotifications 查询。
  function closeSystemNotificationsForTargets(scope,ids,options={}){
    const targetIds=new Set(Array.from(ids||[]).map(id=>String(id||'')).filter(Boolean));
    if(!targetIds.size)return Promise.resolve();
    // 需要保留右上角任务完成卡片时，仅清理系统通知栏残留，不动页面卡片倒计时。
    const keepTaskPopups=Boolean(options&&options.keepTaskPopups===true);
    if(!keepTaskPopups)for(const id of targetIds)dismissTaskPopups(scope,id);
    try{
      const container=typeof navigator!=='undefined'?navigator.serviceWorker:null;
      if(!container||typeof container.getRegistration!=='function')return Promise.resolve();
      return Promise.resolve(container.getRegistration()).then(async reg=>{
        if(!reg||typeof reg.getNotifications!=='function')return;
        const notes=await reg.getNotifications();
        const prefix='tailai:'+scope+':';
        for(const note of notes||[]){
          const noteData=note?.data||{};
          const sameTarget=noteData.scope===scope&&targetIds.has(String(noteData.id||''));
          let sameTag=false;
          const tag=String(note?.tag||'');
          if(!sameTarget&&tag.startsWith(prefix)){
            for(const id of targetIds){
              if(tag.startsWith(prefix+id+':')){sameTag=true;break;}
            }
          }
          if(sameTarget||sameTag){
            const shownAt=Number(note?.data?.shownAt||0);
            const ageMs=Number.isFinite(shownAt)&&shownAt>0?Math.max(0,Date.now()-shownAt):Infinity;
            // 刚弹出不足 8 秒的系统通知横幅仍在屏幕展示，延后到保护期结束再静默清除，避免半途硬拽缩回。
            if(!options?.immediate&&ageMs<SYSTEM_NOTIFY_BANNER_GRACE_MS){
              const t=setTimeout(()=>{try{note?.close?.();}catch(_){}},SYSTEM_NOTIFY_BANNER_GRACE_MS-ageMs);
              t?.unref?.();
            }else{
              try{note?.close?.();}catch(_){}
            }
          }
        }
      }).catch(()=>{});
    }catch(_){
      return Promise.resolve();
    }
  }
  // 跨设备已读/已确认后关闭本机对应系统通知栏通知与页面卡片。
  function closeSystemNotificationsForTarget(scope,id,options={}){
    return closeSystemNotificationsForTargets(scope,[id],options);
  }
  // 系统通知互斥记录：按「范围:目标」记录最近一次系统通知成功发出的时间，供网页卡片兜底判断。
  const swSystemNotifiedAt=new Map();
  // 记录系统通知已触达，并立即关闭右上角可能刚弹出的同目标卡片，最多保留 256 条并淘汰最早键。
  function noteSystemNotified(scope,id){
    const key=scope+':'+id;
    // 先删后写以刷新 Map 插入顺序，避免满 256 条时误淘汰刚活跃的最新键。
    swSystemNotifiedAt.delete(key);
    swSystemNotifiedAt.set(key,Date.now());
    while(swSystemNotifiedAt.size>256)swSystemNotifiedAt.delete(swSystemNotifiedAt.keys().next().value);
    dismissTaskPopups(scope,id);
  }
  // 15 秒内视为同一任务的系统通知有效窗口；超时记录顺手清除，避免长期占用内存。
  function hasRecentSystemNotify(scope,id){
    const key=scope+':'+id,ts=swSystemNotifiedAt.get(key);
    if(ts==null)return false;
    if(Date.now()-ts<15000)return true;
    swSystemNotifiedAt.delete(key);
    return false;
  }
  // 与后端 modules/push_hub.py 的 Web Push tag 规则保持一致，便于系统通知按同一 tag 覆盖去重。
  function buildSystemNotifyTag(scope,id,thread,finished,fallbackKey){
    if(scope==='cloud'&&thread?.last_msg_id!=null&&finished){
      // 待确认提醒的后缀对齐后端最终状态，避免同一条消息因状态别名产生两条通知。
      const status=finished==='needs_confirm'
        ? (thread?.last_status&&['done','error','interrupted','failed'].includes(thread.last_status)?thread.last_status:'done')
        : finished;
      return 'tailai:cloud:'+id+':msg:'+thread.last_msg_id+':'+status;
    }
    // PC 与无消息编号回退路径同样使用 tailai:<scope>:<id>: 前缀，便于系统覆盖与前缀清理。
    let token=String(fallbackKey ?? finished ?? 'done');
    // 通知去重键为 JSON 数组时提取原始 token，避免 tag 中混入序列化括号。
    try{
      const parsed=JSON.parse(token);
      if(Array.isArray(parsed)&&parsed.length>=3)token=String(parsed[2]);
    }catch(_){}
    if(scope==='pc'){
      const tokenPrefix='pc:'+id+':';
      if(token.startsWith(tokenPrefix))token=token.slice(tokenPrefix.length);
      return 'tailai:pc:'+id+':pc:'+id+':'+token;
    }
    return 'tailai:'+scope+':'+id+':'+token;
  }
  // 判断本设备是否存在可用的本地 Web Push：已授权、已订阅且对应事件开关未关闭。
  function hasActiveLocalWebPush(kind,scope){
    const config=state.pushConfig;
    if(!config||typeof config!=='object'||config.web_push_enabled===false)return false;
    if(typeof Notification==='undefined'||Notification.permission!=='granted')return false;
    const subscribed=Boolean(state.localPushEndpoint)||(typeof pushLocalSubscription==='function'&&Boolean(pushLocalSubscription(config)));
    if(!subscribed)return false;
    const evKey=scope==='pc'&&kind!=='error'?'pc_done':kind;
    return config.events?.[evKey]!==false;
  }
  function openTaskTarget(scope,id,fromCard=false){
    dismissTaskPopups(scope,id);
    let opening;
    if(scope==='pc'){closeSheet();state.sideScope='pc';opening=selectPcSession(id);}
    else if(scope==='cloud'&&fromCard&&!state.activePcSessionId&&id===state.activeThreadId){
      closeSheet();
      // 当前会话有待回答问题时优先精准定位，否则强制贴底，避免 follow=false 吞掉点击。
      const pending=state.activeThread?.pending_question;
      if(pending&&typeof locateInlinePendingQuestion==='function')locateInlinePendingQuestion(pending,{focus:true});
      else scrollBottom(true);
    }
    else opening=openInboxThread(id);
    return Promise.resolve(opening).catch(err=>showToast(err?.message||'打开会话失败'));
  }
  function showTaskCard({scope,id,title,kind,label,summary,duration}){
    if(isAuthLocked()||typeof document==='undefined'||!document.createElement)return false;
    const stack=$('taskPopupStack');if(!stack?.appendChild)return false;
    stack.hidden=false;
    const el=document.createElement('article');el.className='task-popup '+kind;
    el.innerHTML=`<div class="task-popup-head"><span class="task-popup-label">${label}</span>${duration?`<small>${escapeHtml(duration)}</small>`:''}${scope==='pc'?'<small>本机 PC</small>':''}<button type="button" data-dismiss aria-label="关闭提醒">×</button></div><strong>${escapeHtml(title)}</strong><p>${escapeHtml(summary)}</p><button type="button" class="task-popup-view">查看</button>`;
    let remaining=kind==='done'?6000:8000,started=0,timer=null,hover=false,focus=false;
    function sync(){
      if(document.hidden||hover||focus){if(timer!==null){clearTimeout(timer);remaining-=Date.now()-started;timer=null;}}
      else if(timer===null){started=Date.now();timer=setTimeout(remove,Math.max(0,remaining));}
    }
    function remove(){clearTimeout(timer);document.removeEventListener('visibilitychange',sync);taskCards.delete(card);el.remove();}
    const card={scope,id,remove};if(taskCards.size===3)taskCards.values().next().value.remove();
    taskCards.add(card);stack.appendChild(el);
    el.onmouseenter=()=>{hover=true;sync();};el.onmouseleave=()=>{hover=false;sync();};
    el.addEventListener('focusin',()=>{focus=true;sync();});el.addEventListener('focusout',event=>{focus=el.contains(event.relatedTarget);sync();});
    el.onclick=event=>{
      if(!event.target.closest('[data-dismiss]'))return openTaskTarget(scope,id,true);
      remove();
      if(scope==='cloud'){
        const thread=state.threads.find(item=>item.id===id);
        const item=inboxRemote?.get(id) ?? (thread && inferredInbox(thread));
        markThreadRead(id);
        if(item)void ackInbox([item],true).catch(err=>showToast('待办操作失败：'+err.message));
      }else if(scope==='pc')clearPcSessionUnread(id);
    };
    document.addEventListener('visibilitychange',sync);sync();return true;
  }
  function notifyInbox(thread,finished,scope='cloud'){
    if(!thread?.id||thread.running||(scope==='cloud' && isThreadArchived(thread.id))||!['done','needs_confirm','error','interrupted','failed'].includes(finished))return;
    const interrupted=scope==='cloud'&&isInterruptedInboxThread(thread);
    const {id}=thread, error=interrupted||['error','interrupted','failed'].includes(finished);
    const kind=error?'error':finished==='needs_confirm'||inferredInbox(thread)?.kind==='needs_confirm'?'needs_confirm':'done';
    const label={done:'任务已完成',needs_confirm:'任务已完成 · 待确认',error:'任务异常中断'}[kind];
    const title=thread.title||(scope==='pc'?'本机 PC 会话':'云端会话'),summary=String(thread.error_text||thread.inbox_excerpt||thread.last_preview||label).replace(/\s+/g,' ').trim().slice(0,240);
    const ms=thread.duration_ms??thread.last_duration_ms,duration=ms>0?(ms<1000?'耗时 <1s':'耗时 '+fmtDuration(ms)):'';
    const tokens=[thread.taskRun,thread.last_msg_id,thread.last_done_at].filter(token=>token!=null);
    if(!tokens.length)tokens.push(thread.updated_at);
    const keys=tokens.map(token=>JSON.stringify([scope,id,token]));
    // 云端已本地忽略或服务端明确已读时，只记录已弹键并撤回本机旧通知，不再补弹。
    if(scope==='cloud'){
      const acked=localAckMatches({...thread,thread_id:id});
      const serverRead=thread.unread_done!==undefined&&thread.unread_done!==null&&Number(thread.unread_done)===0;
      if(acked||serverRead){
        keys.forEach(key=>rememberTask(notifiedInbox,key));
        closeSystemNotificationsForTarget('cloud',id);
        return;
      }
    }
    // 统一互斥去重：同一任务只要被系统通知或网页卡片任一路提醒过，就不再因双路重复事件重复提醒。
    if(keys.some(key=>notifiedInbox.has(key)||notifiedPopup.has(key)))return;
    // 同一目标刚发过系统通知时直接标记已提醒，不再补弹网页卡片。
    if(hasRecentSystemNotify(scope,id)){keys.forEach(key=>rememberTask(notifiedInbox,key));return;}
    // 网页卡片兜底：仅在系统通知确实未发出时调用，成功弹卡后记录到网页提醒集合。
    function showFallbackCard(){
      if(state.uiPrefs.task_popup_notify===false||keys.some(key=>notifiedPopup.has(key)||notifiedInbox.has(key))||hasRecentSystemNotify(scope,id))return false;
      if(!showTaskCard({scope,id,title,kind,label,summary,duration}))return false;
      keys.forEach(key=>rememberTask(notifiedPopup,key));
      return true;
    }
    // 当前正聚焦在目标会话时不发系统通知，交由网页卡片兜底。
    const current=id===(scope==='pc'?state.activePcSessionId:state.activeThreadId);
    const shouldSystemNotify=Boolean(state.uiPrefs.browser_notify)&&!(current&&pageFocused());
    if(shouldSystemNotify){
      const heading=({done:'任务已完成',needs_confirm:'待确认',error:'任务异常'})[kind]+' · '+title;
      const tag=buildSystemNotifyTag(scope,id,thread,interrupted&&!['error','interrupted','failed'].includes(finished)?'interrupted':finished,keys[0]);
      const options={body:[summary,duration].filter(Boolean).join(' · '),icon:'/static/apple-touch-icon.png',tag,data:{scope,id}};
      // 原生壳通知优先级最高，成功即记录并直接返回，确保不再弹网页卡片。
      if(typeof sendNativeShellNotify==='function'&&sendNativeShellNotify({title:heading,body:options.body,scope,id})){
        keys.forEach(key=>rememberTask(notifiedInbox,key));
        return true;
      }
      // 本机 Web Push 已覆盖时，必须在网页 Notification 之前短路，避免网页与 Service Worker 双弹。
      if(hasActiveLocalWebPush(kind,scope)){keys.forEach(key=>rememberTask(notifiedInbox,key));return;}
      if(typeof Notification!=='undefined'&&Notification.permission==='granted'){
        keys.forEach(key=>rememberTask(notifiedInbox,key));
        try{
          const note=new Notification(heading,options);
          note.onclick=()=>{window.focus();note.close();openTaskTarget(scope,id);};
          return;
        }catch{
          // 构造器被系统拒绝时改走 Service Worker；仍失败则撤销记录并回退网页卡片。
          const ready=typeof navigator!=='undefined'&&navigator.serviceWorker?.ready;
          const fallbackToCard=()=>{keys.forEach(key=>notifiedInbox.delete(key));persistNotifiedInbox();showFallbackCard();};
          if(ready&&typeof ready.then==='function'){
            ready.then(reg=>{if(typeof reg?.showNotification!=='function')throw Error('no showNotification');return reg.showNotification(heading,options);}).catch(fallbackToCard);
            return;
          }
          fallbackToCard();
          return;
        }
      }
    }
    // 未发出本地系统通知：本机 Web Push 会由服务端触发系统通知，同样不再弹网页卡片。
    if(hasActiveLocalWebPush(kind,scope)){keys.forEach(key=>rememberTask(notifiedInbox,key));return;}
    // 系统未通知时的最终兜底：在网页右上角弹出轻提示卡片。
    showFallbackCard();
  }
  // --- 待办收件箱与常驻主动任务 (Dots) 双页签工作台 ---
  const DOTS_PRESETS = {
    nodes: {
      title: '四机节点与服务巡检',
      schedule_kind: 'interval',
      schedule_expr: '60m',
      permission_mode: 'delegate',
      default_subagent: '',
      notify_policy: 'important',
      thread_mode: 'reuse',
      goal_prompt: '检查四机节点 Tailscale 连通性与面板核心服务健康状态；若全部正常则静默通过，若发现节点离线、接口异常或需重启服务，请汇总诊断详情并提出待确认方案。'
    },
    quotas: {
      title: '多账号配额余量预警',
      schedule_kind: 'daily',
      schedule_expr: '09:30',
      permission_mode: 'plan',
      default_subagent: '',
      notify_policy: 'important',
      thread_mode: 'reuse',
      goal_prompt: '只读巡检并汇总各内置引擎及外部 CLI 多账号剩余限额与重置窗口；若全部账号剩余额度不低于 20% 则静默通过，若任一账号低于 20% 或鉴权失效则主动提醒。'
    },
    git: {
      title: '工作区变更与待办日报',
      schedule_kind: 'daily',
      schedule_expr: '21:00',
      permission_mode: 'plan',
      default_subagent: '',
      notify_policy: 'always',
      thread_mode: 'reuse',
      goal_prompt: '只读巡检当前工作区仓库当日未提交改动、分支状态与近期任务进展，生成清晰简明的晚间日报摘要。'
    }
  };

  const DOTS_SCHED_META = {
    interval: {
      label: '固定间隔',
      placeholder: '间隔分钟（5~10080）',
      defaultExpr: '60m',
      quick: ['15m', '30m', '60m', '360m', '1440m']
    },
    daily: {
      label: '每日定时',
      placeholder: '24 小时制 HH:MM',
      defaultExpr: '09:00',
      quick: ['09:00', '09:30', '12:30', '21:00']
    },
    cron: {
      label: '定时表达式',
      placeholder: '5 段 Cron（分 时 日 月 周）',
      defaultExpr: '0 */2 * * *',
      quick: ['0 */2 * * *', '0 9 * * 1-5']
    },
    once: {
      label: '单次延时',
      placeholder: '相对延时 +Nm',
      defaultExpr: '+15m',
      quick: ['+15m', '+60m']
    }
  };

  let dotsLoadSeq = 0;
  let dotsSaving = false;
  const dotsRunNowBusy = new Set();

  // 构造双页签弹窗外壳 HTML（保持 #inboxPanel 立即挂载，100% 兼容现有收件箱契约）
  function inboxDotsShellHtml(tab) {
    return `<div class="seg-tabs is-two inbox-dots-tabs"><button type="button" class="seg-tab ${tab==="inbox"?"is-active":""}" data-inbox-tab="inbox">待处理事项 <span class="mono" id="inboxTabCnt">${inboxItems().length}</span></button><button type="button" class="seg-tab ${tab==="dots"?"is-active":""}" data-inbox-tab="dots">常驻主动任务 (Dots) <span class="mono" id="dotsTabCnt">${Number(state.dotsSummary?.enabled || 0)}</span></button></div><section id="inboxPanel" ${tab==="dots"?"hidden":""}></section><section id="dotsPanel" ${tab==="inbox"?"hidden":""}></section>`;
  }

  // 创建常驻任务表单草稿默认值
  function createDotsDraft(overrides = {}) {
    const defWs = state.workspaceDir || state.workspaces?.[0]?.path || '/data/apps/tail-ai-hub/workspaces/default';
    const defEngine = restoreCliChoice(state.selectedEngine || 'agy').engine;
    const defAcc = engineGroup(defEngine).active;
    const draft = Object.assign({
      id: '',
      title: '',
      goal_prompt: '',
      schedule_kind: 'interval',
      schedule_expr: '60m',
      workspace_dir: defWs,
      engine: defEngine,
      account_id: defAcc,
      permission_mode: 'delegate',
      default_subagent: '',
      notify_policy: 'important',
      thread_mode: 'reuse',
      quota_guard_pct: 90
    }, overrides);
    if (isLegacyProvider(draft.engine)) {
      const target = legacyCliTarget(draft.engine);
      draft.engine = target?.engine || restoreCliChoice(draft.engine).engine;
      draft.account_id = target?.account || engineGroup(draft.engine).active;
    }
    if (isLegacyProvider(draft.default_subagent)) draft.default_subagent = legacyCliTarget(draft.default_subagent)?.engine || '';
    return draft;
  }

  // 同步表单输入框中的实时文本至 state.dotsDraft，防止胶囊切换重绘时丢失输入
  function syncDotsDraftInputs() {
    if (!state.dotsDraft || typeof document === 'undefined' || !document.querySelector) return;
    const form = document.querySelector('#dotsTaskForm');
    if (!form) return;
    const titleInp = form.querySelector('#dotsTitleInp');
    const goalInp = form.querySelector('#dotsGoalInp');
    const exprInp = form.querySelector('#dotsSchedExprInp');
    const quotaInp = form.querySelector('#dotsQuotaGuardInp');
    if (titleInp) state.dotsDraft.title = titleInp.value;
    if (goalInp) state.dotsDraft.goal_prompt = goalInp.value;
    if (exprInp) state.dotsDraft.schedule_expr = exprInp.value;
    if (quotaInp) state.dotsDraft.quota_guard_pct = quotaInp.value;
  }

  // 将调度规则格式化为人类可读标签
  function formatDotsSchedule(kind, expr) {
    const k = String(kind || 'interval').toLowerCase();
    const raw = String(expr || '').trim();
    if (k === 'interval') {
      const m = raw.match(/^([+-]?\d+)[mM]?$/);
      return m ? `每 ${Number(m[1])} 分钟` : `每 ${raw}`;
    }
    if (k === 'daily') return `每日 ${raw}`;
    if (k === 'cron') return `Cron: ${raw}`;
    if (k === 'once') {
      if (raw.startsWith('+') || /[mM]$/.test(raw)) return `单次 ${raw}`;
      const ts = Number(raw);
      return Number.isFinite(ts) && ts > 0 ? `单次 ${fmtShortTime(ts) || raw}` : `单次 ${raw}`;
    }
    return raw;
  }

  // 获取常驻任务引擎与指定账号的可读组合名称
  function formatDotsEngineAccount(engine, accountId) {
    const eid = String(engine || 'agy');
    const engLabel = cleanEngineTitle(eid);
    if (eid.startsWith('custom_')) return engLabel;
    const accId = accountId || (typeof engineGroup === 'function' ? engineGroup(eid).active : '') || '';
    if (!accId) return engLabel;
    const items = state.engineAccounts?.[eid]?.items;
    const found = Array.isArray(items) ? items.find((x) => x.id === accId) : null;
    const accLabel = typeof accountName === 'function' && (accId === 'default' || found || gatewayAccountBinding(eid,accId))
      ? accountName(eid,accId) : found?.name || (accId === 'default' ? '默认账号' : accId);
    return `${engLabel} · ${accLabel}`;
  }

  // 常驻任务状态视觉元数据（左色条颜色与徽标文案）
  function dotsStatusVisual(task, isRunRow = false) {
    if (!isRunRow && !task.enabled) {
      return {
        cls: 'is-paused',
        border: 'var(--line-strong)',
        label: '已暂停',
        badgeStyle: 'color:var(--ink-3);background:var(--surface);border:1px solid var(--line-strong);'
      };
    }
    const st = String((isRunRow ? task.status : task.last_status) || 'idle');
    if (st === 'running') {
      return {
        cls: 'is-running',
        border: 'var(--ok)',
        label: '运行中',
        badgeStyle: 'color:var(--ok);background:color-mix(in srgb,var(--ok) 13%,transparent);border:1px solid color-mix(in srgb,var(--ok) 32%,transparent);'
      };
    }
    if (st === 'needs_confirm') {
      return {
        cls: 'is-needs_confirm',
        border: 'var(--warn)',
        label: '待确认',
        badgeStyle: 'color:var(--warn);background:color-mix(in srgb,var(--warn) 14%,transparent);border:1px solid color-mix(in srgb,var(--warn) 34%,transparent);'
      };
    }
    if (st === 'error') {
      return {
        cls: 'is-error',
        border: 'var(--err)',
        label: '执行异常',
        badgeStyle: 'color:var(--err);background:color-mix(in srgb,var(--err) 13%,transparent);border:1px solid color-mix(in srgb,var(--err) 34%,transparent);'
      };
    }
    if (st === 'skipped_near_limit') {
      return {
        cls: 'is-skipped_near_limit',
        border: 'var(--warn)',
        label: '额度已暂缓',
        badgeStyle: 'color:var(--warn);background:color-mix(in srgb,var(--warn) 10%,transparent);border:1px solid color-mix(in srgb,var(--warn) 28%,transparent);'
      };
    }
    if (st === 'ok_silent') {
      return {
        cls: 'is-ok_silent',
        border: 'var(--accent)',
        label: '静默正常',
        badgeStyle: 'color:var(--accent);background:var(--accent-soft);border:1px solid color-mix(in srgb,var(--accent) 30%,transparent);'
      };
    }
    if (st === 'notified') {
      return {
        cls: 'is-notified',
        border: 'var(--accent)',
        label: '已提醒',
        badgeStyle: 'color:var(--accent);background:var(--accent-soft);border:1px solid color-mix(in srgb,var(--accent) 30%,transparent);'
      };
    }
    return {
      cls: 'is-idle',
      border: 'color-mix(in srgb,var(--accent) 55%,var(--line-strong))',
      label: '待调度',
      badgeStyle: 'color:var(--ink-2);background:var(--surface);border:1px solid var(--line-strong);'
    };
  }

  // 渲染顶部统计概览条与快捷预设胶囊
  function renderDotsHeaderHtml() {
    const sum = state.dotsSummary || {};
    const statsText = `启用中 ${Number(sum.enabled || 0)} · 运行中 ${Number(sum.running || 0)} · 待确认 ${Number(sum.needs_confirm || 0)} · 今日静默巡检 ${Number(sum.silent_today || 0)} 次 / 提醒 ${Number(sum.notified_today || 0)} 次`;
    const presets = [
      ['nodes', '四机节点与服务巡检'],
      ['quotas', '多账号配额余量预警'],
      ['git', '工作区变更与待办日报']
    ].map(([key, label]) => `<button type="button" class="mini-seg" data-dots-preset="${key}">✦ ${escapeHtml(label)}</button>`).join('');
    return `
      <div class="inbox-bar dots-overview-bar" style="margin-bottom:8px;">
        <div class="dots-summary-text" style="font-size:12.6px;color:var(--ink-2);font-weight:530;">${escapeHtml(statsText)}</div>
        <div class="inbox-tools">
          <button type="button" class="soft-btn is-sm" data-cowork-open="cron">Cron 自然语言速填</button>
          <button type="button" class="soft-btn is-sm" data-dots-action="refresh"><span data-ic>${ICONS.retry}</span><span>刷新</span></button>
          <button type="button" class="solid-btn is-sm" data-dots-action="new">+ 新建常驻任务</button>
        </div>
      </div>
      <div class="dots-presets-strip" style="display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-bottom:10px;">
        <span style="font-size:11.8px;color:var(--ink-3);">一键模板：</span>
        <div class="effort-pills" data-mc-no-slider>${presets}</div>
      </div>
    `;
  }

  // 渲染新建 / 编辑常驻任务折叠圆角表单（全胶囊交互，输入框 >=16px 防移动端缩放）
  function renderDotsFormHtml() {
    if (!state.dotsFormOpen) return '';
    if (!state.dotsDraft) state.dotsDraft = createDotsDraft();
    const d = state.dotsDraft;
    const schedKind = DOTS_SCHED_META[d.schedule_kind] ? d.schedule_kind : 'interval';
    const schedMeta = DOTS_SCHED_META[schedKind];

    // 工作区列表（若编辑任务包含额外目录则自动补齐显示）
    const baseWs = state.workspaces?.length
      ? state.workspaces.slice()
      : [{ name: '默认工作区', path: state.workspaceDir || '/data/apps/tail-ai-hub/workspaces/default' }];
    if (d.workspace_dir && !baseWs.some((w) => normWsPath(w.path) === normWsPath(d.workspace_dir))) {
      baseWs.push({ name: workspaceLabelForPath(d.workspace_dir), path: d.workspace_dir });
    }
    const wsPills = baseWs.map((ws) => {
      const active = normWsPath(d.workspace_dir) === normWsPath(ws.path);
      const label = workspaceDisplayName(ws.name || basenamePath(ws.path) || ws.path);
      return `<button type="button" class="mini-seg ${active ? 'is-active' : ''}" data-dots-ws="${escapeHtml(ws.path)}" title="${escapeHtml(ws.path)}">${escapeHtml(label)}</button>`;
    }).join('');

    // 可用引擎与所选内置引擎的多账号胶囊
    const nativeEngines = nativeCliEngines();
    const baseEngines = nativeEngines.length
      ? nativeEngines
      : [
          { id: 'agy', name: cleanEngineTitle('agy') },
          { id: 'codex', name: 'Codex' },
          { id: 'claude', name: 'Claude' },
          { id: 'glm', name: 'GLM Coding' },
          { id: 'kimi', name: 'Kimi Code' }
        ];
    if (d.engine && !isLegacyProvider(d.engine) && !baseEngines.some((e) => e.id === d.engine)) {
      baseEngines.push({ id: d.engine, name: cleanEngineTitle(d.engine) });
    }
    const enginePills = baseEngines.map((eng) => {
      const active = d.engine === eng.id;
      return `<button type="button" class="mini-seg ${active ? 'is-active' : ''}" data-dots-engine="${escapeHtml(eng.id)}">${escapeHtml(cleanEngineTitle(eng.id))}</button>`;
    }).join('');

    const accItems = state.engineAccounts?.[d.engine]?.items || [];
    const curAcc = d.account_id || accItems[0]?.id || '';
    const accountRowHtml = accItems.length
      ? `<div style="margin-top:7px;">
          <span class="field-label" style="display:block;margin-bottom:4px;font-size:12px;color:var(--ink-2);">运行账号（绑定指定账号分摊配额）</span>
          <div class="effort-pills">
            ${accItems.map((acc) => `<button type="button" class="mini-seg ${curAcc === acc.id ? 'is-active' : ''}" data-dots-account="${escapeHtml(acc.id)}">${escapeHtml(acc.name || acc.id)}</button>`).join('')}
          </div>
        </div>`
      : '';

    // 权限把关模式与 delegate 目标子代理胶囊
    const permChoices = [
      ['delegate', '主审把关（推荐）'],
      ['plan', '只读巡检'],
      ['auto', '低风险自动执行']
    ];
    const permPills = permChoices.map(([val, label]) => (
      `<button type="button" class="mini-seg ${d.permission_mode === val ? 'is-active' : ''}" data-dots-perm="${val}">${escapeHtml(label)}</button>`
    )).join('');

    const subChoices = [
      ['', '跟随默认'],
      ['agy', 'agy'],
      ['codex', 'codex'],
      ['claude', 'claude']
    ];
    const subRowHtml = d.permission_mode === 'delegate'
      ? `<div style="margin-top:7px;">
          <span class="field-label" style="display:block;margin-bottom:4px;font-size:12px;color:var(--ink-2);">转发目标子代理（可选）</span>
          <div class="effort-pills">
            ${subChoices.map(([val, label]) => `<button type="button" class="mini-seg ${(d.default_subagent || '') === val ? 'is-active' : ''}" data-dots-sub="${val}">${escapeHtml(val ? cleanEngineTitle(val) : label)}</button>`).join('')}
          </div>
        </div>`
      : '';

    // 调度频率与常用快捷胶囊
    const schedKindPills = Object.entries(DOTS_SCHED_META).map(([k, meta]) => (
      `<button type="button" class="mini-seg ${schedKind === k ? 'is-active' : ''}" data-dots-sched="${k}">${escapeHtml(meta.label)}</button>`
    )).join('');
    const quickPills = schedMeta.quick.map((q) => (
      `<button type="button" class="mini-seg mono ${String(d.schedule_expr || '').trim() === q ? 'is-active' : ''}" data-dots-quick="${escapeHtml(q)}">${escapeHtml(q)}</button>`
    )).join('');

    // 提醒策略与会话策略二选一胶囊
    const notifyPills = [
      ['important', '异常或待确认时提醒'],
      ['always', '每次完成均提醒']
    ].map(([val, label]) => (
      `<button type="button" class="mini-seg ${(d.notify_policy || 'important') === val ? 'is-active' : ''}" data-dots-notify="${val}">${escapeHtml(label)}</button>`
    )).join('');

    const threadModePills = [
      ['reuse', '复用常驻会话'],
      ['new_each', '每次新建会话']
    ].map(([val, label]) => (
      `<button type="button" class="mini-seg ${(d.thread_mode || 'reuse') === val ? 'is-active' : ''}" data-dots-tmode="${val}">${escapeHtml(label)}</button>`
    )).join('');

    return `
      <form id="dotsTaskForm" class="custom-form-box dots-form-card" style="padding:14px;margin-bottom:12px;border:1px solid var(--line-strong);border-radius:14px;background:var(--surface-soft);display:flex;flex-direction:column;gap:10px;">
        <div class="dots-card-head" style="gap:4px 8px;align-items:baseline;">
          <strong style="font-size:13.8px;flex:none;">${d.id ? '编辑常驻主动任务' : '新建常驻主动任务'}</strong>
          <small style="flex:1 1 140px;min-width:0;color:var(--ink-3);font-size:11.8px;">高风险操作转人工确认</small>
        </div>
        <div>
          <label class="field-label" for="dotsTitleInp" style="display:block;margin-bottom:4px;font-size:12.2px;color:var(--ink-2);">任务名称</label>
          <input id="dotsTitleInp" class="clean-input" maxlength="80" required placeholder="输入任务名称" value="${escapeHtml(d.title || '')}" autocomplete="off">
        </div>
        <div>
          <label class="field-label" for="dotsGoalInp" style="display:block;margin-bottom:4px;font-size:12.2px;color:var(--ink-2);">持续目标与检查指令</label>
          <textarea id="dotsGoalInp" class="clean-input" rows="3" style="height:auto;padding:10px 12px;line-height:1.55;" required placeholder="说明要持续盯住什么、什么情况静默通过、什么情况提醒或提请人工确认…">${escapeHtml(d.goal_prompt || '')}</textarea>
        </div>
        <div>
          <span class="field-label" style="display:block;margin-bottom:5px;font-size:12.2px;color:var(--ink-2);">调度频率</span>
          <div class="effort-pills" style="margin-bottom:7px;">${schedKindPills}</div>
          <div style="display:flex;flex-direction:column;gap:6px;">
            <input id="dotsSchedExprInp" class="clean-input mono" required placeholder="${escapeHtml(schedMeta.placeholder)}" value="${escapeHtml(d.schedule_expr || '')}" autocomplete="off">
            <div class="effort-pills"><span style="font-size:11.5px;color:var(--ink-3);align-self:center;margin-right:2px;">快捷值：</span>${quickPills}</div>
          </div>
        </div>
        <div>
          <span class="field-label" style="display:block;margin-bottom:5px;font-size:12.2px;color:var(--ink-2);">执行工作区</span>
          <div class="effort-pills">${wsPills}</div>
        </div>
        <div>
          <span class="field-label" style="display:block;margin-bottom:5px;font-size:12.2px;color:var(--ink-2);">转发主引擎与指定账号</span>
          <div class="effort-pills">${enginePills}</div>
          ${accountRowHtml}
        </div>
        <div>
          <span class="field-label" style="display:block;margin-bottom:5px;font-size:12.2px;color:var(--ink-2);">把关模式与子代理</span>
          <div class="effort-pills">${permPills}</div>
          ${subRowHtml}
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));gap:10px;">
          <div>
            <span class="field-label" style="display:block;margin-bottom:5px;font-size:12.2px;color:var(--ink-2);">提醒策略</span>
            <div class="effort-pills">${notifyPills}</div>
          </div>
          <div>
            <span class="field-label" style="display:block;margin-bottom:5px;font-size:12.2px;color:var(--ink-2);">会话策略</span>
            <div class="effort-pills">${threadModePills}</div>
          </div>
        </div>
        <div>
          <label class="field-label" for="dotsQuotaGuardInp" style="display:block;margin-bottom:4px;font-size:12.2px;color:var(--ink-2);">额度保护阈值（%）</label>
          <input id="dotsQuotaGuardInp" name="quota_guard_pct" type="number" inputmode="numeric" min="1" max="100" step="1" class="clean-input mono" placeholder="默认 90，留空关闭" value="${escapeHtml(d.quota_guard_pct === '' || d.quota_guard_pct == null ? '' : d.quota_guard_pct)}" autocomplete="off">
          <small style="display:block;margin-top:4px;color:var(--ink-3);font-size:11.5px;line-height:1.45;">账号额度使用率达到该百分比时暂缓跳过本轮；默认 90%，留空或填 0 关闭额度保护。</small>
        </div>
        <div class="quota-actions" style="display:flex;justify-content:flex-end;gap:8px;margin-top:2px;">
          <button type="button" class="soft-btn" data-dots-action="cancel-form">取消</button>
          <button type="submit" class="solid-btn">${d.id ? '保存并启用' : '保存并启用'}</button>
        </div>
      </form>
    `;
  }

  // 渲染单条任务的展开历史运行记录明细
  function renderDotsRunsHtml(taskId) {
    const entry = state.dotsRunsMap?.[taskId];
    if (!entry || !entry.open) return '';
    if (entry.loading && !(entry.items && entry.items.length)) {
      return '<div class="dots-runs-box" style="margin-top:10px;padding:10px 12px;border-radius:10px;background:var(--surface);border:1px solid var(--line);font-size:12px;color:var(--ink-3);">正在加载最近运行记录…</div>';
    }
    const runs = Array.isArray(entry.items) ? entry.items : [];
    if (!runs.length) {
      return '<div class="dots-runs-box" style="margin-top:10px;padding:10px 12px;border-radius:10px;background:var(--surface);border:1px solid var(--line);font-size:12px;color:var(--ink-3);">暂无历史运行记录</div>';
    }
    const rowsHtml = runs.map((r) => {
      const vis = dotsStatusVisual(r, true);
      const trig = r.trigger_kind === 'manual' ? '手动触发' : '定时调度';
      const dur = Number(r.duration_ms) > 0 ? fmtDuration(r.duration_ms) : (r.status === 'running' ? '进行中' : '—');
      const started = Number(r.started_at) > 0 ? fmtFullTime(r.started_at) : '—';
      const isSkipped = r.status === 'skipped_near_limit' || r.outcome === 'skipped_near_limit';
      const skipReason = String(r.skip_reason || r.reason || r.error_text || '').trim();
      const summaryText = String(r.summary || '').trim()
        || (isSkipped ? (skipReason || '当前账号额度接近保护阈值，已暂缓本轮运行') : '正在运行中…');
      return `
        <div class="dots-run-row${isSkipped ? ' is-skipped_near_limit' : ''}" style="padding:7px 0;border-bottom:1px solid var(--line);display:flex;flex-direction:column;gap:3px;">
          <div style="display:flex;align-items:center;flex-wrap:wrap;gap:6px;font-size:11.6px;">
            <span style="padding:1px 6px;border-radius:5px;font-size:10.8px;font-weight:600;${vis.badgeStyle}">${escapeHtml(vis.label)}</span>
            <span class="opt-tag">${escapeHtml(trig)}</span>
            <span class="mono" style="color:var(--ink-3);">${escapeHtml(started)} · 耗时 ${escapeHtml(dur)}</span>
          </div>
          <div style="font-size:12.2px;color:${isSkipped ? 'var(--warn)' : 'var(--ink-2)'};line-height:1.5;">${escapeHtml(summaryText)}</div>
          ${isSkipped && skipReason && !summaryText.includes(skipReason) ? `<div style="font-size:11.5px;color:var(--ink-3);line-height:1.45;">跳过原因：${escapeHtml(skipReason)}</div>` : ''}
        </div>
      `;
    }).join('');
    return `<div class="dots-runs-box" style="margin-top:10px;padding:8px 12px;border-radius:10px;background:var(--surface);border:1px solid var(--line);"><div style="font-size:11.5px;font-weight:600;color:var(--ink-3);margin-bottom:4px;">最近 ${runs.length} 条运行明细</div>${rowsHtml}</div>`;
  }

  // 渲染常驻任务卡片列表
  function renderDotsListHtml() {
    if (state.dotsLoading && !(state.dotsTasks && state.dotsTasks.length)) {
      return '<div class="inbox-empty">正在加载常驻任务…</div>';
    }
    const tasks = Array.isArray(state.dotsTasks) ? state.dotsTasks : [];
    if (!tasks.length) {
      return '<div class="inbox-empty">暂无常驻任务，可选用上方模板或点击「+ 新建常驻任务」开启定时执行。</div>';
    }
    const permTagMap = { delegate: '主审把关', plan: '只读巡检', auto: '自动执行' };
    return tasks.map((task) => {
      const tid = String(task.id || '');
      const vis = dotsStatusVisual(task, false);
      const schedLabel = formatDotsSchedule(task.schedule_kind, task.schedule_expr);
      const engAccLabel = formatDotsEngineAccount(task.engine, task.account_id);
      const permLabel = permTagMap[task.permission_mode] || task.permission_mode || '主审把关';
      const nextText = task.enabled
        ? (Number(task.next_run_at) > 0 ? fmtFullTime(task.next_run_at) : '等待排期')
        : '已暂停';
      const lastText = Number(task.last_run_at) > 0 ? fmtFullTime(task.last_run_at) : '尚未运行';
      const skippedTask = task.last_status === 'skipped_near_limit';
      const summaryText = String(task.last_summary || '').trim()
        || (skippedTask ? '当前账号额度接近保护阈值，已暂缓本轮运行' : '尚未运行');
      const isBusyRun = task.last_status === 'running' || dotsRunNowBusy.has(tid);
      const runsOpen = Boolean(state.dotsRunsMap?.[tid]?.open);
      const confirmDel = state.dotsConfirmDeleteId === tid;

      return `
        <article class="dots-card ${vis.cls}" data-dots-id="${escapeHtml(tid)}" style="margin-bottom:10px;padding:12px 14px;border:1px solid var(--line);border-left:3.5px solid ${vis.border};border-radius:13px;background:var(--surface-soft);">
          <div class="inbox-card-head" style="justify-content:space-between;align-items:flex-start;">
            <div style="display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0;">
              <small style="padding:1.5px 7px;border-radius:6px;font-size:11px;font-weight:600;${vis.badgeStyle}">${escapeHtml(vis.label)}</small>
              <strong style="font-size:13.8px;font-weight:620;color:var(--ink);">${escapeHtml(task.title || '未命名常驻任务')}</strong>
              <span class="opt-tag mono">${escapeHtml(schedLabel)}</span>
              <span class="opt-tag">${escapeHtml(engAccLabel)}</span>
              <span class="opt-tag">${escapeHtml(permLabel)}${task.permission_mode === 'delegate' && task.default_subagent ? ' → ' + escapeHtml(task.default_subagent) : ''}</span>
            </div>
          </div>
          <p class="inbox-excerpt" style="margin:7px 0 5px !important;">${escapeHtml(summaryText)}</p>
          <p class="inbox-meta mono" style="margin:0 0 10px !important;">下次触发：${escapeHtml(nextText)} · 上次运行：${escapeHtml(lastText)} · 累计 ${Number(task.run_count || 0)} 次 · ${escapeHtml(workspaceLabelForPath(task.workspace_dir))}</p>
          <div class="inbox-tools inbox-card-actions" style="display:flex;flex-wrap:wrap;gap:6px;">
            <button type="button" class="soft-btn is-sm" data-dots-action="toggle" aria-pressed="${Boolean(task.enabled)}">${task.enabled ? '暂停' : '启用'}</button>
            <button type="button" class="soft-btn is-sm" data-dots-action="run-now" ${isBusyRun ? 'disabled' : ''}>${isBusyRun ? '运行中…' : '▶ 立即运行'}</button>
            ${task.bound_thread_id ? '<button type="button" class="soft-btn is-sm" data-dots-action="open-thread">查看对话</button>' : ''}
            <button type="button" class="soft-btn is-sm" data-dots-action="runs" aria-expanded="${runsOpen}">${runsOpen ? '收起记录' : '运行记录'}</button>
            <button type="button" class="soft-btn is-sm" data-dots-action="edit">编辑</button>
            ${confirmDel
              ? '<button type="button" class="soft-btn is-sm is-danger" style="color:var(--err);border-color:color-mix(in srgb,var(--err) 45%,transparent);" data-dots-action="confirm-delete">确认删除</button><button type="button" class="soft-btn is-sm" data-dots-action="cancel-delete">取消</button>'
              : '<button type="button" class="soft-btn is-sm" data-dots-action="delete">删除</button>'}
          </div>
          ${renderDotsRunsHtml(tid)}
        </article>
      `;
    }).join('');
  }

  // 绘制常驻主动任务面板；当用户正在表单输入框打字时仅局部刷新头部与列表，保护输入焦点与法输入态
  function paintDotsPanel(forceForm = false) {
    const dotsCnt = typeof document !== 'undefined' && document.querySelector ? document.querySelector('#dotsTabCnt') : null;
    if (dotsCnt) dotsCnt.textContent = String(Number(state.dotsSummary?.enabled || 0));
    const panel = typeof document !== 'undefined' && document.querySelector ? document.querySelector('#dotsPanel') : null;
    if (!panel || $('sheetOverlay')?.hidden) return;
    syncDotsDraftInputs();

    let headSlot = panel.querySelector?.('[data-dots-head]');
    let formSlot = panel.querySelector?.('[data-dots-form-slot]');
    let listSlot = panel.querySelector?.('[data-dots-list]');
    if (!headSlot || !formSlot || !listSlot) {
      panel.innerHTML = '<div data-dots-head></div><div data-dots-form-slot></div><div data-dots-list></div>';
      headSlot = panel.querySelector('[data-dots-head]');
      formSlot = panel.querySelector('[data-dots-form-slot]');
      listSlot = panel.querySelector('[data-dots-list]');
    }

    headSlot.innerHTML = renderDotsHeaderHtml();
    const activeInForm = Boolean(!forceForm && state.dotsFormOpen && formSlot.querySelector('#dotsTaskForm') && formSlot.contains(document.activeElement));
    if (!activeInForm) {
      formSlot.innerHTML = renderDotsFormHtml();
    }
    listSlot.innerHTML = renderDotsListHtml();
  }

  // 拉取常驻任务列表及统计摘要（并在静默刷新时同步已展开的运行记录）
  async function loadDotsTasks(silent = false) {
    const seq = ++dotsLoadSeq;
    if (!silent && !(state.dotsTasks && state.dotsTasks.length)) {
      state.dotsLoading = true;
      paintDotsPanel(false);
    }
    try {
      const res = await apiFetch('/api/dots', { silent: Boolean(silent) });
      if (seq !== dotsLoadSeq) return;
      state.dotsTasks = Array.isArray(res.tasks) ? res.tasks : [];
      if (res.summary) state.dotsSummary = res.summary;
      state.dotsLoading = false;
      paintDotsPanel(false);
      if (typeof refreshOverview === 'function') refreshOverview();
      // 若有已展开运行记录的任务，在后台同步更新其最新 10 条记录
      for (const t of state.dotsTasks) {
        if (state.dotsRunsMap?.[t.id]?.open) {
          void refreshDotsTaskRuns(t.id, true);
        }
      }
    } catch (err) {
      if (seq !== dotsLoadSeq) return;
      state.dotsLoading = false;
      paintDotsPanel(false);
      if (!silent) showToast('读取常驻任务失败：' + (err.message || '请检查连接'));
    }
  }

  // 拉取指定常驻任务最近 10 条运行记录
  async function refreshDotsTaskRuns(taskId, silent = false) {
    try {
      const res = await apiFetch(`/api/dots/${encodeURIComponent(taskId)}/runs?limit=10`, { silent: Boolean(silent) });
      if (!state.dotsRunsMap[taskId]?.open) return;
      state.dotsRunsMap[taskId] = {
        open: true,
        loading: false,
        items: Array.isArray(res.runs) ? res.runs : []
      };
      paintDotsPanel(false);
    } catch (err) {
      if (state.dotsRunsMap[taskId]) state.dotsRunsMap[taskId].loading = false;
      paintDotsPanel(false);
      if (!silent) showToast('加载运行记录失败：' + (err.message || '请检查连接'));
    }
  }

  // 提交保存新建或编辑中的常驻主动任务
  async function saveDotsDraft() {
    if (dotsSaving || !state.dotsDraft) return;
    syncDotsDraftInputs();
    const d = state.dotsDraft;
    const title = String(d.title || '').trim();
    const goal = String(d.goal_prompt || '').trim();
    const expr = String(d.schedule_expr || '').trim();
    if (!title) {
      showToast('请填写任务名称');
      document.querySelector?.('#dotsTitleInp')?.focus?.();
      return;
    }
    if (!goal) {
      showToast('请填写持续目标与检查指令');
      document.querySelector?.('#dotsGoalInp')?.focus?.();
      return;
    }
    if (!expr) {
      showToast('请填写调度频率表达式');
      document.querySelector?.('#dotsSchedExprInp')?.focus?.();
      return;
    }
    const quotaRaw = String(d.quota_guard_pct ?? '').trim();
    const quotaNum = quotaRaw === '' ? 0 : Number(quotaRaw);
    let quotaGuardPct = null;
    if (quotaRaw !== '' && quotaNum !== 0) {
      if (!Number.isFinite(quotaNum) || !Number.isInteger(quotaNum) || quotaNum < 1 || quotaNum > 100) {
        showToast('额度保护阈值需填写 1–100 的整数，留空或填 0 关闭');
        document.querySelector?.('#dotsQuotaGuardInp')?.focus?.();
        return;
      }
      quotaGuardPct = quotaNum;
    }
    const payload = {
      title,
      goal_prompt: goal,
      workspace_dir: d.workspace_dir || state.workspaceDir || '/data/apps/tail-ai-hub/workspaces/default',
      schedule_kind: d.schedule_kind || 'interval',
      schedule_expr: expr,
      engine: d.engine || 'agy',
      account_id: d.account_id || 'default',
      permission_mode: d.permission_mode || 'delegate',
      default_subagent: d.permission_mode === 'delegate' ? (d.default_subagent || '') : '',
      notify_policy: d.notify_policy || 'important',
      thread_mode: d.thread_mode || 'reuse',
      quota_guard_pct: quotaGuardPct,
      enabled: true
    };
    dotsSaving = true;
    try {
      const isEdit = Boolean(d.id);
      const url = isEdit ? `/api/dots/${encodeURIComponent(d.id)}` : '/api/dots';
      const res = await apiFetch(url, {
        method: isEdit ? 'PATCH' : 'POST',
        body: JSON.stringify(payload)
      });
      if (res.summary) state.dotsSummary = res.summary;
      state.dotsFormOpen = false;
      state.dotsDraft = null;
      await loadDotsTasks(true);
      showToast(isEdit ? '常驻任务已保存并启用' : '常驻任务已创建并启用');
    } catch (err) {
      showToast(err.message || '保存常驻任务失败');
    } finally {
      dotsSaving = false;
    }
  }

  // 打开常驻主动任务 (Dots) 管理页签（支持可选预填目标指令）
  function openDotsSheet(prefillGoal = '') {
    state.inboxSheetTab = 'dots';
    state.dotsConfirmDeleteId = '';
    const goalText = String(prefillGoal || '').trim();
    if (goalText) {
      state.dotsFormOpen = true;
      state.dotsDraft = createDotsDraft({ goal_prompt: goalText });
    }
    openSheet('待办与常驻任务', inboxDotsShellHtml('dots'), true);
    paintDotsPanel(true);
    void loadDotsTasks();
  }
  if (typeof window !== 'undefined') window.openDotsSheet = openDotsSheet;

  // 处理双页签切换与常驻任务面板内的全部胶囊和卡片点击动作
  async function handleDotsPanelClick(btn) {
    const ds = btn.dataset || {};
    if (ds.dotsPreset) {
      const preset = DOTS_PRESETS[ds.dotsPreset];
      if (!preset) return;
      syncDotsDraftInputs();
      state.dotsConfirmDeleteId = '';
      state.dotsFormOpen = true;
      state.dotsDraft = createDotsDraft(preset);
      paintDotsPanel(true);
      document.querySelector?.('#dotsTaskForm')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      return;
    }
    if (ds.dotsSched !== undefined) {
      syncDotsDraftInputs();
      if (!state.dotsDraft) state.dotsDraft = createDotsDraft();
      if (state.dotsDraft.schedule_kind !== ds.dotsSched) {
        state.dotsDraft.schedule_kind = ds.dotsSched;
        state.dotsDraft.schedule_expr = DOTS_SCHED_META[ds.dotsSched]?.defaultExpr || '60m';
      }
      paintDotsPanel(true);
      return;
    }
    if (ds.dotsQuick !== undefined) {
      syncDotsDraftInputs();
      if (!state.dotsDraft) state.dotsDraft = createDotsDraft();
      state.dotsDraft.schedule_expr = ds.dotsQuick;
      paintDotsPanel(true);
      return;
    }
    if (ds.dotsWs !== undefined) {
      syncDotsDraftInputs();
      if (!state.dotsDraft) state.dotsDraft = createDotsDraft();
      state.dotsDraft.workspace_dir = ds.dotsWs;
      paintDotsPanel(true);
      return;
    }
    if (ds.dotsEngine !== undefined) {
      syncDotsDraftInputs();
      if (!state.dotsDraft) state.dotsDraft = createDotsDraft();
      if (state.dotsDraft.engine !== ds.dotsEngine) {
        state.dotsDraft.engine = ds.dotsEngine;
        state.dotsDraft.account_id = engineGroup(ds.dotsEngine).active;
      }
      paintDotsPanel(true);
      return;
    }
    if (ds.dotsAccount !== undefined) {
      syncDotsDraftInputs();
      if (!state.dotsDraft) state.dotsDraft = createDotsDraft();
      state.dotsDraft.account_id = ds.dotsAccount;
      paintDotsPanel(true);
      return;
    }
    if (ds.dotsPerm !== undefined) {
      syncDotsDraftInputs();
      if (!state.dotsDraft) state.dotsDraft = createDotsDraft();
      state.dotsDraft.permission_mode = ds.dotsPerm;
      paintDotsPanel(true);
      return;
    }
    if (ds.dotsSub !== undefined) {
      syncDotsDraftInputs();
      if (!state.dotsDraft) state.dotsDraft = createDotsDraft();
      state.dotsDraft.default_subagent = ds.dotsSub;
      paintDotsPanel(true);
      return;
    }
    if (ds.dotsNotify !== undefined) {
      syncDotsDraftInputs();
      if (!state.dotsDraft) state.dotsDraft = createDotsDraft();
      state.dotsDraft.notify_policy = ds.dotsNotify;
      paintDotsPanel(true);
      return;
    }
    if (ds.dotsTmode !== undefined) {
      syncDotsDraftInputs();
      if (!state.dotsDraft) state.dotsDraft = createDotsDraft();
      state.dotsDraft.thread_mode = ds.dotsTmode;
      paintDotsPanel(true);
      return;
    }

    const act = ds.dotsAction;
    if (!act) return;
    if (act === 'refresh') {
      await loadDotsTasks(false);
      showToast('已刷新常驻任务状态');
      return;
    }
    if (act === 'new') {
      state.dotsConfirmDeleteId = '';
      state.dotsFormOpen = true;
      state.dotsDraft = createDotsDraft();
      paintDotsPanel(true);
      document.querySelector?.('#dotsTitleInp')?.focus?.();
      return;
    }
    if (act === 'cancel-form') {
      state.dotsFormOpen = false;
      state.dotsDraft = null;
      paintDotsPanel(true);
      return;
    }

    const card = btn.closest?.('[data-dots-id]');
    const taskId = card?.dataset?.dotsId;
    if (!taskId) return;
    const task = (state.dotsTasks || []).find((t) => String(t.id) === String(taskId));

    if (act === 'toggle') {
      if (!task) return;
      const nextEnabled = !task.enabled;
      const res = await apiFetch(`/api/dots/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: nextEnabled })
      });
      if (res.task) Object.assign(task, res.task);
      if (res.summary) state.dotsSummary = res.summary;
      paintDotsPanel(false);
      if (typeof refreshOverview === 'function') refreshOverview();
      showToast(nextEnabled ? '常驻任务已启用' : '常驻任务已暂停');
      return;
    }
    if (act === 'run-now') {
      if (dotsRunNowBusy.has(taskId)) return;
      dotsRunNowBusy.add(taskId);
      paintDotsPanel(false);
      try {
        const res = await apiFetch(`/api/dots/${encodeURIComponent(taskId)}/run-now`, {
          method: 'POST',
          body: '{}'
        });
        if (task && res.task) Object.assign(task, res.task);
        if (res.summary) state.dotsSummary = res.summary;
        showToast('已启动后台巡检');
        await loadDotsTasks(true);
      } finally {
        dotsRunNowBusy.delete(taskId);
        paintDotsPanel(false);
      }
      return;
    }
    if (act === 'open-thread') {
      if (task?.bound_thread_id) {
        await openInboxThread(task.bound_thread_id);
      }
      return;
    }
    if (act === 'runs') {
      const cur = state.dotsRunsMap[taskId];
      if (cur?.open) {
        cur.open = false;
        paintDotsPanel(false);
      } else {
        state.dotsRunsMap[taskId] = { open: true, loading: true, items: cur?.items || [] };
        paintDotsPanel(false);
        await refreshDotsTaskRuns(taskId, false);
      }
      return;
    }
    if (act === 'edit') {
      if (!task) return;
      state.dotsConfirmDeleteId = '';
      state.dotsFormOpen = true;
      state.dotsDraft = createDotsDraft({
        id: task.id,
        title: task.title || '',
        goal_prompt: task.goal_prompt || '',
        schedule_kind: task.schedule_kind || 'interval',
        schedule_expr: task.schedule_expr || '60m',
        workspace_dir: task.workspace_dir || state.workspaceDir || '/data/apps/tail-ai-hub/workspaces/default',
        engine: task.engine || 'agy',
        account_id: task.account_id || 'default',
        permission_mode: task.permission_mode || 'delegate',
        default_subagent: task.default_subagent || '',
        notify_policy: task.notify_policy || 'important',
        thread_mode: task.thread_mode || 'reuse',
        quota_guard_pct: task.quota_guard_pct === null || task.quota_guard_pct === 0
          ? ''
          : (task.quota_guard_pct === undefined ? 90 : task.quota_guard_pct)
      });
      paintDotsPanel(true);
      document.querySelector?.('#dotsTaskForm')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      return;
    }
    if (act === 'delete') {
      state.dotsConfirmDeleteId = taskId;
      paintDotsPanel(false);
      return;
    }
    if (act === 'cancel-delete') {
      state.dotsConfirmDeleteId = '';
      paintDotsPanel(false);
      return;
    }
    if (act === 'confirm-delete') {
      const res = await apiFetch(`/api/dots/${encodeURIComponent(taskId)}`, { method: 'DELETE' });
      state.dotsConfirmDeleteId = '';
      delete state.dotsRunsMap[taskId];
      if (state.dotsDraft?.id === taskId) {
        state.dotsFormOpen = false;
        state.dotsDraft = null;
      }
      if (res.summary) state.dotsSummary = res.summary;
      await loadDotsTasks(true);
      showToast('已删除常驻任务');
    }
  }

  function bindInbox(){
    $('topInboxBtn').onclick=()=>{state.inboxSheetTab='inbox';inboxFilter='all';openSheet('待办与常驻任务',inboxDotsShellHtml('inbox'),true);paintInbox();refreshInbox();};
    for (const [key, isActive] of [['running', () => runningOnly], ['inbox', () => inboxOnly], ['done', () => doneOnly]]) {
      const button = $(key + 'OnlyBtn');
      if (!button) continue;
      button.onclick = () => {
        if (key === 'inbox' && state.sideScope === 'pc') return;
        const next = isActive() ? '' : key;
        runningOnly = next === 'running';
        inboxOnly = next === 'inbox';
        doneOnly = next === 'done';
        resetQuickFilterRows();
        renderThreads();
      };
    }
    $('sheetBody').addEventListener('submit', async event => {
      if (event.target?.id !== 'dotsTaskForm') return;
      event.preventDefault();
      await saveDotsDraft();
    });
    $('sheetBody').addEventListener('click',async event=>{
      const tabBtn=event.target.closest?.('[data-inbox-tab]');
      if(tabBtn?.dataset?.inboxTab){
        const nextTab=tabBtn.dataset.inboxTab==='dots'?'dots':'inbox';
        state.inboxSheetTab=nextTab;
        const body=$('sheetBody');
        if(body?.querySelectorAll)body.querySelectorAll('[data-inbox-tab]').forEach(b=>b.classList.toggle('is-active',b.dataset.inboxTab===nextTab));
        const inboxEl=$('inboxPanel'),dotsEl=$('dotsPanel');
        if(inboxEl)inboxEl.hidden=nextTab==='dots';
        if(dotsEl)dotsEl.hidden=nextTab==='inbox';
        if(nextTab==='inbox'){paintInbox();void refreshInbox();}
        else{paintDotsPanel(true);void loadDotsTasks();}
        return;
      }
      const dotsBtn=event.target.closest?.('#dotsPanel button');
      const d=dotsBtn?.dataset;
      if(d&&(d.dotsAction||d.dotsPreset||d.dotsSched!==undefined||d.dotsQuick!==undefined||d.dotsWs!==undefined||d.dotsEngine!==undefined||d.dotsAccount!==undefined||d.dotsPerm!==undefined||d.dotsSub!==undefined||d.dotsNotify!==undefined||d.dotsTmode!==undefined)){
        try{await handleDotsPanelClick(dotsBtn);}catch(err){showToast(err.message||'操作失败');}
        return;
      }
      const btn=event.target.closest('#inboxPanel button');
      if(!btn){
        // 卡片空白区域点击直接打开会话：先排除按钮/链接/表单等交互控件，避免与卡片内部操作重复触发。
        if(event.target.closest?.('button, a, input, textarea, select, label'))return;
        const card=event.target.closest?.('#inboxPanel [data-inbox-id]');
        const inboxId=card?.dataset?.inboxId;
        if(!inboxId)return;
        // 正在卡片内划选文本时不误跳转；单测环境可能没有 window.getSelection 或 card.contains，全部做能力探测。
        const selection=typeof window!=='undefined'&&typeof window.getSelection==='function'?window.getSelection():null;
        const selectedText=selection&&typeof selection.toString==='function'?String(selection.toString()):'';
        const anchorNode=selection?.anchorNode;
        if(selectedText&&anchorNode&&card&&typeof card.contains==='function'&&card.contains(anchorNode))return;
        const item=inboxItems().find(row=>row.thread_id===inboxId);
        if(!item)return;
        try{await runInboxAction(item,'open');}catch(err){showToast(err.message);}
        return;
      }
      try{if(btn.dataset.inboxFilter){inboxFilter=btn.dataset.inboxFilter;paintInbox();return;}
        const action=btn.dataset.inboxAction;if(action==='notify'){await toggleInboxNotify();return;}
        if(action==='popup'){saveUiPrefs({task_popup_notify:!state.uiPrefs.task_popup_notify});paintInbox();return;}
        const items=inboxItems();if(action==='all'){await ackInbox(items);return;}
        const item=items.find(row=>row.thread_id===btn.closest('[data-inbox-id]')?.dataset.inboxId);if(item)await runInboxAction(item,action);
      }catch(err){showToast(err.message);}
    });
    $('sheetBody').addEventListener('keydown',async event=>{
      // 卡片自身获得焦点时按 Enter/Space 直接打开会话；焦点在内部按钮上时交还给按钮，避免重复触发。
      if(event.key!=='Enter'&&event.key!==' '&&event.key!=='Spacebar')return;
      const card=event.target?.closest?.('#inboxPanel [data-inbox-id]');
      if(!card||event.target!==card)return;
      const inboxId=card?.dataset?.inboxId;
      const item=inboxId?inboxItems().find(row=>row.thread_id===inboxId):null;
      if(!item)return;
      if(typeof event.preventDefault==='function')event.preventDefault();
      try{await runInboxAction(item,'open');}catch(err){showToast(err.message);}
    });
  }
  let eventsWsEverOpened=false, eventsWsNeedPrefsSync=false;
  function connectEventsWs() {
    if(typeof WebSocket==='undefined'||state.eventsWs||document.documentElement.getAttribute('data-auth-locked')==='1')return;
    const socket=new WebSocket(`${location.protocol==='https:'?'wss:':'ws:'}//${location.host}/ws/events${state.threadsVersion?'?known_version='+encodeURIComponent(state.threadsVersion):''}`);
    state.eventsWs=socket;
    let ping;
    socket.onopen=()=>{ping=setInterval(()=>{if(socket.readyState===WebSocket.OPEN)socket.send('ping');},25000);
      eventsWsEverOpened=true;
      // 断线重连后补齐断线期间另一台手机的偏好变更；强制绕过 2 秒节流，首次连接由 bootstrap 负责对齐。
      if(eventsWsNeedPrefsSync){eventsWsNeedPrefsSync=false;if(typeof refreshRemoteUiPrefs==='function')refreshRemoteUiPrefs(true);}
    };
    socket.onmessage=event=>{
      let msg;try{msg=JSON.parse(event.data);}catch{return;}
      eventsDelay=1000;
      // 标题广播只带来文字变化，不进入轮次同步、未读标记和完成通知链路。
      if (msg.type === 'thread_state' && msg.title_updated === true) applySidebarThreadEvent(msg);
      else applyThreadEvent(msg);
    };
    socket.onclose=()=>{clearInterval(ping);state.eventsWs=null;if(document.documentElement.getAttribute('data-auth-locked')==='1')return;if(eventsWsEverOpened)eventsWsNeedPrefsSync=true;setTimeout(connectEventsWs,eventsDelay);eventsDelay=Math.min(eventsDelay*2,30000);};
  }
  function runText(key,start,opts={}) {
    const progress=state.liveProgress.get(key);
    const thread=state.activeThread?.id===key?state.activeThread:state.threads?.find(item=>item.id===key);
    const phase=opts.phase||(thread?.awaiting_input||thread?.pending_question)?'待回答':({thinking:'思考中',tools:'工具中',answer:'回复中',connecting:'思考中',awaiting:'待回答'})[progress?.phase]||'运行中';
    const mainTokens=Number(progress?.mainTokens)||0;
    const subTokens=Number(progress?.subagentTokens)||0;
    const tokens=Number(progress?.tokens)||mainTokens+subTokens;
    const elapsed=fmtDuration(Date.now()-(progress?.startedAtMs||start||Date.now()));
    // 侧栏运行胶囊正文默认只保留阶段与耗时，Token 拆到独立双色微胶囊行；仅显式要求时才拼进正文。
    const tokenText=opts.full
      ? (tokens?' · ≈ '+fmtTokens(tokens)+' tok':'')
      : (opts.includeTokens
        ? (subTokens>0
          ? ' · 主 '+fmtTokens(mainTokens)+'+子 '+fmtTokens(subTokens)
          : (tokens?' · ≈'+fmtTokens(tokens):''))
        : '');
    const phaseText=opts.omitPhase?'':phase+' · ';
    const breakdown=progress&&(progress.mainTokens!=null||progress.subagentTokens!=null)?` · 主代理 ${fmtTokens(mainTokens)} tok + 子代理 ${fmtTokens(subTokens)} tok（${progress.subagentCount||0} 个）`:'';
    return phaseText+elapsed+tokenText+(opts.full?breakdown:'');
  }
  // 正文可按待回答场景省略阶段，悬停标题始终保留完整阶段。
  function runTitle(key,start,phase) {
    return runText(key,start,{full:true,phase});
  }
  // 运行中独立 Token 行的悬停说明：有子代理时给出总计与主/子完整拆分，否则仅展示当前近似总量。
  function formatLiveTokenTitle(key) {
    const progress=state.liveProgress.get(key);
    if(!progress)return '';
    const mainTokens=Number(progress.mainTokens)||0;
    const subTokens=Number(progress.subagentTokens)||0;
    const subCount=Number(progress.subagentCount)||0;
    const tokens=Number(progress.tokens)||mainTokens+subTokens;
    if(subTokens>0){
      return `总计 ${fmtTokens(tokens)} tok（主模型 ${fmtTokens(mainTokens)} + ${subCount>0?subCount+' 个子代理 ':'子代理 '}${fmtTokens(subTokens)}）`;
    }
    return tokens>0?`≈ ${fmtTokens(tokens)} tok`:'';
  }
  // 运行中第 2 行内联 Token 摘要内容：紧凑总量（≈ 57.0k）并在有子代理时附轻量子标，均为 0 时返回空串隐藏。
  function renderLiveTokenRowHtml(key) {
    const progress=state.liveProgress.get(key);
    if(!progress)return '';
    const mainTokens=Number(progress.mainTokens)||0;
    const subTokens=Number(progress.subagentTokens)||0;
    const tokens=Number(progress.tokens)||mainTokens+subTokens;
    if(tokens<=0 && subTokens<=0)return '';
    const total=tokens>0?tokens:subTokens;
    return `≈ ${fmtTokens(total)}${subTokens>0?'<i class="row-tok-sub-tag">子</i>':''}`;
  }
  // 历史会话第 2 行内联 Token 摘要的完整悬停说明：保留主/子完整拆分。
  function formatInlineTokenTitle(mainTokens,subTokens,subCount=0) {
    const total=mainTokens+subTokens;
    if(subTokens>0){
      return `总计 ${fmtTokens(total)} tok（主模型 ${fmtTokens(mainTokens)} + ${subCount>0?subCount+' 个子代理 ':'子代理 '}${fmtTokens(subTokens)}）`;
    }
    return `总计 ${fmtTokens(total)} tok（主模型 ${fmtTokens(mainTokens)}）`;
  }
  // 运行 Token 内联节点原位刷新：仅在内容、标题或隐藏态真正变化时写入 DOM，避免心跳触发无效重排。
  function syncLiveTokenRow(el,key) {
    if(!el)return;
    const html=renderLiveTokenRowHtml(key);
    const title=formatLiveTokenTitle(key);
    if(el.innerHTML!==html)el.innerHTML=html;
    if(typeof el.getAttribute==='function'&&el.getAttribute('title')!==title)el.setAttribute?.('title',title);
    const hasSub=(Number(state.liveProgress.get(key)?.subagentTokens)||0)>0;
    if(el.classList?.toggle)el.classList.toggle('has-sub',hasSub);
    const hidden=!html;
    if(Boolean(el.hidden)!==hidden)el.hidden=hidden;
  }
  // 运行中计时文案的宽度只增不减：秒数在一位与两位之间来回切换时，胶囊和同一行的相邻元素不再左右挪动。
  // 侧栏行会整段重渲染，所以锁定宽度按键记在模块内，由 rowSub 写回；本轮结束后释放。
  const liveWidthHolds=new Map();
  function holdLiveWidth(el,key){
    if(!el||!key||!el.style||typeof el.offsetWidth!=='number')return;
    if(el.dataset&&el.dataset.liveHoldKey!==key){
      el.dataset.liveHoldKey=key;
      el.style.minWidth=liveWidthHolds.has(key)?liveWidthHolds.get(key)+'px':'';
    }
    const width=Math.ceil(el.offsetWidth);
    if(!(width>0))return;
    const held=Math.max(width,liveWidthHolds.get(key)||0);
    liveWidthHolds.set(key,held);
    if(el.style.minWidth!==held+'px')el.style.minWidth=held+'px';
  }
  function releaseLiveWidth(el,key){
    if(key)liveWidthHolds.delete(key);
    if(el?.style?.minWidth)el.style.minWidth='';
    if(el?.dataset)delete el.dataset.liveHoldKey;
  }
  // 运行计时就地刷新：存在专用文案节点时只刷文案，保留胶囊内呼吸点与引擎微标等固定前置指示。
  function updateClock(clock){
    const textNode=clock.querySelector?.('[data-run-clock-text]');
    if(textNode){textNode.textContent=runText(clock.dataset.runClock,Number(clock.dataset.start),{omitPhase:clock.dataset.omitPhase==='1'});holdLiveWidth(textNode,'run:'+clock.dataset.runClock);}
    else clock.textContent=runText(clock.dataset.runClock,Number(clock.dataset.start),{omitPhase:clock.dataset.omitPhase==='1'});
    const title=runTitle(clock.dataset.runClock,Number(clock.dataset.start),clock.dataset.phaseLabel||undefined);
    if(clock.getAttribute?.('title')!==title)clock.setAttribute?.('title',title);
    // 同步刷新同一侧栏行内的独立 Token 行，让主/子微胶囊数字随心跳实时增长。
    const tokenRow=clock.closest?.('.thread-row')?.querySelector?.('[data-run-token-row]');
    if(tokenRow)syncLiveTokenRow(tokenRow,clock.dataset.runClock);
  }
  // 侧栏时间就地刷新：无变化的行不重建 DOM，空闲时只在次日零点后补刷一次。
  let sidebarTimeTimer=null;
  function clearSidebarTimeTimer(){
    if(sidebarTimeTimer){clearTimeout(sidebarTimeTimer);sidebarTimeTimer=null;}
  }
  function refreshSidebarTimes(box=$('threadList')){
    if(!box||typeof box.querySelectorAll!=='function')return null;
    const nowMs=Date.now(),now=new Date(nowMs);
    let found=0,soonestDelay=null;
    for(const el of box.querySelectorAll('time.thread-time[data-short-ts]')){
      const ts=positive(el.dataset?.shortTs??el.getAttribute?.('data-short-ts'));
      if(ts<=0)continue;
      found++;
      const next=fmtShortTime(ts);
      if(el.textContent!==next)el.textContent=next;
      // 仍在或即将进入「刚刚」窗口的节点，在 60 秒边界后再检查一次，避免长期停留在「刚刚」。
      if(nowMs<ts*1000+60000&&ts*1000-nowMs<60000){
        const delay=Math.max(1000,Math.ceil(ts*1000+60000-nowMs)+100);
        soonestDelay=soonestDelay===null?delay:Math.min(soonestDelay,delay);
      }else if(el.textContent==='刚刚'&&soonestDelay===null){
        // 时间戳异常或已过期但仍显示「刚刚」时，1 秒后兜底重算一次。
        soonestDelay=1000;
      }
    }
    for(const el of box.querySelectorAll('time.thread-done-hover[data-done-ts]')){
      const ts=positive(el.dataset?.doneTs??el.getAttribute?.('data-done-ts'));
      if(ts<=0)continue;
      found++;
      const next=fmtDoneClock(ts);
      if(el.textContent!==next)el.textContent=next;
    }
    if(!found)return null;
    if(soonestDelay!==null)return soonestDelay;
    // 没有「刚刚」窗口内的节点时，只安排到本地次日 00:00:01 再刷一次，保持零轮询。
    return new Date(now.getFullYear(),now.getMonth(),now.getDate()+1).getTime()-nowMs+1000;
  }
  function scheduleSidebarTimeRefresh(){
    clearSidebarTimeTimer();
    if(!visiblePage())return;
    const delay=refreshSidebarTimes();
    if(delay!==null&&Number.isFinite(delay)&&delay>0&&typeof setTimeout==='function')
      sidebarTimeTimer=setTimeout(()=>{sidebarTimeTimer=null;scheduleSidebarTimeRefresh();},delay);
  }
  // 首字等待提示每秒原位刷新秒数：覆盖静默思考期（无流式包到达）与带思考轨迹的等待文案，避免旧文案长期停留。
  function updateThinkingWaitingClocks(article, elapsedMs) {
    if (!article || typeof article.querySelector !== 'function') return;
    const seconds = Math.floor(Math.max(0, Number(elapsedMs) || 0) / 1000);
    const waitSec = article.querySelector('.pulse-wait-sec');
    if (waitSec) {
      const nextSec = String(seconds);
      if (waitSec.textContent !== nextSec) waitSec.textContent = nextSec;
    }
    const waitingText = typeof formatThinkingWaitingText === 'function'
      ? formatThinkingWaitingText(elapsedMs)
      : `思考中，已 ${seconds} 秒`;
    const replaceWaitingPrefix = el => {
      if (!el) return;
      const current = String(el.textContent || '');
      if (!current.startsWith('思考中，已 ')) return;
      const next = current.replace(/^思考中，已 \d+ 秒/, waitingText);
      if (next !== current) el.textContent = next;
    };
    replaceWaitingPrefix(article.querySelector('[data-live-thinking-wait="1"] .turn-live-label'));
    for (const el of article.querySelectorAll?.('.worklog-sum-label .worklog-sum-text') || []) replaceWaitingPrefix(el);
  }
  let liveTickerStarted=false;
  function startLiveTicker(){
    if(liveTickerStarted)return;
    liveTickerStarted=true;
    let ticker=null;
    function tick(){
      const hasCompact = Boolean(state.compactingThreads?.size);
      const hasRunning = (state.threads||[]).some(item=>item.running) || (state.pcSessions||[]).some(item=>item.running);
      const hasStreaming = (state.messages||[]).some(item=>item.status==='streaming');
      const stream = $('chatStream');
      // 思考计时器只挂在流式卡片内：用状态与末尾卡片类名 O(1) 判断，空闲时不触发任何全文档 DOM 扫描。
      const hasThinkingTimer = hasStreaming || Boolean(stream?.lastElementChild?.matches?.('.turn-assistant.is-streaming'));
      if(!visiblePage()||!(hasCompact||hasRunning||hasStreaming||hasThinkingTimer))return;
      if (typeof tickOverviewClock === 'function') tickOverviewClock();
      const nowMs=Date.now();
      if(stream){
        syncThinkingClocks(stream,nowMs);
        for(const timer of stream.querySelectorAll('[data-msg-live-elapsed]')){
          const article=timer.closest('[data-msg-idx]'),msg=state.messages[Number(article.dataset.msgIdx)];
          const elapsedMs=msg?.created_at?Math.max(0,nowMs-msg.created_at*1000):Math.max(0,performance.now()-(cards.get(msg?.id)?.since??performance.now()));
          const elapsed=fmtDuration(elapsedMs);
          timer.textContent=elapsed;
          const wait=article.querySelector('.pulse-wait time');
          if(wait&&!wait.classList?.contains?.('pulse-wait-sec'))wait.textContent=elapsed;
          updateThinkingWaitingClocks(article, elapsedMs);
          const bar=article.querySelector('[data-live-status-bar="1"]');
          if(bar){
            const elEl=bar.querySelector('[data-live-bar-elapsed="1"]');
            if(elEl){const nextElapsed=`已用 ${fmtZhDuration(elapsedMs,{integerUnderMin:true})}`;if(elEl.textContent!==nextElapsed)elEl.textContent=nextElapsed;}
            const idleEl=bar.querySelector('[data-live-bar-idle="1"]');
            if(idleEl && bar.dataset.liveShowIdle==='1'){
              const progressAt=Math.max(Number(bar.dataset.liveProgress)||0, positive(msg?._lastProgressAt));
              const threshold=Math.max(1,Number(bar.dataset.liveIdleThreshold)||10);
              const idleSec=progressAt>0?Math.max(0,Math.floor((nowMs-progressAt)/1000)):0;
              if(idleSec>=threshold){
                const nextIdle=`距上次进展 ${fmtZhDuration(idleSec*1000,{integerUnderMin:true})}`;
                if(idleEl.textContent!==nextIdle)idleEl.textContent=nextIdle;
                if(idleEl.hidden)idleEl.hidden=false;
              }else if(!idleEl.hidden){idleEl.hidden=true;idleEl.textContent='';}
            }
          }
        }
      }
      const sidebar = $('threadList');
      if(sidebar)for(const clock of sidebar.querySelectorAll('[data-run-clock]'))updateClock(clock);
      if (hasCompact) {
        const meta = state.compactingThreads.get(state.activeThreadId);
        if (meta && stream) for (const el of stream.querySelectorAll('[data-compact-clock]')) el.textContent = compactElapsed(meta);
      }
    }
    function syncTicker(){
      if(!visiblePage()){
        clearInterval(ticker);
        ticker=null;
        clearSidebarTimeTimer();
      }else{
        if(ticker===null){
          tick();
          ticker=setInterval(tick,1000);
        }
        // 无论 ticker 是否已创建，切回前台都立即校准侧栏时间，补上后台期间过期的时间文案。
        scheduleSidebarTimeRefresh();
      }
    }
    document.addEventListener('visibilitychange',syncTicker);
    syncTicker();
  }
  const unreadOf=(item,pc)=>pc?(state.pcUnreadDone.get(item.id)||0):Number(item.unread_done||0);
  function rowState(item,pc=false){
    const unread=unreadOf(item,pc);
    if(item.running && item.waiting_lock)return `<span class="thread-state-ic is-waiting-lock" title="排队等锁（已暂停 · 零词元消耗）：等待 ${escapeHtml(String(item.waiting_lock_info?.holders || '其他写任务'))} 释放"><svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.8"/><path d="M8 4.8V8l2.2 1.4"/></svg></span>`;
    if(!pc&&effectiveTurnOutcome(item).isAwaitingInput)return '<span class="thread-state-ic is-awaiting-input" title="待回答：等待你选择或回复后继续">?</span>';
    if(item.running)return '<span class="thread-state-ic is-running" title="正在运行"><i class="spin-ring"></i></span>';
    if(!pc&&isInterruptedInboxThread(item))return '<span class="thread-state-ic is-err-unread" title="运行异常待查看">!</span>';
    if(unread===1)return '<span class="thread-state-ic is-done-unread" title="后台运行已完成（点击查看后消失）">✓</span>';
    if(unread===2)return '<span class="thread-state-ic is-err-unread" title="运行异常待查看">!</span>';
    return '';
  }
  function rowTime(item,pc=false){
    const interrupted=!pc&&isInterruptedInboxThread(item),done=!item.running&&!interrupted&&effectiveTurnOutcome(item).isEffectiveDone&&positive(item.last_done_at),ts=positive(done||item.updated_at||item.source_updated_at||item.created_at);
    if(!ts)return '';
    // 常显简短时间，悬停时换成完成时间（当天只给时分，非当天补日期）；附带原始秒级时间戳供后台就地刷新。
    return `<time class="thread-time" data-short-ts="${ts}" title="${done?'完成于':'更新于'} ${fmtFullTime(ts)}">${fmtShortTime(ts)}</time>${done?`<time class="thread-done-hover" data-done-ts="${ts}" title="完成于 ${fmtFullTime(ts)}">${fmtDoneClock(ts)}</time>`:''}`;
  }
  // —— 跨会话零耗接力（window.TailAIWaitRelay）薄挂载：侧栏徽标与顶部等待横条 ——
  // 侧栏会话行徽标：模块未加载或会话缺失时返回空串，不影响原有待回答/待确认/运行中状态渲染。
  function wrSidebarBadgeHtml(item) {
    const relay = typeof window !== 'undefined' ? window.TailAIWaitRelay : null;
    if (!relay || typeof relay.renderSidebarBadge !== 'function') return '';
    if (!item || item.id == null) return '';
    try { return String(relay.renderSidebarBadge(item) || ''); }
    catch (_) { return ''; }
  }
  // 接力弹窗与等待横条共用的只读模型目录：只收集快照，不提交模型选择、不切换账号、不写全局偏好。
  function buildWaitRelayHooks() {
    const text = value => value == null ? '' : String(value);
    const modelLevelSuffix = /(?:[-_\s]+|\s*\()(minimal|low|medium|high|xhigh|max)\)?$/i;
    const cleanAgyModelName = value => text(value).replace(modelLevelSuffix, '').trim();
    const invoke = (fn, ...args) => typeof fn === 'function' ? fn(...args) : undefined;
    const relayEngines = () => {
      const list = invoke(nativeCliEngines);
      return Array.isArray(list) ? list : (Array.isArray(state.engines) ? state.engines : []);
    };
    const engineTitle = engine => text(invoke(cleanEngineTitle, engine)) || text(engine) || 'Antigravity';
    const accountGroup = engine => invoke(engineGroup, engine) || { active: '', items: [] };
    const accountBinding = (engine, account) => invoke(gatewayAccountBinding, engine, account);
    const accountTitle = (engine, account) => text(invoke(accountName, engine, account)) || text(account);
    const accountRows = engine => {
      const group = accountGroup(engine);
      const items = Array.isArray(group.items) ? group.items : [];
      return {
        active: text(group.active),
        items: items.map(item => ({
          id: text(item?.id),
          label: accountTitle(engine, item?.id) || text(item?.name) || text(item?.id),
          active: text(group.active) === text(item?.id),
          gateway_bound: Boolean(accountBinding(engine, item?.id)),
        })),
      };
    };
    const engineSpec = (engine, account = '') => {
      // 异构网关账号必须按账号目录取模型；自动态也按当前生效账号展示可用目录。
      const scoped = account ? invoke(subagentAccountSpec, engine, account) : null;
      const spec = scoped || invoke(getEngineSpec, engine) || relayEngines().find(row => row.id === engine);
      return spec && typeof spec === 'object' ? spec : { id: engine, preset_models: [] };
    };
    const effortRows = (engine, spec) => {
      // AGY 的思考档位内嵌在模型 ID 中；不支持独立思考的引擎不虚构档位。
      if (text(engine).toLowerCase() === 'agy' || spec?.supports_effort === false) return [];
      if (!Array.isArray(spec?.efforts) || !spec.efforts.length) return [];
      const source = spec.efforts;
      const seen = new Set();
      return source.map(value => text(value)).filter(value => {
        if (seen.has(value)) return false;
        seen.add(value);
        return true;
      }).map(value => ({ value, label: text(invoke(depthName, value)) || (value ? value : '默认') }));
    };
    const groupedModels = (engine, spec) => {
      const models = (Array.isArray(spec?.preset_models) ? spec.preset_models : [])
        .filter(model => model && (model.id || model.model)).map(model => ({ ...model, id: text(model.id || model.model) }));
      const grouped = invoke(groupEngineModels, engine, models, spec);
      const rows = Array.isArray(grouped) ? grouped : models.map(model => ({
        id: model.id, label: text(model.label) || model.id, options: [{ id: model.id, level: '' }], rate: '',
      }));
      return rows.map(group => {
        const options = Array.isArray(group?.options) && group.options.length
          ? group.options : [{ id: group?.id || '', level: '' }];
        const rate = text(group?.rate) || text(invoke(modelRateSuffix, engine, models.find(model => model.id === group?.id))).replace(/^ · /, '');
        // 空 levels 表示单模型；只有真正的 AGY 内嵌多档位分组才展开备选。
        const multiLevel = group?.grouped === true && options.length > 1;
        return {
          id: multiLevel && engineStripsDepth(engine) ? text(group?.id).replace(depthSuffix, '') : text(group?.id),
          label: text(engine).toLowerCase() === 'agy'
            ? cleanAgyModelName(invoke(cleanModelName, text(group?.label) || group?.id))
            : text(invoke(cleanModelName, text(group?.label) || group?.id)) || text(group?.id),
          rateSuffix: rate,
          singleModelId: multiLevel ? '' : text(group?.id),
          levels: multiLevel ? options.map(option => ({
            id: text(option?.id || group?.id),
            label: text(invoke(depthName, option?.level)) || (option?.level ? text(option.level) : '默认'),
            effort: text(option?.level),
            rateSuffix: rate,
          })) : [],
        };
      });
    };
    const modelInfo = (engine, model, effort, accountMode, account) => {
      const group = accountGroup(engine);
      const fixed = text(accountMode) === 'fixed';
      const effectiveAccount = fixed ? text(account) : text(group.active);
      const spec = engineSpec(engine, effectiveAccount);
      const modelId = text(model);
      const stripDepth = engineStripsDepth(engine);
      const isAgy = stripDepth;
      const embeddedEffort = isAgy && typeof depthSuffix !== 'undefined'
        ? text(modelId.match(depthSuffix)?.[1]).toLowerCase() : '';
      const effectiveEffort = text(effort) || embeddedEffort;
      const found = (Array.isArray(spec?.preset_models) ? spec.preset_models : []).find(row => text(row?.id) === modelId);
      const wbFamily = engine === 'workbuddy' || engine === 'workbuddy_intl';
      let modelLabel = wbFamily && modelId ? modelId : (text(found?.label) || modelId || text(spec?.default_model) || '默认模型');
      modelLabel = text(invoke(cleanModelName, modelLabel)) || modelLabel;
      if (isAgy) modelLabel = cleanAgyModelName(modelLabel);
      modelLabel += text(invoke(modelRateSuffix, engine, found || (wbFamily && modelId ? { id: modelId } : null)));
      const accountBadge = fixed && text(account) ? '锁定 · ' + accountTitle(engine, account) : '';
      const engineLabel = engineTitle(engine);
      const effortLabel = text(invoke(depthName, effectiveEffort));
      const summary = [engineLabel, modelLabel, effortLabel].filter(Boolean).join(' · ');
      const compact = [engineLabel, modelLabel].filter(Boolean).join(' · ');
      return {
        summary,
        compact,
        engineLabel,
        modelLabel,
        effortLabel,
        accountBadge,
      };
    };
    return {
      getThreads: () => state.threads,
      onToast: (textValue, type) => invoke(showToast, textValue, type),
      getModelCatalog: () => ({
        engines: relayEngines().filter(engine => engine && engine.id).map(engine => {
          const spec = engineSpec(engine.id);
          const accounts = accountRows(engine.id);
          const efforts = effortRows(engine.id, spec);
          return {
            id: text(engine.id),
            label: engineTitle(engine.id),
            logged_in: engine.logged_in === true,
            default_model: text(spec?.default_model || engine.default_model),
            supports_effort: efforts.length > 0,
            efforts,
            accounts: accounts.items,
            active_account: accounts.active,
          };
        }),
        currentChoice: {
          engine: state.selectedEngine || 'agy',
          model: state.selectedModel || '',
          reasoning_effort: state.selectedEffort || '',
          preferred_account_mode: state.selectedAccountMode || '',
          preferred_account: state.selectedAccountMode === 'fixed' ? (state.selectedAccount || '') : '',
        },
      }),
      getEngineModels: ({ engine, account_mode, account } = {}) => {
        const engineId = text(engine) || state.selectedEngine || 'agy';
        const group = accountGroup(engineId);
        const fixed = text(account_mode) === 'fixed';
        const selectedAccount = fixed ? text(account) : '';
        const effectiveAccount = selectedAccount || text(group.active) || text(group.items?.[0]?.id);
        const spec = engineSpec(engineId, effectiveAccount);
        const binding = accountBinding(engineId, effectiveAccount);
        return {
          groups: groupedModels(engineId, spec),
          efforts: effortRows(engineId, spec),
          default_model: text(spec?.default_model),
          default_effort: text(spec?.default_effort),
          accounts: accountRows(engineId).items,
          active_account: text(group.active),
          account_hint: binding
            ? `已锁定账号：${accountTitle(engineId, effectiveAccount)}；模型目录按该网关账号过滤。`
            : `自动选号：模型目录按当前账号「${accountTitle(engineId, effectiveAccount) || '默认'}」展示，接力执行时仍按自动策略选号。`,
        };
      },
      formatModelChoice: choice => modelInfo(
        text(choice?.engine) || state.selectedEngine || 'agy',
        text(choice?.model), text(choice?.reasoning_effort),
        text(choice?.preferred_account_mode), text(choice?.preferred_account),
      ),
      onTargetThreadUpdated: targetThread => {
        if (!targetThread || typeof targetThread !== 'object') return;
        const targetId = text(targetThread.id);
        if (!targetId) return;
        const fields = ['preferred_engine', 'preferred_model', 'preferred_effort', 'preferred_account_mode', 'preferred_account'];
        const row = (Array.isArray(state.threads) ? state.threads : []).find(item => item && text(item.id) === targetId);
        for (const field of fields) {
          if (!(field in targetThread)) continue;
          if (row) row[field] = targetThread[field];
          if (state.activeThread && text(state.activeThread.id) === targetId) state.activeThread[field] = targetThread[field];
        }
        // 接力保存返回的执行模式只同步目标会话，不触碰 uiPrefs 的跨会话默认值。
        const nextPermissionMode = text(targetThread.permission_mode).trim();
        if (nextPermissionMode) {
          if (!['auto', 'plan', 'delegate'].includes(nextPermissionMode)) return;
          if (row) row.permission_mode = nextPermissionMode;
          if (state.activeThread && text(state.activeThread.id) === targetId) {
            state.activeThread.permission_mode = nextPermissionMode;
          }
        }
        // 仅刷新当前会话底栏；restoreComposerChoice 的 notify=false，且绝不回写 uiPrefs。
        if (text(state.activeThreadId) !== targetId) return;
        if (nextPermissionMode) state.permissionMode = nextPermissionMode;
        const accountMode = text(targetThread.preferred_account_mode);
        const account = accountMode === 'fixed' ? text(targetThread.preferred_account) : '';
        invoke(restoreComposerChoice, text(targetThread.preferred_engine) || state.selectedEngine || 'agy',
          text(targetThread.preferred_model), text(targetThread.preferred_effort), false, accountMode, account);
        invoke(syncControlsUI);
      },
    };
  }
  // 等待横条停靠宿主：优先取 index.html 静态 #waitRelayTray；测试桩或旧 DOM 缺失该节点时，
  // 在 .composer-island 内 #queueTray 正上方动态兜底插入同结构节点。
  function ensureWaitRelayTrayHost() {
    const existed = $('waitRelayTray');
    if (existed && typeof existed.appendChild === 'function') return existed;
    if (typeof document === 'undefined') return null;
    const island = document.querySelector('.composer-island');
    const queueTray = island ? island.querySelector('#queueTray') : null;
    if (!island || !queueTray || typeof island.insertBefore !== 'function') return null;
    const host = document.createElement('div');
    host.id = 'waitRelayTray';
    host.className = 'wr-tray-host';
    host.hidden = true;
    host.setAttribute('aria-live', 'polite');
    island.insertBefore(host, queueTray);
    return host;
  }
  // 当前云端会话顶部零耗等待横条：固定停靠输入框正上方（#waitRelayTray，紧贴 #queueTray），
  // 跟随 syncControlsUI 在切换/刷新时幂等渲染；无等待接力或本机会话时传入 null 清理横条，
  // 并顺手移除 #chatStream 中旧版残留横条，避免双横条。
  function renderWaitRelayBanner() {
    const relay = typeof window !== 'undefined' ? window.TailAIWaitRelay : null;
    if (!relay || typeof relay.renderWaitingBanner !== 'function') return;
    if (typeof document === 'undefined') return;
    const stream = $('chatStream');
    // 旧版横条挂在 #chatStream，迁移到停靠宿主后清理残留。
    if (stream && typeof stream.querySelectorAll === 'function') {
      for (const legacy of stream.querySelectorAll('.wr-wait-banner')) {
        if (legacy && typeof legacy.remove === 'function') legacy.remove();
      }
    }
    const host = ensureWaitRelayTrayHost();
    if (!host) return;
    const thread = state.activePcSessionId ? null
      : (state.activeThread && state.activeThread.id ? state.activeThread
        : (state.threads.find(t => t.id === state.activeThreadId) || null));
    // unchanged 详情缓存不带 waiting_relay/push_when_done 字段时，用侧栏行快照兜底补齐，
    // 避免横条与徽标被误清；详情显式返回 null 表示后端已清除，此时不覆盖。
    if (thread && typeof thread === 'object') {
      const row = state.threads.find(t => t.id === thread.id);
      if (row) {
        if (!('waiting_relay' in thread) && row.waiting_relay) thread.waiting_relay = row.waiting_relay;
        if (!('push_when_done' in thread) && row.push_when_done) thread.push_when_done = true;
      }
    }
    try {
      relay.renderWaitingBanner(host, thread, {
        threads: state.threads,
        apiFetch,
        showToast,
        getThreads: () => state.threads,
        onToast: (text, type) => showToast(text, type),
        hooks: buildWaitRelayHooks(),
        onRefresh: () => { renderThreads(); syncControlsUI(); },
        // 接力被编辑/取消/立即触发后立即同步内存态：优先走模块统一入口 applySavedRelayToState，
        // 模块未提供时手动清/写 state.threads 与 activeThread 的 waiting_relay。
        onRelayMutated: (nextRelay, tid) => {
          const id = tid ?? thread?.id ?? state.activeThreadId;
          const hooks = buildWaitRelayHooks();
          let updatedThread = null;
          try { updatedThread = relay.applySavedRelayToState?.(state, nextRelay, null, id)?.thread || null; } catch (_) { /* 失败走手动兜底 */ }
          if (id != null && typeof relay.applySavedRelayToState !== 'function') {
            const applyRelay = (target) => {
              if (!target || target.id == null || String(target.id) !== String(id)) return;
              if (nextRelay && typeof nextRelay === 'object') target.waiting_relay = nextRelay;
              else delete target.waiting_relay;
            };
            applyRelay(state.threads.find(t => t.id === id));
            if (state.activeThreadId === id && state.activeThread) applyRelay(state.activeThread);
          }
          // 保存结果可能携带目标会话的新模型/账号锁，先同步当前底栏再统一刷新列表。
          const target = updatedThread || state.threads.find(item => item && String(item.id) === String(id)) || null;
          if (target && typeof hooks.onTargetThreadUpdated === 'function') hooks.onTargetThreadUpdated(target);
          renderThreads();
          syncControlsUI();
        },
      });
      // 宿主仅在确实渲染出横条时展示，无接力时保持隐藏不占位。
      const bannerEl = typeof host.querySelector === 'function' ? host.querySelector('.wr-wait-banner') : null;
      if ('hidden' in host) host.hidden = !bannerEl;
    } catch (_) { /* 横条渲染失败不影响会话主体 */ }
  }
  function rowSub(item,pc=false){
    const imSource = pc ? '' : formatThreadImSourceBadge(item, { compact: true });
    if(!pc&&(item.compacting||state.compactingThreads.has(item.id)))return `<div class="thread-row-sub">${imSource}<span class="run-live-pill">压缩中</span></div>`;
    const unread=unreadOf(item,pc),key=quickFilterKey(item,pc),interrupted=!pc&&isInterruptedInboxThread(item);
    const awaiting=!pc&&effectiveTurnOutcome(item).isAwaitingInput;
    const questionCount=Number(item.pending_question_count||item.pending_question?.questions?.length)||1;
    const awaitingPill=awaiting?`<span class="iq-status-pill-sm"><span class="iq-status-dot" aria-hidden="true"></span>待回答${questionCount>1?' · '+questionCount+' 题':''}</span>`:'';
    const start=positive(item.last_started_at||item.source_updated_at||item.updated_at)*1000||Date.now();
    const duration=item.last_duration_ms?' · '+fmtDuration(item.last_duration_ms):'';
    // 运行胶囊：文案前置轻呼吸点与紧凑引擎来源微标；计时文案单独成节点，供 ticker 就地刷新而不破坏指示元素。
    const runEng=(typeof iconForEngine==='function'&&item.engine)?`<span class="run-pill-eng" aria-hidden="true">${iconForEngine(item.engine)}</span>`:'';
    const omitPhase=awaiting&&Boolean(item.running);
    if(!item.running)liveWidthHolds.delete('run:'+key);
    const heldWidth=item.running?liveWidthHolds.get('run:'+key):0;
    const interruptedLabel=item.last_status==='cancelled'||item.last_status==='canceled'?'已取消':(item.last_status==='error'||item.last_status==='failed')?'执行异常':'已中断';
    const pill=item.running?`<span class="run-live-pill${omitPhase?' is-compact':''}" data-run-clock="${escapeHtml(key)}" data-start="${start}" data-omit-phase="${omitPhase?'1':'0'}" data-phase-label="${awaiting?'待回答':''}" title="${escapeHtml(runTitle(key,start,awaiting?'待回答':undefined))}">${omitPhase?'':`<i class="run-pulse-dot" aria-hidden="true"></i>`}${runEng}<span data-run-clock-text${heldWidth?` data-live-hold-key="${escapeHtml('run:'+key)}" style="min-width:${heldWidth}px"`:''}>${runText(key,start,{omitPhase})}</span></span>`:interrupted?`<span class="err-unread-pill">${interruptedLabel}${duration}</span>`:unread?`<span class="${unread===1?'done':'err'}-unread-pill">${unread===1?'已完成':'执行异常'}${duration}</span>`:'';
    const finished=!item.running&&!interrupted&&effectiveTurnOutcome(item).isEffectiveDone&&positive(item.last_done_at);
    const retainedStatus = (!item.running && !unread && isUnsuccessful(item)) || (runningOnly && runningViewOrder.get(key) === false && isUnsuccessful(item))
      ? `<span class="err-unread-pill">${item.last_status === 'cancelled' ? '已取消' : (item.last_status === 'error' || item.last_status === 'failed') ? '执行异常' : '已中断'}${duration}</span>` : '';
    const label=awaiting?awaitingPill+(item.running?pill:''):finished?`<span class="${unread?'done-unread-pill':'row-finished'}">完成 ${fmtFullTime(item.last_done_at).slice(11,16)}${duration}</span>`:pill||retainedStatus||(!item.running?duration.slice(3):'');
    const mainTokens=Number(item.main_tokens??item.total_tokens)||0;
    const subTokens=Number(item.subagent_tokens)||0;
    const subCount=Number(item.subagent_count)||0;
    // 第 2 行末尾极紧凑内联 Token 摘要：历史会话展示总量+含子轻标；运行中挂心跳原位刷新节点，零消耗时隐藏。
    let tokenHtml='';
    if(item.running){
      const liveInner=renderLiveTokenRowHtml(key);
      const liveTitle=formatLiveTokenTitle(key);
      const liveHasSub=(Number(state.liveProgress.get(key)?.subagentTokens)||0)>0;
      tokenHtml=`<span class="row-tok-inline${liveHasSub?' has-sub':''}" data-run-token-inline data-run-token-row="${escapeHtml(key)}" title="${escapeHtml(liveTitle)}"${liveInner?'':' hidden'}>${liveInner}</span>`;
    }else{
      const total=mainTokens+subTokens;
      if(total>0){
        const hasSub=subTokens>0;
        tokenHtml=`<span class="row-tok-inline${hasSub?' has-sub':''}" title="${escapeHtml(formatInlineTokenTitle(mainTokens,subTokens,subCount))}">${fmtTokens(total)}${hasSub?'<i class="row-tok-sub-tag">子</i>':''}</span>`;
      }
    }
    return `<div class="thread-row-sub mono">${pc?'':rowTime(item)}${imSource}${snoozePillHtml(item)}${label}${wrSidebarBadgeHtml(item)}${tokenHtml}</div>`;
  }
  // 侧栏已彻底回归紧凑 2 行：不再渲染独立第 3 行 Token 行，Token 摘要统一并入 rowSub 第 2 行末尾。
  function rowTokensHtml(item,pc=false){
    return '';
  }
  function normFolderKey(key) {
    const path = String(key || '').trim();
    return path.startsWith('pc:') ? 'pc:' + normWsPath(path.slice(3)) : normWsPath(path);
  }
  function threadFolderKey(item, pc = false) {
    if (pc) return normFolderKey('pc:' + (item.workspace_dir || item.host_id || 'pc'));
    return normWsPath(item.workspace_dir || state.workspaces[0]?.path);
  }
  function isThreadRunning(item, pc = false) {
    return pc ? Boolean(item && item.running) : Boolean(item && (item.running || item.compacting || state.compactingThreads?.has(item.id)));
  }
  const quickFilterKey = (item, pc) => (pc ? 'pc:' : '') + item.id;
  const isUnsuccessful = item => ['error', 'interrupted', 'failed', 'cancelled', 'canceled', 'stopped'].includes(item.last_status);
  function isCloudThreadDone(t) {
    return !isThreadRunning(t, false) && effectiveTurnOutcome(t).isEffectiveDone && !inboxSideBadge(t) &&
      (positive(t.last_done_at) || t.last_status === 'done' || Number(t.unread_done) === 1);
  }
  function isPcSessionDone(s) {
    const unread = unreadOf(s, true);
    return !isThreadRunning(s, true) && !isUnsuccessful(s) && unread !== 2 &&
      (unread === 1 || s.last_status === 'done' || positive(s.last_done_at) || Number(s.message_count || 0) > 0);
  }
  function rememberDoneRead(item, pc = false) {
    if (!item || unreadOf(item, pc) !== 1 || !(pc ? isPcSessionDone(item) : isCloudThreadDone(item))) return;
    // 旧数据可能只靠未读标记表明已完成；清除前保留完成事实。
    if (!positive(item.last_done_at) && item.last_status !== 'done' && !(pc && Number(item.message_count || 0) > 0)) {
      if (!pc && positive(item.updated_at)) item.last_done_at = positive(item.updated_at);
      else item.last_status = 'done';
    }
    if ((doneOnly || effectiveSidebarGroupBy() === 'status') && quickFilterScope === state.sideScope && (state.sideScope === 'pc') === pc) {
      doneReadInView.add(quickFilterKey(item, pc));
    }
  }
  function sortDoneItems(items, pc = false) {
    // 本次浏览中读过的行不因角标消失跳位，下次打开筛选时重新排序。
    const priority = item => Number(unreadOf(item, pc) === 1 || doneReadInView.has(quickFilterKey(item, pc)));
    const time = item => Number(item.last_done_at || (pc && item.source_updated_at) || item.updated_at || 0);
    return items.sort((a, b) => priority(b) - priority(a) || time(b) - time(a));
  }
  function runningFilterItems(items, pc = false) {
    // 在事件合并后对照上一帧：真为运行中，假为刚结束。更新值不改变原有行序。
    const latest = new Map();
    for (const item of items) {
      const key = quickFilterKey(item, pc);
      if (isThreadRunning(item, pc)) runningViewOrder.set(key, true);
      else if (runningViewOrder.get(key) === true) runningViewOrder.set(key, false);
      if (runningViewOrder.has(key)) latest.set(key, item);
    }
    const rows = [];
    for (const key of runningViewOrder.keys()) {
      if (latest.has(key)) rows.push(latest.get(key));
      else runningViewOrder.delete(key);
    }
    return rows;
  }
  function folderRunBadge(items, pc) {
    let running = 0, compacting = 0;
    for (const item of items) {
      if (!pc && (item.compacting || state.compactingThreads.has(item.id))) compacting++;
      else if (item.running) running++;
    }
    const total = running + compacting;
    if (!total) return '';
    const title = [running && `${running} 个对话正在运行`, compacting && `${compacting} 个对话正在压缩`].filter(Boolean).join('，');
    const label = running ? '运行中' : '压缩中';
    return `<span class="folder-run-badge" title="${title}"><i class="spin-ring" aria-hidden="true"></i>${label}${total > 1 ? ' ' + total : ''}</span>`;
  }
  function folderBadges(items, pc = false, runBadge = folderRunBadge(items, pc)) {
    const count=items.filter(item=>isFolderUnreadDone(item,pc)).length;
    return runBadge + (count ? `<span class="folder-unread-badge mono">✓ ${count}</span>` : '');
  }
  function folderGroupClasses(collapsed, active, runBadge) {
    return ['folder-group', collapsed && 'is-collapsed', collapsed && active && 'has-active', runBadge && 'has-running'].filter(Boolean).join(' ');
  }
  const archivedOnly = () => state.sideScope !== 'pc' && state.uiPrefs.sidebar_archived_only === true;
  const archivedIds = () => new Set(state.uiPrefs.archived_threads || []);
  const isThreadArchived = id => (state.uiPrefs.archived_threads || []).includes(id);
  function visibleCloudThreads() {
    const ids = archivedIds(), only = archivedOnly();
    return state.threads.filter(t => ids.has(t.id) === only);
  }
  function toggleThreadArchive(id) {
    const ids = archivedIds(), wasArchived = ids.delete(id);
    if (!wasArchived && (id.length > 64 || ids.size >= 300)) {
      showToast('归档数量已达上限，请先取消部分归档');
      return;
    }
    if (!wasArchived) { ids.add(id); dismissTaskPopups('cloud', id); }
    // 归档会增删侧栏行，重排前后交给统一 FLIP 底座平滑补位。
    const flip=window.TailMotion?.captureFlip?.($('threadList'),'[data-tid]');
    saveUiPrefs({archived_threads:[...ids]});
    renderThreads();
    window.TailMotion?.playFlip?.(flip,$('threadList'),'[data-tid]');
    showToast(wasArchived ? '已取消归档' : '已归档');
  }
  const sidebarUpdated = (item, pc) => Number((pc && item.source_updated_at) || item.updated_at || 0);
  function sortedSidebarItems(items, pc = false) {
    const mode = effectiveSidebarSortBy();
    const manual = new Map((state.uiPrefs.sidebar_manual_order || []).map((id, i) => [id, i]));
    const date = item => mode === 'created' ? Number(item.created_at || sidebarUpdated(item, pc)) : sidebarUpdated(item, pc);
    const rank = item => manual.get(quickFilterKey(item, pc)) ?? -1;
    return [...items].sort((a, b) => (pc ? 0 : Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))) ||
      (mode === 'manual' ? rank(a) - rank(b) : 0) || date(b) - date(a));
  }
  function sidebarMovePlan(id, delta) {
    // 运行中及已完成快捷视图保留自己的实时顺序，不在这些视图里调序。
    if (runningOnly || doneOnly) return null;
    const box = $('threadList'), row = box.querySelector?.(`[data-tid="${CSS.escape(id)}"]`);
    const container = row?.closest?.('.folder-children') || box;
    if (!row) return null;
    const threads = new Map(state.threads.map(t => [t.id, t]));
    const candidates = [...container.querySelectorAll('[data-tid]')].map(el => threads.get(el.dataset.tid)).filter(Boolean);
    const ids = new Set(candidates.map(t => t.id));
    const parent = t => ids.has(t.parent_thread_id) ? t.parent_thread_id : null;
    const item = threads.get(id);
    const doneGroup = row.closest('.folder-group')?.querySelector('.folder-head')?.dataset.toggleFolder === 'status:done';
    const siblings = candidates.filter(t => parent(t) === parent(item) && Boolean(t.pinned) === Boolean(item.pinned) &&
      (!doneGroup || donePriority(t) === donePriority(item))).map(t => t.id);
    const i = siblings.indexOf(id), j = i + delta;
    if (i < 0 || j < 0 || j >= siblings.length || siblings.length > 200 || siblings.some(key => key.length > 160)) return null;
    [siblings[i], siblings[j]] = [siblings[j], siblings[i]];
    // 从更新时间/创建时间切换时，先保存当前可见顺序，再交换相邻项。
    const current = new Set(siblings);
    return sidebarIdList([...siblings, ...(state.uiPrefs.sidebar_manual_order || []).filter(key => !current.has(key))], 200, 160);
  }
  function moveSidebarThread(id, delta) {
    const order = sidebarMovePlan(id, delta);
    if (!order) return;
    // 侧栏会话行以 data-tid 为稳定标识，先捕获旧几何再播放新位置。
    const flip=window.TailMotion?.captureFlip?.($('threadList'),'[data-tid]');
    saveUiPrefs({sidebar_sort_by:'manual',sidebar_manual_order:order});
    renderThreads();
    window.TailMotion?.playFlip?.(flip,$('threadList'),'[data-tid]');
    showToast(delta < 0 ? '已上移' : '已下移');
  }
  const envGroups = [['env:cloud_dir','云端常规目录'],['env:worktree','Worktree（分支工作树）'],['env:pc','本机会话']];
  const statusGroups = [['status:running','运行中'],['status:inbox','需处理'],['status:done','已完成'],['status:other','其他对话']];
  const worktreeRelative = path => /\/\.worktrees\/([^/]+)/.exec(path)?.[1] || '';
  function sidebarWorkspaceInfo(path, workspaces = state.workspaces) {
    const norm = normWsPath(path);
    const matches = workspaces.filter(w => {
      const wp = normWsPath(w.path);
      return wp === norm || (wp !== '/' && norm.startsWith(wp + '/'));
    }).sort((a, b) => b.path.length - a.path.length);
    const ws = matches[0];
    const worktreeName = worktreeRelative(norm), isWorktree = Boolean(ws?.is_worktree || worktreeName);
    if (ws?.repo_root) return {root:normWsPath(ws.repo_root),name:ws.repo_name || basenamePath(ws.repo_root),isWorktree};
    if (worktreeName) {
      const known = workspaces.filter(w => w.repo_root && !w.is_worktree && worktreeName.startsWith((w.repo_name || basenamePath(w.repo_root)) + '-'))
        .sort((a, b) => (b.repo_name || basenamePath(b.repo_root)).length - (a.repo_name || basenamePath(a.repo_root)).length)[0];
      if (known) return {root:normWsPath(known.repo_root),name:known.repo_name || basenamePath(known.repo_root),isWorktree};
      const guessed = /^(.+?)-.+-[a-f\d]{10}$/i.exec(worktreeName)?.[1] || worktreeName.split('-')[0];
      return {root:norm.split('/.worktrees/')[0] + '/' + guessed,name:guessed,isWorktree};
    }
    return {root:'',name:'未关联仓库',isWorktree};
  }
  function sidebarStatusKey(item, pc) {
    if (isThreadRunning(item, pc)) return 'status:running';
    const outcome=effectiveTurnOutcome(item);
    if (!pc && (outcome.isInterrupted || outcome.isFailed || outcome.isAwaitingInput || (item.last_status !== 'cancelled' && (inboxSideBadge(item) || Number(item.unread_done) === 2)))) return 'status:inbox';
    if (pc ? isPcSessionDone(item) : isCloudThreadDone(item)) return 'status:done';
    return 'status:other';
  }
  const donePriority = (item, pc = false) => Number(unreadOf(item, pc) === 1 || doneReadInView.has(quickFilterKey(item, pc)));
  // 文件夹默认只渲染最近 10 条，其余收成一行「展开更多」，避免老对话把侧栏撑得很长。
  const SIDEBAR_FOLDER_LIMIT = 10;
  // 展开态只存在当前页面内存里：刷新页面后恢复默认的最近 10 条，不写入任何持久化偏好。
  const sidebarExpandedFolderSet = new Set();
  // 旧版曾把展开态写进本地偏好；启动时顺手清掉这条残留。只清本地缓存，绝不同步远端。
  try {
    if (Array.isArray(state?.uiPrefs?.sidebar_expanded_folders) && state.uiPrefs.sidebar_expanded_folders.length) {
      state.uiPrefs.sidebar_expanded_folders = [];
      saveUiPrefs({sidebar_expanded_folders: []}, false);
    }
  } catch (_) {}
  // 运行中、未读、置顶或手动待确认的会话始终保留在可见区，不会被截断藏起来。
  function sidebarPinnedRow(item, pc) {
    return Boolean(item.pinned) || isThreadRunning(item, pc) || Boolean(unreadOf(item, pc)) ||
      (!pc && isManualConfirm(item)) || item.id === (pc ? state.activePcSessionId : state.activeThreadId);
  }
  function visibleFolderItems(items, key, pc = false) {
    if (items.length <= SIDEBAR_FOLDER_LIMIT) return {rows: items, hidden: 0, expanded: false, collapsible: 0};
    const defaultRows = items.slice(0, SIDEBAR_FOLDER_LIMIT);
    for (const item of items.slice(SIDEBAR_FOLDER_LIMIT)) if (sidebarPinnedRow(item, pc)) defaultRows.push(item);
    // 必须保留项可能覆盖全部超出项；此时没有可折叠内容，就不该出现任何展开/收起按钮。
    const collapsible = items.length - defaultRows.length;
    if (collapsible <= 0) return {rows: items, hidden: 0, expanded: false, collapsible: 0};
    if (sidebarExpandedFolderSet.has(normFolderKey(key))) return {rows: items, hidden: 0, expanded: true, collapsible};
    return {rows: defaultRows, hidden: collapsible, expanded: false, collapsible};
  }
  function folderMoreRow(key, hidden, expanded = false, collapsible = hidden) {
    if (!expanded && hidden > 0) {
      return `<button type="button" class="folder-more-row" data-expand-folder="${escapeHtml(key)}" aria-expanded="false">还有 ${hidden} 条 · 展开</button>`;
    }
    if (expanded && collapsible > 0) {
      return `<button type="button" class="folder-more-row is-collapse" data-expand-folder="${escapeHtml(key)}" aria-expanded="true" title="收起，仅显示最近 ${SIDEBAR_FOLDER_LIMIT} 条">收起其余 ${collapsible} 条</button>`;
    }
    return '';
  }
  function toggleFolderExpand(key) {
    const norm = normFolderKey(key);
    const collapsing = sidebarExpandedFolderSet.delete(norm);
    if (!collapsing) sidebarExpandedFolderSet.add(norm);
    // 展开态只存在内存里，既不改本地偏好，也不触发远端同步。
    const findFolderHead = list => {
      if (!list || typeof list.querySelectorAll !== 'function') return null;
      return [...list.querySelectorAll('.folder-head[data-toggle-folder]')]
        .find(el => el?.dataset && normFolderKey(el.dataset.toggleFolder) === norm) || null;
    };
    // 收起前先把分组头同步归位到列表顶部：renderThreads() 折叠 40→10 行时前 10 行位移为 0，
    // 不会产生 220ms FLIP 位移动画，避免侧栏整体飞跃抖动和手机端触控误拦截。
    if (collapsing && typeof document !== 'undefined') {
      const list = document.getElementById('threadList');
      const head = findFolderHead(list);
      if (head && typeof head.getBoundingClientRect === 'function' && typeof list.getBoundingClientRect === 'function') {
        const headRect = head.getBoundingClientRect(), listRect = list.getBoundingClientRect();
        if (headRect && listRect && headRect.top < listRect.top) {
          list.scrollTop = Math.max(0, (list.scrollTop || 0) + (headRect.top - listRect.top));
        }
      }
    }
    renderThreads();
    if (!collapsing || typeof document === 'undefined') return;
    // 收起后文件夹标题可能已被滚出可视区，把它拉回最近位置，避免视野停在空白处（兜底）。
    const list = document.getElementById('threadList');
    if (!list || typeof list.querySelectorAll !== 'function') return;
    const head = findFolderHead(list);
    if (!head || typeof head.getBoundingClientRect !== 'function' || typeof list.getBoundingClientRect !== 'function') return;
    const headRect = head.getBoundingClientRect(), listRect = list.getBoundingClientRect();
    if (headRect && listRect && headRect.top < listRect.top) {
      if (typeof scrollChildIntoContainer === 'function') scrollChildIntoContainer(list, head, {block: 'nearest'});
      else list.scrollTop = Math.max(0, (Number(list.scrollTop) || 0) + headRect.top - listRect.top);
    }
  }
  let sidebarEnvFetchStarted = false;
  function maybeFetchSidebarEnv() {
    if (sidebarEnvFetchStarted || state.pcSessionsLoaded || archivedOnly() || state.sideScope === 'pc') return;
    sidebarEnvFetchStarted = true;
    void refreshPcSessions(false, true);
  }
  // 折叠组下的当前活跃行：优先用 row 渲染器补 is-collapsed-active 标识，缺省时退化为在生成的行 HTML 上补类。
  function collapsedActiveRowHtml(item, pc, children, row) {
    if (typeof row === 'function') return row(item, 'is-collapsed-active');
    return String(children([item]) || '').replace('class="thread-row ', 'class="thread-row is-collapsed-active ');
  }
  function renderSidebarGroup({key, label, path = label, items, pc = false, children, row}, collapsedSet) {
    const collapsed = collapsedSet.has(key);
    const active = items.some(item => item.id === (pc ? state.activePcSessionId : currentThreadId()));
    const runBadge = folderRunBadge(items, pc);
    const {rows, hidden, expanded, collapsible} = collapsed ? {rows: items, hidden: 0, expanded: false, collapsible: 0} : visibleFolderItems(items, key, pc);
    // 折叠文件夹保留当前打开会话：组内包含当前活跃会话时，折叠组头下方仍单独渲染这一条，其余同组会话继续隐藏。
    const activeItem = collapsed ? items.find(item => item.id === (pc ? state.activePcSessionId : currentThreadId())) : null;
    const collapsedActiveHtml = activeItem ? collapsedActiveRowHtml(activeItem, pc, children, row) : '';
    return `<div class="${folderGroupClasses(collapsed, active, runBadge)}">
      <div class="folder-head" data-toggle-folder="${escapeHtml(key)}" role="button" tabindex="0" aria-expanded="${!collapsed}" title="${escapeHtml(path)}">
        <span class="folder-caret">${ICONS.chevronDown}</span><span class="folder-ic">${ICONS.folder}</span><span class="folder-title">${escapeHtml(label)}</span>
        ${folderBadges(items, pc, runBadge)}<span class="folder-cnt mono">${items.length}</span>
      </div><div class="folder-children">${collapsed ? collapsedActiveHtml : children(rows) + folderMoreRow(key, hidden, expanded, collapsible)}</div></div>`;
  }
  function renderPcSidebarRow(s, showWs = true, extraClass = '') {
    const active = s.id === state.activePcSessionId ? 'is-active' : '';
    const wsShort = basenamePath(s.workspace_dir) || s.host_id;
    const title = cleanSessionTitle(s.title, '未命名会话', { titleSource: s.title_source });
    // 做法A：运行中行加 is-running-row，行首主位让给高对比转圈（引擎图标退居副行微标）；排队等锁的不算。
    const runningRow = s.running && !s.waiting_lock ? 'is-running-row' : '';
    const subHtml = rowSub(s, true);
    const subFlags = rowSubBadgeFlags(subHtml);
    return `<div class="thread-row is-pc-row ${active} ${extraClass} ${runningRow} ${subFlags.live ? 'has-live-badge' : ''} ${subFlags.subBadge ? 'has-sub-badge' : ''}" data-pcsid="${escapeHtml(s.id)}" role="button" tabindex="0" ${active ? 'aria-current="true"' : ''} title="${escapeHtml(s.workspace_dir || title)}">
      <div class="pc-row-top"><span class="pc-row-ic">${renderEngineIconStack(s)}</span>${rowState(s,true)}<span class="thread-row-title">${escapeHtml(title)}</span>${rowTime(s,true)}</div>
      ${subHtml}${rowTokensHtml(s, true)}<div class="pc-row-sub" hidden><span class="pc-row-ws mono">${escapeHtml(showWs ? wsShort : cleanEngineTitle(s.engine))}</span><span class="mono">${Number(s.message_count || 0)} 条</span></div>
    </div>`;
  }
  function statusSidebarHtml(items, pc, children, collapsedSet, row) {
    const buckets = new Map(statusGroups.map(([key]) => [key, []]));
    for (const item of items) buckets.get(sidebarStatusKey(item, pc)).push(item);
    return statusGroups.map(([key, label]) => {
      const rows = buckets.get(key);
      if (key === 'status:done') rows.sort((a, b) => (pc ? 0 : Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))) || donePriority(b, pc) - donePriority(a, pc));
      return rows.length ? renderSidebarGroup({key,label,items:rows,pc,children,row}, collapsedSet) : '';
    }).join('');
  }
  const sidebarEmpty = text => `<div style="padding:12px 10px;font-size:12.5px;color:var(--ink-3);">${text}</div>`;
  function placeSidebarNodes(container, nodes) {
    const kept = new Set(nodes);
    for (const child of [...container.children]) if (!kept.has(child)) child.remove();
    let next = container.firstElementChild;
    for (const node of nodes) {
      if (node === next) next = next.nextElementSibling;
      else if (container.moveBefore && node.isConnected) container.moveBefore(node, next);
      else container.insertBefore(node, next);
    }
  }
  function updateCloudSidebarRows(container, rendered, existingRows, changedRows) {
    const nodes = [...rendered.children].map(fresh => {
      const row = existingRows.get(fresh.dataset.tid);
      if (!row) return fresh;
      // 行级状态类全量对齐：漏同步任何一项都会让复用行与全量渲染不一致（运行行首槽位 / 折叠活跃行 / 暂搁行等）。
      for (const name of ['is-active', 'branch-current', 'is-awaiting-row', 'is-running-row', 'is-snoozed-row', 'is-collapsed-active', 'has-live-badge', 'has-sub-badge']) row.classList.toggle(name, fresh.classList.contains(name));
      if (fresh.hasAttribute('aria-current')) row.setAttribute('aria-current', 'true');
      else row.removeAttribute('aria-current');
      row.style.marginInlineStart = fresh.style.marginInlineStart;
      // 结构漂移兜底：复用行缺失标题区（.thread-row-top）而新渲染仍有时，说明该行内容已部分残缺，
      // 立即整行强制重画，杜绝「文件夹标题下方出现只剩绿色完成副行的无标题孤立行」。
      const structureDiverged = Boolean(row.querySelector?.('.thread-row-top')) !== Boolean(fresh.querySelector?.('.thread-row-top'));
      if (changedRows.has(row.dataset.tid) || structureDiverged) {
        row.title = fresh.title;
        if (row.innerHTML !== fresh.innerHTML) row.innerHTML = fresh.innerHTML;
      }
      return row;
    });
    placeSidebarNodes(container, nodes);
    // 孤立残留清扫：凡是脱离 .thread-row、直接挂在列表容器上的副行 / 完成绿字片段一律移除。
    // running→done 切换或增量部分更新时产生的这类碎片，正是「无标题孤立绿字行」的可见形态。
    for (const stray of container.querySelectorAll?.(':scope > .thread-row-sub, :scope > .row-finished') || []) stray.remove?.();
  }
  let prevSidebarGroup;
  function renderThreads(changedRows = null) {
    if (isAuthLocked()) return;
    try {
    syncQuickFilters();
    // bootstrap 首次写入 state.threads 后也经此入口初始化实时进度，覆盖蓝/绿槽快速重载场景。
    if(state.sideScope!=='pc')for(const thread of state.threads||[])syncSidebarLiveProgress(thread);
    paintInbox(false);
    refreshOverview();
    const box = $('threadList');
    const prevScrollTop = box ? box.scrollTop : 0;
    // 所有整表重建统一走此出口，写完 DOM 立即恢复滚动位置；增量更新与分组头主动定位不受影响。
    const setThreadsHtml = html => {
      if (!box) return;
      box.innerHTML = html;
      box.scrollTop = prevScrollTop;
    };
    syncPcStatusUI();
    const collapsedSet = new Set((state.uiPrefs.collapsed_folders || []).map(normFolderKey));
    const groupBy = effectiveSidebarGroupBy();
    const sameGroup = groupBy === prevSidebarGroup;
    if (!sameGroup && !doneOnly) doneReadInView.clear();
    prevSidebarGroup = groupBy;
    const isFlatMode = groupBy === 'none';

    if (state.sideScope === 'pc') {
      const q = (state.pcSearchQuery || '').trim().toLowerCase();
      const eng = (state.pcFilterEngine || '').trim().toLowerCase();
      const items = state.pcSessions || [];
      const filtered = (runningOnly ? runningFilterItems(items, true) : sortedSidebarItems(items, true)).filter((s) => {
        if (doneOnly && !isPcSessionDone(s)) return false;
        if (eng && String(s.engine || '').toLowerCase() !== eng) return false;
        if (q) {
          const hay = `${s.title || ''} ${cleanSessionTitle(s.title, '', { titleSource: s.title_source })} ${s.workspace_dir || ''} ${s.last_preview || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      if (!filtered.length) {
        if (runningOnly) { setThreadsHtml(runningEmpty); return; }
        if (doneOnly) { setThreadsHtml(doneEmpty); return; }
        setThreadsHtml(`<div style="padding:12px 10px;font-size:12.5px;color:var(--ink-3);">${(state.pcSessions || []).length ? '没有匹配的本机会话' : '等待本机守护同步会话（平时自动走只读模式 A）'}</div>`);
        return;
      }
      const renderRows = items => items.map(s => renderPcSidebarRow(s)).join('');
      const pcRow = (s, extra) => renderPcSidebarRow(s, true, extra);
      if (isFlatMode || q || runningOnly || doneOnly) {
        if (doneOnly) sortDoneItems(filtered, true);
        setThreadsHtml(renderRows(filtered));
        return;
      }
      if (groupBy === 'status') {
        setThreadsHtml(statusSidebarHtml(filtered, true, renderRows, collapsedSet, pcRow));
        return;
      }
      if (groupBy === 'env' || groupBy === 'repo') {
        const [key,label] = groupBy === 'env' ? envGroups[2] : ['repo:__non_repo__','未关联仓库'];
        setThreadsHtml(renderSidebarGroup({key,label,items:filtered,pc:true,children:renderRows,row:pcRow}, collapsedSet));
        return;
      }
      // 本机会话按文件夹分组（只显示有会话的文件夹）
      const pcGroups = new Map();
      for (const s of filtered) {
        const key = threadFolderKey(s, true);
        if (!pcGroups.has(key)) {
          pcGroups.set(key, {
            key,
            label: basenamePath(s.workspace_dir) || s.host_id || '未分类目录',
            fullPath: s.workspace_dir || s.host_id || '',
            items: []
          });
        }
        pcGroups.get(key).items.push(s);
      }
      setThreadsHtml(Array.from(pcGroups.values()).map(g => renderSidebarGroup({key:g.key,label:g.label,
        path:g.fullPath,items:g.items,pc:true,children:items => items.map(s => renderPcSidebarRow(s,false)).join(''),
        row:(s,extra) => renderPcSidebarRow(s,false,extra)}, collapsedSet)).join(''));
      return;
    }

    const cloudItems = sortedSidebarItems(visibleCloudThreads());
    // extraClass 供折叠组单独渲染当前活跃行等场景补充行级标识类。
    const renderCloudRow = (t, depth=0, extraClass='') => {
      const active = t.id === state.activeThreadId ? 'is-active' : '';
      const snoozed = isThreadSnoozed(t);
      const prefix = (t.parent_thread_id?'⑂ ':'')+(t.pinned?ICONS.pin:'');
      const title = escapeHtml(cleanSessionTitle(t.title, '未命名会话', { titleSource: t.title_source }));
      const archiveLabel = isThreadArchived(t.id) ? '取消归档' : '归档';
      const manual = isManualConfirm(t);
      const dir = groupBy === 'repo' && !runningOnly && !inboxOnly && !doneOnly ? basenamePath(t.workspace_dir) : '';
      // 做法A：运行中行加 is-running-row，行首主位让给高对比转圈（引擎图标退居副行微标）；排队等锁的不算。
      const runningRow = isThreadRunning(t,false) && !t.waiting_lock ? 'is-running-row' : '';
      const subHtml = rowSub(t);
      const tokensHtml = rowTokensHtml(t);
      const subFlags = rowSubBadgeFlags(subHtml);
      return `
        <div class="thread-row ${active} ${extraClass} ${side?.thread.id===t.id?'branch-current':''} ${(t.awaiting_input||t.pending_question)?'is-awaiting-row':''} ${snoozed?'is-snoozed-row':''} ${runningRow} ${subFlags.live ? 'has-live-badge' : ''} ${subFlags.subBadge ? 'has-sub-badge' : ''}" style="margin-inline-start:${Math.min(depth,4)*10}px" data-tid="${escapeHtml(t.id)}" role="button" tabindex="0" ${active ? 'aria-current="true"' : ''} title="${title}">
          <div class="thread-row-top"><span class="pc-row-ic">${renderEngineIconStack(t)}</span>${rowState(t)}${inboxSideBadge(t)}<span class="thread-row-title">${prefix}<span data-thread-title-text>${title}</span></span>${t.queued_count > 0 ? `<span class="queue-badge">⏳${Number(t.queued_count)}</span>` : ''}<span class="thread-actions">
          <button type="button" class="thread-del history-more" data-history-menu="${escapeHtml(t.id)}" aria-label="对话操作" title="对话操作">⋯</button><button type="button" class="thread-del" data-archive-tid="${escapeHtml(t.id)}" aria-label="${archiveLabel}" title="${archiveLabel}">${ICONS.archive}</button><button class="thread-del" data-pin="${escapeHtml(t.id)}" title="${t.pinned?'取消置顶':'置顶'}">${ICONS.pin}</button><button type="button" class="thread-del ${manual?'is-manual-confirm':''}" data-manual-confirm="${escapeHtml(t.id)}" aria-label="${manual?'取消待确认':'设为待确认'}" title="${manual?'取消待确认':'设为待确认'}">${ICONS.flag}</button><button class="thread-del" data-name="${escapeHtml(t.id)}" title="重命名">${ICONS.edit}</button>
          <button type="button" class="thread-del" data-del-tid="${escapeHtml(t.id)}" title="删除">${ICONS.trash}</button></span></div>${dir ? `<span class="thread-repo-context" title="${escapeHtml(t.workspace_dir)}">${escapeHtml(dir)}</span>` : ''}${subHtml}${tokensHtml}
        </div>
      `;
    };

    function cloudTree(items, keepOrder = false){
      if (keepOrder) {
        // 完成列表按未读和时间全局排序，分支仍保留缩进，不强制跟随父会话移动。
        const parents = new Map(items.map(t => [t.id, t.parent_thread_id]));
        return items.map(t => {
          let parent = t.parent_thread_id, depth = 0;
          while (parents.has(parent) && depth < 4) { depth++; parent = parents.get(parent); }
          return renderCloudRow(t, depth);
        }).join('');
      }
      const ids=new Set(items.map(t=>t.id)), children=new Map();
      for(const t of items){const key=ids.has(t.parent_thread_id)?t.parent_thread_id:null;
        if(!children.has(key))children.set(key,[]);children.get(key).push(t);}
      const rows=(key,depth)=>(children.get(key)||[]).map(t=>renderCloudRow(t,depth)+rows(t.id,depth+1)).join('');
      return rows(null,0);
    }
    const archivedEmpty = sidebarEmpty('暂无已归档会话');
    if (archivedOnly() && !cloudItems.length) { setThreadsHtml(archivedEmpty); return; }
    if (inboxOnly) { setThreadsHtml(cloudTree(cloudItems.filter(t => inboxSideBadge(t))) || sidebarEmpty('暂无需处理会话')); return; }
    if (runningOnly) { setThreadsHtml(cloudTree(runningFilterItems(visibleCloudThreads())) || runningEmpty); return; }
    if (doneOnly) { setThreadsHtml(cloudTree(sortDoneItems(cloudItems.filter(isCloudThreadDone)), true) || doneEmpty); return; }
    const incremental = changedRows && sameGroup && !archivedOnly();
    if (isFlatMode) {
      const html = cloudTree(cloudItems) || sidebarEmpty('发出首条指令后自动归档于此');
      if (incremental) {
        const template = document.createElement('template');
        template.innerHTML = html;
        const rows = new Map([...box.querySelectorAll('[data-tid]')].map(row => [row.dataset.tid, row]));
        updateCloudSidebarRows(box, template.content, rows, changedRows);
      } else setThreadsHtml(html);
      return;
    }
    if (groupBy === 'status') {
      setThreadsHtml(statusSidebarHtml(cloudItems, false, items => cloudTree(items, true), collapsedSet, (t, extra) => renderCloudRow(t, 0, extra)) || sidebarEmpty('暂无会话'));
      return;
    }
    if (groupBy === 'env') {
      maybeFetchSidebarEnv();
      const dirs = new Map(envGroups.map(([key]) => [key, []]));
      for (const t of cloudItems) dirs.get(sidebarWorkspaceInfo(t.workspace_dir).isWorktree ? 'env:worktree' : 'env:cloud_dir').push(t);
      if (!archivedOnly()) dirs.set('env:pc', sortedSidebarItems(state.pcSessions || [], true));
      setThreadsHtml(envGroups.map(([key,label]) => {
        const items = dirs.get(key), pc = key === 'env:pc';
        return items.length ? renderSidebarGroup({key,label,items,pc,
          children:pc ? rows => rows.map(s => renderPcSidebarRow(s)).join('') : cloudTree,
          row:pc ? (s,extra) => renderPcSidebarRow(s,true,extra) : (t,extra) => renderCloudRow(t,0,extra)}, collapsedSet) : '';
      }).join('') || sidebarEmpty('暂无会话'));
      return;
    }
    if (groupBy === 'repo') {
      const repos = new Map();
      for (const t of cloudItems) {
        const {root,name} = sidebarWorkspaceInfo(t.workspace_dir || state.workspaces[0]?.path);
        const key = 'repo:' + (root || '__non_repo__');
        if (!repos.has(key)) repos.set(key, {key,label:name,path:root || name,items:[],children:cloudTree,row:(t,extra) => renderCloudRow(t,0,extra)});
        repos.get(key).items.push(t);
      }
      setThreadsHtml([...repos.values()].map(g => renderSidebarGroup(g, collapsedSet)).join('') || sidebarEmpty('暂无会话'));
      return;
    }

    // 云端会话文件夹树：只显示已经有对话的文件夹 + 用户手动添加的文件夹
    const manualOrdered = archivedOnly() ? [] : (state.uiPrefs.sidebar_folders || []).map(normWsPath);
    const manualSet = new Set(manualOrdered);
    const groupsMap = new Map();

    for (const t of cloudItems) {
      const wp = threadFolderKey(t);
      if (!groupsMap.has(wp)) {
        groupsMap.set(wp, {
          path: t.workspace_dir || wp,
          normPath: wp,
          name: workspaceLabelForPath(wp),
          threads: [],
          latestTs: Number(t.updated_at || 0),
          isManual: manualSet.has(wp)
        });
      }
      const g = groupsMap.get(wp);
      g.threads.push(t);
      g.latestTs = Math.max(g.latestTs, Number(t.updated_at || 0));
    }

    // 合并用户手动添加但暂未产生对话的空文件夹
    for (let i = 0; i < manualOrdered.length; i++) {
      const mp = manualOrdered[i];
      if (!groupsMap.has(mp)) {
        const wsObj = (state.workspaces || []).find((w) => normWsPath(w.path) === mp);
        groupsMap.set(mp, {
          path: wsObj ? wsObj.path : mp,
          normPath: mp,
          name: workspaceLabelForPath(mp),
          threads: [],
          latestTs: 1e12 - i,
          isManual: true
        });
      }
    }

    const groups = Array.from(groupsMap.values()).sort((a, b) => {
      const priority=Number(b.threads.some(t=>t.pinned))-Number(a.threads.some(t=>t.pinned));if(priority)return priority;
      if (a.threads.length > 0 && b.threads.length === 0) return -1;
      if (a.threads.length === 0 && b.threads.length > 0) return 1;
      return b.latestTs - a.latestTs;
    });

    if (!groups.length) {
      setThreadsHtml(`
        <div style="padding:12px 10px;font-size:12.5px;color:var(--ink-3);line-height:1.55;">
          发出首条消息后，会自动在对应文件夹下显示对话；也可点击右上 <strong>+ 文件夹</strong> 手动添加工作目录。
        </div>
      `);
      return;
    }

    const curNormWs = normWsPath(state.workspaceDir);
    const groupHtml = (g) => {
      const hasActive = g.threads.some((t) => t.id === state.activeThreadId);
      const isCurrentWs = g.normPath === curNormWs && !state.activeThreadId;
      const isCollapsed = collapsedSet.has(g.normPath);
      const runBadge = folderRunBadge(g.threads, false);
      const unpinBtn = (g.threads.length === 0 && g.isManual)
        ? `<button type="button" class="folder-mini-act is-remove" data-unpin-folder="${escapeHtml(g.normPath)}" title="从侧栏移除此空文件夹">✕</button>`
        : '';
      const {rows, hidden, expanded, collapsible} = isCollapsed ? {rows: g.threads, hidden: 0, expanded: false, collapsible: 0} : visibleFolderItems(g.threads, g.normPath, false);
      // 与 renderSidebarGroup 同口径：折叠时仍单独渲染组内当前打开的会话，避免折叠后迷路。
      const collapsedActiveItem = isCollapsed ? g.threads.find(t => t.id === currentThreadId()) : null;
      const collapsedActiveHtml = collapsedActiveItem ? renderCloudRow(collapsedActiveItem, 0, 'is-collapsed-active') : '';
      const childrenHtml = g.threads.length
        ? (isCollapsed ? collapsedActiveHtml : cloudTree(rows) + folderMoreRow(g.normPath, hidden, expanded, collapsible))
        : isCollapsed ? '' : `<button type="button" class="folder-empty-row" data-new-in-folder="${escapeHtml(g.path)}">+ 在此文件夹开启新对话</button>`;

      return `
        <div class="${folderGroupClasses(isCollapsed, hasActive, runBadge)}">
          <div class="folder-head ${isCurrentWs ? 'is-current-ws' : ''}" data-toggle-folder="${escapeHtml(g.normPath)}" role="button" tabindex="0" aria-expanded="${!isCollapsed}" title="${escapeHtml(g.path)}">
            <span class="folder-caret">${ICONS.chevronDown}</span>
            <span class="folder-ic">${ICONS.folder}</span>
            <span class="folder-title">${escapeHtml(g.name)}</span>
            ${folderBadges(g.threads, false, runBadge)}<span class="folder-cnt mono">${g.threads.length}</span>
            <button type="button" class="folder-mini-act" data-new-in-folder="${escapeHtml(g.path)}" title="在此文件夹新建对话">+</button>
            ${unpinBtn}
          </div>
          <div class="folder-children">
            ${childrenHtml}
          </div>
        </div>
      `;
    };
    if (!incremental) { setThreadsHtml(groups.map(groupHtml).join('')); return; }

    // 只补齐受影响的文件夹，沿用现有会话行和统一的排序、折叠规则。
    const existingGroups = new Map([...box.querySelectorAll(':scope > .folder-group > .folder-head')]
      .map(head => [head.dataset.toggleFolder, head.parentElement]));
    const existingRows = new Map();
    const affected = new Set();
    for (const [key, group] of existingGroups) {
      if (group.matches('.has-active') || group.querySelector('.thread-row.is-active, .folder-head.is-current-ws')) affected.add(key);
      for (const row of group.querySelectorAll('[data-tid]')) {
        existingRows.set(row.dataset.tid, row);
        if (changedRows.has(row.dataset.tid)) affected.add(key);
      }
    }
    const template = document.createElement('template');
    const nodes = groups.map(g => {
      const group = existingGroups.get(g.normPath);
      if (group && !affected.has(g.normPath) && !g.threads.some(t => changedRows.has(t.id) || t.id === state.activeThreadId)) return group;
      template.innerHTML = groupHtml(g);
      const fresh = template.content.firstElementChild;
      if (!group) return template.content.removeChild(fresh);
      group.className = fresh.className;
      const head = group.firstElementChild;
      if (head.outerHTML !== fresh.firstElementChild.outerHTML) head.replaceWith(fresh.firstElementChild);
      updateCloudSidebarRows(group.lastElementChild, fresh.lastElementChild, existingRows, changedRows);
      return group;
    });
    placeSidebarNodes(box, nodes);
    } finally {
      // 所有渲染分支渲染完成后统一刷新时间，复用行也能在超过 60 秒后原地更新「刚刚」。
      scheduleSidebarTimeRefresh();
    }
  }

  // ==================== 三端顶栏「更多」控制器 ====================
  // 三端统一由本控制器显示 #topMoreBtn（app.css 的桌面隐藏规则在运行时覆盖）。
  // 手机端顶栏仅保留「新建对话」与「更多」两枚图标，其余入口收进「更多」抽屉。
  const MORE_WHITELIST = new Set(['newChatTopBtn', 'topMoreBtn']);
  // 已知入口的分组、顺序、图标和文案；未知动态按钮统一进入「系统与外观」。
  const MORE_ITEM_META = [
    { id: 'newChatTopBtn', icon: 'plus', label: '新建对话', desc: '开启新的会话', group: 'session' },
    { id: 'topMultiChatBtn', icon: 'columns', label: '并排多聊', desc: '并排看板', group: 'session' },
    { id: 'spwsTopBtn', icon: 'layers', label: '空间', desc: '项目空间与记忆', group: 'session' },
    { id: 'tmaApprovalsBtn', icon: 'check', label: '审批', desc: '待审操作确认', group: 'session' },
    { id: 'tmaMemoryBtn', icon: 'brain', label: '记忆', desc: '跨会话记忆', group: 'session' },
    { id: 'topRefreshBtn', icon: 'refresh', label: '刷新会话', desc: '刷新页面与最新资源', group: 'session' },
    { id: 'topInboxBtn', icon: 'bell', label: '待办与通知', desc: '全局待办', group: 'session' },
    { id: 'coworkChipBtn', icon: 'sparkles', label: '技能 / 协作', desc: '助手预设与 Skills', group: 'resource' },
    { id: 'topUsageBtn', icon: 'chart', label: '用量统计', desc: '额度与统计', group: 'resource' },
    { id: 'topPtyBtn', icon: 'terminal', label: '网页终端', desc: '原生 PTY 终端', group: 'resource' },
    { id: 'topExitBtn', icon: 'swap', label: 'AI 出口', desc: '当前生效出口', group: 'resource', external: true },
    { id: 'topPcCombo', icon: 'monitor', label: '本机状态与同步卡', desc: '本机会话同步', group: 'resource' },
    { id: 'topPcModeBtn', icon: 'monitor', label: '本机状态', desc: '本机会话同步状态', group: 'resource' },
    { id: 'topPcPullBtn', icon: 'download', label: '拉取本机', desc: '同步本机会话', group: 'resource' },
    { id: 'piDockPinBtn', selector: '.pi-dock-pin-btn', icon: 'panelRight', label: '钉住工作台 Dock', desc: '固定右侧工作台', group: 'system' },
    { id: 'toggleDrawerBtn', icon: 'panelRight', label: '工作台概览', desc: '工具 / 任务 / 额度', group: 'system' },
    // 无顶栏宿主的原有抽屉专属入口，始终保留。
    { id: 'topMonitorBtn', icon: 'monitor', label: '副屏监工', desc: '独立看板 / 星盘动画', group: 'system', external: true }
  ];
  const MORE_ICON_FALLBACK = Object.fromEntries(MORE_ITEM_META.map(m => [m.id, m.icon]));
  const MORE_GROUPS = [
    { id: 'session', label: '会话与协作' },
    { id: 'resource', label: '模型与资源' },
    { id: 'system', label: '系统与外观' }
  ];
  const MORE_SHEET_REUSE_IDS = new Set(['topUsageBtn', 'topPcModeBtn', 'topExitBtn']);
  // 无 id 的未来动态按钮也分配稳定代理键，保证零入口丢失。
  const MORE_ANON_SOURCES = new WeakMap();
  let moreAnonSeq = 0;

  // app.css 禁止修改：仅在本文件注入少量菜单专属样式，并覆盖其 >640px 隐藏规则。
  function ensureTopMoreStyles() {
    if (!document.getElementById('topMoreResponsiveStyles')) {
      const style = document.createElement('style');
      style.id = 'topMoreResponsiveStyles';
      style.textContent = `
#topMoreBtn{display:inline-flex!important;position:relative;align-items:center;justify-content:center;flex:none}
#topMoreBtn[data-has-badge="1"]::after{content:"";position:absolute;top:3px;right:2px;width:7px;height:7px;border-radius:50%;background:#d94862;box-shadow:0 0 0 2px var(--surface,#fff);pointer-events:none}
#topMoreBtn #topMoreBadge{position:absolute;top:3px;right:1px;min-width:14px;height:14px;line-height:14px;padding:0 3px;font-size:10px;font-weight:600;box-sizing:border-box;border-radius:999px;background:var(--surface-soft);color:var(--ink-2);border:1px solid var(--line)}
#topMoreBtn #topMoreBadge.has-badge{background:#d94862;color:#fff;border-color:transparent}
#topMoreBtn #topMoreBadge.is-dot{min-width:8px;width:8px;height:8px;padding:0;border:0}
.top-more-item-badge[data-dot="1"]{min-width:8px;width:8px;height:8px;padding:0;border:0}
#sheetPanel:has(.top-more-sheet){width:min(680px,calc(100vw - 24px))!important;max-width:calc(100vw - 24px)!important;max-height:calc(100dvh - 24px)!important;margin:auto!important;overflow-y:auto!important}
#sheetOverlay:has(.top-more-sheet){padding:12px;box-sizing:border-box}
.top-more-sheet{width:100%;min-width:0;box-sizing:border-box}
.top-more-group{display:flex;flex-direction:column;gap:8px;min-width:0}
.top-more-group-title{margin:0;padding:0 2px;color:var(--ink-3);font-size:11px;font-weight:600;letter-spacing:.06em;line-height:1.5}
.top-more-empty{padding:18px 10px;color:var(--ink-3);font-size:13px;text-align:center}
.top-more-item-tag{flex:none;padding:1px 6px;border-radius:999px;background:var(--accent-soft);color:var(--accent);font-size:10px;font-style:normal;font-weight:600;line-height:1.5;white-space:nowrap}
@media(max-width:640px){#sheetPanel:has(.top-more-sheet){width:calc(100vw - 16px)!important;max-width:calc(100vw - 16px)!important;max-height:calc(100dvh - 12px)!important}}
/* 手机端仅放行「新建对话」与「更多」，其余顶栏图标全部收进更多抽屉；桌面/平板不受影响。 */
@media(max-width:640px){.floating-header .fh-right > :not(#newChatTopBtn):not(#topMoreBtn){display:none!important}}
/* 手机端极简模型入口：顶栏左侧紧凑胶囊，平板/桌面隐藏。 */
.mobile-top-model-btn{display:none}
@media(max-width:640px){
.mobile-top-model-btn{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:38vw;height:30px;padding:0 7px;border:1px solid var(--line);border-radius:999px;background:var(--surface-soft);color:var(--ink);font-size:11.5px;font-weight:500;line-height:1;white-space:nowrap;overflow:hidden;flex:0 1 auto}
.mobile-top-model-btn #mobileTopModelLabel{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mobile-top-model-btn .chevron{width:11px;height:11px;flex:none;opacity:.65}
.mobile-top-model-btn .provider-dot{width:14px;height:14px;flex:none}
}
`;
      (document.head || document.documentElement).appendChild(style);
    }
    const btn = $('topMoreBtn');
    if (btn) {
      // 内联 !important 同样高于 app.css 的 @media #topMoreBtn{display:none}。
      btn.style.setProperty('display', 'inline-flex', 'important');
    }
  }

  // 实时同步入口按钮 aria-expanded：以「更多抽屉是否仍挂在 #sheetBody」为准。
  function syncTopMoreExpanded() {
    const btn = $('topMoreBtn');
    if (!btn) return;
    const overlay = $('sheetOverlay');
    const open = Boolean(overlay && !overlay.hidden && $('sheetBody')?.querySelector('.top-more-sheet'));
    const val = String(open);
    if (btn.getAttribute('aria-expanded') !== val) btn.setAttribute('aria-expanded', val);
  }

  // 以真实布局判断入口是否被当前端型顶栏收起（覆盖 display:none、hidden 与响应式规则）。
  function isMoreEntryHidden(el) {
    if (!el || !el.isConnected || el.id === 'topMoreBtn') return false;
    if (el.hidden) return true;
    const css = window.getComputedStyle(el);
    if (css.display === 'none' || css.visibility === 'hidden') return true;
    return el.getClientRects().length === 0;
  }

  function moreSourceById(id) {
    if (id === 'piDockPinBtn') return document.querySelector('.floating-header .fh-right .pi-dock-pin-btn');
    if (id && id.startsWith('__topMoreAnon_')) return MORE_ANON_SOURCES.get(id) || null;
    return id ? document.getElementById(id) : null;
  }

  // 通用角标识别：数字角标与 pending/unread/attention 小红点均可透传。
  function readMoreBadge(el) {
    if (!el) return { count: 0, attention: false };
    let count = 0;
    let attention = false;
    const nodes = [el, ...el.querySelectorAll('[class*="badge"], [class*="Badge"], [data-badge]')];
    for (const node of nodes) {
      // 角标随父按钮一起被收起时 getClientRects() 为空，不能据此判为无提醒。
      if (node.hidden || window.getComputedStyle(node).display === 'none' || window.getComputedStyle(node).visibility === 'hidden') continue;
      const cls = String(node.className || '').toLowerCase();
      if (/(^|[\s-])(has-pending|is-urgent|has-attention|is-unread|has-badge|unread)([\s-]|$)/.test(cls)) attention = true;
      // 仅统计角标文本，避免把按钮标题里的数字误当待办数。
      if (node !== el && /badge|data-badge/.test(cls + ' ' + (node.getAttribute('data-badge') || ''))) {
        const text = String(node.textContent || '').trim();
        const n = Math.max(0, parseInt(text, 10) || 0);
        if (n > 0) { count += n; attention = true; }
        else if (text !== '0') attention = true; // 纯红点或 NEW 等无数值提醒。
      }
    }
    return { count, attention };
  }

  // 手机/平板或出口胶囊被收起时，在「更多」抽屉收录 AI 出口入口。
  function shouldCollectTopExitEntry() {
    const width = (typeof window !== 'undefined' && window.innerWidth) || document.documentElement?.clientWidth || 1280;
    if (width <= 1120) return true;
    const exitBtn = $('exitChipBtn');
    return !exitBtn || isMoreEntryHidden(exitBtn);
  }

  // 动态生成 AI 出口抽屉条目：展示当前生效短名，并把接管态写进副文案与徽章。
  function buildTopExitMoreEntry(base) {
    const info = typeof resolveEffectiveExitInfo === 'function' ? resolveEffectiveExitInfo() : null;
    const lock = typeof exitEffectiveLockState === 'function'
      ? exitEffectiveLockState(info)
      : { locked: Boolean(info?.locked), lockHint: info?.lockHint || '' };
    const effExit = info?.exit || (state.exits || []).find(item => item?.id === info?.id) || null;
    const shortName = info?.shortName || info?.short_name
      || (effExit && typeof exitDisplayShortName === 'function' ? exitDisplayShortName(effExit) : effExit?.short_name)
      || info?.id || '智能分流';
    const reason = String(info?.reason || '').trim();
    const desc = lock.locked ? shortName : (reason ? `${shortName} · ${reason}` : shortName);
    return { ...base, desc, tag: lock.locked ? '已接管' : '', locked: lock.locked, lockHint: lock.lockHint || '' };
  }

  // 自动收集当前视口隐藏入口：预设按钮 + 所有动态按钮；顶栏可见项不重复收录。
  function collectMoreEntries() {
    const dock = document.querySelector('.floating-header .fh-right');
    const entries = [];
    const seen = new Set();
    const add = (meta, btn) => entries.push({ ...meta, btn });
    if (dock) {
      for (const meta of MORE_ITEM_META) {
        if (meta.id === 'topExitBtn') {
          if (shouldCollectTopExitEntry()) add(buildTopExitMoreEntry(meta), null);
          continue;
        }
        if (meta.external) { add(meta, null); continue; }
        const btn = meta.selector ? dock.querySelector(meta.selector) : dock.querySelector('#' + meta.id);
        const combo = $('topPcCombo');
        if (btn && combo && seen.has(combo) && combo.contains(btn)) continue;
        if (btn && isMoreEntryHidden(btn)) {
          seen.add(btn);
          if (btn.id === 'topPcCombo') add({ ...meta, id: 'topPcCombo', group: 'resource', label: '本机状态与同步卡', desc: '本机会话同步', icon: 'monitor' }, btn);
          else add(meta, btn);
        }
      }
      const combo = $('topPcCombo');
      for (const el of dock.querySelectorAll('button, [role="button"]')) {
        if (seen.has(el) || el.id === 'topMoreBtn' || !isMoreEntryHidden(el)) continue;
        let key = el.id;
        if (!key) {
          key = MORE_ANON_SOURCES.get(el);
          if (!key) { key = '__topMoreAnon_' + (++moreAnonSeq); MORE_ANON_SOURCES.set(el, key); }
        }
        seen.add(el);
        if (combo && seen.has(combo) && combo.contains(el)) continue;
        const label = el.getAttribute('aria-label') || el.title || String(el.textContent || '').trim() || '功能';
        const group = ['topPcModeBtn', 'topPcPullBtn'].includes(el.id) ? 'resource' : 'system';
        add({ id: key, icon: 'more', label: label.slice(0, 24), desc: '扩展功能', group }, el);
      }
    } else {
      // 顶栏缺失时至少保留原有副屏监工入口。
      for (const meta of MORE_ITEM_META) if (meta.external) {
        if (meta.id === 'topExitBtn') { if (shouldCollectTopExitEntry()) add(buildTopExitMoreEntry(meta), null); }
        else add(meta, null);
      }
    }
    return entries;
  }

  // 抽屉内实时同步：通用角标、本机同步卡片状态点/文案、并排看板激活态。
  // 所有写回前先判重（值相同直接跳过），杜绝 MutationObserver 自激死循环。
  function syncMoreSheetLive(root) {
    for (const item of root.querySelectorAll('[data-more-badge]')) {
      const info = readMoreBadge(moreSourceById(item.getAttribute('data-more-badge')));
      const show = info.attention;
      if (item.hidden !== !show) item.hidden = !show;
      const text = info.count > 0 ? String(info.count) : '•';
      if (item.textContent !== text) item.textContent = text;
      item.setAttribute('data-dot', info.count > 0 ? '0' : '1');
      const cls = 'top-more-item-badge' + (show ? ' has-attention' : '');
      if (item.className !== cls) item.className = cls;
    }
    const combo = $('topPcCombo'), card = root.querySelector('.top-more-pc');
    if (combo && card && isMoreEntryHidden(combo)) {
      const dot = $('topPcDot'), lab = $('topPcLabel');
      const dDot = card.querySelector('.live-dot'), dLab = card.querySelector('#topMorePcLabel');
      if (dot && dDot && dDot.className !== String(dot.className)) dDot.className = String(dot.className);
      if (lab && dLab && dLab.textContent !== lab.textContent) dLab.textContent = lab.textContent;
      if (card.hidden) card.hidden = false;
    } else if (card && (!combo || !isMoreEntryHidden(combo))) {
      if (!card.hidden) card.hidden = true;
    }
    const mc = $('topMultiChatBtn'), dMc = root.querySelector('[data-more-proxy="topMultiChatBtn"]');
    if (mc && dMc) {
      const want = mc.classList.contains('is-active');
      if (dMc.classList.contains('is-active') !== want) dMc.classList.toggle('is-active', want);
    }
  }

  // 顶栏角标透传：只统计已收进菜单的入口；任何未读/待处理角标都点亮「⋯」。
  function syncTopMoreLive() {
    const btn = $('topMoreBtn'), badge = $('topMoreBadge');
    const entries = collectMoreEntries();
    let count = 0;
    let attention = false;
    for (const entry of entries) {
      const info = readMoreBadge(entry.btn);
      count += info.count;
      attention = attention || info.attention;
    }
    if (btn) {
      const val = attention ? '1' : '0';
      if (btn.getAttribute('data-has-badge') !== val) btn.setAttribute('data-has-badge', val);
    }
    if (badge) {
      if (badge.hidden !== !attention) badge.hidden = !attention;
      const text = count > 0 ? String(count) : '•';
      if (badge.textContent !== text) badge.textContent = text;
      const cls = 'top-more-badge' + (attention ? ' has-badge' : '') + (attention && count === 0 ? ' is-dot' : '');
      if (badge.className !== cls) badge.className = cls;
    }
    const overlay = $('sheetOverlay');
    if (overlay && !overlay.hidden) {
      const root = $('sheetBody')?.querySelector('.top-more-sheet');
      if (root) {
        // 菜单打开期间晚到的动态入口也立即补入，按当前端型重新分组且不重复。
        const next = buildMoreSheetHtml();
        if (root.dataset.moreSignature !== moreSheetSignature(next)) {
          const scrollTop = root.parentElement.scrollTop;
          root.outerHTML = next;
          bindMoreSheetItems($('sheetBody')?.querySelector('.top-more-sheet'));
          $('sheetBody').scrollTop = scrollTop;
        } else syncMoreSheetLive(root);
      }
    }
  }

  // 宫格卡片行：优先复用原按钮内的真实 SVG，缺失时回退单色线性 ICONS。
  function moreItemHtml(entry) {
    const { id, btn } = entry;
    const svg = btn?.querySelector('svg')?.outerHTML || ICONS[MORE_ICON_FALLBACK[id]] || ICONS.more;
    const active = btn?.classList.contains('is-active') ? ' is-active' : '';
    const info = readMoreBadge(btn);
    const badge = '<b class="top-more-item-badge' + (info.attention ? ' has-attention' : '') + '" data-more-badge="' + escapeHtml(id) + '" data-dot="' + (info.count > 0 ? '0' : '1') + '"' + (info.attention ? '' : ' hidden') + '>' + (info.count > 0 ? info.count : '•') + '</b>';
    const tag = entry.tag ? '<em class="top-more-item-tag">' + escapeHtml(entry.tag) + '</em>' : '';
    return '<button type="button" class="top-more-item' + active + '" data-more-proxy="' + escapeHtml(id) + '">'
      + '<span class="top-more-item-ic" aria-hidden="true">' + svg + '</span>'
      + '<span class="top-more-item-txt"><b>' + escapeHtml(entry.label) + '</b><small>' + escapeHtml(entry.desc) + '</small></span>'
      + tag + badge + '</button>';
  }

  function moreSheetSignature(html) {
    // 忽略实时角标数值与自身签名，只让入口集合/顺序变化触发重建。
    return html.replace(/<b class="top-more-item-badge[\s\S]*?<\/b>/g, '')
      .replace(/ data-more-signature="[^"]*"/g, '').replace(/ is-active/g, '');
  }

  function pcMoreCardHtml() {
    const combo = $('topPcCombo');
    if (!combo || !isMoreEntryHidden(combo)) return '';
    const dot = $('topPcDot'), lab = $('topPcLabel');
    const dotCls = dot ? String(dot.className) : 'live-dot';
    const labTxt = (lab ? String(lab.textContent || '').trim() : '') || '本机';
    return '<div class="top-more-pc">'
      + '<span class="top-more-pc-info"><i class="' + escapeHtml(dotCls) + '" aria-hidden="true"></i><b id="topMorePcLabel">' + escapeHtml(labTxt) + '</b></span>'
      + '<span class="top-more-pc-acts">'
      + '<button type="button" class="top-more-pc-btn" data-more-proxy="topPcModeBtn">状态</button>'
      + '<button type="button" class="top-more-pc-btn" data-more-proxy="topPcPullBtn">拉取本机</button>'
      + '</span></div>';
  }

  // 三组仅在当前组有隐藏入口时渲染；本机同步卡作为资源组的一部分。
  function buildMoreSheetHtml() {
    const entries = collectMoreEntries();
    const parts = [];
    for (const group of MORE_GROUPS) {
      const items = entries.filter(entry => entry.group === group.id && entry.id !== 'topPcCombo');
      if (group.id === 'resource') {
        const card = pcMoreCardHtml();
        if (card) parts.push('<section class="top-more-group" aria-label="' + group.label + '"><h3 class="top-more-group-title">' + group.label + '</h3><div class="top-more-grid">' + card + items.map(moreItemHtml).join('') + '</div></section>');
        else if (items.length) parts.push('<section class="top-more-group" aria-label="' + group.label + '"><h3 class="top-more-group-title">' + group.label + '</h3><div class="top-more-grid">' + items.map(moreItemHtml).join('') + '</div></section>');
        continue;
      }
      if (items.length) parts.push('<section class="top-more-group" aria-label="' + group.label + '"><h3 class="top-more-group-title">' + group.label + '</h3><div class="top-more-grid">' + items.map(moreItemHtml).join('') + '</div></section>');
    }
    if (!parts.length) parts.push('<div class="top-more-empty">当前顶栏已显示全部功能入口</div>');
    const html = '<div class="top-more-sheet" role="group" aria-label="更多功能列表" data-more-signature="' + escapeHtml(moreSheetSignature(parts.join(''))) + '">' + parts.join('') + '</div>';
    return html;
  }

  function bindMoreSheetItems(root) {
    if (!root || root._topMoreBound) return;
    root._topMoreBound = true;
    root.addEventListener('click', (ev) => {
      const item = ev.target.closest('[data-more-proxy]');
      if (item && root.contains(item)) proxyTrigger(String(item.getAttribute('data-more-proxy') || ''));
    });
    syncMoreSheetLive(root);
  }

  // 抽屉项代理触发：仅调用原按钮 .click()，绝不复制业务代码。
  function proxyTrigger(id) {
    if (id === 'topMonitorBtn') {
      closeSheet();
      syncTopMoreExpanded();
      window.open('/monitor', '_blank', 'noopener');
      return;
    }
    if (id === 'topExitBtn') {
      // 复用宿主 openSheet 原子替换内容，直接打开出口线路抽屉，不先关闭当前抽屉避免闪烁。
      if (typeof openExitSheet === 'function') openExitSheet(false);
      syncTopMoreExpanded();
      return;
    }
    const target = moreSourceById(id);
    if (!target) return;
    if (MORE_SHEET_REUSE_IDS.has(id)) {
      // 用量/本机入口复用宿主 openSheet：同一同步栈原子替换内容，不能预先关闭。
      target.click();
    } else {
      closeSheet();
      syncTopMoreExpanded();
      target.click();
    }
    syncTopMoreExpanded();
  }

  function toggleMoreSheet() {
    const overlay = $('sheetOverlay');
    if (overlay && !overlay.hidden && $('sheetBody')?.querySelector('.top-more-sheet')) {
      closeSheet();
      syncTopMoreExpanded();
      return;
    }
    openSheet('更多功能', buildMoreSheetHtml(), true);
    bindMoreSheetItems($('sheetBody')?.querySelector('.top-more-sheet'));
    syncTopMoreExpanded();
  }

  // 幂等挂载入口按钮：置于 .fh-right 末尾，内置 ICONS.more 防止错过首次图标水合。
  function ensureTopMoreBtn() {
    const dock = document.querySelector('.floating-header .fh-right');
    if (!dock) return null;
    let btn = document.getElementById('topMoreBtn');
    if (btn && !btn.isConnected) btn.remove();
    if (!btn) {
      btn = document.createElement('button');
      btn.id = 'topMoreBtn';
      btn.className = 'ghost-icon-btn top-more-btn';
      btn.type = 'button';
      btn.title = '更多工具与功能';
      btn.setAttribute('aria-label', '更多功能');
      btn.setAttribute('aria-haspopup', 'dialog');
      btn.setAttribute('aria-expanded', 'false');
      btn.innerHTML = '<span data-ic="more">' + (ICONS.more || '') + '</span><b id="topMoreBadge" class="top-more-badge" hidden>0</b>';
      dock.appendChild(btn);
    }
    ensureTopMoreStyles();
    if (!btn._topMoreBound) {
      btn.addEventListener('click', toggleMoreSheet);
      btn._topMoreBound = true;
    }
    return btn;
  }

  // 观察器与收口：动态入口/角标实时透传；跨端 resize 不关闭菜单，只重算隐藏项分组。
  let topMoreLiveObserver = null;
  let topMoreOverlayObserved = false;
  let topMoreEscapeBound = false;
  function installTopMoreObservers() {
    const overlay = $('sheetOverlay');
    if (!overlay || topMoreOverlayObserved || typeof MutationObserver !== 'function') return;
    topMoreOverlayObserved = true;
    ensureTopMoreStyles();
    new MutationObserver(() => syncTopMoreExpanded())
      .observe(overlay, { attributes: true, attributeFilter: ['hidden'] });
    const dock = document.querySelector('.floating-header .fh-right');
    if (dock) {
      topMoreLiveObserver = new MutationObserver(() => syncTopMoreLive());
      topMoreLiveObserver.observe(dock, {
        childList: true, subtree: true, attributes: true,
        attributeFilter: ['class', 'hidden', 'style', 'aria-label', 'title'], characterData: true
      });
    }
    window.addEventListener('resize', () => { ensureTopMoreStyles(); syncTopMoreLive(); });
    if (!topMoreEscapeBound) {
      topMoreEscapeBound = true;
      document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape' || event.isComposing) return;
        if (!overlay.hidden && $('sheetBody')?.querySelector('.top-more-sheet')) {
          event.preventDefault();
          event.stopPropagation();
          closeSheet();
          syncTopMoreExpanded();
        }
      }, true);
      // 宿主已有遮罩关闭处理器；这里只同步 aria，确保外点关闭行为三端一致。
      overlay.addEventListener('click', (event) => {
        if (event.target === overlay) syncTopMoreExpanded();
      });
    }
    syncTopMoreLive();
  }

  // 初始化：defer 脚本按片段顺序拼接，共享助手（如 $）在后续片段才完成初始化，
  // 因此统一延后到本轮脚本全部求值完成后再挂载，避免 TDZ 引用错误。
  (function initTopMoreController() {
    if (typeof document === 'undefined') return;
    let tries = 0;
    const boot = () => {
      try {
        const btn = ensureTopMoreBtn();
        installTopMoreObservers();
        if (btn) { syncTopMoreLive(); return; }
      } catch (err) { /* 共享助手尚未就绪时静默重试 */ }
      if (++tries <= 20) setTimeout(boot, 250);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
    else if (typeof setTimeout === 'function') setTimeout(boot, 0);
  })();

  // 侧栏批复流统一出口：供其他模块、命令面板与单测调用。
  if (typeof window !== 'undefined') {
    window.TailAISidebarTriage = { isThreadSnoozed, snoozeThread, getNextPendingTriageThread, jumpToNextPendingTriage, renderEngineIconStack };
  }
  // 流式顶栏原位刷新兼容：双色胶囊场景按内部 HTML 同步，避免 textContent 赋值冲掉徽章结构。
  if (typeof updateStreamingHeadTelemetry === 'function' && !updateStreamingHeadTelemetry.__tokBadgeSafe) {
    const originalUpdateStreamingHeadTelemetry = updateStreamingHeadTelemetry;
    updateStreamingHeadTelemetry = function(node, msg, view) {
      originalUpdateStreamingHeadTelemetry(node, msg, view);
      const tel = node?.querySelector?.('.asst-head .asst-telemetry');
      const item = tel?.querySelector?.('[data-tel-key="usage-token"].msg-tok-combined');
      if (!item) return;
      const sm = ensureStageMetrics(msg);
      const usage = computeTurnCombinedUsage(msg, sm);
      if (!(usage.hasSubUsage && usage.subTokens > 0)) return;
      const html = renderMainSubBadgesHtml(usage.mainTokens, usage.subTokens);
      if (item.innerHTML !== html) item.innerHTML = html;
    };
    updateStreamingHeadTelemetry.__tokBadgeSafe = true;
  }
