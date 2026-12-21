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
  const motionTimers = new Set();
  const chipPopCleanups = new WeakMap();
  const flashTimers = new WeakMap();
  const copyTargetTimers = new WeakMap();
  const copyFlashTimes = new WeakMap();
  const copySuccessTimes = new WeakMap();
  const copyDoneTimers = new WeakMap();
  const foldTimers = new WeakMap();
  const shakeTimers = new WeakMap();
  const spinTimers = new WeakMap();
  const paneTimers = new WeakMap();
  const sliders = new Map();
  const sliderObservers = new Map();
  const sliderPainted = new WeakSet();
  const lastSliderRects = new Map();
  // 记录每个已渲染 host 上一次对应的激活项节点：激活项未切换时滑块只静默对齐，绝不重播弹簧。
  const lastSliderActive = new WeakMap();
  const overlayHosts = new Map();
  const overlayObservers = new Map();
  const backdropStates = new Map();
  const flipStates = new Set();
  let syncRaf = 0;
  let syncTimer = 0;
  let resizeObserver = null;
  let mutationObserver = null;
  let destroyed = false;
  let scaffoldingInstalled = false;
  let slidersInstalled = false;
  let deferredMotionBootStarted = false;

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
  const later = (fn, delay) => {
    const id = window.setTimeout(() => {
      motionTimers.delete(id);
      fn();
    }, Math.max(0, Number(delay) || 0));
    motionTimers.add(id);
    return id;
  };
  const clearLater = (id) => {
    if (!id) return;
    window.clearTimeout(id);
    motionTimers.delete(id);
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

  // 绿勾微标与按钮文案完全分离，重复触发时保留较晚的清理时刻。
  function markCopyDone(el, duration) {
    if (!el?.classList) return;
    const previous = copyDoneTimers.get(el);
    const expires = performance.now() + duration;
    if (previous && previous.expires >= expires) return;
    if (previous) clearLater(previous.id);
    el.classList.add('mc-copy-done');
    const entry = { id: 0, expires };
    entry.id = later(() => {
      el.classList.remove('mc-copy-done');
      if (copyDoneTimers.get(el) === entry) copyDoneTimers.delete(el);
    }, duration);
    copyDoneTimers.set(el, entry);
  }

  function pulseCheck(el) {
    if (!el || !el.classList || !shouldAnimate()) return;
    const old = flashTimers.get(el);
    if (old) clearLater(old);
    el.classList.remove('mc-copy-ok');
    // 重启动画前读取一次布局，重复点击也能清晰看到弹簧回弹。
    void el.offsetWidth;
    el.classList.add('mc-copy-ok');
    flashTimers.set(el, later(() => {
      el.classList.remove('mc-copy-ok');
      flashTimers.delete(el);
    }, 560));
    markCopyDone(el, 1250);
  }

  function copyTargetFor(button, targetEl) {
    if (targetEl?.classList) return targetEl;
    if (!button) return null;
    const direct = button.querySelector?.('code,input,textarea');
    if (direct) return direct;
    const adjacent = button.parentElement?.querySelector?.('code,input,textarea');
    if (adjacent) return adjacent;
    const scope = button.closest?.('.code-card,.tool-command,.copy-field,.input-row,.field-row,.setting-choice');
    return scope?.querySelector?.('code,input,textarea') || null;
  }

  function markCopySuccess(btnEl, targetEl) {
    if (!btnEl?.classList || !shouldAnimate()) return;
    const now = performance.now();
    const previous = copySuccessTimes.get(btnEl) ?? -Infinity;
    // 点击捕获与复制成功回调可能相隔数百毫秒，180ms 内合并为一次反馈。
    if (now - previous < 180) return;
    copySuccessTimes.set(btnEl, now);
    const old = flashTimers.get(btnEl);
    if (old) clearLater(old);
    btnEl.classList.remove('mc-copy-ok');
    void btnEl.offsetWidth;
    btnEl.classList.add('mc-copy-ok');
    flashTimers.set(btnEl, later(() => {
      btnEl.classList.remove('mc-copy-ok');
      flashTimers.delete(btnEl);
    }, 560));
    markCopyDone(btnEl, 1350);
    const target = copyTargetFor(btnEl, targetEl);
    if (!target?.classList) return;
    const oldTarget = copyTargetTimers.get(target);
    if (oldTarget) clearLater(oldTarget);
    target.classList.remove('mc-copy-flash');
    void target.offsetWidth;
    target.classList.add('mc-copy-flash');
    copyTargetTimers.set(target, later(() => {
      target.classList.remove('mc-copy-flash');
      copyTargetTimers.delete(target);
    }, 560));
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
    const old = copyTargetTimers.get(target);
    if (old) clearLater(old);
    target.classList.remove('mc-code-copied');
    void target.offsetWidth;
    target.classList.add('mc-code-copied');
    copyTargetTimers.set(target, later(() => {
      target.classList.remove('mc-code-copied');
      copyTargetTimers.delete(target);
    }, 520));
    if (button) pulseCheck(button);
  }

  // 复制反馈使用捕获阶段，先于原复制逻辑响应；不改变按钮文案及既有事件返回行为。
  function installCopyFeedback() {
    const selector = '[data-copy-code],[data-copy-path],[data-copy-command],[data-copy-msg],[data-diag-copy],[data-im-action="copy-pair"],#selCopyBtn,#ptyCopyCodeBtn,#ptyCopyUrlBtn,#imgLbCopy';
    document.addEventListener('click', (event) => {
      const button = event.target && event.target.closest ? event.target.closest(selector) : null;
      if (!button) return;
      if (button.hasAttribute('data-copy-code')) {
        flashCopied(document.getElementById(button.getAttribute('data-copy-code')), button);
      } else {
        markCopySuccess(button);
      }
    }, true);
  }

  const sliderSelector = '.side-scope-tabs,.sheet-tabs,.seg-group,.seg-tabs,.setting-seg,.pc-eng-chips,.ext-hub-tabs,.mcp-subtabs,.mode-scope-bar,.mode-segments,.model-tabs,.model-depth-pills,.mode-efforts,.mode-timeout-group,.effort-pills,.budget-presets,.budget-since-modes,.ctx-preset-seg,.mcb-cols,.mcb-tabs,.ptabs,.client-artifact-pills,.cli-diag-filters,.inbox-filters,.cli-account-choices,[role="tablist"],.settings-nav-list';
  const sliderItemSelector = 'button,[role="tab"],.scope-tab,.seg-tab,.mini-seg,.pc-eng-chip,.ctx-preset-btn,[data-level],[data-settings-tab],[data-setting]';

  function sliderItems(host) {
    return Array.from(host.children || []).filter((el) => el instanceof Element && el.matches(sliderItemSelector));
  }

  // 单选激活判定：aria-current 需排除 'false'/空值，避免误判接管多选容器。
  function isActiveItem(el) {
    return el.classList.contains('is-active') || el.classList.contains('active')
      || el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true'
      || Boolean(el.getAttribute('aria-current') && el.getAttribute('aria-current') !== 'false');
  }

  // 滑块接管标记统一出入口：退出接管时压平胶囊并摘除标记；点亮前先判重，杜绝 MutationObserver 自激循环。
  function setSliderActive(host, pill, visible) {
    if (visible) {
      if (host.getAttribute('data-mc-slider-active') !== '1') host.setAttribute('data-mc-slider-active', '1');
    } else {
      if (pill.style.opacity !== '0') pill.style.opacity = '0';
      if (host.hasAttribute('data-mc-slider-active')) host.removeAttribute('data-mc-slider-active');
    }
  }

  // 稳定键用于跨 innerHTML 重绘续滑，优先使用渲染层显式标记。
  function stableSliderKey(host) {
    if (host.dataset.mcSliderKey) return host.dataset.mcSliderKey;
    if (host.id) return host.id;
    const classes = Array.from(host.classList || []).filter((name) => name && name !== 'mc-slider-host' && !name.startsWith('is-'));
    const base = classes.includes('settings-nav-list') ? 'settings-nav' : (classes[0] || host.tagName.toLowerCase());
    const setting = host.querySelector?.('[data-setting]')?.getAttribute('data-setting');
    if (setting) return base + ':' + setting;
    const scopeRoot = host.parentElement?.closest?.('[id]') || null;
    const contextId = scopeRoot?.id || '';
    const extra = classes.find((name) => name !== base);
    let key = extra ? base + ':' + extra : (contextId ? base + ':' + contextId : base);
    // 同一表单/浮层内常有多个同类容器（多个 .mode-timeout-group/.mode-efforts/.effort-pills/.budget-presets）：
    // 同 base 宿主超过 1 个时叠加首个子项的 data-* 语义特征与稳定序号兜底，确保跨重绘续滑绝不撞键。
    if (scopeRoot && classes.length) {
      const twins = Array.from(scopeRoot.querySelectorAll('.' + base)).filter((el) => el instanceof Element && !el.hasAttribute('data-mc-no-slider'));
      if (twins.length > 1) {
        const index = Math.max(0, twins.indexOf(host));
        const firstItem = sliderItems(host)[0];
        const feature = firstItem ? (Array.from(firstItem.attributes || []).find((attr) => attr.name.startsWith('data-') && !attr.name.startsWith('data-mc-')) || {}).name || '' : '';
        key += ':' + (feature ? feature.slice(5) + '@' + index : 'idx@' + index);
      }
    }
    return key;
  }

  // 滑块必须相对宿主 padding box 定位；offset 链天然排除 border 与按压 transform 的视觉干扰。
  function measureTargetInHost(host, active) {
    let x = 0;
    let y = 0;
    let node = active;
    while (node && node !== host) {
      x += node.offsetLeft;
      y += node.offsetTop;
      node = node.offsetParent;
    }
    if (node === host) {
      return { x, y, width: active.offsetWidth, height: active.offsetHeight };
    }

    // position:fixed、shadow DOM 等极少数场景无法沿 offsetParent 回到宿主，回退到视口几何。
    const hostRect = host.getBoundingClientRect();
    const activeRect = active.getBoundingClientRect();
    const width = active.offsetWidth;
    const height = active.offsetHeight;
    // .mc-tap-control 以中心 scale(.97/.96)：按布局尺寸还原缩放产生的左右/上下视觉内缩。
    const insetX = width > 0 && Math.abs(activeRect.width - width) > 0.5 ? (width - activeRect.width) / 2 : 0;
    const insetY = height > 0 && Math.abs(activeRect.height - height) > 0.5 ? (height - activeRect.height) / 2 : 0;
    return {
      x: activeRect.left - hostRect.left + host.scrollLeft - host.clientLeft - insetX,
      y: activeRect.top - hostRect.top + host.scrollTop - host.clientTop - insetY,
      width,
      height,
    };
  }

  function writeSliderRect(pill, rect, from) {
    pill.style.transformOrigin = 'top left';
    pill.style.width = rect.width + 'px';
    pill.style.height = rect.height + 'px';
    pill.style.borderRadius = rect.radius;
    if (from && rect.width > 0 && rect.height > 0) {
      // 宽度与高度差折算为缩放，真正运动的属性始终只有 transform 和 opacity。
      const scaleX = from.width / rect.width;
      const scaleY = from.height / rect.height;
      pill.style.transform = 'translate3d(' + from.x + 'px,' + from.y + 'px,0) scale(' + scaleX + ',' + scaleY + ')';
    } else {
      pill.style.transform = 'translate3d(' + rect.x + 'px,' + rect.y + 'px,0)';
    }
    pill.style.opacity = '1';
  }

  function sliderRectChanged(previous, next) {
    return Boolean(previous && (Math.abs(previous.x - next.x) > 1 || Math.abs(previous.y - next.y) > 1 || Math.abs(previous.width - next.width) > 1));
  }

  // 第一阶段只读几何，第二阶段统一写入；滑块不接收指针事件，绝不遮挡原按钮。
  function paintSliders(settle) {
    if (destroyed || (isPaused() && !settle)) return;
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
      // 不满足单选滑块展示条件（宿主隐藏、多选、折行、零尺寸）时一律退出接管：隐藏胶囊、摘除标记后跳过。
      const drop = () => setSliderActive(host, pill, false);
      if (!host.getClientRects().length || host.hidden) { drop(); continue; }
      const style = window.getComputedStyle(host);
      const items = sliderItems(host).filter((el) => el.getClientRects().length && !el.hidden);
      const actives = items.filter(isActiveItem);
      // 多选开关组（actives.length > 1）或无激活项时滑块自动退出接管，100% 恢复原按钮框。
      if (actives.length !== 1 || items.length < 2 || style.display === 'none') { drop(); continue; }
      const rects = items.map((el) => el.getBoundingClientRect());
      const tops = rects.map((rect) => rect.top);
      const topSpread = Math.max.apply(null, tops) - Math.min.apply(null, tops);
      const settingsNav = host.matches('.settings-nav-list');
      // 设置导航在桌面纵向、手机三列网格均可定位；其他分段控件折行时同样退出接管。
      if (!settingsNav && topSpread > 4) { drop(); continue; }
      const active = actives[0];
      const rect = measureTargetInHost(host, active);
      if (!rect.width || !rect.height) { drop(); continue; }
      const activeStyle = window.getComputedStyle(active);
      const key = stableSliderKey(host);
      reads.push({
        host, pill, key, active,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        radius: activeStyle.borderRadius || style.borderRadius,
        previous: lastSliderRects.get(key),
      });
    }
    for (const read of reads) {
      const animate = shouldAnimate() && !settle;
      const changed = sliderRectChanged(read.previous, read);
      const firstPaint = !sliderPainted.has(read.host);
      // 激活项是否真的切换：徽标数字变化或字体加载只引起尺寸微调，不属于激活切换。
      const activeChanged = lastSliderActive.get(read.host) !== read.active;
      if (!animate) {
        read.pill.classList.add('mc-no-anim');
        read.pill.classList.remove('mc-sl-animate');
        writeSliderRect(read.pill, read);
      } else if (firstPaint && changed) {
        // 跨 innerHTML 重建的新宿主命中旧坐标时先无动画落回旧位置，再弹簧续滑向新激活项。
        read.pill.classList.add('mc-no-anim');
        writeSliderRect(read.pill, read, read.previous);
        void read.pill.offsetWidth;
        read.pill.classList.remove('mc-no-anim');
        read.pill.classList.add('mc-sl-animate');
        writeSliderRect(read.pill, read);
      } else if (firstPaint) {
        // 首次定位禁止从原点飞入，位置稳定后才启用共享弹簧过渡。
        read.pill.classList.add('mc-no-anim');
        writeSliderRect(read.pill, read);
        void read.pill.offsetWidth;
        read.pill.classList.remove('mc-no-anim');
        read.pill.classList.add('mc-sl-animate');
      } else if (activeChanged) {
        // 只有激活项真正切换才从当前位置弹簧滑向新目标，保住跨重建的续滑体验。
        read.pill.classList.remove('mc-no-anim');
        read.pill.classList.add('mc-sl-animate');
        writeSliderRect(read.pill, read);
      } else {
        // 同一宿主激活项未切换：保持 mc-no-anim 静默落位对齐，不移除该类、不播 340ms 弹性动画。
        read.pill.classList.add('mc-no-anim');
        read.pill.classList.remove('mc-sl-animate');
        writeSliderRect(read.pill, read);
      }
      // 滑块已实际接管并完成落位，才点亮 active 标记（setSliderActive 内部已判重，防自激）。
      setSliderActive(read.host, read.pill, true);
      sliderPainted.add(read.host);
      lastSliderActive.set(read.host, read.active);
      lastSliderRects.set(read.key, { x: read.x, y: read.y, width: read.width, height: read.height, radius: read.radius });
    }
  }

  function scheduleSync(delay) {
    if (destroyed) return;
    if (isPaused()) { paintSliders(true); return; }
    if (syncTimer) window.clearTimeout(syncTimer);
    // 定时器已触发、rAF 尚未执行时再次调度，取消旧帧，避免同一轮重复全页测量。
    if (syncRaf) { cancelFrame(syncRaf); syncRaf = 0; }
    syncTimer = window.setTimeout(() => {
      syncTimer = 0;
      if (syncRaf) cancelFrame(syncRaf);
      syncRaf = nextFrame(() => paintSliders(false));
    }, delay == null ? 64 : delay);
  }

  // 返回是否新注册了滑块宿主：供全局 MutationObserver 判断是否值得重测全页滑块。
  function discoverSliders(node) {
    if (!node || node.nodeType !== 1) return false;
    // data-mc-no-slider 标记的容器（多选开关组、纯动作按钮条、原生 radio 组）不注册滑块宿主。
    let hosts = [];
    if (node.matches && node.matches(sliderSelector) && !node.hasAttribute('data-mc-no-slider')) hosts.push(node);
    if (node.querySelectorAll) hosts = hosts.concat(Array.from(node.querySelectorAll(sliderSelector)).filter((el) => el instanceof Element && !el.hasAttribute('data-mc-no-slider')));
    let added = false;
    for (const host of hosts) {
      if (sliders.has(host) || !host.isConnected) continue;
      const pill = document.createElement('span');
      pill.className = 'mc-pill-slider mc-no-anim';
      pill.style.transformOrigin = 'top left';
      pill.setAttribute('aria-hidden', 'true');
      host.classList.add('mc-slider-host');
      if (window.getComputedStyle(host).position === 'static') host.style.position = 'relative';
      host.appendChild(pill);
      sliders.set(host, pill);
      if (resizeObserver && typeof resizeObserver.observe === 'function') {
        try { resizeObserver.observe(host); } catch (_) { /* 静默 */ }
      }
      observeSlider(host);
      added = true;
    }
    return added;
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

  function syncSlidersCore(immediate) {
    if (destroyed) return;
    // 立即贴合前丢弃尚未执行的平滑调度，防止旧帧随后覆盖本次同步结果。
    if (immediate === true) {
      if (syncTimer) { window.clearTimeout(syncTimer); syncTimer = 0; }
      if (syncRaf) { cancelFrame(syncRaf); syncRaf = 0; }
      discoverSliders(root);
      paintSliders(true);
      return;
    }
    discoverSliders(root);
    if (!shouldAnimate()) { paintSliders(true); return; }
    scheduleSync(0);
  }

  function syncSliders(immediate) {
    if (destroyed) return;
    ensureMotionSliders();
    syncSlidersCore(immediate);
  }

  function installSliders() {
    if (slidersInstalled || destroyed) return;
    slidersInstalled = true;
    syncSlidersCore();
    if (typeof window.ResizeObserver === 'function' && !resizeObserver) {
      resizeObserver = new window.ResizeObserver(() => scheduleSync(48));
    }
    if (resizeObserver) {
      for (const host of sliders.keys()) {
        try { resizeObserver.observe(host); } catch (_) { /* 静默 */ }
      }
    }
    // 横向滚动容器中的胶囊随内容一起移动，不额外增加滚动监听开销。
  }

  function contentTarget(details) {
    const children = Array.from(details.children || []);
    // 聊天过程区需要自然高度随流式内容增长，挂高度/位移动画会打断布局；这里只对设置类内容壳做折叠动效。
    return children.find((el) => el.matches?.('.setting-fold-body,.independent-api-body,.im-sub-fold-body,.option-list,.diff-file-body,.subagent-file-body'))
      || children.find((el) => el.tagName !== 'SUMMARY' && !el.matches?.('.worklog-panel,.worklog-plan-list')) || null;
  }

  function installDetails() {
    const selector = 'details';
    document.addEventListener('toggle', (event) => {
      const details = event.target;
      // 聊天思考与步骤流仍由消息渲染层控制，仅放行错误卡的技术详情。
      if (!details || !details.matches || !details.matches(selector)) return;
      if (details.closest?.('#chatStream') && !details.matches('details.err-details')) return;
      const content = contentTarget(details);
      if (!content) return;
      const old = foldTimers.get(content);
      if (old) clearLater(old);
      if (!details.open || !shouldAnimate()) {
        if (content.classList.contains('mc-fold-open')) content.classList.remove('mc-fold-open');
        foldTimers.delete(content);
        return;
      }
      if (content.classList.contains('mc-fold-open')) content.classList.remove('mc-fold-open');
      void content.offsetWidth;
      if (!content.classList.contains('mc-fold-open')) content.classList.add('mc-fold-open');
      foldTimers.set(content, later(() => {
        if (content.classList.contains('mc-fold-open')) content.classList.remove('mc-fold-open');
        foldTimers.delete(content);
      }, 300));
    }, true);
  }

  // ---------- 全站轻量自定义下拉框（13px 渐进增强） ----------
  const customSelectSelector = 'select:not([multiple]):not([size]):not([data-native-select])';
  const selectToTrigger = new WeakMap();
  const triggerToSelect = new WeakMap();
  const enhancedSelects = new Set();
  let csPopover = null;
  let csActiveSelect = null;
  let csActiveTrigger = null;
  let csActiveOptionIndex = -1;
  let csCloseTimer = 0;
  let csObserver = null;
  let csScanScheduled = false;
  let csInstalled = false;

  function ensureSelectPopover() {
    if (csPopover && csPopover.isConnected !== false) return csPopover;
    const existing = document.getElementById ? document.getElementById('csPopover') : null;
    if (existing) { csPopover = existing; return csPopover; }
    if (!document.body) return null;
    const pop = document.createElement('div');
    pop.id = 'csPopover';
    pop.className = 'cs-popover';
    pop.setAttribute('role', 'listbox');
    pop.hidden = true;
    document.body.appendChild(pop);
    csPopover = pop;
    return pop;
  }

  // 仅在值真正变化时写 DOM，避免 MutationObserver 与属性同步形成死循环。
  function syncSelectTrigger(select) {
    if (!select) return;
    const trigger = selectToTrigger.get(select);
    if (!trigger) return;
    const options = select.options || [];
    const selected = select.selectedIndex >= 0 && select.selectedIndex < options.length ? options[select.selectedIndex] : null;
    const nextText = selected && selected.textContent != null ? String(selected.textContent).trim() : '';
    const nextDisabled = Boolean(select.disabled);
    const nextHidden = Boolean(select.hidden);
    const label = trigger.querySelector ? trigger.querySelector('.cs-trigger-label') : null;
    if (label && label.textContent !== nextText) {
      label.textContent = nextText;
      if (trigger.title !== nextText) trigger.title = nextText;
    }
    if (trigger.disabled !== nextDisabled) trigger.disabled = nextDisabled;
    if (trigger.hidden !== nextHidden) trigger.hidden = nextHidden;
    if (nextDisabled && csActiveSelect === select) closeCustomSelectPopover();
  }

  function enhanceSelect(select) {
    if (!select || select.tagName !== 'SELECT' || select.hasAttribute('data-cs-ready') || selectToTrigger.has(select)) return null;
    if (select.multiple || select.hasAttribute('size')) return null;
    if (select.closest && select.closest('#csPopover')) return null;
    if (!select.parentNode) return null;
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'cs-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    const label = document.createElement('span');
    label.className = 'cs-trigger-label';
    const arrow = document.createElement('span');
    arrow.className = 'cs-trigger-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    trigger.appendChild(label);
    trigger.appendChild(arrow);
    if (select.id) trigger.setAttribute('data-cs-for', select.id);
    // 插到 select 前方：label 内首个可标注元素变成 button，点 label 不会误触隐藏的原生 select。
    if (typeof select.before === 'function') select.before(trigger);
    else select.parentNode.insertBefore(trigger, select);
    select.classList.add('cs-native-select');
    select.setAttribute('tabindex', '-1');
    select.setAttribute('aria-hidden', 'true');
    select.setAttribute('data-cs-ready', '1');
    selectToTrigger.set(select, trigger);
    triggerToSelect.set(trigger, select);
    enhancedSelects.add(select);
    syncSelectTrigger(select);
    return trigger;
  }

  function scanCustomSelects(scope) {
    if (destroyed) return;
    const rootNode = scope && typeof scope.querySelectorAll === 'function' ? scope : document;
    if (scope && scope.nodeType === 1 && scope.matches && scope.matches(customSelectSelector) && !scope.hasAttribute('data-cs-ready')) {
      enhanceSelect(scope);
    }
    if (rootNode && typeof rootNode.querySelectorAll === 'function') {
      let list = [];
      try { list = Array.from(rootNode.querySelectorAll(customSelectSelector)); } catch (_) { list = []; }
      for (const select of list) {
        if (select && select.tagName === 'SELECT' && !select.hasAttribute('data-cs-ready')) enhanceSelect(select);
      }
    }
    for (const select of Array.from(enhancedSelects)) {
      if (!select || (!select.isConnected && select.parentNode == null)) {
        const trigger = selectToTrigger.get(select);
        if (trigger) triggerToSelect.delete(trigger);
        selectToTrigger.delete(select);
        enhancedSelects.delete(select);
        continue;
      }
      syncSelectTrigger(select);
    }
  }

  function syncCustomSelects(scope) {
    if (destroyed) return;
    ensureSelectPopover();
    scanCustomSelects(scope || document);
  }

  function updateCustomActiveOption() {
    if (!csPopover || typeof csPopover.querySelectorAll !== 'function') return;
    const items = Array.from(csPopover.querySelectorAll('.cs-option'));
    items.forEach((item, index) => {
      const active = index === csActiveOptionIndex;
      if (item.classList && item.classList.contains('is-active') !== active) item.classList.toggle('is-active', active);
    });
    const current = csActiveOptionIndex >= 0 ? items[csActiveOptionIndex] : null;
    if (current && typeof scrollChildIntoContainer === 'function') {
      try { scrollChildIntoContainer(csPopover, current, { block: 'nearest' }); } catch (_) { /* 静默 */ }
    }
  }

  function renderCustomOptions(select) {
    const pop = ensureSelectPopover();
    if (!pop) return;
    while (pop.firstChild) pop.removeChild(pop.firstChild);
    const options = Array.from(select.options || []);
    options.forEach((opt, index) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'option');
      btn.className = 'cs-option' + (opt.selected ? ' is-selected' : '');
      btn.setAttribute('aria-selected', opt.selected ? 'true' : 'false');
      btn.setAttribute('data-cs-index', String(index));
      if (opt.disabled) btn.disabled = true;
      const text = document.createElement('span');
      text.className = 'cs-opt-text';
      text.textContent = opt.textContent == null ? '' : String(opt.textContent).trim();
      const check = document.createElement('span');
      check.className = 'cs-opt-check';
      check.setAttribute('aria-hidden', 'true');
      check.textContent = '✓';
      btn.appendChild(text);
      btn.appendChild(check);
      pop.appendChild(btn);
    });
    let initial = -1;
    if (select.selectedIndex >= 0 && options[select.selectedIndex] && !options[select.selectedIndex].disabled) {
      initial = select.selectedIndex;
    }
    if (initial < 0) {
      for (let i = 0; i < options.length; i++) {
        if (!options[i].disabled) { initial = i; break; }
      }
    }
    csActiveOptionIndex = initial;
    updateCustomActiveOption();
  }

  function positionCustomPopover(trigger) {
    const pop = ensureSelectPopover();
    if (!pop || !trigger || typeof trigger.getBoundingClientRect !== 'function') return;
    const rect = trigger.getBoundingClientRect() || { left: 0, top: 0, bottom: 0, width: 0 };
    const vw = Number(window.innerWidth) || 0;
    const vh = Number(window.innerHeight) || 0;
    const width = Math.min(Math.max(Number(rect.width) || 0, 148), Math.max(0, vw - 16));
    const left = Math.max(8, Math.min(Number(rect.left) || 0, vw - width - 8));
    pop.style.width = width + 'px';
    pop.style.left = left + 'px';
    const below = Math.max(0, vh - (Number(rect.bottom) || 0));
    const above = Math.max(0, Number(rect.top) || 0);
    const openUp = below < 190 && above > below;
    if (openUp) {
      pop.style.top = 'auto';
      pop.style.bottom = (vh - (Number(rect.top) || 0) + 5) + 'px';
      pop.style.transformOrigin = 'bottom center';
      pop.style.maxHeight = Math.min(268, Math.max(80, above - 10)) + 'px';
    } else {
      pop.style.bottom = 'auto';
      pop.style.top = ((Number(rect.bottom) || 0) + 5) + 'px';
      pop.style.transformOrigin = 'top center';
      pop.style.maxHeight = Math.min(268, Math.max(80, below - 10)) + 'px';
    }
  }

  function closeCustomSelectPopover(immediate) {
    const pop = csPopover;
    const trigger = csActiveTrigger;
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
    csActiveSelect = null;
    csActiveTrigger = null;
    csActiveOptionIndex = -1;
    if (!pop || pop.hidden) return;
    if (csCloseTimer) { clearLater(csCloseTimer); csCloseTimer = 0; }
    if (immediate) {
      pop.classList.remove('is-open', 'is-closing');
      pop.hidden = true;
      return;
    }
    pop.classList.remove('is-open');
    if (!pop.classList.contains('is-closing')) pop.classList.add('is-closing');
    const finish = () => {
      csCloseTimer = 0;
      if (csActiveSelect) return;
      pop.classList.remove('is-closing');
      pop.hidden = true;
    };
    if (shouldAnimate()) csCloseTimer = later(finish, 150);
    else finish();
  }

  function openCustomSelectPopover(select, trigger) {
    const pop = ensureSelectPopover();
    if (!pop) return;
    if (csCloseTimer) { clearLater(csCloseTimer); csCloseTimer = 0; }
    if (csActiveTrigger && csActiveTrigger !== trigger) csActiveTrigger.setAttribute('aria-expanded', 'false');
    pop.classList.remove('is-closing', 'is-open');
    pop.hidden = false;
    csActiveSelect = select;
    csActiveTrigger = trigger;
    trigger.setAttribute('aria-expanded', 'true');
    renderCustomOptions(select);
    positionCustomPopover(trigger);
    void pop.offsetWidth;
    nextFrame(() => {
      if (csActiveSelect !== select || !csPopover || csPopover.hidden) return;
      if (!csPopover.classList.contains('is-open')) csPopover.classList.add('is-open');
    });
  }

  function toggleCustomSelect(select, trigger) {
    if (csActiveSelect === select && csPopover && !csPopover.hidden) {
      closeCustomSelectPopover();
      return;
    }
    openCustomSelectPopover(select, trigger);
  }

  function chooseCustomOption(select, index) {
    if (!select) return;
    const opt = select.options ? select.options[index] : null;
    if (!opt || opt.disabled) return;
    const changed = select.selectedIndex !== index;
    if (changed) {
      select.selectedIndex = index;
      select.value = opt.value;
    }
    syncSelectTrigger(select);
    const trigger = selectToTrigger.get(select);
    closeCustomSelectPopover();
    if (changed) {
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (trigger && typeof trigger.focus === 'function') {
      try { trigger.focus({ preventScroll: true }); } catch (_) { /* 静默 */ }
    }
  }

  function moveCustomActive(delta) {
    const pop = csPopover;
    if (!pop || typeof pop.querySelectorAll !== 'function') return;
    const items = Array.from(pop.querySelectorAll('.cs-option'));
    if (!items.length) return;
    let index = csActiveOptionIndex;
    if (index < 0) index = delta > 0 ? -1 : 0;
    for (let step = 0; step < items.length; step++) {
      index = (index + delta + items.length) % items.length;
      if (!items[index].disabled) { csActiveOptionIndex = index; updateCustomActiveOption(); return; }
    }
  }

  function scheduleCustomSelectScan() {
    if (destroyed || csScanScheduled) return;
    csScanScheduled = true;
    const run = () => {
      csScanScheduled = false;
      if (!destroyed) scanCustomSelects(document);
    };
    if (typeof queueMicrotask === 'function') queueMicrotask(run);
    else later(run, 0);
  }

  function installCustomSelects() {
    if (csInstalled || destroyed) return;
    csInstalled = true;
    ensureSelectPopover();
    scanCustomSelects(document);
    document.addEventListener('change', (event) => {
      const target = event.target;
      if (target && target.tagName === 'SELECT') syncSelectTrigger(target);
    }, true);
    document.addEventListener('input', (event) => {
      const target = event.target;
      if (target && target.tagName === 'SELECT') syncSelectTrigger(target);
    }, true);
    document.addEventListener('click', (event) => {
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      const trigger = target.closest('.cs-trigger');
      if (trigger && triggerToSelect.has(trigger)) {
        const select = triggerToSelect.get(trigger);
        if (trigger.disabled || !select || select.disabled) return;
        event.preventDefault();
        toggleCustomSelect(select, trigger);
        return;
      }
      if (!csActiveSelect || !csPopover || csPopover.hidden) return;
      const option = target.closest('.cs-option');
      if (option && csPopover.contains(option)) {
        event.preventDefault();
        chooseCustomOption(csActiveSelect, Number(option.getAttribute('data-cs-index')));
        return;
      }
      if (!csPopover.contains(target)) closeCustomSelectPopover();
    }, true);
    document.addEventListener('keydown', (event) => {
      if (!csActiveSelect || !csPopover || csPopover.hidden) return;
      const key = event.key;
      if (key === 'ArrowDown') { event.preventDefault(); moveCustomActive(1); }
      else if (key === 'ArrowUp') { event.preventDefault(); moveCustomActive(-1); }
      else if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
        event.preventDefault();
        if (csActiveOptionIndex >= 0) chooseCustomOption(csActiveSelect, csActiveOptionIndex);
      } else if (key === 'Escape') {
        event.preventDefault();
        const trigger = csActiveTrigger;
        closeCustomSelectPopover();
        if (trigger && typeof trigger.focus === 'function') {
          try { trigger.focus({ preventScroll: true }); } catch (_) { /* 静默 */ }
        }
      } else if (key === 'Tab') {
        closeCustomSelectPopover();
      }
    }, true);
    document.addEventListener('scroll', (event) => {
      if (!csActiveSelect || !csPopover || csPopover.hidden) return;
      if (event.target !== csPopover) closeCustomSelectPopover();
    }, true);
    window.addEventListener('resize', () => {
      if (csActiveSelect) closeCustomSelectPopover();
    }, { passive: true });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && csActiveSelect) closeCustomSelectPopover();
    }, { passive: true });
    if (typeof window.MutationObserver === 'function' && document.body) {
      csObserver = new window.MutationObserver((records) => {
        let needsScan = false;
        for (const record of records) {
          const target = record.target;
          if (record.type === 'childList') {
            if (target && target.id === 'csPopover') continue;
            if (target && typeof target.closest === 'function' && target.closest('#csPopover,.cs-trigger')) continue;
            if (target && target.tagName === 'SELECT') { needsScan = true; continue; }
            const added = Array.from(record.addedNodes || []);
            for (const node of added) {
              if (!node || node.nodeType !== 1) continue;
              if (node.classList && (node.classList.contains('cs-trigger') || node.classList.contains('cs-option'))) continue;
              if (node.id === 'csPopover') continue;
              if (node.tagName === 'SELECT' || node.tagName === 'OPTION' || node.tagName === 'OPTGROUP'
                || (typeof node.querySelector === 'function' && node.querySelector('select'))) {
                needsScan = true;
                break;
              }
            }
          } else if (record.type === 'attributes') {
            if (target && target.tagName === 'SELECT' && selectToTrigger.has(target)) {
              syncSelectTrigger(target);
            }
          }
        }
        if (needsScan) scheduleCustomSelectScan();
      });
      csObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'hidden'] });
    }
  }

  function shake(el) {
    if (!el?.classList || !shouldAnimate()) return;
    const old = shakeTimers.get(el);
    if (old) clearLater(old);
    el.classList.remove('mc-shake');
    void el.offsetWidth;
    el.classList.add('mc-shake');
    shakeTimers.set(el, later(() => {
      el.classList.remove('mc-shake');
      shakeTimers.delete(el);
    }, 420));
  }

  function spinIcon(el, kind) {
    if (!el?.classList || !shouldAnimate()) return;
    // 旋转类必须落在真实图标节点，才能命中现有 SVG 与图标子元素动画规则。
    const icon = el.matches?.('svg,.side-ic,[data-ic]') ? el : el.querySelector?.('svg,.side-ic,[data-ic]');
    if (!icon?.classList) return;
    const className = kind === 'theme' ? 'mc-theme-spin' : 'mc-spin-once';
    const old = spinTimers.get(icon);
    if (old) clearLater(old);
    if (icon.classList.contains('mc-theme-spin')) icon.classList.remove('mc-theme-spin');
    if (icon.classList.contains('mc-spin-once')) icon.classList.remove('mc-spin-once');
    void icon.offsetWidth;
    if (!icon.classList.contains(className)) icon.classList.add(className);
    spinTimers.set(icon, later(() => {
      if (icon.classList.contains(className)) icon.classList.remove(className);
      spinTimers.delete(icon);
    }, kind === 'theme' ? 440 : 540));
  }

  // iPad/Safari 对原生 :active 的反馈不可靠：用委托指针事件提供统一的分级微压反馈。
  // 小控件微缩，宽行/大卡片仅温和底色高亮；触屏滚动区加入 65ms 意图延迟与 8px 位移/scroll 取消。
  // 仅切换类名，不拦截默认行为、不读写布局尺寸，也不改变原生 click 的触发顺序。
  const tapControlSelector = 'button,a[href],[role="tab"],.soft-btn,.solid-btn,.ghost-icon-btn,.top-usage-btn,.multi-acct-toggle';
  const tapSurfaceSelector = 'summary,[role="button"],[onclick],.thread-row,.side-thread,.thread-item,.session-item,.folder-head,.folder-row,.subagent-card,.quota-card summary,.inbox-card,#inboxPanel [data-inbox-id],.bcard,[data-run]';
  const tapSelector = tapControlSelector + ',' + tapSurfaceSelector;
  // 显式宽行/大卡片选择器（不含 [onclick]）：用于区分「宽行表面」与带 onclick 的小控件。
  const tapSurfaceOwnSelector = 'summary,[role="button"],.thread-row,.side-thread,.thread-item,.session-item,.folder-head,.folder-row,.subagent-card,.quota-card summary,.inbox-card,#inboxPanel [data-inbox-id],.bcard,[data-run]';
  const tapFormFieldSelector = 'input,textarea,select,option,label,[contenteditable="true"]';
  const tapFixedBarSelector = '.composer-stage,.composer-island,.composer-input-shell,.composer-actions,.composer-running-row,.floating-header,.topbar,.mon-topbar,.side-foot,.side-dock,[data-tap-immediate]';
  const TAP_INTENT_MS = 65;
  const TAP_MOVE_LIMIT = 8;
  const TAP_QUICK_FLASH_MS = 75;
  const TAP_RELEASE_MS = 45;
  const TAP_SURFACE_MAX_W = 260;
  const TAP_SURFACE_MAX_H = 120;
  const TAP_COMPACT_MAX = 44;
  const activeTaps = new Map();
  const tapTimers = new WeakMap();
  const tapLit = new Set();

  function installTapFeedbackStyle() {
    if (document.getElementById('mcTapFeedbackStyle')) return;
    const style = document.createElement('style');
    style.id = 'mcTapFeedbackStyle';
    style.textContent = `
.usage-refresh-btn.is-busy::before{content:"";display:inline-block;width:1em;height:1em;margin-inline-end:.34em;border:1.5px solid currentColor;border-right-color:transparent;border-radius:50%;vertical-align:-.12em;animation:mc-feedback-spin .7s linear infinite}
.mc-tap-control{transform:scale(.97)!important;background-color:color-mix(in srgb,var(--ink) 6%,var(--surface-soft,transparent))!important;transition:transform 80ms ease-out,background-color 80ms ease-out!important}
.mc-tap-control.mc-tap-compact{transform:scale(.96)!important}
.mc-tap-surface{transform:none!important;filter:none!important;background-color:color-mix(in srgb,var(--accent) 7%,var(--surface-soft,transparent))!important;border-color:color-mix(in srgb,var(--accent) 20%,var(--line,transparent))!important;transition:background-color 80ms ease-out,border-color 80ms ease-out!important}
.mc-feedback-spin{display:inline-block;width:1em;height:1em;margin-inline-end:.34em;border:1.5px solid currentColor;border-right-color:transparent;border-radius:50%;vertical-align:-.12em;animation:mc-feedback-spin .7s linear infinite}
@keyframes mc-feedback-spin{to{transform:rotate(360deg)}}
.is-feedback-ok{color:var(--ok,#16803a)!important;border-color:color-mix(in srgb,var(--ok,#16803a) 46%,var(--line))!important;background-color:color-mix(in srgb,var(--ok,#16803a) 10%,var(--surface-soft,transparent))!important}
.is-feedback-error{color:var(--danger,#c33)!important;border-color:color-mix(in srgb,var(--danger,#c33) 46%,var(--line))!important}
.mc-feedback-swap{opacity:0;transition:opacity 110ms ease}
#subagentBody.mc-subagent-loading::before{content:"正在刷新执行详情…";position:sticky;top:0;z-index:2;display:block;margin:0 0 8px;padding:7px 10px;border:1px solid var(--line);border-radius:8px;background:var(--surface-soft,var(--panel));color:var(--ink-3);font-size:12px;pointer-events:none}
@media(prefers-reduced-motion:reduce){.mc-tap-control,.mc-tap-control.mc-tap-compact,.mc-tap-surface{transform:none!important;filter:none!important;transition:none!important;background-color:color-mix(in srgb,var(--accent) 8%,var(--surface-soft,transparent))!important;border-color:color-mix(in srgb,var(--accent) 18%,var(--line,transparent))!important}.mc-feedback-spin{animation-duration:1.4s}.mc-feedback-swap{transition:none}}
`;
    (document.head || root).appendChild(style);
  }

  function clearTapTimer(el) {
    const old = tapTimers.get(el);
    if (!old) return;
    clearLater(old);
    tapTimers.delete(el);
  }

  function removeTapClasses(el) {
    if (!el?.classList) return;
    el.classList.remove('mc-tap-control', 'mc-tap-compact', 'mc-tap-surface');
    tapLit.delete(el);
  }

  function addTapClasses(el, kind, compact) {
    if (!el?.classList) return;
    clearTapTimer(el);
    el.classList.remove('mc-tap-control', 'mc-tap-compact', 'mc-tap-surface');
    if (kind === 'surface') {
      el.classList.add('mc-tap-surface');
    } else {
      el.classList.add('mc-tap-control');
      if (compact) el.classList.add('mc-tap-compact');
    }
    tapLit.add(el);
  }

  function scheduleTapRelease(el, delay) {
    if (!el?.classList) return;
    clearTapTimer(el);
    const timer = later(() => {
      tapTimers.delete(el);
      removeTapClasses(el);
    }, delay);
    tapTimers.set(el, timer);
  }

  function clearTapState(state) {
    if (!state) return;
    if (state.intentTimer) { clearLater(state.intentTimer); state.intentTimer = 0; }
    state.cancelled = true;
    if (state.pointerId != null && activeTaps.get(state.pointerId) === state) activeTaps.delete(state.pointerId);
    if (state.el) {
      clearTapTimer(state.el);
      removeTapClasses(state.el);
    }
  }

  function tapTarget(target) {
    if (!target || typeof target.closest !== 'function') return null;
    const field = target.closest(tapFormFieldSelector);
    // 表单控件与可编辑区域豁免；仅当命中真实按钮元素（含 label 内独立按钮）才放行。
    if (field && !target.closest('button,input[type="button"],input[type="submit"],input[type="reset"],a[href],[role="tab"]')) return null;
    const el = target.closest(tapSelector);
    if (!el || el.disabled || el.getAttribute?.('aria-disabled') === 'true' || el.closest?.('[hidden]')) return null;
    return el;
  }

  function tapStyleOf(el) {
    if (!el || typeof window.getComputedStyle !== 'function') return null;
    try { return window.getComputedStyle(el); } catch (_) { return null; }
  }

  // 尺寸安全阀：超过 260×120 一律降级为表面；显式宽行/大卡片也按表面处理（零缩放）。
  function classifyTap(el) {
    const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    const width = rect ? Number(rect.width) || 0 : 0;
    const height = rect ? Number(rect.height) || 0 : 0;
    if (width > TAP_SURFACE_MAX_W || height > TAP_SURFACE_MAX_H) return { kind: 'surface', compact: false };
    const isControl = el.matches?.(tapControlSelector) === true;
    const isSurface = el.matches?.(tapSurfaceSelector) === true;
    if (isSurface) {
      const explicitSurface = el.matches?.(tapSurfaceOwnSelector) === true;
      // 内层独立小按钮（例如带 onclick 的 button/.multi-acct-toggle）仍按小控件处理。
      if (!isControl || explicitSurface) return { kind: 'surface', compact: false };
    }
    const kind = isControl ? 'control' : 'surface';
    const compact = kind === 'control' && width > 0 && height > 0 && width <= TAP_COMPACT_MAX && height <= TAP_COMPACT_MAX;
    return { kind, compact };
  }

  // 可滚动容器判定：overflow 允许滚动且该轴确有可滚动距离。
  function isTapScrollContainer(node, style) {
    if (!node) return false;
    const oy = style ? String(style.overflowY || '') : '';
    const ox = style ? String(style.overflowX || '') : '';
    const scrollY = Number(node.scrollHeight) > Number(node.clientHeight) + 1;
    const scrollX = Number(node.scrollWidth) > Number(node.clientWidth) + 1;
    return (/(auto|scroll|overlay)/.test(oy) && scrollY) || (/(auto|scroll|overlay)/.test(ox) && scrollX);
  }

  // 排除 fixed/sticky 顶底栏与输入发送区紧凑小按钮：这些区域无需滚动意图延迟。
  function isTapFixedBar(el) {
    if (!el || typeof el.closest !== 'function') return false;
    let node = el;
    const viewport = Number(window.innerHeight) || 0;
    while (node && node.nodeType === 1) {
      const style = tapStyleOf(node);
      // 向上遍历时若先遇到可滚动容器，说明元素位于固定侧栏/弹窗内部的滚动区，不能误判为固定栏。
      if (isTapScrollContainer(node, style)) return false;
      if (node.matches?.(tapFixedBarSelector)) return true;
      const position = style && style.position;
      if (position === 'fixed' || position === 'sticky') {
        const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
        const nearTop = rect ? Number(rect.top) <= 16 : false;
        const nearBottom = rect && viewport ? Number(rect.bottom) >= viewport - 16 : false;
        const barLike = /(topbar|top-bar|header|footer|bottom|composer|dock|toolbar|nav|actions)/i.test(String(node.className || ''));
        if (barLike || nearTop || nearBottom) return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  // 判断元素是否位于可滚动区域（含整页滚动）；触屏滑屏时据此启用意图延迟。
  function isTapScrollable(el) {
    let node = el && el.parentElement;
    while (node && node.nodeType === 1 && node !== document.body && node !== document.documentElement) {
      if (isTapScrollContainer(node, tapStyleOf(node))) return true;
      node = node.parentElement;
    }
    const docEl = document.documentElement;
    const body = document.body;
    const viewport = Number(window.innerHeight) || 0;
    if (docEl && Number(docEl.scrollHeight) > Math.max(Number(docEl.clientHeight) || 0, viewport) + 1) return true;
    if (body && Number(body.scrollHeight) > Math.max(Number(body.clientHeight) || 0, viewport) + 1) return true;
    return false;
  }

  function installTapFeedback() {
    // 操作反馈样式不能依赖 PointerEvent 能力，旧浏览器也要有转圈与完成态。
    installTapFeedbackStyle();
    if (!document.addEventListener || typeof window.PointerEvent === 'undefined') return;

    document.addEventListener('pointerdown', (event) => {
      if (event.button !== undefined && event.button !== 0) return;
      if (event.isPrimary === false) return;
      const el = tapTarget(event.target);
      if (!el) return;
      const previous = activeTaps.get(event.pointerId);
      if (previous) clearTapState(previous);
      const info = classifyTap(el);
      const pointerType = event.pointerType || 'mouse';
      const isTouchLike = pointerType === 'touch' || pointerType === 'pen';
      // 触屏/手写笔：表面卡片与不在固定栏内的小控件一律走 65ms 意图延迟；
      // 仅真实小控件且确实位于固定/吸顶栏（非滚动区内）才零延迟激活。
      const delayed = isTouchLike && (info.kind === 'surface' || !isTapFixedBar(el));
      const state = {
        pointerId: event.pointerId,
        el,
        kind: info.kind,
        compact: info.compact,
        delayed,
        active: false,
        cancelled: false,
        startX: Number(event.clientX) || 0,
        startY: Number(event.clientY) || 0,
        intentTimer: 0,
      };
      activeTaps.set(event.pointerId, state);
      clearTapTimer(el);
      if (!delayed) {
        // 桌面鼠标与固定栏/输入区小按钮：零延迟即刻激活。
        state.active = true;
        addTapClasses(el, info.kind, info.compact);
        return;
      }
      // 触屏滚动区：先不闪，65ms 内确认点击意图后才激活，滑屏全程零闪烁。
      state.intentTimer = later(() => {
        state.intentTimer = 0;
        if (state.cancelled || activeTaps.get(state.pointerId) !== state) return;
        state.active = true;
        addTapClasses(state.el, state.kind, state.compact);
      }, TAP_INTENT_MS);
    }, { passive: true, capture: true });

    document.addEventListener('pointermove', (event) => {
      const state = activeTaps.get(event.pointerId);
      if (!state || !state.delayed) return;
      const dx = (Number(event.clientX) || 0) - state.startX;
      const dy = (Number(event.clientY) || 0) - state.startY;
      if (dx * dx + dy * dy > TAP_MOVE_LIMIT * TAP_MOVE_LIMIT) clearTapState(state);
    }, { passive: true, capture: true });

    document.addEventListener('pointerup', (event) => {
      const state = activeTaps.get(event.pointerId);
      if (!state) return;
      if (activeTaps.get(event.pointerId) === state) activeTaps.delete(event.pointerId);
      if (state.intentTimer) { clearLater(state.intentTimer); state.intentTimer = 0; }
      if (state.cancelled) return;
      const dx = (Number(event.clientX) || 0) - state.startX;
      const dy = (Number(event.clientY) || 0) - state.startY;
      const moved = dx * dx + dy * dy > TAP_MOVE_LIMIT * TAP_MOVE_LIMIT;
      if (state.delayed && !state.active) {
        if (moved) { clearTapState(state); return; }
        // 快速轻点（<65ms 且位移 <=8px）：抬手时补闪 75ms 瞬态反馈后移除。
        addTapClasses(state.el, state.kind, state.compact);
        scheduleTapRelease(state.el, TAP_QUICK_FLASH_MS);
        return;
      }
      if (moved && !state.active) { clearTapState(state); return; }
      // 已激活后抬手 45ms 移除，不再硬留 110ms 发粘。
      scheduleTapRelease(state.el, TAP_RELEASE_MS);
    }, { passive: true, capture: true });

    const cancelEvent = (event) => {
      const state = activeTaps.get(event.pointerId);
      if (state) clearTapState(state);
    };
    document.addEventListener('pointercancel', cancelEvent, { passive: true, capture: true });
    document.addEventListener('lostpointercapture', cancelEvent, { passive: true, capture: true });
    document.addEventListener('pointerleave', (event) => {
      const state = activeTaps.get(event.pointerId);
      if (!state || state.delayed) return;
      // 在卡片内部子节点间移动会触发子节点的 leave，不能提前结束整张卡片的按压。
      if (event.relatedTarget && state.el.contains && state.el.contains(event.relatedTarget)) return;
      if (activeTaps.get(event.pointerId) === state) activeTaps.delete(event.pointerId);
      if (state.intentTimer) { clearLater(state.intentTimer); state.intentTimer = 0; }
      scheduleTapRelease(state.el, TAP_RELEASE_MS);
    }, { passive: true, capture: true });

    // 捕获阶段监听任意滚动：滚动一开始立即取消所有延迟中的触屏按压，滑屏全程零闪烁。
    document.addEventListener('scroll', () => {
      for (const state of Array.from(activeTaps.values())) {
        if (state.delayed) clearTapState(state);
      }
    }, { passive: true, capture: true });

    const releaseAll = () => {
      for (const state of Array.from(activeTaps.values())) clearTapState(state);
      for (const el of Array.from(tapLit)) {
        clearTapTimer(el);
        removeTapClasses(el);
      }
    };
    window.addEventListener('blur', releaseAll, { passive: true });
    document.addEventListener('visibilitychange', () => { if (document.hidden) releaseAll(); }, { passive: true });
  }

  // 浮层打开后才挂动画类，关闭立即可断言 hidden；不写内联 transform，避免与定位样式冲突。
  const overlayIds = ['modelPopover', 'contextPopover', 'statsPopover', 'sideFilterPopover', 'modePopover', 'inlineQuotePopover', 'subagentPane', 'overviewDrawer', 'selectionPopover', 'ptyLoginMenu', 'mcbAddMenu'];
  const overlayBackdropIds = ['sheetOverlay', 'ptyOverlay', 'lockOverlay'];
  const overlayAllIds = overlayIds.concat(overlayBackdropIds);
  const overlaySelector = overlayAllIds.map((id) => '#' + id).join(',');

  function backdropPanel(id) {
    if (id === 'sheetOverlay') return document.getElementById('sheetPanel');
    if (id === 'ptyOverlay') return document.getElementById('ptyOverlay')?.querySelector?.('.pty-drawer') || null;
    if (id === 'lockOverlay') return document.getElementById('lockOverlay')?.querySelector?.('.lock-dialog') || null;
    return null;
  }

  function replayPane(paneEl) {
    if (!paneEl?.classList || !shouldAnimate()) return;
    const old = paneTimers.get(paneEl);
    if (old) clearLater(old);
    paneEl.classList.remove('mc-pane-in');
    void paneEl.offsetWidth;
    paneEl.classList.add('mc-pane-in');
    paneTimers.set(paneEl, later(() => {
      paneEl.classList.remove('mc-pane-in');
      paneTimers.delete(paneEl);
    }, 320));
  }

  function clearPaneClasses(paneEl) {
    if (paneEl?.classList) {
      const old = paneTimers.get(paneEl);
      if (old) clearLater(old);
      paneEl.classList.remove('mc-pane-in');
      paneTimers.delete(paneEl);
    }
    for (const pane of document.querySelectorAll('.mc-pane-in')) pane.classList.remove('mc-pane-in');
  }

  function syncBackdrop(id, forceReplay) {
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
    const wasVisible = backdropStates.get(id) === true;
    const panel = backdropPanel(id);
    if (!visible) {
      if (el.classList.contains('mc-backdrop-in')) el.classList.remove('mc-backdrop-in');
      if (panel?.classList.contains('mc-overlay-in')) panel.classList.remove('mc-overlay-in');
      if (id === 'sheetOverlay' && wasVisible) clearPaneClasses();
      // 终端隐藏后立即同步右侧边停靠提示条可见态，避免过渡与遮罩层状态错位。
      if (id === 'ptyOverlay' && wasVisible && typeof syncPtyDockAndBadge === 'function') {
        try { syncPtyDockAndBadge(); } catch (_) {}
      }
      backdropStates.set(id, false);
      return;
    }
    if (shouldAnimate()) {
      if (!el.classList.contains('mc-backdrop-in')) el.classList.add('mc-backdrop-in');
      if (!wasVisible || forceReplay) {
        // 强制移除并回流，确保父级 hidden 再次打开时面板动画可靠重播。
        if (panel?.classList.contains('mc-overlay-in')) panel.classList.remove('mc-overlay-in');
        if (panel) void panel.offsetWidth;
        if (panel && !panel.classList.contains('mc-overlay-in')) panel.classList.add('mc-overlay-in');
      }
    } else {
      if (el.classList.contains('mc-backdrop-in')) el.classList.remove('mc-backdrop-in');
      if (panel?.classList.contains('mc-overlay-in')) panel.classList.remove('mc-overlay-in');
    }
    backdropStates.set(id, true);
  }

  function onSheetStateChange(isOpen, opts = {}) {
    const settings = opts && typeof opts === 'object' ? opts : {};
    const overlay = document.getElementById('sheetOverlay');
    const panel = document.getElementById('sheetPanel');
    if (!isOpen) {
      backdropStates.set('sheetOverlay', false);
      if (overlay?.classList.contains('mc-backdrop-in')) overlay.classList.remove('mc-backdrop-in');
      if (panel?.classList.contains('mc-overlay-in')) panel.classList.remove('mc-overlay-in');
      clearPaneClasses(settings.paneEl);
      return;
    }
    if (!overlay || overlay.hidden || !shouldAnimate()) return;
    if (settings.wasClosed) syncBackdrop('sheetOverlay', true);
    if (settings.paneEl) replayPane(settings.paneEl);
  }

  function syncOverlay(id) {
    if (overlayBackdropIds.includes(id)) { syncBackdrop(id); return; }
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
    // 遮罩只监听 hidden，动画类写入绝不回流观察器，从根上杜绝 class 自激循环。
    // 每个浮层独立观察，不遍历 body，也不观察子树。
    observer.observe(el, { attributes: true, attributeFilter: overlayBackdropIds.includes(id) ? ['hidden'] : ['hidden', 'class'] });
    overlayObservers.set(id, observer);
  }

  function discoverOverlays(node) {
    if (!node || node.nodeType !== 1) return;
    if (overlayAllIds.includes(node.id)) {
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
    for (const id of overlayAllIds) {
      const el = document.getElementById(id);
      if (el) { overlayHosts.set(id, el); registerOverlay(id, el); }
    }
    for (const id of overlayAllIds) syncOverlay(id);
    return () => { for (const id of overlayAllIds) syncOverlay(id); };
  }

  function flipKey(el) {
    for (const name of ['data-id', 'data-tid', 'data-thread-id', 'data-key', 'data-pcsid']) {
      const value = el.getAttribute?.(name);
      if (value) return value;
    }
    return el.id || el;
  }

  function visibleFlipItems(container, selector) {
    return Array.from(container.querySelectorAll(selector)).filter((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && window.getComputedStyle(el).visibility !== 'hidden';
    });
  }

  function captureFlip(container, selector) {
    if (!container?.querySelectorAll || !shouldAnimate()) return null;
    // 捕获前先清理同容器在途的 FLIP 动画：cleanupFlip 会把节点 transform 归位，
    // 确保快照读到的一定是真实布局坐标，绝不取到半途动画的偏移值。
    for (const state of Array.from(flipStates)) {
      if (state.container === container) cleanupFlip(state);
    }
    const snapshot = new Map();
    for (const el of visibleFlipItems(container, selector)) snapshot.set(flipKey(el), el.getBoundingClientRect());
    return snapshot;
  }

  function finishFlipState(state) {
    if (state.raf) cancelFrame(state.raf);
    if (state.timer) clearLater(state.timer);
    state.raf = 0;
    state.timer = 0;
    flipStates.delete(state);
  }

  function cleanupFlipNode(state, el) {
    const entry = state.nodes.get(el);
    if (!entry) return;
    if (entry.handler) el.removeEventListener('transitionend', entry.handler);
    el.style.transition = '';
    el.style.transform = '';
    state.nodes.delete(el);
    if (!state.nodes.size) finishFlipState(state);
  }

  function cleanupFlip(state) {
    for (const el of Array.from(state.nodes.keys())) cleanupFlipNode(state, el);
    finishFlipState(state);
  }

  function playFlip(snapshot, container, selector, opts) {
    if (!snapshot || !container?.querySelectorAll || !shouldAnimate()) return;
    for (const state of Array.from(flipStates)) {
      if (state.container === container) cleanupFlip(state);
    }
    const state = { container, nodes: new Map(), raf: 0, timer: 0 };
    const moved = [];
    // 纵向位移安全上限：列表大幅展开/折叠或整页跳转属于布局级跳变，整栏飞跃没有意义。
    const maxSpan = Math.max((container.clientHeight || 0) * 1.5, 600);
    for (const el of visibleFlipItems(container, selector)) {
      const old = snapshot.get(flipKey(el));
      if (!old) continue;
      const rect = el.getBoundingClientRect();
      const dx = (old.left ?? old.x) - rect.left;
      const dy = (old.top ?? old.y) - rect.top;
      // 纵向位移超过容器 1.5 倍高度（至少 600px）时跳过该元素，不参与 FLIP。
      if (Math.abs(dy) > maxSpan) continue;
      if (Math.abs(dx) <= 0.5 && Math.abs(dy) <= 0.5) continue;
      state.nodes.set(el, { handler: null });
      el.style.transition = 'none';
      el.style.transform = 'translate3d(' + dx + 'px,' + dy + 'px,0)';
      moved.push(el);
    }
    if (!moved.length) return;
    flipStates.add(state);
    // 统一写入后只强制一次回流，再在下一帧切到终态 transition。
    for (const el of moved) void el.offsetWidth;
    state.raf = nextFrame(() => {
      state.raf = 0;
      if (!shouldAnimate()) { cleanupFlip(state); return; }
      for (const [el, entry] of state.nodes) {
        el.style.transition = 'transform 280ms cubic-bezier(0.22,1,0.36,1)';
        el.style.transform = 'none';
        entry.handler = (event) => {
          if (event.target === el && event.propertyName === 'transform') cleanupFlipNode(state, el);
        };
        el.addEventListener('transitionend', entry.handler);
      }
    });
    state.timer = later(() => cleanupFlip(state), 340);
  }

  function installArrivalClasses() {
    if (!mutationObserver) return;
    // morph 复用节点时 WeakSet 去重，避免独立胶囊随每帧重复弹跳。
    const seenChips = new WeakSet();
    const markChip = (el) => {
      if (!el?.classList || seenChips.has(el)) return;
      seenChips.add(el);
      // 节点已带其它入场动画时直接跳过，避免叠加第二动画造成二段闪回。
      if (el.classList.contains('mc-card-in') || el.classList.contains('mc-stream-in') || el.classList.contains('mc-step-check')) return;
      if (!shouldAnimate()) return;
      el.classList.add('mc-chip-pop');
      let timer = 0;
      const cleanup = () => {
        clearLater(timer);
        el.removeEventListener('animationend', onEnd);
        el.classList.remove('mc-chip-pop');
        chipPopCleanups.delete(el);
      };
      const onEnd = (event) => {
        if (event.target === el) cleanup();
      };
      el.addEventListener('animationend', onEnd, { once: true });
      chipPopCleanups.set(el, cleanup);
      timer = later(cleanup, 400);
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
        // 该观察器只挂 body 的 childList+subtree，其余类型不会出现。
        if (record.type !== 'childList') continue;
        const addedNodes = Array.from(record.addedNodes || []);
        // 注册滑块时插入的视觉节点不是业务变更，跳过它引发的无意义二次全页测量。
        if (addedNodes.length && addedNodes.every((node) => node.nodeType === 1 && node.classList?.contains('mc-pill-slider'))) continue;
        let foundSlider = false;
        for (const node of addedNodes) {
          if (discoverSliders(node)) foundSlider = true;
          discoverOverlays(node); markArrivals(node);
        }
        // 只有真的发现新滑块宿主，或变动发生在已注册滑块宿主内才重测滑块；
        // #chatStream 流式追加消息、#threadList 更新会话行等高频 DOM 变更不再触发全页重测。
        if (foundSlider || record.target?.closest?.('.mc-slider-host')) needsSync = true;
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
    for (const id of Array.from(activeTaps.keys())) {
      const state = activeTaps.get(id);
      if (state) clearTapState(state);
    }
    for (const el of Array.from(tapLit)) {
      clearTapTimer(el);
      removeTapClasses(el);
    }
    for (const el of document.querySelectorAll('.mc-chip-pop')) {
      const cleanup = chipPopCleanups.get(el);
      if (cleanup) cleanup();
      else el.classList.remove('mc-chip-pop');
    }
    for (const id of Array.from(motionTimers)) clearLater(id);
    if (syncRaf) { cancelFrame(syncRaf); syncRaf = 0; }
    if (syncTimer) { window.clearTimeout(syncTimer); syncTimer = 0; }
    for (const state of Array.from(flipStates)) cleanupFlip(state);
    for (const el of document.querySelectorAll('.mc-code-copied,.mc-copy-ok,.mc-copy-done,.mc-copy-flash,.mc-shake,.mc-theme-spin,.mc-spin-once,.mc-pane-in,.mc-backdrop-in,.mc-overlay-in,.mc-fold-open,.mc-tap-control,.mc-tap-compact,.mc-tap-surface')) {
      el.classList.remove('mc-code-copied', 'mc-copy-ok', 'mc-copy-done', 'mc-copy-flash', 'mc-shake', 'mc-theme-spin', 'mc-spin-once', 'mc-pane-in', 'mc-backdrop-in', 'mc-overlay-in', 'mc-fold-open', 'mc-tap-control', 'mc-tap-compact', 'mc-tap-surface');
    }
    root.classList.add('mc-paused');
    // 暂停时滑块仍落到当前终值，恢复后不会从半帧位置继续。
    paintSliders(true);
  }

  let syncOverlays = () => {};
  function installMotionScaffolding() {
    if (scaffoldingInstalled || destroyed) return;
    scaffoldingInstalled = true;
    installMutationPipeline();
    if (mutationObserver && document.body) {
      // body 仅发现新增节点；所有属性观察都限定在具体浮层或滑块容器。
      mutationObserver.observe(document.body, { childList: true, subtree: true });
    }
    syncOverlays = installOverlays();
    installArrivalClasses();
  }
  function ensureMotionScaffolding() {
    if (!scaffoldingInstalled) installMotionScaffolding();
  }
  function ensureMotionSliders() {
    ensureMotionScaffolding();
    if (!slidersInstalled) installSliders();
  }
  function scheduleDeferredMotionBoot() {
    if (deferredMotionBootStarted) return;
    deferredMotionBootStarted = true;
    const runScaffolding = () => {
      if (destroyed) return;
      try { installMotionScaffolding(); } catch (_) { /* 静默降级 */ }
    };
    const runSliders = () => {
      if (destroyed) return;
      try { ensureMotionSliders(); } catch (_) { /* 静默降级 */ }
    };
    // 首帧只挂轻量观察器与浮层，重量级全页滑块扫描留到空闲回调/下一帧，避免阻塞首屏主线程。
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => {
        if (destroyed) return;
        runScaffolding();
        if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(runSliders, { timeout: 600 });
        else if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(runSliders);
        else window.setTimeout(runSliders, 16);
      });
    } else if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(() => { runScaffolding(); window.requestIdleCallback(runSliders, { timeout: 600 }); }, { timeout: 600 });
    } else {
      window.setTimeout(() => { runScaffolding(); window.setTimeout(runSliders, 0); }, 0);
    }
  }
  function resumeMotion() {
    if (destroyed) return;
    if (document.hidden || isReducedMotion()) { finishAnimations(); return; }
    root.classList.remove('mc-paused');
    syncSliders();
    ensureMotionScaffolding();
    syncOverlays();
  }

  function bootMotionCraft() {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', bootMotionCraft, { once: true });
      return;
    }
    document.addEventListener('click', (event) => {
      const target = event.target && event.target.closest ? event.target.closest(sliderSelector) : null;
      if (target) { ensureMotionSliders(); scheduleSync(0); }
    }, true);
    document.addEventListener('click', (event) => {
      const themeButton = event.target && event.target.closest ? event.target.closest('#themeBtn,#themeToggleBtn,[data-setting="theme"]') : null;
      if (themeButton) {
        // 原主题处理会替换按钮内容，待冒泡完成后重新锁定新图标再旋转。
        if (shouldAnimate()) later(() => spinIcon(themeButton, 'theme'), 0);
        return;
      }
      const refreshButton = event.target && event.target.closest ? event.target.closest('#refreshBtn,#topRefreshBtn,#pcRefreshBtn,#pcSheetRefreshBtn,#subagentRefresh,#refreshUsageBtn,[data-action="refresh"]') : null;
      if (refreshButton) spinIcon(refreshButton, 'once');
    }, true);
    window.addEventListener('resize', () => {
      for (const state of Array.from(flipStates)) cleanupFlip(state);
      scheduleSync(80);
    }, { passive: true });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) finishAnimations();
      else resumeMotion();
    }, { passive: true });
    if (motionQuery && typeof motionQuery.addEventListener === 'function') {
      motionQuery.addEventListener('change', resumeMotion);
    }
    installCopyFeedback();
    installTapFeedback();
    installDetails();
    installCustomSelects();
    window.TailMotion = {
      animateNumber, syncSliders, flashCopied, pulseCheck, markCopySuccess,
      shake, captureFlip, playFlip, spinIcon, onSheetStateChange,
      syncCustomSelects, isReducedMotion, __motionCraftReady: true,
    };
    if (document.hidden || isReducedMotion()) finishAnimations();
    scheduleDeferredMotionBoot();
  }
  bootMotionCraft();
  return null;
}
