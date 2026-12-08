export type Agent = { id: string; name?: string; identity?: { name?: string; emoji?: string } };
export const PAGE = 'agent-voice-room';
/** Upload bounds: plugin session actions cap each JSON string at 64 KiB. */
export const CHUNK_CHARS = 60_000;
export const MAX_CHUNKS = 100;
export const MAX_TEXT = 8000;
export const titleFor = (agent: Agent) => agent.identity?.name?.trim() || agent.name?.trim() || agent.id;

type Token = { value: string; start: number; end: number };
type Alias = { value: string; agentId: string; strong: boolean };
type Mention = { ids: string[]; strong: boolean; end: number };
export type Part = { agentId: string; text: string };

const fold = (text: string) => text.normalize('NFKC').toLowerCase();

/** Tells the transcriber which names to expect, so "Ads and Site" is not heard as "Ads Insight". */
export const nameHint = (names: readonly string[]) => {
  const clean = names.map(name => name.replace(/[^\p{L}\p{N} _-]+/gu, ' ').trim()).filter(Boolean);
  const short = clean.flatMap(name => name.split(/\s+/).slice(1));
  return clean.length ? `Names that may be spoken: ${[...new Set([...clean, ...short, 'everyone'])].join(', ')}.` : undefined;
};

/** A transcriber given unclear audio can read the hint back; that is not something the user said. */
export const echoesHint = (text: string, hint: string | undefined) => {
  const spoken = words(text).map(token => token.value);
  return Boolean(hint) && spoken.length >= 4 && ` ${words(hint!).map(token => token.value).join(' ')} `.includes(` ${spoken.join(' ')} `);
};
const words = (text: string): Token[] => [...text.matchAll(/[\p{L}\p{M}\p{N}]+/gu)].map(match => ({ value: fold(match[0]), start: match.index, end: match.index + match[0].length }));
const FILLERS = new Set(['hey', 'hi', 'hello', 'ok', 'okay', 'alright', 'and', 'also', 'then', 'so', 'now', 'can', 'could', 'would', 'will', 'please', 'um', 'uh']);
const JOINERS = new Set(['and', 'plus']);
const EXCEPT = new Set(['except', 'but', 'besides']);
const SKIP_WORDS = new Set(['the', 'and', 'for', 'agent', 'bot', 'all']);
const EVERYONE = [['everyone'], ['everybody'], ['all', 'of', 'you'], ['you', 'all'], ['team']];

/** Full names and ids are strong. A word only one room member has ("Ads") is a weak, address-only alias. */
function aliasesFor(members: readonly Agent[]) {
  const aliases: Alias[] = [];
  const owners = new Map<string, Set<string>>();
  for (const agent of members) {
    for (const label of [agent.id, agent.name, agent.identity?.name]) {
      const value = words(label ?? '').map(token => token.value).join('');
      if (value) aliases.push({ value, agentId: agent.id, strong: true });
    }
    const parts = words(titleFor(agent).replace(/([a-z])([A-Z])/g, '$1 $2')).map(token => token.value);
    if (parts.length < 2) continue;
    for (const word of parts) {
      if (word.length < 3 || SKIP_WORDS.has(word)) continue;
      for (const form of [word, word.endsWith('s') ? word.slice(0, -1) : `${word}s`]) {
        if (!owners.has(form)) owners.set(form, new Set());
        owners.get(form)!.add(agent.id);
      }
    }
  }
  for (const [value, ids] of owners) if (ids.size === 1) aliases.push({ value, agentId: [...ids][0]!, strong: false });
  return aliases;
}

/** Longest alias starting at token i, ignoring spacing so "Desk Buddy" finds "DeskBuddy". */
function mentionAt(tokens: Token[], i: number, aliases: Alias[], members: readonly Agent[]): Mention | undefined {
  for (const phrase of EVERYONE) {
    if (phrase.every((word, j) => tokens[i + j]?.value === word)) return { ids: members.map(agent => agent.id), strong: false, end: i + phrase.length };
  }
  let best: { length: number; end: number; ids: Set<string>; strong: boolean } | undefined;
  for (const alias of aliases) {
    let spoken = '';
    let end = i;
    while (end < tokens.length && spoken.length < alias.value.length) spoken += tokens[end++]!.value;
    if (spoken !== alias.value) continue;
    if (!best || alias.value.length > best.length) best = { length: alias.value.length, end, ids: new Set(), strong: false };
    if (alias.value.length === best.length) {
      best.ids.add(alias.agentId);
      best.strong ||= alias.strong;
    }
  }
  // A name two agents share picks neither.
  return best && best.ids.size === 1 ? { ids: [...best.ids], strong: best.strong, end: best.end } : undefined;
}

