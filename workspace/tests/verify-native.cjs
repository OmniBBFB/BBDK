const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  try {
    await verifyNative(browser,'Linux x86_64','kitty','Kitty');
    await verifyNative(browser,'Win32','wezterm','WezTerm');
    await verifyNative(browser,'MacIntel');
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1});

async function verifyNative(browser,platform,renderer,name) {
    const page = await browser.newPage({ viewport: {width: 1140, height: 740} });
    page.setDefaultTimeout(3500);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(require('./tauri.cjs'), platform);
    await page.goto(pathToFileURL(path.resolve(process.argv[2] || path.join(__dirname,'../app/index.html'))).href);
    const commands = op => page.evaluate(op => calls.filter(m => m.op === op), op);
    const native = () => commands('native_open');
    const latest = () => page.evaluate(() => calls.filter(m => m.op === 'native_layout').at(-1)?.layout);
    const focused = () => page.evaluate(() => calls.filter(m => m.op === 'native_layout' && m.layout.focus).at(-1)?.layout.focus);
    const emit = message => page.evaluate(m => window.emit(m), message);
    const bar = title => page.locator('article.current button[title="' + title + '"]');
    if(renderer==='kitty')assert.match(await page.evaluate(()=>views.get(data.active).term.options.fontFamily),/^"Iosevka Nerd Font"/);
    const create=async goal=>{
      await page.click('#new');
      await page.click('#goals [data-goal='+goal+']');
    };
    await create('terminal');
    assert(!await page.isVisible('#renderer'));
    await page.click('#cancel');
    if(!renderer){
      assert.equal((await commands('open_pty'))[0].target.kind,'local');
      assert.deepEqual(await native(),[]);
      assert.deepEqual(errors,[]);
      await page.close();
      console.log('PASS',platform,'uses xterm.js');
      return;
    }
    await page.evaluate(value=>sessionStorage.setItem('native',value),renderer);
    await page.reload();
    await create('terminal');
    await page.waitForSelector('#renderer');
    assert.equal(await page.inputValue('#renderer'),'xterm');
    assert.deepEqual(await page.locator('#renderer option').allTextContents(),[
      '内置终端 · xterm.js',name+' · 本机配置'
    ]);
    if(platform==='Win32'){
      await page.click('[data-mode=wsl]');
      assert(!await page.isVisible('#renderer'));
      assert(!await page.isVisible('#advanced'));
    }
    await page.click('[data-mode=ssh]');
    await page.click('#advanced summary');
    await page.selectOption('#kind','screen-shell');
    assert(!await page.isVisible('#renderer'));
    await page.click('#back');
    await page.click('#goals [data-goal=codex]');
    await page.selectOption('#renderer',renderer);
    await page.click('#advanced summary');
    for(const kind of platform==='Win32'?['managed','screen-codex']:['screen-codex']){
      await page.selectOption('#kind',kind);
      assert(!await page.isVisible('#renderer'));
      assert.match(await page.innerText('#hint'),/内置终端/);
    }
    await page.selectOption('#kind','codex');
    assert.equal(await page.inputValue('#renderer'),renderer);
    await page.click('[data-mode=gui]');
    assert(!await page.isVisible('#renderer'));
    assert(!await page.isVisible('#advanced'));
    assert.deepEqual(await native(),[]);
    await page.click('#cancel');
    await create('terminal');
    assert.equal(await page.inputValue('#renderer'),'xterm','cancelled selections are temporary');
    await page.selectOption('#renderer',renderer);
    await page.click('#submit');
    const [local]=await native();
    assert.equal(local.renderer,renderer);
    assert.equal(local.target.kind,'local');
    assert.match(local.id,/^[a-f0-9]{12}$/);
    assert.deepEqual(await commands('open_pty'),[]);
    assert(!await page.locator('article.current .xterm').count());
    assert(!await bar('复制选区').count());
    assert(!await bar('粘贴').count());
    assert.equal(await page.locator('article.current .renderer').innerText(),name);
    assert.equal(await focused(),local.id);
    await page.click('#layouts button:nth-child(2)');
    const rect=page.locator('article.current .term');
    const bounds=await rect.boundingBox();
    const layout=await latest();
    assert.equal(layout.width,1140);
    assert.equal(layout.height,740);
    assert.deepEqual(layout.panes,[{id:local.id,...bounds}]);
    await page.click('#toggle');
    await page.waitForFunction(w=>calls.filter(m=>m.op==='native_layout').at(-1).layout.panes[0].width>w,bounds.width);
    await page.click('#toggle');
    await page.setViewportSize({width:1080,height:720});
    await page.waitForFunction(()=>calls.filter(m=>m.op==='native_layout').at(-1).layout.width===1080);
    await emit({op:'nativeKey',id:local.id,code:'KeyL'});
    assert.equal(await focused(),'web');
    assert.notEqual(await page.evaluate(()=>data.active),local.id);
    await page.click('#layouts button:first-child');
    assert.deepEqual((await latest()).panes,[]);
    await page.click('#layouts button:nth-child(2)');
    const before=(await commands('native_layout')).length;
    await emit({op:'nativeFocus',id:local.id});
    await emit({op:'nativeFocus',id:local.id});
    assert.equal(await page.evaluate(()=>data.active),local.id);
    assert(!(await commands('native_layout')).slice(before).some(c=>c.layout.focus));
    await page.locator('article:not(.current):visible .term').click();
    await bar('重新连接').click();
    assert.equal(await focused(),'web');
    await page.keyboard.press('Alt+l');
    assert.equal(await focused(),local.id);
    // Browser key delivery may race X11 focus, so never leave the old PTY's textarea focused.
    await page.keyboard.press('b');
    assert.deepEqual(await commands('input_pty'),[]);
    for(const [btn,close] of [['#settings','#cancel'],['article.current [title="重命名"]','#question button[type=button]']]) {
      await page.click(btn);
      assert.deepEqual((await latest()).panes,[]);
      assert.equal(await focused(),'web');
      await page.click(close);
      await page.waitForFunction(id=>calls.filter(m=>m.op==='native_layout'&&m.layout.focus).at(-1).layout.focus===id,local.id);
    }
    await emit({op:'nativeExit',id:local.id,detail:name+' 已退出'});
    await page.locator('article.current .error').filter({hasText:name+' 已退出'}).waitFor();
    await bar('重新连接').click();
    assert.equal((await native()).at(-1).id,local.id);
    await bar('移除会话').click();
    await page.click('#question .primary');
    await page.waitForFunction(()=>calls.some(c=>c.op==='native_close'));
    assert.equal((await commands('native_close'))[0].id,local.id);
    for (const kind of ['ssh','codex']) {
      await create(kind==='codex'?'codex':'terminal');
      if(kind==='ssh')await page.click('[data-mode=ssh]');
      assert.equal(await page.inputValue('#renderer'),renderer);
      await page.fill('#host','dev@work');
      await page.fill('#cwd','~/work tree');
      await page.click('#submit');
      assert.deepEqual((await native()).at(-1).target,{kind,host:'dev@work',cwd:'~/work tree'});
    }
    assert.equal((await commands('open_pty')).length,1);
    await page.reload();
    assert.deepEqual(await native(),[]);
    await bar('重新连接').click();
    assert.equal((await native())[0].target.kind,'codex');
    assert.equal((await native())[0].renderer,renderer);
    await page.evaluate(other=>sessionStorage.setItem('native',other),renderer==='kitty'?'wezterm':'kitty');
    await page.reload();
    await bar('重新连接').click();
    await page.waitForSelector('#question[open]');
    assert.match(await page.locator('#question h2').innerText(),new RegExp(name));
    await page.click('#question button[type=button]');
    assert.deepEqual(await native(),[]);
    assert.deepEqual(await commands('open_pty'),[]);
    assert.equal(await page.locator('article.current .renderer').innerText(),name);
    await page.evaluate(()=>sessionStorage.removeItem('native'));
    await page.reload();
    await bar('重新连接').click();
    await page.waitForSelector('#question[open]');
    assert.deepEqual(await native(),[]);
    assert.deepEqual(await commands('open_pty'),[]);
    await page.click('#question .primary');
    await page.waitForFunction(()=>calls.some(m=>m.op==='open_pty'));
    assert.equal((await commands('open_pty'))[0].target.kind,'codex');
    await page.evaluate(value=>sessionStorage.setItem('native',value),renderer);
    await page.reload();
    await page.evaluate(()=>window.nativeError='模拟启动失败');
    await create('terminal');
    assert.equal(await page.inputValue('#renderer'),renderer,'reconnect fallback preserves new pane preference');
    await page.click('#submit');
    await page.locator('article.current .error').filter({hasText:'模拟启动失败'}).waitFor();
    assert.deepEqual(await commands('open_pty'),[]);
    await bar('重新连接').click();
    await page.click('#question [value=retry]');
    await page.waitForFunction(()=>calls.filter(c=>c.op==='native_open').length===2);
    await bar('重新连接').click();
    await page.click('#question .primary');
    await page.waitForFunction(()=>calls.some(m=>m.op==='open_pty'));
    assert.equal((await commands('open_pty'))[0].target.kind,'local');
    assert(!await page.locator('article.current .renderer').count());
    await page.evaluate(()=>delete window.nativeError);
    await page.setViewportSize({width:700,height:460});
    for(const kind of platform==='Win32'?['wsl','managed','screen-codex','screen-shell']:['screen-codex','screen-shell']){
      await create(['wsl','screen-shell'].includes(kind)?'terminal':'codex');
      assert.equal(await page.inputValue('#renderer'),renderer);
      if(kind==='wsl')await page.click('[data-mode=wsl]');
      else{
        if(kind==='screen-shell')await page.click('[data-mode=ssh]');
        await page.click('#advanced summary');
        assert(await page.locator('#launcher').evaluate(el=>el.scrollHeight<=el.clientHeight));
        await page.selectOption('#kind',kind);
        await page.click('#advanced summary');
        assert.match(await page.innerText('#advanced summary'),kind==='managed'?/托管与语音输入/:/断线后保持运行/);
      }
      assert(await page.isHidden('#renderer'));
      assert(await page.locator('#launcher').evaluate(el=>el.scrollHeight<=el.clientHeight && el.scrollWidth<=el.clientWidth));
      const before=(await native()).length;
      await page.click('#submit');
      assert.equal((await native()).length,before);
      if(platform==='Win32'){
        const mapped={wsl:'local',managed:'native','screen-codex':'codex','screen-shell':'shell'};
        const {message}=(await commands('helper_send')).filter(c=>c.message.op==='open').at(-1);
        assert.equal(message.kind,mapped[kind]);
      }else assert.equal((await commands('open_pty')).at(-1).target.kind,kind);
    }
    await page.click('#settings');
    await page.click('#submit');
    await page.reload();
    await create('codex');
    assert.equal(await page.inputValue('#renderer'),renderer,'hidden selectors and settings preserve preference');
    await page.selectOption('#renderer','xterm');
    await page.click('#submit');
    assert.equal((await commands('open_pty')).at(-1).target.kind,'codex');
    await page.reload();
    await create('terminal');
    assert.equal(await page.inputValue('#renderer'),'xterm','explicit selection of built-in terminal is saved');
    assert.deepEqual(errors,[]);
    await page.close();
    console.log('PASS',platform,name,'mixed layout, visibility, focus, modal cover, reconnect, explicit fallback and disposal');
}
