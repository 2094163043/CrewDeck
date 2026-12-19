'use strict';
// 视频附件专项：主输入框 200 MiB 边界、FormData 原始 File、发送前胶囊与气泡原生 video 渲染。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const MiB = 1024 * 1024;
const modules = ['00_state_markdown', '10_shell_threads', '20_messages_modes', '30_usage_analytics',
  '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap',
  '80_cowork_preview_board', '81_cowork_mcp_cli_cron', '82_native_client_bridge', '83_im_channels',
  '84_ux_palette_undo', '85_diff_annotations', '86_multi_chat_board', '87_plugins_center', '90_events_init'];
const source = "(() => {\n'use strict';\n" + modules
  .map(name => fs.readFileSync(path.join(root, 'static/src', name + '.js'), 'utf8')).join('') +
  `\nreturn {state, queueFiles, submitComposer, currentFiles:()=>files,
    setEncoder:(fn)=>{encodeFile=fn;}, renderMessageAttachments};})();`;
const tick = () => new Promise(resolve => setImmediate(resolve));

class TestFormData {
  constructor(){this.entries=[];}
  append(name,value,filename){this.entries.push({name,value,filename});}
  get(name){return this.entries.find(item=>item.name===name)?.value ?? null;}
  getAll(name){return this.entries.filter(item=>item.name===name).map(item=>item.value);}
}

function element(tag = 'div') {
  const classes = new Set(), attrs = new Map(), children = [];
  const node = {
    tagName:String(tag).toUpperCase(), nodeName:String(tag).toUpperCase(), nodeType:1,
    children, childNodes:children, value:'', style:{}, dataset:{}, hidden:false, disabled:false,
    textContent:'', innerHTML:'', title:'', src:'', preload:'', playsInline:false, muted:false,
    classList:{
      add:(...names)=>names.forEach(name=>classes.add(name)),
      remove:(...names)=>names.forEach(name=>classes.delete(name)),
      contains:name=>classes.has(name),
      toggle(name,force){const on=force===undefined?!classes.has(name):Boolean(force);on?classes.add(name):classes.delete(name);return on;},
    },
    setAttribute(name,value){attrs.set(name,String(value));if(name==='class')String(value).split(/\s+/).filter(Boolean).forEach(x=>classes.add(x));},
    getAttribute(name){return attrs.get(name) ?? null;},
    hasAttribute(name){return attrs.has(name);},
    removeAttribute(name){attrs.delete(name);},
    append(...items){children.push(...items);return node;},
    appendChild(item){children.push(item);return item;},
    prepend(...items){children.unshift(...items);return node;},
    replaceChildren(...items){children.splice(0,children.length,...items);return node;},
    remove(){},
    addEventListener(){}, focus(){}, scrollIntoView(){},
    getBoundingClientRect:()=>({top:0,bottom:0,left:0,right:0,width:0,height:0}),
    querySelectorAll(selector){
      const wanted=String(selector).split(',').map(s=>s.trim()).filter(Boolean),found=[];
      const walk=current=>{for(const child of current.children||[]){if(wanted.some(sel=>{
        if(sel.startsWith('.'))return child.classList?.contains(sel.slice(1));
        return child.tagName===sel.toUpperCase();
      }))found.push(child);walk(child);}};
      walk(node);return found;
    },
    querySelector(selector){return this.querySelectorAll(selector)[0]||null;},
  };
  Object.defineProperty(node,'className',{configurable:true,get(){return [...classes].join(' ');},set(value){classes.clear();String(value||'').split(/\s+/).filter(Boolean).forEach(name=>classes.add(name));}});
  return node;
}

function descendants(node, className) {
  const found=[];
  const walk=current=>{for(const child of current.children||[]){if(child.classList?.contains(className))found.push(child);walk(child);}};
  walk(node);return found;
}

