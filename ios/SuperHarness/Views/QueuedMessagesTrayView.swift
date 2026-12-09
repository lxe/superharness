import SwiftUI

/// Desktop-aligned queued messages tray docked cleanly above the composer.
/// Follows Desktop `QueuedMessagesTray.tsx` heuristics: calm single-surface card,
/// hairline row dividers (no double-nested cards), compact attachment thumbnails,
/// and direct Send/Steer Now, Edit, and Delete actions per row.
public struct QueuedMessagesTrayView: View {
    public let items: [QueuedMessageItem]
    public let isAgentBusy: Bool
    public let harnessLabel: String?
    public let canManageNative: Bool
    public let onSendNow: ((String) async -> Void)?
    public let onEdit: ((String) async -> Void)?
    public let onRemove: ((String) async -> Void)?
    public let onTapAttachment: ((ImageAttachment) -> Void)?
    public let onLoadMedia: ((String) async -> Data?)?

    @State private var isExpanded: Bool = true
    @State private var pendingIds: Set<String> = []

    public init(
        items: [QueuedMessageItem],
        isAgentBusy: Bool = true,
        harnessLabel: String? = nil,
        canManageNative: Bool = false,
        onSendNow: ((String) async -> Void)? = nil,
        onEdit: ((String) async -> Void)? = nil,
        onRemove: ((String) async -> Void)? = nil,
        onTapAttachment: ((ImageAttachment) -> Void)? = nil,
        onLoadMedia: ((String) async -> Data?)? = nil
    ) {
        self.items = items
        self.isAgentBusy = isAgentBusy
        self.harnessLabel = harnessLabel
        self.canManageNative = canManageNative
        self.onSendNow = onSendNow
        self.onEdit = onEdit
        self.onRemove = onRemove
        self.onTapAttachment = onTapAttachment
        self.onLoadMedia = onLoadMedia
    }

    private var allNative: Bool {
        !items.isEmpty && items.allSatisfy { $0.source.lowercased() == "native" }
    }

    private var subtitle: String? {
        guard !isAgentBusy, allNative, let harnessLabel, !harnessLabel.isEmpty else { return nil }
        return "Held in \(harnessLabel) queue"
    }

    /// Matches the composer box (`SHComposerSurface`) continuous squircle corner radius.
    public static let cornerRadius: CGFloat = SHRadius.panel

    /// Codex's own queue entries edit like ours: taken out of the queue, back into the composer.
    public static func isEditable(_ item: QueuedMessageItem, canManageNative: Bool = false) -> Bool {
        if item.source.lowercased() == "super-harness" { return true }
        return canManageNative && item.id.hasPrefix("codex-q-") && item.id != "codex-q-unknown"
    }

    public static func isActionable(_ item: QueuedMessageItem, canManageNative: Bool) -> Bool {
        isEditable(item, canManageNative: canManageNative)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeInOut(duration: 0.16)) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    Text("Queued Messages")
                        .font(SHTypography.caption.weight(.semibold))
                        .foregroundStyle(SHColor.inkSecondary)

                    if !isExpanded {
                        Text("\(items.count)")
                            .font(SHTypography.monoSmall.weight(.medium))
                            .foregroundStyle(SHColor.inkSecondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Color.white.opacity(0.08), in: Capsule())
                    }

                    if let subtitle {
                        Text(subtitle)
                            .font(SHTypography.micro)
                            .foregroundStyle(SHColor.inkFaint)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    Spacer(minLength: 4)

                    Image(systemName: isExpanded ? "chevron.down" : "chevron.up")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(SHColor.inkFaint)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("queue.header")

            if isExpanded {
                Rectangle()
                    .fill(Color.white.opacity(0.05))
                    .frame(height: 0.5)

                if items.count > 3 {
                    ScrollView(.vertical, showsIndicators: true) {
                        rowsList
                    }
                    .frame(maxHeight: 164)
                } else {
                    rowsList
                }
            }
        }
        .background(SHColor.surfaceSubtle)
        .clipShape(RoundedRectangle(cornerRadius: Self.cornerRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Self.cornerRadius, style: .continuous)
                .stroke(Color.white.opacity(0.06), lineWidth: 0.5)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("queue.tray")
    }

