const {randomUUID} = require('node:crypto');
const {chromium} = require('playwright-core');
const assert = require('node:assert/strict');
const {pathToFileURL} = require('node:url');
const path = require('node:path');

(async () => {
  const browser=await chromium.launch({executablePath:process.env.CHROME});
  try {
    const page=await browser.newPage({viewport:{width:880,height:560}});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(3500);
    const a='111111111111', b='222222222222', thread=randomUUID(), other=randomUUID();
    const info={op:'voiceInfo',follow:true,id:'555555555555',thread:randomUUID(),host:'work'};
    await page.addInitScript(require('./tauri.cjs'),'Win32');
    await page.addInitScript(({a,b})=>{
      if(!localStorage.getItem('workspace-v3')){
        const sessions=[
          {kind:'managed',id:b,name:'乙',host:'work',cwd:'~'},
          {kind:'managed',id:a,name:'甲',host:'work',cwd:'~'},
          {kind:'codex',id:'666666666666',name:'Codex TUI',host:'work',cwd:'~'},
          {kind:'wsl',id:'333333333333',name:'普通终端'},
          {kind:'chat',id:'444444444444',name:'直连',thread:'chat-thread',workstation:'remote',stationKey:'key'},
        ];
        localStorage.setItem('workspace-v3',JSON.stringify({
          sessions,layout:2,active:b,visible:[b],host:'work',cwd:'~'
        }));
      }
      window.stationKey='key';
      window.ack='accepted';
      let time=Date.now();
      Date.now=()=>time;
      window.step=(ms=30)=>time+=ms;
      window.respond=m=>{
        if(m.op!=='remote')return;
        const respond=result=>queueMicrotask(()=>emit({op:'remote',id:m.id,result}));
        switch(m.method){
          case 'info':return respond({paired:true,workstation:'remote',station_key:stationKey});
          case 'sessions.list':return respond({items:[
            {session_id:'chat-thread',can_send_message:!window.readOnly,state:window.turn?'running':'idle',steer_turn_id:window.turn}
          ]});
          case 'history.page':return respond({items:[]});
          case 'messages.status':
          case 'messages.steer':
          case 'messages.send':return respond({session_id:m.params.session_id,status:ack});
        }
      };
    },{a,b});
    await page.goto(pathToFileURL(path.resolve(process.argv[2]||path.join(__dirname,'../app/index.html'))).href);
    const emit=payload=>page.evaluate(m=>emit(m),payload);
    const step=()=>page.evaluate(()=>step());
    const saved=()=>page.evaluate(()=>JSON.parse(localStorage.getItem('workspace-v3')));
    const opens=()=>page.evaluate(()=>log.filter(m=>m.op==='open'));
    const replies=()=>page.evaluate(()=>log.filter(m=>m.op==='voiceReply'));
    const writes=()=>page.evaluate(()=>log.filter(m=>m.method==='messages.send'));
    const agent=(id,thread)=>emit({op:'agentState',id,thread,phase:'idle'});
    const preview=(phase,startedAt=0,text='',follow=true)=>
      emit({op:'voicePreview',thread:info.thread,phase,startedAt,text,follow});
    function take(startedAt,text='一段语音'){
      return {op:'voiceTake',id:info.id,thread:info.thread,take:randomUUID().replaceAll('-',''),startedAt,text};
    }
    async function deliver(request,expected){
      await emit(request);
      await page.waitForFunction(t=>log.some(m=>m.op==='voiceReply'&&m.take===t),request.take);
      assert.deepEqual((await replies()).filter(r=>r.take===request.take),
        [{op:'voiceReply',id:info.id,take:request.take,...expected}]);
    }
    const nav=name=>page.locator('nav button').filter({hasText:name}).click();
    const managed=(pane,thread)=>({kind:'managed',pane,thread});
    const draft={kind:'draft'};
    const pin=page.locator('#voicePin');
    const status=page.locator('#voiceStatus');
    const reconnect=()=>page.click('article.current [title="重新连接"]');
    const connected=()=>emit({op:'voiceState',id:info.id,connected:true});
    await reconnect();
    const before=await saved();
    await page.click('#voice');
    await emit({...info,name:'旧入口',cwd:'~',autoOpen:true});
    await connected();
    assert.ok(await page.isHidden('#voice'));
    assert.equal(await page.textContent('#voiceName'),'BBDK');
    assert.match(await status.textContent(),/采集未连接/);
    const passive=()=>status.evaluate(el=>!el.closest('button,a,[title],[role=button],[role=link]'));
    assert.ok(await passive());
    await status.click();
    assert.equal(await page.textContent('nav .current .ellipsis'),'乙');
    assert.equal((await saved()).voicePin,undefined);
    assert.deepEqual((await saved()).sessions,before.sessions);
    assert.deepEqual((await opens()).map(m=>m.id),[b]);
    assert.ok(!('resumeThread' in (await opens())[0]));
    await preview('idle',0,'',false);
    assert.ok(await pin.isHidden());
    assert.match(await status.textContent(),/未启用跟随/);
    assert.doesNotMatch(await status.textContent(),/固定/);
    await preview('idle');
    await agent(b,other);
    assert.match(await page.textContent('#voiceName'),/乙/);
    assert.ok(await passive());
    await status.click();
    assert.equal(await page.textContent('nav .current .ellipsis'),'乙');
    assert.equal(await page.locator('article').count(),before.sessions.length);
    await nav('甲');
    await reconnect();
    await agent(a,thread);
    assert.match(await status.textContent(),/跟随/);
    const first=take(await step());
    await step();
    await nav('乙');
    await preview('recording',first.startedAt);
    assert.match(await page.textContent('#voiceName'),/甲/);
    assert.ok(await pin.isDisabled());
    await preview('recognizing',first.startedAt,'转写');
    assert.deepEqual(await replies(),[]);
    await deliver(first,managed(a,thread));
    await preview('sent',first.startedAt);
    assert.equal(await page.textContent('#voicePhase span'),'已排队');
    await emit(first);
    assert.equal((await replies()).length,1);
    assert.match(await page.textContent('#voiceName'),/乙/);
    await deliver(take(await step()),managed(b,other));
    await pin.click();
    await step();
    await nav('甲');
    assert.equal(await pin.getAttribute('aria-pressed'),'true');
    await status.click();
    assert.equal(await page.textContent('nav .current .ellipsis'),'甲');
    await deliver(take(await step()),managed(b,other));
    await page.reload();
    await page.waitForFunction(()=>log.some(m=>m.op==='voiceInfo'));
    await emit(info);
    await connected();
    await preview('idle');
    assert.equal(await pin.getAttribute('aria-pressed'),'true');
    assert.equal(await page.textContent('nav .current .ellipsis'),'甲');
    assert.deepEqual(await opens(),[]);
    await nav('乙');
    await reconnect();
    await agent(b,other);
    await nav('甲');
    await reconnect();
    await agent(a,thread);
    await deliver(take(await step()),managed(b,other));
    await step();
    await pin.click();
    await deliver(take(await step()),managed(a,thread));
    const stale=take(await step());
    await step();
    await agent(a,randomUUID());
    await agent(a,thread);
    await deliver(stale,draft);
    const edge=take(await step());
    await preview('recording',edge.startedAt);
    await page.evaluate(()=>step(15));
    await nav('乙');
    await deliver(edge,draft);
    await preview('draft',edge.startedAt);
    await deliver(take(await page.evaluate(()=>step(15))),draft);
    const gone=take(await step());
    await emit({op:'exit',id:b});
    await deliver(gone,draft);
    await reconnect();
    await deliver(take(await step()),draft);
    await nav('普通终端');
    const local=take(await step());
    await deliver(local,draft);
    await preview('draft',local.startedAt,local.text);
    assert.match(await page.textContent('#voicePhase'),/未发送/);
    assert.equal(await page.textContent('#voiceText'),local.text);
    assert.ok(await pin.isDisabled());
    const paste=()=>page.keyboard.press('Control+Alt+v');
    const inputs=()=>page.evaluate(()=>log.filter(m=>m.op==='input'));
    const pty=()=>page.evaluate(()=>calls.filter(m=>m.op==='input_pty'));
    await page.evaluate(()=>window.clip='原剪贴板');
    await paste();
    assert.deepEqual(await inputs(),[]);
    await reconnect();
    await paste();
    assert.deepEqual(await inputs(),[{op:'input',id:'333333333333',data:local.text}]);
    assert.match(await page.textContent('#voiceHint'),/Ctrl\s*\+\s*Alt\s*\+\s*V/);

    await nav('Codex TUI');
    await reconnect();
    const id=await page.evaluate(()=>calls.find(m=>m.op==='open_pty').id);
    await page.evaluate(id=>outputs.get(id).onmessage(new TextEncoder().encode('\x1b[?2004h').buffer),id);
    await page.waitForFunction(id=>calls.some(m=>m.op==='ack_pty'&&m.id===id),id);
    await preview('draft',await step(),'甲\r\n乙\x1b\t丙\u2028丁\u2029戊\n');
    await page.keyboard.down('Control');
    await page.keyboard.down('Alt');
    await page.keyboard.down('v');
    await page.keyboard.down('v');
    await page.keyboard.up('v');
    await page.keyboard.up('Alt');
    await page.keyboard.up('Control');
    const expected=[{op:'input_pty',id,data:'\x1b[200~甲 乙 丙 丁 戊\x1b[201~'}];
    assert.deepEqual(await pty(),expected);
    assert.equal((await inputs()).length,1);
    assert.equal(await page.evaluate(()=>calls.some(m=>m.op.startsWith('clipboard_'))),false);
    assert.equal(await page.evaluate(()=>window.clip),'原剪贴板');
    for(const phase of ['recording','recognizing','sending','sent','unconfirmed','cancelled','offline']){
      await preview(phase,await step(),'不可粘贴');
      await paste();
    }
    assert.match(await page.textContent('#note'),/草稿|未发送/);
    await preview('draft',await step(),local.text);
    await page.click('article.current [title="重命名"]');
    await paste();
    await page.keyboard.press('Escape');
    assert.deepEqual(await pty(),expected);
    assert.deepEqual(await writes(),[]);

    await nav('直连');
    const textarea=page.locator('.composer textarea');
    await page.click('#layouts button:nth-child(4)');
    await nav('甲');
    await step();
    await textarea.focus();
    assert.match(await page.textContent('#voiceName'),/直连/);
    assert.equal(await page.locator('article.current .composer textarea:focus').count(),1);
    await textarea.fill('用户草稿');
    await paste();
    assert.equal(await textarea.inputValue(),'用户草稿');
    assert.deepEqual(await pty(),expected);
    const direct=take(await step());
    await preview('recording',direct.startedAt);
    await step();
    await nav('甲');
    await deliver(direct,{kind:'sent'});
    await emit(direct);
    assert.equal((await writes()).length,1);
    assert.equal((await writes())[0].params.voice,true);
    assert.equal((await writes())[0].params.text,direct.text);
    assert.equal((await writes())[0].params.session_id,'chat-thread');
    assert.equal(await textarea.inputValue(),'用户草稿');
    await preview('sent',direct.startedAt);
    assert.equal(await page.textContent('#voicePhase span'),'已开始新一轮');
    await nav('直连');
    const switchTurn=async turn=>{
      await page.evaluate(turn=>{window.turn=turn},turn);
      await page.click('article.current [title="刷新聊天"]');
      await page.locator('.composer').filter({hasText:turn?'Enter 追加':'Enter 发送'}).waitFor();
    };
    await switchTurn('turn-a');
    const addendum=take(await step());
    await deliver(addendum,{kind:'sent'});
    await preview('sent',addendum.startedAt);
    assert.equal(await page.textContent('#voicePhase span'),'已追加本轮');
    const steers=()=>page.evaluate(()=>log.filter(m=>m.method==='messages.steer'));
    assert.equal((await steers())[0].params.voice,true);
    assert.equal((await steers())[0].params.expected_turn_id,'turn-a');
    assert.equal(await textarea.inputValue(),'用户草稿');
    const late=take(await step());
    await step();
    await switchTurn(null);
    await deliver(late,draft);
    assert.equal((await steers()).length,1);
    assert.equal((await writes()).length,1);
    await page.evaluate(()=>window.ack='unknown');
    await deliver(take(await step()),{kind:'unconfirmed'});
    assert.equal((await writes()).length,2);
    assert.equal(await textarea.inputValue(),'用户草稿');
    const lookup=page.getByRole('button',{name:'查询语音结果'});
    const queries=()=>page.evaluate(()=>log.filter(m=>m.method==='messages.status'));
    const {session_id,idempotency_key,expires_at_ms}=(await writes())[1].params;
    await lookup.click();
    await page.waitForFunction(()=>log.some(m=>m.method==='messages.status'));
    assert.deepEqual((await queries())[0].params,{session_id,idempotency_key,expires_at_ms});
    assert.equal((await writes()).length,2);
    const second=take(await step());
    await deliver(second,{kind:'unconfirmed'});
    await emit(second);
    assert.equal(await lookup.count(),2);
    assert.equal((await writes()).length,3);
    await page.evaluate(()=>window.ack='accepted');
    await lookup.last().click();
    await page.waitForFunction(()=>log.filter(m=>m.method==='messages.status').length===2);
    assert.equal((await queries())[1].params.idempotency_key,(await writes())[2].params.idempotency_key);
    await lookup.first().click();
    await lookup.waitFor({state:'hidden'});
    assert.equal((await queries()).length,3);
    assert.equal((await queries())[2].params.idempotency_key,idempotency_key);
    assert.equal((await writes()).length,3);
    assert.equal(await textarea.inputValue(),'用户草稿');
    const wrongStation=take(await step());
    await page.evaluate(()=>window.stationKey='other');
    await deliver(wrongStation,draft);
    assert.equal((await writes()).length,3);
    await page.evaluate(()=>{window.stationKey='key';window.readOnly=true});
    await page.click('article.current [title="刷新聊天"]');
    await page.locator('.composer').filter({hasText:'只读'}).waitFor();
    await deliver(take(await step()),draft);
    assert.equal((await writes()).length,3);
    assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)),/一段语音|用户草稿/);
    await page.evaluate(({a,thread})=>{
      const state=JSON.parse(localStorage.getItem('workspace-v3'));
      state.sessions.find(s=>s.id===a).voiceThread=thread;
      state.removedVoice=thread;
      delete state.voiceResume;
      localStorage.setItem('workspace-v3',JSON.stringify(state));
    },{a,thread});
    await page.reload();
    await page.waitForFunction(()=>log.some(m=>m.op==='voiceInfo'));
    assert.equal(await page.textContent('nav button.current .ellipsis'),'直连');
    const migrated=await saved();
    assert.ok(migrated.voiceResume);
    assert.equal(migrated.voicePin,undefined);
    assert.equal(migrated.removedVoice,undefined);
    assert.equal(migrated.sessions.find(s=>s.id===a).voiceThread,undefined);
    assert.equal(migrated.sessions.find(s=>s.id===a).resumeThread,thread);
    assert.deepEqual(await opens(),[]);
    await emit({op:'voiceError',detail:'语音服务未连接'});
    await nav('甲');
    await reconnect();
    const [open]=await opens();
    assert.equal(open.kind,'native');
    assert.equal(open.id,a);
    assert.equal(open.resumeThread,thread);
    await nav('直连');
    await page.click('#voice');
    assert.equal(await page.evaluate(()=>log.filter(m=>m.op==='voiceInfo').length),2);
    await emit({...info,autoOpen:true});
    await preview('idle');
    assert.equal(await page.textContent('nav button.current .ellipsis'),'直连');
    assert.deepEqual(await opens(),[open]);
    assert.deepEqual(errors,[]);
    console.log('PASS passive voice status, key-down, pin restore, draft paste to focused WSL and Codex TUI, direct chat, duplicate, legacy pane reconnect and retry');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
