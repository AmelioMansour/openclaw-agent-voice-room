/** The open microphone used during a call: raw samples, cut into utterances at pauses. */
export const RATE = 16_000;

export function downsample(input: Float32Array, from: number) {
  const ratio = from / RATE;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.max(start + 1, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j]!;
    out[i] = sum / (end - start);
  }
  return out;
}

export function join(frames: Float32Array[]) {
  const out = new Float32Array(frames.reduce((size, frame) => size + frame.length, 0));
  let at = 0;
  for (const frame of frames) { out.set(frame, at); at += frame.length; }
  return out;
}

const PAUSE_SECONDS = 1.3;
const LIMIT_SECONDS = 45;
const MIN_VOICE_SECONDS = 0.35;
const PREROLL_FRAMES = 5;

/** Energy-based voice detection with an adaptive noise floor. Pure, so it can be tested. */
export function createSegmenter() {
  let floor = 0.005;
  let before: Float32Array[] = [];
  let frames: Float32Array[] = [];
  let loudRun = 0;
  let quiet = 0;
  let voiced = 0;
  let total = 0;
  let speaking = false;
  const reset = () => { before = []; frames = []; loudRun = quiet = voiced = total = 0; speaking = false; };
  return {
    get speaking() { return speaking; },
    reset,
    /** Returns a finished utterance, or undefined while there is none. */
    push(frame: Float32Array) {
      if (!frame.length) return undefined;
      let sum = 0;
      for (const sample of frame) sum += sample * sample;
      const level = Math.sqrt(sum / frame.length);
      const seconds = frame.length / RATE;
      const loud = level > Math.max(0.012, floor * 3);
      floor = level < floor ? level : floor * 0.99 + Math.min(level, 0.05) * 0.01;
      if (!speaking) {
        before.push(frame);
        if (before.length > PREROLL_FRAMES) before.shift();
        loudRun = loud ? loudRun + 1 : 0;
        if (loudRun >= 2) {
          speaking = true;
          frames = before;
          before = [];
          voiced = seconds * loudRun;
          total = frames.reduce((size, item) => size + item.length, 0) / RATE;
        }
        return undefined;
      }
      frames.push(frame);
      total += seconds;
      if (loud) { voiced += seconds; quiet = 0; } else quiet += seconds;
      if (quiet < PAUSE_SECONDS && total < LIMIT_SECONDS) return undefined;
      const utterance = voiced >= MIN_VOICE_SECONDS ? join(frames) : undefined;
      reset();
      return utterance;
    },
  };
}

type Recorder = { close: () => void };

/** Call from a tap so mobile browsers allow audio to start. */
export async function openMicrophone(onFrame: (samples: Float32Array) => void, onEnded: () => void): Promise<Recorder> {
  const context = new AudioContext();
  const resumed = context.resume();
  let stream: MediaStream | undefined;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    await resumed;
    await context.resume();
    const source = context.createMediaStreamSource(stream);
    // ScriptProcessor is deprecated but works everywhere without loading a separate worklet file.
    const processor = context.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = event => onFrame(downsample(event.inputBuffer.getChannelData(0), context.sampleRate));
    source.connect(processor);
    processor.connect(context.destination);
    const live = stream;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      processor.onaudioprocess = null;
      source.disconnect();
      processor.disconnect();
      live.getTracks().forEach(track => track.stop());
      void context.close();
    };
    live.getTracks().forEach(track => { track.onended = () => { if (!closed) { close(); onEnded(); } }; });
    return { close };
  } catch (error) {
    stream?.getTracks().forEach(track => track.stop());
    void context.close();
    throw error;
  }
}
