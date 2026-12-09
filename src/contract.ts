import { defineFeatureContract } from 'openclaw/plugin-sdk/feature-contract';
import { Type } from 'typebox';
import { CHUNK_CHARS, MAX_CHUNKS, MAX_TEXT, PAGE } from './routing.js';

export const contract = defineFeatureContract({
  pluginId: PAGE,
  events: {},
  operations: {
    voices: {
      kind: 'query',
      description: 'List the voices of the Gateway speech provider, so each agent can have its own.',
      input: Type.Object({}, { additionalProperties: false }),
      output: Type.Object({
        provider: Type.String({ maxLength: 60 }),
        voices: Type.Array(Type.Object({ id: Type.String({ maxLength: 120 }), name: Type.String({ maxLength: 120 }) }), { maxItems: 60 }),
      }, { additionalProperties: false }),
    },
    transcribe: {
      kind: 'action',
      description: 'Transcribe one recorded utterance. Audio arrives in ordered base64 chunks.',
      input: Type.Object({
        uploadId: Type.String({ minLength: 8, maxLength: 64 }),
        index: Type.Integer({ minimum: 0, maximum: MAX_CHUNKS - 1 }),
        total: Type.Integer({ minimum: 1, maximum: MAX_CHUNKS }),
        mime: Type.String({ pattern: '^audio/', maxLength: 100 }),
        data: Type.String({ minLength: 1, maxLength: CHUNK_CHARS }),
        names: Type.Optional(Type.Array(Type.String({ maxLength: 120 }), { maxItems: 100 })),
      }, { additionalProperties: false }),
      output: Type.Object({ done: Type.Boolean(), text: Type.String({ maxLength: MAX_TEXT }) }, { additionalProperties: false }),
    },
  },
});
