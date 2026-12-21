'use strict';
// 文件胶囊直达预览与 Antigravity 只读产物专项前端单测（真实构建产物 + 无头 Chromium）。
// 覆盖：胶囊 title、工作区/产物多标签共存与左侧树隔离、只读产物徽标与隐藏编辑/历史、
// 行号范围徽标/逐行渲染/居中滚动高亮、顶栏复制路径与防抖反馈、新标签页打开、
// Ctrl/Cmd/中键外开、Shift/Alt/目录复制、404/403 降级复制与明确原因提示。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { withBrowserSession, until, STANDARD_VIEWPORTS } = require('./helpers/browser_fixture.cjs');

const root = path.resolve(__dirname, '..');
const staticDir = path.join(root, 'static');
const ARTIFACT_REL = '.engine-accounts/agy/acct1/.gemini/antigravity-cli/brain/sess1/result.md';
const ARTIFACT_FULL = '/home/' + ARTIFACT_REL;
const ARTIFACT_INPUT = 'file://' + ARTIFACT_FULL;
const WORKSPACE_JS = 'file:///ws/src/app.js#L10-L20';
const WORKSPACE_JS_PATH = '/ws/src/app.js:10-20';
const WORKSPACE_JS_FULL = '/ws/src/app.js';

const appSource = fs.readFileSync(path.join(staticDir, 'app.js'), 'utf8');
const scrollSpy = `  if (typeof scrollChildIntoContainer === 'function') {
    const __origScrollChild = scrollChildIntoContainer;
    scrollChildIntoContainer = function (a, b, c) {
      const child = (b && typeof b === 'object' && (b.nodeType || typeof b.getBoundingClientRect === 'function')) ? b : a;
      const opts = child === b ? c : b;
      if (Array.isArray(window.__scrollCalls) && child && typeof child === 'object') {
        window.__scrollCalls.push({ cls: String(child.className || ''), line: child.dataset ? child.dataset.line || '' : '', block: (opts && opts.block) || '' });
      }
      return __origScrollChild.apply(this, arguments);
    };
  }
`;
const runtime = appSource.replace('  init();',
  scrollSpy + `  Object.assign(globalThis,{state,bindEvents,syncControlsUI,closeSheet,showToast,renderMarkdown,CoworkPreviewBoard});\n  window.__uxReady=true;`);
assert.ok(runtime !== appSource, '未能注入测试入口（app.js 缺少 init();）');
const page = fs.readFileSync(path.join(staticDir, 'index.html'), 'utf8')
  .replace(/<script defer src="\/static\/app\.js[^"]*"><\/script>/, '<script defer src="/runtime.js"></script>');
assert.ok(page.includes('/runtime.js'), 'index.html 未切换到测试运行时');

const TREE = {
  workspace: '/ws',
  nodes: [
    { name: 'src', rel_path: 'src', is_dir: true, children: [
      { name: 'app.js', rel_path: 'src/app.js', is_dir: false, kind: 'code', size: 1200 },
    ] },
    { name: 'README.md', rel_path: 'README.md', is_dir: false, kind: 'markdown', size: 64 },
  ],
};

const jsLines = Array.from({ length: 30 }, (_, i) => 'export const line' + (i + 1) + ' = ' + (i + 1) + ';').join('\n');

