import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { chromium, webkit } from 'playwright';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const { controlUi } = JSON.parse(await read('openclaw.plugin.json'));
const [js, css] = await Promise.all([read(controlUi.entry), read(controlUi.styles[0])]);
const names = ['Furniture Store', 'Furniture Site', 'Furniture Ads', 'Furniture Quo', 'Furniture Social Media', 'LongAgentName'.repeat(8)];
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
    await page.setViewportSize({ width: 390, height: 700 });
    await page.getByRole('button', { name: 'Edit room' }).tap();
    const panel = await page.locator('.avr-panel').boundingBox();
    assert.ok(panel.x >= 0 && panel.x + panel.width <= 390 && panel.y >= 0 && panel.y + panel.height <= 700, JSON.stringify(panel));
    await page.getByRole('button', { name: 'Done' }).tap();
    assert.equal(await page.locator('.avr-sheet').count(), 0);
    assert.deepEqual(errors, []);
  });
}
