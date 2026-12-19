'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sourcePath = path.join(__dirname, '..', 'static', 'src', '21_thinking_view.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const coreSource = fs.readFileSync(path.join(__dirname, '..', 'static', 'src', '20_messages_modes.js'), 'utf8');

class FakeClassList {
  constructor(...names) { this.names = new Set(names); }
  add(...names) { for (const name of names) this.names.add(name); }
  remove(...names) { for (const name of names) this.names.delete(name); }
  contains(name) { return this.names.has(name); }
}

function createEnvironment({following = false} = {}) {
  let nextRaf = 1, nextTimer = 1, now = 1000;
  const rafs = new Map(), timers = new Map();
  const context = {
    console,
    setTimeout(callback, delay) {
      const id = nextTimer++;
      timers.set(id, {callback, delay});
      return {id, unref() {}};
    },
    clearTimeout(id) { timers.delete(id?.id ?? id); },
    requestAnimationFrame(callback) {
      const id = nextRaf++;
      rafs.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id) { rafs.delete(id); },
  };
  vm.createContext(context);
  vm.runInContext(`${source}\nglobalThis.thinkingViewApi = {thinkingViewState, formatThinkElapsed, syncThinkingClocks, createThinkingFoldController};`, context);
  const api = context.thinkingViewApi;
  const fixture = createFoldFixture();
  let commits = 0;
  const controller = api.createThinkingFoldController({
    isFollowing: () => following,
    commitScrollBottom: () => { commits++; },
  });
  return {
    api, fixture, controller,
    get commits() { return commits; },
    runFrame() {
      now += 16;
      const batch = [...rafs.values()];
      rafs.clear();
      for (const callback of batch) callback(now);
    },
    timers,
    rafs,
  };
}

function createFoldFixture({scrollTop = 500} = {}) {
  const det = {
    open: true,
    dataset: {traceKey: 'trace-key'},
    classList: new FakeClassList(),
    removedAttributes: [],
    querySelector() { return null; },
    removeAttribute(name) { this.removedAttributes.push(name); },
  };
  const scroller = {
    scrollTop,
    getBoundingClientRect() { return {top: 0, bottom: 600}; },
  };
  return {det, scroller};
}

let passed = 0;
function test(name, callback) {
  try {
    callback();
    passed++;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    console.error(`not ok ${passed + 1} - ${name}`);
    throw error;
  }
}

const baseState = Object.freeze({
  status: 'streaming', displayMode: 'auto', declaredPhase: 'answer', phase: 'answer',
  hasBody: true, bodyPromoted: true, segPending: false, awaiting: false, answeredQuestionOnly: false,
  hasSubagent: false, hasRunningSubagent: false, hasInterleavedProcess: false,
  isPlanTurn: false, closedBySteer: false, closedBySubagent: false,
  hasLiveSubagentExclusion: false, userOverride: undefined, foldCommitted: false,
});

function state(input = {}) {
  const api = createEnvironment().api;
  return api.thinkingViewState({...baseState, ...input});
}

test('纯回答流式段正文出现后平滑收拢，思考/工具/交错过程阶段保持展开', () => {
  const answerReady = {phase: 'answer', autoOpen: false, open: false, liveViewport: false, foldEligible: true};
  assert.deepEqual({...state()}, answerReady);
  for (const input of [{phase: 'thinking'}, {phase: 'tools'}, {declaredPhase: 'thinking'}, {declaredPhase: 'tools'},
    {hasBody: false}, {hasInterleavedProcess: true}]) {
    const result = state(input);
    assert.equal(result.autoOpen, true, JSON.stringify(input));
    assert.equal(result.open, true, JSON.stringify(input));
    assert.equal(result.liveViewport, false, JSON.stringify(input));
    assert.equal(result.foldEligible, false, JSON.stringify(input));
  }
});

test('整轮结束后收起并具备一次性折叠资格', () => {
  const done = state({status: 'done'});
  assert.equal(done.autoOpen, false);
  assert.equal(done.open, false);
  assert.equal(done.liveViewport, false);
  assert.equal(done.foldEligible, true);
  const doneWithTools = state({status: 'done', hasInterleavedProcess: true});
  assert.equal(doneWithTools.open, false);
  assert.equal(doneWithTools.foldEligible, false);
  const donePending = state({status: 'done', pendingQuestion: true});
  assert.equal(donePending.autoOpen, true);
  assert.equal(donePending.foldEligible, false);
});

test('expanded、compact、hidden 与非流式分支保持旧语义', () => {
  assert.equal(state({displayMode: 'expanded'}).autoOpen, true);
  assert.equal(state({displayMode: 'expanded'}).liveViewport, false);
  assert.equal(state({displayMode: 'compact'}).autoOpen, false);
  assert.equal(state({displayMode: 'compact'}).liveViewport, false);
  assert.equal(state({displayMode: 'hidden'}).autoOpen, false);
  assert.equal(state({displayMode: 'expanded', status: 'done'}).autoOpen, true);
  const done = state({status: 'done'});
  assert.equal(done.autoOpen, false);
  assert.equal(done.liveViewport, false);
  assert.equal(done.foldEligible, true);
});

