import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { chromium, webkit } from 'playwright';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const { controlUi } = JSON.parse(await read('openclaw.plugin.json'));
const [js, css] = await Promise.all([read(controlUi.entry), read(controlUi.styles[0])]);
const names = ['Furniture Store', 'Furniture Site', 'Furniture Ads', 'Furniture Quo', 'Furniture Social Media', 'LongAgentName'.repeat(8), ...Array.from({ length: 25 }, (_, i) => `Extra agent ${i + 1}`)];
const fixture = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;font:16px system-ui}main{height:100vh;overflow:auto}</style><link rel="stylesheet" href="/room.css"><main><div id="mount" style="height:100%"></div></main>
<script type="module">
import plugin from '/room.js';
const agents=${JSON.stringify(names)}.map((name,i)=>({id:'a'+i,name}));
localStorage.setItem('agent-voice-room:members', JSON.stringify(agents.map(a=>a.id)));
const signal=new AbortController().signal;
const host={pluginId:'agent-voice-room',signal,connection:{connected:true},onEvent:()=>()=>{},redact:String,
agents:{rows:agents,refresh:async()=>{}},sessions:{create:async()=>'k',open(){},observe:()=>({refresh:async()=>{},dispose(){}})},dock:{openSession(){}},subscribe:()=>()=>{},
request:async method=>method==='chat.history'?{messages:[],sessionInfo:{hasActiveRun:true}}:{session:{}},
ui:{registerPage:page=>{page.mount(document.querySelector('#mount'),{host,signal});return()=>{};},registerNavigation:()=>()=>{}}};
plugin.activate(host);
</script>`;

for (const [engine, type] of Object.entries({ chromium, webkit })) {
  test(`${engine}: gallery, controls, prompt and room editor fit phone, tablet and desktop`, { timeout: 60000 }, async t => {
    const browser = await type.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ hasTouch: true, viewport: { width: 320, height: 700 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('http://127.0.0.1:49197/**', route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill(path === '/room.js' ? { body: js, contentType: 'text/javascript' } : path === '/room.css' ? { body: css, contentType: 'text/css' } : { body: fixture, contentType: 'text/html; charset=utf-8' });
    });
    await page.goto('http://127.0.0.1:49197/');
    await page.locator('.avr-tile').first().waitFor();
    // Open the type box and the "who should get this?" prompt so both are measured.
    await page.getByRole('button', { name: 'Type', exact: true }).tap();
    await page.getByRole('textbox', { name: 'Type to the room' }).fill('what is the status of the launch');
    await page.locator('.avr-typing').getByRole('button', { name: 'Send' }).tap();
    await page.locator('.avr-chooser').waitFor();
    // Every choice must be on screen and tappable, not hidden behind the bottom bar.
    for (const name of ['Select all', 'Discard']) {
      const control = page.locator('.avr-chooser').getByRole('button', { name });
      await control.scrollIntoViewIfNeeded();
      assert.equal(await control.evaluate(el => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }), true, name);
    }
    for (const [width, height, columns] of [[320, 700, 2], [390, 800, 2], [768, 900, 2], [1280, 850, 4]]) {
      await page.setViewportSize({ width, height });
      const layout = await page.evaluate(() => {
        const room = document.querySelector('.agent-voice-room');
        const dock = room.querySelector('.avr-dock').getBoundingClientRect();
        return { overflow: room.scrollWidth - room.clientWidth, columns: getComputedStyle(room.querySelector('.avr-stage')).gridTemplateColumns.split(' ').length, dockBottom: Math.round(dock.bottom), small: [...room.querySelectorAll('button')].filter(b => b.offsetParent && b.getBoundingClientRect().height < 35.5).map(b => b.textContent) };
      });
      assert.ok(layout.overflow <= 1, `${width}: overflow ${layout.overflow}`);
      assert.equal(layout.columns, columns, `${width}`);
      assert.ok(Math.abs(layout.dockBottom - height) <= 2, `${width}: controls stay at the bottom (${layout.dockBottom}/${height})`);
      assert.deepEqual(layout.small, []);
      const tile = await page.locator('.avr-tile').first().boundingBox();
      if (width >= 768) assert.ok(Math.abs(tile.width - tile.height) <= 2, `${width}: tile ${tile.width}x${tile.height}`);
      else assert.equal(await page.locator('.avr-reply').first().isVisible(), false);
    }
    await page.locator('.avr-chooser').getByRole('button', { name: 'Discard' }).tap();
    // Like the Control UI, the plugin is mounted below a header in a clipped pane
    // that establishes a containing block for ordinary fixed descendants.
    await page.locator('main').evaluate(el => {
      el.style.cssText = 'position:absolute;top:72px;bottom:20px;left:0;right:0;overflow:hidden;transform:translateZ(0)';
    });
    const edit = page.getByRole('button', { name: 'Edit room' });
    for (const [width, height, dismissal] of [[1200, 674, 'Escape'], [390, 700, 'Cancel'], [667, 340, 'Done']]) {
      await page.setViewportSize({ width, height });
      await edit.tap();
      assert.equal(await page.locator('.avr-sheet').evaluate(el => el.matches(':modal')), true);
      const panel = await page.locator('.avr-panel').boundingBox();
      assert.ok(panel.x >= 0 && panel.x + panel.width <= width && panel.y >= 0 && panel.y + panel.height <= height, JSON.stringify(panel));
      for (const name of ['Cancel', 'Done']) {
        const control = page.getByRole('button', { name, exact: true });
        assert.equal(await control.evaluate(el => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }), true, `${width}x${height}: ${name} is directly tappable`);
      }
      const options = page.locator('.avr-options');
      assert.ok(await options.evaluate(el => el.scrollHeight > el.clientHeight));
      await options.evaluate(el => { el.scrollTop = el.scrollHeight; });
      const last = page.getByRole('checkbox', { name: 'Extra agent 25', exact: true });
      await last.uncheck();
      if (dismissal === 'Escape') await page.keyboard.press('Escape');
      else await page.getByRole('button', { name: dismissal, exact: true }).tap();
      await page.locator('.avr-sheet').waitFor({ state: 'detached' });
      assert.equal(await edit.evaluate(el => document.activeElement === el), true);
      assert.equal(await page.locator('.avr-tile').count(), dismissal === 'Done' ? names.length - 1 : names.length);
    }
    assert.deepEqual(errors, []);
  });
}
