/**
 * TailAI Composer Enhancements 单元测试（node 环境，无浏览器依赖）
 * 运行：node tests/test_composer_enhancements.cjs
 * 说明：通过 node:vm 沙箱加载模块源码；DOM 相关能力经模块内部环境探测自动跳过。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const SRC_PATH = path.join(__dirname, '..', 'static', 'src', '89_composer_enhancements.js');

let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log('  通过  ' + name);
  } catch (e) {
    failed++;
    console.log('  失败  ' + name);
    console.log('        ' + String(e && e.message ? e.message : e).split('\n').join('\n        '));
  }
}

/* ---------------- 静态断言 ---------------- */
const src = fs.readFileSync(SRC_PATH, 'utf8');

test('静态：源码不含 backdrop-filter 毛玻璃滤镜', function () {
  assert.ok(!src.includes('backdrop-filter'), '禁止使用 backdrop-filter');
});

test('静态：源码不含原生 <select> 控件', function () {
  assert.ok(!src.includes('<select'), '禁止使用原生 select 下拉框');
});

test('静态：样式自注入 / 减少动效 / 触屏适配齐备', function () {
  assert.ok(src.includes('tailai-composer-enh-style'), '缺少自注入样式节点 id');
  assert.ok(src.includes('prefers-reduced-motion'), '缺少 prefers-reduced-motion 适配');
  assert.ok(src.includes('touch-action:none'), '画布需 touch-action:none');
});

/* ---------------- vm 沙箱环境 ---------------- */

// sessionStorage 垫片；backing 可跨实例共享以模拟持久化
function makeSessionShim() {
  const backing = new Map();
  return {
    backing: backing,
    shim: {
      getItem: function (k) { return backing.has(k) ? backing.get(k) : null; },
      setItem: function (k, v) { backing.set(k, String(v)); },
      removeItem: function (k) { backing.delete(k); },
      clear: function () { backing.clear(); },
      key: function (i) { return Array.from(backing.keys())[i] || null; },
      get length() { return backing.size; },
    },
  };
}

// File 垫片：模拟浏览器 File 构造器（size 按 UTF-8 字节计）
class FileShim {
  constructor(parts, name, opts) {
    const list = Array.isArray(parts) ? parts : [parts];
    this._text = list.map(function (p) { return typeof p === 'string' ? p : ''; }).join('');
    this.name = name;
    this.type = (opts && opts.type) || '';
    this.size = Buffer.byteLength(this._text, 'utf8');
  }
  text() { return Promise.resolve(this._text); }
}

// 在隔离沙箱中加载模块，返回导出对象
function loadModule(sessionShim) {
  const sandbox = {
    sessionStorage: sessionShim,
    File: FileShim,
    TextEncoder: TextEncoder,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    console: { log: function () {}, warn: function () {}, error: function () {} },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: '89_composer_enhancements.js' });
  const api = sandbox.TailAIComposerEnhancements;
  assert.ok(api && typeof api === 'object', 'window.TailAIComposerEnhancements 未导出');
  return { api: api, sandbox: sandbox };
}

// 构造模拟 paste 事件
function makePasteEvent(text, opts) {
  const o = opts || {};
  const ev = {
    clipboardData: {
      files: o.files || [],
      getData: function (type) { return type === 'text/plain' ? text : ''; },
    },
    shiftKey: !!o.shift,
    defaultPrevented: false,
    preventDefault: function () { ev.defaultPrevented = true; },
  };
  return ev;
}

/* ---------------- 导出与常量 ---------------- */

test('导出 window.TailAIComposerEnhancements 与常量', function () {
  const m = loadModule(makeSessionShim().shim);
  assert.strictEqual(m.api.LARGE_PASTE_BYTES, 32768);
  assert.strictEqual(m.api.STORAGE_KEY, 'tailai_prompt_stash_v1');
  assert.strictEqual(m.api.MAX_STASHES, 20);
  ['utf8ByteLength', 'handleLargePaste', 'expandPastedAttachment', 'openImageAnnotator',
   'stashDraft', 'listStashes', 'popStash', 'removeStash', 'clearStashes',
   'renderStashPopover', 'install', 'computeArrowHead', 'normalizeRect', 'nextBadgeNumber']
    .forEach(function (k) { assert.strictEqual(typeof m.api[k], 'function', '缺少方法 ' + k); });
});

