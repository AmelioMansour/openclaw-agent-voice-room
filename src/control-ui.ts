import { defineControlUiPlugin, type ControlUiHost, type ControlUiSession } from 'openclaw/plugin-sdk/control-ui';
import { createFeatureClient, type FeatureClientContract } from 'openclaw/plugin-sdk/feature-contract';
import type { contract } from './contract.js';
import { CHUNK_CHARS, MAX_CHUNKS, MAX_TEXT, PAGE, resolveName, titleFor } from './routing.js';
import { canRecord, describeMicError, MAX_SECONDS, startRecording, toBase64, toUploadable, type Capture } from './recorder.js';
import './control-ui.css';

const client = { pluginId: PAGE, operations: { transcribe: { kind: 'action' } } } satisfies FeatureClientContract<typeof contract>;
const HOLD_MS = 600;
const STORE = 'agent-voice-room:sessions';
const DRAFT = 'agent-voice-room:draft';
const SCROLL_MS = 500;
const TRANSCRIBE_TIMEOUT_MS = 90_000;
const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  return el;
};
const glyphs = {
  mic: 'M12 15a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v7a3 3 0 0 0 3 3ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3m-3 0h6',
  chat: 'M21 11.5a8.5 8.5 0 0 1-8.5 8.5H3l1.7-4.2A8.5 8.5 0 1 1 21 11.5Z',
  refresh: 'M20 7v5h-5M4 17v-5h5m-4.2-3A8 8 0 0 1 18 6l2 3M4 15l2 3a8 8 0 0 0 13.2-3',
  arrow: 'M7 17 17 7M7 7h10v10',
  send: 'm4 4 17 8-17 8 3-8-3-8Zm3 8h14',
  chevron: 'm6 9 6 6 6-6',
} as const;
const button = (text: string, icon?: keyof typeof glyphs) => {
  const el = Object.assign(node('button'), { type: 'button' });
  if (icon) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    path.setAttribute('d', glyphs[icon]);
    svg.append(path);
    el.append(svg);
  }
  el.append(node('span', text));
  return el;
};

