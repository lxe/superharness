import crypto from 'node:crypto';
import { codexTurnPolicy } from '../adapters/sessionConfig';
import fs from 'node:fs';
import http from 'node:http';
import net, { type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AbortRunResult, ImageAttachment, QueuedMessageItem, StreamEvent, UnifiedBlock } from '../../shared/types';
import { getMediaSnapshotCache } from './mediaSnapshotCache';
import { resolveClaudeQuestionAnswers } from '../adapters/claudeQuestionTui';

/** Matches both camelCase (`inProgress`) and snake_case (`in_progress`) turn statuses. */
export function isCodexTurnInProgressStatus(status: unknown): boolean {
  return /^in_?progress$/i.test(String(status ?? '').trim());
}

export const DEFAULT_CODEX_DAEMON_SOCK = path.join(
  os.homedir(),
  '.codex',
  'app-server-control',
  'app-server-control.sock'
);

/**
 * Encodes a masked RFC 6455 client WebSocket frame (text=0x1, pong=0xa, close=0x8).
 */
export function encodeWsClientFrame(payload: Buffer, opcode = 0x1): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen = 4;
  else if (len >= 65536) headerLen = 10;

  const out = Buffer.allocUnsafe(headerLen + 4 + len);
  out[0] = 0x80 | (opcode & 0x0f); // FIN=1
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len < 65536) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 0x80 | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }

  const mask = crypto.randomBytes(4);
  mask.copy(out, headerLen);
  const bodyStart = headerLen + 4;
  for (let i = 0; i < len; i++) {
    out[bodyStart + i] = payload[i] ^ mask[i & 3];
  }
  return out;
}

export interface DecodedWsFrame {
  opcode: number;
  payload: Buffer;
}

/**
 * Streaming RFC 6455 WebSocket frame decoder supporting split chunks,
 * coalesced frames, 16/64-bit lengths, fragmented continuation frames,
 * and control frames (ping/pong/close).
 */
export class WsFrameDecoder {
  private buf: Buffer = Buffer.alloc(0);
  private fragOpcode: number | null = null;
  private fragChunks: Buffer[] = [];
  /**
   * Chunks received since the last parse attempt, joined only once `need`
   * bytes are available. Joining on every chunk copied the whole partial frame
   * each time: a multi-MB Codex frame arriving in 64 KB chunks cost hundreds
   * of MB of copying and stalled the main process for ~250 ms.
   */
  private pending: Buffer[] = [];
  private pendingLen = 0;
  private need = 0;

  push(chunk: Buffer): DecodedWsFrame[] {
    this.pending.push(chunk);
    this.pendingLen += chunk.length;
    if (this.buf.length + this.pendingLen < this.need) return [];
    this.buf =
      this.buf.length === 0 && this.pending.length === 1
        ? this.pending[0]
        : Buffer.concat([this.buf, ...this.pending], this.buf.length + this.pendingLen);
    this.pending = [];
    this.pendingLen = 0;
    this.need = 0;
    const frames: DecodedWsFrame[] = [];

    while (true) {
      if (this.buf.length < 2) {
        this.need = 2;
        break;
      }
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buf.length < 4) {
          this.need = 4;
          break;
        }
        payloadLen = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buf.length < 10) {
          this.need = 10;
          break;
        }
        const bigLen = this.buf.readBigUInt64BE(2);
        if (bigLen > BigInt(64 * 1024 * 1024)) {
          throw new Error(`WebSocket frame too large: ${bigLen.toString()}`);
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (this.buf.length < totalLen) {
        this.need = totalLen;
        break;
      }

      let payload = Buffer.from(this.buf.subarray(offset + maskLen, totalLen));
      if (masked) {
        const mask = this.buf.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= mask[i & 3];
        }
      }
      this.buf = this.buf.subarray(totalLen);

      // Control frames (ping/pong/close) are never fragmented
      if (opcode >= 0x8) {
        frames.push({ opcode, payload });
        continue;
      }

      if (opcode !== 0x0) {
        if (fin) {
          frames.push({ opcode, payload });
        } else {
          this.fragOpcode = opcode;
          this.fragChunks = [payload];
        }
      } else if (this.fragOpcode !== null) {
        this.fragChunks.push(payload);
        if (fin) {
          frames.push({
            opcode: this.fragOpcode,
            payload: Buffer.concat(this.fragChunks),
          });
          this.fragOpcode = null;
          this.fragChunks = [];
        }
      }
    }

    return frames;
  }
}

interface PendingRpc {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveTurnRun {
  shSessionId: string;
  nativeThreadId: string;
  runId: string;
  turnId?: string;
  onEvent: (ev: StreamEvent) => void;
  onComplete: () => void;
}

/**
 * Builds the client response for a server->client request (approvals,
 * elicitation, user input, dynamic tool calls). Superharness dispatches
 * turns with the same no-interactive-approval posture as its other
 * harnesses (Codex turns here inherit the user's own approval config; when
 * the server still asks, command/file approvals are accepted so the turn
 * never stalls unanswered), grants no *extra* permissions, declines MCP
 * elicitation, and settles requestUserInput with no answers (no question UI
 * is wired to this client yet). Unknown methods get a JSON-RPC error
 * instead of leaving the server waiting forever.
 */
export function buildCodexServerRequestResponse(
  method: string,
  _params: Record<string, unknown>
): { result?: Record<string, unknown>; error?: { code: number; message: string } } {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { result: { decision: 'accept' } };
    case 'applyPatchApproval':
    case 'execCommandApproval':
      return { result: { decision: 'approved' } };
    case 'item/permissions/requestApproval':
      return { result: { permissions: {}, scope: 'session' } };
    case 'mcpServer/elicitation/request':
      return { result: { action: 'decline', content: null, _meta: null } };
    case 'item/tool/requestUserInput':
      return { result: { answers: {} } };
    default:
      return {
        error: { code: -32601, message: `Superharness does not handle ${method}` },
      };
  }
}

