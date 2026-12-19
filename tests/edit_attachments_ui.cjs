'use strict';
const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const read=name=>fs.readFileSync(require.resolve('../static/'+name),'utf8');
const nodes=new Map(),calls=[],toasts=[],renders=[];let response={thread:{}};
function node(id){
  if(!nodes.has(id)){
    const classes=new Set();nodes.set(id,{id,classes,hidden:true,events:{},style:{},dataset:{},value:'',
      classList:{toggle:(name,on)=>on?classes.add(name):classes.delete(name),add:name=>classes.add(name),remove:name=>classes.delete(name),contains:name=>classes.has(name)},
      setAttribute(name,value){this[name]=value;},removeAttribute(name){delete this[name];},addEventListener(type,fn){this.events[type]=fn;},focus(){},getBoundingClientRect:()=>({left:80,top:420})});
  }
  return nodes.get(id);
}
class TestFormData {
  constructor(){this.entries=[];}
  append(name,value,filename){this.entries.push({name,value,filename});}
  get(name){return this.entries.find(item=>item.name===name)?.value ?? null;}
  getAll(name){return this.entries.filter(item=>item.name===name).map(item=>item.value);}
}
const env={renders,FormData:TestFormData,document:Object.assign(node('document'),{getElementById:node}),window:node('window'),navigator:{},localStorage:{getItem:()=>null},
  innerWidth:900,innerHeight:700,queueMicrotask(){},requestAnimationFrame(){},request:async(url,opts)=>{calls.push([url,opts]);if(response instanceof Error)throw response;return response;},toast:text=>toasts.push(text),compact:()=>{}};
const source70=read('src/70_pty_bootstrap.js'),bundled=read('app.js');
const start=bundled.indexOf('  // 文件还原仅适用于'),end=bundled.indexOf('  let pointerKind=',start);
const sourceStart=source70.indexOf('  // 文件还原仅适用于'),sourceEnd=source70.indexOf('  let pointerKind=',sourceStart);
assert.ok(start>=0&&end>start&&sourceStart>=0&&sourceEnd>sourceStart,'编辑重发源码边界应存在');
const testedScript=(bundled.slice(0,start)+source70.slice(sourceStart,sourceEnd)+bundled.slice(end)).replace('  init();',`apiFetch=request;showToast=toast;compactFromComposer=compact;storeDraft=()=>{};
  redrawAgyQuota=openSheet=scrollBottom=connectThreadWs=()=>{};
  renderStream=()=>renders.push(JSON.parse(JSON.stringify(state.messages)));
  waitingPair=text=>[{role:'user',content:text},{role:'assistant'}];
  Object.assign(globalThis,{state,restoreOption,replay});`);
