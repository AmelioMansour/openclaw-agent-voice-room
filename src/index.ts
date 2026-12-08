import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineFeaturePlugin } from 'openclaw/plugin-sdk/feature-plugin';
import { contract } from './contract.js';
import { MAX_TEXT } from './routing.js';
import { createUploads } from './uploads.js';

const extension = (mime: string) => (/mp4|m4a|aac/.test(mime) ? 'm4a' : mime.includes('ogg') ? 'ogg' : mime.includes('wav') ? 'wav' : 'webm');

export default defineFeaturePlugin({
  contract,
  name: 'Agent Voice Room',
  description: 'Push-to-talk and name routing in the OpenClaw Control UI.',
  setup: (api) => {
    const receive = createUploads(async (audio, mime) => {
      const dir = await mkdtemp(join(tmpdir(), 'agent-voice-room-'));
      try {
        const filePath = join(dir, `speech.${extension(mime)}`);
        await writeFile(filePath, audio);
        const result = await api.runtime.mediaUnderstanding.transcribeAudioFile({ filePath, mime: mime.split(';')[0], cfg: api.config });
        if (!result.text && result.decision && result.decision.outcome !== 'success') {
          api.logger.warn(`agent-voice-room: transcription returned no text (${result.decision.outcome})`);
        }
        return (result.text ?? '').trim().slice(0, MAX_TEXT);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
    return { transcribe: (input) => receive(input) };
  },
});
