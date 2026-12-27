const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  try {
    for (const platform of ['MacIntel', 'Linux x86_64', 'Win32']) {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      page.setDefaultTimeout(3500);
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.clock.install();
      await page.addInitScript(require('./tauri.cjs'), platform);
      await page.goto(pathToFileURL(path.resolve(process.argv[2] || path.join(__dirname,'../app/index.html'))).href);
      const requests = () => page.evaluate(() => calls.filter(m => m.op==='reverse_tunnel').map(m => m.action));
      const advance = () => page.clock.fastForward(5000);
      await page.click('#new');
      await advance();
      assert.deepEqual(await requests(), []);
      await page.click('#cancel');
      await page.click('#settings');
      if (platform === 'Win32') {
        assert.deepEqual(await requests(), ['status']);
        const button = page.locator('#tunnelToggle');
        assert(await button.isDisabled());
        assert.match(await page.innerText('#tunnel'), /tunnel\.json/);
        await page.evaluate(() => {
          window.state = 'off';
          window.tunnelReply = action => {
            if (action==='start') window.state='starting';
            if (action==='stop') window.state='off';
            if (window.state==='error') throw Error('WSL unavailable');
            return {state:window.state, host:'user@work', detail:window.state==='retrying'?'<b>network</b>':''};
          };
        });
        await advance();
        assert.match(await page.innerText('#tunnel'), /user@work/);
        assert.match(await page.innerText('#tunnel'), /127\.0\.0\.1:2222/);
        await button.click();
        assert.equal((await requests()).at(-1), 'start');
        await page.evaluate(() => {window.state='retrying'});
        await advance();
        assert.match(await page.innerText('#tunnel'), /<b>network<\/b>/);
        await page.evaluate(() => {window.state='connected'});
        await advance();
        assert.match(await page.innerText('#tunnel'), /已连接/);
        await button.click();
        assert.equal((await requests()).at(-1), 'stop');
        await page.evaluate(() => {window.state='error'});
        await advance();
        assert.match(await page.innerText('#tunnel'), /WSL unavailable/);
        await page.click('#settingsChat');
        assert(!await page.isVisible('#tunnel'));
        const before = await requests();
        await advance();
        await page.click('#cancel');
        await advance();
        assert.deepEqual(await requests(), before);
      } else {
        await advance();
        assert(!await page.isVisible('#tunnel'));
        assert.deepEqual(await requests(), []);
      }
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log('PASS Windows tunnel, explicit start/stop, live settings status, platform isolation');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
