'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = name => fs.readFileSync(require.resolve('../static/' + name), 'utf8');
const html = read('index.html'), css = read('app.css');
const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
assert.equal(new Set(ids).size, ids.length);
const keys = ['running', 'inbox', 'done'];
const toolbar = html.match(/id="sideFilterPopover"[\s\S]*?id="sideFilterAdvancedBody" hidden>\s*<div id="sideQuickFilters" class="side-quick-filters"[^>]*>([\s\S]*?)<\/div>/)[1];
assert.deepEqual([...toolbar.matchAll(/<button id="(\w+)OnlyBtn" type="button" class="soft-btn ([\w-]+)" aria-pressed="false">([^<]+)<span id="(\w+)OnlyCnt" class="qf-cnt" hidden><\/span><\/button>/g)].map(m => m.slice(1)),
  keys.map((key, i) => [key, key + '-only', ['运行中', '需处理', '已完成'][i], key]));
for (const name of ['app.css', 'app.js']) {
  const url = html.match(new RegExp('/static/' + name.replace('.', '\\.') + '\\?[^" ]+'))[0];
  assert.ok(url.includes('v=20261202-opt2&amp;'));
  const pairs = new URL(url.replaceAll('&amp;', '&'), 'http://localhost').searchParams;
  for (const [key, val] of Object.entries({runonly:'1', acctmerge:'1', usagefast:'2', trifilter:'1', grp:'1'})) assert.deepEqual(pairs.getAll(key), [val]);
  assert.match(url, /(?:\?|&amp;)trifilter=1(?:&amp;|$)/);
}
assert.match(css, /\.side-quick-filters\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*nowrap/);
assert.match(css, /\.side-quick-filters \.inbox-only, \.side-quick-filters \.running-only, \.side-quick-filters \.done-only\s*\{[^}]*flex:\s*1 1 0;[^}]*min-width:\s*0;[^}]*white-space:\s*nowrap/);
assert.match(css, /\.running-only\[aria-pressed="true"\],\s*\.done-only\[aria-pressed="true"\]\s*\{[^}]*background:\s*var\(--accent-soft\)/);
assert.match(css, /\.done-only\[hidden\],\s*\.qf-cnt\[hidden\]\s*\{\s*display:\s*none/);
assert.match(css, /\.qf-cnt\s*\{[^}]*border-radius:\s*999px;[^}]*font-size:\s*10\.5px/);
assert.match(css, /\[data-theme="dark"\] #doneOnlyCnt\s*\{[^}]*background:[^}]*color:/);
let depth = 0;
for (const brace of css.match(/[{}]/g)) { depth += brace === '{' ? 1 : -1; assert.ok(depth >= 0); }
assert.equal(depth, 0);

const nodes = new Map(), removed = [], reads = [];
function node(id) {
  if (!nodes.has(id)) nodes.set(id, {setAttribute(k,v) { this[k] = v; }, addEventListener() {}});
  return nodes.get(id);
}
const list = node('threadList');
Object.defineProperty(list,'childElementCount',{get(){return this.innerHTML ? 1 : 0;}});
const rows = (attr = 'tid') => [...list.innerHTML.matchAll(new RegExp('data-' + attr + '="([^"]+)"', 'g'))].map(m => m[1]);
function rowText(id, pc = false) {
  const attr = pc ? 'pcsid' : 'tid';
  const start = list.innerHTML.indexOf(`data-${attr}="${id}"`);
  assert.ok(start >= 0, `应渲染会话 ${id}`);
  const end = list.innerHTML.indexOf(`data-${attr}="`, start + 1);
  return list.innerHTML.slice(start, end < 0 ? undefined : end);
}
list.querySelector = selector => {
  const match = selector.match(/^\[data-(tid|pcsid)="([^"]+)"\]$/);
  if (!match || !rows(match[1]).includes(match[2])) return null;
  const html = rowText(match[2], match[1] === 'pcsid');
  return {querySelector(key) {
    if (key !== '.is-done-unread,.is-err-unread' || !/is-(done|err)-unread/.test(html)) return null;
    return {remove() { removed.push(match[2]); }};
  }, closest: () => null};
};
let pcData = [];
const storage = new Map(), shellKey = 'tailai:shell:v17';
const ctx = {
  document: {getElementById: node, visibilityState:'visible'}, navigator: {}, window: {},
  location: {protocol:'http:',host:'localhost'}, WebSocket: class {close() {}},
  localStorage: {getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value)}, CSS: {escape: String},
  setInterval: () => 1, clearInterval() {},
  async request(path, opts) {
    if (path === '/api/pc/sessions?limit=150') return {sessions: pcData.map(s => ({...s}))};
    assert.match(path, /^\/api\/threads\/[^/]+\/read$/);
    assert.equal(opts.method, 'POST');
    reads.push(decodeURIComponent(path.split('/')[3]));
    return {};
  },
};
vm.runInNewContext(read('app.js').replace('  init();', `
  apiFetch = request;
  paintInbox = syncQuickFilters;
  refreshInbox = refreshOverview = notifyInbox = syncPcStatusUI = syncControlsUI = renderStream = scrollBottom = showToast = refreshSlashDirectory = () => {};
  conversationData = async () => null;
  bindInbox();
  Object.assign(globalThis, {state, renderThreads, applyThreadEvent, connectThreadWs, connectPcSessionWs, fetchPcSessions, loadThread, loadPcSession});
`), ctx);
const {state, renderThreads, applyThreadEvent, connectThreadWs, connectPcSessionWs, fetchPcSessions, loadThread, loadPcSession} = ctx;
const click = key => node(key + 'OnlyBtn').onclick();
const pressed = active => {
  for (const key of keys) {
    assert.equal(node(key + 'OnlyBtn')['aria-pressed'], String(key === active));
    assert.equal(node(key + 'OnlyBtn').hidden, key === 'inbox' && state.sideScope === 'pc');
  }
};
function counts(...expected) {
  for (const [i, key] of keys.entries()) {
    const badge = node(key + 'OnlyCnt');
    assert.equal(badge.textContent, String(expected[i]), key);
    assert.equal(badge.hidden, expected[i] === 0, key);
  }
}
const send = (socket, message) => socket.onmessage({data: JSON.stringify(message)});
const update = (id, fields, extra = {}) => applyThreadEvent({type:'thread_state', thread:{id, ...fields}, ...extra});
const scope = name => { state.sideScope = name; renderThreads(); };
const doneEmpty = '<div style="padding:12px 10px;font-size:12.5px;color:var(--ink-3);">暂无已完成会话</div>';

