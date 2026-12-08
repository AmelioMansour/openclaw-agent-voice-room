import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { resolveName } from '../dist/routing.js';
import { createUploads } from '../dist/uploads.js';

const agents = [{ id: 'ops', name: 'Operations', identity: { name: 'Alex' } }, { id: 'research', name: 'Alex Research' }];
const { controlUi } = JSON.parse(await readFile(new URL('../openclaw.plugin.json', import.meta.url), 'utf8'));
const { default: plugin } = await import(new URL(`../${controlUi.entry}`, import.meta.url));
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

test('exact prefix, longest alias, collisions, and word boundaries', () => {
  assert.deepEqual(resolveName('Hey Alex Research, check it', agents), { agentId: 'research', text: 'check it' });
  assert.deepEqual(resolveName('operations: status?', agents), { agentId: 'ops', text: 'status?' });
  assert.equal(resolveName('Alexandra, check it', agents).reason, 'unknown');
  assert.equal(resolveName('Ask Alex', agents).reason, 'unknown');
  assert.equal(resolveName('Alex, check it', [...agents, { id: 'another', name: 'Alex' }]).reason, 'ambiguous');
});

test('speech spacing, greetings, and punctuation still find the intended agent', () => {
  const named = [{ id: 'discord-deskbuddy', name: 'DeskBuddy' }, { id: 'openclaw-knowledge', name: 'openclaw-knowledge' }, { id: 'fitness', name: 'MyFitnessPal' }, { id: 'store', name: 'Furniture Store' }, { id: 'site', name: 'Furniture Site' }];
  assert.deepEqual(resolveName('Hey, Desk Buddy, status?', named), { agentId: 'discord-deskbuddy', text: 'status?' });
  assert.deepEqual(resolveName('Hi Open Claw Knowledge. Explain routing', named), { agentId: 'openclaw-knowledge', text: 'Explain routing' });
  assert.deepEqual(resolveName('my fitness pal log lunch', named), { agentId: 'fitness', text: 'log lunch' });
  assert.deepEqual(resolveName('Okay Furniture Site - update', named), { agentId: 'site', text: 'update' });
  assert.equal(resolveName('Furniture, update', named).reason, 'unknown');
  assert.equal(resolveName('Desk Buddys are great', named).reason, 'unknown');
});

test('chunked uploads reassemble in order, reject mismatches, and expire', async () => {
  let time = 0, heard;
  const receive = createUploads(async audio => { heard = audio.toString(); return 'ok'; }, () => time);
  const data = Buffer.from('hello voice').toString('base64');
  const part = (index, uploadId = 'upload-01') => ({ uploadId, index, total: 2, mime: 'audio/mp4', data: index ? data.slice(8) : data.slice(0, 8) });
  assert.deepEqual(await receive(part(0)), { done: false, text: '' });
  assert.deepEqual(await receive(part(1)), { done: true, text: 'ok' });
  assert.equal(heard, 'hello voice');
  await receive(part(0, 'upload-02'));
  await assert.rejects(receive({ ...part(1, 'upload-02'), total: 3 }), /inconsistent/);
  for (let i = 0; i < 8; i++) await receive(part(0, `pending-${i}`));
  await assert.rejects(receive(part(0, 'overflow')), /Too many/);
  time = 200_000;
  assert.equal((await receive(part(0, 'overflow'))).done, false);
});

