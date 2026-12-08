import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { chromium, webkit } from 'playwright';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const { controlUi } = JSON.parse(await read('openclaw.plugin.json'));
const [js, css] = await Promise.all([read(controlUi.entry), read(controlUi.styles[0])]);
const fixture = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;font:16px system-ui}main{display:flex;min-width:0} #mount{flex:1;min-width:0}</style><link rel="stylesheet" href="/room.css"><main><div id="mount"></div></main>
<script type="module">
import plugin from '/room.js';
window.log=[];
Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{getUserMedia:async()=>{log.push('mic');return {getTracks:()=>[{stop(){}}]};}}});
window.MediaRecorder=class{static isTypeSupported(){return true;}constructor(){this.state='inactive';this.mimeType='audio/mp4';}start(){this.state='recording';}stop(){this.state='inactive';this.ondataavailable({data:new Blob(['x'.repeat(64)],{type:'audio/mp4'})});this.onstop();}};
const agents=[{id:'ops',name:'Operations'},{id:'r'.repeat(120),name:'LongAgentName'.repeat(18)},{id:'other',name:'Research Support'}];
const host={pluginId:'agent-voice-room',signal:new AbortController().signal,connection:{connected:true},onEvent:()=>()=>{},locale:'en-US',redact:String,agents:{rows:agents,refresh:async()=>{log.push('refresh agents');}},sessions:{create:async ({agentId})=>{log.push('create '+agentId);return 'agent:'+agentId+':test';},open:({sessionKey})=>log.push('full '+sessionKey), observe:(_,fn)=>{window.setRoomStatus=(status,error)=>fn({result:{sessions:[{key:'agent:ops:test',status}]},error});return{refresh:async()=>{log.push('refresh sessions');},dispose(){}};}},dock:{openSession:({sessionKey})=>log.push('dock '+sessionKey)},request:async(method,args)=>{if(method==='sessions.describe')return{session:{}};if(method==='plugins.sessionAction')return{ok:true,result:{done:true,text:window.transcript}};log.push([method,args.message]);},subscribe:()=>()=>{},ui:{registerPage:(page)=>{page.mount(document.querySelector('#mount'),{host,signal:new AbortController().signal});return ()=>{};},registerNavigation:()=>()=>{}}};
plugin.activate(host);
</script>`;
for (const [engine, type] of Object.entries({ chromium, webkit })) {
  test(`${engine}: narrow phone, phone, tablet, desktop and narrow dock`, {timeout: 60000}, async t => {
    const browser = await type.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ hasTouch: true, viewport: {width: 320,height: 780} });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('http://127.0.0.1:49197/**', route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill(path === '/room.js' ? {body:js,contentType:'text/javascript'} : path === '/room.css' ? {body:css,contentType:'text/css'} : {body:fixture,contentType:'text/html'});
    });
    await page.goto('http://127.0.0.1:49197/');
    await page.getByRole('heading', {name:'Agent Voice Room'}).waitFor();
    for (const [width, columns, pane] of [[320,1],[390,1],[768,2],[1280,3],[1280,1,350]]) {
      await page.setViewportSize({width,height:800});
      await page.locator('#mount').evaluate((el, pane) => {el.parentElement.style.width=pane?pane+'px':'';},pane);
      const layout=await page.locator('.agent-voice-room').evaluate(el=>({w:el.clientWidth,scroll:el.scrollWidth,body:document.documentElement.scrollWidth,cols:getComputedStyle(el.querySelector('.avr-roster')).gridTemplateColumns.split(' ').length}));
      assert.ok(layout.scroll <= layout.w+1, JSON.stringify(layout));
      assert.ok(layout.body <= width, JSON.stringify(layout));
      assert.equal(layout.cols,columns);
    }
    await page.setViewportSize({width:390,height:800});
    await page.locator('#mount').evaluate(el=>{el.parentElement.style.width='';});
    const nameMic=page.locator('form .avr-mic');
    assert.equal(await nameMic.isDisabled(),false);
    const hold=async (locator,text)=>{
      await page.evaluate(text=>window.transcript=text,text);
      await locator.scrollIntoViewIfNeeded();
      const box=await locator.boundingBox();
      await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
      await page.mouse.down();
      await page.waitForFunction(()=>document.querySelector('.avr-mic[aria-pressed=true]'));
      await page.waitForTimeout(800);
      await page.mouse.up();
      await page.waitForFunction(()=>!document.querySelector('.avr-mic:not([data-phase=idle])'));
    };
    const draft=page.getByRole('textbox',{name:'Message draft'});
    await hold(nameMic,'Hey Operations, report status');
    assert.equal(await draft.inputValue(),'report status');
    assert.equal(await page.getByRole('combobox').inputValue(),'ops');
    assert.equal(await page.evaluate(()=>log.some(Array.isArray)),false);
    await page.getByRole('button',{name:'Send message'}).tap();
    // At phone width the dock would cover the room, so sending stays put until Open chat.
    await page.waitForFunction(()=>/Tap Open chat/.test(document.querySelector('form output').textContent));
    assert.equal(await page.evaluate(()=>log.some(x=>typeof x==='string'&&x.startsWith('dock'))),false);
    await page.locator('form').getByRole('button',{name:'Open chat'}).tap();
    await page.waitForFunction(()=>log.includes('dock agent:ops:test'));
    assert.equal(await draft.inputValue(),'');
    const ops=page.locator('article').first();
    const bar=ops.locator('progress');
    for (const [state,error,expected,visible] of [['queued',null,'Queued',true],['running',null,'Running',true],['done',null,'Done',false],['failed',null,'Failed',false],['running','offline','Status unavailable',false]]) {
      await page.evaluate(([state,error])=>window.setRoomStatus(state,error),[state,error]);
      assert.equal(await ops.locator('output').textContent(),expected);
      assert.equal(await bar.isVisible(),visible);
    }
    await hold(ops.locator('.avr-mic'),'One more');
    assert.equal(await draft.inputValue(),'One more');
    await draft.fill('');
    await ops.getByRole('button',{name:'Message Operations'}).tap();
    assert.equal(await page.evaluate(()=>document.activeElement?.tagName),'TEXTAREA');
    const details=ops.locator('summary');
    await details.tap();
    assert.equal(await ops.locator('details').getAttribute('open'),'');
    await ops.getByRole('button',{name:'Open chat'}).tap();
    await page.waitForFunction(()=>log.filter(x=>x==='dock agent:ops:test').length===2);
    await ops.getByRole('button',{name:'Full session'}).tap();
    await page.waitForFunction(()=>log.includes('full agent:ops:test'));
    await details.tap();
    assert.equal(await ops.getByRole('button',{name:'Full session'}).isVisible(),false);
    await page.locator('form').getByRole('button',{name:'Open chat'}).tap();
    await page.waitForFunction(()=>log.filter(x=>x==='dock agent:ops:test').length===3);
    await page.getByRole('button',{name:'Refresh agents'}).tap();
    await page.waitForFunction(()=>log.includes('refresh sessions'));
    assert.equal(await page.evaluate(()=>log.filter(x=>x==='create ops').length),1);
    assert.deepEqual(errors,[]);
  });
}