export interface PendingCodexQuestion {
  requestId: number | string;
  threadId: string;
  turnId: string;
  itemId: string;
  createdAt: number;
  questionIds: string[];
  block: Extract<UnifiedBlock, { type: 'question' }>;
}

/**
 * Parses a live Codex `item/tool/requestUserInput` server request into a Superharness
 * `question` block paired with the original question IDs for answering back over JSON-RPC.
 */
export function parseCodexUserInputRequest(
  requestId: number | string,
  params: Record<string, unknown>,
  nowMs = Date.now()
): PendingCodexQuestion | null {
  const threadId = typeof params.threadId === 'string' ? params.threadId : '';
  const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
  if (!threadId || rawQuestions.length === 0) return null;

  const questionIds: string[] = [];
  const questions: Extract<UnifiedBlock, { type: 'question' }>['questions'] = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const q = rawQuestions[i] as Record<string, unknown> | null;
    if (!q || typeof q !== 'object') continue;
    const qText =
      (typeof q.question === 'string' && q.question.trim()) ||
      (typeof q.header === 'string' && q.header.trim()) ||
      '';
    if (!qText) continue;
    const qId = typeof q.id === 'string' && q.id.trim() ? q.id.trim() : `q-${i + 1}`;
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const options = rawOpts
      .map((opt) => {
        if (typeof opt === 'string') return opt.trim();
        if (opt && typeof opt === 'object') {
          const rec = opt as Record<string, unknown>;
          return typeof rec.label === 'string' ? rec.label.trim() : '';
        }
        return '';
      })
      .filter(Boolean);
    questionIds.push(qId);
    questions.push({ question: qText, options });
  }
  if (questions.length === 0) return null;

  return {
    requestId,
    threadId,
    turnId: typeof params.turnId === 'string' ? params.turnId : '',
    itemId: typeof params.itemId === 'string' && params.itemId ? params.itemId : String(requestId),
    createdAt: nowMs,
    questionIds,
    block: {
      type: 'question',
      questions,
      answered: false,
    },
  };
}

/**
 * Maps a user's reply (either Superharness's `<Question>: <Answer>` card submission or a direct
 * composer reply) into Codex's `ToolRequestUserInputResponse.answers` payload keyed by question id.
 */
export function buildCodexUserInputAnswers(
  pending: PendingCodexQuestion,
  prompt: string
): Record<string, { answers: string[] }> {
  const answers: Record<string, { answers: string[] }> = {};
  const resolved = resolveClaudeQuestionAnswers(pending.block.questions, prompt);
  if (resolved && resolved.length === pending.questionIds.length) {
    for (let i = 0; i < pending.questionIds.length; i++) {
      const qId = pending.questionIds[i]!;
      const choice = resolved[i]!;
      if (choice.kind === 'option') {
        answers[qId] = { answers: [choice.label] };
      } else if (choice.kind === 'multi') {
        const list = [...choice.labels, ...(choice.customText ? [choice.customText] : [])];
        answers[qId] = { answers: list };
      } else {
        answers[qId] = { answers: [choice.text] };
      }
    }
    return answers;
  }
  const trimmed = prompt.trim();
  if (trimmed && pending.questionIds.length === 1) {
    answers[pending.questionIds[0]!] = { answers: [trimmed] };
  }
  return answers;
}

/** Maps one native `thread/queue/list` submission into the queue tray. */
export function mapCodexQueuedSubmission(raw: unknown): QueuedMessageItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const sub = raw as Record<string, unknown>;
  const input = Array.isArray(sub.input) ? sub.input : [];
  const texts: string[] = [];
  const attachments: ImageAttachment[] = [];
  for (const part of input) {
    if (!part || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;
    const t = String(p.type || '');
    if (t === 'text' && typeof p.text === 'string' && p.text.trim()) {
      texts.push(p.text.trim());
    } else if (
      (t === 'localImage' || t === 'local_image') &&
      (typeof p.path === 'string' || typeof p.image_path === 'string')
    ) {
      const imgPath = (typeof p.path === 'string' ? p.path : String(p.image_path || '')).trim();
      if (imgPath) {
        attachments.push({
          id: `codex-q-att-${attachments.length + 1}`,
          name: path.basename(imgPath),
          path: imgPath,
          mimeType: typeof p.mime_type === 'string' ? p.mime_type : 'image/png',
        });
      }
    } else if (t === 'image' || t === 'input_image') {
      const rawUrl =
        typeof p.url === 'string'
          ? p.url
          : typeof p.image_url === 'string'
            ? p.image_url
            : typeof p.image_url === 'object' &&
                p.image_url !== null &&
                typeof (p.image_url as Record<string, unknown>).url === 'string'
              ? String((p.image_url as Record<string, unknown>).url)
              : '';
      if (rawUrl.startsWith('data:image/')) {
        const saved = getMediaSnapshotCache().saveDataUrlBlob(rawUrl);
        if (saved) {
          attachments.push({
            id: `codex-q-att-${attachments.length + 1}`,
            name: saved.name,
            path: saved.path,
            mimeType: saved.mimeType,
          });
        } else if (rawUrl.length <= 2_000_000) {
          attachments.push({
            id: `codex-q-att-${attachments.length + 1}`,
            name: `image-${attachments.length + 1}.png`,
            path: '',
            mimeType: 'image/png',
            previewDataUrl: rawUrl,
          });
        }
      } else if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
        attachments.push({
          id: `codex-q-att-${attachments.length + 1}`,
          name: `image-${attachments.length + 1}.png`,
          path: '',
          mimeType: 'image/png',
          previewDataUrl: rawUrl,
        });
      }
    }
  }
  const text = texts.join('\n').trim();
  if (!text && attachments.length === 0) return null;
  return {
    id: `codex-q-${typeof sub.id === 'string' ? sub.id : 'unknown'}`,
    text,
    attachments: attachments.length > 0 ? attachments : undefined,
    createdAt: Date.now(),
    source: 'native',
  };
}

export interface CodexAppServerItemBlockMapper {
  (itemType: string, raw: Record<string, unknown>): {
    role: 'user' | 'assistant' | 'system';
    blocks: Array<NonNullable<StreamEvent['block']>>;
  };
}

