// Forward Tauri helper messages to the real helper. No terminal bridge or WSL process is available.
const { chromium } = require('playwright-core');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { readFileSync, writeFileSync } = require('node:fs');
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
    await page.click('#new');
    await page.click('#goals [data-goal=codex]');
    await page.click('[data-mode=gui]');
    await page.waitForSelector('#pairCode:visible');
    assert.equal(await page.inputValue('#publicKey'), invitation.publicKey);
    if (process.env.WS_SCREENSHOTS) await page.screenshot({path:path.join(process.env.WS_SCREENSHOTS,'pairing.png')});
    await page.fill('#pairCode', invitation.code);
    await page.click('#submit');
    await page.waitForSelector('#chatSession:visible');
    assert.equal(await page.inputValue('#chatSession'), '');
    await page.click('#submit');
    const editor = page.getByRole('textbox', {name:'给 Codex 发消息'});
    const picker = page.locator('article.current .modelPicker');
    const model = picker.getByLabel('模型', {exact:true});
    const effort = picker.getByLabel('思考强度');
    const apply = picker.getByLabel('应用模型设置');
    await model.waitFor();
    const choices = await model.locator('option').evaluateAll(options => options.map(o => o.value));
    const [regular, temporary] = choices.filter(value => value && value !== 'gpt-5');
    assert.ok(regular && temporary);
    await model.selectOption(regular);
    await effort.selectOption('low');
    await apply.click();
    await picker.locator('button:disabled').filter({hasText:/^应用$/}).waitFor();
    await editor.fill('浏览器直连测试');
    await page.getByRole('button', {name:'发送', exact:true}).click();
    await page.getByRole('button', {name:'追加', exact:true}).waitFor();
    await picker.getByLabel('生效范围').selectOption('turn');
    await model.selectOption(temporary);
    await effort.selectOption('high');
    await apply.click();
    await picker.locator('button:disabled').filter({hasText:/^应用$/}).waitFor();
    assert.equal(await model.inputValue(), temporary);
    assert.equal(await effort.inputValue(), 'high');
    if (process.env.WS_SCREENSHOTS) await page.screenshot({path:path.join(process.env.WS_SCREENSHOTS,'model-turn.png')});
    await editor.fill('同轮补充');
    await editor.press('Enter');
    await page.waitForFunction(() => document.querySelector('.composer textarea').value === '');
    await page.getByRole('button', {name:'追加', exact:true}).waitFor();
    await editor.fill('排队验证');
    await editor.press('Tab');
    assert.equal(await editor.inputValue(), '');
    assert.equal(operations.filter(m => m === 'messages.send').length, 1);
    writeFileSync(invitation.release, '');
    for (const text of ['浏览器直连测试', '同轮补充', '收到补充', '排队验证', '排队消息已执行']) {
      await page.locator('.history').getByText(text, {exact:true}).waitFor();
    }
    if (process.env.WS_SCREENSHOTS) await page.screenshot({path:path.join(process.env.WS_SCREENSHOTS,'paired-chat.png')});
    await page.reload();
    await page.getByText('排队消息已执行', {exact:true}).waitFor();
    await model.waitFor();
    assert.equal(await model.inputValue(), regular);
    assert.equal(await effort.inputValue(), 'low');
    assert.equal(operations.filter(op => op === 'sessions.model.set').length, 2);
    console.log('PASS session model and temporary model from browser, defaults after reload');
    const reply = page.locator('.history .assistant').filter({hasText:'排队消息已执行'});
    await reply.locator('button[data-link]').waitFor();
    assert.equal(await reply.locator('button[data-link]').getAttribute('data-link'),'http://127.0.0.1:8766/r/long');
    const body = await reply.locator('pre code').textContent();
    assert.ok(body==='开头'+'中文'.repeat(48000)+'结尾\n','complete Markdown after reconnect');
    console.log('PASS multi-page Chinese code block and delivery link on takeover');
    const storage = await page.evaluate(() => JSON.stringify(localStorage));
    assert(!['浏览器直连测试','同轮补充','排队验证',invitation.code].some(s => storage.includes(s)));
    await page.click('article.current [title="从本机移除"]');
    await page.click('#question .primary');
    await editor.waitFor({state:'detached'});
    assert(!operations.includes('sessions.close'));
    await page.click('#stationChats');
    await page.click('#endSelected');
    assert.match(await page.innerText('#question'), /所有设备/);
    if (process.env.WS_SCREENSHOTS) await page.screenshot({path:path.join(process.env.WS_SCREENSHOTS,'close-confirmation.png')});
    await page.click('#question .primary');
    await page.getByText('会话已结束', {exact:true}).waitFor();
    assert.equal(operations.filter(op => op === 'sessions.close').length, 1);
    await page.waitForFunction(() => document.querySelector('#chatSession').options.length === 1);
    assert.equal(await page.locator('#chatSession option').first().getAttribute('value'), '');
    assert.deepEqual(errors, []);
    assert.equal(operations.filter(op => op === 'messages.send').length, 2);
    for (const method of ['pair','sessions.create','messages.steer']) {
      assert.equal(operations.filter(op => op === method).length, 1, method);
    }
    assert(!operations.some(op => ['open','voiceInfo'].includes(op)));
    console.log('PASS browser → Workspace helper → WSS relay → agent-done → Codex, reload and no WSL requests');
  } finally {
    child.stdin.end();
    await browser.close();
  }
})().catch(err => {console.error(err);process.exitCode=1});
