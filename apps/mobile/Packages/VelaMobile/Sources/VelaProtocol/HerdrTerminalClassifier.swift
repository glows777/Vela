import Foundation

// MARK: - Classification, Title & Status Helpers (`view-helpers.ts` + `status-mark.tsx`)

public enum HerdrTerminalClassifier {
    private static let shellNames: Set<String> = [
        "shell", "zsh", "bash", "sh", "fish", "nu", "nushell",
        "pwsh", "tcsh", "csh", "ksh", "dash", "login",
    ]
    private static let wrapperShells: Set<String> = ["sh", "zsh", "bash", "dash", "ksh", "ash", "fish"]
    private static let knownAgentEngines: Set<String> = ["claude", "agy", "codex", "pi", "vela"]
    private static let runtimeInterpreters: Set<String> = ["node", "bun", "tsx", "deno"]
    private static let nonScriptFlags: Set<String> = ["-e", "--eval", "-p", "--print", "-c"]
    private static let leadingSpinners: Set<Character> = Set("✳✽✢✶✻✺⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⠐⠂⠈⠁")
    private static let brandSeparators = #"(?:\s*[·•|]\s*|:\s+|\s+[-—–]\s+)"#
    private static let brandPrefixRegexes: [NSRegularExpression] = [
        #"(?i)^(?:antigravity(?:\s+cli)?|agy(?:\s+cli)?)"# + brandSeparators,
        #"(?i)^(?:claude(?:\s+code)?(?:\s+cli)?)"# + brandSeparators,
        #"(?i)^(?:openai\s+)?codex(?:\s+cli)?"# + brandSeparators,
        #"(?i)^(?:pi(?:\s+coding\s+agent|\s+cli)?)"# + brandSeparators,
        #"(?i)^vela(?:\s+cli)?"# + brandSeparators,
    ].compactMap { try? NSRegularExpression(pattern: $0) }

    private static let thinkingMsgRegex = try? NSRegularExpression(
        pattern: #"(?i)^(?:thinking|reasoning|planning|waiting|deliberating|pondering)\b"#
    )
    private static let workingKindRegex = try? NSRegularExpression(
        pattern: #"(?i)^(?:tool|command|exec|run|bash|shell|build|test|edit|write|read|search|task)\b"#
    )
    private static let pythonBinRegex = try? NSRegularExpression(
        pattern: #"^python(?:\d+(?:\.\d+)*)?$"#
    )
    private static let scriptExtRegex = try? NSRegularExpression(
        pattern: #"(?i)\.(?:m|c)?[jt]sx?$"#
    )
    private static let shortSubcommandRegex = try? NSRegularExpression(
        pattern: #"^[a-zA-Z0-9:_-]{1,24}$"#
    )
    private static let shellCFlagRegex = try? NSRegularExpression(
        pattern: #"^-[a-zA-Z]*c[a-zA-Z]*$"#
    )
    private static let shellWrapperArgsRegex = try? NSRegularExpression(
        pattern: #"\$(?:[@*1]|argv\b)"#
    )
    private static let numericTabNameRegex = try? NSRegularExpression(
        pattern: #"^\d+$"#
    )

    private static func matches(_ regex: NSRegularExpression?, _ string: String) -> Bool {
        guard let regex else { return false }
        let range = NSRange(string.startIndex..<string.endIndex, in: string)
        return regex.firstMatch(in: string, range: range) != nil
    }

    public static func unwrapShellArgv(_ argv: [String]) -> [String] {
        guard argv.count >= 5,
            let shell = HerdrEngine.normalize(argv[0]),
            wrapperShells.contains(shell),
            matches(shellCFlagRegex, argv[1]),
            matches(shellWrapperArgsRegex, argv[2])
        else {
            return argv
        }
        return Array(argv.dropFirst(4))
    }

