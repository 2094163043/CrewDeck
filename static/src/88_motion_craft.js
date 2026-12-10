// 88 全站微交互底座：共享滑块、数字跳动、复制反馈、折叠与浮层动效。
// 仅通过 window.TailMotion 暴露轻量接口；所有监听与动画均可在能力缺失时静默降级。
function initMotionCraft() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return null;
  if (window.TailMotion && window.TailMotion.__motionCraftReady) return window.TailMotion;

  const root = document.documentElement;
  if (!root || !root.classList || !document.addEventListener || !document.querySelectorAll || typeof Element === 'undefined') return null;
  const motionQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const numberFrames = new WeakMap();
  const activeNumbers = new Set();
  const flashTimers = new WeakMap();
  const copyFlashTimes = new WeakMap();
  const sliders = new Map();
  const sliderObservers = new Map();
  const overlayHosts = new Map();
  const overlayObservers = new Map();
  let syncRaf = 0;
  let syncTimer = 0;
  let resizeObserver = null;
  let mutationObserver = null;
  let destroyed = false;

  const isReducedMotion = () => Boolean(motionQuery && motionQuery.matches);
  const isPaused = () => destroyed || document.hidden === true || root.classList.contains('mc-paused');
  const shouldAnimate = () => !isReducedMotion() && !isPaused();
  const nextFrame = (fn) => {
    if (typeof window.requestAnimationFrame === 'function') return window.requestAnimationFrame(fn);
    return window.setTimeout(() => fn(Date.now()), 16);
  };
  const cancelFrame = (id) => {
    if (!id) return;
    if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(id);
    else window.clearTimeout(id);
  };

  // 数字与文案分离，保留货币符号、正负号、单位、千分位和小数位。
  function parseNumber(text) {
    const match = String(text == null ? '' : text).match(/^([^\d+-]*)([+-]?)(\d[\d,]*(?:\.\d+)?)([\s\S]*)$/);
    if (!match) return null;
    return {
      prefix: match[1], sign: match[2], value: Number(match[3].replace(/,/g, '')),
      raw: match[3], grouped: match[3].includes(','), decimals: (match[3].split('.')[1] || '').length, suffix: match[4],
    };
  }

  function formatNumber(parts, value, next, prefix) {
    const fixed = Math.abs(value).toFixed(next.decimals);
    let integer = fixed.split('.')[0];
    if (next.grouped) integer = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (prefix == null ? next.prefix : prefix) + (value < 0 ? '-' : next.sign) + integer + (next.decimals ? '.' + fixed.split('.')[1] : '') + next.suffix;
  }

  function animateNumber(el, nextText, opts) {
    if (!el || typeof el.textContent === 'undefined') return;
    const finalText = String(nextText == null ? '' : nextText);
    const old = numberFrames.get(el);
    if (old) { cancelFrame(old.raf); numberFrames.delete(el); }
    const current = parseNumber(el.textContent);
    const next = parseNumber(finalText);
    // 非数字、终值相同或降级模式下同步落值，避免无效帧与闪烁。
    if (!shouldAnimate() || !current || !next || current.suffix !== next.suffix || !Number.isFinite(next.value)) {
      el.textContent = finalText;
      return;
    }
    if (current.value === next.value && current.decimals === next.decimals) {
      el.textContent = finalText;
      return;
    }
    const settings = opts && typeof opts === 'object' ? opts : {};
    const duration = Math.max(0, Math.min(1000, Number(settings.duration) || 260));
    const started = performance.now();
    const frame = { raf: 0, finalText };
    numberFrames.set(el, frame);
    activeNumbers.add(el);
    const tick = (now) => {
      if (!shouldAnimate() || numberFrames.get(el) !== frame) { el.textContent = frame.finalText; numberFrames.delete(el); activeNumbers.delete(el); return; }
      const progress = Math.min(1, (now - started) / Math.max(1, duration));
      const eased = progress === 1 ? 1 : 1 - Math.pow(2, -10 * progress);
      // 前缀不同也保留数字连续性，结束时再一次性落到新前缀的精确终值。
      el.textContent = formatNumber(current, current.value + (next.value - current.value) * eased, next, current.prefix);
      if (progress < 1) frame.raf = nextFrame(tick);
      else { el.textContent = frame.finalText; numberFrames.delete(el); activeNumbers.delete(el); }
    };
    frame.raf = nextFrame(tick);
  }

  function pulseCheck(el) {
    if (!el || !el.classList || !shouldAnimate()) return;
    const old = flashTimers.get(el);
    if (old) window.clearTimeout(old);
    el.classList.remove('mc-copy-ok');
    // 重启动画前读取一次布局，重复点击也能清晰看到弹簧回弹。
    void el.offsetWidth;
    el.classList.add('mc-copy-ok');
    flashTimers.set(el, window.setTimeout(() => {
      el.classList.remove('mc-copy-ok');
      flashTimers.delete(el);
    }, shouldAnimate() ? 560 : 0));
  }

  function flashCopied(codeEl, btnEl) {
    if (!shouldAnimate()) return;
    const isCode = (el) => Boolean(el && (el.tagName === 'CODE' || el.tagName === 'PRE'
      || (el.closest && el.closest('pre'))));
    const isButton = (el) => Boolean(el && (el.tagName === 'BUTTON' || el.hasAttribute?.('data-copy-code')
      || (el.closest && el.closest('[data-copy-code]'))));
    // 同时接受 (codeEl, btnEl) 与历史调用 (btnEl, codeEl)，自动识别节点职责。
    let target = isCode(codeEl) ? codeEl : (isCode(btnEl) ? btnEl : null);
    let button = isButton(btnEl) ? btnEl : (isButton(codeEl) ? codeEl : null);
    if (!target && button) {
      const card = button.closest ? button.closest('.code-card') : null;
      target = card && card.querySelector ? card.querySelector('pre > code') : null;
    }
    if (!target && codeEl && isCode(codeEl)) target = codeEl;
    if (!target || !target.classList) return;
    const now = performance.now();
    const previous = copyFlashTimes.get(target) ?? -Infinity;
    // 捕获点击与复制成功回调最多间隔数百毫秒，180ms 内合并为一次反馈。
    if (now - previous < 180) return;
    copyFlashTimes.set(target, now);
    const old = flashTimers.get(target);
    if (old) window.clearTimeout(old);
    target.classList.remove('mc-code-copied');
    void target.offsetWidth;
    target.classList.add('mc-code-copied');
    flashTimers.set(target, window.setTimeout(() => {
      target.classList.remove('mc-code-copied');
      flashTimers.delete(target);
    }, 520));
    if (button) pulseCheck(button);
  }

  // 复制反馈使用捕获阶段，先于原复制逻辑响应；不改变按钮文案及既有事件返回行为。
  function installCopyFeedback() {
    document.addEventListener('click', (event) => {
      const button = event.target && event.target.closest ? event.target.closest('[data-copy-code]') : null;
      if (button) flashCopied(document.getElementById(button.getAttribute('data-copy-code')), button);
    }, true);
  }

  const sliderSelector = '.side-scope-tabs,.sheet-tabs,.seg-group,.pc-eng-chips,[role="tablist"]';
  const sliderItemSelector = 'button,[role="tab"],.scope-tab,.seg-tab,.mini-seg,.pc-eng-chip';

  function sliderItems(host) {
    return Array.from(host.children || []).filter((el) => el instanceof Element && el.matches(sliderItemSelector));
  }

  function activeItem(items) {
    return items.find((el) => el.classList.contains('is-active') || el.classList.contains('active')
      || el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true'
      || el.hasAttribute('aria-current')) || null;
  }

  // 第一阶段只读几何，第二阶段统一写入；滑块不接收指针事件，绝不遮挡原按钮。
  function paintSliders() {
    if (isPaused() || destroyed) return;
    const reads = [];
    for (const [host, pill] of sliders) {
      if (!host.isConnected) {
        const observer = sliderObservers.get(host);
        if (observer) observer.disconnect();
        sliderObservers.delete(host);
        if (pill.parentNode) pill.parentNode.removeChild(pill);
        sliders.delete(host);
        continue;
      }
      if (!host.getClientRects().length || host.hidden) { pill.style.opacity = '0'; continue; }
      const style = window.getComputedStyle(host);
      const items = sliderItems(host).filter((el) => el.getClientRects().length && !el.hidden);
      const active = activeItem(items);
      if (!active || items.length < 2 || style.flexWrap === 'wrap' || style.display === 'none') { pill.style.opacity = '0'; continue; }
      const rects = items.map((el) => el.getBoundingClientRect());
      const tops = rects.map((rect) => rect.top);
      // 同一行允许少量基线误差，跨行分段容器直接放弃共享滑块。
      if (Math.max.apply(null, tops) - Math.min.apply(null, tops) > 4) { pill.style.opacity = '0'; continue; }
      const hostRect = host.getBoundingClientRect();
      const activeRect = active.getBoundingClientRect();
      if (!activeRect.width || !activeRect.height) { pill.style.opacity = '0'; continue; }
      reads.push({ host, pill, x: activeRect.left - hostRect.left + host.scrollLeft, y: activeRect.top - hostRect.top + host.scrollTop, width: activeRect.width, height: activeRect.height, radius: style.borderRadius });
    }
    for (const read of reads) {
      read.pill.style.width = read.width + 'px';
      read.pill.style.height = read.height + 'px';
      read.pill.style.borderRadius = read.radius;
      read.pill.style.transform = 'translate3d(' + read.x + 'px,' + read.y + 'px,0)';
      read.pill.style.opacity = '1';
    }
  }

  function scheduleSync(delay) {
    if (syncTimer) window.clearTimeout(syncTimer);
    syncTimer = window.setTimeout(() => {
      syncTimer = 0;
      if (syncRaf) cancelFrame(syncRaf);
      syncRaf = nextFrame(paintSliders);
    }, delay == null ? 64 : delay);
  }

  function discoverSliders(node) {
    if (!node || node.nodeType !== 1) return;
    let hosts = [];
    if (node.matches && node.matches(sliderSelector)) hosts.push(node);
    if (node.querySelectorAll) hosts = hosts.concat(Array.from(node.querySelectorAll(sliderSelector)));
    for (const host of hosts) {
      if (sliders.has(host) || !host.isConnected) continue;
      const pill = document.createElement('span');
      pill.className = 'mc-pill-slider';
      pill.setAttribute('aria-hidden', 'true');
      host.classList.add('mc-slider-host');
      if (window.getComputedStyle(host).position === 'static') host.style.position = 'relative';
      host.appendChild(pill);
      sliders.set(host, pill);
      if (resizeObserver && typeof resizeObserver.observe === 'function') {
        try { resizeObserver.observe(host); } catch (_) { /* 静默 */ }
      }
      observeSlider(host);
    }
  }

  function observeSlider(host) {
    if (!mutationObserver || sliderObservers.has(host) || typeof window.MutationObserver !== 'function') return;
    const observer = new window.MutationObserver((records) => {
      if (isPaused() || destroyed) return;
      // 滑块视觉节点不参与属性观察，style 写入不会形成自激回调。
      if (records.every((record) => record.target.classList?.contains('mc-pill-slider'))) return;
      scheduleSync(32);
    });
    observer.observe(host, { attributes: true, subtree: true, attributeFilter: ['class', 'aria-selected', 'aria-pressed', 'hidden'] });
    sliderObservers.set(host, observer);
  }

  function syncSliders() {
    if (destroyed) return;
    discoverSliders(root);
    scheduleSync(0);
  }

  function installSliders() {
    syncSliders();
    if (typeof window.ResizeObserver === 'function') {
      resizeObserver = new window.ResizeObserver(() => scheduleSync(48));
      for (const host of sliders.keys()) {
        try { resizeObserver.observe(host); } catch (_) { /* 静默 */ }
      }
    }
    // 横向滚动容器中的胶囊随内容一起移动，不额外增加滚动监听开销。
  }

  function contentTarget(details) {
    const children = Array.from(details.children || []);
    // 思考与步骤动画覆盖完整内容区，不再只作用于内部第一个工具条。
    return children.find((el) => el.matches?.('.worklog-panel, .worklog-plan-list')) || children.find((el) => el.tagName !== 'SUMMARY') || null;
  }

  function installDetails() {
    const selector = 'details.steps-card,.history-source details';
    document.addEventListener('toggle', (event) => {
      const details = event.target;
      // 聊天 trace-item 由渲染层按用户点击显式驱动，程序设 open 与流式 morph 不补播。
      if (!details || !details.matches || !details.matches(selector) || details.closest?.('#chatStream')) return;
      if (!details.open || !shouldAnimate()) return;
      const content = contentTarget(details);
      if (!content) return;
      content.classList.remove('mc-fold-open');
      void content.offsetWidth;
      content.classList.add('mc-fold-open');
      window.setTimeout(() => content.classList.remove('mc-fold-open'), 280);
    }, true);
  }

  // 浮层打开后才挂动画类，关闭立即可断言 hidden；不写内联 transform，避免与定位样式冲突。
  const overlayIds = ['modelPopover', 'contextPopover', 'statsPopover', 'sideFilterPopover', 'modePopover', 'inlineQuotePopover', 'sheetPanel', 'subagentPane'];
  const overlaySelector = overlayIds.map((id) => '#' + id).join(',');

  function syncOverlay(id) {
    let el = overlayHosts.get(id);
    if (!el || !el.isConnected) {
      const oldObserver = overlayObservers.get(id);
      if (oldObserver) oldObserver.disconnect();
      overlayObservers.delete(id);
      overlayHosts.delete(id);
      el = document.getElementById(id);
      if (el) registerOverlay(id, el);
    }
    if (!el) return;
    const visible = !el.hidden && el.getClientRects().length > 0;
    const animated = visible && shouldAnimate();
    // 只在目标态变化时写类，避免自身 class 回调造成循环。
    const present = el.classList.contains('mc-overlay-in');
    if (animated && !present) el.classList.add('mc-overlay-in');
    else if (!animated && present) el.classList.remove('mc-overlay-in');
  }

  function registerOverlay(id, el) {
    if (overlayObservers.has(id) || typeof window.MutationObserver !== 'function') return;
    const observer = new window.MutationObserver(() => syncOverlay(id));
    // 每个浮层独立观察，不遍历 body，也不观察子树。
    observer.observe(el, { attributes: true, attributeFilter: ['hidden', 'class'] });
    overlayObservers.set(id, observer);
  }

  function discoverOverlays(node) {
    if (!node || node.nodeType !== 1) return;
    if (overlayIds.includes(node.id)) {
      overlayHosts.set(node.id, node);
      registerOverlay(node.id, node);
      syncOverlay(node.id);
    }
    if (node.querySelectorAll) {
      for (const el of node.querySelectorAll(overlaySelector)) {
        overlayHosts.set(el.id, el);
        registerOverlay(el.id, el);
        syncOverlay(el.id);
      }
    }
  }

  function installOverlays() {
    for (const id of overlayIds) {
      const el = document.getElementById(id);
      if (el) { overlayHosts.set(id, el); registerOverlay(id, el); }
    }
    for (const id of overlayIds) syncOverlay(id);
    return () => { for (const id of overlayIds) syncOverlay(id); };
  }

  function installArrivalClasses() {
    if (!mutationObserver) return;
    // morph 复用节点时 WeakSet 去重，避免独立胶囊随每帧重复弹跳。
    const seenChips = new WeakSet();
    const markChip = (el) => {
      if (!el?.classList?.contains?.('mc-chip-pop') && !seenChips.has(el)) {
        seenChips.add(el);
        el.classList.add('mc-chip-pop');
      }
    };
    const mark = (node) => {
      if (!node || node.nodeType !== 1) return;
      // 步骤完成反馈统一由消息渲染层标记，此处只处理独立文件与命令胶囊。
      if (node.matches('.md-file-chip,.file-chip,.command-chip')) markChip(node);
      if (node.querySelectorAll) {
        for (const el of node.querySelectorAll('.md-file-chip,.file-chip,.command-chip')) markChip(el);
      }
    };
    mutationObserver.setArrivalMarker(mark);
  }

  function installMutationPipeline() {
    if (typeof window.MutationObserver !== 'function') return;
    let markArrivals = () => {};
    mutationObserver = new window.MutationObserver((records) => {
      if (isPaused() || destroyed) return;
      let needsSync = false;
      for (const record of records) {
        if (record.type === 'childList') {
          for (const node of record.addedNodes) { discoverSliders(node); discoverOverlays(node); markArrivals(node); }
          needsSync = needsSync || Boolean(record.addedNodes.length);
        } else needsSync = true;
      }
      if (needsSync) scheduleSync(64);
      syncOverlays();
    });
    mutationObserver.setArrivalMarker = (fn) => { markArrivals = fn; };
  }

  function finishAnimations() {
    // 后台暂停或降低动态效果时，所有数字立即落到终值，不等待下一帧。
    const selection = window.getSelection?.();
    for (const el of document.querySelectorAll('span.mc-tok')) {
      if (selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(el)) continue;
      const text = document.createTextNode(el.textContent || '');
      el.replaceWith(text);
    }
    for (const el of activeNumbers) {
      const frame = numberFrames.get(el);
      if (!frame) { activeNumbers.delete(el); continue; }
      cancelFrame(frame.raf);
      el.textContent = frame.finalText;
      numberFrames.delete(el);
      activeNumbers.delete(el);
    }
    for (const el of document.querySelectorAll('.mc-code-copied,.mc-copy-ok')) el.classList.remove('mc-code-copied', 'mc-copy-ok');
    root.classList.add('mc-paused');
    if (syncRaf) { cancelFrame(syncRaf); syncRaf = 0; }
    if (syncTimer) { window.clearTimeout(syncTimer); syncTimer = 0; }
    for (const el of overlayHosts.values()) el.classList.remove('mc-overlay-in');
  }

  let syncOverlays = () => {};
  function bootMotionCraft() {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', bootMotionCraft, { once: true });
      return;
    }
    document.addEventListener('click', (event) => {
      const target = event.target && event.target.closest ? event.target.closest(sliderSelector) : null;
      if (target) scheduleSync(0);
    }, true);
    window.addEventListener('resize', () => scheduleSync(80), { passive: true });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) finishAnimations();
      else { root.classList.remove('mc-paused'); syncSliders(); syncOverlays(); }
    }, { passive: true });
    if (motionQuery && typeof motionQuery.addEventListener === 'function') {
      motionQuery.addEventListener('change', () => {
        if (isReducedMotion()) finishAnimations();
        else { root.classList.remove('mc-paused'); syncSliders(); syncOverlays(); }
      });
    }
    installCopyFeedback();
    installDetails();
    installMutationPipeline();
    if (mutationObserver && document.body) {
      // body 仅发现新增节点；所有属性观察都限定在具体浮层或滑块容器。
      mutationObserver.observe(document.body, { childList: true, subtree: true });
    }
    syncOverlays = installOverlays();
    installSliders();
    installArrivalClasses();
    window.TailMotion = { animateNumber, syncSliders, flashCopied, pulseCheck, isReducedMotion, __motionCraftReady: true };
  }
  bootMotionCraft();
  return null;
}
