import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { resolveName } from '../dist/routing.js';

const agents = [{ id: 'ops', name: 'Operations', identity: { name: 'Alex' } }, { id: 'research', name: 'Alex Research' }];
const { controlUi } = JSON.parse(await readFile(new URL('../openclaw.plugin.json', import.meta.url), 'utf8'));
const { default: plugin } = await import(new URL(`../${controlUi.entry}`, import.meta.url));
const flush = () => new Promise(resolve => setImmediate(resolve));

test('exact prefix, longest alias, collisions, and word boundaries', () => {
  assert.deepEqual(resolveName('Hey Alex Research, check it', agents), { agentId: 'research', text: 'check it' });
  assert.deepEqual(resolveName('operations: status?', agents), { agentId: 'ops', text: 'status?' });
  assert.equal(resolveName('Alexandra, check it', agents).reason, 'unknown');
  assert.equal(resolveName('Ask Alex', agents).reason, 'unknown');
  assert.equal(resolveName('Alex, check it', [...agents, { id: 'another', name: 'Alex' }]).reason, 'ambiguous');
});

async function fixture(t, { speech = true, failFirst = false } = {}) {
  const dom = new JSDOM('<main></main>', { url: 'http://127.0.0.1/', pretendToBeVisual: true });
  const ctrl = new AbortController();
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const calls = [], opened = [], created = [], mic = [];
  let page, observer;
  if (speech) window.SpeechRecognition = class {
    start() { mic.push(this); }
    stop() { this.onresult?.({ results: [{ isFinal: true, 0: { transcript: this.text } }] }); this.onend?.(); }
    abort() { this.aborted = true; }
  };
  const host = {
    locale: 'en-US', redact: text => text,
    agents: { rows: agents, refresh: async () => {} },
    sessions: { create: async (input) => { created.push(input); return `agent:${input.agentId}:test`; }, observe: (_, callback) => { observer = callback; return { dispose() {} }; } },
    request: async (method, args) => { calls.push([method, args]); if (failFirst && calls.length === 1) throw new Error('Disconnected'); },
    subscribe: () => () => {},
    dock: { openSession: input => opened.push(input) },
    ui: { registerPage: (input) => { page = input; return () => {}; }, registerNavigation: () => () => {} },
  };
  const disable = plugin.activate(host);
  page.mount(document.querySelector('main'), { host, signal: ctrl.signal });
  t.after(() => { ctrl.abort(); disable(); dom.window.close(); delete globalThis.window; delete globalThis.document; });
  const get = (selector) => document.querySelector(selector);
  const submit = async () => { get('form').dispatchEvent(new window.Event('submit', { cancelable: true })); await flush(); };
  const fire = (control, event) => control.dispatchEvent(new window.KeyboardEvent(event, { key: ' ', cancelable: true }));
  const speak = (control, text) => {
    fire(control, 'keydown');
    mic.at(-1).text = text;
    fire(control, 'keyup');
  };
  return { ctrl, calls, created, opened, observer, mic, get, submit, speak, fire };
}

test('bundled page routes held speech only after review, docks chat, and shows activity', async t => {
  const f = await fixture(t);
  assert.equal(f.get('button[aria-pressed]').disabled, true);
  f.get('input[type=checkbox]').click();
  f.speak(f.get('button[aria-pressed]'), 'Hey Alex Research, draft a summary');
  assert.equal(f.get('select').value, 'research');
  assert.equal(f.get('textarea').value, 'draft a summary');
  assert.equal(f.calls.length, 0);
  await f.submit();
  assert.equal(f.created[0].agentId, 'research');
  assert.equal(f.calls[0][0], 'chat.send');
  assert.equal(f.calls[0][1].sessionKey, 'agent:research:test');
  assert.equal(f.opened[0].agentId, 'research');
  f.observer({ result: { sessions: [{ key: 'agent:research:test', status: 'running' }] } });
  assert.equal(f.get('article:nth-child(2) progress').hidden, false);
  f.speak(f.get('article button[aria-label="Hold to talk to Alex"]'), 'A direct note');
  assert.equal(f.get('select').value, 'ops');
  assert.equal(f.get('textarea').value, 'A direct note');
});

test('typed fallback preserves draft on failure and retries the same idempotency key', async t => {
  const f = await fixture(t, { speech: false, failFirst: true });
  assert.equal(f.get('input[type=checkbox]').disabled, true);
  f.get('select').value = 'ops';
  f.get('textarea').value = 'typed request';
  await f.submit();
  assert.equal(f.get('textarea').value, 'typed request');
  await f.submit();
  assert.equal(f.get('textarea').value, '');
  assert.equal(f.created.length, 1);
  assert.equal(f.calls[0][1].idempotencyKey, f.calls[1][1].idempotencyKey);
});

test('view disposal aborts the microphone and cannot send', async t => {
  const f = await fixture(t);
  f.get('input[type=checkbox]').click();
  f.fire(f.get('button[aria-pressed]'), 'keydown');
  f.ctrl.abort();
  assert.equal(f.mic[0].aborted, true);
  assert.equal(f.calls.length, 0);
  assert.equal(f.get('.agent-voice-room'), null);
});
