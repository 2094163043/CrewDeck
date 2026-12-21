/*!
 * TailAI Composer Enhancements — 输入区增强模块（独立自包含，无外部依赖）
 *
 * 能力一览：
 *   1) openImageAnnotator(file, onSave)：发图前原位圈画标注，支持矩形/箭头/画笔/序号圆标、
 *      四色切换、撤销（Undo / Ctrl+Z）、清空与取消，保存导出新 PNG File 回调 onSave(newFile)；
 *   2) handleLargePaste / expandPastedAttachment：32KiB 以上大文本粘贴自动折叠为 txt 附件，
 *      可一键还原回输入框光标处；
 *   3) Prompt Stash 草稿暂存箱：文本/引用落 sessionStorage，附件存内存 Map，
 *      支持压栈、无损交换恢复、删除、清空与紧凑浮层管理；
 *      另提供 mountStashInlineBar：输入区右上角单色线性微图标簇，按内容/草稿数自动显隐。
 *   4) install(hooks)：统一挂载入口，幂等可重复调用，无外部 hooks 也不报错。
 *
 * 实现约束：复用站点 CSS 变量（--bg/--surface/--ink/--accent/--err/--border）适配明暗主题；
 * 动效仅用 transform/opacity 并尊重 prefers-reduced-motion；不使用毛玻璃背景滤镜，
 * 不使用原生下拉框控件；画布启用 touch-action:none 以统一鼠标与触屏 PointerEvents。
 */
