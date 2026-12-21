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

// 3b. 接力模型选择宿主契约：只读目录 + 会话偏好回写，三处入口共享同一 hooks 构造器。
{
  const start=shell.indexOf('  function buildWaitRelayHooks()');
  const end=shell.indexOf('  // 等待横条停靠宿主',start);
  assert.ok(start>=0 && end>start,'10_shell_threads.js 应定义共用 buildWaitRelayHooks');
  const hooksSource=shell.slice(start,end);
  for (const method of ['getModelCatalog','getEngineModels','formatModelChoice','onTargetThreadUpdated']) {
    assert.match(hooksSource,new RegExp('\\b'+method+'\\s*:'),'共用 hooks 应暴露 '+method);
  }
  for (const helper of ['nativeCliEngines','groupEngineModels','subagentAccountSpec','gatewayAccountBinding','accountName','cleanEngineTitle','cleanModelName','depthName','modelRateSuffix','restoreComposerChoice','syncControlsUI']) {
    assert.match(hooksSource,new RegExp('\\b'+helper+'\\b'),'模型目录 hooks 应复用宿主助手 '+helper);
  }
  // AGY 展示名与分组标题共用末尾档位清理：覆盖连字符、空格、下划线与括号后缀。
  assert.ok(hooksSource.includes("const modelLevelSuffix = /(?:[-_\\s]+|\\s*\\()(minimal|low|medium|high|xhigh|max)\\)?$/i;"),
    'AGY 档位后缀正则必须覆盖分隔符与括号形式');
  const cleanerStart=hooksSource.indexOf('    const modelLevelSuffix =');
  const cleanerEnd=hooksSource.indexOf('    const invoke =',cleanerStart);
  assert.ok(cleanerStart>=0 && cleanerEnd>cleanerStart,'应能定位统一档位清理助手');
  const cleanAgyModelName=vm.runInNewContext(`(() => { const text = value => value == null ? '' : String(value);\n${hooksSource.slice(cleanerStart,cleanerEnd)}\nreturn cleanAgyModelName; })()`);
  for (const label of ['Gemini 4 Neon -Low','Gemini 4 Neon Low','Gemini 4 Neon_Medium','Gemini 4 Neon (High)','Gemini 4 Neon (Xhigh)']) {
    assert.equal(cleanAgyModelName(label),'Gemini 4 Neon','展示名应清理末尾档位：'+label);
  }
  assert.equal(cleanAgyModelName('Gemini 4 Neon High Quality'),'Gemini 4 Neon High Quality','不得误删非末尾档位词');
  assert.doesNotMatch(hooksSource,/\b(?:commitModel|rememberModelChoice|saveUiPrefs|switchModelAccount)\s*\(/,
    '只读 hooks 严禁提交模型、持久化偏好或切换全局账号');
  assert.match(hooksSource,/onTargetThreadUpdated: targetThread =>/,'目标会话偏好回调应只接收目标线程');
  assert.match(hooksSource,/preferred_account: state\.selectedAccountMode === 'fixed'/, '固定账号策略以外不得透传账号锁');
  // 思考深度：AGY/显式禁用/无 efforts 均为空；目录能力标记必须跟随实际档位数。
  const effortStart=hooksSource.indexOf('    const effortRows =');
  const groupedStart=hooksSource.indexOf('    const groupedModels =');
  const modelInfoStart=hooksSource.indexOf('    const modelInfo =');
  assert.ok(effortStart>=0 && groupedStart>effortStart && modelInfoStart>groupedStart,'应能定位深度、分组与文案助手');
  const effortSource=hooksSource.slice(effortStart,groupedStart);
  assert.match(effortSource,/text\(engine\)\.toLowerCase\(\) === 'agy' \|\| spec\?\.supports_effort === false\) return \[\];/,
    'AGY 与 supports_effort=false 不得返回独立思考档位');
  assert.match(effortSource,/if \(!Array\.isArray\(spec\?\.efforts\) \|\| !spec\.efforts\.length\) return \[\];/,
    '未声明 efforts 的引擎不得硬塞默认档位');
  assert.doesNotMatch(effortSource,/\['', 'low', 'medium', 'high'\]/,'不得虚构默认思考档位');
  assert.match(hooksSource,/supports_effort: efforts\.length > 0/,'目录能力标记必须与实际 efforts 对齐');
  // 分组：仅内嵌多档位展开 levels；普通单模型必须保持空 levels。
  const groupedSource=hooksSource.slice(groupedStart,modelInfoStart);
  assert.match(groupedSource,/cleanAgyModelName\(invoke\(cleanModelName, text\(group\?\.label\) \|\| group\?\.id\)\)/,
    'AGY 多档位分组标题必须复用统一档位清理');
  assert.match(groupedSource,/const multiLevel = group\?\.grouped === true && options\.length > 1;/,
    '仅 grouped 且多个 options 时展开档位');
  assert.match(groupedSource,/id: multiLevel \? text\(group\?\.id\)\.replace\(depthSuffix, ''\) : text\(group\?\.id\)/,
    'AGY 多档位分组 ID 必须规范为去除 depthSuffix 的模型基名');
  assert.match(groupedSource,/singleModelId: multiLevel \? '' : text\(group\?\.id\)/,'单模型必须直接回传模型 ID');
  assert.match(groupedSource,/levels: multiLevel \? options\.map\([\s\S]*?\)\) : \[\]/,
    '非分组单模型 levels 必须为空数组');
  // 文案：AGY 后缀提取有效深度；summary/compact 不重复拼接账号徽标。
  assert.match(relay,/main\.textContent = summary;/,'触发按钮主文案应直接显示摘要，不重复执行模型前缀');
  assert.match(relay,/main\.title = summary;/,'触发按钮 title 应保留完整摘要');
  assert.match(relay,/const btn = pill\(String\(level\.label \|\| id\), 'data-wr-model', id, draft\.model === id,/,
    'AGY 档位必须复用 pill 胶囊助手');
  assert.match(relay,/btn\.setAttribute\('data-wr-level', String\(level\.effort \|\| ''\)\);/,
    'AGY 档位胶囊必须保留 data-wr-level 契约');
  assert.doesNotMatch(relay,/\.wr-model-levels[\s\S]{0,500}const btn = makeElement\('button', 'wr-model-option'\)/,
    'AGY 档位容器不得再渲染整行 wr-model-option 卡片');
  // 文案：AGY 后缀提取有效深度；summary/compact 不重复拼接账号徽标。
  const modelInfoSource=hooksSource.slice(modelInfoStart,hooksSource.indexOf('    return {',modelInfoStart));
  assert.match(modelInfoSource,/if \(isAgy\) modelLabel = cleanAgyModelName\(modelLabel\);/,
    'AGY 摘要模型名必须复用统一档位清理');
  assert.match(modelInfoSource,/modelId\.match\(depthSuffix\)/,'AGY 应从模型 ID 提取内嵌档位');
  assert.match(modelInfoSource,/const effectiveEffort = text\(effort\) \|\| embeddedEffort;/,
    '显式 effort 优先，空值时回退 AGY 内嵌档位');
  assert.match(modelInfoSource,/invoke\(depthName,\s*effectiveEffort\)/,'深度文案必须使用有效档位');
  assert.match(modelInfoSource,/const summary = \[engineLabel, modelLabel, effortLabel\]/,'summary 仅含引擎、模型与深度');
  assert.match(modelInfoSource,/const compact = \[engineLabel, modelLabel\]/,'compact 仅含引擎与模型');
  assert.match(modelInfoSource,/const accountBadge = fixed && text\(account\) \? '锁定 · '/,
    '账号徽件独立返回且使用锁定文案');
  for (const [name,code] of [['10_shell_threads.js',shell],['60_composer_commands.js',composer],['90_events_init.js',events]]) {
    assert.match(code,/hooks: buildWaitRelayHooks\(\)/,name+' 的接力入口必须注入完整 hooks');
  }
  assert.match(shell,/hooks\.onTargetThreadUpdated\(target\)/,'横条保存/变更后应同步目标会话偏好');
}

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
assert.match(events,/relay\.openReminderSettingsModal\(\{ apiFetch, showToast, threadId: thread\.id \}\)/, '提醒设置应调用 openReminderSettingsModal 并传入当前会话');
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
assert.match(composer,/reasoning_effort: state\.selectedEffort \|\| '',/, 'draftConfig 必须携带思考深度');
assert.match(composer,/preferred_account_mode: state\.selectedAccountMode \|\| '',/, 'draftConfig 必须携带账号策略');
assert.match(composer,/preferred_account: state\.selectedAccountMode === 'fixed' \? \(state\.selectedAccount \|\| ''\) : '',/, 'draftConfig 仅在固定账号模式携带账号 ID');
assert.match(composer,/if \(!thread\) \{ opts\.draftConfig = wrRelayDraftConfig\(\); opts\.create_target = true; opts\.createTarget = true; \}/, '空白新对话必须附带 draftConfig 与 create_target 标记');
// onSaved 调用内存态同步辅助：60 内 wrApplyRelaySavedMemory 优走 91 的 applySavedRelayToState。
assert.match(composer,/function wrApplyRelaySavedMemory\(savedRelay, newThread, explicitTargetId\)/, '应实现接力保存内存态同步助手');
assert.match(composer,/function wrApplyReminderMemory\(threadId, pushWhenDone\)/, '应实现提醒切换内存态同步助手');
assert.match(composer,/relay\.applySavedRelayToState === 'function'/, '内存态同步必须优走 91 的 applySavedRelayToState');
assert.match(composer,/relay\.applyReminderToState === 'function'/, '提醒同步必须优走 91 的 applyReminderToState');
assert.match(composer,/wrApplyRelaySavedMemory\(savedRelay, newThread, ''\)/, '/relay 运行中场景 onSaved 同步内存态（explicitTargetId 传空串）');
assert.match(composer,/wrApplyRelaySavedMemory\(savedRelay, newThread, thread \? thread\.id : ''\)/, '/relay 空闲场景 onSaved 同步内存态');
assert.match(composer,/const prevActiveId = state\.activeThreadId != null \? String\(state\.activeThreadId\) : '';/, '同步内存前必须记录原活跃会话 ID');
assert.match(composer,/const currentUpdated = Boolean\(newThread && newThread\.id != null && prevActiveId && String\(newThread\.id\) === prevActiveId\);/, '仅 newThread.id 等于原活跃会话 ID 时视为原地更新');
assert.match(composer,/hooks\.onTargetThreadUpdated\(newThread\)/, '当前活跃会话保存后应同步目标模型与底栏');
assert.match(composer,/if \(newThread && newThread\.id != null && !currentUpdated\) void selectThread\(newThread\.id, true\);/, '仅新建不同会话时保持原有切入逻辑');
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

