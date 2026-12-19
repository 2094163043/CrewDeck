"""滚动位置与焦点保持专项回归。

每个用例均由 pytest 启动短生命周期 Node，执行从前端源码提取的真实函数；
共享轻量 DOM 替身在 innerHTML/replaceChildren 时模拟浏览器重建并清零 scrollTop。
不启浏览器、不访问网络，subprocess 统一超时并等待回收，无临时文件或后台进程。
"""
from pathlib import Path
import json
import re
import subprocess

import pytest

ROOT = Path(__file__).resolve().parents[1]
NODE = ROOT / ".node24/bin/node"


def source_block(filename, marker, indent="  "):
    """按同级结束缩进提取真实函数/箭头函数，避免仅做源码 grep。"""
    text = (ROOT / filename).read_text(encoding="utf-8")
    start = text.index(marker)
    match = re.search(r"\n" + re.escape(indent) + r"\};?", text[start:])
    if not match:
        raise AssertionError(f"未找到 {filename} {marker} 的同级结束符")
    end = start + match.end()
    return text[start:end]


def functions(filename, *markers):
    return "\n".join(source_block(filename, marker) for marker in markers)


def run_js(script):
    proc = subprocess.run(
        [str(NODE), "-"], cwd=ROOT, text=True, input=script,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=12,
    )
    assert proc.returncode == 0, proc.stderr or proc.stdout
    return json.loads(proc.stdout.strip().splitlines()[-1])


