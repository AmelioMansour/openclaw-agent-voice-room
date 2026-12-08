/** Spoken replies, strictly one at a time, using the device's own voices. */
export type Line = { agentId: string; text: string; seat: number };

const PITCHES = [1, 0.85, 1.2, 0.95, 1.1, 0.78];

export function createVoice(onChange: (speaking: string | null, waiting: readonly string[]) => void) {
  const synth = window.speechSynthesis;
  const Utterance = window.SpeechSynthesisUtterance;
  const supported = Boolean(synth && Utterance);
  let queue: Line[] = [];
  let current: { line: Line; timer: number } | undefined;
  let blocked = false;
  const report = () => onChange(current?.line.agentId ?? null, queue.map(line => line.agentId));
  const done = (line: Line) => {
    if (current?.line !== line) return;
    window.clearTimeout(current.timer);
    current = undefined;
    next();
  };
  function next() {
    if (!supported || current || blocked || !queue.length) { report(); return; }
    const line = queue.shift()!;
    const utterance = new Utterance(line.text);
    const voices = synth.getVoices().filter(voice => voice.lang?.toLowerCase().startsWith('en') && voice.localService !== false);
    if (voices.length) utterance.voice = voices[line.seat % voices.length]!;
    utterance.pitch = PITCHES[line.seat % PITCHES.length]!;
    utterance.rate = 1.08;
    utterance.onend = utterance.onerror = () => done(line);
    // Some mobile browsers never fire "end"; never let that stall everyone else.
    current = { line, timer: window.setTimeout(() => { synth.cancel(); done(line); }, 4000 + line.text.length * 100) };
    synth.speak(utterance);
    report();
  }
  const stopCurrent = () => {
    if (!current) return;
    window.clearTimeout(current.timer);
    current = undefined;
    synth.cancel();
  };
  return {
    supported,
    get speaking() { return current?.line.agentId ?? null; },
    /** Mobile browsers only speak after a tap has started speech once. */
    unlock() {
      if (!supported || current) return;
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
  };
}
