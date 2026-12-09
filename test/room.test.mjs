import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

const agents = [{ id: 'ads', name: 'Furniture Ads' }, { id: 'site', name: 'Furniture Site' }, { id: 'store', name: 'Furniture Store' }];
const { controlUi } = JSON.parse(await readFile(new URL('../openclaw.plugin.json', import.meta.url), 'utf8'));
const { default: plugin } = await import(new URL(`../${controlUi.entry}`, import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const flush = () => sleep(30);
const until = async (check, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (check()) return; assert.fail(`timed out: ${check}`); };

async function fixture(t, { members = ['ads', 'site', 'store'], heard = [], replies = {}, failSend = 0, stored, gone = [], deny = false, voices = true, studio = [], speakFails = false } = {}) {
  const dom = new JSDOM('<main></main>', { url: 'http://127.0.0.1/', pretendToBeVisual: true });
  const ctrl = new AbortController();
  const use = () => { globalThis.window = dom.window; globalThis.document = dom.window.document; };
  use();
  window.localStorage.setItem('agent-voice-room:members', JSON.stringify(members));
  if (stored) window.localStorage.setItem('agent-voice-room:sessions', JSON.stringify(stored));
  const log = { sends: [], created: [], opened: [], uploads: [], spoken: [], tracks: [], recorders: [], processors: [], synths: [], played: [] };
  const history = new Map();
  let stamp = 1;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { language: 'en-US', mediaDevices: { getUserMedia: async () => {
    if (deny) throw Object.assign(new Error('no'), { name: 'NotAllowedError' });
    const track = { stopped: false, stop() { this.stopped = true; } };
    log.tracks.push(track);
    return { getTracks: () => [track] };
  } } } });
  window.MediaRecorder = class {
    static isTypeSupported(type) { return type === 'audio/mp4'; }
    constructor() { this.state = 'inactive'; this.mimeType = 'audio/mp4'; log.recorders.push(this); }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob([new Uint8Array(100_000)], { type: 'audio/mp4' }) }); this.onstop?.(); }
  };
  // The call microphone; the jsdom recorder blob cannot be decoded, so it uploads as recorded.
  globalThis.AudioContext = class {
    sampleRate = 16000;
    destination = {};
    async resume() {}
    async close() {}
    // Only the studio voice's audio decodes here; recordings upload as recorded.
    async decodeAudioData(bytes) { if (bytes.byteLength === 3) return { duration: 1 }; throw new Error('jsdom'); }
    createBufferSource() { return { connect() {}, start() { log.played.push(this); }, stop() { this.stopped = true; } }; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createScriptProcessor() { const processor = { connect() {}, disconnect() {} }; log.processors.push(processor); return processor; }
  };
  if (voices) {
    window.speechSynthesis = { getVoices: () => [], speak: line => { if (line.text.trim()) log.spoken.push(line); }, cancel() { log.cancels = (log.cancels ?? 0) + 1; } };
    window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  }
  let page, notify, failures = failSend;
  const host = {
    pluginId: 'agent-voice-room', signal: ctrl.signal, connection: { connected: true }, onEvent: () => () => {}, redact: text => text,
    agents: { rows: agents, refresh: async () => {} },
    sessions: { create: async input => { log.created.push(input); return `agent:${input.agentId}:room`; }, observe: () => ({ dispose() {}, refresh: async () => {} }), open: () => {} },
    request: async (method, args) => {
      if (method === 'sessions.describe') return { session: gone.includes(args.key) ? null : { key: args.key } };
      if (method === 'chat.history') return { messages: history.get(args.sessionKey) ?? [], sessionInfo: { hasActiveRun: false } };
      if (method === 'chat.send') {
        log.sends.push({ ...args, said: args.message.split('\n\n(Voice room:')[0] });
        if (failures-- > 0) throw new Error('Disconnected');
        const id = args.sessionKey.split(':')[1];
        const messages = history.get(args.sessionKey) ?? [];
        messages.push({ role: 'user', timestamp: ++stamp, content: args.message });
        if (replies[id]) messages.push({ role: 'assistant', timestamp: ++stamp, content: replies[id] });
        history.set(args.sessionKey, messages);
        return {};
      }
      if (method === 'talk.speak') {
        log.synths.push(args);
        if (speakFails) throw new Error('quota');
        return { audioBase64: 'AAAA' };
      }
      const input = args.payload;
      if (args.actionId === 'voices') return { ok: true, result: { provider: studio.length ? 'elevenlabs' : '', voices: studio.map(id => ({ id, name: id })) } };
      log.uploads.push(input);
      if (input.index + 1 < input.total) return { ok: true, result: { done: false, text: '' } };
      const next = heard.shift();
      if (next instanceof Error) return { ok: false, error: next.message };
      return { ok: true, result: { done: true, text: next ?? '' } };
    },
    subscribe: listener => { notify = listener; return () => {}; },
    dock: { openSession: input => log.opened.push(input) },
    ui: { registerPage: input => { page = input; return () => {}; }, registerNavigation: () => () => {} },
  };
  const disable = plugin.activate(host);
  page.mount(document.querySelector('main'), { host, signal: ctrl.signal });
  await flush();
  t.after(() => { use(); ctrl.abort(); disable(); dom.window.close(); });
  const get = selector => document.querySelector(selector);
  const tile = id => get(`.avr-tile[data-agent="${id}"]`);
  const face = id => tile(id).querySelector('.avr-face');
  const button = (text, scope = document) => [...scope.querySelectorAll('button')].find(el => el.textContent === text && !el.hidden);
  const pointer = (el, type, extra = {}) => el.dispatchEvent(Object.assign(new window.Event(type, { cancelable: true }), { isPrimary: true, button: 0, pointerId: 1, clientX: 0, clientY: 0, ...extra }));
  const tap = async el => { pointer(el, 'pointerdown'); pointer(el, 'pointerup'); await flush(); };
  const hold = async (id, ms = 900) => { pointer(face(id), 'pointerdown'); await sleep(ms); pointer(face(id), 'pointerup'); await flush(); };
  const type = async text => { get('.avr-typing input').value = text; get('.avr-typing').dispatchEvent(new window.Event('submit', { cancelable: true })); await flush(); };
  const frames = (level, count) => { for (let i = 0; i < count; i++) log.processors.at(-1).onaudioprocess?.({ inputBuffer: { getChannelData: () => Float32Array.from({ length: 1365 }, (_, n) => (n % 2 ? level : -level)) } }); };
  const utter = async () => { frames(0.2, 12); frames(0.001, 20); await flush(); };
  const join = async () => { button('Join call').click(); await flush(); };
  const note = () => get('.avr-note').textContent;
  return { ctrl, host, log, get, tile, face, button, pointer, tap, hold, type, frames, utter, join, note, use, notify: () => notify() };
}

