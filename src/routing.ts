export type Agent = { id: string; name?: string; identity?: { name?: string } };
export const PAGE = 'agent-voice-room';
/** Upload bounds: plugin session actions cap each JSON string at 64 KiB. */
export const CHUNK_CHARS = 60_000;
export const MAX_CHUNKS = 100;
export const MAX_TEXT = 8000;
export const titleFor = (agent: Agent) => agent.identity?.name?.trim() || agent.name?.trim() || agent.id;
const words = (text: string) => [...text.matchAll(/[\p{L}\p{M}\p{N}]+/gu)];
const fold = (text: string) => text.normalize('NFKC').toLowerCase();

/**
 * Whole-word prefix that ignores spacing, so speech like "Desk Buddy" finds "DeskBuddy".
 * The longest matching alias wins only if it names one agent.
 */
export function resolveName(transcript: string, agents: readonly Agent[]) {
  const tokens = words(transcript);
  const offset = /^(hey|hi|hello|okay|ok)$/i.test(tokens[0]?.[0] ?? '') ? 1 : 0;
  let longest = 0;
  let end = 0;
  const matches = new Set<string>();
  for (const agent of agents) {
    for (const label of [agent.id, agent.name, agent.identity?.name]) {
      const alias = words(label ?? '').map(token => fold(token[0])).join('');
      if (!alias || alias.length < longest) continue;
      let spoken = '';
      let last = offset;
      while (last < tokens.length && spoken.length < alias.length) spoken += fold(tokens[last++]![0]);
      if (spoken !== alias) continue;
      if (alias.length > longest) matches.clear();
      longest = alias.length;
      end = last - 1;
      matches.add(agent.id);
    }
  }
  if (matches.size !== 1) return { text: transcript.trim(), reason: matches.size ? 'ambiguous' : 'unknown' } as const;
  const last = tokens[end]!;
  return { agentId: [...matches][0]!, text: transcript.slice(last.index + last[0].length).replace(/^[\s,:;.?!–—-]+/u, '').trim() } as const;
}
