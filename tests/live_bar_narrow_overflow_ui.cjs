'use strict';
// 实时状态栏窄宽防溢出回归测试：在真实 Chromium 中验证宽容器防抖不穿框、侧边对话拖拽与四端零溢出。
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  assertNoConsoleErrors,
  assertNoHorizontalOverflow,
  readHorizontalOverflow,
  withBrowserSession,
} = require('./helpers/browser_fixture.cjs');

const root = path.resolve(__dirname, '..');

function liveBarMarkup({ label, elapsed, idle, tone = 'thinking', withStop = false }) {
  const stopBtn = withStop
    ? '<button type="button" class="turn-live-stop-btn" data-stop-silence="1">结束本轮</button>'
    : '';
  return `<article class="turn-assistant" data-live-case="${tone}${withStop ? '-stop' : ''}">`
    + '<div class="asst-head"><span class="asst-engine">Codex</span><small class="asst-telemetry mono">运行中</small></div>'
    + '<div class="md-prose"><p>正在执行长耗时任务，校验实时状态栏在窄宽切换与超 1 小时计时下绝不溢出圆角边框。</p></div>'
    + `<div class="turn-live-slot" data-live-status-slot="1">`
    + `<div class="turn-live-bar is-${tone}" role="status" aria-live="polite" data-live-status-bar="1" data-live-tone="${tone}">`
    + '<i class="turn-live-dot" aria-hidden="true"></i>'
    + `<span class="turn-live-label" title="${label}">${label}</span>`
    + `<span class="turn-live-meta mono"><span class="turn-live-elapsed" data-live-bar-elapsed="1">${elapsed}</span><span class="turn-live-idle" data-live-bar-idle="1"${idle ? '' : ' hidden'}>${idle}</span></span>`
    + stopBtn
    + '</div></div></article>';
}

const mainCardsHtml = liveBarMarkup({
  label: '正在委派子代理',
  elapsed: '已用 1 小时 33 分 18 秒',
  idle: '距上次进展 2 分 55 秒',
}) + liveBarMarkup({
  label: '正在等待子代理返回 · 长时间无新输出',
  elapsed: '已用 1 小时 33 分 18 秒',
  idle: '距上次进展 2 分 55 秒',
  tone: 'silence',
  withStop: true,
});

const page = `<!doctype html>
<html lang="zh-CN" data-theme="light" data-theme-preset="default">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/static/app.css">
</head>
<body class="app">
<div id="appShell" class="app-shell">
  <aside id="sidebar" class="sidebar"><div class="side-brand">CrewDeck</div></aside>
  <main id="mainStage" class="main-stage">
    <div id="chatScroll" class="chat-scroll">
      <div id="chatStream" class="chat-stream">${mainCardsHtml}</div>
    </div>
  </main>
  <button id="branchShade" type="button" hidden aria-label="关闭侧边对话"></button>
  <aside id="branchPane" class="branch-pane" hidden aria-label="侧边对话">
    <div id="branchResizer" class="branch-resizer" role="separator" aria-orientation="vertical" tabindex="0"></div>
    <header><strong id="branchTitle">侧边对话</strong><button id="branchClose" class="soft-btn" type="button">收起</button></header>
    <p class="branch-note">分支消息不会写回主线，工作区文件共享。</p>
    <div id="branchLog" class="branch-log">${mainCardsHtml}</div>
  </aside>
</div>
<script>
(() => {
  const pane = document.getElementById('branchPane');
  const shell = document.getElementById('appShell');
  const resizer = document.getElementById('branchResizer');
  const sidebar = document.getElementById('sidebar');
  const shade = document.getElementById('branchShade');
  const rootEl = document.documentElement;
  let drag = null;
  const currentWidth = () => pane.getBoundingClientRect().width || 440;
  const clampWidth = raw => {
    const vw = window.innerWidth;
    if (vw <= 1180) return Math.round(Math.max(260, Math.min(vw - 24, raw)));
    const sw = shell.classList.contains('sidebar-collapsed') ? 0 : sidebar.getBoundingClientRect().width;
    const max = Math.max(300, Math.min(Math.floor(vw * 0.72), Math.max(320, vw - sw - 360)));
    return Math.round(Math.max(300, Math.min(max, raw)));
  };
  resizer.addEventListener('pointerdown', ev => {
    if (ev.button !== 0 || pane.hidden || getComputedStyle(resizer).display === 'none') return;
    ev.preventDefault();
    drag = { id: ev.pointerId, startX: ev.clientX, startWidth: currentWidth() };
    resizer.setPointerCapture?.(ev.pointerId);
    rootEl.classList.add('is-branch-resizing');
    resizer.classList.add('is-resizing');
  });
  resizer.addEventListener('pointermove', ev => {
    if (!drag || ev.pointerId !== drag.id) return;
    const next = clampWidth(drag.startWidth + (drag.startX - ev.clientX));
    rootEl.style.setProperty('--branch-pane-width', next + 'px');
  });
  const endDrag = ev => {
    if (!drag || ev.pointerId !== drag.id) return;
    drag = null;
    rootEl.classList.remove('is-branch-resizing');
    resizer.classList.remove('is-resizing');
  };
  resizer.addEventListener('pointerup', endDrag);
  resizer.addEventListener('pointercancel', endDrag);
  window.__liveBarFixture = {
    setBranchOpen(open) {
      pane.hidden = !open;
      shade.hidden = !open;
      shell.classList.toggle('has-branch-pane', open);
      document.body.classList.toggle('has-branch-pane', open);
    },
    setBranchWidth(widthPx) {
      if (widthPx === null) rootEl.style.removeProperty('--branch-pane-width');
      else rootEl.style.setProperty('--branch-pane-width', widthPx + 'px');
    },
  };
})();
</script>
</body>
</html>`;

