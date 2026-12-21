'use strict';

// Quantitative thinking-stream geometry acceptance test.
// Loads the real production bundle, replays HTTP/WebSocket frames, and samples
// both rAF and post-application ResizeObserver pre-paint states. Missing target
// nodes are metric failures, never sampler exceptions.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: pause} = require('node:timers/promises');
const {chromium} = require(process.env.GEOMETRY_PLAYWRIGHT_MODULE
  || '/data/apps/crewdeck-hub/home/.local/mcp-tools/node_modules/playwright');  // privacy-audit: ignore
const {createGeometryFixture, THINKING, ANSWER} = require('./helpers/thinking_geometry_fixture.cjs');

const ROOT = path.resolve(__dirname, '..');
const STATIC_ROOT = path.resolve(process.env.GEOMETRY_STATIC_ROOT || path.join(ROOT, 'static'));
const OUTPUT_DIR = path.resolve(process.env.GEOMETRY_OUTPUT_DIR || path.join(ROOT, 'qa-geometry/after'));
const CHROMIUM = process.env.CHROMIUM_BIN || '/data/apps/crewdeck-hub/bin/chromium';
const CONCURRENCY = 1;
const IPAD_UA = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const VIEWPORTS = [
  {name: 'ipad-landscape-1024x768', width: 1024, height: 768, kind: 'ipad', hasTouch: true, isMobile: false, userAgent: IPAD_UA, maxTouchPoints: 5},
  {name: 'ipad-portrait-768x1024', width: 768, height: 1024, kind: 'ipad', hasTouch: true, isMobile: false, userAgent: IPAD_UA, maxTouchPoints: 5},
  {name: 'ipad-landscape-1180x820', width: 1180, height: 820, kind: 'ipad', hasTouch: true, isMobile: false, userAgent: IPAD_UA, maxTouchPoints: 5},
  {name: 'ipad-portrait-820x1180', width: 820, height: 1180, kind: 'ipad', hasTouch: true, isMobile: false, userAgent: IPAD_UA, maxTouchPoints: 5},
  {name: 'ipad-landscape-1194x834', width: 1194, height: 834, kind: 'ipad', hasTouch: true, isMobile: false, userAgent: IPAD_UA, maxTouchPoints: 5},
  {name: 'desktop-1440x900', width: 1440, height: 900, kind: 'desktop', hasTouch: false, isMobile: false,
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15', maxTouchPoints: 1},
  {name: 'iphone-390x844', width: 390, height: 844, kind: 'iphone', hasTouch: true, isMobile: true, userAgent: IPHONE_UA, maxTouchPoints: 1},
];
// 新契约：运行中自然高度增长、无内滚窗与展开按钮；整轮 done 后一次性折叠为单行摘要。
const SUMMARY_SELECTORS = ['.worklog-sum-label', '.worklog-sum-timer', '.trace-caret'];
// Markdown 尾部空白/结构重排可能带来极小瞬时回落（实测最大 7px）；超过该阈值视为折叠式回缩。
const NATURAL_REFLOW_TOLERANCE_PX = 8;
const TIMER_CASES = [
  {frozenMs: 9000, expected: '9 秒'},
  {frozenMs: 10000, expected: '10 秒'},
  {frozenMs: 3599000, expected: '59 分 59 秒'},
  {frozenMs: 3600000, expected: '1 小时 00 分'},
  {frozenMs: 86399000, expected: '23 小时 59 分'},
];
const round = value => Math.round(Number(value) * 100) / 100;
const rel = file => path.relative(ROOT, file);
const nowId = () => new Date().toISOString().replace(/[:.]/g, '-');

// This function is serialized into every page before application code runs.
function installGeometrySampler() {
  if (window.__geometrySampler) return;
  const state = {
    recording: false, samples: [], writes: [], touchActive: false, touchStartAt: 0, touchEndAt: -1,
    touchCount: 0, release: null, promoted: false, startedAt: 0, frame: 0, observer: null,
    markedSummary: null, markedDescendants: [], lastOpen: null, lastClasses: '', openTransitions: [],
    diagnostics: {preceding: [], headChildren: [], streamChildren: [], cardChildren: [], viewport: [], summary: [], interaction: []},
    interactionEvents: [], previousInteraction: null,
    pointerContract: {expected: null, sampleCount: 0, violations: []},
    heightSnapshots: {preceding: new Map(), headChildren: new Map(), streamChildren: new Map(), cardChildren: new Map(), viewport: new Map(), summary: new Map()},
    fontEvents: [], fontSnapshot: null,
  };
  const round = n => Math.round(Number(n) * 100) / 100;
  // 字体事件独立记录，用于判断几何变化是否由冷启动字体替换造成，不参与 M1~M8 判定。
  const fontFaceKey = face => `${face.family}|${face.weight}|${face.style}|${face.unicodeRange}`;
  const fontFaceRows = () => [...document.fonts].map(face => ({
    family: face.family, weight: face.weight, style: face.style, unicodeRange: face.unicodeRange,
    display: face.display, status: face.status,
  }));
  const fontStatuses = new Map();
  const recordFontEvent = type => {
    const faces = fontFaceRows();
    const changed = faces.filter(face => fontStatuses.get(fontFaceKey(face)) !== face.status);
    state.fontEvents.push({type, atMs: round(performance.now()), changed, faces});
    for (const face of faces) fontStatuses.set(fontFaceKey(face), face.status);
  };
  if (document.fonts) {
    for (const type of ['loading', 'loadingdone', 'loadingerror']) {
      document.fonts.addEventListener(type, () => recordFontEvent(type));
    }
  }
  const det = () => document.querySelector('.turn-assistant[data-msg-id="3728"] details.codex-worklog')
    || document.querySelector('details.codex-worklog.is-thinking');
  const outer = () => document.getElementById('chatScroll') || document.querySelector('main');
  const rect = el => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return {left: round(r.left), top: round(r.top), width: round(r.width), height: round(r.height)};
  };
  const nodeDescriptor = (el, index) => {
    const id = el.id ? `#${el.id}` : '';
    const classes = [...el.classList].filter(Boolean).slice(0, 4).join('.');
    const trace = el.dataset?.traceKey ? `[data-trace-key="${el.dataset.traceKey}"]` : '';
    const msg = el.dataset?.msgId != null ? `[data-msg-id="${el.dataset.msgId}"]` : '';
    return `${index}:${el.tagName.toLowerCase()}${id}${classes ? `.${classes}` : ''}${trace}${msg}`;
  };
  // 触控视口残留几何变化的帧级取证：只记录前后确实不同的交互/视口状态，不参与任何判定。
  const viewportVariables = ['--standalone-height', '--visual-height', '--visual-top', '--keyboard-gap',
    '--safe-top', '--safe-right', '--safe-bottom', '--safe-left', '--safe-t', '--safe-r', '--safe-b', '--safe-l'];
  const styleSnapshot = el => {
    if (!el) return null;
    const style = getComputedStyle(el);
    return Object.fromEntries(['height', 'minHeight', 'fontSize', 'lineHeight', 'paddingTop', 'paddingBottom',
      'marginTop', 'marginBottom', 'display'].map(key => [key, style[key]]));
  };
  const interactionSnapshot = () => {
    const root = document.documentElement, body = document.body;
    const rootStyle = getComputedStyle(root), active = document.activeElement;
    const composer = document.querySelector('.composer-stage'), prompt = document.getElementById('promptInput');
    const view = window.visualViewport;
    const variables = Object.fromEntries(viewportVariables.map(name => [name, rootStyle.getPropertyValue(name).trim()]));
    const directChildren = selector => [...(document.querySelector(selector)?.children || [])].map((el, index) => ({
      node: nodeDescriptor(el, index), height: round(el.getBoundingClientRect().height),
    }));
    const historyUser = document.querySelector('.turn-user');
    const historyAssistant = document.querySelector('.turn-assistant:not([data-msg-id="3728"])');
    return {
      activeElement: active ? {tag: active.tagName.toLowerCase(), id: active.id || null, className: String(active.className || '')} : null,
      rootClassName: root.className, bodyClassName: body?.className || '',
      composerClassName: composer?.className || '', promptClassName: prompt?.className || '',
      viewportVariables: variables, visualViewport: {width: round(view?.width || 0), height: round(view?.height || 0),
        offsetTop: round(view?.offsetTop || 0), offsetLeft: round(view?.offsetLeft || 0), scale: round(view?.scale || 1)},
      innerWidth: window.innerWidth, innerHeight: window.innerHeight,
      historyUserChildren: directChildren('.turn-user'),
      historyAssistantChildren: directChildren('.turn-assistant:not([data-msg-id="3728"])'),
      historyUserContentVisibility: historyUser ? getComputedStyle(historyUser).contentVisibility : null,
      historyAssistantContentVisibility: historyAssistant ? getComputedStyle(historyAssistant).contentVisibility : null,
      media: {pointerCoarse: matchMedia('(pointer: coarse)').matches, pointerFine: matchMedia('(pointer: fine)').matches,
        hoverHover: matchMedia('(hover: hover)').matches, hoverNone: matchMedia('(hover: none)').matches},
      historyUserActionStyle: styleSnapshot(historyUser?.querySelector('.user-act-btn')),
      historyAssistantActionStyle: styleSnapshot(historyAssistant?.querySelector('.turn-act-btn')),
      composerPromptStyle: styleSnapshot(prompt),
    };
  };
  const captureInteraction = source => {
    const current = interactionSnapshot(), before = state.previousInteraction;
    if (before) {
      const changes = {};
      for (const key of Object.keys(current)) {
        if (JSON.stringify(current[key]) !== JSON.stringify(before[key])) changes[key] = {before: before[key], after: current[key]};
      }
      if (Object.keys(changes).length) state.diagnostics.interaction.push({
        t: round((performance.now() - state.startedAt) / 1000), source, changes,
      });
    }
    state.previousInteraction = current;
  };
  // 只记录高度确实变化的节点，用于定位 M2/M3 的帧级根因，不参与通过判定。
  const captureHeights = (category, nodes, source) => {
    const previous = state.heightSnapshots[category], current = new Map();
    nodes.forEach((el, index) => {
      const key = nodeDescriptor(el, index), box = el.getBoundingClientRect(), style = getComputedStyle(el);
      const item = {selector: key, height: round(box.height), width: round(box.width), top: round(box.top),
        fontSize: style.fontSize, lineHeight: style.lineHeight, fontFamily: style.fontFamily, zoom: style.zoom, transform: style.transform};
      current.set(key, item);
      const before = previous.get(key);
      if (before && (Math.abs(before.height - item.height) > 0.5 || Math.abs((before.width || 0) - item.width) > 0.5 ||
        before.fontSize !== item.fontSize || before.lineHeight !== item.lineHeight || before.zoom !== item.zoom)) {
        state.diagnostics[category].push({t: round((performance.now() - state.startedAt) / 1000), source,
          selector: key, beforeHeight: before.height, afterHeight: item.height, beforeWidth: before.width, afterWidth: item.width, beforeTop: before.top, afterTop: item.top,
          beforeFontSize: before.fontSize, afterFontSize: item.fontSize, beforeLineHeight: before.lineHeight, afterLineHeight: item.lineHeight,
          beforeFontFamily: before.fontFamily, afterFontFamily: item.fontFamily, beforeZoom: before.zoom, afterZoom: item.zoom, beforeTransform: before.transform, afterTransform: item.transform});
      }
    });
    for (const [key, before] of previous) {
      if (!current.has(key) && before.height > 0.5) {
        state.diagnostics[category].push({t: round((performance.now() - state.startedAt) / 1000), source,
          selector: key, beforeHeight: before.height, afterHeight: 0, beforeTop: before.top, afterTop: null});
      }
    }
    state.heightSnapshots[category] = current;
  };
  const capturePointerContract = source => {
    const actual = matchMedia('(pointer: coarse)').matches;
    state.pointerContract.sampleCount++;
    if (state.pointerContract.expected !== null && actual !== state.pointerContract.expected) {
      state.pointerContract.violations.push({t: round((performance.now() - state.startedAt) / 1000), source,
        expected: state.pointerContract.expected, actual});
    }
    return actual;
  };
  const snapshot = source => {
    const pointerCoarse = capturePointerContract(source);
    captureInteraction(source);
    const sc = outer(), details = det(), panel = details?.querySelector(':scope > .worklog-panel');
    const summary = details?.querySelector(':scope > summary');
    const textLength = panel?.textContent?.trim().length || 0;
    if (details && textLength > 0) {
      const siblings = [...(details.parentElement?.children || [])];
      const detailIndex = siblings.indexOf(details);
      captureHeights('preceding', siblings.slice(0, Math.max(0, detailIndex)), source);
      captureHeights('headChildren', [...(details.closest('.asst-head')?.children || [])], source);
      captureHeights('streamChildren', [...(document.getElementById('chatStream')?.children || [])], source);
      captureHeights('cardChildren', [...(details.closest('.turn-assistant')?.children || [])], source);
      captureHeights('viewport', [sc, document.querySelector('.composer-stage'), document.getElementById('promptInput')].filter(Boolean), source);
      captureHeights('summary', [summary, ...['.worklog-sum-label', '.worklog-sum-text', '.worklog-sum-timer', '.trace-caret'].map(selector => summary?.querySelector(selector))].filter(Boolean), source);
    }
    const prose = document.querySelector('.turn-assistant[data-msg-id="3728"] [data-prose-idx]');
    // End M1/M2/M3 on the first rendered answer frame, not on a later Node-side
    // poll. This keeps the measured window strictly before body promotion.
    if (!state.promoted && prose?.textContent?.includes('几何验收完成')) state.promoted = true;
    if (!state.markedSummary && summary && textLength > 0) {
      state.markedSummary = summary;
      const walker = document.createTreeWalker(summary, NodeFilter.SHOW_ALL);
      const descendants = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) descendants.push(node);
      state.markedDescendants = descendants;
    }
    let identityIntact = null;
    if (state.markedSummary) {
      identityIntact = state.markedSummary.isConnected && summary === state.markedSummary
        && state.markedDescendants.every(node => node.isConnected);
    }
    const summaryRects = {};
    const missing = [];
    for (const selector of ['.worklog-sum-label', '.worklog-sum-timer', '.trace-caret']) {
      const node = summary?.querySelector(selector);
      if (node) summaryRects[selector] = rect(node); else missing.push(selector);
    }
    const open = details ? Boolean(details.open) : null;
    const classes = details ? [...details.classList] : [];
    if (open !== state.lastOpen && open !== null) {
      state.openTransitions.push({t: round((performance.now() - state.startedAt) / 1000),
        from: state.lastOpen, to: open, classes, source});
      state.lastOpen = open;
    }
    if (details && classes.join(' ') !== state.lastClasses) state.lastClasses = classes.join(' ');
    const scRect = rect(sc);
    const panelScrollTop = panel?.scrollTop || 0;
    const panelClientHeight = panel?.clientHeight || 0;
    const panelScrollHeight = panel?.scrollHeight || 0;
    const panelStyle = panel ? getComputedStyle(panel) : null;
    const proseRect = prose ? rect(prose) : null;
    const summaryRect = rect(summary);
    state.samples.push({
      source, frame: ++state.frame, t: round((performance.now() - state.startedAt) / 1000),
      phase: state.promoted ? 'answer' : 'thinking', thinkingTextLength: textLength,
      detailsFound: Boolean(details), detailsHeight: rect(details)?.height ?? null,
      summaryFound: Boolean(summary), summaryRects, missingSummaryNodes: missing,
      summaryText: (() => {
        const labelNode = summary?.querySelector('.worklog-sum-label');
        return labelNode ? String(labelNode.textContent || '').replace(/\s+/g, ' ').trim()
          : summary ? String(summary.textContent || '').replace(/\s+/g, ' ').trim() : '';
      })(),
      summaryHeight: summaryRect?.height ?? null,
      summaryIdentityIntact: identityIntact, open, classes,
      compactTrace: classes.includes('is-compact-trace'),
      isLiveViewport: classes.includes('is-live-viewport'), isFolding: classes.includes('is-folding'),
      legacyAutoFolding: classes.includes('is-auto-folding'),
      expandButtonFound: Boolean(summary?.querySelector('.worklog-expand-btn, [data-expand-live-think]')),
      panelOverflowY: panelStyle?.overflowY ?? null,
      panelMaxHeight: panelStyle?.maxHeight ?? null,
      panelNaturalErrorPx: panel && panel.getBoundingClientRect
        ? round(Math.abs(panel.getBoundingClientRect().height - panel.scrollHeight)) : null,
      panelScrollablePx: panel ? round(panelScrollHeight - panelClientHeight) : null,
      proseHeight: proseRect?.height ?? 0,
      outerSelector: sc?.id ? '#' + sc.id : sc?.tagName.toLowerCase() || null,
      rootClasses: document.documentElement.className,
      innerWidth: window.innerWidth, documentClientWidth: document.documentElement.clientWidth,
      outerScrollTop: round(sc?.scrollTop || 0), outerScrollHeight: round(sc?.scrollHeight || 0),
      outerClientHeight: round(sc?.clientHeight || 0), outerRect: scRect,
      outerGapPx: round(Math.max(0, (sc?.scrollHeight || 0) - (sc?.scrollTop || 0) - (sc?.clientHeight || 0))),
      panelFound: Boolean(panel), panelHeight: rect(panel)?.height ?? null,
      panelScrollTop: round(panelScrollTop), panelClientHeight: round(panelClientHeight),
      panelScrollHeight: round(panelScrollHeight), panelGapPx: round(panelScrollHeight - panelScrollTop - panelClientHeight),
      panelAtBottom: panelScrollHeight - panelScrollTop - panelClientHeight <= 2,
      horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      documentScrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth,
      touchActive: state.touchActive, pointerCoarse,
    });
    if (!state.touchActive && state.touchEndAt >= 0 && !state.release) {
      state.release = state.samples[state.samples.length - 1];
    }
  };
  const patchScroll = sc => {
    if (!sc || sc.__geometryScrollPatched) return;
    sc.__geometryScrollPatched = true;
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
    const nativeGet = descriptor?.get;
    const nativeSet = descriptor?.set;
    if (nativeGet && nativeSet) Object.defineProperty(sc, 'scrollTop', {
      configurable: true, enumerable: descriptor.enumerable,
      get() { return nativeGet.call(this); },
      set(value) {
        state.writes.push({api: 'scrollTop.setter', requested: value, stack: new Error().stack,
          touchActive: state.touchActive, t: round((performance.now() - state.startedAt) / 1000)});
        nativeSet.call(this, value);
      },
    });
    for (const api of ['scrollTo', 'scrollBy']) {
      const native = sc[api];
      if (typeof native !== 'function') continue;
      sc[api] = function (...args) {
        state.writes.push({api, requested: args, stack: new Error().stack,
          touchActive: state.touchActive, t: round((performance.now() - state.startedAt) / 1000)});
        return native.apply(this, args);
      };
    }
  };
  const loop = () => {
    if (!state.recording) return;
    snapshot('raf');
    requestAnimationFrame(loop);
  };
  window.__geometrySampler = {
    begin(options = {}) {
      if (state.recording) return;
      state.recording = true;
      state.startedAt = performance.now();
      state.pointerContract = {expected: typeof options.pointerCoarse === 'boolean' ? options.pointerCoarse : null,
        sampleCount: 0, violations: []};
      state.previousInteraction = interactionSnapshot();
      state.fontSnapshot = {atMs: round(state.startedAt), status: document.fonts?.status || 'unavailable', faces: fontFaceRows()};
      patchScroll(outer());
      const touchStart = () => {
        state.touchActive = true; state.touchStartAt = performance.now(); state.touchCount++;
        state.interactionEvents.push({type: 'touchstart', t: round((performance.now() - state.startedAt) / 1000),
          activeElement: interactionSnapshot().activeElement});
      };
      const touchEnd = () => {
        if (!state.touchActive) return;
        state.touchActive = false; state.touchEndAt = performance.now();
        state.interactionEvents.push({type: 'touchend', t: round((performance.now() - state.startedAt) / 1000),
          activeElement: interactionSnapshot().activeElement});
      };
      window.addEventListener('touchstart', touchStart, {passive: true, capture: true});
      window.addEventListener('pointerdown', event => { if (event.pointerType === 'touch') touchStart(); }, {passive: true, capture: true});
      window.addEventListener('touchend', touchEnd, {passive: true, capture: true});
      window.addEventListener('touchcancel', touchEnd, {passive: true, capture: true});
      window.addEventListener('pointerup', event => { if (event.pointerType === 'touch') touchEnd(); }, {passive: true, capture: true});
      for (const type of ['focusin', 'focusout', 'blur']) document.addEventListener(type, event => {
        state.interactionEvents.push({type, t: round((performance.now() - state.startedAt) / 1000),
          target: event.target ? {tag: event.target.tagName?.toLowerCase(), id: event.target.id || null,
            className: String(event.target.className || '')} : null,
          activeElement: interactionSnapshot().activeElement});
      }, true);
      // Registered after application observers: this is the final pre-paint state.
      state.observer = new ResizeObserver(() => snapshot('resizeObserver-prepaint'));
      for (const node of [outer(), det(), document.getElementById('chatStream')]) if (node) state.observer.observe(node);
      snapshot('measurement-start');
      requestAnimationFrame(loop);
    },
    markPromotion() { state.promoted = true; snapshot('promotion-marker'); },
    observeDetails() {
      const details = det();
      if (details && state.observer && !details.__geometryObserved) {
        details.__geometryObserved = true;
        state.observer.observe(details);
      }
    },
    stop() {
      state.recording = false;
      state.observer?.disconnect();
      snapshot('final');
    },
    snapshot() {
      return {samples: state.samples, writes: state.writes, openTransitions: state.openTransitions,
        touchCount: state.touchCount, interactionEvents: state.interactionEvents, pointerContract: state.pointerContract,
        release: state.release, markedSummaryFound: Boolean(state.markedSummary),
        markedDescendantCount: state.markedDescendants.length, diagnostics: state.diagnostics,
        fontEvidence: {snapshot: state.fontSnapshot,
          events: state.fontEvents.map(event => ({...event, t: state.startedAt ? round((event.atMs - state.startedAt) / 1000) : null}))}};
    },
  };
}

