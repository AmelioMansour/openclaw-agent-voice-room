export type Agent = { id: string; name?: string; identity?: { name?: string } };
export const PAGE = 'agent-voice-room';
/** Upload bounds: plugin session actions cap each JSON string at 64 KiB. */
export const CHUNK_CHARS = 60_000;
export const MAX_CHUNKS = 100;
export const MAX_TEXT = 8000;
export const titleFor = (agent: Agent) => agent.identity?.name?.trim() || agent.name?.trim() || agent.id;
const words = (text: string) => [...text.matchAll(/[\p{L}\p{M}\p{N}]+/gu)];
const fold = (text: string) => text.normalize('NFKC').toLowerCase();

/** Exact whole-word prefix; longest matching alias wins only if unique. */
export function resolveName(transcript: string, agents: readonly Agent[]) {
  const tokens = words(transcript);
  const offset = /^(hey|okay|ok)$/i.test(tokens[0]?.[0] ?? '') ? 1 : 0;
  let longest = 0;
  const matches = new Set<string>();
  for (const agent of agents) {
    for (const label of [agent.id, agent.name, agent.identity?.name]) {
      const alias = words(label ?? '');
      if (!alias.length || alias.length < longest) continue;
      if (!alias.every((token, i) => fold(token[0]) === fold(tokens[offset + i]?.[0] ?? ''))) continue;
      if (alias.length > longest) matches.clear();
      longest = alias.length;
      matches.add(agent.id);
    }
  }
  if (matches.size !== 1) return { text: transcript.trim(), reason: matches.size ? 'ambiguous' : 'unknown' } as const;
  const last = tokens[offset + longest - 1]!;
  return { agentId: [...matches][0]!, text: transcript.slice(last.index + last[0].length).replace(/^[\s,:;.?!–—-]+/u, '').trim() } as const;
}
