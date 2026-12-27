'use strict';

function chatController(){
  const requests=new Map();
  const matches=(session,info)=>session.workstation===info.workstation&&session.stationKey===info.station_key;
  const labels={idle:'空闲',waiting:'待处理',running:'执行中',closed:'已结束'};
  const errors={
    unpaired:'请在「连接设置」中配对工作站。',invalid_pairing:'配对码无效或不属于本机，请重新核对。',
    offline:'工作站离线，请检查 agent-done 服务。',forbidden:'工作站未授权此操作，请检查设备权限。',
    unavailable:'工作站暂时无法处理请求。',connection:'连接失败，请检查网络或刷新重试。',
    timeout:'连接超时，请刷新重试。',not_found:'工作站当前没有此会话，请刷新确认。',busy:'会话忙，请稍后再试。',
    invalid_request:'请求无效，请核对本机时间和工作站版本。',expired:'操作已过期，请核对本机时间。',
    not_received:'工作站未收到请求，可重新提交。',unknown:'结果尚未确认，请查询状态，避免重复提交。',
    storage:'无法读取或保存本机设备信息，请检查当前用户目录。',
    different_station:'此面板属于其他工作站，请打开当前工作站的会话。',
    rate_limited:'操作过于频繁，请稍后重试。',
    helper:'直连组件不可用，请检查 Workspace 安装文件。',
  };
  const explain=code=>Object.hasOwn(errors,code)?errors[code]:'直连失败，请刷新重试。';

  function call(method,params={},timeout=25000){
    const id=requestId();
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{requests.delete(id);reject('timeout')},timeout);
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
  async function write(intent,method,params,lookup=true){
    const sending=method==='messages.send'||method==='messages.steer';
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
      if(!lookup)throw 'unknown';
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
  const readOnlyHint='此会话只读，请回原窗口输入。';
  const creation={};
  const endSelected=$('#endSelected');
  let closing=false;
  function canClose(item){
    return item?.can_close_session===true && (item.state==='idle'||
      item.state==='running'&&typeof item.close_turn_id==='string'&&!!item.close_turn_id);
  }
  function lock(busy){
    for(const field of ['#modes','#back','#kind','#cancel','#rePair','#reloadChat','#chatSession','#submit','#pairCode','#name','#endSelected']){
      $(field).disabled=busy;
    }
  }
  async function closeSession(item,station,pane){
    if(!canClose(item)||closing||pairing)return;
    const version=generation, session_id=item.session_id;
    const running=item.state==='running', title=cleanTitle(item.title)||session_id;
    const affected=[...views.values()].filter(v=>v.chat&&v.session.thread===session_id&&
      station.workstation===v.session.workstation&&station.stationKey===v.session.stationKey);
    const feedback=text=>{if(pane)notice(text);else warning.textContent=text};
    if(affected.some(v=>v.chat.sending()))return feedback('请等待正在提交的消息返回结果，再结束会话。');
    const message=(running?'将中断当前任务。':'')+
      '所有设备都会移除此会话，Codex 历史记录保留。草稿和排队消息将停止发送，请先复制保存。';
    const local=pane&&displayName(pane.session);
    const name=local&&local!==title?local+' · '+title:title;
    closing=true;
    for(const v of affected)v.chat.hold(true);
    try{
      if(!await ask('结束「'+name+'」？',message,undefined,undefined,running?'中断并结束':'结束会话'))return;
      if(!pane)lock(true);
      for(const v of affected)v.chat.pauseQueue();
      const info=await call('info');
      if(version!==generation||!info.paired||!matches(station,info))throw 'different_station';
      const latest=pane?pane.chat.current():target.selectedOptions[0]?.item;
      if(!canClose(latest)||latest.session_id!==session_id||latest.state!==item.state||
        latest.close_turn_id!==item.close_turn_id||pane&&views.get(pane.session.id)!==pane)throw 'busy';
      const params={session_id,idempotency_key:requestId(),expires_at_ms:Date.now()+120000};
      if(running)params.expected_turn_id=item.close_turn_id;
      const result=await call('sessions.close',params);
      if(result?.session_id!==session_id||result.status!=='closed')throw 'unknown';
      if(version!==generation)return;
      catalogRevision++;
      for(const v of affected)if(views.get(v.session.id)===v)v.chat.retire();
      if(!pane)target.selectedIndex=-1;
      feedback('会话已结束');
    }catch(code){
      feedback(code==='busy'?'会话状态已改变或有待办，请刷新后再确认。':
        ['unknown','connection','timeout','delivery_unknown'].includes(code)?
        '结束结果未确认，请刷新工作站会话列表。':explain(code));
    }finally{
      closing=false;
      for(const v of affected)v.chat.hold(false);
      if(!pane){lock(false);describe()}
      sync(true);
    }
  }
  endSelected.onclick=()=>closeSession(target.selectedOptions[0]?.item,
    {workstation:device.workstation,stationKey:device.station_key});
  let revision=0, device, pairing=false, generation=0, canCreate=false;
  function describe(){
    const opening=!!target.value;
    endSelected.hidden=!canClose(target.selectedOptions[0]?.item);
    submitButton.disabled=target.selectedIndex<0;
    if(submitButton.disabled){
      submitButton.textContent='请选择会话';
      $('#hint').textContent='请重新选择工作站会话。';
      return;
    }
    submitButton.textContent=opening?'打开聊天':creation.query?'查询新建结果':'新建聊天';
    $('#hint').textContent=target.selectedOptions[0]?.dataset.readOnly ? readOnlyHint :
      opening?'连接工作站现有会话，关闭面板后会话仍然保留。':'新会话将在工作站用户主目录启动，无需 WSL 或 SSH。';
  }
  target.onchange=()=>{warning.textContent='';describe()};
  $('#copyKey').onclick=async()=>{
    publicKey.select();
    try{
      await desktop.writeText(publicKey.value);
      warning.textContent='公钥已复制';
    }catch{warning.textContent='已选中公钥，请使用系统复制快捷键。'}
  };
  pairCode.oninput=()=>{submitButton.disabled=!pairCode.value.trim()};
  $('#reloadChat').onclick=()=>setup(false,target.selectedOptions[0]?.value);
  $('#rePair').onclick=()=>setup(true);
  dialog.addEventListener('close',()=>{revision++;pairCode.value=''});
  dialog.addEventListener('cancel',e=>{if($('#cancel').disabled)e.preventDefault()});
  function renderChoices(records,selected){
    target.replaceChildren();
    if(canCreate || creation.query)target.add(new Option(creation.query?'查询上次新建结果':'新建 Codex 会话',''));
    for(const item of records.values()){
      const status=labels[item.state]||'未知';
      const mode=item.can_send_message?'':' · 只读';
      const title=cleanTitle(item.title);
      const option=new Option(status+mode+' · '+(title||item.session_id)+' · '+(item.cwd||item.session_id),item.session_id);
      option.item=item;
      option.dataset.title=title;
      if(!item.can_send_message)option.dataset.readOnly='true';
      target.add(option);
    }
    // Never select a neighbour or 'create' when another device retires the selection.
    if(selected===null)target.selectedIndex=-1;
    else if(selected!==undefined)target.value=selected;
    $('#chatTarget').hidden=$('#nameField').hidden=false;
    describe();
    if(!target.length)$('#hint').textContent='暂无可用会话。请为本机授予新建会话的权限。';
  }
  async function setup(showKey=false,browse){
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
      $('#stationChats').hidden=false;
      $('#station').textContent='已配对 · '+info.workstation;
      $('#rePair').hidden=false;
      const caps=await call('workstation.capabilities');
      if(!currentDialog())return;
      const records=await list();
      if(!currentDialog())return;
      canCreate=caps.can_create_session;
      renderChoices(records,browse===true?records.keys().next().value:browse||undefined);
    }catch(code){
      if(!currentDialog())return;
      if($('#rePair').hidden)$('#station').textContent='读取配对信息失败';
      warning.textContent=explain(code);
      submitButton.textContent='暂不可用';
    }
  }
  async function submit(){
    if(submitButton.disabled)return;
    if(closing){
      warning.textContent='正在结束会话，请稍候。';
      return;
    }
    if(!$('#pairing').hidden && [...views.values()].some(v=>v.chat?.sending())){
      warning.textContent='请等待正在提交的消息返回结果，再进行配对。';
      return;
    }
    lock(true);
    warning.textContent='';
    if(!$('#pairing').hidden){
      submitButton.textContent='配对中…';
      pairing=true;
      for(const v of views.values())v.chat?.pauseQueue();
      generation++;
      renderVoice();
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
      else addSession({kind:'chat',workstation,stationKey,thread},$('#name').value.trim(),target.selectedOptions[0]?.dataset.title);
    }catch(code){warning.textContent=explain(code)}
    finally{lock(false);describe()}
  }

  function pane(v){
    const {container,session}=v;
    const history=add(container,'div','history');
    const nearEnd=()=>history.scrollHeight-history.scrollTop-history.clientHeight<20;
    let following=true, followedTop;
    history.onscroll=()=>{
      // A scroll from the last resize can arrive after the composer has grown.
      if(history.clientHeight&&(!following||history.scrollTop!==followedTop))following=nearEnd();
    };
    function resize(){
      if(!following)return;
      history.scrollTop=history.scrollHeight;
      followedTop=history.scrollTop;
    }
    const more=add(history,'button','','加载更早的消息');
    more.hidden=true;
    const body=add(history,'div','messages');
    const composer=add(container,'div','composer');
    const queue=add(composer,'div','chatQueue');
    queue.setAttribute('aria-live','polite');
    const input=add(composer,'textarea');
    input.rows=2;
    input.setAttribute('aria-label','给 Codex 发消息');
    const row=add(composer,'div','row');
    const hint=add(row,'span');
    const button=add(row,'button','primary');
    const arrow=icon('up');
    const intent={};
    const session_id=session.thread;
    const pending=[];
    let mode='', turn='', readOnly=false, busy=false, status='正在连接', updated, cursor;
    let target, started, staleDraft=false, current, held=false;
    v.endChat.onclick=()=>closeSession(current,session,v);
    function hold(value){
      held=value;
      controls();
      renderVoice();
    }
    function retire(){
      if(!busy&&!intent.query&&!pending.length&&!input.value)return removePane(v);
      offline('not_found');
      v.agentPhase='closed';
      v.phase=labels.closed;
      drawQueue();
      session.wait=false;
      status='会话已结束，请复制保留的草稿或排队消息，再从本机移除。';
      readOnly=true;
      controls();
      refresh();
    }
    function controls(){
      const ended=v.agentPhase==='closed';
      v.endChat.hidden=!canClose(current);
      v.endChat.disabled=busy||held;
      const writable=!held&&(mode==='idle'||!!turn);
      if(!writable||busy||intent.query)target=null;
      else if(!target||target.generation!==generation||target.turn!==turn)
        target={kind:'chat',pane:session.id,thread:session_id,generation,turn};
      hint.textContent=held?'正在确认结束会话…':intent.query&&!busy&&!ended?explain('unknown'):status;
      const label=busy?'请稍候':intent.query?'查询结果':turn?'追加':'发送';
      if(button.title!==label){
        button.title=label;
        button.setAttribute('aria-label',label);
        button.replaceChildren(busy||intent.query||turn?label:arrow);
      }
      input.readOnly=readOnly||held||busy||!!intent.query;
      input.placeholder=readOnly?'仅可查看聊天记录':turn?'给当前任务追加指令':'给 Codex 发消息';
      button.disabled=held||ended||busy||!intent.query&&(!writable||!input.value.trim());
    }
    function drawQueue(){
      queue.replaceChildren();
      for(const entry of pending){
        const line=add(queue,'div','row');
        add(line,'span','',entry.state);
        add(line,'span','ellipsis',entry.text).title=entry.text;
        if(entry.state==='发送中'||v.agentPhase==='closed')continue;
        if(entry.query){
          add(line,'button','','查询结果').onclick=()=>{
            if(!busy&&!held&&!pairing&&v.open)send(entry.text,{entry});
          };
          continue;
        }
        if(entry.state==='已暂停'){
          add(line,'button','','继续排队').onclick=()=>{
            if(!v.open||!mode||held||pairing)return;
            entry.state='排队中';
            drawQueue();
            sync(true);
          };
        }
        add(line,'button','','取消').onclick=()=>{
          pending.splice(pending.indexOf(entry),1);
          drawQueue();
          sync(true);
        };
      }
    }
    function pauseQueue(){
      for(const entry of pending)if(entry.state==='排队中')entry.state='已暂停';
      if(pending.length)drawQueue();
    }
    function validLength(text){
      if(new TextEncoder().encode(text).length<=16384)return true;
      hint.textContent='消息超过 16 KiB，请分开发送。';
      return false;
    }
    controls();
    function editDraft(){
      if(staleDraft)v.error.hidden=true;
      staleDraft=false;
      controls();
    }
    input.oninput=editDraft;
    input.onkeydown=e=>{
      if(e.isComposing||e.shiftKey||e.repeat)return;
      if(e.key==='Tab'&&mode==='running'&&!e.ctrlKey&&!e.altKey&&!e.metaKey&&
         !input.readOnly&&input.value.trim()&&!pairing){
        e.preventDefault();
        if(!validLength(input.value))return;
        pending.push({text:input.value,state:'排队中'});
        input.value='';
        drawQueue();
        editDraft();
      }else if(e.key==='Enter'&&!input.readOnly){
        e.preventDefault();
        button.click();
      }
    };
    function voiceTarget(){
      return v.open&&!pairing&&target?.generation===generation ? target : null;
    }
    async function send(text,{spoken=false,entry}={}){
      if(!validLength(text))return 'draft';
      if(!spoken&&!entry)staleDraft=false;
      const expected=entry?'':turn;
      const params={session_id,text};
      if(spoken)params.voice=true;
      if(expected)params.expected_turn_id=expected;
      if(entry){
        if(!entry.query)entry.revision=v.revision;
        entry.state='发送中';
        drawQueue();
      }
      busy=true;
      controls();
      renderVoice();
      try{
        // Voice, keyboard and each queued message own separate receipts.
        await write(spoken?{}:entry||intent,expected?'messages.steer':'messages.send',params,!spoken);
        if(entry){
          pending.shift();
          started={revision:entry.revision};
          drawQueue();
        }else if(!spoken)input.value='';
        mode=turn='';
        if(v.agentPhase!=='closed')status='已发送，等待工作站更新…';
        sync(true);
        return 'sent';
      }catch(code){
        if(entry){
          entry.state=entry.query?'未确认':'已暂停';
          drawQueue();
        }
        if(!spoken&&!entry)staleDraft=!!expected&&code==='busy';
        v.error.hidden=false;
        v.error.textContent=expected&&code==='busy'?'当前轮已改变或正在等待处理，请核对后再发送。':
          spoken&&code==='unknown'?'语音发送未确认，请先核对会话。':explain(code);
        return code==='unknown'?'unconfirmed':'draft';
      }finally{busy=false;controls();renderVoice()}
    }
    button.onclick=()=>{if(!button.disabled&&!pairing)send(input.value)};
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
      following=nearEnd();
      const fragment=document.createDocumentFragment();
      for(const item of messages.slice().reverse())addMessage(fragment,item);
      body.replaceChildren(fragment);
      more.hidden=!cursor;
      if(!cursor&&!body.children.length)add(body,'div','empty','开始和 Codex 聊天');
      if(older)history.scrollTop+=history.scrollHeight-oldHeight;
      else resize();
    }
    more.onclick=async()=>{
      more.disabled=true;
      try{await load(true)}
      catch(code){notice(explain(code))}
      finally{more.disabled=false}
    };
    function offline(code){
      if(v.agentPhase==='closed'&&code!=='different_station')return;
      current=undefined;
      if(code==='different_station'){
        v.titleRetry=0;
        v.remoteTitle='';
        v.label.title=session.workstation+' · '+session_id;
        body.replaceChildren();
        messages=[];
        lastPage='';
        cursor=null;
        more.hidden=true;
        delete intent.query;
        staleDraft=false;
        v.error.hidden=true;
        pending.length=0;
        drawQueue();
      }else pauseQueue();
      mode=turn='';
      v.open=false;
      v.agentPhase=v.outcomeAt=undefined;
      v.pending=false;
      v.phase='已断开';
      status=explain(code);
      controls();
    }
    async function update(item,force){
      if(!item)return offline('not_found');
      current=item;
      const version=generation;
      const waiting=item.state==='waiting';
      if(waiting&&!v.pending)session.wait=true;
      v.pending=waiting;
      readOnly=!item.can_send_message;
      mode=readOnly?'':item.state;
      turn=mode==='running'&&typeof item.steer_turn_id==='string'?item.steer_turn_id:'';
      if(readOnly||item.state==='closed')pauseQueue();
      if(mode!=='idle'||started?.revision!==item.updated_at_ms)started=null;
      v.phase=labels[item.state]||'未知';
      if(item.state!=='idle'||v.outcomeAt!==item.updated_at_ms||!v.outcomeAt){
        v.agentPhase=item.state;
        v.outcomeAt=undefined;
      }
      v.revision=item.updated_at_ms;
      v.titleRetry=0;
      v.remoteTitle=cleanTitle(item.title);
      v.label.title=[v.remoteTitle,item.cwd,session_id].filter(Boolean).join(' · ');
      const activity=waiting?'请在工作站或手机处理待办':item.state==='running'?'Codex 正在执行…':'';
      if(readOnly)status=activity?activity+' · '+readOnlyHint:readOnlyHint;
      else if(mode==='running')status=(turn?'Enter 追加':'Codex 正在执行…')+' · Tab 排队 · Shift + Enter 换行';
      else status=mode==='idle'?'Enter 发送 · Shift + Enter 换行':activity||'当前会话只读';
      controls();
      if(!v.el.hidden && (force||!v.open||updated!==item.updated_at_ms)){
        try{
          await load();
          if(version!==generation||current!==item)return;
          updated=item.updated_at_ms;
          if(!staleDraft)v.error.hidden=true;
        }catch(code){return offline(code)}
      }
      v.open=true;
      // A refresh after acceptance can still show the idle snapshot before this start.
      const next=pending[0];
      if(next?.state==='排队中'&&mode==='idle'&&!started&&!busy&&!intent.query&&
         !pairing&&!held&&!queued&&views.get(session.id)===v)send(next.text,{entry:next});
    }
    async function sendVoice(text){
      const destination=voiceTarget();
      if(!destination)return 'draft';
      try{
        const info=await call('info',{},3000);
        if(!info.paired||!matches(session,info)||views.get(session.id)!==v||
           voiceTarget()!==destination)return 'draft';
      }catch{return 'draft'}
      return send(text,{spoken:true});
    }
    return {input,history,resize,update,offline,retire,hold,current:()=>current,pauseQueue,sending:()=>busy,voiceTarget,sendVoice};
  }
  // sessions.list folds both success and failure into idle. An optional SSH
  // lookup must match the same thread AND revision, and never block chat.
  let lookingUp=false, lookupQueued=false, retryAfter=0;
  async function checkOutcomes(){
    if(lookingUp){lookupQueued=true;return}
    if(Date.now()<retryAfter)return;
    const idle=[...views.values()].filter(v=>v.chat&&v.open&&v.agentPhase==='idle'&&
      Number.isSafeInteger(v.revision)&&v.revision>0&&v.outcomeAt!==v.revision);
    if(!idle.length)return;
    const revisions=Object.fromEntries(idle.map(v=>[v.session.thread,v.revision]));
    const version=generation;
    lookingUp=true;
    try{
      const results=await desktop.chatOutcomes(revisions).catch(()=>null);
      if(version!==generation)return;
      if(!results){retryAfter=Date.now()+60000;return}
      let changed=false;
      for(const v of idle){
        const {id,thread}=v.session;
        if(views.get(id)!==v||!v.open||v.agentPhase!=='idle'||v.revision!==revisions[thread])continue;
        v.outcomeAt=v.revision;
        const phase=results[thread];
        if(phase==='done'||phase==='error'){
          v.agentPhase=phase;
          changed=true;
        }
      }
      if(changed)refresh();
    }finally{
      lookingUp=false;
      if(lookupQueued){lookupQueued=false;checkOutcomes()}
    }
  }
  async function checkTitles(panes,info,records,version){
    if(!info.device_id||version!==generation)return;
    const now=Date.now();
    const missing=panes.filter(v=>v.session.autoName&&matches(v.session,info)&&
      !records.has(v.session.thread)&&!(v.titleRetry>now)&&views.get(v.session.id)===v).slice(0,4);
    if(!missing.length)return;
    const retry=now+60000;
    for(const v of missing)v.titleRetry=retry;
    const sessions=missing.map(v=>v.session.thread);
    const names=await desktop.chatTitles({workstation:info.workstation,peer:info.device_id,sessions}).catch(()=>null);
    if(!names||version!==generation)return;
    let changed=false;
    for(const v of missing){
      const {id,thread,autoName}=v.session;
      const title=cleanTitle(names[thread]);
      if(!title||!autoName||v.open||v.titleRetry!==retry||views.get(id)!==v)continue;
      v.titleRetry=Infinity;
      v.remoteTitle=title;
      v.label.title=[title,v.session.workstation,thread].join(' · ');
      changed=true;
    }
    if(changed)refresh();
  }
  // A missing live session can also mean a restart or interrupted connection.
  // Remove only panes with an explicit close receipt from the same workstation.
  let catalogRevision=0;
  async function checkClosed(panes,info,records,version){
    const current=catalogRevision;
    const missing=panes.filter(v=>matches(v.session,info)&&!records.has(v.session.thread)&&v.agentPhase!=='closed');
    for(let i=0;i<missing.length;i+=50){
      const batch=missing.slice(i,i+50);
      const session_ids=batch.map(v=>v.session.thread);
      const result=await call('sessions.closed',{session_ids}).catch(()=>null);
      if(current!==catalogRevision||version!==generation||!Array.isArray(result?.session_ids))return;
      for(const v of batch){
        if(views.get(v.session.id)===v&&!v.open&&result.session_ids.includes(v.session.thread))v.chat.retire();
      }
    }
  }
  function choosing(){
    return dialog.open&&$('#kind').value==='chat'&&!$('#chatTarget').hidden&&!target.disabled;
  }
  let syncing=false, queued=false;
  async function sync(force=false){
    if(pairing)return;
    if(syncing){queued=true;return}
    const panes=[...views.values()].filter(v=>v.chat);
    if(!panes.length&&!choosing())return;
    syncing=true;
    const version=generation, current=++catalogRevision, dialogVersion=revision;
    try{
      const info=await call('info');
      if(version!==generation)return;
      if(!info.paired)throw 'unpaired';
      const records=await list();
      if(version!==generation||current!==catalogRevision)return;
      if(dialogVersion===revision&&choosing()&&device.workstation===info.workstation&&device.station_key===info.station_key){
        renderChoices(records,target.selectedOptions[0]?.value??null);
      }
      for(const v of panes){
        if(version!==generation||current!==catalogRevision)break;
        if(views.get(v.session.id)!==v)continue;
        if(!matches(v.session,info))v.chat.offline('different_station');
        else await v.chat.update(records.get(v.session.thread),force);
      }
      if(version!==generation||current!==catalogRevision)return;
      checkClosed(panes,info,records,version);
      checkTitles(panes,info,records,version);
    }catch(code){if(version===generation)for(const v of panes)v.chat.offline(code)}
    finally{
      syncing=false;
      refresh();
      checkOutcomes();
      if(queued){queued=false;sync(true)}
    }
  }
  setInterval(()=>{if(!document.hidden)sync()},15000);
  return {pane,sync,setup,submit,receive};
}
