const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../static/app.js'),'utf8');
const classes=new Set(), nodes={contextChipBtn:{classList:{toggle:(name,on)=>on?classes.add(name):classes.delete(name)}},contextChipText:{},ctxRingArc:{setAttribute(name,value){this[name]=value;}}};
const env = {navigator:{},window:{},localStorage:{getItem:()=>null},document:{getElementById:id=>nodes[id]}};
vm.runInNewContext(source.replace('  init();','  Object.assign(globalThis,{state,computeActiveContextStats,renderContextChip,fmtTokens,fmtWindowTokens,estCharsToTokens,openContextBreakdownSheet,setSheet:fn=>openSheet=fn});'), env);
const {state,computeActiveContextStats,renderContextChip,fmtTokens,fmtWindowTokens} = env;
state.contextWindows = {defaults:{codex:272000},fallback:200000,models:{custom_1:{A:{tokens:24000,source:'reported'},B:{tokens:16000,source:'configured'}}}};
const legacy = [{role:'assistant',engine:'custom_1',context_window:9000,input_tokens:100,output_tokens:20}];
for(const [engine,model,limit,label] of [['custom_1','A',24000,'运行时上报'],['custom_1','B',16000,'模型配置'],['custom_2','A',0,'窗口上限未知'],['codex','',0,'窗口上限未知']]) {
  Object.assign(state,{selectedEngine:engine,selectedModel:model});
  const result=computeActiveContextStats(legacy);
  assert.equal(result.ctxLimit,limit);assert.equal(result.win.label,label);assert.equal(result.win.approx,false);assert.equal(result.win.known,!!limit);assert.equal(result.pct,limit?120*100/limit:null);
}
assert.deepEqual([272000,200000,960000,1000000,128000,1048576].map(fmtWindowTokens),['272k','200k','960k','1M','128k','1.05M']);
// 十亿(B) / 万亿(T) 单位换算
assert.equal(fmtTokens(2313020000),'2.31B');
assert.equal(fmtTokens(1494150000),'1.49B');
assert.equal(fmtTokens(1000000000),'1.00B');
assert.equal(fmtTokens(1500000000000),'1.50T');
assert.equal(fmtTokens(587460000),'587.46M');
assert.equal(fmtWindowTokens(1000000000),'1B');
assert.equal(fmtWindowTokens(2310000000),'2.31B');
assert.equal(fmtWindowTokens(1500000000000),'1.5T');
state.selectedEngine='custom_1'; state.selectedModel='C';
state.contextWindows.models.custom_1.C={tokens:272000,source:'catalog'};
const metrics={input_tokens:400000,output_tokens:30000,api_steps:[{input_tokens:95000},{input_tokens:42000,output_tokens:500},{input_tokens:0,output_tokens:111}]};
state.messages=[{...legacy[0],stage_metrics:metrics}];
const stats=()=>computeActiveContextStats();
assert.equal(stats().activeUsed,42500); assert.equal(stats().win.label,'模型目录');
assert.equal(computeActiveContextStats([...state.messages,{role:'user',content:'继续'}]).activeUsed,42500+env.estCharsToTokens('继续'));
renderContextChip(stats()); assert.equal(nodes.contextChipText.textContent,'42.5k / 272k · 16%');
for(const [pct,level] of [[0.5,''],[70,'warn'],[84.9,'warn'],[85,'danger'],[120,'danger']]) {
  renderContextChip({...stats(),pct});assert.deepEqual([...classes],level?['is-ctx-'+level]:[]);
  if(pct===0.5) assert.match(nodes.contextChipText.textContent,/<1%$/);
  if(pct===120) {assert.equal(nodes.ctxRingArc['stroke-dasharray'],'40.8 41');assert.match(nodes.contextChipBtn.title,/\/compact/);}
}
async function checkSheet(){
  let html; env.setSheet((title,body)=>{html=body;});
  await env.openContextBreakdownSheet(); assert.match(html,/42\.5k \/ 272k · 模型目录/);assert.match(html,/15\.6%/);
  state.selectedModel='missing';renderContextChip(stats());assert.equal(stats().pct,null);
  assert.equal(nodes.contextChipText.textContent,'42.5k');assert.equal(classes.size,0);assert.equal(nodes.ctxRingArc['stroke-dasharray'],'0 41');
  assert.match(nodes.contextChipBtn.title,/42\.5k（窗口上限未知）/);assert.doesNotMatch(nodes.contextChipBtn.title,/%|compact/);
  await env.openContextBreakdownSheet(); assert.match(html,/42\.5k · 窗口上限未知/);assert.match(html,/>未知</);
  metrics.api_steps=[{input_tokens:0}];assert.equal(stats().activeUsed,430000);
  assert.equal(computeActiveContextStats([{role:'user',content:'继续'}]).activeUsed,env.estCharsToTokens('继续'));
}
checkSheet().catch(error=>{console.error(error);process.exitCode=1;});
