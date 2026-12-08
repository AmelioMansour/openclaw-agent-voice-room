# Agent Voice Room

An MIT-licensed native OpenClaw Control UI page for talking to your configured agents, one turn at a time. Built against OpenClaw `2026.12.4` and Node `24.23.0`.

## Install from source

```sh
npm ci
npm run build
npm test
npm run validate
openclaw plugins install .
```

Review and enable the plugin if prompted. In the Control UI served by your Gateway (HTTPS or trusted loopback), open **Agent Voice Room** in Pages or the sidebar. This is native plugin code: it runs with your signed-in Control UI permissions. No separate server, API key, or core patch is required.

## Use

1. Enable the microphone checkbox, then grant browser permission when prompted. Use a browser with Web Speech recognition support. The browser may send audio to its speech service; this plugin does not record audio files or send microphone audio to OpenClaw.
2. Hold an agent's **Hold to talk** button, or hold **Hold to say a name** and say “Hey [agent name], [request]”. Space or Enter works when a microphone button has focus. Release to transcribe. You can type instead.
3. Review the recipient and the transcript. Nothing goes to an agent until you press **Send message**. A missing or ambiguous name requires manual selection. **Open chat** opens an empty chat without sending.
4. The room creates a normal visible session for the chosen agent on first open/send and reuses it while the page remains mounted. Previous chats stay in OpenClaw's session list after leaving. Replies appear in the built-in conversation dock when available; otherwise, the room opens standard chat. Agent cards reflect observed session activity, not estimated completion percentages.

## Implementation and limits

`src/control-ui.ts` registers the native page and navigation, reads the authenticated agent roster, and uses the host's session and dock APIs. Sending uses authenticated `chat.send` with an idempotency key. An unconfirmed submission leaves the draft in place, and an unchanged manual retry reuses that key. `src/routing.ts` uses exact leading name or ID matching (longest unique match). Native UI SDK APIs are experimental; no other host versions are claimed compatible.

Version 0.1 is voice-to-chat, not a full-duplex group call: no always-on listening, simultaneous agents speaking, voice playback, or custom decision/approval cards. A next step is typed, session-scoped decision cards that render a fixed set of choices, never model-authored HTML or implicit approvals.

`npm test` exercises the built browser bundle with a simulated microphone and Gateway. For a manual smoke test, enable the plugin on a test Gateway, open the page with a compatible browser, try both mic modes and the typed fallback, then verify the new session is owned by the intended agent and its reply appears in the dock.

See the OpenClaw **Feature plugins** documentation at `docs.openclaw.ai/plugins/feature-plugins` for the public page, session, and dock contracts.
