'use strict';
const $ = selector => document.querySelector(selector);
const paths = {
  sidebar:'M3 4h18v16H3zM9 4v16M5.5 8h1',
  chat:'M4 3h16v13H9l-5 5zM8 8h8M8 12h5',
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
const key='workspace-v3';
const oldStorage=localStorage.getItem('workspace-v2')||localStorage.getItem('workspace-v1');
const saved=localStorage.getItem(key);
const data=JSON.parse(saved||oldStorage||'null') || {
  host:'',cwd:'~',sessions:[],visible:[],active:null,layout:1
};
const sessions=data.sessions, views=new Map();
const grid=$('#grid'), dialog=$('dialog'), handle=$('#handle');
const save=()=>localStorage.setItem(key,JSON.stringify(data));
const byId=id=>sessions.find(s=>s.id===id);
const types={chat:'聊天',local:'本地终端',ssh:'SSH',codex:'Codex',managed:'托管 Codex',wsl:'WSL','screen-shell':'Screen','screen-codex':'Screen Codex'};
if(!saved && oldStorage){
  const legacy={native:'managed',codex:'screen-codex',shell:'screen-shell',local:'wsl'};
  for(const s of sessions) s.kind=legacy[s.kind]||s.kind;
}
if(desktop.windows) {
  $('#voice').hidden=false;
  $('#compat').label='WSL 与兼容会话';
  $('#compat').prepend(new Option('本地 WSL','wsl'), new Option('WSL · agent-done 托管 Codex','managed'));
}
function isLocal(kind) { return kind==='local'||kind==='wsl'; }
function title(s) {
  if(s.kind==='chat')return s.workstation;
  if(isLocal(s.kind))return types[s.kind];
  return s.host+'  /  '+s.cwd;
}
function ask(title,details,value) {
  const prompt=$('#question'), input=prompt.querySelector('input');
  prompt.querySelector('h2').textContent=title;
  prompt.querySelector('p').textContent=details;
  input.hidden=value===undefined;
  input.value=value||'';
  prompt.returnValue='';
  prompt.querySelector('button[type=button]').onclick=()=>prompt.close();
  return new Promise(resolve=>{
    prompt.onclose=()=>resolve(prompt.returnValue==='ok'?(input.hidden?true:input.value.trim()):false);
    showModal(prompt);
    if(!input.hidden)input.select();
  });
}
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
  if(s&&(s.kind!=='managed'||s.host!==host||s.cwd!==cwd||s.voiceThread!==thread)){
    notice('语音入口与已有会话冲突，未切换');
    return;
  }
  delete data.removedVoice;
  if(!s){
    s={id,kind:'managed',host,cwd,name,voiceThread:thread};
    sessions.push(s);
    createView(s);
  }
  select(id);
  if(!views.get(id).connection)start(s);
}
$('#voice').onclick=()=>{
  if(voice)return openVoice();
  desktop.send({op:'voiceInfo',id:'000000000000'}).catch(()=>notice('无法连接 WSL 语音服务'));
  notice('正在检查 WSL 中的 BBDK 绑定');
};
function fit(v) {
  if(v.term && !v.el.hidden && v.container.clientWidth>40 && v.container.clientHeight>35)v.fit.fit();
}
const supportsKitty = kind => ['local','ssh','codex'].includes(kind);

// X11 children are above the whole WebView. Only expose the visible terminal
// areas and unmap every child while any HTML dialog covers the grid.
function nativeLayout(focus=null) {
  const live=[...views.values()].filter(v=>v.kitty&&v.phase==='终端活动中');
  if(!live.length)return;
  const panes=[];
  if(!$('dialog[open]')&&!document.hidden){
    for(const v of live){
      if(v.el.hidden)continue;
      const {x,y,width,height}=v.container.getBoundingClientRect();
      if(width>0&&height>0)panes.push({id:v.session.id,x,y,width,height});
    }
  }
  if(focus&&!panes.some(p=>p.id===focus))focus='web';
  desktop.nativeLayout({width:innerWidth,height:innerHeight,panes,focus}).catch(e=>notice(String(e)));
}
function showModal(modal){
  modal.showModal();
  nativeLayout('web');
}
function refocus(){
  if($('dialog[open]'))return;
  views.get(data.active)?.term?.focus();
  nativeLayout(data.active);
}
document.addEventListener('pointerdown',()=>nativeLayout('web'),true);
document.addEventListener('focusin',event=>{
  if(event.target.matches('input,textarea,select'))nativeLayout('web');
});
document.addEventListener('visibilitychange',()=>nativeLayout());
window.addEventListener('resize',()=>nativeLayout());

