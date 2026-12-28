const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

const app=pathToFileURL(path.resolve(process.argv[2] || path.join(__dirname,'../app/index.html'))).href;

async function verifyLegacy(browser, version, platform) {
  const page=await browser.newPage();
  page.setDefaultTimeout(3500);
  await page.addInitScript(require('./tauri.cjs'),platform);
  await page.addInitScript(version=>{
    if(localStorage.getItem('workspace-v3'))return;
    const kinds=version===3?['screen-codex','screen-shell','codex']:['codex','shell'];
    const sessions=kinds.map((kind,i)=>({
      id:String(i+1).padStart(12,'0'),kind,name:'项目 '+i,host:'user@work',cwd:'~/repo '+i
    }));
    const active=sessions[0].id;
    localStorage.setItem('workspace-v'+version,JSON.stringify({sessions,active,visible:[active],layout:1}));
  },version);
  await page.goto(app);
  const opened=()=>page.evaluate(()=>calls.filter(m=>m.op==='open_pty'||m.op==='native_open'||m.message?.op==='open'));
  const bar=title=>page.locator('article.current button[title="'+title+'"]');
  assert.deepEqual(await opened(),[]);
  assert.match(await page.innerText('article.current .error'),/无法恢复原进程/);
  await bar('新建普通 SSH 连接').click();
  await page.click('#question button[type=button]');
  assert.deepEqual(await opened(),[]);
  await page.reload();
  assert.deepEqual(await opened(),[]);
  const kinds=version===3?['codex','ssh','codex']:['codex','ssh'];
  for(const [i,kind] of kinds.entries()){
    await page.locator('nav button').filter({hasText:'项目 '+i}).click();
    assert.equal((await opened()).length,i);
    if(i===2){
      await bar('重新连接').click();
    }else{
      await bar('新建普通 SSH 连接').click();
      assert.match(await page.innerText('#question p'),/user@work.*~\/repo/);
      assert.equal((await opened()).length,i);
      await page.click('#question .primary');
    }
    await page.waitForFunction(count=>calls.filter(m=>m.op==='open_pty').length===count,i+1);
    const launches=await opened();
    assert.equal(launches.length,i+1);
    assert.equal(launches[i].op,'open_pty');
    assert.deepEqual(launches[i].target,{kind,host:'user@work',cwd:'~/repo '+i});
  }
  await page.reload();
  assert.deepEqual(await opened(),[]);
  assert.equal(await page.locator('article button[title="新建普通 SSH 连接"]').count(),0);
  await page.close();
  console.log('PASS',platform,'v'+version,'disconnected legacy panes require explicit new SSH');
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  try {
    await verifyLegacy(browser,1,'Win32');
    await verifyLegacy(browser,2,'Win32');
    await verifyLegacy(browser,3,'Win32');
    await verifyLegacy(browser,3,'Linux x86_64');
    for (const platform of ['MacIntel','Linux x86_64','Win32']) {
      const page = await browser.newPage({ viewport: { width: 1140, height: 740 } });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      page.setDefaultTimeout(3500);
      await page.addInitScript(require('./tauri.cjs'), platform);
      await page.goto(app);
      const commands = op => page.evaluate(name => calls.filter(m => m.op === name), op);
      const opened = () => commands('open_pty');
      const writes = () => commands('input_pty');
      const bar = title => page.locator('article.current button[title="' + title + '"]');
      const stream = (id,text) => page.evaluate(({id,text}) => {
        outputs.get(id).onmessage(new TextEncoder().encode(text).buffer);
      },{id,text});
      const [local] = await opened();
      assert.equal(local.target.kind,'local');
      assert(local.cols>80 && local.rows>20);
      assert.equal(await page.isVisible('#voice'),platform==='Win32');
      const sidebar = page.getByRole('complementary');
      assert.equal(await sidebar.getByRole('button',{name:'字宽测试',exact:true}).count(),0);
      assert(await sidebar.getByRole('button',{name:'连接设置',exact:true}).isVisible());
      await page.keyboard.press('a');
      assert.deepEqual((await writes()).at(-1),{op:'input_pty', id:local.id, data:'a'});
      await stream(local.id,'你好✅\r\n✅END\r\n🤖END\r\n▀▄█─·中文END\x1b[2;3HXYZ\x1b[3;3HXYZ\x1b[4;10HXYZ');
      await page.waitForFunction(id => calls.some(m => m.op==='ack_pty' && m.id===id),local.id);
      assert.deepEqual(await page.evaluate(() => {
        const term=views.get(data.active).term;
        term.select(0,0,6);
        return [0,1,2,3].map(i => term.buffer.active.getLine(i).translateToString(true));
      }), ['你好✅','✅XYZ','🤖XYZ','▀▄█─·中文XYZ']);
      await bar('复制选区').click();
      assert.equal((await commands('clipboard_write')).at(-1).text,'你好✅');
      await bar('粘贴').click();
      assert.equal((await writes()).at(-1).data,'你好✅');
      if(platform!=='MacIntel'){
        await page.evaluate(() => {window.clip='paste once'});
        await page.keyboard.press('Control+Shift+v');
        assert.equal((await writes()).filter(m=>m.data==='paste once').length,1);
      }
      await page.evaluate(() => {window.clip='one\ntwo'});
      await bar('粘贴').click();
      await page.click('#question button[type=button]');
      assert.equal((await writes()).filter(m=>m.data.includes('two')).length,0);
      if(platform==='Win32'){
        const target='http://127.0.0.1:8766/diff/t?file=a%20b#line';
        const link=(url,label)=>'\x1b]8;;'+url+'\x07'+label+'\x1b]8;;\x07';
        await stream(local.id,'\x1b[1;1H'+link(target,'Diff')+'   '+link('https://example.org','Other'));
        await page.waitForFunction(()=>views.get(data.active).term.buffer.active.getLine(0).translateToString().startsWith('Diff   Other'));
        const screen=page.locator('article.current .xterm-screen');
        const [width,height]=await page.evaluate(()=>{
          const term=views.get(data.active).term;
          const box=term.element.querySelector('.xterm-screen').getBoundingClientRect();
          return [box.width/term.cols,box.height/term.rows];
        });
        const visit=async col=>{
          const position={x:Math.round(width*(col+.5)),y:Math.round(height*.5)};
          await screen.hover({position});
          await screen.click({position});
        };
        await visit(8);
        assert.deepEqual(await commands('open_outtray'),[]);
        await visit(1);
        assert.deepEqual(await commands('open_outtray'),[{op:'open_outtray',url:target}]);
      }
      await page.click('#toggle');
      await page.waitForFunction(cols => calls.some(c => c.op==='resize_pty' && c.cols>cols),local.cols);
      await page.click('#toggle');
      await page.keyboard.press(platform==='MacIntel'?'Meta+d':'Control+Shift+d');
      assert.equal((await opened()).length,2);
      const split = page.locator('#handle');
      const rect = await split.boundingBox();
      await page.mouse.move(rect.x+5,rect.y+60);
      await page.mouse.down();
      await page.mouse.move(rect.x+110,rect.y+60);
      await page.mouse.up();
      assert(Number(await split.getAttribute('aria-valuenow'))>55);
      await split.dblclick();
      assert.equal(await split.getAttribute('aria-valuenow'),'50');
      await page.click('#new');
      assert.deepEqual(await page.locator('#goals strong:visible').allTextContents(),['Codex 会话','普通终端']);
      assert(await page.isHidden('#submit'));
      assert(await page.isHidden('#host'));
      assert(await page.isHidden('#modes'));
      await page.click('#goals [data-goal=terminal]');
      assert(await page.getByRole('button',{name:'本地终端',pressed:true}).isVisible());
      assert.equal(await page.isVisible('[data-mode=wsl]'),platform==='Win32');
      assert(await page.isHidden('#advanced'));
      await page.click('[data-mode=ssh]');
      assert(await page.isHidden('#kind'));
      assert(await page.isHidden('#advanced'));
      const options=()=>page.locator('#kind option').evaluateAll(list=>list.map(o=>o.value));
      assert.deepEqual(await options(),['ssh']);
      await page.fill('#host','user@host');
      await page.fill('#cwd','~/work tree');
      await page.click('#submit');
      const ssh=(await opened()).at(-1);
      assert.equal(ssh.target.kind,'ssh');
      assert.equal(ssh.target.host,'user@host');
      assert.equal(ssh.target.cwd,'~/work tree');
      await page.click('#new');
      await page.locator('#goals [data-goal=codex]').press('Space');
      assert(await page.isHidden('#kind'));
      assert.equal(await page.isVisible('#advanced'),platform==='Win32');
      assert.ok(await page.getByRole('button',{name:'TUI 终端',pressed:true}).isVisible());
      assert.deepEqual(await options(),platform==='Win32'?['codex','managed']:['codex']);
      assert.match(await page.innerText('#modeHint'),/在终端中输入/);
      assert.equal(await page.inputValue('#kind'),'codex');
      await page.click('#submit');
      const codex=(await opened()).at(-1);
      assert.equal(codex.target.kind,'codex');
      assert.equal(codex.target.host,'user@host');
      await page.keyboard.press('b');
      assert.deepEqual((await writes()).at(-1),{op:'input_pty',id:codex.id,data:'b'});
      await stream(codex.id,'');
      await bar('重新连接').click();
      const next=(await opened()).at(-1);
      assert.notEqual(next.id,codex.id);
      await stream(codex.id,'stale');
      await stream(next.id,'new');
      await page.waitForFunction(id=>calls.some(c=>c.op==='ack_pty' && c.id===id),next.id);
      assert.equal(await page.evaluate(() =>
        views.get(data.active).term.buffer.active.getLine(0).translateToString(true)), 'new');
      await bar('移除会话').click();
      await page.click('#question .primary');
      await page.waitForFunction(() => calls.some(m => m.op==="close_pty"));
      assert.equal((await commands('close_pty')).at(-1).id,next.id);
      assert.deepEqual(await commands('helper_send'),[]);
      await page.click('#new');
      await page.click('#goals [data-goal=codex]');
      await page.click('#submit');
      await page.reload();
      assert.deepEqual(await opened(),[]);
      assert.deepEqual(await commands('helper_send'),[]);
      assert.equal(await page.locator('article:not([hidden])').count(),2);
      // At the narrowest split, restored panes also need room for reconnect.
      const handle = await split.boundingBox();
      await page.mouse.move(handle.x+5,handle.y+60);
      await page.mouse.down();
      await page.mouse.move(260,handle.y+60);
      await page.mouse.up();
      for (const width of [1140,700]) {
        await page.setViewportSize({width,height:560});
        const toolbar = page.locator('#grid article:first-child .bar');
        assert(await toolbar.evaluate(el => el.scrollWidth <= el.clientWidth &&
          el.querySelector('.ellipsis').clientWidth >= 42), 'pane title and actions must fit');
      }
      assert.deepEqual(errors,[]);
      await page.close();
      console.log('PASS',platform,'PTY, resize, Unicode, clipboard, split, SSH, Codex and explicit reconnect');
    }
  } finally { await browser.close(); }
})().catch(e=>{ console.error(e); process.exitCode=1; });
