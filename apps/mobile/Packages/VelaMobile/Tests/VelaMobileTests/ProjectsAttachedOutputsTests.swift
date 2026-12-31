import Foundation
import Testing
@testable import VelaProtocol

@Suite("Project Attached Outputs & Linked Folder Boundary Resolution")
struct ProjectsAttachedOutputsTests {
    @Test("Project-scoped previewable file attachedOutputs resolve linkedFolders and Library paths strictly while rejecting escapes and preserving human photos")
    func projectScopedPreviewableFileOutputsAndBoundaries() throws {
        let linkedFolders = [
            ProjectLinkedFolderScope(id: "lf_root", hostPath: "/Users/dev/docs"),
            ProjectLinkedFolderScope(id: "lf_nested", hostPath: "/Users/dev/docs/direction"),
            ProjectLinkedFolderScope(id: "lf_broken", hostPath: "/Users/dev/broken", broken: true),
            ProjectLinkedFolderScope(id: "lf_slash", hostPath: "/"),
        ]
        let libraryRoot = "/Users/dev/.vela/projects/apollo/library"

        // Agent previewable files inside linkedFolders resolve to @linked/<id>/<relPath> (longest prefix wins)
        let nestedMd = ProjectAttachedOutput(
            kind: .file,
            label: "direction/README.md",
            pathOrUrl: "/Users/dev/docs/direction/README.md"
        )
        let nestedNode = ProjectsMessagesHelpers.libraryPreviewNode(
            for: nestedMd,
            linkedFolders: linkedFolders,
            libraryRootPath: libraryRoot,
            isAgentMessage: true
        )
        #expect(nestedNode?.path == "@linked/lf_nested/README.md")
        #expect(nestedNode?.linkedFolderId == "lf_nested")

        // All previewable categories (including xlsx/docx/pptx/zip/pdf/svg/html/png) inside linkedFolders resolve cleanly
        for ext in ["md", "html", "svg", "pdf", "png", "xlsx", "docx", "pptx", "zip"] {
            let output = ProjectAttachedOutput(
                kind: .file,
                label: "deliverable.\(ext)",
                pathOrUrl: "/Users/dev/docs/reports/deliverable.\(ext)"
            )
            let node = ProjectsMessagesHelpers.libraryPreviewNode(
                for: output,
                linkedFolders: linkedFolders,
                libraryRootPath: libraryRoot,
                isAgentMessage: true
            )
            #expect(node?.path == "@linked/lf_root/reports/deliverable.\(ext)")
        }

        // Absolute path inside project library root resolves cleanly to relative library path
        let absLib = ProjectAttachedOutput(
            kind: .file,
            label: "Spec",
            pathOrUrl: "/Users/dev/.vela/projects/apollo/library/Artifacts/spec.md"
        )
        #expect(
            ProjectsMessagesHelpers.libraryPreviewNode(
                for: absLib,
                linkedFolders: linkedFolders,
                libraryRootPath: libraryRoot,
                isAgentMessage: true
            )?.path == "Artifacts/spec.md"
        )

