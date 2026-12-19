import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  SessionSearchHit,
  SessionSearchOptions,
  SessionSearchResult,
  UnifiedMessage,
  UnifiedSession,
} from '../../shared/types';
import { OPENCODE_DB } from './opencodeClient';
import { isInjectedText } from '../utils/lastUserText';
import { querySqliteReadOnly } from '../utils/sqlite';

/**
 * Persistent, incremental SQLite FTS5 full-text search index over all harness
 * conversations.
 *
 * Design goals:
 * - Zero native dependencies: uses Node/Electron's built-in `node:sqlite` FTS5.
 * - Sub-10 ms queries across hundreds of sessions via FTS5 `unicode61` + BM25 +
 *   native `snippet()` extraction with safe `\u0001`/`\u0002` highlight markers.
 * - Never blocks the main/UI thread: reads JSONL transcripts asynchronously in
 *   256 KB chunks, yielding between chunks, pre-filtering non-conversation lines
 *   before `JSON.parse`, and tracking byte offsets so subsequent updates only
 *   read newly appended bytes (`O(new bytes)`).
 * - Graceful degradation: if `node:sqlite` is unavailable, falls back to an
 *   in-memory metadata + transcript map so search still functions.
 */

export const SNIPPET_MARK_START = '\u0001';
export const SNIPPET_MARK_END = '\u0002';

const SCHEMA_VERSION = '1';
const READ_CHUNK_BYTES = 256 * 1024;
const MAX_LINE_JSON_PARSE_BYTES = 2 * 1024 * 1024;
const MAX_SNIPPET_SOURCE_CHUNK_CHARS = 3500;
const MAX_INDEXED_CHARS_PER_SESSION = 12 * 1024 * 1024;
const DEFAULT_LIMIT = 80;
const MAX_LIMIT = 200;

interface NodeSqliteStatement {
  run: (...params: unknown[]) => { changes?: number; lastInsertRowid?: number | bigint };
  get: (...params: unknown[]) => Record<string, unknown> | undefined;
  all: (...params: unknown[]) => Record<string, unknown>[];
}

interface NodeSqliteDb {
  exec: (sql: string) => void;
  prepare: (sql: string) => NodeSqliteStatement;
  close: () => void;
}

interface NodeSqliteModule {
  DatabaseSync: new (
    location: string,
    options?: { readOnly?: boolean; open?: boolean; timeout?: number }
  ) => NodeSqliteDb;
}

let nodeSqliteCache: NodeSqliteModule | null | undefined;
function tryLoadNodeSqlite(): NodeSqliteModule | null {
  if (nodeSqliteCache !== undefined) return nodeSqliteCache;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    nodeSqliteCache = require('node:sqlite') as NodeSqliteModule;
  } catch {
    nodeSqliteCache = null;
  }
  return nodeSqliteCache;
}

export interface ExtractedTurn {
  role: 'user' | 'assistant';
  ts: number;
  text: string;
}

export interface SearchIndexOptions {
  /** Path to the SQLite index file (use `:memory:` in unit tests). */
  dbPath?: string;
  /** Optional fallback loader for sessions without a local readable JSONL (e.g. `.pb`-only Antigravity). */
  loadTranscript?: (sessionId: string, limit: number) => Promise<{ messages: UnifiedMessage[] }>;
  /** Override OpenCode DB path (tests). */
  opencodeDbPath?: string;
  /** Disable automatic background indexing pump (tests can call `drain()` explicitly). */
  manualPump?: boolean;
  now?: () => number;
}

interface IndexedSessionRow {
  session_id: string;
  source_path: string;
  file_size: number;
  file_mtime_ms: number;
  indexed_offset: number;
  indexed_chars: number;
  updated_at: number;
}

export interface ParsedSearchQuery {
  raw: string;
  /** Exact quoted phrases (lowercased, cleaned). */
  phrases: string[];
  /** Individual search terms (lowercased, cleaned, de-duplicated). */
  terms: string[];
  /** FTS5 MATCH expression combining all phrases & terms with AND. */
  ftsAndQuery: string | null;
  /** FTS5 MATCH expression per distinct clause (for cross-chunk intersection). */
  ftsClauseQueries: string[];
  /** FTS5 MATCH expression combining clauses with OR (for cross-chunk snippet fetch). */
  ftsOrQuery: string | null;
  /**
   * Same as `ftsAndQuery` but without prefix stars, so it only matches whole words.
   * Null when it would equal `ftsAndQuery` (phrase-only or one-letter queries).
   */
  ftsExactQuery: string | null;
}

/**
 * Strips characters that could confuse FTS5 syntax while preserving Unicode letters,
 * digits, and underscores (matching SQLite's `unicode61` tokenizer).
 */
function sanitizeFtsToken(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}_]+/gu, ' ')
    .trim();
}

/**
 * Parses a user search query into safe FTS5 MATCH expressions with prefix matching
 * on tokens >= 2 chars (so typing "tru" already matches "Trump") and quoted exact
 * phrase support. Never throws on special characters or FTS5 reserved keywords.
 */
export function parseSearchQuery(rawQuery: string): ParsedSearchQuery {
  const raw = rawQuery.trim();
  const phrases: string[] = [];
  const terms: string[] = [];
  const seen = new Set<string>();

  if (!raw) {
    return {
      raw: '',
      phrases,
      terms,
      ftsAndQuery: null,
      ftsClauseQueries: [],
      ftsOrQuery: null,
      ftsExactQuery: null,
    };
  }

  // Extract quoted phrases first: `"trump account"`
  const remainder = raw.replace(/"([^"]+)"/g, (_match, inner: string) => {
    const cleaned = sanitizeFtsToken(inner).toLowerCase();
    if (cleaned) {
      phrases.push(cleaned);
      for (const word of cleaned.split(/\s+/)) {
        if (word && !seen.has(word)) {
          seen.add(word);
          terms.push(word);
        }
      }
    }
    return ' ';
  });

  // Extract remaining tokens
  const cleanedRemainder = sanitizeFtsToken(remainder).toLowerCase();
  if (cleanedRemainder) {
    for (const word of cleanedRemainder.split(/\s+/)) {
      if (word && !seen.has(word)) {
        seen.add(word);
        terms.push(word);
      }
    }
  }

  const ftsClauses: string[] = [];
  const exactClauses: string[] = [];
  const phraseWords = new Set<string>();
  for (const phrase of phrases) {
    const words = phrase.split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    for (const w of words) phraseWords.add(w);
    // Double-quoted phrase in FTS5 safely quotes reserved keywords (AND/OR/NOT/NEAR)
    ftsClauses.push(`"${words.join(' ')}"`);
    exactClauses.push(`"${words.join(' ')}"`);
  }

  for (const term of terms) {
    if (phraseWords.has(term)) continue;
    // Quote every token so FTS5 reserved keywords like "not" or "or" search literally;
    // append `*` for prefix matching on >= 2 char terms.
    ftsClauses.push(term.length >= 2 ? `"${term}"*` : `"${term}"`);
    exactClauses.push(`"${term}"`);
  }

  const ftsAndQuery = ftsClauses.length > 0 ? ftsClauses.join(' AND ') : null;
  const exactQuery = exactClauses.length > 0 ? exactClauses.join(' AND ') : null;
  return {
    raw,
    phrases,
    terms,
    ftsAndQuery,
    ftsClauseQueries: ftsClauses,
    ftsOrQuery: ftsClauses.length > 0 ? ftsClauses.join(' OR ') : null,
    ftsExactQuery: exactQuery && exactQuery !== ftsAndQuery ? exactQuery : null,
  };
}

/**
 * Strips huge base64 image blobs and excessive whitespace from extracted text so the
 * FTS index stays compact and snippets stay human-readable.
 */