async function fixture(t, { speech = true, failFirst = false, heard = [], deny = false, stored, gone = [], narrow = false, dockFails = false } = {}) {
  const dom = new JSDOM('<main></main>', { url: 'http://127.0.0.1/', pretendToBeVisual: true });
  const ctrl = new AbortController();
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  if (stored) window.localStorage.setItem('agent-voice-room:sessions', JSON.stringify(stored));
  window.matchMedia = () => ({ matches: narrow });
  const calls = [], opened = [], created = [], recorders = [], uploads = [], tracks = [];
  let page, observer, permit, notify;
  const media = speech ? { getUserMedia: async () => {
    if (deny) throw Object.assign(new Error('no'), { name: 'NotAllowedError' });
    if (permit) await permit.promise;
    const track = { stopped: false, stop() { this.stopped = true; } };
    tracks.push(track);
    return { getTracks: () => [track] };
  } } : undefined;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { language: 'en-US', mediaDevices: media } });
  if (speech) window.MediaRecorder = class {
    static isTypeSupported(type) { return type === 'audio/mp4'; }
    constructor() { this.state = 'inactive'; this.mimeType = 'audio/mp4'; recorders.push(this); }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob([new Uint8Array(100_000)], { type: 'audio/mp4' }) }); this.onstop?.(); }
  };
  const host = {
    pluginId: 'agent-voice-room', signal: ctrl.signal, connection: { connected: true }, onEvent: () => () => {},
    locale: 'en-US', redact: text => text,
    agents: { rows: agents, refresh: async () => {} },
    sessions: { create: async (input) => { created.push(input); return `agent:${input.agentId}:test`; }, observe: (_, callback) => { observer = callback; return { dispose() {}, refresh: async () => {} }; }, open: () => {} },
    request: async (method, args) => {
      if (method === 'plugins.sessionAction') {
        const input = args.payload;
        uploads.push(input);
        if (input.index + 1 < input.total) return { ok: true, result: { done: false, text: '' } };
        const next = heard.shift();
        if (next instanceof Error) return { ok: false, error: next.message };
        return { ok: true, result: { done: true, text: next ?? '' } };
      }
      if (method === 'sessions.describe') return { session: gone.includes(args.key) ? null : { key: args.key } };
      calls.push([method, args]);
      if (failFirst && calls.length === 1) throw new Error('Disconnected');
    },
    subscribe: listener => { notify = listener; return () => {}; },
    dock: { openSession: input => { if (dockFails) throw new Error('no dock'); opened.push(input); } },
    ui: { registerPage: (input) => { page = input; return () => {}; }, registerNavigation: () => () => {} },
  };
  const disable = plugin.activate(host);
  page.mount(document.querySelector('main'), { host, signal: ctrl.signal });
  t.after(() => { globalThis.window = dom.window; globalThis.document = dom.window.document; ctrl.abort(); disable(); dom.window.close(); delete globalThis.window; delete globalThis.document; });
  const get = (selector) => document.querySelector(selector);
  const submit = async () => { get('form').dispatchEvent(new window.Event('submit', { cancelable: true })); await flush(); };
  const pointer = async (control, type) => { control.dispatchEvent(Object.assign(new window.Event(type, { cancelable: true }), { isPrimary: true, button: 0, pointerId: 1 })); await flush(); };
  const tap = async control => { await pointer(control, 'pointerdown'); await pointer(control, 'pointerup'); };
  const button = text => [...document.querySelectorAll('button')].find(el => el.textContent === text);
  const holdPermission = () => { let resolve; const promise = new Promise(done => { resolve = done; }); permit = { promise }; return resolve; };
  return { ctrl, host, calls, created, opened, recorders, uploads, tracks, get, submit, pointer, tap, button, holdPermission, notify: () => notify(), observe: value => observer(value) };
}

test('holding and releasing uploads the recording and shows it for review without sending', async t => {
  const f = await fixture(t, { heard: ['Hey Alex Research, draft a summary'] });
  const mic = f.get('.avr-mic');
  const real = Date.now;
  t.after(() => { Date.now = real; });
  await f.pointer(mic, 'pointerdown');
  assert.match(mic.textContent, /^Stop/);
  Date.now = () => real() + 1500;
  await f.pointer(mic, 'pointerup');
  assert.ok(f.uploads.length > 1, 'large audio is chunked');
  assert.ok(f.uploads.every(chunk => chunk.data.length <= 60_000 && chunk.mime === 'audio/mp4'));
  assert.equal(f.get('select').value, 'research');
  assert.equal(f.get('textarea').value, 'draft a summary');
  assert.equal(f.calls.length, 0);
  assert.equal(f.tracks[0].stopped, true);
  await f.submit();
  assert.equal(f.created[0].agentId, 'research');
  assert.equal(f.calls[0][0], 'chat.send');
  assert.equal(f.opened[0].agentId, 'research');
  f.observe({ result: { sessions: [{ key: 'agent:research:test', status: 'running' }] } });
  assert.equal(f.get('article:nth-child(2) progress').hidden, false);
});

test('a quick tap keeps recording until the second tap, including after a lost pointer', async t => {
  const f = await fixture(t, { heard: ['A direct note', 'and more'] });
  const mic = f.get('article .avr-mic');
  await f.tap(mic);
  assert.equal(f.recorders[0].state, 'recording');
  await f.tap(mic);
  assert.equal(f.get('textarea').value, 'A direct note');
  assert.equal(f.get('select').value, 'ops');
  const allow = f.holdPermission();
  await f.pointer(mic, 'pointerdown');
  await f.pointer(mic, 'pointercancel');
  allow();
  await flush();
  assert.equal(f.recorders[1].state, 'recording');
  await f.tap(mic);
  assert.equal(f.get('textarea').value, 'A direct note and more');
});

