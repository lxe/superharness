/**
 * Plain text for a push notification from an agent's markdown reply: links become their
 * label, code fences, inline code ticks, emphasis and heading/list markers are dropped, and
 * whitespace collapses, so the notification reads as a sentence instead of raw markdown.
 */
export function notificationTextFromMarkdown(md: string, maxLen = 180): string {
  let s = md;
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  s = s.replace(/<(https?:\/\/[^>]+)>/g, '$1');
  s = s.replace(/`([^`]*)`/g, '$1');
  s = s.replace(/(\*\*|__)(.+?)\1/g, '$2');
  s = s.replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/g, '$1$2');
  s = s.replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, '');
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > maxLen * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:.-]+$/, '')}…`;
}

export interface NotificationTranscriptLike<B extends { type: string } = { type: string; text?: string }> {
  messages?: Array<{
    id?: string;
    role: 'user' | 'assistant' | 'system';
    timestamp?: number;
    streaming?: boolean;
    blocks: B[];
  }>;
}

/**
 * Extracts the final user-visible reply text for a completion notification.
 *
 * Multi-step harnesses (notably Antigravity) merge consecutive `PLANNER_RESPONSE` steps in
 * a single turn into one assistant message whose `blocks` array contains
 * `[initialStatusText, toolCall, ..., finalAnswerText]`. Joining all text blocks from the
 * start truncates to the first interim status update instead of the final answer, so we walk
 * backwards to pick the last non-empty contiguous text run in the latest assistant turn.
 */
export function extractLastAssistantReply<B extends { type: string } = { type: string; text?: string }>(
  transcript?: NotificationTranscriptLike<B>,
  maxLen = 180
): { messageId?: string; snippet: string } {
  const messages = transcript?.messages ?? [];
  if (messages.length === 0) return { messageId: undefined, snippet: '' };

  let lastAssistantId: string | undefined;
  for (let mi = messages.length - 1; mi >= 0; mi--) {
    const msg = messages[mi];
    if (msg.role === 'user') {
      if (lastAssistantId !== undefined) break;
      continue;
    }
    if (msg.role !== 'assistant') continue;
    if (lastAssistantId === undefined) lastAssistantId = msg.id;

    const blocks = msg.blocks ?? [];
    let bi = blocks.length - 1;
    while (bi >= 0) {
      const cur = blocks[bi] as { type?: string; text?: unknown } | undefined;
      if (cur?.type !== 'text' || typeof cur.text !== 'string') {
        bi--;
        continue;
      }
      const run: string[] = [];
      while (bi >= 0) {
        const b = blocks[bi] as { type?: string; text?: unknown } | undefined;
        if (b?.type !== 'text' || typeof b.text !== 'string') break;
        const t = b.text.trim();
        if (t) run.push(t);
        bi--;
      }
      if (run.length > 0) {
        run.reverse();
        const snippet = notificationTextFromMarkdown(run.join('\n\n'), maxLen);
        if (snippet) {
          return { messageId: msg.id, snippet };
        }
      }
    }
  }

  return { messageId: lastAssistantId, snippet: '' };
}