DOM = r"""
const assert = require('assert');
class ClassList {
  constructor(node){this.node=node;}
  get values(){return new Set(this.node.className.split(/\s+/).filter(Boolean));}
  add(...xs){const s=this.values;xs.forEach(x=>s.add(x));this.node.className=[...s].join(' ');}
  remove(...xs){const s=this.values;xs.forEach(x=>s.delete(x));this.node.className=[...s].join(' ');}
  contains(x){return this.values.has(x);}
  toggle(x,on){if(on===undefined)on=!this.contains(x);on?this.add(x):this.remove(x);return on;}
}
const VOID=new Set(['input','img','br','hr','meta','link','source','area','base','col','embed','param','track','wbr']);
class El {
  constructor(tag='div',id='',cls='',text=''){
    this.tagName=tag.toUpperCase();this.attrs={};this.dataset={};this.children=[];this.parentNode=null;
    this.id=id;this.className=cls;this.textContent=text;this.style={};this.scrollTop=0;
    this.scrollHeight=1000;this.clientHeight=300;this.hidden=false;this.open=false;this.value='';
    this.checked=false;this.disabled=false;this.listeners={};this.focusCalls=[];this.classList=new ClassList(this);
    if(id)this.attrs.id=String(id);
    if(cls)this.attrs.class=String(cls);
  }
  get attributes(){return this.attrs;}
  setAttribute(k,v){
    this.attrs[k]=String(v);
    if(k==='id')this.id=String(v);
    else if(k==='class')this.className=String(v);
    else if(k==='name')this.name=String(v);
    else if(k==='type')this.type=String(v);
    else if(k==='placeholder')this.placeholder=String(v);
    else if(k==='open')this.open=true;
    else if(k.startsWith('data-'))this.dataset[k.slice(5).replace(/-([a-z])/g,(_,c)=>c.toUpperCase())]=String(v);
  }
  getAttribute(k){return this.attrs[k]??null;}
  hasAttribute(k){return this.getAttribute(k)!==null;}
  removeAttribute(k){delete this.attrs[k];if(k==='open')this.open=false;}
  set innerHTML(v){
    this.children=[];this.textContent='';this.scrollTop=0;this.html=String(v);
    const stack=[this];
    for(const m of this.html.matchAll(/<!--[\s\S]*?-->|<\/?[a-zA-Z][^>]*>|[^<]+/g)){
      const token=m[0];
      if(token.startsWith('<!--'))continue;
      if(token.startsWith('</')){if(stack.length>1)stack.pop();continue;}
      if(token.startsWith('<')){
        const tag=token.match(/^<([a-zA-Z][\w-]*)/)[1].toLowerCase();
        const node=new El(tag);
        for(const a of token.slice(tag.length+1,-1).matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g))
          node.setAttribute(a[1],a[2]??a[3]??a[4]??'');
        stack.at(-1).append(node);
        if(!VOID.has(tag)&&!token.endsWith('/>'))stack.push(node);
      }else{
        const text=token.replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&').replace(/&quot;/g,'"');
        const parent=stack.at(-1);parent.textContent+=text;
      }
    }
  }
  get innerHTML(){return this.html||'';}
  get firstChild(){return this.children[0]||null;}
  append(...xs){xs.filter(Boolean).forEach(x=>{x.parentNode=this;this.children.push(x);});}
  appendChild(x){this.append(x);return x;}
  removeChild(x){this.remove();return x;}
  insertBefore(x,ref){const i=this.children.indexOf(ref);x.parentNode=this;this.children.splice(i<0?this.children.length:i,0,x);}
  replaceChildren(...xs){this.children=[];this.scrollTop=0;this.append(...xs);}
  remove(){if(this.parentNode)this.parentNode.children=this.parentNode.children.filter(x=>x!==this);}
  addEventListener(k,fn){(this.listeners[k]??=[]).push(fn);}
  removeEventListener(k,fn){if(this.listeners[k])this.listeners[k]=this.listeners[k].filter(f=>f!==fn);}
  click(){(this.listeners.click||[]).forEach(fn=>fn({target:this,stopPropagation(){},preventDefault(){}}));}
  focus(o){this.focusCalls.push(o);document.activeElement=this;}
  setSelectionRange(a,b){this.selection=[a,b];}
  contains(n){return n===this||this.children.some(c=>c.contains(n));}
  simpleMatches(sel){
    let ok=true;
    for(const m of sel.matchAll(/#[\w-]+|\.-?[\w-]+|\[[^\]]+\]|^[a-zA-Z][\w-]*|:not\([^)]*\)|:scope/g)){
      const p=m[0];
      if(p[0]==='#')ok=ok&&this.id===p.slice(1);
      else if(p[0]==='.')ok=ok&&this.classList.contains(p.slice(1));
      else if(p.startsWith('[')){
        const a=p.slice(1,-1).match(/^([^=]+)(?:=["']?([^"']*)["']?)?$/);
        ok=ok&&this.hasAttribute(a[1])&&(a[2]===undefined||this.getAttribute(a[1])===a[2]);
      }else if(p.startsWith(':not'))ok=ok&&!this.simpleMatches(p.slice(5,-1));
      else if(p===':scope')ok=ok;
      else ok=ok&&this.tagName===p.toUpperCase();
    }
    return ok;
  }
  matches(sel){
    return sel.split(',').some(raw=>{
      // 从右向左匹配：> 必须直达父节点，空格允许沿祖先链寻找。
      const parts=raw.trim().replace(/\s*>\s*/g,' > ').replace(/\s+/g,' ').split(' ');
      const matchAt=(node,index)=>{
        if(!node||!node.simpleMatches(parts[index]))return false;
        if(index===0)return true;
        if(parts[index-1]==='>')return matchAt(node.parentNode,index-2);
        for(let ancestor=node.parentNode;ancestor;ancestor=ancestor.parentNode)
          if(matchAt(ancestor,index-1))return true;
        return false;
      };
      return matchAt(this,parts.length-1);
    });
  }
  closest(sel){let n=this;while(n){if(n.matches(sel))return n;n=n.parentNode;}return null;}
  querySelectorAll(sel){
    const out=[];const walk=n=>n.children.forEach(c=>{if(c.matches(sel))out.push(c);walk(c);});walk(this);return out;
  }
  querySelector(sel){return this.querySelectorAll(sel)[0]||null;}
}
class Doc extends El {
  constructor(){super('document');this.documentElement=new El('html');this.body=new El('body');this.append(this.documentElement);this.documentElement.append(this.body);this.activeElement=null;}
  createElement(t){return new El(t);}
  getElementById(id){return this.querySelector('#'+id);}
}
const document=new Doc();
const window={TailMotion:{syncSliders(){}}};
function result(x){console.log(JSON.stringify(x));}
function htmlFixture(node,html){node.innerHTML=html;return node.children[0];}
"""


def js_case(body, asynchronous=False):
    # 异步用例由 IIFE 自己输出最终结果，避免同步占位结果先落地。
    return DOM + "\n" + body + ("" if asynchronous else "\nresult({ok:true});\n")


