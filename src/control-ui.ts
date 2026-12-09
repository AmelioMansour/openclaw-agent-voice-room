import { defineControlUiPlugin, type ControlUiHost, type ControlUiSession } from 'openclaw/plugin-sdk/control-ui';
import { createFeatureClient, type FeatureClientContract } from 'openclaw/plugin-sdk/feature-contract';
import type { contract } from './contract.js';
import { createSegmenter, join, openMicrophone, RATE } from './audio.js';
import { button, node, relabel } from './dom.js';
import { canRecord, describeMicError, encodeWav, startRecording, toBase64, toUploadable, type Capture } from './recorder.js';
import { latestStamp, watchReply, type Reply } from './replies.js';
import { CHUNK_CHARS, MAX_CHUNKS, MAX_TEXT, PAGE, route, titleFor, type Agent, type Part } from './routing.js';
import { readable, ROOM_NOTE, toSpoken } from './spoken.js';
import { createVoice } from './voice.js';
import './control-ui.css';

const client = { pluginId: PAGE, operations: { transcribe: { kind: 'action' }, voices: { kind: 'query' } } } satisfies FeatureClientContract<typeof contract>;
const STORE = { sessions: 'agent-voice-room:sessions', members: 'agent-voice-room:members', voice: 'agent-voice-room:voice', picks: 'agent-voice-room:voices' };
const HOLD_DELAY_MS = 250;
const MIN_HOLD_MS = 500;
const SCROLL_PX = 10;
const UNDO_SECONDS = 3;
const IDLE_LEAVE_MS = 5 * 60_000;
const ECHO_TAIL_MS = 700;
const TRANSCRIBE_TIMEOUT_MS = 90_000;
const CANCEL_WORDS = /^\W*(undo|cancel( that)?|never ?mind|scratch that)\W*$/i;

type Tile = {
  el: HTMLElement; face: HTMLButtonElement; state: HTMLElement; caption: HTMLElement; reply: HTMLElement;
  progress: HTMLElement; chat: HTMLButtonElement; retry: HTMLButtonElement;
};
type Work = { phase: 'idle' | 'sending' | 'working' | 'replied' | 'failed'; caption: string; full?: string; stop?: () => void; failed?: { text: string; message: string; idempotencyKey: string } };
type Hold = { agentId: string; phase: 'waiting' | 'starting' | 'recording'; timer: number; startedAt: number; x: number; y: number; frames?: Float32Array[]; capture?: Capture };

const read = <T>(key: string, fallback: T): T => {
  try { return (JSON.parse(window.localStorage.getItem(key) ?? 'null') as T) ?? fallback; } catch { return fallback; }
};
const write = (key: string, value: unknown) => {
  try { window.localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage is optional */ }
};
const list = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

