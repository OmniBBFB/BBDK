const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROME});
  try {
    const page = await browser.newPage({viewport:{width:700,height:460},locale:'zh-CN'});
    page.setDefaultTimeout(3500);
    const errors=[];
    page.on('pageerror', e=>errors.push(e.message));
    const a='111111111111', b='222222222222';
    const shared='97578272-a555-4e98-9a30-821afaf9f48d';
    await page.addInitScript(require('./tauri.cjs'),'Win32');
    await page.addInitScript(({a,b,shared})=>{
      const sessions=[
        {id:a,kind:'managed',name:'长标题'.repeat(15),host:'work',cwd:'~'},
        {id:b,kind:'managed',name:'测试',host:'work',cwd:'~'},
        {id:'333333333333',kind:'local',name:'本地'},
        {id:'444444444444',kind:'chat',name:'直连',stationKey:'key',workstation:'work',thread:shared}
      ];
      localStorage.setItem('workspace-v3',JSON.stringify({
        sessions,layout:4,visible:sessions.map(s=>s.id),active:a
      }));
      window.quotaReply=()=>({host:'work',windows:[{minutes:10080,remaining:42}]});
      window.respond=m=>{
        if(m.op!=='remote')return;
        const reply=result=>queueMicrotask(()=>emit({op:'remote',id:m.id,result}));
        if(m.method==='info')reply({paired:true,station_key:'key',workstation:'work'});
        if(m.method==='sessions.list')reply({items:[{session_id:shared,state:'idle',last_turn:window.result}]});
        if(m.method==='history.page')reply({items:[]});
      };
    },{a,b,shared});
    await page.goto(pathToFileURL(path.resolve(process.argv[2]||path.join(__dirname,'../app/index.html'))).href);
    const row=name=>page.locator('nav button').filter({hasText:name});
    const counts=async(total,running,completed,pending)=>{
      assert.deepEqual(await page.locator('#activity strong').allTextContents(),[total,running,completed].map(String));
      assert.equal(await page.textContent('#count'),String(pending));
    };
    const event=payload=>page.evaluate(value=>emit(value),payload);
    const phase=(id,phase,pending=false)=>event({op:'agentState',id,phase,pending,thread:id===a?shared:'other'});
    await page.waitForSelector('.history .empty');
    await counts(1,0,0,0);
    for(const name of ['本地','测试','长标题']){
      await row(name).click();
      await page.click('article.current [title="重新连接"]');
    }
    await counts(3,0,0,0);
    assert.match(await row('本地').getAttribute('title'),/已连接/);
    assert.match(await row('测试').getAttribute('title'),/状态未知/);
    await phase(a,'running');
    await phase(b,'done',true);
    await counts(2,1,1,1);
    assert.ok(await row('长标题').evaluate(button=>{
      const name=button.querySelector('.ellipsis').getBoundingClientRect();
      return name.width>=76&&button.querySelector('.activity-label').getBoundingClientRect().top>=name.bottom;
    }));
    assert.match(await row('直连').innerText(),/运行中/);
    assert.match(await row('长标题').innerText(),/运行中/);
    assert.match(await page.innerText('#status'),/运行中/);
    assert.doesNotMatch(await row('测试').innerText(),/已完成/);
    assert.match(await row('测试').getAttribute('aria-label'),/已完成.*待处理/);
    await page.keyboard.press('Alt+n');
    await counts(2,1,1,0);
    assert.match(await page.getAttribute('article.current .dot','title'),/已完成/);
    await page.click('article.current [title="切换待处理标记"]');
    await phase(b,'running');
    await counts(2,2,0,1);
    assert.match(await row('测试').getAttribute('title'),/运行中.*待处理/);
    for (const [state,label] of [['question','待回答'],['approval','待授权'],['error','失败'],['failed','失败']]){
      await phase(b,state,true);
      await counts(2,1,0,1);
      assert.ok((await row('测试').innerText()).includes(label));
    }
    await phase(b,'done',true);
    await counts(2,1,1,1);
    assert.match(await page.innerText('#status'),/待处理/);
    assert.match(await page.getAttribute('#status','title'),/已完成.*待处理/);
    assert.equal((await page.innerText('footer')).match(/已完成/g)?.length,1);
    await event({op:'exit',id:b});
    await phase(b,'running');
    await counts(1,1,0,1);
    assert.match(await row('测试').getAttribute('title'),/已断开/);
    await page.click('article.current [title="重新连接"]');
    await counts(2,1,0,0);
    await phase(b,'idle');
    await event({op:'output',id:b,data:Buffer.from('Working | ready \x07').toString('base64')});
    await page.waitForFunction(()=>document.querySelector('#count').textContent==='1');
    await counts(2,1,0,1);
    await phase(a,'done',true);
    await counts(2,0,1,2);
    assert.doesNotMatch(await page.innerText('nav'),/已完成/);
    assert.match(await row('直连').getAttribute('title'),/已完成/);
    assert.match(await row('长标题').getAttribute('title'),/已完成/);
    await phase(a,'idle');
    await page.evaluate(()=>{
      window.result={id:'turn',outcome:'error'};
      emit({op:'remoteChanged'});
    });
    await row('直连').filter({hasText:'失败'}).waitFor();
    await counts(2,0,0,2);
    await row('长标题').click();
    await event({op:'voiceInfo',id:'aaaaaaaaaaaa',thread:'voice',host:'work',follow:true});
    await event({op:'voiceState',id:'aaaaaaaaaaaa',connected:true});
    await event({op:'voicePreview',thread:'voice',phase:'idle',follow:true,metrics:{device:'cuda'}});
    await page.click('#voicePin');
    await page.keyboard.press('Control+Alt+v');
    assert.ok(await page.isVisible('#note'));
    assert.ok(await page.evaluate(()=>['footer','nav','#activity','#voiceStatus','#note','.bar'].every(selector=>
      [...document.querySelectorAll(selector)].every(el=>el.scrollWidth<=el.clientWidth))));
    assert.ok(await page.evaluate(()=>document.querySelector('#voiceStatus').getBoundingClientRect().right<=
      document.querySelector('#voicePin').getBoundingClientRect().left));
    await page.click('#toggle');
    assert.ok(await page.isVisible('#activity'));
    assert.deepEqual(errors,[]);
    console.log('PASS Workspace counts, shared sessions, reminders, disconnect, voice and narrow footer');
  } finally { await browser.close() }
})().catch(e=>{console.error(e);process.exitCode=1});
