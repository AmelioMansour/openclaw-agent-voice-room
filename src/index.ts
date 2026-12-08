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
        const result = await api.runtime.mediaUnderstanding
          .transcribeAudioFile({ filePath, mime: mime.split(';')[0], cfg: api.runtime.config.current({ clone: true }) })
          .catch((error: unknown) => {
            // Provider errors can carry local paths and command lines: log them, show a short message.
            api.logger.warn(`agent-voice-room: transcription failed: ${String(error).slice(0, 500)}`);
            throw new Error('Your Gateway’s transcription provider returned an error. Retry, or check the Gateway logs.');
          });
        const text = (result.text ?? '').trim();
        const outcome = result.decision?.outcome;
        // Provider failures throw. These outcomes return quietly and would otherwise look like silence.
        if (!text && (outcome === 'disabled' || outcome === 'scope-deny')) throw new Error('Audio transcription is turned off on this Gateway (tools.media.audio).');
        if (!text && outcome === 'skipped' && !result.decision?.attachments.some(item => item.attempts.length)) throw new Error('No audio transcription provider is available on this Gateway.');
        return text.slice(0, MAX_TEXT);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
    return { transcribe: (input) => receive(input) };
  },
});