function axisStats(values) {
  const valid = values.filter(Number.isFinite);
  const deltas = valid.slice(1).map((value, index) => value - valid[index]);
  return {
    min: valid.length ? round(Math.min(...valid)) : null,
    max: valid.length ? round(Math.max(...valid)) : null,
    rangePx: valid.length ? round(Math.max(...valid) - Math.min(...valid)) : null,
    changeCount: deltas.filter(value => Math.abs(value) > 0.5).length,
    maxAbsDeltaPx: deltas.length ? round(Math.max(...deltas.map(Math.abs))) : 0,
  };
}

function analyzeSnapshot(snapshot) {
  const all = snapshot.samples || [];
  // thinking：正文晋升前的思考长高窗口；streaming：整轮 done 之前的所有流式帧（含正文晋升后）。
  const thinking = all.filter(sample => sample.phase === 'thinking' && sample.thinkingTextLength > 0 && sample.detailsFound);
  const streaming = all.filter(sample => sample.detailsFound && sample.thinkingTextLength > 0 && !sample.compactTrace);
  const first = thinking[0] || null;
  const last = thinking[thinking.length - 1] || null;
  const lastStreaming = streaming[streaming.length - 1] || null;
  const missingDetails = !first;

  // M1 运行中思考区自然高度：单调增长（允许 Markdown 尾部重排带来的极小回落），无内滚窗、无限高、无展开按钮与折叠过渡。
  const growing = thinking.filter(sample => sample.open !== false && !sample.isFolding);
  const growingHeights = growing.map(sample => sample.detailsHeight);
  const heightDeltas = growingHeights.slice(1).map((value, index) => value - growingHeights[index]);
  const oldCap = (all[0]?.innerWidth || 0) <= 640 ? 156 : 180;
  const naturalErrors = growing.map(sample => sample.panelNaturalErrorPx).filter(Number.isFinite);
  const m1 = {...axisStats(growingHeights), sampleCount: growing.length, nodeMissing: missingDetails,
    firstFrame: growing[0]?.frame ?? null, lastFrame: growing[growing.length - 1]?.frame ?? null,
    shrinkCount: heightDeltas.filter(value => value < -0.5).length,
    reflowShrinkCount: heightDeltas.filter(value => value < -0.5 && value >= -NATURAL_REFLOW_TOLERANCE_PX).length,
    collapseShrinkCount: heightDeltas.filter(value => value < -NATURAL_REFLOW_TOLERANCE_PX).length,
    reflowTolerancePx: NATURAL_REFLOW_TOLERANCE_PX,
    minDeltaPx: heightDeltas.length ? round(Math.min(...heightDeltas)) : null,
    growthCount: heightDeltas.filter(value => value > 0.5).length,
    oldCapPx: oldCap, firstPanelHeight: growing[0]?.panelHeight ?? null,
    maxPanelHeight: growing.length ? round(Math.max(...growing.map(sample => sample.panelHeight || 0))) : null,
    exceedsOldCapFrameCount: growing.filter(sample => (sample.panelHeight || 0) > oldCap + 0.5).length,
    innerScrollFrameCount: growing.filter(sample => (sample.panelScrollablePx || 0) > 1
      || /(auto|scroll)/.test(String(sample.panelOverflowY || '')) || (sample.panelMaxHeight && sample.panelMaxHeight !== 'none')).length,
    maxPanelNaturalErrorPx: naturalErrors.length ? round(Math.max(...naturalErrors)) : null,
    liveViewportFrameCount: growing.filter(sample => sample.isLiveViewport).length,
    expandButtonFrameCount: growing.filter(sample => sample.expandButtonFound).length,
    foldingFrameCount: growing.filter(sample => sample.isFolding).length,
    openFalseFrameCount: growing.filter(sample => sample.open === false).length};
  m1.passed = !missingDetails && growing.length > 1 && m1.growthCount > 0
    && m1.collapseShrinkCount === 0 && (m1.minDeltaPx === null || m1.minDeltaPx >= -NATURAL_REFLOW_TOLERANCE_PX)
    && m1.exceedsOldCapFrameCount > 0 && m1.maxPanelNaturalErrorPx !== null && m1.maxPanelNaturalErrorPx <= 1.5
    && m1.innerScrollFrameCount === 0 && m1.liveViewportFrameCount === 0
    && m1.expandButtonFrameCount === 0 && m1.foldingFrameCount === 0 && m1.openFalseFrameCount === 0;

  // M2 主对话贴底跟随：流式内容自然长高时 scrollHeight 整体增长，非用户滚动不得无故上移，贴底间隙保持 ≤2px。
  const scrollHeights = streaming.map(sample => sample.outerScrollHeight);
  const nonUserPairs = [];
  for (let i = 1; i < streaming.length; i++) {
    if (streaming[i].touchActive || streaming[i - 1].touchActive) continue;
    nonUserPairs.push([streaming[i - 1], streaming[i]]);
  }
  const topChanges = nonUserPairs.map(([before, after]) => after.outerScrollTop - before.outerScrollTop);
  const heightChanges = nonUserPairs.map(([before, after]) => after.outerScrollHeight - before.outerScrollHeight);
  const windowWrites = snapshot.writes || [];
  const followGaps = streaming.filter(sample => !sample.touchActive).map(sample => Math.max(0, sample.outerGapPx || 0));
  const m2 = {
    ...axisStats(scrollHeights), nodeMissing: streaming.some(sample => !sample.outerSelector),
    nonUserScrollTopChangeCount: topChanges.filter(value => Math.abs(value) > 0.5).length,
    nonUserScrollTopDecreaseCount: topChanges.filter(value => value < -0.5).length,
    unexplainedTopDecreaseCount: nonUserPairs.filter(([, after], index) => {
      const deltaTop = topChanges[index], deltaHeight = heightChanges[index];
      return deltaTop < -0.5 && deltaTop < deltaHeight - 1;
    }).length,
    scrollHeightCollapseShrinkCount: heightChanges.filter(value => value < -NATURAL_REFLOW_TOLERANCE_PX).length,
    nonUserScrollTopMinDeltaPx: topChanges.length ? round(Math.min(...topChanges)) : 0,
    nonUserScrollTopMaxDeltaPx: topChanges.length ? round(Math.max(...topChanges)) : 0,
    nonUserScrollTopMaxAbsDeltaPx: topChanges.length ? round(Math.max(...topChanges.map(Math.abs))) : 0,
    followGapViolationCount: followGaps.filter(gap => gap > 2).length,
    maxFollowGapPx: followGaps.length ? round(Math.max(...followGaps)) : null,
    scrollWriteCount: windowWrites.length,
    nonUserScrollWriteCount: windowWrites.filter(write => !write.touchActive).length,
    scrollWriteApis: [...new Set(windowWrites.map(write => write.api))],
    scrollWriteStacks: windowWrites.filter(write => !write.touchActive).slice(0, 12),
    first: streaming[0] ? {scrollHeight: streaming[0].outerScrollHeight, scrollTop: streaming[0].outerScrollTop} : null,
    last: lastStreaming ? {scrollHeight: lastStreaming.outerScrollHeight, scrollTop: lastStreaming.outerScrollTop} : null,
  };
  m2.passed = !m2.nodeMissing && streaming.length > 1 && m2.unexplainedTopDecreaseCount === 0
    && m2.scrollHeightCollapseShrinkCount === 0 && m2.followGapViolationCount === 0
    && m2.first && m2.last && m2.last.scrollHeight > m2.first.scrollHeight;

  // M3 摘要子树身份与左缘稳定：流式期间摘要节点不被替换，左右布局不随 Markdown 增长抖动；不再要求展开按钮。
  const summaryStats = {};
  for (const selector of SUMMARY_SELECTORS) {
    const pairs = streaming.filter(sample => sample.summaryRects?.[selector]);
    summaryStats[selector] = {
      nodeMissing: pairs.length !== streaming.length || streaming.some(sample => sample.missingSummaryNodes?.includes(selector)),
      left: axisStats(pairs.map(sample => sample.summaryRects[selector].left)),
      top: axisStats(pairs.map(sample => sample.summaryRects[selector].top)),
      sampleCount: pairs.length,
    };
  }
  const identityFalse = streaming.filter(sample => sample.summaryIdentityIntact === false).length;
  const identityUnknown = streaming.filter(sample => sample.summaryIdentityIntact === null).length;
  const m3 = {
    selectors: summaryStats, summaryIdentityViolationFrames: identityFalse,
    summaryIdentityUnknownFrames: identityUnknown,
    maxLeftDisplacementPx: Math.max(0, ...Object.values(summaryStats).map(item => item.left.rangePx || 0)),
    maxTopRangePx: Math.max(0, ...Object.values(summaryStats).map(item => item.top.rangePx || 0)),
    expandButtonFrameCount: streaming.filter(sample => sample.expandButtonFound).length,
    passed: !missingDetails && identityFalse === 0 && identityUnknown === 0
      && Object.values(summaryStats).every(item => !item.nodeMissing && item.left.changeCount === 0)
      && streaming.every(sample => !sample.expandButtonFound),
  };

  // M4 运行中全程展开（含正文晋升/answer 阶段）；整轮 done 后一次性收起为单行摘要，无高度过渡、无内滚窗与展开按钮。
  const measuredOpenTransitions = (snapshot.openTransitions || []).filter(item => !first || item.t > first.t + 0.001);
  const trueToFalse = measuredOpenTransitions.filter(item => item.from === true && item.to === false);
  const falseToTrue = measuredOpenTransitions.filter(item => item.from === false && item.to === true);
  const doneFrames = all.filter(sample => sample.compactTrace && sample.detailsFound);
  const doneCollapsedFrames = doneFrames.filter(sample => sample.open === false);
  const doneDetailsHeights = doneFrames.map(sample => sample.detailsHeight).filter(Number.isFinite);
  const doneSummaryHeights = doneFrames.map(sample => sample.summaryHeight).filter(Number.isFinite);
  const doneSummaryMatched = doneFrames.length > 0 && doneFrames.every(sample => /^已处理 .+ · \d+ 个工具$/.test(sample.summaryText || ''));
  const answerPhaseFrames = streaming.filter(sample => sample.phase === 'answer');
  const m4 = {
    trueToFalseCount: trueToFalse.length, falseToTrueCount: falseToTrue.length,
    transitions: measuredOpenTransitions,
    streamingFrameCount: streaming.length,
    streamingOpenFalseFrameCount: streaming.filter(sample => sample.open === false).length,
    answerPhaseFrameCount: answerPhaseFrames.length,
    answerPhaseOpenFalseFrameCount: answerPhaseFrames.filter(sample => sample.open === false).length,
    doneFrameCount: doneFrames.length, doneCollapsedFrameCount: doneCollapsedFrames.length,
    doneSummaryMatched, doneSummaryText: doneFrames.at(-1)?.summaryText ?? null,
    doneMaxDetailsHeightPx: doneDetailsHeights.length ? round(Math.max(...doneDetailsHeights)) : null,
    doneMaxSummaryHeightPx: doneSummaryHeights.length ? round(Math.max(...doneSummaryHeights)) : null,
    foldedAfterStreamingEnd: Boolean(trueToFalse[0] && lastStreaming && trueToFalse[0].t >= lastStreaming.t - 0.001),
    legacyAutoFoldingFrameCount: all.filter(sample => sample.legacyAutoFolding).length,
    foldingFrameCount: all.filter(sample => sample.isFolding).length,
    liveViewportFrameCount: all.filter(sample => sample.isLiveViewport).length,
    expandButtonFrameCount: all.filter(sample => sample.expandButtonFound).length};
  m4.passed = streaming.length > 0 && m4.streamingOpenFalseFrameCount === 0
    && answerPhaseFrames.length > 0 && m4.answerPhaseOpenFalseFrameCount === 0
    && trueToFalse.length === 1 && falseToTrue.length === 0
    && doneFrames.length > 0 && doneCollapsedFrames.length === doneFrames.length
    && doneSummaryMatched && m4.foldedAfterStreamingEnd
    && m4.doneMaxDetailsHeightPx !== null && m4.doneMaxDetailsHeightPx <= 40
    && m4.doneMaxSummaryHeightPx !== null && m4.doneMaxSummaryHeightPx <= 32
    && m4.legacyAutoFoldingFrameCount === 0 && m4.foldingFrameCount === 0
    && m4.liveViewportFrameCount === 0 && m4.expandButtonFrameCount === 0;

  const m8 = {
    horizontalOverflowFrameCount: all.filter(sample => sample.horizontalOverflow).length,
    maxDocumentScrollWidth: all.length ? Math.max(...all.map(sample => sample.documentScrollWidth || 0)) : null,
    maxInnerWidth: all.length ? Math.max(...all.map(sample => sample.innerWidth || 0)) : null,
    sampledFrames: all.length,
    passed: false,
  };
  return {M1: m1, M2: m2, M3: m3, M4: m4, M8: m8, all, thinking, streaming};
}