function resolveResponse(rawPath) {
  const value = String(rawPath || '');
  if (value.includes('missing.txt')) return { status: 404, body: { detail: '文件不存在' } };
  if (value.includes('secret.txt') || value.includes('outside')) {
    return { status: 403, body: { detail: '路径不在已授权工作区或产物目录内' } };
  }
  if (value.includes('result.md')) {
    return {
      ok: true, scope: 'artifact', readonly: true, workspace_dir: '__artifact__',
      rel_path: ARTIFACT_REL, full_path: ARTIFACT_FULL, name: 'result.md',
      is_dir: false, line_start: null, line_end: null,
    };
  }
  if (value.includes('README.md')) {
    const lineMatch = /:(\d+)(?:-(\d+))?$/.exec(value);
    return {
      ok: true, scope: 'workspace', readonly: false, workspace_dir: '/ws',
      rel_path: 'README.md', full_path: '/ws/README.md', name: 'README.md',
      is_dir: false,
      line_start: lineMatch ? Number(lineMatch[1]) : null,
      line_end: lineMatch ? Number(lineMatch[2] || lineMatch[1]) : null,
    };
  }
  if (value.includes('app.js')) {
    const lineMatch = /:(\d+)(?:-(\d+))?$/.exec(value);
    return {
      ok: true, scope: 'workspace', readonly: false, workspace_dir: '/ws',
      rel_path: 'src/app.js', full_path: WORKSPACE_JS_FULL, name: 'app.js',
      is_dir: false,
      line_start: lineMatch ? Number(lineMatch[1]) : null,
      line_end: lineMatch ? Number(lineMatch[2] || lineMatch[1]) : null,
    };
  }
  return { status: 404, body: { detail: '文件不存在' } };
}

function fileResponse(url) {
  const rel = url.searchParams.get('path') || '';
  if (rel === 'src/app.js') {
    return {
      rel_path: rel, kind: 'code', content: jsLines, line_count: 30,
      size: 1200, etag: 'e-app', full_path: WORKSPACE_JS_FULL,
    };
  }
  if (rel === ARTIFACT_REL) {
    return {
      rel_path: rel, kind: 'markdown', content: '# 产物结果\n\n第二行\n第三行\n',
      rendered_html: '<h1>产物结果</h1><p>第二行</p><p>第三行</p>',
      line_count: 4, size: 48, etag: 'e-art', readonly: true, scope: 'artifact',
      full_path: ARTIFACT_FULL,
    };
  }
  if (rel === 'README.md') {
    return {
      rel_path: rel, kind: 'markdown', content: '# 说明\n第二行\n第三行\n第四行\n',
      rendered_html: '<h1>说明</h1><p>第二行</p>',
      line_count: 4, size: 64, etag: 'e-md', full_path: '/ws/README.md',
    };
  }
  return { rel_path: rel, kind: 'text', content: '', etag: 'e-other' };
}

