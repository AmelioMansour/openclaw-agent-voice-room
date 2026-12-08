import { defineControlUiPlugin, type ControlUiHost, type ControlUiSession } from 'openclaw/plugin-sdk/control-ui';
import { PAGE, resolveName, titleFor } from './routing.js';
import './control-ui.css';

interface Recognition {
  lang: string;
  continuous: boolean;
  onresult: ((event: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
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
  const browser = window as Window & { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  const Speech = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
  const consent = Object.assign(node('input'), { type: 'checkbox', disabled: !Speech });
  const micLabel = node('label');
  micLabel.className = 'avr-toggle';
  micLabel.append(consent, node('span', 'Microphone'));
  const privacy = node('p', Speech ? 'Your browser may process audio with its speech service.' : 'Voice is unavailable in this browser. You can still type.');
  privacy.className = 'avr-muted';
  const form = node('form');
  const recipientLabel = node('label', 'Send to ');
  const recipient = node('select');
  recipientLabel.append(recipient);
  const draft = Object.assign(node('textarea'), { rows: 2, maxLength: 8000, placeholder: 'Type a message or review your transcript' });
  draft.setAttribute('aria-label', 'Message draft');
  const send = Object.assign(button('Send message', 'send'), { type: 'submit', className: 'avr-primary' });
  const open = button('Open chat', 'chat');
  const nameMic = button('Hold to say a name', 'mic');
  const refresh = button('Refresh', 'refresh');
  refresh.setAttribute('aria-label', 'Refresh agents');
  const micRow = node('div');
  micRow.className = 'avr-actions';
  micRow.append(micLabel, nameMic);
  const header = node('header');
  header.className = 'avr-heading';
  header.append(node('h1', 'Agent Voice Room'), node('p', 'Hold to talk, or say “Hey [agent name]” to choose who gets the draft.'));
  const rosterHeader = node('div');
  rosterHeader.className = 'avr-roster-heading';
  const rosterTitle = node('h2', 'Agents');
  rosterHeader.append(rosterTitle, refresh);
  const actions = node('div');
  actions.className = 'avr-actions';
  actions.append(send, open);
  form.append(micRow, privacy, recipientLabel, draft, actions, note);
  root.append(header, form, rosterHeader, roster);
  frame.append(root);
  container.append(frame);

  const keys = new Map<string, string>();
  let sessions: readonly ControlUiSession[] = [];
  let active: { mic: Recognition; button: HTMLButtonElement; timer: number; stopping: boolean } | undefined;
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
    const talkDisabled = !Speech || !consent.checked || busy;
    nameMic.disabled = talkDisabled || !cards.size || (!!active && active.button !== nameMic);
    refresh.disabled = refreshing || busy || !!active;
    refresh.setAttribute('aria-busy', String(refreshing));
    send.disabled = busy || !!active || !selected || !draft.value.trim();
    open.disabled = busy || !!active || !selected;
    recipient.disabled = busy || !!active;
    draft.readOnly = busy || !!active;
    for (const [id, card] of cards) {
      const row = sessions.find(session => session.key === keys.get(id));
      card.mic.disabled = talkDisabled || (!!active && active.button !== card.mic);
      card.select.disabled = card.chat.disabled = card.full.disabled = busy || !!active;
      card.select.setAttribute('aria-pressed', String(id === recipient.value));
      card.card.dataset.selected = String(id === recipient.value);
      const working = !statusUnavailable && (!!row?.hasActiveRun || row?.status === 'running' || row?.status === 'queued');
      card.progress.hidden = !working;
      card.activity.value = !keys.has(id) ? 'No room session' : statusUnavailable ? 'Status unavailable' : row?.status === 'queued' ? 'Queued' : working ? 'Running' : row?.status ? row.status[0].toUpperCase() + row.status.slice(1) : 'Session ready';
      card.activity.dataset.state = working ? 'active' : row?.status === 'failed' && !statusUnavailable ? 'error' : 'idle';
    }
  }
  function endCapture(message?: string) {
    if (!active) return;
    const { mic, button: trigger, timer } = active;
    active = undefined;
    window.clearTimeout(timer);
    trigger.setAttribute('aria-pressed', 'false');
    mic.onend = mic.onresult = mic.onerror = null;
    try { mic.abort(); } catch { /* already stopped */ }
    if (message) say(message);
    update();
  }
  function startCapture(trigger: HTMLButtonElement, agentId?: string) {
    if (!alive() || !Speech || !consent.checked || active || busy) return;
    if (draft.value.trim()) { say('Send or clear the current draft before recording.'); return; }
    const mic = new Speech();
    mic.lang = host.locale || navigator.language;
    mic.continuous = false;
    let text = '';
    active = { mic, button: trigger, timer: window.setTimeout(() => endCapture('Recording timed out. Try a shorter message.'), 30_000), stopping: false };
    trigger.setAttribute('aria-pressed', 'true');
    mic.onresult = (event) => {
      text = Array.from(event.results).filter(result => result.isFinal).map(result => result[0].transcript.trim()).join(' ');
    };
    mic.onerror = ({ error }) => endCapture(`Microphone: ${error}. You can also type.`);
    mic.onend = () => {
      if (!alive() || active?.mic !== mic) return;
      endCapture();
      if (!text.trim()) { say('No speech recognized. Try again or type.'); return; }
      const route = agentId ? { agentId, text } : resolveName(text, host.agents.rows);
      recipient.value = route.agentId ?? '';
      draft.value = route.text.slice(0, draft.maxLength);
      say(route.agentId ? (draft.value ? 'Review your transcript and send when ready.' : 'Agent matched. Add a message or open the chat.') : 'No unique agent name matched. Choose the recipient manually.');
      update();
      form.scrollIntoView?.({ block: 'nearest' });
    };
    try { mic.start(); say('Listening… Release to review.'); update(); } catch { endCapture('Could not start the microphone. You can still type.'); }
  }
  function stopCapture(trigger: HTMLButtonElement) {
    if (active?.button !== trigger || active.stopping) return;
    active.stopping = true;
    say('Transcribing…');
    try { active.mic.stop(); } catch { endCapture('Could not finish recording.'); }
  }
  function bindMic(trigger: HTMLButtonElement, id?: string) {
    trigger.setAttribute('aria-pressed', 'false');
    trigger.onpointerdown = (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      if (!trigger.disabled) trigger.setPointerCapture?.(event.pointerId);
      startCapture(trigger, id);
    };
    trigger.onpointerup = (event) => { if (event.isPrimary) stopCapture(trigger); };
    trigger.onpointercancel = () => { if (active?.button === trigger) endCapture('Recording canceled.'); };
    trigger.onlostpointercapture = () => { if (active?.button === trigger && !active.stopping) endCapture('Recording canceled.'); };
    trigger.onkeydown = (event) => {
      if (event.key !== ' ' && event.key !== 'Enter') return;
      event.preventDefault();
      if (!event.repeat) startCapture(trigger, id);
    };
    trigger.onkeyup = (event) => {
      if (event.key !== ' ' && event.key !== 'Enter') return;
      event.preventDefault();
      stopCapture(trigger);
    };
    trigger.oncontextmenu = (event) => { if (consent.checked) event.preventDefault(); };
    trigger.onblur = () => { if (active?.button === trigger && !active.stopping) endCapture('Recording canceled.'); };
  }
  bindMic(nameMic);
  consent.onchange = () => { if (!consent.checked) endCapture('Microphone disabled.'); update(); };
  recipient.onchange = draft.oninput = update;

  function render() {
    if (!alive()) return;
    const agents = host.agents.rows;
    const signature = JSON.stringify(agents.map(agent => [agent.id, titleFor(agent)]));
    if (signature !== agentSignature) {
      agentSignature = signature;
      endCapture();
      const old = recipient.value;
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
      }
      if (submit) {
        if (retry?.sessionKey !== key || retry.message !== message) retry = { sessionKey: key, message, idempotencyKey: crypto.randomUUID() };
        await host.request('chat.send', retry);
        if (!alive()) return;
        retry = undefined;
        draft.value = '';
        say(`Message accepted for ${titleFor(agent)}. Follow the reply in chat.`);
      }
      if (action !== 'full' && host.dock) host.dock.openSession({ sessionKey: key, agentId: agent.id, label: titleFor(agent), context: { page: PAGE } });
      else host.sessions.open({ sessionKey: key });
      if (!submit) say(`Opened ${titleFor(agent)}.`);
    } catch (error) { say(`Room action could not be confirmed: ${host.redact(error instanceof Error ? error.message : String(error))}`); }
    finally { busy = false; update(); }
  }
  form.onsubmit = (event) => { event.preventDefault(); void interact('send'); };
  open.onclick = () => void interact('chat');
  const sub = host.sessions.observe({ configuredAgentsOnly: true, limit: 100 }, ({ result, error }) => {
    sessions = result?.sessions ?? [];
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
  const onHide = () => { if (document.hidden) endCapture('Recording canceled.'); };
  document.addEventListener('visibilitychange', onHide);
  render();
  void host.agents.refresh().then(render, () => say('Could not load agents. Try Refresh.'));
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    endCapture();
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