        // Absolute path inside a literal managed `library/` subdirectory preserves `library/`
        let nestedLiteralLib = ProjectAttachedOutput(
            kind: .file,
            label: "Nested Library Report",
            pathOrUrl: "/Users/dev/.vela/projects/apollo/library/library/report.pdf"
        )
        #expect(
            ProjectsMessagesHelpers.libraryPreviewNode(
                for: nestedLiteralLib,
                linkedFolders: linkedFolders,
                libraryRootPath: libraryRoot,
                isAgentMessage: true
            )?.path == "library/report.pdf"
        )

        // Safe relative library paths also resolve for agent messages
        let relLib = ProjectAttachedOutput(
            kind: .file,
            label: "Quarterly Plan",
            pathOrUrl: "library/Artifacts/q1-plan.docx"
        )
        #expect(
            ProjectsMessagesHelpers.libraryPreviewNode(
                for: relLib,
                linkedFolders: linkedFolders,
                libraryRootPath: libraryRoot,
                isAgentMessage: true
            )?.path == "Artifacts/q1-plan.docx"
        )

        // Strict security boundaries: prefix confusion, traversal, broken folders, out-of-project, non-previewable, human messages, and Herdr raster photos
        let rejectedCases: [(ProjectAttachedOutput, Bool)] = [
            (ProjectAttachedOutput(kind: .file, label: "Prefix evil", pathOrUrl: "/Users/dev/docs-evil/a.md"), true),
            (ProjectAttachedOutput(kind: .file, label: "Lib prefix evil", pathOrUrl: "/Users/dev/.vela/projects/apollo/library-evil/a.md"), true),
            (ProjectAttachedOutput(kind: .file, label: "Traversal", pathOrUrl: "/Users/dev/docs/../secret.md"), true),
            (ProjectAttachedOutput(kind: .file, label: "Outside", pathOrUrl: "/etc/passwd.md"), true),
            (ProjectAttachedOutput(kind: .file, label: "Broken", pathOrUrl: "/Users/dev/broken/spec.md"), true),
            (ProjectAttachedOutput(kind: .file, label: "Code file", pathOrUrl: "/Users/dev/docs/app.ts"), true),
            (ProjectAttachedOutput(kind: .file, label: "Relative code file", pathOrUrl: "src/app.ts"), true),
            (ProjectAttachedOutput(kind: .file, label: "JSON file", pathOrUrl: "/Users/dev/docs/data.json"), true),
            (ProjectAttachedOutput(kind: .file, label: "Human msg", pathOrUrl: "/Users/dev/docs/spec.md"), false),
            (ProjectAttachedOutput(kind: .file, label: "Human relative msg", pathOrUrl: "Artifacts/spec.md"), false),
            (ProjectAttachedOutput(kind: .file, label: "Herdr photo", pathOrUrl: "/Users/dev/.local/state/herdr-core/default/files/t1/photo.png"), true),
        ]
        for (output, isAgent) in rejectedCases {
            #expect(
                ProjectsMessagesHelpers.libraryPreviewNode(
                    for: output,
                    linkedFolders: linkedFolders,
                    libraryRootPath: libraryRoot,
                    isAgentMessage: isAgent
                ) == nil
            )
        }

        // linkedFolders(from:) extracts linked folder scopes (preserving broken status) from a ProjectLibraryTreeResult
        let tree = ProjectLibraryTreeResult(
            rootPath: libraryRoot,
            totalFiles: 1,
            totalFolders: 1,
            linkedFolderCount: 2,
            brokenLinkedFolders: 1,
            nodes: [
                ProjectLibraryNode(
                    path: "@linked/lf_root",
                    name: "docs",
                    kind: .linkedFolder,
                    sizeBytes: 0,
                    updatedAt: 1,
                    linkedHostPath: "/Users/dev/docs",
                    linkedFolderId: "lf_root",
                    readOnly: true,
                    broken: false
                ),
                ProjectLibraryNode(
                    path: "@linked/lf_broken",
                    name: "broken",
                    kind: .linkedFolder,
                    sizeBytes: 0,
                    updatedAt: 1,
                    linkedHostPath: "/Users/dev/broken",
                    linkedFolderId: "lf_broken",
                    readOnly: true,
                    broken: true
                ),
            ]
        )
        let extracted = ProjectsMessagesHelpers.linkedFolders(from: tree)
        #expect(extracted == [
            ProjectLinkedFolderScope(id: "lf_root", hostPath: "/Users/dev/docs", broken: false),
            ProjectLinkedFolderScope(id: "lf_broken", hostPath: "/Users/dev/broken", broken: true),
        ])

        // ProjectsScopeRequest.info encodes includeOverview when requested
        let infoData = try JSONEncoder().encode(
            ProjectsScopeRequest.info(projectSlug: "apollo", includeOverview: true)
        )
        let infoObj = try #require(JSONSerialization.jsonObject(with: infoData) as? [String: Any])
        #expect(infoObj["method"] as? String == "info")
        #expect(infoObj["projectSlug"] as? String == "apollo")
        #expect(infoObj["includeOverview"] as? Bool == true)
    }
}