async function scenario() {
  const ARTIFACT_REL = '.engine-accounts/agy/acct1/.gemini/antigravity-cli/brain/sess1/result.md';
  const ARTIFACT_FULL = '/home/' + ARTIFACT_REL;
  const ARTIFACT_INPUT = 'file://' + ARTIFACT_FULL;
  const WORKSPACE_JS = 'file:///ws/src/app.js#L10-L20';
  const WORKSPACE_JS_PATH = '/ws/src/app.js:10-20';
  const WORKSPACE_JS_FULL = '/ws/src/app.js';
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));
  async function waitFor(fn, label, timeout = 5000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (fn()) return;
      await tick(20);
    }
    throw new Error('等待超时：' + label);
  }

  window.__copied = [];
  window.__opened = [];
  window.__scrollCalls = [];
  try {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async text => { window.__copied.push(String(text)); } },
      configurable: true,
    });
  } catch (_) {}
  const originalOpen = window.open;
  window.open = (url, target, features) => {
    window.__opened.push({ url: String(url || ''), target: String(target || ''), features: String(features || '') });
    return null;
  };
  const recordScrollCall = (target, options) => {
    if (!target || typeof target !== 'object') return;
    window.__scrollCalls.push({
      cls: String(target.className || ''), line: target.dataset ? target.dataset.line || '' : '',
      block: options && options.block || '',
    });
  };
  const originalScroll = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (options) {
    recordScrollCall(this, options);
    try { return originalScroll.call(this, options); } catch (_) { return undefined; }
  };

  Object.assign(state, {
    activeThreadId: 'ux-thread',
    threads: [],
    messages: [],
    engines: [],
    selectedEngine: '',
    selectedModel: '',
    selectedWorkspace: { dir: '/ws', path: '/ws', name: 'WS' },
    workspaceDir: '/ws',
  });
  state.uiPrefs = state.uiPrefs || {};
  state.uiPrefs.drawer_open = false;
  state.uiPrefs.drawer_pinned = false;
  if (typeof bindEvents === 'function') bindEvents();
  if (typeof syncControlsUI === 'function') syncControlsUI();
  await tick(40);
  const lock = document.getElementById('lockOverlay');
  if (lock) lock.hidden = true;
  check(typeof renderMarkdown === 'function', 'renderMarkdown 未暴露');
  check(window.TailAIPreviewBridge && typeof window.TailAIPreviewBridge.openPreviewByPath === 'function',
    'TailAIPreviewBridge 未就绪');

  const box = document.createElement('div');
  box.id = 'uxChipBox';
  document.body.appendChild(box);
  let chipSeq = 0;
  function mountChip(label, href) {
    const holder = document.createElement('div');
    holder.innerHTML = renderMarkdown('[' + label + '](' + href + ')', 'uxmd' + (++chipSeq));
    box.appendChild(holder);
    const chip = holder.querySelector('[data-copy-path]');
    check(chip, '未能渲染文件胶囊：' + href);
    return chip;
  }
  function toastText() {
    const el = document.getElementById('uxToast');
    return el ? String(el.textContent || '') : '';
  }
  const preview = CoworkPreviewBoard.preview;
  function resetPreview() {
    if (typeof closeSheet === 'function') closeSheet();
    preview.tabs.length = 0;
    preview.active = 0;
    preview.workspace = '';
    preview.tree = [];
    preview.dev = { url: '', annotate: false };
  }

  // 1. 00_state_markdown.js：非目录胶囊与目录胶囊 title / 数据属性
  const fileHtml = renderMarkdown('[脚本](file:///ws/src/app.js#L10-L20)', 'ux-title-file');
  check(fileHtml.includes('data-copy-path="/ws/src/app.js:10-20"'), '非目录胶囊缺少行号路径');
  const fileHolder = document.createElement('div');
  fileHolder.innerHTML = fileHtml;
  const fileChip = fileHolder.querySelector('[data-copy-path]');
  check(fileChip && !fileChip.hasAttribute('data-file-kind'), '非目录胶囊不应带 data-file-kind=dir');
  check(fileChip.title.includes('点击预览') && fileChip.title.includes('Ctrl/中键') && fileChip.title.includes('Shift+点击复制路径'),
    '非目录胶囊 title 文案不符合预期：' + fileChip.title);
  const dirHtml = renderMarkdown('[产物目录](file:///home/artifacts/brain/sess1)', 'ux-title-dir');  // privacy-audit: ignore
  const dirHolder = document.createElement('div');
  dirHolder.innerHTML = dirHtml;
  const dirChip = dirHolder.querySelector('[data-copy-path]');
  check(dirChip && dirChip.dataset.fileKind === 'dir', '目录胶囊应带 data-file-kind=dir');
  check(dirChip.title.includes('目录：') && dirChip.title.includes('点击复制路径'),
    '目录胶囊 title 文案不符合预期：' + dirChip.title);

  // 2. 单击打开工作区文件（带行号）+ 行号徽标/高亮/一次性居中滚动
  resetPreview();
  const jsChip = mountChip('脚本', WORKSPACE_JS);
  jsChip.click();
  await waitFor(() => preview.tabs.length === 1 && document.querySelector('.pv-code-line.is-line-highlight'),
    '工作区文件预览与行高亮未渲染');
  const wsTab = preview.tabs[0];
  check(wsTab.rel === 'src/app.js' && wsTab.fullPath === WORKSPACE_JS_FULL, '工作区标签路径不正确');
  check(wsTab.lineStart === 10 && wsTab.lineEnd === 20, '工作区标签行号范围不正确');
  const meta = document.querySelector('.pv-meta-bar');
  check(meta, '元信息条缺失');
  const rangeChip = meta.querySelector('.pv-meta-chip.is-line-range');
  check(rangeChip && rangeChip.textContent === 'L10\u2013L20', '行号范围徽标应为 L10–L20，实际=' + (rangeChip && rangeChip.textContent));
  const highlighted = Array.from(document.querySelectorAll('.pv-code-line.is-line-highlight'));
  check(highlighted.length === 11, '高亮行数量应为 11，实际=' + highlighted.length);
  check(highlighted[0].dataset.line === '10' && highlighted[highlighted.length - 1].dataset.line === '20',
    '高亮行范围应为 10–20');
  check(highlighted[0].querySelector('.pv-line-no').textContent === '10', '行号列应显示 10');
  check(highlighted[0].querySelector('.pv-line-text').textContent.includes('line10'), '行文本内容不正确');
  const scrollHits = () => window.__scrollCalls.filter(item => item.line === '10' && item.cls.includes('is-line-highlight'));
  check(scrollHits().length === 1, '应触发一次高亮行居中滚动，实际=' + scrollHits().length);
  check(scrollHits()[0].block === 'center', '高亮行滚动应使用 block:center，实际=' + scrollHits()[0].block);
  const activeTabBtn = document.querySelector('.ptab.is-active');
  check(activeTabBtn, '页签未渲染');
  activeTabBtn.click();
  await tick(30);
  check(scrollHits().length === 1, '同一行号区间重复渲染不应再次滚动，实际=' + scrollHits().length);

  // 3. 单击打开 brain/ 只读产物：与工作区文件共存多标签，不覆盖、不污染左侧树
  const treeBefore = document.querySelectorAll('.ptree-file').length;
  const treeTextBefore = document.querySelector('.ptree').textContent;
  const artifactChip = mountChip('结果', ARTIFACT_INPUT);
  artifactChip.click();
  await waitFor(() => preview.tabs.length === 2 && preview.tabs[1] && preview.tabs[1].scope === 'artifact'
    && document.querySelector('.pv-meta-chip.is-artifact'), '产物只读标签未打开');
  check(preview.workspace === '/ws', '产物预览不应改写当前工作区锚定');
  check(preview.tabs[0].rel === 'src/app.js', '工作区标签被产物覆盖');
  check(preview.tabs[1].rel === ARTIFACT_REL && preview.tabs[1].readonly === true, '产物标签应为只读独立标签');
  check(document.querySelectorAll('.ptab').length === 2, '应同时保留 2 个独立标签页');
  check(document.querySelectorAll('.ptab.is-artifact').length === 1, '产物标签应带 .is-artifact');
  const artifactMetaChip = document.querySelector('.pv-meta-chip.is-artifact');
  check(artifactMetaChip && artifactMetaChip.textContent === '产物 \u00b7 只读',
    '产物徽标应为「产物 · 只读」，实际=' + (artifactMetaChip && artifactMetaChip.textContent));
  check(!document.getElementById('pvToggle'), '产物只读标签不应出现编辑按钮');
  check(!document.getElementById('pvSave'), '产物只读标签不应出现保存按钮');
  check(!document.getElementById('pvHistory'), '产物只读标签不应出现版本历史按钮');
  check(document.querySelector('.ptree').textContent === treeTextBefore
    && document.querySelectorAll('.ptree-file').length === treeBefore, '左侧工作区树不应被产物标签污染');
  check(!document.querySelector('.ptree').textContent.includes('result.md'), '产物文件不应进入左侧工作区树');
  await waitFor(() => document.querySelector('.pbody').textContent.includes('产物结果'), '产物正文未渲染');

  // 4. 顶栏复制路径：复制完整路径、✓ 已复制 1400ms 恢复且按钮宽度不抖动
  const copyBtn = document.getElementById('pvCopyPath');
  check(copyBtn, '缺少 #pvCopyPath');
  const copyWidthBefore = copyBtn.getBoundingClientRect().width;
  copyBtn.click();
  await waitFor(() => window.__copied.includes(ARTIFACT_FULL), '复制路径未写入完整产物路径');
  await waitFor(() => copyBtn.textContent.includes('\u2713 已复制'), '复制按钮应短暂显示 ✓ 已复制，实际=' + copyBtn.textContent);
  const copyWidthAfter = copyBtn.getBoundingClientRect().width;
  check(Math.abs(copyWidthAfter - copyWidthBefore) <= 1,
    '复制按钮状态切换应保持宽度稳定：' + copyWidthBefore + ' vs ' + copyWidthAfter);
  await tick(1500);
  check(copyBtn.textContent.includes('复制路径') && !copyBtn.textContent.includes('已复制'),
    '复制按钮 1400ms 后应恢复为复制路径，实际=' + copyBtn.textContent);

  // 5. 顶栏新标签页打开
  const newTabBtn = document.getElementById('pvOpenNewTab');
  check(newTabBtn, '缺少 #pvOpenNewTab');
  newTabBtn.click();
  await tick(20);
  check(window.__opened.length === 1, '顶栏新标签页打开应调用 window.open');
  const artifactOpenUrl = window.__opened[0].url;
  check(artifactOpenUrl.startsWith('/file-preview?'), '新标签页地址应为 /file-preview?...，实际=' + artifactOpenUrl);
  check(artifactOpenUrl.includes('scope=artifact') && artifactOpenUrl.includes('path=' + encodeURIComponent(ARTIFACT_REL)),
    '产物新标签页地址缺少 scope/path：' + artifactOpenUrl);
  check(window.__opened[0].target === '_blank', '新标签页打开 target 应为 _blank');

  // 切回工作区标签，验证行号带入独立预览地址
  document.querySelectorAll('.ptab')[0].click();
  await tick(30);
  document.getElementById('pvOpenNewTab').click();
  await tick(20);
  check(window.__opened.length === 2, '工作区标签新标签页打开未调用 window.open');
  const wsOpenUrl = window.__opened[1].url;
  check(wsOpenUrl.startsWith('/file-preview?') && wsOpenUrl.includes('line_start=10') && wsOpenUrl.includes('line_end=20')
    && wsOpenUrl.includes('path=' + encodeURIComponent('src/app.js')), '工作区新标签页地址应携带路径与行号：' + wsOpenUrl);

  // 6. Ctrl/Cmd+点击与中键 auxclick：打开 /file-preview?raw=...
  window.__opened.length = 0;
  const modChip = mountChip('脚本', WORKSPACE_JS);
  const ctrlEv = new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true });
  modChip.dispatchEvent(ctrlEv);
  await tick(20);
  check(ctrlEv.defaultPrevented, 'Ctrl+点击应阻止默认行为');
  check(window.__opened.length === 1 && window.__opened[0].url.startsWith('/file-preview?raw='),
    'Ctrl+点击应打开 /file-preview?raw=...');
  check(decodeURIComponent(window.__opened[0].url).includes(WORKSPACE_JS_PATH),
    'Ctrl+点击地址应包含完整路径与行号');
  const metaEv = new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true });
  modChip.dispatchEvent(metaEv);
  await tick(20);
  check(metaEv.defaultPrevented && window.__opened.length === 2 && window.__opened[1].url.startsWith('/file-preview?raw='),
    'Cmd+点击应打开 /file-preview?raw=...');
  const auxEv = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 });
  modChip.dispatchEvent(auxEv);
  await tick(20);
  check(auxEv.defaultPrevented && window.__opened.length === 3 && window.__opened[2].url.startsWith('/file-preview?raw='),
    '鼠标中键 auxclick 应打开 /file-preview?raw=...');

  // 7. Shift/Alt+点击及目录胶囊直接复制路径，不触发预览/外开
  window.__opened.length = 0;
  const copiedBefore = window.__copied.length;
  const shiftEv = new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true });
  modChip.dispatchEvent(shiftEv);
  await tick(20);
  check(window.__copied.length === copiedBefore + 1 && window.__copied[window.__copied.length - 1] === WORKSPACE_JS_PATH,
    'Shift+点击应直接复制路径');
  check(toastText() === '已复制文件路径', 'Shift+点击提示不正确：' + toastText());
  const altEv = new MouseEvent('click', { bubbles: true, cancelable: true, altKey: true });
  modChip.dispatchEvent(altEv);
  await tick(20);
  check(window.__copied.length === copiedBefore + 2 && toastText() === '已复制文件路径', 'Alt+点击应直接复制路径');
  const dirChip2 = mountChip('产物目录', 'file:///home/artifacts/brain/sess1');  // privacy-audit: ignore
  dirChip2.click();
  await tick(20);
  check(window.__copied[window.__copied.length - 1] === '/home/artifacts/brain/sess1', '目录胶囊应复制目录路径');  // privacy-audit: ignore
  check(toastText() === '已复制目录路径', '目录胶囊提示不正确：' + toastText());
  check(window.__opened.length === 0, 'Shift/Alt/目录点击不应触发新标签页打开');
  check(preview.tabs.length === 2, 'Shift/Alt/目录点击不应新增预览标签');

  // 8. 预览失败 404/403 降级复制并提示 <reason>，已复制路径
  const missingChip = mountChip('缺失', 'file:///ws/missing.txt');
  missingChip.click();
  await waitFor(() => toastText() === '文件不存在，已复制路径', '404 降级提示未出现：' + toastText());
  check(window.__copied[window.__copied.length - 1] === '/ws/missing.txt', '404 降级应复制原路径');
  const forbiddenChip = mountChip('越界', 'file:///outside/secret.txt');
  forbiddenChip.click();
  await waitFor(() => toastText() === '路径不在已授权工作区或产物目录内，已复制路径',
    '403 降级提示未出现：' + toastText());
  check(window.__copied[window.__copied.length - 1] === '/outside/secret.txt', '403 降级应复制原路径');
  check(preview.tabs.length === 2, '预览失败不应新增标签页');

  // 无 reason 时统一提示「无法预览，已复制文件路径」
  const bridge = window.TailAIPreviewBridge;
  const originalResolve = bridge.openPreviewByPath;
  bridge.openPreviewByPath = async () => ({ ok: false, reason: '' });
  const noReasonChip = mountChip('无原因', 'file:///ws/no-reason.txt');
  noReasonChip.click();
  await waitFor(() => toastText() === '无法预览，已复制文件路径', '无 reason 降级提示未出现：' + toastText());
  bridge.openPreviewByPath = originalResolve;
  check(window.__copied[window.__copied.length - 1] === '/ws/no-reason.txt', '无 reason 降级应复制原路径');

  // 9. Markdown 带行号打开时按源码行渲染并高亮
  const mdChip = mountChip('说明', 'file:///ws/README.md#L2-L3');
  mdChip.click();
  await waitFor(() => preview.tabs.length === 3 && preview.tabs[2].rel === 'README.md'
    && document.querySelectorAll('.pv-code-line.is-line-highlight').length === 2, 'Markdown 源码行高亮未渲染');
  const mdHighlighted = Array.from(document.querySelectorAll('.pv-code-line.is-line-highlight'));
  check(mdHighlighted[0].dataset.line === '2' && mdHighlighted[1].dataset.line === '3', 'Markdown 高亮行号应为 2–3');
  check(document.querySelector('.pv-meta-chip.is-line-range').textContent === 'L2\u2013L3', 'Markdown 行号徽标应为 L2–L3');

  // 10. 新样式基础断言（明暗主题高亮清晰、按钮不折行不收缩、产物徽标区分）
  const normalLine = document.querySelector('.pv-code-line:not(.is-line-highlight)');
  const highlightLine = document.querySelector('.pv-code-line.is-line-highlight');
  check(normalLine && highlightLine, '缺少普通/高亮代码行');
  const lightNormalBg = getComputedStyle(normalLine).backgroundColor;
  const lightHlBg = getComputedStyle(highlightLine).backgroundColor;
  check(lightNormalBg !== lightHlBg, '亮色主题高亮行背景应与普通行区分');
  check(getComputedStyle(highlightLine).boxShadow !== 'none', '高亮行应有左侧指示线');
  document.documentElement.setAttribute('data-theme', 'dark');
  const darkHlBg = getComputedStyle(highlightLine).backgroundColor;
  check(darkHlBg !== lightHlBg && darkHlBg !== getComputedStyle(normalLine).backgroundColor,
    '暗色主题高亮行背景应清晰区分');
  document.documentElement.setAttribute('data-theme', 'light');
  const opBtn = document.getElementById('pvCopyPath');
  check(getComputedStyle(opBtn).whiteSpace === 'nowrap' && getComputedStyle(opBtn).flexShrink === '0',
    '顶栏按钮应 nowrap 且 flex-shrink:0');
  check(parseFloat(getComputedStyle(opBtn).minWidth) >= 80, '顶栏复制按钮应有合理最小宽');
  const artifactChipStyle = getComputedStyle(document.querySelector('.pv-meta-chip.is-artifact') || artifactMetaChip);
  check(artifactChipStyle.borderStyle !== 'none', '产物只读徽标应具备清晰边框');

  return { tabs: preview.tabs.map(t => ({ rel: t.rel, workspace: t.workspace, scope: t.scope })) };
}

