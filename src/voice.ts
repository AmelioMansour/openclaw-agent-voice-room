/** Spoken replies, strictly one at a time: Gateway-synthesized audio when available, else device voices. */
export type Line = { agentId: string; text: string; seat: number };
/** Returns encoded audio for a line, or null to use the device voice. */
export type Synthesize = (line: Line) => Promise<ArrayBuffer> | null;

const PITCHES = [1, 0.85, 1.2, 0.95, 1.1, 0.78];
const SYNTH_TIMEOUT_MS = 20_000;

type Job = { line: Line; audible: boolean; timer?: number; source?: AudioBufferSourceNode };

export function createVoice(onChange: (speaking: string | null, waiting: readonly string[]) => void, synthesize: Synthesize, onFallback: () => void) {
  const synth = window.speechSynthesis;
  const Utterance = window.SpeechSynthesisUtterance;
  const device = Boolean(synth && Utterance);
  const supported = device || typeof globalThis.AudioContext === 'function';
  let context: AudioContext | undefined;
  let queue: Line[] = [];
  let current: Job | undefined;
  let blocked = false;

  const report = () => onChange(
    current?.audible ? current.line.agentId : null,
    [...(current && !current.audible ? [current.line] : []), ...queue].map(line => line.agentId),
  );
  const done = (job: Job) => {
    if (current !== job) return;
    window.clearTimeout(job.timer);
    current = undefined;
    next();
  };

  function onDevice(job: Job) {
    if (!device) { done(job); return; }
    const utterance = new Utterance(job.line.text);
    const voices = synth.getVoices().filter(voice => voice.lang?.toLowerCase().startsWith('en') && voice.localService !== false);
    if (voices.length) utterance.voice = voices[job.line.seat % voices.length]!;
    utterance.pitch = PITCHES[job.line.seat % PITCHES.length]!;
    utterance.rate = 1.08;
    utterance.onend = utterance.onerror = () => done(job);
    job.audible = true;
    // Some mobile browsers never fire "end"; never let that stall everyone else.
    job.timer = window.setTimeout(() => { synth.cancel(); done(job); }, 4000 + job.line.text.length * 100);
    synth.speak(utterance);
    report();
  }

  async function fromAudio(job: Job, audio: Promise<ArrayBuffer>) {
    let buffer: AudioBuffer | undefined;
    try {
      let timer = 0;
      const bytes = await Promise.race([
        audio,
        new Promise<never>((_, reject) => { timer = window.setTimeout(() => reject(new Error('timeout')), SYNTH_TIMEOUT_MS); }),
      ]).finally(() => window.clearTimeout(timer));
      context ??= new AudioContext();
      buffer = await context.decodeAudioData(bytes);
    } catch {
      if (current === job) onFallback();
    }
    if (current !== job) return;
    // The user started talking while this was being prepared: wait for them to finish.
    if (blocked) {
      current = undefined;
      queue.unshift(job.line);
      report();
      return;
    }
    if (!buffer) { onDevice(job); return; }
    const source = context!.createBufferSource();
    source.buffer = buffer;
    source.connect(context!.destination);
    source.onended = () => done(job);
    job.source = source;
    job.audible = true;
    job.timer = window.setTimeout(() => { stopSource(job); done(job); }, 4000 + buffer.duration * 1000);
    void context!.resume();
    source.start();
    report();
  }

  const stopSource = (job: Job) => {
    if (!job.source) return;
    job.source.onended = null;
    try { job.source.stop(); } catch { /* already ended */ }
  };

  function next() {
    if (!supported || current || blocked || !queue.length) { report(); return; }
    const job: Job = { line: queue.shift()!, audible: false };
    current = job;
    const audio = synthesize(job.line);
    if (!audio) { onDevice(job); return; }
    report();
    void fromAudio(job, audio);
  }

  const stopCurrent = () => {
    const job = current;
    if (!job) return;
    window.clearTimeout(job.timer);
    current = undefined;
    if (job.source) stopSource(job);
    else if (job.audible) synth.cancel();
  };

  return {
    supported,
    /** Mobile browsers only play sound after a tap has started it once. */
    unlock() {
      if (typeof globalThis.AudioContext === 'function') {
        context ??= new AudioContext();
        void context.resume();
      }
      if (!device || current) return;
      const silent = new Utterance(' ');
      silent.volume = 0;
      synth.speak(silent);
    },
    add(line: Line) {
      // A newer reply from the same agent replaces the one still waiting.
      queue = [...queue.filter(item => item.agentId !== line.agentId), line];
      next();
    },
    /** While the user is talking nobody starts. */
    setBlocked(value: boolean) {
      if (blocked === value) return;
      blocked = value;
      if (!value) next();
    },
    /** Stop the current speaker and let the next one go. */
    skip() { stopCurrent(); next(); },
    clear() { queue = []; stopCurrent(); report(); },
    close() {
      queue = [];
      stopCurrent();
      void context?.close();
      context = undefined;
    },
  };
}
