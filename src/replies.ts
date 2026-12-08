/** Waits for the agent's answer to one message by reading the session's own history. */
type Message = { role?: string; timestamp?: number; content?: string | { type?: string; text?: string }[] };
type History = { messages?: Message[]; sessionInfo?: { hasActiveRun?: boolean; status?: string } };
type Request = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
export type Reply = { text: string } | { error: string };

const textOf = (message: Message) => (typeof message.content === 'string'
  ? message.content
  : (message.content ?? []).filter(part => part.type === 'text').map(part => part.text ?? '').join('\n'));
const squash = (text: string) => text.replace(/\s+/g, ' ').trim();
const read = (request: Request, sessionKey: string) => request<History>('chat.history', { sessionKey, limit: 30 });

export async function latestStamp(request: Request, sessionKey: string) {
  const history = await read(request, sessionKey);
  return Math.max(0, ...(history.messages ?? []).map(message => message.timestamp ?? 0));
}

export function findReply(history: History, sent: string, after: number, settled: boolean) {
  const messages = (history.messages ?? []).filter(message => (message.timestamp ?? 0) > after);
  const needle = squash(sent).slice(0, 160);
  let asked = -1;
  messages.forEach((message, index) => { if (message.role === 'user' && squash(textOf(message)).includes(needle)) asked = index; });
  // A queued message is not in history yet; only guess once the agent has been quiet for a while.
  if (asked < 0 && !settled) return undefined;
  const answer = messages.slice(asked + 1).reverse().find(message => message.role === 'assistant' && textOf(message).trim());
  return answer ? textOf(answer).trim() : undefined;
}

export function watchReply(request: Request, sessionKey: string, sent: string, after: number, done: (reply: Reply) => void) {
  const started = Date.now();
  let idleSince = 0;
  let stopped = false;
  let timer = 0;
  const finish = (reply: Reply) => { if (!stopped) { stopped = true; done(reply); } };
  const poll = async () => {
    try {
      const history = await read(request, sessionKey);
      if (stopped) return;
      if (history.sessionInfo?.hasActiveRun) idleSince = 0;
      else {
        idleSince ||= Date.now();
        const idle = Date.now() - idleSince;
        const text = findReply(history, sent, after, idle > 20_000);
        if (text) return finish({ text });
        const failed = ['failed', 'killed', 'timeout'].includes(history.sessionInfo?.status ?? '');
        if ((failed && idle > 4000) || idle > 90_000) return finish({ error: failed ? 'The run failed. Open the chat for details.' : 'No reply yet. Open the chat to check.' });
      }
    } catch { /* offline for a moment: keep trying */ }
    if (stopped) return;
    if (Date.now() - started > 30 * 60_000) return finish({ error: 'Still working. Open the chat to follow it.' });
    timer = window.setTimeout(poll, Date.now() - started > 30_000 ? 4000 : 1500);
  };
  timer = window.setTimeout(poll, 800);
  return () => { stopped = true; window.clearTimeout(timer); };
}