function sanitizeIndexedText(text: string): string {
  if (!text) return '';
  let cleaned = text;
  // Drop inline data URLs (screenshots/audio)
  if (cleaned.includes('data:') && cleaned.includes(';base64,')) {
    cleaned = cleaned.replace(/data:[a-zA-Z0-9/+.-]+;base64,[A-Za-z0-9+/=\s]{80,}/g, ' ');
  }
  // Drop system-reminder / local-command wrappers
  if (cleaned.includes('<system-reminder>')) {
    cleaned = cleaned.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ');
  }
  if (cleaned.includes('<ADDITIONAL_METADATA>')) {
    cleaned = cleaned.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, ' ');
  }
  if (cleaned.includes('<CONTEXT_SUMMARY>')) {
    cleaned = cleaned.replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g, ' ');
  }
  if (cleaned.includes('<USER_REQUEST>')) {
    cleaned = cleaned.replace(/<\/?USER_REQUEST>/g, ' ');
  }
  cleaned = cleaned.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return cleaned;
}

function isNoiseUserText(text: string): boolean {
  if (!text) return true;
  if (isInjectedText(text)) return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (
    trimmed.startsWith('<environment_context>') ||
    trimmed.startsWith('<permissions instructions>') ||
    trimmed.startsWith('<INSTRUCTIONS>') ||
    trimmed.startsWith('# AGENTS.md instructions') ||
    trimmed.startsWith('The following is a <SYSTEM_MESSAGE>')
  ) {
    return true;
  }
  return false;
}

function parseTimestamp(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Handle microseconds (Muse) vs seconds vs ms
    if (value > 1e14) return Math.floor(value / 1000);
    if (value > 1e11) return Math.floor(value);
    if (value > 1e9) return Math.floor(value * 1000);
    return fallback;
  }
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/**
 * Fallback text extractor for oversized JSONL lines (>2 MB, typically user turns with
 * embedded base64 screenshots) so accompanying human text is still indexed without
 * allocating huge JSON trees.
 */
function extractTextFieldsFromHugeLine(line: string): string {
  const parts: string[] = [];
  // Match `"text":"..."` values up to 8 KB each, skipping base64-like strings
  const re = /"text"\s*:\s*"((?:[^"\\]|\\.){1,8192})"/g;
  let m: RegExpExecArray | null;
  let total = 0;
  while ((m = re.exec(line)) !== null && total < 32_000) {
    const raw = m[1];
    if (raw.length > 200 && !raw.includes(' ') && /^[A-Za-z0-9+/=_-]+$/.test(raw.slice(0, 200))) {
      continue;
    }
    try {
      const unescaped = JSON.parse(`"${raw}"`) as string;
      if (unescaped && !isNoiseUserText(unescaped)) {
        parts.push(unescaped);
        total += unescaped.length;
      }
    } catch {
      // ignore malformed escape
    }
  }
  return parts.join('\n');
}

function extractTextFromContentField(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    const t = b.type;
    if ((t === 'text' || t === 'input_text' || t === 'output_text') && typeof b.text === 'string') {
      if (b.text) parts.push(b.text);
    }
  }
  return parts.join('\n');
}

/**
 * Stateful streaming extractor for one harness JSONL file.
 * Pre-filters lines with cheap substring checks before `JSON.parse` so 100+ MB
 * telemetry/blob records are skipped at near-disk speed.
 */
export class JsonlTurnExtractor {
  private lastCodexRole: 'user' | 'assistant' | null = null;
  private lastCodexText = '';
  private pendingGrokRole: 'user' | 'assistant' | null = null;
  private pendingGrokTs = 0;
  private pendingGrokParts: string[] = [];

  constructor(private readonly harnessGroup: string) {}

  feedLine(line: string, out: ExtractedTurn[]): void {
    if (!line || line.length < 10) return;

    switch (this.harnessGroup) {
      case 'claude':
        this.feedClaudeLine(line, out);
        return;
      case 'codex':
        this.feedCodexLine(line, out);
        return;
      case 'antigravity':
        this.feedAntigravityLine(line, out);
        return;
      case 'pi':
        this.feedPiLine(line, out);
        return;
      case 'grok':
        this.feedGrokLine(line, out);
        return;
      case 'muse':
        this.feedMuseLine(line, out);
        return;
      default:
        return;
    }
  }

  flush(out: ExtractedTurn[]): void {
    this.flushGrok(out);
  }

  private pushClean(role: 'user' | 'assistant', ts: number, rawText: string, out: ExtractedTurn[]): void {
    const cleaned = sanitizeIndexedText(rawText);
    if (!cleaned) return;
    if (role === 'user' && isNoiseUserText(cleaned)) return;
    out.push({ role, ts, text: cleaned });
  }

  private feedClaudeLine(line: string, out: ExtractedTurn[]): void {
    // Cheap pre-filter: skip api-request, api-request-blob, data-flow-records, progress, attachment, etc.
    const maybeUser = line.includes('"type":"user"') || line.includes('"type": "user"');
    const maybeAssistant =
      !maybeUser && (line.includes('"type":"assistant"') || line.includes('"type": "assistant"'));
    if (!maybeUser && !maybeAssistant) return;

    if (line.length > MAX_LINE_JSON_PARSE_BYTES) {
      const extracted = extractTextFieldsFromHugeLine(line);
      if (extracted) {
        this.pushClean(maybeUser ? 'user' : 'assistant', 0, extracted, out);
      }
      return;
    }

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const t = obj.type;
    if (t !== 'user' && t !== 'assistant') return;
    if (obj.isMeta === true) return;
    const msg = obj.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== 'object') return;
    if (msg.model === '<synthetic>') return;