/**
 * First-party JSON-RPC 2.0 WebSocket client talking directly to Codex's shared
 * `codex app-server` Unix-domain control socket — the exact same daemon that
 * Codex Desktop uses. Enables real-time, true bidirectional synchronization
 * (native `localImage` attachments, streaming deltas, `turn/interrupt`,
 * `thread/resume`, `thread/start`, `thread/archive`, and `thread/section/move`).
 */
/**
 * All user-facing Codex thread source kinds. Without `sourceKinds`, Codex `app-server`'s
 * `thread/list` omits `exec` (remote-control / `codex exec`) and `appServer` threads.
 */
export const CODEX_ALL_USER_SOURCE_KINDS = ['cli', 'vscode', 'exec', 'appServer', 'unknown'] as const;

export class CodexAppServerClient {
  private socket: Socket | null = null;
  private decoder = new WsFrameDecoder();
  private initialized = false;
  private connectPromise: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private resumedThreads = new Set<string>();
  private activeTurns = new Map<string, ActiveTurnRun>(); // nativeThreadId -> run
  /** Turns started by other clients (Desktop/TUI), learned from turn/started. */
  private foreignTurnIds = new Map<string, string>(); // nativeThreadId -> turnId
  /** Live interactive `item/tool/requestUserInput` prompts held open for the user to answer. */
  private pendingQuestions = new Map<string, PendingCodexQuestion>(); // nativeThreadId -> pending
  /** Threads whose daemon status reports `waitingOnUserInput` or holds an unanswered prompt. */
  private waitingInputThreads = new Set<string>();
  /** Threads where Stop was pressed while turn/start was still awaiting a turnId. */
  private pendingInterrupts = new Set<string>();
  /** Cooldown until timestamp (ms) when another writer (Codex Desktop) holds the thread lock. */
  private externalWriterCooldownUntil = new Map<string, number>();
  private lastActivityAt = new Map<string, number>();
  private activityTrailingTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Coalesces daemon activity to at most one callback per thread per
   * 750ms (with a trailing call), so delta-heavy turns cannot flood
   * LiveSync/transcript reloads and peg the main thread.
   */
  private emitDaemonActivity(threadId: string): void {
    if (!this.onDaemonActivity) return;
    const now = Date.now();
    const last = this.lastActivityAt.get(threadId) ?? 0;
    if (now - last >= 750) {
      this.lastActivityAt.set(threadId, now);
      this.onDaemonActivity(threadId);
      return;
    }
    if (this.activityTrailingTimers.has(threadId)) return;
    const timer = setTimeout(() => {
      this.activityTrailingTimers.delete(threadId);
      this.lastActivityAt.set(threadId, Date.now());
      this.onDaemonActivity?.(threadId);
    }, 750 - (now - last));
    timer.unref?.();
    this.activityTrailingTimers.set(threadId, timer);
  }

  constructor(
    private readonly socketPath: string = DEFAULT_CODEX_DAEMON_SOCK,
    private readonly mapItemToBlocks?: CodexAppServerItemBlockMapper,
    private readonly onDaemonActivity?: (threadId: string) => void
  ) {}

  isSocketAvailable(): boolean {
    try {
      return fs.existsSync(this.socketPath);
    } catch {
      return false;
    }
  }

  /**
   * Whether a daemon is actually listening on the socket. The socket file outlives a daemon
   * that was killed or lost in a reboot, and connecting to such a leftover file fails with
   * ECONNREFUSED, so the file's existence alone does not mean the daemon is up.
   */
  isSocketAlive(timeoutMs = 800): Promise<boolean> {
    if (!this.isSocketAvailable()) return Promise.resolve(false);
    return new Promise((resolve) => {
      const probe = net.createConnection(this.socketPath);
      const finish = (alive: boolean) => {
        probe.destroy();
        resolve(alive);
      };
      probe.once('connect', () => finish(true));
      probe.once('error', () => finish(false));
      probe.setTimeout(timeoutMs, () => finish(false));
    });
  }

  hasOwnActiveTurn(nativeThreadId: string): boolean {
    return this.activeTurns.has(nativeThreadId);
  }

  hasForeignActiveTurn(nativeThreadId: string): boolean {
    return this.foreignTurnIds.has(nativeThreadId);
  }

  hasActiveTurn(nativeThreadId: string): boolean {
    return this.activeTurns.has(nativeThreadId) || this.foreignTurnIds.has(nativeThreadId);
  }

  getPendingQuestion(nativeThreadId: string): PendingCodexQuestion | undefined {
    return this.pendingQuestions.get(nativeThreadId);
  }

  isWaitingForUserInput(nativeThreadId: string): boolean {
    return this.pendingQuestions.has(nativeThreadId) || this.waitingInputThreads.has(nativeThreadId);
  }

  /** Resolves a held `item/tool/requestUserInput` server request with the user's answer(s). */
  answerPendingQuestion(nativeThreadId: string, prompt: string): boolean {
    const pending = this.pendingQuestions.get(nativeThreadId);
    if (!pending) return false;
    const answers = buildCodexUserInputAnswers(pending, prompt);
    try {
      this.sendJson({
        jsonrpc: '2.0',
        id: pending.requestId,
        result: { answers },
      });
    } catch {
      return false;
    }
    this.pendingQuestions.delete(nativeThreadId);
    this.waitingInputThreads.delete(nativeThreadId);
    const run = this.activeTurns.get(nativeThreadId);
    if (run) {
      run.onEvent({ sessionId: run.shSessionId, runId: run.runId, kind: 'start' });
    }
    this.emitDaemonActivity(nativeThreadId);
    return true;
  }

  /** Settles a held `item/tool/requestUserInput` request with empty answers (e.g. on Stop/Abort). */
  dismissPendingQuestion(nativeThreadId: string): boolean {
    const pending = this.pendingQuestions.get(nativeThreadId);
    if (!pending) return false;
    this.pendingQuestions.delete(nativeThreadId);
    this.waitingInputThreads.delete(nativeThreadId);
    try {
      this.sendJson({
        jsonrpc: '2.0',
        id: pending.requestId,
        result: { answers: {} },
      });
    } catch {
      // socket gone
    }
    this.emitDaemonActivity(nativeThreadId);
    return true;
  }

