import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

private struct StringCatalogDocument: Decodable {
    let sourceLanguage: String
    let version: String
    let strings: [String: StringCatalogEntry]
}

private struct StringCatalogEntry: Decodable {
    let extractionState: String?
    let localizations: [String: StringCatalogLocalization]?
}

private struct StringCatalogLocalization: Decodable {
    let stringUnit: StringCatalogUnit?
    let variations: StringCatalogVariations?
}

private struct StringCatalogVariations: Decodable {
    let plural: [String: StringCatalogLocalization]?
}

private struct StringCatalogUnit: Decodable {
    let state: String
    let value: String
}

@Suite("iOS Native Localization (.xcstrings Integrity & Bundle.module Runtime Resolution)")
struct LocalizationTests {
    private static var mobileRootURL: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // VelaMobileTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // VelaMobile
            .deletingLastPathComponent() // Packages
            .deletingLastPathComponent() // apps/mobile
    }

    /// Returns `VelaUI`'s compiled localization bundle:
    /// - Under `xcodebuild`, `VelaL10n.bundle` (`Bundle.module`) already contains Xcode-compiled `.lproj` tables.
    /// - Under CLI `swift test` (which copies raw `.xcstrings` into `Bundle.module` without running `xcstringstool`),
    ///   compiles `Bundle.module`'s embedded `Localizable.xcstrings` with Apple's `xcstringstool compile`
    ///   into a temporary bundle and removes it on cleanup.
    private static func withCompiledVelaUIBundle(_ body: (Bundle) throws -> Void) throws {
        let resolvedModule = VelaL10n.resourceBundle

        if resolvedModule.localizations.contains("zh-Hans") {
            try body(resolvedModule)
            return
        }

        let embeddedCatalog = try #require(
            resolvedModule.url(forResource: "Localizable", withExtension: "xcstrings"),
            "Expected Localizable.xcstrings inside VelaUI Bundle.module"
        )

        let tempBundleURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("VelaUIL10nTest-\(UUID().uuidString).bundle", isDirectory: true)
        try FileManager.default.createDirectory(at: tempBundleURL, withIntermediateDirectories: true)
        defer {
            do {
                try FileManager.default.removeItem(at: tempBundleURL)
            } catch {
                Issue.record("Failed to remove temporary localization bundle at \(tempBundleURL.path): \(error)")
            }
        }

        #if os(macOS)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
        process.arguments = [
            "xcstringstool", "compile",
            embeddedCatalog.path,
            "--output-directory", tempBundleURL.path,
        ]
        let errPipe = Pipe()
        process.standardError = errPipe
        let finished = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in finished.signal() }
        try process.run()
        if finished.wait(timeout: .now() + 30) == .timedOut {
            process.terminate()
            if finished.wait(timeout: .now() + 5) == .timedOut {
                kill(process.processIdentifier, SIGKILL)
                _ = finished.wait(timeout: .now() + 2)
            }
            Issue.record("xcstringstool compile timed out after 30s for \(embeddedCatalog.path)")
            return
        }
        if process.terminationStatus != 0 {
            let errText = String(data: errPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
            Issue.record("xcstringstool compile failed (\(process.terminationStatus)): \(errText)")
            return
        }
        #endif

        let compiled = try #require(Bundle(url: tempBundleURL), "Failed to open compiled localization bundle")
        try body(compiled)
    }

    /// Extracts format placeholders (`%@`, `%lld`, `%1$@`, etc.) while skipping escaped `%%`.
    private static func extractPlaceholders(from text: String) -> [String] {
        let stripped = text.replacingOccurrences(of: "%%", with: "")
        let regex = try! NSRegularExpression(pattern: #"%(\d+\$)?(lld|ld|d|@|f|u)"#)
        let ns = stripped as NSString
        return regex.matches(in: stripped, range: NSRange(location: 0, length: ns.length)).map { match in
            let specifier = ns.substring(with: match.range(at: 2))
            return "%\(specifier)"
        }.sorted()
    }

    private static func validateCatalog(at url: URL, minimumKeyCount: Int) throws -> StringCatalogDocument {
        let data = try Data(contentsOf: url)
        let doc = try JSONDecoder().decode(StringCatalogDocument.self, from: data)
        #expect(doc.sourceLanguage == "en", "Expected sourceLanguage=en in \(url.lastPathComponent)")
        #expect(doc.version == "1.0", "Expected version=1.0 in \(url.lastPathComponent)")
        #expect(doc.strings.count >= minimumKeyCount, "Expected >= \(minimumKeyCount) keys in \(url.lastPathComponent)")

        for (key, entry) in doc.strings {
            #expect(entry.extractionState != "stale", "Stale key in \(url.lastPathComponent): \(key)")
            let localizations = try #require(
                entry.localizations,
                "Missing localizations for '\(key)' in \(url.lastPathComponent)"
            )
            let en = try #require(localizations["en"], "Missing 'en' localization for '\(key)' in \(url.lastPathComponent)")
            let zh = try #require(localizations["zh-Hans"], "Missing 'zh-Hans' localization for '\(key)' in \(url.lastPathComponent)")

            if let enPlural = en.variations?.plural {
                let enOne = try #require(enPlural["one"]?.stringUnit, "Missing en.plural.one for '\(key)'")
                let enOther = try #require(enPlural["other"]?.stringUnit, "Missing en.plural.other for '\(key)'")
                #expect(enOne.state == "translated" && !enOne.value.isEmpty)
                #expect(enOther.state == "translated" && !enOther.value.isEmpty)

                let zhPlural = try #require(zh.variations?.plural, "Missing zh-Hans plural variations for '\(key)'")
                let zhOther = try #require(zhPlural["other"]?.stringUnit, "Missing zh-Hans.plural.other for '\(key)'")
                #expect(zhOther.state == "translated", "Untranslated zh-Hans plural for '\(key)'")
                #expect(!zhOther.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, "Empty zh-Hans plural for '\(key)'")

                let expectedPlaceholders = extractPlaceholders(from: enOther.value)
                #expect(
                    extractPlaceholders(from: enOne.value) == expectedPlaceholders,
                    "Placeholder mismatch in en.plural.one for '\(key)'"
                )
                #expect(
                    extractPlaceholders(from: zhOther.value) == expectedPlaceholders,
                    "Placeholder mismatch between en and zh-Hans plural for '\(key)'"
                )
            } else {
                let enUnit = try #require(en.stringUnit, "Missing en stringUnit for '\(key)'")
                let zhUnit = try #require(zh.stringUnit, "Missing zh-Hans stringUnit for '\(key)'")
                #expect(enUnit.state == "translated" && !enUnit.value.isEmpty, "Invalid en unit for '\(key)'")
                #expect(zhUnit.state == "translated", "zh-Hans state != translated for '\(key)'")
                #expect(
                    !zhUnit.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                    "Empty zh-Hans translation for '\(key)'"
                )
                #expect(
                    extractPlaceholders(from: enUnit.value) == extractPlaceholders(from: zhUnit.value),
                    "Placeholder mismatch for '\(key)': en='\(enUnit.value)' zh='\(zhUnit.value)'"
                )
            }
        }
        return doc
    }

    @Test("All three .xcstrings catalogs have 100% translated zh-Hans entries and matching placeholders")
    func stringCatalogsIntegrityAndParity() throws {
        let root = Self.mobileRootURL

        let velaUICatalog = try Self.validateCatalog(
            at: root.appendingPathComponent("Packages/VelaMobile/Sources/VelaUI/Resources/Localizable.xcstrings"),
            minimumKeyCount: 250
        )
        let appCatalog = try Self.validateCatalog(
            at: root.appendingPathComponent("Vela/Localizable.xcstrings"),
            minimumKeyCount: 20
        )
        let infoPlistCatalog = try Self.validateCatalog(
            at: root.appendingPathComponent("Vela/InfoPlist.xcstrings"),
            minimumKeyCount: 1
        )

        let cameraZh = try #require(infoPlistCatalog.strings["NSCameraUsageDescription"]?.localizations?["zh-Hans"]?.stringUnit?.value)
        #expect(cameraZh.contains("Vela"))
        #expect(cameraZh.contains("Tailscale"))
        #expect(cameraZh.contains("二维码"))

        #expect(appCatalog.strings["Meet Vela."]?.localizations?["zh-Hans"]?.stringUnit?.value == "认识 Vela。")

        #expect(velaUICatalog.strings["Needs You"]?.localizations?["zh-Hans"]?.stringUnit?.value == "待你确认")
        #expect(velaUICatalog.strings["Inbox"]?.localizations?["zh-Hans"]?.stringUnit?.value == "收件箱")
        #expect(velaUICatalog.strings["Agents"]?.localizations?["zh-Hans"]?.stringUnit?.value == "Agents")
        #expect(velaUICatalog.strings["Settings"]?.localizations?["zh-Hans"]?.stringUnit?.value == "设置")
        #expect(velaUICatalog.strings["System"]?.localizations?["zh-Hans"]?.stringUnit?.value == "跟随系统")
        #expect(velaUICatalog.strings["Side question"]?.localizations?["zh-Hans"]?.stringUnit?.value == "旁白追问")
    }

    @Test("VelaL10n resolves real Chinese and English strings from Bundle.module at runtime including plurals")
    func runtimeBundleModuleResolution() throws {
        let en = Locale(identifier: "en")
        let zh = Locale(identifier: "zh-Hans")

        try Self.withCompiledVelaUIBundle { bundle in
            #expect(VelaL10n.tr("Inbox", locale: en, bundle: bundle) == "Inbox")
            #expect(VelaL10n.tr("Inbox", locale: zh, bundle: bundle) == "收件箱")
            #expect(VelaL10n.tr("Needs You", locale: zh, bundle: bundle) == "待你确认")
            #expect(VelaL10n.tr("Settings", locale: zh, bundle: bundle) == "设置")
            #expect(VelaL10n.tr("Language", locale: zh, bundle: bundle) == "语言")
            #expect(VelaL10n.tr("Agents", locale: zh, bundle: bundle) == "Agents")
            #expect(VelaL10n.tr("Side question", locale: zh, bundle: bundle) == "旁白追问")

            let resZh = VelaL10n.r("Connect to Host Bridge", locale: zh, bundle: bundle)
            #expect(String(localized: resZh) == "连接宿主桥接")
            let resEn = VelaL10n.r("Connect to Host Bridge", locale: en, bundle: bundle)
            #expect(String(localized: resEn) == "Connect to Host Bridge")

            #expect(VelaL10n.tr("Context usage \(84) percent", locale: en, bundle: bundle) == "Context usage 84 percent")
            #expect(VelaL10n.tr("Context usage \(84) percent", locale: zh, bundle: bundle) == "上下文用量 84%")
            #expect(VelaL10n.tr("Committed \("c0ffee1")", locale: en, bundle: bundle) == "Committed c0ffee1")
            #expect(VelaL10n.tr("Committed \("c0ffee1")", locale: zh, bundle: bundle) == "已提交 c0ffee1")

            #expect(VelaL10n.tr("Workspace Inspector, \(1) changed files", locale: en, bundle: bundle) == "Workspace Inspector, 1 changed file")
            #expect(VelaL10n.tr("Workspace Inspector, \(2) changed files", locale: en, bundle: bundle) == "Workspace Inspector, 2 changed files")
            #expect(VelaL10n.tr("Workspace Inspector, \(2) changed files", locale: zh, bundle: bundle) == "工作区检查器，2 个已变更文件")

            #expect(VelaL10n.formatHostSummary(hostCount: 1, liveCount: 3, locale: en, bundle: bundle) == "1 host · 3 live")
            #expect(VelaL10n.formatHostSummary(hostCount: 2, liveCount: 5, locale: en, bundle: bundle) == "2 hosts · 5 live")
            #expect(VelaL10n.formatHostSummary(hostCount: 2, liveCount: 5, locale: zh, bundle: bundle) == "2 台主机 · 5 运行中")

            #expect(VelaL10n.tr("· \(1) clients", locale: en, bundle: bundle) == "· 1 client")
            #expect(VelaL10n.tr("· \(3) clients", locale: en, bundle: bundle) == "· 3 clients")
            #expect(VelaL10n.tr("· \(3) clients", locale: zh, bundle: bundle) == "· 3 个客户端")

            #expect(VelaL10n.tr("\(1) workspace terminals in \("Vela")", locale: en, bundle: bundle) == "1 workspace terminal in Vela")
            #expect(VelaL10n.tr("\(2) workspace terminals in \("Vela")", locale: en, bundle: bundle) == "2 workspace terminals in Vela")
            #expect(VelaL10n.tr("\(2) workspace terminals in \("Vela")", locale: zh, bundle: bundle) == "2 个工作区终端（Vela）")

            #expect(VelaL10n.tr("\(1) dependent child sessions", locale: en, bundle: bundle) == "1 dependent child session")
            #expect(VelaL10n.tr("\(2) dependent child sessions", locale: en, bundle: bundle) == "2 dependent child sessions")
            #expect(VelaL10n.tr("\(2) dependent child sessions", locale: zh, bundle: bundle) == "2 个关联子会话")

            // Slice 3 Projects v2 selective Main wake policy strings & plurals
            #expect(VelaL10n.tr("Report to Main when done", locale: en, bundle: bundle) == "Report to Main when done")
            #expect(VelaL10n.tr("Report to Main when done", locale: zh, bundle: bundle) == "完成后向主对话汇报")
            #expect(VelaL10n.tr("\(1) thread updates ready", locale: en, bundle: bundle) == "1 thread update ready")
            #expect(VelaL10n.tr("\(3) thread updates ready", locale: en, bundle: bundle) == "3 thread updates ready")
            #expect(VelaL10n.tr("\(3) thread updates ready", locale: zh, bundle: bundle) == "3 条线程更新待同步")
            #expect(VelaL10n.tr("Summarize in Main", locale: zh, bundle: bundle) == "汇总到主对话")
            #expect(VelaL10n.tr("Run in", locale: zh, bundle: bundle) == "运行位置")
            #expect(VelaL10n.tr("Main", locale: zh, bundle: bundle) == "主对话")
            #expect(VelaL10n.tr("Notify Main on output", locale: zh, bundle: bundle) == "有输出时通知 Main")
            #expect(
                VelaL10n.tr("Thread requires at least one connected repository.", locale: zh, bundle: bundle)
                    == "Thread 模式需要项目至少连接一个仓库。"
            )

            let group = CanonicalTurnStepGroup(
                id: "g1",
                items: [],
                thoughtCount: 1,
                commandCount: 2,
                runningCount: 0,
                errorCount: 0,
                summaryLabel: "1 thought · 2 commands"
            )
            #expect(VelaL10n.stepGroupSummary(group, locale: en, bundle: bundle) == "1 thought · 2 commands")
            #expect(VelaL10n.stepGroupSummary(group, locale: zh, bundle: bundle) == "1 条思考 · 2 条命令")

            #expect(VelaL10n.artifactKindLabel(.html, locale: en, bundle: bundle) == "Interactive Preview")
            #expect(VelaL10n.artifactKindLabel(.html, locale: zh, bundle: bundle) == "交互预览")
            #expect(VelaL10n.artifactKindLabel(.mermaid, locale: en, bundle: bundle) == "Diagram")
            #expect(VelaL10n.artifactKindLabel(.mermaid, locale: zh, bundle: bundle) == "示意图")
            #expect(VelaL10n.artifactKindLabel(.openArtifacts, locale: en, bundle: bundle) == "Interactive Artifact")
            #expect(VelaL10n.artifactKindLabel(.openArtifacts, locale: zh, bundle: bundle) == "交互 Artifact")
            let metricsEn = VelaL10n.artifactMetricsSummary(lineCount: 42, byteLength: 2_048, locale: en, bundle: bundle)
            let metricsZh = VelaL10n.artifactMetricsSummary(lineCount: 42, byteLength: 2_048, locale: zh, bundle: bundle)
            #expect(metricsEn.contains("42 lines"))
            #expect(!metricsEn.contains("行"))
            #expect(metricsZh.contains("42 行"))
            #expect(!metricsZh.contains("lines"))

            let timeoutSummary = VelaUiErrorPresentation.describe(
                VelaUiError(code: .timeout, message: "JavaScriptCore timeout"),
                locale: zh,
                bundle: bundle
            )
            #expect(timeoutSummary.title.contains("超出执行时间上限"))
            #expect(timeoutSummary.badge == "已中断")

            // Slice F3 Wave A/B/C parity strings & plurals in en + zh-Hans
            #expect(VelaL10n.tr("Rewind & Branch", locale: en, bundle: bundle) == "Rewind & Branch")
            #expect(VelaL10n.tr("Rewind & Branch", locale: zh, bundle: bundle) == "回退与分支")
            #expect(VelaL10n.tr("Schedule Send", locale: zh, bundle: bundle) == "定时发送")
            #expect(VelaL10n.tr("Archived Chats", locale: zh, bundle: bundle) == "已归档对话")
            #expect(VelaL10n.tr("Turn Changes", locale: zh, bundle: bundle) == "本轮文件变更")
            #expect(VelaL10n.tr("Subagents", locale: zh, bundle: bundle) == "子代理")
            #expect(VelaL10n.tr("\(1) files", locale: en, bundle: bundle) == "1 file")
            #expect(VelaL10n.tr("\(3) files", locale: en, bundle: bundle) == "3 files")
            #expect(VelaL10n.tr("\(3) files", locale: zh, bundle: bundle) == "3 个文件")
            #expect(VelaL10n.tr("\(1) subagents running", locale: en, bundle: bundle) == "1 subagent running")
            #expect(VelaL10n.tr("\(2) subagents running", locale: zh, bundle: bundle) == "2 个子代理运行中")
            #expect(VelaL10n.rewindModeTitle(.both, locale: zh, bundle: bundle) == "对话与代码")
            #expect(VelaL10n.projectP2PStatusLabel(.allowedOnce, locale: zh, bundle: bundle) == "仅本次允许")

            // Slice F4 Projects v2 strings & plurals in en + zh-Hans
            #expect(VelaL10n.tr("Projects", locale: en, bundle: bundle) == "Projects")
            #expect(VelaL10n.tr("Projects", locale: zh, bundle: bundle) == "Projects")
            #expect(VelaL10n.tr("Overview", locale: zh, bundle: bundle) == "概览")
            #expect(VelaL10n.tr("Move to Project…", locale: zh, bundle: bundle) == "移入项目…")
            #expect(VelaL10n.tr("Steer this thread…", locale: zh, bundle: bundle) == "引导此线程…")
            #expect(VelaL10n.tr("Allow once", locale: zh, bundle: bundle) == "仅本次允许")
            #expect(VelaL10n.tr("Always allow", locale: zh, bundle: bundle) == "始终允许")
            #expect(VelaL10n.tr("Deny", locale: zh, bundle: bundle) == "拒绝")
            #expect(VelaL10n.tr("Start \(1) threads", locale: en, bundle: bundle) == "Start 1 thread")
            #expect(VelaL10n.tr("Start \(3) threads", locale: en, bundle: bundle) == "Start 3 threads")
            #expect(VelaL10n.tr("Start \(3) threads", locale: zh, bundle: bundle) == "启动 3 个线程")
            #expect(VelaL10n.projectThreadStatusGroupLabel(.waitingHuman, locale: zh, bundle: bundle) == "待你处理")
            #expect(VelaL10n.projectRoutineStatusLabel(.noOutput, locale: en, bundle: bundle) == "(no output)")
            #expect(VelaL10n.projectRoutineStatusLabel(.noOutput, locale: zh, bundle: bundle) == "（无输出）")

            // Issue #1296 Projects v2 folded forwarded messages in en + zh-Hans
            let sampleUpdate = try #require(
                ProjectForwardedParser.parse(
                    "[Project Thread Update]\n\n- [[thread:thr_1]] (Check logs) — waiting for human input · agy\n\nInspect full details."
                )
            )
            #expect(
                ProjectForwardedFormatter.label(for: sampleUpdate, locale: en, bundle: bundle)
                    == "Thread update · Check logs (waiting for input)"
            )
            #expect(
                ProjectForwardedFormatter.label(for: sampleUpdate, locale: zh, bundle: bundle)
                    == "线程进展转发 · Check logs（等待确认）"
            )
            let samplePrompt = try #require(
                ProjectForwardedParser.classifyLeadingThreadPrompt("Inspect logs")
            )
            #expect(
                ProjectForwardedFormatter.label(for: samplePrompt, locale: zh, bundle: bundle)
                    == "1 条来自项目主对话的转发消息"
            )

            // Epic #1316 Slice 3 Past & Archived CLI sessions strings in en + zh-Hans
            #expect(VelaL10n.tr("Past & Archived", locale: en, bundle: bundle) == "Past & Archived")
            #expect(VelaL10n.tr("Past & Archived", locale: zh, bundle: bundle) == "历史与归档")
            #expect(VelaL10n.tr("Past", locale: en, bundle: bundle) == "Past")
            #expect(VelaL10n.tr("Past", locale: zh, bundle: bundle) == "历史")
            #expect(VelaL10n.archivedChatRemovalLabel(.hide, locale: en, bundle: bundle) == "Hide")
            #expect(VelaL10n.archivedChatRemovalLabel(.hide, locale: zh, bundle: bundle) == "隐藏")
            #expect(VelaL10n.archivedChatRemovalLabel(.forget, locale: en, bundle: bundle) == "Forget")
            #expect(VelaL10n.archivedChatRemovalLabel(.forget, locale: zh, bundle: bundle) == "移除")
            #expect(VelaL10n.archivedChatRemovalAccessibilityLabel(.hide, locale: zh, bundle: bundle) == "隐藏历史会话")
            #expect(VelaL10n.archivedChatRemovalAccessibilityLabel(.forget, locale: zh, bundle: bundle) == "移除已归档对话")
            #expect(VelaL10n.tr("No Past or Archived Sessions", locale: zh, bundle: bundle) == "暂无历史或已归档会话")
            #expect(VelaL10n.tr("No Matching Past or Archived Sessions", locale: zh, bundle: bundle) == "未找到匹配的历史或归档会话")
            #expect(VelaL10n.tr("Search title, workspace, path, engine…", locale: zh, bundle: bundle) == "搜索标题、工作区、路径或引擎…")
            #expect(VelaL10n.engineDisplayName("agy", locale: zh, bundle: bundle) == "Antigravity")
            #expect(VelaL10n.engineDisplayName("shell", locale: zh, bundle: bundle) == "终端")

            // Slice 4 Unified Follow-Up & Native TUI Queue strings & plurals in en + zh-Hans
            let activeQueue = HerdrTerminalQueueState(
                items: [
                    HerdrQueuedItemSummary(
                        id: "native:0",
                        text: "Also check tests",
                        createdAt: 1_766_300_000_000,
                        attachments: [
                            HerdrQueueAttachmentMeta(name: "a.png", isImage: true, size: 100),
                            HerdrQueueAttachmentMeta(name: "b.png", isImage: true, size: 200),
                        ],
                        native: true,
                        editable: true,
                        canSendNow: true
                    )
                ],
                paused: false
            )
            #expect(VelaL10n.queueHeaderTitle(activeQueue, locale: en, bundle: bundle) == "Queued · 1")
            #expect(VelaL10n.queueHeaderTitle(activeQueue, locale: zh, bundle: bundle) == "排队中 · 1")
            let pausedStopped = HerdrTerminalQueueState(
                items: activeQueue.items,
                paused: true,
                pausedReason: .interrupted
            )
            #expect(VelaL10n.queueHeaderTitle(pausedStopped, locale: en, bundle: bundle) == "Paused (stopped) · 1 queued")
            #expect(VelaL10n.queueHeaderTitle(pausedStopped, locale: zh, bundle: bundle) == "已暂停（已停止） · 1 条待发")
            let imageBadgeEn = VelaL10n.queueAttachmentBadgeLabel(activeQueue.items[0].attachments, locale: en, bundle: bundle)
            let imageBadgeZh = VelaL10n.queueAttachmentBadgeLabel(activeQueue.items[0].attachments, locale: zh, bundle: bundle)
            #expect(imageBadgeEn.allImages && imageBadgeEn.label == "2 images")
            #expect(imageBadgeZh.allImages && imageBadgeZh.label == "2 张图片")
            #expect(VelaL10n.tr("Steer", locale: zh, bundle: bundle) == "插话")
            #expect(VelaL10n.tr("Edit queued message", locale: zh, bundle: bundle) == "撤回并编辑待发消息")
            #expect(VelaL10n.tr("Remove queued message", locale: zh, bundle: bundle) == "移除待发消息")

            // Epic #1327 Slice 4b Projects v3 Pure Message Log & Pending Decisions in en + zh-Hans
            #expect(VelaL10n.tr("Messages", locale: en, bundle: bundle) == "Messages")
            #expect(VelaL10n.tr("Messages", locale: zh, bundle: bundle) == "消息")
            #expect(VelaL10n.tr("Session", locale: zh, bundle: bundle) == "会话")
            #expect(VelaL10n.tr("Pending Decisions", locale: zh, bundle: bundle) == "待办决策")
            #expect(VelaL10n.tr("Message Coordinator…", locale: zh, bundle: bundle) == "向协调者发消息…")
            #expect(VelaL10n.tr("Message thread…", locale: zh, bundle: bundle) == "向线程发消息…")
            #expect(VelaL10n.tr("Quoted from Project Chat", locale: zh, bundle: bundle) == "引用自项目对话")
            #expect(VelaL10n.tr("Silent", locale: zh, bundle: bundle) == "静默")
            #expect(VelaL10n.tr("Open Session", locale: zh, bundle: bundle) == "查看会话")
            #expect(VelaL10n.tr("Needs your attention", locale: zh, bundle: bundle) == "等待你处理")
            #expect(VelaL10n.tr("Watched URL", locale: zh, bundle: bundle) == "监听链接")
        }
    }

    @Test("Language autonyms and locale-aware formatters respect active locale")
    func autonymsAndLocaleAwareFormatters() throws {
        #expect(VelaL10n.resolvedLanguageAutonym(preferredLocalizations: ["en"]) == "English")
        #expect(VelaL10n.resolvedLanguageAutonym(preferredLocalizations: ["zh-Hans"]) == "简体中文")
        #expect(VelaL10n.resolvedLanguageAutonym(preferredLocalizations: ["zh-Hans-CN"]) == "简体中文")
        #expect(VelaL10n.resolvedLanguageAutonym(preferredLocalizations: ["zh_CN"]) == "简体中文")

        let en = Locale(identifier: "en")
        let zh = Locale(identifier: "zh-Hans")
        let now = Date(timeIntervalSince1970: 1_766_200_000)
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)

        try Self.withCompiledVelaUIBundle { bundle in
            #expect(VelaL10n.formatRelativeTime(timestampMs: nowMs - 15_000, now: now, locale: en, bundle: bundle) == "now")
            #expect(VelaL10n.formatRelativeTime(timestampMs: nowMs - 15_000, now: now, locale: zh, bundle: bundle) == "刚刚")
            let twoMinZh = VelaL10n.formatRelativeTime(timestampMs: nowMs - 125_000, now: now, locale: zh, bundle: bundle)
            #expect(twoMinZh.contains("分钟"))

            let expiry5d = ProvisioningExpiryInfo(expirationDate: now.addingTimeInterval(5 * 86_400 + 3_600))
            #expect(VelaL10n.formatExpiryCountdown(expiry5d, from: now, locale: en, bundle: bundle) == "5d left")
            #expect(VelaL10n.formatExpiryCountdown(expiry5d, from: now, locale: zh, bundle: bundle) == "剩余 5 天")

            let expired = ProvisioningExpiryInfo(expirationDate: now.addingTimeInterval(-60))
            #expect(VelaL10n.formatExpiryCountdown(expired, from: now, locale: en, bundle: bundle) == "Expired")
            #expect(VelaL10n.formatExpiryCountdown(expired, from: now, locale: zh, bundle: bundle) == "已过期")

            let durZh = VelaL10n.formatDuration(ms: 2_400, locale: zh)
            #expect(durZh?.contains("2.4") == true)
            #expect(VelaL10n.formatPercent(84, locale: zh) == "84%")
            #expect(!VelaL10n.formatByteSize(2048, locale: zh).isEmpty)
        }
    }

    @Test("No VelaUI SwiftUI view bypasses VelaL10n with bare localized string literals")
    func noBareSwiftUIStringsInVelaUI() throws {
        let uiRoot = Self.mobileRootURL.appendingPathComponent("Packages/VelaMobile/Sources/VelaUI")
        let bareRegex = try NSRegularExpression(
            pattern: #"(?:\b(?:Text|Button|Label|Section|Toggle|Picker|TextField|ProgressView|ContentUnavailableView|Link|Tab)\(\s*"|\.(?:navigationTitle|accessibilityLabel|accessibilityValue|alert|confirmationDialog)\(\s*")"#,
            options: []
        )
        var violations: [String] = []
        let enumerator = try #require(FileManager.default.enumerator(at: uiRoot, includingPropertiesForKeys: nil))
        for case let fileURL as URL in enumerator where fileURL.pathExtension == "swift" {
            let source = try String(contentsOf: fileURL, encoding: .utf8)
            for (index, line) in source.components(separatedBy: .newlines).enumerated() {
                let trimmed = line.trimmingCharacters(in: .whitespaces)
                if trimmed.hasPrefix("//") { continue }
                let ns = line as NSString
                if bareRegex.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) != nil {
                    violations.append("\(fileURL.lastPathComponent):\(index + 1): \(trimmed)")
                }
            }
        }
        #expect(violations.isEmpty, "Found bare SwiftUI string literals bypassing VelaL10n: \(violations)")
    }
}
