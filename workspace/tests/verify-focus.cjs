const { randomUUID } = require('node:crypto');
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  const errors = [];
  try {
    async function setup(kinds, layout = kinds.length) {
      const page = await browser.newPage({ viewport: { width: 1175, height: 789 }, locale: 'zh-CN' });
      page.setDefaultTimeout(2500);
      page.on('pageerror', (e) => errors.push(e.message));
      await page.addInitScript(require('./tauri.cjs'), 'Win32');
      await page.addInitScript(
        ({ kinds, layout }) => {
          const sessions = kinds.map((kind, i) => ({
            id: String(i + 1).padStart(12, '0'),
            kind,
            name: 'Pane ' + i,
            host: 'test',
            cwd: '~',
          }));
          const ids = sessions.map((s) => s.id);
          localStorage.setItem(
            'workspace-v1',
            JSON.stringify({
              host: 'test',
              cwd: '~',
              layout,
              sessions,
              visible: ids.slice(0, layout),
              active: ids[0],
            }),
          );
        },
        { kinds, layout },
      );
      await page.goto(
        pathToFileURL(path.resolve(process.argv[2] || path.join(__dirname, '../app/index.html'))).href,
      );
      assert.equal(await page.evaluate(() => log.some(m => ['open','voiceInfo'].includes(m.op))), false);
      await page.evaluate(() => {
        for(const pane of [...document.querySelectorAll('article:has(.xterm)')].reverse()) {
          pane.querySelector('button[title="重新连接"]').click();
        }
        document.querySelector('nav button').click();
      });
      const layoutKeys = await page.evaluate(() => ['workspace-v1','workspace-v3'].map(key =>
        JSON.parse(localStorage.getItem(key)).sessions.map(s => s.id)));
      assert.deepEqual(layoutKeys[0],layoutKeys[1]);
      const assertPane = async (i) => {
        assert.equal(await page.locator('article.current .bar .ellipsis').textContent(), 'Pane ' + i);
        assert.equal(await page.locator('nav .current .ellipsis').textContent(), 'Pane ' + i);
        assert.equal(await page.locator('article.current .xterm-helper-textarea:focus').count(), 1);
      };
      const emit = (data) => page.evaluate((d) => window.emit(d), data);
      const input = () =>
        page.evaluate(() => window.log.filter((m) => m.op === 'input'));
      const mode = () => page.isVisible('#handle').then(async split =>
        split && !await page.locator('dialog[open]').count());
      const press = (key) => page.keyboard.press('Alt+' + key);
      const go = async (key, i) => {
        const old = await input();
        await press(key);
        await assertPane(i);
        assert.deepEqual(await input(), old, 'shortcut leaked into terminal');
      };
      await assertPane(0);
      assert.equal(await mode(), layout > 1);
      return { page, assertPane, emit, input, mode, go, press };
    }
    {
      const { page, assertPane, input, press, mode, go } = await setup(
        ['local', 'local', 'local', 'local'],
        1,
      );
      await press('l');
      await assertPane(0);
      assert.equal((await input()).at(-1).data, '\x1bl');
      await page.click('#layouts button:nth-child(2)');
      assert.equal(await mode(), true);
      await go('l', 1);
      await go('l', 1);
      await go('j', 1);
      await go('h', 0);
      await go('h', 0);
      await go('k', 0);
      for (const mod of ['Control', 'Shift', 'Meta']) {
        await page.keyboard.press(mod + '+Alt+l');
        await assertPane(0);
      }
      await page.click('#settings');
      assert.equal(await mode(), false);
      await press('l');
      assert.equal(await page.locator('article.current .ellipsis').textContent(), 'Pane 0');
      await page.click('#cancel');
      assert.equal(await mode(), true);
      await go('l', 1);
      await page.click('nav button:nth-of-type(3)');
      await go('h', 0);
      await go('l', 2);
      await page.click('#layouts button:first-child');
      assert.equal(await mode(), false);
      await page.close();
    }
    {
      const { page, go, assertPane } = await setup(['local', 'local', 'local']);
      await go('l', 1);
      await go('j', 2);
      await go('h', 0);
      await go('j', 0);
      await go('k', 0);
      await go('l', 2);
      await go('k', 1);
      await go('h', 0);
      await go('l', 1);
      await page.click('nav button:nth-of-type(3)');
      await assertPane(2);
      await go('h', 0);
      await page.setViewportSize({ width: 880, height: 560 });
      await go('l', 2);
      await page.close();
    }
    {
      const { page, go, input, press, assertPane } = await setup(Array(4).fill('local'));
      for (const [key, i] of [
        ['h', 0],
        ['k', 0],
        ['l', 1],
        ['l', 1],
        ['j', 3],
        ['j', 3],
        ['h', 2],
        ['h', 2],
        ['k', 0],
        ['j', 2],
        ['l', 3],
        ['k', 1],
      ])
        await go(key, i);
      await page.keyboard.press('a');
      assert.equal((await input()).at(-1).id, '000000000002');
      assert.equal((await input()).at(-1).data, 'a');
      await page.click('article:nth-child(4) button[title="切换待处理标记"]');
      await press('n');
      await assertPane(3);
      await page.close();
    }
    {
      const { page, go, input, emit, assertPane } = await setup([
        'local',
        'native',
        'local',
        'native',
      ]);
      const managed = '000000000002';
      const thread = randomUUID();
      await emit({ op: 'voiceInfo', id: managed, thread, host: 'test', follow: false, name: 'Pinned', autoOpen: true });
      await assertPane(0);
      assert.equal(await page.evaluate(() => log.filter(m => m.op === 'open' && m.kind === 'native').length), 2);
      await go('l', 1);
      await page.keyboard.press('a');
      assert.equal((await input()).at(-1).id, managed);
      await go('j', 3);
      await go('k', 1);
      await go('h', 0);
      await page.keyboard.press('a');
      assert.equal((await input()).at(-1).id, '000000000001');
      await emit({ op: 'agentState', id:managed, thread, phase:'done', pending:true });
      assert.equal(await page.textContent('#count'), '1');
      await page.keyboard.press('Alt+n');
      await assertPane(1);
      assert.equal(await page.textContent('#count'), '0');
      assert.equal(await page.locator('#voiceName').textContent(), 'BBDK · Pinned');
      assert.match(await page.textContent('#voiceStatus'), /固定/);
      assert.ok(await page.isHidden('#voicePin'));
      await go('h', 0);
      await page.click('#voiceName');
      assert.equal(await page.textContent('nav .current .ellipsis'), 'Pane 0');
      await page.close();
    }
    assert.deepEqual(errors, []);
    console.log(
      'PASS directional focus, MRU, WSL + managed, modifiers, modal, Alt+N, pin, input and edge behavior',
    );
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
