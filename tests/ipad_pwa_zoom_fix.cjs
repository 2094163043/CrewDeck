'use strict';
// iPad 独立 PWA 缩放复位修复：静态契约 + Node VM 单测（不启动浏览器）
// 默认读 static/app.js；USE_SRC_BUNDLE=1 时读 static/src/70_pty_bootstrap.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let passed = 0;
// 逐项断言并计数，失败即抛错退出
const ok = (name, fn) => { fn(); passed++; console.log('  ✓ ' + name); };

console.log('[1] 静态契约');
const html = read('static/index.html'), css = read('static/app.css'), live = read('static/src/50_live_sessions.js');
ok('index.html 不锁死缩放并保留安全区适配', () => {
  const m = html.match(/<meta name="viewport"\s+content="([^"]+)"/);
  assert.ok(m, '缺少 viewport meta');
  assert.equal(/maximum-scale=1(?:[.\s,"]|$)/.test(m[1]), false, 'viewport 不得写死 maximum-scale=1');
  assert.equal(m[1].includes('user-scalable=no'), false, 'viewport 不得禁用用户缩放');
  assert.ok(m[1].includes('viewport-fit=cover'), '缺少 viewport-fit=cover');
});
ok('index.html 首屏标记苹果触控/独立模式并归零滚动', () => {
  assert.match(html, /classList\.add\('is-apple-touch'\)/);
  assert.match(html, /classList\.add\('is-standalone'\)/);
  assert.match(html, /window\.scrollTo\(0,\s*0\)/);
});
ok('app.css 关闭字体自动放大与双击缩放', () => {
  assert.match(css, /-webkit-text-size-adjust:\s*100%/); assert.match(css, /text-size-adjust:\s*100%/);
  assert.match(css, /touch-action:\s*manipulation/);
});
ok('app.css 独立模式禁滚动链、限手势并留灯箱例外', () => {
  assert.match(css, /:root\.is-standalone[\s\S]{0,400}?--standalone-height/);
  assert.match(css, /overscroll-behavior:\s*none/); assert.match(css, /touch-action:\s*pan-x pan-y/);
  assert.match(css, /:root\.is-standalone\.has-image-overlay[^{]*\{[^}]*touch-action:\s*manipulation/);
});
ok('app.css 苹果触控设备输入框固定 16px', () => {
  assert.match(css, /:root\.is-apple-touch[\s\S]{0,300}?font-size:\s*16px\s*!important/);
  assert.match(css, /@media\s*\(pointer:\s*coarse\)\s*\{\s*body input[^{]*\{[^}]*font-size:\s*16px\s*!important/);
});
ok('50_live_sessions.js 新建对话走 focusWithoutKeyboard', () => {
  assert.ok(live.includes("typeof focusWithoutKeyboard === 'function'"), '缺少能力判断');
  assert.ok(live.includes("focusWithoutKeyboard($('promptInput'))"), '缺少免键盘聚焦调用');
});

// 构造轻量 sandbox：只提供切片实际用到的 window/document/计时器/视口数据
function createEnv(code) {
  const s = { iw: 1024, ih: 768, sx: 0, sy: 0, hidden: false, standalone: true,
    screen: { width: 1024, height: 768 }, view: { width: 1024, height: 768, scale: 1, offsetTop: 0, offsetLeft: 0 } };
  const classes = new Set(), styles = new Map(), logs = { scrollTo: [], meta: [] };
  const raf = [], timers = new Map(), winEv = {}, docEv = {};
  let tid = 0, now = 1_000_000;
  const classList = { add: (n) => classes.add(n), remove: (n) => classes.delete(n), contains: (n) => classes.has(n),
    toggle(n, f) { const on = f === undefined ? !classes.has(n) : !!f; on ? classes.add(n) : classes.delete(n); return on; } };
  const style = { setProperty: (k, v) => void styles.set(k, v), removeProperty: (k) => void styles.delete(k), getPropertyValue: (k) => styles.get(k) || '' };
  const meta = { content: '', setAttribute(k, v) { this[k] = v; if (k === 'content') logs.meta.push(v); }, getAttribute(k) { return this[k]; } };
  const vv = { addEventListener: (t, f) => (winEv['vv:' + t] = f) };
  for (const k of ['width', 'height', 'scale', 'offsetTop', 'offsetLeft']) Object.defineProperty(vv, k, { get: () => s.view[k] });
  const win = { visualViewport: vv, screen: s.screen, addEventListener: (t, f) => (winEv[t] = f),
    scrollTo(x, y) { logs.scrollTo.push([x, y]); s.sx = 0; s.sy = 0; } };
  Object.defineProperties(win, { scrollX: { get: () => s.sx }, scrollY: { get: () => s.sy } });
  const doc = { documentElement: { classList, style }, querySelector: (sel) => (sel === 'meta[name="viewport"]' ? meta : null),
    querySelectorAll: () => [], addEventListener: (t, f) => (docEv[t] = f) };
  Object.defineProperty(doc, 'hidden', { get: () => s.hidden });
  const ctx = { window: win, document: doc, screen: s.screen, fitTimer: 0,
    navigator: { userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)', platform: 'MacIntel', maxTouchPoints: 5 },
    matchMedia: () => ({ matches: s.standalone, addEventListener() {} }), Date: { now: () => now },
    requestAnimationFrame: (f) => raf.push(f),
    setTimeout: (f, ms) => { timers.set(++tid, { f, at: now + (ms || 0) }); return tid; }, clearTimeout: (id) => timers.delete(id),
    $: () => ({ hidden: true }), refitPty: () => {}, positionModelMenu: () => {}, placeResponsiveModel: () => {},
    positionModePopover: () => {}, positionMeter: () => {}, floatingSidebar: () => false, toggleMobileSidebar: () => {}, syncSidebarToggleAria: () => {} };
  Object.defineProperty(ctx.navigator, 'standalone', { get: () => s.standalone });
  Object.defineProperties(ctx, { innerWidth: { get: () => s.iw }, innerHeight: { get: () => s.ih } });
  vm.runInNewContext(`${code};globalThis.__t={fitViewport,resetStandaloneZoom,scheduleViewportSync};`, ctx);
  return { s, classes, styles, logs, fit: ctx.__t.fitViewport, fireWin: (t) => winEv[t]?.(), fireDoc: (t) => docEv[t]?.(),
    setView: (v) => Object.assign(s.view, v), flushRaf() { raf.splice(0).forEach((f) => f()); },
    // 推进虚拟时间并执行到期定时器
    advance(ms) { now += ms; for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.f(); } },
    reset() { logs.scrollTo.length = 0; logs.meta.length = 0; classes.clear(); },
    writes: () => logs.meta.filter((c) => c.includes('1.0001')).length };
}

// 从目标脚本精确切片，避免整文件在沙箱里执行
const bundlePath = process.env.USE_SRC_BUNDLE === '1' ? 'static/src/70_pty_bootstrap.js' : 'static/app.js';
const bundle = read(bundlePath);
const START = "const isAppleTouch = typeof navigator !== 'undefined'";
const END = "window.visualViewport?.addEventListener('scroll',fitViewport);fitViewport();";
const from = bundle.indexOf(START), to = bundle.indexOf(END, from);
assert.ok(from >= 0 && to > from, `${bundlePath} 未找到视口切片边界`);
const slice = (bundle.slice(from, to + END.length).includes('let fitTimer, lastFitViewport = null') ? '' : 'let fitTimer, lastFitViewport = null;\n') + bundle.slice(from, to + END.length);
// 硬断言：切片必须包含本次修复，构建产物回退时直接失败，避免假绿
assert.ok(slice.includes('resetStandaloneZoom'), `${bundlePath} 的切片缺少 resetStandaloneZoom 缩放复位逻辑`);
// 去掉切片末尾的首次自动 fitViewport()，由各场景显式调用 fit()，避免初始化缓存吞掉断言。
const runnable = slice.replace(/fitViewport\(\);\s*$/, '');

console.log(`[2] VM 场景（${bundlePath}）`);
// (A) 异常放大：可视视口变小但折算后高度正常，不得误判软键盘
const envA = createEnv(runnable);
envA.reset();
envA.setView({ width: 758, height: 568, scale: 1.35, offsetTop: 20, offsetLeft: 30 });
envA.fit();
ok('A1 iPad 独立模式 scale=1.35 不挂 is-vk-open', () => {
  assert.equal(envA.classes.has('is-vk-open'), false);
  assert.ok(envA.classes.has('is-standalone') && envA.classes.has('is-apple-touch'));
});
ok('A2 偏移归零且 meta 先写 1.0001 再于下一帧恢复干净基线', () => {
  assert.ok(envA.logs.scrollTo.some(([x, y]) => x === 0 && y === 0), '未复位滚动偏移');
  assert.equal(envA.logs.meta.length, 1);
  assert.match(envA.logs.meta[0], /initial-scale=1\.0001/);
  assert.equal(/maximum-scale|user-scalable/.test(envA.logs.meta[0]), false, '复位不得写入 maximum-scale/user-scalable');
  envA.flushRaf();
  assert.equal(envA.logs.meta.at(-1), 'width=device-width, initial-scale=1.0, viewport-fit=cover');
  assert.equal(/maximum-scale|user-scalable/.test(envA.logs.meta.at(-1)), false);
  assert.equal(envA.logs.meta.at(-1).includes('1.0001'), false);
});
ok('A3 400ms 内节流不重发、连续 3 次达上限停止', () => {
  envA.fit(); envA.fit(); envA.fit();
  assert.equal(envA.writes(), 1, '节流窗口内重复写入');
  for (let i = 0; i < 4; i++) { envA.advance(500); envA.fit(); envA.flushRaf(); }
  assert.equal(envA.writes(), 3, '未在 3 次后停止');
});
ok('A4 超过 5s 或 scale 回 1.0 后计数清零可再次复位', () => {
  envA.advance(5001); envA.fit(); envA.flushRaf();
  assert.equal(envA.writes(), 4, '5s 后未重新发放额度');
  envA.setView({ scale: 1, width: 1024, height: 768, offsetTop: 0, offsetLeft: 0 });
  envA.advance(500); envA.fit();
  assert.equal(envA.writes(), 4, '未缩放时不应写 meta');
  envA.setView({ scale: 1.35, width: 758, height: 568, offsetTop: 20, offsetLeft: 30 });
  envA.advance(500); envA.fit(); envA.flushRaf();
  assert.equal(envA.writes(), 5, '计数未清零，无法再次复位');
});

// (B) 真实软键盘：高度差明显，应进入键盘态且不改写 meta
const envB = createEnv(runnable);
envB.reset();
envB.setView({ width: 1024, height: 420, scale: 1, offsetTop: 0, offsetLeft: 0 });
envB.fit();
ok('B 真实软键盘挂 is-vk-open 且不动 meta viewport', () => {
  assert.ok(envB.classes.has('is-vk-open'));
  assert.equal(envB.logs.meta.length, 0);
});
// (C) pageshow / visibilitychange 回到前台：延时调度并复位缩放与偏移
const envC = createEnv(runnable);
envC.reset();
envC.setView({ height: 568, scale: 1.35, offsetTop: 20, offsetLeft: 0 });
envC.s.sy = 25;
envC.fireWin('pageshow'); envC.fireDoc('visibilitychange');
envC.advance(400); envC.flushRaf();
ok('C 前台唤醒后延时复位缩放与偏移', () => {
  assert.ok(envC.logs.scrollTo.some(([x, y]) => x === 0 && y === 0), '未复位偏移');
  assert.equal(envC.styles.get('--visual-top'), '0px');
  assert.equal(envC.logs.meta.at(-1), 'width=device-width, initial-scale=1.0, viewport-fit=cover');
  assert.equal(/maximum-scale|user-scalable/.test(envC.logs.meta.at(-1)), false);
});
// (D) 底部白带修复无回归：布局视口比物理高度少 24px 时按物理高度补足
const envD = createEnv(runnable);
envD.reset();
envD.s.ih = 744;
envD.setView({ height: 744, scale: 1, offsetTop: 0, offsetLeft: 0 });
envD.fit();
ok('D 全宽独立模式写 --standalone-height: 768px', () => {
  assert.equal(envD.styles.get('--standalone-height'), '768px');
  assert.equal(envD.styles.get('--visual-height'), '768px');
  assert.equal(envD.classes.has('is-vk-open'), false);
});
// (E) iPad 横屏截图瞬间：scale=1 但 view.width 略小于 innerWidth，不得覆写 viewport meta
const envE = createEnv(runnable);
envE.reset();
envE.s.iw = 1180;
envE.s.ih = 820;
envE.s.screen.width = 1180;
envE.s.screen.height = 820;
envE.setView({ width: 1140, height: 820, scale: 1, offsetTop: 0, offsetLeft: 0 });
envE.fit();
ok('E iPad 横屏截图瞬间 scale=1 的宽度瞬态差不改写 viewport meta', () => {
  assert.equal(envE.logs.meta.length, 0, 'scale<=1.01 时不得覆写 viewport meta');
  assert.equal(envE.classes.has('is-vk-open'), false);
});

console.log(`\n全部通过：静态 6 项 + VM 场景 ${passed - 6} 项`);
