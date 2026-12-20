import Foundation
import Testing
@testable import VelaProtocol

@Suite("Workspace Inspector RPCs, Unified Diff Parser, Machine Safety & Settings Parity")
struct WorkspaceInspectorRPCTests {
    @Test("Encodes all 13 WorkspaceScopeRequest RPCs matching Desktop dispatch.ts")
    func workspaceScopeRequestEncoding() throws {
        let encoder = JSONEncoder()
        let target: WorkspaceInspectorTarget = .herdr(address: "mac/t-1")

        func encodeDict(_ req: WorkspaceScopeRequest) throws -> [String: Any] {
            let data = try encoder.encode(req)
            return try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        }

        let statusObj = try encodeDict(.gitStatus(target: target))
        #expect(statusObj["method"] as? String == "gitStatus")
        let targetObj = try #require(statusObj["target"] as? [String: Any])
        #expect(targetObj["kind"] as? String == "herdr")
        #expect(targetObj["address"] as? String == "mac/t-1")

        let diffObj = try encodeDict(
            .gitDiff(
                target: target,
                options: WorkspaceDiffOptions(path: "src/app.ts", origPath: "src/old.ts", staged: true, untracked: false)
            )
        )
        #expect(diffObj["method"] as? String == "gitDiff")
        let diffOpts = try #require(diffObj["options"] as? [String: Any])
        #expect(diffOpts["path"] as? String == "src/app.ts")
        #expect(diffOpts["origPath"] as? String == "src/old.ts")
        #expect(diffOpts["staged"] as? Bool == true)

        let stageAllObj = try encodeDict(.stage(target: target, paths: .all))
        #expect(stageAllObj["method"] as? String == "stage")
        #expect(stageAllObj["paths"] as? String == "all")

        let unstagePathsObj = try encodeDict(.unstage(target: target, paths: .paths(["README.md", "src/a.ts"])))
        #expect(unstagePathsObj["method"] as? String == "unstage")
        #expect(unstagePathsObj["paths"] as? [String] == ["README.md", "src/a.ts"])

        let discardObj = try encodeDict(.discard(target: target, path: "tmp.txt", untracked: true))
        #expect(discardObj["method"] as? String == "discard")
        #expect(discardObj["path"] as? String == "tmp.txt")
        #expect(discardObj["untracked"] as? Bool == true)

        let commitObj = try encodeDict(.commit(target: target, message: "feat: ship inspector", stageAll: true))
        #expect(commitObj["method"] as? String == "commit")
        #expect(commitObj["message"] as? String == "feat: ship inspector")
        #expect(commitObj["stageAll"] as? Bool == true)

        let pushObj = try encodeDict(.push(target: target))
        #expect(pushObj["method"] as? String == "push")

        let logObj = try encodeDict(.gitLog(target: target, limit: 40))
        #expect(logObj["method"] as? String == "gitLog")
        #expect(logObj["limit"] as? Int == 40)

        let detailObj = try encodeDict(.gitCommitDetail(target: target, sha: "abc1234"))
        #expect(detailObj["method"] as? String == "gitCommitDetail")
        #expect(detailObj["sha"] as? String == "abc1234")

        let commitDiffObj = try encodeDict(.gitCommitDiff(target: target, sha: "abc1234", path: "Package.swift"))
        #expect(commitDiffObj["method"] as? String == "gitCommitDiff")
        #expect(commitDiffObj["path"] as? String == "Package.swift")

        let listRootObj = try encodeDict(.listDir(target: target, dir: ""))
        #expect(listRootObj["method"] as? String == "listDir")
        #expect(listRootObj["dir"] == nil)

        let listSubObj = try encodeDict(.listDir(target: target, dir: "apps/mobile"))
        #expect(listSubObj["dir"] as? String == "apps/mobile")

        let searchObj = try encodeDict(.searchFiles(target: target, query: "Bridge"))
        #expect(searchObj["method"] as? String == "searchFiles")
        #expect(searchObj["query"] as? String == "Bridge")

        let readObj = try encodeDict(.readFile(target: target, path: "apps/mobile/README.md"))
        #expect(readObj["method"] as? String == "readFile")
        #expect(readObj["path"] as? String == "apps/mobile/README.md")
    }

