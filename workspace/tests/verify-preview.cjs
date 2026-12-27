const { randomUUID } = require('node:crypto');
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  try {
    const page = await browser.newPage({ viewport: { width: 1270, height: 790 }, locale: 'zh-CN' });
    const failures = [];
    page.on('pageerror', (e) => {
      console.log(e);
      failures.push(e);
    });
    page.setDefaultTimeout(3000);
    await page.addInitScript(require('./tauri.cjs'), 'Win32');
    await page.goto(
      pathToFileURL(path.resolve(process.argv[2] || path.join(__dirname, '../app/index.html'))).href,
    );
    await page.click('#settings');
    assert.equal(await page.inputValue('#host'), '');
    await page.fill('#host', 'work');
    await page.click('#submit');
    const emit = (data) => page.evaluate((d) => window.emit(d), data);
    const info = {
      op: 'voiceInfo',
      thread: randomUUID(),
      id: 'abcdef123456',
      name: 'BBDK 语音会话',
      host: 'work',
      follow: false,
      autoOpen: true,
    };
    const stage = page.locator('#voicePhase');
    const captions = page.locator('#voiceText');
    const latest = page.locator('#voiceLatest');
    const timer = page.locator('#voiceTimer');
    const card = page.locator('#voicePreview');
    const start = Date.now() - 19500;
    const snap = (phase, text = '', startedAt = start, thread = info.thread) =>
      emit({ op: 'voicePreview', phase, thread, text, startedAt });
    const bounds = async () =>
      page.evaluate(() => {
        const sel = (s) => document.querySelector(s);
        const check = (s) => {
          const e = sel(s);
          return e.scrollWidth <= e.clientWidth + 1;
        };
        const nav = sel('nav').getBoundingClientRect();
        const rail = sel('aside').getBoundingClientRect();
        const card = sel('#voicePreview').getBoundingClientRect();
        return {
          content: ['aside', '.previewHead', '#voiceText', '.previewFoot', '#voicePreview', 'body'].every(
            check,
          ),
          visible:
            nav.height >= 60 &&
            card.bottom <= rail.bottom &&
            card.top >= nav.bottom &&
            sel('#settings').getBoundingClientRect().bottom <= rail.bottom,
        };
      });
    const pos = () =>
      captions.evaluate((el) => ({ top: el.scrollTop, max: el.scrollHeight - el.clientHeight }));
    const atBottom = async () => {
      const { top, max } = await pos();
      assert.ok(Math.abs(max - top) < 2, JSON.stringify({ top, max }));
    };
    const full =
      '先确认这次讨论的目标。正在说一段很长的话，我希望一直能看到前面说过的内容，随时可以向上翻看。\n再说到会话切换，按住 Alt + X 时，语音只发给绑定的 Codex。';
    const long = Array.from({ length: 9 }, (_, i) => '第' + (i + 1) + '段，' + full).join('\n');
    const final = long + '\n最后再确认任务列表。';
    await snap('recording', '未绑定的输入');
    assert.equal(await card.isVisible(), false);
    const panes = await page.locator('article').count();
    await emit(info);
    await emit({ op: 'voiceState', id: info.id, connected: true });
    assert.equal(await stage.textContent(), '预览未连接');
    assert.match(await page.locator('#voiceStatus').textContent(), /输入已连接/);
    await page.click('#voiceStatus');
    assert.equal(await page.locator('article').count(), panes);
    assert.equal(await page.evaluate(() => log.some((m) => m.op === 'open')), false);
    await snap('idle', '', 0);
    assert.equal(await stage.textContent(), '语音就绪');
    await page.click('#new');
    await page.click('#goals [data-goal=terminal]');
    await page.click('[data-mode=ssh]');
    assert.equal(await page.inputValue('#host'), 'work');
    await page.click('[data-mode=local]');
    await page.click('#submit');
    await page.click('#layouts button:nth-child(2)');
    await page.waitForSelector('article.current .xterm-helper-textarea:focus', { state: 'attached' });
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
    );
    const log = () => page.evaluate(() => window.log);
    const activeLog = await log();
    const focus = await page.evaluateHandle(() => document.activeElement);
    await snap('recording');
    assert.equal(await stage.textContent(), '录音中');
    assert.match(await timer.textContent(), /^\d\d:\d\d$/);
    const clock = await timer.textContent();
    await snap('recording', '先确认这次讨论的目标。');
    await page.waitForFunction(
      (initial) => document.querySelector('#voiceTimer').textContent !== initial,
      clock,
    );
    await snap('recording', long);
    await atBottom();
    assert.deepEqual(await log(), activeLog);
    assert.equal(await focus.evaluate((el) => el === document.activeElement), true);
    assert.equal(await captions.textContent(), long);
    assert.equal(await latest.isVisible(), false);
    assert.deepEqual(await bounds(), { content: true, visible: true });
    await captions.evaluate((el) => (el.scrollTop = 80));
    await latest.waitFor({ state: 'visible' });
    await snap('recording', final);
    assert.equal((await pos()).top, 80);
    await snap('recording', '其他人的语音', start, 'different-thread');
    assert.equal(await captions.textContent(), final);
    const initialHeight = (await captions.boundingBox()).height;
    await page.getByRole('button', { name: '展开转写' }).click();
    assert.ok((await captions.boundingBox()).height > initialHeight);
    assert.equal((await pos()).top, 80);
    await latest.click();
    await atBottom();
    await latest.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '收起转写' }).click();
    await atBottom();
    await page.setViewportSize({ width: 880, height: 560 });
    await snap('recording', long + 'a'.repeat(400), start - 3600000);
    assert.deepEqual(await bounds(), { content: true, visible: true });
    await page.getByRole('button', { name: '展开转写' }).click();
    await atBottom();
    assert.deepEqual(await bounds(), { content: true, visible: true });
    await snap('recording', final);
    await captions.evaluate((el) => (el.scrollTop = 0));
    await latest.waitFor({ state: 'visible' });
    await snap('recording', '开头'.repeat(12));
    await latest.waitFor({ state: 'hidden' });
    await snap('recording', final);
    assert.equal((await pos()).top, 0, 'A shortened draft must preserve scrollback');
    await latest.click();
    await atBottom();
    await snap('recognizing', final);
    assert.equal(await stage.textContent(), '识别中');
    assert.equal(await timer.textContent(), '');
    await snap('sending', long);
    assert.equal(await stage.textContent(), '发送中');
    await snap('sent', long);
    assert.equal(await stage.textContent(), '已发送');
    assert.equal(await captions.textContent(), long);
    await snap('recording', '<img src=x onerror=alert(1)>', start + 1);
    assert.equal(await captions.textContent(), '<img src=x onerror=alert(1)>');
    assert.equal(await captions.locator('img').count(), 0);
    await snap('cancelled', full, start + 1);
    assert.equal(await stage.textContent(), '已取消');
    assert.equal(await captions.textContent(), '');
    await snap('empty', full);
    assert.equal(await stage.textContent(), '未识别到语音');
    assert.equal(await captions.textContent(), '');
    await snap('error', full);
    assert.equal(await stage.textContent(), '语音输入失败');
    assert.equal(await captions.textContent(), '');
    await snap('unconfirmed', full);
    assert.equal(await stage.textContent(), '发送未确认');
    assert.equal(await captions.textContent(), full);
    await snap('offline', full, 0);
    assert.equal(await stage.textContent(), '预览未连接');
    assert.equal(await captions.textContent(), '');
    await snap('recording', long);
    await emit({ ...info, id: 'ffeedd001122', thread: 'other-thread', autoOpen: false });
    assert.equal(await captions.textContent(), '');
    await snap('recording', long);
    assert.equal(await captions.textContent(), '');
    assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes('先确认'));
    assert.deepEqual(failures, []);
    console.log(
      'PASS passive fixed profile, isolation, phases, clock, no persistence, expand, follow, scrollback, focus, no extra host calls, layout.',
    );
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
