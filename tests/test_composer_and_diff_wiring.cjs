#!/usr/bin/env node
'use strict';
// 60_composer_commands.js 接线校验：图片标注 / 大文本展开 / 草稿暂存 / Send & Next / Diff only_turn。
// 仅做静态与纯函数校验，不依赖浏览器环境。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const srcPath = path.join(__dirname, '..', 'static', 'src', '60_composer_commands.js');
const source = fs.readFileSync(srcPath, 'utf8');

// —— 1. 语法合法（与 node --check 等价的编译校验） ——
new vm.Script(source, { filename: '60_composer_commands.js' });

// —— 2. 禁用 backdrop-filter 与原生 <select> ——
assert.ok(!source.includes('backdrop-filter'), '禁止使用 backdrop-filter');
assert.ok(!/<select[\s>]/i.test(source), '禁止使用原生 <select> 控件');

// —— 3. 关键接线点齐全 ——
const needles = [
  'openImageAnnotator',           // 图片标注弹窗调用
  'expandPastedAttachment',       // 大文本折叠附件还原
  'handleLargePaste',             // 粘贴拦截转发
  'data-annotate-file',           // 图片标注按钮标识
  'data-expand-paste',            // 展开按钮标识
  'syncComposerStashControls',    // 草稿暂存控件幂等挂载
  'stashDraft',                   // 暂存动作
  'renderStashPopover',           // 草稿栈浮层
  'TailAIComposerHooks',          // 一行挂载命名空间
  'TailAIComposerEnhancements',   // 增强模块
  'jumpToNextPendingTriage',      // Send & Next 跳转
  'TailAISidebarTriage',          // 侧栏待办模块
  'mountTurnFilterBar',           // Diff 筛选条挂载器
  'DiffAnnotations',              // Diff 批注模块
  'only_turn',                    // 仅本轮差异参数
  'thread_id',                    // 云端会话参数
  'diffFilterMode',               // 筛选模式状态
  '图片标注已应用',                 // 标注保存 Toast 文案
];
for (const n of needles) assert.ok(source.includes(n), `缺少接线点：${n}`);

// —— 4. 抽取纯函数并校验行为 ——
assert.ok(source.includes('---- PURE-HELPERS-BEGIN ----') && source.includes('---- PURE-HELPERS-END ----'),
  '缺少纯函数抽取标记');
const helpersCode = source.split('---- PURE-HELPERS-BEGIN ----')[1].split('---- PURE-HELPERS-END ----')[0];
const exported = vm.runInNewContext(helpersCode + '\n;({ buildDiffSheetUrl, sendNextJumpDecision, normalizeSendNextMode });', {});
const { buildDiffSheetUrl, sendNextJumpDecision, normalizeSendNextMode } = exported;
assert.equal(typeof buildDiffSheetUrl, 'function', 'buildDiffSheetUrl 应可抽取');
assert.equal(typeof sendNextJumpDecision, 'function', 'sendNextJumpDecision 应可抽取');
assert.equal(typeof normalizeSendNextMode, 'function', 'normalizeSendNextMode 应可抽取');

// URL 构造：workspace_dir 恒带；thread_id 与 only_turn=1 按会话/模式携带；file 参数照旧。
assert.equal(buildDiffSheetUrl('/ws/demo', {}),
  '/api/workspaces/git-diff?workspace_dir=%2Fws%2Fdemo');
assert.equal(buildDiffSheetUrl('/ws/demo', { threadId: 't-abc' }),
  '/api/workspaces/git-diff?workspace_dir=%2Fws%2Fdemo&thread_id=t-abc');
assert.equal(buildDiffSheetUrl('/ws/demo', { threadId: 't-abc', onlyTurn: true }),
  '/api/workspaces/git-diff?workspace_dir=%2Fws%2Fdemo&thread_id=t-abc&only_turn=1');
assert.equal(buildDiffSheetUrl('', { threadId: 't 1', onlyTurn: true, targetFile: 'a b.js' }),
  '/api/workspaces/git-diff?workspace_dir=&thread_id=t%201&only_turn=1&file=a%20b.js');