def test_native_client_refresh_focus_and_selected_artifact():
    src = functions("static/src/82_native_client_bridge.js",
                    "function clientFocusWithoutScroll", "function clientFocusKey",
                    "function clientCaptureFocus", "function clientRestoreFocus",
                    "function refreshClientAppsBody", "async function handleClientAction")
    script = js_case(src + r"""
const body=new El('div','clientAppsBody'),pane=new El('div','settingsPane');pane.append(body);document.body.append(pane);
const clientQuery=(s,r=document)=>r.querySelector(s),clientStore=()=>({clientSelectedArtifact:{}}),clientUpdateChannel=()=> 'stable';
const releasePlatformIds=['android'];let redraws=0,selected='a.apk';
const clientArtifactSelection=()=>({selected:{filename:selected},artifacts:[{filename:'a.apk'},{filename:'b.apk'}]});
const renderClientAppsBody=()=>{redraws++;return '<button data-client-action="select-artifact" data-client-platform="android" data-client-artifact="a.apk">安装包</button>';};
const captureSettingsBaselines=()=>{},syncSettingsSaveBar=()=>{},setClientButtonBusy=()=>{};
body.innerHTML=renderClientAppsBody();document.activeElement=body.children[0];pane.scrollTop=456;
refreshClientAppsBody();assert.equal(pane.scrollTop,456);assert.deepEqual(document.activeElement.focusCalls.at(-1),{preventScroll:true});
(async()=>{
  await handleClientAction(document.activeElement);assert.equal(redraws,2);
  document.activeElement.dataset.clientArtifact='b.apk';await handleClientAction(document.activeElement);
  assert.equal(redraws,3);assert.equal(pane.scrollTop,456);
  result({ok:true,redraws,focus:document.activeElement.focusCalls.at(-1)});
})().catch(e=>{console.error(e);process.exit(1);});
""", asynchronous=True)
    out = run_js(script)
    assert out["redraws"] == 3 and out["focus"] == {"preventScroll": True}


def test_client_update_modal_focus_without_scroll():
    src = functions("static/src/82_native_client_bridge.js", "function clientFocusWithoutScroll",
                    "function clientQuery", "function clientUpdateModalNode",
                    "function closeClientUpdateModal", "function openClientUpdateModal")
    script = js_case(src + r"""
const getNativeShell=()=>({active:false,version:'1.0',capabilities:{}});
const normalizeClientChannel=()=> 'stable',formatClientVersion=v=>v,formatClientPubDate=v=>v,formatClientSize=v=>String(v);
const clientNotesLines=()=>['说明'],clientToast=()=>{};
const previous=new El('button');document.activeElement=previous;
openClientUpdateModal({has_update:true,version:'1.1',channel:'stable'});
assert(document.querySelector('#clientUpdateModal'));assert.deepEqual(document.activeElement.focusCalls.at(-1),{preventScroll:true});
closeClientUpdateModal();assert.equal(document.activeElement,previous);assert.deepEqual(previous.focusCalls.at(-1),{preventScroll:true});
""")
    assert run_js(script)["ok"]


def test_im_channels_refresh_preserves_scroll_and_focus():
    src = functions("static/src/83_im_channels.js", "function imFocusWithoutScroll", "function imFocusKey",
                    "function imCaptureFocus", "function imRestoreFocus", "function refreshImChannelsBlock")
    script = js_case(src + r"""
const block=new El('div','imChannelsBlock'),pane=new El('div','settingsPane');pane.append(block);document.body.append(pane);pane.scrollTop=321;
const imQuery=(s,r=document)=>r.querySelector(s);
const renderImChannelsBlock=()=>'<button data-im-action="save">保存</button>';
const imCaptureTransientState=()=>{},imRestoreTransientState=()=>{},imSyncPairTimer=()=>{},syncSettingsSaveBar=()=>{};
block.innerHTML=renderImChannelsBlock();document.activeElement=block.children[0];
assert.equal(document.activeElement.textContent,'保存');
refreshImChannelsBlock();assert.equal(pane.scrollTop,321);assert.deepEqual(document.activeElement.focusCalls.at(-1),{preventScroll:true});
""")
    assert run_js(script)["ok"]


def sheet_helpers(filename):
    return functions(filename, "function focusWithoutScroll", "function renderFocusKey",
                     "function captureSheetView", "function restoreSheetView")


