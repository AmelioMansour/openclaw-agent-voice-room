// Opt-in live check (spends real transcription calls): synthesized speech through this machine's
// configured OpenClaw audio provider, then the room's name routing on what it actually returns.
// Usage (Windows): node test/live/routing.live.mjs <empty-work-dir>
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { nameHint, route } from '../../dist/routing.js';

const run = promisify(execFile);
const dir = resolve(process.argv[2]);
const cli = join(process.env.APPDATA, 'npm', 'node_modules', 'openclaw', 'openclaw.mjs');
const team = ['Furniture Store', 'Furniture Site', 'Furniture Ads', 'Furniture Quo', 'Furniture Social Media'].map(name => ({ id: name.toLowerCase().replaceAll(' ', '-'), name }));
const cases = [
  ['Ads, write three headlines. Site, check the checkout page.', ['furniture-ads', 'furniture-site']],
  ['Hey Ads and Site, give me a status update.', ['furniture-ads', 'furniture-site']],
  ['Everyone, tell me what you are working on.', team.map(agent => agent.id)],
  ['Social media, post a teaser for Friday. Store, count the sofas.', ['furniture-social-media', 'furniture-store']],
  ['Can you update the opening hours in the store listing?', []],
];

await mkdir(dir, { recursive: true });
let failed = 0;
for (const [index, [spoken, expected]] of cases.entries()) {
  const wav = join(dir, `case-${index}.wav`);
  const script = join(dir, `case-${index}.ps1`);
  await writeFile(script, `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile('${wav.replaceAll("'", "''")}'); $s.Speak('${spoken.replaceAll("'", "''")}'); $s.Dispose()`);
  await run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script]);
  const { stdout } = await run(process.execPath, [cli, 'infer', 'audio', 'transcribe', '--file', wav, '--prompt', nameHint(team.map(agent => agent.name)), '--json']);
  const heard = JSON.parse(stdout.slice(stdout.indexOf('\n{') + 1)).outputs[0].text;
  const parts = route(heard, team);
  const ok = JSON.stringify(parts.map(part => part.agentId).sort()) === JSON.stringify([...expected].sort());
  failed += ok ? 0 : 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} heard: ${heard}\n     ${parts.map(part => `${part.agentId} <- ${part.text}`).join(' | ') || '(nobody named: asks who)'}`);
}
if (failed) process.exitCode = 1;
