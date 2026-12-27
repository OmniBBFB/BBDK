const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME});
  try{
    const page=await browser.newPage({viewport:{width:960,height:640},locale:'zh-CN'});
    page.setDefaultTimeout(4000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.addInitScript(require('./tauri.cjs'),'Win32');
    await page.addInitScript(()=>{
      sessionStorage.setItem('native','wezterm');
      const sessions=[
        {id:'111111111111',kind:'chat',name:'聊天',stationKey:'key',workstation:'work',thread:'alpha'},
        {id:'222222222222',kind:'codex',name:'终端',host:'work',cwd:'~'},
        {id:'333333333333',kind:'codex',name:'原生',host:'work',cwd:'~',renderer:'wezterm'}
      ];
      localStorage.setItem('workspace-v3',JSON.stringify({sessions,layout:1,visible:[sessions[0].id],active:sessions[0].id}));
      window.item={session_id:'alpha',state:'idle',updated_at_ms:1};
      window.outcomeReply=()=>new Promise(resolve=>{window.finish=resolve});
      window.respond=m=>{
        if(m.op!=='remote')return;
        const reply=result=>queueMicrotask(()=>emit({op:'remote',id:m.id,result}));
        if(m.method==='info')reply({paired:true,station_key:'key',workstation:'work'});
        if(m.method==='sessions.list')reply({items:[window.item]});
        if(m.method==='history.page')reply({items:[]});
      };
    });
    await page.goto(pathToFileURL(path.resolve(process.argv[2]||path.join(__dirname,'../app/index.html'))).href);
    const row=name=>page.locator('nav button').filter({hasText:name});
    const summary=async(total,running,done)=>{
      assert.deepEqual(await page.locator('#activity strong').allTextContents(),[total,running,done].map(String));
    };
    const update=(state,updated_at_ms)=>page.evaluate(fields=>{
      Object.assign(window.item,fields);
      emit({op:'remoteChanged'});
    },{state,updated_at_ms});
    await page.waitForFunction(()=>!!window.finish);
    await summary(1,0,0);
    await update('running',2);
    await row('聊天').filter({hasText:'运行中'}).waitFor();
    await page.evaluate(()=>{finish({alpha:'done'});window.outcomeReply=()=>({alpha:'error'})});
    await summary(1,1,0);
    await update('idle',3);
    await row('聊天').filter({hasText:'失败'}).waitFor();
    await summary(1,0,0);
    await page.evaluate(()=>{window.outcomeReply=()=>({alpha:'done'})});
    await update('idle',4);
    await page.locator('#completed').filter({hasText:'1'}).waitFor();
    await summary(1,0,1);
    assert.equal(await row('聊天').innerText(),'聊天');
    assert.match(await row('聊天').getAttribute('title'),/已完成/);
    assert.equal(await page.innerText('#status'),'聊天');
    assert.match(await page.getAttribute('#status','title'),/已完成/);
    await update('waiting',5);
    await row('聊天').filter({hasText:'待回应'}).waitFor();
    await summary(1,0,0);
    await page.evaluate(()=>{window.outcomeReply=()=>{throw Error('offline')}});
    await update('idle',6);
    await row('聊天').filter({hasText:'就绪'}).waitFor();
    await summary(1,0,0);
    const connect=async name=>{
      await row(name).click();
      await page.click('article.current [title="重新连接"]');
    };
    await connect('终端');
    const write=text=>page.evaluate(text=>{
      [...outputs.values()][0].onmessage(new TextEncoder().encode(text).buffer);
    },text);
    await write('Working | 标题\r\n\x1b]0;Ready | 标题\x07');
    await row('终端').filter({hasText:'就绪'}).waitFor();
    await summary(2,0,0);
    await write('\x1b]0;Working | 标题\x07');
    await row('终端').filter({hasText:'运行中'}).waitFor();
    assert.ok((await page.getAttribute('article.current .bar .ellipsis','title')).startsWith('标题'));
    await summary(2,1,0);
    await connect('原生');
    const native=title=>page.evaluate(title=>emit({op:'nativeTitle',id:'333333333333',title}),title);
    await native('Thinking | example');
    await summary(3,2,0);
    await write('\x1b]2;Ready | 标题\x07');
    await row('终端').filter({hasText:'就绪'}).waitFor();
    await summary(3,1,0);
    await native('Ready | example');
    await summary(3,0,0);
    await page.evaluate(()=>emit({op:'nativeExit',id:'333333333333'}));
    await native('Working | stale');
    await summary(2,0,0);
    assert.deepEqual(errors,[]);
    console.log('PASS delayed chat results, failures, pending, unavailable status, SSH and native titles');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
