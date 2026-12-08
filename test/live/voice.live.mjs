// Opt-in live check (spends real transcription calls): real Chromium MediaRecorder fed by a speech clip,
// the built page and backend handler, and this machine's configured OpenClaw audio provider.
// Usage: node test/live/voice.live.mjs <speech.wav> <screenshot-dir>
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import backend from '../../dist/index.js';

const [wav, shots] = process.argv.slice(2).map(path => resolve(path));
const cli = join(process.env.APPDATA, 'npm', 'node_modules', 'openclaw', 'openclaw.mjs');
const seen = [];
let action;
backend.register({
  id: 'agent-voice-room', config: {}, logger: console,
  runtime: { config: { current: () => ({}) }, mediaUnderstanding: { transcribeAudioFile: async ({ filePath, mime }) => {
    await copyFile(filePath, join(shots, 'captured.' + filePath.split('.').pop()));
    const { stdout } = await promisify(execFile)(process.execPath, [cli, 'infer', 'audio', 'transcribe', '--file', filePath, '--json']);
    const result = JSON.parse(stdout.slice(stdout.indexOf('\n{') + 1));
    seen.push({ mime, provider: result.provider, model: result.model });
    return { text: result.outputs[0]?.text };
  } } },
  session: { controls: { registerSessionAction: registered => { action = registered; } } },
});

const read = path => readFile(new URL(`../../${path}`, import.meta.url), 'utf8');
const { controlUi } = JSON.parse(await read('openclaw.plugin.json'));
const [js, css] = await Promise.all([read(controlUi.entry), read(controlUi.styles[0])]);
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;font:16px system-ui;background:#111;color:#eee;color-scheme:dark}</style><link rel="stylesheet" href="/room.css"><div id="mount"></div>
<script type="module">
import plugin from '/room.js';
window.sent=[];
const signal=new AbortController().signal;
const host={pluginId:'agent-voice-room',signal,connection:{connected:true},onEvent:()=>()=>{},locale:'en-US',redact:String,
agents:{rows:[{id:'ops',name:'Operations'},{id:'research',name:'Research'}],refresh:async()=>{}},
sessions:{create:async({agentId})=>'agent:'+agentId+':live',open(){},observe:()=>({refresh:async()=>{},dispose(){}})},
dock:{openSession(){}},subscribe:()=>()=>{},
request:async(method,args)=>method==='plugins.sessionAction'?window.gateway(args):void sent.push(args),
ui:{registerPage:page=>{page.mount(document.querySelector('#mount'),{host,signal});return()=>{};},registerNavigation:()=>()=>{}}};
plugin.activate(host);
</script>`;

const speech = await readFile(wav);
const browser = await chromium.launch({ channel: 'chromium', args: ['--autoplay-policy=no-user-gesture-required'] });
try {
  for (const format of ['audio/webm', 'audio/mp4']) {
    const context = await browser.newContext({ viewport: { width: 390, height: 780 }, hasTouch: true });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(wanted => {
      const supported = MediaRecorder.isTypeSupported.bind(MediaRecorder);
      MediaRecorder.isTypeSupported = type => type.startsWith(wanted) && supported(type);
    }, format);
    // The microphone is a WebAudio stream playing the speech clip; recording and encoding stay the browser's own.
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        const audio = new AudioContext();
        const source = audio.createBufferSource();
        source.buffer = await audio.decodeAudioData(await (await fetch('/speech.wav')).arrayBuffer());
        const microphone = audio.createMediaStreamDestination();
        source.connect(microphone);
        await audio.resume();
        source.start();
        return microphone.stream;
      };
    });
    await page.exposeFunction('gateway', args => action.handler({ payload: args.payload }));
    await page.route('http://127.0.0.1:49198/**', route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill(path === '/speech.wav' ? { body: speech, contentType: 'audio/wav' } : path === '/room.js' ? { body: js, contentType: 'text/javascript' } : path === '/room.css' ? { body: css, contentType: 'text/css' } : { body: html, contentType: 'text/html; charset=utf-8' });
    });
    await page.goto('http://127.0.0.1:49198/');
    const mic = page.locator('form .avr-mic');
    const box = await mic.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForSelector('.avr-mic[data-phase=recording]');
    await page.waitForTimeout(2000);
    await page.screenshot({ path: join(shots, `recording-${format.split('/')[1]}.png`) });
    await page.waitForTimeout(4000);
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelector('textarea').value, undefined, { timeout: 45_000 }).catch(async error => {
      console.log('NOTE:', await page.locator('form output').textContent(), JSON.stringify(seen), errors);
      throw error;
    });
    const review = { format, draft: await page.locator('textarea').inputValue(), recipient: await page.locator('select').inputValue(), note: await page.locator('form output').textContent(), sentBeforeReview: await page.evaluate(() => sent.length) };
    await page.screenshot({ path: join(shots, `review-${format.split('/')[1]}.png`) });
    console.log(JSON.stringify({ ...review, backend: seen.at(-1) }));
    assert.equal(review.sentBeforeReview, 0);
    assert.match(review.draft, /summari[sz]e/i);
    assert.equal(review.recipient, 'ops');
    assert.deepEqual(errors, []);
    await context.close();
  }
} finally {
  await browser.close();
}
