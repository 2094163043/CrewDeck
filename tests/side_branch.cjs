'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const nodes={},requests=[],sockets=[];
function node(id){return nodes[id]??={value:'',scrollHeight:0,scrollTop:0,clientHeight:0,focus(){},addEventListener(){},replaceChildren(){this.innerHTML='';},querySelector(){return null;}};}
const ctx={navigator:{},window:{},document:{getElementById:node},localStorage:{getItem:()=>null},location:{protocol:'https:',host:'test'},clearTimeout,
  WebSocket:class{constructor(url){this.url=url;sockets.push(this);}close(){}},async request(url,opt){requests.push([url,opt]);return {user_message:{id:5,role:'user',content:'追问'},assistant_message:{id:6,role:'assistant',status:'streaming'}};}};
vm.runInNewContext(fs.readFileSync(require.resolve('../static/app.js'),'utf8').replace('  init();',
  'renderThreads=()=>{};apiFetch=request;Object.assign(globalThis,{state,openBranch,closeBranch,bindBranch,renderCard});'),ctx);
(async()=>{
  const parent={id:'main',parent_thread_id:null},child={id:'child',parent_thread_id:'main',title:'侧聊',preferred_engine:'codex',permission_mode:'plan'};
  Object.assign(ctx.state,{activeThreadId:'main',activeThread:parent,messages:[]});ctx.bindBranch();
  assert.match(ctx.renderCard({role:'user',id:7,content:'原文'},0),/data-fork="7"/);
  assert.doesNotMatch(ctx.renderCard({role:'assistant',id:8,status:'streaming'},0),/data-fork=/);
  node('promptInput').value='主线草稿';ctx.openBranch(child);
  const old=sockets.at(-1);assert.match(old.url,/\/child\?page=1$/);
  const snapshot=s=>s.onmessage({data:JSON.stringify({type:'snapshot',thread:child,messages:[{id:4,role:'user',inherited:1,content:'<继承>'}]})});snapshot(old);
  assert.match(node('branchLog').innerHTML,/&lt;继承&gt;/);
  node('branchInput').value='追问';await node('branchForm').onsubmit({preventDefault(){}});
  assert.equal(requests[0][0],'/api/threads/child/send');assert.equal(JSON.parse(requests[0][1].body).permission_mode,'plan');
  node('branchInput').value='分支草稿';ctx.closeBranch();assert.equal(node('branchPane').hidden,true);
  ctx.openBranch({...child,id:'other'});snapshot(old);assert.equal(node('branchSend').disabled,true);
  ctx.openBranch(child);assert.equal(node('branchInput').value,'分支草稿');assert.equal(node('promptInput').value,'主线草稿');
  assert.equal(ctx.state.activeThreadId,'main');assert.equal(ctx.state.messages.length,0);
})().catch(e=>{console.error(e);process.exitCode=1;});