async function waitFrames(evaluate, count = 2) {
  await evaluate(`new Promise(resolve => {
    let left = ${count};
    const tick = () => (--left <= 0 ? resolve(true) : requestAnimationFrame(tick));
    requestAnimationFrame(tick);
  })`);
}

async function measureBars(evaluate, scopeSelectors) {
  return evaluate(`(() => {
    const selectors = ${JSON.stringify(scopeSelectors)};
    const round = n => Math.round(n * 100) / 100;
    const items = [];
    for (const scope of selectors) {
      const root = document.querySelector(scope);
      if (!root) throw new Error('缺少容器: ' + scope);
      for (const bar of root.querySelectorAll('.turn-live-bar')) {
        const slot = bar.closest('.turn-live-slot');
        const label = bar.querySelector('.turn-live-label');
        const meta = bar.querySelector('.turn-live-meta');
        const elapsed = bar.querySelector('.turn-live-elapsed');
        const idle = bar.querySelector('.turn-live-idle');
        const stop = bar.querySelector('.turn-live-stop-btn');
        const br = bar.getBoundingClientRect();
        const mr = meta.getBoundingClientRect();
        const er = elapsed.getBoundingClientRect();
        const ir = idle && !idle.hidden ? idle.getBoundingClientRect() : null;
        const sr = stop ? stop.getBoundingClientRect() : null;
        const barStyle = getComputedStyle(bar);
        items.push({
          scope,
          liveCase: bar.closest('article')?.dataset.liveCase || '',
          slotWidth: round(slot.getBoundingClientRect().width),
          barWidth: round(br.width),
          barHeight: round(br.height),
          barDisplay: barStyle.display,
          barOverflow: barStyle.overflow,
          barScrollWidth: bar.scrollWidth,
          barClientWidth: bar.clientWidth,
          barRight: round(br.right),
          metaRight: round(mr.right),
          metaScrollWidth: meta.scrollWidth,
          metaClientWidth: meta.clientWidth,
          elapsedRight: round(er.right),
          elapsedScrollWidth: elapsed.scrollWidth,
          elapsedClientWidth: elapsed.clientWidth,
          idleRight: ir ? round(ir.right) : null,
          idleScrollWidth: idle && !idle.hidden ? idle.scrollWidth : 0,
          idleClientWidth: idle && !idle.hidden ? idle.clientWidth : 0,
          stopRight: sr ? round(sr.right) : null,
          labelRow: getComputedStyle(label).gridRow,
          metaRow: getComputedStyle(meta).gridRow,
        });
      }
    }
    const mainWidth = round(document.getElementById('mainStage').getBoundingClientRect().width);
    const branchPane = document.getElementById('branchPane');
    const branchWidth = branchPane.hidden ? 0 : round(branchPane.getBoundingClientRect().width);
    return { mainWidth, branchWidth, items };
  })()`);
}

