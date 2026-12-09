// A disposable OpenClaw Gateway for end-to-end checks: own state, config, port, and agents.
// The model and the speech-to-text engine are local stand-ins, so no credentials or channels are involved.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

const cli = join(process.env.APPDATA, 'npm', 'node_modules', 'openclaw', 'openclaw.mjs');

export async function startSandbox(artifact, { port = 19911, modelDelayMs = 2500 } = {}) {
  const root = join(tmpdir(), `avr-sandbox-${port}`);
  await rm(root, { recursive: true, force: true });
  await mkdir(join(root, 'workspace'), { recursive: true });
  const heard = join(root, 'heard.txt');
  await writeFile(heard, 'Hey Desk Buddy, check the weekly numbers.');
  // Stand-in speech-to-text: insists on real WAV input, then prints whatever the test queued.
  const stt = join(root, 'stt.mjs');
  await writeFile(stt, `import { readFileSync } from 'node:fs';
const audio = readFileSync(process.argv[2]);
if (audio.subarray(0, 4).toString() !== 'RIFF' || audio.length < 4000) { console.error('not a usable WAV'); process.exit(1); }
const text = readFileSync(${JSON.stringify(heard)}, 'utf8');
if (text === 'FAIL') { console.error('stand-in provider failure'); process.exit(1); }
console.log(text);
`);

  const prompts = [];
  const notes = [];
  const speech = [];
  let voicesOn = false;
  // A short tone as a WAV file.
  const tone = (() => {
    const rate = 22050;
    const samples = Math.round(rate * 1.2);
    const wav = Buffer.alloc(44 + samples * 2);
    wav.write('RIFF', 0); wav.writeUInt32LE(36 + samples * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
    for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(Math.sin(i / 12) * 6000), 44 + i * 2);
    return wav;
  })();
  const model = createServer((request, response) => {
    let body = '';
    request.on('data', part => { body += part; });
    request.on('end', () => {
      if (request.url.startsWith('/v1/voices')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ voices: voicesOn ? ['A', 'B', 'C'].map(letter => ({ voice_id: `standinVoice${letter.repeat(8)}`, name: `Voice ${letter}` })) : [] }));
        return;
      }
      if (request.url.startsWith('/v1/text-to-speech/')) {
        speech.push({ voiceId: request.url.split('/')[3].split('?')[0], text: JSON.parse(body).text });
        response.writeHead(200, { 'content-type': 'audio/wav' });
        response.end(tone);
        return;
      }
      const input = JSON.parse(body || '{}');
      // OpenClaw can append runtime-context turns, so keep every user turn of the request.
      prompts.push(JSON.stringify((input.messages ?? []).filter(message => message.role === 'user').map(message => message.content)));
      // Obeys the room's note like a real model would, so the test can see whether it arrived.
      const noted = String(prompts.at(-1)).includes('(Voice room: end your reply');
      if (noted) notes.push(String(prompts.at(-1)));
      const long = String(prompts.at(-1)).includes('long report');
      const answer = long ? `## Report\n\n${'Every line of this detailed report matters a great deal to somebody. '.repeat(12)}` : 'Stand-in reply: message received.';
      const reply = long && noted ? `${answer}\n\nSpoken: the report is ready for you.` : answer;
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
        const base = { id: 'x', object: 'chat.completion.chunk', created: 0, model: 'echo' };
        send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] });
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
        response.end('data: [DONE]\n\n');
      }, modelDelayMs);
    });
  });
  await new Promise(resolve => model.listen(port + 1, '127.0.0.1', resolve));

  const token = randomUUID();
  const config = {
    gateway: { mode: 'local', port, bind: 'loopback', auth: { mode: 'token', token } },
    agents: {
      ownership: 'explicit',
      defaults: { model: { primary: 'stub/echo' }, workspace: join(root, 'workspace'), skipBootstrap: true },
      entries: { ops: { name: 'Operations' }, research: { name: 'Research' }, deskbuddy: { name: 'DeskBuddy' } },
    },
    models: { providers: { stub: { baseUrl: `http://127.0.0.1:${port + 1}/v1`, apiKey: 'stand-in', api: 'openai-completions', models: [{ id: 'echo', name: 'Echo', contextWindow: 128000, maxTokens: 4096 }] } } },
    talk: { provider: 'elevenlabs', providers: { elevenlabs: { apiKey: 'stand-in', baseUrl: `http://127.0.0.1:${port + 1}` } } },
    tools: { media: { models: [{ type: 'cli', command: process.execPath, args: [stt, '{{MediaPath}}'], capabilities: ['audio'] }] } },
  };
  const configPath = join(root, 'openclaw.json');
  await writeFile(configPath, JSON.stringify(config, null, 2));

  // Drop everything that would tie a child process to the real Gateway or its service.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('OPENCLAW_')));
  Object.assign(env, { OPENCLAW_STATE_DIR: root, OPENCLAW_CONFIG_PATH: configPath });
  const run = args => promisify(execFile)(process.execPath, [cli, ...args], { env, cwd: root });
  await run(['config', 'validate']);
  // Confirms the local-archive prompt for our own build; this only touches the disposable state above.
  await run(['plugins', 'install', artifact, '--force', '--accept-capabilities']);

  let log = '';
  const gateway = spawn(process.execPath, [cli, 'gateway', 'run', '--port', String(port)], { env, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  gateway.stdout.on('data', part => { log += part; });
  gateway.stderr.on('data', part => { log += part; });
  const stop = async () => {
    if (gateway.exitCode === null) {
      const exited = new Promise(resolve => gateway.once('exit', resolve));
      gateway.kill();
      await exited;
    }
    model.closeAllConnections();
    await new Promise(resolve => model.close(resolve));
  };
  const url = `http://127.0.0.1:${port}/`;
  for (let attempt = 0; ; attempt++) {
    try { if ((await fetch(url)).ok) break; } catch { /* not listening yet */ }
    if (gateway.exitCode !== null || attempt > 120) { await stop(); throw new Error(`Sandbox Gateway did not start:\n${log.slice(-4000)}`); }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  return { url, token, root, prompts, notes, speech, studio: on => { voicesOn = on; }, run, stop, hear: text => writeFile(heard, text), log: () => log };
}