vm.runInNewContext(testedScript,env);
const {state}=env;
// VM 中构造的对象原型与宿主不同，断言前统一转回宿主 JSON 结构。
const plain=value=>JSON.parse(JSON.stringify(value));
function resetEditState(){
  Object.assign(state,{activeThreadId:'tid',messages:[{role:'user',id:'u',content:'原正文',attachments:[{name:'old.txt',rel_path:'old.txt',is_image:false}]},{role:'assistant',id:'a'}],sending:false,loadingConversation:false,activeThread:{workspace_is_git:true}});
  calls.length=0;toasts.length=0;renders.length=0;response={thread:{}};node('promptInput').value='';
}
async function replayAttachments(){
  resetEditState();
  const optimistic=[{name:'old.txt',rel_path:'old.txt',is_image:false},{name:'new.txt',is_image:false,preview:''}];
  const file={name:'new.txt',size:3,type:'text/plain'};
  await env.replay(0,'编辑后',{restoreWorkspace:true,attachmentsEdited:true,keepAttachments:['old.txt'],newAttachments:[file],optimisticAttachments:optimistic});
  assert.equal(calls.length,1);
  const [url,opts]=calls[0];assert.equal(url,'/api/threads/tid/messages/u/edit');
  assert.ok(opts.body instanceof TestFormData,'新增附件必须使用 FormData multipart');
  const body=JSON.parse(opts.body.get('payload'));
  assert.equal(body.content,'编辑后');assert.equal(body.restore_workspace,true);
  assert.deepEqual(body.keep_attachments,['old.txt']);assert.deepEqual(body.new_attachments,[]);
  assert.deepEqual(opts.body.getAll('files'),[file],'FormData 必须携带原始 File，不得 Base64 编码');
  assert.deepEqual(plain(renders[0][0].attachments),optimistic);assert.equal(renders[0][0].content,'编辑后');
}
async function attachmentOnly(){
  resetEditState();
  const optimistic=[{name:'only.png',rel_path:'only.png',is_image:true}];
  await env.replay(0,'  \n ',{attachmentsEdited:true,keepAttachments:['only.png'],newAttachments:[],optimisticAttachments:optimistic});
  assert.equal(calls.length,1,'纯附件编辑不应被空正文校验拦截');
  const body=JSON.parse(calls[0][1].body);assert.equal(body.content,'  \n ');assert.deepEqual(body.keep_attachments,['only.png']);assert.deepEqual(body.new_attachments,[]);
  assert.equal(renders[0][0].content,'请查看附件。');assert.deepEqual(plain(renders[0][0].attachments),optimistic);
}
async function emptyBlocked(){
  resetEditState();
  await env.replay(0,' \n ',{attachmentsEdited:true,keepAttachments:[],newAttachments:[]});
  assert.equal(calls.length,0,'正文和附件均为空时不得发起编辑请求');assert.equal(renders.length,0);
}
async function rawFileAttachment(){
  resetEditState();
  // FileReader 不可调用：新增文件必须原样进入 FormData，不能先读成 Base64。
  env.FileReader=class{readAsDataURL(){throw new Error('不得预编码附件');}};
  const file={name:'video.mp4',size:3,type:'video/mp4'};
  await env.replay(0,'',{attachmentsEdited:true,keepAttachments:[],newAttachments:[file]});
  assert.equal(calls.length,1);
  const opts=calls[0][1];assert.ok(opts.body instanceof TestFormData);
  const body=JSON.parse(opts.body.get('payload'));
  assert.deepEqual(body.new_attachments,[]);assert.deepEqual(opts.body.getAll('files'),[file]);
}
async function rollback(){
  resetEditState();const original=JSON.parse(JSON.stringify(state.messages));response=new Error('编辑重发失败');
  await env.replay(0,'新正文',{attachmentsEdited:true,keepAttachments:['old.txt'],newAttachments:[]});
  assert.deepEqual(plain(state.messages),original);assert.equal(toasts.at(-1),'编辑重发失败');
}
function sourceContracts(){
  const htmlTrue=env.restoreOption(true,{isGit:true}),htmlLegacy=env.restoreOption(false);
  assert.match(htmlTrue,/同时还原工作区文件/);assert.match(htmlTrue,/发送前/);assert.match(htmlLegacy,/disabled/);
  assert.equal(env.restoreOption(false,{isGit:false}),'');assert.equal(env.restoreOption(true,{isGit:false}),'');
  for(const pattern of [
    /Array\.isArray\(msg\.attachments\)\?msg\.attachments\.slice\(\):\[\]/,
    /inline-edit-attachments/,/\/uploads\/\$\{encodeURI\(item\.rel_path/,
    /URL\.createObjectURL\(file\)/,/URL\.revokeObjectURL\(item\.previewUrl\)/,
    /data-inline-remove/,/added\.splice\(position,1\)/,/kept\.splice\(position,1\)/,
    /type="file" multiple hidden/,/data-inline-add-attachment/,
    /icon\.innerHTML=ICONS\.paperclip/,/iconSvg\.setAttribute\('stroke','currentColor'\)/,
    /title="也可将文件直接拖入编辑框"/,
    /clipboardData\?\.files/,/addEventListener\('paste'/,
    /addEventListener\('dragover'/,/addEventListener\('dragleave'/,/addEventListener\('drop'/,
    /is-drag-over/,/kept\.length\+added\.length\+files\.length>inlineAttachmentMaxCount/,/>inlineAttachmentMaxBytes/,
    /inlineEditRequestBody\(payload,uploadFiles\)/,/form\.append\('payload',JSON\.stringify\(payload\)\)/,/form\.append\('files',file,file\.name\|\|'attachment'\)/,
    /消息和附件不能同时为空/,/isConversationRunning/,/last_status==='running'/,
    /确认中断并重发/,/setTimeout\(resetConfirm,4000\)/,
    /restoreOption\(msg\.can_restore_workspace,\{isGit:state\.activeThread\?\.workspace_is_git\}\)/,
    /keepAttachments:kept\.map/,/newAttachments:added\.map\(item=>item\.file\)/,/optimisticAttachments:/,
  ])assert.match(source70,pattern,'缺少交互源码契约：'+pattern);
  assert.doesNotMatch(source70,/window\.confirm\s*\(/,'运行中确认不得使用原生对话框');
  assert.doesNotMatch(source70,/📎/,'行内附件图标不得依赖 Emoji 字体');
  const css=read('app.css');
  for(const selector of ['.inline-edit-attachments','.inline-edit-chip','.inline-edit-thumb','.inline-edit-remove','.inline-edit-actions','.inline-editor.is-drag-over','.is-confirm-replay'])assert.ok(css.includes(selector),'缺少附件编辑样式：'+selector);
}
(async()=>{sourceContracts();await replayAttachments();await attachmentOnly();await emptyBlocked();await rawFileAttachment();await rollback();console.log('内联编辑附件、纯附件重发、FormData 原始文件、回滚与源码契约专项通过');})().catch(error=>{console.error(error);process.exitCode=1;});