(function (global) {
  'use strict';

  /* ---------------- 常量与内部状态 ---------------- */
  const STYLE_ID = 'tailai-composer-enh-style';                 // 自注入样式节点 id
  const TOAST_ID = 'tailai-composer-toast';                     // 全局轻提示节点 id
  const POP_ID = 'tailai-stash-popover';                        // 草稿栈浮层节点 id
  const MASK_ID = 'tailai-composer-annot-mask';                 // 标注器遮罩节点 id
  const LARGE_PASTE_BYTES = 32768;                              // 大文本折叠阈值：32KiB
  const STORAGE_KEY = 'tailai_prompt_stash_v1';                 // 暂存箱 sessionStorage 键
  const MAX_STASHES = 20;                                       // 暂存箱容量上限
  const COLORS = ['#e5484d', '#f7b955', '#46a758', '#3e8fdd'];  // 标注四色：红/黄/绿/蓝
  const ANNOT_TOOLS = [['rect', '矩形'], ['arrow', '箭头'], ['pen', '画笔'], ['badge', '序号']];

  const stashFileMap = new Map();   // 暂存附件内存仓：entryId -> files[]（不落盘）
  let toastTimer = null;            // 轻提示隐藏定时器
  let activeAnnotator = null;       // 当前打开的标注器实例
  let installed = false;            // install 幂等标记

  /* ---------------- 样式自注入（幂等） ---------------- */
  function injectStyle() {
    if (typeof document === 'undefined') return null;
    let el = document.getElementById(STYLE_ID);
    if (el) return el;
    el = document.createElement('style');
    el.id = STYLE_ID;
    // 颜色全部取自站点 CSS 变量并带兜底值，天然适配明暗主题；过渡只含 opacity/transform
    el.textContent = [
      '#' + MASK_ID + '{position:fixed;inset:0;z-index:99990;background:rgba(15,18,25,.55);display:flex;align-items:center;justify-content:center;opacity:0;transition:opacity .18s ease}',
      '#' + MASK_ID + '.tailai-open{opacity:1}',
      '.tailai-annot-dialog{background:var(--surface,#fff);color:var(--ink,#1f2328);border:1px solid var(--border,#d8dde6);border-radius:10px;box-shadow:0 14px 44px rgba(0,0,0,.3);max-width:min(94vw,880px);max-height:92vh;display:flex;flex-direction:column;overflow:hidden;transform:translateY(10px);transition:transform .18s ease}',
      '#' + MASK_ID + '.tailai-open .tailai-annot-dialog{transform:none}',
      '.tailai-annot-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:8px 10px;border-bottom:1px solid var(--border,#d8dde6)}',
      '.tailai-annot-title{font-size:13px;font-weight:600;margin-right:4px}',
      '.tailai-annot-btn{font-size:12px;padding:4px 10px;border-radius:6px;border:1px solid var(--border,#d8dde6);background:transparent;color:var(--ink,#1f2328);cursor:pointer;transition:opacity .15s ease}',
      '@media (hover: hover) and (pointer: fine){.tailai-annot-btn:hover{border-color:var(--accent,#4c7dff);color:var(--accent,#4c7dff)}}',
      '.tailai-annot-btn.tailai-on{background:var(--accent,#4c7dff);border-color:var(--accent,#4c7dff);color:#fff}',
      '.tailai-annot-swatch{width:18px;height:18px;border-radius:50%;border:2px solid transparent;cursor:pointer;padding:0;transition:transform .15s ease}',
      '.tailai-annot-swatch.tailai-on{border-color:var(--ink,#1f2328);transform:scale(1.15)}',
      '.tailai-annot-space{flex:1}',
      '.tailai-annot-canvas-wrap{padding:10px;overflow:auto;background:var(--bg,#f4f5f7)}',
      '.tailai-annot-canvas{display:block;touch-action:none;cursor:crosshair;border:1px solid var(--border,#d8dde6);border-radius:4px;background:#fff}',
      '#' + POP_ID + '{position:fixed;z-index:99991;width:300px;max-height:60vh;overflow:auto;background:var(--surface,#fff);color:var(--ink,#1f2328);border:1px solid var(--border,#d8dde6);border-radius:8px;box-shadow:0 12px 32px rgba(0,0,0,.24);padding:6px;opacity:0;transform:scale(.97) translateY(-4px);transform-origin:top right;transition:opacity .16s ease,transform .16s ease}',
      '#' + POP_ID + '.tailai-open{opacity:1;transform:none}',
      '.tailai-stash-item{padding:6px 8px;border-radius:6px;transition:background-color .15s ease}',
      '@media (hover: hover) and (pointer: fine){.tailai-stash-item:hover{background:var(--bg,#f4f5f7)}}',
      '.tailai-stash-meta{font-size:11px;opacity:.65}',
      '.tailai-stash-text{font-size:12px;margin:3px 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.tailai-stash-ops{display:flex;gap:6px}',
      '.tailai-stash-btn{font-size:11px;padding:2px 10px;border-radius:5px;border:1px solid var(--border,#d8dde6);background:transparent;color:var(--ink,#1f2328);cursor:pointer;transition:opacity .15s ease}',
      '.tailai-stash-btn.tailai-danger{color:var(--err,#d64545)}',
      // 空态：单色线性图标 + 精简提示文案，纵向居中
      '.tailai-stash-empty{display:flex;flex-direction:column;align-items:center;gap:6px;padding:16px 10px;font-size:12px;text-align:center;opacity:.6;color:var(--ink,#1f2328)}',
      '.tailai-stash-empty svg{opacity:.5}',
      // 输入区右上角内联微图标簇：不占独立一行，不撑高输入区
      '.tailai-stash-bar.is-inline-icons{display:flex;align-items:center;gap:2px;flex:none;margin-top:2px;padding:2px;border-radius:8px}',
      '.tailai-stash-bar.is-inline-icons[hidden]{display:none}',
      '.tailai-stash-icon-btn{position:relative;display:flex;align-items:center;justify-content:center;width:28px;height:28px;border:0;border-radius:8px;background:transparent;color:var(--ink-3,var(--ink,#1f2328));cursor:pointer;opacity:.6;transition:opacity .15s ease,transform .15s ease,background-color .15s ease}',
      '@media (hover: hover) and (pointer: fine){.tailai-stash-icon-btn:hover{opacity:1;background:var(--hover,var(--bg,#f4f5f7))}}',
      '.tailai-stash-icon-btn:active{transform:scale(.94)}',
      '.tailai-stash-icon-btn[hidden]{display:none}',
      '.tailai-stash-icon-btn svg{display:block}',
      '.tailai-stash-badge{position:absolute;top:1px;right:0;min-width:14px;height:14px;padding:0 3px;border-radius:7px;background:var(--accent,#4c7dff);color:#fff;font-size:10px;font-weight:600;line-height:14px;text-align:center;pointer-events:none}',
      '.tailai-stash-badge[hidden]{display:none}',
      // 手机端单行输入框不展示内联暂存微图标簇，改由底部「+」抽屉提供暂存/恢复入口，避免挤占输入宽度。
      '@media (max-width:640px){.tailai-stash-bar.is-inline-icons,#composerStashBar{display:none!important}}',
      '#' + TOAST_ID + '{position:fixed;left:50%;bottom:30px;z-index:99999;background:var(--ink,#2c333d);color:var(--bg,#fff);padding:7px 16px;border-radius:18px;font-size:12px;opacity:0;pointer-events:none;transform:translate(-50%,10px);transition:opacity .22s ease,transform .22s ease}',
      '#' + TOAST_ID + '.tailai-toast-show{opacity:1;transform:translate(-50%,0)}',
      // 无障碍：偏好减少动效时关闭全部过渡
      '@media (prefers-reduced-motion:reduce){#' + MASK_ID + ',.tailai-annot-dialog,#' + POP_ID + ',#' + TOAST_ID + ',.tailai-annot-btn,.tailai-annot-swatch,.tailai-stash-item,.tailai-stash-btn,.tailai-stash-bar.is-inline-icons,.tailai-stash-icon-btn{transition:none!important}}'
    ].join('\n');
    document.head.appendChild(el);
    return el;
  }

  /* ---------------- 通用小工具 ---------------- */
  // 简易 DOM 工厂：建元素、挂类名与文本、可选挂到父节点
  function h(tag, cls, txt, parent) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (txt != null) el.textContent = txt;
    if (parent) parent.appendChild(el);
    return el;
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  // paste-YYYYMMDD-HHMMSS 形式的文件名时间戳
  function formatStamp(d) {
    return '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) +
      '-' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
  }

  // 浮层里的短时间显示 MM-DD HH:mm
  function fmtTime(ts) {
    const d = new Date(ts || Date.now());
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  // 全局轻提示：复用同一节点，2.4s 自动淡出
  function showToast(msg) {
    if (typeof document === 'undefined') return;
    let el = document.getElementById(TOAST_ID);
    if (!el) {
      el = h('div'); el.id = TOAST_ID;
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('tailai-toast-show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('tailai-toast-show'); }, 2400);
  }

  /* ---------------- 纯工具函数（导出供单测） ---------------- */

  // UTF-8 字节长度：优先 TextEncoder，老环境兜底手写计算
  function utf8ByteLength(str) {
    if (typeof str !== 'string') return 0;
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str).length;
    let n = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c >= 0xD800 && c <= 0xDBFF && i + 1 < str.length &&
          str.charCodeAt(i + 1) >= 0xDC00 && str.charCodeAt(i + 1) <= 0xDFFF) { n += 4; i++; continue; }
      n += c < 0x80 ? 1 : (c < 0x800 ? 2 : 3);
    }
    return n;
  }

  // 由线段起止点计算箭头两翼坐标（翼点距箭尖 size，向后掠 0.85π）
  function computeArrowHead(x1, y1, x2, y2, size) {
    const ang = Math.atan2(y2 - y1, x2 - x1), back = Math.PI * 0.85;
    return {
      ax: x2 + Math.cos(ang + back) * size, ay: y2 + Math.sin(ang + back) * size,
      bx: x2 + Math.cos(ang - back) * size, by: y2 + Math.sin(ang - back) * size,
    };
  }

  // 任意拖拽方向归一化为「左上角 + 宽高」
  function normalizeRect(x1, y1, x2, y2) {
    return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
  }

  // 下一个序号圆标编号：现有 badge 最大编号 + 1
  function nextBadgeNumber(shapes) {
    let max = 0;
    (shapes || []).forEach(function (s) {
      if (s && s.tool === 'badge' && typeof s.num === 'number' && s.num > max) max = s.num;
    });
    return max + 1;
  }

  /* ---------------- 大文本粘贴折叠 ---------------- */

  // 剪贴板是否带图片文件（有图则放行，走正常贴图流程）
  function clipboardHasImage(cd) {
    try {
      const files = cd && cd.files, items = cd && cd.items;
      for (let i = 0; files && i < files.length; i++) {
        if (files[i] && typeof files[i].type === 'string' && files[i].type.indexOf('image/') === 0) return true;
      }
      for (let i = 0; items && i < items.length; i++) {
        if (items[i] && items[i].kind === 'file' && typeof items[i].type === 'string' &&
            items[i].type.indexOf('image/') === 0) return true;
      }
    } catch (e) { /* 异常环境忽略 */ }
    return false;
  }

  /**
   * 拦截超大纯文本粘贴并折叠为 txt 附件。
   * 命中条件：剪贴板无图片文件、纯文本 UTF-8 字节 >= 32KiB、未按 Shift 强制原位粘贴。
   * 返回 true 表示已拦截（阻止默认粘贴并入队附件）。
   */
  function handleLargePaste(event, callbacks) {
    if (!event || !event.clipboardData || typeof event.clipboardData.getData !== 'function') return false;
    if (clipboardHasImage(event.clipboardData)) return false;
    const text = event.clipboardData.getData('text/plain') || '';
    if (!text || utf8ByteLength(text) < LARGE_PASTE_BYTES) return false;
    if (event.shiftKey) return false; // Shift 强制原位粘贴：放行
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const name = 'paste-' + formatStamp(new Date()) + '.txt';
    let file;
    try {
      file = new File([text], name, { type: 'text/plain' });
    } catch (e) {
      file = { name: name, type: 'text/plain' }; // 极老环境兜底：手造类 File 对象
    }
    file.__tailaiLargePasteText = text; // 原文挂在附件上，供后续还原
    const cb = callbacks || {};
    if (typeof cb.queueFiles === 'function') cb.queueFiles([file]);
    showToast('大段文本已折叠为附件 ' + name);
    return true;
  }

  // 把折叠附件的大文本还原回输入框光标处，并移除该附件
  function expandPastedAttachment(file, textarea, removeCb) {
    if (!file || typeof file.__tailaiLargePasteText !== 'string') return false;
    if (!textarea || typeof textarea.value !== 'string') return false;
    const text = file.__tailaiLargePasteText;
    const start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : textarea.value.length;
    const end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : start;
    textarea.value = textarea.value.slice(0, start) + text + textarea.value.slice(end);
    const caret = start + text.length;
    try { textarea.setSelectionRange(caret, caret); } catch (e) { /* 只读输入框忽略 */ }
    try { textarea.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) { /* 无 Event 构造器忽略 */ }
    if (typeof removeCb === 'function') removeCb(file);
    return true;
  }

  /* ---------------- 草稿暂存箱 Prompt Stash ---------------- */

  function readStore() {
    try {
      const raw = typeof sessionStorage !== 'undefined' && sessionStorage ? sessionStorage.getItem(STORAGE_KEY) : null;
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function writeStore(list) {
    try {
      if (typeof sessionStorage !== 'undefined' && sessionStorage) {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(list));
      }
    } catch (e) { /* 隐私模式等场景静默降级 */ }
  }

  // 超出上限时丢弃最旧条目，并同步回收其内存附件
  function trimStashes(list) {
    if (list.length <= MAX_STASHES) return list;
    list.slice(0, list.length - MAX_STASHES).forEach(function (it) { stashFileMap.delete(it && it.id); });
    return list.slice(list.length - MAX_STASHES);
  }

  function newStashId() { return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

  // 给条目附上内存附件引用（拷贝数组，不拷贝文件对象本身）
  function withFiles(entry) {
    if (!entry) return entry;
    return Object.assign({}, entry, { files: (stashFileMap.get(entry.id) || []).slice() });
  }

  // 暂存草稿：text/quotes 落 sessionStorage，files 只存内存 Map；返回新条目
  function stashDraft(opt) {
    const o = opt || {};
    const entry = {
      id: newStashId(), scopeKey: o.scopeKey == null ? 'default' : o.scopeKey,
      text: typeof o.text === 'string' ? o.text : '', quotes: Array.isArray(o.quotes) ? o.quotes : [],
      ts: Date.now(),
    };
    stashFileMap.set(entry.id, Array.isArray(o.files) ? o.files.slice() : []);
    writeStore(trimStashes(readStore().concat([entry])));
    return withFiles(entry);
  }

  // 列出暂存项；不传 scopeKey 时返回全部（数组尾部为最新）
  function listStashes(scopeKey) {
    const list = readStore();
    const hit = scopeKey == null ? list : list.filter(function (it) { return it && it.scopeKey === scopeKey; });
    return hit.map(withFiles);
  }

  function removeStash(id) {
    stashFileMap.delete(id);
    writeStore(readStore().filter(function (it) { return it && it.id !== id; }));
  }

  function clearStashes() { stashFileMap.clear(); writeStore([]); }

  /**
   * 恢复暂存项。若 currentDraft 非空，先把它无损压回栈顶避免丢字。
   * 返回被恢复条目（含内存 files），附件交还调用方；找不到返回 null。
   */
  function popStash(id, currentDraft) {
    const list = readStore();
    const entry = list.find(function (it) { return it && it.id === id; });
    if (!entry) return null;
    const rest = list.filter(function (it) { return it && it.id !== id; });
    if (typeof currentDraft === 'string' && currentDraft.length > 0) {
      // 当前草稿作为新条目压回栈顶（数组尾部即最新）
      const back = { id: newStashId(), scopeKey: entry.scopeKey, text: currentDraft, quotes: [], ts: Date.now() };
      stashFileMap.set(back.id, []);
      writeStore(trimStashes(rest.concat([back])));
    } else {
      writeStore(rest);
    }
    const out = withFiles(entry);
    stashFileMap.delete(id);
    return out;
  }

  /* ---------------- 草稿栈浮层 ---------------- */

  // 取文本首行作摘要（超长截断）
  function firstLine(s) {
    const line = String(s == null ? '' : s).split('\n', 1)[0].trim();
    return line.length > 60 ? line.slice(0, 60) + '…' : line;
  }

  // 草稿栈空态的单色线性托盘图标
  const STASH_EMPTY_ICON = '<svg viewBox="0 0 24 24" width="26" height="26" stroke="currentColor" fill="none" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 11h4l2 3h4l2-3h4"/><path d="M5.5 11 7 5.5A1.5 1.5 0 0 1 8.4 4.5h7.2a1.5 1.5 0 0 1 1.4 1L18.5 11v6a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-6Z"/></svg>';

  // 视口尺寸：优先 visualViewport（软键盘/缩放场景更准），回退 innerWidth/innerHeight
  function viewportSize() {
    const vv = typeof window !== 'undefined' && window.visualViewport;
    if (vv && typeof vv.width === 'number' && typeof vv.height === 'number' && vv.width > 0) {
      return { w: vv.width, h: vv.height };
    }
    return {
      w: (typeof window !== 'undefined' && window.innerWidth) || 1024,
      h: (typeof window !== 'undefined' && window.innerHeight) || 768,
    };
  }

  // 取锚点矩形：锚点不可见（rect 为 0 / 飞出视口）时回退 .composer-island，再不行用视口安全居中偏下
  function anchorRectFor(anchorEl, vp) {
    let r = null;
    try { r = anchorEl.getBoundingClientRect(); } catch (e) { r = null; }
    const usable = r && (r.width > 0 || r.height > 0) && r.bottom > 0 && r.top < vp.h;
    if (usable) return r;
    const island = typeof document !== 'undefined' && document.querySelector ? document.querySelector('.composer-island') : null;
    if (island) {
      try { r = island.getBoundingClientRect(); } catch (e) { r = null; }
      if (r && (r.width > 0 || r.height > 0) && r.bottom > 0 && r.top < vp.h) return r;
    }
    // 视口安全居中偏下：绝不落到 (8,8) 或页面左下角
    const cy = Math.round(vp.h * 0.45);
    return { top: cy, bottom: cy, left: vp.w / 2, right: vp.w / 2, width: 0, height: 0 };
  }

  /**
   * 在 anchorEl 附近展开紧凑草稿栈浮层：时间、首行摘要、附件/引用数、恢复与删除按钮。
   * opts: { scopeKey, getCurrentDraft(), onRestore(entry), onDelete(entry) }
   * 再次点击同一锚点 = 关闭；点击浮层外部或按 Esc 也会关闭。
   * 定位：优先弹出在锚点正上方，空间不足翻转至下方；水平右对齐锚点并严格夹取在视口内。
   */
  function renderStashPopover(anchorEl, opts) {
    injectStyle();
    if (typeof document === 'undefined' || !anchorEl) return null;
    const o = opts || {};
    const prev = document.getElementById(POP_ID);
    if (prev && prev.__tailaiClose) {
      const same = prev.__tailaiAnchor === anchorEl;
      prev.__tailaiClose();
      if (same) return null;
    }
    const pop = h('div'); pop.id = POP_ID; pop.__tailaiAnchor = anchorEl;
    function close() {
      document.removeEventListener('pointerdown', onDocDown, true);
      document.removeEventListener('keydown', onKey, true);
      if (pop.parentNode) pop.parentNode.removeChild(pop);
    }
    pop.__tailaiClose = close;
    function onDocDown(e) { if (!pop.contains(e.target) && !anchorEl.contains(e.target)) close(); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    function renderList() {
      // 删除条目会重建列表，保留浮层当前阅读位置，避免浏览器把滚动重置到顶部。
      const prevScrollTop = pop.scrollTop;
      pop.innerHTML = '';
      const list = listStashes(o.scopeKey).reverse(); // 最新在上
      if (!list.length) {
        const empty = h('div', 'tailai-stash-empty', null, pop);
        empty.innerHTML = STASH_EMPTY_ICON;
        h('span', null, '暂无暂存草稿', empty);
        pop.scrollTop = prevScrollTop;
        return;
      }
      list.forEach(function (it) {
        const item = h('div', 'tailai-stash-item', null, pop);
        const brief = firstLine(it.text) || '（空草稿）';
        h('div', 'tailai-stash-meta',
          fmtTime(it.ts) + ' · 引用 ' + (it.quotes || []).length + ' · 附件 ' + (it.files || []).length, item);
        const t = h('div', 'tailai-stash-text', brief, item);
        t.title = brief;
        const ops = h('div', 'tailai-stash-ops', null, item);
        const restore = h('button', 'tailai-stash-btn', '恢复', ops);
        restore.type = 'button';
        restore.addEventListener('click', function () {
          const entry = popStash(it.id, typeof o.getCurrentDraft === 'function' ? o.getCurrentDraft() : '');
          close();
          if (typeof o.onRestore === 'function') o.onRestore(entry);
        });
        const del = h('button', 'tailai-stash-btn tailai-danger', '删除', ops);
        del.type = 'button';
        del.addEventListener('click', function () {
          removeStash(it.id); renderList();
          if (typeof o.onDelete === 'function') o.onDelete(it);
        });
      });
      pop.scrollTop = prevScrollTop;
    }
    renderList();
    document.body.appendChild(pop);
    // 定位：基于触发锚点与可视区域上下翻转夹取，浮层绝不越界、不遮挡侧栏/底栏
    const vp = viewportSize();
    const anchor = anchorRectFor(anchorEl, vp);
    const pw = pop.offsetWidth || 300;
    const ph = pop.offsetHeight || 80;
    // 水平：优先右对齐锚点，严格夹取在 [12, vw - popW - 12]
    const maxLeft = Math.max(12, vp.w - pw - 12);
    const left = Math.min(Math.max(12, anchor.right - pw), maxLeft);
    // 垂直：优先弹出在锚点正上方，上方空间不足再翻转至下方
    const above = (anchor.top - ph - 8) >= 12;
    const maxTop = Math.max(12, vp.h - ph - 12);
    const top = Math.min(Math.max(12, above ? (anchor.top - ph - 8) : (anchor.bottom + 8)), maxTop);
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
    // 展开动画起点跟随弹出方向：上方弹出从底部生长，下方弹出从顶部生长
    pop.style.transformOrigin = above ? 'bottom right' : 'top right';
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(function () { pop.classList.add('tailai-open'); });
    } else {
      pop.classList.add('tailai-open');
    }
    document.addEventListener('pointerdown', onDocDown, true);
    document.addEventListener('keydown', onKey, true);
    return pop;
  }

  /* ---------------- 图片圈画标注器 ---------------- */

  function closeAnnotator() {
    if (activeAnnotator) {
      const cur = activeAnnotator;
      activeAnnotator = null;
      try { cur.close(); } catch (e) { /* 忽略 */ }
    }
  }

  /**
   * 打开图片标注弹窗：DPR 适配画布，四种工具 + 四色，撤销/清空/取消/保存。
   * 保存时导出标注后的 PNG 并回调 onSave(newFile)；取消则不回调。
   */
  function openImageAnnotator(file, onSave) {
    injectStyle();
    if (typeof document === 'undefined' || !file) return null;
    closeAnnotator(); // 防止重复打开

    const mask = h('div'); mask.id = MASK_ID;
    const dialog = h('div', 'tailai-annot-dialog', null, mask);
    const bar = h('div', 'tailai-annot-bar', null, dialog);
    const canvas = h('canvas', 'tailai-annot-canvas', null, h('div', 'tailai-annot-canvas-wrap', null, dialog));
    const state = { tool: 'rect', color: COLORS[0], shapes: [], drawing: null };
    const ctx = canvas.getContext ? canvas.getContext('2d') : null;

    function mkBtn(text, tip, onClick) {
      const b = h('button', 'tailai-annot-btn', text);
      b.type = 'button';
      if (tip) b.title = tip;
      b.addEventListener('click', onClick);
      return b;
    }

    // 标题 + 工具切换（矩形/箭头/画笔/序号）+ 颜色切换
    h('span', 'tailai-annot-title', '图片标注', bar);
    const toolBtns = {}, colorBtns = [];
    ANNOT_TOOLS.forEach(function (def) {
      const b = mkBtn(def[1], def[1] + '工具', function () { state.tool = def[0]; refreshActive(); });
      b.__tool = def[0]; toolBtns[def[0]] = b; bar.appendChild(b);
    });
    COLORS.forEach(function (c) {
      const b = h('button', 'tailai-annot-swatch', null, bar);
      b.type = 'button'; b.title = '颜色 ' + c; b.style.background = c; b.__color = c;
      b.addEventListener('click', function () { state.color = c; refreshActive(); });
      colorBtns.push(b);
    });
    function refreshActive() {
      Object.keys(toolBtns).forEach(function (k) { toolBtns[k].classList.toggle('tailai-on', k === state.tool); });
      colorBtns.forEach(function (b) { b.classList.toggle('tailai-on', b.__color === state.color); });
    }
    h('span', 'tailai-annot-space', null, bar);
    bar.appendChild(mkBtn('撤销', 'Undo / Ctrl+Z', function () { state.shapes.pop(); redraw(); }));
    bar.appendChild(mkBtn('清空', '清空全部标注', function () { state.shapes.length = 0; redraw(); }));
    bar.appendChild(mkBtn('取消', '放弃标注并关闭', function () { close(); }));
    bar.appendChild(mkBtn('保存', '导出标注后的 PNG', function () { save(); }));

    let img = null, imgLoaded = false, dispW = 0, dispH = 0, objectUrl = null;

    // 载入图片：优先 ObjectURL，缺省回退 FileReader dataURL
    function loadImage() {
      img = new Image();
      img.onload = function () { imgLoaded = true; setupCanvas(); };
      img.onerror = function () { showToast('图片加载失败'); close(); };
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        objectUrl = URL.createObjectURL(file);
        img.src = objectUrl;
      } else if (typeof FileReader !== 'undefined') {
        const fr = new FileReader();
        fr.onload = function () { img.src = fr.result; };
        fr.readAsDataURL(file);
      } else {
        showToast('当前环境不支持读取图片');
        close();
      }
    }

    // 按窗口与原图尺寸算展示尺寸；画布物理像素按 DPR 放大保证高分屏清晰
    function setupCanvas() {
      const dpr = Math.max(1, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
      const vw = (typeof window !== 'undefined' && window.innerWidth) || 1024;
      const vh = (typeof window !== 'undefined' && window.innerHeight) || 768;
      const scale = Math.min(1, (vw * 0.86 - 28) / img.naturalWidth, (vh * 0.62) / img.naturalHeight);
      dispW = Math.max(1, Math.round(img.naturalWidth * scale));
      dispH = Math.max(1, Math.round(img.naturalHeight * scale));
      canvas.width = Math.round(dispW * dpr);
      canvas.height = Math.round(dispH * dpr);
      canvas.style.width = dispW + 'px';
      canvas.style.height = dispH + 'px';
      if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      redraw();
    }

    // 重绘：底图 + 已提交标注 + 进行中的标注
    function redraw() {
      if (!ctx || !imgLoaded) return;
      ctx.clearRect(0, 0, dispW, dispH);
      ctx.drawImage(img, 0, 0, dispW, dispH);
      state.shapes.forEach(drawShape);
      if (state.drawing) drawShape(state.drawing);
    }

    function drawShape(s) {
      if (!ctx) return;
      ctx.save();
      ctx.strokeStyle = ctx.fillStyle = s.color;
      ctx.lineWidth = 2.5; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      if (s.tool === 'rect') {
        ctx.strokeRect(s.x, s.y, s.w, s.h);
      } else if (s.tool === 'arrow') {
        ctx.beginPath(); ctx.moveTo(s.x1, s.y1); ctx.lineTo(s.x2, s.y2); ctx.stroke();
        const p = computeArrowHead(s.x1, s.y1, s.x2, s.y2, 12);
        ctx.beginPath(); ctx.moveTo(s.x2, s.y2); ctx.lineTo(p.ax, p.ay); ctx.lineTo(p.bx, p.by);
        ctx.closePath(); ctx.fill();
      } else if (s.tool === 'pen') {
        if (s.pts.length > 1) {
          ctx.lineWidth = 3;
          ctx.beginPath(); ctx.moveTo(s.pts[0].x, s.pts[0].y);
          for (let i = 1; i < s.pts.length; i++) ctx.lineTo(s.pts[i].x, s.pts[i].y);
          ctx.stroke();
        }
      } else if (s.tool === 'badge') {
        ctx.beginPath(); ctx.arc(s.x, s.y, 11, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#fff'; ctx.font = 'bold 13px sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(String(s.num), s.x, s.y + 1);
      }
      ctx.restore();
    }

    // 指针事件坐标换算为画布展示坐标
    function posOf(e) {
      const r = canvas.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    }

    // PointerEvents 统一鼠标与触屏（画布已设 touch-action:none 防滚动干扰）
    canvas.addEventListener('pointerdown', function (e) {
      if (!imgLoaded) return;
      e.preventDefault();
      if (canvas.setPointerCapture) { try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ } }
      const pt = posOf(e);
      if (state.tool === 'badge') {
        // 序号圆标：落点即完成，编号自动递增
        state.shapes.push({ tool: 'badge', color: state.color, x: pt.x, y: pt.y, num: nextBadgeNumber(state.shapes) });
        redraw();
        return;
      }
      state.drawing = state.tool === 'pen'
        ? { tool: 'pen', color: state.color, pts: [pt] }
        : { tool: state.tool, color: state.color, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y };
    });

    canvas.addEventListener('pointermove', function (e) {
      const d = state.drawing;
      if (!d) return;
      e.preventDefault();
      const pt = posOf(e);
      if (d.tool === 'pen') d.pts.push(pt); else { d.x2 = pt.x; d.y2 = pt.y; }
      redraw();
    });

    function finishStroke() {
      const d = state.drawing;
      if (!d) return;
      state.drawing = null;
      if (d.tool === 'pen') {
        if (d.pts.length > 1) state.shapes.push(d);
      } else if (d.tool === 'rect') {
        const n = normalizeRect(d.x1, d.y1, d.x2, d.y2);
        if (n.w > 2 && n.h > 2) state.shapes.push({ tool: 'rect', color: d.color, x: n.x, y: n.y, w: n.w, h: n.h });
      } else if (d.tool === 'arrow') {
        if (Math.hypot(d.x2 - d.x1, d.y2 - d.y1) > 6) state.shapes.push(d); // 位移过小视作误触
      }
      redraw();
    }

    canvas.addEventListener('pointerup', finishStroke);
    canvas.addEventListener('pointercancel', function () { state.drawing = null; redraw(); });

    // 快捷键：Esc 取消；Undo 键或 Ctrl/Cmd+Z 撤销
    function onKey(e) {
      if (e.key === 'Escape') close();
      else if (e.key === 'Undo' || ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'z' || e.key === 'Z'))) {
        e.preventDefault(); state.shapes.pop(); redraw();
      }
    }
    document.addEventListener('keydown', onKey, true);
    mask.addEventListener('pointerdown', function (e) { if (e.target === mask) close(); });

    function close() {
      document.removeEventListener('keydown', onKey, true);
      if (objectUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
        try { URL.revokeObjectURL(objectUrl); } catch (e) { /* 忽略 */ }
      }
      if (mask.parentNode) mask.parentNode.removeChild(mask);
    }

    // 导出：画布物理像素已含 DPR 分辨率，直接 toBlob 导出 PNG
    function save() {
      if (!imgLoaded) return;
      if (!canvas.toBlob) { showToast('当前环境不支持导出 PNG'); return; }
      canvas.toBlob(function (blob) {
        if (!blob) { showToast('导出失败'); return; }
        const base = String(file.name || 'image').replace(/\.[^.]+$/, '');
        let newFile;
        try { newFile = new File([blob], base + '-annotated.png', { type: 'image/png' }); }
        catch (e) { newFile = blob; } // 兜底：直接回传 Blob
        close();
        if (typeof onSave === 'function') onSave(newFile);
      }, 'image/png');
    }

    document.body.appendChild(mask);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(function () { mask.classList.add('tailai-open'); });
    } else {
      mask.classList.add('tailai-open');
    }
    activeAnnotator = { close: close };
    loadImage();
    return mask;
  }

  /* ---------------- 草稿暂存内联微图标簇 ---------------- */

  const STASH_BAR_ID = 'composerStashBar'; // 图标簇容器 id（复用旧挂载点，便于外部查询）

  // 单色线性 SVG 图标：暂存（书签存入）与草稿栈（堆叠层），currentColor 描边自适应明暗主题
  const STASH_INLINE_ICONS = {
    stash: '<svg viewBox="0 0 24 24" width="17" height="17" stroke="currentColor" fill="none" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.5 4h-11A1.5 1.5 0 0 0 5 5.5v13l7-4.5 7 4.5v-13A1.5 1.5 0 0 0 17.5 4Z"/><path d="M9 8.5h6"/></svg>',
    stack: '<svg viewBox="0 0 24 24" width="17" height="17" stroke="currentColor" fill="none" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3.5 13 8.5 4.7L20.5 13"/></svg>',
  };

  /**
   * 幂等挂载输入区右上角的紧凑「暂存 / 草稿栈」微图标簇（.tailai-stash-bar.is-inline-icons）：
   *   - 「暂存」28x28 线框书签图标，仅在输入框有非空文本或附件时显示；
   *   - 「草稿栈」28x28 线框堆叠图标 + 数字角标，仅在当前作用域草稿数 > 0 时显示；
   *   - 两者皆不可见时整组隐藏，让空闲输入框保持零噪音干净留白；
   *   - 监听输入框 input/change（120ms 防抖）实时同步显隐，附件变化由外部再调本函数触发 sync。
   * hooks: { getTextarea(), hasContent(), getCount(), onStash(), onOpenStack(anchorBtn) }
   */
  function mountStashInlineBar(hooks) {
    injectStyle();
    if (typeof document === 'undefined') return null;
    const hk = hooks || {};
    const row = document.querySelector('.composer-text-row');
    if (!row) return null;
    let bar = document.getElementById(STASH_BAR_ID);
    if (!bar) {
      bar = h('div', 'tailai-stash-bar is-inline-icons');
      bar.id = STASH_BAR_ID;
      bar.hidden = true;
      // 「暂存」按钮：仅在有内容时显示
      const stashBtn = h('button', 'tailai-stash-icon-btn', null, bar);
      stashBtn.type = 'button';
      stashBtn.title = '暂存当前草稿';
      stashBtn.setAttribute('aria-label', '暂存当前草稿');
      stashBtn.innerHTML = STASH_INLINE_ICONS.stash;
      stashBtn.addEventListener('click', function () { if (typeof hk.onStash === 'function') hk.onStash(); });
      // 「草稿栈」按钮：仅在草稿数 > 0 时显示，角标实时跟数
      const stackBtn = h('button', 'tailai-stash-icon-btn', null, bar);
      stackBtn.type = 'button';
      stackBtn.title = '打开草稿栈';
      stackBtn.setAttribute('aria-label', '打开草稿栈');
      stackBtn.innerHTML = STASH_INLINE_ICONS.stack;
      const badge = h('span', 'tailai-stash-badge', null, stackBtn);
      badge.hidden = true;
      stackBtn.addEventListener('click', function () { if (typeof hk.onOpenStack === 'function') hk.onOpenStack(stackBtn); });
      // 挂到 .composer-text-row 右上侧、#clearDraftText 之后，不撑高输入区
      const clearBtn = row.querySelector('#clearDraftText');
      if (clearBtn && clearBtn.parentNode === row) row.insertBefore(bar, clearBtn.nextSibling);
      else row.appendChild(bar);
      // 输入变化防抖同步显隐：不阻塞主线程，幂等触发
      let syncTimer = null;
      const scheduleSync = function () {
        if (syncTimer) return;
        syncTimer = setTimeout(function () { syncTimer = null; try { sync(); } catch (e) { /* 显隐同步失败静默 */ } }, 120);
      };
      const ta = typeof hk.getTextarea === 'function' ? hk.getTextarea() : row.querySelector('textarea');
      if (ta && typeof ta.addEventListener === 'function') {
        ta.addEventListener('input', scheduleSync);
        ta.addEventListener('change', scheduleSync);
      }
      bar.__tailaiScheduleSync = scheduleSync;
    }
    // 按当前内容与草稿数同步显隐（幂等可重复调用）
    function sync() {
      const hasContent = typeof hk.hasContent === 'function' ? Boolean(hk.hasContent()) : false;
      const count = typeof hk.getCount === 'function' ? Math.max(0, Number(hk.getCount()) || 0) : 0;
      const stashBtn = bar.children[0], stackBtn = bar.children[1];
      if (stashBtn) stashBtn.hidden = !hasContent;
      const badge = bar.querySelector('.tailai-stash-badge');
      if (badge) { badge.textContent = String(count); badge.hidden = !count; }
      if (stackBtn) stackBtn.hidden = !count;
      bar.hidden = !(hasContent || count > 0);
    }
    bar.__tailaiSyncStash = sync;
    sync();
    return bar;
  }

  /* ---------------- 统一挂载 ---------------- */

  /**
   * 统一挂载入口：注入样式并按需绑定外部 hooks。幂等可安全重复调用；
   * 无外部 hooks 时只注入样式，不做任何绑定也不报错。
   * hooks 可选字段：getTextarea() 输入框元素；queueFiles(fs) 附件入队；
   *   getStashAnchor() 暂存按钮；getScopeKey() 会话作用域；
   *   getCurrentDraft() 当前草稿文本（恢复时无损压回栈顶）；onRestore(entry) 恢复回调。
   */
  function install(hooks) {
    injectStyle();
    if (installed) return api; // 幂等：重复挂载直接返回
    installed = true;
    try {
      const hks = hooks || {};
      // 自动绑定大文本粘贴拦截
      if (typeof hks.getTextarea === 'function' && typeof hks.queueFiles === 'function') {
        const ta = hks.getTextarea();
        if (ta && typeof ta.addEventListener === 'function') {
          ta.addEventListener('paste', function (e) { handleLargePaste(e, { queueFiles: hks.queueFiles }); });
        }
      }
      // 自动绑定草稿暂存浮层
      if (typeof hks.getStashAnchor === 'function' && typeof hks.getScopeKey === 'function') {
        const btn = hks.getStashAnchor();
        if (btn && typeof btn.addEventListener === 'function') {
          btn.addEventListener('click', function () {
            renderStashPopover(btn, {
              scopeKey: hks.getScopeKey(),
              getCurrentDraft: hks.getCurrentDraft || null,
              onRestore: hks.onRestore || null,
            });
          });
        }
      }
    } catch (e) { /* 缺少外部环境时静默跳过，不阻塞主流程 */ }
    return api;
  }

  /* ---------------- 导出 ---------------- */
  const api = {
    version: '1.0.0',
    LARGE_PASTE_BYTES: LARGE_PASTE_BYTES, STORAGE_KEY: STORAGE_KEY, MAX_STASHES: MAX_STASHES,
    utf8ByteLength: utf8ByteLength, computeArrowHead: computeArrowHead,
    normalizeRect: normalizeRect, nextBadgeNumber: nextBadgeNumber,
    handleLargePaste: handleLargePaste, expandPastedAttachment: expandPastedAttachment,
    openImageAnnotator: openImageAnnotator, closeAnnotator: closeAnnotator,
    stashDraft: stashDraft, listStashes: listStashes, popStash: popStash,
    removeStash: removeStash, clearStashes: clearStashes, renderStashPopover: renderStashPopover,
    mountStashInlineBar: mountStashInlineBar,
    install: install,
  };

  global.TailAIComposerEnhancements = api;
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : this);