async function readGeometry(page) {
  return page.evaluate(() => {
    const det = document.querySelector('.turn-assistant[data-msg-id="3728"] details.codex-worklog');
    const panel = det?.querySelector(':scope > .worklog-panel');
    const timer = det?.querySelector('[data-think-timer]');
    const live = det?.closest('.turn-assistant')?.querySelector('.turn-live-elapsed');
    const bar = det?.closest('.turn-assistant')?.querySelector('[data-live-status-bar="1"]');
    const label = bar?.querySelector('.turn-live-label');
    const rect = el => el ? (() => { const r = el.getBoundingClientRect(); return {left: r.left, top: r.top, width: r.width, height: r.height}; })() : null;
    const style = panel ? getComputedStyle(panel) : null;
    const summary = det?.querySelector(':scope > summary');
    return {
      timerFound: Boolean(timer), timerText: timer?.textContent ?? null, timerRect: rect(timer),
      liveElapsedFound: Boolean(live), liveElapsedText: live?.textContent ?? null, liveElapsedRect: rect(live),
      labelFound: Boolean(label), labelText: label?.textContent ?? null, labelRect: rect(label),
      idleFound: Boolean(bar?.querySelector('[data-live-bar-idle="1"]')),
      idleHidden: bar?.querySelector('[data-live-bar-idle="1"]')?.hidden ?? null,
      idleThreshold: bar?.dataset.liveIdleThreshold ?? null,
      liveProgress: bar?.dataset.liveProgress ?? null,
      detailsFound: Boolean(det), detailsOpen: det ? Boolean(det.open) : null,
      detailsHeight: rect(det)?.height ?? null,
      detailsClasses: det ? [...det.classList] : [],
      summaryFound: Boolean(summary), summaryText: (() => {
        const labelNode = summary?.querySelector('.worklog-sum-label');
        return labelNode ? String(labelNode.textContent || '').replace(/\s+/g, ' ').trim()
          : summary ? String(summary.textContent || '').replace(/\s+/g, ' ').trim() : null;
      })(),
      summaryHeight: rect(summary)?.height ?? null,
      isCompactTrace: det?.classList.contains('is-compact-trace') ?? false,
      expandButtonFound: Boolean(summary?.querySelector('.worklog-expand-btn, [data-expand-live-think]')),
      panelFound: Boolean(panel), panelComputedHeight: style?.height ?? null,
      panelRectHeight: rect(panel)?.height ?? null,
      panelTextLength: panel?.textContent?.trim().length || 0,
      panelScrollHeight: panel?.scrollHeight ?? null, panelClientHeight: panel?.clientHeight ?? null,
      panelScrollTop: panel?.scrollTop ?? null,
      panelGapPx: panel ? panel.scrollHeight - panel.scrollTop - panel.clientHeight : null,
      panelOverflowY: style?.overflowY ?? null, panelMaxHeight: style?.maxHeight ?? null,
      isLiveViewport: det?.classList.contains('is-live-viewport') ?? false,
      isFolding: det?.classList.contains('is-folding') ?? false,
      documentScrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth,
      navigator: {platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints,
        pointerCoarse: matchMedia('(pointer: coarse)').matches},
    };
  });
}

