import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractSwarmMentions, readSwarmBoard } from '../src/main/services/swarmBoard';

const tempDirs: string[] = [];

function makeTempBrainRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-swarm-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('extractSwarmMentions', () => {
  it('extracts deduplicated lowercase member mentions and ignores emails', () => {
    expect(
      extractSwarmMentions('@worker-1 please sync with @Coordinator and @worker-1 (email foo@bar.com)')
    ).toEqual(['worker-1', 'coordinator']);
  });
});

describe('readSwarmBoard', () => {
  it('reads swarm metadata, plan, sorted members, and bounded tail of board messages', () => {
    const brainRoot = makeTempBrainRoot();
    const coordId = '97b87f5e-f35b-4db8-8e71-cb08db21d986';
    const swarmDir = path.join(brainRoot, coordId, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });

    fs.writeFileSync(
      path.join(swarmDir, 'swarm.json'),
      JSON.stringify({
        version: 1,
        backend: 'native',
        swarm_id: coordId,
        created_at: '2026-12-29T10:00:00Z',
      })
    );
    fs.writeFileSync(
      path.join(swarmDir, 'plan.json'),
      JSON.stringify({
        goal: { title: 'Strategy Audit', line: 'Verify live runner & backtester' },
        tasks: { t1: 'Check order sizing', t2: 'Run parity tests' },
        threads: [{ id: 'th1', title: 'Audit', goal: 'Compare runs', tasks: ['t1', 't2'] }],
      })
    );
    fs.writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Quant Swarm',
        members: {
          zeta: {
            conversation_id: 'conv-zeta',
            role: 'worker',
            phase: 'IDLE',
            wake_mode: 'waiting',
            applied_model: 'gemini-3-flash',
            killed: true,
          },
          alpha: {
            conversation_id: 'conv-alpha',
            role: 'worker',
            phase: 'ACTIVE',
            wake_mode: 'working',
            applied_model: 'gemini-3-pro',
            workspace_mode: 'share',
            last_read_seq: 3,
          },
          coordinator: {
            conversation_id: coordId,
            role: 'coordinator',
            phase: 'ACTIVE',
            wake_mode: 'waiting',
            applied_model: 'gemini-3-pro',
          },
        },
      })
    );
    fs.writeFileSync(
      path.join(swarmDir, 'board.jsonl'),
      [
        JSON.stringify({ seq: 1, agent: 'coordinator', text: '@alpha start audit', time: '2026-12-29T10:01:00Z' }),
        JSON.stringify({ seq: 2, agent: 'alpha', text: '@coordinator running tests', time: '2026-12-29T10:02:00Z' }),
        JSON.stringify({ seq: 3, agent: 'alpha', text: '@coordinator all green', time: '2026-12-29T10:03:00Z' }),
        '{truncated-partial-line',
      ].join('\n')
    );

    const data = readSwarmBoard(`antigravity:${coordId}`, { brainRoot, limit: 2 });
    expect(data).not.toBeNull();
    expect(data!.swarmId).toBe(coordId);
    expect(data!.title).toBe('Quant Swarm');
    expect(data!.createdAt).toBe('2026-12-29T10:00:00Z');
    expect(data!.plan?.goalTitle).toBe('Strategy Audit');
    expect(data!.plan?.threads).toHaveLength(1);
    expect(data!.members.map((m) => m.name)).toEqual(['coordinator', 'alpha', 'zeta']);
    expect(data!.totalMessages).toBe(4);
    expect(data!.hasMore).toBe(true);
    expect(data!.messages.map((m) => m.seq)).toEqual([3]);
    expect(data!.messages[0].mentions).toEqual(['coordinator']);

    // Worker session falls back to parentCoordinatorId
    const viaWorker = readSwarmBoard('antigravity:conv-alpha', {
      brainRoot,
      parentConversationId: `antigravity:${coordId}`,
      limit: 10,
    });
    expect(viaWorker?.swarmId).toBe(coordId);
    expect(viaWorker?.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(viaWorker?.hasMore).toBe(false);
  });

  it('returns null when no swarm directory exists or conversationId attempts traversal', () => {
    const brainRoot = makeTempBrainRoot();
    expect(readSwarmBoard('missing-id', { brainRoot })).toBeNull();
    expect(readSwarmBoard('../etc/passwd', { brainRoot })).toBeNull();
  });
});