// 8. 动态契约：直接执行白名单源码中的合并函数，验证快照不会抹掉接力状态。
const live=read('50_live_sessions.js');
function functionSource(source,startMarker,endMarker){
  const start=source.indexOf(startMarker),end=source.indexOf(endMarker,start+startMarker.length);
  assert.ok(start>=0 && end>start,'应能定位源码片段：'+startMarker);
  return source.slice(start,end);
}
const mergeControl=functionSource(shell,'  function mergeThreadKeepingTurnControl(','  let authRetryTimer = null, authRetryUntil = 0;');
const applyQueueSource=functionSource(composer,'  function applyQueueThread(','  function settlePreviousTurn(');
const connectWsSource=functionSource(live,'  function connectThreadWs(','  function closePcSessionWs(');
const loadThreadSource=functionSource(live,'  async function loadThread(','  async function startFreshCanvas(');
const cleanIdSource=functionSource(relay,'  function cleanIdList(','  // 过长 ID');
const shortIdSource=functionSource(relay,'  function shortId(','  function clampInt(');
const buildSummarySource=functionSource(relay,'  function buildWaitingRelaySummary(','  // 在 state.threads 中按 id');
const findThreadSource=functionSource(relay,'  function findThreadById(','  // ===== 对外辅助 2');
const applySavedSource=functionSource(relay,'  function applySavedRelayToState(','  // ===== 对外辅助 3');
const eventWrapperSource=functionSource(events,'  const applyThreadEventBeforeMultiChat = applyThreadEvent;','  // 92/93/94 在本模块之后');