@pytest.mark.parametrize("kind", ["mcp", "cli"])
def test_mcp_and_cli_nested_render_preserve_same_page(kind):
    filename = "static/src/81_cowork_mcp_cli_cron.js"
    marker = "function render()" if kind == "mcp" else "const render = (builtin, discovery) =>"
    src = sheet_helpers(filename) + "\n" + source_block(filename, marker, "    ")
    setup = r"""
const body=new El('div','sheetBody');document.body.append(body);
const qs=(s,r=document)=>r.querySelector(s),qsa=(s,r=document)=>r.querySelectorAll(s);
const el=(t,c='',x)=>{const n=new El(t,'',c);if(x!==undefined)n.textContent=x;return n;};
const btn=(t,c,fn)=>{const n=el('button',c,t);n.addEventListener('click',fn);return n;};
"""
    if kind == "mcp":
        setup += r"""
const ui={subTab:'local'},renderSubtabs=()=>el('div','mcp-subtabs'),renderLocal=()=>{},renderMarket=()=>{},makeBackBar=()=>el('div');
body.append(el('div','mcp-subtabs'));body.scrollTop=777;render();assert.equal(body.scrollTop,777);
body.replaceChildren();body.scrollTop=0;render();assert.equal(body.scrollTop,0);
"""
    else:
        setup += r"""
const makeBackBar=()=>el('div'),makeFormGrid=()=>el('div'),makeField=()=>el('div');
const discoveryRows=()=>[],escapeHtml=s=>String(s),discovery={items:[]},currentBuiltin={};
const applyDiscovery=x=>x,refresh=async()=>{},refreshExtensionState=async()=>{},showCustomForm=()=>{};
body.append(el('div','','cliDiscoveryCard'));body.children[0].id='cliDiscoveryCard';body.scrollTop=888;
render(currentBuiltin,discovery);assert.equal(body.scrollTop,888);assert(body.querySelector('#cliDiscoveryCard'));
body.replaceChildren();body.scrollTop=0;render(currentBuiltin,discovery);assert.equal(body.scrollTop,0);
"""
    assert run_js(js_case(src + setup))["ok"]


def test_plugins_render_all_and_lists_preserve_scroll():
    src = sheet_helpers("static/src/87_plugins_center.js")
    src += "\n" + functions("static/src/87_plugins_center.js", "function renderLists", "function renderAll()")
    script = js_case(src + r"""
const body=new El('div','sheetBody');document.body.append(body);
const qs=(s,r=document)=>r.querySelector(s),qsa=(s,r=document)=>r.querySelectorAll(s);
const el=(t,c='',x)=>{const n=new El(t,'',c);if(x!==undefined)n.textContent=x;return n;};
const btn=(t,c,fn)=>{const n=el('button',c,t);n.addEventListener('click',fn);return n;};
const plugins=[],curated=[],searchQuery='',loadError='',installOpen=false;
const visiblePlugins=()=>[],isCuratedInstalled=()=>false,makeBackBar=()=>el('div');
const renderTabs=()=>{},renderSyncBar=()=>{},updateInstallPanelState=()=>{},renderInstallPanel=()=>{};
renderAll();assert.equal(body.scrollTop,0);assert(body.querySelector('.plugins-center'));
body.scrollTop=654;renderAll();assert.equal(body.scrollTop,654);
body.scrollTop=222;renderLists();assert.equal(body.scrollTop,222);
""")
    assert run_js(script)["ok"]


def test_skills_render_preserves_scroll_and_search_focus():
    src = source_block("static/src/80_cowork_preview_board.js", "    function render()", "    ")
    script = js_case(src + r"""
const body=new El('div','sheetBody'),host=new El('div');body.append(host);body.scrollTop=456;
const coworkState={enabledSkills:[],disabledSkills:[]},assistants=[],skills=[];
const ui={caret:2},SKILL_LAYERS=[['all','全部']],SKILL_LAYER_LABELS={},esc=s=>String(s);
const skillId=s=>s.id,visible=()=>[],detailBody=()=>'',filesBlock=()=>'',editorHtml=()=>'';
const marketBadge=()=>'',syncedBadge=()=>'',saveCoworkState=async()=>{},syncCoworkChip=()=>{};
render();assert.equal(body.scrollTop,456);const search=host.querySelector('.skill-kw');
assert.deepEqual(search.focusCalls.at(-1),{preventScroll:true});assert.deepEqual(search.selection,[2,2]);assert.equal(ui.caret,null);
""")
    assert run_js(script)["ok"]