assert.ok(!buildDiffSheetUrl('/w', { threadId: 't1' }).includes('only_turn'), 'all 模式不得携带 only_turn');

// normalizeSendNextMode：仅三档有效，空值或非法值一律回退默认 enter。
assert.equal(normalizeSendNextMode('enter'), 'enter');
assert.equal(normalizeSendNextMode('ctrl_enter'), 'ctrl_enter');
assert.equal(normalizeSendNextMode('off'), 'off');
assert.equal(normalizeSendNextMode(undefined), 'enter', '空值回退 enter');
assert.equal(normalizeSendNextMode(null), 'enter', '空值回退 enter');
assert.equal(normalizeSendNextMode(''), 'enter', '空字符串回退 enter');
assert.equal(normalizeSendNextMode('weird'), 'enter', '非法值回退 enter');
assert.equal(normalizeSendNextMode('ENTER'), 'enter', '大小写敏感，非法值回退 enter');

// Send & Next 判定全矩阵：enter(默认) / ctrl_enter / off × Enter / Ctrl+Enter / Cmd+Enter / Shift / Alt。
const plainEnter = { key: 'Enter', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
const ctrlEnter = { key: 'Enter', metaKey: false, ctrlKey: true, shiftKey: false, altKey: false };
const cmdEnter = { key: 'Enter', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false };
const ctx = { threadId: 't1', thread: { awaiting_input: true }, hasDraft: true, isPcSession: false };
// 默认（未传 mode）等价 enter：普通 Enter 与 Ctrl/Cmd+Enter 均可触发。
assert.equal(sendNextJumpDecision({ ...plainEnter }, ctx), true, 'enter 模式普通 Enter 应放行');
assert.equal(sendNextJumpDecision({ ...ctrlEnter }, ctx), true, 'enter 模式 Ctrl+Enter 应放行');
assert.equal(sendNextJumpDecision({ ...cmdEnter }, ctx), true, 'enter 模式 Cmd+Enter 应放行');
assert.equal(sendNextJumpDecision({ ...plainEnter }, { ...ctx, mode: 'enter' }), true, '显式 enter 模式普通 Enter 放行');
// ctrl_enter：仅 Ctrl/Cmd+Enter 可触发。
assert.equal(sendNextJumpDecision({ ...plainEnter }, { ...ctx, mode: 'ctrl_enter' }), false, 'ctrl_enter 模式普通 Enter 不跳转');
assert.equal(sendNextJumpDecision({ ...ctrlEnter }, { ...ctx, mode: 'ctrl_enter' }), true, 'ctrl_enter 模式 Ctrl+Enter 放行');
assert.equal(sendNextJumpDecision({ ...cmdEnter }, { ...ctx, mode: 'ctrl_enter' }), true, 'ctrl_enter 模式 Cmd+Enter 放行');
// off：任何按键组合都不跳转。
assert.equal(sendNextJumpDecision({ ...plainEnter }, { ...ctx, mode: 'off' }), false, 'off 模式不跳转');
assert.equal(sendNextJumpDecision({ ...ctrlEnter }, { ...ctx, mode: 'off' }), false, 'off 模式不跳转');
// 非法 mode 回退 enter。
assert.equal(sendNextJumpDecision({ ...plainEnter }, { ...ctx, mode: 'bogus' }), true, '非法 mode 回退 enter');
// 待处理状态字段四态放行。
assert.equal(sendNextJumpDecision({ ...ctrlEnter }, { ...ctx, thread: { pending_question: 1 } }), true, '提问待答应放行');
assert.equal(sendNextJumpDecision({ ...ctrlEnter }, { ...ctx, thread: { inbox_manual: 1 } }), true, '手动待确认应放行');
assert.equal(sendNextJumpDecision({ ...ctrlEnter }, { ...ctx, thread: { inbox_kind: 'needs_confirm' } }), true, '推断待确认应放行');
// 通用拦截：Shift / Alt / 非待办 / 空输入 / 本机 / 未保存 / 非 Enter / 空事件。
assert.equal(sendNextJumpDecision({ ...ctrlEnter, shiftKey: true }, ctx), false, 'Shift+Enter 换行不发送');
assert.equal(sendNextJumpDecision({ ...ctrlEnter, altKey: true }, ctx), false, 'Alt+Enter 不跳转');
assert.equal(sendNextJumpDecision({ ...ctrlEnter }, { ...ctx, thread: {} }), false, '普通会话不跳转');
assert.equal(sendNextJumpDecision({ ...ctrlEnter }, { ...ctx, hasDraft: false }), false, '空输入不跳转');
assert.equal(sendNextJumpDecision({ ...ctrlEnter }, { ...ctx, isPcSession: true }), false, '本机会话不跳转');
assert.equal(sendNextJumpDecision({ ...ctrlEnter }, { ...ctx, threadId: '' }), false, '未保存会话不跳转');
assert.equal(sendNextJumpDecision({ key: 'Tab', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false }, ctx), false, '非 Enter 键不跳转');
assert.equal(sendNextJumpDecision(null, ctx), false, '空事件不跳转');

// —— 5. 行为接线存在：发送分流 / URL 改造 / 附件增强 / hooks 挂载 ——
assert.ok(source.includes('sendWithJumpNext'), '缺少 Send & Next 执行入口');
assert.ok(/jumpNext\?sendWithJumpNext\(\):sendOrStop\(\)/.test(source), 'composerKeydown 应按判定分流');
assert.ok(/buildDiffSheetUrl\(dir,\s*\{/.test(source), 'openDiffSheet 应改用 buildDiffSheetUrl');
assert.ok(source.includes('annotateAttachedImage') && source.includes('expandLargePasteFile'), '缺少附件增强处理函数');
assert.ok(/window\.TailAIComposerHooks\s*=\s*Object\.assign/.test(source), '缺少 TailAIComposerHooks 挂载');
assert.ok(/mountTurnFilterBar\?\.\(pane/.test(source), 'openDiffSheet 应挂载筛选条');
assert.ok(/onChange:mode=>\{diffFilterMode=/.test(source), '筛选条切换应回写 diffFilterMode');

// —— 6. Send & Next 接线：模式归一化 / 150ms 极速轻提示 / sentNotice / accepted 校验 / guard ——
assert.ok(/const\s+SEND_NEXT_JUMP_DELAY_MS\s*=\s*150\s*;/.test(source), '缺少 150ms 跳转延迟常量');
assert.ok(/delayMs:SEND_NEXT_JUMP_DELAY_MS/.test(source), '跳转调用必须传 delayMs');
assert.ok(/sentNotice:true/.test(source), '跳转调用必须传 sentNotice:true');
assert.ok(/toastMs:\s*1000/.test(source), '跳转调用必须传 toastMs:1000');
assert.ok(/guard:stillHere/.test(source), '跳转调用必须传 guard');
assert.ok(/accepted!==true/.test(source), 'sendWithJumpNext 必须校验 accepted===true，失败不跳转');
assert.ok(/function readSendNextMode\(/.test(source), '缺少局部模式读取助手 readSendNextMode');
assert.ok(/mode:readSendNextMode\(\)/.test(source), 'shouldJumpNextAfterSend 必须注入当前模式');
assert.ok(/normalizeSendNextMode\(c\.mode\)/.test(source), 'sendNextJumpDecision 必须经 normalizeSendNextMode 归一化');
assert.ok(/typeof getSendNextMode==='function'/.test(source) && /tailai:send_next_mode/.test(source),
  'readSendNextMode 必须优先设置读取器并回退 localStorage');
assert.ok(!/function getSendNextMode/.test(source), '60_composer_commands.js 不得定义 getSendNextMode，避免与设置模块冲突');

console.log('test_composer_and_diff_wiring: all checks passed');