function queueHarness(){
  const state={threads:[],activeThreadId:'d1',activeThread:null};
  const context={state,renderThreads(){},renderQueueTray(){},syncComposerActions(){}};
  context.applyQueueThread=vm.runInNewContext('(()=>{'+mergeControl+applyQueueSource+'return applyQueueThread;})()',context);
  return {state,apply:context.applyQueueThread};
}
{
  const {state,apply}=queueHarness();
  state.threads=[{id:'d1',title:'下游',waiting_relay:{relay_id:'r1'},push_when_done:true}];
  state.activeThread=state.threads[0];
  apply({id:'d1',running:true,title:'新标题'});
  assert.equal(state.threads[0].waiting_relay.relay_id,'r1','缺 waiting_relay 的快照必须保留接力');
  assert.equal(state.activeThread.waiting_relay.relay_id,'r1','活动会话同样保留接力');
  assert.equal(state.activeThread.push_when_done,true,'缺 push_when_done 时保留开关');
  apply({id:'d1',waiting_relay:null,push_when_done:false});
  assert.equal(state.threads[0].waiting_relay,null,'显式 null 必须清除接力');
  assert.equal(state.activeThread.waiting_relay,null,'活动会话显式 null 必须生效');
  assert.equal(state.activeThread.push_when_done,false,'显式 false 必须清除推送开关');
  // 合并仍须保留同轮控制能力，不能退化为无条件覆盖。
  state.threads[0].active_turn_id=7;state.threads[0].supports_steer=true;
  apply({id:'d1',running:true,active_turn_id:null});
  assert.equal(state.activeThread.active_turn_id,7);
  assert.equal(state.activeThread.supports_steer,true);
}

