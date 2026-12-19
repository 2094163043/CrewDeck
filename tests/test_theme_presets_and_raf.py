"""主题预设、强调色同步与流式 rAF 合批回归测试。"""
from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture
def hub(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / "theme-presets.db")
    router = LocalExitProxyRouter(host="127.0.0.1", port=0)
    runner = ThreadRunManager(db, router)

    async def empty(*args, **kwargs):
        return []

    monkeypatch.setattr(runner, "inspect_engines_status", empty)
    monkeypatch.setattr(router, "list_exits_with_status", empty)
    app = build_api_app(db, router, runner)
    with TestClient(app, client=("127.0.0.1", 50000),
                    headers={"X-Real-IP": "100.127.255.255"}) as client:
        password = (db.db_path.parent / "initial_admin_password.txt").read_text(encoding="utf-8").strip()
        login = client.post("/api/auth/login", json={"username": "admin", "password": password})
        assert login.status_code == 200, login.text
        yield {"client": client, "db": db}
    db.close()


def test_theme_preset_and_accent_sanitizer_contract(hub):
    client = hub["client"]
    response = client.post("/api/ui-prefs", json={
        "theme_preset": "paper", "accent_color": "#D94862",
    })
    assert response.status_code == 200, response.text
    prefs = response.json()["ui_prefs"]
    assert prefs["theme_preset"] == "paper"
    assert prefs["accent_color"] == "#d94862"

    # 非法枚举与非法色值不参与浅合并，不能覆盖已保存值。
    response = client.post("/api/ui-prefs", json={
        "theme_preset": "neon", "accent_color": "red",
    })
    assert response.status_code == 200, response.text
    prefs = response.json()["ui_prefs"]
    assert prefs["theme_preset"] == "paper"
    assert prefs["accent_color"] == "#d94862"

    for invalid in ("#fff", "#1234567", "123456", 123456, True, {}):
        response = client.post("/api/ui-prefs", json={"accent_color": invalid})
        assert response.status_code == 200, response.text
        assert response.json()["ui_prefs"]["accent_color"] == "#d94862"

    # 空串表示跟随风格默认；null 走既有删键语义。
    response = client.post("/api/ui-prefs", json={"theme_preset": None, "accent_color": ""})
    assert response.status_code == 200, response.text
    prefs = response.json()["ui_prefs"]
    assert "theme_preset" not in prefs
    assert prefs["accent_color"] == ""
    response = client.post("/api/ui-prefs", json={"accent_color": None})
    assert response.status_code == 200, response.text
    assert "accent_color" not in response.json()["ui_prefs"]


