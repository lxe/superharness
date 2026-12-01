#!/usr/bin/env node
/**
 * Standalone zero-dependency MCP stdio server (`super-harness-mcp`).
 * Spawned by Claude CLI (`--mcp-config`), Codex CLI (`-c mcp_servers...`), or
 * Antigravity CLI when running the Superharness Master Session, and usable from any
 * harness on this machine while the app runs.
 *
 * Bridges MCP `tools/list` and `tools/call` to the Electron main process
 * loopback Control HTTP API (`SUPER_HARNESS_URL` + `SUPER_HARNESS_TOKEN`, or the
 * endpoint file the running app writes; see controlEndpoint.ts).
 */

import readline from 'node:readline';
import { CONTROL_ENDPOINT_FILE, resolveControlEndpoint } from './controlEndpoint';

const TOOLS = [
  {
    name: 'sh_list_harnesses',
    description:
      'List all detected local AI coding harnesses (Codex, Claude Desktop/tmux, Antigravity, Muse, Pi, OpenCode), their running process counts, daemon status, and remote-control state.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sh_list_folders',
    description:
      'List all custom Superharness folders, their IDs/colors/session counts, and the current sidebarGroupBy mode.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sh_list_sessions',
    description:
      'List and search sessions across all harnesses (Codex, Claude tmux, Claude Desktop, Claude CLI, Antigravity, Muse, Pi, OpenCode). Includes title, projectName, cwd, preview, folderId, nativeSection, and status.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional text filter across title, project, cwd, preview, tags' },
        harness: {
          type: 'string',
          description: 'Optional harness filter: codex, claude, claude-tmux, claude-desktop, antigravity, muse, pi, opencode, grok, acp',
        },
        folderId: { type: 'string', description: 'Optional folder ID filter' },
        liveOnly: { type: 'boolean', description: 'Only return currently live/running sessions' },
      },
    },
  },
  {
    name: 'sh_read_session',
    description: 'Read recent coalesced messages from any session by its Superharness ID.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', description: 'Session ID such as codex:<uuid> or claude-tmux:<uuid>' },
        limit: { type: 'number', description: 'Max recent messages to return (default 15)' },
      },
    },
  },
  {
    name: 'sh_send_message',
    description:
      'Send a message/prompt directly to an existing session (via tmux send-keys for live tmux sessions, or CLI resume for Codex/Claude/Antigravity).',
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'message'],
      properties: {
        sessionId: { type: 'string' },
        message: { type: 'string' },
      },
    },
  },
  {
    name: 'sh_start_session',
    description:
      'Launch a brand-new session on a chosen harness (e.g., claude-tmux with remote-control, codex, claude-cli, antigravity, muse, pi, opencode, grok, or acp for an agent configured in ~/.config/super-harness/acp-agents.json).',
    inputSchema: {
      type: 'object',
      required: ['harness', 'cwd'],
      properties: {
        harness: { type: 'string', enum: ['codex', 'claude-tmux', 'claude-cli', 'antigravity', 'muse', 'pi', 'opencode', 'grok', 'acp'] },
        agent: { type: 'string', description: 'For harness acp: the agent ID from acp-agents.json' },
        cwd: { type: 'string' },
        title: { type: 'string' },
        prompt: { type: 'string' },
        remoteControl: { type: 'boolean' },
      },
    },
  },
  {
    name: 'sh_organize',
    description:
      'Organize the Superharness sidebar (syncs live to both Desktop and Mobile): create/rename/delete/reorder custom folders, assign sessions to folders (by folderId or folderName — auto-creates if missing), move sessions between native harness sections, pin/unpin, rename, tag, or hide sessions.',
    inputSchema: {
      type: 'object',
      required: ['actions'],
      properties: {
        actions: {
          type: 'array',
          items: {
            type: 'object',
            required: ['type'],
            properties: {
              type: {
                type: 'string',
                enum: [
                  'create_folder',
                  'delete_folder',
                  'rename_folder',
                  'reorder_folders',
                  'assign_folder',
                  'move_section',
                  'pin',
                  'unpin',
                  'pin_top',
                  'unpin_top',
                  'rename_session',
                  'tag_session',
                  'hide_session',
                  'unhide_session',
                ],
              },
              folderId: { type: 'string' },
              folderIds: { type: 'array', items: { type: 'string' } },
              folderName: { type: 'string' },
              folderColor: { type: 'string' },
              sectionName: { type: 'string' },
              sectionOrder: { type: 'number' },
              sessionId: { type: 'string' },
              title: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    },
  },
  {
    name: 'sh_update_settings',
    description:
      'Update Superharness settings such as sidebarGroupBy (native|folders|project|harness|recent), pollIntervalMs, maxSessionsPerHarness, showArchived, or enabledHarnesses.',
    inputSchema: {
      type: 'object',
      properties: {
        sidebarGroupBy: { type: 'string', enum: ['native', 'folders', 'project', 'harness', 'recent'] },
        pollIntervalMs: { type: 'number' },
        maxSessionsPerHarness: { type: 'number' },
        showArchived: { type: 'boolean' },
        showHidden: { type: 'boolean' },
      },
    },
  },
  {
    name: 'sh_control_harness',
    description: 'Start or stop a harness remote-control background daemon.',
    inputSchema: {
      type: 'object',
      required: ['harness', 'action'],
      properties: {
        harness: { type: 'string', enum: ['codex', 'claude', 'antigravity', 'muse'] },
        action: { type: 'string', enum: ['start_remote', 'stop_remote'] },
      },
    },
  },
  {
    name: 'sh_update_session',
    description:
      "Change one session's model, reasoning effort and/or permission mode. Returns a per-field status: applied (in effect now), next_message (Superharness applies it on the next message it sends), needs_restart (pass restart:true to restart the live terminal process; the conversation resumes), unsupported, invalid (detail lists valid values) or failed. Support by harness: Claude Desktop/CLI sessions — all three, on the next message. Claude in tmux — permission mode switches live (Shift+Tab, verified); model and effort need restart:true (typing /model or /effort would also change the user's global defaults). Codex — all three on the next turn; permission presets default, read-only, auto (workspace-write sandbox), full-access (no sandbox), with escalation off because Superharness auto-accepts approvals. Muse — model and effort on the next turn; permission mode unsupported (Superharness runs Muse turns allow-all). Antigravity — model on the next message; effort and permission mode unsupported. Pi — model (provider/modelId) and thinking level (off, minimal, low, medium, high, xhigh, max) apply immediately when Superharness hosts the session, otherwise on the next message; unsupported while the session is open in a Pi terminal; permission mode unsupported (Pi has none). OpenCode — model (providerID/modelId, must be in OpenCode's model list) and effort (the model's variants) apply immediately through the OpenCode server; permission presets default (OpenCode config decides), ask (OpenCode asks before tools; answer in OpenCode) and auto (tools run without asking) change only the session's catch-all rule. Sessions on another machine — unsupported. Aliases like 'bypass', 'yolo', 'full-auto', 'plan', 'sonnet', 'opus' are accepted; an empty string clears the override.",
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', description: 'Session id from sh_list_sessions, e.g. claude:<uuid>.' },
        model: { type: 'string', description: 'Harness model id or alias (e.g. sonnet, opus, gpt-5.3-codex).' },
        reasoningEffort: { type: 'string', description: 'e.g. low, medium, high, xhigh, max (harness-specific).' },
        permissionMode: {
          type: 'string',
          description: 'Claude: manual (alias default), acceptEdits, auto, plan, dontAsk, bypassPermissions. Codex: default, read-only, auto, full-access.',
        },
        restart: {
          type: 'boolean',
          description: 'Allow restarting a live Claude tmux process to apply model/effort (conversation resumes).',
        },
      },
    },
  },
  {
    name: 'sh_read_memory',
    description:
      "Read the Master Orchestrator's memory (~/.config/super-harness/orchestrator/MEMORY.md): the running markdown summary of what's going on, open threads, lxe's decisions and next steps. Read it when a conversation starts or after a harness switch.",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sh_write_memory',
    description:
      "Replace the Master Orchestrator's memory file with an updated markdown summary (under 64 KB; a summary, not a log). Update it whenever something worth remembering changes: new work started or finished, a decision from lxe, an owner of a task. Keep the headings: What's going on / Open threads and who owns them / Decisions and preferences from lxe / Next steps.",
    inputSchema: {
      type: 'object',
      required: ['content'],
      properties: { content: { type: 'string', description: 'The complete new MEMORY.md content.' } },
    },
  },
  {
    name: 'sh_restart_app',
    description:
      'Safely restart Superharness via a detached watchdog (optionally running npm run build first) so the app comes back cleanly without dying mid-shutdown.',
    inputSchema: {
      type: 'object',
      properties: {
        build: {
          type: 'boolean',
          description: 'If true, rebuild main and renderer before restarting.',
        },
      },
    },
  },
  {
    name: 'sh_refresh_summaries',
    description:
      'Rewrite the one-line "doing now" summaries shown under session rows for threads that changed since their last summary (one batched small-model call). Runs automatically at idle times; call it to refresh now. `force` includes sessions that are still running or just changed; `sessionIds` limits it to those sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean' },
        sessionIds: { type: 'array', items: { type: 'string' } },
      },
    },
  },
];