async function testSnapshotAndLoadThread(){
  const {state,apply}=queueHarness();
  let socket;
  class FakeWebSocket{constructor(){socket=this;}}
  const context={
    state,WebSocket:FakeWebSocket,location:{protocol:'http:',host:'test'},
    validVersion:()=>false,reconnectOnClose(){},retryDelays:{threadWs:1000},
    connectThreadWs(){},syncCompactThread(){},resetHistory(){},mergeLiveMessages:(next)=>next,
    syncLiveThread:(update)=>apply(update),
    renderStream(){},syncControlsUI(){},scrollBottom(){},applyQueueThread:apply,
  };
  context.connectThreadWs=vm.runInNewContext('(()=>{'+connectWsSource+'return connectThreadWs;})()',context);
  state.threads=[{id:'d1',waiting_relay:{relay_id:'row'},push_when_done:true}];
  state.activeThread={id:'d1'};
  context.connectThreadWs('d1');
  await socket.onmessage({data:JSON.stringify({type:'snapshot',thread:{id:'d1',running:false},messages:[]})});
  assert.equal(state.activeThread.waiting_relay.relay_id,'row','WS 快照从侧栏行补齐接力');
  assert.equal(state.activeThread.push_when_done,true,'WS 快照从侧栏行补齐推送开关');
  state.activeThread.waiting_relay={relay_id:'active'};state.activeThread.push_when_done=false;
  await socket.onmessage({data:JSON.stringify({type:'snapshot',thread:{id:'d1',waiting_relay:null,push_when_done:false},messages:[]})});
  assert.equal(state.activeThread.waiting_relay,null,'WS 快照显式 null 仍清除');
  assert.equal(state.threads[0].waiting_relay,null,'侧栏行同步清除');

  const loadContext={
    state:{threads:[],activeThreadId:'d1',activeThread:null,messages:[],uiPrefs:{},pendingNewThreads:new Map()},
    navigation:0,renderedPath:'',renderedVersion:undefined,
    visiblePage:()=>false,markThreadRead(){},beginSelection:()=>0,
    conversationData:async()=>({unchanged:true}),detailCache:new Map(),
    confirmThreadSubagentOverride(){},overlayThreadChoice(){},
    mergeThreadKeepingTurnControl:(prev,next)=>({...prev,...next}),mergeLiveMessages:(next)=>next,
    resetHistory(){},restoreComposerChoice(){},finishConversationView(){},
    updateHistoryLocation(){},rememberOpen(){},connectThreadWs(){},syncCompactThread(){},
  };
  const load=vm.runInNewContext('(()=>{'+loadThreadSource+'return loadThread;})()',loadContext);
  const oldThread={id:'d1',waiting_relay:{relay_id:'old'},push_when_done:false};
  loadContext.detailCache.set('/api/threads/d1',{thread:{...oldThread},messages:[]});
  loadContext.state.threads=[{id:'d1',waiting_relay:{relay_id:'new'},push_when_done:true}];
  await load('d1',false);
  assert.equal(loadContext.state.activeThread.waiting_relay.relay_id,'new','unchanged 缓存必须采用侧栏较新的接力');
  assert.equal(loadContext.state.activeThread.push_when_done,true,'unchanged 缓存必须采用侧栏较新的推送开关');
  // 网络详情缺字段时保留侧栏值；显式 null/false 则允许清除。
  loadContext.conversationData=async()=>({unchanged:false,thread:{id:'d1'},messages:[]});
  await load('d1',false);
  assert.equal(loadContext.state.activeThread.waiting_relay.relay_id,'new','非 unchanged 缺字段同样保留');
  loadContext.conversationData=async()=>({unchanged:false,thread:{id:'d1',waiting_relay:null,push_when_done:false},messages:[]});
  await load('d1',false);
  assert.equal(loadContext.state.activeThread.waiting_relay,null,'网络详情显式 null 必须清除');
  assert.equal(loadContext.state.threads[0].push_when_done,false,'网络详情显式 false 必须同步侧栏');
}

