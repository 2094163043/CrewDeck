'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
// 等待接力（TailAIWaitRelay）薄挂载契约：只做静态源码检查 + 语法编译，不依赖浏览器。
const srcDir=path.join(__dirname,'..','static','src');
const read=name=>fs.readFileSync(path.join(srcDir,name),'utf8');
const shell=read('10_shell_threads.js'),events=read('90_events_init.js'),composer=read('60_composer_commands.js'),relay=read('91_wait_relay.js');
const rootDir=path.join(__dirname,'..');
const indexHtml=fs.existsSync(path.join(rootDir,'static/index.html'))?fs.readFileSync(path.join(rootDir,'static/index.html'),'utf8'):'';
const appCss=fs.existsSync(path.join(rootDir,'static/app.css'))?fs.readFileSync(path.join(rootDir,'static/app.css'),'utf8'):'';

// 0. 契约前提：模块自身暴露的方法签名保持不变（挂载点依据）。
for (const method of ['renderSidebarBadge','renderWaitingBanner','openRelayModal','togglePushWhenDone','openReminderSettingsModal','handleGlobalEvent']) {
  assert.match(relay,new RegExp('function '+method+'\\('), '91_wait_relay.js 应保留方法 '+method);
}
assert.match(relay,/window\.TailAIWaitRelay = api/, '91_wait_relay.js 应挂载 window.TailAIWaitRelay');
// 内存态同步辅助：60/90/10 三模块并行对接的固定对外接口必须存在。
for (const helper of ['buildWaitingRelaySummary','applySavedRelayToState','applyReminderToState']) {
  assert.match(relay,new RegExp('function '+helper+'\\('), '91_wait_relay.js 应保留内存态同步辅助 '+helper);
  assert.match(relay,new RegExp('^\\s*'+helper+',\\s*$','m'), '91_wait_relay.js 应在 api 中导出 '+helper);
}

// 1. 语法编译：三份被挂载的源文件必须可解析。
for (const [name,code] of [['10_shell_threads.js',shell],['90_events_init.js',events],['60_composer_commands.js',composer]]) {
  new vm.Script("(() => {\n"+code+"\n})();", {filename:name});
}

// 2. index.html：#waitRelayTray 停靠宿主存在且紧贴 #queueTray 上方；M4 图标缓存参数 4 处。
{
  const trayIdx=indexHtml.indexOf('id="waitRelayTray"');
  const queueIdx=indexHtml.indexOf('id="queueTray"');
  assert.ok(trayIdx>=0, 'index.html 必须存在 #waitRelayTray 停靠宿主');
  assert.ok(queueIdx>trayIdx, '#waitRelayTray 必须位于 #queueTray 上方');
  // 紧贴校验：两个 div 必须落在相邻行（中间不允许插入其他节点）。
  const trayLine=indexHtml.slice(0,trayIdx).split('\n').length;
  const queueLine=indexHtml.slice(0,queueIdx).split('\n').length;
  assert.equal(queueLine-trayLine, 1, '#waitRelayTray 必须紧贴 #queueTray 正上方（相邻行）');
  assert.match(indexHtml,/id="waitRelayTray"[^>]*class="[^"]*wr-tray-host/, '#waitRelayTray 必须带 wr-tray-host 停靠识别类');
  const m4Count=(indexHtml.match(/v=20261211-m4/g)||[]).length;
  assert.equal(m4Count, 4, 'index.html 必须含 4 处 ?v=20261211-m4 图标缓存参数');
  const perfCount=(indexHtml.match(/v=20261206-perf/g)||[]).length;
  assert.equal(perfCount, 2, 'index.html 必须保持 2 处 ?v=20261206-perf vendor 预加载参数');
}

