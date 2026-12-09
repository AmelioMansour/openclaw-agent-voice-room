import assert from 'node:assert/strict';
import test from 'node:test';
import { createSegmenter } from '../dist/audio.js';
import { findReply } from '../dist/replies.js';
import { echoesHint, nameHint, route } from '../dist/routing.js';
import { opening, readable, speakable, toSpoken } from '../dist/spoken.js';
import { createUploads } from '../dist/uploads.js';

const team = [
  { id: 'discord-furniture-store', name: 'Furniture Store' },
  { id: 'discord-furniture-site', name: 'Furniture Site' },
  { id: 'discord-furniture-ads', name: 'Furniture Ads' },
  { id: 'bot-123', name: 'Furniture Social Media' },
  { id: 'discord-deskbuddy', name: 'DeskBuddy' },
];
const [store, site, ads, social, desk] = team.map(agent => agent.id);
const got = text => Object.fromEntries(route(text, team).map(part => [part.agentId, part.text]));

test('each named agent receives only its own instruction', () => {
  assert.deepEqual(got('Ads, write three headlines. Site, check the checkout page.'), { [ads]: 'write three headlines.', [site]: 'check the checkout page.' });
  assert.deepEqual(got('Ads write headlines, and then Site, check checkout'), { [ads]: 'write headlines', [site]: 'check checkout' });
  assert.deepEqual(got('We launch Friday. Store, count stock. Social media, post a teaser.'), { [store]: 'We launch Friday. count stock.', [social]: 'We launch Friday. post a teaser.' });
});

test('lists, everyone, greetings, spacing, and a trailing name', () => {
  assert.deepEqual(got('Hey Ads and Site, give me a status.'), { [ads]: 'give me a status.', [site]: 'give me a status.' });
  assert.deepEqual(got('Store, Site and Ads, sync up'), { [store]: 'sync up', [site]: 'sync up', [ads]: 'sync up' });
  assert.equal(Object.keys(got('Everyone, what are you working on?')).length, 5);
  assert.equal(Object.keys(got('All of you, stop for today')).length, 5);
  assert.deepEqual(Object.keys(got('Everyone except Ads, pause your work')).sort(), [store, site, social, desk].sort());
  assert.deepEqual(Object.keys(got('Everyone but the Site and the Store, report in')).sort(), [ads, social, desk].sort());
  assert.deepEqual(Object.keys(got('Everyone but Site and Store, report in')).sort(), [ads, social, desk].sort());
  assert.deepEqual(got('Okay Desk Buddy remind me at five'), { [desk]: 'remind me at five' });
  assert.deepEqual(got('Check the weekly totals, Site.'), { [site]: 'Check the weekly totals' });
  assert.deepEqual(got('I need Furniture Ads to redo the banner'), { [ads]: 'I need Furniture Ads to redo the banner' });
});

test('ordinary words do not address anyone, and a bare name only selects', () => {
  assert.deepEqual(got('Please update the opening hours in the store'), {});
  assert.deepEqual(got('Furniture, update the prices'), {});
  assert.deepEqual(got('What did the ads cost last week?'), {});
  assert.deepEqual(got('Send everyone an email about the sale'), {});
  assert.deepEqual(got('Ads.'), { [ads]: '' });
  assert.deepEqual(got('Ads and Site'), { [ads]: '', [site]: '' });
});

test('the transcriber is told the room’s names, and an echoed hint is discarded', () => {
  const hint = nameHint(['Furniture Ads', 'Furniture Site', 'Desk"Buddy\n']);
  assert.equal(hint, 'Names that may be spoken: Furniture Ads, Furniture Site, Desk Buddy, Ads, Site, Buddy, everyone.');
  assert.equal(nameHint([]), undefined);
  assert.equal(echoesHint('Furniture Ads, Furniture Site, Desk Buddy.', hint), true);
  assert.equal(echoesHint('Furniture Ads.', hint), false, 'a name on its own is real speech');
  assert.equal(echoesHint('Ads and Site, give me an update', hint), false);
});