test('a new room is empty until agents are added, and edits can add or remove several', async t => {
  const f = await fixture(t, { members: [] });
  assert.equal(f.get('.avr-empty').hidden, false);
  f.button('Add agents').click();
  const search = f.get('.avr-sheet input[type=search]');
  search.value = 's';
  search.dispatchEvent(new window.Event('input'));
  f.button('Select all').click();
  f.button('Done').click();
  assert.deepEqual([...document.querySelectorAll('.avr-name')].map(el => el.textContent).sort(), ['Furniture Ads', 'Furniture Site', 'Furniture Store']);
  f.button('Edit room').click();
  for (const box of document.querySelectorAll('.avr-option input')) if (box.value !== 'site') box.click();
  f.button('Done').click();
  assert.equal(document.querySelectorAll('.avr-tile').length, 1);
  assert.deepEqual(JSON.parse(window.localStorage.getItem('agent-voice-room:members')), ['site']);
});

test('holding a tile records, shows it as held, and sends to that agent on release', async t => {
  const f = await fixture(t, { heard: ['Ads, draft the banner'] });
  f.pointer(f.face('ads'), 'pointerdown');
  await sleep(400);
  assert.equal(f.tile('ads').dataset.state, 'held');
  await sleep(500);
  f.pointer(f.face('ads'), 'pointerup');
  await until(() => f.log.sends.length === 1);
  assert.equal(f.log.sends[0].sessionKey, 'agent:ads:room');
  assert.equal(f.log.sends[0].said, 'draft the banner');
  assert.ok(f.log.uploads.length > 1 && f.log.uploads.every(chunk => chunk.data.length <= 60_000));
  assert.deepEqual(f.log.uploads[0].names, ['Furniture Ads', 'Furniture Site', 'Furniture Store']);
  assert.equal(f.log.tracks[0].stopped, true);
  assert.equal(f.get('.avr-pending'), null, 'no countdown for a hold');
});