test('待回答、子代理、plan、插话与封口段分支保持旧语义', () => {
  for (const key of ['segPending', 'pendingQuestion', 'hasRunningSubagent', 'hasSubagent', 'hasInterleavedProcess']) {
    const result = state({[key]: true});
    assert.equal(result.autoOpen, true, key);
    assert.equal(result.liveViewport, false, key);
    assert.equal(result.foldEligible, false, key);
  }
  assert.equal(state({segPending: true}).liveViewport, false);
  assert.equal(state({awaiting: true}).autoOpen, false);
  assert.equal(state({awaiting: true}).liveViewport, false);
  assert.equal(state({hasBody: false, answeredQuestionOnly: true}).autoOpen, false);
  assert.equal(state({hasBody: false}).autoOpen, true);
  assert.equal(state({isPlanTurn: true}).autoOpen, false);
  assert.equal(state({isPlanTurn: true}).foldEligible, false);
  assert.equal(state({hasLiveSubagentExclusion: true}).liveViewport, false);
  assert.equal(state({closedBySteer: true}).autoOpen, false);
  assert.equal(state({closedBySubagent: true}).autoOpen, false);
  assert.equal(state({closedBySteer: true, displayMode: 'expanded'}).autoOpen, true);
});

test('userOverride 优先级最高，显式展开不进入内滚视窗', () => {
  const opened = state({status: 'done', userOverride: true, foldCommitted: true});
  assert.equal(opened.autoOpen, false);
  assert.equal(opened.open, true);
  assert.equal(opened.foldEligible, false);
  assert.equal(opened.liveViewport, false);
  assert.equal(state({segPending: true, userOverride: false}).open, false);
  assert.equal(state({userOverride: true}).liveViewport, false);
  assert.equal(state({userOverride: false}).open, false);
});

test('foldCommitted 后普通自动状态变化不再弹回，待回答仍最高优先', () => {
  for (const input of [{}, {hasBody: false}, {phase: 'thinking'}, {displayMode: 'expanded'}]) {
    assert.equal(state({...input, foldCommitted: true}).autoOpen, false);
  }
  assert.equal(state({segPending: true, foldCommitted: true}).autoOpen, true);
  assert.equal(state({pendingQuestion: true, foldCommitted: true}).autoOpen, true);
});

test('thinkingViewState 是纯函数且不修改冻结输入', () => {
  const input = Object.freeze({...baseState});
  const snapshot = JSON.stringify(input);
  const {api} = createEnvironment();
  assert.equal(api.thinkingViewState(input).open, false);
  assert.equal(api.thinkingViewState(Object.freeze({...baseState, phase: 'thinking'})).open, true);
  assert.equal(JSON.stringify(input), snapshot);
});

test('formatThinkElapsed 覆盖全部约定档位与边界', () => {
  const cases = [
    [0, '0 秒'], [9, '9 秒'], [10, '10 秒'], [59, '59 秒'], [60, '1 分 00 秒'],
    [65, '1 分 05 秒'], [599, '9 分 59 秒'], [3599, '59 分 59 秒'],
    [3600, '1 小时 00 分'], [86399, '23 小时 59 分'],
  ];
  const {api} = createEnvironment();
  for (const [seconds, expected] of cases) assert.equal(api.formatThinkElapsed(seconds * 1000), expected);
  assert.equal(api.formatThinkElapsed(-1000), '0 秒');
  assert.equal(api.formatThinkElapsed(Number.NaN), '0 秒');
});

test('syncThinkingClocks 仅文本变化时写入，定格优先且无起点保持不变', () => {
  const timer = (text, attrs) => {
    let currentText = text;
    return {
      getAttribute(name) { return attrs[name] ?? null; },
      get textContent() { return currentText; },
      set textContent(value) { currentText = value; },
    };
  };
  const timers = [
    timer('12 秒', {'data-think-start': '1000'}),
    timer('1 分 00 秒', {'data-think-start': '1000'}),
    timer('9 秒', {'data-think-start': '1000', 'data-think-frozen-ms': '65000'}),
    timer('保持原样', {}),
    timer('也保持', {'data-think-start': 'invalid'}),
    timer('负时间', {'data-think-start': '65000'}),
  ];
  // 用独立访问器准确统计写入次数。
  const counters = timers.map(() => 0);
  timers.forEach((node, index) => {
    let text = node.textContent;
    Object.defineProperty(node, 'textContent', {
      get() { return text; },
      set(value) { counters[index]++; text = value; },
    });
  });
  const root = {querySelectorAll(selector) { return selector === '[data-think-timer]' ? timers : []; }};
  const {api} = createEnvironment();
  api.syncThinkingClocks(root, 61000);
  assert.deepEqual(timers.map(node => node.textContent), ['1 分 00 秒', '1 分 00 秒', '1 分 05 秒', '保持原样', '也保持', '0 秒']);
  assert.deepEqual(counters, [1, 0, 1, 0, 0, 1]);
  api.syncThinkingClocks(root, 62000);
  assert.deepEqual(counters, [2, 1, 1, 0, 0, 1]);
});