test('spoken text drops markdown and stays short', () => {
  const reply = '## Done\n- **Checkout** is fixed, see [the PR](https://x.test/1)\n```js\nsecret()\n```\n| a | b |\n🎉 Ship it?';
  assert.equal(speakable(reply), 'Done Checkout is fixed, see the PR Ship it?');
  const long = opening(`${'This sentence is long enough to matter here. '.repeat(20)}`);
  assert.ok(long.length < 200 && long.endsWith('The rest is in the chat.'), long);
});

test('the agent’s own spoken line wins; otherwise only the opening is read', () => {
  assert.equal(toSpoken('Long details here.\n\n**Spoken:** I fixed checkout; approve the deploy.'), 'I fixed checkout; approve the deploy.');
  assert.equal(toSpoken('Spoken: first\nmore\nSpoken: last one wins'), 'last one wins');
  assert.equal(toSpoken('All good.'), 'All good.');
  assert.ok(toSpoken('Word after word keeps coming without any end in sight here. '.repeat(30)).length < 200);
  assert.equal(toSpoken('\`\`\`\ncode only\n\`\`\`'), 'Done. Details are in the chat.');
});

test('a tile shows the whole reply as readable text', () => {
  assert.equal(readable('## Done\n\n- **Checkout** fixed, see [the PR](https://x.test)\n- Two left\n\nSpoken: checkout is fixed.'), 'Done\n\n• Checkout fixed, see the PR\n• Two left');
  assert.ok(readable('x'.repeat(9000)).endsWith('Open the chat for the rest.'));
});

test('pauses cut speech into utterances; clicks and silence are ignored', () => {
  const segmenter = createSegmenter();
  const frame = level => Float32Array.from({ length: 1365 }, (_, i) => (i % 2 ? level : -level));
  const feed = (level, count) => { const out = []; for (let i = 0; i < count; i++) { const done = segmenter.push(frame(level)); if (done) out.push(done); } return out; };
  assert.equal(feed(0.001, 60).length, 0);
  assert.equal(feed(0.2, 1).length + feed(0.001, 30).length, 0, 'a single click is not speech');
  assert.equal(feed(0.2, 2).length + feed(0.001, 30).length, 0, 'too short to be speech');
  assert.equal(feed(0.2, 20).length, 0);
  assert.equal(segmenter.speaking, true);
  assert.equal(feed(0.001, 8).length, 0, 'a breath does not end the utterance');
  assert.equal(feed(0.2, 10).length, 0);
  const [utterance] = feed(0.001, 20);
  assert.ok(utterance.length / 16000 > 3, 'keeps the whole sentence');
  assert.equal(segmenter.speaking, false);
});

test('the reply is the answer to this message, not an older one', () => {
  const history = { messages: [
    { role: 'user', timestamp: 10, content: 'old question' }, { role: 'assistant', timestamp: 11, content: 'old answer' },
    { role: 'user', timestamp: 20, content: [{ type: 'text', text: '[Tue] new   question' }] },
    { role: 'assistant', timestamp: 21, content: [{ type: 'thinking' }, { type: 'text', text: 'new answer' }] },
    { role: 'assistant', timestamp: 22, content: [{ type: 'toolcall' }] },
  ] };
  assert.equal(findReply(history, 'new question', 11, false), 'new answer');
  assert.equal(findReply(history, 'queued, not there yet', 11, false), undefined);
  assert.equal(findReply({ messages: history.messages.slice(0, 2) }, 'new question', 11, true), undefined);
});

test('chunked uploads reassemble in order, reject mismatches, and expire', async () => {
  let time = 0, heard;
  const receive = createUploads(async audio => { heard = audio.toString(); return 'ok'; }, () => time);
  const data = Buffer.from('hello voice').toString('base64');
  const part = (index, uploadId = 'upload-01') => ({ uploadId, index, total: 2, mime: 'audio/wav', data: index ? data.slice(8) : data.slice(0, 8) });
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