(async () => {
  const css = fs.readFileSync(path.join(staticDir, 'app.css'), 'utf8');
  for (const marker of ['.pv-code-lines', '.pv-code-line', '.pv-line-no', '.pv-line-text',
    '.pv-code-line.is-line-highlight', '.pv-meta-chip.is-artifact', '.ptab.is-artifact',
    '#sheetBody #pvCopyPath']) {
    assert.ok(css.includes(marker), 'static/app.css 缺少样式 ' + marker);
  }
  assert.ok(!/transition\s*:\s*all/i.test(css), 'static/app.css 禁止 transition:all');
  const previewCss = css.slice(css.indexOf('#sheetBody .preview-board'), css.indexOf('.push-settings-block'));
  assert.ok(!previewCss.includes('backdrop-filter'), '预览样式禁止毛玻璃 backdrop-filter');
  assert.ok(!/gradient\([^)]*\)\s*;?[^}]*background-clip\s*:\s*text/i.test(previewCss), '预览样式禁止渐变文字');

  await withBrowserSession({
    page, runtime,
    waitFor: 'window.__uxReady === true',
    apiMocks: {
      '/api/preview/resolve': ({ url }) => resolveResponse(url.searchParams.get('path') || ''),
      '/api/preview/file': ({ url }) => fileResponse(url),
      '/api/preview/tree': { workspace: '/ws', nodes: TREE.nodes },
      '/api/preview/tools': { officecli: { available: true }, soffice: { available: true }, pdf_ready: true },
    },
  }, async session => {
    const result = await session.evaluate(`(${scenario.toString()})()`);
    assert.strictEqual(result.tabs.length, 3, '最终应保留 3 个独立标签页');
    const workspaceTabs = result.tabs.filter(t => t.scope !== 'artifact');
    const artifactTabs = result.tabs.filter(t => t.scope === 'artifact');
    assert.ok(workspaceTabs.length === 2 && artifactTabs.length === 1, '工作区与产物标签应独立共存');
    // 真实切换平板竖屏 / 手机端视口复核零横向溢出
    for (const vp of [STANDARD_VIEWPORTS[2], STANDARD_VIEWPORTS[3]]) {
      await session.setViewport(vp);
      await new Promise(resolve => setTimeout(resolve, 120));
      const overflow = await session.evaluate(`(() => {
        const pick = sel => { const el = document.querySelector(sel); return el ? [el.scrollWidth, el.clientWidth] : [0, 0]; };
        return {
          doc: [document.documentElement.scrollWidth, window.innerWidth],
          right: pick('.preview-right'), meta: pick('.pv-meta-bar'), pops: pick('.pops'), code: pick('.pv-code-lines'),
        };
      })()`);
      for (const [name, pair] of Object.entries(overflow)) {
        assert.ok(pair[0] <= pair[1] + 1, vp.name + ' ' + name + ' 横向溢出 ' + pair[0] + '>' + pair[1]);
      }
    }
    console.log('文件胶囊直达预览与 Antigravity 只读产物专项单测全部通过');
  });
})().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