    const text = extractTextFromContentField(msg.content);
    if (!text) return;
    const ts = parseTimestamp(obj.timestamp);
    this.pushClean(t, ts, text, out);
  }

  private feedCodexLine(line: string, out: ExtractedTurn[]): void {
    const isResponseItem = line.includes('"response_item"');
    const isEventMsg = !isResponseItem && line.includes('"event_msg"');
    if (!isResponseItem && !isEventMsg) return;

    if (line.length > MAX_LINE_JSON_PARSE_BYTES) {
      const extracted = extractTextFieldsFromHugeLine(line);
      if (extracted) {
        this.pushClean('user', 0, extracted, out);
      }
      return;
    }

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const payload = obj.payload as Record<string, unknown> | undefined;
    if (!payload || typeof payload !== 'object') return;
    const ts = parseTimestamp(obj.timestamp);

    let role: 'user' | 'assistant' | null = null;
    let text = '';

    if (obj.type === 'response_item' && payload.type === 'message') {
      if (payload.role === 'user' || payload.role === 'assistant') {
        role = payload.role;
        text = extractTextFromContentField(payload.content);
      }
    } else if (obj.type === 'event_msg') {
      if (payload.type === 'user_message' && typeof payload.message === 'string') {
        role = 'user';
        text = payload.message;
      } else if (payload.type === 'agent_message' && typeof payload.message === 'string') {
        role = 'assistant';
        text = payload.message;
      }
    }

    if (!role || !text) return;
    const cleaned = sanitizeIndexedText(text);
    if (!cleaned) return;
    if (role === 'user' && isNoiseUserText(cleaned)) return;

    // Codex often writes both event_msg and response_item with identical text.
    if (this.lastCodexRole === role && this.lastCodexText === cleaned) return;
    this.lastCodexRole = role;
    this.lastCodexText = cleaned;
    out.push({ role, ts, text: cleaned });
  }

  private feedAntigravityLine(line: string, out: ExtractedTurn[]): void {
    const isUser = line.includes('"USER_INPUT"');
    const isPlanner = !isUser && line.includes('"PLANNER_RESPONSE"');
    if (!isUser && !isPlanner) return;

    if (line.length > MAX_LINE_JSON_PARSE_BYTES) {
      const extracted = extractTextFieldsFromHugeLine(line);
      if (extracted) this.pushClean(isUser ? 'user' : 'assistant', 0, extracted, out);
      return;
    }

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const t = obj.type;
    if (t !== 'USER_INPUT' && t !== 'PLANNER_RESPONSE') return;
    const rawText =
      typeof obj.content === 'string'
        ? obj.content
        : typeof obj.response === 'string'
          ? obj.response
          : '';
    if (!rawText) return;
    const ts = parseTimestamp(obj.created_at ?? obj.timestamp);
    this.pushClean(t === 'USER_INPUT' ? 'user' : 'assistant', ts, rawText, out);
  }

  private feedPiLine(line: string, out: ExtractedTurn[]): void {
    if (!line.includes('"type":"message"') && !line.includes('"type": "message"')) return;

    if (line.length > MAX_LINE_JSON_PARSE_BYTES) {
      const extracted = extractTextFieldsFromHugeLine(line);
      if (extracted) this.pushClean('user', 0, extracted, out);
      return;
    }

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (obj.type !== 'message') return;
    const msg = obj.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== 'object') return;
    if (msg.role !== 'user' && msg.role !== 'assistant') return;
    const text = extractTextFromContentField(msg.content);
    if (!text) return;
    const ts = parseTimestamp(obj.timestamp ?? msg.timestamp);
    this.pushClean(msg.role, ts, text, out);
  }

  private flushGrok(out: ExtractedTurn[]): void {
    if (!this.pendingGrokRole || this.pendingGrokParts.length === 0) {
      this.pendingGrokRole = null;
      this.pendingGrokParts = [];
      return;
    }
    const joined = this.pendingGrokParts.join('');
    const role = this.pendingGrokRole;
    const ts = this.pendingGrokTs;
    this.pendingGrokRole = null;
    this.pendingGrokParts = [];
    this.pushClean(role, ts, joined, out);
  }

  private feedGrokLine(line: string, out: ExtractedTurn[]): void {
    const isUserChunk = line.includes('user_message_chunk');
    const isAgentChunk = !isUserChunk && line.includes('agent_message_chunk');
    if (!isUserChunk && !isAgentChunk) {
      // Flush pending message when a non-message event boundary arrives
      if (this.pendingGrokParts.length > 0 && (line.includes('tool_call') || line.includes('turn_'))) {
        this.flushGrok(out);
      }
      return;
    }

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const u = (obj.update && typeof obj.update === 'object'
      ? obj.update
      : obj) as Record<string, unknown>;
    const tag = u.sessionUpdate ?? u.type;
    if (tag !== 'user_message_chunk' && tag !== 'agent_message_chunk') return;
    const content = u.content as Record<string, unknown> | undefined;
    const text = typeof content?.text === 'string' ? content.text : '';
    if (!text) return;

    const role: 'user' | 'assistant' = tag === 'user_message_chunk' ? 'user' : 'assistant';
    const ts = parseTimestamp(obj.ts ?? obj.timestamp);
    if (this.pendingGrokRole && this.pendingGrokRole !== role) {
      this.flushGrok(out);
    }
    if (!this.pendingGrokRole) {
      this.pendingGrokRole = role;
      this.pendingGrokTs = ts;
    }
    this.pendingGrokParts.push(text);
    if (this.pendingGrokParts.length >= 256) {
      this.flushGrok(out);
    }
  }

  private feedMuseLine(line: string, out: ExtractedTurn[]): void {
    if (!line.includes('user_intent') && !line.includes('assistant_message_committed')) return;

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const records: Record<string, unknown>[] = [];
    if (Array.isArray(obj.children)) {
      for (const child of obj.children) {
        if (child && typeof child === 'object' && typeof (child as Record<string, unknown>).record_json === 'string') {
          try {
            records.push(JSON.parse((child as Record<string, unknown>).record_json as string) as Record<string, unknown>);
          } catch {
            // ignore
          }
        }
      }
    } else {
      records.push(obj);
    }

    for (const rec of records) {
      const payloadType = String(rec.payload_type || '');
      const payload = (rec.payload && typeof rec.payload === 'object'
        ? rec.payload
        : {}) as Record<string, unknown>;
      const ts = parseTimestamp(rec.recorded_at);
      if (payloadType === 'runtime.user_intent.accepted') {
        const text =
          typeof payload.text === 'string'
            ? payload.text
            : typeof payload.prompt === 'string'
              ? payload.prompt
              : extractTextFromContentField(payload.content ?? payload.parts);
        if (text) this.pushClean('user', ts, text, out);
      } else if (payloadType === 'runtime.session' && payload.kind === 'run') {
        const event = (payload.event && typeof payload.event === 'object'
          ? payload.event
          : {}) as Record<string, unknown>;
        if (event.kind === 'assistant_message_committed' && typeof event.text === 'string') {
          this.pushClean('assistant', ts, event.text, out);
        }
      }
    }
  }
}

/**
 * Splits a long message into bounded chunks (~3.5 KB) along whitespace/newlines so
 * FTS5 snippets and BM25 length normalization stay crisp even on huge messages.
 */
function splitIntoChunks(turn: ExtractedTurn): ExtractedTurn[] {
  if (turn.text.length <= MAX_SNIPPET_SOURCE_CHUNK_CHARS) return [turn];
  const chunks: ExtractedTurn[] = [];
  let pos = 0;
  const text = turn.text;
  while (pos < text.length) {
    let end = Math.min(text.length, pos + MAX_SNIPPET_SOURCE_CHUNK_CHARS);
    if (end < text.length) {
      const nl = text.lastIndexOf('\n', end);
      const sp = text.lastIndexOf(' ', end);
      const cut = Math.max(nl, sp);
      if (cut > pos + Math.floor(MAX_SNIPPET_SOURCE_CHUNK_CHARS * 0.5)) {
        end = cut;
      }
    }
    const slice = text.slice(pos, end).trim();
    if (slice) chunks.push({ role: turn.role, ts: turn.ts, text: slice });
    pos = end;
    while (pos < text.length && (text[pos] === ' ' || text[pos] === '\n')) pos++;
  }
  return chunks;
}

function extractTurnsFromUnifiedMessages(messages: ReadonlyArray<UnifiedMessage>): ExtractedTurn[] {
  const out: ExtractedTurn[] = [];
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    if (m.harnessMeta?.sourceKind === 'system_meta') continue;
    const parts: string[] = [];
    for (const b of m.blocks) {
      if (b.type === 'text' && b.text) parts.push(b.text);
    }
    const joined = sanitizeIndexedText(parts.join('\n'));
    if (!joined) continue;
    if (m.role === 'user' && isNoiseUserText(joined)) continue;
    out.push({ role: m.role, ts: m.timestamp || 0, text: joined });
  }
  return out;
}

const SNIPPET_BEFORE_CHARS = 40;
const SNIPPET_AFTER_CHARS = 110;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Builds a short excerpt around the densest cluster of query terms with every term
 * wrapped in SNIPPET_MARK_START/END. Done in JS on the chunk text because FTS5's
 * snippet() re-runs the whole MATCH per row (about 20 ms per row for a common prefix
 * such as "th", 3 s for a page of results).
 */
