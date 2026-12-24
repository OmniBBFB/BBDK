const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  try {
    const page = await browser.newPage({ viewport: { width: 880, height: 560 }, locale: 'zh-CN' });
    const failures = [];
    page.on('pageerror', e => failures.push(e.message));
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
            can_send_message:sid==='new'&&!readOnly,
          };
          return receive({items:[item], next_cursor:params.cursor?null:'next'});
        }
        if (method === 'sessions.create') return receive(null, 'connection');
        if (method === 'sessions.create.status') return receive({status:'created',session_id:'new'});
        if (method === 'messages.send') return receive({status:'unknown',session_id:'new'});
        if (method === 'messages.status') {
          window.sent=acknowledged;
          return receive({status:acknowledged?'accepted':'unknown', session_id:'new'});
        }
        if (method === 'history.page') {
          if (params.cursor) return receive({items:[{message_id:'m0',text:'earlier',role:'assistant'}]});
          const items = [
            {message_id:'m2',text:'<img src=x onerror=alert(1)>',role:'assistant',truncated:true},
            {message_id:'m1',text:'private message',role:'user'},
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
    await page.click('#submit');
    await waitText('.history','private message');
    assert.equal(await page.locator('.history img').count(),0);
    assert.equal(await page.locator('.history p').first().textContent(),'private message');
    await page.click('.history button');
    await waitText('.history','earlier');
    const [create] = await requests('sessions.create');
    const [lookup] = await requests('sessions.create.status');
    assert.deepEqual(lookup.params,create.params);
    assert.notEqual(create.id,lookup.id);
    assert.equal((await requests('sessions.create')).length,1);
    const input=page.locator('.composer textarea').first();
    await input.fill('draft text');
    await input.press('Enter');
    await waitText('.composer button','查询结果');
    assert.equal(await input.inputValue(),'draft text');
    await page.evaluate(() => { window.acknowledged=true });
    await page.click('.composer button');
    await waitText('.history','draft text');
    await waitText('.history','earlier');
    assert.equal(await input.inputValue(),'');
    const sent=await requests('messages.send');
    assert.equal(sent.length,1);
    const queries=await requests('messages.status');
    assert.equal(queries.length,2);
    const {text,...original}=sent[0].params;
    for(const q of queries) assert.deepEqual(q.params,original);
    await page.evaluate(() => { window.status='running'; emit({op:'remoteChanged'}); });
    await waitText('.composer','执行');
    await input.fill('next draft');
    assert.ok(await page.isDisabled('.composer button'));
    await page.click('#openChat');
    await page.selectOption('#chatSession','old');
    await page.click('#submit');
    await page.evaluate(() => { window.status='idle'; emit({op:'remoteChanged'}); });
    await waitText('article.current .composer','只读');
    await page.click('#layouts button:nth-child(2)');
    await page.keyboard.press('Alt+l');
    await page.waitForSelector('article.current .composer textarea:focus');
    assert.equal(await page.locator('article.current textarea').inputValue(),'next draft');
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /private message|secret title|valid-code|next draft|draft text/);
    await noWsl();

    await page.click('#new');
    assert.equal(await page.inputValue('#kind'),'chat');
    await page.selectOption('#kind','local');
    await page.click('#submit');
    await page.waitForSelector('article.current .xterm');
    assert.equal(await page.locator('article:not([hidden]) .chat').count(),1);
    await page.reload();
    await waitText('.history','private message');
    await noWsl();
    assert.equal((await requests('sessions.create')).length,0);
    assert.equal((await requests('messages.send')).length,0);
    await page.evaluate(() => {window.offline=true});
    await page.click('#openChat');
    await waitText('#chatWarning','离线');
    await page.click('#rePair');
    assert.equal(await page.inputValue('#publicKey'),'public-key');
    await page.fill('#pairCode','second-code');
    await page.click('#submit');
    await waitText('#submit','新建聊天');
    await page.click('#cancel');
    await waitText('.composer','其他工作站');
    assert.equal(await page.locator('.history .messages p').count(),0);
    await page.evaluate(() => {window.readOnly=true});
    await page.click('#openChat');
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
    console.log('PASS direct pairing, recoverable creation and send, history, busy/readonly, split, restore, re-pair and explicit WSL');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode=1; });
