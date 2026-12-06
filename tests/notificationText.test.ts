import { describe, expect, it } from 'vitest';
import {
  extractLastAssistantReply,
  notificationTextFromMarkdown,
} from '../src/main/utils/notificationText';

describe('notificationTextFromMarkdown', () => {
  it('turns links, code and emphasis into plain text', () => {
    expect(
      notificationTextFromMarkdown(
        'Updated the sidebar search box in [Sidebar.tsx](file:///home/lxe/x/Sidebar.tsx) with **bold** and `code`.'
      )
    ).toBe('Updated the sidebar search box in Sidebar.tsx with bold and code.');
  });

  it('drops headings, list markers and fences, and cuts on a word', () => {
    const out = notificationTextFromMarkdown('## Done\n\n- first item\n- second item\n```ts\nconst x = 1;\n```\n' + 'word '.repeat(60), 60);
    expect(out.startsWith('Done first item second item word')).toBe(true);
    expect(out.endsWith('…')).toBe(true);
    expect(out.length).toBeLessThanOrEqual(61);
  });
});

describe('extractLastAssistantReply', () => {
  it('picks the last text block after tool calls in a merged multi-step Antigravity turn', () => {
    const reply = extractLastAssistantReply({
      messages: [
        { id: 'u1', role: 'user', blocks: [{ type: 'text', text: 'Fix and test the build' }] },
        {
          id: 'agy-a-10',
          role: 'assistant',
          blocks: [
            { type: 'text', text: 'Inspecting the failing build logs first...' },
            { type: 'tool_call' },
            { type: 'text', text: 'Found a missing import; editing now.' },
            { type: 'file_edit' },
            { type: 'tool_call' },
            { type: 'text', text: 'Fixed the import and all **680 tests** now pass.' },
          ],
        },
      ],
    });
    expect(reply).toEqual({
      messageId: 'agy-a-10',
      snippet: 'Fixed the import and all 680 tests now pass.',
    });
  });

  it('skips trailing non-text blocks (e.g. images) and joins contiguous final text blocks', () => {
    const reply = extractLastAssistantReply({
      messages: [
        {
          id: 'agy-a-20',
          role: 'assistant',
          blocks: [
            { type: 'text', text: 'Generating the plot now...' },
            { type: 'tool_call' },
            { type: 'text', text: 'Here is the updated render.' },
            { type: 'text', text: 'Saved to [chart.png](file:///tmp/chart.png).' },
            { type: 'image' },
          ],
        },
      ],
    });
    expect(reply).toEqual({
      messageId: 'agy-a-20',
      snippet: 'Here is the updated render. Saved to chart.png.',
    });
  });

  it('does not leak an earlier turn reply if the newest turn only has tool calls so far', () => {
    const reply = extractLastAssistantReply({
      messages: [
        { id: 'u1', role: 'user', blocks: [{ type: 'text', text: 'First prompt' }] },
        { id: 'a1', role: 'assistant', blocks: [{ type: 'text', text: 'Old answer from turn 1' }] },
        { id: 'u2', role: 'user', blocks: [{ type: 'text', text: 'Second prompt' }] },
        { id: 'a2', role: 'assistant', blocks: [{ type: 'tool_call' }] },
      ],
    });
    expect(reply).toEqual({ messageId: 'a2', snippet: '' });
  });
});