export function makeSnippet(text: string, terms: ReadonlyArray<string>): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const words = terms.filter(Boolean);
  const matches: Array<{ start: number; end: number; term: number }> = [];
  if (words.length > 0) {
    // A term matches at the start of a word and highlights the whole word, as FTS5 does.
    // One-letter terms are not prefix-searched (see parseSearchQuery), so they must be
    // whole words here too.
    const alternatives = words.map((w) =>
      w.length >= 2 ? `${escapeRegExp(w)}[\\p{L}\\p{N}_]*` : `${escapeRegExp(w)}(?![\\p{L}\\p{N}_])`
    );
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alternatives.join('|')})`, 'giu');
    for (const m of flat.matchAll(re)) {
      const lower = m[0].toLowerCase();
      const term = words.findIndex((w) => lower.startsWith(w));
      matches.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, term });
      if (matches.length > 400) break;
    }
  }
  if (matches.length === 0) {
    return flat.length > SNIPPET_BEFORE_CHARS + SNIPPET_AFTER_CHARS
      ? `${flat.slice(0, SNIPPET_BEFORE_CHARS + SNIPPET_AFTER_CHARS).trimEnd()}…`
      : flat;
  }

  // Anchor on the match whose window covers the most distinct terms (earliest wins ties).
  let anchor = matches[0];
  let bestDistinct = 0;
  for (const a of matches) {
    const seen = new Set<number>();
    for (const m of matches) {
      if (m.start >= a.start && m.end <= a.start + SNIPPET_AFTER_CHARS) seen.add(m.term);
    }
    if (seen.size > bestDistinct) {
      bestDistinct = seen.size;
      anchor = a;
      if (bestDistinct === words.length) break;
    }
  }

  let from = Math.max(0, anchor.start - SNIPPET_BEFORE_CHARS);
  let to = Math.min(flat.length, anchor.start + SNIPPET_AFTER_CHARS);
  if (from > 0) {
    const sp = flat.indexOf(' ', from);
    if (sp !== -1 && sp < anchor.start) from = sp + 1;
  }
  if (to < flat.length) {
    const sp = flat.lastIndexOf(' ', to);
    if (sp > anchor.end) to = sp;
  }
  let out = from > 0 ? '…' : '';
  let cursor = from;
  for (const m of matches) {
    if (m.start < from || m.end > to) continue;
    if (m.start < cursor) continue;
    out += flat.slice(cursor, m.start) + SNIPPET_MARK_START + flat.slice(m.start, m.end) + SNIPPET_MARK_END;
    cursor = m.end;
  }
  out += flat.slice(cursor, to);
  if (to < flat.length) out += '…';
  return out;
}

function cleanSnippet(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;

/** Lowercases and turns punctuation into spaces, the way query terms are cleaned. */
function normalizeHaystack(text: string): string {
  return sanitizeFtsToken(text).toLowerCase();
}

/**
 * How well `term` appears in `hay`: 3 = as a whole word, 2 = at the start of a word,
 * 1 = inside a word, 0 = not at all. Both sides are already normalized.
 */
export function termMatchLevel(hay: string, term: string): 0 | 1 | 2 | 3 {
  if (!term) return 0;
  let best: 0 | 1 | 2 | 3 = 0;
  let from = 0;
  for (;;) {
    const i = hay.indexOf(term, from);
    if (i === -1) return best;
    const startOk = i === 0 || !WORD_CHAR.test(hay[i - 1]);
    const endOk = i + term.length >= hay.length || !WORD_CHAR.test(hay[i + term.length]);
    const level: 1 | 2 | 3 = startOk ? (endOk ? 3 : 2) : 1;
    if (level > best) best = level;
    if (best === 3) return 3;
    from = i + 1;
  }
}

interface FieldWeights {
  phrase: number;
  whole: number;
  prefix: number;
  inside: number;
}

/**
 * Relevance tiers, highest first: whole words in the title, word starts in the title,
 * other metadata (summary, project, folder), whole words in the transcript, then text
 * found only inside longer words ("api" in "rapid"). Recency (0..30) and BM25 (0..40)
 * only order hits within a tier.
 */
export const SEARCH_TIERS = {
  title: { phrase: 1100, whole: 1000, prefix: 850, inside: 200 } satisfies FieldWeights,
  meta: { phrase: 450, whole: 400, prefix: 320, inside: 100 } satisfies FieldWeights,
  transcriptWhole: 250,
  transcriptPrefix: 180,
  transcriptAcrossTurns: 120,
} as const;

function scoreField(hay: string, parsed: ParsedSearchQuery, w: FieldWeights): number {
  if (!hay || parsed.terms.length === 0) return 0;
  for (const phrase of parsed.phrases) {
    if (termMatchLevel(hay, phrase) < 2) return 0;
  }
  let min = 3;
  for (const t of parsed.terms) {
    const level = termMatchLevel(hay, t);
    if (level === 0) return 0;
    if (level < min) min = level;
  }
  if (parsed.terms.length > 1 && min >= 2 && termMatchLevel(hay, parsed.terms.join(' ')) >= 2) {
    return w.phrase;
  }
  return min === 3 ? w.whole : min === 2 ? w.prefix : w.inside;
}

function matchesMetadata(
  s: UnifiedSession,
  parsed: ParsedSearchQuery
): { matched: boolean; titleMatch: boolean; score: number } {
  const titleScore = scoreField(
    normalizeHaystack(`${s.customTitle || ''} ${s.title || ''}`),
    parsed,
    SEARCH_TIERS.title
  );
  if (titleScore > 0) return { matched: true, titleMatch: true, score: titleScore };
  const metaScore = scoreField(
    normalizeHaystack(
      `${s.summary || ''} ${s.preview || ''} ${s.lastUserText || ''} ${s.projectName || ''} ${s.nativeSection || ''} ${s.cwd || ''} ${s.harness || ''} ${s.tmuxSessionName || ''}`
    ),
    parsed,
    SEARCH_TIERS.meta
  );
  if (metaScore > 0) return { matched: true, titleMatch: false, score: metaScore };
  return { matched: false, titleMatch: false, score: 0 };
}

interface FtsMatch {
  sessionId: string;
  role: 'user' | 'assistant';
  ts: number;
  snippet: string;
  rank: number;
  hitCount: number;
  /** whole: every term as a whole word in one chunk; prefix: some term only as a word start; across: terms in different chunks. */
  kind: 'whole' | 'prefix' | 'across';
}

export class SearchIndexService {
  private readonly dbPath: string;
  private readonly opencodeDbPath: string;
  private readonly loadTranscript?: SearchIndexOptions['loadTranscript'];
  private readonly manualPump: boolean;
  private readonly now: () => number;

  private db: NodeSqliteDb | null = null;
  private closed = false;

  /** Latest discovered sessions by ID (source of truth for visibility & metadata matching). */
  private sessionsById = new Map<string, UnifiedSession>();
  /** In-memory cache of indexed state to avoid redundant SQLite lookups on every sweep. */
  private indexedState = new Map<string, IndexedSessionRow>();
  /** Queue of session IDs waiting to be indexed or incrementally updated. */
  private pendingIds = new Set<string>();
  private pumping = false;
  private pumpPromise: Promise<void> | null = null;

  /** Fallback in-memory chunks if `node:sqlite` is unavailable. */
  private memoryChunks = new Map<string, ExtractedTurn[]>();

  constructor(opts: SearchIndexOptions = {}) {
    this.dbPath =
      opts.dbPath ?? path.join(os.homedir(), '.config', 'super-harness', 'search-index.sqlite');
    this.opencodeDbPath = opts.opencodeDbPath ?? OPENCODE_DB;
    this.loadTranscript = opts.loadTranscript;
    this.manualPump = Boolean(opts.manualPump);
    this.now = opts.now ?? (() => Date.now());
    this.openDb();
  }

  private openDb(): void {
    const mod = tryLoadNodeSqlite();
    if (!mod) return;
    try {
      if (this.dbPath !== ':memory:') {
        fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      }
      const db = new mod.DatabaseSync(this.dbPath, { timeout: 2500 });
      this.initSchema(db);
      this.db = db;
      this.loadIndexedStateCache();
    } catch {
      // If the index DB is corrupted, recreate it cleanly (it's a pure derived cache).
      if (this.dbPath !== ':memory:') {
        try {
          for (const suffix of ['', '-wal', '-shm']) {
            if (fs.existsSync(this.dbPath + suffix)) fs.unlinkSync(this.dbPath + suffix);
          }
          const db = new mod.DatabaseSync(this.dbPath, { timeout: 2500 });
          this.initSchema(db);
          this.db = db;
          this.loadIndexedStateCache();
        } catch {
          this.db = null;
        }
      } else {
        this.db = null;
      }
    }
  }

  private initSchema(db: NodeSqliteDb): void {
    if (this.dbPath !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL;');
    }
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA temp_store = MEMORY;');
    db.exec('PRAGMA cache_size = -16000;');

    db.exec(`
      CREATE TABLE IF NOT EXISTS search_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const verRow = db.prepare(`SELECT value FROM search_meta WHERE key = 'schema_version'`).get();
    if (verRow && String(verRow.value) !== SCHEMA_VERSION) {
      db.exec(`
        DROP TRIGGER IF EXISTS chunks_ai;
        DROP TRIGGER IF EXISTS chunks_ad;
        DROP TABLE IF EXISTS messages_fts;
        DROP TABLE IF EXISTS chunks;
        DROP TABLE IF EXISTS indexed_sessions;
      `);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS indexed_sessions (
        session_id TEXT PRIMARY KEY,
        source_path TEXT NOT NULL DEFAULT '',
        file_size INTEGER NOT NULL DEFAULT 0,
        file_mtime_ms INTEGER NOT NULL DEFAULT 0,
        indexed_offset INTEGER NOT NULL DEFAULT 0,
        indexed_chars INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        indexed_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        ts INTEGER NOT NULL DEFAULT 0,
        text TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chunks_session_id ON chunks(session_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        text,
        content='chunks',
        content_rowid='id',
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
        INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
      END;

      CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
      END;
    `);

    db.prepare(`INSERT OR REPLACE INTO search_meta (key, value) VALUES ('schema_version', ?)`).run(
      SCHEMA_VERSION
    );
  }

  private loadIndexedStateCache(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare(
          `SELECT session_id, source_path, file_size, file_mtime_ms, indexed_offset, indexed_chars, updated_at
           FROM indexed_sessions`
        )
        .all();
      this.indexedState.clear();
      for (const r of rows) {
        const row: IndexedSessionRow = {
          session_id: String(r.session_id),
          source_path: String(r.source_path ?? ''),
          file_size: Number(r.file_size ?? 0),
          file_mtime_ms: Number(r.file_mtime_ms ?? 0),
          indexed_offset: Number(r.indexed_offset ?? 0),
          indexed_chars: Number(r.indexed_chars ?? 0),
          updated_at: Number(r.updated_at ?? 0),
        };
        this.indexedState.set(row.session_id, row);
      }
    } catch {
      // ignore
    }
  }

  /**
   * Registers the latest discovered session list and schedules background indexing for
   * any new or grown transcripts (prioritized newest-first).
   */
  noteSessions(sessions: ReadonlyArray<UnifiedSession>): void {
    if (this.closed) return;
    const nextMap = new Map<string, UnifiedSession>();
    for (const s of sessions) {
      if (s.harness === 'master') continue;
      nextMap.set(s.id, s);
      if (this.needsIndexing(s)) {
        this.pendingIds.add(s.id);
      }
    }
    this.sessionsById = nextMap;

    // Remove queued IDs that disappeared from discovery
    for (const id of Array.from(this.pendingIds)) {
      if (!this.sessionsById.has(id)) this.pendingIds.delete(id);
    }

    if (!this.manualPump && this.pendingIds.size > 0) {
      this.startPump();
    }
  }

  /**
   * Feeds an already-loaded transcript into the index (useful for remote/ACP/non-JSONL
   * sessions that don't have a local JSONL file on disk).
   */
  noteTranscript(sessionId: string, messages: ReadonlyArray<UnifiedMessage>, sourceMtimeMs = 0): void {
    if (this.closed || !sessionId || sessionId.startsWith('master:')) return;
    const session = this.sessionsById.get(sessionId);
    // Skip if this session already has a local JSONL transcript path handled incrementally.
    if (session?.transcriptPath && session.transcriptPath.endsWith('.jsonl') && fs.existsSync(session.transcriptPath)) {
      return;
    }
    const existing = this.indexedState.get(sessionId);
    const stamp = Math.max(sourceMtimeMs, session?.updatedAt ?? 0);
    if (existing && existing.source_path === 'memory' && existing.updated_at >= stamp && existing.indexed_chars > 0) {
      return;
    }
    const turns = extractTurnsFromUnifiedMessages(messages);
    if (turns.length === 0) return;
    this.replaceSessionChunks(sessionId, turns, {
      source_path: 'memory',
      file_size: turns.length,
      file_mtime_ms: stamp,
      indexed_offset: turns.length,
      updated_at: stamp,
    });
  }

  /** Forces all currently queued sessions to finish indexing (awaitable for tests/benchmarks). */
  async drain(): Promise<void> {
    if (this.closed) return;
    this.startPump();
    if (this.pumpPromise) {
      await this.pumpPromise;
    }
  }

  getStatus(): { indexing: boolean; indexedCount: number; totalCount: number; pendingCount: number } {
    let indexedCount = 0;
    for (const id of this.sessionsById.keys()) {
      if (this.indexedState.has(id)) indexedCount++;
    }
    return {
      indexing: this.pumping || this.pendingIds.size > 0,
      indexedCount,
      totalCount: this.sessionsById.size,
      pendingCount: this.pendingIds.size,
    };
  }

  private needsIndexing(session: UnifiedSession): boolean {
    const prev = this.indexedState.get(session.id);

    // Local JSONL transcripts: check file size / mtime cheaply
    if (session.transcriptPath && session.transcriptPath.endsWith('.jsonl')) {
      try {
        const st = fs.statSync(session.transcriptPath);
        if (!prev) return st.size > 0;
        if (prev.source_path !== session.transcriptPath) return true;
        if (st.size !== prev.file_size) return true;
        if (Math.floor(st.mtimeMs) !== Math.floor(prev.file_mtime_ms)) return true;
        return false;
      } catch {
        return false;
      }
    }

    // OpenCode: stored in opencode.db SQLite
    if (session.harness === 'opencode') {
      if (!prev) return true;
      return session.updatedAt > prev.updated_at;
    }

    // Remote sessions or non-JSONL local sessions (e.g. Antigravity `.pb`/`.db` without transcript.jsonl)
    if (!session.hostAddress && this.loadTranscript) {
      if (!prev) return true;
      return session.updatedAt > prev.updated_at;
    }

    return false;
  }

  private startPump(): void {
    if (this.pumping || this.closed || this.pendingIds.size === 0) return;
    this.pumping = true;
    this.pumpPromise = this.runPump().finally(() => {
      this.pumping = false;
      this.pumpPromise = null;
      // If more sessions arrived right as we finished, kick off another pass
      if (!this.closed && !this.manualPump && this.pendingIds.size > 0) {
        setImmediate(() => this.startPump());
      }
    });
  }

  private async runPump(): Promise<void> {
    while (!this.closed && this.pendingIds.size > 0) {
      // Pick the most recently updated pending session first so recent chats become searchable immediately
      let nextSession: UnifiedSession | null = null;
      for (const id of this.pendingIds) {
        const s = this.sessionsById.get(id);
        if (!s) {
          this.pendingIds.delete(id);
          continue;
        }
        if (!nextSession || (s.updatedAt || 0) > (nextSession.updatedAt || 0)) {
          nextSession = s;
        }
      }
      if (!nextSession) break;
      this.pendingIds.delete(nextSession.id);

      try {
        await this.indexOneSession(nextSession);
      } catch {
        // Never let one malformed file stall indexing of remaining sessions
      }

      // Yield to the event loop between sessions
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  private async indexOneSession(session: UnifiedSession): Promise<void> {
    if (this.closed) return;

    if (session.transcriptPath && session.transcriptPath.endsWith('.jsonl')) {
      await this.indexJsonlSession(session, session.transcriptPath);
      return;
    }

    if (session.harness === 'opencode') {
      await this.indexOpencodeSession(session);
      return;
    }

    if (!session.hostAddress && this.loadTranscript) {
      const res = await this.loadTranscript(session.id, 120);
      const turns = extractTurnsFromUnifiedMessages(res.messages);
      this.replaceSessionChunks(session.id, turns, {
        source_path: session.transcriptPath || 'loader',
        file_size: turns.length,
        file_mtime_ms: session.updatedAt || 0,
        indexed_offset: turns.length,
        updated_at: session.updatedAt || 0,
      });
    }
  }

  private async indexJsonlSession(session: UnifiedSession, filePath: string): Promise<void> {
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(filePath);
    } catch {
      return;
    }

    const prev = this.indexedState.get(session.id);
    const sameFile = prev && prev.source_path === filePath;
    const canAppend = Boolean(sameFile && st.size >= prev!.indexed_offset && prev!.indexed_offset > 0);

    if (sameFile && st.size === prev!.file_size && Math.floor(st.mtimeMs) === Math.floor(prev!.file_mtime_ms)) {
      return;
    }

    const startOffset = canAppend ? prev!.indexed_offset : 0;
    const existingChars = canAppend ? prev!.indexed_chars : 0;

    if (st.size <= startOffset) {
      // Only mtime changed, no new bytes
      this.upsertIndexedState({
        session_id: session.id,
        source_path: filePath,
        file_size: st.size,
        file_mtime_ms: Math.floor(st.mtimeMs),
        indexed_offset: st.size,
        indexed_chars: existingChars,
        updated_at: session.updatedAt || 0,
      });
      return;
    }

    const extractor = new JsonlTurnExtractor(session.harnessGroup);
    const pendingTurns: ExtractedTurn[] = [];
    let charsAdded = 0;
    let totalChars = existingChars;

    if (!canAppend) {
      this.clearSessionChunks(session.id);
      totalChars = 0;
    }

    const fh = await fs.promises.open(filePath, 'r');
    let readPos = startOffset;
    let safeOffset = startOffset;
    let carry = '';
    const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);

    try {
      while (!this.closed && readPos < st.size) {
        const toRead = Math.min(READ_CHUNK_BYTES, st.size - readPos);
        const { bytesRead } = await fh.read(buf, 0, toRead, readPos);
        if (bytesRead <= 0) break;
        readPos += bytesRead;

        const chunkStr = carry + buf.toString('utf8', 0, bytesRead);
        let lineStart = 0;
        let nlIdx = chunkStr.indexOf('\n', lineStart);
        while (nlIdx !== -1) {
          const line = chunkStr.slice(lineStart, nlIdx).trim();
          if (line && totalChars < MAX_INDEXED_CHARS_PER_SESSION) {
            const beforeLen = pendingTurns.length;
            extractor.feedLine(line, pendingTurns);
            for (let i = beforeLen; i < pendingTurns.length; i++) {
              charsAdded += pendingTurns[i].text.length;
              totalChars += pendingTurns[i].text.length;
            }
          }
          lineStart = nlIdx + 1;
          nlIdx = chunkStr.indexOf('\n', lineStart);
        }
        carry = chunkStr.slice(lineStart);
        safeOffset = readPos - Buffer.byteLength(carry, 'utf8');

        // Flush periodically so peak memory stays tiny even on 500 MB JSONLs
        if (pendingTurns.length >= 64 || charsAdded >= 128 * 1024) {
          this.appendSessionChunks(session.id, pendingTurns);
          pendingTurns.length = 0;
          charsAdded = 0;
        }

        // Yield to keep Electron UI smooth during large cold-index reads
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      // Handle final trailing line without newline if it's complete JSON
      const trimmedCarry = carry.trim();
      if (trimmedCarry && totalChars < MAX_INDEXED_CHARS_PER_SESSION) {
        const beforeLen = pendingTurns.length;
        extractor.feedLine(trimmedCarry, pendingTurns);
        if (pendingTurns.length > beforeLen) {
          for (let i = beforeLen; i < pendingTurns.length; i++) {
            totalChars += pendingTurns[i].text.length;
          }
          safeOffset = readPos;
        } else {
          // If it's valid JSON (just non-message), advance safeOffset to EOF
          try {
            JSON.parse(trimmedCarry);
            safeOffset = readPos;
          } catch {
            // Partial line still being written by a live harness; keep safeOffset before it
          }
        }
      } else if (!trimmedCarry) {
        safeOffset = readPos;
      }

      extractor.flush(pendingTurns);
      if (pendingTurns.length > 0) {
        this.appendSessionChunks(session.id, pendingTurns);
      }
    } finally {
      await fh.close().catch(() => {});
    }

    if (!this.closed) {
      this.upsertIndexedState({
        session_id: session.id,
        source_path: filePath,
        file_size: st.size,
        file_mtime_ms: Math.floor(st.mtimeMs),
        indexed_offset: safeOffset,
        indexed_chars: totalChars,
        updated_at: session.updatedAt || 0,
      });
    }
  }

  private async indexOpencodeSession(session: UnifiedSession): Promise<void> {
    if (!fs.existsSync(this.opencodeDbPath)) return;
    const prev = this.indexedState.get(session.id);
    const lastSeq = prev && prev.source_path === this.opencodeDbPath ? prev.indexed_offset : 0;

    const rows = await querySqliteReadOnly<{ seq: number; type: string; data: string }>(
      this.opencodeDbPath,
      `SELECT seq, type, data FROM session_message
       WHERE session_id = ? AND seq > ? AND type IN ('user', 'assistant')
       ORDER BY seq ASC`,
      [session.nativeId, lastSeq]
    );

    const turns: ExtractedTurn[] = [];
    let maxSeq = lastSeq;
    let addedChars = 0;
    for (const row of rows) {
      const seq = Number(row.seq ?? 0);
      if (seq > maxSeq) maxSeq = seq;
      if (typeof row.data !== 'string') continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(row.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      const time = (parsed.time && typeof parsed.time === 'object'
        ? parsed.time
        : {}) as Record<string, unknown>;
      const ts = parseTimestamp(time.completed ?? time.created);
      if (row.type === 'user' && typeof parsed.text === 'string') {
        const cleaned = sanitizeIndexedText(parsed.text);
        if (cleaned && !isNoiseUserText(cleaned)) {
          turns.push({ role: 'user', ts, text: cleaned });
          addedChars += cleaned.length;
        }
      } else if (row.type === 'assistant') {
        const text = extractTextFromContentField(parsed.content);
        const cleaned = sanitizeIndexedText(text);
        if (cleaned) {
          turns.push({ role: 'assistant', ts, text: cleaned });
          addedChars += cleaned.length;
        }
      }
    }

    if (turns.length > 0) {
      this.appendSessionChunks(session.id, turns);
    }

    this.upsertIndexedState({
      session_id: session.id,
      source_path: this.opencodeDbPath,
      file_size: maxSeq,
      file_mtime_ms: session.updatedAt || 0,
      indexed_offset: maxSeq,
      indexed_chars: (prev?.indexed_chars ?? 0) + addedChars,
      updated_at: session.updatedAt || 0,
    });
  }

  private clearSessionChunks(sessionId: string): void {
    this.memoryChunks.delete(sessionId);
    if (!this.db) return;
    try {
      this.db.prepare(`DELETE FROM chunks WHERE session_id = ?`).run(sessionId);
    } catch {
      // ignore
    }
  }

  private appendSessionChunks(sessionId: string, turns: ReadonlyArray<ExtractedTurn>): void {
    if (turns.length === 0) return;
    const expanded: ExtractedTurn[] = [];
    for (const t of turns) {
      for (const c of splitIntoChunks(t)) expanded.push(c);
    }
    if (expanded.length === 0) return;

    if (!this.db) {
      const arr = this.memoryChunks.get(sessionId) ?? [];
      arr.push(...expanded);
      this.memoryChunks.set(sessionId, arr);
      return;
    }

    try {
      const insert = this.db.prepare(
        `INSERT INTO chunks (session_id, role, ts, text) VALUES (?, ?, ?, ?)`
      );
      this.db.exec('BEGIN');
      try {
        for (const chunk of expanded) {
          insert.run(sessionId, chunk.role, chunk.ts, chunk.text);
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch {
      // ignore write errors
    }
  }

  private replaceSessionChunks(
    sessionId: string,
    turns: ReadonlyArray<ExtractedTurn>,
    state: Omit<IndexedSessionRow, 'session_id' | 'indexed_chars'>
  ): void {
    let totalChars = 0;
    for (const t of turns) totalChars += t.text.length;
    this.clearSessionChunks(sessionId);
    this.appendSessionChunks(sessionId, turns);
    this.upsertIndexedState({
      session_id: sessionId,
      ...state,
      indexed_chars: totalChars,
    });
  }

  private upsertIndexedState(row: IndexedSessionRow): void {
    this.indexedState.set(row.session_id, row);
    if (!this.db) return;
    try {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO indexed_sessions
           (session_id, source_path, file_size, file_mtime_ms, indexed_offset, indexed_chars, updated_at, indexed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          row.session_id,
          row.source_path,
          row.file_size,
          row.file_mtime_ms,
          row.indexed_offset,
          row.indexed_chars,
          row.updated_at,
          this.now()
        );
    } catch {
      // ignore
    }
  }

  /**
   * Executes a fast full-text + metadata search across all known sessions.
   */
  search(rawQuery: string, opts: SessionSearchOptions = {}): SessionSearchResult {
    const parsed = parseSearchQuery(rawQuery);
    const status = this.getStatus();
    if (!parsed.raw) {
      return {
        query: '',
        hits: [],
        indexing: status.indexing,
        indexedCount: status.indexedCount,
        totalCount: status.totalCount,
      };
    }

    const limit = Math.max(1, Math.min(MAX_LIMIT, opts.limit ?? DEFAULT_LIMIT));
    const harnessFilter = (opts.harness || '').trim().toLowerCase();

    const passesHarnessFilter = (s: UnifiedSession): boolean => {
      if (!harnessFilter || harnessFilter === 'all') return true;
      if (harnessFilter === 'live') return Boolean(s.isLive);
      if (harnessFilter === 'tmux') return s.harness === 'claude-tmux';
      return s.harness === harnessFilter || s.harnessGroup === harnessFilter;
    };

    const hitsById = new Map<string, SessionSearchHit>();
    const metaScoreById = new Map<string, number>();

    // 1. Title and metadata matches across all known sessions. Whole words in the
    //    title rank first, then word starts, then text inside a word.
    for (const s of this.sessionsById.values()) {
      if (!passesHarnessFilter(s)) continue;
      const meta = matchesMetadata(s, parsed);
      if (meta.matched) {
        metaScoreById.set(s.id, meta.score);
        hitsById.set(s.id, {
          sessionId: s.id,
          score: meta.score,
          matchedIn: 'title',
        });
      }
    }

    // 2. Full-text transcript matches (SQLite FTS5 or in-memory fallback)
    const ftsMatches = this.db
      ? this.queryFts(parsed, limit)
      : this.queryMemoryFallback(parsed, limit);

    for (const m of ftsMatches) {
      const session = this.sessionsById.get(m.sessionId);
      if (!session || !passesHarnessFilter(session)) continue;

      // BM25 is negative (more negative = better); turn it into a bounded bonus so it
      // orders hits inside a tier without lifting them into the next one.
      const bonus = Math.max(0, Math.min(40, -m.rank * 2 + Math.log1p(m.hitCount) * 4));
      const transcriptScore =
        (m.kind === 'whole'
          ? SEARCH_TIERS.transcriptWhole
          : m.kind === 'prefix'
            ? SEARCH_TIERS.transcriptPrefix
            : SEARCH_TIERS.transcriptAcrossTurns) + bonus;
      const metaScore = metaScoreById.get(m.sessionId) ?? 0;
      const existing = hitsById.get(m.sessionId);
      const hit: SessionSearchHit = existing ?? {
        sessionId: m.sessionId,
        score: 0,
        matchedIn: 'transcript',
      };
      hit.snippet = m.snippet;
      hit.snippetRole = m.role;
      hit.matchTimestamp = m.ts > 0 ? m.ts : undefined;
      hit.score =
        Math.max(metaScore, transcriptScore) + 0.1 * Math.min(metaScore, transcriptScore);
      if (existing) hit.matchedIn = 'both';
      hitsById.set(m.sessionId, hit);
    }

    // 3. Recency orders hits within a tier (0..30 points, halving about every week).
    const nowMs = this.now();
    for (const hit of hitsById.values()) {
      const s = this.sessionsById.get(hit.sessionId);
      const ageDays = s?.updatedAt ? Math.max(0, (nowMs - s.updatedAt) / 86_400_000) : 365;
      hit.score += 30 / (1 + ageDays / 7);
    }

    const sorted = Array.from(hitsById.values())
      .sort((a, b) => {
        if (Math.abs(b.score - a.score) > 0.01) return b.score - a.score;
        const sa = this.sessionsById.get(a.sessionId)?.updatedAt ?? 0;
        const sb = this.sessionsById.get(b.sessionId)?.updatedAt ?? 0;
        return sb - sa;
      })
      .slice(0, limit);

    return {
      query: parsed.raw,
      hits: sorted,
      indexing: status.indexing,
      indexedCount: status.indexedCount,
      totalCount: status.totalCount,
    };
  }

  /**
   * For each session, the best chunk that matches `match` on its own, with its BM25 rank
   * and how many chunks matched. Snippets are computed afterwards for the winners only.
   */
  private bestChunkPerSession(
    match: string,
    cap: number
  ): Array<{ chunkId: number; sessionId: string; role: 'user' | 'assistant'; ts: number; rank: number; hitCount: number }> {
    if (!this.db) return [];
    const rows = this.db
      .prepare(
        `WITH raw AS (
           SELECT c.id AS chunk_id, c.session_id AS session_id, c.role AS role, c.ts AS ts,
                  bm25(messages_fts) AS rank
           FROM messages_fts
           JOIN chunks c ON c.id = messages_fts.rowid
           WHERE messages_fts MATCH ?
         ),
         ranked AS (
           SELECT chunk_id, session_id, role, ts, rank,
                  ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY rank ASC, ts DESC) AS rn,
                  COUNT(*) OVER (PARTITION BY session_id) AS hit_count
           FROM raw
         )
         SELECT chunk_id, session_id, role, ts, rank, hit_count
         FROM ranked
         WHERE rn = 1
         ORDER BY rank ASC, ts DESC
         LIMIT ?`
      )
      .all(match, cap);
    return rows.map((r) => ({
      chunkId: Number(r.chunk_id),
      sessionId: String(r.session_id),
      role: r.role === 'user' ? 'user' : 'assistant',
      ts: Number(r.ts ?? 0),
      rank: Number(r.rank ?? -1),
      hitCount: Number(r.hit_count ?? 1),
    }));
  }

  /** Highlighted snippets for specific chunks, built from their stored text. */
  private snippetsFor(parsed: ParsedSearchQuery, chunkIds: number[]): Map<number, string> {
    const out = new Map<number, string>();
    if (!this.db || chunkIds.length === 0) return out;
    const placeholders = chunkIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT id, text FROM chunks WHERE id IN (${placeholders})`)
      .all(...chunkIds);
    for (const r of rows) out.set(Number(r.id), makeSnippet(String(r.text ?? ''), parsed.terms));
    return out;
  }

  private queryFts(parsed: ParsedSearchQuery, limit: number): FtsMatch[] {
    if (!this.db || !parsed.ftsAndQuery) return [];
    const results = new Map<string, FtsMatch>();
    const cap = limit * 2;

    // Step A: one chunk holds every term. Whole-word matches first, then matches where a
    // term is only the start of a longer word (typing "dicta" while "dictation" exists).
    const passes: Array<{ match: string; kind: FtsMatch['kind'] }> = [];
    if (parsed.ftsExactQuery) passes.push({ match: parsed.ftsExactQuery, kind: 'whole' });
    passes.push({
      match: parsed.ftsAndQuery,
      kind: parsed.ftsExactQuery ? 'prefix' : 'whole',
    });
    for (const pass of passes) {
      if (results.size >= cap) break;
      try {
        const winners = this.bestChunkPerSession(pass.match, cap).filter(
          (w) => !results.has(w.sessionId)
        );
        const snippets = this.snippetsFor(
          parsed,
          winners.map((w) => w.chunkId)
        );
        for (const w of winners) {
          results.set(w.sessionId, {
            sessionId: w.sessionId,
            role: w.role,
            ts: w.ts,
            snippet: snippets.get(w.chunkId) ?? '',
            rank: w.rank,
            hitCount: w.hitCount,
            kind: pass.kind,
          });
        }
      } catch {
        // Ignore unexpected FTS syntax edge cases
      }
    }

    // Step B: the terms are spread over different turns of one conversation (e.g. "trump"
    // in turn 2, "kids" in turn 5). One grouped query per term, intersected in JS, then a
    // snippet from the rarest term's chunk. No per-session FTS scans.
    if (
      parsed.ftsClauseQueries.length >= 2 &&
      parsed.ftsClauseQueries.length <= 6 &&
      parsed.ftsOrQuery &&
      results.size < limit
    ) {
      try {
        const stmt = this.db.prepare(
          `SELECT c.session_id AS session_id, MAX(c.id) AS chunk_id, COUNT(*) AS n
           FROM messages_fts
           JOIN chunks c ON c.id = messages_fts.rowid
           WHERE messages_fts MATCH ?
           GROUP BY c.session_id`
        );
        let intersection: Map<string, { chunkId: number; n: number; total: number }> | null = null;
        for (const clause of parsed.ftsClauseQueries) {
          const next = new Map<string, { chunkId: number; n: number; total: number }>();
          for (const r of stmt.all(clause)) {
            const sid = String(r.session_id);
            const n = Number(r.n ?? 1);
            const chunkId = Number(r.chunk_id);
            if (intersection === null) {
              next.set(sid, { chunkId, n, total: n });
            } else {
              const prev = intersection.get(sid);
              if (!prev) continue;
              // Keep the chunk of the rarer term: its snippet says the most.
              next.set(sid, n < prev.n ? { chunkId, n, total: prev.total + n } : { ...prev, total: prev.total + n });
            }
          }
          intersection = next;
          if (intersection.size === 0) break;
        }

        const candidates = Array.from(intersection?.entries() ?? [])
          .filter(([sid]) => !results.has(sid) && this.sessionsById.has(sid))
          .slice(0, Math.max(0, cap - results.size));
        if (candidates.length > 0) {
          const chunkIds = candidates.map(([, v]) => v.chunkId);
          const snippets = this.snippetsFor(parsed, chunkIds);
          const placeholders = chunkIds.map(() => '?').join(',');
          const meta = new Map<number, { role: 'user' | 'assistant'; ts: number }>();
          for (const r of this.db
            .prepare(`SELECT id, role, ts FROM chunks WHERE id IN (${placeholders})`)
            .all(...chunkIds)) {
            meta.set(Number(r.id), {
              role: r.role === 'user' ? 'user' : 'assistant',
              ts: Number(r.ts ?? 0),
            });
          }
          for (const [sid, v] of candidates) {
            const m = meta.get(v.chunkId);
            results.set(sid, {
              sessionId: sid,
              role: m?.role ?? 'assistant',
              ts: m?.ts ?? 0,
              snippet: snippets.get(v.chunkId) ?? '',
              rank: -1,
              hitCount: v.total,
              kind: 'across',
            });
          }
        }
      } catch {
        // ignore
      }
    }

    return Array.from(results.values());
  }

  private queryMemoryFallback(
    parsed: ParsedSearchQuery,
    limit: number
  ): FtsMatch[] {
    if (parsed.terms.length === 0) return [];
    const out: FtsMatch[] = [];

    for (const [sessionId, chunks] of this.memoryChunks.entries()) {
      let bestChunk: ExtractedTurn | null = null;
      let hitCount = 0;
      const seenTerms = new Set<string>();
      for (const ch of chunks) {
        const lower = ch.text.toLowerCase();
        const allInChunk = parsed.terms.every((t) => lower.includes(t));
        if (allInChunk) {
          hitCount++;
          if (!bestChunk) bestChunk = ch;
        }
        for (const t of parsed.terms) {
          if (lower.includes(t)) seenTerms.add(t);
        }
      }
      if (!bestChunk && seenTerms.size === parsed.terms.length) {
        bestChunk = chunks.find((ch) =>
          parsed.terms.some((t) => ch.text.toLowerCase().includes(t))
        ) ?? null;
      }
      if (!bestChunk) continue;
      const lower = bestChunk.text.toLowerCase();
      const firstTerm = parsed.terms.find((t) => lower.includes(t)) ?? parsed.terms[0];
      const idx = lower.indexOf(firstTerm);
      const start = Math.max(0, idx - 48);
      const end = Math.min(bestChunk.text.length, idx + firstTerm.length + 72);
      const rawSlice = bestChunk.text.slice(start, end);
      const matchStart = idx - start;
      const highlighted =
        (start > 0 ? '…' : '') +
        rawSlice.slice(0, matchStart) +
        SNIPPET_MARK_START +
        rawSlice.slice(matchStart, matchStart + firstTerm.length) +
        SNIPPET_MARK_END +
        rawSlice.slice(matchStart + firstTerm.length) +
        (end < bestChunk.text.length ? '…' : '');
      out.push({
        sessionId,
        role: bestChunk.role,
        ts: bestChunk.ts,
        snippet: cleanSnippet(highlighted),
        rank: hitCount > 0 ? -5 : -2,
        hitCount: Math.max(1, hitCount),
        kind: hitCount > 0 ? 'prefix' : 'across',
      });
      if (out.length >= limit * 2) break;
    }
    return out;
  }

  close(): void {
    this.closed = true;
    this.pendingIds.clear();
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      this.db = null;
    }
  }
}
