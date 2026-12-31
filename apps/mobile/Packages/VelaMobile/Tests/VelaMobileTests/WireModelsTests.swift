import Foundation
import Testing
@testable import VelaProtocol

@Suite("Wire Models Decoding & Round-Trip")
struct WireModelsTests {
    @Test("Decodes realistic HerdrSnapshot fixture matching apps/desktop/src/shared/herdr.ts")
    func decodeHerdrSnapshot() throws {
        let json = #"""
        {
          "connection": "connected",
          "socketPath": "/tmp/herdr/default.sock",
          "version": "0.1.23",
          "coreName": "herdr-core",
          "features": ["attach.automatic_input", "attach.resize_notifications"],
          "terminals": [
            {
              "address": "remote-mac/t9x",
              "machine": "remote-mac",
              "engine": "claude",
              "name": "runtime-slice",
              "title": "Extract HerdrRuntime",
              "labels": {
                "herdr.space": "sp-1",
                "herdr.tab": "tab-1",
                "herdr.seen": "4",
                "herdr.pinned": "1",
                "vela.gui": "1"
              },
              "argv": ["claude", "--dangerously-skip-permissions"],
              "cwd": "/workspace/vela",
              "state": "live",
              "created_ms": 1766200000000,
              "finished_ms": null,
              "pid": 4210,
              "parent": null,
              "cols": 120,
              "rows": 36,
              "keep": true,
              "reason": null,
              "exit_code": null,
              "signal": null,
              "turn": 5,
              "reported": true,
              "status": {
                "state": "blocked",
                "app": "claude-code",
                "title": "Permission required",
                "msg": "Allow bun run desktop:check?",
                "kind": "permission",
                "progress": null
              },
              "status_ms": 1766200123000,
              "records": {
                "agent": {
                  "state": "blocked",
                  "app": "claude-code",
                  "msg": "Allow bun run desktop:check?"
                }
              },
              "foreground": {
                "pid": 4215,
                "name": "claude",
                "argv": ["claude"],
                "cwd": "/workspace/vela"
              },
              "first_message": {
                "sent": true,
                "reason": null,
                "started": true,
                "turn": 1
              },
              "template": null,
              "identity": "id-t9x"
            }
          ],
          "machines": [
            {
              "name": "remote-mac",
              "target": "dev@remote-mac.example.test",
              "id": "m-1",
              "host": "remote-mac.example.test",
              "version": "0.1.23",
              "state": "connected",
              "session": "default",
              "temporary": false,
              "via": false,
              "since_ms": 1766190000000,
              "why": null,
              "keeps_running_after_logout": true,
              "logout_linger_user": "dev"
            }
          ],
          "docs": {
            "": {
              "machine": null,
              "version": 2,
              "spaces": [
                {
                  "id": "sp-1",
                  "name": "Vela",
                  "folder": "/workspace/vela",
                  "tabs": [
                    {
                      "id": "tab-1",
                      "name": "Bridge",
                      "terminals": ["remote-mac/t9x"],
                      "panes": {
                        "remote-mac/t9x": {
                          "paneId": "pane-1",
                          "title": "Runtime"
                        }
                      }
                    }
                  ]
                }
              ]
            }
          },
          "templates": [
            {
              "name": "claude-work",
              "description": "Launch Claude Code",
              "command": "claude",
              "error": null
            }
          ],
          "herdrAppAvailable": true,
          "sessionTitles": {
            "remote-mac/t9x": "Extract HerdrRuntime"
          }
        }
        """#

        let snapshot = try JSONDecoder().decode(HerdrSnapshot.self, from: Data(json.utf8))
        #expect(snapshot.connection == .connected)
        #expect(snapshot.version == "0.1.23")
        #expect(snapshot.terminals.count == 1)

        let terminal = try #require(snapshot.terminals.first)
        #expect(terminal.address == "remote-mac/t9x")
        #expect(terminal.createdMs == 1_766_200_000_000)
        #expect(terminal.isLive)
        #expect(terminal.isBlocked)
        #expect(terminal.needsAttention)
        #expect(terminal.normalizedEngine == "claude")
        #expect(terminal.foreground?.pid == 4215)
        #expect(terminal.firstMessage?.sent == true)

        let errorTerminal = HerdrTerminal(
            address: "t-err",
            title: "Build failed",
            state: "live",
            status: HerdrStatus(state: "error", msg: "Exit 1")
        )
        #expect(errorTerminal.isLive)
        #expect(!errorTerminal.isBlocked)
        #expect(errorTerminal.needsAttention)

        let finishedTerminal = HerdrTerminal(
            address: "t-done",
            title: "Finished",
            state: "finished",
            finishedMs: 1_766_200_500_000,
            status: HerdrStatus(state: "blocked", msg: "Stale")
        )
        #expect(!finishedTerminal.isLive)
        #expect(!finishedTerminal.isBlocked)
        #expect(!finishedTerminal.needsAttention)

        let nonLiveState = HerdrTerminal(address: "t-legacy", title: "Legacy", state: "running")
        #expect(!nonLiveState.isLive)

        let machine = try #require(snapshot.machines.first)
        #expect(machine.isOnline)
        #expect(machine.keepsRunningAfterLogout == true)
        #expect(snapshot.docs[""]?.spaces.first?.tabs.first?.panes?["remote-mac/t9x"]?.paneId == "pane-1")
        #expect(snapshot.templates.first?.name == "claude-work")
        #expect(snapshot.sessionTitles["remote-mac/t9x"] == "Extract HerdrRuntime")
    }

    @Test("Decodes HerdrTranscriptState<ChatMessage> with ReplyBlock, ToolCalls, Images, and ContextUsage")
    func decodeTranscriptState() throws {
        let json = #"""
        {
          "terminal": "remote-mac/t9x",
          "binding": {
            "kind": "file",
            "engine": "claude",
            "sessionId": "sess-01",
            "source": "pid"
          },
          "messages": [
            {
              "id": "m-user-1",
              "sessionId": "sess-01",
              "role": "user",
              "text": "Extract runtime.ts",
              "createdAt": "2026-12-20T04:00:00.000Z",
              "images": [
                { "source": "original", "name": "screen.png" }
              ]
            },
            {
              "id": "m-asst-1",
              "runId": "run-1",
              "sessionId": "sess-01",
              "role": "assistant",
              "text": "Done extracting runtime.ts.",
              "createdAt": "2026-12-20T04:00:04.200Z",
              "thinking": "Checked all 58 files.",
              "durationMs": 4200,
              "blocks": [
                { "type": "thinking", "text": "Checked all 58 files.", "index": 0 },
                { "type": "tool", "id": "call-1", "index": 1 },
                { "type": "text", "text": "Done extracting runtime.ts.", "index": 2, "commentary": false },
                {
                  "type": "image",
                  "index": 3,
                  "image": {
                    "name": "plot.png",
                    "width": 640,
                    "height": 480,
                    "ref": { "kind": "native", "messageId": "m-asst-1", "callId": "call-1", "item": 0 }
                  }
                }
              ],
              "tools": [
                {
                  "id": "call-1",
                  "name": "Read",
                  "input": { "path": "apps/desktop/src/main/herdr/ipc.ts", "limit": 200 },
                  "output": "372 lines read",
                  "resultBlocks": [
                    { "type": "text", "index": 0, "text": "372 lines read" }
                  ],
                  "isError": false,
                  "durationMs": 145,
                  "status": "done"
                }
              ]
            }
          ],
          "model": "claude-opus-4-6",
          "sessionTitle": "Extract HerdrRuntime",
          "effort": "high",
          "permissionMode": "auto",
          "contextUsage": {
            "usedTokens": 112000,
            "maxTokens": 200000,
            "percent": 56.0
          },
          "hasEarlier": true,
          "totalLines": 148,
          "backgroundRefresh": false
        }
        """#

        let state = try JSONDecoder().decode(HerdrTranscriptState<ChatMessage>.self, from: Data(json.utf8))
        #expect(state.terminal == "remote-mac/t9x")
        #expect(state.binding == .file(engine: "claude", sessionId: "sess-01", source: "pid"))
        #expect(state.messages.count == 2)
        #expect(state.messages[0].images == [.original(name: "screen.png")])
        #expect(state.messages[1].blocks?.count == 4)
        #expect(state.messages[1].tools?.first?.input?.objectValue?["path"]?.stringValue == "apps/desktop/src/main/herdr/ipc.ts")
        #expect(state.contextUsage?.percent == 56.0)
        #expect(state.hasEarlier)
        #expect(state.totalLines == 148)
    }

    @Test("Decodes all HerdrTranscriptBinding variants and rejects unknown kind loudly")
    func decodeTranscriptBindings() throws {
        let vela = try JSONDecoder().decode(
            HerdrTranscriptBinding.self,
            from: Data(#"{"kind":"vela-rpc","engine":"vela","sessionId":"s-9","source":"argv"}"#.utf8)
        )
        #expect(vela == .velaRPC(engine: "vela", sessionId: "s-9", source: "argv"))

        let pending = try JSONDecoder().decode(
            HerdrTranscriptBinding.self,
            from: Data(#"{"kind":"pending","engine":"codex","reason":"awaiting_transcript"}"#.utf8)
        )
        #expect(pending == .pending(engine: "codex", sessionId: nil, reason: "awaiting_transcript"))

        let unbound = try JSONDecoder().decode(
            HerdrTranscriptBinding.self,
            from: Data(#"{"kind":"unbound","engine":"zsh","reason":"plain_shell"}"#.utf8)
        )
        #expect(unbound == .unbound(engine: "zsh", reason: "plain_shell"))

        #expect(throws: DecodingError.self) {
            _ = try JSONDecoder().decode(
                HerdrTranscriptBinding.self,
                from: Data(#"{"kind":"mystery","engine":"pi"}"#.utf8)
            )
        }
    }

    @Test("Decodes HerdrLivePreview, HerdrApprovalSnapshot, HerdrModelState, and HerdrSideChatAskResult")
    func decodeSessionAuxiliaryModels() throws {
        let previewJSON = #"""
        {
          "terminal": "t4",
          "engine": "pi",
          "text": "Running tests...",
          "thinking": "Checking CREDIT flow",
          "phase": "streaming",
          "baseTotalLines": 42,
          "baseLastMessageId": "m-42",
          "turn": 7,
          "updatedAt": 1766200500000
        }
        """#
        let preview = try JSONDecoder().decode(HerdrLivePreview.self, from: Data(previewJSON.utf8))
        #expect(preview.phase == .streaming)
        #expect(preview.thinking == "Checking CREDIT flow")
        #expect(preview.source == nil)

        let structuredPreviewJSON = #"""
        {
          "terminal": "remote/t5",
          "engine": "vela",
          "text": "Structured delta",
          "source": "structured",
          "phase": "streaming",
          "baseTotalLines": 10,
          "baseLastMessageId": "m-10",
          "turn": 2,
          "updatedAt": 1766200501000
        }
        """#
        let structuredPreview = try JSONDecoder().decode(HerdrLivePreview.self, from: Data(structuredPreviewJSON.utf8))
        #expect(structuredPreview.source == .structured)
        #expect(structuredPreview.text == "Structured delta")

        let ptyPreviewJSON = #"""
        {
          "terminal": "t6",
          "engine": "claude",
          "text": "PTY scrape",
          "source": "pty",
          "phase": "settling",
          "baseTotalLines": 11,
          "baseLastMessageId": null,
          "turn": 3,
          "updatedAt": 1766200502000
        }
        """#
        let ptyPreview = try JSONDecoder().decode(HerdrLivePreview.self, from: Data(ptyPreviewJSON.utf8))
        #expect(ptyPreview.source == .pty)
        #expect(ptyPreview.phase == .settling)

        let approvalJSON = #"""
        {
          "address": "remote-mac/t9x",
          "foregroundPid": 4215,
          "turn": 5,
          "statusKind": "permission",
          "parsed": {
            "kind": "permission",
            "mode": "numbered",
            "title": "Run shell command",
            "screen": "1. Yes, allow once\n2. Allow session",
            "options": [
              { "label": "Allow once", "keys": ["1", "Enter"], "primary": true },
              { "label": "Allow session", "keys": ["2", "Enter"] }
            ]
          },
          "observedAtMs": 1766200510000
        }
        """#
        let approval = try JSONDecoder().decode(HerdrApprovalSnapshot.self, from: Data(approvalJSON.utf8))
        #expect(approval.parsed.mode == .numbered)
        #expect(approval.parsed.options?.count == 2)
        #expect(approval.parsed.options?.first?.primary == true)

        let modelJSON = #"""
        {
          "terminal": "t4",
          "via": "claude",
          "binding": "sess-01",
          "capabilities": { "model": "live", "effort": "live", "mode": "terminal_only" },
          "models": [
            { "id": "claude-opus-4-6", "label": "Opus 4.6", "efforts": ["low", "medium", "high"], "defaultEffort": "high" }
          ],
          "efforts": ["low", "medium", "high"],
          "defaultEffort": "high",
          "modes": [{ "id": "auto", "label": "Auto" }],
          "current": { "model": "claude-opus-4-6", "effort": "high", "mode": "auto" }
        }
        """#
        let modelState = try JSONDecoder().decode(HerdrModelState.self, from: Data(modelJSON.utf8))
        #expect(modelState.via == .claude)
        #expect(modelState.capabilities.mode == .terminalOnly)
        #expect(modelState.current.effort == "high")

        let sideOk = try JSONDecoder().decode(
            HerdrSideChatAskResult.self,
            from: Data(#"{"ok":true,"answer":"Use tailscale serve.","via":"fork","thread":"th-1"}"#.utf8)
        )
        #expect(sideOk == .ok(answer: "Use tailscale serve.", via: .fork, thread: "th-1"))

        let sideErr = try JSONDecoder().decode(
            HerdrSideChatAskResult.self,
            from: Data(#"{"ok":false,"code":"side_question_busy","message":"Agent is busy"}"#.utf8)
        )
        #expect(sideErr == .error(code: .busy, message: "Agent is busy"))
    }

    @Test("Decodes WorkspaceGitStatus, WorkspaceDiffPatch, commits, files, and Bridge info models")
    func decodeWorkspaceAndBridgeModels() throws {
        let gitStatusJSON = #"""
        {
          "isRepo": true,
          "branch": "leader/ios-s3-foundation",
          "upstream": "origin/main",
          "ahead": 2,
          "behind": 0,
          "files": [
            {
              "path": "apps/mobile/Packages/VelaMobile/Package.swift",
              "status": "A",
              "staged": true,
              "additions": 38,
              "deletions": 0,
              "binary": false
            },
            {
              "path": "apps/mobile/Info.plist",
              "origPath": "apps/mobile/Info.plist",
              "status": "M",
              "staged": false,
              "additions": 14,
              "deletions": 2,
              "binary": false
            }
          ],
          "totalAdditions": 52,
          "totalDeletions": 2
        }
        """#
        let gitStatus = try JSONDecoder().decode(WorkspaceGitStatus.self, from: Data(gitStatusJSON.utf8))
        #expect(gitStatus.isRepo)
        #expect(gitStatus.files.count == 2)
        #expect(gitStatus.files[0].status == .added)
        #expect(gitStatus.files[1].staged == false)

        let diffJSON = #"""
        {
          "path": "apps/mobile/Info.plist",
          "text": "@@ -1,2 +1,4 @@\n+CFBundleURLTypes",
          "binary": false,
          "truncated": false
        }
        """#
        let diff = try JSONDecoder().decode(WorkspaceDiffPatch.self, from: Data(diffJSON.utf8))
        #expect(diff.path == "apps/mobile/Info.plist")
        #expect(!diff.truncated)

        let commitLogJSON = #"""
        {
          "isRepo": true,
          "branch": "main",
          "ahead": 1,
          "behind": 0,
          "commits": [
            {
              "sha": "f07c6ca700000000000000000000000000000000",
              "shortSha": "f07c6ca7",
              "subject": "refactor(desktop): remove dead herdr.diff IPC",
              "author": "Vela Maintainer",
              "relativeTime": "2h ago",
              "unpushed": true
            }
          ]
        }
        """#
        let commitLog = try JSONDecoder().decode(WorkspaceCommitLog.self, from: Data(commitLogJSON.utf8))
        #expect(commitLog.commits.first?.shortSha == "f07c6ca7")

        let bridgeInfoJSON = #"""
        {
          "bridgeVersion": "1.0.0",
          "serverId": "srv-01",
          "serverName": "workstation-a",
          "coreVersion": "0.1.23",
          "coreName": "herdr-core",
          "connection": "connected",
          "velaDaemonConnected": true,
          "connectedClients": 2,
          "uptimeMs": 95000
        }
        """#
        let bridgeInfo = try JSONDecoder().decode(BridgeInfo.self, from: Data(bridgeInfoJSON.utf8))
        #expect(bridgeInfo.serverName == "workstation-a")
        #expect(bridgeInfo.velaDaemonConnected == true)

        let notifJSON = #"""
        {
          "barkEnabled": true,
          "barkUrl": "https://api.day.app/example-key",
          "barkGroup": "Vela",
          "larkEnabled": false,
          "larkWebhookUrl": null,
          "notifyOnBlocked": true,
          "notifyOnTurnComplete": false
        }
        """#
        let notif = try JSONDecoder().decode(BridgeNotificationSettings.self, from: Data(notifJSON.utf8))
        #expect(notif.barkEnabled)
        #expect(!notif.notifyOnTurnComplete)

        // Sub-millisecond float `mtimeMs` emitted by macOS APFS / Linux ext4 (`binding.ts`).
        let candidateJSON = #"""
        {
          "engine": "claude",
          "sessionId": "sess-99",
          "path": "/workspace/.claude/projects/sess-99.jsonl",
          "title": "Fix float timestamp",
          "updatedAtMs": 1797234127884.793
        }
        """#
        let candidate = try JSONDecoder().decode(HerdrTranscriptCandidate.self, from: Data(candidateJSON.utf8))
        #expect(candidate.updatedAtMs == 1_797_234_127_884.793)

        let testNotifResultJSON = #"""
        {
          "ok": true,
          "delivered": ["bark"],
          "errors": [{ "channel": "lark", "message": "Webhook URL not configured" }]
        }
        """#
        let testNotif = try JSONDecoder().decode(BridgeTestNotificationResult.self, from: Data(testNotifResultJSON.utf8))
        #expect(testNotif.ok)
        #expect(testNotif.delivered == [.bark])
        #expect(testNotif.errors == [BridgeTestNotificationError(channel: .lark, message: "Webhook URL not configured")])
    }

    @Test("Round-trips generated protocol DTOs including canonical ChatMessage and required-null fields")
    func roundTripGeneratedProtocolDTOs() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let transcriptJSON = #"""
        {
          "terminal": "t1",
          "binding": { "kind": "file", "engine": "claude", "sessionId": "s1", "source": "label" },
          "messages": [
            {
              "id": "m1",
              "sessionId": "s1",
              "role": "assistant",
              "text": "ok",
              "createdAt": "2026-12-20T00:00:00.000Z",
              "blocks": [
                { "type": "text", "text": "ok", "index": 0 }
              ],
              "tools": [
                { "id": "c1", "name": "Read", "input": { "path": "README.md" }, "status": "done" }
              ]
            }
          ],
          "hasEarlier": false,
          "totalLines": 1
        }
        """#
        let generatedTranscript = try decoder.decode(
            GeneratedProtocol.HerdrTranscriptState.self,
            from: Data(transcriptJSON.utf8)
        )
        let reEncoded = try encoder.encode(generatedTranscript)
        let decodedAgain = try decoder.decode(GeneratedProtocol.HerdrTranscriptState.self, from: reEncoded)
        #expect(decodedAgain == generatedTranscript)

        let approvalInput = HerdrResolveApprovalInput(
            terminal: "t1",
            expectedForegroundPid: nil,
            expectedTurn: 2,
            action: .keys(["1", "Enter"])
        )
        let approvalData = try encoder.encode(approvalInput)
        let approvalObj = try JSONSerialization.jsonObject(with: approvalData) as? [String: Any]
        #expect(approvalObj?["expectedForegroundPid"] is NSNull)
        let decodedApproval = try decoder.decode(HerdrResolveApprovalInput.self, from: approvalData)
        #expect(decodedApproval == approvalInput)

        let bridgeInfo = BridgeInfo(
            bridgeVersion: "0.14.13",
            serverId: "srv-1",
            serverName: "Mac",
            coreVersion: nil,
            coreName: nil,
            connection: .connected,
            velaDaemonConnected: true,
            connectedClients: 1,
            uptimeMs: 4200
        )
        let bridgeData = try encoder.encode(bridgeInfo)
        let bridgeObj = try JSONSerialization.jsonObject(with: bridgeData) as? [String: Any]
        #expect(bridgeObj?["coreVersion"] is NSNull)
        #expect(try decoder.decode(BridgeInfo.self, from: bridgeData) == bridgeInfo)
    }

    @Test("Decodes HerdrArchivedChat.source and HerdrSnapshot.pastChatsCount cleanly")
    func decodePastChatsProtocolFields() throws {
        let decoder = JSONDecoder()
        let encoder = JSONEncoder()

        let json = #"""
        {
          "connection": "connected",
          "socketPath": null,
          "version": "0.1.24",
          "coreName": "herdr-core",
          "features": [],
          "terminals": [],
          "machines": [],
          "docs": {},
          "templates": [],
          "herdrAppAvailable": true,
          "sessionTitles": {},
          "archivedChats": [
            {
              "id": "arch-1",
              "title": "Manual chat",
              "engine": "claude",
              "machine": null,
              "cwd": "/repo/vela",
              "terminalAddress": "t1",
              "archivedAt": 1766200000000,
              "canReopen": true,
              "source": "archived"
            },
            {
              "id": "past:codex:0123456789abcdef01234567",
              "title": "External CLI chat",
              "engine": "codex",
              "machine": "mbp",
              "cwd": "/srv/vela",
              "sessionId": "22222222-2222-4222-8222-222222222222",
              "transcriptPath": ".codex/sessions/2026/12/28/rollout.jsonl",
              "terminalAddress": "past:codex:0123456789abcdef01234567",
              "archivedAt": 1766200005000,
              "canReopen": true,
              "source": "past"
            },
            {
              "id": "arch-legacy",
              "title": "Legacy archive without source",
              "engine": "pi",
              "machine": null,
              "cwd": "/repo/vela",
              "terminalAddress": "t2",
              "archivedAt": 1766199999000,
              "canReopen": false
            }
          ],
          "pastChatsCount": 12
        }
        """#.data(using: .utf8)!

        let decoded = try decoder.decode(HerdrSnapshot.self, from: json)
        #expect(decoded.pastChatsCount == 12)
        #expect(decoded.archivedChats?.count == 3)
        #expect(decoded.archivedChats?[0].source == .archived)
        #expect(decoded.archivedChats?[1].source == .past)
        #expect(decoded.archivedChats?[2].source == nil)

        let reencoded = try encoder.encode(decoded)
        #expect(try decoder.decode(HerdrSnapshot.self, from: reencoded) == decoded)
    }

    @Test("Normalizes Herdr engine names identically to Desktop shared/herdr.ts")
    func normalizeHerdrEngines() {
        #expect(HerdrEngine.normalize("claude-code") == "claude")
        #expect(HerdrEngine.normalize("/opt/homebrew/bin/antigravity") == "agy")
        #expect(HerdrEngine.normalize("C:\\tools\\codex.exe") == "codex")
        #expect(HerdrEngine.normalize("-zsh") == "zsh")
        #expect(HerdrEngine.normalize("  PI.js ") == "pi")
        #expect(HerdrEngine.normalize("vela") == "vela")
        #expect(HerdrEngine.normalize("   ") == nil)
        #expect(HerdrEngine.machinePrefix(of: "remote-mac/t9x") == "remote-mac")
        #expect(HerdrEngine.machinePrefix(of: "t9x") == nil)
    }
}