test('a tap selects, a swipe does nothing, and an interrupted or too-short hold sends nothing', async t => {
  const f = await fixture(t, { heard: ['should not be used'] });
  await f.tap(f.face('site'));
  assert.equal(f.tile('site').dataset.selected, 'true');
  await f.tap(f.face('site'));
  assert.equal(f.tile('site').dataset.selected, 'false');
  f.pointer(f.face('ads'), 'pointerdown');
  f.pointer(f.face('ads'), 'pointermove', { clientY: 40 });
  await sleep(400);
  assert.equal(f.log.recorders.length, 0);
  f.pointer(f.face('ads'), 'pointerup');
  assert.equal(f.tile('ads').dataset.selected, 'false');
  f.pointer(f.face('ads'), 'pointerdown');
  await sleep(500);
  f.pointer(f.face('ads'), 'pointercancel');
  assert.match(f.note(), /Nothing was sent/);
  await f.hold('ads', 400);
  assert.match(f.note(), /Too short|ready now/);
  assert.equal(f.log.sends.length, 0);
  assert.equal(f.log.uploads.length, 0);
  assert.ok(f.log.tracks.every(track => track.stopped));
});

test('in a call, speech is split by name, waits 3 seconds, then sends to everyone at once', async t => {
  const f = await fixture(t, { heard: ['Ads, write headlines. Site, check checkout.'] });
  await f.join();
  await f.utter();
  await until(() => f.get('.avr-pending'));
  assert.equal(f.log.sends.length, 0);
  assert.match(f.get('.avr-pending').textContent, /Furniture Ads: write headlines.*Furniture Site: check checkout/);
  await until(() => f.log.sends.length === 2, 6000);
  assert.deepEqual(f.log.sends.map(send => [send.sessionKey, send.said]).sort(), [['agent:ads:room', 'write headlines.'], ['agent:site:room', 'check checkout.']]);
  f.button('Leave').click();
  assert.equal(f.log.tracks[0].stopped, true);
});

test('Undo, or saying cancel that, stops a message before it goes', async t => {
  const f = await fixture(t, { heard: ['Ads, delete everything.', 'Site, wipe it.', 'Cancel that.'] });
  await f.join();
  await f.utter();
  await until(() => f.get('.avr-pending'));
  f.button('Undo').click();
  await f.utter();
  await until(() => f.get('.avr-pending'));
  await f.utter();
  await until(() => !f.get('.avr-pending'));
  await sleep(3300);
  assert.equal(f.log.sends.length, 0);
});

test('with nobody named it asks, with select all; selected tiles skip the question', async t => {
  const f = await fixture(t, { heard: ['give me a status update', 'ok thanks', 'and the weekly numbers'] });
  await f.join();
  await f.utter();
  await until(() => f.get('.avr-chooser'));
  assert.match(f.get('.avr-chooser').textContent, /You didn’t name any agents/);
  assert.equal(f.button('Send', f.get('.avr-chooser')).disabled, true);
  f.button('Select all').click();
  f.button('Send', f.get('.avr-chooser')).click();
  await until(() => f.log.sends.length === 3);
  await f.utter();
  await flush();
  assert.equal(f.get('.avr-chooser'), null, 'a stray word or two does not interrupt');
  await f.tap(f.face('store'));
  await f.utter();
  await until(() => f.get('.avr-pending'));
  f.button('Send now').click();
  await until(() => f.log.sends.length === 4);
  assert.equal(f.log.sends[3].sessionKey, 'agent:store:room');
});

