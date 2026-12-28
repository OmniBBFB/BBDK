'use strict';
const $ = selector => document.querySelector(selector);
const paths = {
  pulse:'M2 12h5l3-8 4 16 3-8h5',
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
  width:'M3 12h18M8 7l-5 5 5 5M16 7l5 5-5 5',up:'M12 20V4M5 11l7-7 7 7',
  back:'M20 12H4m7-7-7 7 7 7', down:'M12 4v16m-6-6 6 6 6-6',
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
function addMessage(parent,{role,text}) {
  const assistant=role==='assistant';
  const message=add(parent,'div',assistant?'assistant':'user');
  message.setAttribute('role','group');
  message.setAttribute('aria-label',assistant?'Codex':'你');
  if(assistant){
    const content=renderMarkdown(text);
    for(const pre of content.querySelectorAll('pre'))addCodeHeader(pre);
    for(const table of content.querySelectorAll('table')){
      const scroll=document.createElement('div');
      scroll.className='tableScroll';
      table.replaceWith(scroll);
      scroll.append(table);
    }
    message.append(content);
  }else message.textContent=text;
}
function addCodeHeader(pre){
  const code=pre.querySelector('code');
  const block=document.createElement('div');
  block.className='codeBlock';
  pre.replaceWith(block);
  const header=add(block,'div','row');
  add(header,'span','ellipsis',code.className.replace(/^language-/,'')||'代码');
  action(header,'copy','复制代码',async()=>{
    try{
      await desktop.writeText(code.textContent);
      notice('代码已复制');
    }catch{notice('系统剪贴板不可用')}
  });
  block.append(pre);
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
const types={chat:'聊天',local:'本地终端',ssh:'SSH',codex:'Codex',managed:'托管 Codex',wsl:'WSL'};
// Only v1/v2 used 'codex' for a persistent terminal. A v3 'codex' is ordinary SSH.
const legacyKinds=!saved&&oldStorage?{native:'managed',local:'wsl',codex:'screen-codex',shell:'screen-shell'}:null;
function automaticName(s) {
  const folder=s.cwd?.split('/').filter(Boolean).at(-1);
  const suffix=s.kind==='chat'?s.thread?.slice(-6):folder==='~'?'':folder;
  const base=types[s.kind]+(suffix?' · '+suffix:'');
  let name=base;
  for(let i=2;sessions.some(other=>other!==s&&other.name===name);i++)name=base+' '+i;
  return name;
}
function cleanTitle(value) {
  if(typeof value!=='string')return '';
  const text=value.replace(/\s+/g,' ').replace(/[\p{Cc}\p{Bidi_Control}]/gu,'').trim();
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(text)?'':text;
}
function displayName(s) {
  return s && ((s.autoName && views.get(s.id)?.remoteTitle) || s.name);
}
async function rename(s) {
  const previous=displayName(s);
  const name=await ask('重命名会话','只在本机生效。清空名称可恢复自动命名。',previous);
  if(name===false||name===previous)return;
  s.autoName=!name;
  s.name=name||automaticName(s);
  refresh();
}
for(const s of sessions){
  if(legacyKinds)s.kind=legacyKinds[s.kind]||s.kind;
  if(s.kind==='screen-codex'||s.kind==='screen-shell'){
    s.kind=s.kind==='screen-codex'?'codex':'ssh';
    s.needsNewConnection=true;
    if(s.autoName===undefined)s.autoName=!s.name;
    if(!s.name)s.name=automaticName(s);
    delete s.resumeThread;
    delete s.renderer;
  }
  if(s.autoName===undefined){
    s.autoName=!s.name||new RegExp('^'+types[s.kind]+' [1-9]\\d*$').test(s.name);
    if(s.autoName)s.name=automaticName(s);
  }
  if(s.kind==='managed'&&s.voiceThread){
    s.resumeThread=s.voiceThread;
    delete s.voiceThread;
    data.voiceResume=true;
  }
}
delete data.removedVoice;
const voiceButton=$('#voice'), voiceIndicator=$('#voiceIndicator');
if(desktop.windows)voiceButton.hidden=false;
function isLocal(kind) { return kind==='local'||kind==='wsl'; }
function title(s) {
  if(s.kind==='chat')return s.workstation;
  if(isLocal(s.kind))return types[s.kind];
  return s.host+'  /  '+s.cwd;
}
function ask(title,details,value,retry,confirmLabel) {
  const prompt=$('#question'), input=prompt.querySelector('input');
  prompt.querySelector('h2').textContent=title;
  const confirm=prompt.querySelector('[value=ok]');
  confirm.textContent=confirmLabel||'确定';
  confirm.classList.toggle('endChat',!!confirmLabel);
  prompt.querySelector('p').textContent=details;
  input.hidden=value===undefined;
  input.value=value||'';
  const retryButton=prompt.querySelector('[value=retry]');
  retryButton.hidden=!retry;
  retryButton.textContent=retry||'';
  prompt.returnValue='';
  prompt.querySelector('button[type=button]').onclick=()=>prompt.close();
  return new Promise(resolve=>{
    prompt.onclose=()=>{
      if(retry&&prompt.returnValue==='retry')return resolve('retry');
      resolve(prompt.returnValue==='ok'?(input.hidden?true:input.value.trim()):false);
    };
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
  draft:['未发送','Ctrl + Alt + V 粘贴到终端',true],
  cancelled:['已取消',holdHint],
  empty:['未识别到语音',holdHint],
  error:['语音输入失败','请检查设备后重试'],
  unconfirmed:['发送未确认','请先核对会话',true],
};
const monitor=createVoiceMonitor(voicePhases);
let takeStart, voiceClock, voiceDelivery;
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
    preview.dataset.phase=phase;
    const delivered=phase==='sent'&&voiceDelivery?.startedAt===startedAt;
    $('#voicePhase span').textContent=delivered?voiceDelivery.label:label;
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
const pinButton=$('#voicePin');
const routes=[], seenTakes=new Set();
const hotkeyGuardMs=20; // Allow one Windows message timestamp tick plus rounding.
let heldRoute, lastStart=0;
function voiceTarget(id){
  const v=views.get(id);
  if(v?.chat)return v.chat.voiceTarget();
  if(v?.session.kind==='managed' && v.connection && v.session.host===voice.host &&
     voice.connected && v.phase==='终端活动中')return v.agentTarget;
}
function selectedRoute(){
  const pin=data.voicePin;
  const target=voiceTarget(pin?pin.pane:data.active);
  if(pin&&(voice.thread!==pin.anchor||target?.thread!==pin.thread))return null;
  return target||null;
}
// The recorder and WebView share the Windows clock. Focus can change before
// the first preview arrives. Keep only boundaries between eligible targets.
function trackRoute(target){
  const now=Date.now(), last=routes.at(-1);
  if(last?.at>now)routes.length=0;
  else if(last?.target===target)return;
  routes.push({at:now,target});
  if(heldRoute&&Math.abs(heldRoute.startedAt-now)<=hotkeyGuardMs)heldRoute.target=null;
  if(routes.length>128)routes.shift();
}
function targetAt(startedAt){
  if(heldRoute?.startedAt===startedAt)return heldRoute.target;
  if(routes.some(r=>Math.abs(r.at-startedAt)<=hotkeyGuardMs))return null;
  return routes.findLast(r=>r.at<startedAt)?.target||null;
}
function followPreview(message){
  const {phase,startedAt}=message;
  voice.recorder=phase==='offline'?undefined:message.follow===true;
  if(voice.recorder&&['recording','recognizing','sending'].includes(phase)){
    heldRoute={startedAt,target:targetAt(startedAt)};
  }else heldRoute=null;
  renderVoice();
}
async function routeVoice({id,thread,take,startedAt,text}){
  if(!voice?.follow||id!==voice.id||thread!==voice.thread||
     typeof take!=='string'||!/^[0-9a-f]{32}$/.test(take)||seenTakes.has(take))return;
  seenTakes.add(take);
  if(seenTakes.size>128)seenTakes.delete(seenTakes.values().next().value);
  let result={kind:'draft'};
  if(voice.recorder!==false&&Number.isSafeInteger(startedAt)&&startedAt>lastStart&&
     startedAt<=Date.now()&&typeof text==='string'&&text.trim()){
    lastStart=startedAt;
    const target=targetAt(startedAt);
    // Object identity changes on disconnect, thread switch or device change.
    if(target&&voiceTarget(target.pane)===target){
      if(target.kind==='managed')result=target;
      else result={kind:await views.get(target.pane).chat.sendVoice(text,take,startedAt)};
      if(startedAt===lastStart&&(result.kind==='sent'||result.kind==='managed')){
        const label=result.kind==='managed'?'已排队':target.turn?'已追加本轮':'已开始新一轮';
        voiceDelivery={startedAt,label};
      }
    }
  }
  desktop.send({op:'voiceReply',id,take,...result}).catch(()=>notice('未能确认语音投递，请核对原会话'));
}
function renderVoice(){
  if(!voice)return;
  const name=$('#voiceName'), status=$('#voiceStatus');
  pinButton.hidden=!(voice.follow&&voice.recorder);
  if(!voice.follow){
    name.textContent=voice.name?'BBDK · '+voice.name:'BBDK';
    status.textContent='固定 · '+(voice.connected===undefined?'检查输入':voice.connected?'输入已连接':'输入未连接');
    voiceIndicator.classList.toggle('connected',!!voice.connected);
    return;
  }
  const selected=selectedRoute();
  trackRoute(selected);
  if(!voice.recorder){
    name.textContent='BBDK';
    status.textContent=voice.recorder===false?'采集端未启用跟随，可能发往原会话':'采集未连接';
    voiceIndicator.classList.remove('connected');
    return;
  }
  const pinned=!!data.voicePin;
  const target=heldRoute?heldRoute.target:selected;
  const mode=heldRoute?'本段':pinned?'固定':'跟随';
  name.textContent='BBDK · '+(displayName(byId(target?.pane))||'仅预览');
  status.textContent=mode+' · '+(target?(target.kind==='chat'?'直连':'输入已连接'):'不发送');
  voiceIndicator.classList.toggle('connected',!!target);
  pinButton.disabled=!!heldRoute||(!pinned&&!target);
  pinButton.textContent=pinned?'取消固定':'固定';
  pinButton.title=pinned?'恢复跟随当前会话':'将语音固定到当前会话';
  pinButton.setAttribute('aria-pressed',String(pinned));
}
pinButton.onclick=()=>{
  if(data.voicePin)delete data.voicePin;
  else{
    const target=selectedRoute();
    if(!target)return;
    data.voicePin={anchor:voice.thread,pane:target.pane,thread:target.thread};
  }
  renderVoice();
  save();
  refocus();
};
voiceButton.onclick=()=>{
  desktop.send({op:'voiceInfo',id:'000000000000'}).catch(()=>notice('无法连接 WSL 语音服务'));
  notice('正在连接 WSL 中的 BBDK');
};
function fit(v) {
  if(v.chat)return v.chat.resize();
  if(v.term && !v.el.hidden && v.container.clientWidth>40 && v.container.clientHeight>35)v.fit.fit();
}
const nativeNames=new Map([['kitty','Kitty'],['wezterm','WezTerm']]);
const supportsNative = kind => ['local','ssh','codex'].includes(kind);

// Native windows cover the WebView. Hide them while a dialog covers the grid.
function nativeLayout(focus=null) {
  const live=[...views.values()].filter(v=>v.native&&v.phase==='终端活动中');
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
    linkHandler:desktop.windows?{activate:(event,url)=>{
      if(desktop.isOuttray(url))activateLink(event,url);
    }}:null,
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
  if(v.connection||s.needsNewConnection)return;
  v.phase='正在连接';
  v.error.hidden=true;
  s.wait=false;
  v.term?.reset();
  fit(v);
  const onError=e=>notice(String(e));
  if(v.native)v.launchFailed=false;
  const connection=v.native?desktop.nativeTerminal(s,onError):desktop.terminal(s,v.term,()=>exit(s),onError);
  v.connection=connection;
  refresh();
  try{
    await connection.open();
    if(views.get(s.id)!==v || v.connection!==connection)return;
    v.phase='终端活动中';
    if(v.native)nativeLayout(data.active===s.id?s.id:null);
    else connection.resize();
    refresh();
  }catch(error){
    if(views.get(s.id)!==v || v.connection!==connection)return;
    if(v.native)v.launchFailed=true;
    exit(s,String(error));
  }
}
function exit(s,detail) {
  const v=views.get(s.id);
  if(!v)return;
  v.phase='已断开';
  v.agentPhase=undefined;
  v.pending=false;
  v.connection=null;
  v.thread=v.agentTarget=null;
  v.remoteTitle='';
  v.label.title=title(s);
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
    monitor.bind(null);
    voiceButton.hidden=false;
    voiceIndicator.hidden=true;
    pinButton.hidden=true;
    preview.hidden=true;
    clearInterval(voiceClock);
    return notice(detail||'请检查 WSL 语音配置');
  }
  if(op==='voiceInfo'){
    if(!message.thread || !id)return;
    const follow=message.follow!==false;
    if(!voice||voice.thread!==message.thread||voice.id!==id||voice.follow!==follow||voice.host!==message.host){
      routes.length=0;
      heldRoute=null;
      voice={id,thread:message.thread,host:message.host,follow,name:message.name};
      monitor.bind(voice.thread);
      voiceButton.hidden=true;
      voiceIndicator.hidden=false;
      preview.hidden=false;
      renderPreview({phase:'offline',startedAt:0});
      data.voiceResume=true;
      save();
    }
    renderVoice();
    return;
  }
  if(op==='voiceTake')return routeVoice(message);
  if(op==='voicePreview'){
    if(voice && message.thread===voice.thread){
      if(voice.follow)followPreview(message);
      monitor.preview(message.phase,message.metrics,message.startedAt);
      renderPreview(message);
    }
    return;
  }
  if(op==='voiceState'){
    if(voice && id===voice.id){
      voice.connected=message.connected;
      monitor.channel(voice.connected);
      renderVoice();
    }
    return;
  }
  if(!s||s.kind==='chat') return;
  const v=views.get(id);
  if(!v.connection)return;
  if(v.native){
    if(op==='nativeTitle'&&s.kind==='codex')return codexTitle(v,message.title);
    if(op==='nativeExit')return exit(s,detail);
    if(v.el.hidden||$('dialog[open]'))return;
    if(op==='nativeFocus'&&id!==data.active)select(id,false);
    if(op==='nativeKey'&&id===data.active)paneKey(message.code);
    return;
  }
  if(op==='exit')return exit(s,detail);
  if(op==='agentState'&&s.kind==='managed'){
    const {phase,pending,thread}=message;
    const agentPhase=phase==='failed'?'error':phase;
    const remoteTitle=thread?cleanTitle(message.title):'';
    if(agentPhase===v.agentPhase&&pending===v.pending&&thread===v.thread&&remoteTitle===v.remoteTitle)return;
    if(pending&&(!v.pending||thread!==v.thread||agentPhase!==v.agentPhase))s.wait=true;
    v.pending=pending;
    v.remoteTitle=remoteTitle;
    v.agentPhase=agentPhase;
    if(thread!==v.thread){
      v.thread=thread;
      v.agentTarget=typeof thread==='string'&&/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(thread)
        ? {kind:'managed',pane:s.id,thread} : null;
    }
    v.label.title=[remoteTitle,s.host,s.cwd,thread].filter(Boolean).join(' · ');
    refresh();
  }
  if(op==='output')v.term.write(Uint8Array.from(atob(bytes),c=>c.charCodeAt(0)));
});
const available=desktop.nativeAvailable();
async function reconnectPane(v) {
  const s=v.session;
  if(s.needsNewConnection){
    const program=s.kind==='codex'?'Codex 会话':'Shell';
    const details='将通过本机 SSH 连接 '+s.host+'，在 '+(s.cwd||'~')+' 启动新的 '+program+'。无法恢复原进程。';
    if(!await ask('新建普通 SSH 连接？',details)||views.get(s.id)!==v)return;
    delete s.needsNewConnection;
    v.reconnect.title='重新连接';
    v.reconnect.setAttribute('aria-label',v.reconnect.title);
  }
  if(v.native&&(s.renderer!==(await available)||v.launchFailed)){
    const retry=v.launchFailed?'重试 '+v.native:null;
    const choice=await ask('无法使用 '+v.native,'要将此窗格改用 xterm.js 并重新连接吗？',undefined,retry);
    if(!choice)return;
    if(choice!=='retry'){
      delete s.renderer;
      v.dispose();
      createView(s);
    }
  }
  select(s.id);
  start(s);
}
function removePane(v,focus=false) {
  const s=v.session;
  if(views.get(s.id)!==v)return;
  v.dispose();
  sessions.splice(sessions.indexOf(s),1);
  data.visible=data.visible.filter(id=>id!==s.id);
  if(data.active===s.id)data.active=data.visible[0]||sessions[0]?.id||null;
  layout(focus);
}
function createView(s) {
  const native=supportsNative(s.kind)&&nativeNames.get(s.renderer);
  const direct=s.kind==='chat';
  const el=add(grid,'article');
  const bar=add(el,'div','bar');
  const dot=add(bar,'i','dot');
  const label=add(bar,'span','ellipsis');
  label.title=title(s)+(direct?' · '+s.thread:'');
  if(native)add(bar,'span','renderer',native);
  action(bar,'edit','重命名',()=>rename(s));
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
  if(!direct&&!native){
    action(bar,'copy','复制选区',()=>clipboard(true));
    action(bar,'paste','粘贴',()=>clipboard(false));
  }
  if(direct){
    const width=action(bar,'width','铺满窗格',()=>{
      s.wide=!s.wide;
      syncWidth();
      v.chat.resize();
      save();
    });
    width.className='chatWidth';
    function syncWidth(){
      el.classList.toggle('wide',!!s.wide);
      width.title=s.wide?'恢复标准宽度':'铺满窗格';
      width.setAttribute('aria-label',width.title);
    }
    syncWidth();
  }
  const flag=action(bar,'flag','切换待处理标记',()=>{s.wait=!s.wait;refresh()});
  const connectLabel=direct?'刷新聊天':s.needsNewConnection?'新建普通 SSH 连接':'重新连接';
  const reconnect=action(bar,'reconnect',connectLabel,()=>reconnectPane(v));
  const endChat=direct&&add(bar,'button','endChat','结束会话');
  action(bar,'x',direct?'从本机移除':'移除会话',async()=>{
    const warning=direct?'未发送的内容会丢失。'+(v.agentPhase==='closed'?'':'工作站会话仍然保留。'):
      v.connection?'连接将断开，正在运行的命令可能中止。':'仅移除本机窗格。';
    if(!await ask((direct?'从本机移除':'移除')+'「'+displayName(s)+'」？',warning))return;
    removePane(v,true);
  });
  const error=add(el,'div','error');
  error.hidden=true;
  const container=add(el,'div',direct?'chat':'term');
  const v={session:s,container,label,el,error,dot,flag,reconnect,native,endChat,phase:'准备中',
    dispose(){
      v.connection?.close();
      observer.disconnect();
      v.term?.dispose();
      el.remove();
      views.delete(s.id);
    }
  };
  views.set(s.id,v);
  const observer=new ResizeObserver(()=>native?nativeLayout():fit(v));
  el.onpointerdown=e=>{
    if(!e.target.closest('button') && (native||data.active!==s.id))select(s.id);
  };
  let term;
  if(direct){
    v.chat=chat.pane(v);
    observer.observe(v.chat.history);
    v.chat.input.addEventListener('focus',()=>{
      if(data.active!==s.id)select(s.id,false);
    });
    return;
  }
  observer.observe(container);
  v.phase='已断开';
  error.hidden=false;
  error.textContent=s.needsNewConnection?'旧窗格已断开，无法恢复原进程。点击上方 ↻ 新建普通 SSH 连接。':
    s.resumeThread?'点击上方 ↻ 恢复此 Codex 会话。':
    isLocal(s.kind)?'点击上方 ↻ 打开本地终端。':'点击上方 ↻ 重新连接远程终端。';
  if(native)return;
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
  if(s.kind==='codex'){
    term.onTitleChange(value=>codexTitle(v,value));
  }
  term.onBell(()=>{s.wait=true;refresh()});
  term.attachCustomKeyEventHandler(e=>{
    if(desktop.windows&&e.code==='KeyV'&&e.ctrlKey&&e.altKey&&!e.shiftKey&&!e.metaKey){
      e.preventDefault();
      if(e.type!=='keydown'||e.repeat||e.isComposing||$('dialog[open]')||
         data.active!==s.id||document.activeElement!==term.textarea)return false;
      const text=transcript.textContent.replace(/[\p{Cc}\u2028\u2029]+/gu,' ').trim();
      if(!v.connection||v.phase!=='终端活动中')notice('请先连接终端');
      else if(!voice||preview.hidden||preview.dataset.phase!=='draft'||!text)notice('没有未发送的语音草稿');
      else term.paste(text);
      return false;
    }
    if(!desktop.mac&&e.ctrlKey&&e.shiftKey&&['KeyC','KeyV'].includes(e.code)){
      e.preventDefault();
      if(e.type==='keydown') clipboard(e.code==='KeyC');
      return false;
    }
    return true;
  });
  term.textarea.addEventListener('focus',()=>{if(data.active!==s.id) select(s.id)});
}
const terminalPhases=new Map([
  ['Ready','idle'],['Starting','starting'],['Working','running'],['Thinking','running'],
  ['Running','running'],['Waiting','waiting'],['Approval','approval'],['Question','question'],
]);
function codexTitle(v,value){
  if(!v.connection||views.get(v.session.id)!==v)return;
  const s=v.session;
  const [status,...parts]=value.split(' | ');
  const phase=terminalPhases.get(status);
  const text=cleanTitle(phase?parts.join(' | '):v.native?'':value);
  if(text===v.remoteTitle&&phase===v.agentPhase)return;
  v.agentPhase=phase;
  v.remoteTitle=text;
  v.label.title=[text,title(s)].filter(Boolean).join(' · ');
  refresh();
}
function displaySize(){
  const term=views.get(data.active)?.term;
  $('#size').textContent=term?term.cols+' × '+term.rows:'';
}
const agentLabels={
  starting:'启动中',idle:'就绪',running:'运行中',done:'已完成',error:'失败',interrupted:'已中断',
  approval:'待授权',question:'待回答',waiting:'待回应'
};
// A shared thread can appear in both chat and a managed terminal.
// An idle input alone cannot override an explicit outcome or pending work.
const activityPriority=['idle','done','interrupted','error','starting','running','waiting','question','approval'];
function showActivity(agents){
  const phases=[...agents.values()];
  const unknown=phases.filter(phase=>!phase).length;
  $('#agents').textContent=agents.size;
  $('#running').textContent=phases.filter(phase=>phase==='running').length;
  $('#completed').textContent=phases.filter(phase=>phase==='done').length;
  $('#activity').title='当前工作区已连接的 Codex 会话，同一会话只计一次。已完成只统计最近一轮确认完成的会话。'+
    (unknown?'\n其中 '+unknown+' 个会话的执行状态未知。':'');
}
function refresh() {
  displaySize();
  renderVoice();
  const nav=$('nav');
  const top=nav.scrollTop;
  nav.replaceChildren();
  const groups=new Map(), agents=new Map();
  let status='暂无会话', statusTitle=status;
  for(const s of sessions) {
    const v=views.get(s.id);
    const agent=s.kind==='chat'||s.kind==='managed'||s.kind==='codex';
    const live=v.chat?v.open&&v.agentPhase!=='closed':v.phase==='终端活动中';
    const key=agent&&live&&((v.chat?s.thread:v.thread)||v);
    if(key){
      const phase=Object.hasOwn(agentLabels,v.agentPhase)?v.agentPhase:undefined;
      const previous=agents.get(key);
      if(!agents.has(key)||activityPriority.indexOf(phase)>activityPriority.indexOf(previous))agents.set(key,phase);
    }
    const group=s.kind==='chat'?'直连 · '+s.workstation:isLocal(s.kind)?types[s.kind]:s.host;
    if(!groups.has(group))groups.set(group,[]);
    groups.get(group).push({s,v,agent,live,key});
  }
  showActivity(agents);
  for(const [name,items] of groups) {
    add(nav,'h3','',name);
    for(const {s,v,agent,live,key} of items){
      const phase=agents.get(key);
      const state=key?agentLabels[phase]||'已连接 · 执行状态未知':live?'已连接':v.phase;
      const detail=s.wait?state+' · 待处理':state;
      const tooltip=phase&&!s.wait?'已连接 · '+state:detail;
      const active=data.active===s.id;
      if(active){
        statusTitle=types[s.kind]+' · '+detail;
        status=phase==='done'?types[s.kind]+(s.wait?' · 待处理':''):statusTitle;
      }
      const label=displayName(s);
      v.label.textContent=label;
      const b=action(nav,v.chat?'chat':agent?'code':'terminal',label+' · '+tooltip,()=>select(s.id));
      b.classList.toggle('current',active);
      add(b,'span','ellipsis',label);
      if(key&&phase!=='done')add(b,'span','activity-label',agentLabels[phase]||'未知').dataset.phase=phase||'unknown';
      action(add(nav,'span','rename'),'edit','重命名「'+label+'」',()=>rename(s));
      const cls='dot'+(s.wait?' wait':live?' live':'');
      add(b,'i',cls);
      v.dot.className=cls;
      v.dot.title=tooltip;
      v.flag.classList.toggle('marked',!!s.wait);
      v.reconnect.hidden=!v.chat&&v.phase!=='已断开';
      v.el.classList.toggle('current',active);
    }
  }
  nav.scrollTop=top;
  const active=byId(data.active);
  $('#crumb').textContent=active?title(active)+'  /  '+displayName(active):'工作台';
  $('#status').textContent=status;
  $('#status').title=statusTitle;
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
    // Don't send keys to the previous PTY while the native window takes focus.
    if(v.native&&document.activeElement?.closest('article'))document.activeElement.blur();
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
const renderer=$('#renderer'), kindSelect=$('#kind');
function restoreRenderer(){
  renderer.value=data.preferredRenderer||'xterm';
  if(!renderer.value)renderer.value='xterm';
}
function rendererChoices(){
  const enabled=renderer.options.length>1&&supportsNative(kindSelect.value);
  renderer.disabled=$('#rendererField').hidden=!enabled;
}
available.then(id=>{
  const name=nativeNames.get(id);
  if(!name)return;
  renderer.add(new Option(name+' · 本机配置',id));
  restoreRenderer();
  rendererChoices();
});
const tunnelLabels={off:'已关闭',starting:'连接中',connected:'已连接',retrying:'重连中',unconfigured:'未配置'};
let tunnelTimer, tunnelRequest=0;
function hideTunnel(){
  $('#tunnel').hidden=true;
  clearTimeout(tunnelTimer);
  tunnelRequest++;
}
dialog.addEventListener('close',hideTunnel);
async function updateTunnel(action='status'){
  const request=++tunnelRequest;
  clearTimeout(tunnelTimer);
  const button=$('#tunnelToggle'), label=$('#tunnelState');
  if(action!=='status')button.disabled=true;
  let result;
  try {
    result=await desktop.reverseTunnel(action);
  } catch(error) {
    result={state:'error',detail:String(error)};
  }
  if(request!==tunnelRequest||!dialog.open)return;
  const {state,host,detail}=result;
  label.textContent=tunnelLabels[state]||'查询失败';
  label.classList.toggle('connected',state==='connected');
  $('#tunnelTarget').textContent=host?host+' · 127.0.0.1:2222 → WSL:22':'';
  $('#tunnelDetail').textContent=detail||(state==='unconfigured'?'请在 WSL 配置 ~/.config/workspace/tunnel.json':'');
  const active=['starting','connected','retrying'].includes(state);
  button.textContent=active?'停止':'开启';
  button.disabled=!active&&state!=='off';
  button.onclick=()=>updateTunnel(active?'stop':'start');
  tunnelTimer=setTimeout(()=>updateTunnel(),3000);
}
const standard='普通连接（SSH）';
const modes={
  gui:{goal:'codex',hint:'在聊天框中输入，直连工作站上的 Codex。',choices:{chat:'直连聊天'}},
  tui:{goal:'codex',hint:'在终端中输入，使用工作站上的 Codex。',choices:{
    codex:standard,managed:'托管与语音输入（WSL）'
  }},
  local:{goal:'terminal',hint:'在本机打开命令行。',choices:{local:'本地终端'}},
  wsl:{goal:'terminal',hint:'使用内置终端打开默认 WSL 发行版。',choices:{wsl:'本地 WSL'}},
  ssh:{goal:'terminal',hint:'通过 SSH 连接远程主机，在命令行中输入。',choices:{ssh:standard}}
};
if(!desktop.windows){
  delete modes.tui.choices.managed;
  delete modes.wsl;
}
const modeButtons=document.querySelectorAll('#modes button');
function chooseMode(mode,browse=false){
  const {goal,hint,choices}=modes[mode];
  for(const button of modeButtons){
    button.hidden=modes[button.dataset.mode]?.goal!==goal;
    button.setAttribute('aria-pressed',button.dataset.mode===mode);
  }
  $('#modeHint').textContent=hint;
  kindSelect.replaceChildren(...Object.entries(choices).map(([value,label])=>new Option(label,value)));
  $('#advanced').open=false;
  $('#advanced').hidden=kindSelect.options.length===1;
  renderKind(browse);
}
function renderKind(browse=false){
  const kind=kindSelect.value, direct=kind==='chat', local=isLocal(kind);
  rendererChoices();
  $('#advanced summary span').textContent=kindSelect.selectedIndex>0?' · '+kindSelect.selectedOptions[0].text:'';
  $('#remote').hidden=$('#host').disabled=$('#cwd').disabled=local||direct;
  $('#chatSetup').hidden=!direct;
  $('#nameField').hidden=direct;
  $('#submit').disabled=false;
  $('#submit').textContent=modes.tui.choices[kind]?'打开 Codex':'打开终端';
  if(direct)return chat.setup(false,browse);
  $('#pairCode').value='';
  const hints={
    managed:'使用内置终端，经 WSL 启动 agent-done。连接语音服务后可向托管会话输入。',
    ssh:'首次连接时，请在终端中核对主机指纹。',
    codex:'关闭终端会断开连接。'
  };
  $('#hint').textContent=hints[kind]||'';
}
kindSelect.onchange=()=>renderKind();
for(const button of modeButtons)button.onclick=()=>{
  if(button.getAttribute('aria-pressed')!=='true')chooseMode(button.dataset.mode);
};
function show(view,browse=false){
  const settings=view==='settings', choosing=view==='choose', creating=!!modes[view];
  hideTunnel();
  $('#goals').hidden=!choosing;
  $('#creation').hidden=$('#back').hidden=!creating;
  $('#settingsChat').hidden=!settings;
  $('#title').textContent=choosing?'新建':settings?'连接设置':
    modes[view].goal==='codex'?'Codex 会话':'普通终端';
  $('#name').value=$('#pairCode').value='';
  $('#host').value=data.host;
  $('#cwd').value=data.cwd;
  restoreRenderer();
  $('#submit').hidden=choosing;
  if(creating)chooseMode(view,browse);
  else{
    kindSelect.replaceChildren();
    $('#advanced').hidden=true;
    $('#remote').hidden=$('#host').disabled=$('#cwd').disabled=choosing;
    $('#hint').textContent=settings?'默认值只影响新建的远程会话。':'';
    $('#submit').disabled=choosing;
    $('#submit').textContent='保存';
  }
  if(!dialog.open)showModal(dialog);
  if(choosing){
    const paired=!$('#stationChats').hidden;
    $('#continueChat').hidden=$('#openTui').hidden=!paired;
    const codex=$('#goals [data-goal=codex]');
    const title=paired?'新建聊天':'Codex 会话';
    codex.setAttribute('aria-label',title);
    codex.querySelector('strong').textContent=title;
    codex.querySelector('span').textContent=paired?'在工作站上开始新会话':'在聊天框或终端中使用';
    $('#goals button:not([hidden])').focus();
  }
  if(creating)$('#modes [aria-pressed=true]').focus();
  if(settings&&desktop.windows){
    $('#tunnel').hidden=false;
    $('#tunnelState').textContent='检查中';
    $('#tunnelToggle').disabled=true;
    $('#tunnelDetail').textContent=$('#tunnelTarget').textContent='';
    updateTunnel();
  }
}
$('#new').onclick=$('#back').onclick=()=>show('choose');
for(const button of document.querySelectorAll('[data-goal]')){
  button.onclick=()=>show(button.dataset.goal==='terminal'?'local':$('#stationChats').hidden?'tui':'gui');
}
$('#stationChats').hidden=!data.preferChat&&!sessions.some(s=>s.kind==='chat');
$('#openTui').onclick=()=>show('tui');
$('#continueChat').onclick=$('#stationChats').onclick=()=>show('gui',true);
$('#settingsChat').onclick=()=>show('gui');
$('#settings').onclick=()=>show('settings');
$('#cancel').onclick=()=>dialog.close();
$('form').onsubmit=e=>{
  e.preventDefault();
  if($('#submit').disabled)return;
  const kind=kindSelect.value;
  if(kind==='chat')return chat.submit();
  const host=$('#host').value.trim(), cwd=$('#cwd').value.trim();
  if(!isLocal(kind)){
    if(!host||!cwd)return;
    data.host=host;
    data.cwd=cwd;
  }
  dialog.close();
  if(!kind){save();return}
  const fields=isLocal(kind)?{kind}:{kind,host,cwd};
  if(supportsNative(kind)&&!renderer.disabled){
    data.preferredRenderer=renderer.value;
    if(nativeNames.has(renderer.value))fields.renderer=renderer.value;
  }
  addSession(fields);
};
function addSession(fields,name=$('#name').value.trim(),remoteTitle='') {
  const id=Array.from(crypto.getRandomValues(new Uint8Array(6)),n=>n.toString(16).padStart(2,'0')).join('');
  const s={id,name:name||automaticName(fields),autoName:!name,...fields};
  sessions.push(s);
  createView(s);
  views.get(id).remoteTitle=remoteTitle;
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
if(desktop.windows&&data.voiceResume){
  desktop.send({op:'voiceInfo',id:'000000000000'}).catch(()=>notice('无法恢复语音连接，请点击底栏重试'));
}

async function refreshQuota() {
  const box=$('#quota');
  try {
    const quota=await desktop.codexQuota();
    box.replaceChildren();
    box.title='';
    if(!quota){box.hidden=true;return}
    const details=['Codex · '+quota.host];
    for(const {minutes,remaining,reset} of quota.windows){
      const period=minutes===10080?'周':minutes%60===0?(minutes/60)+' 小时':minutes+' 分钟';
      const line=add(box,'div','',(box.childElementCount?'':'Codex ')+period+'剩余');
      add(line,'strong','',remaining+'%');
      if(reset)details.push(period+'额度重置于 '+new Date(reset*1000).toLocaleString());
    }
    if(quota.unlimited||quota.balance!=null){
      const line=add(box,'div','',box.childElementCount?'额外点数':'Codex 额外点数');
      add(line,'strong','ellipsis',quota.unlimited?'不限':quota.balance);
    }
    box.title=details.join('\n');
  }catch{
    box.title='';
    box.textContent='Codex 额度暂不可用';
  }
  box.hidden=false;
  setTimeout(refreshQuota,5*60*1000);
}
refreshQuota();
