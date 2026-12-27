const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  try {
    const page = await browser.newPage({viewport:{width:860,height:600},locale:'zh-CN'});
    page.setDefaultTimeout(2800);
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.addInitScript(require('./tauri.cjs'),'Win32');
    await page.addInitScript(()=>{
      window.directID='740ce005-c005-4a66-bbf2-64fd39fc42f7';
      if(!localStorage.getItem('workspace-v3')){
        const sessions=[
          {id:'111111111111',kind:'chat',name:'聊天 1',thread:directID,workstation:'work',stationKey:'key'},
          {id:'222222222222',kind:'managed',name:'托管 Codex 1',host:'work',cwd:'~'},
          {id:'333333333333',kind:'ssh',name:'SSH 1',host:'work',cwd:'~/repo'},
          {id:'555555555555',kind:'codex',name:'Codex 1',host:'work',cwd:'~'},
          {id:'666666666666',kind:'screen-codex',name:'Screen Codex 1',host:'work',cwd:'~'},
          {id:'444444444444',kind:'chat',name:'自定义',thread:'b',workstation:'work',stationKey:'key'}
        ];
        const active=sessions[0].id;
        localStorage.setItem('workspace-v3',JSON.stringify({sessions,active,visible:[active],layout:1}));
      }
      window.remoteName='  状态  栏\n改造 ';
      window.respond=m=>{
        if(m.op!=='remote')return;
        const reply=result=>queueMicrotask(()=>emit({op:'remote',id:m.id,result}));
        if(m.method==='info')reply({paired:true,workstation:'work',station_key:'key'});
        if(m.method==='sessions.list')reply({items:[directID,'b'].map(session_id=>({session_id,title:remoteName,state:'idle'}))});
        if(m.method==='history.page')reply({items:[]});
      };
    });
    await page.goto(pathToFileURL(path.resolve(process.argv[2]||path.join(__dirname,'../app/index.html'))).href);
    const current=page.locator('nav .current .ellipsis');
    const row=text=>page.locator('nav button').filter({hasText:text});
    const expectCurrent=async text=>{
      await current.filter({hasText:text}).waitFor();
      assert.equal(await current.innerText(),text);
      assert.equal(await page.innerText('article.current .bar .ellipsis'),text);
      assert.ok((await page.innerText('#crumb')).endsWith(text));
    };
    const edit=async (old,name)=>{
      await row(old).hover();
      await page.getByRole('button',{name:'重命名「'+old+'」',exact:true}).click();
      assert.equal(await page.inputValue('#question input'),old);
      if(name===null)return page.click('#question button[type=button]');
      await page.fill('#question input',name);
      await page.click('#question .primary');
    };
    await expectCurrent('状态 栏 改造');
    assert.equal(await row('自定义').count(),1);
    await page.evaluate(()=>{window.remoteName='第二版';emit({op:'remoteChanged'})});
    await expectCurrent('第二版');
    await edit('第二版','我的聊天');
    await edit('SSH · repo','工作终端');
    await row('工作终端').waitFor();
    await expectCurrent('我的聊天');
    await page.reload();
    await page.waitForSelector('.history .empty');
    await expectCurrent('我的聊天');
    assert.equal(await row('工作终端').count(),1);
    await edit('我的聊天',null);
    await expectCurrent('我的聊天');
    await edit('我的聊天','   ');
    await expectCurrent('状态 栏 改造');
    await row('托管 Codex').click();
    await page.click('article.current [title="重新连接"]');
    const title=(title,thread='thread-a')=>page.evaluate(({thread,title})=>{
      emit({op:'agentState',id:'222222222222',thread,title,phase:'idle',pending:false});
    },{thread,title});
    const longTitle='<img src=x>'+'Long'.repeat(75);
    await title(longTitle);
    await expectCurrent(longTitle);
    assert.equal(await page.locator('nav img, .bar img').count(),0);
    assert.ok(await page.locator('nav').evaluate(el=>el.scrollWidth<=el.clientWidth));
    assert.ok(await current.evaluate(el=>el.scrollWidth>el.clientWidth));
    await title('托管会话');
    await expectCurrent('托管会话');
    await title('更新后的名称');
    await expectCurrent('更新后的名称');
    await edit('更新后的名称','手工名称');
    await title('远端最新名称');
    await expectCurrent('手工名称');
    await page.click('article.current [title="重命名"]');
    await page.fill('#question input','');
    await page.click('#question .primary');
    await expectCurrent('远端最新名称');
    await title('  ','thread-b');
    assert.match(await current.innerText(),/^托管 Codex/);
    const connect=async name=>{
      await row(name).click();
      await page.click('article.current [title="重新连接"]');
    };
    const terminal=(text,closed=false)=>page.evaluate(({text,closed})=>{
      const bytes=closed?new ArrayBuffer(0):new TextEncoder().encode(text).buffer;
      [...outputs.values()].at(-1).onmessage(bytes);
    },{text,closed});
    await connect(/^Codex$/);
    await terminal('shell command\r\n\x1b]0;初始标题\x07');
    await expectCurrent('初始标题');
    await terminal('\x1b]2;标题\u202e更新\x1b\\');
    await expectCurrent('标题更新');
    await edit('标题更新','本地改名');
    await terminal('\x1b]0;CLI 改名\x07');
    await page.waitForFunction(()=>document.querySelector('article.current .bar .ellipsis').title.includes('CLI 改名'));
    await expectCurrent('本地改名');
    await edit('本地改名','');
    await expectCurrent('CLI 改名');
    await terminal('\x1b]2;11111111-2222-4333-8444-555555555555\x07');
    await expectCurrent('Codex');
    await terminal('\x1b]2;新标题\x07');
    await expectCurrent('新标题');
    await terminal('',true);
    await expectCurrent('Codex');
    await connect('Screen Codex');
    await page.evaluate(()=>emit({op:'output',id:'666666666666',data:btoa('\x1b]2;gnu-screen\x07')}));
    await expectCurrent('gnu-screen');
    await connect('工作终端');
    await edit('工作终端','');
    await expectCurrent('SSH · repo');
    await terminal('\x1b]2;private shell command\x07');
    await page.waitForFunction(()=>calls.some(c=>c.op==='ack_pty'&&c.id===2));
    await expectCurrent('SSH · repo');
    assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)),/状态 栏 改造|远端最新名称|CLI 改名|gnu-screen/);
    await page.evaluate(()=>{
      window.onlineChats=[];
      window.titleReply=()=>new Promise(resolve=>window.deliverTitles=resolve);
      window.respond=m=>{
        if(m.op!=='remote')return;
        const reply=result=>queueMicrotask(()=>emit({op:'remote',id:m.id,result}));
        if(m.method==='info')reply({paired:true,workstation:'work',station_key:'key',device_id:'windows'});
        if(m.method==='sessions.list')reply({items:onlineChats});
      };
      emit({op:'remoteChanged'});
    });
    await page.waitForFunction(()=>window.deliverTitles);
    await page.evaluate(()=>{
      window.onlineChats=[{session_id:directID,title:'重连后标题',state:'idle'}];
      emit({op:'remoteChanged'});
    });
    await row('重连后标题').waitFor();
    await page.evaluate(()=>deliverTitles({[directID]:'过期回复'}));
    assert.equal(await row('重连后标题').count(),1);
    await page.evaluate(()=>{
      window.onlineChats=[];
      window.titleReply=()=>({[directID]:'自动补名',b:'不可覆盖手动名'});
      emit({op:'remoteChanged'});
    });
    await row('自动补名').waitFor();
    assert.equal(await row('自定义').count(),1);
    assert.ok(await row('自动补名').evaluate(el=>el.title.includes('已断开')));
    assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)),/自动补名/);
    await page.evaluate(()=>{
      window.onlineChats=[{session_id:'b',state:'running'}];
      emit({op:'remoteChanged'});
    });
    await row('自定义').filter({hasText:'运行中'}).waitFor();
    const lookup={op:'chat_titles',workstation:'work',peer:'windows',sessions:[await page.evaluate(()=>directID)]};
    assert.deepEqual(await page.evaluate(()=>calls.filter(c=>c.op==='chat_titles')),[lookup,lookup]);
    assert.deepEqual(errors,[]);
    console.log('PASS sidebar names, live and offline titles, stale replies, manual override, reset, SSH and managed thread switch');
  } finally {await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
