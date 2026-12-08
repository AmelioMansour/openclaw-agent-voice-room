export type Chunk = { uploadId: string; index: number; total: number; mime: string; data: string; names?: string[] };

const MAX_PENDING = 8;
const TTL_MS = 120_000;

/** Holds partial recordings in memory only until the last chunk arrives or they expire. */
export function createUploads(transcribe: (audio: Buffer, mime: string, names: string[]) => Promise<string>, now = Date.now) {
  const pending = new Map<string, { parts: (string | undefined)[]; mime: string; at: number }>();
  return async ({ uploadId, index, total, mime, data, names = [] }: Chunk) => {
    for (const [id, upload] of pending) if (now() - upload.at > TTL_MS) pending.delete(id);
    let upload = pending.get(uploadId);
    if (!upload) {
      if (pending.size >= MAX_PENDING) throw new Error('Too many recordings are uploading. Try again in a moment.');
      upload = { parts: Array<string | undefined>(total).fill(undefined), mime, at: now() };
      pending.set(uploadId, upload);
    }
    if (upload.parts.length !== total || index >= total || upload.mime !== mime) {
      pending.delete(uploadId);
      throw new Error('The recording upload was inconsistent. Try again.');
    }
    upload.parts[index] = data;
    if (upload.parts.includes(undefined)) return { done: false, text: '' };
    pending.delete(uploadId);
    return { done: true, text: await transcribe(Buffer.from(upload.parts.join(''), 'base64'), mime, names) };
  };
}