async function timerProbe(page, baseline) {
  const observations = [];
  try {
    for (const item of TIMER_CASES) {
      const before = await page.evaluate(value => {
        const timer = document.querySelector('.turn-assistant[data-msg-id="3728"] [data-think-timer]');
        if (timer) timer.dataset.thinkFrozenMs = String(value);
        return true;
      }, item.frozenMs);
      await pause(1100); // 等待应用时钟心跳读取定格值。
      const current = await readGeometry(page);
      observations.push({
        requestedFrozenMs: item.frozenMs, expectedText: item.expected, attributeSet: before,
        timerFound: current.timerFound, actualText: current.timerText,
        textMatches: current.timerText === item.expected,
        thinkTimerLeftShiftPx: baseline.timerRect && current.timerRect ? round(current.timerRect.left - baseline.timerRect.left) : null,
        liveElapsedLeftShiftPx: baseline.liveElapsedRect && current.liveElapsedRect ? round(current.liveElapsedRect.left - baseline.liveElapsedRect.left) : null,
        thinkTimerRect: current.timerRect, liveElapsedRect: current.liveElapsedRect,
      });
    }
  } finally {
    // 探针结束后恢复应用托管的流式时钟，并等一次心跳，避免长定格文本污染后续几何采样。
    await page.evaluate(() => {
      const timer = document.querySelector('.turn-assistant[data-msg-id="3728"] [data-think-timer]');
      timer?.removeAttribute('data-think-frozen-ms');
    });
    await pause(1100);
  }
  return observations;
}