test('utf8ByteLength：ASCII/中文/emoji 混合按 UTF-8 计字节', function () {
  const m = loadModule(makeSessionShim().shim);
  const f = m.api.utf8ByteLength;
  assert.strictEqual(f(''), 0);
  assert.strictEqual(f('abc'), 3);
  assert.strictEqual(f('中'), 3);
  assert.strictEqual(f('中文abc'), 9);
  assert.strictEqual(f('😀'), 4);           // 代理对计 4 字节
  assert.strictEqual(f('中'.repeat(1000)), 3000);
  assert.strictEqual(f('a'.repeat(32768)), 32768);
});

/* ---------------- 大文本粘贴折叠 ---------------- */

test('handleLargePaste：32KiB 以上纯文本折叠为附件', function () {
  const m = loadModule(makeSessionShim().shim);
  const queued = [];
  const text = 'a'.repeat(32768);
  const ev = makePasteEvent(text);
  const handled = m.api.handleLargePaste(ev, { queueFiles: function (list) { queued.push.apply(queued, list); } });
  assert.strictEqual(handled, true, '应返回 true 表示已拦截');
  assert.strictEqual(ev.defaultPrevented, true, '应阻止默认粘贴');
  assert.strictEqual(queued.length, 1, '应入队 1 个附件');
  const file = queued[0];
  assert.ok(/^paste-\d{8}-\d{6}\.txt$/.test(file.name), '文件名格式不符: ' + file.name);
  assert.strictEqual(file.type, 'text/plain');
  assert.strictEqual(file.__tailaiLargePasteText, text, '原文应挂在附件上');
  // 中文按 UTF-8 计字节：10923 个「中」= 32769 字节，命中
  const hit = makePasteEvent('中'.repeat(10923));
  assert.strictEqual(m.api.handleLargePaste(hit, { queueFiles: function () {} }), true);
  // 10922 个「中」= 32766 字节，未达阈值放行
  const miss = makePasteEvent('中'.repeat(10922));
  assert.strictEqual(m.api.handleLargePaste(miss, { queueFiles: function () {} }), false);
  assert.strictEqual(miss.defaultPrevented, false);
});

test('handleLargePaste：小文本 / Shift 强制 / 剪贴板含图片均放行', function () {
  const m = loadModule(makeSessionShim().shim);
  let queued = 0;
  const cb = { queueFiles: function () { queued++; } };
  const small = makePasteEvent('hello 世界');
  assert.strictEqual(m.api.handleLargePaste(small, cb), false);
  assert.strictEqual(small.defaultPrevented, false);
  const forced = makePasteEvent('a'.repeat(40000), { shift: true });
  assert.strictEqual(m.api.handleLargePaste(forced, cb), false, 'Shift 应强制原位粘贴');
  assert.strictEqual(forced.defaultPrevented, false);
  const withImage = makePasteEvent('a'.repeat(40000), { files: [{ name: 'shot.png', type: 'image/png' }] });
  assert.strictEqual(m.api.handleLargePaste(withImage, cb), false, '含图片应放行走贴图流程');
  assert.strictEqual(queued, 0, '任何放行场景都不应入队附件');
});

test('expandPastedAttachment：还原文本到光标处并移除附件', function () {
  const m = loadModule(makeSessionShim().shim);
  const text = 'A'.repeat(40000);
  const file = new FileShim([text], 'paste-x.txt', { type: 'text/plain' });
  file.__tailaiLargePasteText = text;
  const removed = [];
  const ta = {
    value: '前后',           // 光标落在两字之间
    selectionStart: 1,
    selectionEnd: 1,
    setSelectionRange: function (a, b) { this.selStart = a; this.selEnd = b; },
    dispatchEvent: function () {},
  };
  const ok = m.api.expandPastedAttachment(file, ta, function (f) { removed.push(f); });
  assert.strictEqual(ok, true);
  assert.strictEqual(ta.value, '前' + text + '后');
  assert.strictEqual(ta.selStart, 1 + text.length, '光标应移到还原文本末尾');
  assert.deepStrictEqual(removed, [file], '应回调移除该附件');
  // 无 __tailaiLargePasteText 的普通附件返回 false
  assert.strictEqual(m.api.expandPastedAttachment({ name: 'x.png' }, ta, null), false);
});

/* ---------------- 纯工具函数 ---------------- */