function terminal(container) {
  const term=new Terminal({
    allowProposedApi:true,
    fontFamily:(desktop.linux?'"Iosevka Nerd Font", ':'')+'Menlo, Cascadia Mono, Consolas, "DejaVu Sans Mono", monospace',
    fontSize:14,lineHeight:1.15,scrollback:5000,cursorBlink:true,
    theme:{background:'#151816',foreground:'#e2ebe6',cursor:'#8fe6bf',selectionBackground:'#406f59',green:'#8fe6bf',blue:'#8bbef2'},
  });
  term.loadAddon(new Unicode11Addon.Unicode11Addon());
  term.unicode.activeVersion='11';
  term.open(container);
  return term;
}
async function start(s) {
  const v=views.get(s.id);
  if(v.chat)return chat.sync(true);
  if(v.connection)return;
  if(s.voiceThread && (voice?.thread!==s.voiceThread || voice.id!==s.id))
    return exit(s,'请先点击底栏「连接 BBDK（WSL）」确认语音绑定');
  v.phase='正在连接';
  v.error.hidden=true;
  s.wait=false;
  v.term?.reset();
  fit(v);
  const onError=e=>notice(String(e));
  const connection=v.kitty?desktop.kitty(s,onError):desktop.terminal(s,v.term,()=>exit(s),onError);
  v.connection=connection;
  refresh();
  try{
    await connection.open();
    if(views.get(s.id)!==v || v.connection!==connection)return;
    v.phase='终端活动中';
    if(v.kitty)nativeLayout(data.active===s.id?s.id:null);
    else connection.resize();
    refresh();
  }catch(error){
    if(views.get(s.id)===v && v.connection===connection)exit(s,String(error));
  }
}
function exit(s,detail) {
  const v=views.get(s.id);
  if(!v)return;
  v.phase='已断开';
  v.state='';
  v.connection=null;
  v.error.textContent=(detail||'会话已结束')+' · 点击上方 ↻ 重新连接';
  v.error.hidden=false;
  s.wait=true;
  refresh();
}
desktop.listen(message=>{
  const {id,op,data:bytes,detail}=message, s=byId(id);
  if(op==='remote'||op==='remoteChanged')return chat.receive(message);
  if(op==='voiceError'){
    voice=null;
    preview.hidden=true;
    clearInterval(voiceClock);
    $('#voiceName').textContent='连接 BBDK（WSL）';
    $('#voiceStatus').textContent='';
    $('#voice').classList.remove('connected');
    return notice(detail||'请检查 WSL 语音配置');
  }
  if(op==='voiceInfo'){
    if(!message.thread || !id)return;
    const first=voice?.thread!==message.thread;
    voice={...message,connected:first?undefined:voice.connected};
    $('#voice').disabled=false;
    if(first)renderPreview({phase:'offline',startedAt:0});
    renderVoice();
    if(first && voice.autoOpen && data.removedVoice!==voice.thread)openVoice();
    return;
  }
  if(op==='voicePreview'){
    if(voice && message.thread===voice.thread)renderPreview(message);
    return;
  }
  if(op==='voiceState'){
    if(voice && id===voice.id){
      voice.connected=message.connected;
      renderVoice();
    }
    return;
  }
  if(!s||s.kind==='chat') return;
  const v=views.get(id);
  if(!v.connection)return;
  if(v.kitty){
    if(op==='nativeExit')return exit(s,detail);
    if(v.el.hidden||$('dialog[open]'))return;
    if(op==='nativeFocus'&&id!==data.active)select(id,false);
    if(op==='nativeKey'&&id===data.active)paneKey(message.code);
    return;
  }
  if(op==='exit')return exit(s,detail);
  if(op==='agentState'&&s.kind==='managed'){
    const {phase,pending,thread}=message;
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
  if(op==='output')v.term.write(Uint8Array.from(atob(bytes),c=>c.charCodeAt(0)));
});
const available=desktop.nativeAvailable();
async function reconnectPane(v) {
  const s=v.session;
  if(v.kitty&&!(await available)){
    if(!await ask('无法使用 Kitty','当前环境不支持内嵌 Kitty。要将此窗格改用 xterm.js 并重新连接吗？'))return;
    delete s.renderer;
    v.dispose();
    createView(s);
  }
  select(s.id);
  start(s);
}
function createView(s) {
  const kitty=s.renderer==='kitty'&&supportsKitty(s.kind);
  const direct=s.kind==='chat', screen=s.kind.startsWith('screen-');
  const el=add(grid,'article');
  const bar=add(el,'div','bar');
  const dot=add(bar,'i','dot');
  const label=add(bar,'span','ellipsis',s.name);
  label.title=title(s)+(direct?' · '+s.thread:screen?' · ws-'+s.id:'');
  if(kitty)add(bar,'span','renderer','Kitty');
  action(bar,'edit','重命名',async()=>{
    const name=await ask('重命名会话','',s.name);
    if(name){label.textContent=s.name=name.slice(0,44);refresh()}
  });
  async function clipboard(copy) {
    try{
      if(copy){
        if(!term.hasSelection())return notice('请先选择终端文字');
        await desktop.writeText(term.getSelection());
        notice('已复制');
      } else {
        if(data.active!==s.id)select(s.id);
        const link=v.connection;
        if(!link)return notice('请先连接终端');
        const text=await desktop.readText();
        if(/[\n\r]/.test(text)&&!await ask('确认粘贴','剪贴板包含换行，粘贴后可能立即执行。'))return;
        if(data.active===s.id&&views.get(s.id)?.connection===link){
          term.paste(text);
          term.focus();
        }
      }
    } catch {notice('系统剪贴板不可用')}
  }
  if(!direct&&!kitty){
    action(bar,'copy','复制选区',()=>clipboard(true));
    action(bar,'paste','粘贴',()=>clipboard(false));
  }
  const flag=action(bar,'flag','切换待处理标记',()=>{s.wait=!s.wait;refresh()});
  const reconnect=action(bar,'reconnect',direct?'刷新聊天':'重新连接',()=>reconnectPane(v));
  action(bar,'x','移除会话',async()=>{
    const warning=direct?'未发送的内容会丢失。工作站会话仍然保留。':
      s.voiceThread?'将断开 SSH。BBDK 仍固定绑定该会话，可从底栏重新打开。':
      screen?'远端 Screen 会保留，可通过 screen -r ws-'+s.id+' 恢复。':
      '连接将断开，正在运行的命令可能中止。';
    if(!await ask('移除「'+s.name+'」？',warning))return;
    if(s.voiceThread)data.removedVoice=s.voiceThread;
    v.dispose();
    sessions.splice(sessions.indexOf(s),1);
    data.visible=data.visible.filter(id=>id!==s.id);
    if(data.active===s.id)data.active=data.visible[0]||sessions[0]?.id||null;
    layout(true);
  });
  const error=add(el,'div','error');
  error.hidden=true;
  const container=add(el,'div',direct?'chat':'term');
  const v={session:s,container,label,el,error,dot,flag,reconnect,kitty,phase:'准备中',
    dispose(){
      v.connection?.close();
      observer.disconnect();
      v.term?.dispose();
      el.remove();
      views.delete(s.id);
    }
  };
  views.set(s.id,v);
  const observer=new ResizeObserver(()=>kitty?nativeLayout():fit(v));
  observer.observe(container);
  el.onpointerdown=e=>{
    if(!e.target.closest('button') && (kitty||data.active!==s.id))select(s.id);
  };
  let term;
  if(direct){
    v.chat=chat.pane(v);
    return;
  }
  v.phase='已断开';
  error.hidden=false;
  error.textContent=s.voiceThread?'点击上方 ↻ 恢复已绑定的 Codex 会话。':
    isLocal(s.kind)?'点击上方 ↻ 打开本地终端。':'点击上方 ↻ 重新连接远程终端。';
  if(kitty)return;
  term=terminal(container);
  const addon=new FitAddon.FitAddon();
  term.loadAddon(addon);
  v.term=term;
  v.fit=addon;
  term.onData(input=>{if(v.phase==='终端活动中')v.connection?.write(input)});
  term.onResize(()=>{
    if(v.phase==='终端活动中')v.connection?.resize();
    if(data.active===s.id)displaySize();
  });
  term.onBell(()=>{s.wait=true;refresh()});
  term.attachCustomKeyEventHandler(e=>{
    if(!desktop.mac&&e.ctrlKey&&e.shiftKey&&['KeyC','KeyV'].includes(e.code)){
      e.preventDefault();
      if(e.type==='keydown') clipboard(e.code==='KeyC');
      return false;
    }
    return true;
  });
  term.textarea.addEventListener('focus',()=>{if(data.active!==s.id) select(s.id)});
}
function displaySize(){
  const term=views.get(data.active)?.term;
  $('#size').textContent=term?term.cols+' × '+term.rows:'';
}
function refresh() {
  displaySize();
  renderVoice();
  const nav=$('nav');
  const top=nav.scrollTop;
  nav.replaceChildren();
  const groups=new Map();
  for(const s of sessions) {
    const group=s.kind==='chat'?'直连 · '+s.workstation:isLocal(s.kind)?types[s.kind]:s.host;
    if(!groups.has(group))groups.set(group,[]);
    groups.get(group).push(s);
  }
  for(const [name,items] of groups) {
    add(nav,'h3','',name);
    for(const s of items){
      const v=views.get(s.id);
      const active=data.active===s.id;
      const b=action(nav,v.chat?'chat':s.kind==='managed'||s.kind.endsWith('codex')?'code':'terminal',s.name+' · '+(v.state||v.phase),()=>select(s.id));
      b.classList.toggle('current',active);
      add(b,'span','ellipsis',s.name);
      const cls='dot'+(s.wait?' wait':v.phase==='终端活动中'||v.chat&&v.open?' live':'');
      add(b,'i',cls);
      v.dot.className=cls;
      v.dot.title=v.state||v.phase;
      v.flag.classList.toggle('marked',!!s.wait);
      v.reconnect.hidden=!v.chat&&v.phase!=='已断开';
      v.el.classList.toggle('current',active);
    }
  }
  nav.scrollTop=top;
  const active=byId(data.active);
  $('#crumb').textContent=active?title(active)+'  /  '+active.name:'工作台';
  const view=views.get(active?.id);
  $('#status').textContent=active?types[active.kind]+' · '+(view.state||view.phase):'暂无会话';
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
  for(const [id,v] of views){
    if(v.chat&&v.el.hidden&&ids.includes(id))queueMicrotask(()=>chat.sync());
    v.el.hidden=!ids.includes(id);
  }
  ids.forEach((id,i)=>{
    const v=views.get(id);
    if(grid.children[i]!==v.el)grid.insertBefore(v.el,grid.children[i]);
    fit(v);
  });
  [...$('#layouts').children].forEach((b,i)=>b.classList.toggle('current',i+1===data.layout));
  handle.hidden=ids.length<2;
  refresh();
  if(data.active&&!$('dialog[open]')){
    const v=views.get(data.active);
    // Don't send keys to the previous PTY while X11 processes the focus request.
    if(v.kitty&&document.activeElement?.closest('article'))document.activeElement.blur();
    v.term?.focus();
    if(v.chat&&focus)v.chat.input.focus();
  }
  nativeLayout(focus?data.active:null);
}
let focusOrder=0;
function select(id,focus=true) {
  if(!data.visible.includes(id)) {
    if(data.visible.length<data.layout)data.visible.push(id);
    else data.visible[data.visible.indexOf(data.active)]=id;
  }
  const target=views.get(id);
  data.active=id;
  target.lastFocus=++focusOrder;
  target.session.wait=false;
  layout(focus);
  $('nav .current')?.scrollIntoView({block:'nearest'});
}
for(const [i,lines] of ['','M12 4v16','M12 4v16M12 12h9','M12 4v16M3 12h18'].entries()){
  paths[i]='M3 4h18v16H3z'+lines;
  const b=action($('#layouts'),i,['单窗','左右分屏','三窗平铺','四窗平铺'][i],()=>changeLayout(i+1));
  if(i)b.title+=' · 切换分屏 Alt + H 左 / J 下 / K 上 / L 右';
}
function next(){
  if($('dialog[open]'))return;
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
  if($('dialog[open]'))return;
  if(code==='KeyN')return next();
  if(data.visible.length<2 || !Object.hasOwn(paneDirections,code))return;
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
  if($('dialog[open]') || e.isComposing)return;
  const shortcut=desktop.mac?e.metaKey:e.ctrlKey&&e.shiftKey;
  if(!e.altKey&&shortcut&&['KeyT','KeyD'].includes(e.code)){
    e.preventDefault();
    e.stopPropagation();
    if(!e.repeat)e.code==='KeyD'?changeLayout(2):newLocal();
    return;
  }
  if(!e.altKey || e.ctrlKey || e.shiftKey || e.metaKey)return;
  if(e.code!=='KeyN' && !(data.visible.length>1 && Object.hasOwn(paneDirections,e.code)))return;
  e.preventDefault();
  e.stopPropagation();
  if(!e.repeat)paneKey(e.code);
},true);
function rendererChoices(){
  const field=$('#rendererField');
  field.hidden=!kittyAvailable||$('#creation').hidden||!supportsKitty($('#kind').value);
  if(field.hidden)$('#renderer').value='xterm';
}
let kittyAvailable=false;
available.then(ok=>{kittyAvailable=ok;rendererChoices()});
function show(kind) {
  $('#renderer').value='xterm';
  $('#kind').value=kind||'ssh';
  $('#creation').hidden=!kind;
  $('#settingsChat').hidden=!!kind;
  $('#name').value='';
  $('#host').value=data.host;
  $('#cwd').value=data.cwd;
  $('#title').textContent=kind?'新建会话':'连接设置';
  $('#submit').textContent=kind?'打开终端':'保存';
  $('#kind').onchange();
  if(!dialog.open)showModal(dialog);
}
$('#kind').onchange=()=>{
  rendererChoices();
  const kind=$('#kind').value, local=isLocal(kind), direct=kind==='chat';
  $('#remote').hidden=local||direct;
  $('#host').disabled=$('#cwd').disabled=local||direct;
  $('#chatSetup').hidden=!direct;
  $('#nameField').hidden=direct;
  $('#submit').disabled=false;
  $('#submit').textContent=$('#creation').hidden?'保存':'打开终端';
  if(direct)return chat.setup();
  $('#pairCode').value='';
  const hints={
    local:'在本机打开默认终端。',wsl:'在默认 WSL 发行版打开 Shell。',
    managed:'通过 WSL 的 SSH 启动 agent-done codex，支持待处理状态。',
    ssh:'使用本机的 SSH 配置。首次连接时，请在终端中核对主机指纹。',
    codex:'使用本机 SSH 连接并启动远程 Codex。关闭终端会断开连接。'
  };
  $('#hint').textContent=$('#creation').hidden?'默认值只影响新建的远程会话。':
    hints[kind]||'通过'+(desktop.windows?' WSL 的':'')+' SSH 连接，远端用 GNU Screen 保留会话。';
};
$('#new').onclick=()=>show(data.preferChat?'chat':'local');
$('#settingsChat').onclick=$('#openChat').onclick=()=>show('chat');
$('#settings').onclick=()=>show(null);
$('#cancel').onclick=()=>dialog.close();
document.querySelectorAll('[data-kind]').forEach(b=>b.onclick=()=>show(b.dataset.kind));
$('form').onsubmit=e=>{
  e.preventDefault();
  const kind=$('#kind').value;
  if(kind==='chat')return chat.submit();
  const host=$('#host').value.trim(), cwd=$('#cwd').value.trim();
  if(!isLocal(kind)){
    if(!host||!cwd)return;
    data.host=host;
    data.cwd=cwd;
  }
  dialog.close();
  if($('#creation').hidden){save();return}
  const fields=isLocal(kind)?{kind}:{kind,host,cwd};
  if(kittyAvailable&&supportsKitty(kind)&&$('#renderer').value==='kitty')fields.renderer='kitty';
  addSession(fields);
};
function addSession(fields,name=$('#name').value.trim()) {
  const {kind}=fields;
  const id=Array.from(crypto.getRandomValues(new Uint8Array(6)),n=>n.toString(16).padStart(2,'0')).join('');
  let i=1;
  while(sessions.some(s=>s.name===types[kind]+' '+i))i++;
  name=name||types[kind]+' '+i;
  const s={id,name,...fields};
  sessions.push(s);
  createView(s);
  select(id);
  start(s);
}
function newLocal(){addSession({kind:'local'},'')}
function changeLayout(count) {
  data.layout=count;
  layout(true);
  if(count===2 && sessions.length===1)newLocal();
}
function setRatio(value){
  data.ratio=Math.max(25, Math.min(75, Math.round(value)));
  grid.style.setProperty('--left',data.ratio+'%');
  handle.setAttribute('aria-valuenow',data.ratio);
}
setRatio(data.ratio||50);
handle.onpointerdown=e=>handle.setPointerCapture(e.pointerId);
handle.onpointermove=e=>{
  if(handle.hasPointerCapture(e.pointerId)){
    const r=grid.getBoundingClientRect();
    setRatio(100*(e.clientX-r.left)/r.width);
  }
};
handle.onpointerup=()=>{save();refocus()};
handle.ondblclick=()=>{setRatio(50);save()};
handle.onkeydown=e=>{
  if(['ArrowLeft','ArrowRight'].includes(e.key)){
    e.preventDefault();
    setRatio(data.ratio+(e.key==='ArrowLeft'?-5:5));
    save();
  }
};
$('#toggle').onclick=()=>{document.body.classList.toggle('compact');refocus()};
for(const modal of document.querySelectorAll('dialog'))modal.addEventListener('close',refocus);
const chat=chatController();
if(!saved&&!oldStorage)newLocal();
else {

  sessions.forEach(createView);
  layout();
  chat.sync();
}