test('failed transcription can be retried; cancel and permission denial are explained', async t => {
  const f = await fixture(t, { heard: [new Error('Provider unavailable'), 'Second try'] });
  const mic = f.get('article .avr-mic');
  await f.tap(mic);
  await f.tap(mic);
  assert.match(f.get('form output').textContent, /Provider unavailable/);
  f.button('Retry transcription').click();
  await flush();
  assert.equal(f.get('textarea').value, 'Second try');
  const sent = f.uploads.length;
  await f.tap(mic);
  f.button('Cancel').click();
  await flush();
  assert.equal(f.uploads.length, sent);
  assert.equal(f.tracks.at(-1).stopped, true);
  const denied = await fixture(t, { deny: true });
  await denied.tap(denied.get('.avr-mic'));
  assert.match(denied.get('form output').textContent, /blocked/);
});

test('room sessions are remembered and reused after the page is reopened', async t => {
  const f = await fixture(t, { stored: { ops: 'agent:ops:earlier' } });
  f.get('select').value = 'ops';
  f.get('textarea').value = 'follow up';
  await f.submit();
  assert.equal(f.created.length, 0);
  assert.equal(f.calls[0][1].sessionKey, 'agent:ops:earlier');
});

test('typed fallback preserves draft on failure and retries the same idempotency key', async t => {
  const f = await fixture(t, { speech: false, failFirst: true });
  assert.equal(f.get('.avr-mic').disabled, true);
  f.get('select').value = 'ops';
  f.get('textarea').value = 'typed request';
  await f.submit();
  assert.equal(f.get('textarea').value, 'typed request');
  await f.submit();
  assert.equal(f.get('textarea').value, '');
  assert.equal(f.created.length, 1);
  assert.equal(f.calls[0][1].idempotencyKey, f.calls[1][1].idempotencyKey);
});

test('view disposal releases the microphone and cannot upload', async t => {
  const f = await fixture(t);
  await f.tap(f.get('.avr-mic'));
  f.ctrl.abort();
  await flush();
  assert.equal(f.tracks[0].stopped, true);
  assert.equal(f.uploads.length, 0);
  assert.equal(f.get('.agent-voice-room'), null);
});

test('an agent list change keeps the recording that is in progress', async t => {
  const g = await fixture(t, { heard: ['still here'] });
  await g.tap(g.get('article .avr-mic'));
  g.host.agents.rows = [...agents, { id: 'new', name: 'New Agent' }];
  g.notify();
  await flush();
  assert.equal(g.get('h2').textContent, 'Agents (3)');
  assert.equal(g.recorders[0].state, 'recording');
  await g.tap(g.get('form .avr-mic'));
  assert.equal(g.get('textarea').value, 'still here');
});

test('a swipe on a microphone discards; a lost pointer without movement keeps recording', async t => {
  const f = await fixture(t, { heard: [] });
  const mic = f.get('.avr-mic');
  const touch = async (type, y = 0) => { mic.dispatchEvent(Object.assign(new window.Event(type, { cancelable: true }), { isPrimary: true, button: 0, pointerId: 1, pointerType: 'touch', clientX: 0, clientY: y })); await flush(); };
  await touch('pointerdown');
  await touch('pointermove', 40);
  await touch('pointercancel', 40);
  assert.equal(f.tracks[0].stopped, true);
  assert.equal(f.uploads.length, 0);
  assert.equal(mic.dataset.phase, 'idle');
});

test('deleted sessions are forgotten and replaced on the next send', async t => {
  const f = await fixture(t, { stored: { ops: 'agent:ops:gone' }, gone: ['agent:ops:gone'] });
  await flush();
  f.get('select').value = 'ops';
  f.get('textarea').value = 'hello';
  await f.submit();
  assert.equal(f.created.length, 1);
  assert.equal(f.calls[0][1].sessionKey, 'agent:ops:test');
});

test('phones stay in the room after sending; a dock failure never reads as a failed send', async t => {
  for (const [options, expected] of [[{ narrow: true }, /Tap Open chat/], [{ dockFails: true }, /^Sent to Alex, but/]]) {
    const f = await fixture(t, options);
    f.get('select').value = 'ops';
    f.get('textarea').value = 'hello';
    await f.submit();
    assert.match(f.get('form output').textContent, expected);
    assert.equal(f.get('textarea').value, '');
    assert.equal(f.opened.length, 0);
  }
});