/** Consecutive names ("Ads, Site and Store") form one address. */
function groupAt(text: string, tokens: Token[], i: number, aliases: Alias[], members: readonly Agent[]) {
  const ids: string[] = [];
  let end = i;
  let next = i;
  while (next < tokens.length) {
    const mention = mentionAt(tokens, next, aliases, members);
    if (!mention) break;
    ids.push(...mention.ids);
    end = next = mention.end;
    // "Everyone except Ads": leave the named ones out.
    if (mention.ids.length === members.length && members.length > 1 && EXCEPT.has(tokens[next]?.value ?? '')) {
      let at = next + 1;
      while (tokens[at]?.value === 'for' || tokens[at]?.value === 'the') at++;
      const out = new Set<string>();
      let named = mentionAt(tokens, at, aliases, members);
      while (named) {
        named.ids.forEach(id => out.add(id));
        end = at = named.end;
        while (JOINERS.has(tokens[at]?.value ?? '') || tokens[at]?.value === 'the') at++;
        named = /[.!?;,]/.test(text.slice(tokens[end - 1]!.end, tokens[end]?.start ?? text.length)) ? undefined : mentionAt(tokens, at, aliases, members);
      }
      if (out.size) return { ids: ids.filter(id => !out.has(id)), end };
    }
    // "Ads. Site check this" is two sentences, not one list.
    if (/[.!?;]/.test(text.slice(tokens[end - 1]!.end, tokens[end]?.start ?? text.length))) break;
    while (JOINERS.has(tokens[next]?.value ?? '')) next++;
  }
  return ids.length ? { ids: [...new Set(ids)], end } : undefined;
}

const clean = (text: string) => text.replace(/^[\s,:;.?!&–—-]+/u, '').replace(/[\s,:;&–—-]+$/u, '').trim();

/**
 * Splits speech into one instruction per addressed agent.
 * "Ads, write headlines. Site, check checkout." gives each only its part.
 * No parts means nobody was named; an empty part means only the name was said.
 */
export function route(transcript: string, members: readonly Agent[]): Part[] {
  const tokens = words(transcript);
  const aliases = aliasesFor(members);
  const groups: { from: number; ids: string[]; body: number }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    let lead = i;
    while (lead > 0 && FILLERS.has(tokens[lead - 1]!.value) && !/[.!?;]/.test(transcript.slice(tokens[lead - 1]!.end, tokens[lead]!.start))) lead--;
    const before = transcript.slice(lead ? tokens[lead - 1]!.end : 0, tokens[lead]!.start);
    const sentenceStart = lead === 0 || /[.!?;\n]/.test(before);
    const group = groupAt(transcript, tokens, i, aliases, members);
    if (!group) continue;
    // Mid-sentence, only "…, and Site, check it" starts a new instruction.
    const linked = !sentenceStart && tokens.slice(lead, i).some(token => token.value === 'and' || token.value === 'then')
      && /^\s*[,:]/.test(transcript.slice(tokens[group.end - 1]!.end));
    if (!sentenceStart && !linked) continue;
    groups.push({ from: tokens[lead]!.start, ids: group.ids, body: tokens[group.end - 1]!.end });
    i = group.end - 1;
  }

  const parts = new Map<string, string[]>();
  const add = (ids: string[], text: string) => {
    for (const id of ids) {
      if (!parts.has(id)) parts.set(id, []);
      if (text) parts.get(id)!.push(text);
    }
  };
  if (groups.length) {
    const preamble = clean(transcript.slice(0, groups[0]!.from));
    groups.forEach((group, index) => {
      const body = clean(transcript.slice(group.body, groups[index + 1]?.from ?? transcript.length));
      add(group.ids, body);
    });
    return [...parts].map(([agentId, texts]) => ({ agentId, text: texts.length ? [preamble, ...texts].filter(Boolean).join(' ') : preamble }));
  }

  // "Check the totals, Site."
  for (let i = tokens.length - 1; i > 0; i--) {
    const group = groupAt(transcript, tokens, i, aliases, members);
    if (group?.end === tokens.length && /,\s*$/.test(transcript.slice(0, tokens[i]!.start))) {
      let first = i;
      for (let j = i - 1; j > 0; j--) {
        const wider = groupAt(transcript, tokens, j, aliases, members);
        if (wider?.end === tokens.length && /,\s*$/.test(transcript.slice(0, tokens[j]!.start))) first = j;
      }
      const wider = groupAt(transcript, tokens, first, aliases, members)!;
      add(wider.ids, clean(transcript.slice(0, tokens[first]!.start)));
      return [...parts].map(([agentId, texts]) => ({ agentId, text: texts.join(' ') }));
    }
  }

  // A full name anywhere ("I need Furniture Ads to redo this") gets the whole message.
  for (let i = 0; i < tokens.length; i++) {
    const mention = mentionAt(tokens, i, aliases, members);
    if (mention?.strong) {
      add(mention.ids, transcript.trim());
      i = mention.end - 1;
    }
  }
  return [...parts].map(([agentId, texts]) => ({ agentId, text: texts[0] ?? '' }));
}