test('computeArrowHead：翼点距箭尖 size 且关于轴线对称', function () {
  const m = loadModule(makeSessionShim().shim);
  const h = m.api.computeArrowHead(0, 0, 100, 0, 10);
  assert.ok(Math.abs(Math.hypot(h.ax - 100, h.ay) - 10) < 1e-6, '翼点应距箭尖 size');
  assert.ok(Math.abs(Math.hypot(h.bx - 100, h.by) - 10) < 1e-6, '翼点应距箭尖 size');
  assert.ok(h.ax < 100 && h.bx < 100, '翼点应在箭尖后方');
  assert.ok(Math.abs(h.ay + h.by) < 1e-6, '两翼应关于轴线对称');
  const h2 = m.api.computeArrowHead(100, 50, 0, 50, 8); // 反向箭头
  assert.ok(h2.ax > 0 && h2.bx > 0, '反向时翼点应在箭尖后方');
});

test('normalizeRect：任意拖拽方向归一化为左上角 + 宽高', function () {
  const m = loadModule(makeSessionShim().shim);
  // vm 沙箱对象与宿主原型不同，用 JSON 序列化比较
  assert.strictEqual(JSON.stringify(m.api.normalizeRect(30, 20, 10, 5)), '{"x":10,"y":5,"w":20,"h":15}');
  assert.strictEqual(JSON.stringify(m.api.normalizeRect(0, 0, 0, 0)), '{"x":0,"y":0,"w":0,"h":0}');
  assert.strictEqual(JSON.stringify(m.api.normalizeRect(-5, -10, 5, 10)), '{"x":-5,"y":-10,"w":10,"h":20}');
});

test('nextBadgeNumber：按现有 badge 最大编号自动递增', function () {
  const m = loadModule(makeSessionShim().shim);
  assert.strictEqual(m.api.nextBadgeNumber([]), 1);
  assert.strictEqual(m.api.nextBadgeNumber(null), 1);
  assert.strictEqual(m.api.nextBadgeNumber([{ tool: 'rect' }, { tool: 'badge', num: 3 }]), 4);
  assert.strictEqual(m.api.nextBadgeNumber([{ tool: 'badge' }, { tool: 'badge', num: 7 }]), 8);
});

/* ---------------- 草稿暂存箱 Prompt Stash ---------------- */

test('stashDraft 压栈 + listStashes 按 scopeKey 过滤 + 内存 files 保留', function () {
  const m = loadModule(makeSessionShim().shim);
  const f1 = { name: 'a.txt' };
  const e1 = m.api.stashDraft({ scopeKey: 's1', text: '草稿一', quotes: [{ type: 'issue', id: 1 }], files: [f1] });
  assert.ok(e1 && e1.id, 'stashDraft 应返回新条目');
  assert.strictEqual(e1.files[0], f1, '返回条目应带上内存附件');
  m.api.stashDraft({ scopeKey: 's2', text: '草稿二' });
  // vm 数组转宿主数组再比较
  assert.deepStrictEqual(Array.from(m.api.listStashes('s1'), function (x) { return x.text; }), ['草稿一']);
  assert.strictEqual(m.api.listStashes().length, 2, '不传 scopeKey 应返回全部');
  const back = m.api.listStashes('s1')[0];
  assert.strictEqual(JSON.stringify(back.quotes), JSON.stringify([{ type: 'issue', id: 1 }]));
  assert.strictEqual(back.files.length, 1, 'sessionStorage 往返后内存 files 应保留');
  assert.strictEqual(back.files[0], f1);
});

test('popStash：恢复选中项，当前草稿无损压回栈顶', function () {
  const m = loadModule(makeSessionShim().shim);
  const fa = { name: 'fa.png' };
  const ea = m.api.stashDraft({ scopeKey: 'k', text: '草稿A', files: [fa] });
  m.api.stashDraft({ scopeKey: 'k', text: '草稿B' });
  const current = '正在输入尚未保存的草稿C';
  const restored = m.api.popStash(ea.id, current);
  assert.strictEqual(restored.text, '草稿A', '应返回被恢复条目');
  assert.strictEqual(restored.files.length, 1, '恢复条目应含内存 files');
  assert.strictEqual(restored.files[0], fa);
  assert.strictEqual(m.api.listStashes('k').length, 2);
  const list = m.api.listStashes('k');
  assert.strictEqual(list[0].text, '草稿B', '被恢复项移除后其余保留');
  assert.strictEqual(list[list.length - 1].text, current, '当前草稿应无损压回栈顶');
  assert.ok(list[list.length - 1].id !== ea.id, '压回条目应为新 id');
  // 不传 currentDraft：直接移除，不产生新条目
  const eb = m.api.listStashes('k')[0];
  const popped = m.api.popStash(eb.id);
  assert.strictEqual(popped.text, '草稿B');
  assert.strictEqual(m.api.listStashes('k').length, 1);
  assert.strictEqual(m.api.popStash('no-such-id'), null, '未知 id 返回 null');
});

