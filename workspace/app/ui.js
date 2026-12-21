'use strict';
const $ = selector => document.querySelector(selector);
const paths = {
  edit:'M4 16l12-12 4 4-12 12H4zM14 6l4 4',
  copy:'M9 9h11v12H9zM15 6V3H4v12h2',paste:'M8 5H4v16h16V5h-4M8 3h8v5H8zM8 13h8m-8 4h5',
  plus:'M12 4v16M4 12h16', x:'M6 6l12 12M6 18L18 6',
  tune:'M3 7h5m4 0h9M3 17h10m4 0h4M8 4v6m9 4v6',
  bell:'M5 10a7 7 0 0114 0v4l2 3H3l2-3zM10 20q2 2 4 0',
  terminal:'M4 6l6 6-6 6m8 0h8', code:'M7 6l-5 6 5 6m10-12 5 6-5 6M14 4l-4 16',
  pc:'M3 4h18v13H3zM12 17v3m-5 0h10', mic:'M9 5a3 3 0 016 0v6a3 3 0 01-6 0zM5 11a7 7 0 0014 0m-7 7v4',
  reconnect:'M20 9a8 8 0 10-1 8M20 4v6h-6',
  flag:'M5 21V4h14l-3 5 3 5H5',
  expand:'M5 10V5h5m4 0h5v5m0 4v5h-5m-4 0H5v-5',
  shrink:'M5 10h5V5m4 0v5h5m0 4h-5v5m-4 0v-5H5',
  down:'M12 4v16m-6-6 6 6 6-6',
};
function icon(key) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  for (const [k,v] of Object.entries({width:17,height:17,viewBox:'0 0 24 24',stroke:'currentColor','stroke-width':1.7,'stroke-linecap':'round','stroke-linejoin':'round',fill:'none'})) svg.setAttribute(k,v);
  const path = document.createElementNS(svg.namespaceURI,'path');
  path.setAttribute('d',paths[key]);
  svg.append(path);
  return svg;
}
document.querySelectorAll('[data-icon]').forEach(el=>el.prepend(icon(el.dataset.icon)));
function add(parent,tag,cls,text) {
  const el=document.createElement(tag);
  if(cls) el.className=cls;
  if(text) el.textContent=text;
  parent.append(el);
  return el;
}
function action(parent,key,title,fn) {
  const b=add(parent,'button');
  b.title=title;
  b.setAttribute('aria-label',title);
  b.append(icon(key));
  b.onclick=e=>{e.stopPropagation();fn()};
  return b;
}
const bridge=window.chrome?.webview;
const key='workspace-v1';
const data=JSON.parse(localStorage.getItem(key)||'null') || {
  host:'',cwd:'~',sessions:[],visible:[],active:null,layout:1
};
const sessions=data.sessions, views=new Map();
const grid=$('#grid'), dialog=$('dialog');
const save=()=>localStorage.setItem(key,JSON.stringify(data));
const byId=id=>sessions.find(s=>s.id===id);
const types={native:'Codex',codex:'Codex',shell:'Shell',local:'WSL'};
let voice;
const preview=$('#voicePreview'), transcript=$('#voiceText'), latest=$('#voiceLatest'), expand=$('#voiceExpand');
const holdHint='按住 Alt + X 说话';
const voicePhases={
  offline:['预览未连接','等待 BBDK 提供预览'],
  idle:['语音就绪',holdHint],
  recording:['录音中','预览 · 松开发送 · C 取消',true],
  recognizing:['识别中','正在转写整段语音',true],
  sending:['发送中','等待会话确认',true],
  sent:['已发送',holdHint,true],
  cancelled:['已取消',holdHint],
  empty:['未识别到语音',holdHint],
  error:['语音输入失败','请检查设备后重试'],
  unconfirmed:['发送未确认','请先核对会话',true],
};
let takeStart, voiceClock;
function tickVoice(){
  const elapsed=Math.max(0,Math.floor((Date.now()-takeStart)/1000));
  $('#voiceTimer').textContent=[Math.floor(elapsed/60),elapsed%60].map(n=>String(n).padStart(2,'0')).join(':');
}
let readingTop=null;
transcript.onscroll=()=>{
  const bottom=transcript.scrollHeight-transcript.clientHeight;
  const top=transcript.scrollTop;
  if(readingTop!==null && Math.abs(top-Math.min(readingTop,bottom))<1)return;
  readingTop=bottom-top<4?null:top;
  latest.hidden=readingTop===null;
};
function followTranscript(){
  transcript.scrollTop=readingTop??transcript.scrollHeight;
  latest.hidden=readingTop===null || transcript.scrollHeight-transcript.scrollTop-transcript.clientHeight<4;
  expand.hidden=!transcript.textContent ||
    (!preview.classList.contains('expanded') && transcript.scrollHeight<=transcript.clientHeight);
}
new ResizeObserver(followTranscript).observe(transcript);
latest.onclick=()=>{readingTop=null;followTranscript()};
function expandTranscript(expanded){
  preview.classList.toggle('expanded',expanded);
  expand.setAttribute('aria-expanded',String(expanded));
  expand.title=expanded?'收起转写':'展开转写';
  expand.setAttribute('aria-label',expand.title);
  expand.replaceChildren(icon(expanded?'shrink':'expand'));
  followTranscript();
}
expand.onclick=()=>expandTranscript(!preview.classList.contains('expanded'));
function renderPreview({phase,text,startedAt}){
  if(!Object.hasOwn(voicePhases,phase))return;
  const [label,hint,showText]=voicePhases[phase];
  const changed=takeStart!==startedAt;
  if(changed || phase!==preview.dataset.phase){
    preview.hidden=false;
    preview.dataset.phase=phase;
    $('#voicePhase span').textContent=label;
    $('#voiceHint').textContent=hint;
    clearInterval(voiceClock);
    takeStart=startedAt;
    $('#voiceTimer').textContent='';
    if(phase==='recording' && takeStart>0){
      tickVoice();
      voiceClock=setInterval(tickVoice,500);
    }
  }
  if(changed || !showText)readingTop=null;
  const body=showText && typeof text==='string'?text:'';
  if(transcript.textContent!==body)transcript.textContent=body;
  if(!showText)expandTranscript(false);
  else followTranscript();
}
function renderVoice(){
  if(!voice)return;
  const name=byId(voice.id)?.name || voice.name;
  $('#voiceName').textContent='BBDK · '+name;
  $('#voice').title='Alt + X 固定发往 '+name+'（'+voice.thread+'），点击返回该会话';
  $('#voiceStatus').textContent=voice.connected===undefined?'固定 · 检查输入':voice.connected?'固定 · 输入已连接':'固定 · 输入未连接';
  $('#voice').classList.toggle('connected',!!voice.connected);
}
function openVoice(){
  if(!voice)return;
  const {id,host,cwd,name,thread}=voice;
  let s=byId(id);
  if(s&&(s.kind!=='native'||s.host!==host||s.cwd!==cwd||s.voiceThread!==thread)){
    notice('语音入口与已有会话冲突，未切换');
    return;
  }
  delete data.removedVoice;
  if(!s){
    s={id,kind:'native',host,cwd,name,voiceThread:thread};
    sessions.push(s);
    createView(s);
  }
  select(id);
  if(!views.get(id).open)start(s);
}
$('#voice').onclick=openVoice;
function send(s,op,params={}) {
  bridge?.postMessage({op,id:s.id,...params});
}
function place(v,focus=false) {
  if(!v.native || !v.open) return;
  const r=v.container.getBoundingClientRect();
  const px=n=>Math.round(n*devicePixelRatio);
  const x=px(r.left), y=px(r.top);
  const width=px(r.right)-x, height=px(r.bottom)-y;
  const visible=!v.el.hidden && !dialog.open && width>60 && height>35;
  send(v.session,'nativeLayout',{x,y,width,height,visible,focus:visible&&focus});
}
let split;
function reportPaneMode(){
  const enabled=data.visible.length>1 && !dialog.open;
  if(split===enabled)return;
  split=enabled;
  bridge?.postMessage({op:'paneMode',split});
}
function updateNative() {
  reportPaneMode();
  for(const v of views.values()) place(v);
}
window.addEventListener('resize',updateNative);
dialog.addEventListener('close',updateNative);
function fit(v) {
  if(v.native) return place(v);
  if (!v.el.hidden && v.el.clientHeight>72 && v.el.clientWidth>80) v.fit.fit();
}
function start(s) {
  const v=views.get(s.id);
  v.phase='正在连接';
  v.error.hidden=true;
  if(!bridge) return exit(s,'需要从 Workspace 桌面客户端打开');
  if(v.native) {
    if(s.voiceThread && (voice?.thread!==s.voiceThread || voice.id!==s.id)){
      return exit(s,'尚未确认语音会话绑定，未启动');
    }
    s.wait=false;
    v.open=true;
    v.state='';
    send(s,'nativeOpen',{host:s.host,cwd:s.cwd});
    refresh();
    return place(v,data.active===s.id);
  }
  v.term.reset();
  fit(v);
  send(s,'open',{kind:s.kind,host:s.host,cwd:s.cwd,cols:v.term.cols,rows:v.term.rows});
  refresh();
}
function exit(s,detail) {
  const v=views.get(s.id);
  v.phase='已断开';
  v.state='';
  v.open=false;
  v.error.textContent=(detail||'会话已结束')+' · 点击上方 ↻ 重新连接';
  v.error.hidden=false;
  s.wait=true;
  refresh();
}
bridge?.addEventListener('message',e=>{
  const {id,op,data:bytes,detail}=e.data, s=byId(id);
  if(op==='paneKey')return paneKey(e.data.code);
  if(op==='voiceInfo'){
    if(!e.data.thread || !id)return;
    const first=voice?.thread!==e.data.thread;
    voice={...e.data,connected:first?undefined:voice.connected};
    $('#voice').disabled=false;
    if(first)renderPreview({phase:'offline',startedAt:0});
    renderVoice();
    if(first && voice.autoOpen && data.removedVoice!==voice.thread)openVoice();
    return;
  }
  if(op==='voicePreview'){
    if(voice && e.data.thread===voice.thread)renderPreview(e.data);
    return;
  }
  if(op==='voiceState'){
    if(voice && id===voice.id){
      voice.connected=e.data.connected;
      renderVoice();
    }
    return;
  }
  if(!s) return;
  const v=views.get(id);
  if(op==='exit') return exit(s,detail);
  if(v.native){
    if(!v.open)return;
    if(op==='nativeReady'){
      v.phase='终端活动中';
      refresh();
    } else if(op==='nativeFocused' && !v.el.hidden && !dialog.open && id!==data.active){
      select(id,false);
    } else if(op==='agentState'){
      const {phase,pending,thread}=e.data;
      const phases={idle:'空闲',running:'执行中',done:'已完成',failed:'失败'};
      const state=pending?'待处理':phases[phase]||phase||'';
      if(pending&&!v.pending)s.wait=true;
      v.pending=pending;
      if(state===v.state&&thread===v.thread)return;
      v.state=state;
      v.thread=thread;
      v.label.title=[s.host,s.cwd,thread].filter(Boolean).join(' · ');
      refresh();
    }
    return;
  }
  if(op==='output'){
    if(v.phase==='正在连接'){v.phase='终端活动中';refresh()}
    v.term.write(Uint8Array.from(atob(bytes),c=>c.charCodeAt(0)));
  }
});
function createView(s) {
  const native=s.kind==='native';
  const el=add(grid,'article');
  const bar=add(el,'div','bar');
  const dot=add(bar,'i','dot');
  const label=add(bar,'span','ellipsis',s.name);
  label.title=s.kind==='local'?'本地 WSL':s.host+' · '+s.cwd+(native?' · Windows Terminal':' · ws-'+s.id);
  action(bar,'edit','重命名',()=>{
    const name=prompt('会话名称',s.name)?.trim();
    if(name){label.textContent=s.name=name.slice(0,44);refresh()}
  });
  async function clipboard(copy) {
    if(native) {
      if(!views.get(s.id).open)return notice('请先连接终端');
      if(!copy)select(s.id);
      return send(s,copy?'nativeCopy':'nativePaste');
    }
    try{
      if(copy){
        if(!term.hasSelection())return notice('请先选择终端文字');
        await navigator.clipboard.writeText(term.getSelection());
        notice('已复制');
      } else {
        if(data.active!==s.id)select(s.id);
        const text=await navigator.clipboard.readText();
        if(!text.match(/[\n\r]/)||confirm('剪贴板包含换行，粘贴后可能立即执行，继续吗？'))term.paste(text);
        term.focus();
      }
    } catch {notice('剪贴板不可用，请尝试 Ctrl + V 或右键菜单')}
  }
  action(bar,'copy',native?'复制选区':'复制选区 · Ctrl Shift C',()=>clipboard(true));
  action(bar,'paste',native?'粘贴':'粘贴 · Ctrl Shift V',()=>clipboard(false));
  const flag=action(bar,'flag','切换待处理标记',()=>{s.wait=!s.wait;refresh()});
  const reconnect=action(bar,'reconnect','重新连接',()=>{select(s.id);start(s)});
  action(bar,'x','移除会话',()=>{
    if(!confirm(s.voiceThread?'移除面板并断开 SSH？BBDK 仍固定绑定该会话，可从底栏重新打开。':native?'移除此会话并断开 SSH？本窗口的交互终端将退出。':s.kind==='local'?'关闭此本地 WSL 终端？正在运行的本地任务可能终止。':'从工作台移除会话？远端运行中的 Screen 会保留，可通过 screen -r ws-'+s.id+' 恢复。'))return;
    if(s.voiceThread)data.removedVoice=s.voiceThread;
    send(s,native?'nativeClose':'close');
    observer.disconnect();
    term?.dispose();
    el.remove();
    views.delete(s.id);
    sessions.splice(sessions.indexOf(s),1);
    data.visible=data.visible.filter(id=>id!==s.id);
    if(data.active===s.id)data.active=data.visible[0]||sessions[0]?.id||null;
    layout();
  });
  const error=add(el,'div','error');
  error.hidden=true;
  const container=add(el,'div','term');
  const v={session:s,native,container,label,el,error,dot,flag,reconnect,phase:'准备中'};
  views.set(s.id,v);
  const observer=new ResizeObserver(()=>fit(v));
  observer.observe(container);
  el.onpointerdown=e=>{
    if(!e.target.closest('button') && (native||data.active!==s.id))select(s.id);
  };
  let term;
  if(native){
    container.classList.add('native');
    v.phase='已断开';
    error.hidden=false;
    error.textContent=s.voiceThread?'点击上方 ↻ 恢复已绑定的 Codex 会话。':'上次的 SSH 已关闭。点击上方 ↻ 启动新的 Codex 会话。';
    return;
  }
  term=new Terminal({fontFamily:'Cascadia Mono, Consolas, monospace',fontSize:14,lineHeight:1.15,scrollback:5000,cursorBlink:true,theme:{background:'#151816',foreground:'#e2ebe6',cursor:'#8fe6bf',selectionBackground:'#406f59',green:'#8fe6bf',blue:'#8bbef2'}});
  const addon=new FitAddon.FitAddon();
  term.loadAddon(addon);
  term.open(container);
  v.term=term;
  v.fit=addon;
  term.onData(input=>{if(v.phase!=='已断开')send(s,'input',{data:input})});
  term.onResize(size=>{if(['正在连接','终端活动中'].includes(v.phase))send(s,'resize',size)});
  term.onBell(()=>{s.wait=true;refresh()});
  term.attachCustomKeyEventHandler(e=>{
    if(e.ctrlKey&&e.shiftKey&&['KeyC','KeyV'].includes(e.code)){
      e.preventDefault();
      if(e.type==='keydown') clipboard(e.code==='KeyC');
      return false;
    }
    return true;
  });
  term.textarea.addEventListener('focus',()=>{if(data.active!==s.id) select(s.id)});
}
function refresh() {
  renderVoice();
  const nav=$('nav');
  const top=nav.scrollTop;
  nav.replaceChildren();
  const groups=new Map();
  for(const s of sessions) {
    const group=s.kind==='local'?'本地 WSL':s.host;
    if(!groups.has(group))groups.set(group,[]);
    groups.get(group).push(s);
  }
  for(const [name,items] of groups) {
    add(nav,'h3','',name);
    for(const s of items){
      const v=views.get(s.id);
      const active=data.active===s.id;
      const b=action(nav,v.native||s.kind==='codex'?'code':'terminal',s.name+' · '+(v.state||v.phase),()=>select(s.id));
      b.classList.toggle('current',active);
      add(b,'span','ellipsis',s.name);
      const cls='dot'+(s.wait?' wait':v.phase==='终端活动中'?' live':'');
      add(b,'i',cls);
      v.dot.className=cls;
      v.dot.title=v.state||v.phase;
      v.flag.classList.toggle('marked',!!s.wait);
      v.reconnect.hidden=v.phase!=='已断开';
      v.el.classList.toggle('current',active);
    }
  }
  nav.scrollTop=top;
  const active=byId(data.active);
  $('#crumb').textContent=active?(active.kind==='local'?'本地 WSL':active.host+'  /  '+active.cwd)+'  /  '+active.name:'工作台';
  const view=views.get(active?.id);
  $('#status').textContent=active?(view.native?'Windows Terminal':active.kind==='local'?'WSL':'SSH')+' · '+(view.state||view.phase):'暂无会话';
  $('#count').textContent=sessions.filter(s=>s.wait).length;
  save();
}
function layout(focus=false) {
  const ids=data.visible;
  if(data.active&&!ids.includes(data.active))ids.unshift(data.active);
  if(ids.indexOf(data.active)>=data.layout)ids.unshift(...ids.splice(ids.indexOf(data.active),1));
  ids.splice(data.layout);
  for(const s of sessions)if(ids.length<data.layout&&!ids.includes(s.id))ids.push(s.id);
  grid.dataset.n=ids.length;
  grid.hidden=!ids.length;
  $('#empty').hidden=!!ids.length;
  for(const [id,v] of views) v.el.hidden=!ids.includes(id);
  ids.forEach((id,i)=>{
    const v=views.get(id);
    if(grid.children[i]!==v.el)grid.insertBefore(v.el,grid.children[i]);
    if(!v.native)fit(v);
  });
  [...$('#layouts').children].forEach((b,i)=>b.classList.toggle('current',i+1===data.layout));
  reportPaneMode();
  refresh();
  for(const [id,v] of views)place(v,focus&&id===data.active);
  if(data.active) views.get(data.active).term?.focus();
}
let focusOrder=0;
function select(id,focus=true) {
  if(!data.visible.includes(id)) {
    if(data.visible.length<data.layout)data.visible.push(id);
    else data.visible[data.visible.indexOf(data.active)]=id;
  }
  const target=views.get(id);
  if(focus && views.get(data.active)?.native && (!target.native || !target.open))send(target.session,'focusWeb');
  data.active=id;
  target.lastFocus=++focusOrder;
  target.session.wait=false;
  layout(focus);
  if(focus && target.native && !target.open)target.reconnect.focus();
  $('nav .current')?.scrollIntoView({block:'nearest'});
}
for(const [i,lines] of ['','M12 4v16','M12 4v16M12 12h9','M12 4v16M3 12h18'].entries()){
  paths[i]='M3 4h18v16H3z'+lines;
  const b=action($('#layouts'),i,['单窗','左右分屏','三窗平铺','四窗平铺'][i],()=>{data.layout=i+1;layout()});
  if(i)b.title+=' · 切换分屏 Alt + H 左 / J 下 / K 上 / L 右';
}
function next(){
  if(dialog.open)return;
  const start=sessions.findIndex(s=>s.id===data.active)+1;
  const s=sessions.slice(start).concat(sessions.slice(0,start)).find(s=>s.wait);
  if(s)select(s.id);
  else notice('暂无待处理会话');
}
let timer;
function notice(text){
  clearTimeout(timer);
  $('#note').textContent=text;
  timer=setTimeout(()=>$('#note').textContent='',3000);
}
$('#next').onclick=next;
const paneDirections={
  KeyH:['left','right','top','bottom'],
  KeyL:['right','left','top','bottom'],
  KeyJ:['bottom','top','left','right'],
  KeyK:['top','bottom','left','right'],
};
function paneKey(code) {
  if(dialog.open)return;
  if(code==='KeyN')return next();
  if(!split || !Object.hasOwn(paneDirections,code))return;
  const [edge,opposite,low,high]=paneDirections[code];
  const from=views.get(data.active).el.getBoundingClientRect();
  const sign=edge==='left'||edge==='top'?-1:1;
  let best, nearest=Infinity;
  for(const id of data.visible){
    if(id===data.active)continue;
    const v=views.get(id), rect=v.el.getBoundingClientRect();
    if(rect[high]<=from[low] || rect[low]>=from[high])continue;
    const gap=sign*(rect[opposite]-from[edge]);
    if(gap<0 || gap>nearest)continue;
    if(gap===nearest && (v.lastFocus||0)<=(best.lastFocus||0))continue;
    best=v;
    nearest=gap;
  }
  if(best)select(best.session.id);
}
window.addEventListener('keydown',e=>{
  if(dialog.open || !e.altKey || e.ctrlKey || e.shiftKey || e.metaKey || e.isComposing)return;
  if(e.code!=='KeyN' && !(split && Object.hasOwn(paneDirections,e.code)))return;
  e.preventDefault();
  e.stopPropagation();
  if(!e.repeat)paneKey(e.code);
},true);
function show(kind) {
  $('#kind').value=kind||'native';
  $('#creation').hidden=!kind;
  $('#name').value='';
  $('#host').value=data.host;
  $('#cwd').value=data.cwd;
  $('#title').textContent=kind?'新建会话':'默认连接';
  $('#submit').textContent=kind?'打开终端':'保存';
  $('#kind').onchange();
  dialog.showModal();
  updateNative();
}
$('#kind').onchange=()=>{
  const local=$('#kind').value==='local';
  $('#remote').hidden=local;
  $('#host').disabled=$('#cwd').disabled=local;
  $('#hint').textContent=local?'关闭本地终端将结束本地连接。':$('#creation').hidden?'默认值只影响新建的远程会话。':$('#kind').value==='native'?'通过 SSH 启动 agent-done codex。关闭窗口或退出 Workspace 会断开 SSH。':'通过 WSL 使用 SSH 登录，远端用 GNU Screen 保留任务。';
};
$('#new').onclick=()=>show('native');
$('#settings').onclick=()=>show(null);
$('#cancel').onclick=()=>dialog.close();
document.querySelectorAll('[data-kind]').forEach(b=>b.onclick=()=>show(b.dataset.kind));
$('form').onsubmit=e=>{
  e.preventDefault();
  const kind=$('#kind').value;
  const host=$('#host').value.trim(), cwd=$('#cwd').value.trim();
  if(kind!=='local'){
    if(!host||!cwd)return;
    data.host=host;
    data.cwd=cwd;
  }
  dialog.close();
  if($('#creation').hidden){save();return}
  const id=Array.from(crypto.getRandomValues(new Uint8Array(6)),n=>n.toString(16).padStart(2,'0')).join('');
  let i=1;
  while(sessions.some(s=>s.name===types[kind]+' '+i))i++;
  const name=$('#name').value.trim()||types[kind]+' '+i;
  const s={id,name,kind,host,cwd};
  sessions.push(s);
  createView(s);
  select(id);
  start(s);
};
sessions.forEach(createView);
layout();
sessions.filter(s=>s.kind!=='native').forEach(start);
bridge?.postMessage({op:'voiceInfo',id:'000000000000'});
