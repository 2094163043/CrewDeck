const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '../static', file), 'utf8');
const html = read('index.html');
const js = read('app.js');
const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
assert.equal(new Set(ids).size, ids.length);
assert.match(html, /id="ptyOpenUrlBtn"[^>]*>[^<]*<\/a>\s*<button[^>]+id="ptyCopyUrlBtn"[^>]+hidden>复制链接<\/button>/);
for (const file of ['app.js', 'app.css']) {
  const asset = [...html.matchAll(/(?:href|src)="(\/static\/[^"?]+\?[^"]+)"/g)]
    .map(match => new URL(match[1].replaceAll('&amp;', '&'), 'https://local.invalid'))
    .find(url => url.pathname === '/static/' + file);
  assert.deepEqual(asset.searchParams.getAll('quote'), ['inline1']);
  assert.deepEqual(asset.searchParams.getAll('ptyauth'), ['1']);
}

async function run() {
  const nodes = Object.fromEntries(ids.map(id => [id, {
    dataset: {}, querySelector: () => null, getAttribute(key) { return this[key]; },
    addEventListener(type, handler) { this[type] = handler; },
  }]));
  const state = {}, timers = new Map(), copied = [], toasts = [];
  let timerId = 0, success = true;
  const context = vm.createContext({
    $: id => nodes[id], state, closeSheet() {}, toggleMobileSidebar() {},
    requestFeedback: () => () => {}, loadTerminalAssets() {}, window: {},
    URLSearchParams, WebSocket: class { close() {} }, location: { protocol: 'https:', host: 'local.invalid' },
    setTimeout(fn, ms) { timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout: id => timers.delete(id), refitPty() {},
    copyTextSafe: async url => { copied.push(url); return success; }, showToast: text => toasts.push(text),
  });
  const binding = js.match(/^\s*\$\('ptyCopyUrlBtn'\).*addEventListener\('click'.*;$/m);
  assert.ok(binding);
  vm.runInContext(js.slice(js.indexOf('  let ptyCopyUrlTimer;'), js.indexOf('  async function closePtyDrawer(')) + binding[0], context);
  const button = nodes.ptyCopyUrlBtn, link = nodes.ptyOpenUrlBtn;
  button.dataset.url = link.href = 'old';
  await context.openPtyDrawer();
  assert.equal(button.hidden, true);
  assert.equal(button.dataset.url, '');
  await button.click();
  assert.deepEqual(copied, []);
  for (const stateValue of ['first', 'second']) {
    const url = 'https://accounts.google.com/o/oauth2/v2/auth?scope=a%2Fb&state=' + stateValue;
    state.ptyWs.onmessage({ data: JSON.stringify({ type: 'auth_helper', url }) });
    assert.equal(button.hidden, false);
    assert.equal(button.dataset.url, url);
    assert.equal(link.href, url);
  }
  await button.click();
  assert.equal(button.textContent, '已复制');
  const firstTimer = timerId;
  button.dataset.url = '';
  await button.click();
  assert.deepEqual(copied, [link.href, link.href]);
  assert.ok(!timers.has(firstTimer));
  assert.equal(timers.get(timerId).ms, 1400);
  timers.get(timerId).fn();
  assert.equal(button.textContent, '复制链接');
  success = false;
  await button.click();
  assert.match(toasts.pop(), /复制失败.*右键.*打开官方授权页/);
}
run().then(() => console.log('PTY 授权复制契约通过')).catch(err => { console.error(err); process.exitCode = 1; });