test('removeStash / clearStashes', function () {
  const m = loadModule(makeSessionShim().shim);
  const e1 = m.api.stashDraft({ scopeKey: 'k', text: 't1' });
  const e2 = m.api.stashDraft({ scopeKey: 'k', text: 't2' });
  m.api.removeStash(e1.id);
  assert.deepStrictEqual(Array.from(m.api.listStashes('k'), function (x) { return x.id; }), [e2.id]);
  m.api.clearStashes();
  assert.strictEqual(m.api.listStashes().length, 0);
  // 清空后重存：内存附件仓同步回收，无残留
  const f3 = { name: 'c.bin' };
  m.api.stashDraft({ scopeKey: 'k', text: 't3', files: [f3] });
  assert.strictEqual(m.api.listStashes('k')[0].files[0], f3);
});

test('20 条上限：最旧条目被截断', function () {
  const m = loadModule(makeSessionShim().shim);
  const ids = [];
  for (let i = 0; i < 22; i++) {
    ids.push(m.api.stashDraft({ scopeKey: 'cap', text: '草稿' + i }).id);
  }
  const list = m.api.listStashes('cap');
  assert.strictEqual(list.length, m.api.MAX_STASHES, '应截断到 20 条');
  assert.strictEqual(list[0].id, ids[2], '最早两条应被丢弃');
  assert.strictEqual(list[list.length - 1].id, ids[21], '最新条目保留');
});

test('sessionStorage 持久化往返（含内存 files 保留）', function () {
  const sess = makeSessionShim();
  const m1 = loadModule(sess.shim);
  const f1 = { name: 'persist.bin' };
  const e1 = m1.api.stashDraft({ scopeKey: 'p', text: '持久化草稿', quotes: ['q1'], files: [f1] });
  // 原始存储已落盘
  const raw = JSON.parse(sess.shim.getItem('tailai_prompt_stash_v1'));
  assert.ok(raw.some(function (x) { return x.id === e1.id && x.text === '持久化草稿'; }), '条目应写入 sessionStorage');
  // 同实例经多次读写往返后，内存 files 仍保留
  m1.api.removeStash(m1.api.stashDraft({ scopeKey: 'p', text: '临时条目' }).id);
  const again = m1.api.listStashes('p')[0];
  assert.strictEqual(again.text, '持久化草稿');
  assert.strictEqual(JSON.stringify(again.quotes), JSON.stringify(['q1']));
  assert.strictEqual(again.files[0], f1, '内存 files 经存储往返后保留');
  // 新实例共享同一 sessionStorage：文本往返恢复；files 属会话内存不跨实例
  const m2 = loadModule(sess.shim);
  const list2 = m2.api.listStashes('p');
  assert.strictEqual(list2.length, 1);
  assert.strictEqual(list2[0].text, '持久化草稿');
  assert.strictEqual(list2[0].files.length, 0, 'files 不落盘，跨实例仅文本恢复');
  const popped = m2.api.popStash(e1.id);
  assert.strictEqual(popped.text, '持久化草稿');
  assert.strictEqual(m2.api.listStashes('p').length, 0);
});

/* ---------------- 统一挂载 ---------------- */

test('install：幂等可重复调用，无外部 hooks 也不报错', function () {
  const m = loadModule(makeSessionShim().shim);
  assert.strictEqual(m.api.install(), m.api, 'install 应返回导出对象');
  assert.strictEqual(m.api.install(), m.api, '重复调用应幂等');
  assert.strictEqual(m.api.install({}), m.api);
  assert.strictEqual(m.api.install({ getTextarea: function () { return null; }, queueFiles: function () {} }), m.api);
  // 提供 hooks 也不抛错（沙箱无 DOM，元素获取返回 null 即跳过绑定）
  assert.strictEqual(m.api.install({
    getTextarea: function () { return null; },
    queueFiles: function () {},
    getStashAnchor: function () { return null; },
    getScopeKey: function () { return 'default'; },
  }), m.api);
});

/* ---------------- 汇总 ---------------- */
console.log('');
if (failed === 0) {
  console.log('全部测试通过');
} else {
  console.log('有 ' + failed + ' 项测试失败');
  process.exitCode = 1;
}
