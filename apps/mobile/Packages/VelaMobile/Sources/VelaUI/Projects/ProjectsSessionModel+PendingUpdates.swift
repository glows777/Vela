#if os(iOS)
import Foundation
import VelaProtocol

extension ProjectsSessionModel {
    public func pendingMainUpdates(for slug: String) -> [ProjectPendingMainUpdate] {
        liveState.pendingMainUpdatesBySlug[slug]
            ?? liveState.infoBySlug[slug]?.pendingMainUpdates
            ?? []
    }

    public func isPendingUpdatesBusy(for slug: String) -> Bool {
        busyPendingUpdateSlugs.contains(slug)
    }

    public func syncPendingMainUpdates(slug: String, locale: Locale = .current) async {
        guard let session else {
            lastActionError = BridgeClientError.notConnected.localizedDescription
            return
        }
        guard !busyPendingUpdateSlugs.contains(slug) else { return }
        busyPendingUpdateSlugs.insert(slug)
        defer { busyPendingUpdateSlugs.remove(slug) }

        let watermark = pendingMainUpdates(for: slug).map(\.seq).max() ?? 0
        do {
            let res = try await session.syncPendingMainUpdates(slug: slug)
            if res.delivered || res.reason == "no_pending_updates" {
                consumeLocalPendingMainUpdates(slug: slug, watermark: watermark)
                lastActionError = nil
            } else {
                let detail = res.reason ?? "unavailable"
                lastActionError = VelaL10n.tr(
                    "Could not sync updates to Main (\(detail)).",
                    locale: locale
                )
            }
        } catch {
            lastActionError = error.localizedDescription
        }
    }

    public func dismissPendingMainUpdates(slug: String) async {
        guard let session else {
            lastActionError = BridgeClientError.notConnected.localizedDescription
            return
        }
        guard !busyPendingUpdateSlugs.contains(slug) else { return }
        busyPendingUpdateSlugs.insert(slug)
        defer { busyPendingUpdateSlugs.remove(slug) }

        let watermark = pendingMainUpdates(for: slug).map(\.seq).max() ?? 0
        do {
            _ = try await session.dismissPendingMainUpdates(slug: slug)
            consumeLocalPendingMainUpdates(slug: slug, watermark: watermark)
            lastActionError = nil
        } catch {
            lastActionError = error.localizedDescription
        }
    }

    private func consumeLocalPendingMainUpdates(slug: String, watermark: Int) {
        guard watermark > 0 else { return }
        let current = pendingMainUpdates(for: slug)
        let remaining = current.filter { $0.seq > watermark }
        guard remaining.count != current.count else { return }
        liveState.apply(.pendingMainUpdatesChanged(projectSlug: slug, updates: remaining))
    }
}
#endif