function assertBarMetrics(snapshot, label, { expectDisplay } = {}) {
  for (const item of snapshot.items) {
    const tag = `${label} [${item.scope}/${item.liveCase} slot=${item.slotWidth}px]`;
    if (expectDisplay) {
      assert.equal(item.barDisplay, expectDisplay, `${tag} 布局模式异常`);
    }
    assert.ok(item.barScrollWidth <= item.barClientWidth + 1, `${tag} 状态栏内部横向溢出 ${item.barScrollWidth}>${item.barClientWidth}`);
    assert.ok(item.metaRight <= item.barRight + 1, `${tag} meta 右缘穿框 ${item.metaRight}>${item.barRight}`);
    assert.ok(item.elapsedRight <= item.barRight + 1, `${tag} elapsed 右缘穿框 ${item.elapsedRight}>${item.barRight}`);
    assert.ok(item.elapsedScrollWidth <= item.elapsedClientWidth + 1, `${tag} elapsed 文本溢出自身槽宽 ${item.elapsedScrollWidth}>${item.elapsedClientWidth}`);
    if (item.idleRight !== null) {
      assert.ok(item.idleRight <= item.barRight + 1, `${tag} idle 右缘穿框 ${item.idleRight}>${item.barRight}`);
      assert.ok(item.idleScrollWidth <= item.idleClientWidth + 1, `${tag} idle 文本溢出自身槽宽 ${item.idleScrollWidth}>${item.idleClientWidth}`);
    }
    if (item.stopRight !== null) {
      assert.ok(item.stopRight <= item.barRight + 1, `${tag} 结束按钮右缘穿框 ${item.stopRight}>${item.barRight}`);
    }
    assert.ok(item.metaScrollWidth <= item.metaClientWidth + 1, `${tag} meta 自身横向溢出 ${item.metaScrollWidth}>${item.metaClientWidth}`);
  }
}

