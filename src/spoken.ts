const MAX_SHOWN = 4000;

/** The reply as plain readable text for a tile, keeping its lines and leaving out the spoken line. */
export function readable(reply: string) {
  const text = reply
    .replace(/^[ \t>*_#-]*spoken[*_ \t]*:.*$/gim, '')
    .replace(/```[^\n]*\n?/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^([ \t]*)[-*+][ \t]+/gm, '$1• ')
    .replace(/\*\*|__|`/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}…\n\nOpen the chat for the rest.` : text;
}

/** Turns chat markdown into something worth saying aloud, and keeps it short. */
export const MAX_SPOKEN = 240;
export const SHORT_ENOUGH = 160;
/**
 * Appended to a message while voice is on. It is visible in the chat on purpose: adding it invisibly
 * would require granting the plugin read access to conversations.
 */
export const ROOM_NOTE = '(Voice room: end your reply with one line starting "Spoken:", under 25 words, with the result and anything I need to decide.)';
/** The agent's own one-line version if it wrote one, otherwise the opening of its reply. */
export function toSpoken(reply: string) {
  const own = [...reply.matchAll(/^[ \t>*_#-]*spoken[*_ \t]*:[*_ \t]*(.+?)[*_ \t]*$/gim)].at(-1)?.[1];
  const line = own ? speakable(own) : '';
  if (line) return line.length > MAX_SPOKEN ? opening(line) : line;
  return opening(speakable(reply)) || 'Done. Details are in the chat.';
}

export function speakable(text: string) {
  return text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^\s*(#{1,6}|[-*+]|\d+\.|>)\s+/gm, '')
    .replace(/^\s*\|.*\|\s*$/gm, ' ')
    .replace(/[`*_~#]/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Used when no model summary is available: the opening sentences, never a whole report. */
export function opening(text: string) {
  if (text.length <= SHORT_ENOUGH) return text;
  const sentences = text.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) ?? [text];
  let out = '';
  for (const sentence of sentences.slice(0, 2)) {
    if (out && out.length + sentence.length > SHORT_ENOUGH) break;
    out += sentence;
  }
  out = out.trim();
  if (out.length > SHORT_ENOUGH) out = `${out.slice(0, SHORT_ENOUGH).replace(/\s+\S*$/, '')}…`;
  return `${out} The rest is in the chat.`;
}