test('replies are shortened and spoken strictly one at a time, and the mic ignores them', async t => {
  const f = await fixture(t, { replies: { ads: `${'A very long account of the headline work. '.repeat(20)}\nSpoken: Headlines are ready.`, site: 'Checkout is fixed.' } });
  await f.join();
  await f.type('a question for nobody in particular');
  f.button('Discard').click();
  await f.type('Ads, headlines. Site, checkout.');
  await until(() => f.log.spoken.length === 1 && document.querySelector('.avr-tile[data-state=waiting]'));
  const full = f.tile('ads').querySelector('.avr-reply');
  assert.match(full.textContent, /^A very long account.*headline work\.$/s);
  assert.equal(f.tile('ads').querySelector('.avr-caption').textContent, 'Headlines are ready.');
  const text = full.firstChild;
  f.notify();
  assert.equal(full.firstChild, text, 'unchanged replies are not rewritten, so scrolling holds');
  assert.match(f.log.spoken[0].text, /^Furniture (Ads\. Headlines are ready\.|Site\. Checkout is fixed\.)$/);
  assert.ok(f.log.sends.every(send => /^(headlines|checkout)\.\n\n\(Voice room: end your reply/.test(send.message)));
  const uploads = f.log.uploads.length;
  await f.utter();
  assert.equal(f.log.uploads.length, uploads, 'does not transcribe its own voice');
  await sleep(300);
  assert.equal(f.log.spoken.length, 1, 'the second agent waits its turn');
  f.log.spoken[0].onend();
  await until(() => f.log.spoken.length === 2);
  f.button('Skip').click();
  assert.equal(document.querySelector('.avr-tile[data-state=speaking]'), null);
  f.button('Voice on').click();
  assert.equal(window.localStorage.getItem('agent-voice-room:voice'), 'false');
  await f.type('Store, quietly');
  await until(() => f.log.sends.length === 3);
  assert.equal(f.log.sends[2].message, 'quietly', 'no note while voice is off');
});

test('holding on the reply area also talks to that agent', async t => {
  const f = await fixture(t, { heard: ['from the reply area'] });
  const reply = f.tile('site').querySelector('.avr-reply');
  f.pointer(reply, 'pointerdown');
  await sleep(900);
  assert.equal(f.tile('site').dataset.state, 'held');
  f.pointer(reply, 'pointerup');
  await until(() => f.log.sends.length === 1);
  assert.equal(f.log.sends[0].sessionKey, 'agent:site:room');
});

test('with a speech provider each agent speaks in its own voice, one at a time', async t => {
  const f = await fixture(t, { studio: ['v1', 'v2', 'v3'], replies: { ads: 'Ads done.', site: 'Site done.' } });
  await f.type('Ads and Site, report');
  await until(() => f.log.played.length === 1 && f.log.synths.length === 1);
  await sleep(300);
  assert.equal(f.log.played.length, 1, 'the second waits');
  f.log.played[0].onended();
  await until(() => f.log.played.length === 2);
  assert.equal(new Set(f.log.synths.map(item => item.voiceId)).size, 2);
  assert.equal(f.log.spoken.length, 0, 'device voice not used');
  f.button('Skip').click();
  assert.equal(f.log.played[1].stopped, true);
  const picks = JSON.parse(window.localStorage.getItem('agent-voice-room:voices'));
  await f.type('Ads, again');
  await until(() => f.log.synths.length === 3);
  assert.equal(f.log.synths[2].voiceId, picks.ads, 'an agent keeps its voice');
});

test('if the speech provider fails, the device voice speaks instead', async t => {
  const f = await fixture(t, { studio: ['v1'], speakFails: true, replies: { ads: 'Ads done.' } });
  await f.type('Ads, report');
  await until(() => f.log.spoken.length === 1);
  assert.match(f.note(), /device’s voice/);
});

test('a failed send can be retried with the same key; a failed transcription too', async t => {
  const f = await fixture(t, { failSend: 1, heard: [new Error('Provider down'), 'Ads, second try'] });
  await f.type('Ads, hello');
  assert.equal(f.tile('ads').dataset.state, 'failed');
  f.button('Retry', f.tile('ads')).click();
  await until(() => f.log.sends.length === 2);
  assert.equal(f.log.sends[0].idempotencyKey, f.log.sends[1].idempotencyKey);
  await f.hold('ads');
  await until(() => f.get('.avr-tray .avr-card'));
  assert.match(f.note(), /Provider down/);
  f.button('Retry', f.get('.avr-tray')).click();
  await until(() => f.log.sends.length === 3);
  assert.equal(f.log.sends[2].said, 'second try');
});

test('muted and permission-denied states send nothing and say why', async t => {
  const f = await fixture(t, { heard: ['Ads, should not happen'] });
  await f.join();
  f.button('Mute').click();
  await f.utter();
  assert.equal(f.log.uploads.length, 0);
  f.button('Unmute').click();
  const denied = await fixture(t, { deny: true });
  await denied.join();
  assert.match(denied.note(), /blocked/);
  assert.ok(denied.button('Join call'));
});

test('sessions are reused, deleted ones replaced, and Chat opens the agent’s conversation', async t => {
  const f = await fixture(t, { stored: { ads: 'agent:ads:earlier', site: 'agent:site:gone' }, gone: ['agent:site:gone'] });
  await f.type('Ads and Site, hello');
  await until(() => f.log.sends.length === 2);
  assert.deepEqual(f.log.sends.map(send => send.sessionKey).sort(), ['agent:ads:earlier', 'agent:site:room']);
  f.button('Chat', f.tile('ads')).click();
  await until(() => f.log.opened.length === 1);
  assert.equal(f.log.opened[0].sessionKey, 'agent:ads:earlier');
});

test('closing the page releases the microphone and nothing sends afterwards', async t => {
  const f = await fixture(t, { heard: ['Ads, too late'] });
  await f.join();
  await f.utter();
  await until(() => f.get('.avr-pending'));
  f.ctrl.abort();
  await sleep(3300);
  assert.equal(f.log.sends.length, 0);
  assert.equal(f.log.tracks[0].stopped, true);
  assert.equal(f.get('.agent-voice-room'), null);
});