    public static func isPureShell(_ terminal: HerdrTerminal) -> Bool {
        let engine = HerdrEngine.normalize(terminal.engine)
        let fgArgv0: String?
        if let fgArgv = terminal.foreground?.argv, !fgArgv.isEmpty {
            fgArgv0 = HerdrEngine.normalize(unwrapShellArgv(fgArgv).first)
        } else {
            fgArgv0 = nil
        }
        let fg: String?
        if let fgArgv0, !shellNames.contains(fgArgv0) {
            fg = fgArgv0
        } else {
            fg = HerdrEngine.normalize(terminal.foreground?.name)
        }
        if let statusApp = HerdrEngine.normalize(terminal.status?.app), !shellNames.contains(statusApp) {
            return false
        }
        if let engine, !shellNames.contains(engine) {
            return false
        }
        if let fg, !shellNames.contains(fg) {
            return false
        }
        let argv0 = HerdrEngine.normalize(unwrapShellArgv(terminal.argv).first)
        if let argv0, !shellNames.contains(argv0), fg == nil {
            return false
        }
        return true
    }

    private static func normalizedScriptFromArgv(_ argv: [String]) -> String? {
        let effective = unwrapShellArgv(argv)
        guard let first = HerdrEngine.normalize(effective.first) else { return nil }
        guard runtimeInterpreters.contains(first) else { return first }
        for arg in effective.dropFirst() {
            if nonScriptFlags.contains(arg) || arg == "--" { return first }
            if !arg.hasPrefix("-") { return HerdrEngine.normalize(arg) ?? first }
        }
        return first
    }

    public static func classify(_ terminal: HerdrTerminal) -> HerdrTerminalKind {
        if isPureShell(terminal) { return .shell }
        if terminal.labels[HerdrLabels.guiLaunch] == "1"
            || !(terminal.labels["vela.session"] ?? "").isEmpty
            || !(terminal.labels["alma.session"] ?? "").isEmpty
            || !(terminal.labels["pi.session_file"] ?? "").isEmpty
        {
            return .agent
        }
        let candidates: [String?] = [
            HerdrEngine.normalize(terminal.status?.app),
            HerdrEngine.normalize(terminal.engine),
            HerdrEngine.normalize(terminal.foreground?.name),
            (terminal.foreground?.argv.isEmpty == false)
                ? normalizedScriptFromArgv(terminal.foreground!.argv)
                : nil,
            normalizedScriptFromArgv(terminal.argv),
        ]
        for candidate in candidates {
            if let candidate, knownAgentEngines.contains(candidate) {
                return .agent
            }
        }
        return .process
    }

    public static func engineTag(_ terminal: HerdrTerminal) -> String {
        if let fromStatus = HerdrEngine.normalize(terminal.status?.app) { return fromStatus }
        if let fromEngine = HerdrEngine.normalize(terminal.engine), fromEngine != "shell" {
            return fromEngine
        }
        if let fromFg = HerdrEngine.normalize(terminal.foreground?.name) { return fromFg }
        if let fromArgv = HerdrEngine.normalize(terminal.argv.first) { return fromArgv }
        return HerdrEngine.normalize(terminal.engine) ?? "shell"
    }