function boot() {
  const nodes=new Map(), requests=[], toasts=[], renders=[];
  const getElement=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id);};
  const ctx={
    __apiFetch:async()=>{throw new Error('未配置测试响应');},
    __requests:requests,__toasts:toasts,__renders:renders,
    crypto:require('node:crypto'),console,setTimeout,clearTimeout,setImmediate,queueMicrotask:()=>{},AbortController,
    requestAnimationFrame:fn=>setTimeout(fn,0),
    performance:{now:()=>123},innerWidth:1280,innerHeight:800,
    navigator:{},window:{getSelection:()=>null,addEventListener(){},matchMedia:()=>({matches:false})},Node:{ELEMENT_NODE:1,TEXT_NODE:3},
    location:{protocol:'https:',host:'example.test'},
    localStorage:{getItem:()=>null,setItem(){}},sessionStorage:{getItem:()=>null,setItem(){}},
    URL:{createObjectURL:()=> 'blob:video-'+(nodes.size+requests.length+1),revokeObjectURL(){}},
    FormData:TestFormData,
    FileReader:class{readAsDataURL(){throw new Error('视频附件不得走 Base64/FileReader');}},
    WebSocket:class{constructor(url){this.url=url;this.readyState=1;}close(){this.readyState=3;}},
    document:{hidden:false,visibilityState:'visible',head:element('head'),body:element('body'),addEventListener(){},
      getElementById:getElement,querySelector:()=>null,querySelectorAll:()=>[],createElement:tag=>element(tag)},
  };
  const apiFetch=(url,options={})=>{
    const form=options.body instanceof TestFormData?options.body:null;
    const body=form?JSON.parse(form.get('payload')):(options.body?JSON.parse(options.body):null);
    requests.push({url,options,body,form});
    if(url==='/api/ui-prefs')return Promise.resolve({ui_prefs:{}});
    return ctx.__apiFetch(url,options);
  };
  ctx.__wrapApiFetch=apiFetch;
  const setup=`
    apiFetch=__wrapApiFetch;
    rememberModelChoice=storeDraft=hideSlashMenu=renderContextAlertBanner=syncControlsUI=updateHistoryLocation=migrateDraftSubagentOverride=()=>{};
    renderThreads=renderQuoteTray=scrollBottom=showToast=(text)=>__toasts.push(text);
    syncComposerActions=syncComposerStashControls=renderQueueTray=()=>{};
    renderStream=()=>__renders.push(state.messages.length);
    scheduleTurn=()=>{};renderMarkdown=(text)=>text;enhanceRichContent=()=>{};
    connectThreadWs=closePcSessionWs=stopIdleDetail=invalidateThreadDetailAfterSend=bindPair=()=>{};
  `;
  const runtime=vm.runInNewContext(source.replace('  init();',setup),ctx);
  Object.assign(ctx,runtime);
  ctx.state.activeThreadId='t1';
  ctx.state.activeThread={id:'t1',running:false};
  ctx.state.messages=[];
  ctx.nodes=nodes;ctx.getElement=getElement;ctx.toasts=toasts;ctx.renders=renders;ctx.requests=requests;
  return ctx;
}

function prepare(ctx) {
  ctx.state.activeThreadId='t1';ctx.state.activeThread={id:'t1',running:false};ctx.state.messages=[];
  ctx.getElement('promptInput').value='请分析这段视频';
}

function testVideoQueueLimit() {
  const ctx=boot(),mp4={name:'演示.mp4',type:'video/mp4',size:100*MiB},mov={name:'拍摄.mov',type:'video/quicktime',size:100*MiB};
  ctx.queueFiles([mp4,mov]);
  assert.equal(ctx.currentFiles().length,2,'video/mp4 与 video/quicktime 合计恰好 200 MiB 应入队');
  assert.equal(ctx.currentFiles()[0],mp4);assert.equal(ctx.currentFiles()[1],mov);
  assert.equal(ctx.toasts.some(text=>text.includes('合计不超过 200 MiB')),false,'恰好 200 MiB 不应提示超限');

  const rejected=boot(),large={name:'超限.mov',type:'video/quicktime',size:200*MiB+1};
  rejected.queueFiles([large]);
  assert.equal(rejected.currentFiles().length,0,'超过 200 MiB 的视频不得入队');
  assert.equal(rejected.toasts.at(-1),'每条消息最多 8 个附件，合计不超过 200 MiB');
}

