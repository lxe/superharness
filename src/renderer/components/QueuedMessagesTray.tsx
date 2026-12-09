import React, { useRef, useState } from 'react';
import { ArrowRight, ChevronDown, ChevronUp, Pencil, Trash2 } from 'lucide-react';
import type { QueuedMessageItem } from '../../shared/types';
import { Badge, IconButton } from '../ui';
import { mediaUrlForPath } from '../utils/format';
import type { PreviewImageItem } from './ImageLightbox';
import { AttachmentFileTile } from './AttachmentFileTile';
import { isImageAttachment } from '../utils/attachments';

interface Props {
  items: QueuedMessageItem[];
  isAgentBusy?: boolean;
  harnessLabel?: string;
  canManageNative?: boolean;
  onSendNow: (id: string) => void | Promise<void>;
  onEdit: (id: string) => void | Promise<void>;
  onRemove: (id: string) => void | Promise<void>;
  onPreviewImage?: (images: PreviewImageItem[], index: number) => void;
}

export const QueuedMessagesTray: React.FC<Props> = ({
  items,
  isAgentBusy = true,
  harnessLabel,
  canManageNative = false,
  onSendNow,
  onEdit,
  onRemove,
  onPreviewImage,
}) => {
  const [collapsed, setCollapsed] = useState(false);
  const pendingRef = useRef(new Set<string>());
  const [pending, setPending] = useState<Set<string>>(new Set());

  const runAction = async (id: string, action: (id: string) => void | Promise<void>) => {
    if (pendingRef.current.has(id)) return;
    pendingRef.current.add(id);
    setPending(new Set(pendingRef.current));
    try {
      await action(id);
    } finally {
      pendingRef.current.delete(id);
      setPending(new Set(pendingRef.current));
    }
  };

  if (items.length === 0) return null;

  const allNative = items.every((i) => i.source === 'native');
  const subtitle =
    !isAgentBusy && allNative && harnessLabel
      ? `Held in ${harnessLabel} queue · active in ${harnessLabel} app`
      : null;

  return (
    <div className="rounded-2xl bg-surface-subtle sh-shadow-card overflow-hidden">
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        aria-expanded={!collapsed}
        className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-white/[0.03] transition-colors cursor-pointer select-none focus:outline-none focus-visible:shadow-none focus-visible:bg-white/[0.05]"
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-caption font-semibold text-ink-secondary leading-[1.35] pt-[1px]">
            Queued Messages
          </span>
          {collapsed && (
            <Badge tone="neutral" mono>
              {items.length}
            </Badge>
          )}
          {subtitle && (
            <span className="text-micro text-ink-faint leading-[1.35] pt-[1px] truncate">
              {subtitle}
            </span>
          )}
        </div>
        {collapsed ? (
          <ChevronUp className="w-3.5 h-3.5 text-ink-faint shrink-0" />
        ) : (
          <ChevronDown className="w-3.5 h-3.5 text-ink-faint shrink-0" />
        )}
      </button>

      {!collapsed && (
        <div className="border-t border-white/[0.04] divide-y divide-white/[0.04] max-h-48 overflow-y-auto">
          {items.map((item) => {
            // Codex's own queue entries edit like ours: taken out of the queue, back into the composer.
            const nativeCodex = canManageNative && item.id.startsWith('codex-q-') && item.id !== 'codex-q-unknown';
            const editable = item.source === 'super-harness' || nativeCodex;
            const actionable = editable;
            const busy = pending.has(item.id);
            const imageAtts = (item.attachments ?? []).filter(isImageAttachment);
            const itemImages: PreviewImageItem[] = imageAtts.map((att) => ({
              src: att.previewDataUrl || mediaUrlForPath(att.path),
              name: att.name,
              path: att.path,
            }));
            return (
              <div
                key={item.id}
                className="px-3.5 py-2.5 flex items-center gap-3 hover:bg-white/[0.02] transition-colors"
              >
                {item.attachments && item.attachments.length > 0 && (
                  <div className="flex items-center gap-1 shrink-0">
                    {item.attachments.slice(0, 3).map((att) =>
                      isImageAttachment(att) ? (
                        <button
                          key={att.id}
                          type="button"
                          onClick={() => onPreviewImage?.(itemImages, imageAtts.indexOf(att))}
                          className="rounded-md overflow-hidden border border-line-subtle bg-black/40 hover:border-white/30 transition-colors cursor-pointer"
                          title={att.name}
                        >
                          <img
                            src={att.previewDataUrl || mediaUrlForPath(att.path)}
                            alt={att.name}
                            className="w-8 h-8 object-cover block"
                          />
                        </button>
                      ) : (
                        <div
                          key={att.id}
                          className="w-8 h-8 rounded-md overflow-hidden border border-line-subtle"
                        >
                          <AttachmentFileTile attachment={att} />
                        </div>
                      )
                    )}
                  </div>
                )}

                <div className="flex-1 min-w-0">
                  <p className="text-body text-ink-primary line-clamp-2 leading-snug break-words">
                    {item.text || '(attachment)'}
                  </p>
                </div>

                {actionable && (
                  <div className="flex items-center gap-0.5 shrink-0">
                    <IconButton
                      size="xs"
                      label={isAgentBusy ? 'Steer now' : 'Send now'}
                      disabled={busy}
                      onClick={() => void runAction(item.id, onSendNow)}
                    >
                      <ArrowRight className="w-3.5 h-3.5" />
                    </IconButton>
                    {editable && <IconButton
                      size="xs"
                      label="Edit queued message"
                      disabled={busy}
                      onClick={() => void runAction(item.id, onEdit)}
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </IconButton>}
                    <IconButton
                      size="xs"
                      tone="danger"
                      label="Delete queued message"
                      disabled={busy}
                      onClick={() => void runAction(item.id, onRemove)}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </IconButton>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