function mountRoom(container: HTMLElement, host: ControlUiHost, signal: AbortSignal) {
  const root = node('section');
  root.className = 'agent-voice-room';
  const frame = node('div');
  frame.className = 'avr-frame';
  const roster = node('div');
  roster.className = 'avr-roster';
  const note = node('output');
  note.setAttribute('aria-live', 'polite');
  const supported = canRecord();
  const privacy = node('p', supported ? 'Recordings are transcribed by your Gateway’s audio provider. Nothing is sent to an agent until you press Send.' : 'This browser can’t record here. Open the HTTPS dashboard in Safari or Chrome, or type instead.');
  privacy.className = 'avr-muted';
  const feature = createFeatureClient<typeof contract>(client, host);
  const form = node('form');
  const recipientLabel = node('label', 'Send to ');
  const recipient = node('select');
  recipientLabel.append(recipient);
  const draft = Object.assign(node('textarea'), { rows: 3, maxLength: MAX_TEXT, placeholder: 'Type a message or review your transcript' });
  draft.setAttribute('aria-label', 'Message draft');
  const send = Object.assign(button('Send message', 'send'), { type: 'submit', className: 'avr-primary' });
  const open = button('Open chat', 'chat');
  const nameMic = button('Hold to say a name', 'mic');
  nameMic.className = 'avr-mic';
  const cancel = button('Cancel');
  const again = button('Retry transcription', 'refresh');
  cancel.hidden = again.hidden = true;
  const refresh = button('Refresh', 'refresh');
  refresh.setAttribute('aria-label', 'Refresh agents');
  const micRow = node('div');
  micRow.className = 'avr-actions';
  micRow.append(nameMic, cancel, again);
  const header = node('header');
  header.className = 'avr-heading';
  header.append(node('h1', 'Agent Voice Room'), node('p', 'Hold and release, or tap to start and tap to stop. Say “Hey [agent name]” to pick who gets it.'));
  const rosterHeader = node('div');
  rosterHeader.className = 'avr-roster-heading';
  const rosterTitle = node('h2', 'Agents');
  rosterHeader.append(rosterTitle, refresh);
  const actions = node('div');
  actions.className = 'avr-actions';
  actions.append(send, open);
  note.textContent = 'Ready to record or type.';
  form.append(micRow, note, recipientLabel, draft, actions, privacy);
  root.append(header, form, rosterHeader, roster);
  frame.append(root);
  container.append(frame);

  const keys = new Map<string, string>();
  try { for (const [id, key] of Object.entries(JSON.parse(window.localStorage.getItem(STORE) ?? '{}'))) if (typeof key === 'string') keys.set(id, key); }
  catch { /* storage unavailable: sessions last for this view only */ }
  const remember = () => { try { window.localStorage.setItem(STORE, JSON.stringify(Object.fromEntries(keys))); } catch { /* optional */ } };
  for (const [id, key] of keys) {
    void host.request<{ session?: { archived?: boolean } | null }>('sessions.describe', { key }).then(found => {
      if (!alive() || keys.get(id) !== key || (found?.session && !found.session.archived) || found?.session === undefined) return;
      keys.delete(id);
      remember();
      update();
    }, () => { /* keep it; status can be checked on the next visit */ });
  }
  let wanted = '';
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(DRAFT) ?? '{}');
    if (typeof saved.text === 'string') draft.value = saved.text.slice(0, MAX_TEXT);
    if (typeof saved.agentId === 'string') wanted = saved.agentId;
  } catch { /* storage unavailable */ }
  const keepDraft = () => {
    if (!cards.size) return;
    try { window.sessionStorage.setItem(DRAFT, JSON.stringify({ text: draft.value, agentId: recipient.value })); } catch { /* optional */ }
  };
  let micGranted = false;
  let sessions: readonly ControlUiSession[] = [];
  type Take = { button: HTMLButtonElement; agentId?: string; phase: 'starting' | 'recording' | 'transcribing'; holding: boolean; startedAt: number; capture?: Capture; tick?: number };
  let active: Take | undefined;
  let failedAudio: { audio: Blob; agentId?: string } | undefined;
  let busy = false;
  let refreshing = false;
  let statusUnavailable = false;
  let disposed = false;
  let retry: { sessionKey: string; message: string; idempotencyKey: string } | undefined;
  let agentSignature = '';
  const alive = () => !disposed && !signal.aborted;
  const say = (text: string) => { if (alive()) note.textContent = text; };
  const cards = new Map<string, { mic: HTMLButtonElement; activity: HTMLOutputElement; progress: HTMLProgressElement; select: HTMLButtonElement; chat: HTMLButtonElement; full: HTMLButtonElement; card: HTMLElement; detail: HTMLDetailsElement }>();
  const expanded = new Set<string>();
  function update() {
    if (!alive()) return;
    const selected = Boolean(host.agents.rows.some(row => row.id === recipient.value));
    const blocked = (control: HTMLButtonElement) => !supported || busy || (!!active && (active.button !== control || active.phase === 'transcribing'));
    nameMic.disabled = (!cards.size && !active) || blocked(nameMic);
    keepDraft();
    cancel.hidden = !active;
    again.hidden = !failedAudio || !!active;
    paint(nameMic, 'Hold to say a name');
    refresh.disabled = refreshing || busy || !!active;
    refresh.setAttribute('aria-busy', String(refreshing));
    send.disabled = busy || !!active || !selected || !draft.value.trim();
    open.disabled = busy || !!active || !selected;
    recipient.disabled = busy || !!active;
    draft.readOnly = busy || !!active;
    for (const [id, card] of cards) {
      const row = sessions.find(session => session.key === keys.get(id));
      card.mic.disabled = blocked(card.mic);
      paint(card.mic, 'Hold to talk');
      card.select.disabled = card.chat.disabled = card.full.disabled = busy || !!active;
      card.select.setAttribute('aria-pressed', String(id === recipient.value));
      card.card.dataset.selected = String(id === recipient.value);
      const working = !statusUnavailable && (!!row?.hasActiveRun || row?.status === 'running' || row?.status === 'queued');
      card.progress.hidden = !working;
      card.activity.value = !keys.has(id) ? 'No room session' : statusUnavailable ? 'Status unavailable' : row?.status === 'queued' ? 'Queued' : working ? 'Running' : row?.status ? row.status[0].toUpperCase() + row.status.slice(1) : 'Session ready';
      card.activity.dataset.state = working ? 'active' : row?.status === 'failed' && !statusUnavailable ? 'error' : 'idle';
    }
  }
  const clock = (ms: number) => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
  function paint(control: HTMLButtonElement, idle: string) {
    const take = active?.button === control ? active : undefined;
    const label = !take ? idle : take.phase === 'starting' ? 'Starting…' : take.phase === 'transcribing' ? 'Transcribing…' : `Stop ${clock(Date.now() - take.startedAt)}`;
    control.querySelector('span')!.textContent = label;
    control.setAttribute('aria-pressed', String(take?.phase === 'recording'));
    control.dataset.phase = take?.phase ?? 'idle';
  }
  function endTake(message?: string) {
    const take = active;
    if (!take) return;
    active = undefined;
    window.clearInterval(take.tick);
    take.capture?.cancel();
    if (message !== undefined) say(message);
    update();
  }
  async function transcribe(recorded: Blob) {
    const audio = await toUploadable(recorded);
    if (!audio) return null;
    const data = await toBase64(audio);
    const total = Math.ceil(data.length / CHUNK_CHARS);
    if (total > MAX_CHUNKS) throw new Error('That recording is too large. Try a shorter message.');
    const uploadId = crypto.randomUUID();
    let text = '';
    for (let index = 0; index < total; index++) {
      ({ text } = await feature.invoke('transcribe', { uploadId, index, total, mime: audio.type, data: data.slice(index * CHUNK_CHARS, (index + 1) * CHUNK_CHARS) }));
    }
    return text.trim();
  }
  function review(text: string, agentId?: string) {
    const route = agentId ? { agentId, text } : resolveName(text, host.agents.rows);
    const existing = draft.value.trim();
    const unmatched = !route.agentId;
    if (route.agentId) recipient.value = route.agentId;
    draft.value = [existing, route.text].filter(Boolean).join(' ').slice(0, draft.maxLength);
    const agent = host.agents.rows.find(row => row.id === recipient.value);
    say(!agent ? 'No agent name matched. Choose who to send to.' : unmatched ? `No agent name heard. Still addressed to ${titleFor(agent)}.` : draft.value ? `Review, then send to ${titleFor(agent)}.` : `${titleFor(agent)} selected. Add a message.`);
    update();
    form.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }
  async function finish(take: Take, audio: Blob, limited = false) {
    if (!alive() || active !== take) return;
    window.clearInterval(take.tick);
    if (!audio.size) { endTake('Nothing was recorded. Try again.'); return; }
    take.phase = 'transcribing';
    say('Transcribing…');
    update();
    try {
      let timer = 0;
      const text = await Promise.race([
        transcribe(audio),
        new Promise<never>((_, reject) => { timer = window.setTimeout(() => reject(new Error('The Gateway took too long to answer.')), TRANSCRIBE_TIMEOUT_MS); }),
      ]).finally(() => window.clearTimeout(timer));
      if (!alive() || active !== take) return;
      active = undefined;
      failedAudio = undefined;
      if (text) {
        review(text, take.agentId);
        if (limited) say(`Stopped at ${MAX_SECONDS} seconds. ${note.textContent}`);
      } else {
        say(text === null ? 'No sound was picked up. Check your microphone and try again.' : 'No speech heard. Try again a little closer to the mic.');
        update();
      }
    } catch (error) {
      if (!alive() || active !== take) return;
      active = undefined;
      failedAudio = { audio, agentId: take.agentId };
      say(`Transcription failed: ${host.redact(error instanceof Error ? error.message : String(error))}`);
      update();
    }
  }
  async function startTake(control: HTMLButtonElement, agentId?: string, holding = false) {
    if (!alive() || !supported || active || busy) return;
    const take: Take = { button: control, agentId, phase: 'starting', holding, startedAt: 0 };
    active = take;
    failedAudio = undefined;
    say('Starting microphone… allow access if asked.');
    update();
    try {
      const capture = await startRecording(
        (audio, limited) => void finish(take, audio, limited),
        message => { if (active === take) endTake(message); },
      );
      if (!alive() || active !== take) { capture.cancel(); return; }
      micGranted = true;
      take.capture = capture;
      take.phase = 'recording';
      take.startedAt = Date.now();
      take.tick = window.setInterval(() => paint(take.button, ''), 500);
      say(take.holding ? 'Listening… release to review.' : 'Listening… tap Stop when done.');
      update();
    } catch (error) {
      if (active === take) endTake(describeMicError(error));
    }
  }
  function release(control: HTMLButtonElement) {
    const take = active;
    if (take?.button !== control || !take.holding) return;
    take.holding = false;
    if (take.phase !== 'recording') return;
    if (Date.now() - take.startedAt >= HOLD_MS) take.capture?.stop();
    else say('Listening… tap Stop when done.');
  }
  function press(control: HTMLButtonElement, agentId: string | undefined, holding: boolean) {
    if (!active) void startTake(control, agentId, holding);
    else if (active.button === control && active.phase === 'recording') active.capture?.stop();
  }
  function bindMic(control: HTMLButtonElement, id?: string) {
    control.setAttribute('aria-pressed', 'false');
    let down = { at: 0, x: 0, y: 0, touch: false, moved: false };
    control.onpointerdown = (event) => {
      if (event.isPrimary === false || event.button > 0 || control.disabled) return;
      try { control.setPointerCapture?.(event.pointerId); } catch { /* pointer already released */ }
      down = { at: Date.now(), x: event.clientX, y: event.clientY, touch: event.pointerType === 'touch', moved: false };
      press(control, id, true);
    };
    control.onpointermove = (event) => { if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > 6) down.moved = true; };
    control.onpointerup = () => release(control);
    // A permission prompt or system gesture can take the pointer away. Keep recording; the user taps Stop.
    const lost = () => {
      if (active?.button !== control || !active.holding) return;
      active.holding = false;
      if (active.phase === 'recording') say('Listening… tap Stop when done.');
    };
    control.onlostpointercapture = lost;
    control.onpointercancel = () => {
      const scrolled = down.touch && (down.moved || (micGranted && Date.now() - down.at < SCROLL_MS));
      if (scrolled && active?.button === control && active.holding) endTake('');
      else lost();
    };
    control.onkeydown = (event) => { if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault(); };
    // Keyboard and assistive-technology activation arrive as a click without a pointer.
    control.onclick = (event) => { if (event.detail === 0) press(control, id, false); };
    control.oncontextmenu = (event) => event.preventDefault();
  }
  bindMic(nameMic);
  cancel.onclick = () => { failedAudio = undefined; endTake('Recording discarded.'); };
  again.onclick = () => {
    const saved = failedAudio;
    if (!saved || active || busy) return;
    const take: Take = { button: again, agentId: saved.agentId, phase: 'transcribing', holding: false, startedAt: 0 };
    active = take;
    void finish(take, saved.audio);
  };
  recipient.onchange = draft.oninput = update;

  function render() {
    if (!alive()) return;
    const agents = host.agents.rows;
    const signature = JSON.stringify(agents.map(agent => [agent.id, titleFor(agent)]));
    if (signature !== agentSignature) {
      agentSignature = signature;
      if (active && active.button !== again) { active.button = nameMic; active.holding = false; }
      const old = recipient.value || wanted;
      roster.replaceChildren();
      recipient.replaceChildren(Object.assign(node('option', 'Choose an agent'), { value: '' }));
      cards.clear();
      if (!agents.length) roster.append(node('p', 'No agents available. Check the connection and refresh.'));
      rosterTitle.textContent = `Agents (${agents.length})`;
      for (const agent of agents) {
        const card = node('article');
        const title = titleFor(agent);
        const select = button('Message', 'chat');
        select.setAttribute('aria-label', `Message ${title}`);
        select.onclick = () => { recipient.value = agent.id; update(); draft.focus(); };
        const mic = button('Hold to talk', 'mic');
        mic.setAttribute('aria-label', `Hold to talk to ${title}`);
        mic.className = 'avr-mic';
        bindMic(mic, agent.id);
        const activity = node('output');
        const progress = node('progress');
        progress.setAttribute('aria-label', `${title} is working`);
        const tools = node('div');
        tools.className = 'avr-actions';
        tools.append(select, mic);
        const detail = node('details');
        detail.open = expanded.has(agent.id);
        detail.ontoggle = () => { if (detail.open) expanded.add(agent.id); else expanded.delete(agent.id); };
        const summary = node('summary', 'Session details');
        summary.setAttribute('aria-label', `Session details for ${title}`);
        const shortcuts = node('div');
        shortcuts.className = 'avr-actions';
        const chat = button('Open chat', 'chat');
        const full = button('Full session', 'arrow');
        chat.onclick = () => void interact('chat', agent.id);
        full.onclick = () => void interact('full', agent.id);
        shortcuts.append(chat, full);
        const agentId = node('small', agent.id);
        agentId.className = 'avr-muted';
        detail.append(summary, agentId, shortcuts);
        const heading = node('div');
        heading.className = 'avr-agent-heading';
        heading.append(node('h3', title), activity);
        card.append(heading, progress, tools, detail);
        roster.append(card);
        recipient.append(Object.assign(node('option', agents.filter(row => titleFor(row) === title).length > 1 ? `${title} (${agent.id})` : title), { value: agent.id }));
        cards.set(agent.id, { mic, activity, progress, select, chat, full, card, detail });
      }
      recipient.value = agents.some(row => row.id === old) ? old : '';
      if (agents.length) wanted = '';
    }
    update();
  }

  async function interact(action: 'send' | 'chat' | 'full', id = recipient.value) {
    const submit = action === 'send';
    const agent = host.agents.rows.find(row => row.id === id);
    const message = draft.value.trim();
    if (!alive() || !agent || busy || active || (submit && !message)) return;
    busy = true;
    say(submit ? `Sending to ${titleFor(agent)}…` : `Opening ${titleFor(agent)}…`);
    update();
    try {
      let key = keys.get(agent.id);
      if (!key) {
        key = (await host.sessions.create({ agentId: agent.id, displayName: `Voice Room · ${titleFor(agent)}` })) ?? undefined;
        if (!alive()) return;
        if (!key) throw new Error('The Gateway did not create the session.');
        keys.set(agent.id, key);
        remember();
      }
      if (submit) {
        if (retry?.sessionKey !== key || retry.message !== message) retry = { sessionKey: key, message, idempotencyKey: crypto.randomUUID() };
        await host.request('chat.send', retry);
        if (!alive()) return;
        retry = undefined;
        draft.value = '';
        say(`Message accepted for ${titleFor(agent)}. Follow the reply in chat.`);
      }
      update();
      // On a phone the chat dock covers the whole room, so only open it when asked.
      if (submit && window.matchMedia?.('(max-width: 768px)').matches) {
        say(`Sent to ${titleFor(agent)}. Tap Open chat to read the reply.`);
        return;
      }
      try {
        if (action !== 'full' && host.dock) host.dock.openSession({ sessionKey: key, agentId: agent.id, label: titleFor(agent), context: { page: PAGE } });
        else host.sessions.open({ sessionKey: key });
        if (!submit) say(`Opened ${titleFor(agent)}.`);
      } catch {
        say(submit ? `Sent to ${titleFor(agent)}, but the chat could not open here. Find it in your sessions.` : 'The chat could not open here. Find it in your sessions.');
      }
    } catch (error) {
      if (/archived|not found|unknown session/i.test(String(error))) { keys.delete(agent.id); remember(); }
      say(`Room action could not be confirmed: ${host.redact(error instanceof Error ? error.message : String(error))}`);
    }
    finally { busy = false; update(); }
  }
  form.onsubmit = (event) => { event.preventDefault(); void interact('send'); };
  open.onclick = () => void interact('chat');
  const sub = host.sessions.observe({ configuredAgentsOnly: true, limit: 100 }, ({ result, error }) => {
    if (result) sessions = result.sessions;
    statusUnavailable = Boolean(error);
    update();
  });
  const unsubscribe = host.subscribe(render);
  refresh.onclick = async () => {
    if (refreshing || busy || active) return;
    refreshing = true;
    update();
    try { await Promise.all([host.agents.refresh(), sub.refresh()]); render(); say('Agents and session status refreshed.'); }
    catch { say('Could not refresh the room. Check your connection and try again.'); }
    finally { refreshing = false; update(); }
  };
  // Leaving the page ends capture but keeps what was said.
  const onHide = () => { if (document.hidden) active?.capture?.stop(); };
  document.addEventListener('visibilitychange', onHide);
  render();
  void host.agents.refresh().then(render, () => say('Could not load agents. Try Refresh.'));
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    endTake();
    signal.removeEventListener('abort', dispose);
    document.removeEventListener('visibilitychange', onHide);
    unsubscribe();
    sub.dispose();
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
