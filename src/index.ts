import { defineFeatureContract } from 'openclaw/plugin-sdk/feature-contract';
import { defineFeaturePlugin } from 'openclaw/plugin-sdk/feature-plugin';
import { PAGE } from './routing.js';

export default defineFeaturePlugin({
  contract: defineFeatureContract({ pluginId: PAGE, operations: {}, events: {} }),
  name: 'Agent Voice Room',
  description: 'Push-to-talk and name routing in the OpenClaw Control UI.',
  setup: () => ({}),
});
