/**
 * 85_diff_annotations.js
 * 改动行内代码批注模块：为 Git 改动审查弹窗与子代理详情抽屉中的统一 diff
 * 提供行号解析、行内批注编辑器、批注汇总与“加入引用 / 立即返工”能力。
 *
 * 1.1.0 新增：
 * - 多行范围批注：Shift+点击起止行，或从「+ / 行号」按下拖动圈选连续区间，
 *   记录 startLine..endLine、lineRangeText（如 L42-L56）与多行代码摘录；
 * - 「全部未提交 / 仅看本轮改动」筛选条挂载器 mountTurnFilterBar。
 *
 * 模块保持独立：既可由构建脚本并入顶层 IIFE（直接复用 state / storeDraft 等），
 * 也可单独加载后通过 window.DiffAnnotations 使用。所有业务入口挂载在
 * window.DiffAnnotations 上，不污染其他全局变量。
 */
(function () {
  'use strict';

  const win = typeof window !== 'undefined' ? window : null;
  if (!win) return;
  const doc = win.document || (typeof document !== 'undefined' ? document : null);
  if (!doc) return;

  const STYLE_ID = 'diff-annotations-style';
  const STORE = new Map();       // scopeKey -> { items, seq }
  const PANES = new WeakMap();   // pane -> 绑定信息
  const REGISTRY = [];           // 已增强面板，供 clearAnnotations 刷新界面
  const FILTER_BARS = new WeakMap(); // 筛选条容器 -> { bar, opts }，保证幂等挂载
  let uidSeed = 0;
  // 范围批注摘录最多保留的行数，避免大范围框选把 prompt 撑爆。
  const MAX_EXCERPT_LINES = 16;

  // ---------- 通用小工具 ----------

  // 本地转义，避免与主包 escapeHtml 的加载顺序耦合。
  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function create(tag, className) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  function closest(node, selector) {
    let current = node;
    while (current && current.nodeType === 1) {
      if (typeof current.matches === 'function' && current.matches(selector)) return current;
      current = current.parentNode;
    }
    return null;
  }

  function within(root, selector) {
    return root && typeof root.querySelectorAll === 'function'
      ? Array.from(root.querySelectorAll(selector))
      : [];
  }

  function removeNode(node) {
    if (node && node.parentNode) node.parentNode.removeChild(node);
  }

  // 读取主包状态：模块被并入 IIFE 时直接取词法 state，否则退回 window.state。
  function getState() {
    try {
      if (typeof state !== 'undefined' && state) return state;
    } catch (_) { /* 独立加载时不存在词法 state */ }
    return win.state || null;
  }

  function getElement(id) {
    return typeof doc.getElementById === 'function' ? doc.getElementById(id) : null;
  }

  function toast(text) {
    try {
      if (typeof showToast === 'function') { showToast(text); return; }
    } catch (_) { /* 忽略 */ }
    if (typeof win.showToast === 'function') { win.showToast(text); return; }
    // 测试或独立页面没有 toast 时不打断流程。
    if (win.console && typeof win.console.log === 'function') win.console.log('[代码批注] ' + text);
  }

  function focusPrompt() {
    const input = getElement('promptInput');
    if (!input) return;
    try {
      if (typeof focusWithoutKeyboard === 'function') { focusWithoutKeyboard(input); return; }
    } catch (_) { /* 忽略 */ }
    if (typeof win.focusWithoutKeyboard === 'function') { win.focusWithoutKeyboard(input); return; }
    if (typeof input.focus === 'function') input.focus();
  }

  function closeReviewSheet() {
    try {
      if (typeof closeSheet === 'function') { closeSheet(); return; }
    } catch (_) { /* 忽略 */ }
    if (typeof win.closeSheet === 'function') win.closeSheet();
  }

  // 依赖存在才执行，避免独立模块在测试或旧页面中抛错。
  function callIfExists(name, args) {
    try {
      if (typeof win[name] === 'function') return win[name].apply(win, args || []);
    } catch (_) { /* 静默降级 */ }
    return undefined;
  }

  // ---------- 作用域与批注存储 ----------

  function scopeOf(pane, opts) {
    if (opts && opts.scopeKey) return String(opts.scopeKey);
    if (pane && pane.dataset && pane.dataset.diffAnnotationScope) return String(pane.dataset.diffAnnotationScope);
    const st = getState();
    const workspace = st && st.workspaceDir ? String(st.workspaceDir) : '';
    const paneName = pane && pane.id ? pane.id : 'diff';
    return 'pane:' + paneName + (workspace ? '|ws:' + workspace : '');
  }

  function bucket(scopeKey) {
    const key = String(scopeKey || 'default');
    let box = STORE.get(key);
    if (!box) {
      box = { items: [], seq: 0 };
      STORE.set(key, box);
    }
    return box;
  }

  function copyItem(item) {
    return {
      id: item.id,
      key: item.key,
      anchorKey: item.anchorKey,
      endKey: item.endKey,
      file: item.file,
      kind: item.kind,
      side: item.side,
      line: item.line,
      oldLine: item.oldLine,
      newLine: item.newLine,
      startLine: item.startLine,
      endLine: item.endLine,
      endOldLine: item.endOldLine,
      endNewLine: item.endNewLine,
      lineRangeText: item.lineRangeText,
      selectedLines: item.selectedLines,
      lineCount: item.lineCount,
      code: item.code,
      hunk: item.hunk,
      comment: item.comment,
      approx: Boolean(item.approx),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt
    };
  }

  // 按作用域读取未发出的批注（返回副本，避免外部直接改动内部存储）。
  function getAnnotations(scopeKey) {
    return bucket(scopeKey).items.map(copyItem);
  }

  // 清空某个作用域的批注，并同步刷新所有绑定了该作用域的面板。
  function clearAnnotations(scopeKey) {
    const key = String(scopeKey || 'default');
    const box = STORE.get(key);
    if (box) box.items.length = 0;
    for (const entry of REGISTRY) {
      if (entry.scopeKey === key) refresh(entry);
    }
  }

  // ---------- Markdown 组装（纯函数） ----------

  function sideLabel(item) {
    if (item.side === 'old' || item.kind === 'del') return '旧行';
    if (item.side === 'context' || item.kind === 'context') return '上下文行';
    return '新行';
  }

  // ---------- 行号范围规范化（纯函数） ----------

  /**
   * 把起止行号规范成 start <= end 的形式。
   * 倒序 Shift+点击（如从 L56 点回 L42）会自动交换；起点非法时返回 null。
   */
  function normalizeLineRange(start, end) {
    let a = Math.round(Number(start) || 0);
    let b = Math.round(Number(end) || 0);
    if (a <= 0) return null;
    if (b <= 0) b = a;
    if (b < a) { const t = a; a = b; b = t; }
    return { start: a, end: b };
  }

  /** 输出「L42」或「L42-L56」形式的行范围标签；非法输入返回空串。 */
  function buildLineRangeText(start, end) {
    const range = normalizeLineRange(start, end);
    if (!range) return '';
    return range.end > range.start
      ? 'L' + range.start + '-L' + range.end
      : 'L' + range.start;
  }

  // 批注条目的起始行号：优先 startLine，兼容旧单行字段。
  function rangeStartOf(item) {
    return item.startLine != null ? item.startLine
      : (item.line != null ? item.line
        : (item.newLine != null ? item.newLine : item.oldLine));
  }

  // 批注条目的范围标签（如 L42-L56 / L42），优先使用保存时的 lineRangeText。
  function rangeTextOf(item) {
    if (!item) return '';
    if (item.lineRangeText) return String(item.lineRangeText);
    return buildLineRangeText(rangeStartOf(item), item.endLine);
  }

  // 范围内行数：优先保存时的 lineCount（按选中行数），否则按行号区间推算。
  function lineCountOf(item) {
    if (item && item.lineCount != null) return Number(item.lineCount) || 0;
    const range = normalizeLineRange(rangeStartOf(item || {}), item && item.endLine);
    return range ? range.end - range.start + 1 : 0;
  }

  // 代码摘录：范围批注优先 selectedLines，单行批注退回 code。
  function excerptOf(item) {
    if (!item) return '';
    if (item.selectedLines != null && String(item.selectedLines) !== '') return String(item.selectedLines);
    return item.code == null ? '' : String(item.code);
  }

  // 机器可读定位：path/to/file.py:L42-L56 或 path/to/file.py:L42。
  function locatorOf(item) {
    const file = String(item && item.file || '').trim();
    const rangeText = rangeTextOf(item);
    if (file && rangeText) return file + ':' + rangeText;
    return file;
  }

  // 是否为多行范围批注（单行批注 endLine 恒为 0 且没有 anchorKey）。
  function isRangeItem(item) {
    return Boolean(item && item.anchorKey && item.endKey && Number(item.endLine) > 0);
  }

  /**
   * 将批注数组格式化为结构清晰的中文代码审查意见。
   * 输出包含文件路径、单行或行号范围（含 file:Lstart-Lend 定位）、
   * diff 代码摘录与批注意见；多条批注按文件与行号有序汇总。
   */
  function formatAnnotationsMarkdown(items) {
    const list = (Array.isArray(items) ? items.filter(Boolean) : []).slice();
    if (!list.length) return '';
    // 按文件与行号有序汇总，方便主对话或子代理按顺序逐条整改。
    list.sort(function (a, b) {
      const fa = String(a.file || '');
      const fb = String(b.file || '');
      if (fa !== fb) return fa < fb ? -1 : 1;
      const sa = Number(rangeStartOf(a)) || 0;
      const sb = Number(rangeStartOf(b)) || 0;
      if (sa !== sb) return sa - sb;
      return (Number(a.endLine) || 0) - (Number(b.endLine) || 0);
    });

    const out = ['请根据以下行内代码批注修改代码：', '', '## 代码批注汇总（' + list.length + ' 条）', ''];

    list.forEach(function (item, index) {
      const file = String(item.file || '未知文件').trim() || '未知文件';
      const range = normalizeLineRange(rangeStartOf(item), item.endLine) || { start: 0, end: 0 };
      const start = range.start;
      const end = range.end;
      const rangeLabel = end > start ? '第 ' + start + '-' + end + ' 行' : '第 ' + start + ' 行';
      const approximate = item.approx ? '（估算行号）' : '';
      out.push('### ' + (index + 1) + '. `' + file + '` · ' + rangeLabel + '（' + sideLabel(item) + '）' + approximate);

      // 新增机器可读定位行：file:L42 / file:L42-L56（共 N 行）。
      const locator = locatorOf(item);
      if (locator && start > 0) {
        const count = lineCountOf(item);
        out.push('定位：' + locator + (end > start && count ? '（共 ' + count + ' 行）' : ''));
      }

      const excerpt = excerptOf(item).replace(/\r?\n$/, '');
      if (excerpt) out.push('```diff', excerpt, '```');

      const comment = String(item.comment == null ? '' : item.comment).trim() || '（未填写意见）';
      out.push('', '**批注意见：** ' + comment, '');
    });

    return out.join('\n').trim();
  }

  // ---------- 样式注入（使用既有主题变量，全部内联在 JS 中） ----------

  function ensureStyle() {
    if (typeof doc.getElementById === 'function' && doc.getElementById(STYLE_ID)) return;
    const style = create('style');
    style.id = STYLE_ID;
    style.textContent = [
      '.wb-diff.da-enhanced code.da-row:before{content:none;counter-increment:none;display:none}',
      '.wb-diff code.da-row{display:flex;align-items:flex-start;min-width:max-content;padding:0 8px 0 0;white-space:pre;font:inherit;color:inherit}',
      '.wb-diff code.da-row.da-meta{opacity:.9}',
      '.wb-diff code.da-row.has-annotation{box-shadow:inset 3px 0 0 var(--accent,#4f63eb)}',
      '.da-plus{flex:0 0 20px;width:20px;height:1.6em;margin:0;padding:0;border:0;background:transparent;color:var(--text,var(--ink,#141824));opacity:.28;cursor:pointer;font:600 14px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}',
      '.da-plus:focus-visible{opacity:1;color:var(--accent,#4f63eb)}',
      '@media (hover: hover) and (pointer: fine){.da-row:hover .da-plus{opacity:1;color:var(--accent,#4f63eb)}}',
      '.da-ln{flex:0 0 3.4em;text-align:right;padding-right:.55em;color:var(--text,var(--ink,#141824));opacity:.45;user-select:none;-webkit-user-select:none}',
      '.da-code{flex:1 1 auto;white-space:pre}',
      '.da-bubble,.da-editor{white-space:normal;font:13px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;text-align:left}',
      '.da-bubble{margin:4px 8px 8px 40px;border:1px solid var(--border,var(--line,rgba(15,23,42,.14)));border-left:3px solid var(--accent,#4f63eb);border-radius:8px;background:var(--surface,#fff);color:var(--text,var(--ink,#141824));overflow:hidden}',
      '.da-bubble-head{display:flex;align-items:center;gap:6px;width:100%;padding:6px 8px;border:0;background:transparent;color:inherit;font:600 12.5px/1.4 inherit;text-align:left;cursor:pointer}',
      '.da-bubble-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.da-bubble-caret{flex:0 0 auto;opacity:.6;font-size:11px}',
      '.da-bubble-body{padding:0 9px 8px;color:var(--text,var(--ink,#141824))}',
      '.da-bubble-text{margin:0 0 6px;white-space:pre-wrap;overflow-wrap:anywhere}',
      '.da-bubble-actions{display:flex;flex-wrap:wrap;gap:6px}',
      '.da-editor{margin:4px 8px 8px 40px;padding:8px;border:1px solid var(--border,var(--line,rgba(15,23,42,.14)));border-radius:9px;background:var(--surface,#fff);color:var(--text,var(--ink,#141824));box-shadow:0 6px 18px rgba(0,0,0,.08)}',
      '.da-input{display:block;width:100%;box-sizing:border-box;min-height:64px;max-height:38vh;padding:8px 9px;border:1px solid var(--border,var(--line,rgba(15,23,42,.14)));border-radius:7px;background:var(--bg,#f6f7fa);color:var(--text,var(--ink,#141824));font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:13px;line-height:1.5;resize:vertical;outline:none}',
      '.da-input:focus{border-color:var(--accent,#4f63eb);box-shadow:0 0 0 2px rgba(79,99,235,.16)}',
      '.da-editor-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:7px}',
      '.da-hint{flex:1 1 100%;color:var(--text,var(--ink,#141824));opacity:.55;font-size:11.5px;order:-1}',
      '.da-action{border:1px solid var(--border,var(--line,rgba(15,23,42,.14)));border-radius:6px;background:var(--bg,#f6f7fa);color:var(--text,var(--ink,#141824));padding:5px 9px;font:500 12.5px/1.25 inherit;cursor:pointer;white-space:normal}',
      '@media (hover: hover) and (pointer: fine){.da-action:hover{border-color:var(--accent,#4f63eb)}}',
      '.da-action[disabled]{opacity:.45;cursor:not-allowed}',
      '.da-primary{background:var(--accent,#4f63eb);border-color:var(--accent,#4f63eb);color:#fff}',
      '.da-danger{color:#d94862}',
      '.da-summary{position:sticky;top:0;z-index:6;display:flex;flex-wrap:wrap;align-items:center;gap:7px 10px;margin:0 0 8px;padding:8px 10px;border:1px solid var(--border,var(--line,rgba(15,23,42,.14)));border-radius:10px;background:#ffffff;background:var(--surface,#ffffff);color:var(--text,var(--ink,#141824));box-shadow:0 2px 8px rgba(15,23,42,.10),0 1px 2px rgba(0,0,0,.04)}',
      ':root[data-theme="dark"] .da-summary{background:#161922;background:var(--surface,#161922);border-color:rgba(255,255,255,.10);box-shadow:0 2px 10px rgba(0,0,0,.45)}',
      '.da-summary.is-active{border-color:var(--accent,#4f63eb);background:var(--surface,#fff);background:color-mix(in srgb,var(--accent,#4f63eb) 7%,var(--surface,#fff))}',
      '.da-summary-count{flex:1 1 160px;min-width:0;font:600 12.5px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;overflow-wrap:anywhere}',
      '.da-summary-count small{display:block;font-weight:400;opacity:.6;margin-top:1px}',
      '.da-summary-actions{display:flex;flex-wrap:wrap;gap:6px;max-width:100%}',
      '@media (max-width:640px){.da-summary{align-items:stretch}.da-summary-count{flex:1 1 100%}.da-summary-actions{width:100%}.da-summary-actions .da-action{flex:1 1 auto}.da-bubble,.da-editor{margin-left:8px}}',
      // 多行范围批注：选中区间高亮、范围编辑器标题与气泡徽标。
      '.da-row.is-range-selected{background:color-mix(in srgb,var(--accent,#4f63eb) 12%,transparent);box-shadow:inset 3px 0 0 var(--accent,#4f63eb)}',
      '.da-editor-title{margin:0 0 6px;font:600 12.5px/1.4 inherit;color:var(--text,var(--ink,#141824))}',
      '.da-range-badge{flex:0 0 auto;padding:1px 7px;border-radius:999px;background:color-mix(in srgb,var(--accent,#4f63eb) 12%,transparent);color:var(--accent,#4f63eb);font:600 11px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}',
      // 「全部未提交 / 仅看本轮改动」分段筛选条：纯 CSS 变量 + transform/opacity 过渡。
      '.da-turn-filter{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:0 0 8px;padding:3px;border:1px solid var(--border,var(--line,rgba(15,23,42,.14)));border-radius:999px;background:var(--surface,#fff);color:var(--text,var(--ink,#141824));width:max-content;max-width:100%}',
      '.da-turn-tab{border:0;border-radius:999px;background:transparent;color:var(--text,var(--ink,#141824));padding:5px 12px;font:500 12.5px/1.4 inherit;cursor:pointer;white-space:nowrap;opacity:.72;transition:opacity .16s ease,transform .16s ease,background-color .16s ease,color .16s ease;will-change:transform}',
      '@media (hover: hover) and (pointer: fine){.da-turn-tab:hover{opacity:1}}',
      '.da-turn-tab:active{transform:scale(.97)}',
      '.da-turn-tab.is-on{background:var(--accent,#4f63eb);color:#fff;opacity:1}',
      '.da-turn-note{flex:1 1 100%;padding:0 9px 3px;color:var(--text,var(--ink,#141824));opacity:.6;font-size:11.5px}',
      ':root[data-theme="dark"] .da-turn-filter{background:var(--surface,#161922);border-color:rgba(255,255,255,.10)}',
      '@media (max-width:640px){.da-turn-filter{width:100%}.da-turn-tab{flex:1 1 auto}}',
      // 框内字号智能分端自适应：桌面 13px、非苹果触屏 13.5px、苹果触屏文本输入 16px 防放大。
      '@media (pointer: coarse){:root:not(.is-apple-touch) .da-input{font-size:13.5px}}',
      ':root.is-apple-touch .da-input{font-size:16px !important}'
    ].join('\n');
    const head = doc.head || doc.documentElement;
    if (head && typeof head.appendChild === 'function') head.appendChild(style);
  }

  // ---------- diff 解析与行结构 ----------

  // 解析 @@ -a,b +c,d @@，缺省行数按 1 处理；无法解析时返回 null。
  function parseHunk(raw) {
    const match = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(String(raw || ''));
    if (!match) return null;
    return {
      oldStart: Number(match[1]),
      oldCount: match[2] == null ? 1 : Number(match[2]),
      newStart: Number(match[3]),
      newCount: match[4] == null ? 1 : Number(match[4])
    };
  }

  function fileOf(pre, opts) {
    const card = closest(pre, '.diff-file-card');
    if (card && card.dataset && card.dataset.diffFile) return String(card.dataset.diffFile);
    if (card && typeof card.querySelector === 'function') {
      const summary = card.querySelector('summary');
      if (summary && summary.textContent) {
        const first = String(summary.textContent).trim().split(/\s+/)[0];
        if (first) return first;
      }
    }
    if (opts && opts.filePath) return String(opts.filePath);
    const st = getState();
    return st && st.workspaceDir ? '工作区改动' : '当前文件';
  }

  function isHunkLine(raw, className) {
    return /(^|\s)wb-hunk(\s|$)/.test(String(className || '')) || /^@@/.test(String(raw || ''));
  }

  // 文件头、索引行、无换行提示等不参与行号计算，也不能添加行内批注。
  function isMetaLine(raw) {
    return /^(diff --git |index |--- |\+\+\+ |new file mode |deleted file mode |old mode |new mode |similarity index |rename from |rename to |Binary files |\\ No newline)/.test(String(raw || ''));
  }

  function makeMetaRow(raw, className) {
    const row = create('code', ('da-row da-meta ' + (className || '')).trim());
    row.textContent = raw;
    return row;
  }

  function makeCodeRow(raw, className, data) {
    const row = create('code', ('da-row ' + (className || '')).trim());
    row.dataset.daKey = data.key;
    row.dataset.daFile = data.file;
    row.dataset.daKind = data.kind;
    row.dataset.daOld = data.oldLine == null ? '' : String(data.oldLine);
    row.dataset.daNew = data.newLine == null ? '' : String(data.newLine);
    row.dataset.daCode = data.code;
    row.dataset.daHunk = data.hunk || '';
    if (data.approx) row.dataset.daApprox = '1';

    const plus = create('button', 'da-plus');
    plus.type = 'button';
    plus.textContent = '+';
    plus.setAttribute('aria-label', '批注第 ' + data.anchorLine + ' 行');
    plus.dataset.daAct = 'add';
    plus.dataset.daKey = data.key;

    const oldLine = create('span', 'da-ln da-ln-old');
    oldLine.textContent = data.oldLine == null ? '' : String(data.oldLine);
    const newLine = create('span', 'da-ln da-ln-new');
    newLine.textContent = data.newLine == null ? '' : String(data.newLine);
    const code = create('span', 'da-code');
    code.textContent = raw;

    row.appendChild(plus);
    row.appendChild(oldLine);
    row.appendChild(newLine);
    row.appendChild(code);
    return row;
  }

  function enhanceBlock(pre, opts) {
    if (!pre || !pre.dataset || pre.dataset.daRows === '1') return;
    const file = fileOf(pre, opts);
    const source = Array.from(pre.children || []).filter(function (node) {
      return node && node.tagName === 'CODE';
    });
    if (!source.length) return;

    const rows = [];
    let oldNo = 0;
    let newNo = 0;
    let inHunk = false;
    let sawHunk = false;
    let approx = false;
    let hunkText = '';

    for (const line of source) {
      const raw = line.textContent == null ? '' : String(line.textContent);
      const className = line.className || '';

      if (isHunkLine(raw, className)) {
        const parsed = parseHunk(raw);
        if (parsed) {
          oldNo = parsed.oldStart;
          newNo = parsed.newStart;
          inHunk = true;
          sawHunk = true;
          approx = false;
          hunkText = raw;
        }
        rows.push(makeMetaRow(raw, className));
        continue;
      }

      if (!inHunk) {
        // 无 @@ 块头时：跳过文件头，其余代码行按 1 开始顺序兜底编号。
        if (!isMetaLine(raw) && (/^[+\- ]/.test(raw) || raw === '')) {
          inHunk = true;
          sawHunk = false;
          approx = true;
          oldNo = 1;
          newNo = 1;
          hunkText = '';
        } else {
          rows.push(makeMetaRow(raw, className));
          continue;
        }
      }

      if (!sawHunk && isMetaLine(raw)) {
        rows.push(makeMetaRow(raw, className));
        continue;
      }

      // "\ No newline at end of file" 属于说明行，不占用真实行号。
      if (/^\\/.test(raw)) {
        rows.push(makeMetaRow(raw, className));
        continue;
      }

      let kind = 'context';
      let oldLine = null;
      let newLine = null;
      if (raw.charAt(0) === '+') {
        kind = 'add';
        newLine = newNo++;
      } else if (raw.charAt(0) === '-') {
        kind = 'del';
        oldLine = oldNo++;
      } else {
        oldLine = oldNo++;
        newLine = newNo++;
      }

      const anchorLine = newLine == null ? oldLine : newLine;
      const key = file + '\u001f' + (oldLine == null ? 0 : oldLine) + '\u001f' + (newLine == null ? 0 : newLine);
      rows.push(makeCodeRow(raw, className, {
        key: key,
        file: file,
        kind: kind,
        oldLine: oldLine,
        newLine: newLine,
        code: raw,
        hunk: hunkText,
        approx: approx,
        anchorLine: anchorLine
      }));
    }

    pre.dataset.daRows = '1';
    pre.classList.add('da-enhanced');
    if (typeof pre.replaceChildren === 'function') {
      pre.replaceChildren.apply(pre, rows);
    } else {
      while (pre.firstChild) pre.removeChild(pre.firstChild);
      rows.forEach(function (row) { pre.appendChild(row); });
    }
  }

  // ---------- 编辑器与气泡 ----------

  function findRow(pane, key) {
    const rows = within(pane, '.da-row');
    for (const row of rows) {
      if (row.dataset && row.dataset.daKey === key) return row;
    }
    return null;
  }

  function itemOf(entry, key) {
    const box = bucket(entry.scopeKey);
    for (const item of box.items) {
      if (item.key === key) return item;
    }
    return null;
  }

  // 读取一行的“锚点行号”：优先新行号（与单行批注的 line 字段口径一致）。
  function anchorLineOfRow(row) {
    const data = row && row.dataset ? row.dataset : {};
    const newLine = data.daNew == null || data.daNew === '' ? null : Number(data.daNew);
    const oldLine = data.daOld == null || data.daOld === '' ? null : Number(data.daOld);
    return newLine == null ? oldLine : newLine;
  }

  function sliceRowsBetween(rows, rowA, rowB) {
    const indexA = rows.indexOf(rowA);
    const indexB = rows.indexOf(rowB);
    if (indexA < 0 || indexB < 0) return [];
    // 倒序圈选（先点后面的行）在这里自动归一化为顺序区间。
    return rows.slice(Math.min(indexA, indexB), Math.max(indexA, indexB) + 1);
  }

  // 同一代码块内收集起止行之间的连续代码行（跳过 hunk 头等元信息行）。
  function rowsBetween(rowA, rowB) {
    if (!rowA || !rowB || !rowA.parentNode || rowA.parentNode !== rowB.parentNode) return [];
    const rows = within(rowA.parentNode, '.da-row').filter(function (node) {
      return node.dataset && node.dataset.daKey;
    });
    return sliceRowsBetween(rows, rowA, rowB);
  }

  // Shift+点击允许跨同一文件的多个代码块：按面板文档顺序收集同文件代码行。
  function rangeRowsFor(entry, rowA, rowB) {
    const sameBlock = rowsBetween(rowA, rowB);
    if (sameBlock.length) return sameBlock;
    if (!entry || !rowA || !rowB || !rowA.dataset || !rowB.dataset) return [];
    const file = rowA.dataset.daFile || '';
    if (!file || file !== (rowB.dataset.daFile || '')) return [];
    const rows = within(entry.pane, '.da-row').filter(function (node) {
      return node.dataset && node.dataset.daKey && (node.dataset.daFile || '') === file;
    });
    return sliceRowsBetween(rows, rowA, rowB);
  }

  // 范围摘录：拼接每行的原始 diff 文本，最多保留前 16 行。
  function excerptFromRows(rows) {
    const list = Array.isArray(rows) ? rows : [];
    return list.map(function (row) {
      return row && row.dataset && row.dataset.daCode != null ? String(row.dataset.daCode) : '';
    }).slice(0, MAX_EXCERPT_LINES).join('\n');
  }

  // 高亮选中区间（Shift+点击编辑期间与拖选过程中使用）。
  function highlightRange(entry, startRow, endRow) {
    clearRangeHighlight(entry);
    rowsBetween(startRow, endRow).forEach(function (row) {
      row.classList.add('is-range-selected');
    });
  }

  function clearRangeHighlight(entry) {
    if (!entry || !entry.pane) return;
    within(entry.pane, '.da-row.is-range-selected').forEach(function (row) {
      row.classList.remove('is-range-selected');
    });
  }

  function closeEditor(entry) {
    const editor = within(entry.pane, '.da-editor')[0];
    if (editor) removeNode(editor);
    entry.openKey = '';
    // 编辑器关闭（保存 / 取消 / 删除）时一并清除范围选中高亮。
    clearRangeHighlight(entry);
  }

  function openEditor(entry, key, rowHint) {
    // 已存在的范围批注：按气泡「编辑」进入时还原区间编辑器。
    const existing = itemOf(entry, key);
    if (existing && isRangeItem(existing)) {
      const startRow = findRow(entry.pane, existing.anchorKey);
      const endRow = findRow(entry.pane, existing.endKey);
      const rows = startRow && endRow ? rangeRowsFor(entry, startRow, endRow) : [];
      // diff 重绘后行结构可能对不上，无法还原区间时保持现状不弹编辑器。
      if (rows.length >= 2) {
        openRangeEditor(entry, rows, existing);
      }
      return;
    }

    const row = rowHint || findRow(entry.pane, key);
    if (!row || !row.dataset || !row.dataset.daKey) return;
    closeEditor(entry);

    const editor = create('div', 'da-editor');
    editor.dataset.daEditor = key;

    const input = create('textarea', 'da-input');
    input.rows = 2;
    input.value = existing ? existing.comment : '';
    input.placeholder = '写下对这一行的修改意见…';
    input.setAttribute('aria-label', '行内代码批注');

    const actions = create('div', 'da-editor-actions');
    const hint = create('span', 'da-hint');
    hint.textContent = 'Ctrl / ⌘ + Enter 保存 · Esc 取消 · 直接回车换行';
    actions.appendChild(hint);

    const cancel = create('button', 'da-action');
    cancel.type = 'button';
    cancel.dataset.daAct = 'cancel';
    cancel.textContent = '取消';
    actions.appendChild(cancel);

    if (existing) {
      const remove = create('button', 'da-action da-danger');
      remove.type = 'button';
      remove.dataset.daAct = 'remove';
      remove.dataset.daKey = key;
      remove.textContent = '删除';
      actions.appendChild(remove);
    }

    const save = create('button', 'da-action da-primary');
    save.type = 'button';
    save.dataset.daAct = 'save';
    save.dataset.daKey = key;
    save.textContent = '保存批注';
    actions.appendChild(save);

    editor.appendChild(input);
    editor.appendChild(actions);
    if (row.nextSibling) row.parentNode.insertBefore(editor, row.nextSibling);
    else row.parentNode.appendChild(editor);
    entry.openKey = key;
    if (typeof input.focus === 'function') input.focus();
  }

  /**
   * 打开多行范围批注编辑器：标题形如「批注 L42–L56（共 15 行）」，
   * 编辑器插入到区间末行下方，选中行在编辑期间保持 is-range-selected 高亮。
   */
  function openRangeEditor(entry, rows, existingItem) {
    if (!rows || rows.length < 2) return;
    const startRow = rows[0];
    const endRow = rows[rows.length - 1];
    if (!startRow.dataset || !endRow.dataset) return;
    closeEditor(entry);

    // 范围批注使用「起点行 key + 分隔符 + 末行 key」作为唯一标识，与单行 key 空间不冲突。
    const key = existingItem && existingItem.key
      ? existingItem.key
      : startRow.dataset.daKey + '\u001f' + endRow.dataset.daKey;
    const rangeText = buildLineRangeText(anchorLineOfRow(startRow), anchorLineOfRow(endRow));

    const editor = create('div', 'da-editor da-range-editor');
    editor.dataset.daEditor = key;
    editor.dataset.daEditorRange = '1';
    editor.dataset.daEditorAnchor = startRow.dataset.daKey;
    editor.dataset.daEditorEnd = endRow.dataset.daKey;

    const title = create('div', 'da-editor-title');
    title.textContent = '批注 ' + rangeText.replace('-', '–') + '（共 ' + rows.length + ' 行）';

    const input = create('textarea', 'da-input');
    input.rows = 3;
    input.value = existingItem ? existingItem.comment : '';
    input.placeholder = '写下对 ' + rangeText + ' 这段代码的修改意见…';
    input.setAttribute('aria-label', '多行代码批注');

    const actions = create('div', 'da-editor-actions');
    const hint = create('span', 'da-hint');
    hint.textContent = 'Ctrl / ⌘ + Enter 保存 · Esc 取消 · 直接回车换行';
    actions.appendChild(hint);

    const cancel = create('button', 'da-action');
    cancel.type = 'button';
    cancel.dataset.daAct = 'cancel';
    cancel.textContent = '取消';
    actions.appendChild(cancel);

    if (existingItem) {
      const remove = create('button', 'da-action da-danger');
      remove.type = 'button';
      remove.dataset.daAct = 'remove';
      remove.dataset.daKey = key;
      remove.textContent = '删除';
      actions.appendChild(remove);
    }

    const save = create('button', 'da-action da-primary');
    save.type = 'button';
    save.dataset.daAct = 'save';
    save.dataset.daKey = key;
    save.textContent = '保存范围批注';
    actions.appendChild(save);

    editor.appendChild(title);
    editor.appendChild(input);
    editor.appendChild(actions);
    // 末行下方弹出，与单行编辑器的插入规则保持一致。
    if (endRow.nextSibling) endRow.parentNode.insertBefore(editor, endRow.nextSibling);
    else endRow.parentNode.appendChild(editor);

    rows.forEach(function (row) { row.classList.add('is-range-selected'); });
    entry.openKey = key;
    if (typeof input.focus === 'function') input.focus();
  }

  function saveEditor(entry, key) {
    const editor = within(entry.pane, '.da-editor')[0];
    if (!editor) return;
    const input = editor.querySelector ? editor.querySelector('.da-input') : null;
    const comment = input ? String(input.value || '').trim() : '';
    if (!comment) {
      const hint = editor.querySelector ? editor.querySelector('.da-hint') : null;
      if (hint) hint.textContent = '请先填写批注意见，再保存。';
      if (input && typeof input.focus === 'function') input.focus();
      return;
    }

    // 范围编辑器走独立的保存分支（需要重新收集区间行与摘录）。
    if (editor.dataset && editor.dataset.daEditorRange === '1') {
      saveRangeEditor(entry, editor, comment);
      return;
    }

    const row = findRow(entry.pane, key);
    if (!row) { closeEditor(entry); return; }
    const box = bucket(entry.scopeKey);
    const existing = itemOf(entry, key);
    if (existing) {
      existing.comment = comment;
      existing.updatedAt = Date.now();
    } else {
      const oldLine = row.dataset.daOld === '' ? null : Number(row.dataset.daOld);
      const newLine = row.dataset.daNew === '' ? null : Number(row.dataset.daNew);
      const isApprox = row.dataset.daApprox === '1';
      box.items.push({
        id: 'da-' + Date.now().toString(36) + '-' + (++uidSeed),
        key: row.dataset.daKey,
        file: row.dataset.daFile || '',
        kind: row.dataset.daKind || 'context',
        side: row.dataset.daKind === 'del' ? 'old' : (row.dataset.daKind === 'add' ? 'new' : 'context'),
        line: newLine == null ? oldLine : newLine,
        oldLine: oldLine,
        newLine: newLine,
        startLine: newLine == null ? oldLine : newLine,
        endLine: 0,
        code: row.dataset.daCode || '',
        hunk: row.dataset.daHunk || '',
        comment: comment,
        approx: isApprox,
        createdAt: Date.now(),
        updatedAt: Date.now()
      });
      box.seq += 1;
    }
    closeEditor(entry);
    refresh(entry);
  }

  /**
   * 保存多行范围批注：重新按起止行 key 收集区间行，
   * 写入 lineRangeText / selectedLines / endLine / endOldLine / endNewLine 等字段。
   * 新建条目的 key 为「起点行 key \u001f 末行 key」，anchorKey 始终指向起点行。
   */
  function saveRangeEditor(entry, editor, comment) {
    const anchorKey = String(editor.dataset.daEditorAnchor || '');
    const endKey = String(editor.dataset.daEditorEnd || '');
    const itemKey = String(editor.dataset.daEditor || '');
    const startRow = findRow(entry.pane, anchorKey);
    const endRow = findRow(entry.pane, endKey);
    // 起止行已随 diff 重绘丢失时放弃保存，避免写入错乱的区间。
    if (!startRow || !endRow) { closeEditor(entry); return; }
    const rows = rangeRowsFor(entry, startRow, endRow);
    if (rows.length < 2) { closeEditor(entry); return; }

    const box = bucket(entry.scopeKey);
    const existing = itemKey ? itemOf(entry, itemKey) : null;
    const startAnchor = anchorLineOfRow(startRow);
    const endAnchor = anchorLineOfRow(endRow);
    const rangeText = buildLineRangeText(startAnchor, endAnchor);
    const excerpt = excerptFromRows(rows);
    const now = Date.now();

    const endOld = endRow.dataset.daOld === '' ? null : Number(endRow.dataset.daOld);
    const endNew = endRow.dataset.daNew === '' ? null : Number(endRow.dataset.daNew);
    const startOld = startRow.dataset.daOld === '' ? null : Number(startRow.dataset.daOld);
    const startNew = startRow.dataset.daNew === '' ? null : Number(startRow.dataset.daNew);

    if (existing) {
      // 更新既有范围批注（允许重新圈选覆盖区间与摘录）。
      existing.anchorKey = anchorKey;
      existing.endKey = endKey;
      existing.kind = startRow.dataset.daKind || existing.kind;
      existing.side = startRow.dataset.daKind === 'del' ? 'old' : (startRow.dataset.daKind === 'add' ? 'new' : 'context');
      existing.line = startAnchor;
      existing.oldLine = startOld;
      existing.newLine = startNew;
      existing.startLine = startAnchor;
      existing.endLine = endAnchor;
      existing.endOldLine = endOld;
      existing.endNewLine = endNew;
      existing.lineRangeText = rangeText;
      existing.selectedLines = excerpt;
      existing.lineCount = rows.length;
      existing.code = excerpt;
      existing.comment = comment;
      existing.updatedAt = now;
    } else {
      box.items.push({
        id: 'da-' + Date.now().toString(36) + '-' + (++uidSeed),
        key: itemKey || (anchorKey + '\u001f' + endKey),
        anchorKey: anchorKey,
        endKey: endKey,
        file: startRow.dataset.daFile || '',
        kind: startRow.dataset.daKind || 'context',
        side: startRow.dataset.daKind === 'del' ? 'old' : (startRow.dataset.daKind === 'add' ? 'new' : 'context'),
        line: startAnchor,
        oldLine: startOld,
        newLine: startNew,
        startLine: startAnchor,
        endLine: endAnchor,
        endOldLine: endOld,
        endNewLine: endNew,
        lineRangeText: rangeText,
        selectedLines: excerpt,
        lineCount: rows.length,
        code: excerpt,
        hunk: startRow.dataset.daHunk || '',
        comment: comment,
        approx: startRow.dataset.daApprox === '1',
        createdAt: now,
        updatedAt: now
      });
      box.seq += 1;
    }
    closeEditor(entry);
    refresh(entry);
  }

  function deleteAnnotation(entry, key) {
    const box = bucket(entry.scopeKey);
    box.items = box.items.filter(function (item) { return item.key !== key; });
    STORE.set(entry.scopeKey, box);
    closeEditor(entry);
    refresh(entry);
  }

  function makeAction(text, action, className) {
    const button = create('button', 'da-action' + (className ? ' ' + className : ''));
    button.type = 'button';
    button.dataset.daAct = action;
    button.textContent = text;
    return button;
  }

  function makeBubble(item) {
    const bubble = create('div', 'da-bubble');
    bubble.dataset.daBubble = item.key;

    const head = create('button', 'da-bubble-head da-action');
    head.type = 'button';
    head.dataset.daAct = 'toggle';
    head.dataset.daKey = item.key;

    const title = create('span', 'da-bubble-title');
    const line = item.line != null ? item.line : (item.newLine != null ? item.newLine : item.oldLine);
    const rangeText = rangeTextOf(item);
    const isRange = Boolean(rangeText && rangeText.indexOf('-') >= 0);
    // 纯文本标题：Linux 无 emoji 字体时 emoji 会显示为方框，这里改用干净的文字。
    // 范围批注的标题直接展示「L42-L56 · 范围批注」。
    title.textContent = isRange ? rangeText + ' · 范围批注' : '第 ' + line + ' 行 · 批注';
    const caret = create('span', 'da-bubble-caret');
    caret.textContent = '▾';
    head.appendChild(title);
    if (isRange) {
      // 行内徽标清晰展示行号区间，点击气泡标题仍可折叠/展开。
      const badge = create('span', 'da-range-badge');
      badge.textContent = rangeText;
      head.appendChild(badge);
    }
    head.appendChild(caret);

    const body = create('div', 'da-bubble-body');
    const text = create('p', 'da-bubble-text');
    text.textContent = item.comment;
    const actions = create('div', 'da-bubble-actions');

    const edit = makeAction('编辑', 'edit');
    edit.dataset.daKey = item.key;
    const remove = makeAction('删除', 'delete', 'da-danger');
    remove.dataset.daKey = item.key;
    actions.appendChild(edit);
    actions.appendChild(remove);

    body.appendChild(text);
    body.appendChild(actions);
    bubble.appendChild(head);
    bubble.appendChild(body);
    return bubble;
  }

  // ---------- 汇总栏 ----------

  function makeSummary() {
    const bar = create('div', 'da-summary');
    bar.dataset.daSummary = '1';

    const count = create('span', 'da-summary-count');
    const actions = create('div', 'da-summary-actions');

    const attach = makeAction('加入对话引用', 'attach');
    const send = makeAction('立即发回返工', 'send');
    const clear = makeAction('清空批注', 'clear', 'da-danger');
    actions.appendChild(attach);
    actions.appendChild(send);
    actions.appendChild(clear);

    bar.appendChild(count);
    bar.appendChild(actions);
    return bar;
  }

  function refresh(entry) {
    if (!entry || !entry.pane) return;
    const box = bucket(entry.scopeKey);
    const count = box.items.length;

    let summary = within(entry.pane, '.da-summary')[0];
    if (!summary) {
      summary = makeSummary();
      if (entry.pane.firstChild) entry.pane.insertBefore(summary, entry.pane.firstChild);
      else entry.pane.appendChild(summary);
    }
    const active = count > 0;
    if (summary.classList.contains('is-active') !== active) summary.classList.toggle('is-active', active);
    const countNode = summary.querySelector ? summary.querySelector('.da-summary-count') : null;
    if (countNode) {
      const countText = active
        ? '已添 ' + count + ' 条代码批注'
        : '点击代码行或行首「+」添加行内批注';
      // 只更新文本节点，避免反复 textContent= 整块重写时销毁并重建下方 small。
      let textNode = countNode.firstChild;
      if (!textNode || textNode.nodeType !== 3) {
        textNode = doc.createTextNode(countText);
        countNode.insertBefore(textNode, countNode.firstChild);
      } else if (textNode.data !== countText) {
        textNode.data = countText;
      }
      const small = countNode.querySelector ? countNode.querySelector('small') : null;
      if (active && !small) {
        const note = create('small');
        note.textContent = '批注只暂存在当前审查作用域，发送后自动清空。';
        countNode.appendChild(note);
      } else if (!active && small) {
        removeNode(small);
      }
    }
    within(summary, '.da-action').forEach(function (button) {
      if (!['attach', 'send', 'clear'].includes(button.dataset.daAct)) return;
      if (button.disabled !== !active) button.disabled = !active;
    });

    // 轮询刷新时按 key 复用气泡；只有批注内容变化或 diff 节点确实重绘时才增删节点。
    const rows = new Map();
    within(entry.pane, '.da-row').forEach(function (row) {
      if (row.dataset && row.dataset.daKey) rows.set(row.dataset.daKey, row);
    });
    const bubbles = new Map();
    within(entry.pane, '.da-bubble').forEach(function (bubble) {
      if (bubble.dataset && bubble.dataset.daBubble) bubbles.set(bubble.dataset.daBubble, bubble);
    });
    const annotatedRows = new Set();
    box.items.forEach(function (item) {
      // 范围批注的气泡挂在起点行（anchorKey）下方；单行批注 key 即行 key。
      const row = rows.get(item.anchorKey || item.key);
      if (!row) return;
      annotatedRows.add(row);
      const signature = JSON.stringify(item);
      let bubble = bubbles.get(item.key);
      if (!bubble || bubble.dataset.daSig !== signature) {
        const replacement = makeBubble(item);
        replacement.dataset.daSig = signature;
        if (bubble) bubble.replaceWith(replacement);
        else if (row.nextSibling) row.parentNode.insertBefore(replacement, row.nextSibling);
        else row.parentNode.appendChild(replacement);
        bubble = replacement;
        bubbles.set(item.key, bubble);
      } else if (bubble.previousSibling !== row) {
        row.after(bubble);
      }
    });
    bubbles.forEach(function (bubble, key) {
      if (!box.items.some(item => item.key === key)) removeNode(bubble);
    });
    within(entry.pane, '.da-row').forEach(function (row) {
      const annotated = annotatedRows.has(row);
      if (row.classList.contains('has-annotation') !== annotated) row.classList.toggle('has-annotation', annotated);
    });
  }

  // ---------- 对外动作：引用 / 返工 ----------

  function payloadOf(items) {
    const markdown = formatAnnotationsMarkdown(items);
    return { text: markdown, markdown: markdown, items: items.map(copyItem) };
  }

  function attachAnnotations(entry) {
    const items = bucket(entry.scopeKey).items.slice();
    if (!items.length) return;
    const payload = payloadOf(items);

    if (entry.opts && typeof entry.opts.onAttach === 'function') {
      entry.opts.onAttach(payload);
      return;
    }

    const st = getState();
    let wrote = false;
    if (st && Array.isArray(st.quotes)) {
      st.quotes.push({ text: payload.markdown, source: '代码批注', comment: '' });
      wrote = true;
    }
    if (wrote) {
      try {
        if (typeof storeDraft === 'function') storeDraft();
        else callIfExists('storeDraft');
      } catch (_) { /* 忽略 */ }
      try {
        if (typeof renderQuoteTray === 'function') renderQuoteTray();
        else callIfExists('renderQuoteTray');
      } catch (_) { /* 忽略 */ }
    }
    if (entry.opts && entry.opts.closeSheet === false) {
      focusPrompt();
    } else {
      closeReviewSheet();
      focusPrompt();
    }
    if (!wrote) toast('已生成代码批注，请粘贴到输入框发送');
  }

  function sendAnnotations(entry) {
    const items = bucket(entry.scopeKey).items.slice();
    if (!items.length) return;
    const payload = payloadOf(items);

    if (entry.opts && typeof entry.opts.onSend === 'function') {
      entry.opts.onSend(payload.markdown, payload);
      return;
    }

    const input = getElement('promptInput');
    if (!input) { toast('未找到主对话输入框'); return; }
    const existing = String(input.value || '').replace(/\s+$/, '');
    input.value = existing ? existing + '\n\n' + payload.markdown : payload.markdown;
    try {
      if (typeof win.Event === 'function') input.dispatchEvent(new win.Event('input', { bubbles: true }));
    } catch (_) { /* 老环境忽略 */ }

    if (entry.opts && entry.opts.closeSheet === false) {
      focusPrompt();
    } else {
      closeReviewSheet();
      focusPrompt();
    }

    const st = getState();
    const hasConversation = Boolean(st && (st.activeThreadId || st.activePcSessionId));
    const sendButton = getElement('sendBtn') || getElement('sendButton');
    if (hasConversation && sendButton && typeof sendButton.click === 'function' && !sendButton.disabled) {
      sendButton.click();
    } else if (!hasConversation) {
      toast('批注已填入输入框，请选择或新建对话后发送');
    }
  }

  // ---------- 事件委托 ----------

  function handleAction(entry, action, key) {
    if (!action) return;
    if (action === 'add') { openEditor(entry, key); return; }
    if (action === 'save') { saveEditor(entry, key); return; }
    if (action === 'cancel') { closeEditor(entry); return; }
    if (action === 'remove' || action === 'delete') { deleteAnnotation(entry, key); return; }
    if (action === 'edit') { openEditor(entry, key); return; }
    if (action === 'toggle') {
      const bubble = within(entry.pane, '.da-bubble').find(function (node) {
        return node.dataset && node.dataset.daBubble === key;
      });
      if (bubble && bubble.querySelector) {
        const body = bubble.querySelector('.da-bubble-body');
        const caret = bubble.querySelector('.da-bubble-caret');
        if (body) body.hidden = !body.hidden;
        if (caret) caret.textContent = body && body.hidden ? '▸' : '▾';
      }
      return;
    }
    if (action === 'attach') { attachAnnotations(entry); return; }
    if (action === 'send') { sendAnnotations(entry); return; }
    if (action === 'clear') { clearAnnotations(entry.scopeKey); return; }
  }

  function onPaneClick(entry, event) {
    // 拖选圈选范围后会触发一次 click，这里吞掉防止误开单行编辑器。
    if (entry.suppressClick) { entry.suppressClick = false; return; }
    const target = event.target;
    if (!target) return;

    const actionNode = closest(target, '.da-action');
    if (actionNode && actionNode.dataset && actionNode.dataset.daAct) {
      event.preventDefault();
      handleAction(entry, actionNode.dataset.daAct, actionNode.dataset.daKey || '');
      return;
    }

    const plus = closest(target, '.da-plus');
    if (plus && plus.dataset) {
      event.preventDefault();
      const plusRow = closest(plus, '.da-row');
      if (event.shiftKey && plusRow && plusRow.dataset && plusRow.dataset.daKey) {
        // Shift + 点击「+」：从已记录锚点圈选范围。
        handleRangeExtend(entry, plusRow);
        return;
      }
      // 普通点击「+」：记录范围起点锚点，同时保持原有单行编辑行为。
      if (plusRow && plusRow.dataset && plusRow.dataset.daKey) {
        entry.rangeAnchor = {
          key: plusRow.dataset.daKey,
          file: plusRow.dataset.daFile || '',
          parent: plusRow.parentNode
        };
      }
      openEditor(entry, plus.dataset.daKey || '');
      return;
    }

    // Shift + 点击行号列：同样进入范围圈选。
    const ln = closest(target, '.da-ln');
    if (ln) {
      const lnRow = closest(ln, '.da-row');
      if (lnRow && lnRow.dataset && lnRow.dataset.daKey) {
        if (event.shiftKey) {
          event.preventDefault();
          handleRangeExtend(entry, lnRow);
          return;
        }
        // 行号普通点击：记录锚点，随后仍按原逻辑打开单行编辑器。
        entry.rangeAnchor = {
          key: lnRow.dataset.daKey,
          file: lnRow.dataset.daFile || '',
          parent: lnRow.parentNode
        };
      }
    }

    const row = closest(target, '.da-row');
    if (!row || !row.dataset || !row.dataset.daKey) return;
    // 用户正在选择代码文本时不打断选择。
    try {
      if (win.getSelection && String(win.getSelection() || '').trim()) return;
    } catch (_) { /* 忽略 */ }
    openEditor(entry, row.dataset.daKey, row);
  }

  /**
   * Shift+点击的第二段：与已记录锚点组成连续区间并弹出范围批注编辑器。
   * 起止行顺序会自动归一化（先点 L56 再 Shift+点 L42 得到 L42-L56）。
   */
  function handleRangeExtend(entry, row) {
    if (!row || !row.dataset || !row.dataset.daKey) return;
    const anchor = entry.rangeAnchor;
    if (!anchor || !anchor.key
      || anchor.file !== (row.dataset.daFile || '')
      || anchor.parent !== row.parentNode) {
      // 没有同文件同块的起点：把当前行记为新起点并提示。
      entry.rangeAnchor = {
        key: row.dataset.daKey,
        file: row.dataset.daFile || '',
        parent: row.parentNode
      };
      toast('已记录批注起点，按住 Shift 点击另一行即可圈选范围');
      return;
    }
    entry.rangeAnchor = null;
    if (anchor.key === row.dataset.daKey) {
      // 起止同一行：退回单行批注。
      openEditor(entry, row.dataset.daKey, row);
      return;
    }
    const startRow = findRow(entry.pane, anchor.key);
    if (!startRow) {
      entry.rangeAnchor = {
        key: row.dataset.daKey,
        file: row.dataset.daFile || '',
        parent: row.parentNode
      };
      return;
    }
    const rows = rangeRowsFor(entry, startRow, row);
    if (rows.length < 2) {
      openEditor(entry, row.dataset.daKey, row);
      return;
    }
    openRangeEditor(entry, rows, null);
  }

  // ---------- 拖选圈选（pointerdown / pointerover / pointerup） ----------

  function onPanePointerDown(entry, event) {
    entry.suppressClick = false;
    if (event.button != null && event.button !== 0) return; // 仅响应主键
    const target = event.target;
    if (!target) return;
    if (!closest(target, '.da-plus') && !closest(target, '.da-ln')) return;
    const row = closest(target, '.da-row');
    if (!row || !row.dataset || !row.dataset.daKey) return;
    // 鼠标拖选时阻止文本选择；触屏不阻止，避免影响点击与滚动。
    if (event.pointerType === 'mouse' && typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    // 解除触屏的隐式指针捕获，拖动时 pointerover 才能命中其它行。
    try {
      if (typeof target.releasePointerCapture === 'function' && event.pointerId != null) {
        target.releasePointerCapture(event.pointerId);
      }
    } catch (_) { /* 忽略 */ }
    entry.drag = { startRow: row, parent: row.parentNode, current: row };
  }

  function onPanePointerOver(entry, event) {
    const drag = entry.drag;
    if (!drag) return;
    if (!event.buttons) {
      // 指针已在面板外松开时兜底清理临时选区态。
      entry.drag = null;
      clearRangeHighlight(entry);
      return;
    }
    const row = closest(event.target, '.da-row');
    if (!row || !row.dataset || !row.dataset.daKey) return;
    if (row.parentNode !== drag.parent) return; // 拖选仅限同一代码块
    if (row === drag.current) return;
    drag.current = row;
    highlightRange(entry, drag.startRow, row);
  }

  function finishDrag(entry, endRow) {
    const drag = entry.drag;
    if (!drag) return;
    entry.drag = null;
    const fallback = drag.current;
    const rows = rowsBetween(drag.startRow, endRow || fallback);
    // 放开后清除拖选过程中的临时选区态。
    clearRangeHighlight(entry);
    if (rows.length < 2) return; // 未跨行：交给 click 走单行批注
    entry.suppressClick = true;
    openRangeEditor(entry, rows, null);
  }

  function onPanePointerUp(entry, event) {
    if (!entry.drag) return;
    const row = closest(event.target, '.da-row');
    finishDrag(entry, row && row.dataset && row.dataset.daKey ? row : null);
  }

  function onPaneKeydown(entry, event) {
    const editor = closest(event.target, '.da-editor');
    if (!editor) return;
    // 中文输入法组合输入期间绝不拦截回车，宁可让用户多按一次快捷键。
    if (event.isComposing || event.keyCode === 229 || entry.composing) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeEditor(entry);
      return;
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      const key = editor.dataset.daEditor || entry.openKey;
      const active = editor.querySelector ? editor.querySelector('.da-input') : null;
      if (active && active.dataset) active.dataset.daKey = key;
      // 直接按编辑器保存：范围编辑器的复合 key 不对应任何单行，按行查找会漏存。
      saveEditor(entry, key);
    }
  }

  function bind(entry) {
    if (entry.bound) return;
    entry.bound = true;
    entry.pane.addEventListener('click', function (event) { onPaneClick(entry, event); });
    entry.pane.addEventListener('keydown', function (event) { onPaneKeydown(entry, event); });
    entry.pane.addEventListener('compositionstart', function () { entry.composing = true; }, true);
    entry.pane.addEventListener('compositionend', function () { entry.composing = false; }, true);
    // 拖选圈选范围批注的事件委托（pointerover 等价于逐行 pointerenter 的委托形态）。
    entry.pane.addEventListener('pointerdown', function (event) { onPanePointerDown(entry, event); });
    entry.pane.addEventListener('pointerover', function (event) { onPanePointerOver(entry, event); });
    entry.pane.addEventListener('pointerup', function (event) { onPanePointerUp(entry, event); });
    entry.pane.addEventListener('pointercancel', function () {
      if (entry.drag) {
        entry.drag = null;
        clearRangeHighlight(entry);
      }
    });
  }

  // ---------- 「全部未提交 / 仅看本轮改动」筛选条 ----------

  // 切换胶囊的就地激活态更新（幂等，不重建节点）。
  function turnBarSetMode(bar, mode) {
    within(bar, '.da-turn-tab').forEach(function (tab) {
      tab.classList.toggle('is-on', tab.dataset.daMode === mode);
    });
  }

  // 点击某个分段：同步本地状态并触发 onChange 回调；重复点击当前模式不回调。
  function turnBarActivate(container, nextMode) {
    const state = FILTER_BARS.get(container);
    if (!state) return;
    const options = state.opts || {};
    const current = options.mode === 'turn' ? 'turn' : 'all';
    if (current === nextMode) return;
    options.mode = nextMode;
    turnBarSetMode(state.bar, nextMode);
    if (typeof options.onChange === 'function') options.onChange(nextMode);
  }

  /**
   * 在 Diff 面板顶栏容器挂载「全部未提交 (N) ｜ 仅看本轮改动 (M)」分段切换胶囊。
   * opts: { mode: 'all'|'turn', turnFilesCount, allFilesCount, hasTurnData, onChange(nextMode) }
   * 幂等：重复挂载只原地更新现有节点（计数 / 激活态 / 空状态提示），不重复渲染。
   * 无本轮改动时保留计数展示，并附一条温和提示。
   */
  function mountTurnFilterBar(container, opts) {
    if (!container || typeof container.appendChild !== 'function') return null;
    ensureStyle();
    const options = Object.assign({}, opts || {});
    const mode = options.mode === 'turn' ? 'turn' : 'all';
    const turnCount = Math.max(0, Number(options.turnFilesCount) || 0);
    const allCount = Math.max(0, Number(options.allFilesCount) || 0);
    const hasTurnData = typeof options.hasTurnData === 'boolean' ? options.hasTurnData : turnCount > 0;

    let state = FILTER_BARS.get(container);
    if (!state || !state.bar || state.bar.parentNode !== container) {
      const bar = create('div', 'da-turn-filter');
      bar.dataset.daTurnFilter = '1';
      const tabAll = create('button', 'da-turn-tab');
      tabAll.type = 'button';
      tabAll.dataset.daMode = 'all';
      const tabTurn = create('button', 'da-turn-tab');
      tabTurn.type = 'button';
      tabTurn.dataset.daMode = 'turn';
      bar.appendChild(tabAll);
      bar.appendChild(tabTurn);
      // 事件只在首次创建时绑定：重复挂载不重复渲染、不重复绑定。
      tabAll.addEventListener('click', function () { turnBarActivate(container, 'all'); });
      tabTurn.addEventListener('click', function () { turnBarActivate(container, 'turn'); });
      container.appendChild(bar);
      state = { bar: bar, opts: options };
      FILTER_BARS.set(container, state);
    } else {
      state.opts = options;
    }

    const tabs = within(state.bar, '.da-turn-tab');
    const tabAll = tabs[0];
    const tabTurn = tabs[1];
    if (tabAll) tabAll.textContent = '全部未提交 (' + allCount + ')';
    if (tabTurn) tabTurn.textContent = hasTurnData ? '仅看本轮改动 (' + turnCount + ')' : '仅看本轮改动';
    turnBarSetMode(state.bar, mode);

    // 空状态温和提示：无本轮数据时展示，有数据后移除。
    let note = state.bar.querySelector('.da-turn-note');
    if (!hasTurnData) {
      if (!note) {
        note = create('span', 'da-turn-note');
        state.bar.appendChild(note);
      }
      note.textContent = mode === 'turn'
        ? '本轮暂无改动文件，当前展示全部未提交内容。'
        : '本轮暂无改动文件，可切换到「仅看本轮改动」核对。';
    } else if (note) {
      removeNode(note);
    }

    return state.bar;
  }

  // ---------- 公共入口 ----------

  /**
   * 对包含 .diff-file-card / .wb-diff 的容器做渐进增强。
   * 可重复调用：同一弹窗内切换文件后再次调用不会重复绑定事件。
   */
  function enhanceDiffPane(pane, opts) {
    if (!pane || typeof pane.querySelectorAll !== 'function') return null;
    ensureStyle();

    let entry = PANES.get(pane);
    if (entry) {
      entry.opts = Object.assign({}, entry.opts, opts || {});
      const nextScope = scopeOf(pane, entry.opts);
      if (nextScope !== entry.scopeKey) {
        entry.scopeKey = nextScope;
        if (pane.dataset) pane.dataset.diffAnnotationScope = nextScope;
      }
    } else {
      entry = {
        pane: pane,
        opts: Object.assign({}, opts || {}),
        scopeKey: scopeOf(pane, opts),
        openKey: '',
        composing: false,
        bound: false,
        rangeAnchor: null,    // Shift+点击圈选的起点锚点
        drag: null,           // 拖选圈选的临时状态
        suppressClick: false  // 拖选结束后吞掉紧跟的 click
      };
      PANES.set(pane, entry);
      REGISTRY.push(entry);
      if (pane.dataset) pane.dataset.diffAnnotationScope = entry.scopeKey;
      bind(entry);
    }

    within(pane, '.wb-diff').forEach(function (pre) {
      enhanceBlock(pre, entry.opts);
    });
    refresh(entry);
    return pane;
  }

  const api = {
    enhanceDiffPane: enhanceDiffPane,
    formatAnnotationsMarkdown: formatAnnotationsMarkdown,
    getAnnotations: getAnnotations,
    clearAnnotations: clearAnnotations,
    normalizeLineRange: normalizeLineRange,
    buildLineRangeText: buildLineRangeText,
    mountTurnFilterBar: mountTurnFilterBar,
    version: '1.1.0'
  };

  win.DiffAnnotations = api;
})();