    @Test("Encodes Herdr machine management and settings patch RPCs")
    func herdrMachineAndSettingsRPCs() throws {
        let encoder = JSONEncoder()
        func encodeDict(_ req: HerdrScopeRequest) throws -> [String: Any] {
            let data = try encoder.encode(req)
            return try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        }

        let conn = try encodeDict(.machineConnect(machine: "buildbox"))
        #expect(conn["method"] as? String == "machineConnect")
        #expect(conn["machine"] as? String == "buildbox")

        let add = try encodeDict(
            .machineAdd(input: HerdrMachineAddInput(target: "user@host.ts.net", name: "buildbox", temporary: false))
        )
        #expect(add["method"] as? String == "machineAdd")
        let addInput = try #require(add["input"] as? [String: Any])
        #expect(addInput["target"] as? String == "user@host.ts.net")
        #expect(addInput["name"] as? String == "buildbox")

        let rename = try encodeDict(.machineRename(input: HerdrMachineRenameInput(machine: "old", newName: "new-box")))
        #expect(rename["method"] as? String == "machineRename")
        let renInput = try #require(rename["input"] as? [String: Any])
        #expect(renInput["machine"] as? String == "old")
        #expect(renInput["newName"] as? String == "new-box")

        let rm = try encodeDict(.machineRm(machine: "new-box"))
        #expect(rm["method"] as? String == "machineRm")
        #expect(rm["machine"] as? String == "new-box")

        let getSet = try encodeDict(.getSettings)
        #expect(getSet["method"] as? String == "getSettings")

        let saveSet = try encodeDict(
            .saveSettings(patch: HerdrSettingsPatch(bypassPermissionsByDefault: false, mutedTerminals: ["t-1"]))
        )
        #expect(saveSet["method"] as? String == "saveSettings")
        let patchObj = try #require(saveSet["patch"] as? [String: Any])
        #expect(patchObj["bypassPermissionsByDefault"] as? Bool == false)
        #expect(patchObj["mutedTerminals"] as? [String] == ["t-1"])
    }

    @Test("Parses unified diff patches with exact old/new line numbers and kinds")
    func parseUnifiedDiffLines() {
        let patch = """
        diff --git a/src/a.swift b/src/a.swift
        index 111..222 100644
        --- a/src/a.swift
        +++ b/src/a.swift
        @@ -10,3 +10,4 @@ struct Demo {
         let stable = 1
        -let oldVal = 2
        +let newVal = 3
        +let added = 4
        \\ No newline at end of file
        """
        let rows = WorkspaceUnifiedDiffParser.parse(patch)
        #expect(rows.count == 10)
        #expect(rows[0].kind == .meta)
        #expect(rows[4].kind == .hunk)
        #expect(rows[5].kind == .ctx)
        #expect(rows[5].oldLine == 10 && rows[5].newLine == 10)
        #expect(rows[6].kind == .del)
        #expect(rows[6].oldLine == 11 && rows[6].newLine == nil)
        #expect(rows[7].kind == .add)
        #expect(rows[7].oldLine == nil && rows[7].newLine == 11)
        #expect(rows[8].kind == .add)
        #expect(rows[8].oldLine == nil && rows[8].newLine == 12)
        #expect(rows[9].kind == .meta)
    }

    @Test("Computes dirty badge counts, breadcrumbs, @ mentions, and safe machine CLI commands")
    func inspectorHelpersAndMachineSafety() {
        let status = WorkspaceGitStatus(
            isRepo: true,
            branch: "main",
            ahead: 1,
            behind: 0,
            files: [
                WorkspaceChangedFile(path: "apps/mobile/A.swift", status: .modified, staged: true, additions: 5, deletions: 1, binary: false),
                WorkspaceChangedFile(path: "apps/mobile/A.swift", status: .modified, staged: false, additions: 2, deletions: 0, binary: false),
                WorkspaceChangedFile(path: "README.md", status: .added, staged: false, additions: 10, deletions: 0, binary: false),
            ],
            totalAdditions: 17,
            totalDeletions: 1
        )
        #expect(WorkspaceInspectorHelpers.dirtyFileCount(in: status) == 2)
        let dirtyMap = WorkspaceInspectorHelpers.dirtyStatusByPath(in: status)
        #expect(WorkspaceInspectorHelpers.dirHasDirtyDescendant(dirPath: "apps/mobile", dirtyStatusMap: dirtyMap))
        #expect(!WorkspaceInspectorHelpers.dirHasDirtyDescendant(dirPath: "apps/desktop", dirtyStatusMap: dirtyMap))

        let crumbs = WorkspaceInspectorHelpers.breadcrumbs(for: "apps/mobile/Vela", rootName: "Vela")
        #expect(crumbs.map(\.label) == ["Vela", "apps", "mobile", "Vela"])
        #expect(crumbs.map(\.path) == ["", "apps", "apps/mobile", "apps/mobile/Vela"])

        let mention = WorkspaceInspectorHelpers.formatFileMention("apps/mobile/Vela.swift")
        #expect(mention == "@apps/mobile/Vela.swift ")
        #expect(WorkspaceInspectorHelpers.insertingMention(mention, into: "Review") == "Review @apps/mobile/Vela.swift ")
        #expect(WorkspaceInspectorHelpers.insertingMention(mention, into: "") == "@apps/mobile/Vela.swift ")

        let safe = WorkspaceInspectorHelpers.buildSafeMachineCommands(machineName: "linux-box", logoutLingerUser: "dev_user")
        #expect(safe.loginCmd == "hc machine login linux-box")
        #expect(safe.lingerCmd == "sudo loginctl enable-linger -- dev_user")

        // Reject shell injection payloads strictly.
        let unsafe = WorkspaceInspectorHelpers.buildSafeMachineCommands(machineName: "box; rm -rf /", logoutLingerUser: "root && id")
        #expect(unsafe.loginCmd == "hc machine login <machine>")
        #expect(unsafe.lingerCmd == "sudo loginctl enable-linger -- <user>")
    }
}