async function silenceProbe(page) {
  const before = await readGeometry(page);
  const previous = await page.evaluate(() => {
    const bar = document.querySelector('.turn-assistant[data-msg-id="3728"] [data-live-status-bar="1"]');
    if (!bar) return null;
    const old = {progress: bar.dataset.liveProgress, threshold: bar.dataset.liveIdleThreshold};
    bar.dataset.liveProgress = String(Date.now() - 20000);
    bar.dataset.liveIdleThreshold = '1';
    return old;
  });
  await pause(1100);
  const during = await readGeometry(page);
  if (previous) await page.evaluate(old => {
    const bar = document.querySelector('.turn-assistant[data-msg-id="3728"] [data-live-status-bar="1"]');
    if (bar) { bar.dataset.liveProgress = old.progress; bar.dataset.liveIdleThreshold = old.threshold; }
  }, previous);
  await pause(1100);
  const after = await readGeometry(page);
  const maxShift = (key, rectKey) => {
    if (!before[rectKey] || !during[rectKey] || !after[rectKey]) return null;
    return round(Math.max(...[before, during, after].map(item => Math.abs(item[rectKey][key] - before[rectKey][key]))));
  };
  return {
    supported: Boolean(previous), idleAppeared: during.idleFound && during.idleHidden === false,
    idleDisappeared: after.idleFound && after.idleHidden === true,
    labelLeftShiftPx: maxShift('left', 'labelRect'), labelWidthShiftPx: maxShift('width', 'labelRect'),
    before: before.labelRect, during: during.labelRect, after: after.labelRect,
    passed: Boolean(previous) && during.idleHidden === false && after.idleHidden === true
      && maxShift('left', 'labelRect') <= 0.5 && maxShift('width', 'labelRect') <= 0.5,
  };
}

async function setReplayPaused(context, origin, runId, paused) {
  const response = await context.request.post(`${origin}/api/qa/${paused ? 'pause' : 'resume'}?run=${runId}`);
  if (!response.ok()) throw new Error(`fixture ${paused ? 'pause' : 'resume'} HTTP ${response.status()}`);
  return response.json();
}

async function appendProbeThinking(context, origin, runId, text) {
  const response = await context.request.post(`${origin}/api/qa/append?run=${runId}`, {data: {text}});
  if (!response.ok()) throw new Error(`fixture append HTTP ${response.status()}`);
  await pause(260);
}

// M5 在独立探针页验证非跟随阅读位置：上方阅读锚点与 .chat-reading-floor 高度不随流式事件变化，内容只在下方增长。
async function readingProbe(page, context, origin, runId) {
  const sc = page.locator('#chatScroll');
  await sc.waitFor({state: 'visible', timeout: 8000});
  const initialGeometry = await readGeometry(page);
  const initial = await page.evaluate(() => {
    const scroll = document.getElementById('chatScroll');
    const floor = document.querySelector('.chat-reading-floor');
    return {scrollTop: scroll.scrollTop, scrollHeight: scroll.scrollHeight, clientHeight: scroll.clientHeight,
      gap: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight,
      floorFound: Boolean(floor), floorHeight: floor ? floor.getBoundingClientRect().height : 0};
  });
  const scBox = await sc.boundingBox();
  if (!scBox) throw new Error('M5 chatScroll has no box');
  await page.mouse.move(scBox.x + scBox.width * 0.5, scBox.y + scBox.height * 0.5);
  // 上滑到能完整看见历史消息的位置，以历史消息作为阅读锚点（运行中的活动卡片在下方继续增长）。
  let picked = null;
  for (let i = 0; i < 14 && !picked; i++) {
    await page.mouse.wheel(0, -360);
    await pause(140);
    picked = await page.evaluate(() => {
      const scroll = document.getElementById('chatScroll');
      const rect = scroll.getBoundingClientRect();
      const candidates = [...document.querySelectorAll('#chatStream [data-msg-id]')].filter(el => el.dataset.msgId !== '3728');
      for (const el of candidates) {
        const r = el.getBoundingClientRect();
        if (r.height <= 10 || r.top < rect.top + 4 || r.bottom > rect.bottom - 8) continue;
        el.dataset.geomAnchor = '1';
        return {msgId: el.dataset.msgId, top: r.top, fullyVisible: true};
      }
      return null;
    });
  }
  if (!picked) {
    picked = await page.evaluate(() => {
      const scroll = document.getElementById('chatScroll');
      const rect = scroll.getBoundingClientRect();
      const candidates = [...document.querySelectorAll('#chatStream [data-msg-id]')].filter(el => el.dataset.msgId !== '3728');
      for (const el of candidates) {
        const r = el.getBoundingClientRect();
        if (r.height <= 10 || r.bottom <= rect.top + 8 || r.top >= rect.bottom - 40) continue;
        el.dataset.geomAnchor = '1';
        return {msgId: el.dataset.msgId, top: r.top, fullyVisible: false};
      }
      return null;
    });
  }
  if (!picked) throw new Error('M5 reading anchor missing');
  await pause(320);
  const readState = () => page.evaluate(() => {
    const scroll = document.getElementById('chatScroll');
    const floor = document.querySelector('.chat-reading-floor');
    const det = document.querySelector('.turn-assistant[data-msg-id="3728"] details.codex-worklog');
    const panel = det?.querySelector(':scope > .worklog-panel');
    const anchor = document.querySelector('#chatStream [data-geom-anchor="1"]');
    const back = document.getElementById('backBottom');
    return {
      scrollTop: scroll.scrollTop, scrollHeight: scroll.scrollHeight, clientHeight: scroll.clientHeight,
      gap: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight,
      floorFound: Boolean(floor), floorHeight: floor ? floor.getBoundingClientRect().height : 0,
      detailsHeight: det ? det.getBoundingClientRect().height : null,
      detailsOpen: det ? Boolean(det.open) : null,
      panelFound: Boolean(panel),
      panelNaturalErrorPx: panel ? Math.abs(panel.getBoundingClientRect().height - panel.scrollHeight) : null,
      panelOverflowY: panel ? getComputedStyle(panel).overflowY : null,
      panelMaxHeight: panel ? getComputedStyle(panel).maxHeight : null,
      anchorFound: Boolean(anchor), anchorTop: anchor ? anchor.getBoundingClientRect().top : null,
      anchorMsgId: anchor?.dataset?.msgId ?? null,
      backHidden: back ? back.hidden : null,
      isLiveViewport: det?.classList.contains('is-live-viewport') ?? false,
      isFolding: det?.classList.contains('is-folding') ?? false,
      expandButtonFound: Boolean(det?.querySelector(':scope > summary .worklog-expand-btn')),
    };
  });
  const before = await readState();
  const observations = [{...before, afterBatch: 0}];
  for (let i = 1; i <= 4; i++) {
    await appendProbeThinking(context, origin, runId,
      `\n\nM5 阅读位置保持第 ${i} 段：流式过程继续向下自然增长，不改变上方阅读锚点与垫块高度。`.repeat(8));
    observations.push({...await readState(), afterBatch: i});
  }
  const last = observations[observations.length - 1];
  const anchorShifts = observations.filter(item => Number.isFinite(item.anchorTop))
    .map(item => round(Math.abs(item.anchorTop - picked.top)));
  const scrollTopShifts = observations.map(item => round(Math.abs(item.scrollTop - before.scrollTop)));
  const floorHeights = observations.map(item => round(item.floorHeight || 0));
  const naturalErrors = [initialGeometry, ...observations].map(item => item.panelNaturalErrorPx).filter(Number.isFinite);
  const maxAnchorShiftPx = anchorShifts.length ? round(Math.max(...anchorShifts)) : null;
  const maxScrollTopShiftPx = scrollTopShifts.length ? round(Math.max(...scrollTopShifts)) : null;
  const floorHeightRangePx = floorHeights.length ? round(Math.max(...floorHeights) - Math.min(...floorHeights)) : null;
  const detailsGrowthPx = before.detailsHeight !== null && last.detailsHeight !== null ? round(last.detailsHeight - before.detailsHeight) : null;
  const stayedPaused = observations.every(item => item.gap > 28 && item.backHidden === false);
  const anchorIdentityIntact = observations.every(item => item.anchorFound && item.anchorMsgId === picked.msgId);
  const naturalOk = initialGeometry.detailsOpen === true && initialGeometry.panelFound && !initialGeometry.isLiveViewport
    && !initialGeometry.isFolding && !initialGeometry.expandButtonFound
    && !/(auto|scroll)/.test(String(initialGeometry.panelOverflowY || ''))
    && (!initialGeometry.panelMaxHeight || initialGeometry.panelMaxHeight === 'none')
    && naturalErrors.length > 0 && Math.max(...naturalErrors) <= 1;
  const passed = naturalOk && Boolean(picked) && stayedPaused && anchorIdentityIntact
    && maxAnchorShiftPx !== null && maxAnchorShiftPx <= 1.5
    && maxScrollTopShiftPx !== null && maxScrollTopShiftPx <= 1.5
    && floorHeightRangePx !== null && floorHeightRangePx <= 0.5
    && detailsGrowthPx !== null && detailsGrowthPx > 0
    && observations.every(item => item.detailsOpen === true && !item.isLiveViewport && !item.isFolding && !item.expandButtonFound);
  return {anchor: picked, initial: {...initial, ...initialGeometry, detailsHeight: initialGeometry.detailsHeight},
    observations, maxAnchorShiftPx, maxScrollTopShiftPx, floorHeightRangePx, floorHeights,
    detailsGrowthPx, stayedPaused, anchorIdentityIntact, naturalOk, passed};
}

