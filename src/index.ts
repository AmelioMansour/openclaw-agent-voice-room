import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineFeaturePlugin } from 'openclaw/plugin-sdk/feature-plugin';
import { contract } from './contract.js';
import { echoesHint, MAX_TEXT, nameHint } from './routing.js';
import { createUploads } from './uploads.js';

const extension = (mime: string) => (/mp4|m4a|aac/.test(mime) ? 'm4a' : mime.includes('ogg') ? 'ogg' : mime.includes('wav') ? 'wav' : 'webm');

export default defineFeaturePlugin({
  contract,
  name: 'Agent Voice Room',
  description: 'Talk to a room of your OpenClaw agents from the Control UI.',
  setup: (api) => {
    const receive = createUploads(async (audio, mime, names) => {
      const hint = nameHint(names);
      const dir = await mkdtemp(join(tmpdir(), 'agent-voice-room-'));
      try {
        const filePath = join(dir, `speech.${extension(mime)}`);
        await writeFile(filePath, audio);
        const result = await api.runtime.mediaUnderstanding
          .transcribeAudioFile({ filePath, mime: mime.split(';')[0], cfg: api.runtime.config.current({ clone: true }), ...(hint ? { prompt: hint } : {}) })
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
        return echoesHint(text, hint) ? '' : text.slice(0, MAX_TEXT);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
    return {
      transcribe: (input) => receive(input),
      voices: async () => {
        const cfg = api.runtime.config.current({ clone: true });
        const provider = cfg.talk?.provider?.trim() ?? '';
        if (!provider) return { provider: '', voices: [] };
        const options = (cfg.talk?.providers?.[provider] ?? {}) as { apiKey?: unknown; baseUrl?: unknown };
        const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
        try {
          const found = await api.runtime.tts.listVoices({ provider, cfg, apiKey: text(options.apiKey), baseUrl: text(options.baseUrl) });
          return { provider, voices: found.slice(0, 60).map(voice => ({ id: voice.id.slice(0, 120), name: (voice.name ?? voice.id).slice(0, 120) })) };
        } catch (error) {
          api.logger.warn(`agent-voice-room: could not list ${provider} voices: ${String(error).slice(0, 300)}`);
          return { provider, voices: [] };
        }
      },
    };
  },
});
