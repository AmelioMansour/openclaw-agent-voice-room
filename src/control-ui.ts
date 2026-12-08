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
const button = (text: string) => Object.assign(node('button', text), { type: 'button' });

function mountRoom(container: HTMLElement, host: ControlUiHost, signal: AbortSignal) {
  const root = node('section');
  root.className = 'agent-voice-room';
  const roster = node('div');
  roster.className = 'avr-roster';
  const note = node('output');
  note.setAttribute('aria-live', 'polite');
  const browser = window as Window & { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  const Speech = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
  const consent = Object.assign(node('input'), { type: 'checkbox', disabled: !Speech });
  const micLabel = node('label');
  micLabel.append(consent, Speech ? ' Enable microphone. Your browser may send audio to its speech service.' : ' Voice recognition is unavailable here. You can still type.');
  const form = node('form');
  const recipientLabel = node('label', 'Send to ');
  const recipient = node('select');
  recipientLabel.append(recipient);
  const draft = Object.assign(node('textarea'), { rows: 4, maxLength: 8000, placeholder: 'Review or type your message here' });
  draft.setAttribute('aria-label', 'Message draft');
  const send = Object.assign(button('Send message'), { type: 'submit' });
  const open = button('Open chat');
  const nameMic = button('Hold to say a name');
  const refresh = button('Refresh agents');
  const actions = node('div');
  actions.className = 'avr-actions';
  actions.append(send, open);
  form.append(recipientLabel, draft, actions);
  root.append(node('h1', 'Agent Voice Room'), node('p', 'Hold an agent’s microphone, or hold “Say a name” and start with “Hey [agent name]”. Review your draft before sending.'), micLabel, nameMic, refresh, roster, form, note);
  container.append(root);

  const keys = new Map<string, string>();
  let sessions: readonly ControlUiSession[] = [];
  let active: { mic: Recognition; button: HTMLButtonElement; timer: number; stopping: boolean } | undefined;
  let busy = false;
  let disposed = false;
  let retry: { sessionKey: string; message: string; idempotencyKey: string } | undefined;
  let agentSignature = '';
  const alive = () => !disposed && !signal.aborted;
  const say = (text: string) => { if (alive()) note.textContent = text; };
  const cards = new Map<string, { mic: HTMLButtonElement; activity: HTMLOutputElement; progress: HTMLProgressElement; select: HTMLButtonElement }>();
  function update() {
    if (!alive()) return;
    const selected = Boolean(host.agents.rows.some(row => row.id === recipient.value));
    const talkDisabled = !Speech || !consent.checked || busy;
    nameMic.disabled = talkDisabled || !cards.size;
    send.disabled = busy || !!active || !selected || !draft.value.trim();
    open.disabled = busy || !!active || !selected;
    recipient.disabled = busy || !!active;
    draft.readOnly = busy || !!active;
    for (const [id, card] of cards) {
      const row = sessions.find(session => session.key === keys.get(id));
      card.mic.disabled = talkDisabled;
      card.select.disabled = busy || !!active;
      const working = !!row?.hasActiveRun || row?.status === 'running' || row?.status === 'queued';
      card.progress.hidden = !working;
      card.activity.value = row?.status === 'queued' ? 'Queued' : working ? 'Running' : row?.status ?? (keys.has(id) ? 'Chat opened' : 'No room chat yet');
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
    mic.continuous = true;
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
      trigger.setPointerCapture(event.pointerId);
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
      for (const agent of agents) {
        const card = node('article');
        const title = titleFor(agent);
        const select = button(`Select ${title}`);
        select.onclick = () => { recipient.value = agent.id; update(); };
        const mic = button('Hold to talk');
        mic.setAttribute('aria-label', `Hold to talk to ${title}`);
        bindMic(mic, agent.id);
        const activity = node('output');
        const progress = node('progress');
        progress.setAttribute('aria-label', `${title} is working`);
        card.append(node('h2', title), node('small', agent.id), activity, progress, select, mic);
        roster.append(card);
        recipient.append(Object.assign(node('option', `${title} (${agent.id})`), { value: agent.id }));
        cards.set(agent.id, { mic, activity, progress, select });
      }
      recipient.value = agents.some(row => row.id === old) ? old : '';
    }
    update();
  }

  async function interact(submit: boolean) {
    const agent = host.agents.rows.find(row => row.id === recipient.value);
    const message = draft.value.trim();
    if (!alive() || !agent || busy || active || (submit && !message)) return;
    busy = true;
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
      if (host.dock) host.dock.openSession({ sessionKey: key, agentId: agent.id, label: titleFor(agent), context: { page: PAGE } });
      else host.sessions.open({ sessionKey: key });
    } catch (error) { say(`Room action could not be confirmed: ${host.redact(error instanceof Error ? error.message : String(error))}`); }
    finally { busy = false; update(); }
  }
  form.onsubmit = (event) => { event.preventDefault(); void interact(true); };
  open.onclick = () => void interact(false);
  const sub = host.sessions.observe({ configuredAgentsOnly: true, limit: 100 }, ({ result }) => {
    sessions = result?.sessions ?? [];
    update();
  });
  const unsubscribe = host.subscribe(render);
  refresh.onclick = () => void host.agents.refresh().catch(() => say('Could not refresh agents. Check the Gateway connection.'));
  const onHide = () => { if (document.hidden) endCapture('Recording canceled.'); };
  document.addEventListener('visibilitychange', onHide);
  render();
  refresh.click();
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    endCapture();
    signal.removeEventListener('abort', dispose);
    document.removeEventListener('visibilitychange', onHide);
    unsubscribe();
    sub.dispose();
    root.remove();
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
