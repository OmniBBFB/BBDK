const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const path=require('node:path');

(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME});
  try{
    const page=await browser.newPage({viewport:{width:870,height:540},locale:'zh-CN'});
    page.setDefaultTimeout(5000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.addInitScript(require('./tauri.cjs'),'Win32');
    await page.addInitScript(()=>{
      const chats=['alpha','beta'].map((thread,i)=>({id:String(i+1).repeat(12),kind:'chat',
        stationKey:'key',workstation:'work',thread,name:thread,autoName:false}));
      localStorage.setItem('workspace-v3',JSON.stringify({sessions:chats,layout:1,visible:[chats[0].id],active:chats[0].id}));
      window.key='key';
      window.item={session_id:'alpha',state:'idle',can_send_message:true,supports_model_settings:true};
      window.settings={session_id:'alpha',model:'a',effort:'high',can_set:true,models:[
        {model:'a',display_name:'Test A',efforts:['low','high'],default_effort:'low'},
        {model:'b',display_name:'Test B',efforts:['low','medium'],default_effort:'medium'}
      ]};
      window.respond=m=>{
        if(m.op!=='remote')return;
        const reply=(result,error)=>queueMicrotask(()=>emit({op:'remote',id:m.id,result,error}));
        switch(m.method){
          case 'info':{
            const info={paired:true,station_key:window.key,workstation:'work'};
            if(!window.holdInfo)return reply(info);
            window.holdInfo=false;
            window.finishInfo=()=>reply(info);
            return;
          }
          case 'sessions.list':return reply({items:[item,{...item,session_id:'beta'}]});
          case 'history.page':return reply({items:[]});
          case 'sessions.model.get':
            if(window.holdRead){window.release=()=>reply(settings);return}
            return reply(structuredClone(settings));
          case 'sessions.model.set':{
            if(window.stale)return reply(null,'busy');
            const {scope,model,effort}=m.params;
            if(scope==='turn')settings.turn_override={model,effort};
            else Object.assign(settings,{model,effort});
            return reply({session_id:'alpha',status:'applied'});
          }
        }
      };
    });
    await page.goto(pathToFileURL(path.resolve(__dirname,'../app/index.html')).href);
    const picker=page.locator('article.current .modelPicker');
    const model=picker.getByLabel('模型',{exact:true});
    const effort=picker.getByLabel('思考强度',{exact:true});
    const scope=picker.getByLabel('生效范围',{exact:true});
    const apply=picker.getByLabel('应用模型设置');
    const editor=page.locator('article.current .composer textarea');
    const writes=()=>page.evaluate(()=>log.filter(m=>m.method==='sessions.model.set').map(m=>m.params));
    const selected=value=>page.waitForFunction(v=>document.querySelector('article.current [aria-label="思考强度"]')?.value===v,value);
    await picker.waitFor();
    assert.equal(await model.inputValue(),'a');
    assert.equal(await effort.inputValue(),'high');
    await editor.fill('未发送的草稿');
    await effort.selectOption('low');
    await model.selectOption('b');
    assert.equal(await effort.inputValue(),'low');
    await model.selectOption('a');
    await effort.selectOption('high');
    await model.selectOption('b');
    assert.equal(await effort.inputValue(),'medium');
    assert.deepEqual(await effort.locator('option').evaluateAll(opts=>opts.map(o=>o.value)),['low','medium']);
    await apply.click();
    await page.waitForFunction(()=>window.settings.model==='b');
    const [saved]=await writes();
    assert.equal(saved.scope,'session');
    assert.equal(saved.model,'b');
    assert.equal(saved.effort,'medium');
    assert.equal(saved.expected_turn_id,undefined);
    assert.match(saved.idempotency_key,/^[a-f\d-]{36}$/i);
    assert.ok(saved.expires_at_ms>Date.now());

    await page.evaluate(()=>{
      Object.assign(item,{state:'running',steer_turn_id:'first'});
      Object.assign(settings,{turn_id:'first',can_set_turn:true});
      emit({op:'remoteChanged'});
    });
    await scope.waitFor();
    await model.selectOption('a');
    await effort.selectOption('high');
    await scope.selectOption('turn');
    assert.equal(await model.inputValue(),'a');
    assert.equal(await effort.inputValue(),'high');
    await apply.click();
    await picker.locator('.modelNote').filter({hasText:/仅本轮 Test A.*下轮起 Test B/}).waitFor();
    await page.waitForFunction(()=>window.settings.turn_override?.effort==='high');
    assert.equal((await writes())[1].expected_turn_id,'first');
    assert.equal((await writes())[1].scope,'turn');
    assert.equal(await page.evaluate(()=>settings.model),'b');
    await scope.selectOption('session');
    assert.equal(await model.inputValue(),'b');
    assert.match(await picker.innerText(),/本轮.*Test A.*high/i);
    await page.setViewportSize({width:590,height:460});
    assert.ok(await picker.evaluate(el=>el.scrollWidth<=el.clientWidth));
    await scope.selectOption('turn');
    await effort.selectOption('low');
    await page.evaluate(()=>{
      window.stale=true;
      item.steer_turn_id=settings.turn_id='second';
      delete settings.turn_override;
    });
    await apply.click();
    await picker.filter({hasText:'本轮已变化'}).waitFor();
    assert.equal((await writes())[2].expected_turn_id,'first');
    assert.equal((await writes()).length,3);
    // A refreshed session supersedes even a pending preflight check.
    await scope.selectOption('turn');
    await model.selectOption('a');
    await page.evaluate(()=>{window.holdInfo=true});
    await apply.click();
    await page.waitForFunction(()=>window.finishInfo);
    await page.evaluate(()=>{
      item.steer_turn_id=settings.turn_id='third';
      settings.can_set_turn=false;
      settings.model='previous-model';
      settings.effort='custom';
      emit({op:'remoteChanged'});
    });
    await picker.waitFor({state:'hidden'});
    await page.evaluate(()=>finishInfo());
    await selected('custom');
    assert.equal((await writes()).length,3);
    assert.equal(await scope.inputValue(),'session');
    assert.ok(await scope.isDisabled());
    await model.selectOption('a');
    await model.selectOption('previous-model');
    assert.ok(await apply.isDisabled());
    await page.evaluate(()=>{
      Object.assign(item,{state:'idle',can_send_message:false});
      Object.assign(settings,{model:'b',can_set:false,can_set_turn:false,turn_id:null,effort:'low'});
      emit({op:'remoteChanged'});
    });
    await selected('low');
    assert.ok(await model.isDisabled());
    assert.ok(await effort.isDisabled());
    assert.equal(await editor.inputValue(),'未发送的草稿');
    await page.evaluate(()=>{window.holdRead=true;emit({op:'remoteChanged'})});
    await page.waitForFunction(()=>window.release);
    await page.evaluate(()=>{window.key='other';emit({op:'remoteChanged'})});
    await picker.waitFor({state:'hidden'});
    await page.evaluate(()=>release());
    await page.locator('article.current .composer').filter({hasText:'其他工作站'}).waitFor();
    assert.ok(await picker.isHidden());
    assert.ok(await page.evaluate(()=>log.every(m=>!m.method?.startsWith('sessions.model')||m.params.session_id==='alpha')));
    assert.deepEqual(errors,[]);
    console.log('PASS scoped model settings, valid efforts, stale turns, draft, read-only and station changes');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