def test_preview_shell_preserves_body_tree_and_same_file_only():
    src = functions("static/src/80_cowork_preview_board.js", "function renderPreviewShell()")
    script = js_case(src + r"""
const sheet=new El('div','sheetOverlay'),body=new El('div','sheetBody');sheet.hidden=false;sheet.append(body);document.body.append(sheet);
let opens=0;const openSheet=(t,h)=>{opens++;sheet.hidden=false;body.innerHTML=h;body.scrollTop=0;};
const preview={tabs:[{rel:'a.txt',kind:'code',body:{}},{rel:'b.txt',kind:'code',body:{}}],active:0,tree:[],tools:{}};
const activeTab=()=>preview.tabs[preview.active],esc=s=>String(s),pvIcon=()=>'',renderTreeHtml=()=>'<div class="ptree-file">a.txt</div>';
const renderMetaBar=()=>'',renderOpBar=()=>'',renderPreviewBody=t=>'<div class="pbody"><pre class="preview-code">'+t.rel+'</pre></div>';
const isEditableTab=()=>false,bindTreeEvents=()=>{},reloadPreviewTab=()=>{},ensurePreviewTimer=()=>{};
const savePreviewTab=()=>{},loadPreviewHistory=()=>{},downloadActivePreviewFile=()=>{},appendActivePreviewToDraft=()=>{},loadPreviewRevision=()=>{};
// 首次打开走 openSheet，从顶部开始。
renderPreviewShell();assert.equal(opens,1);assert.equal(body.scrollTop,0);
// 同文件重绘：外层、树、正文内层全部保留。
body.scrollTop=333;body.querySelector('.ptree').scrollTop=888;body.querySelector('.pbody').scrollTop=111;body.querySelector('.preview-code').scrollTop=222;
renderPreviewShell();assert.equal(opens,1);assert.equal(body.scrollTop,333);assert.equal(body.querySelector('.ptree').scrollTop,888);
assert.equal(body.querySelector('.pbody').scrollTop,111);assert.equal(body.querySelector('.preview-code').scrollTop,222);
// 切换不同文件：树与外层保位，正文内层不串用旧文件。
preview.active=1;renderPreviewShell();assert.equal(opens,1);assert.equal(body.scrollTop,333);assert.equal(body.querySelector('.ptree').scrollTop,888);
assert.equal(body.querySelector('.preview-code').scrollTop,0);
""")
    assert run_js(script)["ok"]


def test_threads_and_cli_diagnostics_preserve_scroll():
    threads = functions("static/src/10_shell_threads.js", "function renderThreads(changedRows = null)")
    diagnostics = functions("static/src/10_shell_threads.js", "async function loadCliDiagnostics()")
    script = js_case(threads + "\n" + diagnostics + r"""
const box=new El('div','threadList'),sheet=new El('div','sheetOverlay'),body=new El('div','sheetBody');sheet.append(body);document.body.append(sheet);document.body.append(box);
const $=s=>document.getElementById(s);
const state={sideScope:'pc',pcSessions:[],uiPrefs:{}},doneOnly=false,runningOnly=false,runningEmpty='运行空',doneEmpty='完成空';
let prevSidebarGroup='none',doneReadInView=new Set();
const syncQuickFilters=()=>{},paintInbox=()=>{},refreshOverview=()=>{},syncPcStatusUI=()=>{},scheduleSidebarTimeRefresh=()=>{};
const normFolderKey=s=>s,effectiveSidebarGroupBy=()=> 'none',sortedSidebarItems=x=>x;
box.scrollTop=765;renderThreads();assert.equal(box.scrollTop,765);assert(box.innerHTML.includes('等待本机守护'));
let cliDiagState={url:'/diag',report:null,isPc:false,tid:'t'};
const apiFetch=async()=>({steps:[]}),renderCliDiagSheet=()=>'<div class="cli-diag">新数据</div>',escapeHtml=s=>String(s);
(async()=>{
  body.innerHTML='<div class="cli-diag">旧数据</div>';body.scrollTop=987;await loadCliDiagnostics();assert.equal(body.scrollTop,987);
  body.innerHTML='<div class="cli-diag-loading">加载</div>';body.scrollTop=0;await loadCliDiagnostics();assert.equal(body.scrollTop,0);
  result({ok:true});
})().catch(e=>{console.error(e);process.exit(1);});
""", asynchronous=True)
    out = run_js(script)
    assert out["ok"]