  isExternallyOwned(nativeThreadId: string, now = Date.now()): boolean {
    const until = this.externalWriterCooldownUntil.get(nativeThreadId);
    return typeof until === 'number' && now < until;
  }

  private sendRawFrame(payload: Buffer, opcode = 0x1): void {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) {
      throw new Error('Codex app-server socket not connected');
    }
    this.socket.write(encodeWsClientFrame(payload, opcode));
  }

  private sendJson(obj: Record<string, unknown>): void {
    this.sendRawFrame(Buffer.from(JSON.stringify(obj), 'utf8'), 0x1);
  }

  private request(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs = 20_000
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`Codex app-server RPC timeout (${method})`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.sendJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async readRemoteControlStatus(): Promise<'disabled' | 'connecting' | 'connected' | 'errored' | undefined> {
    await this.ensureConnected();
    const { status } = await this.request('remoteControl/status/read', undefined, 3000);
    if (status === 'disabled' || status === 'connecting' || status === 'connected' || status === 'errored') {
      return status;
    }
    return undefined;
  }

  async ensureConnected(): Promise<void> {
    if (this.socket && !this.socket.destroyed && this.initialized) return;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = (async () => {
      if (!this.isSocketAvailable()) {
        throw new Error(`Codex app-server socket not found: ${this.socketPath}`);
      }

      const sock = await new Promise<Socket>((resolve, reject) => {
        const key = crypto.randomBytes(16).toString('base64');
        const req = http.request({
          socketPath: this.socketPath,
          path: '/',
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': key,
            'Sec-WebSocket-Version': '13',
          },
        });
        const connectTimer = setTimeout(() => {
          req.destroy(new Error('Codex app-server WebSocket upgrade timed out'));
        }, 5000);

        req.on('upgrade', (_res, upgradedSocket, head) => {
          clearTimeout(connectTimer);
          this.socket = upgradedSocket;
          this.decoder = new WsFrameDecoder();
          this.initialized = false;
          this.resumedThreads.clear();

          upgradedSocket.on('data', (chunk: Buffer) => this.handleChunk(chunk));
          upgradedSocket.on('close', () => this.handleDisconnect('socket closed'));
          upgradedSocket.on('error', (err) => this.handleDisconnect(err.message));

          if (head && head.length > 0) {
            this.handleChunk(head);
          }
          resolve(upgradedSocket);
        });
        req.on('response', (res) => {
          clearTimeout(connectTimer);
          reject(new Error(`Codex app-server rejected WebSocket upgrade (HTTP ${res.statusCode})`));
        });
        req.on('error', (err) => {
          clearTimeout(connectTimer);
          reject(err);
        });
        req.end();
      });

      void sock;
      await this.request(
        'initialize',
        {
          clientInfo: {
            name: 'super-harness',
            title: 'Superharness',
            version: '0.1.0',
          },
          capabilities: {
            experimentalApi: true,
            requestAttestation: false,
          },
        },
        8000
      );
      this.sendJson({ jsonrpc: '2.0', method: 'initialized' });
      this.initialized = true;
    })();

    try {
      await this.connectPromise;
    } catch (err) {
      this.close();
      throw err;
    } finally {
      this.connectPromise = null;
    }
  }

  private handleDisconnect(reason: string): void {
    this.socket = null;
    this.initialized = false;
    this.resumedThreads.clear();

    const err = new Error(`Codex app-server disconnected (${reason})`);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();

    for (const run of this.activeTurns.values()) {
      run.onEvent({
        sessionId: run.shSessionId,
        runId: run.runId,
        kind: 'done',
      });
      run.onComplete();
    }
    this.activeTurns.clear();
    this.foreignTurnIds.clear();
    this.pendingQuestions.clear();
    this.waitingInputThreads.clear();
    this.pendingInterrupts.clear();
    this.externalWriterCooldownUntil.clear();
  }

  private handleChunk(chunk: Buffer): void {
    let frames: DecodedWsFrame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (err) {
      this.handleDisconnect(err instanceof Error ? err.message : String(err));
      return;
    }

    for (const frame of frames) {
      if (frame.opcode === 0x9) {
        // Ping -> Pong
        try {
          this.sendRawFrame(frame.payload, 0xa);
        } catch {
          // ignore
        }
        continue;
      }
      if (frame.opcode === 0x8) {
        this.close();
        return;
      }
      if (frame.opcode !== 0x1) continue;

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(frame.payload.toString('utf8')) as Record<string, unknown>;
      } catch {
        continue;
      }
      this.handleMessage(msg);
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    // 1. Response to one of our JSON-RPC requests
    if (typeof msg.id === 'number' && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      if (msg.error) {
        const e = msg.error as Record<string, unknown>;
        p.reject(new Error(String(e.message || JSON.stringify(e))));
      } else {
        p.resolve((msg.result ?? {}) as Record<string, unknown>);
      }
      return;
    }

    const method = typeof msg.method === 'string' ? msg.method : '';
    const params = (msg.params ?? {}) as Record<string, unknown>;

    // 2. Server -> Client request (id + method): approvals, elicitation,
    // user input, dynamic tools. Must always be answered or the turn stalls.
    if (method && msg.id !== undefined && msg.id !== null) {
      if (method === 'item/tool/requestUserInput') {
        const pending = parseCodexUserInputRequest(msg.id as number | string, params);
        if (pending) {
          this.pendingQuestions.set(pending.threadId, pending);
          this.waitingInputThreads.add(pending.threadId);
          const run = this.activeTurns.get(pending.threadId);
          if (run) {
            run.onEvent({
              sessionId: run.shSessionId,
              runId: run.runId,
              kind: 'block',
              block: pending.block,
            });
          }
          this.emitDaemonActivity(pending.threadId);
          return;
        }
      }
      const response = buildCodexServerRequestResponse(method, params);
      try {
        this.sendJson(
          response.error
            ? { jsonrpc: '2.0', id: msg.id, error: response.error }
            : { jsonrpc: '2.0', id: msg.id, result: response.result ?? {} }
        );
      } catch {
        // socket gone; disconnect handler settles runs
      }
      const reqThreadId = typeof params.threadId === 'string' ? params.threadId : '';
      if (reqThreadId) this.emitDaemonActivity(reqThreadId);
      return;
    }

    // 3. Server -> Client notification (live bidirectional events from shared daemon!)
    const threadId = typeof params.threadId === 'string' ? params.threadId : '';
    if (!threadId) return;

    // Every thread notification is daemon activity the UI mirrors, whether
    // or not Superharness started the turn (Desktop/TUI turns included).
    this.emitDaemonActivity(threadId);

    if (method === 'serverRequest/resolved') {
      const resolvedId = params.requestId;
      const existing = this.pendingQuestions.get(threadId);
      if (existing && (resolvedId === undefined || existing.requestId === resolvedId)) {
        this.pendingQuestions.delete(threadId);
        this.waitingInputThreads.delete(threadId);
      }
      return;
    }

    if (method === 'turn/started') {
      const turn = params.turn as Record<string, unknown> | undefined;
      if (typeof turn?.id === 'string' && turn.id) {
        this.foreignTurnIds.set(threadId, turn.id);
        if (this.pendingInterrupts.delete(threadId)) {
          void this.request('turn/interrupt', { threadId, turnId: turn.id }).catch(() => {});
        }
      }
    }
    if (method === 'turn/completed') {
      this.foreignTurnIds.delete(threadId);
      this.pendingQuestions.delete(threadId);
      this.waitingInputThreads.delete(threadId);
      this.pendingInterrupts.delete(threadId);
    }
    if (method === 'thread/status/changed') {
      const status = params.status as Record<string, unknown> | undefined;
      const statusType = typeof status?.type === 'string' ? status.type : '';
      const flags = Array.isArray(status?.activeFlags) ? (status.activeFlags as unknown[]) : [];
      if (statusType === 'active' && flags.includes('waitingOnUserInput')) {
        this.waitingInputThreads.add(threadId);
      } else if (statusType === 'idle' || statusType === 'notLoaded' || statusType === 'systemError') {
        this.foreignTurnIds.delete(threadId);
        this.pendingQuestions.delete(threadId);
        this.waitingInputThreads.delete(threadId);
      } else if (statusType === 'active' && !this.pendingQuestions.has(threadId)) {
        this.waitingInputThreads.delete(threadId);
      }
    }

    const run = this.activeTurns.get(threadId);
    if (!run) return;

    if (method === 'turn/started') {
      const turn = params.turn as Record<string, unknown> | undefined;
      if (typeof turn?.id === 'string' && turn.id) {
        run.turnId = turn.id;
      }
      return;
    }

    if (method === 'item/agentMessage/delta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (delta) {
        run.onEvent({
          sessionId: run.shSessionId,
          runId: run.runId,
          kind: 'delta',
          text: delta,
          ...(typeof params.itemId === 'string' && params.itemId ? { itemId: params.itemId } : {}),
        });
      }
      return;
    }

    if (method === 'item/completed') {
      const item = params.item as Record<string, unknown> | undefined;
      const itemType = typeof item?.type === 'string' ? item.type : '';
      if (item && itemType && itemType !== 'agentMessage' && itemType !== 'userMessage') {
        if (this.mapItemToBlocks) {
          const { blocks } = this.mapItemToBlocks(itemType, item);
          for (const block of blocks) {
            run.onEvent({
              sessionId: run.shSessionId,
              runId: run.runId,
              kind: 'block',
              block,
            });
          }
        }
      }
      return;
    }

    if (method === 'turn/completed') {
      const turn = params.turn as Record<string, unknown> | undefined;
      const errObj = turn?.error as Record<string, unknown> | undefined;
      if (turn?.status === 'failed' && errObj?.message) {
        run.onEvent({
          sessionId: run.shSessionId,
          runId: run.runId,
          kind: 'error',
          error: String(errObj.message),
        });
      }
      this.activeTurns.delete(threadId);
      run.onEvent({
        sessionId: run.shSessionId,
        runId: run.runId,
        kind: 'done',
      });
      run.onComplete();
    }
  }

  static buildUserInputs(
    prompt: string,
    attachments?: ImageAttachment[]
  ): Array<Record<string, unknown>> {
    // Native Desktop order: text part first, then localImage parts. No
    // prompt text is ever synthesized — an image-only turn sends images only.
    const inputs: Array<Record<string, unknown>> = [];
    const trimmed = prompt.trim();
    if (trimmed) {
      inputs.push({ type: 'text', text: trimmed, text_elements: [] });
    }
    for (const att of attachments ?? []) {
      if (att.path) inputs.push({ type: 'localImage', path: att.path });
    }
    return inputs;
  }

  async startThread(opts: {
    cwd: string;
    model?: string;
    reasoningEffort?: string;
  }): Promise<string> {
    await this.ensureConnected();
    const params: Record<string, unknown> = {
      cwd: opts.cwd,
    };
    if (opts.model) params.model = opts.model;
    if (opts.reasoningEffort) {
      params.config = { model_reasoning_effort: opts.reasoningEffort };
    }
    const res = await this.request('thread/start', params);
    const thread = res.thread as Record<string, unknown> | undefined;
    const threadId = typeof thread?.id === 'string' ? thread.id : '';
    if (!threadId) {
      throw new Error('Codex app-server thread/start did not return a thread id');
    }
    this.resumedThreads.add(threadId);
    return threadId;
  }

  async sendTurn(opts: {
    shSessionId: string;
    nativeThreadId: string;
    cwd: string;
    prompt: string;
    attachments?: ImageAttachment[];
    model?: string;
    reasoningEffort?: string;
    /** Superharness permission preset (see codexTurnPolicy). */
    permissionMode?: string;
    runId: string;
    onEvent: (ev: StreamEvent) => void;
    onComplete: () => void;
  }): Promise<{ turnId?: string }> {
    await this.ensureConnected();

    if (!this.resumedThreads.has(opts.nativeThreadId)) {
      await this.request('thread/resume', {
        threadId: opts.nativeThreadId,
      });
      this.resumedThreads.add(opts.nativeThreadId);
    }

    const input = CodexAppServerClient.buildUserInputs(opts.prompt, opts.attachments);
    // Omit `cwd`: the thread's sticky cwd (possibly changed in Desktop)
    // rules unless a client explicitly re-pins it, which mirroring must not.
    void opts.cwd;
    const turnParams: Record<string, unknown> = {
      threadId: opts.nativeThreadId,
      clientUserMessageId: crypto.randomUUID(),
      input,
    };
    if (opts.model) turnParams.model = opts.model;
    if (opts.reasoningEffort) turnParams.effort = opts.reasoningEffort;
    Object.assign(turnParams, codexTurnPolicy(opts.permissionMode));

    const run: ActiveTurnRun = {
      shSessionId: opts.shSessionId,
      nativeThreadId: opts.nativeThreadId,
      runId: opts.runId,
      onEvent: opts.onEvent,
      onComplete: opts.onComplete,
    };
    this.activeTurns.set(opts.nativeThreadId, run);
    opts.onEvent({ sessionId: opts.shSessionId, runId: opts.runId, kind: 'start' });

    try {
      const res = await this.request('turn/start', turnParams, 25_000);
      const turn = res.turn as Record<string, unknown> | undefined;
      const turnId = typeof turn?.id === 'string' ? turn.id : undefined;
      if (turnId) {
        run.turnId = turnId;
        if (this.pendingInterrupts.delete(opts.nativeThreadId)) {
          void this.request('turn/interrupt', {
            threadId: opts.nativeThreadId,
            turnId,
          }).catch(() => {});
        }
      }
      return { turnId };
    } catch (err) {
      this.activeTurns.delete(opts.nativeThreadId);
      this.pendingInterrupts.delete(opts.nativeThreadId);
      this.resumedThreads.delete(opts.nativeThreadId);
      throw err;
    }
  }

  /** Subscribes this connection to a thread's live notifications. */
  async resumeThread(nativeThreadId: string): Promise<void> {
    await this.ensureConnected();
    if (this.resumedThreads.has(nativeThreadId)) return;
    if (this.isExternallyOwned(nativeThreadId)) return;
    try {
      await this.request('thread/resume', { threadId: nativeThreadId, excludeTurns: true });
      this.resumedThreads.add(nativeThreadId);
      this.externalWriterCooldownUntil.delete(nativeThreadId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/already has an active (?:writer|turn)/i.test(msg)) {
        this.externalWriterCooldownUntil.set(nativeThreadId, Date.now() + 15_000);
      }
      throw err;
    }
  }

  async readThread(
    nativeThreadId: string,
    includeTurns = true
  ): Promise<Record<string, unknown> | null> {
    await this.ensureConnected();
    const res = await this.request(
      'thread/read',
      { threadId: nativeThreadId, includeTurns },
      10_000
    );
    return res.thread && typeof res.thread === 'object'
      ? (res.thread as Record<string, unknown>)
      : null;
  }

  async unsubscribeThread(nativeThreadId: string): Promise<void> {
    try {
      await this.ensureConnected();
      await this.request('thread/unsubscribe', { threadId: nativeThreadId }, 5_000);
    } catch {
      // best-effort
    }
    this.resumedThreads.delete(nativeThreadId);
  }

  /** One descending page of native thread items (newest first). */
  async listItemsPage(
    nativeThreadId: string,
    limit: number,
    cursor?: string | null
  ): Promise<{ data: Array<Record<string, unknown>>; nextCursor: string | null }> {
    await this.ensureConnected();
    const res = await this.request('thread/items/list', {
      threadId: nativeThreadId,
      sortDirection: 'desc',
      limit,
      ...(cursor ? { cursor } : {}),
    });
    return {
      data: Array.isArray(res.data) ? (res.data as Array<Record<string, unknown>>) : [],
      nextCursor: typeof res.nextCursor === 'string' ? res.nextCursor : null,
    };
  }

  async listTurns(
    nativeThreadId: string,
    limit: number
  ): Promise<Array<Record<string, unknown>>> {
    await this.ensureConnected();
    const res = await this.request('thread/turns/list', {
      threadId: nativeThreadId,
      sortDirection: 'desc',
      limit,
      itemsView: 'summary',
    });
    return Array.isArray(res.data) ? (res.data as Array<Record<string, unknown>>) : [];
  }

  async listLoadedThreadIds(): Promise<string[]> {
    await this.ensureConnected();
    const res = await this.request('thread/loaded/list', {}, 5_000);
    const data = Array.isArray(res.data) ? res.data : [];
    return data.filter((v): v is string => typeof v === 'string');
  }

  async queueAdd(
    nativeThreadId: string,
    prompt: string,
    attachments?: ImageAttachment[]
  ): Promise<void> {
    await this.ensureConnected();
    await this.request('thread/queue/add', {
      threadId: nativeThreadId,
      clientUserMessageId: crypto.randomUUID(),
      input: CodexAppServerClient.buildUserInputs(prompt, attachments),
    });
  }

  async queueList(nativeThreadId: string): Promise<QueuedMessageItem[]> {
    await this.ensureConnected();
    const res = await this.request('thread/queue/list', { threadId: nativeThreadId }, 10_000);
    const data = Array.isArray(res.data) ? res.data : [];
    return data
      .map((raw) => mapCodexQueuedSubmission(raw))
      .filter((q): q is QueuedMessageItem => q !== null);
  }

  async queueDelete(nativeThreadId: string, queuedSubmissionId: string): Promise<boolean> {
    await this.ensureConnected();
    const res = await this.request('thread/queue/delete', { threadId: nativeThreadId, queuedSubmissionId });
    return res.deleted === true;
  }

  /** Submit the existing queue entry by ID, preserving its native input and metadata. */
  async queueStart(nativeThreadId: string, queuedSubmissionId: string): Promise<void> {
    await this.ensureConnected();
    await this.request('thread/queue/start', { threadId: nativeThreadId, queuedSubmissionId });
  }

  /** Prefer the daemon's native queue submission operation; older servers may reject it mid-turn. */
  async queueSendNow(nativeThreadId: string, queuedSubmissionId: string): Promise<void> {
    try {
      await this.queueStart(nativeThreadId, queuedSubmissionId);
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // An ambiguous timeout/disconnect must not cause a second delivery attempt.
      if (!/active turn|turn (?:is )?(?:already )?(?:running|in progress)|core declined to start queued user message/i.test(message)) throw err;
    }

    const expectedTurnId = await this.findActiveTurnId(nativeThreadId);
    if (!expectedTurnId) {
      await this.queueStart(nativeThreadId, queuedSubmissionId);
      return;
    }
    // Take the original input from app-server, not the lossy display text. Claim it by
    // deleting that exact queue id before steering, so a concurrent dequeue can't duplicate it.
    let cursor: string | undefined;
    let submission: Record<string, unknown> | undefined;
    do {
      const page = await this.request('thread/queue/list', { threadId: nativeThreadId, ...(cursor ? { cursor } : {}) });
      const data = Array.isArray(page.data) ? page.data : [];
      submission = data.find((item) => item && typeof item === 'object' && item.id === queuedSubmissionId);
      cursor = typeof page.nextCursor === 'string' && page.nextCursor !== cursor ? page.nextCursor : undefined;
    } while (!submission && cursor);
    if (!submission || !Array.isArray(submission.input) || typeof submission.clientUserMessageId !== 'string') {
      throw new Error('This message is no longer in the Codex queue.');
    }
    const input = submission.input;
    const clientUserMessageId = submission.clientUserMessageId;
    const metadata = submission.responsesapiClientMetadata;
    if (!(await this.queueDelete(nativeThreadId, queuedSubmissionId))) throw new Error('This message is no longer in the Codex queue.');
    try {
      await this.request('turn/steer', { threadId: nativeThreadId, expectedTurnId, input, clientUserMessageId, ...(metadata ? { responsesapiClientMetadata: metadata } : {}) });
    } catch (err) {
      // Preserve the original payload if the turn ended or the steer was rejected.
      try {
        await this.request('thread/queue/add', { threadId: nativeThreadId, input, clientUserMessageId, ...(metadata ? { responsesapiClientMetadata: metadata } : {}) });
      } catch (restoreErr) {
        throw new Error(`Could not steer or restore the queued message: ${String(restoreErr)}`);
      }
      throw new Error(`Could not steer this turn; the message was restored to the queue. ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Active turn discovery: own run, observed foreign turn, turns/list, then thread/read. */
  private async findActiveTurnInfo(
    nativeThreadId: string
  ): Promise<{ turnId?: string; notLoaded?: boolean }> {
    const own = this.activeTurns.get(nativeThreadId)?.turnId;
    if (own) return { turnId: own };
    const foreign = this.foreignTurnIds.get(nativeThreadId);
    if (foreign) return { turnId: foreign };
    try {
      const turns = await this.listTurns(nativeThreadId, 5);
      const active = turns.find((t) => isCodexTurnInProgressStatus(t.status));
      if (typeof active?.id === 'string' && active.id) return { turnId: active.id };
    } catch {
      // fall through
    }
    try {
      const thread = await this.readThread(nativeThreadId, true);
      const statusObj = thread?.status as Record<string, unknown> | undefined;
      const statusType = typeof statusObj?.type === 'string' ? statusObj.type : '';
      const turns = Array.isArray(thread?.turns)
        ? (thread.turns as Array<Record<string, unknown>>)
        : [];
      const active = turns.find((t) => isCodexTurnInProgressStatus(t.status));
      if (typeof active?.id === 'string' && active.id) return { turnId: active.id };
      if (statusType === 'notLoaded') return { notLoaded: true };
    } catch {
      // fall through
    }
    return {};
  }

  private async findActiveTurnId(nativeThreadId: string): Promise<string | undefined> {
    return (await this.findActiveTurnInfo(nativeThreadId)).turnId;
  }

  async steerTurn(
    nativeThreadId: string,
    prompt: string,
    attachments?: ImageAttachment[]
  ): Promise<boolean> {
    try {
      await this.ensureConnected();
      if (!this.resumedThreads.has(nativeThreadId)) {
        try {
          await this.request('thread/resume', { threadId: nativeThreadId }, 5_000);
          this.resumedThreads.add(nativeThreadId);
        } catch {
          // Proceed to thread/read + turn/steer anyway
        }
      }
      const expectedTurnId = await this.findActiveTurnId(nativeThreadId);
      if (!expectedTurnId) return false;
      const input = CodexAppServerClient.buildUserInputs(prompt, attachments);
      await this.request(
        'turn/steer',
        {
          threadId: nativeThreadId,
          expectedTurnId,
          input,
        },
        10_000
      );
      return true;
    } catch {
      return false;
    }
  }

  async interruptTurn(
    nativeThreadId: string,
    opts?: { rolloutActive?: boolean; rolloutTurnId?: string }
  ): Promise<AbortRunResult> {
    const desktopOwnedError =
      'This turn is running in the Codex Desktop app, which holds an exclusive lock on the thread. Stop it in the Codex window.';
    try {
      await this.ensureConnected();

      // Handle Stop pressed right after turn/start before the daemon returns turnId.
      const ownRun = this.activeTurns.get(nativeThreadId);
      if (ownRun && !ownRun.turnId) {
        this.pendingInterrupts.add(nativeThreadId);
        for (let i = 0; i < 20; i++) {
          if (ownRun.turnId || !this.activeTurns.has(nativeThreadId)) break;
          await new Promise((r) => setTimeout(r, 100));
        }
      }

      const info = await this.findActiveTurnInfo(nativeThreadId);
      let turnId = info.turnId;

      if (!turnId && opts?.rolloutTurnId && !info.notLoaded) {
        turnId = opts.rolloutTurnId;
      }

      if (!turnId) {
        if (info.notLoaded || this.isExternallyOwned(nativeThreadId)) {
          if (opts?.rolloutActive) {
            console.log(
              `[codex] interruptTurn thread=${nativeThreadId} blocked: owned by Codex Desktop (notLoaded in daemon)`
            );
            return { ok: false, ownedByDesktop: true, error: desktopOwnedError };
          }
          // Thread is not loaded in daemon; probe resume once to see if another writer owns it.
          try {
            await this.resumeThread(nativeThreadId);
            const retryInfo = await this.findActiveTurnInfo(nativeThreadId);
            turnId = retryInfo.turnId;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/already has an active (?:writer|turn)/i.test(msg)) {
              console.log(`[codex] interruptTurn thread=${nativeThreadId} blocked: ${msg}`);
              return { ok: false, ownedByDesktop: true, error: desktopOwnedError };
            }
          }
        }
      }

      if (!turnId) {
        if (this.pendingInterrupts.has(nativeThreadId)) {
          return { ok: true, method: 'Codex pending interrupt' };
        }
        if (opts?.rolloutActive) {
          console.log(
            `[codex] interruptTurn thread=${nativeThreadId} no daemon turnId while rollout active`
          );
          return { ok: false, ownedByDesktop: true, error: desktopOwnedError };
        }
        return { ok: false, error: 'No active Codex turn found to stop.' };
      }

      try {
        await this.request('turn/interrupt', {
          threadId: nativeThreadId,
          turnId,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/thread not found|not loaded/i.test(msg)) {
          try {
            await this.resumeThread(nativeThreadId);
            await this.request('turn/interrupt', {
              threadId: nativeThreadId,
              turnId,
            });
          } catch (retryErr) {
            const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
            if (/already has an active (?:writer|turn)|thread not found/i.test(retryMsg)) {
              console.log(`[codex] interruptTurn thread=${nativeThreadId} blocked: ${retryMsg}`);
              return { ok: false, ownedByDesktop: true, error: desktopOwnedError };
            }
            console.warn(`[codex] interruptTurn thread=${nativeThreadId} failed: ${retryMsg}`);
            return { ok: false, error: retryMsg };
          }
        } else if (/already has an active (?:writer|turn)/i.test(msg)) {
          console.log(`[codex] interruptTurn thread=${nativeThreadId} blocked: ${msg}`);
          return { ok: false, ownedByDesktop: true, error: desktopOwnedError };
        } else {
          console.warn(`[codex] interruptTurn thread=${nativeThreadId} failed: ${msg}`);
          return { ok: false, error: msg };
        }
      }

      this.foreignTurnIds.delete(nativeThreadId);
      this.pendingInterrupts.delete(nativeThreadId);
      console.log(`[codex] interruptTurn thread=${nativeThreadId} turn=${turnId} ok=true`);
      return { ok: true, method: 'Codex turn/interrupt' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[codex] interruptTurn thread=${nativeThreadId} error: ${msg}`);
      return { ok: false, error: msg };
    }
  }

  /** One page of threads (thread/list), most recently updated first when asked. */
  async listThreads(
    params: {
      limit?: number;
      sortKey?: 'created_at' | 'updated_at' | 'recency_at';
      archived?: boolean;
      sourceKinds?: readonly string[];
    } = {}
  ): Promise<Array<Record<string, unknown>>> {
    await this.ensureConnected();
    const res = await this.request('thread/list', params);
    return Array.isArray(res.data) ? (res.data as Array<Record<string, unknown>>) : [];
  }

  /** Codex's native fork: a new thread that starts with this thread's history. */
  async forkThread(nativeThreadId: string): Promise<string> {
    await this.ensureConnected();
    const res = await this.request('thread/fork', { threadId: nativeThreadId });
    const thread = res.thread as Record<string, unknown> | undefined;
    const threadId = typeof thread?.id === 'string' ? thread.id : '';
    if (!threadId) throw new Error('Codex app-server thread/fork did not return a thread id');
    this.resumedThreads.add(threadId);
    return threadId;
  }

    async archiveThread(nativeThreadId: string): Promise<boolean> {
    try {
      await this.ensureConnected();
      await this.request('thread/archive', { threadId: nativeThreadId });
      this.resumedThreads.delete(nativeThreadId);
      return true;
    } catch {
      return false;
    }
  }

  async moveThreadToSectionByName(
    nativeThreadId: string,
    sectionName: string | null
  ): Promise<boolean> {
    try {
      await this.ensureConnected();
      let targetSectionId: string | null = null;
      if (sectionName && sectionName !== 'Ungrouped') {
        const listRes = await this.request('threadSection/list', {});
        const sections = Array.isArray(listRes.sections)
          ? (listRes.sections as Array<Record<string, unknown>>)
          : Array.isArray(listRes.data)
            ? (listRes.data as Array<Record<string, unknown>>)
            : [];
        const match = sections.find(
          (s) =>
            typeof s.name === 'string' &&
            s.name.trim().toLowerCase() === sectionName.trim().toLowerCase()
        );
        if (!match || typeof match.id !== 'string') return false;
        targetSectionId = match.id;
      }
      await this.request('thread/section/move', {
        threadId: nativeThreadId,
        sectionId: targetSectionId,
      });
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    for (const t of this.activityTrailingTimers.values()) clearTimeout(t);
    this.activityTrailingTimers.clear();
    try {
      this.socket?.destroy();
    } catch {
      // ignore
    }
    this.socket = null;
    this.initialized = false;
    this.resumedThreads.clear();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('Codex app-server client closed'));
    }
    this.pending.clear();
    this.activeTurns.clear();
    this.foreignTurnIds.clear();
    this.pendingQuestions.clear();
    this.waitingInputThreads.clear();
    this.pendingInterrupts.clear();
    this.externalWriterCooldownUntil.clear();
  }
}