    private var rowsList: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                if index > 0 {
                    Rectangle()
                        .fill(Color.white.opacity(0.04))
                        .frame(height: 0.5)
                }
                rowView(for: item)
            }
        }
    }

    @ViewBuilder
    private func rowView(for item: QueuedMessageItem) -> some View {
        let trimmed = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let attachments = item.attachments ?? []
        let editable = Self.isEditable(item, canManageNative: canManageNative)
        let actionable = Self.isActionable(item, canManageNative: canManageNative)
            && (onSendNow != nil || onEdit != nil || onRemove != nil)
        let isPending = pendingIds.contains(item.id)

        HStack(alignment: .center, spacing: 10) {
            if !attachments.isEmpty {
                let thumbs = attachments.prefix(3).map { att in
                    SHAttachmentThumbItem(
                        id: att.id,
                        name: att.name,
                        path: att.path,
                        mimeType: att.mimeType,
                        dataUrl: att.previewDataUrl
                    )
                }
                SHAttachmentThumbStrip(
                    items: thumbs,
                    thumbSize: 30,
                    onTap: { tapped in
                        if let match = attachments.first(where: { $0.id == tapped.id }) {
                            onTapAttachment?(match)
                        }
                    },
                    onLoadMedia: onLoadMedia
                )
                .fixedSize()
            }

            Text(
                trimmed.isEmpty
                    ? (attachments.count == 1 ? "(attachment)" : "(\(attachments.count) attachments)")
                    : trimmed
            )
            .font(SHTypography.caption)
            .foregroundStyle(trimmed.isEmpty ? SHColor.inkFaint : SHColor.inkPrimary)
            .lineLimit(2)
            .frame(maxWidth: .infinity, alignment: .leading)

            if actionable {
                HStack(spacing: 2) {
                    if let onSendNow {
                        actionButton(
                            systemImage: "arrow.right",
                            tint: SHColor.inkSecondary,
                            label: isAgentBusy ? "Steer now" : "Send now",
                            identifier: "queue.send.\(item.id)",
                            disabled: isPending
                        ) {
                            await runAction(item.id) { await onSendNow(item.id) }
                        }
                    }

                    if editable, let onEdit {
                        actionButton(
                            systemImage: "pencil",
                            tint: SHColor.inkSecondary,
                            label: "Edit queued message",
                            identifier: "queue.edit.\(item.id)",
                            disabled: isPending
                        ) {
                            await runAction(item.id) { await onEdit(item.id) }
                        }
                    }

                    if let onRemove {
                        actionButton(
                            systemImage: "trash",
                            tint: SHColor.statusDanger.opacity(0.85),
                            label: "Delete queued message",
                            identifier: "queue.remove.\(item.id)",
                            disabled: isPending
                        ) {
                            await runAction(item.id) { await onRemove(item.id) }
                        }
                    }
                }
                .opacity(isPending ? 0.4 : 1.0)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 9)
    }

    private func actionButton(
        systemImage: String,
        tint: Color,
        label: String,
        identifier: String,
        disabled: Bool,
        action: @escaping () async -> Void
    ) -> some View {
        Button {
            #if canImport(UIKit)
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            #endif
            Task { await action() }
        } label: {
            Image(systemName: systemImage)
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(tint)
                .frame(width: 28, height: 28)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityLabel(label)
        .accessibilityIdentifier(identifier)
    }

    @MainActor
    private func runAction(_ id: String, _ work: () async -> Void) async {
        guard !pendingIds.contains(id) else { return }
        pendingIds.insert(id)
        defer { pendingIds.remove(id) }
        await work()
    }
}
