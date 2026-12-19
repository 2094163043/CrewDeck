'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const state = read('static/src/00_state_markdown.js');
const settings = read('static/src/40_settings_history.js');
const css = read('static/app.css');

for (const file of ['static/src/00_state_markdown.js', 'static/src/40_settings_history.js']) {
  execFileSync(process.execPath, ['--check', path.join(root, file)], { stdio: 'pipe' });
}

function block(source, marker) {
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing ${marker}`);
  const paren = source.indexOf('(', start);
  let open = source.indexOf('{', start);
  // Skip braces in default parameters (e.g. currentPrefs={}); find the function body.
  if (paren !== -1 && paren < open) {
    let params = 0;
    for (let i = paren; i < source.length; i++) {
      if (source[i] === '(') params++;
      else if (source[i] === ')' && --params === 0) { open = source.indexOf('{', i + 1); break; }
    }
  }
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unclosed block: ${marker}`);
}

const recommended = settings.slice(settings.indexOf("  const ONBOARDING_KEY="), settings.indexOf('  function titleHeavyNotice()'));
assert.ok(recommended.length > 12000, 'recommended settings implementation missing');
for (const symbol of [
  'saveUiPrefsNow', 'RECOMMENDED_SNAPSHOT_KEY', 'tailai:recommended_snapshot:v2',
  '均衡省额', '极速开发', '无人值守长跑', 'recommendedValidate', 'recommendedRestoreDiff',
  'serializeRecommendedSnapshot', 'toggleInboxNotify', '/api/reminders/settings', 'saveUiPrefsNow',
  'aria-busy', 'data-rec-summary', 'data-rec-filter', 'data-rec-preset', 'data-rec-number',
  'data-rec-apply', 'data-rec-restore', 'data-rec-error', 'rec-undo-line', "closeOnboardingGuide('done')",
  "closeOnboardingGuide('skipped')", 'renderOnboardingEntry', 'data-onboarding-restore',
]) assert.ok(recommended.includes(symbol), `missing recommended symbol: ${symbol}`);
assert.match(state, /apiFetch\('\/api\/ui-prefs'/);
assert.ok(!/type=["']checkbox["']/.test(recommended), 'native checkbox remains in recommended dialog');
assert.ok(!/accent-color/.test(recommended), 'native accent styling remains in recommended JS');
for (const key of [
  'subagent_step_timeout', 'default_subagent_timeout', 'delegate_max_parallel', 'subagent_verify_rounds',
  'delegate_review_rounds', 'delegate_direct_max_files', 'subagent_escalate_effort', 'auto_title_enabled',
  'light_title', 'default_relay_handoff_mode', 'task_popup_notify', 'browser_notify',
  'long_task_threshold_min', 'question_timeout_min', 'auto_switch_account', 'prefer_expiring_credits',
  'client_update_channel',
]) assert.ok(recommended.includes(`key:'${key}'`), `missing setting: ${key}`);
assert.match(recommended, /应用所选设置（\$\{changed\} 项）/);
assert.match(recommended, /推荐设置已保存/);
assert.match(recommended, /10 秒内可撤回/);
assert.match(recommended, /当前值 \$\{escapeHtml\(recommendedFormatValue/);
assert.match(recommended, /已匹配/);
assert.match(recommended, /建议优化/);
assert.match(recommended, /test|测试版仅手动检查/);
assert.match(state, /task_popup_notify:\s*initPrefs\.task_popup_notify\s*!==\s*false/);
assert.match(state, /browser_notify:\s*initPrefs\.browser_notify\s*===\s*true/);
assert.match(state, /client_update_channel:\s*initPrefs\.client_update_channel\s*===\s*'beta'\s*\?\s*'beta'\s*:\s*'stable'/);
assert.match(state, /default_relay_handoff_mode:[\s\S]*?'none',\s*'links',\s*'summary'/);

const recCssStart = css.indexOf('.onboarding-entry {');
const recCssEnd = css.indexOf('.client-update-modal {', recCssStart);
const recCss = css.slice(recCssStart, recCssEnd === -1 ? undefined : recCssEnd);
assert.match(recCss, /width:\s*min\(820px,\s*100%\)/);
assert.match(recCss, /height:\s*100dvh/);
assert.match(css, /--safe-bottom:\s*env\(safe-area-inset-bottom(?:,\s*0px)?\)/);
assert.match(recCss, /var\(--safe-bottom\)/);
assert.match(recCss, /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
assert.match(recCss, /tabular-nums/);
assert.match(recCss, /prefers-reduced-motion:\s*reduce/);
assert.match(recCss, /\[data-theme="dark"\]/);
assert.match(recCss, /transform:\s*translateX\(100%\)/);
assert.match(recCss, /min-height:\s*44px/);
assert.match(recCss, /\.rec-filter \{[^}]*position:\s*relative/);
assert.match(recCss, /\.rec-filter \.switch-thumb \{[^}]*top:\s*calc\(50% - 8px\)/);
assert.ok(!/accent-color/.test(recCss), 'native checkbox accent color remains in CSS');
assert.ok(!/backdrop-filter/.test(recCss), 'backdrop blur is forbidden');
assert.ok(!/linear-gradient|radial-gradient/.test(recCss), 'gaudy gradients are forbidden');
assert.ok(!/type=["']checkbox/.test(recCss));

const definitions = recommended.slice(recommended.indexOf('  const recommendedPresets='), recommended.indexOf('  let recommendedDraft='));
const pure = vm.createContext({});
vm.runInContext(`${definitions}\nthis.api={recommendedPresets,recommendedFields};`, pure);
const { recommendedPresets: presets, recommendedFields: fields } = pure.api;
// VM values have a different realm prototype; normalize before structural assertions.
const plain = value => JSON.parse(JSON.stringify(value));
assert.deepEqual(plain(Object.keys(presets)), ['balanced', 'speed', 'unattended']);
assert.deepEqual(plain(presets.balanced.values), {
  subagent_step_timeout: 180, default_subagent_timeout: 1500, delegate_max_parallel: 2,
  subagent_verify_rounds: 2, delegate_review_rounds: 2, delegate_direct_max_files: 2,
  subagent_escalate_effort: true, auto_title_enabled: true, light_title: true,
  default_relay_handoff_mode: 'links', task_popup_notify: true,
  long_task_threshold_min: 30, question_timeout_min: 10, auto_switch_account: true,
  prefer_expiring_credits: true, client_update_channel: 'stable',
});
assert.equal(presets.speed.values.subagent_step_timeout, 120);
assert.equal(presets.speed.values.default_subagent_timeout, 1200);
assert.equal(presets.speed.values.delegate_max_parallel, 4);
assert.equal(presets.unattended.values.subagent_step_timeout, 300);
assert.equal(presets.unattended.values.default_subagent_timeout, 1800);
assert.equal(presets.unattended.values.delegate_review_rounds, 3);
assert.equal(presets.unattended.values.delegate_max_parallel, 2);
for (const [key, min, max] of [['subagent_step_timeout', 60, 600], ['default_subagent_timeout', 180, 1800], ['long_task_threshold_min', 5, 240], ['question_timeout_min', 0, 120]]) {
  const field = fields.find(item => item.key === key);
  assert.equal(field.min, min);
  assert.equal(field.max, max);
}

const parallelField = fields.find(item => item.key === 'delegate_max_parallel');
assert.deepEqual(plain(parallelField.choices), [[1, '1'], [2, '2'], [4, '4'], [6, '6'], [8, '8']]);
vm.runInContext(`${block(recommended, 'function recommendedFormatValue(')}\n${block(recommended, 'function recommendedRow(')}\nthis.renderApi={recommendedFormatValue,recommendedRow};`, pure);
const { recommendedFormatValue, recommendedRow } = pure.renderApi;
for (const value of [6, 8]) {
  assert.equal(recommendedFormatValue(parallelField, value), String(value));
  const renderContext = vm.createContext({
    recommendedFormatValue,
    recommendedDiff: () => [{ key: 'delegate_max_parallel', current: 2, target: value, changed: true, optimal: false }],
    recommendedDraft: { delegate_max_parallel: value },
    recommendedBusy: false,
    recommendedError: '',
    escapeHtml: value => String(value),
  });
  vm.runInContext(block(recommended, 'function recommendedRow('), renderContext);
  const html = renderContext.recommendedRow(parallelField);
  assert.ok(html.includes(`aria-label="当前值 2，目标值 ${value}"`));
  for (const [id] of parallelField.choices) {
    assert.ok(html.includes(`data-rec-value="${id}" aria-pressed="${id === value}"`));
  }
}

vm.runInContext(`\n${block(recommended, 'function serializeRecommendedSnapshot(')}\n${block(recommended, 'function recommendedRestoreDiff(')}\nthis.snapshotApi={serializeRecommendedSnapshot,recommendedRestoreDiff};`, pure);
const { serializeRecommendedSnapshot, recommendedRestoreDiff } = pure.snapshotApi;
const serialized = serializeRecommendedSnapshot({ auto_title_enabled: false, delegate_max_parallel: 4 }, { long_task_threshold_min: 30, question_timeout_min: 10 });
const snapshot = JSON.parse(serialized);
assert.equal(snapshot.version, 2);
assert.deepEqual(plain(snapshot.ui_prefs.auto_title_enabled), { existed: true, value: false });
assert.deepEqual(plain(snapshot.ui_prefs.browser_notify), { existed: false, value: null });
assert.deepEqual(plain(snapshot.push_config), { long_task_threshold_min: 30, question_timeout_min: 10 });
const diff = recommendedRestoreDiff(snapshot, { ...snapshot.ui_prefs.auto_title_enabled.value, auto_title_enabled: true, client_update_channel: 'beta', later_key: 1 });
assert.equal(diff.patch.auto_title_enabled, false);
assert.equal(diff.patch.delegate_max_parallel, 4);
for (const key of ['browser_notify', 'client_update_channel', 'later_key']) assert.ok(diff.remove_keys.includes(key), `restore must remove ${key}`);
assert.equal(new Set(diff.remove_keys).size, diff.remove_keys.length);
assert.deepEqual(plain(recommendedRestoreDiff(null)), { patch: {}, remove_keys: [] });
for (const value of [6, 8]) {
  const parallelSnapshot = JSON.parse(serializeRecommendedSnapshot({ delegate_max_parallel: value }, {}));
  assert.deepEqual(plain(parallelSnapshot.ui_prefs.delegate_max_parallel), { existed: true, value });
  const parallelDiff = recommendedRestoreDiff(parallelSnapshot, { delegate_max_parallel: value === 6 ? 8 : 6 });
  assert.equal(parallelDiff.patch.delegate_max_parallel, value);
}

// Range validator accepts every preset and rejects non-integers / out-of-range values.
const validation = vm.createContext({ recommendedFields: fields, recommendedActiveFields: () => fields, recommendedDraft: {} });
vm.runInContext(block(recommended, 'function recommendedValidate('), validation);

// Empty current preferences must still produce a complete, safely disabled notification draft.
const presetDraft = vm.createContext({
  recommendedPresets: presets, recommendedCurrent: {}, recommendedDraft: null,
  recommendedActiveFields: () => [], renderRecommendedBody() {},
});
vm.runInContext(block(recommended, 'function setRecommendedPreset('), presetDraft);
for (const id of ['balanced', 'speed', 'unattended']) {
  presetDraft.recommendedCurrent = {};
  presetDraft.setRecommendedPreset(id, false);
  assert.equal(presetDraft.recommendedDraft.browser_notify, false, `${id} must default notifications off`);
  for (const field of fields.filter(item => item.kind === 'switch')) {
    assert.equal(typeof presetDraft.recommendedDraft[field.key], 'boolean', `${id}: ${field.key} must be boolean`);
  }
  validation.recommendedDraft = plain(presetDraft.recommendedDraft);
  assert.doesNotThrow(() => validation.recommendedValidate());
}

for (const preset of Object.values(presets)) {
  validation.recommendedDraft = { ...presets.balanced.values, ...preset.values, browser_notify: false };
  assert.doesNotThrow(() => validation.recommendedValidate());
}
validation.recommendedDraft = { ...presets.balanced.values, browser_notify: false, subagent_step_timeout: 59 };
assert.throws(() => validation.recommendedValidate(), /60–600/);
validation.recommendedDraft = { ...presets.balanced.values, browser_notify: false, question_timeout_min: 121 };
assert.throws(() => validation.recommendedValidate(), /0–120/);
validation.recommendedDraft = { ...presets.balanced.values, browser_notify: false, question_timeout_min: 120 };
assert.doesNotThrow(() => validation.recommendedValidate());
validation.recommendedDraft = { ...presets.balanced.values, browser_notify: false, subagent_step_timeout: 180.5 };
assert.throws(() => validation.recommendedValidate(), /整数/);
for (const value of [1, 2, 4, 6, 8]) {
  validation.recommendedDraft = { ...presets.balanced.values, browser_notify: false, delegate_max_parallel: value };
  assert.doesNotThrow(() => validation.recommendedValidate());
}
for (const value of [0, 3, 5, 7, 9]) {
  validation.recommendedDraft = { ...presets.balanced.values, browser_notify: false, delegate_max_parallel: value };
  assert.throws(() => validation.recommendedValidate(), /并发上限选项无效/);
}

async function testParallelApply() {
  const applySource = block(recommended, 'async function applyOnboardingGuide(');
  for (const value of [6, 8]) {
    const patches = [], snapshots = [];
    const context = {
      $: () => ({}),
      recommendedBusy: false,
      recommendedError: '',
      recommendedDraft: { ...presets.balanced.values, browser_notify: false, delegate_max_parallel: value },
      recommendedCurrent: { delegate_max_parallel: 2, browser_notify: false },
      recommendedActiveFields: () => [parallelField],
      recommendedDiff: () => [{ key: 'delegate_max_parallel', changed: true }],
      recommendedSnapshot: () => ({ version: 2, ui_prefs: { delegate_max_parallel: { existed: true, value: 2 } } }),
      RECOMMENDED_SNAPSHOT_KEY: 'test-recommended-snapshot',
      localStorage: { setItem(key, raw) { snapshots.push({ key, value: JSON.parse(raw) }); } },
      renderRecommendedBody() {},
      titleSummarySelection: () => ({ engine: 'test', model: 'test' }),
      isHeavyTitleModel: () => false,
      state: { uiPrefs: {}, pushConfig: {} },
      async saveUiPrefsNow(patch) { patches.push(patch); return { ok: true }; },
      closeOnboardingGuide() {},
      showRecommendedUndo() {},
    };
    const vmContext = vm.createContext(context);
    vm.runInContext(`${block(recommended, 'function recommendedValidate(')}\n${applySource}`, vmContext);
    await context.applyOnboardingGuide();
    assert.deepEqual(plain(patches), [{ delegate_max_parallel: value }]);
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].key, 'test-recommended-snapshot');
  }
}

// saveUiPrefsNow must send explicit false, map remove_keys to null, await JSON, and report failures.
async function testImmediateSave() {
  const saveSource = block(state, 'async function saveUiPrefsNow(');
  for (const scenario of ['ok', 'http', 'bad-json']) {
    const calls = [];
    const context = {
      state: { uiPrefs: {} }, pendingRemotePrefs: { engine_models: { agy: { model: 'pending' } } }, inFlightRemotePrefs: {}, prefsSaveTimer: null,
      MERGE_PREF_KEYS: ['engine_models'], UI_PREFS_STORAGE_KEY: 'test', localStorage: { setItem() {} },
      clearTimeout() {}, saveUiPrefs(patch) { Object.assign(this.state.uiPrefs, patch); }, syncThinkingPrefs() {}, applyRemoteUiPrefs() {},
      async apiFetch(url, opts) {
        calls.push({ url, body: JSON.parse(opts.body) });
        if (scenario === 'http') throw new Error('HTTP 500');
        if (scenario === 'bad-json') return { ok: true };
        return { ok: true, ui_prefs: { ...calls.at(-1).body, delegate_max_parallel: 2 } };
      },
    };
    // The helper calls state methods through closures; bind the local save shim to its context.
    context.saveUiPrefs = patch => Object.assign(context.state.uiPrefs, patch);
    const vmContext = vm.createContext(context);
    vm.runInContext(saveSource, vmContext);
    const result = await context.saveUiPrefsNow({ browser_notify: false, task_popup_notify: false, delegate_max_parallel: 4, engine_models: { claude: { model: 'new' } } }, { remove_keys: ['client_update_channel'] });
    assert.equal(calls[0].url, '/api/ui-prefs');
    assert.equal(calls[0].body.browser_notify, false);
    assert.equal(calls[0].body.task_popup_notify, false);
    assert.deepEqual(calls[0].body.engine_models, { agy: { model: 'pending' }, claude: { model: 'new' } });
    assert.equal(context.pendingRemotePrefs.engine_models, undefined);
    assert.equal(calls[0].body.client_update_channel, null);
    if (scenario === 'ok') {
      assert.equal(result.ok, true);
      assert.equal(result.prefs.delegate_max_parallel, 2);
      assert.equal(context.state.uiPrefs.delegate_max_parallel, 2);
    } else {
      assert.equal(result.ok, false);
      assert.match(result.error, scenario === 'http' ? /HTTP 500/ : /有效的偏好确认/);
    }
  }
}

(async () => {
  await testParallelApply();
  await testImmediateSave();
  console.log('PASS recommended_settings_ui_contract');
  console.log('  syntax: 2/2');
  console.log('  presets: 3/3; fields: 17/17');
  console.log('  delegate_max_parallel 6/8: choices + render + validate + apply + snapshot PASS');
  console.log('  snapshot + restore diff: PASS');
  console.log('  range validation + explicit false + failure propagation: PASS');
})().catch(error => { console.error(error); process.exitCode = 1; });