function mountRoom(container: HTMLElement, host: ControlUiHost, signal: AbortSignal) {
  const feature = createFeatureClient<typeof contract>(client, host);
  const supported = canRecord();
  let disposed = false;
  const alive = () => !disposed && !signal.aborted;

  const stored = read<unknown>(STORE.members, []);
  let members: string[] = Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
  const keys = new Map<string, string>(Object.entries(read<Record<string, string>>(STORE.sessions, {})).filter(([, key]) => typeof key === 'string'));
  const remember = () => write(STORE.sessions, Object.fromEntries(keys));
  const selected = new Set<string>();
  const work = new Map<string, Work>();
  const tiles = new Map<string, Tile>();
  const creating = new Map<string, Promise<string>>();
  let sessions: readonly ControlUiSession[] = [];
  let voiceOn = read<boolean>(STORE.voice, true) !== false;
  let speakingId: string | null = null;
  let waiting: readonly string[] = [];
  let hold: Hold | undefined;
  let transcribing = 0;
  let queue: Promise<void> = Promise.resolve();
  let rosterSignature = '';

  const agentFor = (id: string): Agent | undefined => host.agents.rows.find(agent => agent.id === id);
  const roomAgents = () => members.map(agentFor).filter((agent): agent is Agent => Boolean(agent));
  const nameOf = (id: string) => { const agent = agentFor(id); return agent ? titleFor(agent) : id; };
  const workFor = (id: string) => {
    let item = work.get(id);
    if (!item) work.set(id, item = { phase: 'idle', caption: '' });
    return item;
  };

  // Layout
  const frame = node('div', undefined, 'avr-frame');
  const root = node('section', undefined, 'agent-voice-room');
  const header = node('header', undefined, 'avr-heading');
  const title = node('h1', 'Voice Room');
  const edit = button('Edit room', 'people');
  header.append(title, edit);
  const stage = node('div', undefined, 'avr-stage');
  const empty = node('div', undefined, 'avr-empty');
  const add = button('Add agents', 'people', 'avr-primary');
  empty.append(node('p', 'Your room is empty. Choose who joins the call.'), add);
  const tray = node('div', undefined, 'avr-tray');
  const dock = node('div', undefined, 'avr-dock');
  const note = node('output', undefined, 'avr-note');
  note.setAttribute('aria-live', 'polite');
  const typing = node('form', undefined, 'avr-typing');
  typing.hidden = true;
  const input = Object.assign(node('input'), { type: 'text', maxLength: MAX_TEXT, placeholder: 'Ads, write three headlines…' });
  input.setAttribute('aria-label', 'Type to the room');
  typing.append(input, Object.assign(button('Send', undefined, 'avr-primary'), { type: 'submit' }));
  const controls = node('div', undefined, 'avr-controls');
  const join_ = button('Join call', 'phone', 'avr-primary');
  const mute = button('Mute', 'mic');
  const leave = button('Leave', 'leave');
  const speaker = button('Voice on', 'speaker');
  const stopSpeech = button('Skip', 'stop');
  const type = button('Type', 'keyboard');
  controls.append(join_, mute, leave, stopSpeech, speaker, type);
  dock.append(tray, note, typing, controls);
  const hint = node('p', 'Say a name or “everyone”, tap to pick, or hold to talk. Your Gateway’s provider transcribes the audio.', 'avr-hint');
  root.append(header, hint, empty, stage, dock);
  frame.append(root);
  container.append(frame);

  const say = (text: string) => { if (alive()) note.textContent = text; };
  const request = <T>(method: string, params?: Record<string, unknown>) => host.request<T>(method, params);

  // Spoken replies
  let quietUntil = 0;
  let studio: readonly { id: string }[] = [];
  const loadVoices = () => feature.invoke('voices', {}).then(result => { studio = result.voices; }, () => { /* device voices */ });
  /** Every agent keeps one voice, and agents in the room get different ones while there are enough. */
  const voiceFor = (agentId: string) => {
    const picks = read<Record<string, string>>(STORE.picks, {});
    const ids = studio.map(item => item.id);
    if (!ids.includes(picks[agentId] ?? '')) {
      const taken = new Set(members.filter(id => id !== agentId).map(id => picks[id]));
      picks[agentId] = ids.find(id => !taken.has(id)) ?? ids[Math.max(0, members.indexOf(agentId)) % ids.length]!;
      write(STORE.picks, picks);
    }
    return picks[agentId]!;
  };
  const synthesize = (line: { agentId: string; text: string }) => (studio.length
    ? host.request<{ audioBase64: string }>('talk.speak', { text: line.text, voiceId: voiceFor(line.agentId) })
      .then(result => Uint8Array.from(atob(result.audioBase64), char => char.charCodeAt(0)).buffer)
    : null);
  const voice = createVoice((speaking, queued) => {
    if (speakingId && !speaking) quietUntil = Date.now() + ECHO_TAIL_MS;
    speakingId = speaking;
    waiting = queued;
    update();
  }, synthesize, () => say('The studio voice didn’t work, so this one used your device’s voice.'));
  if (!voice.supported) voiceOn = false;
  void loadVoices();

  // Call microphone
  const segmenter = createSegmenter();
  let call: { phase: 'off' | 'starting' | 'on'; muted: boolean; mic?: { close: () => void }; heardAt: number; wake?: WakeLockSentinel } = { phase: 'off', muted: false, heardAt: 0 };

  function leaveCall(message?: string) {
    if (call.phase === 'off') return;
    call.mic?.close();
    void call.wake?.release().catch(() => {});
    call = { phase: 'off', muted: false, heardAt: 0 };
    segmenter.reset();
    if (hold?.frames) endHold();
    if (message) say(message);
    update();
  }

  function onFrame(samples: Float32Array) {
    if (!alive() || call.phase !== 'on') return;
    if (hold?.frames) { hold.frames.push(samples); return; }
    // Never listen to our own speakers, or while muted. A tap that has not become a hold changes nothing.
    if (call.muted || speakingId || (hold && hold.phase !== 'waiting') || Date.now() < quietUntil) { segmenter.reset(); return; }
    const before = segmenter.speaking;
    const utterance = segmenter.push(samples);
    if (segmenter.speaking) call.heardAt = Date.now();
    if (segmenter.speaking !== before) {
      giveFloor();
      say(segmenter.speaking ? 'Hearing you…' : 'Listening.');
    }
    if (utterance) hear(encodeWav(utterance, RATE), handleSpeech);
    else if (!segmenter.speaking && Date.now() - call.heardAt > IDLE_LEAVE_MS) leaveCall('Left the call after five quiet minutes.');
  }

  async function joinCall() {
    if (call.phase !== 'off' || !supported) return;
    voice.unlock();
    call = { phase: 'starting', muted: false, heardAt: Date.now() };
    const mine = call;
    say('Starting the microphone… allow access if asked.');
    update();
    try {
      const mic = await openMicrophone(onFrame, () => leaveCall('The microphone stopped. Join again.'));
      if (!alive() || call !== mine) { mic.close(); return; }
      call.mic = mic;
      call.phase = 'on';
      call.heardAt = Date.now();
      navigator.wakeLock?.request('screen').then(lock => { if (call === mine) call.wake = lock; else void lock.release(); }, () => {});
      say(members.length ? 'Listening. Just talk.' : 'Listening. Add agents to your room.');
    } catch (error) {
      if (call === mine) call = { phase: 'off', muted: false, heardAt: 0 };
      say(describeMicError(error));
    }
    update();
  }

  // Transcription, kept in the order things were said
  async function transcribe(audio: Blob) {
    const data = await toBase64(audio);
    const total = Math.ceil(data.length / CHUNK_CHARS);
    if (total > MAX_CHUNKS) throw new Error('That was too long. Try a shorter message.');
    const uploadId = crypto.randomUUID();
    const names = roomAgents().slice(0, 100).map(agent => titleFor(agent).slice(0, 120));
    let text = '';
    for (let index = 0; index < total; index++) {
      ({ text } = await feature.invoke('transcribe', { uploadId, index, total, mime: audio.type, data: data.slice(index * CHUNK_CHARS, (index + 1) * CHUNK_CHARS), names }));
    }
    return text.trim();
  }

  function hear(audio: Blob, then: (text: string) => void) {
    transcribing++;
    update();
    const result = (async () => {
      let timer = 0;
      return Promise.race([
        transcribe(audio),
        new Promise<never>((_, reject) => { timer = window.setTimeout(() => reject(new Error('The Gateway took too long to answer.')), TRANSCRIBE_TIMEOUT_MS); }),
      ]).finally(() => window.clearTimeout(timer));
    })();
    result.catch(() => {});
    queue = queue.then(async () => {
      try {
        const text = await result;
        if (!alive()) return;
        if (text) then(text);
        else say('No speech heard.');
      } catch (error) {
        if (!alive()) return;
        const message = host.redact(error instanceof Error ? error.message : String(error));
        say(`Transcription failed: ${message}`);
        offerRetry(audio, then);
      } finally {
        transcribing--;
        update();
      }
    });
  }

  function offerRetry(audio: Blob, then: (text: string) => void) {
    const card = node('div', undefined, 'avr-card');
    const again = button('Retry', undefined, 'avr-primary');
    const drop = button('Discard');
    again.onclick = () => { card.remove(); say('Transcribing…'); hear(audio, then); };
    drop.onclick = () => card.remove();
    const actions = node('div', undefined, 'avr-actions');
    actions.append(again, drop);
    card.append(node('p', 'That recording wasn’t transcribed.'), actions);
    tray.append(card);
  }

  // Routing and the short undo window
  const pending = new Set<{ cancel: () => void }>();

  function handleSpeech(text: string) {
    if (CANCEL_WORDS.test(text)) {
      const last = [...pending].at(-1);
      last?.cancel();
      say(last ? 'Canceled.' : 'Nothing waiting to cancel.');
      return;
    }
    const agents = roomAgents();
    if (!agents.length) { say('Add agents to your room first.'); return; }
    const parts = route(text, agents);
    if (parts.length && parts.every(part => !part.text)) {
      selected.clear();
      parts.forEach(part => selected.add(part.agentId));
      say(`Talking to ${list(parts.map(part => nameOf(part.agentId)))}. Go ahead.`);
      update();
    } else if (parts.length) schedule(parts.filter(part => part.text));
    else if (selected.size) schedule([...selected].map(agentId => ({ agentId, text })));
    // Room noise often transcribes as a stray word or two; don't interrupt for that.
    else if (text.split(/\s+/).length <= 2) say(`Heard “${text}”. Say an agent’s name first.`);
    else choose(text);
  }

  function schedule(parts: Part[]) {
    const card = node('div', undefined, 'avr-card avr-pending');
    const head = node('strong');
    const items = node('ul');
    for (const part of parts) {
      const item = node('li');
      item.append(node('b', `${nameOf(part.agentId)}: `), part.text);
      items.append(item);
    }
    const undo = button('Undo');
    const now = button('Send now', undefined, 'avr-primary');
    const actions = node('div', undefined, 'avr-actions');
    actions.append(undo, now);
    card.append(head, items, actions);
    tray.append(card);
    let left = UNDO_SECONDS;
    const paint = () => { head.textContent = `Sending in ${left}…`; };
    const entry = { cancel: () => { window.clearInterval(timer); pending.delete(entry); card.remove(); update(); } };
    const go = () => { entry.cancel(); for (const part of parts) void sendTo(part.agentId, part.text); };
    const timer = window.setInterval(() => { if (--left <= 0) go(); else paint(); }, 1000);
    pending.add(entry);
    undo.onclick = () => { entry.cancel(); say('Canceled.'); };
    now.onclick = go;
    paint();
    update();
    say(`Sending to ${list(parts.map(part => nameOf(part.agentId)))}.`);
  }

  // "You didn't name anyone"
  let chooser: { card: HTMLElement; add: (text: string) => void } | undefined;
  function choose(text: string) {
    if (chooser) { chooser.add(text); return; }
    let message = text;
    const picked = new Set<string>();
    const card = node('div', undefined, 'avr-card avr-chooser');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'Choose who gets this');
    const quote = node('blockquote', message);
    const chips = node('div', undefined, 'avr-chips');
    const all = button('Select all');
    const go = button('Send', undefined, 'avr-primary');
    const drop = button('Discard');
    const paint = () => {
      go.disabled = !picked.size;
      for (const chip of chips.querySelectorAll('button')) chip.setAttribute('aria-pressed', String(picked.has(chip.dataset.agent!)));
    };
    for (const agent of roomAgents()) {
      const chip = button(titleFor(agent), undefined, 'avr-chip');
      chip.dataset.agent = agent.id;
      chip.onclick = () => { if (!picked.delete(agent.id)) picked.add(agent.id); paint(); };
      chips.append(chip);
    }
    const close = () => { chooser = undefined; card.remove(); update(); };
    all.onclick = () => { roomAgents().forEach(agent => picked.add(agent.id)); paint(); };
    go.onclick = () => { close(); for (const id of picked) void sendTo(id, message); };
    drop.onclick = () => { close(); say('Discarded.'); };
    const actions = node('div', undefined, 'avr-actions');
    actions.append(all, go, drop);
    card.append(node('strong', 'You didn’t name any agents. Who should get this?'), quote, chips, actions);
    tray.append(card);
    chooser = { card, add: more => { message = `${message} ${more}`.slice(0, MAX_TEXT); quote.textContent = message; } };
    paint();
    update();
    say('Choose who gets that.');
  }

  // Sending and waiting for replies
  function sessionFor(agentId: string) {
    const existing = keys.get(agentId);
    if (existing) return Promise.resolve(existing);
    let promise = creating.get(agentId);
    if (!promise) {
      promise = host.sessions.create({ agentId, displayName: `Voice Room · ${nameOf(agentId)}` })
        .then(key => {
          if (!key) throw new Error('The Gateway did not create the session.');
          keys.set(agentId, key);
          remember();
          return key;
        })
        .finally(() => creating.delete(agentId));
      creating.set(agentId, promise);
    }
    return promise;
  }

  async function sendTo(agentId: string, text: string, retried?: { message: string; idempotencyKey: string }) {
    if (!alive()) return;
    // A retry resends exactly the same message under the same key. Slash commands are left untouched.
    const message = retried?.message ?? (voiceOn && !text.startsWith('/') ? `${text}\n\n${ROOM_NOTE}` : text);
    const idempotencyKey = retried?.idempotencyKey ?? crypto.randomUUID();
    const item = workFor(agentId);
    item.phase = 'sending';
    item.caption = `You: ${text}`;
    item.full = undefined;
    item.failed = undefined;
    update();
    try {
      const key = await sessionFor(agentId);
      const after = await latestStamp(request, key).catch(() => 0);
      if (!alive()) return;
      await host.request('chat.send', { sessionKey: key, message, idempotencyKey });
      if (!alive()) return;
      item.phase = 'working';
      item.stop?.();
      item.stop = watchReply(request, key, text, after, reply => answered(agentId, reply));
      say(`Sent to ${nameOf(agentId)}.`);
    } catch (error) {
      if (!alive()) return;
      const message = host.redact(error instanceof Error ? error.message : String(error));
      if (/archived|session not found|unknown session/i.test(message)) { keys.delete(agentId); remember(); }
      item.phase = 'failed';
      item.caption = `Couldn’t send: ${text}`;
      item.failed = { text, message, idempotencyKey };
      say(`Couldn’t confirm the message to ${nameOf(agentId)}: ${message}`);
    }
    update();
  }

  function answered(agentId: string, reply: Reply) {
    if (!alive()) return;
    const item = workFor(agentId);
    if ('error' in reply) {
      item.phase = 'failed';
      item.caption = reply.error;
      update();
      return;
    }
    const spoken = toSpoken(reply.text);
    item.phase = 'replied';
    item.caption = spoken;
    item.full = readable(reply.text) || spoken;
    if (voiceOn && members.includes(agentId)) voice.add({ agentId, seat: members.indexOf(agentId), text: `${nameOf(agentId)}. ${spoken}` });
    update();
  }

  async function openChat(agentId: string) {
    try {
      const key = await sessionFor(agentId);
      if (!alive()) return;
      if (host.dock) host.dock.openSession({ sessionKey: key, agentId, label: nameOf(agentId), context: { page: PAGE } });
      else host.sessions.open({ sessionKey: key });
    } catch (error) {
      say(`Couldn’t open the chat: ${host.redact(error instanceof Error ? error.message : String(error))}`);
    }
  }

  // Hold a tile: talk to just that agent, send on release
  function endHold(message?: string) {
    const current = hold;
    if (!current) return;
    hold = undefined;
    window.clearTimeout(current.timer);
    current.capture?.cancel();
    segmenter.reset();
    if (message !== undefined) say(message);
    update();
  }

  function deliver(agentId: string, audio: Blob) {
    say(`Sending to ${nameOf(agentId)}…`);
    hear(audio, text => {
      const agent = agentFor(agentId);
      const named = agent ? route(text, [agent])[0] : undefined;
      void sendTo(agentId, named?.text || text);
    });
  }

  async function startHold(current: Hold) {
    if (!alive() || hold !== current) return;
    // The user has the floor: stop whoever is speaking.
    current.phase = 'starting';
    giveFloor();
    if (speakingId) voice.skip();
    segmenter.reset();
    if (call.phase === 'on') {
      current.phase = 'recording';
      current.startedAt = Date.now();
      current.frames = [];
      say(`Talking to ${nameOf(current.agentId)}. Release to send.`);
      update();
      return;
    }
    say('Starting the microphone…');
    update();
    try {
      const capture = await startRecording(
        audio => void toUploadable(audio).then(
          wav => { if (!alive()) return; if (wav) deliver(current.agentId, wav); else say('No sound was picked up. Check your microphone.'); },
          () => say('That recording couldn’t be read. Try again.'),
        ),
        message => { if (hold === current) endHold(message); },
      );
      if (!alive() || hold !== current) { capture.cancel(); return; }
      current.capture = capture;
      current.phase = 'recording';
      current.startedAt = Date.now();
      say(`Talking to ${nameOf(current.agentId)}. Release to send.`);
      update();
    } catch (error) {
      if (hold === current) endHold(describeMicError(error));
    }
  }

  function releaseHold(agentId: string) {
    const current = hold;
    if (!current || current.agentId !== agentId) return;
    if (current.phase === 'waiting') {
      endHold();
      toggle(agentId);
      return;
    }
    if (current.phase === 'starting') { endHold('Microphone is ready now. Hold again and talk.'); return; }
    if (Date.now() - current.startedAt < MIN_HOLD_MS) { endHold('Too short. Hold while you talk.'); return; }
    if (current.frames) {
      const samples = join(current.frames);
      endHold();
      if (samples.some(sample => Math.abs(sample) > 0.01)) deliver(agentId, encodeWav(samples, RATE));
      else say('No sound was picked up.');
    } else {
      hold = undefined;
      current.capture?.stop();
      update();
    }
  }

  function beginPress(agentId: string, x: number, y: number, delay: number) {
    if (hold || !supported) return;
    voice.unlock();
    const current: Hold = { agentId, phase: 'waiting', timer: 0, startedAt: 0, x, y };
    hold = current;
    current.timer = window.setTimeout(() => void startHold(current), delay);
  }

  function toggle(agentId: string) {
    if (!selected.delete(agentId)) selected.add(agentId);
    say(selected.size ? `Talking to ${list([...selected].map(nameOf))}.` : 'No one selected. Say names, or tap tiles.');
    update();
  }

  // Tiles
  function buildTile(agent: Agent): Tile {
    const el = node('article', undefined, 'avr-tile');
    el.dataset.agent = agent.id;
    const face = Object.assign(node('button', undefined, 'avr-face'), { type: 'button' });
    const avatar = node('span', agent.identity?.emoji?.trim() || titleFor(agent).slice(0, 1).toUpperCase(), 'avr-avatar');
    avatar.setAttribute('aria-hidden', 'true');
    const name = node('span', titleFor(agent), 'avr-name');
    const state = node('span', 'Ready', 'avr-state');
    const caption = node('span', undefined, 'avr-caption');
    face.append(avatar, name, state, caption);
    face.setAttribute('aria-label', `${titleFor(agent)}. Tap to select, hold to talk.`);
    const reply = node('div', undefined, 'avr-reply');
    for (const surface of [face, reply]) {
      surface.onpointerdown = event => {
        // Dragging the reply's scrollbar is not a press.
        if (event.isPrimary === false || event.button > 0 || (surface === reply && reply.offsetWidth > reply.clientWidth && event.offsetX >= reply.clientWidth)) return;
        try { surface.setPointerCapture?.(event.pointerId); } catch { /* already released */ }
        if (supported) beginPress(agent.id, event.clientX, event.clientY, HOLD_DELAY_MS);
      };
      surface.onpointermove = event => {
        if (hold?.agentId === agent.id && hold.phase === 'waiting' && Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > SCROLL_PX) endHold();
      };
      surface.onpointerup = () => { if (supported) releaseHold(agent.id); else toggle(agent.id); };
      // A scroll, call, or system prompt took the finger: never send something cut off.
      surface.onpointercancel = () => { if (hold?.agentId === agent.id) endHold(hold.phase === 'waiting' ? undefined : 'Interrupted. Nothing was sent.'); };
      surface.oncontextmenu = event => { if (surface === face || hold) event.preventDefault(); };
    }
    face.onkeydown = event => {
      if (event.key !== ' ') return;
      event.preventDefault();
      if (!event.repeat) beginPress(agent.id, 0, 0, 0);
    };
    face.onkeyup = event => { if (event.key === ' ') { event.preventDefault(); releaseHold(agent.id); } };
    // Enter and assistive technology activate without a pointer.
    face.onclick = event => { if (event.detail === 0 && !hold) toggle(agent.id); };
    const progress = node('span', undefined, 'avr-sr');
    progress.setAttribute('role', 'progressbar');
    progress.setAttribute('aria-label', `${titleFor(agent)} is working`);
    const chat = button('Chat', 'chat', 'avr-open');
    chat.setAttribute('aria-label', `Open chat with ${titleFor(agent)}`);
    chat.onclick = () => void openChat(agent.id);
    const retry = button('Retry', undefined, 'avr-retry');
    retry.onclick = () => { const failed = workFor(agent.id).failed; if (failed) void sendTo(agent.id, failed.text, failed); };
    el.append(face, reply, progress, retry, chat);
    return { el, face, state, caption, reply, progress, chat, retry };
  }

  function render() {
    if (!alive()) return;
    const agents = roomAgents();
    const signature = JSON.stringify(agents.map(agent => [agent.id, titleFor(agent), agent.identity?.emoji]));
    if (signature !== rosterSignature) {
      rosterSignature = signature;
      if (hold && hold.phase !== 'waiting') endHold('The room changed. Nothing was sent.');
      else endHold();
      for (const [id, tile] of tiles) { tile.el.remove(); tiles.delete(id); }
      for (const agent of agents) {
        const tile = buildTile(agent);
        tiles.set(agent.id, tile);
        stage.append(tile.el);
      }
      stage.dataset.count = String(agents.length);
    }
    update();
  }

  /** Agents wait while the user is talking or still deciding about a message. */
  function giveFloor() {
    voice.setBlocked(Boolean(hold && hold.phase !== 'waiting') || segmenter.speaking || transcribing > 0 || pending.size > 0 || Boolean(chooser));
  }

  function update() {
    if (!alive()) return;
    giveFloor();
    const known = host.agents.rows.length > 0;
    empty.hidden = !known || roomAgents().length > 0;
    title.textContent = members.length ? `Voice Room (${roomAgents().length})` : 'Voice Room';
    for (const [id, tile] of tiles) {
      const item = workFor(id);
      const row = sessions.find(session => session.key === keys.get(id));
      const held = hold?.agentId === id && hold.phase !== 'waiting';
      const busy = item.phase === 'sending' || item.phase === 'working' || Boolean(row?.hasActiveRun);
      const state = held ? 'held' : speakingId === id ? 'speaking' : waiting.includes(id) ? 'waiting' : item.phase !== 'idle' && item.phase !== 'replied' ? item.phase : busy ? 'working' : item.phase;
      tile.el.dataset.state = state;
      tile.el.dataset.selected = String(selected.has(id));
      tile.face.setAttribute('aria-pressed', String(selected.has(id)));
      tile.state.textContent = {
        held: hold?.phase === 'starting' ? 'Starting…' : 'Listening · release to send',
        speaking: 'Speaking', waiting: '✋ Waiting to speak', sending: 'Sending…', working: 'Working…',
        replied: 'Replied', failed: 'Needs attention', idle: selected.has(id) ? 'Selected' : 'Ready',
      }[state];
      if (tile.caption.textContent !== item.caption) tile.caption.textContent = item.caption;
      const shown = item.full ?? item.caption;
      if (tile.reply.textContent !== shown) { tile.reply.textContent = shown; tile.reply.scrollTop = 0; }
      tile.progress.hidden = !(state === 'sending' || state === 'working');
      tile.retry.hidden = !item.failed;
    }
    const on = call.phase === 'on';
    join_.hidden = call.phase !== 'off';
    join_.disabled = !supported;
    mute.hidden = leave.hidden = call.phase === 'off';
    mute.disabled = !on;
    relabel(mute, call.muted ? 'Unmute' : 'Mute', call.muted ? 'micOff' : 'mic');
    mute.setAttribute('aria-pressed', String(call.muted));
    stopSpeech.hidden = !speakingId;
    speaker.hidden = !voice.supported;
    relabel(speaker, voiceOn ? 'Voice on' : 'Voice off', voiceOn ? 'speaker' : 'speakerOff');
    speaker.setAttribute('aria-pressed', String(voiceOn));
    root.dataset.call = call.muted ? 'muted' : call.phase;
    root.dataset.busy = String(transcribing > 0);
  }

  // Edit room
  function editRoom(opener: HTMLButtonElement) {
    if (root.querySelector('.avr-sheet')) return;
    // Don't take instructions while the room is being edited.
    const wasMuted = call.muted;
    if (call.phase === 'on') { call.muted = true; segmenter.reset(); update(); }
    const picked = new Set(members);
    const sheet = node('dialog', undefined, 'avr-sheet');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', 'Edit room');
    const panel = node('div', undefined, 'avr-panel');
    const search = Object.assign(node('input'), { type: 'search', placeholder: 'Search agents' });
    search.setAttribute('aria-label', 'Search agents');
    const options = node('div', undefined, 'avr-options');
    const count = node('strong');
    const all = button('Select all');
    const none = button('Clear');
    const cancel = button('Cancel');
    const done = button('Done', undefined, 'avr-primary');
    const paint = () => {
      count.textContent = `${picked.size} in the room`;
      for (const box of options.querySelectorAll('input')) box.checked = picked.has(box.value);
    };
    for (const agent of host.agents.rows) {
      const row = node('label', undefined, 'avr-option');
      const box = Object.assign(node('input'), { type: 'checkbox', value: agent.id });
      box.onchange = () => { if (box.checked) picked.add(agent.id); else picked.delete(agent.id); paint(); };
      row.append(box, node('span', titleFor(agent)));
      row.dataset.search = `${titleFor(agent)} ${agent.id}`.toLowerCase();
      options.append(row);
    }
    const visible = () => [...options.querySelectorAll<HTMLLabelElement>('label')].filter(row => !row.hidden);
    search.oninput = () => {
      for (const row of options.querySelectorAll<HTMLLabelElement>('label')) row.hidden = !row.dataset.search!.includes(search.value.trim().toLowerCase());
    };
    // With a search typed, "Select all" means everything that matches.
    all.onclick = () => { visible().forEach(row => picked.add(row.querySelector('input')!.value)); paint(); };
    none.onclick = () => { picked.clear(); paint(); };
    const close = () => {
      if (!sheet.isConnected) return;
      sheet.close?.();
      sheet.remove();
      call.muted = wasMuted;
      call.heardAt = Date.now();
      opener.focus({ preventScroll: true });
      update();
    };
    cancel.onclick = close;
    sheet.addEventListener('cancel', event => { event.preventDefault(); close(); });
    sheet.addEventListener('close', close);
    sheet.onclick = event => { if (event.target === sheet) close(); };
    done.onclick = () => {
      members = [...members.filter(id => picked.has(id)), ...[...picked].filter(id => !members.includes(id))];
      write(STORE.members, members);
      for (const id of selected) if (!picked.has(id)) selected.delete(id);
      chooser?.card.remove();
      chooser = undefined;
      for (const entry of pending) entry.cancel();
      close();
      render();
      say(members.length ? `${roomAgents().length} in the room.` : 'The room is empty.');
    };
    const tools = node('div', undefined, 'avr-actions');
    tools.append(all, none, count);
    const actions = node('div', undefined, 'avr-actions avr-end');
    actions.append(cancel, done);
    const title = node('h2', 'Edit room');
    title.tabIndex = -1;
    title.setAttribute('autofocus', '');
    panel.append(title, search, tools, options, actions);
    sheet.append(panel);
    root.append(sheet);
    paint();
    if (typeof sheet.showModal === 'function') sheet.showModal();
    else sheet.setAttribute('open', '');
    title.focus({ preventScroll: true });
  }
  edit.onclick = () => editRoom(edit);
  add.onclick = () => editRoom(add);
  join_.onclick = () => void joinCall();
  leave.onclick = () => leaveCall('You left the call.');
  mute.onclick = () => { call.muted = !call.muted; call.heardAt = Date.now(); segmenter.reset(); say(call.muted ? 'Muted.' : 'Listening.'); update(); };
  stopSpeech.onclick = () => voice.skip();
  speaker.onclick = () => {
    voiceOn = !voiceOn;
    write(STORE.voice, voiceOn);
    if (voiceOn) { voice.unlock(); void loadVoices(); } else voice.clear();
    say(voiceOn ? 'Replies will be spoken, one at a time.' : 'Replies stay on screen.');
    update();
  };
  type.onclick = () => { typing.hidden = !typing.hidden; if (!typing.hidden) input.focus(); };
  typing.onsubmit = event => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    const agents = roomAgents();
    if (!agents.length) { say('Add agents to your room first.'); return; }
    input.value = '';
    const named = route(text, agents);
    const parts = named.filter(part => part.text);
    if (named.length && !parts.length) {
      selected.clear();
      named.forEach(part => selected.add(part.agentId));
      say(`Talking to ${list(named.map(part => nameOf(part.agentId)))}.`);
      update();
    } else if (parts.length) for (const part of parts) void sendTo(part.agentId, part.text);
    else if (selected.size) for (const id of selected) void sendTo(id, text);
    else choose(text);
  };

  // Forget sessions that were deleted or archived since the last visit.
  for (const [id, key] of keys) {
    void host.request<{ session?: { archived?: boolean } | null }>('sessions.describe', { key }).then(found => {
      if (!alive() || keys.get(id) !== key || found?.session === undefined || (found.session && !found.session.archived)) return;
      keys.delete(id);
      remember();
      update();
    }, () => { /* check again next visit */ });
  }

  const subscription = host.sessions.observe({ configuredAgentsOnly: true, limit: 100 }, ({ result }) => {
    if (result) sessions = result.sessions;
    update();
  });
  const unsubscribe = host.subscribe(render);
  const onHide = () => {
    if (!document.hidden) return;
    if (hold) endHold('Interrupted. Nothing was sent.');
    leaveCall('Left the call when you switched away.');
  };
  document.addEventListener('visibilitychange', onHide);
  say(supported ? 'Ready. Join the call, or hold a tile.' : 'This browser can’t record here. Use the HTTPS dashboard in Safari or Chrome, or type.');
  render();
  void host.agents.refresh().then(render, () => say('Couldn’t load agents. Check the Gateway connection.'));

  const dispose = () => {
    if (disposed) return;
    voice.clear();
    leaveCall();
    endHold();
    voice.close();
    disposed = true;
    for (const entry of pending) entry.cancel();
    for (const item of work.values()) item.stop?.();
    signal.removeEventListener('abort', dispose);
    document.removeEventListener('visibilitychange', onHide);
    unsubscribe();
    subscription.dispose();
    frame.remove();
  };
  signal.addEventListener('abort', dispose, { once: true });
  return { dispose };
}

export default defineControlUiPlugin({
  id: PAGE,
  activate(host) {
    const page = host.ui.registerPage({ id: PAGE, label: 'Agent Voice Room', mount: (container, context) => mountRoom(container, context.host, context.signal) });
    const navigation = host.ui.registerNavigation({ id: PAGE, label: 'Agent Voice Room', page: { id: PAGE }, icon: 'mic' });
    return () => { navigation(); page(); };
  },
});
