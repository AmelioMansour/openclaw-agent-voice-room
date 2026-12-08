/** Microphone capture that never silently discards audio: it ends only on stop, cancel, or the time limit. */
export type Capture = { stop: () => void; cancel: () => void };

export const MAX_SECONDS = 60;
const TYPES = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];

export const canRecord = () => typeof navigator.mediaDevices?.getUserMedia === 'function' && typeof window.MediaRecorder === 'function';

export function describeMicError(error: unknown) {
  const name = (error as { name?: string })?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Microphone access is blocked. Allow it for this site in your browser settings.';
  if (name === 'NotFoundError') return 'No microphone was found.';
  if (name === 'NotReadableError') return 'The microphone is busy in another app.';
  return 'Could not start the microphone.';
}

export async function startRecording(done: (audio: Blob, limited: boolean) => void, failed: (message: string) => void): Promise<Capture> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const release = () => stream.getTracks().forEach(track => track.stop());
  try {
    const mimeType = TYPES.find(type => window.MediaRecorder.isTypeSupported?.(type));
    const recorder = new window.MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 32_000 });
    const parts: Blob[] = [];
    let canceled = false;
    let limited = false;
    let timer = 0;
    const stop = () => { if (recorder.state !== 'inactive') recorder.stop(); };
    recorder.ondataavailable = event => { if (event.data.size) parts.push(event.data); };
    recorder.onstop = () => {
      window.clearTimeout(timer);
      release();
      if (!canceled) done(new Blob(parts, { type: recorder.mimeType || parts[0]?.type || mimeType || 'audio/webm' }), limited);
    };
    recorder.onerror = () => {
      canceled = true;
      window.clearTimeout(timer);
      release();
      failed('Recording failed. Try again.');
    };
    recorder.start();
    timer = window.setTimeout(() => { limited = true; stop(); }, MAX_SECONDS * 1000);
    return { stop, cancel: () => { canceled = true; window.clearTimeout(timer); stop(); release(); } };
  } catch (error) {
    release();
    throw error;
  }
}

export async function toBase64(audio: Blob) {
  const bytes = new Uint8Array(await audio.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** 16 kHz mono PCM WAV: one format for every browser. MediaRecorder WebM returned no transcript in testing. */
export function encodeWav(samples: Float32Array, rate: number) {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (offset: number, value: string) => [...value].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sample)) * 0x7fff, true));
  return new Blob([view.buffer], { type: 'audio/wav' });
}

/** Returns null for a silent recording, so silence is never sent for transcription. */
export async function toUploadable(audio: Blob) {
  let samples: Float32Array;
  let decoder: AudioContext | undefined;
  try {
    decoder = new AudioContext();
    const decoded = await decoder.decodeAudioData(await audio.arrayBuffer());
    const resampler = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * 16_000)), 16_000);
    const source = resampler.createBufferSource();
    source.buffer = decoded;
    source.connect(resampler.destination);
    source.start();
    samples = (await resampler.startRendering()).getChannelData(0);
  } catch (error) {
    if (/^audio\/(mp4|wav)/.test(audio.type)) return audio;
    throw error;
  } finally {
    await decoder?.close();
  }
  return samples.some(sample => Math.abs(sample) > 0.005) ? encodeWav(samples, 16_000) : null;
}