function eventHarness(withHelper=true){
  const state={threads:[{id:'d1',waiting_relay:{
    relay_id:'r1',watch_thread_ids:['u1'],watch_titles:['旧标题'],completed_ids:['u1'],failed_ids:[],
    prompt_preview:'旧指令',trigger_on:'done',
  }}],activeThreadId:'d1'};
  state.activeThread=state.threads[0];
  let refreshes=0;
  const waitRelay={buildWaitingRelaySummary:null,applySavedRelayToState:null};
  const context={
    state,window:{TailAIWaitRelay:withHelper?waitRelay:null,MultiChatBoard:null},
    applyThreadEvent(){},renderThreads(){refreshes+=1;},syncControlsUI(){refreshes+=1;},
  };
  vm.runInNewContext('(()=>{'+cleanIdSource+shortIdSource+buildSummarySource+findThreadSource+applySavedSource+
    'window.TailAIWaitRelay={buildWaitingRelaySummary,applySavedRelayToState};'+eventWrapperSource+
    'return applyThreadEvent;})()',context);
  return {state,apply:context.applyThreadEvent,getRefreshes:()=>refreshes};
}
{
  const {state,apply}=eventHarness();
  apply({type:'relay_updated',relays:[{id:'r1',target_thread_id:'d1',status:'waiting',completed_ids:[]}]});
  assert.equal(state.activeThread.waiting_relay.relay_id,'r1','增量进度须对齐原 relay_id');
  assert.deepEqual(Array.from(state.activeThread.waiting_relay.watch_thread_ids),['u1'],'增量载荷保留上游清单');
  assert.deepEqual(Array.from(state.activeThread.waiting_relay.completed_ids),[],'上游重跑时完成进度须可回退');
  assert.equal(state.activeThread.waiting_relay.prompt_preview,'旧指令','增量载荷保留指令预览');
  apply({type:'relay_updated',relay:{relay_id:'r1',thread_id:'d1',status:'blocked',watch_thread_ids:['u1','u2'],watch_titles:['甲','乙'],completed_ids:['u1'],failed_ids:['u2'],prompt_preview:'新指令'}});
  assert.deepEqual(Array.from(state.activeThread.waiting_relay.watch_thread_ids),['u1','u2'],'完整载荷覆盖上游清单');
  assert.equal(state.activeThread.waiting_relay.status,'blocked');
  assert.equal(state.activeThread.waiting_relay.watch_titles[1],'乙');
  assert.equal(state.activeThread.waiting_relay.prompt_preview,'新指令');
  apply({type:'relay_updated',detail:{relay:{id:'r1',target_thread_id:'d1',status:'triggered'}}});
  assert.equal(state.threads[0].waiting_relay,null,'终态清除侧栏接力');
  assert.equal(state.activeThread.waiting_relay,null,'终态清除活动接力');

  const fallback=eventHarness(false);
  fallback.apply({type:'relay_updated',relay:{id:'r1',target_thread_id:'d1',status:'failed'}});
  assert.equal(fallback.state.activeThread.waiting_relay,null,'模块未挂载时终态兜底清理');

  const refresh=eventHarness();
  refresh.state.activeThread.waiting_relay.watch_thread_ids=['u1'];
  const before=refresh.getRefreshes();
  refresh.apply({type:'events_snapshot',threads:[{id:'other'}]});
  assert.equal(refresh.getRefreshes(),before,'无关会话快照不强制刷新接力');
  refresh.apply({type:'events_snapshot',threads:[{id:'u1',running:true}]});
  assert.ok(refresh.getRefreshes()>before,'接力上游快照须立即刷新横条');
}
testSnapshotAndLoadThread().then(()=>{
  console.log('等待接力薄挂载契约通过：停靠宿主 #waitRelayTray、侧栏徽标、接力状态合并/快照保留/实时运行态优先级、事件载荷兼容与全局转发均已就位');
}).catch((error)=>{console.error(error);process.exitCode=1;});