def test_css_lint_exit_zero():
    result = subprocess.run(
        ["node", str(ROOT / "scripts/lint_css.mjs")],
        cwd=ROOT, text=True, capture_output=True, timeout=60,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert "6/6" in result.stdout
    assert "WCAG" in result.stdout


def _default_palette(css: str, theme: str) -> dict[str, str]:
    match = re.search(rf':root\[data-theme="{theme}"\]\s*\{{([^}}]*)\}}', css)
    assert match, f"缺少 default/{theme} 色板"
    return dict(re.findall(r"(--[\w-]+)\s*:\s*([^;]+);", match.group(1)))


def test_default_palette_existing_values_are_unchanged():
    css = (ROOT / "static/app.css").read_text()
    expected = {
        "light": {
            "--bg": "#f6f7fa", "--bg-side": "#eff2f8", "--surface": "#ffffff",
            "--surface-soft": "#f3f5f9", "--topbar-bg": "rgba(246, 247, 250, 0.84)",
            "--ink": "#141824", "--ink-2": "#475467", "--ink-3": "#667085",
            "--orb-bg": "#141824", "--orb-fg": "#ffffff", "--user-bg": "#edf0f8",
            "--accent": "#4f63eb", "--accent-soft": "rgba(79, 99, 235, 0.10)",
            "--ok": "#13966b", "--warn": "#d48216", "--err": "#d94862",
            "--code-bg": "#f4f6fb", "--code-head-bg": "#eceff6", "--code-ink": "#1e293b",
        },
        "dark": {
            "--bg": "#181818", "--bg-side": "#131416", "--surface": "#212121",
            "--surface-soft": "#282828", "--topbar-bg": "rgba(24, 24, 24, 0.94)",
            "--ink": "#ededed", "--ink-2": "#a8a8a8", "--ink-3": "#787878",
            "--orb-bg": "#ededed", "--orb-fg": "#181818", "--user-bg": "#282828",
            "--accent": "#ededed", "--accent-soft": "rgba(255, 255, 255, 0.09)",
            "--ok": "#3fb97a", "--warn": "#e0a54a", "--err": "#e06c75",
            "--code-bg": "#141416", "--code-head-bg": "#1e1e20", "--code-ink": "#ededed",
        },
    }
    for theme, values in expected.items():
        palette = _default_palette(css, theme)
        for name, value in values.items():
            assert palette[name] == value, f"default/{theme} {name} 发生回退"


THEME_NODE = r'''
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const rootDir = process.env.ROOT;
const source = fs.readFileSync(rootDir + '/static/src/10_shell_threads.js', 'utf8');
const start = source.indexOf('  const THEME_PRESET_BACKGROUNDS');
const end = source.indexOf('  function applyChatWidth', start);
assert.ok(start >= 0 && end > start, '主题函数区段缺失');
const code = source.slice(start, end);
const attrs = {'data-theme': 'light', 'data-theme-preset': 'default'};
const props = new Map();
const root = {
  setAttribute(name, value) { attrs[name] = String(value); },
  getAttribute(name) { return attrs[name] ?? null; },
  removeAttribute(name) { delete attrs[name]; },
  style: {
    setProperty(name, value) { props.set(name, String(value)); },
    removeProperty(name) { props.delete(name); },
  },
};
const themeBtn = {innerHTML: ''}, meta = {
  content: '',
  setAttribute(name, value) { if (name === 'content') this.content = value; },
};
let metaPresent = true;
const storage = new Map();
const saved = [], native = [];
let diagrams = 0;
const backgrounds = {
  default: {light: '#f6f7fa', dark: '#181818'},
  linear: {light: '#f8f9fb', dark: '#0b0d10'},
  paper: {light: '#faf9f6', dark: '#161513'},
};
const document = {
  documentElement: root,
  getElementById(id) {
    if (id === 'themeBtn') return themeBtn;
    if (id === 'metaThemeColor') return metaPresent ? meta : null;
    return null;
  },
  querySelectorAll(selector) { return selector === '.mermaid-stage' ? [{}] : []; },
};
const context = {
  document, window: {}, state: {uiPrefs: {}}, ICONS: {sun: 'sun', moon: 'moon'},
  localStorage: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value))},
  saveUiPrefs: patch => saved.push(patch),
  syncThemeToNativeShell: (theme, bg) => native.push([theme, bg]),
  renderDiagram: () => { diagrams++; },
  getComputedStyle: () => ({getPropertyValue: name => name === '--bg'
    ? backgrounds[attrs['data-theme-preset']][attrs['data-theme']] : ''}),
  $: id => document.getElementById(id),
};
vm.createContext(context);
vm.runInContext(code + '\nglobalThis.api = {applyTheme, applyThemePreset, applyAccentColor, parseAccentColor, contrastRatio};', context);
const api = context.api;
api.applyThemePreset('linear', {persist: false});
assert.equal(attrs['data-theme-preset'], 'linear');
assert.equal(storage.get('tailai_theme_preset'), 'linear');
assert.equal(saved.length, 0);
assert.equal(meta.content, '#f8f9fb');
assert.equal(native.at(-1)[1], '#f8f9fb');

api.applyAccentColor('#D94862', {persist: false});
assert.equal(props.get('--accent'), '#d94862');
assert.equal(attrs['data-custom-accent'], '1');
assert.ok(api.contrastRatio(props.get('--accent-ink'), props.get('--accent')) >= 4.5);
assert.match(props.get('--accent-soft'), /^rgba\(217, 72, 98, 0\.10\)$/);
assert.match(props.get('--accent-ring'), /^#[0-9a-f]{6}$/);
assert.equal(storage.get('tailai_accent_color'), '#d94862');

api.applyTheme('dark');
assert.equal(meta.content, '#0b0d10');
assert.equal(native.at(-1)[0], 'dark');
assert.equal(native.at(-1)[1], '#0b0d10');
assert.match(props.get('--accent-soft'), /0\.20/);

api.applyAccentColor('', {persist: false});
assert.equal(attrs['data-custom-accent'], undefined);
assert.equal(props.has('--accent'), false);
assert.equal(storage.get('tailai_accent_color'), '');

api.applyThemePreset('paper');
assert.equal(JSON.stringify(saved.at(-1)), JSON.stringify({theme_preset: 'paper'}));
api.applyAccentColor('#4F63EB');
assert.equal(JSON.stringify(saved.at(-1)), JSON.stringify({accent_color: '#4f63eb'}));
assert.equal(api.parseAccentColor('#ABCDEF'), '#abcdef');
assert.equal(api.parseAccentColor('red'), '');
assert.ok(diagrams > 0, 'Mermaid 未随主题刷新');
// 真实页面若缺少 metaThemeColor，刷新主题仍应安静降级而不是抛错。
metaPresent = false;
assert.doesNotThrow(() => api.applyTheme('light'));
metaPresent = true;

const html = fs.readFileSync(rootDir + '/static/index.html', 'utf8');
for (const token of ['tailai_theme_preset', 'tailai_accent_color', 'data-theme-preset', 'data-custom-accent', '--accent-ink', '--accent-ring']) {
  assert.ok(html.includes(token), '首屏脚本缺少 ' + token);
}
assert.ok(html.indexOf('tailai_theme_preset') < html.indexOf('/static/app.css'), '主题恢复必须早于样式表');
console.log('主题函数与首屏恢复断言通过');
'''


RAF_NODE = r'''
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(process.env.ROOT + '/static/src/20_messages_modes.js', 'utf8');
const start = source.indexOf('  function streamRenderingPaused()');
const end = source.indexOf('  // 滚动定位状态', start);
assert.ok(start >= 0 && end > start, 'rAF 合批函数区段缺失');
const code = source.slice(start, end);
assert.ok(source.includes('nativeBottomClampByCh'), 'iPad 原生回钳逻辑被移除');

function boot(withRaf) {
  let now = 0, frameSeq = 0, timerSeq = 0;
  const frames = new Map(), timers = new Map(), listeners = {};
  const writes = [], reads = [], commits = [], microtasks = [];
  let scrollHeight = 100, followSchedules = 0;
  const messages = [{id: 1, status: 'streaming'}, {id: 2, status: 'streaming'}, {id: 3, status: 'streaming'}];
  const view = {
    messages, pendingTurns: new Map(), streamFrame: 0, streamFrameUsesRaf: false,
    streamLastFlushAt: 0, streamHasFlushed: false,
  };
  const document = {
    visibilityState: 'visible',
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
  };
  const context = {
    document, messageViews: new Set([view]), mainMessageView: view,
    STREAM_RENDER_INTERVAL_MS: 50, follow: true, scrollPositioning: false, navigation: 1,
    performance: {now: () => now}, Date,
    setTimeout(fn, delay) { const id = ++timerSeq; timers.set(id, {fn, delay}); return id; },
    clearTimeout(id) { timers.delete(id); },
    queueMicrotask(fn) { microtasks.push(fn); },
    $: () => ({scrollTop: 0}),
    effectiveChatMaxScrollTop(sc) { reads.push([writes.length, scrollHeight - sc.clientHeight]); return scrollHeight - sc.clientHeight; },
    updateCard(msg) { writes.push(msg.id); scrollHeight += 10; },
    commitScrollBottomNow() { commits.push(writes.length); return true; },
    scheduleFollowScrollBottom() { followSchedules++; },
    scheduleMsgNav() {},
  };
  if (withRaf) {
    context.requestAnimationFrame = fn => { const id = ++frameSeq; frames.set(id, fn); return id; };
    context.cancelAnimationFrame = id => frames.delete(id);
  }
  vm.createContext(context);
  vm.runInContext(code + '\nglobalThis.api = {scheduleTurn, cancelTurn, flushTurnQueue};', context);
  return {
    api: context.api, view, frames, timers, listeners, writes, reads, commits, microtasks,
    setNow(value) { now = value; }, get followSchedules() { return followSchedules; },
    setVisibility(value) { document.visibilityState = value; },
    runFrame() {
      const entry = frames.entries().next().value;
      assert.ok(entry, '没有待执行 rAF');
      frames.delete(entry[0]); entry[1]();
    },
    runTimer() {
      const entry = timers.entries().next().value;
      assert.ok(entry, '没有待执行定时器');
      timers.delete(entry[0]); entry[1].fn();
    },
  };
}

const env = boot(true);
env.api.scheduleTurn(env.view.messages[0]);
env.api.scheduleTurn(env.view.messages[1]);
env.api.scheduleTurn(env.view.messages[0]);
assert.equal(env.frames.size, 1, '同一 view 应只有一个帧句柄');
assert.deepEqual(env.writes, [], '合批前不能写 DOM');
env.runFrame();
assert.deepEqual(env.writes, [1, 2], '一帧应批量绘制全部脏消息');
assert.deepEqual(env.commits, [2], '统一贴底必须发生在全部写入之后');
assert.ok(env.reads.some(([afterWrites]) => afterWrites === 2), '写后应统一读取滚动范围');

env.setVisibility('hidden');
env.listeners.visibilitychange[0]();
env.view.messages[2].status = 'streaming';
env.api.scheduleTurn(env.view.messages[2]);
assert.equal(env.frames.size, 0, '后台只入脏队列，不触发重绘');
assert.deepEqual(env.writes, [1, 2]);
env.setVisibility('visible');
env.listeners.visibilitychange[0]();
env.runFrame();
assert.deepEqual(env.writes, [1, 2, 3]);

env.api.scheduleTurn(env.view.messages[0]);
env.runFrame();
assert.deepEqual(env.writes, [1, 2, 3], '最小节流间隔内不应再次绘制');
assert.equal(env.frames.size, 1);
env.setNow(50);
env.runFrame();
assert.deepEqual(env.writes, [1, 2, 3, 1]);

env.view.messages[0].status = 'done';
env.api.scheduleTurn(env.view.messages[0]);
assert.equal(env.writes.at(-1), 1, '终态必须立即同步绘制');
assert.equal(env.microtasks.length, 1, '终态必须保留微任务二次贴底');
const before = env.commits.length;
env.microtasks.shift()();
assert.equal(env.commits.length, before + 1);

env.api.scheduleTurn(env.view.messages[1]);
assert.equal(env.frames.size, 1);
env.api.scheduleTurn(env.view.messages[1], true);
assert.equal(env.frames.size, 0, 'flush 应立即绘制并取消脏帧');
// messages[1] 的 id 本来就是 2；先前的 2 !== 1 是断言把消息 ID 与数量混淆，
// 并非 rAF 多排一帧，也不是 followScrollRaf 与合批帧共用计数。
assert.equal(env.writes.at(-1), 2, 'flush 应立即绘制被取消的那条脏消息');

const fallback = boot(false);
fallback.api.scheduleTurn(fallback.view.messages[0]);
fallback.api.scheduleTurn(fallback.view.messages[1]);
assert.equal(fallback.timers.size, 1, '无 rAF 环境也应单句柄合批');
assert.equal(fallback.timers.values().next().value.delay, 50);
fallback.runTimer();
assert.deepEqual(fallback.writes, [1, 2]);
console.log('rAF 合批、后台暂停、回前台补齐与终态断言通过');
'''


def _run_node(script: str) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ, ROOT=str(ROOT))
    return subprocess.run(
        ["node", "-e", script], cwd=ROOT, env=env,
        text=True, capture_output=True, timeout=60,
    )


def test_first_frame_theme_restore_and_derived_accent_node_assertions():
    result = _run_node(THEME_NODE)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "主题函数与首屏恢复断言通过" in result.stdout


def test_stream_single_raf_batch_and_visibility_node_assertions():
    result = _run_node(RAF_NODE)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "rAF 合批" in result.stdout