async function runViewport(browser, fixture, origin, viewport, outputDir, concurrency) {
  const started = Date.now();
  const consoleErrors = [], pageErrors = [], requestFailures = [];
  const screenshots = [];
  const result = {name: viewport.name, width: viewport.width, height: viewport.height, kind: viewport.kind,
    status: 'failed', metrics: {}, screenshots, consoleErrors, pageErrors, requestFailures};
  let context = null;
  let runId = null;
  let samplerSnapshot = null;
  try {
    context = await browser.newContext({viewport: {width: viewport.width, height: viewport.height}, deviceScaleFactor: 1,
      isMobile: viewport.isMobile, hasTouch: viewport.hasTouch, userAgent: viewport.userAgent,
      locale: 'zh-CN', serviceWorkers: 'block'});
    await context.addInitScript(() => {
      try {
        localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped', at: Date.now()}));
        localStorage.setItem('tailai_ui_prefs_v1', JSON.stringify({task_popup_notify: false, browser_notify: false}));
      } catch (_) {}
    });
    await context.addInitScript(value => {
      try {
        Object.defineProperty(navigator, 'platform', {get: () => 'MacIntel'});
        Object.defineProperty(navigator, 'maxTouchPoints', {get: () => value});
      } catch (_) {}
    }, viewport.maxTouchPoints);
    await context.addInitScript(installGeometrySampler);
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 1000)); });
    page.on('pageerror', error => pageErrors.push(String(error.message || error).slice(0, 1000)));
    page.on('requestfailed', request => requestFailures.push({url: request.url().replace(/\?.*$/, ''), error: request.failure()?.errorText || 'failed'}));

    const created = await context.request.post(`${origin}/api/qa/create`, {data: {name: viewport.name, mode: 'replay'}});
    if (!created.ok()) throw new Error('fixture create HTTP ' + created.status());
    runId = (await created.json()).runId;
    await page.goto(`${origin}/?run=${runId}#thread=${fixture.THREAD_ID}`, {waitUntil: 'domcontentloaded', timeout: 20000});
    await page.waitForSelector('.turn-assistant[data-msg-id="3728"]', {state: 'attached', timeout: 20000});
    await page.waitForFunction(() => {
      const sc = document.getElementById('chatScroll');
      return sc && !sc.classList.contains('is-positioning') && sc.scrollHeight > sc.clientHeight + 100;
    }, null, {timeout: 20000});
    await page.evaluate(() => document.fonts.ready.then(() => true));
    // 冷启动字体替换会污染几何窗口；先显式加载全部 FontFace，再开始流式回放。
    result.fontPreload = await page.evaluate(async () => {
      const faces = [...document.fonts];
      const results = await Promise.allSettled(faces.map(face => face.load()));
      await document.fonts.ready;
      return {requested: faces.length, loaded: results.filter(item => item.status === 'fulfilled').length,
        rejected: results.filter(item => item.status === 'rejected').map(item => String(item.reason?.message || item.reason)),
        status: document.fonts.status};
    });
    result.navigation = await readGeometry(page);
    // The independent expand/idle probe runs during the main replay, keeping
    // each viewport close to the requested 15-second budget.
    const expandPromise = expandProbe(browser, fixture, origin, viewport);
    await page.evaluate(pointerCoarse => window.__geometrySampler.begin({pointerCoarse}), viewport.hasTouch);
    const ready = await context.request.post(`${origin}/api/qa/ready?run=${runId}`);
    if (!ready.ok()) throw new Error('fixture ready HTTP ' + ready.status());
    const replay = await ready.json();
    result.replayStartAt = replay.startAt;

    await page.waitForFunction(() => {
      const panel = document.querySelector('.turn-assistant[data-msg-id="3728"] details.codex-worklog > .worklog-panel');
      return panel && panel.textContent.trim().length > 10;
    }, null, {timeout: 5000});
    await page.evaluate(() => window.__geometrySampler.observeDetails());
    await page.screenshot({path: path.join(outputDir, `${viewport.name}-streaming.png`), fullPage: false});
    screenshots.push({label: 'streaming', path: rel(path.join(outputDir, `${viewport.name}-streaming.png`))});

    // Idle-hint timing is measured on the independent probe page, where no
    // WebSocket render can overwrite the clock dataset between ticks.
    await page.waitForFunction(body => {
      const prose = document.querySelector('.turn-assistant[data-msg-id="3728"] [data-prose-idx]');
      return prose && prose.textContent.includes('几何验收完成') && prose.textContent.length >= Math.min(180, body.length);
    }, ANSWER, {timeout: 12000});
    await page.evaluate(() => window.__geometrySampler.markPromotion());
    await pause(400); // 等流式渲染稳定，再建立 M7 的探针前基线。
    const m7Baseline = await readGeometry(page);
    // M7 在正文晋升后探针，避免计时文本变化进入 M1~M3 的思考几何窗口。
    // 夹具暂停推帧，确保 syncThinkingSummaryTimer 不会覆盖定格值。
    await setReplayPaused(context, origin, runId, true);
    await pause(200); // 等待暂停前已在途的最后一帧完成应用侧渲染。
    try {
      result.M7 = {timerCases: await timerProbe(page, m7Baseline)};
    } finally {
      await setReplayPaused(context, origin, runId, false);
    }
    await page.waitForFunction(() => {
      const prose = document.querySelector('.turn-assistant[data-msg-id="3728"] [data-prose-idx]');
      return prose && prose.textContent.length > 260;
    }, null, {timeout: 5000});
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const state = await (await context.request.get(`${origin}/api/qa/state?run=${runId}`)).json();
      if (state.done) break;
      await pause(50);
    }
    await pause(500);
    await page.screenshot({path: path.join(outputDir, `${viewport.name}-folded.png`), fullPage: false});
    screenshots.push({label: 'folded', path: rel(path.join(outputDir, `${viewport.name}-folded.png`))});
    await page.evaluate(() => window.__geometrySampler.stop());
    samplerSnapshot = await page.evaluate(() => window.__geometrySampler.snapshot());
    result.diagnostics = samplerSnapshot.diagnostics || null;
    result.interactionEvents = samplerSnapshot.interactionEvents || null;
    result.pointerCoarseContract = {
      expected: viewport.hasTouch, sampleCount: samplerSnapshot.pointerContract?.sampleCount || 0,
      violationCount: samplerSnapshot.pointerContract?.violations.length || 0,
      violations: samplerSnapshot.pointerContract?.violations || [],
      firstSample: samplerSnapshot.samples[0]?.pointerCoarse ?? null,
      lastSample: samplerSnapshot.samples.at(-1)?.pointerCoarse ?? null,
      passed: Boolean(samplerSnapshot.pointerContract?.sampleCount) && !(samplerSnapshot.pointerContract?.violations.length),
    };
    result.fontEvidence = samplerSnapshot.fontEvidence || null;
    const analyzed = analyzeSnapshot(samplerSnapshot);
    for (const key of ['M1', 'M2', 'M3', 'M4', 'M8']) result.metrics[key] = analyzed[key];
    result.sampling = {
      thinkingFrames: analyzed.thinking.length, streamingFrames: analyzed.streaming.length, totalFrames: analyzed.all.length,
      firstThinkingFrame: analyzed.thinking[0] || null, lastThinkingFrame: analyzed.thinking.at(-1) || null,
      sources: [...new Set(analyzed.all.map(sample => sample.source))],
      method: 'rAF plus ResizeObserver registered after app observers (final pre-paint state)',
    };
    const probe = await expandPromise;
    // M5/M9 来自独立探针页：非跟随阅读位置保持与贴底跟随恢复。
    result.M5 = probe.reading;
    result.metrics.M5 = result.M5;
    result.M9 = probe.follow;
    result.metrics.M9 = result.M9;
    // M6 在主页面 done 收起后点击摘要，验证一次性展开完整过程且为自然高度。
    result.M6 = await doneExpandProbe(page);
    result.metrics.M6 = result.M6;
    result.M7.silence = probe.silence;
    result.M7.passed = result.M7.timerCases.every(item => item.timerFound && item.textMatches
      && item.thinkTimerLeftShiftPx !== null && Math.abs(item.thinkTimerLeftShiftPx) <= 0.5
      && item.liveElapsedLeftShiftPx !== null && Math.abs(item.liveElapsedLeftShiftPx) <= 0.5)
      && result.M7.silence.passed;
    result.metrics.M7 = result.M7;
    result.M7.timerNodeMissing = result.M7.timerCases.some(item => !item.timerFound);
    result.M7.maxThinkTimerLeftShiftPx = result.M7.timerCases.some(item => item.thinkTimerLeftShiftPx === null)
      ? null : Math.max(0, ...result.M7.timerCases.map(item => Math.abs(item.thinkTimerLeftShiftPx)));
    result.M7.maxLiveElapsedLeftShiftPx = result.M7.timerCases.some(item => item.liveElapsedLeftShiftPx === null)
      ? null : Math.max(0, ...result.M7.timerCases.map(item => Math.abs(item.liveElapsedLeftShiftPx)));
    result.M7.maxLabelLeftShiftPx = result.M7.silence.labelLeftShiftPx;
    result.M7.maxLabelWidthShiftPx = result.M7.silence.labelWidthShiftPx;

    const finalGeometry = await readGeometry(page);
    result.metrics.M8 = {...result.metrics.M8, horizontalOverflow: finalGeometry.documentScrollWidth > finalGeometry.innerWidth + 1,
      documentScrollWidth: finalGeometry.documentScrollWidth, innerWidth: finalGeometry.innerWidth,
      consoleErrorCount: consoleErrors.length, pageErrorCount: pageErrors.length,
      passed: analyzed.M8.horizontalOverflowFrameCount === 0 && finalGeometry.documentScrollWidth <= finalGeometry.innerWidth + 1
        && consoleErrors.length === 0 && pageErrors.length === 0};
    result.metrics.M8.documentScrollWidth = finalGeometry.documentScrollWidth;
    result.metrics.M8.innerWidth = finalGeometry.innerWidth;
    result.status = Object.values(result.metrics).every(metric => metric && metric.passed)
      && result.pointerCoarseContract?.passed === true ? 'passed' : 'failed';
    result.failures = Object.entries(result.metrics).filter(([, metric]) => !metric?.passed).map(([key]) => key);
    if (result.pointerCoarseContract?.passed !== true) result.failures.push('pointerCoarseContract');
  } catch (error) {
    result.error = String(error.stack || error);
    result.failures = Object.keys(result.metrics).filter(key => !result.metrics[key]?.passed);
    if (!result.failures.length) result.failures = ['harness'];
    try {
      if (context) {
        const page = context.pages()[0];
        if (page) {
          samplerSnapshot = await page.evaluate(() => window.__geometrySampler?.snapshot()).catch(() => null);
          await page.screenshot({path: path.join(outputDir, `${viewport.name}-failure.png`), fullPage: false, timeout: 5000}).catch(() => {});
        }
      }
    } catch (_) {}
    if (samplerSnapshot) {
      try {
        const analyzed = analyzeSnapshot(samplerSnapshot);
        result.pointerCoarseContract = {
          expected: viewport.hasTouch, sampleCount: samplerSnapshot.pointerContract?.sampleCount || 0,
          violationCount: samplerSnapshot.pointerContract?.violations.length || 0,
          violations: samplerSnapshot.pointerContract?.violations || [],
          firstSample: samplerSnapshot.samples[0]?.pointerCoarse ?? null,
          lastSample: samplerSnapshot.samples.at(-1)?.pointerCoarse ?? null,
          passed: Boolean(samplerSnapshot.pointerContract?.sampleCount) && !(samplerSnapshot.pointerContract?.violations.length),
        };
        for (const key of ['M1', 'M2', 'M3', 'M4', 'M8']) if (!result.metrics[key]) result.metrics[key] = analyzed[key];
      } catch (_) {}
    }
  } finally {
    result.wallSeconds = round((Date.now() - started) / 1000);
    result.consoleErrors = consoleErrors;
    result.pageErrors = pageErrors;
    result.requestFailures = requestFailures;
    if (context) await context.close().catch(() => {});
    if (runId && fixture.runs.get(runId)?.timer) clearInterval(fixture.runs.get(runId).timer);
  }
  return result;
}