async function apiRequest(method: string, pathAndQuery: string, body?: unknown): Promise<unknown> {
  // Resolved per call, so a standalone server keeps working after the app restarts.
  const endpoint = resolveControlEndpoint();
  if (!endpoint) {
    throw new Error(
      `Superharness is not reachable: set SUPER_HARNESS_URL / SUPER_HARNESS_TOKEN or start the app (it writes ${CONTROL_ENDPOINT_FILE})`
    );
  }
  const res = await fetch(`${endpoint.url}${pathAndQuery}`, {
    method,
    headers: {
      Authorization: `Bearer ${endpoint.token}`,
      'Content-Type': 'application/json',
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { status: res.status, text };
  }
}

async function executeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case 'sh_list_harnesses':
      return apiRequest('GET', '/api/harnesses');
    case 'sh_list_folders':
      return apiRequest('GET', '/api/folders');
    case 'sh_list_sessions': {
      const qs = new URLSearchParams();
      if (args.query) qs.set('q', String(args.query));
      if (args.harness) qs.set('harness', String(args.harness));
      if (args.folderId) qs.set('folderId', String(args.folderId));
      if (args.liveOnly) qs.set('live', 'true');
      return apiRequest('GET', `/api/sessions?${qs.toString()}`);
    }
    case 'sh_read_session': {
      const qs = new URLSearchParams();
      qs.set('sessionId', String(args.sessionId || ''));
      qs.set('limit', String(args.limit || 15));
      return apiRequest('GET', `/api/transcript?${qs.toString()}`);
    }
    case 'sh_send_message':
      return apiRequest('POST', '/api/send', args);
    case 'sh_start_session':
      return apiRequest('POST', '/api/start', args);
    case 'sh_organize':
      return apiRequest('POST', '/api/organize', args);
    case 'sh_update_settings':
      return apiRequest('POST', '/api/settings', args);
    case 'sh_control_harness':
      return apiRequest('POST', '/api/control-harness', args);
    case 'sh_update_session':
      return apiRequest('POST', '/api/session-config', args);
    case 'sh_read_memory':
      return apiRequest('GET', '/api/orchestrator/memory');
    case 'sh_write_memory':
      return apiRequest('POST', '/api/orchestrator/memory', args);
    case 'sh_refresh_summaries':
      return apiRequest('POST', '/api/summaries/refresh', args);
    case 'sh_restart_app':
      return apiRequest('POST', '/api/restart', args);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function sendResponse(id: unknown, result: unknown): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function sendError(id: unknown, code: number, message: string): void {
  process.stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`
  );
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: { id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = req;
  if (!method) return;

  // Notifications have no id
  if (method === 'notifications/initialized' || id === undefined) return;

  try {
    if (method === 'initialize') {
      sendResponse(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'super-harness-mcp', version: '0.1.0' },
      });
      return;
    }

    if (method === 'tools/list') {
      sendResponse(id, { tools: TOOLS });
      return;
    }

    if (method === 'tools/call') {
      const toolName = String(params?.name || '');
      const toolArgs = (params?.arguments ?? {}) as Record<string, unknown>;
      const data = await executeTool(toolName, toolArgs);
      sendResponse(id, {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      });
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    sendError(id, -32000, err instanceof Error ? err.message : String(err));
  }
});