async function main() {
  const now = Math.floor(Date.now() / 1000);
  state.uiPrefs.sidebar_mode = 'folders';
  state.uiPrefs.collapsed_folders = ['/one', '/two', 'pc:/local'];
  state.threads = [
    {id:'parent', running:true}, {id:'child', parent_thread_id:'parent', compacting:true},
    {id:'local-compact', workspace_dir:'/two'}, {id:'global-compact', workspace_dir:'/two'},
    {id:'plan', last_status:'done', last_preview:'请确认', unread_done:1, last_done_at:now},
    {id:'interrupted', last_status:'interrupted', unread_done:2},
    {id:'failed', last_status:'failed', last_done_at:now, updated_at:1},
    {id:'cancelled', last_status:'cancelled', last_done_at:now},
    {id:'other-abnormal', last_status:'done', unread_done:2, updated_at:1},
    {id:'no-history'}, {id:'read-older', last_status:'done', last_done_at:now-12, pinned:1},
    {id:'read-newer', last_done_at:now-5}, {id:'legacy-unread', unread_done:'1', updated_at:now-40},
    {id:'unread-child', parent_thread_id:'read-newer', last_status:'done', last_done_at:now-30, unread_done:1},
  ].map(t => ({workspace_dir:'/one', title:t.id, updated_at:now, ...t}));
  state.compactingThreads.set('local-compact', {});
  state.compactingThreads.set('global-compact', {});
  renderThreads(); pressed(); counts(4, 2, 2);
  assert.deepEqual(rows(), []);
  click('inbox'); pressed('inbox'); assert.deepEqual(rows(), ['plan','interrupted']);
  click('inbox'); pressed(); assert.match(list.innerHTML, /data-toggle-folder="\/one"/);
  click('done'); pressed('done');
  assert.deepEqual(rows(), ['unread-child','legacy-unread','read-newer','read-older']);
  assert.match(list.innerHTML, /margin-inline-start:10px" data-tid="unread-child"/);
  assert.match(rowText('unread-child'), /is-done-unread/);
  const legacy = state.threads.find(t => t.id === 'legacy-unread');
  assert.equal(legacy.last_done_at, undefined);
  assert.equal(legacy.last_status, undefined);
  const shell = {engines:[], workspaces:[], exits:[], threads:['unread-child','legacy-unread','plan'].map(id => ({...state.threads.find(t => t.id === id)}))};
  storage.set(shellKey, JSON.stringify(shell));
  applyThreadEvent({type:'thread_read', thread_id:'unread-child'}); counts(4, 2, 1);
  assert.deepEqual(reads, []);
  shell.threads[0].unread_done = 0;
  assert.deepEqual(JSON.parse(storage.get(shellKey)), shell);
  const openingLegacy = loadThread('legacy-unread', false);
  counts(4, 2, 0);
  shell.threads[1].unread_done = 0;
  assert.deepEqual(JSON.parse(storage.get(shellKey)), shell, '点开后应同步清除快照未读，不能等会话详情返回');
  await openingLegacy;
  assert.deepEqual(reads, ['legacy-unread']);
  assert.equal(legacy.last_done_at, legacy.updated_at, '旧数据清除未读前应以更新时间保留完成事实');
  assert.deepEqual(removed, ['unread-child','legacy-unread']);
  renderThreads();
  assert.deepEqual(rows(), ['unread-child','legacy-unread','read-newer','read-older']);
  assert.doesNotMatch(list.innerHTML, /is-done-unread/);
  click('done'); pressed(); click('done'); pressed('done');
  assert.deepEqual(rows(), ['read-newer','read-older','unread-child','legacy-unread']);
  click('running'); pressed('running');
  const runningRows = ['parent','child','local-compact','global-compact'];
  assert.deepEqual(rows(), runningRows);
  assert.doesNotMatch(list.innerHTML, /data-toggle-folder/);
  update('parent', {running:false,last_status:'done',last_done_at:now,unread_done:1,last_duration_ms:9000});
  assert.deepEqual(rows(), runningRows); counts(3, 2, 1);
  assert.match(rowText('parent'), /is-done-unread[\s\S]*完成 .*9s/);
  assert.match(list.innerHTML, /margin-inline-start:10px" data-tid="child"/);
  state.activeThreadId = 'local-compact';
  connectThreadWs('local-compact');
  await send(state.threadWs, {type:'compact_done',thread:{id:'local-compact',running:false},result:{}});
  assert.deepEqual(rows(), runningRows); counts(2, 2, 1);
  assert.doesNotMatch(rowText('local-compact'), /压缩中/);
  state.activeThreadId = null;
  update('global-compact', {compacting:false,running:false,last_status:'done',last_done_at:now,last_duration_ms:8000}, {compact_result:{}});
  assert.deepEqual(rows(), runningRows); counts(1, 2, 1);
  assert.match(rowText('global-compact'), /完成 .*8s/);
  update('child', {compacting:false,running:false,last_status:'done',last_done_at:now,last_preview:'请确认',last_duration_ms:2000});
  assert.match(rowText('child'), /待确认[\s\S]*完成 .*2s/);
  counts(0, 3, 1); assert.deepEqual(rows(), runningRows);
  update('parent', {running:true,unread_done:0}); counts(1, 3, 0);
  assert.match(rowText('parent'), /is-running/);
  applyThreadEvent({type:'events_snapshot', threads:[{id:'parent',running:false,last_status:'interrupted',last_duration_ms:7000}]});
  assert.deepEqual(rows(), runningRows);
  assert.match(rowText('parent'), /中断[\s\S]*7s/);
  click('running'); pressed(); click('running'); pressed('running');
  assert.match(list.innerHTML, /暂无运行中会话/);
  update('parent', {running:true});
  update('parent', {running:false,last_status:'done',last_done_at:now});
  assert.deepEqual(rows(), ['parent']);
  // 模拟快照只合并到了运行态，侧栏尚未渲染就收到结束事件。
  state.threads.push({id:'cloud-fast', title:'瞬时运行', running:true},
    {id:'compact-fast', title:'瞬时压缩'}, {id:'never-ran', title:'静止会话'});
  state.compactingThreads.set('compact-fast', {});
  applyThreadEvent({type:'events_snapshot', threads:['cloud-fast','compact-fast','never-ran'].map(id =>
    ({id,running:false,last_status:'done',last_done_at:now,last_duration_ms:3000}))});
  assert.deepEqual(rows(), ['parent','cloud-fast','compact-fast']);
  counts(0, 3, 0);
  assert.match(rowText('compact-fast'), /完成 .*3s/);
  click('done'); pressed('done'); assert.ok(rows().includes('parent'));
  click('running'); assert.deepEqual(rows(), []);
  click('inbox'); pressed('inbox');

  state.pcSessions = [
    {id:'parent', running:true, last_started_at:now-10}, {id:'desk', running:true, last_started_at:now-8},
    {id:'history', engine:'claude', message_count:2, source_updated_at:now-1},
    {id:'pc-unread', engine:'codex', last_preview:'星球 记录', source_updated_at:now-15},
    {id:'pc-older', engine:'codex', title:'星球 旧稿', message_count:5, source_updated_at:now-50},
    {id:'pc-abnormal', message_count:1}, {id:'pc-cancelled', last_status:'cancelled', message_count:2}, {id:'pc-empty'},
  ].map(s => ({workspace_dir:'/local', title:s.id, engine:'codex', ...s}));
  state.pcUnreadDone.set('pc-unread', 1);
  state.pcUnreadDone.set('pc-abnormal', 2);
  scope('pc'); pressed(); counts(2, 0, 1);
  assert.deepEqual(rows('pcsid'), []);
  click('inbox'); pressed();
  click('done'); pressed('done');
  assert.deepEqual(rows('pcsid'), ['pc-unread','history','pc-older']);
  state.pcFilterEngine = 'CODEX'; state.pcSearchQuery = '  星球  '; renderThreads();
  assert.deepEqual(rows('pcsid'), ['pc-unread','pc-older']);
  await loadPcSession('pc-unread', false); counts(2, 0, 0);
  assert.equal(removed.at(-1), 'pc-unread');
  renderThreads(); assert.deepEqual(rows('pcsid'), ['pc-unread','pc-older']);
  assert.doesNotMatch(list.innerHTML, /is-done-unread/);
  state.pcSearchQuery = '未知'; renderThreads(); assert.equal(list.innerHTML, doneEmpty);
  state.pcSearchQuery = state.pcFilterEngine = '';
  click('running'); pressed('running'); assert.deepEqual(rows('pcsid'), ['parent','desk']);
  assert.doesNotMatch(list.innerHTML, /data-toggle-folder/);
  assert.match(rowText('parent', true), /pc-row-ws mono">local</);
  pcData = state.pcSessions.map(s => ({...s}));
  const ended = pcData.shift();
  Object.assign(ended, {running:false,last_status:'done',source_updated_at:now,last_duration_ms:10000});
  pcData.push(ended);
  await fetchPcSessions(); counts(1, 0, 1);
  assert.deepEqual(rows('pcsid'), ['parent','desk']);
  assert.match(rowText('parent', true), /is-done-unread[\s\S]*完成 .*10s/);
  state.activePcSessionId = 'desk';
  connectPcSessionWs('desk');
  pcData = pcData.map(s => s.id === 'desk' ? {...s, running:false} : s);
  await send(state.pcWs, {type:'turn_done',session_id:'desk',ok:false});
  counts(0, 0, 1); assert.deepEqual(rows('pcsid'), ['parent','desk']);
  assert.match(rowText('desk', true), /中断 .*\ds/);
  click('done'); pressed('done'); assert.ok(rows('pcsid').includes('parent')); assert.ok(!rows('pcsid').includes('desk'));
  click('running'); assert.match(list.innerHTML, /暂无运行中会话/);
  pcData = pcData.map(s => s.id === 'parent' ? {...s, running:true} : s);
  await fetchPcSessions(); counts(1, 0, 0); assert.deepEqual(rows('pcsid'), ['parent']);
  pcData = pcData.map(s => s.id === 'parent' ? {...s, running:false} : s);
  await fetchPcSessions(); counts(0, 0, 1); assert.deepEqual(rows('pcsid'), ['parent']);
  // 本机列表刷新和活动会话的结束事件都可能先于侧栏渲染。
  state.pcSessions.push({id:'pc-list-fast', running:true, last_started_at:now-4});
  pcData = [...pcData, {id:'pc-list-fast', running:false, last_status:'done', source_updated_at:now}];
  await fetchPcSessions(); counts(0, 0, 2);
  assert.deepEqual(rows('pcsid'), ['parent','pc-list-fast']);
  assert.match(rowText('pc-list-fast', true), /完成 .*4s/);
  state.pcSessions.push({id:'pc-turn-fast', running:true, last_started_at:now-5});
  state.activePcSessionId = 'pc-turn-fast';
  connectPcSessionWs('pc-turn-fast');
  pcData.push({id:'pc-turn-fast', running:false});
  await send(state.pcWs, {type:'turn_done',session_id:'pc-turn-fast',ok:false});
  counts(0, 0, 2);
  assert.deepEqual(rows('pcsid'), ['parent','pc-list-fast','pc-turn-fast']);
  assert.match(rowText('pc-turn-fast', true), /中断 .*[0-9]s/);
  scope('cloud'); pressed('running'); assert.deepEqual(rows(), []);
  scope('pc'); pressed('running'); assert.deepEqual(rows('pcsid'), []);
  click('running'); pressed(); assert.match(list.innerHTML, /data-toggle-folder="pc:\/local"/);
  scope('cloud'); pressed();
  state.threads = []; renderThreads(); counts(0, 0, 0);
  click('done'); assert.equal(list.innerHTML, doneEmpty);
  console.log('三态胶囊、即时计数、云端和本机完成排序及运行结束留位通过');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