// M9 在独立探针页验证主对话外层贴底：回到底部后恢复跟随，内容继续流式增长时每帧间隙 ≤2px。
async function followProbe(page, context, origin, runId) {
  await page.evaluate(() => {
    const scroll = document.getElementById('chatScroll');
    scroll.scrollTop = scroll.scrollHeight;
    scroll.dispatchEvent(new Event('scroll'));
  });
  await pause(320);
  const start = await page.evaluate(() => {
    const scroll = document.getElementById('chatScroll');
    const det = document.querySelector('.turn-assistant[data-msg-id="3728"] details.codex-worklog');
    const back = document.getElementById('backBottom');
    return {scrollTop: scroll.scrollTop, gap: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight,
      backHidden: back ? back.hidden : null, detailsHeight: det ? det.getBoundingClientRect().height : null,
      detailsOpen: det ? Boolean(det.open) : null};
  });
  await page.evaluate(() => {
    const scroll = document.getElementById('chatScroll');
    const state = window.__outerFollowProbe = {running: true, samples: []};
    const sample = () => {
      if (!state.running) return;
      const det = document.querySelector('.turn-assistant[data-msg-id="3728"] details.codex-worklog');
      state.samples.push({t: performance.now(),
        gap: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight,
        detailsHeight: det ? det.getBoundingClientRect().height : 0,
        detailsOpen: det ? Boolean(det.open) : null,
        isLiveViewport: det?.classList.contains('is-live-viewport') ?? false,
        isFolding: det?.classList.contains('is-folding') ?? false});
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  for (let i = 1; i <= 3; i++) {
    await appendProbeThinking(context, origin, runId,
      `\n\nM9 回到底部后恢复流式跟随第 ${i} 段：内容继续自然增长。`.repeat(8));
  }
  const recovered = await page.evaluate(() => {
    window.__outerFollowProbe.running = false;
    const scroll = document.getElementById('chatScroll');
    const det = document.querySelector('.turn-assistant[data-msg-id="3728"] details.codex-worklog');
    const back = document.getElementById('backBottom');
    return {samples: window.__outerFollowProbe.samples,
      current: {scrollTop: scroll.scrollTop, gap: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight,
        backHidden: back ? back.hidden : null, detailsHeight: det ? det.getBoundingClientRect().height : null}};
  });
  const samples = recovered.samples;
  const violations = samples.filter(sample => sample.gap > 2);
  const detailsGrowthPx = start.detailsHeight !== null && recovered.current.detailsHeight !== null
    ? round(recovered.current.detailsHeight - start.detailsHeight) : null;
  const allOpen = samples.every(sample => sample.detailsOpen === true);
  const cleanClasses = samples.every(sample => !sample.isLiveViewport && !sample.isFolding);
  const passed = start.gap <= 2 && start.backHidden === true && samples.length > 0
    && violations.length === 0 && detailsGrowthPx !== null && detailsGrowthPx > 0
    && allOpen && cleanClasses && recovered.current.backHidden === true && recovered.current.gap <= 2;
  return {start, current: recovered.current, sampleCount: samples.length,
    followFrameCount: samples.length, followGapViolationCount: violations.length,
    maxFollowGapPx: samples.length ? round(Math.max(...samples.map(sample => sample.gap))) : null,
    detailsGrowthPx, allOpen, cleanClasses, passed};
}

// M6 在主页面整轮 done 收起后点击摘要，验证一次性展开完整过程且恢复自然高度。
async function doneExpandProbe(page) {
  const summaryLocator = page.locator('.turn-assistant[data-msg-id="3728"] details.codex-worklog > summary');
  await summaryLocator.waitFor({state: 'visible', timeout: 5000});
  const collapsed = await readGeometry(page);
  await summaryLocator.click();
  await pause(200);
  const expanded = await readGeometry(page);
  const height = Number.parseFloat(expanded.panelComputedHeight);
  const naturalError = expanded.panelFound ? round(Math.abs(height - expanded.panelScrollHeight)) : null;
  const collapsedChecks = {
    detailsOpenFalse: collapsed.detailsOpen === false,
    compactTrace: collapsed.isCompactTrace === true,
    summaryMatches: /^已处理 .+ · \d+ 个工具$/.test(collapsed.summaryText || ''),
    singleLine: collapsed.summaryHeight !== null && collapsed.summaryHeight <= 32
      && collapsed.detailsHeight !== null && collapsed.detailsHeight <= 40,
    noExpandButton: collapsed.expandButtonFound === false,
    noLiveViewport: collapsed.isLiveViewport === false,
    noFolding: collapsed.isFolding === false,
  };
  const expandedChecks = {
    detailsOpenTrue: expanded.detailsOpen === true,
    fullProcessVisible: expanded.panelFound && expanded.panelTextLength > 300,
    naturalHeight: naturalError !== null && naturalError <= 1,
    notInnerScroll: expanded.isLiveViewport === false
      && !/(auto|scroll)/.test(String(expanded.panelOverflowY || ''))
      && (!expanded.panelMaxHeight || expanded.panelMaxHeight === 'none'),
    noExpandButton: expanded.expandButtonFound === false,
    noFolding: expanded.isFolding === false,
  };
  const passed = Object.values(collapsedChecks).every(Boolean) && Object.values(expandedChecks).every(Boolean);
  return {collapsed, expanded, collapsedChecks, expandedChecks,
    naturalHeightErrorPx: naturalError, panelTextLength: expanded.panelTextLength, passed};
}

async function expandProbe(browser, fixture, origin, viewport) {
  let context = null;
  let runId = null;
  try {
    context = await browser.newContext({viewport: {width: viewport.width, height: viewport.height}, deviceScaleFactor: 1,
      isMobile: viewport.isMobile, hasTouch: viewport.hasTouch, userAgent: viewport.userAgent,
      locale: 'zh-CN', serviceWorkers: 'block'});
    await context.addInitScript(value => {
      try {
        Object.defineProperty(navigator, 'platform', {get: () => 'MacIntel'});
        Object.defineProperty(navigator, 'maxTouchPoints', {get: () => value});
      } catch (_) {}
    }, viewport.maxTouchPoints);
    await context.addInitScript(() => {
      try {
        localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped', at: Date.now()}));
        localStorage.setItem('tailai_ui_prefs_v1', JSON.stringify({task_popup_notify: false, browser_notify: false}));
      } catch (_) {}
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const created = await context.request.post(`${origin}/api/qa/create`, {data: {name: viewport.name + '-reading', mode: 'probe'}});
    if (!created.ok()) throw new Error('probe create HTTP ' + created.status());
    runId = (await created.json()).runId;
    await page.goto(`${origin}/?run=${runId}#thread=${fixture.THREAD_ID}`, {waitUntil: 'domcontentloaded', timeout: 15000});
    await page.waitForFunction(() => {
      const det = document.querySelector('.turn-assistant[data-msg-id="3728"] details.codex-worklog');
      const panel = det?.querySelector(':scope > .worklog-panel');
      return det?.open && panel && panel.textContent.trim().length > 100;
    }, null, {timeout: 12000});
    await page.evaluate(() => document.fonts.ready.then(() => true));
    const silence = await silenceProbe(page);
    const reading = await readingProbe(page, context, origin, runId);
    const follow = await followProbe(page, context, origin, runId);
    return {reading, follow, silence, passed: reading.passed && follow.passed && silence.passed};
  } catch (error) {
    const message = String(error?.stack || error?.message || error);
    return {reading: {passed: false, error: message},
      follow: {passed: false, error: message},
      silence: {passed: false, supported: false, error: message},
      passed: false, error: message};
  } finally {
    if (context) await context.close().catch(() => {});
    if (runId && fixture.runs.get(runId)?.timer) clearInterval(fixture.runs.get(runId).timer);
  }
}

function passSignature(result) {
  return Object.fromEntries(['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8', 'M9'].map(key => [key, Boolean(result.metrics?.[key]?.passed)]));
}

function printTable(results) {
  const header = ['视口', 'M1 变高/最大Δ', 'M2 scrollH/gap', 'M3 左移/身份', 'M4 关/开', 'M5 锚点/floor', 'M6 自然误差', 'M7 think/live/labelW', 'M8 溢出/错误', 'M9 贴底/gap'];
  const rows = results.map(result => {
    const m = result.metrics;
    return [result.name,
      `${m.M1?.changeCount ?? '—'}/${m.M1?.maxAbsDeltaPx ?? '—'}px`,
      `${m.M2?.changeCount ?? '—'}/${m.M2?.maxFollowGapPx ?? '—'}px`,
      `${m.M3?.maxLeftDisplacementPx ?? '—'}px/${m.M3?.summaryIdentityViolationFrames ?? '—'}`,
      `${m.M4?.trueToFalseCount ?? '—'}/${m.M4?.falseToTrueCount ?? '—'}`,
      `${m.M5?.maxAnchorShiftPx ?? '—'}px/${m.M5?.floorHeightRangePx ?? '—'}px`,
      `${m.M6?.naturalHeightErrorPx ?? '—'}px`,
      `${m.M7?.timerNodeMissing ? '缺失' : (m.M7?.maxThinkTimerLeftShiftPx ?? '—') + 'px'}/${m.M7?.maxLiveElapsedLeftShiftPx ?? '—'}px/${m.M7?.maxLabelWidthShiftPx ?? '—'}px`,
      `${m.M8?.horizontalOverflowFrameCount ?? '—'}/${(m.M8?.consoleErrorCount ?? 0) + (m.M8?.pageErrorCount ?? 0)}`,
      `${m.M9?.maxFollowGapPx ?? '—'}px/${m.M9?.followGapViolationCount ?? '—'}`];
  });
  const widths = header.map((text, index) => Math.max(text.length, ...rows.map(row => String(row[index]).length)));
  const line = row => row.map((cell, index) => String(cell).padEnd(widths[index])).join(' | ');
  console.log(line(header));
  console.log(widths.map(width => '-'.repeat(width)).join('-+-'));
  for (const row of rows) console.log(line(row));
}

function processAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

async function main() {
  fs.mkdirSync(OUTPUT_DIR, {recursive: true});
  const runId = nowId() + '-' + process.pid;
  const runDir = path.join(OUTPUT_DIR, 'runs', runId);
  fs.mkdirSync(runDir, {recursive: true});
  const previousPath = path.join(OUTPUT_DIR, 'report.json');
  const previous = fs.existsSync(previousPath) ? JSON.parse(fs.readFileSync(previousPath, 'utf8')) : null;
  const fixture = createGeometryFixture({staticRoot: STATIC_ROOT});
  let browser = null;
  let browserServer = null;
  let tempRoot = null;
  let browserPid = null;
  let timedOut = false;
  let watchdog = null;
  const results = [];
  try {
    const origin = await fixture.listen();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thinking-geometry-'));
    browserServer = await chromium.launchServer({headless: true, executablePath: CHROMIUM,
      args: ['--no-sandbox', '--no-proxy-server', '--disable-dev-shm-usage', '--disable-background-networking'],
      env: {...process.env, TMPDIR: tempRoot}, timeout: 20000});
    browser = await chromium.connect({wsEndpoint: browserServer.wsEndpoint()});
    browserPid = browserServer.process()?.pid || null;
    watchdog = setTimeout(() => { timedOut = true; browser?.close().catch(() => {}); }, 280000);
    watchdog.unref?.();
    let cursor = 0;
    const worker = async () => {
      while (cursor < VIEWPORTS.length && !timedOut) {
        const viewport = VIEWPORTS[cursor++];
        const result = await runViewport(browser, fixture, origin, viewport, OUTPUT_DIR, CONCURRENCY);
        results.push(result);
        fs.writeFileSync(path.join(runDir, `${viewport.name}.json`), JSON.stringify(result, null, 2) + '\n');
        console.log(`[${result.status}] ${viewport.name}${result.error ? ' — ' + result.error.split('\n')[0] : ''}`);
      }
    };
    await Promise.allSettled(Array.from({length: Math.min(CONCURRENCY, VIEWPORTS.length)}, worker));
  } finally {
    if (watchdog) clearTimeout(watchdog);
    const cleanupErrors = [];
    try { if (browser) await browser.close(); } catch (error) { cleanupErrors.push(String(error.message || error)); }
    try { if (browserServer) await browserServer.close(); } catch (error) { cleanupErrors.push(String(error.message || error)); }
    try { await fixture.close(); } catch (error) { cleanupErrors.push(String(error.message || error)); }
    try { if (tempRoot) fs.rmSync(tempRoot, {recursive: true, force: true, maxRetries: 3}); } catch (error) { cleanupErrors.push(String(error.message || error)); }
    if (cleanupErrors.length) console.error('cleanup:', cleanupErrors.join(' | '));
  }
  const residualBrowserProcess = processAlive(browserPid);
  const residualProfile = tempRoot ? fs.existsSync(tempRoot) : false;
  const order = new Map(VIEWPORTS.map((viewport, index) => [viewport.name, index]));
  results.sort((a, b) => (order.get(a.name) ?? 99) - (order.get(b.name) ?? 99));
  for (const result of results) {
    if (!result.metrics.M8) result.metrics.M8 = {passed: false, nodeMissing: true, reason: 'sampler unavailable'};
    result.metrics.M8.cleanup = {residualBrowserProcess, residualProfile, openFixtureSockets: 0};
    result.status = Object.values(result.metrics).every(metric => metric?.passed)
      && result.pointerCoarseContract?.passed === true && !residualBrowserProcess && !residualProfile ? 'passed' : 'failed';
    result.failures = Object.entries(result.metrics).filter(([, metric]) => !metric?.passed).map(([key]) => key);
    if (result.pointerCoarseContract?.passed !== true) result.failures.push('pointerCoarseContract');
    if (residualBrowserProcess || residualProfile) result.failures.push('cleanup');
  }
  const report = {
    status: results.length === VIEWPORTS.length && results.every(result => result.status === 'passed') ? 'passed' : 'failed',
    runId, generatedAt: new Date().toISOString(), staticRoot: STATIC_ROOT, outputDir: rel(OUTPUT_DIR),
    browser: {engine: 'chromium', version: browser?.version?.() || null, executablePath: CHROMIUM,
      note: 'Headless Chromium only; iPad/iPhone UA and touch are emulation, not real Safari.'},
    method: {
      transport: 'loopback HTTP + /ws/threads/{id}; production static bytes served unchanged',
      viewports: VIEWPORTS, concurrency: CONCURRENCY,
      replay: {thinkingGrowthSeconds: [0, 7.4], updatesPerSecond: 20, toolStartSeconds: 3.05,
        toolDoneSeconds: 3.48, provisionalCommentarySeconds: 7.45, answerPromotionSeconds: 8.7,
        answerGrowthSeconds: 2, doneSeconds: 10.8, probe: 'separate fresh turn for reading/follow; done expand click on main page'},
      sampling: 'Every rAF and every ResizeObserver callback registered after application observers; M1 uses first non-empty thinking frame through the frame before answer promotion, M2~M4 cover all streaming frames before done and the collapsed done frames.',
      scrollWrites: 'scrollTop setter/scrollTo/scrollBy patched with Error().stack; touch-active writes excluded from M2, retained in report.',
      pointerCoarseContract: 'Outside M1~M8: touch viewports must keep matchMedia(pointer: coarse)=true for every sample; desktop must keep it false. Any violation fails the viewport.',
      m7ClockControl: 'Fixture pushes paused after answer promotion; data-think-frozen-ms drives five clock cases, then the attribute is removed and one clock tick restores the app-managed value.',
      metrics: {
        M1: 'streaming details natural height grows without collapse (≤8px Markdown tail reflow tolerated); no inner scroll, no height cap, no is-live-viewport/is-folding/expand button; stays open',
        M2: '#chatScroll follows bottom through streaming growth (gap ≤2px); non-user scrollTop decreases only when content height shrinks naturally',
        M3: 'summary label/timer/caret node identity and left edge stay stable; no expand button during streaming',
        M4: 'open throughout streaming (including answer phase); exactly one true→false after done; done collapses to single-line summary (已处理 … · N 个工具, height ≤40px); no folding transition, no live viewport, no expand button',
        M5: 'non-follow reading probe: upward scroll pauses follow; appended streaming content grows only below; reading anchor and .chat-reading-floor height stay stable; no inner scroll/expand button',
        M6: 'after done, click compact summary expands full process; natural panel height ≈ scrollHeight within 1px; no inner scroll/live viewport/folding/expand button',
        M7: 'five data-think-frozen-ms clock cases; think timer and live elapsed left positions stable; real idle hint appear/disappear keeps label left/width stable',
        M8: 'no horizontal overflow, console.error, pageerror, residual browser/profile',
        M9: 'pinned-bottom follow after returning to bottom: every streaming rAF sample keeps outer #chatScroll gap ≤2px while content grows',
      },
      screenshotsPerViewport: 2,
      timeoutSeconds: 280,
    },
    fixture: {thinkingLength: THINKING.length, answerLength: ANSWER.length,
      requests: fixture.requests.length, wsFrames: fixture.wsFrames.length},
    cleanup: {residualBrowserProcess, residualProfile, browserPid, tempRootRemoved: !residualProfile,
      fixtureClosed: true, note: 'browser launched with a dedicated TMPDIR; removed after browser.close()'},
    viewports: results,
  };
  if (timedOut) report.status = 'failed';
  if (previous) {
    const current = Object.fromEntries(results.map(result => [result.name, passSignature(result)]));
    const old = Object.fromEntries((previous.viewports || []).map(result => [result.name, passSignature(result)]));
    const differences = VIEWPORTS.filter(viewport => JSON.stringify(current[viewport.name]) !== JSON.stringify(old[viewport.name]));
    const reproducibility = {checkedAt: new Date().toISOString(), previousRunId: previous.runId, currentRunId: runId,
      passFailPatternIdentical: differences.length === 0, differences,
      previousStatus: previous.status, currentStatus: report.status,
      note: 'Counts and subpixel values may vary with scheduler; pass/fail pattern is the reproducibility criterion.'};
    fs.writeFileSync(path.join(OUTPUT_DIR, 'reproducibility.json'), JSON.stringify(reproducibility, null, 2) + '\n');
    report.reproducibility = reproducibility;
  }
  fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  fs.writeFileSync(previousPath, JSON.stringify(report, null, 2) + '\n');
  const historyPath = path.join(OUTPUT_DIR, 'run-history.json');
  const history = fs.existsSync(historyPath) ? JSON.parse(fs.readFileSync(historyPath, 'utf8')) : [];
  history.push({runId, generatedAt: report.generatedAt, status: report.status,
    signatures: Object.fromEntries(results.map(result => [result.name, passSignature(result)])),
    report: rel(path.join(runDir, 'report.json'))});
  fs.writeFileSync(historyPath, JSON.stringify(history.slice(-20), null, 2) + '\n');
  printTable(results);
  console.log(`\nreport: ${rel(previousPath)}`);
  console.log(`status: ${report.status}; cleanup: browser=${residualBrowserProcess ? 'RESIDUAL' : 'ok'} profile=${residualProfile ? 'RESIDUAL' : 'ok'}`);
  if (previous) console.log(`reproducible pass/fail pattern: ${report.reproducibility.passFailPatternIdentical ? 'yes' : 'NO'}`);
  process.exitCode = report.status === 'passed' ? 0 : 1;
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
