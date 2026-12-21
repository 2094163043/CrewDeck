'use strict';
// Node-only contract checks for the web ↔ IM integration. No build, server or browser required.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const settings = read('static/src/40_settings_history.js');
const threads = read('static/src/10_shell_threads.js');
const events = read('static/src/90_events_init.js');

function section(source, start, end) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `missing section: ${start}`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `missing section end: ${end}`);
  return source.slice(from, to);
}

async function main() {
  // 1. Push settings: all ten events render, defaults are on, false is respected,
  // and the saved JSON carries the complete event set.
  const pushCode = [
    section(settings, '  const pushEventOptions = [', '  let pushActionNotice='),
    '  let pushActionNotice = {text:"",isError:false};',
    section(settings, '  function pushEventScopeSummary(', '  let pushRefreshSeq='),
    section(threads, '  async function savePushSettings(patch) {', '  // 发送测试推送'),
  ].join('\n');
  const pushCalls = [];
  const pushContext = {
    state: { pushConfig: { events: { remind: false }, subscriptions: [] } },
    location: { origin: 'https://example.test' },
    localStorage: { getItem: () => '' },
    escapeHtml: value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char])),
    apiFetch: async (url, options) => { pushCalls.push({ url, options }); return { events: JSON.parse(options.body).events }; },
    refreshLocalPushEndpoint: async () => null,
  };
  vm.createContext(pushContext);
  vm.runInContext(pushCode + '\nthis.pushApi = {renderPushSettingsBlock, pushEventSettingsSnapshot, savePushSettings, pushEventOptions};', pushContext);
  const push = pushContext.pushApi;
  const requiredEvents = ['remind', 'question_remind', 'relay', 'action_approval', 'event_trigger'];
  for (const key of requiredEvents) assert.ok(push.pushEventOptions.some(([name]) => name === key), `missing push event ${key}`);
  const rendered = push.renderPushSettingsBlock();
  for (const key of requiredEvents) {
    assert.match(rendered, new RegExp(`data-push-event="${key}" aria-pressed="${key === 'remind' ? 'false' : 'true'}"`), `${key} render/default mismatch`);
  }
  assert.match(rendered, /网页推送与 IM 聊天通道（微信\/飞书\/Telegram）共用此跳转地址/);
  const normalized = push.pushEventSettingsSnapshot();
  assert.deepEqual(JSON.parse(JSON.stringify(normalized)), {
    done: true, needs_confirm: true, error: true, dots: true, pc_done: true,
    remind: false, question_remind: true, relay: true, action_approval: true, event_trigger: true,
  });
  normalized.remind = true;
  await push.savePushSettings({ events: normalized });
  assert.equal(pushCalls.length, 1);
  assert.equal(pushCalls[0].url, '/api/push/config');
  assert.equal(pushCalls[0].options.method, 'POST');
  assert.deepEqual(JSON.parse(pushCalls[0].options.body).events, {
    done: true, needs_confirm: true, error: true, dots: true, pc_done: true,
    remind: true, question_remind: true, relay: true, action_approval: true, event_trigger: true,
  });

  // 2. Sidebar/header badges: valid sources only, monochrome inline SVG, escaped
  // instance names, no peer IDs, and unbinding uses an encoded DELETE URL.
  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const threadId = 'thread/a b?';
  const maliciousName = '主力号<img src=x onerror=alert(1)>';
  const source = { channel: 'wechat', instance_name: maliciousName, peer_id: 'SECRET_PEER_ID' };
  const nodes = new Map();
  const label = {
    hidden: false, title: '', textContent: '',
    after(node) { nodes.set(node.id, node); },
  };
  const headerHolder = { id: 'activeThreadImSource', className: 'fh-im-source', innerHTML: '', remove() { nodes.delete(this.id); } };
  const requests = [], toasts = [], listRefreshes = [];
  const threadContext = {
    state: {
      threads: [{ id: threadId, im_source: source }], activeThreadId: threadId,
      activeThread: { id: threadId, im_source: source }, compactingThreads: new Set(),
      liveProgress: new Map(),
    },
    detailCache: new Map([['/api/threads/' + encodeURIComponent(threadId), { thread: { id: threadId, im_source: source } }]]),
    $: id => id === 'activeThreadTitle' ? label : nodes.get(id) || null,
    document: { createElement: () => ({ ...headerHolder }) },
    escapeHtml,
    syncDocumentTitle: () => {},
    activeConversationTitle: () => '来自微信的对话',
    apiFetch: async (url, options) => { requests.push({ url, options }); return { ok: true }; },
    renderThreads: changed => listRefreshes.push([...changed]),
    showToast: text => toasts.push(text),
    unreadOf: () => 0, quickFilterKey: item => item.id,
    isUnsuccessful: () => false, positive: value => Number(value) > 0,
    snoozePillHtml: () => '', wrSidebarBadgeHtml: () => '',
    runningOnly: false, runningViewOrder: new Map(), fmtDuration: () => '', fmtFullTime: () => '',
    effectiveTurnOutcome: () => ({ isAwaitingInput: false, isEffectiveDone: false, isInterrupted: false, isFailed: false }),
    isInterruptedInboxThread: () => false, liveWidthHolds: new Map(),
    runTitle: () => '', runText: () => '', rowTime: () => '',
    renderLiveTokenRowHtml: () => '', formatLiveTokenTitle: () => '',
    formatInlineTokenTitle: () => '', fmtTokens: value => String(value),
  };
  vm.createContext(threadContext);
  const threadCode = section(threads, '  const threadImChannelMeta = {', '  function applyUpdatedThreadTitle(')
    + '\n' + section(threads, '  function rowSub(item,pc=false){', '  function normFolderKey(');
  vm.runInContext(threadCode + '\nthis.threadApi = {formatThreadImSourceBadge, renderThreadImSourceControls, unbindThreadImSource, syncThreadHeaderTitle, rowSub};', threadContext);
  const ui = threadContext.threadApi;
  const badge = ui.formatThreadImSourceBadge({ im_source: source }, { compact: true });
  assert.match(badge, /thread-im-source-badge is-compact/);
  assert.match(badge, /style="min-width:0"/);
  assert.match(badge, /stroke="currentColor"/);
  assert.match(badge, /微信 · 主力号/);
  assert.match(badge, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(badge, /<img|SECRET_PEER_ID|peer_id/);
  assert.equal(ui.formatThreadImSourceBadge({ im_source: null }), '');
  assert.equal(ui.formatThreadImSourceBadge({ im_source: { instance_name: '无通道' } }), '');
  assert.equal(ui.formatThreadImSourceBadge({ im_source: [] }), '');
  const sidebarMeta = ui.rowSub({ id: threadId, im_source: source, updated_at: 1 });
  assert.match(sidebarMeta, /thread-im-source-badge is-compact/);
  assert.match(sidebarMeta, /&lt;img/);
  assert.doesNotMatch(sidebarMeta, /SECRET_PEER_ID|<img/);
  assert.doesNotMatch(ui.rowSub({ id: 'plain', updated_at: 1 }), /thread-im-source-badge/);
  const controls = ui.renderThreadImSourceControls({ id: threadId, im_source: source });
  assert.match(controls, /data-action="unbind-thread-im"/);
  assert.ok(controls.includes(`data-thread-id="${escapeHtml(threadId)}"`));
  assert.doesNotMatch(controls, /SECRET_PEER_ID/);
  assert.equal(ui.renderThreadImSourceControls({ id: 'plain' }), '');

  ui.syncThreadHeaderTitle();
  assert.match(nodes.get('activeThreadImSource').innerHTML, /微信 · 主力号/);
  assert.match(nodes.get('activeThreadImSource').innerHTML, /data-action="unbind-thread-im"/);
  await ui.unbindThreadImSource(threadId);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, `/api/threads/${encodeURIComponent(threadId)}/im-binding`);
  assert.equal(requests[0].options.method, 'DELETE');
  assert.equal(threadContext.state.threads[0].im_source, null);
  assert.equal(threadContext.state.activeThread.im_source, null);
  assert.equal(threadContext.detailCache.get('/api/threads/' + encodeURIComponent(threadId)).thread.im_source, null);
  assert.deepEqual(listRefreshes, [[threadId]]);
  assert.equal(toasts.at(-1), '已解除该对话的通道绑定');
  assert.equal(nodes.has('activeThreadImSource'), false, 'header badge should disappear after unbinding');

  // 3. Delegation and polling lifecycle wiring.
  assert.match(events, /document\.addEventListener\('click'[\s\S]*?\[data-action="unbind-thread-im"\][\s\S]*?unbindThreadImSource\(unbindImBtn\.dataset\.threadId\)/);
  assert.match(events, /form\[data-im-form\][\s\S]*?handleImChannelsSubmit/);
  assert.equal((events.match(/typeof handleImChannelsChange === 'function' \? handleImChannelsChange : handleImChannelsInput/g) || []).length, 2, 'input and change fallback forwarding');
  assert.match(settings, /if\(tab==='channels'\)\{\s*if\(typeof startImStatusPolling==='function'\)startImStatusPolling\(\);/);
  assert.equal((events.match(/typeof stopImStatusPolling\s*===\s*'function'\)\s*stopImStatusPolling\(\)/g) || []).length >= 2, true);
  const stopPolling = /typeof stopImStatusPolling\s*===\s*'function'\)\s*stopImStatusPolling\(\)/;
  const closeButtonPath = section(events, "    $('sheetCloseBtn').addEventListener('click'", "    $('sheetOverlay').addEventListener('click'");
  const overlayClosePath = section(events, "    $('sheetOverlay').addEventListener('click'", "    const ta = $('promptInput')");
  const escapeClosePath = section(events, "    document.addEventListener('keydown', event => {\n      // 手机端用量详情抽屉优先响应 ESC", "    document.addEventListener('click'");
  assert.match(closeButtonPath, stopPolling, 'settings drawer close button stops IM status polling');
  assert.match(overlayClosePath, stopPolling, 'settings drawer overlay close stops IM status polling');
  assert.match(escapeClosePath, stopPolling, 'Escape close path stops IM status polling');
  console.log('PASS: push events, safe IM badges/header, encoded unbind DELETE/state clearing, event delegation');
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
