import { describe, expect, it } from 'vitest';
import { parseAntigravityJsonlLines } from '../src/main/adapters/antigravityAdapter';
import { segmentBlocks } from '../src/renderer/components/CoalescedBlockView';

describe('Antigravity read_file image/media rendering', () => {
  it('attaches GENERIC step media to read_file tool_call and emits inline image blocks with human filenames', () => {
    const lines = [
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-30T20:08:00Z',
        content: 'Check the QA screenshots',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-30T20:08:10Z',
        tool_calls: [
          {
            name: 'update_focus',
            args: { focus: '"Reviewing QA screenshots"' },
          },
          {
            name: 'read_file',
            args: {
              Path: '"/home/lxe/.gemini/antigravity/brain/conv1/qa/ks-zoom-matrix.png"',
            },
          },
          {
            name: 'read_file',
            args: {
              Path: '"/home/lxe/.gemini/antigravity/brain/conv1/qa/ks-zoom-table.png"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-30T20:08:10Z',
        content: 'Created At: 2026-12-30T12:08:10-08:00\nOK',
      }),
      JSON.stringify({
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-30T20:08:11Z',
        content: 'Created At: 2026-12-30T12:08:11-08:00\nShowing binary file of type image/png',
        media: [
          {
            mime_type: 'image/png',
            uri: 'file:///home/lxe/.gemini/antigravity/brain/conv1/.system_generated/logs/media/step_4_media_0.png',
          },
        ],
      }),
      JSON.stringify({
        step_index: 5,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-30T20:08:11Z',
        content: 'Created At: 2026-12-30T12:08:11-08:00\nShowing binary file of type image/png',
        media: [
          {
            mime_type: 'image/png',
            uri: 'file:///home/lxe/.gemini/antigravity/brain/conv1/.system_generated/logs/media/step_5_media_0.png',
          },
        ],
      }),
    ];

    const res = parseAntigravityJsonlLines(lines, 'antigravity:conv1', Date.now(), 50);
    const assistant = res.messages.find((m) => m.role === 'assistant');
    expect(assistant).toBeDefined();

    const toolCalls = assistant!.blocks.filter((b) => b.type === 'tool_call');
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0].media).toEqual([
      {
        kind: 'image',
        path: '/home/lxe/.gemini/antigravity/brain/conv1/.system_generated/logs/media/step_4_media_0.png',
        name: 'ks-zoom-matrix.png',
        mimeType: 'image/png',
      },
    ]);
    expect(toolCalls[1].media).toEqual([
      {
        kind: 'image',
        path: '/home/lxe/.gemini/antigravity/brain/conv1/.system_generated/logs/media/step_5_media_0.png',
        name: 'ks-zoom-table.png',
        mimeType: 'image/png',
      },
    ]);

    const inlineImages = assistant!.blocks.filter((b) => b.type === 'image');
    expect(inlineImages).toEqual([
      {
        type: 'image',
        path: '/home/lxe/.gemini/antigravity/brain/conv1/.system_generated/logs/media/step_4_media_0.png',
        name: 'ks-zoom-matrix.png',
      },
      {
        type: 'image',
        path: '/home/lxe/.gemini/antigravity/brain/conv1/.system_generated/logs/media/step_5_media_0.png',
        name: 'ks-zoom-table.png',
      },
    ]);

    // Consecutive inline images group into one horizontal gallery strip after the trace group
    const segs = segmentBlocks(assistant!.blocks);
    expect(segs).toHaveLength(2);
    expect(segs[0].kind).toBe('trace');
    expect(segs[1].kind).toBe('images');
    if (segs[1].kind === 'images') {
      expect(segs[1].blocks).toHaveLength(2);
    }
  });

  it('falls back to the read_file Path arg if Showing binary file has no media array', () => {
    const lines = [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-30T20:08:10Z',
        tool_calls: [
          {
            name: 'read_file',
            args: { Path: '/tmp/fallback-chart.png' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-30T20:08:11Z',
        content: 'Showing binary file of type image/png',
      }),
    ];

    const res = parseAntigravityJsonlLines(lines, 'antigravity:conv2', Date.now(), 50);
    const assistant = res.messages[0];
    const inlineImages = assistant.blocks.filter((b) => b.type === 'image');
    expect(inlineImages).toEqual([
      {
        type: 'image',
        path: '/tmp/fallback-chart.png',
        name: 'fallback-chart.png',
      },
    ]);
  });
});