async function testVideoSendUsesFormData() {
  const ctx=boot();prepare(ctx);
  const mp4={name:'演示.mp4',type:'video/mp4',size:2*MiB},mov={name:'拍摄.mov',type:'video/quicktime',size:3*MiB};
  let encodeCalls=0;ctx.setEncoder(()=>{encodeCalls++;throw new Error('不得编码视频');});
  ctx.queueFiles([mp4,mov]);
  ctx.__apiFetch=async()=>({thread:{id:'t1',running:true},user_message:{id:1,role:'user'},assistant_message:{id:2,role:'assistant',status:'streaming'}});
  assert.equal(await ctx.submitComposer(),true);
  await tick();
  assert.equal(ctx.requests.length,1);
  const request=ctx.requests[0];
  assert.equal(request.url,'/api/threads/t1/send-with-files');
  assert.ok(request.form instanceof TestFormData,'视频发送必须使用 FormData multipart');
  assert.equal(request.body.text,'请分析这段视频');
  assert.equal(request.body.attachments,undefined,'payload 不得包含 Base64 attachments');
  assert.deepEqual(request.form.getAll('files'),[mp4,mov],'files 字段必须保留原始 File 对象与顺序');
  assert.equal(request.form.getAll('files')[0],mp4);
  assert.equal(request.form.getAll('files')[1],mov);
  assert.equal(encodeCalls,0,'发送视频不得调用 Base64 编码器');
}

function testVideoComposerPreview() {
  const ctx=boot();
  const mp4={name:'演示.mp4',type:'video/mp4',size:12*MiB},mov={name:'拍摄.mov',type:'video/quicktime',size:8*MiB};
  ctx.queueFiles([mp4,mov]);
  const list=ctx.getElement('attachmentList');
  assert.equal(list.children.length,2,'发送前预览条应为两个视频胶囊');
  for(const [index,file] of [mp4,mov].entries()){
    const button=list.children[index];
    assert.equal(button.classList.contains('attachment-file'),true);
    assert.match(button.title,new RegExp(file.name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
    assert.match(button.title,/(?:MB|GB)/,'胶囊标题应展示视频体积');
    const video=descendants(button,'attachment-video-preview')[0];
    assert.ok(video,'视频胶囊必须包含 video 预览');
    assert.equal(video.muted,true);assert.equal(video.playsInline,true);assert.equal(video.preload,'metadata');
    assert.equal(descendants(button,'attachment-video-badge')[0]?.textContent,'▶ 视频');
    assert.equal(descendants(button,'attachment-name')[0]?.textContent,file.name);
    assert.match(descendants(button,'attachment-size')[0]?.textContent||'',/(?:MB|GB)/,'胶囊必须展示可视化体积');
  }
}

function testMessageVideoCard() {
  const ctx=boot();
  const html=ctx.renderMessageAttachments([{name:'我的视频.mov',rel_path:'.tailai_uploads/private/我的视频.mov',mime:'video/quicktime',is_video:true,size:5*MiB}],{threadId:'t1'});
  assert.match(html,/<video[^>]*class="attach-video-player"[^>]*controls[^>]*playsinline[^>]*preload="metadata"/);
  assert.match(html,/title="我的视频\.mov"/,'文件名应作为 title 展示');
  assert.match(html,/<span class="attach-video-size">5\.0 MB<\/span>/,'气泡应展示视频体积');
  assert.match(html,/class="attach-video-download"[^>]*href="\/api\/threads\/t1\/uploads\//,'视频卡片应提供下载链接');
  assert.match(html,/download="我的视频\.mov"/);
  const visibleText=html.replace(/<[^>]*>/g,' ');
  assert.equal(visibleText.includes('.tailai_uploads'),false,'气泡可见文案不得泄露上传目录路径');
  assert.equal(visibleText.includes('private'),false,'气泡可见文案不得泄露目录名');
}

(async()=>{
  testVideoQueueLimit();
  await testVideoSendUsesFormData();
  testVideoComposerPreview();
  testMessageVideoCard();
  console.log('视频附件专项通过：200 MiB 边界、FormData 原始 File、预览胶囊与原生 video 气泡');
})().catch(error=>{console.error(error);process.exitCode=1;});
