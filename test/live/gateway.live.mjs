// End-to-end walkthrough of the room inside the real Control UI, on a disposable Gateway.
// Usage: node test/live/gateway.live.mjs <artifact.tgz> <speech.wav> <screenshot-dir>
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium, devices } from 'playwright';
import { startSandbox } from './sandbox.mjs';

const [artifact, wav, shots] = process.argv.slice(2).map(path => resolve(path));
const clip = (await readFile(wav)).toString('base64');
const box = await startSandbox(artifact);
const results = [];
const browser = await chromium.launch({ channel: 'chromium', args: ['--autoplay-policy=no-user-gesture-required'] });
const roomUrl = `${box.url}plugin?plugin=agent-voice-room&id=agent-voice-room`;
const sleep = ms => new Promise(done => setTimeout(done, ms));
const until = async (check, what, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (await check()) return;
  throw new Error(`timed out waiting for ${what}`);
};

async function walk(label, options) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(20_000);
  // The microphone is a WebAudio stream; window.__speak() plays the clip into it.
  // Speech output is recorded so the test can prove agents never talk over each other.
  await page.addInitScript(data => {
    const mics = [];
    window.__tracks = [];
    window.__spoken = [];
    window.__played = [];
    // The stand-in speech provider returns a 1.2 s clip; record when each one plays.
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.buffer && Math.abs(this.buffer.duration - 1.2) < 0.05) {
        const entry = { start: performance.now() };
        window.__played.push(entry);
        this.addEventListener('ended', () => { entry.end = performance.now(); });
      }
      return start.apply(this, args);
    };
    navigator.mediaDevices.getUserMedia = async () => {
      const audio = new AudioContext();
      const output = audio.createMediaStreamDestination();
      await audio.resume();
      mics.push({ audio, output });
      window.__tracks.push(...output.stream.getTracks());
      return output.stream;
    };
    window.__speak = async () => {
      for (const { audio, output } of mics) {
        if (output.stream.getTracks()[0].readyState !== 'live') continue;
        const source = audio.createBufferSource();
        source.buffer = await audio.decodeAudioData(Uint8Array.from(atob(data), char => char.charCodeAt(0)).buffer);
        source.connect(output);
        source.start();
        source.stop(audio.currentTime + 5);
      }
    };
    let timer;
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: {
      getVoices: () => [],
      speak(line) {
        if (!line.text.trim()) return;
        const entry = { text: line.text, start: Date.now() };
        window.__spoken.push(entry);
        timer = setTimeout(() => { entry.end = Date.now(); line.onend?.(); }, 1500);
      },
      cancel() { clearTimeout(timer); const entry = window.__spoken.at(-1); if (entry && !entry.end) entry.end = Date.now(); },
    } });
    window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  }, clip);

  const room = page.locator('.agent-voice-room');
  const tile = id => room.locator(`.avr-tile[data-agent="${id}"]`);
  const face = id => tile(id).locator('.avr-face');
  const note = room.locator('.avr-note');
  const control = name => room.locator('.avr-controls').getByRole('button', { name, exact: true });
  const shot = name => page.screenshot({ path: join(shots, `${label}-${name}.png`) });
  const closeDock = async () => {
    await sleep(1200);
    const close = page.locator('button[aria-label^="Close" i]:visible, button[title^="Close" i]:visible').last();
    if (await close.count()) await close.click().catch(() => {});
  };
  const openRoom = async () => { await page.goto(roomUrl); await room.waitFor({ state: 'attached' }); await closeDock(); };
  // Prompts the stand-in model received, ignoring summary requests.
  const turns = before => box.prompts.slice(before);
  const talk = async () => { await sleep(1800); await page.evaluate(() => window.__speak()); };
  const holdTile = async (id, during) => {
    await face(id).scrollIntoViewIfNeeded();
    const area = await face(id).boundingBox();
    await page.mouse.move(area.x + area.width / 2, area.y + 30);
    await page.mouse.down();
    await until(async () => await tile(id).getAttribute('data-state') === 'held', 'held tile');
    await sleep(500);
    await page.evaluate(() => window.__speak());
    await during?.();
    await sleep(4500);
    await page.mouse.up();
  };
  const step = async (name, action) => {
    try { await action(); results.push(`PASS ${label}: ${name}`); }
    catch (error) {
      results.push(`FAIL ${label}: ${name} :: ${String(error.message).split('\n')[0]}`);
      await shot(`fail-${results.length}`).catch(() => {});
      await openRoom().catch(() => {});
    }
  };

  await page.goto(`${box.url}#token=${box.token}`);
  await sleep(6000);

  await step('a new room starts empty', async () => {
    await openRoom();
    await room.locator('.avr-empty').waitFor();
    await shot('01-empty');
  });
  await step('Edit room searches, selects all, and removes agents', async () => {
    await room.getByRole('button', { name: 'Add agents' }).click();
    await room.getByRole('searchbox', { name: 'Search agents' }).fill('res');
    await room.getByRole('button', { name: 'Select all' }).click();
    await room.locator('.avr-sheet').getByText('1 in the room').waitFor();
    await room.getByRole('searchbox', { name: 'Search agents' }).fill('');
    await room.getByRole('button', { name: 'Select all' }).click();
    await shot('02-edit');
    await room.getByRole('button', { name: 'Done' }).click();
    assert.equal(await room.locator('.avr-tile').count(), 3);
    await room.getByRole('button', { name: 'Edit room' }).click();
    await room.locator('.avr-option', { hasText: 'DeskBuddy' }).locator('input').click();
    await room.getByRole('button', { name: 'Done' }).click();
    assert.equal(await room.locator('.avr-tile').count(), 2);
    await room.getByRole('button', { name: 'Edit room' }).click();
    await room.locator('.avr-option', { hasText: 'DeskBuddy' }).locator('input').click();
    await room.getByRole('button', { name: 'Done' }).click();
    assert.equal(await room.locator('.avr-tile').count(), 3);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await shot('03-room');
  });
  await step('joined call: one sentence gives two agents different jobs after the undo window', async () => {
    const before = box.prompts.length;
    await box.hear('Operations, check the numbers. Research, read the docs.');
    await control('Join call').click();
    await until(async () => (await note.textContent()).startsWith('Listening'), 'listening');
    await talk();
    await room.locator('.avr-pending').waitFor({ timeout: 30_000 });
    assert.equal(turns(before).length, 0, 'nothing sent during the countdown');
    await shot('04-countdown');
    assert.equal(await room.getByRole('button', { name: 'Undo' }).evaluate(el => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }), true, 'Undo is hidden');
    await until(() => turns(before).length >= 2, 'two agent turns');
    const sent = turns(before).join('\n');
    assert.match(sent, /check the numbers/);
    assert.match(sent, /read the docs/);
    assert.ok(turns(before).every(prompt => !(prompt.includes('check the numbers') && prompt.includes('read the docs'))), 'each got only its part');
  });
  await step('both reply, and they speak one at a time', async () => {
    await until(async () => await page.evaluate(() => window.__spoken.filter(line => line.end).length >= 2), 'two spoken replies', 60_000);
    const spoken = await page.evaluate(() => window.__spoken);
    for (let i = 1; i < spoken.length; i++) assert.ok(spoken[i].start >= spoken[i - 1].end, 'agents overlapped');
    assert.match(spoken.map(line => line.text).join('\n'), /Operations\. /);
    await until(async () => await tile('ops').getAttribute('data-state') === 'replied', 'replied tile');
    await shot('05-replied');
  });
  await step('Undo stops a message', async () => {
    const before = box.prompts.length;
    await box.hear('Operations, delete everything.');
    await talk();
    await room.locator('.avr-pending').waitFor({ timeout: 30_000 });
    await room.getByRole('button', { name: 'Undo' }).click();
    await sleep(5000);
    assert.equal(turns(before).length, 0);
  });
  await step('no name: asks who, and Select all sends to the whole room', async () => {
    const before = box.prompts.length;
    await box.hear('give me a quick status update');
    await talk();
    await room.locator('.avr-chooser').waitFor({ timeout: 30_000 });
    await shot('06-chooser');
    await room.locator('.avr-chooser').getByRole('button', { name: 'Select all' }).click();
    await room.locator('.avr-chooser').getByRole('button', { name: 'Send' }).click();
    await until(() => turns(before).length >= 3, 'three turns');
  });
  await step('a selected tile receives unnamed speech', async () => {
    await openRoom();
    const before = box.prompts.length;
    await box.hear('add that to the weekly summary');
    await face('research').click();
    assert.equal(await tile('research').getAttribute('data-selected'), 'true');
    await control('Join call').click();
    await talk();
    await room.locator('.avr-pending').waitFor({ timeout: 30_000 });
    await room.getByRole('button', { name: 'Send now' }).click();
    await until(() => turns(before).length >= 1, 'turn');
    await sleep(3000);
    assert.equal(turns(before).length, 1);
  });
  await step('Mute stops listening and Leave releases the microphone', async () => {
    await openRoom();
    const before = box.prompts.length;
    await box.hear('Operations, this must not send');
    await control('Join call').click();
    await until(async () => (await note.textContent()).startsWith('Listening'), 'listening');
    await control('Mute').click();
    await talk();
    await sleep(8000);
    assert.equal(await room.locator('.avr-pending').count(), 0);
    assert.equal(turns(before).length, 0);
    await control('Unmute').click();
    await control('Leave').click();
    assert.ok(await page.evaluate(() => window.__tracks.every(track => track.readyState === 'ended')));
  });
  await step('holding a tile turns it red and releasing sends to only that agent', async () => {
    await openRoom();
    const before = box.prompts.length;
    await box.hear('held message for desk buddy only');
    await holdTile('deskbuddy', async () => {
      assert.equal(await tile('deskbuddy').evaluate(el => getComputedStyle(el).borderTopColor), 'rgb(214, 47, 69)');
      await shot('07-held');
    });
    await until(() => turns(before).length >= 1, 'turn');
    await sleep(3000);
    assert.equal(turns(before).length, 1);
    assert.match(turns(before)[0], /held message/);
    assert.equal(await room.locator('.avr-pending').count(), 0);
  });
  await step('holding a tile during a call also sends on release', async () => {
    await openRoom();
    const before = box.prompts.length;
    await box.hear('held while in the call');
    await control('Join call').click();
    await until(async () => (await note.textContent()).startsWith('Listening'), 'listening');
    await holdTile('ops');
    await until(() => turns(before).length >= 1, 'turn');
    await sleep(3000);
    assert.equal(turns(before).length, 1);
    await control('Leave').click();
  });
  await step('a long reply is spoken as the agent’s own short line, with the full text in Chat', async () => {
    await openRoom();
    const noted = box.notes.length;
    await control('Type').click();
    await room.getByRole('textbox', { name: 'Type to the room' }).fill('Operations, give me the long report');
    await room.locator('.avr-typing').getByRole('button', { name: 'Send' }).click();
    await until(async () => await page.evaluate(() => window.__spoken.some(line => line.text.includes('the report is ready for you'))), 'spoken line', 60_000);
    assert.ok(box.notes.length > noted, 'the agent was asked for a spoken line');
    assert.ok(await page.evaluate(() => window.__spoken.every(line => line.text.length < 300)));
    await until(async () => (await tile('ops').locator('.avr-caption').textContent()).includes('the report is ready'), 'caption');
    if (label === 'desktop') {
      const size = await tile('ops').boundingBox();
      assert.ok(Math.abs(size.width - size.height) <= 2, `tile ${size.width}x${size.height}`);
      const reply = tile('ops').locator('.avr-reply');
      assert.match(await reply.textContent(), /Every line of this detailed report/);
      assert.ok(await reply.evaluate(el => el.scrollHeight > el.clientHeight), 'long reply should scroll');
      await reply.hover();
      await page.mouse.wheel(0, 200);
      await until(async () => await reply.evaluate(el => el.scrollTop > 0), 'reply scrolled', 5000);
      await shot('08-reply');
    }
    await room.getByRole('textbox', { name: 'Type to the room' }).fill('Research, another status please');
    await room.locator('.avr-typing').getByRole('button', { name: 'Send' }).click();
    await until(async () => await tile('research').getAttribute('data-state') === 'working', 'working', 15_000);
    const spin = await tile('research').locator('.avr-avatar').evaluate(el => getComputedStyle(el, '::after').animationName);
    assert.equal(spin, 'avr-spin');
    await shot('08-working');
    await tile('ops').getByRole('button', { name: 'Open chat with Operations' }).click();
    // Only the chat shows the raw "Spoken:" line; tiles hold a hidden or trimmed copy of the reply.
    await page.getByText('Spoken: the report is ready for you', { exact: false }).first().waitFor();
    await shot('08-chat');
  });
  await step('turning voice off keeps replies silent', async () => {
    await openRoom();
    await control('Voice on').click();
    const before = box.prompts.length;
    await control('Type').click();
    await room.getByRole('textbox', { name: 'Type to the room' }).fill('Research, quiet reply please');
    await room.locator('.avr-typing').getByRole('button', { name: 'Send' }).click();
    await until(async () => await tile('research').getAttribute('data-state') === 'replied', 'reply', 60_000);
    assert.equal(await page.evaluate(() => window.__spoken.length), 0);
    assert.ok(turns(before).length >= 1);
    // History still holds earlier turns, so look only at what follows this message.
    const sent = turns(before).find(prompt => prompt.includes('quiet reply please'));
    assert.doesNotMatch(sent.slice(sent.lastIndexOf('quiet reply please'), sent.lastIndexOf('quiet reply please') + 60), /Voice room/);
    await control('Voice off').click();
  });
  await step('with a speech provider, each agent gets its own voice through the Gateway', async () => {
    box.studio(true);
    try {
      await openRoom();
      const before = box.speech.length;
      await control('Type').click();
      await room.getByRole('textbox', { name: 'Type to the room' }).fill('Operations and Research, check in');
      await room.locator('.avr-typing').getByRole('button', { name: 'Send' }).click();
      await until(async () => await page.evaluate(() => window.__played.filter(item => item.end).length >= 2), 'two voices played', 60_000);
      const spoken = box.speech.slice(before);
      assert.equal(new Set(spoken.map(item => item.voiceId)).size, 2, JSON.stringify(spoken));
      assert.ok(spoken.every(item => item.voiceId.startsWith('standinVoice')));
      const played = await page.evaluate(() => window.__played);
      assert.ok(played[1].start >= played[0].end - 50, 'voices overlapped');
      assert.equal(await page.evaluate(() => window.__spoken.length), 0);
    } finally { box.studio(false); }
  });
  await step('a transcription failure offers Retry and recovers', async () => {
    await openRoom();
    const before = box.prompts.length;
    await box.hear('FAIL');
    await holdTile('ops');
    await room.locator('.avr-tray .avr-card').waitFor({ timeout: 30_000 });
    assert.doesNotMatch(await note.textContent(), /node\.exe|stt\.mjs|[A-Z]:\\/);
    await box.hear('recovered after retry');
    await room.locator('.avr-tray').getByRole('button', { name: 'Retry' }).click();
    await until(() => turns(before).some(prompt => prompt.includes('recovered after retry')), 'retried turn');
  });
  if (label === 'phone') {
    const finger = await context.newCDPSession(page);
    await step('a real finger hold sends, and a swipe across a tile only scrolls', async () => {
      await openRoom();
      const before = box.prompts.length;
      await box.hear('sent with a real finger');
      await face('ops').scrollIntoViewIfNeeded();
      let area = await face('ops').boundingBox();
      await finger.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: area.x + area.width / 2, y: area.y + 30 }] });
      await until(async () => await tile('ops').getAttribute('data-state') === 'held', 'held');
      await sleep(500);
      await page.evaluate(() => window.__speak());
      await sleep(4500);
      await finger.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await until(() => turns(before).some(prompt => prompt.includes('sent with a real finger')), 'turn');
      const after = box.prompts.length;
      await page.setViewportSize({ width: 390, height: 420 });
      await page.evaluate(() => { document.querySelector('main.content').scrollTop = 0; });
      area = await face('ops').boundingBox();
      const x = area.x + area.width / 2;
      const y = area.y + 40;
      await finger.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (let move = 1; move <= 12; move++) {
        await finger.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - move * 14 }] });
        await sleep(16);
      }
      await finger.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await sleep(2000);
      assert.ok(await page.evaluate(() => document.querySelector('main.content').scrollTop > 20), 'page did not scroll');
      assert.equal(await room.locator('.avr-tile[data-state=held]').count(), 0);
      assert.equal(await tile('ops').getAttribute('data-selected'), 'false');
      assert.equal(turns(after).length, 0);
      await page.setViewportSize(options.viewport);
    });
  }
  await step('the room and its sessions survive a reload; a deleted session is replaced', async () => {
    await openRoom();
    assert.equal(await room.locator('.avr-tile').count(), 3);
    const key = await page.evaluate(() => JSON.parse(localStorage.getItem('agent-voice-room:sessions')).deskbuddy);
    assert.ok(key);
    await box.run(['gateway', 'call', 'sessions.delete', '--url', box.url.replace('http', 'ws'), '--token', box.token, '--timeout', '60000', '--params', JSON.stringify({ key })])
      .catch(error => { throw new Error(`delete failed: ${String(error.stdout || error.stderr).replace(/\s+/g, ' ').slice(-300)}`); });
    await openRoom();
    await until(async () => !(await page.evaluate(() => JSON.parse(localStorage.getItem('agent-voice-room:sessions')).deskbuddy)), 'forgotten');
  });
  await step('no page errors', async () => { assert.deepEqual(errors, []); });
  await context.close();
}

try {
  await walk('desktop', { viewport: { width: 1280, height: 850 } });
  await walk('phone', { ...devices['iPhone 14'], defaultBrowserType: undefined });
} finally {
  await browser.close();
  await box.stop();
  console.log(results.join('\n'));
  const warnings = box.log().split('\n').filter(line => /agent-voice-room:/.test(line)).slice(0, 5);
  if (warnings.length) console.log(warnings.join('\n').slice(0, 1500));
}
if (results.some(line => line.startsWith('FAIL'))) process.exitCode = 1;
