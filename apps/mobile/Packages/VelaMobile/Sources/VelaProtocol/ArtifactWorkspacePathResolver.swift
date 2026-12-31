import Foundation

// MARK: - Workspace Relative Path Resolver (Matching Host `validateRelativePath`)

/// Converts tool-reported artifact paths (relative or absolute) into strict workspace-relative
/// POSIX paths accepted by Host Bridge `workspace.readFile` (`validateRelativePath`), rejecting
/// traversal or paths outside the terminal's workspace root cleanly.
public enum ArtifactWorkspacePathResolver {
    public static let maxRelativePathLength = 4_096

    public static func resolveRelativePath(
        _ rawPath: String,
        workspaceRoot: String?
    ) -> String? {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= maxRelativePathLength else { return nil }
        guard !containsControlCharacters(trimmed) else { return nil }

        let posix = trimmed.replacingOccurrences(of: "\\", with: "/")

        if posix.count >= 2,
            let first = posix.first,
            first.isLetter,
            posix[posix.index(after: posix.startIndex)] == ":"
        {
            return nil
        }

        if posix.hasPrefix("/") {
            guard let rawRoot = workspaceRoot?.trimmingCharacters(in: .whitespacesAndNewlines),
                !rawRoot.isEmpty,
                !containsControlCharacters(rawRoot)
            else { return nil }
            let posixRoot = rawRoot.replacingOccurrences(of: "\\", with: "/")
            guard posixRoot.hasPrefix("/") else { return nil }

            guard let normalizedPath = canonicalAbsoluteSegments(posix),
                let normalizedRoot = canonicalAbsoluteSegments(posixRoot)
            else { return nil }

            let pathSegs = stripMacOSPrivateAlias(normalizedPath)
            let rootSegs = stripMacOSPrivateAlias(normalizedRoot)
            guard pathSegs.count > rootSegs.count else { return nil }
            for idx in 0..<rootSegs.count where pathSegs[idx] != rootSegs[idx] {
                return nil
            }
            let relative = pathSegs[rootSegs.count...].joined(separator: "/")
            return isValidHostRelativePath(relative) ? relative : nil
        }

        var candidate = posix
        while candidate.hasPrefix("./") {
            candidate = String(candidate.dropFirst(2))
        }
        return isValidHostRelativePath(candidate) ? candidate : nil
    }

    private static func isValidHostRelativePath(_ path: String) -> Bool {
        guard !path.isEmpty,
            path.count <= maxRelativePathLength,
            !path.hasPrefix("/"),
            !path.contains("\\"),
            !containsControlCharacters(path)
        else { return false }

        for segment in path.split(separator: "/", omittingEmptySubsequences: false) {
            if segment.isEmpty || segment == "." || segment == ".." { return false }
        }
        return true
    }

    private static func canonicalAbsoluteSegments(_ posixAbsolutePath: String) -> [String]? {
        var stack: [String] = []
        for rawSeg in posixAbsolutePath.split(separator: "/", omittingEmptySubsequences: true) {
            if rawSeg == "." { continue }
            if rawSeg == ".." {
                if stack.isEmpty { return nil }
                stack.removeLast()
            } else {
                stack.append(String(rawSeg))
            }
        }
        return stack
    }

    private static func stripMacOSPrivateAlias(_ segments: [String]) -> [String] {
        if segments.count >= 2,
            segments[0] == "private",
            (segments[1] == "tmp" || segments[1] == "var")
        {
            return Array(segments.dropFirst())
        }
        return segments
    }

    private static func containsControlCharacters(_ text: String) -> Bool {
        text.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F }
    }
}
