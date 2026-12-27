const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROME});
  try {
    const page = await browser.newPage({viewport:{width:700,height:460}});
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.clock.install();
    await page.addInitScript(require('./tauri.cjs'), 'Win32');
    await page.addInitScript(() => {
      if (sessionStorage.getItem('configured')) {
        window.quotaReply = () => ({host:'user@work', windows:[{minutes:10080, remaining:95, reset:1800000000}],
          balance:'0', unlimited:false});
      }
    });
    const quota = page.locator('#quota');
    await page.goto(pathToFileURL(path.resolve(process.argv[2] || path.join(__dirname,'../app/index.html'))).href);
    const advance = () => page.clock.fastForward(301000);
    await advance();
    assert(await quota.isHidden());
    assert.equal(await page.evaluate(() => calls.filter(m=>m.op==='codex_quota').length),1);
    await page.evaluate(() => sessionStorage.setItem('configured','1'));
    await page.reload();
    assert.match(await quota.innerText(), /周剩余\s*95%/);
    assert.match(await quota.innerText(), /额外点数\s*0/);
    assert.match(await quota.getAttribute('title'), /user@work[\s\S]*重置/);
    await page.evaluate(() => { window.quotaReply = () => { throw Error('offline') }; });
    await advance();
    assert.match(await quota.innerText(), /暂不可用/);
    assert.doesNotMatch(await quota.innerText(), /95%/);
    await page.evaluate(() => {
      window.quotaReply = () => ({host:'work',windows:[{minutes:300,remaining:0},{minutes:10080,remaining:100}],unlimited:true});
    });
    await advance();
    assert.match(await quota.innerText(), /5 小时剩余\s*0%/);
    assert.match(await quota.innerText(), /不限/);
    assert(await page.evaluate(() => document.querySelector('#settings').getBoundingClientRect().bottom <= document.querySelector('aside').getBoundingClientRect().bottom));
    assert(!await page.evaluate(() => JSON.stringify(localStorage).includes('user@work')));
    await page.evaluate(() => {
      const thread=crypto.randomUUID();
      emit({op:'voiceInfo', id:'abcdef123456', thread, host:'work', follow:true});
      emit({op:'voicePreview', thread, phase:'recording', text:'测试长段语音。'.repeat(120), startedAt:Date.now()});
    });
    for (const height of [460, 560, 680]) {
      await page.setViewportSize({width:700, height});
      for(const expanded of [false, true]) {
        if (await page.locator('#voiceExpand').getAttribute('aria-expanded')!==String(expanded))
          await page.click('#voiceExpand');
        const layout=await page.evaluate(() => {
          const bounds = selector => document.querySelector(selector).getBoundingClientRect();
          return bounds('nav').height>=60 && bounds('#voiceText').height>=18 &&
            bounds('#voicePreview').bottom<=bounds('#quota').top &&
            bounds('#settings').bottom<=bounds('aside').bottom;
        });
        assert(layout, '语音与额度同时可见，窗口高度 '+height+'，展开 '+expanded);
      }
    }
    await page.evaluate(() => { window.quotaReply = () => null; });
    await advance();
    assert(await quota.isHidden());
    assert.deepEqual(errors, []);
    console.log('PASS quota opt-in, zero balance, failed refresh, recovery and disable');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
