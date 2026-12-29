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
    if(!lookup&&(!reply||reply.status==='unknown'))throw 'unknown';
    return receipt(intent,sending,reply);
  }
  async function receipt(intent,sending,reply){
    if(!reply||reply.status==='unknown'){
      const status=sending?'messages.status':'sessions.create.status';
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
    if(canCreate||creation.query){
      target.add(new Option(creation.query?'查询上次新建结果':'新建 Codex 会话',''));
      if(selected===undefined)selected='';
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
      renderChoices(records,browse===true?(records.keys().next().value??null):browse||undefined);
      if(browse===true&&!records.size&&canCreate)$('#hint').textContent='暂无可继续的会话。可在列表中选择新建聊天。';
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

  function modelPicker(v,anchor){
    const session_id=v.session.thread;
    const box=document.createElement('div');
    box.className='modelPicker';
    const fields=add(box,'div','modelFields');
    function select(label){
      const el=add(fields,'select');
      el.setAttribute('aria-label',label);
      return el;
    }
    const scope=select('生效范围'), model=select('模型'), effort=select('思考强度');
    const apply=add(fields,'button','','应用');
    apply.setAttribute('aria-label','应用模型设置');
    const note=add(box,'div','modelNote'), error=add(box,'div','modelError');
    error.setAttribute('role','status');
    const temporary=()=>scope.value==='turn';
    const catalog=id=>settings.models.find(m=>m.model===id);
    const describe=choice=>(catalog(choice.model)?.display_name||choice.model||'未知模型')+' · '+(choice.effort||'默认');
    let settings, context, timer, lastRead=0, loading, saving=false, held=false, editing=false;

    function controls(){
      if(!settings)return;
      const writable=settings.can_set&&context.writable&&!held&&!saving;
      const efforts=catalog(model.value)?.efforts||[];
      const saved=temporary()?settings.turn_override:settings;
      model.disabled=!writable;
      effort.disabled=!writable||!efforts.length;
      scope.disabled=!writable||!settings.can_set_turn;
      apply.hidden=!settings.can_set||!context.writable;
      apply.disabled=!writable||!efforts.includes(effort.value)||saved?.model===model.value&&saved.effort===effort.value;
      apply.textContent=saving?'应用中':'应用';
      model.title='模型 · '+model.value;
      effort.title='思考强度 · '+(effort.value||'默认');
      scope.title=settings.can_set_turn?'选择生效范围':'此会话不支持中途切换';
      const active=settings.turn_id&&settings.turn_override;
      const hints=[];
      if(active)hints.push('仅本轮 '+describe(active));
      if(temporary()&&!active)hints.push('本轮下次调用生效');
      if(temporary()||editing)hints.push((settings.turn_id?'下轮起 ':'会话默认 ')+describe(settings));
      note.textContent=hints.join('  /  ');
    }
    function chooseEffort(value){
      const item=catalog(model.value);
      const options=item?.efforts||[];
      const preferred=options.includes(effort.value)?effort.value:item?.default_effort;
      const selected=value??(options.includes(preferred)?preferred:options[0]);
      effort.replaceChildren(...options.map(e=>new Option(e,e)));
      if(!options.includes(selected))effort.add(new Option(selected||'默认',selected||''));
      effort.value=selected||'';
      controls();
    }
    function chooseScope(){
      const saved=temporary()&&settings.turn_override||settings;
      model.value=saved.model;
      chooseEffort(saved.effort);
    }
    model.onchange=()=>{error.textContent='';editing=true;chooseEffort()};
    effort.onchange=()=>{error.textContent='';editing=true;controls()};
    scope.onchange=()=>{error.textContent='';if(editing)controls();else chooseScope()};

    function show(next){
      const keepTurn=temporary()&&next.turn_id&&settings?.turn_id===next.turn_id;
      settings=next;
      editing=false;
      fields.hidden=false;
      scope.hidden=!next.turn_id;
      scope.replaceChildren(new Option('下轮起','session'));
      if(next.turn_id&&next.can_set_turn)scope.add(new Option('仅本轮','turn'));
      if(keepTurn&&next.can_set_turn)scope.value='turn';
      model.replaceChildren(...next.models.map(m=>new Option(m.display_name||m.model,m.model)));
      const unknown=new Set([next.model,next.turn_override?.model]);
      for(const id of unknown)if(id!==undefined&&!catalog(id))model.add(new Option(id||'未知模型',id));
      chooseScope();
    }
    const valid=token=>token===context&&token.generation===generation&&!pairing&&views.get(v.session.id)===v;
    async function read(token,feedback){
      if(!valid(token)||saving)return;
      if(v.el.hidden)return clear();
      if(loading){timer=setTimeout(read,400,token);return}
      const request=loading=call('sessions.model.get',{session_id});
      lastRead=Date.now();
      try{
        const next=await request;
        if(!valid(token)||request!==loading)return;
        if(next.session_id!==session_id||!Array.isArray(next.models))throw 'unavailable';
        if(feedback!==undefined||JSON.stringify(next)!==JSON.stringify(settings)){
          error.textContent=feedback||'';
          show(next);
        }
      }catch{
        if(!valid(token)||request!==loading)return;
        settings=null;
        fields.hidden=true;
        note.textContent='';
        error.textContent='无法读取模型设置，请刷新聊天。';
      }finally{
        if(valid(token)&&request===loading){
          loading=null;
          if(!box.isConnected)anchor.before(box);
        }
      }
    }
    function clear(){
      clearTimeout(timer);
      context=settings=null;
      loading=null;
      box.remove();
    }
    function update(item){
      if(!item.supports_model_settings||v.el.hidden)return clear();
      // Discard unconfirmed picker edits when the visible turn or station changes.
      const key=JSON.stringify([item.state,item.steer_turn_id,item.close_turn_id,item.can_send_message,generation]);
      if(key!==context?.key){
        clear();
        context={key,generation,writable:!!item.can_send_message};
        return read(context);
      }
      // A stream of state.changed events should not request the model catalog on every chunk.
      clearTimeout(timer);
      const delay=lastRead+1500-Date.now();
      if(delay>0||loading)timer=setTimeout(read,Math.max(delay,400),context);
      else read(context);
    }
    apply.onclick=async()=>{
      const token=context;
      if(!token||!valid(token)||apply.disabled||v.el.hidden)return;
      const params={session_id,model:model.value,effort:effort.value,scope:scope.value,
        idempotency_key:requestId(),expires_at_ms:Date.now()+120000};
      if(temporary())params.expected_turn_id=settings.turn_id;
      loading=null;
      saving=true;
      controls();
      clearTimeout(timer);
      let message='';
      try{
        const info=await call('info',{},3000);
        if(!valid(token))return;
        if(!info.paired||!matches(v.session,info)){
          clear();
          sync(true);
          return;
        }
        const result=await call('sessions.model.set',params);
        if(result.session_id!==session_id||result.status!=='applied')throw result.status==='expired'?'expired':'unknown';
        if(valid(token))notice(temporary()?'已应用于本轮后续调用':'已更新会话模型设置');
      }catch(code){
        message=code==='busy'?'本轮已变化，请重新选择。':
          ['unknown','timeout','connection','delivery_unknown'].includes(code)?'切换结果未确认，请核对当前设置。':explain(code);
      }finally{
        saving=false;
        if(context)read(context,valid(token)?message:undefined);
      }
    };
    return {update,clear,hold(value){held=value;controls()},saving:()=>saving};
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
    const recovery=add(container,'div','historyRecovery');
    recovery.hidden=true;
    const problem=add(recovery,'span');
    const retry=add(recovery,'button','','重试加载正文');
    const composer=add(container,'div','composer');
    const queue=add(composer,'div','chatQueue');
    queue.setAttribute('aria-live','polite');
    const input=add(composer,'textarea');
    input.rows=2;
    input.setAttribute('aria-label','给 Codex 发消息');
    const row=add(composer,'div','row');
    const picker=modelPicker(v,row);
    const hint=add(row,'span');
    const button=add(row,'button','primary');
    const arrow=icon('up');
    const intent={}, unconfirmed=new Map();
    async function lookupVoice(speech){
      if(unconfirmed.get(speech.take)!==speech)return;
      const query=speech.query;
      if(!query||busy||held||pairing||!v.open)return;
      const version=generation;
      busy=true;
      controls();
      try{
        const info=await call('info',{},3000);
        if(!active(version)||!info.paired||!matches(session,info)||pairing||query!==speech.query)return;
        await receipt(speech,true);
        if(!active(version))return;
        v.error.hidden=true;
        notice(speech.label);
        sync(true);
      }catch(code){
        if(active(version))notice(explain(code));
      }finally{
        if(!speech.query)unconfirmed.delete(speech.take);
        busy=false;
        drawQueue();
        controls();
        renderVoice();
      }
    }
    const session_id=session.thread;
    const pending=[];
    let mode='', turn='', readOnly=false, busy=false, status='正在连接', updated, cursor;
    let target, started, staleDraft=false, current, held=false;
    v.endChat.onclick=()=>closeSession(current,session,v);
    function hold(value){
      held=value;
      picker.hold(value);
      controls();
      renderVoice();
    }
    function retire(){
      if(!busy&&!intent.query&&!pending.length&&!input.value)return removePane(v);
      offline('not_found');
      v.agentPhase='closed';
      recentParts.clear();
      earlierParts.clear();
      recovery.hidden=true;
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
      if(v.agentPhase!=='closed')for(const speech of unconfirmed.values()){
        const line=add(queue,'div','row');
        add(line,'span','','语音未确认');
        add(line,'span','ellipsis',new Date(speech.startedAt).toLocaleTimeString());
        add(line,'button','','查询语音结果').onclick=()=>lookupVoice(speech);
      }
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
    async function send(text,{spoken,entry}={}){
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
        await write(spoken||entry||intent,expected?'messages.steer':'messages.send',params,!spoken);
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
        if(spoken?.query){
          unconfirmed.set(spoken.take,spoken);
          drawQueue();
        }
        if(entry){
          entry.state=entry.query?'未确认':'已暂停';
          drawQueue();
        }
        if(!spoken&&!entry)staleDraft=!!expected&&code==='busy';
        v.error.hidden=false;
        v.error.textContent=expected&&code==='busy'?'当前轮已改变或正在等待处理，请核对后再发送。':
          spoken&&code==='unknown'?'语音发送未确认，可查询结果。':explain(code);
        return code==='unknown'?'unconfirmed':'draft';
      }finally{busy=false;controls();renderVoice()}
    }
    button.onclick=()=>{if(!button.disabled&&!pairing)send(input.value)};
    let messages=[], lastPage='', loading, failedOlder=false;
    const recentParts=new Map(), earlierParts=new Map();
    const active=version=>version===generation&&views.get(session.id)===v&&v.agentPhase!=='closed';
    async function load(older=false){
      const version=generation;
      while(loading)await loading;
      if(!active(version)||(older&&!cursor))return;
      retry.disabled=true;
      loading=loadPage(older,version).catch(code=>{
        if(!active(version))return;
        failedOlder=older;
        problem.textContent=code==='old_station'?'工作站只返回了部分正文，请更新工作站后重试。':'正文尚未加载完整。';
        recovery.hidden=false;
        retry.onclick=()=>load(older);
      });
      try{await loading}finally{loading=null;retry.disabled=false}
    }
    async function loadPage(older,version){
      const page=await readHistory(async cursor=>{
        if(!active(version))throw 'cancelled';
        const response=await call('history.page',{session_id,limit:30,cursor});
        if(!active(version))throw 'cancelled';
        return response;
      },older?cursor:undefined,older?earlierParts:recentParts);
      if(!active(version))return;
      if(older||!failedOlder){
        recovery.hidden=true;
        failedOlder=false;
      }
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
          if(cursor!==page.next_cursor){
            earlierParts.clear();
            if(failedOlder)recovery.hidden=true;
            failedOlder=false;
          }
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
      finally{more.disabled=false}
    };
    function offline(code){
      if(v.agentPhase==='closed'&&code!=='different_station')return;
      current=undefined;
      picker.clear();
      if(code==='different_station'){
        v.titleRetry=0;
        v.remoteTitle='';
        v.label.title=session.workstation+' · '+session_id;
        body.replaceChildren();
        messages=[];
        lastPage='';
        cursor=null;
        more.hidden=true;
        recovery.hidden=true;
        failedOlder=false;
        recentParts.clear();
        earlierParts.clear();
        delete intent.query;
        unconfirmed.clear();
        staleDraft=false;
        v.error.hidden=true;
        pending.length=0;
        drawQueue();
      }else pauseQueue();
      mode=turn='';
      v.open=false;
      v.agentPhase=undefined;
      v.pending=false;
      v.phase='已断开';
      status=explain(code);
      controls();
    }
    async function update(item,force){
      if(!item)return offline('not_found');
      current=item;
      picker.update(item);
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
      const result=item.last_turn;
      v.agentPhase=item.state==='idle'&&result?.id&&['done','error','interrupted'].includes(result.outcome)
        ? result.outcome : item.state;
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
        await load();
        if(version!==generation||current!==item)return;
        if(failedOlder&&!v.open)await load(true);
        if(version!==generation||current!==item)return;
        if(recovery.hidden)updated=item.updated_at_ms;
        if(!staleDraft)v.error.hidden=true;
      }
      v.open=true;
      // A refresh after acceptance can still show the idle snapshot before this start.
      const next=pending[0];
      if(next?.state==='排队中'&&mode==='idle'&&!started&&!busy&&!intent.query&&
         !pairing&&!held&&!queued&&views.get(session.id)===v)send(next.text,{entry:next});
    }
    async function sendVoice(text,take,startedAt){
      const destination=voiceTarget();
      if(!destination)return 'draft';
      try{
        const info=await call('info',{},3000);
        if(!info.paired||!matches(session,info)||views.get(session.id)!==v||
           voiceTarget()!==destination)return 'draft';
      }catch{return 'draft'}
      return send(text,{spoken:{take,startedAt,label:destination.turn?'已追加本轮':'已开始新一轮'}});
    }
    return {input,history,resize,update,offline,retire,hold,current:()=>current,pauseQueue,sending:()=>busy||picker.saving(),voiceTarget,sendVoice};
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
    const response=await call('sessions.titles',{session_ids:sessions}).catch(()=>null);
    const names=response?.titles;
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
      if(queued){queued=false;sync(true)}
    }
  }
  // Layouts saved before preferChat may have no chat panes left.
  // Check locally without creating a key or starting a helper for terminal-only users.
  async function discoverPairing(){
    if(!$('#stationChats').hidden||!await desktop.hasRemoteProfile())return;
    const info=await call('info',{},3000).catch(()=>null);
    if(info?.paired)$('#stationChats').hidden=false;
  }
  discoverPairing();
  setInterval(()=>{if(!document.hidden)sync()},15000);
  return {pane,sync,setup,submit,receive};
}
