const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROME});
  try {
    const page = await browser.newPage({viewport:{width:880,height:580},locale:'zh-CN'});
    page.setDefaultTimeout(3600);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.addInitScript(require('./tauri.cjs'),'Win32');
    await page.addInitScript(()=>{
      const active='a';
      const session=(thread,id=thread,stationKey='key')=>({id,kind:'chat',name:id,
        thread,workstation:'work',stationKey});
      if(!localStorage.getItem('workspace-v3')){
        const sessions=[session(active),session('gone'),session('lost'),session('gone','other','second'),session('later')];
        localStorage.setItem('workspace-v3',JSON.stringify({sessions,active,visible:[active],layout:1}));
      }
      const item=(id,extra)=>({session_id:id,title:'会话 '+id,state:'idle',
        can_send_message:true,can_close_session:true,...extra});
      window.items=[item('a'),item('b'),item('c'),item('old',{can_close_session:undefined}),
        item('pending',{state:'waiting'}),item('unknownTurn',{state:'running'}),
        item('running',{state:'running',steer_turn_id:'turn',close_turn_id:'turn'}),item('later')];
      window.closedIDs=['gone'];
      window.respond=({op,method,id,params})=>{
        if(op!=='remote')return;
        const reply=(result,error)=>queueMicrotask(()=>emit({op,id,result,error}));
        if(method==='info')return reply({paired:true,station_key:window.key||'key',workstation:'work'});
        if(method==='workstation.capabilities')return reply({can_create_session:true});
        if(method==='history.page')return reply({items:[]});
        if(method==='sessions.list'){
          if(window.offline)return reply(null,'offline');
          if(params.cursor)return reply({items:items.slice(2)});
          return reply({items:items.slice(0,2),next_cursor:'next'});
        }
        if(method==='sessions.closed'){
          if(window.unsupported)return reply(null,'invalid_request');
          return reply({session_ids:params.session_ids.filter(id=>closedIDs.includes(id))});
        }
        if(method==='sessions.close'){
          if(window.failure)return reply(null,failure);
          if(window.unknown)return reply({session_id:params.session_id,status:'unknown'});
          window.items=items.filter(i=>i.session_id!==params.session_id);
          closedIDs.push(params.session_id);
          return reply({session_id:params.session_id,status:'closed'});
        }
        throw Error(method);
      };
    });
    const ids=()=>page.evaluate(()=>JSON.parse(localStorage.getItem('workspace-v3')).sessions.map(s=>s.id));
    const closes=()=>page.evaluate(()=>log.filter(m=>m.method==='sessions.close').map(m=>m.params));
    const changed=()=>page.evaluate(()=>emit({op:'remoteChanged'}));
    const confirm=()=>page.click('#question .primary');
    const cancel=()=>page.click('#question button[type=button]');
    const local=page.locator('article.current [title="从本机移除"]');
    const pane=page.locator('article.current .endChat');
    await page.goto(pathToFileURL(path.resolve(__dirname,'../app/index.html')).href);
    await page.waitForFunction(()=>JSON.parse(localStorage.getItem('workspace-v3')).sessions.length===4);
    assert.deepEqual(await ids(),['a','lost','other','later']);
    assert.deepEqual(await page.evaluate(()=>log.find(m=>m.method==='sessions.closed').params.session_ids),['gone','lost']);
    await pane.click();
    assert.match(await page.innerText('#question'),/会话 a/);
    assert.match(await page.innerText('#question'),/所有设备/);
    assert.match(await page.innerText('#question'),/历史/);
    await cancel();
    await local.click();
    assert.match(await page.innerText('#question'),/工作站会话仍然保留/);
    await confirm();
    await page.waitForFunction(()=>JSON.parse(localStorage.getItem('workspace-v3')).sessions.length===3);
    assert.deepEqual(await closes(),[]);
    assert.deepEqual(await ids(),['lost','other','later']);

    await page.click('#stationChats');
    await page.waitForSelector('#chatSession:visible');
    assert.equal(await page.inputValue('#chatSession'),'a');
    const choose=id=>page.selectOption('#chatSession',id);
    for(const id of ['','old','pending','unknownTurn']){
      await choose(id);
      assert(await page.isHidden('#endSelected'));
    }
    await choose('b');
    await page.click('#endSelected');
    assert.match(await page.innerText('#question'),/会话 b/);
    await confirm();
    await page.waitForFunction(()=>!document.querySelector('#chatSession option[value=b]'));
    assert.equal((await closes())[0].session_id,'b');
    assert(!Object.hasOwn((await closes())[0],'expected_turn_id'));
    await choose('running');
    await page.click('#submit');
    await pane.click();
    assert.match(await page.innerText('#question'),/中断/);
    await page.evaluate(()=>window.failure='busy');
    await confirm();
    await page.locator('#note').filter({hasText:'刷新'}).waitFor();
    assert((await ids()).length===4);
    const close=(await closes()).at(-1);
    assert.equal(close.expected_turn_id,'turn');
    assert.equal(close.session_id,'running');
    assert.match(close.idempotency_key,/^[a-f0-9-]{36}$/);
    assert(close.expires_at_ms>Date.now());
    await page.evaluate(()=>{window.failure=null;window.unknown=true});
    await pane.click();
    await confirm();
    await page.locator('#note').filter({hasText:'未确认'}).waitFor();
    assert.equal((await closes()).length,3);
    assert((await ids()).length===4);
    await page.evaluate(()=>window.unknown=false);
    await pane.click();
    await confirm();
    await page.waitForFunction(()=>JSON.parse(localStorage.getItem('workspace-v3')).sessions.length===3);
    assert.deepEqual(await ids(),['lost','other','later']);
    await page.click('#stationChats');
    await page.waitForSelector('#chatSession:visible');
    await choose('c');
    await page.click('#submit');
    const input=page.locator('article.current textarea');
    await page.evaluate(()=>{
      Object.assign(items.find(i=>i.session_id==='c'),{state:'running',steer_turn_id:'current',close_turn_id:'current'});
    });
    await changed();
    await page.waitForSelector('article.current [title="追加"]');
    await input.fill('下一条');
    await input.press('Tab');
    await input.fill('草稿');
    await page.evaluate(()=>{
      window.items=items.filter(i=>i.session_id!=='c');
      closedIDs.push('c');
    });
    await changed();
    await page.locator('article.current .composer').filter({hasText:'已结束'}).waitFor();
    assert.equal(await input.inputValue(),'草稿');
    assert.match(await page.innerText('article.current .chatQueue'),/下一条/);
    assert(await pane.isHidden());
    assert.equal(await page.locator('article.current .chatQueue button').count(),0);
    assert(await page.isDisabled('article.current .composer .primary'));
    assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)),/下一条|草稿/);
    await local.click();
    await confirm();
    await page.evaluate(()=>{window.items=[];window.unsupported=true;closedIDs.push('later')});
    await changed();
    await page.waitForFunction(()=>log.filter(m=>m.method==='sessions.closed').at(-1)?.params.session_ids.includes('later'));
    assert.deepEqual(await ids(),['lost','other','later']);
    await page.evaluate(()=>{window.unsupported=false;window.offline=true});
    await changed();
    await page.locator('article.current .composer').filter({hasText:'离线'}).waitFor();
    assert.deepEqual(await ids(),['lost','other','later']);
    await page.evaluate(()=>window.offline=false);
    await changed();
    await page.waitForFunction(()=>JSON.parse(localStorage.getItem('workspace-v3')).sessions.length===2);
    assert.deepEqual(await ids(),['lost','other']);
    assert.equal(await page.evaluate(()=>log.filter(m=>m.method==='messages.send').length),0);
    await page.evaluate(()=>localStorage.setItem('workspace-v3',JSON.stringify({
      sessions:[],visible:[],active:null,layout:1
    })));
    await page.addInitScript(()=>{window.hasRemoteProfile=true});
    await page.reload();
    await page.waitForSelector('#stationChats:visible');
    assert.deepEqual(await page.evaluate(()=>log.filter(m=>m.op==='remote').map(m=>m.method)),['info']);
    await page.click('#new');
    await page.getByRole('button',{name:'继续最近会话'}).click();
    await page.waitForSelector('#chatSession:visible');
    await choose('running');
    await page.fill('#name','暂存名称');
    await page.evaluate(()=>items.unshift({...items[0],session_id:'newPhone'}));
    await changed();
    await page.waitForFunction(()=>document.querySelector('#chatSession option[value=newPhone]'));
    assert.equal(await page.inputValue('#chatSession'),'running');
    assert.equal(await page.inputValue('#name'),'暂存名称');
    await page.click('#endSelected');
    await page.evaluate(()=>{window.items=items.filter(i=>i.session_id!=='running')});
    await changed();
    await page.waitForFunction(()=>document.querySelector('#chatSession').selectedIndex===-1);
    await confirm();
    await page.waitForSelector('#question',{state:'hidden'});
    await page.locator('#chatWarning').filter({hasText:'刷新'}).waitFor();
    assert.equal(await page.inputValue('#name'),'暂存名称');
    assert(await page.isDisabled('#submit'));
    assert(await page.isHidden('#endSelected'));
    assert.deepEqual(await closes(),[]);
    await choose('newPhone');
    await page.click('#endSelected');
    await page.evaluate(()=>window.key='second');
    await confirm();
    await page.locator('#chatWarning').filter({hasText:'其他工作站'}).waitFor();
    assert.deepEqual(await closes(),[]);
    assert.deepEqual(errors,[]);
    console.log('PASS direct close from chooser and pane, local-only removal, running confirmation, explicit cross-device closure, drafts and offline safety');
  } finally {await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