def test_multi_chat_messages_and_add_menu_preserve_scroll():
    src = functions("static/src/86_multi_chat_board.js", "function nearBottom(body)",
                    "function renderMessages(id, forceBottom = false)", "function renderAddMenu(keyword)")
    script = js_case(src + r"""
const body=new El('div','','mcb-body'),card=new El('div');card.append(body);
const panel={card,thread:{},messages:[{role:'user',content:'hello'}],sending:false,painted:true};
const board={panels:new Map([['t',panel]]),el:new El('div'),threadIds:[]};
const threadOf=()=>({}),isThreadRunning=()=>false,parseMessage=m=>({text:m.content}),hostRenderMd=s=>s;
const toolChipMarkup=()=>'',hostEscape=s=>s,typingMarkup=()=>'',getHostThreads=()=>[{id:'t2',title:'two',engine:'codex'}],hostIcon=()=>'';
body.scrollHeight=1000;body.clientHeight=300;body.scrollTop=120;renderMessages('t');assert.equal(body.scrollTop,120);
body.scrollTop=710;renderMessages('t');assert.equal(body.scrollTop,1000);
body.scrollTop=120;renderMessages('t',true);assert.equal(body.scrollTop,1000);
const list=new El('div','mcbSearchList');board.el.append(list);list.scrollTop=432;renderAddMenu('');assert.equal(list.scrollTop,432);
renderAddMenu('无结果');assert.equal(list.scrollTop,432);assert(list.innerHTML.includes('没有可添加'));
""")
    assert run_js(script)["ok"]


def test_branch_history_preserves_or_follows_bottom():
    modules = json.loads(subprocess.check_output(
        [str(NODE), "scripts/build_app_js.mjs", "--print-modules"], cwd=ROOT, text=True,
    ))
    module_source = "\n".join(
        (ROOT / "static/src" / name).read_text(encoding="utf-8") for name in modules
    ).replace("  init();", "")
    script = js_case("const Node={ELEMENT_NODE:1,TEXT_NODE:3};\nconst localStorage={getItem:()=>null,setItem(){}};\nconst queueMicrotask=()=>{};\n" + module_source + r"""
const log=new El('div','branchLog');document.body.append(log);
log.scrollHeight=1500;log.clientHeight=400;
renderMarkdown=md=>'<p>'+escapeHtml(String(md||'')).replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>')+'</p>';
enhanceRichContent=()=>{};syncInlineQuestionsForCard=()=>{};
const b={thread:{id:'branch',running:false},messages:[
  {id:1,role:'user',content:'问',inherited:true,status:'done'},
  {id:2,role:'assistant',content:'**答**',thinking:'思考',status:'done'},
]};
const view=createBranchMessageView(b);
assert.equal(view.readTrace,null);
// 用户已上滑：跟随标记与浏览器 scroll 事件一致，重绘必须保留阅读位置。
b.followBottom=false;log.scrollTop=260;
renderBranchHistory(b);
assert.equal(log.scrollTop,260);assert(log.querySelector('details').open===false);
assert.equal(log.querySelectorAll('[data-msg-id]').length,2);
assert.deepEqual(log.querySelectorAll('[data-msg-id]').map(node=>node.dataset.branchMsg),['1','2']);
assert.match(log.innerHTML,/data-prose-idx="1"/);
assert.match(log.innerHTML,/<strong>答<\/strong>/);
assert.doesNotMatch(log.innerHTML,/branch-prose/);
// 贴底状态与继承上下文展开状态均按真实渲染函数保持。
log.scrollTop=1100;log.querySelector('details').open=true;
renderBranchHistory(b);
assert.equal(log.scrollTop,1500);assert(log.querySelector('details').open===true);
""")
    assert run_js(script)["ok"]


def test_wait_relay_picker_restores_scroll_and_focus():
    src = functions("static/src/91_wait_relay.js", "function makeElement(tag, className, text)",
                    "function buildExecutionModelPicker(host, opts)")
    script = js_case(src + r"""
const modal=new El('div','','wr-modal-body'),host=new El('div');modal.append(host);document.body.append(modal);
const engines=Array.from({length:6},(_,i)=>({id:'e'+i,label:'引擎'+i,default_model:'m'+i}));
const picker=buildExecutionModelPicker(host,{uid:'test',catalog:{engines},choice:{engine:'e0',model:'m0'},
  hooks:{getEngineModels:async({engine})=>({groups:[{id:engine,label:engine,levels:Array.from({length:6},(_,i)=>({id:engine+'-m'+i,label:'模型'+i}))}],accounts:[]})}});
(async()=>{
  await Promise.resolve();await Promise.resolve();
  const list=host.querySelector('.wr-model-list'),search=host.querySelector('.wr-model-search');
  list.scrollTop=345;modal.scrollTop=456;document.activeElement=search;
  host.querySelector('[data-wr-engine="e1"]').click();await Promise.resolve();await Promise.resolve();
  assert.equal(host.querySelector('.wr-model-list').scrollTop,345);assert.equal(modal.scrollTop,456);
  assert.deepEqual(document.activeElement.focusCalls.at(-1),{preventScroll:true});
  assert(document.activeElement.classList.contains('wr-model-search'));
  result({ok:true});
})().catch(e=>{console.error(e);process.exit(1);});
""", asynchronous=True)
    assert run_js(script)["ok"]