test('整轮折叠一次提交到位并记录轮次，重复请求不重复提交', () => {
  const env = createEnvironment({following: true});
  assert.equal(env.controller.request(env.fixture.det, 'once'), true);
  assert.equal(env.fixture.det.open, false);
  assert.equal(env.fixture.det.removedAttributes.includes('open'), true);
  assert.equal(env.controller.hasCommitted('once'), true);
  assert.equal(env.commits, 1, '跟随态提交时贴底一次');
  env.fixture.det.open = true;
  assert.equal(env.controller.request(env.fixture.det, 'once'), false);
  assert.equal(env.commits, 1);
  const other = env.api.createThinkingFoldController({});
  assert.equal(other.hasCommitted('once'), true, '重建控制器后仍只折叠一次');
});

test('折叠提交按轮次隔离：同轮一次，新轮次可再次收起', () => {
  const env = createEnvironment();
  const {det} = env.fixture;
  assert.equal(env.controller.request(det, 'round-trace', 'round-1'), true);
  assert.equal(det.open, false);
  assert.equal(env.controller.hasCommitted('round-trace', 'round-1'), true);
  assert.equal(env.controller.hasCommitted('round-trace', 'round-2'), false);

  det.open = true;
  assert.equal(env.controller.request(det, 'round-trace', 'round-1'), false, '同轮重复请求不得再次收起');
  assert.equal(det.open, true);
  assert.equal(env.controller.request(det, 'round-trace', 'round-2'), true, '新轮次必须允许再次收起');
  assert.equal(det.open, false);
  assert.equal(env.controller.hasCommitted('round-trace', 'round-2'), true);
});

test('新消息的轮次标识互不影响，即使 traceKey 相同也不共享提交记录', () => {
  const env = createEnvironment();
  const first = createFoldFixture(), second = createFoldFixture();
  assert.equal(env.controller.request(first.det, 'shared-trace', 'message-1-round-1'), true);
  assert.equal(env.controller.hasCommitted('shared-trace', 'message-2-round-1'), false);
  assert.equal(env.controller.request(second.det, 'shared-trace', 'message-2-round-1'), true);
  assert.equal(first.det.open, false);
  assert.equal(second.det.open, false);
});

test('用户覆盖优先：禁止后续自动折叠，展开或收起都生效', () => {
  const env = createEnvironment();
  env.controller.noteUserToggle('override', true);
  assert.equal(env.controller.request(env.fixture.det, 'override'), false);
  assert.equal(env.fixture.det.open, true);
  assert.equal(env.controller.hasCommitted('override'), false);
  env.controller.noteUserToggle('override', false);
  assert.equal(env.controller.request(env.fixture.det, 'override'), false);
  assert.equal(env.controller.hasCommitted('override'), false);
});

test('非跟随态提交不写外层滚动', () => {
  const env = createEnvironment({following: false});
  assert.equal(env.controller.request(env.fixture.det, 'no-follow'), true);
  assert.equal(env.commits, 0);
});

test('折叠提交记录最多 500 条，按插入顺序淘汰最早记录', () => {
  const env = createEnvironment();
  for (let index = 0; index <= 500; index++) {
    const fixture = createFoldFixture();
    assert.equal(env.controller.request(fixture.det, `committed-${index}`), true);
  }
  assert.equal(env.controller.hasCommitted('committed-0'), false);
  assert.equal(env.controller.hasCommitted('committed-1'), true);
  assert.equal(env.controller.hasCommitted('committed-500'), true);
});

test('用户覆盖记录最多 500 条，按插入顺序淘汰最早记录', () => {
  const env = createEnvironment();
  for (let index = 0; index <= 500; index++) env.controller.noteUserToggle(`override-${index}`, false);
  const oldest = createFoldFixture();
  assert.equal(env.controller.request(oldest.det, 'override-0'), true);
  assert.equal(env.controller.request(createFoldFixture().det, 'override-1'), false);
  assert.equal(env.controller.request(createFoldFixture().det, 'override-500'), false);
});

test('运行中渲染链路不再包含内滚视窗与中途折叠过渡入口', () => {
  for (const token of ['is-live-viewport', 'data-expand-live-think', 'liveThinkingPanelState',
    'deferCardUntilThinkingFoldSettles', 'is-folding']) {
    assert.equal(coreSource.includes(token), false, token);
  }
  for (const token of ['scheduleThinkingFoldCompensation', 'compensateThinkingFoldScroll',
    'isThinkingGeometryTransitionActive']) {
    assert.equal(source.includes(token), false, token);
  }
});

console.log(`thinking_view_state_ui: ${passed} tests passed`);