    public static func stripAgentTitlePrefix(_ rawTitle: String) -> String {
        let trimmed = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        var current = trimmed
        if let first = current.first, leadingSpinners.contains(first) {
            let dropped = current.dropFirst().drop(while: { $0.isWhitespace })
            let candidate = String(dropped).trimmingCharacters(in: .whitespacesAndNewlines)
            if !candidate.isEmpty && candidate != current {
                current = candidate
            }
        }
        for regex in brandPrefixRegexes {
            let range = NSRange(current.startIndex..<current.endIndex, in: current)
            if let match = regex.firstMatch(in: current, range: range),
                let swiftRange = Range(match.range, in: current)
            {
                let next = String(current[swiftRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                return next.isEmpty ? current : next
            }
        }
        return current
    }

    public static func processCommandLabel(_ terminal: HerdrTerminal) -> String {
        let argv = (terminal.foreground?.argv.isEmpty == false) ? terminal.foreground!.argv : terminal.argv
        var binRaw = HerdrPathHelpers.pathBasename(argv.first ?? "")
        while binRaw.hasPrefix("-") { binRaw.removeFirst() }
        var binLower = binRaw.lowercased()
        for ext in [".exe", ".cmd", ".bat"] where binLower.hasSuffix(ext) {
            binLower.removeLast(ext.count)
            break
        }

        if matches(pythonBinRegex, binLower) {
            var i = 1
            while i < argv.count {
                let arg = argv[i]
                if arg == "-c" { break }
                if arg == "-m" {
                    if i + 1 < argv.count {
                        let mod = argv[i + 1].trimmingCharacters(in: .whitespacesAndNewlines)
                        if !mod.isEmpty && !mod.hasPrefix("-") { return mod }
                    }
                    break
                }
                if arg.hasPrefix("-m") && arg.count > 2 {
                    return String(arg.dropFirst(2)).trimmingCharacters(in: .whitespacesAndNewlines)
                }
                i += 1
            }
            var j = 1
            while j < argv.count {
                let arg = argv[j]
                if arg == "-c" || arg == "--" { break }
                if arg.hasPrefix("-") {
                    if arg == "-W" || arg == "-X" { j += 2 } else { j += 1 }
                    continue
                }
                let script = HerdrPathHelpers.pathBasename(arg).trimmingCharacters(in: .whitespacesAndNewlines)
                if !script.isEmpty { return script }
                j += 1
            }
        } else if runtimeInterpreters.contains(binLower) {
            for i in 1..<argv.count {
                let arg = argv[i]
                if nonScriptFlags.contains(arg) || arg == "--" { break }
                if arg.hasPrefix("-") { continue }
                let isScriptPath = arg.contains("/") || arg.contains("\\") || matches(scriptExtRegex, arg)
                if isScriptPath {
                    let base = HerdrPathHelpers.pathBasename(arg)
                    let stem: String
                    if let regex = scriptExtRegex {
                        let range = NSRange(base.startIndex..<base.endIndex, in: base)
                        stem = regex.stringByReplacingMatches(in: base, range: range, withTemplate: "")
                            .trimmingCharacters(in: .whitespacesAndNewlines)
                    } else {
                        stem = base
                    }
                    if !stem.isEmpty {
                        if i + 1 < argv.count, isShortSubcommand(argv[i + 1]) {
                            return "\(stem) \(argv[i + 1])"
                        }
                        return stem
                    }
                }
                if binLower == "bun", arg == "run", i + 1 < argv.count, isShortSubcommand(argv[i + 1]) {
                    return "bun \(argv[i + 1])"
                }
                if isShortSubcommand(arg) { return "\(binLower) \(arg)" }
                break
            }
        }

        if let fgName = terminal.foreground?.name.trimmingCharacters(in: .whitespacesAndNewlines), !fgName.isEmpty {
            return fgName
        }
        if !binRaw.isEmpty { return binRaw }
        return "process"
    }

    public static func processRuntimeTag(_ terminal: HerdrTerminal, title: String? = nil) -> String {
        let argv = (terminal.foreground?.argv.isEmpty == false) ? terminal.foreground!.argv : terminal.argv
        var binLower = HerdrPathHelpers.pathBasename(argv.first ?? "")
        while binLower.hasPrefix("-") { binLower.removeFirst() }
        binLower = binLower.lowercased()
        for ext in [".exe", ".cmd", ".bat"] where binLower.hasSuffix(ext) {
            binLower.removeLast(ext.count)
            break
        }
        let lowerTitle = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var tag = "proc"
        if matches(pythonBinRegex, binLower) {
            tag = "python"
        } else if runtimeInterpreters.contains(binLower) {
            tag = binLower
        }
        if tag != "proc" && (lowerTitle == tag || lowerTitle.hasPrefix(tag + " ")) {
            return "proc"
        }
        return tag
    }

    private static func isShortSubcommand(_ token: String) -> Bool {
        !token.isEmpty
            && !token.hasPrefix("-")
            && !token.contains("/")
            && !token.contains("\\")
            && matches(shortSubcommandRegex, token)
    }

    public static func findDocEntry(
        address: String,
        machine: String?,
        docs: [String: HerdrAppDoc]?,
        localOnly: Bool = false
    ) -> (docKey: String, space: HerdrSpace, pane: HerdrTabPane?, tab: HerdrTab)? {
        guard let docs else { return nil }
        let machineKey = machine ?? ""
        let order: [String] = localOnly ? [""] : (machineKey.isEmpty ? [""] : [machineKey, ""])
        for key in order {
            guard let doc = docs[key] else { continue }
            for space in doc.spaces {
                for tab in space.tabs {
                    let pane = tab.panes?[address]
                    if pane != nil || tab.terminals.contains(address) {
                        return (key, space, pane, tab)
                    }
                }
            }
        }
        return nil
    }

    public static func resolveDocTitle(_ terminal: HerdrTerminal, snapshot: HerdrSnapshot?) -> String? {
        guard let entry = findDocEntry(address: terminal.address, machine: terminal.machine, docs: snapshot?.docs) else {
            return nil
        }
        if let paneTitle = entry.pane?.title?.trimmingCharacters(in: .whitespacesAndNewlines), !paneTitle.isEmpty {
            return paneTitle
        }
        if entry.tab.terminals.count == 1 {
            let tabName = entry.tab.name.trimmingCharacters(in: .whitespacesAndNewlines)
            if !tabName.isEmpty && !matches(numericTabNameRegex, tabName) {
                return tabName
            }
        }
        return nil
    }

    public static func displayTitle(
        _ terminal: HerdrTerminal,
        snapshot: HerdrSnapshot? = nil,
        fallbackSessionTitle: String? = nil
    ) -> String {
        if let custom = terminal.labels[HerdrLabels.title]?.trimmingCharacters(in: .whitespacesAndNewlines),
            !custom.isEmpty
        {
            return custom
        }
        if let docTitle = resolveDocTitle(terminal, snapshot: snapshot) {
            return docTitle
        }
        if let sessionTitle = snapshot?.sessionTitles[terminal.address]?.trimmingCharacters(in: .whitespacesAndNewlines),
            !sessionTitle.isEmpty
        {
            return sessionTitle
        }
        if let fallback = fallbackSessionTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !fallback.isEmpty {
            return fallback
        }
        let kind = classify(terminal)
        let rawTitle = terminal.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = (kind == .agent && !rawTitle.isEmpty) ? stripAgentTitlePrefix(rawTitle) : rawTitle
        if !title.isEmpty { return title }
        if let name = terminal.name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return name
        }
        if kind == .process {
            return processCommandLabel(terminal)
        }
        let cwdBase = HerdrPathHelpers.pathBasename(terminal.foreground?.cwd ?? terminal.cwd)
        return cwdBase.isEmpty ? terminal.address : cwdBase
    }

    public static func isPinned(_ terminal: HerdrTerminal) -> Bool {
        guard let raw = terminal.labels[HerdrLabels.pinned] else { return false }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return !trimmed.isEmpty && trimmed != "0" && trimmed != "false"
    }

    /// Strict `herdr-app/docs/labels.md` parity:
    /// `blocked`/`error` > `working` > (`herdr.seen` present && `turn > seen` ? `unread` : `idle`).
    /// A missing `herdr.seen` label is NEVER treated as `0`.
    public static func terminalTone(_ terminal: HerdrTerminal) -> HerdrAgentTone {
        let state = terminal.status?.state
        if state == "blocked" || state == "error" { return .waiting }
        if state == "working" { return .running }
        if let rawSeen = terminal.labels[HerdrLabels.seen] {
            let trimmed = rawSeen.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty, let seen = Double(trimmed), seen.isFinite, Double(terminal.turn) > seen {
                return .unread
            }
        }
        return .idle
    }

    public static func resolveLiveStatus(
        _ status: HerdrStatus,
        recordCount: Int,
        strippedTitle: String = ""
    ) -> (state: HerdrStatusMarkState, label: String) {
        let rawMsg = status.msg?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let kind = status.kind?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let explicitThinking = !rawMsg.isEmpty && matches(thinkingMsgRegex, rawMsg)
        let hasConcreteWork =
            status.progress != nil
            || (!kind.isEmpty && matches(workingKindRegex, kind))
            || (!rawMsg.isEmpty && !explicitThinking)
            || (recordCount > 0 && !explicitThinking)

        if hasConcreteWork {
            let label = !rawMsg.isEmpty ? rawMsg : (!strippedTitle.isEmpty ? "Working · \(strippedTitle)" : "Working…")
            return (.working, label)
        }
        let label = !rawMsg.isEmpty ? rawMsg : (!strippedTitle.isEmpty ? "Thinking · \(strippedTitle)" : "Thinking…")
        return (.thinking, label)
    }

    public static func sidebarStatusMark(_ terminal: HerdrTerminal) -> HerdrStatusMarkState? {
        if let status = terminal.status {
            if status.state == "blocked" || status.state == "error" { return .blocked }
            if status.state == "working" {
                return resolveLiveStatus(status, recordCount: terminal.records.count).state
            }
        }
        return terminalTone(terminal) == .unread ? .done : nil
    }
}

