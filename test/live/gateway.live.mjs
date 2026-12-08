// End-to-end walkthrough of every control inside the real Control UI, on a disposable Gateway.
// Usage: node test/live/gateway.live.mjs <artifact.tgz> <speech.wav> <screenshot-dir>
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium, devices } from 'playwright';
import { startSandbox } from './sandbox.mjs';

const [artifact, wav, shots] = process.argv.slice(2).map(path => resolve(path));
const speech = (await readFile(wav)).toString('base64');
const box = await startSandbox(artifact);
const results = [];
const browser = await chromium.launch({ channel: 'chromium', args: ['--autoplay-policy=no-user-gesture-required'] });
const roomUrl = `${box.url}plugin?plugin=agent-voice-room&id=agent-voice-room`;

async function walk(label, options) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(20_000);
  // The microphone is a WebAudio stream; window.__silent switches to a silent one.
  // The clip is passed inline: the app's service worker would bypass a routed URL.
  await page.addInitScript(clip => {
    navigator.mediaDevices.getUserMedia = async () => {
      const audio = new AudioContext();
      const microphone = audio.createMediaStreamDestination();
      const source = audio.createBufferSource();
      source.buffer = await audio.decodeAudioData(Uint8Array.from(atob(clip), char => char.charCodeAt(0)).buffer);
      const level = audio.createGain();
      level.gain.value = window.__silent ? 0 : 1;
      source.connect(level).connect(microphone);
      await audio.resume();
      source.start();
      return microphone.stream;
    };
  }, speech);
  const room = page.locator('.agent-voice-room');
  const form = room.locator('form');
  const draft = form.locator('textarea');
  const recipient = form.locator('select');
  const note = form.locator('output');
  const nameMic = form.locator('.avr-mic');
  const card = name => room.locator('article').filter({ has: page.locator('h3', { hasText: name }) });
  const shot = name => page.screenshot({ path: join(shots, `${label}-${name}.png`) });
  const until = (locator, pattern) => page.waitForFunction(([el, source]) => new RegExp(source).test(el?.value || el?.textContent || ''), [locator, pattern.source], { timeout: 30_000 });
  const expectText = async (locator, pattern) => { await until(await locator.elementHandle(), pattern); };
  // The host restores an open chat dock after a reload; close it so the room is reachable.
  const closeDock = async () => {
    await page.waitForTimeout(1500);
    const close = page.locator('button[aria-label^="Close" i]:visible, button[title^="Close" i]:visible').last();
    if (await close.count()) await close.click().catch(() => {});
  };
  const openRoom = async () => { await page.goto(roomUrl); await card('Operations').waitFor({ state: 'attached' }); await closeDock(); };
  const hold = async (control, ms = 2500) => {
    await control.scrollIntoViewIfNeeded();
    const area = await control.boundingBox();
    await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
    await page.mouse.down();
    await page.waitForSelector('.avr-mic[data-phase=recording]');
    await page.waitForTimeout(ms);
    await page.mouse.up();
  };
  const toggle = async control => {
    await control.click({ delay: 50 });
    await page.waitForSelector('.avr-mic[data-phase=recording]');
    await page.waitForTimeout(2000);
    await control.click({ delay: 50 });
  };
  const idle = () => page.waitForFunction(() => !document.querySelector('.agent-voice-room .avr-mic:not([data-phase=idle])'));
  const step = async (name, action) => {
    try { await action(); results.push(`PASS ${label}: ${name}`); }
    catch (error) {
      results.push(`FAIL ${label}: ${name} :: ${String(error.message).split('\n')[0]}`);
      await shot(`fail-${results.length}`).catch(() => {});
      await openRoom().catch(() => {});
    }
  };

  await page.goto(`${box.url}#token=${box.token}`);
  await page.waitForTimeout(6000);

  await step('page opens and lists the agents', async () => {
    await openRoom();
    assert.equal(await room.locator('article').count(), 3);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `horizontal overflow ${overflow}`);
    await shot('01-room');
  });
  await step('Message button selects the agent and focuses the draft', async () => {
    await card('Operations').getByRole('button', { name: 'Message Operations' }).click();
    assert.equal(await recipient.inputValue(), 'ops');
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'TEXTAREA');
  });
  await step('typed send reaches the agent, shows progress, and the reply opens in chat', async () => {
    const before = box.prompts.length;
    await draft.fill(`typed hello from ${label}`);
    await form.getByRole('button', { name: 'Send message' }).click();
    await expectText(note, /Message accepted|Tap Open chat|could not/);
    assert.match(await note.textContent(), label === 'phone' ? /Tap Open chat/ : /Message accepted/);
    await card('Operations').locator('progress').waitFor({ state: 'attached' });
    await page.waitForFunction(() => [...document.querySelectorAll('.agent-voice-room article progress')].some(bar => !bar.hidden), undefined, { timeout: 15_000 });
    await shot('02-running');
    if (label === 'phone') {
      assert.equal(await draft.isVisible(), true, 'room stays visible after sending on a phone');
      await form.getByRole('button', { name: 'Open chat' }).click();
    }
    await page.getByText('Stand-in reply: message received.').first().waitFor({ timeout: 45_000 });
    await shot('03-reply');
    assert.ok(box.prompts.slice(before).some(prompt => prompt.includes(`typed hello from ${label}`)));
  });
  await step('status settles after the reply', async () => {
    await openRoom();
    await expectText(card('Operations').locator('article > div output, .avr-agent-heading output'), /^(Done|Session ready)$/);
    assert.equal(await card('Operations').locator('progress').isVisible(), false);
  });
  await step('hold, release, review: spoken name picks DeskBuddy', async () => {
    await box.hear('Hey Desk Buddy, check the weekly numbers.');
    await draft.fill('');
    await hold(nameMic);
    await expectText(draft, /weekly numbers/);
    assert.equal(await recipient.inputValue(), 'deskbuddy');
    assert.equal(await draft.inputValue(), 'check the weekly numbers.');
    await shot('04-review');
  });
  await step('sending the reviewed transcript delivers exactly that text', async () => {
    const before = box.prompts.length;
    await form.getByRole('button', { name: 'Send message' }).click();
    await expectText(note, /Message accepted|Tap Open chat/);
    await page.waitForTimeout(6000);
    assert.ok(box.prompts.slice(before).some(prompt => prompt.includes('check the weekly numbers.')));
  });
  await step('tap to start and tap to stop on an agent card', async () => {
    await openRoom();
    await box.hear('a note for research');
    await draft.fill('');
    await toggle(card('Research').locator('.avr-mic'));
    await expectText(draft, /a note for research/);
    assert.equal(await recipient.inputValue(), 'research');
  });
  await step('keyboard starts and stops recording', async () => {
    await box.hear('typed by keyboard');
    await draft.fill('');
    await nameMic.focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.avr-mic[data-phase=recording]');
    await page.waitForTimeout(1500);
    await page.keyboard.press('Enter');
    await expectText(draft, /typed by keyboard/);
  });
  await step('provider failure shows the error and Retry recovers', async () => {
    await box.hear('FAIL');
    await draft.fill('');
    await hold(nameMic);
    await expectText(note, /Transcription failed/);
    assert.doesNotMatch(await note.textContent(), /node\.exe|stt\.mjs|[A-Z]:\\/, 'internal paths shown to the user');
    await shot('05-failed');
    await box.hear('second attempt worked');
    await form.getByRole('button', { name: 'Retry transcription' }).click();
    await expectText(draft, /second attempt worked/);
  });
  await step('mic buttons stay readable after being pressed', async () => {
    const { background, resting } = await nameMic.evaluate(el => ({ background: getComputedStyle(el).backgroundColor, resting: getComputedStyle(el.closest('form').querySelector('select')).backgroundColor }));
    if (label === 'phone') assert.equal(background, resting, 'sticky hover on touch');
  });
  await step('Cancel discards the recording', async () => {
    await box.hear('should never appear');
    await draft.fill('');
    await nameMic.click({ delay: 50 });
    await page.waitForSelector('.avr-mic[data-phase=recording]');
    await form.getByRole('button', { name: 'Cancel' }).click();
    await idle();
    await page.waitForTimeout(1500);
    assert.equal(await draft.inputValue(), '');
    assert.equal(await form.getByRole('button', { name: 'Retry transcription' }).isVisible(), false);
  });
  await step('a silent recording is reported and not transcribed', async () => {
    await box.hear('should never appear');
    await page.evaluate(() => { window.__silent = true; });
    await hold(nameMic, 1500);
    await expectText(note, /No sound was picked up/);
    assert.equal(await draft.inputValue(), '');
    await page.evaluate(() => { window.__silent = false; });
  });
  if (label === 'desktop') await step('a 45 second recording uploads in pieces and transcribes', async () => {
    await box.hear('long recording received');
    await draft.fill('');
    await hold(nameMic, 45_000);
    await expectText(draft, /long recording received/);
  });
  if (label === 'phone') {
    const finger = await context.newCDPSession(page);
    await step('a real finger press-and-hold records and releases to review', async () => {
      await openRoom();
      await box.hear('held with a finger');
      await draft.fill('');
      await nameMic.scrollIntoViewIfNeeded();
      const area = await nameMic.boundingBox();
      const point = { x: area.x + area.width / 2, y: area.y + area.height / 2 };
      await finger.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await page.waitForSelector('.avr-mic[data-phase=recording]');
      await page.waitForTimeout(2500);
      await finger.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expectText(draft, /held with a finger/);
    });
    await step('swiping across a microphone scrolls the page without recording', async () => {
      await openRoom();
      const mic = card('Operations').locator('.avr-mic');
      await mic.scrollIntoViewIfNeeded();
      await page.evaluate(() => { document.querySelector('main.content').scrollTop = 0; });
      const area = await mic.boundingBox();
      const x = area.x + 10;
      const y = area.y + area.height / 2;
      await finger.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (let move = 1; move <= 12; move++) {
        await finger.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - move * 18 }] });
        await page.waitForTimeout(16);
      }
      await finger.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(1500);
      assert.ok(await page.evaluate(() => document.querySelector('main.content').scrollTop > 20), 'page did not scroll');
      assert.equal(await page.locator('.agent-voice-room .avr-mic:not([data-phase=idle])').count(), 0, 'a recording was left running');
    });
  }
  await step('Session details expands; Open chat opens the conversation', async () => {
    await openRoom();
    await card('Operations').locator('summary').click();
    await card('Operations').getByRole('button', { name: 'Open chat' }).click();
    await page.getByText('Stand-in reply: message received.').first().waitFor();
    await shot('06-open-chat');
  });
  await step('the form Open chat button works for the selected agent', async () => {
    await openRoom();
    await recipient.selectOption('ops');
    await form.getByRole('button', { name: 'Open chat' }).click();
    await page.getByText('Stand-in reply: message received.').first().waitFor();
  });
  await step('Full session navigates away; the draft and sessions survive coming back', async () => {
    await openRoom();
    await recipient.selectOption('research');
    await draft.fill('unsent draft to keep');
    const disclosure = card('Operations').locator('details');
    if (!(await disclosure.getAttribute('open') === '')) await disclosure.locator('summary').click();
    await disclosure.getByRole('button', { name: 'Full session' }).click();
    await page.waitForURL(url => url.pathname.startsWith('/chat'));
    await openRoom();
    assert.equal(await draft.inputValue(), 'unsent draft to keep');
    assert.equal(await recipient.inputValue(), 'research');
    assert.notEqual(await card('Operations').locator('.avr-agent-heading output').textContent(), 'No room session');
  });
  await step('Refresh reloads agents and status', async () => {
    await room.getByRole('button', { name: 'Refresh agents' }).click();
    await expectText(note, /refreshed/);
  });
  await step('a deleted session is forgotten instead of reused', async () => {
    const key = await page.evaluate(() => JSON.parse(localStorage.getItem('agent-voice-room:sessions')).deskbuddy);
    assert.ok(key);
    await box.run(['gateway', 'call', 'sessions.delete', '--url', box.url.replace('http', 'ws'), '--token', box.token, '--params', JSON.stringify({ key })]);
    await openRoom();
    await expectText(card('DeskBuddy').locator('.avr-agent-heading output'), /No room session/);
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
}
if (results.some(line => line.startsWith('FAIL'))) process.exitCode = 1;
