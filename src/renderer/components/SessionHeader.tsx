import React, { useEffect, useRef, useState } from 'react';
import { HARNESS_TITLES } from '../utils/harnessMeta';
import {
  Archive,
  Check,
  ChevronLeft,
  ChevronRight,
  Columns2,
  CornerLeftUp,
  Folder,
  GitBranch,
  HelpCircle,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type { OrganizeAction, SessionFolder, SessionStats, UnifiedSession } from '../../shared/types';
import {
  Badge,
  Button,
  IconButton,
  Input,
  MenuDivider,
  MenuItem,
  MenuSectionLabel,
  PopoverSurface,
} from '../ui';
import { formatRelativeTime } from '../utils/format';
import { SessionUsage } from './SessionUsage';
import { useWindowCloseInset } from './WindowCloseButton';

export interface SessionHeaderProps {
  session: UnifiedSession;
  stats?: SessionStats;
  contextCapacity?: number;
  isMaster: boolean;
  subagents: UnifiedSession[];
  folders: SessionFolder[];
  isSplitPane?: boolean;
  hasSplitOpen: boolean;
  onSelectSession: (id: string) => void;
  onOrganize: (actions: OrganizeAction[]) => void;
  onReloadTranscript: () => void;
  onPromoteToTmux?: () => void;
  onArchiveSession: (session: UnifiedSession, killTmux?: boolean) => void;
  onClearMaster: () => void;
  onOpenPath: (
    filePath: string,
    opts?: {
      startLine?: number;
      endLine?: number;
      mode?: 'auto' | 'internal' | 'editor' | 'file-manager' | 'terminal';
      tmuxSession?: string;
    }
  ) => void;
  onToggleSplit: () => void;
  onCloseSplit?: () => void;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
}

/**
 * Single-line draggable session header: title & inline rename, nested subagents
 * switcher, tmux terminal mirror toggle, top-pin toggle, split-view control,
 * and overflow actions menu.
 */
export const SessionHeader: React.FC<SessionHeaderProps> = React.memo(
  ({
    session,
    stats,
    contextCapacity,
    isMaster,
    subagents,
    folders,
    isSplitPane,
    hasSplitOpen,
    onSelectSession,
    onOrganize,
    onReloadTranscript,
    onPromoteToTmux,
    onArchiveSession,
    onClearMaster,
    onOpenPath,
    onToggleSplit,
    onCloseSplit,
    canGoBack,
    canGoForward,
    onNavigateBack,
    onNavigateForward,
  }) => {
    const windowCloseInset = useWindowCloseInset();
    const parentId = session.isSubagent ? session.parentSessionId : undefined;
    const [menuOpen, setMenuOpen] = useState(false);
    const [subagentsOpen, setSubagentsOpen] = useState(false);
    const [editingTitle, setEditingTitle] = useState(false);
    const [titleDraft, setTitleDraft] = useState('');
    const subagentsTriggerRef = useRef<HTMLSpanElement | null>(null);
    const menuTriggerRef = useRef<HTMLSpanElement | null>(null);

    useEffect(() => {
      setMenuOpen(false);
      setSubagentsOpen(false);
      setEditingTitle(false);
    }, [session.id]);

    const saveTitle = () => {
      onOrganize([{ type: 'rename_session', sessionId: session.id, title: titleDraft }]);
      setEditingTitle(false);
    };

    return (
      <header
        className={`sh-drag-region h-12 px-5 border-b border-line-hairline flex items-center justify-between gap-3 shrink-0 relative ${windowCloseInset}`}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          {!isSplitPane && (onNavigateBack || onNavigateForward) && (
            <div className="flex items-center gap-0.5 shrink-0 -ml-1.5">
              <IconButton
                size="xs"
                label="Back (Alt+← / Mouse Back)"
                disabled={!canGoBack}
                onClick={onNavigateBack}
              >
                <ChevronLeft className="w-4 h-4" />
              </IconButton>
              <IconButton
                size="xs"
                label="Forward (Alt+→ / Mouse Forward)"
                disabled={!canGoForward}
                onClick={onNavigateForward}
              >
                <ChevronRight className="w-4 h-4" />
              </IconButton>
            </div>
          )}
          {parentId && (
            <IconButton size="xs" label="Go to parent chat" onClick={() => onSelectSession(parentId)}>
              <CornerLeftUp className="w-4 h-4" aria-hidden="true" />
            </IconButton>
          )}
          {editingTitle ? (
            <div className="flex items-center gap-1">
              <Input
                autoFocus
                inputSize="sm"
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') saveTitle();
                  if (e.key === 'Escape') setEditingTitle(false);
                }}
                className="w-64"
              />
              <IconButton size="xs" label="Save title" onClick={saveTitle}>
                <Check className="w-3.5 h-3.5" />
              </IconButton>
            </div>
          ) : (
            <div className="flex items-center gap-2 min-w-0">
              <SessionUsage
                key={session.id}
                harness={session.harness}
                group={session.harnessGroup}
                stats={stats}
                capacity={contextCapacity}
              />
              <h1 className="text-label font-medium text-ink-primary truncate">{session.title}</h1>
              {session.status === 'waiting_input' && (
                <Badge
                  tone="warning"
                  size="sm"
                  data-waiting-input-pill="true"
                  icon={<HelpCircle className="w-3 h-3" />}
                  className="rounded-full gap-1 px-2 ring-1 ring-inset ring-amber-400/25 shrink-0 translate-y-[1px]"
                  title="This thread is waiting for your input"
                >
                  Needs input
                </Badge>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {subagents.length > 0 && (
            <div className="relative flex items-center">
              <span ref={subagentsTriggerRef} className="flex items-center">
                <Button
                  size="xs"
                  variant={subagentsOpen ? 'secondary' : 'ghost'}
                  onClick={() => setSubagentsOpen((v) => !v)}
                  iconLeft={<GitBranch className="w-3.5 h-3.5" />}
                >
                  {subagents.length}
                </Button>
              </span>

              {subagentsOpen && (
                <PopoverSurface
                  width="auto"
                  onClose={() => setSubagentsOpen(false)}
                  ignoreRef={subagentsTriggerRef}
                  className="sh-no-drag absolute right-0 top-9 z-40 w-72 space-y-1"
                >
                  <div className="px-2 py-1 text-micro font-medium text-ink-muted flex items-center justify-between">
                    <span>Subagents ({subagents.length})</span>
                    <span className="text-micro text-ink-faint">Nested & archived</span>
                  </div>
                  <div className="max-h-64 overflow-y-auto space-y-0.5">
                    {subagents.map((sub) => (
                      <MenuItem
                        key={sub.id}
                        onClick={() => {
                          setSubagentsOpen(false);
                          onSelectSession(sub.id);
                        }}
                        rightSlot={
                          <span className="text-micro">
                            {sub.status === 'running'
                              ? 'running'
                              : formatRelativeTime(sub.updatedAt)}
                          </span>
                        }
                      >
                        {sub.title}
                      </MenuItem>
                    ))}
                  </div>
                </PopoverSurface>
              )}
            </div>
          )}

          {!isMaster && (
            <IconButton
              label={
                session.pinnedToTop ? 'Unpin from Superharness top' : 'Pin to Superharness top'
              }
              tone={session.pinnedToTop ? 'warning' : 'default'}
              onClick={() =>
                onOrganize([
                  {
                    type: session.pinnedToTop ? 'unpin_top' : 'pin_top',
                    sessionId: session.id,
                  },
                ])
              }
              className={
                session.pinnedToTop ? 'bg-amber-400/10 hover:bg-amber-400/15' : undefined
              }
            >
              <Pin className="w-4 h-4 translate-y-[0.5px]" strokeWidth={1.75} />
            </IconButton>
          )}

          {isSplitPane ? (
            <IconButton label="Close split" onClick={onCloseSplit}>
              <X className="w-4 h-4" strokeWidth={1.75} />
            </IconButton>
          ) : (
            <IconButton label="Split view (Ctrl+\)" active={hasSplitOpen} onClick={onToggleSplit}>
              <Columns2 className="w-4 h-4" strokeWidth={1.75} />
            </IconButton>
          )}

          <div className="relative flex items-center">
            <span ref={menuTriggerRef} className="flex items-center">
              <IconButton label="More options" active={menuOpen} onClick={() => setMenuOpen((v) => !v)}>
                <MoreHorizontal className="w-4 h-4" strokeWidth={1.75} />
              </IconButton>
            </span>

            {menuOpen && (
              <PopoverSurface
                width="sm"
                onClose={() => setMenuOpen(false)}
                ignoreRef={menuTriggerRef}
                className="sh-no-drag absolute right-0 top-9 z-40 w-52 space-y-0.5"
              >
                {!isMaster && (
                  <>
                    <MenuItem
                      icon={<Pencil className="w-3.5 h-3.5" />}
                      onClick={() => {
                        setTitleDraft(session.title);
                        setEditingTitle(true);
                        setMenuOpen(false);
                      }}
                    >
                      Rename
                    </MenuItem>
                    <MenuItem
                      icon={
                        <Pin
                          className={`w-3.5 h-3.5 ${
                            session.pinnedToTop ? 'text-amber-400' : 'text-ink-muted'
                          }`}
                        />
                      }
                      onClick={() => {
                        onOrganize([
                          {
                            type: session.pinnedToTop ? 'unpin_top' : 'pin_top',
                            sessionId: session.id,
                          },
                        ]);
                        setMenuOpen(false);
                      }}
                    >
                      {session.pinnedToTop ? 'Unpin from top' : 'Pin to Superharness top'}
                    </MenuItem>
                    {session.pinned && (
                      <MenuItem
                        icon={<PinOff className="w-3.5 h-3.5 text-amber-400" />}
                        onClick={() => {
                          onOrganize([{ type: 'unpin', sessionId: session.id }]);
                          setMenuOpen(false);
                        }}
                      >
                        Unpin from{' '}
                        {session.harnessGroup === 'master'
                          ? 'Superharness'
                          : HARNESS_TITLES[session.harnessGroup]}
                      </MenuItem>
                    )}
                    {folders.length > 0 && (
                      <>
                        <MenuDivider />
                        <MenuSectionLabel>Move to folder</MenuSectionLabel>
                        <MenuItem
                          active={!session.folderId}
                          onClick={() => {
                            onOrganize([
                              { type: 'assign_folder', sessionId: session.id, folderId: null },
                            ]);
                            setMenuOpen(false);
                          }}
                        >
                          None
                        </MenuItem>
                        {folders.map((f) => (
                          <MenuItem
                            key={f.id}
                            active={session.folderId === f.id}
                            icon={<Folder className="w-3 h-3" />}
                            onClick={() => {
                              onOrganize([
                                { type: 'assign_folder', sessionId: session.id, folderId: f.id },
                              ]);
                              setMenuOpen(false);
                            }}
                          >
                            {f.name}
                          </MenuItem>
                        ))}
                      </>
                    )}
                    <MenuDivider />
                    {session.dispatchMode !== 'tmux-send' && onPromoteToTmux && (
                      <MenuItem
                        icon={<Terminal className="w-3.5 h-3.5 text-emerald-300" />}
                        onClick={() => {
                          onPromoteToTmux();
                          setMenuOpen(false);
                        }}
                      >
                        {session.harnessGroup === 'muse'
                          ? 'Restart in tmux (take over terminal)'
                          : 'Move to tmux + Remote'}
                      </MenuItem>
                    )}
                    <MenuItem
                      icon={<RefreshCw className="w-3.5 h-3.5" />}
                      onClick={() => {
                        onReloadTranscript();
                        setMenuOpen(false);
                      }}
                    >
                      Reload transcript
                    </MenuItem>
                    <MenuItem
                      tone="warning"
                      icon={<Archive className="w-3.5 h-3.5" />}
                      onClick={() => {
                        onArchiveSession(session, false);
                        setMenuOpen(false);
                      }}
                    >
                      Archive
                    </MenuItem>
                  </>
                )}
                {isMaster && (
                  <MenuItem
                    tone="danger"
                    icon={<Trash2 className="w-3.5 h-3.5" />}
                    onClick={() => {
                      onClearMaster();
                      setMenuOpen(false);
                    }}
                  >
                    Clear history
                  </MenuItem>
                )}
                <MenuDivider />
                <MenuItem
                  icon={<Terminal className="w-3.5 h-3.5" />}
                  onClick={() => {
                    onOpenPath(session.cwd, {
                      mode: 'terminal',
                      tmuxSession: session.tmuxSessionName,
                    });
                    setMenuOpen(false);
                  }}
                >
                  {session.tmuxSessionName
                    ? 'Attach in Terminal'
                    : 'Open in Terminal'}
                </MenuItem>
                <MenuItem
                  icon={<Folder className="w-3.5 h-3.5" />}
                  onClick={() => {
                    onOpenPath(session.cwd, { mode: 'file-manager' });
                    setMenuOpen(false);
                  }}
                >
                  Open Folder
                </MenuItem>
                <MenuItem
                  icon={<Pencil className="w-3.5 h-3.5" />}
                  onClick={() => {
                    onOpenPath(session.cwd, { mode: 'editor' });
                    setMenuOpen(false);
                  }}
                >
                  Open Workspace in Editor
                </MenuItem>
                <div className="border-t border-line-hairline mt-1 pt-1.5 px-2.5 py-1 text-micro font-mono text-ink-faint break-all">
                  {session.cwd}
                </div>
              </PopoverSurface>
            )}
          </div>
        </div>
      </header>
    );
  }
);
