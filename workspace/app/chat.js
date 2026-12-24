'use strict';

function chatController(){
  const requests=new Map();
  const matches=(session,info)=>session.workstation===info.workstation&&session.stationKey===info.station_key;
  const labels={idle:'空闲',waiting:'待处理',running:'执行中',closed:'已结束'};
  const errors={
    unpaired:'请从「直连聊天」配对工作站。',invalid_pairing:'配对码无效或不属于本机，请重新核对。',
    offline:'工作站离线，请检查 agent-done 服务。',forbidden:'工作站未授权此操作，请检查设备权限。',
    unavailable:'工作站暂时无法处理请求。',connection:'连接失败，请检查网络或刷新重试。',
    timeout:'连接超时，请刷新重试。',not_found:'该会话已结束。',busy:'会话忙，请稍后再试。',
    invalid_request:'请求无效，请核对本机时间和工作站版本。',expired:'操作已过期，请核对本机时间。',
    not_received:'工作站未收到请求，可重新提交。',unknown:'结果尚未确认，请查询状态，避免重复提交。',
    storage:'无法读取或保存本机设备信息，请检查当前用户目录。',
    different_station:'此面板属于其他工作站，请打开当前工作站的会话。',
    rate_limited:'操作过于频繁，请稍后重试。',
    helper:'直连组件不可用，请检查 Workspace 安装文件。',
  };
  const explain=code=>Object.hasOwn(errors,code)?errors[code]:'直连失败，请刷新重试。';

  function call(method,params={}){
    const id=requestId();
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{requests.delete(id);reject('timeout')},25000);
      requests.set(id,msg=>{
        clearTimeout(timer);
        if(msg.error)reject(msg.error);
        else resolve(msg.result);
      });
      desktop.send({op:'remote',id,method,params}).catch(()=>receive({op:'remote',id,error:'helper'}));
    });
  }
  let eventTimer;
  function receive(msg){
    if(msg.op==='remoteChanged'){
      eventTimer??=setTimeout(()=>{eventTimer=null;sync(true)},400);
      return;
    }
    requests.get(msg.id)?.(msg);
    requests.delete(msg.id);
  }
  async function list(){
    const records=new Map(), seen=new Set();
    let cursor;
    do{
      if(seen.has(cursor))throw 'unavailable';
      seen.add(cursor);
      const page=await call('sessions.list',{limit:50,cursor});
      for(const item of page.items)records.set(item.session_id,item);
      cursor=page.next_cursor;
    }while(cursor);
    return records;
  }
  // Keep uncertain intents in memory. A second click asks for the result, never resubmits.
  async function write(intent,method,params){
    const sending=method==='messages.send';
    const status=sending?'messages.status':'sessions.create.status';
    let reply;
    if(!intent.query){
      intent.query={idempotency_key:requestId(),expires_at_ms:Date.now()+120000};
      if(sending)intent.query.session_id=params.session_id;
      try{reply=await call(method,{...params,...intent.query})}
      catch(code){
        if(['invalid_request','forbidden','not_found','unavailable','busy','unpaired'].includes(code)){
          delete intent.query;
          throw code;
        }
      }
    }
    if(!reply || reply.status==='unknown'){
      try{reply=await call(status,intent.query)}
      catch{throw 'unknown'}
    }
    if(sending && reply.session_id!==intent.query.session_id)throw 'unknown';
    if(['not_received','expired'].includes(reply.status)){
      delete intent.query;
      throw reply.status;
    }
    if(sending?reply.status!=='accepted':reply.status!=='created'||!reply.session_id)throw 'unknown';
    delete intent.query;
    return reply.session_id;
  }

  const target=$('#chatSession'), submitButton=$('#submit'), warning=$('#chatWarning');
  const publicKey=$('#publicKey'), pairCode=$('#pairCode');
  const creation={};
  let revision=0, device, pairing=false, generation=0;
  function describe(){
    const opening=!!target.value;
    submitButton.textContent=opening?'打开聊天':creation.query?'查询新建结果':'新建聊天';
    $('#hint').textContent=opening?'连接工作站现有会话，关闭面板后会话仍然保留。':'新会话将在工作站用户主目录启动，无需 WSL 或 SSH。';
  }
  target.onchange=describe;
  $('#copyKey').onclick=async()=>{
    publicKey.select();
    try{
      await desktop.writeText(publicKey.value);
      warning.textContent='公钥已复制';
    }catch{warning.textContent='已选中公钥，请使用系统复制快捷键。'}
  };
  pairCode.oninput=()=>{submitButton.disabled=!pairCode.value.trim()};
  $('#reloadChat').onclick=()=>setup();
  $('#rePair').onclick=()=>setup(true);
  dialog.addEventListener('close',()=>{revision++;pairCode.value=''});
  dialog.addEventListener('cancel',e=>{if($('#cancel').disabled)e.preventDefault()});
  async function setup(showKey=false){
    const current=++revision;
    const currentDialog=()=>current===revision && $('#kind').value==='chat' && dialog.open;
    $('#rePair').hidden=$('#pairing').hidden=$('#chatTarget').hidden=$('#nameField').hidden=true;
    submitButton.disabled=true;
    submitButton.textContent='正在检查';
    warning.textContent=$('#hint').textContent=pairCode.value='';
    $('#station').textContent='检查本机配对信息…';
    try{
      const info=showKey?device:await call('info');
      if(!currentDialog())return;
      device=info;
      if(!info.paired||showKey){
        $('#station').textContent=info.paired?'重新配对 · '+info.workstation:'配对 agent-done 工作站';
        publicKey.value=info.public_key;
        $('#pairing').hidden=false;
        submitButton.textContent='配对';
        $('#hint').textContent=info.paired?'成功后将替换现有配对。点击刷新返回。':'配对后，可直接与工作站上的 Codex 聊天。';
        return;
      }
      $('#station').textContent='已配对 · '+info.workstation;
      $('#rePair').hidden=false;
      const caps=await call('workstation.capabilities');
      if(!currentDialog())return;
      const records=await list();
      if(!currentDialog())return;
      target.replaceChildren();
      if(caps.can_create_session || creation.query)target.add(new Option(creation.query?'查询上次新建结果':'新建 Codex 会话',''));
      for(const item of records.values()){
        const status=labels[item.state]||'未知';
        const mode=item.can_send_message?'':' · 只读';
        const title=item.title || item.session_id;
        target.add(new Option(status+mode+' · '+title+' · '+(item.cwd||item.session_id),item.session_id));
      }
      if(!target.length){
        warning.textContent='暂无可用会话。请为本机授予新建会话的权限。';
        submitButton.textContent='打开聊天';
        return;
      }
      $('#chatTarget').hidden=$('#nameField').hidden=false;
      submitButton.disabled=false;
      describe();
    }catch(code){
      if(!currentDialog())return;
      if($('#rePair').hidden)$('#station').textContent='读取配对信息失败';
      warning.textContent=explain(code);
      submitButton.textContent='暂不可用';
    }
  }
  async function submit(){
    if(submitButton.disabled)return;
    const lock=busy=>{
      for(const field of ['#kind','#cancel','#rePair','#reloadChat','#chatSession','#submit','#pairCode','#name']){
        $(field).disabled=busy;
      }
    };
    if(!$('#pairing').hidden && [...views.values()].some(v=>v.chat?.sending())){
      warning.textContent='请等待正在提交的消息返回结果，再进行配对。';
      return;
    }
    lock(true);
    warning.textContent='';
    if(!$('#pairing').hidden){
      submitButton.textContent='配对中…';
      pairing=true;
      generation++;
      try{
        const info=await call('pair',{code:pairCode.value.trim()});
        if(info.workstation!==device.workstation||info.station_key!==device.station_key)delete creation.query;
        device=info;
        data.preferChat=true;
        save();
        for(const v of views.values())if(v.chat&&!matches(v.session,info))v.chat.offline('different_station');
      }catch(code){
        warning.textContent=explain(code);
        submitButton.textContent='配对';
        return;
      }finally{pairing=false;lock(false)}
      setup();
      sync(true);
      return;
    }
    const workstation=device.workstation, stationKey=device.station_key;
    submitButton.textContent='连接中…';
    try{
      const thread=target.value || await write(creation,'sessions.create',{});
      const prior=sessions.find(s=>s.kind==='chat'&&matches(s,device)&&s.thread===thread);
      dialog.close();
      if(prior){select(prior.id);sync(true)}
      else addSession({kind:'chat',workstation,stationKey,thread});
    }catch(code){warning.textContent=explain(code)}
    finally{lock(false);describe()}
  }

  function pane(v){
    const {container,session}=v;
    const history=add(container,'div','history');
    const more=add(history,'button','','加载更早的消息');
    more.hidden=true;
    const body=add(history,'div','messages');
    const composer=add(container,'div','composer');
    const input=add(composer,'textarea');
    input.rows=2;
    input.placeholder='给 Codex 发消息';
    input.setAttribute('aria-label','给 Codex 发消息');
    const row=add(composer,'div','row');
    const hint=add(row,'span');
    const button=add(row,'button','primary','发送');
    const intent={};
    const session_id=session.thread;
    let writable=false, busy=false, status='正在连接', updated, cursor;
    function controls(){
      hint.textContent=intent.query&&!busy?explain('unknown'):status;
      button.textContent=busy?'请稍候':intent.query?'查询结果':'发送';
      input.readOnly=busy||!!intent.query;
      button.disabled=busy||!intent.query&&(!writable||!input.value.trim());
    }
    controls();
    input.oninput=controls;
    input.onkeydown=e=>{
      if(e.key!=='Enter'||e.isComposing||e.shiftKey||e.repeat)return;
      e.preventDefault();
      if(!intent.query)button.click();
    };
    button.onclick=async()=>{
      if(button.disabled)return;
      const text=input.value;
      if(new TextEncoder().encode(text).length>16384){
        hint.textContent='消息超过 16 KiB，请分开发送。';
        return;
      }
      busy=true;
      controls();
      try{
        await write(intent,'messages.send',{session_id,text});
        input.value='';
        writable=false;
        status='已发送，等待工作站更新…';
        sync(true);
      }catch(code){
        v.error.hidden=false;
        v.error.textContent=explain(code);
      }finally{busy=false;controls()}
    };
    let messages=[], lastPage='', loading;
    async function load(older=false){
      if(loading)await loading;
      if(older&&!cursor)return;
      loading=loadPage(older);
      try{await loading}finally{loading=null}
    }
    async function loadPage(older){
      const version=generation;
      const page=await call('history.page',{session_id,limit:30,cursor:older?cursor:undefined});
      if(version!==generation)return;
      const signature=JSON.stringify(page);
      if(!older && signature===lastPage)return;
      if(older){
        messages.push(...page.items);
        cursor=page.next_cursor;
      }else{
        lastPage=signature;
        const overlap=messages.findIndex(m=>m.message_id===page.items.at(-1)?.message_id);
        if(page.next_cursor && overlap>=0 && overlap<messages.length-1){
          messages=page.items.concat(messages.slice(overlap+1));
        }else{
          messages=page.items;
          cursor=page.next_cursor;
        }
      }
      const oldHeight=history.scrollHeight;
      const bottom=oldHeight-history.scrollTop-history.clientHeight<20;
      const fragment=document.createDocumentFragment();
      for(const item of messages.slice().reverse()){
        const p=add(fragment,'p',item.role==='user'?'user':'assistant',item.text);
        if(item.truncated)add(p,'small','','此条消息已截断');
      }
      body.replaceChildren(fragment);
      more.hidden=!cursor;
      if(!cursor&&!body.children.length)add(body,'div','empty','开始和 Codex 聊天');
      if(older)history.scrollTop+=history.scrollHeight-oldHeight;
      else if(bottom)history.scrollTop=history.scrollHeight;
    }
    more.onclick=async()=>{
      more.disabled=true;
      try{await load(true)}
      catch(code){notice(explain(code))}
      finally{more.disabled=false}
    };
    function offline(code){
      if(code==='different_station'){
        body.replaceChildren();
        messages=[];
        lastPage='';
        cursor=null;
        more.hidden=true;
        delete intent.query;
      }
      writable=false;
      v.open=false;
      v.phase='已断开';
      status=explain(code);
      controls();
    }
    async function update(item,force){
      if(!item)return offline('not_found');
      const waiting=item.state==='waiting';
      if(waiting&&!v.pending)session.wait=true;
      v.pending=waiting;
      writable=item.state==='idle'&&!!item.can_send_message;
      v.phase=labels[item.state]||'未知';
      v.label.title=[item.title,item.cwd,session_id].filter(Boolean).join(' · ');
      status=writable?'Enter 发送 · Shift + Enter 换行':waiting?'请在工作站或手机处理待办':item.state==='running'?'Codex 正在执行…':'当前会话只读';
      controls();
      if(!v.el.hidden && (force||!v.open||updated!==item.updated_at_ms)){
        try{
          await load();
          updated=item.updated_at_ms;
          v.error.hidden=true;
        }catch(code){return offline(code)}
      }
      v.open=true;
    }
    return {input,update,offline,sending:()=>busy};
  }
  let syncing=false, queued=false;
  async function sync(force=false){
    if(pairing)return;
    if(syncing){queued=true;return}
    const panes=[...views.values()].filter(v=>v.chat);
    if(!panes.length)return;
    syncing=true;
    const version=generation;
    try{
      const info=await call('info');
      if(version!==generation)return;
      if(!info.paired)throw 'unpaired';
      const records=await list();
      for(const v of panes){
        if(version!==generation)break;
        if(!matches(v.session,info))v.chat.offline('different_station');
        else await v.chat.update(records.get(v.session.thread),force);
      }
    }catch(code){if(version===generation)for(const v of panes)v.chat.offline(code)}
    finally{
      syncing=false;
      refresh();
      if(queued){queued=false;sync(true)}
    }
  }
  setInterval(()=>{if(!document.hidden)sync()},15000);
  return {pane,sync,setup,submit,receive};
}