async function dragBranchResizer(dev, evaluate, targetDeltaX) {
  const start = await evaluate(`(() => {
    const r = document.getElementById('branchResizer').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  const endX = start.x + targetDeltaX;
  await dev('Input.dispatchMouseEvent', { type: 'mousePressed', x: start.x, y: start.y, button: 'left', buttons: 1, clickCount: 1 });
  const steps = 6;
  for (let i = 1; i <= steps; i++) {
    const x = start.x + (endX - start.x) * (i / steps);
    await dev('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: start.y, button: 'left', buttons: 1 });
  }
  await dev('Input.dispatchMouseEvent', { type: 'mouseReleased', x: endX, y: start.y, button: 'left', buttons: 0, clickCount: 1 });
  await waitFrames(evaluate, 3);
}

async function main() {
  await withBrowserSession({
    rootDir: root,
    modules: [],
    runtimeTail: '',
    page,
    viewport: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
    waitFor: '!!window.__liveBarFixture && document.querySelectorAll(".turn-live-bar").length === 4',
  }, async ({ dev, evaluate, setViewport, errors }) => {
    const report = [];

    // a. 桌面 1440x900 单栏宽容器态：超 1 小时计时不截断、不穿框。
    await setViewport({ width: 1440, height: 900, mobile: false });
    await evaluate('window.__liveBarFixture.setBranchOpen(false); window.__liveBarFixture.setBranchWidth(null);');
    await waitFrames(evaluate);
    const desktopSingle = await measureBars(evaluate, ['#chatStream']);
    assertNoHorizontalOverflow(await readHorizontalOverflow(evaluate), '桌面 1440x900 单栏');
    assertBarMetrics(desktopSingle, '桌面 1440x900 单栏', { expectDisplay: 'flex' });
    report.push({ scene: 'desktop-single-1440x900', mainWidth: desktopSingle.mainWidth, branchWidth: 0, bars: desktopSingle.items.map(summarize) });

    // b. 桌面 1440x900 打开侧边对话，连续调整 --branch-pane-width（含主列压到最小 360px 与极窄 260px）。
    await evaluate('window.__liveBarFixture.setBranchOpen(true);');
    for (const width of [320, 460, 580, 720, 802, 260]) {
      await evaluate(`window.__liveBarFixture.setBranchWidth(${width});`);
      await waitFrames(evaluate);
      const snap = await measureBars(evaluate, ['#chatStream', '#branchLog']);
      const sceneLabel = width === 802
        ? '桌面 1440x900 分栏(主列压至360px/侧栏802px)'
        : `桌面 1440x900 分栏(侧栏${width}px)`;
      assertNoHorizontalOverflow(await readHorizontalOverflow(evaluate), sceneLabel);
      assertBarMetrics(snap, sceneLabel);
      if (width === 802) {
        assert.ok(Math.abs(snap.mainWidth - 360) <= 2, `主列最小宽度未达到预期 360px，实际 ${snap.mainWidth}px`);
      }
      report.push({ scene: `desktop-branch-${width}px`, mainWidth: snap.mainWidth, branchWidth: snap.branchWidth, bars: snap.items.map(summarize) });
    }

    // 真实拖拽 #branchResizer 往宽与往窄方向拖动，确认连续调整过程中与松手后两端均零溢出。
    await evaluate('window.__liveBarFixture.setBranchWidth(460);');
    await waitFrames(evaluate);
    for (const [dragLabel, deltaX] of [['向左拖宽侧栏', -260], ['向右拖窄侧栏', 320]]) {
      await dragBranchResizer(dev, evaluate, deltaX);
      const snap = await measureBars(evaluate, ['#chatStream', '#branchLog']);
      assertNoHorizontalOverflow(await readHorizontalOverflow(evaluate), `桌面拖拽-${dragLabel}`);
      assertBarMetrics(snap, `桌面拖拽-${dragLabel}`);
      report.push({ scene: `desktop-drag-${dragLabel}`, mainWidth: snap.mainWidth, branchWidth: snap.branchWidth, bars: snap.items.map(summarize) });
    }

    // c. iPad 横屏 1024x768、iPad 竖屏 768x1024、手机 390x844（分别验证单栏与侧边对话打开态）。
    const mobileMatrix = [
      { name: 'ipad-landscape-1024x768', width: 1024, height: 768, mobile: false, branchOpen: false },
      { name: 'ipad-landscape-1024x768-branch', width: 1024, height: 768, mobile: false, branchOpen: true },
      { name: 'ipad-portrait-768x1024', width: 768, height: 1024, mobile: true, branchOpen: false },
      { name: 'ipad-portrait-768x1024-branch', width: 768, height: 1024, mobile: true, branchOpen: true },
      { name: 'phone-390x844', width: 390, height: 844, mobile: true, branchOpen: false },
      { name: 'phone-390x844-branch', width: 390, height: 844, mobile: true, branchOpen: true },
    ];
    for (const vp of mobileMatrix) {
      await setViewport({ width: vp.width, height: vp.height, mobile: vp.mobile });
      await evaluate(`window.__liveBarFixture.setBranchOpen(${vp.branchOpen}); window.__liveBarFixture.setBranchWidth(null);`);
      await waitFrames(evaluate);
      const scopes = vp.branchOpen ? ['#chatStream', '#branchLog'] : ['#chatStream'];
      const snap = await measureBars(evaluate, scopes);
      assertNoHorizontalOverflow(await readHorizontalOverflow(evaluate), vp.name);
      assertBarMetrics(snap, vp.name, vp.name === 'phone-390x844' ? { expectDisplay: 'grid' } : undefined);
      report.push({ scene: vp.name, mainWidth: snap.mainWidth, branchWidth: snap.branchWidth, bars: snap.items.map(summarize) });
    }

    assertNoConsoleErrors(errors, 'live_bar_narrow_overflow_ui');
    console.log(JSON.stringify({ ok: true, checkedScenes: report.length, report }, null, 2));
  });
}

function summarize(item) {
  return {
    scope: item.scope,
    case: item.liveCase,
    slotW: item.slotWidth,
    barDisplay: item.barDisplay,
    barH: item.barHeight,
    scrollDiff: item.barScrollWidth - item.barClientWidth,
    metaDelta: Math.round((item.metaRight - item.barRight) * 100) / 100,
    elapsedDelta: Math.round((item.elapsedRight - item.barRight) * 100) / 100,
    idleDelta: item.idleRight === null ? null : Math.round((item.idleRight - item.barRight) * 100) / 100,
  };
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
