const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({ ignoreDefaultArgs:['--hide-scrollbars'], executablePath: process.env.CHROME });
  try {
    const page = await browser.newPage({ viewport: { width: 880, height: 560 }, locale: 'zh-CN' });
    const failures = [];
    page.on('pageerror', e => failures.push(e.message));
    page.on('popup', () => failures.push('unexpected popup'));
    await page.route(/^https?:/, route => {
      failures.push(route.request().url());
      return route.abort();
    });
    page.setDefaultTimeout(3500);
    await page.addInitScript(require('./tauri.cjs'), 'Win32');
    await page.addInitScript(() => {
      Object.defineProperty(crypto, 'randomUUID', {value:undefined});
      window.station = sessionStorage.getItem('mock');
      window.status = 'idle';
      window.offline = false;
      window.sent = false;
      window.readOnly = false;
      window.acknowledged = false;
      window.respond = m => {
        if (m.op !== 'remote') return;
        const { method, params, id } = m;
        const info = () => ({
          public_key: 'public-key', paired: !!station,
          workstation: 'work-1', station_key: station, device_id: 'windows-1'
        });
        const receive = (result, error) => queueMicrotask(() => emit({op:'remote', id, result, error}));
        if (method === 'info' && window.holdInfo) {
          window.finishInfo=()=>receive({paired:false});
          window.holdInfo=false;
          return;
        }
        if (method === 'info') return receive(info());
        if (method === 'pair') {
          if (!['valid-code', 'second-code'].includes(params.code)) return receive(null, 'invalid_pairing');
          sessionStorage.setItem('mock', window.station=params.code === 'valid-code'?'key-1':'key-2');
          window.offline=false;
          return receive(info());
        }
        if (offline) return receive(null, 'offline');
        if (method === 'workstation.capabilities') return receive({can_create_session: !readOnly});
        if (method === 'sessions.list') {
          const sid = params.cursor?'old':'new';
          const item = {
            session_id:sid, title:'secret title '+sid, state:status, updated_at_ms:sent?2:1,
            can_send_message:sid==='new'&&!readOnly, steer_turn_id:window.turn,
          };
          return receive({items:[item], next_cursor:params.cursor?null:'next'});
        }
        if (method === 'sessions.create') {
          window.finishCreate=()=>receive(null,'connection');
          return;
        }
        if (method === 'sessions.create.status') return receive({status:'created',session_id:'new'});
        if (method === 'messages.steer') {
          if (window.stale) return receive(null,'busy');
          return receive({status:'unknown',session_id:'new'});
        }
        if (method === 'messages.send') return receive({status:'unknown',session_id:'new'});
        if (method === 'messages.status') {
          window.sent=acknowledged;
          return receive({status:acknowledged?'accepted':'unknown', session_id:'new'});
        }
        if (method === 'history.page') {
          if (params.cursor) return receive({items:[{message_id:'m0',text:'**earlier**',role:'assistant'}]});
          const reply = [
            '## 结果', '第一行\n**第二行**', '- *列表* 和 `code`', '', '> 引用', '',
            '```js', 'x < y && ' + 'z'.repeat(120), '```', '',
            '| 名称 | 值 |', '| --- | --- |', '| long | ' + 'w'.repeat(120) + ' |', '',
            '<img src=x onerror=alert(1)>', '![<img src=x>](https://example.org/track)',
            '[危险](javascript:alert(1)) [站外](//example.org) [文件](file:///tmp/test)',
            '[**文档**](https://example.org/?a=1&b=2) [源码](/home/项目/test.js#L5)',
            '[差异](http://127.0.0.1:8766/diff/t?a=1&b=2#part) [书架](http://127.0.0.1:28766/)',
            '[伪装](http://127.0.0.1:8766@example.org/diff)',
          ].join('\n');
          const items = [
            {message_id:'m2',text:reply,role:'assistant',truncated:false},
            {message_id:'m1',text:'**private message**\n<em>raw</em>',role:'user'},
          ];
          if(sent) items.unshift({message_id:'m3',text:'draft text',role:'user'});
          return receive({items,next_cursor:'older'});
        }
        throw Error('unexpected method '+method);
      };
    });
    await page.goto(pathToFileURL(path.resolve(process.argv[2] || path.join(__dirname, '../app/index.html'))).href);
    const requests = method => page.evaluate(m => log.filter(row => row.method===m), method);
    const noWsl = async () => assert.deepEqual(
      await page.evaluate(() => log.filter(row => row.op!=='remote')), []);
    const waitText = (selector, part) => page.locator(selector).filter({hasText:part}).first().waitFor();
    await page.click('article.current button[title="移除会话"]');
    await page.click('#question .primary');
    assert.deepEqual(await page.locator('#empty [data-goal]').allTextContents(),['Codex 会话','普通终端']);
    await page.click('#empty [data-goal=terminal]');
    assert(await page.isVisible('[data-mode=local]'));
    await page.click('#cancel');
    await page.click('#settings');
    await page.click('#settingsChat');
    await page.waitForSelector('#pairing');
    assert.equal(await page.inputValue('#publicKey'),'public-key');
    assert.ok(await page.isHidden('#host'));
    await page.fill('#pairCode','bad-code');
    await page.click('#submit');
    await waitText('#chatWarning','配对码无效');
    await page.fill('#pairCode','valid-code');
    await page.click('#submit');
    await waitText('#submit','新建聊天');
    assert.equal(await page.locator('#chatSession option').count(),3);
    await page.click('#cancel');
    await page.setViewportSize({width:700,height:460});
    await page.click('#new');
    assert.deepEqual(await page.locator('#goals strong:visible').allTextContents(),
      ['继续最近会话','新建聊天','用终端打开','普通终端']);
    await page.getByRole('button',{name:'继续最近会话'}).click();
    await waitText('#submit','打开聊天');
    assert.equal(await page.inputValue('#chatSession'),'new');
    assert.equal((await requests('sessions.create')).length,0);
    await page.click('#back');
    await page.getByRole('button',{name:'用终端打开'}).click();
    assert.equal(await page.inputValue('#kind'),'codex');
    await page.click('#cancel');
    await page.evaluate(()=>{window.holdInfo=true});
    const openChat=async()=>{
      await page.click('#new');
      await page.click('#goals [data-goal=codex]');
    };
    await openChat();
    assert.ok(await page.getByRole('button',{name:'GUI 聊天',pressed:true}).isVisible());
    await page.click('[data-mode=tui]');
    await page.click('[data-mode=gui]');
    await waitText('#submit','新建聊天');
    await page.evaluate(()=>finishInfo());
    assert.ok(await page.isHidden('#pairing'));
    assert.ok(await page.isHidden('#kind'));
    assert.match(await page.innerText('#modeHint'),/在聊天框中输入/);
    await page.click('#submit');
    assert.equal(await page.locator('#modes button:visible:disabled').count(),2);
    assert(await page.isDisabled('#back'));
    await page.evaluate(()=>finishCreate());
    await waitText('.history','private message');
    async function checkWidth(){
      const pane=page.locator('article.current .chat');
      const frame=await pane.boundingBox();
      const composer=await pane.locator('.composer').boundingBox();
      const user=await pane.locator('.messages > .user').first().boundingBox();
      const answer=await pane.locator('.messages > .assistant').first().boundingBox();
      const right=box=>box.x+box.width;
      const gutter=composer.x-frame.x;
      assert.ok(gutter>=8 && Math.abs(gutter-(right(frame)-right(composer)))<1,'centered composer');
      assert.ok(Math.abs(answer.x-composer.x)<1 && Math.abs(right(answer)-right(composer))<1,'reply aligned with composer');
      assert.ok(Math.abs(right(user)-right(composer))<1 && user.width<composer.width*.9,'right-aligned bubble');
      assert.equal(await pane.locator('.history').evaluate(el=>el.scrollWidth-el.clientWidth),0,'no horizontal overflow with visible scrollbars');
      return {composer,user,gutter};
    }
    await page.setViewportSize({width:1680,height:900});
    const standard=await checkWidth();
    const editor=page.getByRole('textbox',{name:'给 Codex 发消息'});
    await editor.fill('临时草稿');
    assert.ok(standard.composer.width<=900 && standard.user.width<250,'short text should fit its bubble');
    const expand=page.getByRole('button',{name:'铺满窗格'});
    await expand.click();
    const wide=await checkWidth();
    assert.ok(wide.gutter<=16 && wide.composer.width>standard.composer.width);
    await page.getByRole('button',{name:'恢复标准宽度'}).click();
    assert.equal((await checkWidth()).composer.width,standard.composer.width);
    assert.equal(await editor.inputValue(),'临时草稿');
    await editor.fill('');
    const fromEnd=()=>page.locator('article.current .history').evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight);
    const settle=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)))));
    // An earlier scroll event may arrive after the queue grows but before ResizeObserver runs.
    await page.locator('article.current .history').evaluate(el=>{
      el.style.maxHeight=(el.clientHeight-70)+'px';
      el.dispatchEvent(new Event('scroll'));
    });
    await settle();
    assert.ok(Math.abs(await fromEnd())<2,'keep following when a delayed scroll coincides with a smaller history');
    await page.locator('article.current .history').evaluate(el=>el.style.maxHeight='');
    await page.setViewportSize({width:880,height:560});
    await settle();
    assert.ok(Math.abs(await fromEnd())<2,'keep the last reply visible after resizing');
    await page.locator('article.current .history').evaluate(el=>{el.scrollTop=10});
    await settle();
    await page.setViewportSize({width:700,height:460});
    await settle();
    assert.ok(await fromEnd()>40,'leave earlier messages visible when reading history');
    await page.setViewportSize({width:880,height:560});
    assert.ok(await expand.isHidden());
    assert.equal(await page.getByRole('group',{name:'你',exact:true}).textContent(),'**private message**\n<em>raw</em>');
    const reply = page.locator('.history .assistant');
    assert.deepEqual(await reply.locator('h2, br + strong, li em, li code, blockquote p, th, small').allTextContents(),
      ['结果','第二行','列表','code','引用','名称','值']);
    assert.ok(await page.getByRole('group',{name:'Codex',exact:true}).isVisible());
    await reply.getByRole('button',{name:'复制代码'}).click();
    await waitText('#note','代码已复制');
    assert.equal(await page.evaluate(()=>clip),'x < y && '+'z'.repeat(120)+'\n');
    assert.match(await reply.locator('pre code').textContent(),/^x < y && z/);
    assert.equal(await reply.locator('img, a[href]').count(),0);
    assert.match(await reply.textContent(), /<img src=x onerror=alert\(1\)>\s*<img src=x>/);
    assert.deepEqual(await reply.locator('button[data-link]').allTextContents(),['文档','源码','差异','书架','伪装']);
    assert.match(await reply.getByRole('button',{name:'文档'}).getAttribute('title'),/复制.*example\.org/);
    const url = page.url();
    await reply.getByText('文档').click();
    await waitText('#note','已复制');
    assert.equal(await page.evaluate(() => clip),'https://example.org/?a=1&b=2');
    await reply.getByText('源码').click();
    assert.equal(await page.evaluate(() => clip),'/home/项目/test.js#L5');
    const opens=()=>page.evaluate(()=>calls.filter(c=>c.op==='open_outtray').map(c=>c.url));
    assert.deepEqual(await opens(),[]);
    const link=reply.getByRole('button',{name:'差异'});
    assert.match(await link.getAttribute('title'),/浏览器.*Shift/);
    await link.click({modifiers:['Shift']});
    assert.equal(await page.evaluate(()=>clip),'http://127.0.0.1:8766/diff/t?a=1&b=2#part');
    await reply.getByText('伪装').click();
    assert.equal(await page.evaluate(()=>clip),'http://127.0.0.1:8766@example.org/diff');
    assert.deepEqual(await opens(),[]);
    await link.click();
    await reply.getByText('书架').click();
    assert.deepEqual(await opens(),['http://127.0.0.1:8766/diff/t?a=1&b=2#part','http://127.0.0.1:28766/']);
    assert.equal(page.url(),url);
    await page.getByRole('button',{name:'加载更早的消息'}).click();
    await waitText('.history strong','earlier');
    const [create] = await requests('sessions.create');
    const [lookup] = await requests('sessions.create.status');
    assert.deepEqual(lookup.params,create.params);
    assert.notEqual(create.id,lookup.id);
    assert.equal((await requests('sessions.create')).length,1);
    const input=page.locator('.composer textarea').first();
    await input.fill('draft text');
    assert.ok(await page.getByRole('button',{name:'发送',exact:true}).isEnabled());
    await input.press('Enter');
    await waitText('.composer button','查询结果');
    assert.equal(await input.inputValue(),'draft text');
    await page.evaluate(() => { window.acknowledged=true });
    await page.click('.composer button');
    await waitText('.history','draft text');
    await waitText('.history strong','earlier');
    assert.equal(await input.inputValue(),'');
    const sent=await requests('messages.send');
    assert.equal(sent[0].params.voice,undefined);
    assert.equal(sent.length,1);
    const queries=await requests('messages.status');
    assert.equal(queries.length,2);
    const {text,...original}=sent[0].params;
    for(const q of queries) assert.deepEqual(q.params,original);
    await page.evaluate(() => { window.status='running'; emit({op:'remoteChanged'}); });
    await waitText('.composer','执行');
    await input.fill('next draft');
    assert.ok(await page.isDisabled('.composer button'));
    const change=async(state,turn,acknowledged=true)=>page.evaluate(([state,turn,ack])=>{
      window.status=state;
      window.turn=turn;
      window.acknowledged=ack;
      emit({op:'remoteChanged'});
    },[state,turn,acknowledged]);
    await change('running','turn-a',false);
    await waitText('.composer','Enter 追加');
    await input.press('Shift+Enter');
    await input.press('Enter');
    const submit=page.locator('.composer .primary');
    await waitText('.composer .primary','查询结果');
    assert.equal(await input.inputValue(),'next draft\n');
    const [steer]=await requests('messages.steer');
    assert.equal(steer.params.expected_turn_id,'turn-a');
    assert.equal(steer.params.voice,undefined);
    assert.equal(steer.params.text,'next draft\n');
    const {text:ignored,expected_turn_id,...query}=steer.params;
    assert.deepEqual((await requests('messages.status')).at(-1).params,query);
    await change('idle',null);
    await page.waitForSelector('nav .current [data-phase=idle]');
    await submit.click();
    assert.deepEqual((await requests('messages.status')).at(-1).params,query);
    await change('running','turn-b');
    await waitText('.composer','Enter 追加');
    assert.equal((await requests('messages.steer')).length,1);
    assert.equal(await input.inputValue(),'');
    await page.evaluate(()=>window.stale=true);
    await input.fill('轮次已变');
    await input.dispatchEvent('keydown',{key:'Enter',isComposing:true});
    assert.equal((await requests('messages.steer')).length,1);
    await page.getByRole('button',{name:'追加',exact:true}).click();
    await waitText('article.current .error','当前轮');
    await change('idle',null);
    await waitText('.composer','Enter 发送');
    await waitText('article.current .error','当前轮');
    assert.equal(await input.inputValue(),'轮次已变');
    await change('running','turn-c');
    await waitText('.composer','Enter 追加');
    assert.equal((await requests('messages.send')).length,1);
    await page.evaluate(()=>window.stale=false);
    for(const text of ['下一条','不要这条','最后一条']){
      await input.fill(text);
      await input.press('Tab');
      assert.equal(await input.inputValue(),'');
    }
    const queue=page.locator('.chatQueue');
    await queue.locator('.row').filter({hasText:'不要这条'}).getByRole('button',{name:'取消'}).click();
    assert.deepEqual(await queue.locator('.ellipsis').allTextContents(),['下一条','最后一条']);
    assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)),/下一条|最后一条/);
    await input.fill('next draft');
    await change('waiting','turn-a');
    await waitText('.composer','待办');
    assert.ok(await submit.isDisabled());
    assert.equal((await requests('messages.send')).length,1);
    await change('idle',null);
    await page.waitForFunction(()=>log.filter(r=>r.method==='messages.send').length===2);
    await waitText('.composer','Enter 发送');
    assert.equal((await requests('messages.send')).at(-1).params.text,'下一条');
    assert.equal(await input.inputValue(),'next draft');
    await change('running','turn-d');
    await waitText('.composer','Enter 追加');
    assert.equal((await requests('messages.send')).length,2);
    await change('idle',null,false);
    await waitText('.chatQueue','查询结果');
    assert.equal((await requests('messages.send')).at(-1).params.text,'最后一条');
    await page.evaluate(()=>{window.acknowledged=true});
    await queue.getByRole('button',{name:'查询结果'}).click();
    await page.waitForFunction(()=>!document.querySelector('.chatQueue').children.length);
    assert.equal((await requests('messages.send')).length,3);
    assert.equal(await input.inputValue(),'next draft');
    await change('running',null);
    await waitText('.composer','正在执行');

    await openChat();
    await page.selectOption('#chatSession','old');
    await waitText('#hint','只读，请回原窗口输入');
    await page.click('#submit');
    await waitText('article.current .composer','正在执行');
    await page.evaluate(() => { window.status='idle'; emit({op:'remoteChanged'}); });
    await waitText('article.current .composer','只读，请回原窗口输入');
    assert.ok(!await page.isEditable('article.current .composer textarea'));
    assert.ok(await page.isDisabled('article.current .composer button'));
    await page.click('#layouts button:nth-child(2)');
    await page.keyboard.press('Alt+l');
    await page.waitForSelector('article.current .composer textarea:focus');
    assert.equal(await page.locator('article.current textarea').inputValue(),'next draft');
    const history = page.locator('article.current .history');
    assert.ok((await checkWidth()).gutter<=16,'small panes should reclaim the margins');
    for (const tag of ['pre','.tableScroll']) {
      assert.ok(await history.locator(tag).evaluate(el => {
        el.scrollLeft=30;
        return el.scrollLeft>0;
      }), tag+' must scroll inside the split pane');
    }
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /private message|secret title|valid-code|next draft|draft text/);
    await noWsl();

    await openChat();
    assert.equal(await page.inputValue('#kind'),'chat');
    await page.click('#back');
    await page.click('#goals [data-goal=terminal]');
    await page.click('#submit');
    await page.waitForSelector('article.current .xterm');
    assert.equal(await page.locator('article:not([hidden]) .chat').count(),1);
    await page.reload();
    await waitText('.history','private message');
    await noWsl();
    assert.equal((await requests('sessions.create')).length,0);
    assert.equal((await requests('messages.send')).length,0);
    await page.evaluate(() => {window.offline=true});
    await openChat();
    await waitText('#chatWarning','离线');
    await page.click('#rePair');
    assert.equal(await page.inputValue('#publicKey'),'public-key');
    await page.fill('#pairCode','second-code');
    await page.click('#submit');
    await waitText('#submit','新建聊天');
    await page.click('#cancel');
    await waitText('.composer','其他工作站');
    assert.equal(await page.locator('.history .messages > *').count(),0);
    await page.evaluate(() => {window.readOnly=true});
    await openChat();
    await waitText('#submit','打开聊天');
    assert.equal(await page.locator('#chatSession option').count(),2);
    await page.click('#submit');
    await waitText('article.current .composer','只读');
    assert.equal((await requests('sessions.create')).length,0);
    await noWsl();
    await page.click('#voice');
    assert.equal(await page.evaluate(() => log.filter(m=>m.op==='voiceInfo').length),1);
    await page.evaluate(() => emit({op:'voiceError',detail:'语音尚未设置'}));
    await waitText('#note','语音尚未设置');
    assert.deepEqual(failures,[]);
    console.log('PASS direct pairing, recoverable creation and send, Markdown history, link copy, busy/readonly, split, restore, re-pair and explicit WSL');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode=1; });
