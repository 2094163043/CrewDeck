'use strict';
// 通用局部滚动函数、空白首屏浮层贴触发胶囊朝上展开与声明式锁屏清理的源码级回归。
// 直接读取 static/src 源码并在 VM 沙箱中执行目标函数，避免依赖预构建的 static/app.js。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

const shellSource = read('static/src/10_shell_threads.js');
const composerSource = read('static/src/60_composer_commands.js');
const previewSource = read('static/src/80_cowork_preview_board.js');
const paletteSource = read('static/src/84_ux_palette_undo.js');
const motionSource = read('static/src/88_motion_craft.js');

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `源码缺少起点标记：${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `源码缺少终点标记：${endMarker}`);
  return source.slice(start, end);
}

// ---------- 1. scrollChildIntoContainer 局部滚动 ----------
function verifyScrollChildIntoContainer() {
  const fnSource = sliceBetween(
    shellSource,
    '  function scrollChildIntoContainer(container, child, opts = {}) {',
    '  // 隐藏锚点兜底：'
  );
  assert.match(shellSource, /if \(typeof window !== 'undefined'\) window\.scrollChildIntoContainer = scrollChildIntoContainer;/,
    '10_shell_threads.js 应将 scrollChildIntoContainer 挂到 window 供全局共享');

  const body = { nodeType: 1 };
  const document = { body, documentElement: { nodeType: 1 } };
  const ctx = {
    document,
    window: {},
    getComputedStyle: el => el.style || {},
  };
  vm.createContext(ctx);
  vm.runInContext(`${fnSource}\nthis.__scrollChildIntoContainer = scrollChildIntoContainer;`, ctx);
  const scroll = ctx.__scrollChildIntoContainer || ctx.scrollChildIntoContainer;
  assert.equal(typeof scroll, 'function', 'scrollChildIntoContainer 应为函数');
  assert.equal(typeof ctx.window.scrollChildIntoContainer, 'function', 'window.scrollChildIntoContainer 应可调用');

  let nativeCalls = 0;
  const outer = {
    style: { overflowY: 'auto' },
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 2000,
    clientHeight: 800,
    parentElement: body,
    parentNode: body,
    getBoundingClientRect: () => ({ top: 0, bottom: 800, left: 0, right: 1000, width: 1000, height: 800 }),
    scrollIntoView() { nativeCalls += 1; },
  };
  const inner = {
    style: { overflowY: 'auto' },
    scrollTop: 100,
    scrollLeft: 0,
    scrollHeight: 1000,
    clientHeight: 200,
    scrollWidth: 1000,
    clientWidth: 300,
    parentElement: outer,
    parentNode: outer,
    getBoundingClientRect: () => ({ top: 200, bottom: 400, left: 50, right: 350, width: 300, height: 200 }),
    scrollIntoView() { nativeCalls += 1; },
  };
  const child = {
    parentElement: inner,
    parentNode: inner,
    getBoundingClientRect: () => ({ top: 500, bottom: 530, left: 60, right: 200, width: 140, height: 30 }),
    scrollIntoView() { nativeCalls += 1; },
  };

  // 显式容器 nearest：只滚目标容器，外层与页面滚动保持为 0，绝不触发原生 scrollIntoView。
  assert.equal(scroll(inner, child, { block: 'nearest' }), true);
  assert.equal(inner.scrollTop, 230, 'nearest 应将子元素底部对齐到容器底部');
  assert.equal(outer.scrollTop, 0, '不得牵动外层滚动容器');
  assert.equal(inner.scrollLeft, 0);
  assert.equal(nativeCalls, 0, '不得调用原生 scrollIntoView');

  // 自动向上查找最近可滚祖先：只传 child 也应命中 inner 而非 outer。
  inner.scrollTop = 100;
  assert.equal(scroll(child), true);
  assert.equal(inner.scrollTop, 230, '自动查找最近可滚祖先应滚动 inner');
  assert.equal(outer.scrollTop, 0, '自动查找不得越过 inner 滚动外层');

  // center 与 start 语义。
  inner.scrollTop = 100;
  scroll(inner, child, { block: 'center' });
  assert.equal(inner.scrollTop, 315, 'center 应将子元素居中到容器可视区');
  inner.scrollTop = 100;
  scroll(inner, child, { block: 'start' });
  assert.equal(inner.scrollTop, 400, 'start 应将子元素顶部对齐到容器顶部');

  // 子元素在容器上方时 nearest 回滚到可见位置。
  const aboveChild = {
    parentElement: inner,
    parentNode: inner,
    getBoundingClientRect: () => ({ top: 150, bottom: 180, left: 60, right: 200, width: 140, height: 30 }),
  };
  inner.scrollTop = 100;
  scroll(inner, aboveChild, { block: 'nearest' });
  assert.equal(inner.scrollTop, 50, '上方溢出应回滚到子元素顶部');

  // 必要时调整 scrollLeft。
  const rightChild = {
    parentElement: inner,
    parentNode: inner,
    getBoundingClientRect: () => ({ top: 210, bottom: 240, left: 500, right: 600, width: 100, height: 30 }),
  };
  inner.scrollTop = 100;
  inner.scrollLeft = 0;
  scroll(inner, rightChild, { block: 'nearest', inline: 'nearest' });
  assert.equal(inner.scrollLeft, 250, '横向溢出应仅调整目标容器 scrollLeft');
  assert.equal(outer.scrollLeft, 0, '不得牵动外层横向滚动');

  // 非标准 mock 缺少几何接口时应优雅降级且不抛错。
  const noRectContainer = { scrollTop: 0 };
  const noRectChild = {};
  assert.doesNotThrow(() => scroll(noRectContainer, noRectChild));
  assert.equal(noRectContainer.scrollTop, 0);

  console.log('Unit OK: scrollChildIntoContainer 仅滚动目标容器，支持 nearest/center/start 与自动查找可滚祖先');
}

// ---------- 2. 空白首屏 placeComposerPopover 贴触发胶囊朝上展开 ----------
function loadPopoverModule() {
  const source = sliceBetween(shellSource, '  function popoverBounds(){', '  function syncSidebarToggleAria() {');
  const state = {
    empty: true,
    islandRect: { top: 350, bottom: 450, left: 100, right: 800, width: 700, height: 100 },
    headerBottom: 0,
  };
  const mainStage = { classList: { contains: name => name === 'is-empty' && state.empty } };
  const island = { getBoundingClientRect: () => state.islandRect };
  const floatingHeader = { getBoundingClientRect: () => ({ top: 0, bottom: state.headerBottom, left: 0, right: 900, width: 900, height: state.headerBottom }) };
  const hero = { getBoundingClientRect: () => ({ top: 250, bottom: 330, left: 200, right: 700, width: 500, height: 80 }) };
  const document = {
    getElementById: id => (id === 'mainStage' ? mainStage : null),
    querySelector: selector => {
      if (selector === '#mainStage') return mainStage;
      if (selector === '.composer-island') return island;
      if (selector === '.floating-header') return floatingHeader;
      if (selector === '#emptyHero') return hero;
      return null;
    },
  };
  const window = { visualViewport: null, innerWidth: 900, innerHeight: 900 };
  const ctx = {
    document,
    window,
    innerWidth: 900,
    innerHeight: 900,
    getComputedStyle: el => el.style || {},
  };
  vm.createContext(ctx);
  vm.runInContext(`${source}\nthis.__place = placeComposerPopover; this.__scroll = scrollChildIntoContainer;`, ctx);
  return {
    state,
    hero,
    place: ctx.__place || ctx.placeComposerPopover,
    scroll: ctx.__scroll || ctx.scrollChildIntoContainer,
  };
}

function makePop() {
  const attrs = new Map();
  return {
    style: {},
    offsetWidth: 320,
    attrs,
    setAttribute(name, value) { attrs.set(name, String(value)); },
    removeAttribute(name) { attrs.delete(name); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
  };
}

function verifyEmptyStagePopoverPlacement() {
  const { state, hero, place } = loadPopoverModule();
  const chipRect = { left: 220, top: 410, right: 280, bottom: 432, width: 60, height: 22 };

  for (const id of ['contextPopover', 'quotaPopover']) {
    const pop = makePop();
    pop.id = id;
    place(pop, chipRect);
    assert.equal(pop.getAttribute('data-placement-dir'), null, `${id} 在空白首屏应统一朝上展开且不标记 data-placement-dir`);
    assert.equal(pop.style.top, 'auto', `${id} 朝上展开时 top 应为 auto`);
    assert.equal(pop.style.bottom, '498px', `${id} 底边应紧贴触发胶囊上沿上方 8px`);
    assert.equal(pop.style.maxHeight, '394px', `${id} 的 maxHeight 应等于触发胶囊上方可用高度`);
    assert.equal(pop.getAttribute('data-tight-space'), null, `${id} 已彻底删除 data-tight-space 压扁标记，空间偏紧也不再启用`);
  }

  // 输入岛靠下时仍贴触发胶囊上沿朝上展开，并清理历史残留的 data-placement-dir；不再使用 data-tight-space 压扁标记。
  state.islandRect = { top: 650, bottom: 750, left: 100, right: 800, width: 700, height: 100 };
  const lowChip = { left: 220, top: 710, right: 280, bottom: 732, width: 60, height: 22 };
  const tightPop = makePop();
  tightPop.setAttribute('data-placement-dir', 'below');
  place(tightPop, lowChip);
  assert.equal(tightPop.getAttribute('data-placement-dir'), null, '朝上展开时应清理 data-placement-dir');
  assert.equal(tightPop.getAttribute('data-tight-space'), null, '不得再设置 data-tight-space 压扁标记');
  assert.equal(tightPop.style.top, 'auto', '靠下输入岛朝上展开时 top 应为 auto');
  assert.equal(tightPop.style.bottom, '198px', '靠下输入岛朝上展开时底边应紧贴触发胶囊上沿上方 8px');
  assert.equal(tightPop.style.maxHeight, '694px', '靠下输入岛朝上展开时 maxHeight 应等于触发胶囊上方可用高度');

  // 顶栏按钮锚点上方无空间，按锚点下方展开并标记 below，不复用输入岛贴胶囊口径。
  state.islandRect = { top: 350, bottom: 450, left: 100, right: 800, width: 700, height: 100 };
  const topRect = { left: 220, top: 12, right: 280, bottom: 40, width: 60, height: 28 };
  const topPop = makePop();
  place(topPop, topRect);
  assert.equal(topPop.getAttribute('data-placement-dir'), 'below', '顶栏锚点上方无空间时应按锚点下方展开并标记 below');
  assert.equal(topPop.style.top, '48px', '顶栏锚点应沿用原锚点下方展开逻辑');
  assert.equal(topPop.style.bottom, 'auto', '向下展开时 bottom 应为 auto');

  console.log('Unit OK: 空白首屏 placeComposerPopover 对 #contextPopover/#quotaPopover 统一贴触发胶囊朝上展开');
}

// ---------- 3. clearLockedSensitiveDom 声明式清理与静态子节点保护 ----------
function verifyClearLockedSensitiveDom() {
  const fnSource = sliceBetween(shellSource, '  function clearLockedSensitiveDom() {', '\n  function applyAuthStatus(');
  assert.match(fnSource, /querySelectorAll\('\[data-lock-clear\]'\)/, 'clearLockedSensitiveDom 应扫描 [data-lock-clear]');
  assert.match(fnSource, /data-lock-clear/, '应支持声明式 data-lock-clear 属性');

  const makeNode = (id, opts = {}) => {
    const attrs = new Map();
    if (opts.lockClear != null) attrs.set('data-lock-clear', opts.lockClear);
    return {
      id: id || '',
      hidden: Boolean(opts.hidden),
      value: opts.value || '',
      checked: Boolean(opts.checked),
      type: opts.type || '',
      textContent: opts.textContent || '',
      children: Array.isArray(opts.children) ? opts.children.slice() : [],
      dataset: {},
      replaceCalls: 0,
      staticListenerAlive: Boolean(opts.staticListener),
      replaceChildren() { this.replaceCalls += 1; this.children = []; this.textContent = ''; },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      setAttribute(name, value) { attrs.set(name, String(value)); },
      removeAttribute(name) { attrs.delete(name); },
      matches() { return false; },
      remove() {},
    };
  };

  const valueNode = makeNode('declValue', { lockClear: 'value', value: 'secret-value', checked: true, type: 'checkbox' });
  const textNode = makeNode('declText', { lockClear: 'text', textContent: 'secret-text' });
  const childrenNode = makeNode('declChildren', { lockClear: 'children', children: ['secret-child'] });
  const staticChild = makeNode('staticKept', { textContent: 'secret-leaf', children: ['leaf-option'], staticListener: true });
  const dynamicChild = makeNode('msg-1', { textContent: 'secret-dynamic' });
  const parentNode = makeNode('declParent', { lockClear: 'text', textContent: 'parent-secret', children: [staticChild, dynamicChild] });
  const explicitStatic = makeNode('explicitStatic', { staticListener: true, children: ['x'] });
  const explicitParent = makeNode('declExplicit', { lockClear: 'children', children: [explicitStatic] });
  const sheetStatic = makeNode('sheetStatic', { textContent: 'sheet-secret', staticListener: true, children: ['sheet-leaf'] });
  const sheetBody = makeNode('sheetBody', { textContent: 'sheet-parent-secret', children: [sheetStatic] });
  const quickList = makeNode('questionQuickList', { children: ['q-secret'] });
  const quickSheet = makeNode('questionQuickSheet', { hidden: false });
  const promptInput = makeNode('promptInput', { value: 'sensitive prompt' });

  const nodes = new Map([
    [valueNode.id, valueNode], [textNode.id, textNode], [childrenNode.id, childrenNode],
    [parentNode.id, parentNode], [explicitParent.id, explicitParent], [sheetBody.id, sheetBody],
    [quickList.id, quickList], [quickSheet.id, quickSheet], [promptInput.id, promptInput],
  ]);
  const declared = [valueNode, textNode, childrenNode, parentNode, explicitParent];

  const document = {
    getElementById: id => nodes.get(id) || null,
    querySelector: () => null,
    querySelectorAll: selector => {
      if (selector === '[data-lock-clear]') return declared;
      return [];
    },
  };
  const ctx = {
    document,
    $: id => nodes.get(id) || null,
    state: { quotes: [], activeThreadId: null, currentThreadId: null, activePcSessionId: '', pendingSelection: null },
    syncShellOverlayStateClasses: () => {},
    clearTimeout: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(`${fnSource}\nclearLockedSensitiveDom();`, ctx);

  assert.equal(valueNode.value, '', 'data-lock-clear=value 应清空 value');
  assert.equal(valueNode.checked, false, 'data-lock-clear=value 应重置 checked');
  assert.equal(textNode.textContent, '', 'data-lock-clear=text 应清空文本');
  assert.deepEqual(childrenNode.children, [], 'data-lock-clear=children 应清空子节点');
  assert.equal(promptInput.value, '', '既有 ID 白名单清空应保持向后兼容');

  // 含固定子 [id] 的声明式父容器：静态子节点保留，仅清其叶内容。
  assert.equal(parentNode.children.length, 1, '父容器应保留固定 id 子节点');
  assert.equal(parentNode.children[0], staticChild, '静态子节点对象不得被替换/移除');
  assert.equal(staticChild.staticListenerAlive, true, '静态子节点上的监听标记不得被破坏');
  assert.deepEqual(staticChild.children, [], '静态子节点内部动态内容应被清空');
  assert.equal(staticChild.textContent, '', '静态子节点叶文本应被清空');
  assert.equal(parentNode.textContent, '', '父容器文本应被清空');
  assert.equal(parentNode.children.includes(dynamicChild), false, '动态列表项可随清理移除');

  // ID 白名单容器同样受静态子节点保护。
  assert.equal(sheetBody.children.length, 1, 'ID 白名单父容器应保留固定 id 子节点');
  assert.equal(sheetBody.children[0], sheetStatic, 'ID 白名单内的静态子节点不得被误删');
  assert.deepEqual(sheetStatic.children, [], 'ID 白名单静态子节点叶内容应被清空');
  assert.equal(sheetStatic.staticListenerAlive, true, 'ID 白名单静态子节点监听标记应保留');

  // 显式 data-lock-clear=children 放行整容器清空。
  assert.deepEqual(explicitParent.children, [], '显式 data-lock-clear=children 应放行整容器清空');

  // 提问目录敏感列表与弹层同步清理。
  assert.deepEqual(quickList.children, [], '#questionQuickList 敏感列表应被清空');
  assert.equal(quickSheet.hidden, true, '#questionQuickSheet 应被隐藏');

  console.log('Unit OK: 声明式 [data-lock-clear] 清理生效，含静态子 id 的父容器不会被误删静态节点');
}

// ---------- 4. 60/80/84/88 已消除原生 scrollIntoView ----------
function verifyScrollIntoViewReplacements() {
  for (const [name, source] of [
    ['60_composer_commands.js', composerSource],
    ['80_cowork_preview_board.js', previewSource],
    ['84_ux_palette_undo.js', paletteSource],
    ['88_motion_craft.js', motionSource],
  ]) {
    assert.doesNotMatch(source, /\.scrollIntoView\s*\(/, `${name} 仍存在原生 scrollIntoView 调用`);
  }
  assert.match(composerSource, /scrollChildIntoContainer\(slashMenu,\s*activeOpt/, '60 斜杠菜单应改用 scrollChildIntoContainer');
  assert.match(previewSource, /scrollChildIntoContainer\(body,\s*form/, '80 技能编辑表单应改用 scrollChildIntoContainer');
  assert.match(previewSource, /closest\('\.preview-code,\s*\.pv-code-wrap'\)/, '80 代码块应定位 .preview-code/.pv-code-wrap 局部滚动容器');
  assert.match(previewSource, /scrollChildIntoContainer\(localScroller,\s*line,\s*\{\s*block:\s*'center'/, '80 代码块高亮应传局部容器并 block=center');
  assert.match(paletteSource, /scrollChildIntoContainer\(palette\.list,\s*on/, '84 命令面板应改用 scrollChildIntoContainer');
  assert.match(motionSource, /scrollChildIntoContainer\(csPopover,\s*current/, '88 自定义下拉应改用 scrollChildIntoContainer');
  assert.doesNotMatch(shellSource, /head\.scrollIntoView/, '10 侧栏组头不应再调用原生 scrollIntoView');
  assert.match(shellSource, /scrollChildIntoContainer\(list,\s*head,\s*\{\s*block:\s*'nearest'\s*\}\)/, '10 侧栏组头应改用 scrollChildIntoContainer');
  for (const source of [composerSource, previewSource, paletteSource, motionSource]) {
    assert.match(source, /typeof scrollChildIntoContainer\s*===\s*'function'/, '替换点应带 typeof 防御');
  }
  console.log('Unit OK: 60/80/84/88 已消除目标原生 scrollIntoView，并接入 scrollChildIntoContainer');
}

verifyScrollChildIntoContainer();
verifyEmptyStagePopoverPlacement();
verifyClearLockedSensitiveDom();
verifyScrollIntoViewReplacements();
console.log('ALL PASS: popover_and_lock_generalize_ui');
