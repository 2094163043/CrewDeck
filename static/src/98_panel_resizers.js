// 统一面板拖拽缩放模块：集中接入左侧会话栏、子代理抽屉、概览/右侧停靠栏、
// 底部输入框、文件/Diff 预览左树分栏与原生终端浮窗共 6 类区域。
// 所有宽度/高度均通过 :root CSS 变量与 localStorage 持久化，支持双击复位、键盘微调与视口变化自动夹紧。
(function () {
  'use strict';

  const win = typeof window !== 'undefined'
    ? window
    : (typeof globalThis !== 'undefined' ? globalThis : {});

  // SSR / 纯 VM 环境没有 document 时静默退出，避免访问 DOM 或触发初始化。
  if (typeof document === 'undefined' || !document) {
    win.TailAIPanelResizers = {
      init() {},
      resetAll() {},
      clampAll() {},
    };
    return;
  }

  const STORAGE_KEYS = {
    sidebar: 'tailai_sidebar_w',
    subagent: 'tailai_subagent_w',
    overview: 'tailai_overview_w',
    rightDock: 'tailai_right_dock_w',
    composer: 'tailai_composer_h',
    preview: 'tailai_preview_tree_w',
    previewDock: 'tailai_preview_tree_dock_w',
    pty: 'tailai_pty_size',
  };

  const CSS_VARS = {
    sidebar: '--sidebar-w',
    subagent: '--subagent-pane-w',
    overview: '--overview-drawer-w',
    rightDock: '--right-dock-width',
    composer: '--composer-manual-h',
    preview: '--preview-tree-w',
    previewDock: '--preview-tree-dock-w',
    ptyW: '--pty-drawer-w',
    ptyH: '--pty-drawer-h',
  };

  // 拖拽期间根节点的全部状态类，结束时统一清理，避免残留锁定光标/选择态。
  const RESIZE_ROOT_CLASSES = [
    'is-panel-resizing',
    'is-panel-resizing-x',
    'is-panel-resizing-y',
    'is-panel-resizing-nwse',
  ];

  const boundHandles = new WeakSet();

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function toFiniteNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function parseCssNumber(value) {
    if (typeof value !== 'string' || !value) return 0;
    const n = parseFloat(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function readNumber(key) {
    const raw = readStorage(key);
    if (raw == null || raw === '') return null;
    const n = toFiniteNumber(raw);
    return n != null && n > 0 ? n : null;
  }

  function getViewportWidth() {
    const candidates = [];
    if (typeof window !== 'undefined' && window) candidates.push(window.innerWidth);
    if (typeof innerWidth !== 'undefined') candidates.push(innerWidth);
    const de = document.documentElement;
    if (de) candidates.push(de.clientWidth);
    for (const item of candidates) {
      const n = toFiniteNumber(item);
      if (n != null && n > 0) return n;
    }
    return 1024;
  }

  function getViewportHeight() {
    const candidates = [];
    if (typeof window !== 'undefined' && window) candidates.push(window.innerHeight);
    if (typeof innerHeight !== 'undefined') candidates.push(innerHeight);
    const de = document.documentElement;
    if (de) candidates.push(de.clientHeight);
    for (const item of candidates) {
      const n = toFiniteNumber(item);
      if (n != null && n > 0) return n;
    }
    return 768;
  }

  function bodyHasClass(name) {
    const body = document.body;
    return !!(body && body.classList && typeof body.classList.contains === 'function' && body.classList.contains(name));
  }

  function readStorage(key) {
    try {
      if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.getItem === 'function') {
        return localStorage.getItem(key);
      }
      if (win && win.localStorage && typeof win.localStorage.getItem === 'function') {
        return win.localStorage.getItem(key);
      }
    } catch (_) {}
    return null;
  }

  function writeStorage(key, value) {
    try {
      if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.setItem === 'function') {
        localStorage.setItem(key, String(value));
        return;
      }
      if (win && win.localStorage && typeof win.localStorage.setItem === 'function') {
        win.localStorage.setItem(key, String(value));
      }
    } catch (_) {}
  }

  function removeStorage(key) {
    try {
      if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.removeItem === 'function') {
        localStorage.removeItem(key);
        return;
      }
      if (win && win.localStorage && typeof win.localStorage.removeItem === 'function') {
        win.localStorage.removeItem(key);
      }
    } catch (_) {}
  }

  function rootStyle() {
    const root = document.documentElement;
    return root && root.style ? root.style : null;
  }

  function setCssVar(name, value) {
    const style = rootStyle();
    if (style && typeof style.setProperty === 'function') {
      try { style.setProperty(name, value); } catch (_) {}
    }
  }

  function removeCssVar(name) {
    const style = rootStyle();
    if (style && typeof style.removeProperty === 'function') {
      try { style.removeProperty(name); } catch (_) {}
    }
  }

  function getCssVar(name) {
    const style = rootStyle();
    if (style && typeof style.getPropertyValue === 'function') {
      try { return style.getPropertyValue(name) || ''; } catch (_) {}
    }
    return '';
  }

  function getComputedStyleSafe(el) {
    try {
      if (typeof getComputedStyle === 'function') return getComputedStyle(el);
      if (win && typeof win.getComputedStyle === 'function') return win.getComputedStyle(el);
    } catch (_) {}
    return null;
  }

  function measureWidth(el, fallback) {
    if (el) {
      if (typeof el.getBoundingClientRect === 'function') {
        try {
          const rect = el.getBoundingClientRect();
          const width = rect && toFiniteNumber(rect.width);
          if (width != null && width > 0) return width;
        } catch (_) {}
      }
      const offset = toFiniteNumber(el.offsetWidth);
      if (offset != null && offset > 0) return offset;
      const client = toFiniteNumber(el.clientWidth);
      if (client != null && client > 0) return client;
      if (el.style && el.style.width) {
        const inline = parseCssNumber(String(el.style.width));
        if (inline > 0) return inline;
      }
      const computed = getComputedStyleSafe(el);
      if (computed && computed.width) {
        const cssWidth = parseCssNumber(String(computed.width));
        if (cssWidth > 0) return cssWidth;
      }
    }
    const fb = toFiniteNumber(fallback);
    return fb != null && fb > 0 ? fb : 0;
  }

  function measureHeight(el, fallback) {
    if (el) {
      if (typeof el.getBoundingClientRect === 'function') {
        try {
          const rect = el.getBoundingClientRect();
          const height = rect && toFiniteNumber(rect.height);
          if (height != null && height > 0) return height;
        } catch (_) {}
      }
      const offset = toFiniteNumber(el.offsetHeight);
      if (offset != null && offset > 0) return offset;
      const client = toFiniteNumber(el.clientHeight);
      if (client != null && client > 0) return client;
      if (el.style && el.style.height) {
        const inline = parseCssNumber(String(el.style.height));
        if (inline > 0) return inline;
      }
      const computed = getComputedStyleSafe(el);
      if (computed && computed.height) {
        const cssHeight = parseCssNumber(String(computed.height));
        if (cssHeight > 0) return cssHeight;
      }
    }
    const fb = toFiniteNumber(fallback);
    return fb != null && fb > 0 ? fb : 0;
  }

  function makeEvent(type, init) {
    const options = init || {};
    try {
      if (typeof Event === 'function') return new Event(type, options);
    } catch (_) {}
    const evt = { type };
    if (options.bubbles !== undefined) evt.bubbles = options.bubbles;
    return evt;
  }

  function dispatchWindowResize() {
    const target = (typeof window !== 'undefined' && window) ? window : win;
    if (!target || typeof target.dispatchEvent !== 'function') return;
    try { target.dispatchEvent(makeEvent('resize')); } catch (_) {}
  }

  function dispatchInput(el) {
    if (!el || typeof el.dispatchEvent !== 'function') return;
    try { el.dispatchEvent(makeEvent('input', { bubbles: true })); } catch (_) {}
  }

  // 调用全局 refitPty（打包后同作用域的函数声明，或测试注入到 window 的桩函数）。
  function callRefitPty() {
    try {
      if (typeof refitPty === 'function') {
        refitPty();
        return;
      }
    } catch (_) {}
    try {
      if (typeof window !== 'undefined' && window && typeof window.refitPty === 'function') {
        window.refitPty();
        return;
      }
    } catch (_) {}
    try {
      if (win && typeof win.refitPty === 'function') {
        win.refitPty();
      }
    } catch (_) {}
  }

  function syncAria(handle, min, max, now) {
    if (!handle || typeof handle.setAttribute !== 'function') return;
    handle.setAttribute('aria-valuemin', String(Math.round(min)));
    handle.setAttribute('aria-valuemax', String(Math.round(max)));
    handle.setAttribute('aria-valuenow', String(Math.round(now)));
  }

  // 通用手柄工厂：负责无障碍属性、指针拖拽、双击复位、键盘微调与状态类锁定。
  // 额外支持 container / selector / position / direction / storageKey / isDisabled 等挂载选项。
  function createResizerHandle(options) {
    const opts = options || {};
    const container = opts.container || document.body;
    const selector = opts.selector || (opts.id ? '#' + opts.id : null);
    let handle = null;

    // 幂等查找：同容器已有同 id 或同 selector 手柄时直接复用，绝不重复插入。
    if (container && typeof container.querySelector === 'function') {
      if (opts.id) {
        try { handle = container.querySelector('#' + opts.id); } catch (_) {}
      }
      if (!handle && selector) {
        try { handle = container.querySelector(selector); } catch (_) {}
      }
    }
    if (!handle && opts.id && typeof document.getElementById === 'function') {
      try { handle = document.getElementById(opts.id); } catch (_) {}
    }

    if (!handle) {
      handle = document.createElement('div');
      if (opts.id) handle.id = opts.id;
      handle.className = opts.className || 'panel-resizer';
      if (typeof handle.setAttribute === 'function') {
        handle.setAttribute('role', 'separator');
        handle.setAttribute('tabindex', '0');
        handle.setAttribute('aria-orientation', opts.orientation === 'horizontal' ? 'horizontal' : 'vertical');
        handle.setAttribute('aria-label', opts.label || '拖动调整面板大小');
      }
      handle.title = opts.title || '拖动调整面板大小，双击恢复默认';
      if (opts.position === 'prepend' && typeof container.insertBefore === 'function') {
        container.insertBefore(handle, container.firstChild || null);
      } else if (typeof container.appendChild === 'function') {
        container.appendChild(handle);
      } else if (typeof container.prepend === 'function') {
        container.prepend(handle);
      }
    } else if (typeof handle.setAttribute === 'function') {
      // 复用已有手柄时补齐缺失的无障碍属性。
      if (!handle.getAttribute('role')) handle.setAttribute('role', 'separator');
      if (!handle.getAttribute('tabindex')) handle.setAttribute('tabindex', '0');
      if (!handle.getAttribute('aria-orientation')) {
        handle.setAttribute('aria-orientation', opts.orientation === 'horizontal' ? 'horizontal' : 'vertical');
      }
      if (!handle.getAttribute('aria-label')) handle.setAttribute('aria-label', opts.label || '拖动调整面板大小');
      if (!handle.title) handle.title = opts.title || '拖动调整面板大小，双击恢复默认';
    }

    if (!handle || boundHandles.has(handle)) return handle;
    boundHandles.add(handle);

    const root = document.documentElement;
    let drag = null;

    const directionClass = opts.direction === 'nwse'
      ? 'is-panel-resizing-nwse'
      : (opts.direction === 'y' || (opts.direction !== 'x' && opts.orientation === 'horizontal')
        ? 'is-panel-resizing-y'
        : 'is-panel-resizing-x');

    const stopStateClasses = () => {
      if (root && root.classList) {
        RESIZE_ROOT_CLASSES.forEach(name => root.classList.remove(name));
      }
      if (handle.classList) handle.classList.remove('is-resizing');
    };

    const isDisabled = () => !!(typeof opts.isDisabled === 'function' && opts.isDisabled());

    const onPointerDown = event => {
      if (!event || event.button !== 0) return;
      if (event.isPrimary === false) return;
      if (drag || isDisabled()) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      const start = typeof opts.getStart === 'function' ? opts.getStart(event) : {};
      drag = {
        pointerId: event.pointerId,
        startX: toFiniteNumber(event.clientX) || 0,
        startY: toFiniteNumber(event.clientY) || 0,
        start: start == null ? {} : start,
        // 标记是否真正越过拖拽阈值，用于区分纯点击与真实拖拽。
        moved: false,
      };
      try {
        if (typeof handle.setPointerCapture === 'function') handle.setPointerCapture(event.pointerId);
      } catch (_) {}
      if (root && root.classList) {
        root.classList.add('is-panel-resizing');
        root.classList.add(directionClass);
      }
      if (handle.classList) handle.classList.add('is-resizing');
    };

    const onPointerMove = event => {
      if (!drag || !event) return;
      if (event.pointerId !== undefined && drag.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      const dx = (toFiniteNumber(event.clientX) || 0) - drag.startX;
      const dy = (toFiniteNumber(event.clientY) || 0) - drag.startY;
      // 未越过 2px 主轴阈值前不触发 onDrag，避免误点击或微小抖动改变面板尺寸。
      if (!drag.moved) {
        const dir = opts.direction || (opts.orientation === 'horizontal' ? 'y' : 'x');
        let reached = false;
        if (dir === 'y') reached = Math.abs(dy) >= 2;
        else if (dir === 'x') reached = Math.abs(dx) >= 2;
        else reached = Math.max(Math.abs(dx), Math.abs(dy)) >= 2;
        if (!reached) return;
        // 越过阈值后保持起点基准连续跟手，后续每 1px 立即生效。
        drag.moved = true;
      }
      if (typeof opts.onDrag === 'function') opts.onDrag(drag, event);
    };

    const finishDrag = (event, canceled) => {
      if (!drag) return;
      if (event && event.pointerId !== undefined && drag.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
      const active = drag;
      drag = null;
      stopStateClasses();
      try {
        if (typeof handle.releasePointerCapture === 'function') {
          const captured = typeof handle.hasPointerCapture === 'function'
            ? handle.hasPointerCapture(active.pointerId)
            : true;
          if (captured) handle.releasePointerCapture(active.pointerId);
        }
      } catch (_) {}
      if (typeof opts.onCommit === 'function') {
        opts.onCommit(active, { canceled: !!canceled, moved: !!active.moved });
      }
    };

    handle.addEventListener('pointerdown', onPointerDown);
    handle.addEventListener('pointermove', onPointerMove);
    handle.addEventListener('pointerup', event => finishDrag(event, false));
    handle.addEventListener('pointercancel', event => finishDrag(event, true));
    handle.addEventListener('lostpointercapture', event => finishDrag(event, true));

    handle.addEventListener('dblclick', event => {
      if (isDisabled()) return;
      if (typeof event?.preventDefault === 'function') event.preventDefault();
      if (opts.storageKey) removeStorage(opts.storageKey);
      if (typeof opts.onReset === 'function') opts.onReset();
    });

    handle.addEventListener('keydown', event => {
      if (!event || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      if (isDisabled()) return;
      if (event.key === 'Home') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        if (opts.storageKey) removeStorage(opts.storageKey);
        if (typeof opts.onReset === 'function') opts.onReset();
        return;
      }
      const bidirectional = opts.bidirectional === true || opts.axes === 'both';
      const allowX = bidirectional || opts.orientation !== 'horizontal';
      const allowY = bidirectional || opts.orientation === 'horizontal';
      const step = event.shiftKey ? 48 : 16;
      let dx = 0;
      let dy = 0;
      if (allowX) {
        if (event.key === 'ArrowLeft') dx = -step;
        else if (event.key === 'ArrowRight') dx = step;
      }
      if (allowY) {
        if (event.key === 'ArrowUp') dy = -step;
        else if (event.key === 'ArrowDown') dy = step;
      }
      if (!dx && !dy) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof opts.onStep === 'function') opts.onStep(dx, dy, event);
    });

    return handle;
  }

  // 单维度面板控制器：封装 localStorage 恢复、CSS 变量写入、视口夹紧与复位。
  function createPanelController(cfg) {
    const el = cfg.element;
    if (!el) return null;
    let desired = null;
    let current = 0;
    let handle = null;

    const limits = () => {
      const raw = cfg.limits();
      const min = toFiniteNumber(raw && raw.min);
      const max = toFiniteNumber(raw && raw.max);
      const safeMin = min != null ? min : 0;
      return { min: safeMin, max: Math.max(safeMin, max != null ? max : safeMin) };
    };

    const measure = () => {
      if (typeof cfg.measure === 'function') {
        const custom = toFiniteNumber(cfg.measure());
        if (custom != null && custom > 0) return custom;
      }
      const fallback = typeof cfg.measureFallback === 'function' ? cfg.measureFallback() : cfg.measureFallback;
      const value = cfg.orientation === 'horizontal'
        ? measureHeight(el, fallback)
        : measureWidth(el, fallback);
      return value > 0 ? value : (toFiniteNumber(fallback) || 0);
    };

    const apply = (value, writeVar) => {
      const { min, max } = limits();
      const numeric = toFiniteNumber(value);
      const next = Math.round(clamp(numeric != null ? numeric : min, min, max));
      current = next;
      if (writeVar !== false) {
        setCssVar(cfg.cssVar, next + 'px');
        if (typeof cfg.onApply === 'function') cfg.onApply(next);
      }
      syncAria(handle, min, max, next);
      return next;
    };

    const persist = () => {
      desired = current;
      writeStorage(cfg.storageKey, String(current));
    };

    const reset = () => {
      desired = null;
      removeCssVar(cfg.cssVar);
      removeStorage(cfg.storageKey);
      if (typeof cfg.onResetExtra === 'function') cfg.onResetExtra();
      const { min, max } = limits();
      current = Math.round(clamp(measure(), min, max));
      syncAria(handle, min, max, current);
    };

    const step = (dx, dy) => {
      if (typeof cfg.isDisabled === 'function' && cfg.isDisabled()) return;
      const next = typeof cfg.computeStep === 'function' ? cfg.computeStep(current, dx, dy) : current;
      if (next == null || !Number.isFinite(Number(next))) return;
      apply(next, true);
      persist();
      if (typeof cfg.onCommitExtra === 'function') cfg.onCommitExtra();
    };

    handle = createResizerHandle({
      container: cfg.mount || el,
      selector: cfg.selector || (cfg.id ? '#' + cfg.id : undefined),
      id: cfg.id,
      className: cfg.className,
      orientation: cfg.orientation,
      direction: cfg.direction || (cfg.orientation === 'horizontal' ? 'y' : 'x'),
      label: cfg.label,
      title: cfg.title,
      position: cfg.position || 'append',
      storageKey: cfg.storageKey,
      isDisabled: cfg.isDisabled,
      getStart: () => {
        const live = measure();
        if (live > 0) current = Math.round(live);
        return { value: current };
      },
      onDrag: (dragState, event) => {
        const dx = (toFiniteNumber(event.clientX) || 0) - dragState.startX;
        const dy = (toFiniteNumber(event.clientY) || 0) - dragState.startY;
        const next = cfg.compute(dragState.start.value, dx, dy);
        apply(next, true);
        desired = current;
      },
      onCommit: (dragState, meta) => {
        // 纯点击或未越过拖拽阈值时不持久化，避免误触锁死手动高度。
        if (meta && meta.moved === false) return;
        persist();
        if (typeof cfg.onCommitExtra === 'function') cfg.onCommitExtra();
      },
      onReset: reset,
      onStep: step,
    });

    // 初始恢复：优先 localStorage；其次已存在的 CSS 变量；最后按当前渲染尺寸回填。
    const saved = readNumber(cfg.storageKey);
    const existingVar = parseCssNumber(getCssVar(cfg.cssVar));
    if (saved != null) {
      desired = saved;
      apply(saved, true);
    } else if (existingVar > 0) {
      const applied = apply(existingVar, false);
      if (typeof cfg.onApply === 'function') cfg.onApply(applied);
    } else {
      apply(measure(), false);
    }

    return {
      name: cfg.name,
      element: el,
      handle,
      get current() { return current; },
      get desired() { return desired; },
      clamp() {
        if (desired != null) {
          apply(desired, true);
          return;
        }
        const varNow = parseCssNumber(getCssVar(cfg.cssVar));
        if (varNow > 0) {
          apply(varNow, true);
          return;
        }
        const { min, max } = limits();
        current = Math.round(clamp(measure(), min, max));
        syncAria(handle, min, max, current);
      },
      reset,
    };
  }

  // ===== 预览树分栏：随 #sheetBody 内部重绘动态挂载手柄 =====
  const PREVIEW_MODES = {
    modal: {
      key: STORAGE_KEYS.preview,
      varName: CSS_VARS.preview,
      min: 150,
      minFloor: 200,
      hardMax: 460,
      ratio: 0.52,
      fallback: 220,
    },
    dock: {
      key: STORAGE_KEYS.previewDock,
      varName: CSS_VARS.previewDock,
      min: 96,
      minFloor: 136,
      hardMax: 280,
      ratio: 0.56,
      fallback: 150,
    },
  };

  let previewController = null;
  let previewObserver = null;

  function isPreviewDockState() {
    const sheetOverlay = document.getElementById('sheetOverlay');
    return Boolean(
      bodyHasClass('is-right-dock-pinned')
      && sheetOverlay
      && sheetOverlay.classList
      && sheetOverlay.classList.contains('is-dock-surface')
    );
  }

  function findPreviewLeft() {
    try {
      if (typeof document.querySelector === 'function') {
        const found = document.querySelector('#sheetBody .preview-board > .preview-left');
        if (found) return found;
      }
    } catch (_) {}
    const sheetBody = document.getElementById('sheetBody');
    if (sheetBody && typeof sheetBody.querySelector === 'function') {
      try { return sheetBody.querySelector('.preview-board > .preview-left'); } catch (_) {}
    }
    return null;
  }

  function previewBoardOf(left) {
    if (!left) return null;
    if (typeof left.closest === 'function') {
      try {
        const found = left.closest('.preview-board');
        if (found) return found;
      } catch (_) {}
    }
    let parent = left.parentNode;
    while (parent) {
      if (parent.classList && parent.classList.contains('preview-board')) return parent;
      parent = parent.parentNode;
    }
    return left.parentNode || left;
  }

  function previewBoardWidth(left) {
    const board = previewBoardOf(left);
    let width = 0;
    if (board && typeof board.getBoundingClientRect === 'function') {
      try {
        const rect = board.getBoundingClientRect();
        const w = rect && toFiniteNumber(rect.width);
        if (w != null && w > 0) width = w;
      } catch (_) {}
    }
    if (!(width > 0) && board) {
      width = toFiniteNumber(board.clientWidth) || toFiniteNumber(board.offsetWidth) || 0;
    }
    if (!(width > 0) && board && board.style && board.style.width) {
      width = parseCssNumber(String(board.style.width));
    }
    if (!(width > 0)) width = getViewportWidth();
    return Math.max(0, Math.floor(width));
  }

  function previewLimitsFor(left, mode) {
    const boardW = previewBoardWidth(left);
    const max = Math.max(
      mode.minFloor,
      Math.min(mode.hardMax, Math.floor(boardW * mode.ratio))
    );
    return { min: mode.min, max };
  }

  function ensurePreviewTreeResizer() {
    const left = findPreviewLeft();
    if (!left) return null;

    // 严格判重：已有手柄时直接复用/返回，绝不重复插入节点。
    let existingHandle = null;
    if (typeof left.querySelector === 'function') {
      try { existingHandle = left.querySelector('.preview-tree-resizer'); } catch (_) {}
    }
    if (existingHandle) {
      return previewController && previewController.handle === existingHandle ? previewController : null;
    }

    const activeMode = isPreviewDockState() ? PREVIEW_MODES.dock : PREVIEW_MODES.modal;
    const activeKey = activeMode === PREVIEW_MODES.dock ? 'dock' : 'modal';
    const desiredByMode = {
      modal: readNumber(PREVIEW_MODES.modal.key),
      dock: readNumber(PREVIEW_MODES.dock.key),
    };
    let currentModeKey = activeKey;
    let current = 0;
    let handle = null;

    const modeKeyOf = mode => (mode === PREVIEW_MODES.dock ? 'dock' : 'modal');

    const readCurrent = mode => {
      const varValue = parseCssNumber(getCssVar(mode.varName));
      if (varValue > 0) return varValue;
      const measured = measureWidth(left, 0);
      if (measured > 0) return measured;
      const saved = readNumber(mode.key);
      return saved != null ? saved : mode.fallback;
    };

    const syncPreviewAria = (value, mode) => {
      const { min, max } = previewLimitsFor(left, mode);
      syncAria(handle, min, max, clamp(value, min, max));
    };

    const applyPreview = (value, mode) => {
      const { min, max } = previewLimitsFor(left, mode);
      const numeric = toFiniteNumber(value);
      const next = Math.round(clamp(numeric != null ? numeric : min, min, max));
      current = next;
      setCssVar(mode.varName, next + 'px');
      syncPreviewAria(next, mode);
      return next;
    };

    const persistPreview = mode => {
      const key = modeKeyOf(mode);
      desiredByMode[key] = current;
      writeStorage(mode.key, String(current));
    };

    const resetPreviewMode = mode => {
      const key = modeKeyOf(mode);
      desiredByMode[key] = null;
      removeCssVar(mode.varName);
      removeStorage(mode.key);
    };

    handle = createResizerHandle({
      container: left,
      selector: '.preview-tree-resizer',
      className: 'panel-resizer panel-resizer-r preview-tree-resizer',
      orientation: 'vertical',
      direction: 'x',
      label: '拖动调节文件树宽度',
      title: '拖动调整文件树宽度，双击恢复默认',
      position: 'append',
      getStart: () => {
        const mode = isPreviewDockState() ? PREVIEW_MODES.dock : PREVIEW_MODES.modal;
        currentModeKey = modeKeyOf(mode);
        return { value: readCurrent(mode), mode };
      },
      onDrag: (dragState, event) => {
        const dx = (toFiniteNumber(event.clientX) || 0) - dragState.startX;
        const mode = dragState.start.mode || (isPreviewDockState() ? PREVIEW_MODES.dock : PREVIEW_MODES.modal);
        const next = applyPreview(dragState.start.value + dx, mode);
        desiredByMode[modeKeyOf(mode)] = next;
      },
      onCommit: dragState => {
        const mode = (dragState && dragState.start && dragState.start.mode)
          || (isPreviewDockState() ? PREVIEW_MODES.dock : PREVIEW_MODES.modal);
        persistPreview(mode);
      },
      onReset: () => {
        const mode = isPreviewDockState() ? PREVIEW_MODES.dock : PREVIEW_MODES.modal;
        resetPreviewMode(mode);
        current = Math.round(clamp(readCurrent(mode), previewLimitsFor(left, mode).min, previewLimitsFor(left, mode).max));
        syncPreviewAria(current, mode);
      },
      onStep: (dx, dy) => {
        const mode = isPreviewDockState() ? PREVIEW_MODES.dock : PREVIEW_MODES.modal;
        const next = applyPreview(readCurrent(mode) + dx, mode);
        persistPreview(mode);
        return next;
      },
    });

    const savedForActive = desiredByMode[activeKey];
    if (savedForActive != null) {
      applyPreview(savedForActive, activeMode);
    } else {
      const limits = previewLimitsFor(left, activeMode);
      current = Math.round(clamp(readCurrent(activeMode), limits.min, limits.max));
      syncPreviewAria(current, activeMode);
    }

    const controller = {
      handle,
      left,
      get current() { return current; },
      clamp() {
        const activeMode = isPreviewDockState() ? PREVIEW_MODES.dock : PREVIEW_MODES.modal;
        const activeKeyNow = modeKeyOf(activeMode);
        let activeCurrent = current;
        ['modal', 'dock'].forEach(key => {
          const mode = key === 'dock' ? PREVIEW_MODES.dock : PREVIEW_MODES.modal;
          const varNow = parseCssNumber(getCssVar(mode.varName));
          const desired = desiredByMode[key];
          const shouldApply = key === activeKeyNow || varNow > 0;
          if (!shouldApply) return;
          const base = desired != null ? desired : (varNow > 0 ? varNow : null);
          if (base == null) return;
          const { min, max } = previewLimitsFor(left, mode);
          const next = Math.round(clamp(base, min, max));
          setCssVar(mode.varName, next + 'px');
          if (key === activeKeyNow) activeCurrent = next;
        });
        current = activeCurrent;
        syncPreviewAria(current, activeMode);
      },
      reset() {
        resetPreviewMode(PREVIEW_MODES.modal);
        resetPreviewMode(PREVIEW_MODES.dock);
        const mode = isPreviewDockState() ? PREVIEW_MODES.dock : PREVIEW_MODES.modal;
        const { min, max } = previewLimitsFor(left, mode);
        current = Math.round(clamp(readCurrent(mode), min, max));
        syncPreviewAria(current, mode);
      },
    };
    previewController = controller;
    return controller;
  }

  function bindPreviewObserver() {
    if (previewObserver) return;
    if (typeof MutationObserver !== 'function') return;
    const sheetBody = document.getElementById('sheetBody');
    if (!sheetBody) return;
    previewObserver = new MutationObserver(() => {
      // 严格判重：只有发现尚未挂载手柄的 .preview-left 才写入 DOM；无变化立即 return。
      // 插入手柄后再次回调会在此处命中已有手柄并退出，绝不重复插入或触发死循环。
      const left = findPreviewLeft();
      if (!left) return;
      if (typeof left.querySelector === 'function') {
        try {
          if (left.querySelector('.preview-tree-resizer')) return;
        } catch (_) {}
      }
      ensurePreviewTreeResizer();
    });
    previewObserver.observe(sheetBody, { childList: true, subtree: true });
  }

  // 预览控制器占位：即使当前没有打开预览，resetAll 也能清理两种模式的状态。
  const previewSlot = {
    name: 'preview',
    get handle() { return previewController ? previewController.handle : null; },
    clamp() {
      if (previewController) previewController.clamp();
    },
    reset() {
      removeCssVar(PREVIEW_MODES.modal.varName);
      removeCssVar(PREVIEW_MODES.dock.varName);
      removeStorage(PREVIEW_MODES.modal.key);
      removeStorage(PREVIEW_MODES.dock.key);
      if (previewController) previewController.reset();
    },
  };

  // ===== 原生终端浮窗：三向手柄 + 居中 2x 缩放 + 60ms 节流 + xterm refit =====
  function readPtySaved() {
    const raw = readStorage(STORAGE_KEYS.pty);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      const w = toFiniteNumber(parsed.w);
      const h = toFiniteNumber(parsed.h);
      const result = {};
      if (w != null && w > 0) result.w = w;
      if (h != null && h > 0) result.h = h;
      return (result.w != null || result.h != null) ? result : null;
    } catch (_) {
      return null;
    }
  }

  function createPtyController() {
    const drawer = typeof document.querySelector === 'function'
      ? document.querySelector('.pty-drawer')
      : null;
    if (!drawer) return null;

    const handles = { r: null, b: null, br: null };
    const state = {
      desiredW: null,
      desiredH: null,
      currentW: 0,
      currentH: 0,
      throttleTimer: null,
      pending: null,
      lastRun: 0,
    };

    const limits = () => {
      const vw = getViewportWidth();
      const vh = getViewportHeight();
      return {
        w: { min: 520, max: Math.max(560, vw - 32) },
        h: { min: 320, max: Math.max(360, vh - 32) },
      };
    };

    const syncAllAria = () => {
      const lim = limits();
      syncAria(handles.r, lim.w.min, lim.w.max, state.currentW);
      syncAria(handles.b, lim.h.min, lim.h.max, state.currentH);
      syncAria(handles.br, lim.w.min, lim.w.max, state.currentW);
    };

    const applyPty = (w, h, writeVar) => {
      const lim = limits();
      if (w != null && Number.isFinite(Number(w))) {
        const nextW = Math.round(clamp(Number(w), lim.w.min, lim.w.max));
        state.currentW = nextW;
        if (writeVar !== false) setCssVar(CSS_VARS.ptyW, nextW + 'px');
      }
      if (h != null && Number.isFinite(Number(h))) {
        const nextH = Math.round(clamp(Number(h), lim.h.min, lim.h.max));
        state.currentH = nextH;
        if (writeVar !== false) setCssVar(CSS_VARS.ptyH, nextH + 'px');
      }
      syncAllAria();
    };

    const readCurrent = () => {
      const wVar = parseCssNumber(getCssVar(CSS_VARS.ptyW));
      const hVar = parseCssNumber(getCssVar(CSS_VARS.ptyH));
      return {
        w: wVar > 0 ? wVar : state.currentW,
        h: hVar > 0 ? hVar : state.currentH,
      };
    };

    const persistPty = () => {
      writeStorage(STORAGE_KEYS.pty, JSON.stringify({ w: state.currentW, h: state.currentH }));
    };

    const notifyPtyRefit = () => {
      callRefitPty();
      dispatchWindowResize();
    };

    const flushPending = applyNotify => {
      if (state.throttleTimer) {
        clearTimeout(state.throttleTimer);
        state.throttleTimer = null;
      }
      if (!state.pending) return false;
      const pending = state.pending;
      state.pending = null;
      applyPty(pending.w, pending.h, true);
      state.lastRun = Date.now();
      if (applyNotify) notifyPtyRefit();
      return true;
    };

    // 60ms 节流：首帧立即应用保证跟手，窗口内后续移动合并到尾部定时器执行。
    const schedulePty = (w, h) => {
      if (w != null && Number.isFinite(Number(w))) state.desiredW = Number(w);
      if (h != null && Number.isFinite(Number(h))) state.desiredH = Number(h);
      const prev = state.pending;
      state.pending = {
        w: w != null ? Number(w) : (prev ? prev.w : null),
        h: h != null ? Number(h) : (prev ? prev.h : null),
      };
      const now = Date.now();
      const elapsed = now - state.lastRun;
      if (elapsed >= 60) {
        if (state.throttleTimer) {
          clearTimeout(state.throttleTimer);
          state.throttleTimer = null;
        }
        const pending = state.pending;
        state.pending = null;
        applyPty(pending.w, pending.h, true);
        notifyPtyRefit();
        state.lastRun = now;
        return;
      }
      if (!state.throttleTimer) {
        state.throttleTimer = setTimeout(() => {
          state.throttleTimer = null;
          const pending = state.pending;
          state.pending = null;
          if (!pending) return;
          applyPty(pending.w, pending.h, true);
          notifyPtyRefit();
          state.lastRun = Date.now();
        }, 60 - elapsed);
      }
    };

    const commitPty = (_dragState, meta) => {
      // 纯点击或未越过拖拽阈值时不写入持久化尺寸。
      if (meta && meta.moved === false) return;
      flushPending(false);
      persistPty();
      notifyPtyRefit();
    };

    const stepPty = (dx, dy) => {
      const cur = readCurrent();
      let nextW = cur.w;
      let nextH = cur.h;
      if (dx) nextW = cur.w + dx;
      if (dy) nextH = cur.h + dy;
      applyPty(nextW, nextH, true);
      if (dx) state.desiredW = nextW;
      if (dy) state.desiredH = nextH;
      persistPty();
      notifyPtyRefit();
    };

    const beginPtyDrag = () => {
      // 每次新的拖拽都从当前尺寸立即响应首帧，不受上一次拖拽节流窗口影响。
      state.lastRun = 0;
      return readCurrent();
    };

    const resetPty = () => {
      if (state.throttleTimer) {
        clearTimeout(state.throttleTimer);
        state.throttleTimer = null;
      }
      state.pending = null;
      state.lastRun = 0;
      state.desiredW = null;
      state.desiredH = null;
      removeCssVar(CSS_VARS.ptyW);
      removeCssVar(CSS_VARS.ptyH);
      removeStorage(STORAGE_KEYS.pty);
      const lim = limits();
      state.currentW = Math.round(clamp(measureWidth(drawer, 800), lim.w.min, lim.w.max));
      state.currentH = Math.round(clamp(measureHeight(drawer, 600), lim.h.min, lim.h.max));
      syncAllAria();
      notifyPtyRefit();
    };

    handles.r = createResizerHandle({
      container: drawer,
      id: 'ptyResizerR',
      selector: '#ptyResizerR',
      className: 'panel-resizer panel-resizer-r pty-resizer pty-resizer-r',
      orientation: 'vertical',
      direction: 'x',
      label: '拖动调节终端宽度',
      title: '拖动调整终端宽度，双击恢复默认',
      position: 'append',
      getStart: beginPtyDrag,
      onDrag: (dragState, event) => {
        const dx = ((toFiniteNumber(event.clientX) || 0) - dragState.startX) * 2;
        schedulePty(dragState.start.w + dx, null);
      },
      onCommit: commitPty,
      onReset: resetPty,
      onStep: dx => stepPty(dx, 0),
    });

    handles.b = createResizerHandle({
      container: drawer,
      id: 'ptyResizerB',
      selector: '#ptyResizerB',
      className: 'panel-resizer panel-resizer-b pty-resizer pty-resizer-b',
      orientation: 'horizontal',
      direction: 'y',
      label: '拖动调节终端高度',
      title: '拖动调整终端高度，双击恢复默认',
      position: 'append',
      getStart: beginPtyDrag,
      onDrag: (dragState, event) => {
        const dy = ((toFiniteNumber(event.clientY) || 0) - dragState.startY) * 2;
        schedulePty(null, dragState.start.h + dy);
      },
      onCommit: commitPty,
      onReset: resetPty,
      onStep: (dx, dy) => stepPty(0, dy),
    });

    handles.br = createResizerHandle({
      container: drawer,
      id: 'ptyResizerBR',
      selector: '#ptyResizerBR',
      className: 'panel-resizer panel-resizer-br pty-resizer pty-resizer-br',
      orientation: 'vertical',
      direction: 'nwse',
      bidirectional: true,
      label: '拖动调节终端宽高',
      title: '拖动调整终端宽高，双击恢复默认',
      position: 'append',
      getStart: beginPtyDrag,
      onDrag: (dragState, event) => {
        const dx = ((toFiniteNumber(event.clientX) || 0) - dragState.startX) * 2;
        const dy = ((toFiniteNumber(event.clientY) || 0) - dragState.startY) * 2;
        schedulePty(dragState.start.w + dx, dragState.start.h + dy);
      },
      onCommit: commitPty,
      onReset: resetPty,
      onStep: (dx, dy) => stepPty(dx, dy),
    });

    // 初始尺寸：读取 localStorage 恢复；无保存值时按当前渲染尺寸回填，不主动写变量。
    const lim = limits();
    state.currentW = Math.round(clamp(measureWidth(drawer, 800), lim.w.min, lim.w.max));
    state.currentH = Math.round(clamp(measureHeight(drawer, 600), lim.h.min, lim.h.max));
    const saved = readPtySaved();
    if (saved) {
      if (saved.w != null) state.desiredW = saved.w;
      if (saved.h != null) state.desiredH = saved.h;
      applyPty(state.desiredW, state.desiredH, true);
    } else {
      const wVar = parseCssNumber(getCssVar(CSS_VARS.ptyW));
      const hVar = parseCssNumber(getCssVar(CSS_VARS.ptyH));
      if (wVar > 0 || hVar > 0) applyPty(wVar > 0 ? wVar : null, hVar > 0 ? hVar : null, false);
      else syncAllAria();
    }

    const clampPty = () => {
      const curLim = limits();
      const wVar = parseCssNumber(getCssVar(CSS_VARS.ptyW));
      const hVar = parseCssNumber(getCssVar(CSS_VARS.ptyH));
      const wActive = state.desiredW != null || wVar > 0;
      const hActive = state.desiredH != null || hVar > 0;
      const wBase = state.desiredW != null ? state.desiredW : wVar;
      const hBase = state.desiredH != null ? state.desiredH : hVar;
      if (wActive) {
        state.currentW = Math.round(clamp(wBase, curLim.w.min, curLim.w.max));
        setCssVar(CSS_VARS.ptyW, state.currentW + 'px');
      } else {
        state.currentW = Math.round(clamp(measureWidth(drawer, 800), curLim.w.min, curLim.w.max));
      }
      if (hActive) {
        state.currentH = Math.round(clamp(hBase, curLim.h.min, curLim.h.max));
        setCssVar(CSS_VARS.ptyH, state.currentH + 'px');
      } else {
        state.currentH = Math.round(clamp(measureHeight(drawer, 600), curLim.h.min, curLim.h.max));
      }
      syncAllAria();
    };

    return {
      name: 'pty',
      element: drawer,
      handles,
      get currentW() { return state.currentW; },
      get currentH() { return state.currentH; },
      clamp: clampPty,
      reset: resetPty,
    };
  }

  // ===== 控制器注册与初始化 =====
  const slots = {
    sidebar: null,
    subagent: null,
    overview: null,
    rightDock: null,
    composer: null,
    preview: previewSlot,
    pty: null,
  };

  let resizeBound = false;

  function bindGlobalResize() {
    if (resizeBound) return;
    const target = (typeof window !== 'undefined' && window) ? window : win;
    if (!target || typeof target.addEventListener !== 'function') return;
    resizeBound = true;
    target.addEventListener('resize', () => {
      clampAll();
    }, { passive: true });
  }

  function allControllers() {
    const list = [];
    Object.keys(slots).forEach(key => {
      if (slots[key]) list.push(slots[key]);
    });
    return list;
  }

  function init() {
    bindGlobalResize();

    const sidebar = document.getElementById('sidebar');
    if (sidebar && (!slots.sidebar || slots.sidebar.element !== sidebar)) {
      slots.sidebar = createPanelController({
        name: 'sidebar',
        element: sidebar,
        mount: sidebar,
        position: 'append',
        id: 'sidebarResizer',
        className: 'panel-resizer panel-resizer-r sidebar-resizer',
        orientation: 'vertical',
        direction: 'x',
        label: '拖动调节左侧会话栏宽度',
        title: '拖动调整左侧会话栏宽度，双击恢复默认',
        storageKey: STORAGE_KEYS.sidebar,
        cssVar: CSS_VARS.sidebar,
        measureFallback: 280,
        limits: () => {
          const vw = getViewportWidth();
          return {
            min: 220,
            max: Math.max(260, Math.min(520, Math.floor(vw * 0.44), vw - 420)),
          };
        },
        compute: (start, dx) => start + dx,
        computeStep: (current, dx) => current + dx,
      });
    }

    const subagent = document.getElementById('subagentPane');
    if (subagent && (!slots.subagent || slots.subagent.element !== subagent)) {
      slots.subagent = createPanelController({
        name: 'subagent',
        element: subagent,
        mount: subagent,
        position: 'prepend',
        id: 'subagentResizer',
        className: 'panel-resizer panel-resizer-l subagent-resizer',
        orientation: 'vertical',
        direction: 'x',
        label: '拖动调节子代理详情宽度',
        title: '拖动调整子代理详情宽度，双击恢复默认',
        storageKey: STORAGE_KEYS.subagent,
        cssVar: CSS_VARS.subagent,
        measureFallback: 640,
        isDisabled: () => bodyHasClass('is-right-dock-pinned'),
        limits: () => {
          const vw = getViewportWidth();
          return {
            min: 360,
            max: Math.max(400, Math.min(960, vw - 120)),
          };
        },
        compute: (start, dx) => start - dx,
        computeStep: (current, dx) => current - dx,
      });
    }

    const overview = document.getElementById('overviewDrawer');
    if (overview && (!slots.overview || slots.overview.element !== overview)) {
      slots.overview = createPanelController({
        name: 'overview',
        element: overview,
        mount: overview,
        position: 'prepend',
        id: 'overviewResizer',
        className: 'panel-resizer panel-resizer-l overview-resizer',
        orientation: 'vertical',
        direction: 'x',
        label: '拖动调节工作台概览宽度',
        title: '拖动调整工作台概览宽度，双击恢复默认',
        storageKey: STORAGE_KEYS.overview,
        cssVar: CSS_VARS.overview,
        measureFallback: 316,
        isDisabled: () => bodyHasClass('is-right-dock-pinned'),
        limits: () => {
          const vw = getViewportWidth();
          return {
            min: 280,
            max: Math.max(320, Math.min(640, vw - 120)),
          };
        },
        compute: (start, dx) => start - dx,
        computeStep: (current, dx) => current - dx,
      });
    }

    const body = document.body;
    if (body && (!slots.rightDock || !slots.rightDock.handle || slots.rightDock.handle.parentNode !== body)) {
      slots.rightDock = createPanelController({
        name: 'rightDock',
        element: body,
        mount: body,
        position: 'append',
        id: 'rightDockResizer',
        className: 'panel-resizer panel-resizer-l right-dock-resizer',
        orientation: 'vertical',
        direction: 'x',
        label: '拖动调节右侧停靠栏宽度',
        title: '拖动调整右侧停靠栏宽度，双击恢复默认',
        storageKey: STORAGE_KEYS.rightDock,
        cssVar: CSS_VARS.rightDock,
        measure: () => {
          const pinned = bodyHasClass('is-right-dock-pinned');
          const candidates = pinned
            ? [
                document.getElementById('overviewDrawer'),
                document.getElementById('subagentPane'),
                document.getElementById('sheetOverlay'),
                document.getElementById('rightDockTabs'),
              ]
            : [
                document.getElementById('rightDockTabs'),
                document.getElementById('overviewDrawer'),
              ];
          for (const node of candidates) {
            if (!node || node.hidden) continue;
            const w = measureWidth(node, 0);
            if (w > 0) return w;
          }
          return 400;
        },
        measureFallback: 400,
        limits: () => {
          const vw = getViewportWidth();
          return {
            min: 300,
            max: Math.max(340, Math.min(760, Math.floor(vw * 0.52), vw - 420)),
          };
        },
        compute: (start, dx) => start - dx,
        computeStep: (current, dx) => current - dx,
        onCommitExtra: dispatchWindowResize,
        onResetExtra: dispatchWindowResize,
      });
    }

    const island = typeof document.querySelector === 'function'
      ? document.querySelector('.composer-island')
      : null;
    if (island && (!slots.composer || slots.composer.element !== island)) {
      const promptInput = document.getElementById('promptInput');
      slots.composer = createPanelController({
        name: 'composer',
        element: island,
        mount: island,
        position: 'prepend',
        id: 'composerResizer',
        className: 'panel-resizer panel-resizer-t composer-resizer',
        orientation: 'horizontal',
        direction: 'y',
        label: '拖动调节输入框高度',
        title: '拖动调整输入框高度，双击恢复默认',
        storageKey: STORAGE_KEYS.composer,
        cssVar: CSS_VARS.composer,
        // 直接测量内部文本框真实高度，避免错量整个 .composer-island 导致首帧暴涨闪跳。
        measure: () => {
          const ta = document.getElementById('promptInput') || promptInput;
          return measureHeight(ta, 34);
        },
        measureFallback: 34,
        limits: () => {
          const vh = getViewportHeight();
          return {
            min: 34,
            max: Math.max(120, Math.min(420, Math.floor(vh * 0.44))),
          };
        },
        compute: (start, dx, dy) => start - dy,
        computeStep: (current, dx, dy) => current - dy,
        onApply: () => {
          if (island.classList) island.classList.add('has-manual-height');
        },
        onResetExtra: () => {
          if (island.classList) island.classList.remove('has-manual-height');
          const ta = promptInput || document.getElementById('promptInput');
          // 非手动高度态下清理自动伸缩残留的行内 height，再派发 input 重算。
          if (
            ta
            && ta.style
            && typeof ta.style.getPropertyValue === 'function'
            && ta.style.getPropertyValue('height')
            && !island.classList.contains('has-manual-height')
            && !parseCssNumber(getCssVar(CSS_VARS.composer))
            && typeof ta.style.removeProperty === 'function'
          ) {
            ta.style.removeProperty('height');
          }
          dispatchInput(ta);
        },
      });
    }

    // 预览树分栏：先挂载当前 DOM 中的手柄，再绑定 MutationObserver 处理后续重绘。
    ensurePreviewTreeResizer();
    bindPreviewObserver();

    const ptyDrawer = typeof document.querySelector === 'function'
      ? document.querySelector('.pty-drawer')
      : null;
    if (ptyDrawer && (!slots.pty || slots.pty.element !== ptyDrawer)) {
      slots.pty = createPtyController();
    }

    return api;
  }

  function clampAll() {
    allControllers().forEach(controller => {
      if (!controller || typeof controller.clamp !== 'function') return;
      try { controller.clamp(); } catch (_) {}
    });
  }

  function resetAll() {
    allControllers().forEach(controller => {
      if (!controller || typeof controller.reset !== 'function') return;
      try { controller.reset(); } catch (_) {}
    });
    // 兜底清理：即使某些容器当前不在 DOM 中，也清除持久化键与 CSS 变量。
    removeStorage(STORAGE_KEYS.sidebar);
    removeStorage(STORAGE_KEYS.subagent);
    removeStorage(STORAGE_KEYS.overview);
    removeStorage(STORAGE_KEYS.rightDock);
    removeStorage(STORAGE_KEYS.composer);
    removeStorage(STORAGE_KEYS.preview);
    removeStorage(STORAGE_KEYS.previewDock);
    removeStorage(STORAGE_KEYS.pty);
    Object.keys(CSS_VARS).forEach(key => removeCssVar(CSS_VARS[key]));
  }

  const api = { init, resetAll, clampAll };
  win.TailAIPanelResizers = api;

  function autoInit() {
    try { init(); } catch (_) {}
  }

  // 自动幂等初始化：DOM 就绪后挂载，重复调用 init 不会重复插入手柄或监听。
  if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', autoInit, { once: true });
  } else {
    autoInit();
  }
})();
