// Forward Tauri helper messages to the real helper. No terminal bridge or WSL process is available.
const { chromium } = require('playwright-core');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { readFileSync } = require('node:fs');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const assert = require('node:assert/strict');

(async () => {
  const invitation = JSON.parse(readFileSync(0, 'utf8'));
  const browser = await chromium.launch({executablePath: process.env.CHROME});
  const child = spawn(process.argv[2], [], {stdio: ['pipe', 'pipe', 'inherit'],
    env: {XDG_CONFIG_HOME: invitation.config, SSL_CERT_FILE: invitation.cert}});
  try {
    const page = await browser.newPage({viewport: {width: 1160, height: 740}, locale: 'zh-CN'});
    page.setDefaultTimeout(10000);
    const errors = [], operations = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.exposeFunction('postNative', m => {
      operations.push(m.op === 'remote' ? m.method : m.op);
      if (m.op === 'remote') child.stdin.write(JSON.stringify(m) + '\n');
    });
    await page.addInitScript(require('./tauri.cjs'), 'Linux x86_64');
    await page.addInitScript(() => { window.respond = m => window.postNative(m) });
    createInterface({input:child.stdout}).on('line', line => {
      page.evaluate(data => window.emit(data), JSON.parse(line))
        .catch(err => { if (!page.isClosed()) errors.push(err.message) });
    });
    await page.goto(pathToFileURL(path.resolve(__dirname, '../app/index.html')).href);
    await page.click('#openChat');
    await page.waitForSelector('#pairCode:visible');
    assert.equal(await page.inputValue('#publicKey'), invitation.publicKey);
    if (process.env.WS_SCREENSHOTS) await page.screenshot({path:path.join(process.env.WS_SCREENSHOTS,'pairing.png')});
    await page.fill('#pairCode', invitation.code);
    await page.click('#submit');
    await page.waitForSelector('#chatSession:visible');
    assert.equal(await page.inputValue('#chatSession'), '');
    await page.click('#submit');
    const editor = page.getByRole('textbox', {name:'给 Codex 发消息'});
    await editor.fill('浏览器直连测试');
    await page.getByRole('button', {name:'发送', exact:true}).click();
    await page.getByText('工作站回复 OK', {exact:true}).waitFor();
    await page.getByText('浏览器直连测试', {exact:true}).waitFor();
    if (process.env.WS_SCREENSHOTS) await page.screenshot({path:path.join(process.env.WS_SCREENSHOTS,'paired-chat.png')});
    await page.reload();
    await page.getByText('工作站回复 OK', {exact:true}).waitFor();
    const storage = await page.evaluate(() => JSON.stringify(localStorage));
    assert(!storage.includes('浏览器直连测试') && !storage.includes(invitation.code));
    assert.deepEqual(errors, []);
    for (const method of ['pair','sessions.create','messages.send']) {
      assert.equal(operations.filter(op => op === method).length, 1, method);
    }
    assert(!operations.some(op => ['open','voiceInfo'].includes(op)));
    console.log('PASS browser → Workspace helper → WSS relay → agent-done → Codex, reload and no WSL requests');
  } finally {
    child.stdin.end();
    await browser.close();
  }
})().catch(err => {console.error(err);process.exitCode=1});