def test_composer_stash_render_list_preserves_scroll():
    src = functions("static/src/89_composer_enhancements.js", "function renderStashPopover(anchorEl, opts)")
    script = js_case(src + r"""
const POP_ID='stash-pop',STASH_EMPTY_ICON='';
const injectStyle=()=>{},viewportSize=()=>({w:1200,h:800}),anchorRectFor=()=>({left:100,right:140,top:600,bottom:640});
const h=(t,c='',x,parent)=>{const n=new El(t);if(c)n.className=c;if(x!=null)n.textContent=x;if(parent)parent.append(n);return n;};
const fmtTime=()=> '12:00',firstLine=s=>s.split('\n')[0];
let entries=[{id:'1',text:'一',ts:1},{id:'2',text:'二',ts:2}];
const listStashes=()=>entries,popStash=x=>x,removeStash=id=>{entries=entries.filter(x=>x.id!==id);};
const anchor=new El('button');document.body.append(anchor);
const pop=renderStashPopover(anchor,{scopeKey:'s'});pop.scrollTop=234;
pop.querySelector('.tailai-danger').click();assert.equal(pop.scrollTop,234);assert.equal(entries.length,1);
pop.querySelector('.tailai-danger').click();assert.equal(pop.scrollTop,234);assert(pop.querySelector('.tailai-stash-empty').children[0].textContent.includes('暂无暂存草稿'));
pop.__tailaiClose();
""")
    assert run_js(script)["ok"]


def test_monitor_polling_preserves_only_current_view_scrollers():
    src = functions("static/monitor.js", "function renderAll()")
    script = js_case(src + r"""
const nodes={};for(const id of ['eventsWrap','quotaWrap','orbitHud','orbitTooltip']){const n=new El('div',id);nodes[id]=n;document.body.append(n);}
const state={view:'board',snapshot:{}};const $=s=>nodes[s.slice(1)];
let paint=()=>{for(const n of Object.values(nodes))n.scrollTop=0;};
const renderKpis=paint,renderJobs=paint,renderRelays=paint,renderAlerts=paint,renderQuotas=paint,renderHud=paint;
let renderEvents=paint;
nodes.eventsWrap.scrollTop=123;nodes.quotaWrap.scrollTop=456;nodes.orbitHud.scrollTop=789;nodes.orbitTooltip.scrollTop=321;
renderAll();assert.equal(nodes.eventsWrap.scrollTop,123);assert.equal(nodes.quotaWrap.scrollTop,456);
assert.equal(nodes.orbitHud.scrollTop,0);assert.equal(nodes.orbitTooltip.scrollTop,0);
state.view='orbit';nodes.orbitHud.scrollTop=789;nodes.orbitTooltip.scrollTop=321;
renderAll();assert.equal(nodes.eventsWrap.scrollTop,0);assert.equal(nodes.quotaWrap.scrollTop,0);
assert.equal(nodes.orbitHud.scrollTop,789);assert.equal(nodes.orbitTooltip.scrollTop,321);
// 重绘过程中切视图时，不得把旧视图的位置写到新视图。
state.view='board';nodes.eventsWrap.scrollTop=55;nodes.quotaWrap.scrollTop=66;
nodes.orbitHud.scrollTop=77;nodes.orbitTooltip.scrollTop=88;
renderEvents=()=>{state.view='orbit';paint();};renderAll();
assert.equal(nodes.eventsWrap.scrollTop,0);assert.equal(nodes.quotaWrap.scrollTop,0);
assert.equal(nodes.orbitHud.scrollTop,0);assert.equal(nodes.orbitTooltip.scrollTop,0);
""")
    assert run_js(script)["ok"]