// 3. 10_shell_threads.js：侧栏徽标 + 等待横条薄挂载，全部防御性判空。
assert.match(shell,/function wrSidebarBadgeHtml\(item\)/, '应定义侧栏徽标助手');
assert.match(shell,/window\.TailAIWaitRelay/, '徽标助手应读取 window.TailAIWaitRelay');
assert.match(shell,/typeof relay\.renderSidebarBadge !== 'function'/, 'renderSidebarBadge 需防御性判空');
assert.match(shell,/try \{ return String\(relay\.renderSidebarBadge\(item\) \|\| ''\); \}/, 'renderSidebarBadge 调用需 try/catch 兜底');
assert.match(shell,/\$\{wrSidebarBadgeHtml\(item\)\}/, 'rowSub 会话行副标题应安全拼接徽标 HTML');
assert.match(shell,/function ensureWaitRelayTrayHost\(\)/, '应定义停靠宿主助手 ensureWaitRelayTrayHost');
assert.match(shell,/\$\('waitRelayTray'\)/, '停靠宿主应优先复用 index.html 静态 #waitRelayTray');
assert.match(shell,/host\.id = 'waitRelayTray'/, '动态兜底宿主必须使用同一停靠 ID');
assert.match(shell,/host\.className = 'wr-tray-host'/, '动态兜底宿主必须带 wr-tray-host 识别类');
assert.match(shell,/island\.insertBefore\(host, queueTray\)/, '动态兜底宿主必须插到 #queueTray 正上方');
assert.match(shell,/function renderWaitRelayBanner\(\)/, '应定义等待横条渲染助手');
assert.match(shell,/typeof relay\.renderWaitingBanner !== 'function'/, 'renderWaitingBanner 需防御性判空');
assert.match(shell,/relay\.renderWaitingBanner\(host, thread,/, '横条必须渲染进停靠宿主 #waitRelayTray');
assert.match(shell,/for \(const legacy of stream\.querySelectorAll\('\.wr-wait-banner'\)\)/, '渲染前必须清理 #chatStream 中旧版残留横条');
assert.match(shell,/renderWaitRelayBanner\(\);/, 'syncControlsUI 应在切换/刷新当前会话时渲染横条');
assert.match(shell,/onRefresh: \(\) => \{ renderThreads\(\); syncControlsUI\(\); \}/, '横条刷新回调应联动侧栏与会话视图');
// 接力变更回调：编辑/取消/立即触发后立即同步内存态（applySavedRelayToState + 手动兜底）。
assert.match(shell,/onRelayMutated: \(nextRelay, tid\) =>/, '横条必须接线 onRelayMutated 变更回调');
assert.match(shell,/relay\.applySavedRelayToState\?\.\(state, nextRelay, null, id\)/, 'onRelayMutated 应优先走 91 的 applySavedRelayToState 同步内存态');
assert.match(shell,/typeof relay\.applySavedRelayToState !== 'function'/, '内存态同步需保留手动兜底分支');
// 本机会话/无会话时传 null 触发模块自动清理，切走即清横条。
assert.match(shell,/state\.activePcSessionId \? null/, '本机会话应传 null 让横条自动清理');
// 停靠宿主展示状态跟随横条：无接力时隐藏不占位。
assert.match(shell,/host\.hidden = !bannerEl/, '无等待接力时停靠宿主必须保持隐藏不占位');

// 4. 90_events_init.js：会话菜单幂等注入三项入口 + 全局事件转发 + onSaved 内存态同步。
assert.match(events,/function openHistoryMenuWithRelay\(id\)/, '应定义会话菜单统一入口');
assert.match(events,/showHistoryMenu\(id\);\s*\n\s*mountWaitRelayMenuActions\(id\);/, '入口应先打开原菜单再挂载接力动作');
// 右键与「⋯」两个既有触发点都必须走统一入口。
assert.match(events,/e\.preventDefault\(\);openHistoryMenuWithRelay\(row\.dataset\.tid\);/, '右键菜单应走统一入口');
assert.match(events,/closeSideFilter\(\);openHistoryMenuWithRelay\(menu\.dataset\.historyMenu\);/, '「⋯」按钮应走统一入口');
for (const action of ['relay','push_done','remind_cfg']) {
  assert.match(events,new RegExp("wrRelayMenuButton\\('"+action+"'"), '应注册菜单动作 '+action);
}
assert.match(events,/完成后接力/, '应有「完成后接力」入口');
assert.match(events,/取消跑完推我/, '应有「取消跑完推我」文案');
assert.match(events,/跑完推我/, '应有「跑完推我」文案');
assert.match(events,/长任务提醒设置/, '应有「长任务提醒设置」入口');
// 幂等：已有挂载组时只更新文案，绝不重复追加。
assert.match(events,/let group = host\.querySelector\('\[data-wr-menu-group\]'\);/, '注入前应先查询既有挂载组');
assert.match(events,/if \(!group\) \{[\s\S]*?host\.appendChild\(group\);[\s\S]*?\} else \{[\s\S]*?pushBtn\.textContent =/, '挂载必须幂等：已存在时只更新文案');
assert.match(events,/relay\.openRelayModal\(\{ mode: 'from_upstream', upstreamThread: thread,/, '「完成后接力」应调用 openRelayModal');
// onSaved 必须立即调用内存态同步辅助（wrApplyRelaySavedMemory 内优走 applySavedRelayToState）。
assert.match(events,/wrApplyRelaySavedMemory\(savedRelay, newThread, ''\)/, '菜单接力 onSaved 应同步内存态且 explicitTargetId 传空串防徽标挂错');
assert.match(events,/wrApplyReminderMemory\(tid, finalVal === true\)/, '跑完推我切换受理后应同步内存态');
assert.match(events,/relay\.togglePushWhenDone\(thread\.id,/, '「跑完推我」应调用 togglePushWhenDone');
assert.match(events,/relay\.openReminderSettingsModal\(\{ apiFetch, showToast \}\)/, '提醒设置应调用 openReminderSettingsModal');
// 仿 applyThreadEvent 包装范式：relay_updated / thread_state 转发给 handleGlobalEvent。
assert.match(events,/const applyThreadEventBeforeMultiChat = applyThreadEvent;/, '应沿用 applyThreadEvent 包装范式');
assert.match(events,/applyThreadEvent = function \(msg\) \{[\s\S]*?window\.TailAIWaitRelay\?\.handleGlobalEvent\?\.\(msg,[\s\S]*?refreshThreads:[\s\S]*?refreshBanner:/, 'applyThreadEvent 应把接力/会话事件转发给 handleGlobalEvent');
assert.match(events,/msg\.type === 'relay_updated' \|\| msg\.type === 'thread_state'/, '转发范围应为 relay_updated 与 thread_state');
assert.match(events,/try \{[\s\S]*?window\.TailAIWaitRelay\?\.handleGlobalEvent\?/, '转发需 try/catch 包裹避免影响原事件链');

// 5. 60_composer_commands.js：/relay 与 /remind 注册、acceptSlash 直弹与本地分发、onSaved 内存态同步。
assert.match(composer,/const wrWebCommands = \[/, '应定义网页级斜杠命令表');
assert.match(composer,/\{ name: '\/relay', source: 'web', execution: 'wr_relay',/, '应注册 /relay 命令');
assert.match(composer,/\{ name: '\/remind', source: 'web', execution: 'wr_remind',/, '应注册 /remind 命令');
assert.match(composer,/rows=\[\.\.\.rows,\.\.\.wrWebCommands\.filter\(row=>!rows\.some\(item=>item\.name===row\.name\)\)\];/, '斜杠目录应追加网页级命令且同名去重');
assert.match(composer,/if\(row\?\.execution==='wr_relay'\)\{ta\.value='';ta\.style\.height='auto';hideSlashMenu\(\);storeDraft\(\);syncComposerActions\(\);openWaitRelaySlash\(\);return false;\}/, 'submitComposer 应本地分发 /relay，不进入上游 CLI');
assert.match(composer,/if\(row\?\.execution==='wr_remind'\)\{ta\.value='';ta\.style\.height='auto';hideSlashMenu\(\);storeDraft\(\);syncComposerActions\(\);openWaitRemindSlash\(args\);return false;\}/, 'submitComposer 应本地分发 /remind，不进入上游 CLI');
assert.match(composer,/function openWaitRelaySlash\(\)/, '应实现 /relay 处理器');
assert.match(composer,/function openWaitRemindSlash\(args\)/, '应实现 /remind 处理器');
// 修入口断点：acceptSlash 命中网页级命令且回车/点菜单时直接弹窗，不再要求二次回车。
assert.match(composer,/const wrRow=wrWebCommands\.find\(row=>row\.name===canonicalName \|\| \(row\.aliases\|\|\[\]\)\.includes\(canonicalName\)\);/, 'acceptSlash 应识别网页级 /relay 与 /remind');
assert.match(composer,/if\(wrRow && \(fromEnter===true \|\| viaClick===true\)\)\{/, 'acceptSlash 回车或点菜单命中必须直弹');
assert.match(composer,/if\(wrRow\.execution==='wr_relay'\) openWaitRelaySlash\(\);/, 'acceptSlash /relay 直弹接力弹窗');
assert.match(composer,/else openWaitRemindSlash\(''\);/, 'acceptSlash /remind 直弹提醒面板');
// 空白新对话：无 activeThread 时附带 draftConfig 与 create_target 标记，由后端新建下游会话。
assert.match(composer,/function wrRelayDraftConfig\(\)/, '应实现 draftConfig 收集助手');
assert.match(composer,/workspace_dir: state\.workspaceDir \|\| '',/, 'draftConfig 必须携带工作区目录');
assert.match(composer,/if \(!thread\) \{ opts\.draftConfig = wrRelayDraftConfig\(\); opts\.create_target = true; opts\.createTarget = true; \}/, '空白新对话必须附带 draftConfig 与 create_target 标记');
// onSaved 调用内存态同步辅助：60 内 wrApplyRelaySavedMemory 优走 91 的 applySavedRelayToState。
assert.match(composer,/function wrApplyRelaySavedMemory\(savedRelay, newThread, explicitTargetId\)/, '应实现接力保存内存态同步助手');
assert.match(composer,/function wrApplyReminderMemory\(threadId, pushWhenDone\)/, '应实现提醒切换内存态同步助手');
assert.match(composer,/relay\.applySavedRelayToState === 'function'/, '内存态同步必须优走 91 的 applySavedRelayToState');
assert.match(composer,/relay\.applyReminderToState === 'function'/, '提醒同步必须优走 91 的 applyReminderToState');
assert.match(composer,/wrApplyRelaySavedMemory\(savedRelay, newThread, ''\)/, '/relay 运行中场景 onSaved 同步内存态（explicitTargetId 传空串）');
assert.match(composer,/wrApplyRelaySavedMemory\(savedRelay, newThread, thread \? thread\.id : ''\)/, '/relay 空闲场景 onSaved 同步内存态');
assert.match(composer,/onChanged: \(finalVal, tid\) => \{ wrApplyReminderMemory\(tid, finalVal === true\); \}/, '/remind 切换受理后应同步内存态');
// /relay 模式选择：运行中 → from_upstream；空闲/无会话 → for_target。
assert.match(composer,/mode: 'from_upstream', upstreamThread: thread,/, '/relay 运行中会话应按 from_upstream 打开');
assert.match(composer,/mode: 'for_target', targetThread: thread,/, '/relay 空闲会话应按 for_target 打开');
// /remind 参数：on|off 切当前会话跑完推我，无参打开提醒设置面板。
assert.match(composer,/arg !== 'on' && arg !== 'off'/, '/remind 需解析 on|off 参数');
assert.match(composer,/relay\.togglePushWhenDone\(state\.activeThreadId, pushOn,/, '/remind on|off 应切换当前会话推送');
// 防御性判空：模块未加载时给出中文提示并安全返回。
assert.match(composer,/接力模块尚未加载/, '/relay 需防御性判空并给出中文提示');
assert.match(composer,/提醒模块尚未加载/, '/remind 需防御性判空并给出中文提示');

// 6. app.css：空闲会话副行常显等待徽标规则与停靠宿主样式。
assert.match(appCss,/:has\(\.thread-row-sub \.wr-badge/, '侧栏空闲会话副行必须常显等待接力徽标（:has 规则）');
assert.match(appCss,/\.thread-row-sub>\.wr-badge/, '副行等待徽标必须有独立的尺寸约束样式');
assert.match(appCss,/\.wr-tray-host\[hidden\] \{ display:none; \}/, '停靠宿主隐藏态必须彻底不占位');
assert.match(appCss,/\.wr-tray-host \{ min-width:0; \}/, '停靠宿主必须有横向防溢出约束');
assert.match(appCss,/\.wr-tray-host>\.wr-wait-banner/, '停靠宿主内的等待横条必须有专属间距样式');

// 7. 白名单边界：index.html 与 app.css 不得出现任何挂载痕迹（薄挂载必须经由打包链注入）；
//    打包产物 app.js 存在时则正向断言已完整收录 91_wait_relay 模块与各源文件挂载胶水。
const forbiddenRoot=path.join(__dirname,'..');
for (const name of ['static/index.html','static/app.css']) {
  const full=path.join(forbiddenRoot,name);
  if (!fs.existsSync(full)) continue;
  const text=fs.readFileSync(full,'utf8');
  assert.doesNotMatch(text,/wrWebCommands|renderWaitRelayBanner|openHistoryMenuWithRelay|data-wr-menu-group/, name+' 不应包含任何硬编码挂载痕迹');
}
const bundle=path.join(forbiddenRoot,'static/app.js');
if (fs.existsSync(bundle)) {
  const text=fs.readFileSync(bundle,'utf8');
  assert.match(text,/window\.TailAIWaitRelay = api/, '打包产物应完整收录 91_wait_relay 的 window.TailAIWaitRelay 挂载');
  assert.match(text,/function renderWaitRelayBanner\(\)/, '打包产物应收录 10_shell_threads 的 renderWaitRelayBanner 等待横条挂载');
  assert.match(text,/const wrWebCommands = \[/, '打包产物应收录 60_composer_commands 的 wrWebCommands 斜杠命令表');
}

console.log('等待接力薄挂载契约通过：停靠宿主 #waitRelayTray、侧栏徽标、onRelayMutated 内存态同步、会话菜单幂等注入、全局事件转发与 /relay /remind 直弹均已就位');
