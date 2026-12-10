/**
 * 85_diff_annotations.js
 * 改动行内代码批注模块：为 Git 改动审查弹窗与子代理详情抽屉中的统一 diff
 * 提供行号解析、行内批注编辑器、批注汇总与“加入引用 / 立即返工”能力。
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
  let uidSeed = 0;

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
      file: item.file,
      kind: item.kind,
      side: item.side,
      line: item.line,
      oldLine: item.oldLine,
      newLine: item.newLine,
      startLine: item.startLine,
      endLine: item.endLine,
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

  /**
   * 将批注数组格式化为结构清晰的中文代码审查意见。
   * 输出包含文件路径、单行或行号范围、diff 代码摘录与批注意见。
   */
  function formatAnnotationsMarkdown(items) {
    const list = Array.isArray(items) ? items.filter(Boolean) : [];
    if (!list.length) return '';
    const out = ['请根据以下行内代码批注修改代码：', '', '## 代码批注汇总（' + list.length + ' 条）', ''];

    list.forEach(function (item, index) {
      const file = String(item.file || '未知文件').trim() || '未知文件';
      const startRaw = item.startLine != null ? item.startLine
        : (item.line != null ? item.line
          : (item.newLine != null ? item.newLine : item.oldLine));
      const start = Number(startRaw) || 0;
      const end = Number(item.endLine) || 0;
      const range = end > start ? '第 ' + start + '-' + end + ' 行' : '第 ' + start + ' 行';
      const approximate = item.approx ? '（估算行号）' : '';
      out.push('### ' + (index + 1) + '. `' + file + '` · ' + range + '（' + sideLabel(item) + '）' + approximate);

      const code = String(item.code == null ? '' : item.code).replace(/\r?\n$/, '');
      if (code) out.push('```diff', code, '```');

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
      '.da-row:hover .da-plus,.da-plus:focus-visible{opacity:1;color:var(--accent,#4f63eb)}',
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
      '.da-input{display:block;width:100%;box-sizing:border-box;min-height:64px;max-height:38vh;padding:8px 9px;border:1px solid var(--border,var(--line,rgba(15,23,42,.14)));border-radius:7px;background:var(--bg,#f6f7fa);color:var(--text,var(--ink,#141824));font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:16px;line-height:1.5;resize:vertical;outline:none}',
      '.da-input:focus{border-color:var(--accent,#4f63eb);box-shadow:0 0 0 2px rgba(79,99,235,.16)}',
      '.da-editor-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:7px}',
      '.da-hint{flex:1 1 100%;color:var(--text,var(--ink,#141824));opacity:.55;font-size:11.5px;order:-1}',
      '.da-action{border:1px solid var(--border,var(--line,rgba(15,23,42,.14)));border-radius:6px;background:var(--bg,#f6f7fa);color:var(--text,var(--ink,#141824));padding:5px 9px;font:500 12.5px/1.25 inherit;cursor:pointer;white-space:normal}',
      '.da-action:hover{border-color:var(--accent,#4f63eb)}',
      '.da-action[disabled]{opacity:.45;cursor:not-allowed}',
      '.da-primary{background:var(--accent,#4f63eb);border-color:var(--accent,#4f63eb);color:#fff}',
      '.da-danger{color:#d94862}',
      '.da-summary{position:sticky;top:0;z-index:6;display:flex;flex-wrap:wrap;align-items:center;gap:7px 10px;margin:0 0 8px;padding:8px 10px;border:1px solid var(--border,var(--line,rgba(15,23,42,.14)));border-radius:10px;background:#ffffff;background:var(--surface,#ffffff);color:var(--text,var(--ink,#141824));box-shadow:0 2px 8px rgba(15,23,42,.10),0 1px 2px rgba(0,0,0,.04)}',
      ':root[data-theme="dark"] .da-summary{background:#161922;background:var(--surface,#161922);border-color:rgba(255,255,255,.10);box-shadow:0 2px 10px rgba(0,0,0,.45)}',
      '.da-summary.is-active{border-color:var(--accent,#4f63eb);background:var(--surface,#fff);background:color-mix(in srgb,var(--accent,#4f63eb) 7%,var(--surface,#fff))}',
      '.da-summary-count{flex:1 1 160px;min-width:0;font:600 12.5px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;overflow-wrap:anywhere}',
      '.da-summary-count small{display:block;font-weight:400;opacity:.6;margin-top:1px}',
      '.da-summary-actions{display:flex;flex-wrap:wrap;gap:6px;max-width:100%}',
      '@media (max-width:640px){.da-summary{align-items:stretch}.da-summary-count{flex:1 1 100%}.da-summary-actions{width:100%}.da-summary-actions .da-action{flex:1 1 auto}.da-bubble,.da-editor{margin-left:8px}}'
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

  function closeEditor(entry) {
    const editor = within(entry.pane, '.da-editor')[0];
    if (editor) removeNode(editor);
    entry.openKey = '';
  }

  function openEditor(entry, key, rowHint) {
    const row = rowHint || findRow(entry.pane, key);
    if (!row || !row.dataset || !row.dataset.daKey) return;
    closeEditor(entry);

    const existing = itemOf(entry, key);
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
    // 纯文本标题：Linux 无 emoji 字体时 emoji 会显示为方框，这里改用干净的文字。
    title.textContent = '第 ' + line + ' 行 · 批注';
    const caret = create('span', 'da-bubble-caret');
    caret.textContent = '▾';
    head.appendChild(title);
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
    summary.classList.toggle('is-active', count > 0);
    const countNode = summary.querySelector ? summary.querySelector('.da-summary-count') : null;
    if (countNode) {
      countNode.textContent = count > 0
        ? '已添 ' + count + ' 条代码批注'
        : '点击代码行或行首「+」添加行内批注';
      if (count > 0 && !countNode.querySelector('small')) {
        const small = create('small');
        small.textContent = '批注只暂存在当前审查作用域，发送后自动清空。';
        countNode.appendChild(small);
      } else if (count === 0) {
        const small = countNode.querySelector ? countNode.querySelector('small') : null;
        if (small) removeNode(small);
      }
    }
    within(summary, '.da-action').forEach(function (button) {
      if (['attach', 'send', 'clear'].includes(button.dataset.daAct)) button.disabled = count === 0;
    });

    // 重新插入气泡，保证重绘 diff 后仍能按文件与行号找回批注。
    within(entry.pane, '.da-bubble').forEach(removeNode);
    within(entry.pane, '.da-row').forEach(function (row) { row.classList.remove('has-annotation'); });

    const rows = new Map();
    within(entry.pane, '.da-row').forEach(function (row) {
      if (row.dataset && row.dataset.daKey) rows.set(row.dataset.daKey, row);
    });
    box.items.forEach(function (item) {
      const row = rows.get(item.key);
      if (!row) return;
      row.classList.add('has-annotation');
      const bubble = makeBubble(item);
      if (row.nextSibling) row.parentNode.insertBefore(bubble, row.nextSibling);
      else row.parentNode.appendChild(bubble);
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
      openEditor(entry, plus.dataset.daKey || '');
      return;
    }

    const row = closest(target, '.da-row');
    if (!row || !row.dataset || !row.dataset.daKey) return;
    // 用户正在选择代码文本时不打断选择。
    try {
      if (win.getSelection && String(win.getSelection() || '').trim()) return;
    } catch (_) { /* 忽略 */ }
    openEditor(entry, row.dataset.daKey, row);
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
      const row = findRow(entry.pane, key);
      if (row) {
        // 直接把编辑器里的内容写入当前行对应的批注。
        saveEditor(entry, row.dataset.daKey);
      }
    }
  }

  function bind(entry) {
    if (entry.bound) return;
    entry.bound = true;
    entry.pane.addEventListener('click', function (event) { onPaneClick(entry, event); });
    entry.pane.addEventListener('keydown', function (event) { onPaneKeydown(entry, event); });
    entry.pane.addEventListener('compositionstart', function () { entry.composing = true; }, true);
    entry.pane.addEventListener('compositionend', function () { entry.composing = false; }, true);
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
        bound: false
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
    version: '1.0.0'
  };

  win.DiffAnnotations = api;
})();
