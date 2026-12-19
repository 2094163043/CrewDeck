'use strict';
// 阶段三 P3：启动长任务剖析优化与高耗时 :has( 选择器定点替换（读源码静态校验，不依赖构建产物）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const css = read('static/app.css');
const shell = read('static/src/10_shell_threads.js');
const pty = read('static/src/70_pty_bootstrap.js');
const motion = read('static/src/88_motion_craft.js');
const events = read('static/src/90_events_init.js');

// 1. 四个白名单模块语法合法（vm 编译等价 node --check）。
for (const [name, source] of [
  ['10_shell_threads.js', shell],
  ['70_pty_bootstrap.js', pty],
  ['88_motion_craft.js', motion],
  ['90_events_init.js', events],
]) {
  assert.doesNotThrow(() => new vm.Script(source, { filename: name }), `${name} 语法错误`);
}

// 2. app.css 花括号配平，无语法破损。
let braceDepth = 0;
for (const ch of css.match(/[{}]/g) || []) {
  braceDepth += ch === '{' ? 1 : -1;
  assert.ok(braceDepth >= 0, 'app.css 花括号嵌套异常');
}
assert.equal(braceDepth, 0, 'app.css 花括号未配平');

// 3. 高耗时全局/高频 :has( 已精准替换，总数明显下降（基线 114）。
const hasCount = (css.match(/:has\(/g) || []).length;
assert.ok(hasCount <= 100, `app.css :has( 数量应明显下降，当前 ${hasCount}`);
assert.doesNotMatch(css, /html:has\(/, '仍存在 html:has( 全局根祖先选择器');
assert.doesNotMatch(css, /:root\.is-standalone:has\(/, '仍存在 :root.is-standalone:has( 选择器');
assert.doesNotMatch(css, /#appShell:has\(/, '仍存在 #appShell:has( 全局布局选择器');
assert.doesNotMatch(css, /#mainStage:has\(/, '仍存在 #mainStage:has( 高频消息流选择器');
assert.doesNotMatch(css, /body:has\(#overviewDrawer/, '仍存在 body:has(#overviewDrawer) 全局选择器');
assert.doesNotMatch(css, /\.thread-row[^,\n{}]*:has\(/, '仍存在 .thread-row :has( 高频行选择器');

// 4. 替换后的轻状态类与选择器契约存在。
assert.match(css, /html\.has-image-overlay/);
assert.match(css, /:root\.is-standalone\.has-image-overlay/);
assert.match(css, /#appShell\.has-overview-drawer #msgNav/);
assert.match(css, /#appShell\.has-branch-pane #msgNav/);
assert.match(css, /#appShell\.has-overview-drawer #mainStage \.chat-scroll/);
assert.match(css, /#appShell\.has-branch-pane #mainStage \.chat-scroll/);
assert.match(css, /#mainStage\.has-msg-nav \.chat-scroll/);
assert.match(css, /\.thread-row:not\(\.is-awaiting-row\):not\(\.is-snoozed-row\):not\(\.has-live-badge\) \.thread-row-sub/);
assert.match(css, /\.thread-row:not\(\.is-awaiting-row\):not\(\.is-snoozed-row\)\.has-sub-badge \.thread-row-sub/);

// 5. 10_shell_threads.js：状态类维护、行级轻 class 与增量同步。
assert.doesNotMatch(shell, /body:has\(#overviewDrawer/, '10_shell_threads 内联样式仍含 body:has( 选择器');
assert.match(shell, /body\.has-overview-drawer #rightDockTabs:not\(\.is-active\)\{right:336px\}/);
assert.match(shell, /function syncShellOverlayStateClasses\(\)/);
assert.match(shell, /function initShellOverlayStateObserver\(\)/);
assert.match(shell, /attributeFilter: \['hidden'\]/);
for (const cls of ['has-image-overlay', 'has-overview-drawer', 'has-branch-pane', 'has-msg-nav']) {
  assert.ok(shell.includes(`'${cls}'`), `10_shell_threads 缺少状态类 ${cls}`);
}
assert.match(shell, /function rowSubBadgeFlags\(/);
assert.match(shell, /has-live-badge/);
assert.match(shell, /has-sub-badge/);
assert.ok(shell.includes("row.classList.toggle('has-live-badge',flags.live)"));
assert.ok(shell.includes("row.classList.toggle('has-sub-badge',flags.subBadge)"));
assert.ok(shell.includes("'has-live-badge', 'has-sub-badge'"));
assert.doesNotMatch(shell, /group\.matches\('\.has-active, :has\(/);

// 6. 70_pty_bootstrap.js：灯箱状态类、登录菜单/缓存渲染延迟、去重刷新与视口定位守卫。
assert.match(pty, /function syncImageOverlayRootClass\(\)/);
assert.match(pty, /classList\?\.toggle\?\.\('has-image-overlay'/);
assert.match(pty, /function scheduleCachedThreadsRender\(\)/);
assert.match(pty, /function claimBootstrapThreadsRender\(\)/);
assert.match(pty, /claimBootstrapThreadsRender\(\);\s*\n\s*renderThreads\(\);/);
assert.match(pty, /deferAfterFirstFrame\(\(\) => renderPtyLoginMenu\(\)\)/);
const loadStart = pty.indexOf('async function loadBootstrap()');
assert.ok(loadStart >= 0, '未找到 loadBootstrap');
const loadBody = pty.slice(loadStart, pty.indexOf('function restoreOption', loadStart));
assert.ok(!/renderThreads\(\);\s*\n\s*renderStream\(\);[\s\S]*?\n\s*refreshOverview\(\);\s*\n\s*if \(typeof syncCoworkChip/.test(loadBody),
  'loadBootstrap 仍存在 renderThreads 后无条件重复 refreshOverview');
assert.match(loadBody, /if \(state\.uiPrefs\.drawer_open && deep && !state\.activePcSessionId\) refreshOverview\(\)/);
assert.ok(pty.includes('if(modelPop&&!modelPop.hidden){positionModelMenu();placeResponsiveModel();positionModePopover();}'));
assert.ok(pty.includes('if((contextPop&&!contextPop.hidden)||(statsPop&&!statsPop.hidden))positionMeter();'));

// 7. 90_events_init.js：启动不再同步双跑 renderThreads，扩展/动效/终端快捷命令延后到首帧/空闲帧。
assert.ok(events.includes("scheduleCachedThreadsRender();else renderThreads();"));
assert.ok(!events.includes("syncControlsUI();renderThreads();}"), '缓存快照仍同步调用 renderThreads');
assert.match(events, /function scheduleUnlockedExtensions\(\)/);
assert.match(events, /window\.requestIdleCallback\(run, \{ timeout: 600 \}\)/);
assert.match(events, /scheduleAfterFirstFrame\(ensureCustomPtyCmds\)/);
assert.match(events, /scheduleAfterFirstFrame\(\(\) => \{/);
assert.match(events, /window\.__tailaiEnsurePtyUi = ensureCustomPtyCmds/);
assert.match(events, /renderPtyLoginMenu\(\);[\s\S]*?const open = ptyLoginMenu\.hidden/);
assert.match(events, /syncShellOverlayStateClasses\(\)/);
assert.match(events, /syncImageOverlayRootClass\(\)/);

// 8. 88_motion_craft.js：全子树观察器、浮层与全页滑块扫描拆到首帧之后的帧/空闲分片。
assert.match(motion, /function scheduleDeferredMotionBoot\(\)/);
assert.match(motion, /function ensureMotionScaffolding\(\)/);
assert.match(motion, /function ensureMotionSliders\(\)/);
assert.match(motion, /function syncSliders\(immediate\) \{[\s\S]*?ensureMotionSliders\(\);/);
assert.match(motion, /window\.requestAnimationFrame\(\(\) => \{[\s\S]*?runScaffolding\(\);[\s\S]*?window\.requestIdleCallback\(runSliders, \{ timeout: 600 \}\)/);
const bootStart = motion.indexOf('function bootMotionCraft()');
assert.ok(bootStart >= 0, '未找到 bootMotionCraft');
const bootBody = motion.slice(bootStart);
assert.ok(bootBody.includes('scheduleDeferredMotionBoot();'), 'bootMotionCraft 未调度延迟初始化');
assert.ok(!bootBody.includes('installSliders();'), 'bootMotionCraft 仍在同步阶段调用 installSliders');
assert.ok(!bootBody.includes('installMutationPipeline();'), 'bootMotionCraft 仍在同步阶段挂载全子树 MutationObserver');

console.log(`startup_perf_and_css_has_ui: :has( ${hasCount} 条，全局/高频替换、启动去重与延迟分片校验通过`);
