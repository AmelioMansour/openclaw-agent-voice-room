# Agent Voice Room

An MIT-licensed OpenClaw plugin that turns the Control UI into a call with your agents. Built against OpenClaw `2026.12.4` and Node `24`. It uses only public plugin SDK surfaces: no separate server, API key, core patch, or extra plugin permissions.

## Install from source

```sh
npm ci
npm run build
npm test
npm run validate
openclaw plugins install .
```

Open **Agent Voice Room** from the sidebar or Pages menu of your Gateway's Control UI over HTTPS or localhost. Native plugin code runs with your signed-in permissions.

## Use

- **Edit room** picks who is in the call (search, select all, clear). The room is remembered in this browser. Named, saved rooms are not built yet.
- **Join call** opens the microphone. Talk normally; a pause ends each instruction. **Mute**, **Leave**.
- **Address agents** by name ("Ads, write headlines. Site, check checkout." gives each only its part), several at once ("Ads and Site, …"), "everyone", or "everyone except Ads". A word only one room member has ("Ads" for "Furniture Ads") works at the start of a sentence. Saying only names selects them.
- **Tap** tiles to select who receives speech without a name. If nobody is named or selected, the room asks who should get it, with **Select all**.
- Messages send themselves after 3 seconds. **Undo**, **Send now**, or say "cancel that".
- **Hold a tile** to talk to just that agent; it turns red, and releasing sends immediately. Works with or without joining the call.
- **Voice on**: agents answer aloud one at a time and wait while you are talking or deciding. If your Gateway has a Talk speech provider (`talk.provider`, for example ElevenLabs), each agent gets its own voice from it; otherwise your device's voices are used. Spoken lines are then sent to that provider, which may bill for them. **Skip** stops the current speaker. The microphone ignores their speech, so you cannot interrupt by voice.
- On wider screens, tiles are square and show the whole reply, scrollable.
- **Chat** opens the full conversation. **Type** sends text with the same name routing.

## What gets sent where

- Audio is converted to WAV in the browser, uploaded to your Gateway in chunks, transcribed by its configured audio provider (which may be a paid hosted service), and deleted. The names of agents in the room are sent as a spelling hint.
- With **Voice on**, each message carries a visible one-line note asking the agent to end with `Spoken: …`. Only that line is read aloud; without it, only the opening of the reply is. Doing this invisibly would require giving the plugin read access to conversations.
- The call ends when you switch away from the page, or after five quiet minutes.

## Limits

One browser tab, foreground only: phones need the page open and the screen on. Replies arrive when each agent finishes, not as live full-duplex conversation, and agents do not hear each other. Approvals still happen in chat. Microphone and speaker behaviour differ between browsers.

## Tests

`npm test` covers routing, voice detection, the room in jsdom, and layout in Chromium and WebKit. Opt-in checks:

- `node test/live/gateway.live.mjs <artifact.tgz> <speech.wav> <screenshot-dir>` walks the room inside the real Control UI on a disposable Gateway with stand-in model and speech services.
- `node test/live/routing.live.mjs <work-dir>` sends synthesized speech through your real transcription provider and checks who it routes to (Windows).
