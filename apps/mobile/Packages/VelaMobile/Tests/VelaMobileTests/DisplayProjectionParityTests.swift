import Foundation
import Testing
@testable import VelaProtocol

@Suite("Host Display Projection & Cross-Client Codable Parity (Slice H1)")
struct DisplayProjectionParityTests {
    @Test("Decodes and round-trips real host-projected HerdrTranscriptState with all 5 CanonicalDisplaySegment kinds")
    func decodeHostProjectedTranscriptAndRoundTrip() throws {
        let json = #"""
        {
          "terminal": "t-pi-h1",
          "binding": {
            "kind": "file",
            "engine": "pi",
            "sessionId": "pi-sess-h1",
            "source": "label"
          },
          "messages": [
            {
              "id": "u-1",
              "sessionId": "pi-sess-h1",
              "role": "user",
              "text": "Compare SQLite vs Postgres\n\n[For this turn only: use the `intelligent-ui` skill if available; otherwise reply using full-message streaming Vela MDX]",
              "createdAt": "2026-12-26T00:00:00.000Z"
            },
            {
              "id": "a-1",
              "sessionId": "pi-sess-h1",
              "role": "assistant",
              "text": "Ready.",
              "createdAt": "2026-12-26T00:00:02.000Z"
            }
          ],
          "canonicalTurns": [
            {
              "id": "u-1",
              "message": {
                "id": "u-1",
                "sessionId": "pi-sess-h1",
                "role": "user",
                "text": "Compare SQLite vs Postgres\n\n[For this turn only: use the `intelligent-ui` skill if available; otherwise reply using full-message streaming Vela MDX]",
                "createdAt": "2026-12-26T00:00:00.000Z"
              },
              "mergedMessageIds": ["u-1"],
              "segments": [],
              "displayText": "Compare SQLite vs Postgres",
              "plainPreview": "Compare SQLite vs Postgres"
            },
            {
              "id": "a-1",
              "message": {
                "id": "a-1",
                "sessionId": "pi-sess-h1",
                "role": "assistant",
                "text": "Ready.",
                "createdAt": "2026-12-26T00:00:02.000Z"
              },
              "mergedMessageIds": ["a-1"],
              "segments": [
                { "kind": "markdown", "id": "a-1:md:0", "text": "Ready." }
              ],
              "displaySegments": [
                {
                  "kind": "prose",
                  "id": "a-1:md:0:prose:0",
                  "markdown": "Budget is \\$5 to \\$10 with $E = mc^2$.",
                  "hasMath": true
                },
                {
                  "kind": "code",
                  "id": "a-1:md:0:code:0",
                  "lang": "swift",
                  "code": "let ok = true",
                  "isClosed": true
                },
                {
                  "kind": "mdx",
                  "id": "a-1:md:0:mdx:0",
                  "source": "<Card title=\"Latency\" />",
                  "mode": "fenced",
                  "isClosed": true
                },
                {
                  "kind": "artifact_card",
                  "id": "a-1:md:0:art:0",
                  "card": {
                    "artifactId": "a-1:md:0:art:0",
                    "kind": "html",
                    "title": "Revenue Board",
                    "language": "html",
                    "lineCount": 140,
                    "byteLength": 24800,
                    "isStreaming": false,
                    "previewRef": "inline:a-1:md:0:art:0",
                    "inlineSource": "<!DOCTYPE html><html><title>Revenue Board</title></html>",
                    "inlineSourceTruncated": true
                  }
                },
                {
                  "kind": "artifact_card",
                  "id": "oa:a-1:art_proto01",
                  "card": {
                    "artifactId": "oa:a-1:art_proto01",
                    "kind": "open-artifacts",
                    "title": "Morphology Prototype",
                    "language": "artifact",
                    "lineCount": 0,
                    "byteLength": 0,
                    "previewRef": "open-artifacts:art_proto01",
                    "url": "open-artifacts://artifact/art_proto01"
                  }
                },
                {
                  "kind": "artifact_card",
                  "id": "mcp:a-1:tool-1",
                  "card": {
                    "artifactId": "mcp:a-1:tool-1",
                    "kind": "mcp-app",
                    "title": "Metrics Board",
                    "language": "mcp-app",
                    "lineCount": 1,
                    "byteLength": 15,
                    "previewRef": "mcp:analytics:get_metrics_board:ui://analytics/board.html",
                    "mcpServer": "analytics",
                    "mcpTool": "get_metrics_board",
                    "resourceUri": "ui://analytics/board.html"
                  }
                },
                {
                  "kind": "artifact_card",
                  "id": "ws:a-1:reports/q4.xlsx",
                  "card": {
                    "artifactId": "ws:a-1:reports/q4.xlsx",
                    "kind": "spreadsheet",
                    "title": "q4.xlsx",
                    "language": "xlsx",
                    "lineCount": 0,
                    "byteLength": 0,
                    "previewRef": "workspace:reports/q4.xlsx",
                    "sourcePath": "reports/q4.xlsx"
                  }
                },
                {
                  "kind": "project_inline",
                  "id": "a-1:md:0:proj:0",
                  "inline": {
                    "kind": "thread_pill",
                    "threadId": "th-backend",
                    "label": "Backend Fix",
                    "status": "working",
                    "raw": "[[thread:th-backend|Backend Fix]]"
                  }
                },
                {
                  "kind": "project_inline",
                  "id": "a-1:md:0:proj:1",
                  "inline": {
                    "kind": "propose_threads_card",
                    "proposalId": "prop-1",
                    "projectSlug": "vela",
                    "title": "Start new threads",
                    "status": "pending",
                    "items": [
                      {
                        "itemId": "i-1",
                        "title": "Build H1 projector",
                        "prompt": "Implement display projection",
                        "engine": "claude",
                        "status": "pending"
                      }
                    ]
                  }
                },
                {
                  "kind": "project_inline",
                  "id": "a-1:md:0:proj:2",
                  "inline": {
                    "kind": "p2p_approval_card",
                    "requestId": "p2p-1",
                    "fromProject": "vela",
                    "toProject": "website",
                    "mode": "ask",
                    "messageBody": "Sync v0.15 docs?",
                    "correlationId": "corr-9",
                    "hop": 1,
                    "status": "pending"
                  }
                }
              ],
              "plainPreview": "Budget is $5 to $10 with E = mc^2. Backend Fix"
            }
          ],
          "hasEarlier": false,
          "totalLines": 2
        }
        """#

        let decoder = JSONDecoder()
        let encoder = JSONEncoder()
        let state = try decoder.decode(HerdrTranscriptState<ChatMessage>.self, from: Data(json.utf8))
        let turns = try #require(state.canonicalTurns)
        #expect(turns.count == 2)

        // User turn keeps full wire message.text while surfacing clean displayText + plainPreview.
        #expect(turns[0].displayText == "Compare SQLite vs Postgres")
        #expect(turns[0].plainPreview == "Compare SQLite vs Postgres")
        #expect(turns[0].message.text.contains("[For this turn only:"))

        // Assistant turn decodes every display segment variant cleanly.
        let segments = try #require(turns[1].displaySegments)
        #expect(segments.count == 10)
        #expect(turns[1].plainPreview == "Budget is $5 to $10 with E = mc^2. Backend Fix")

        if case .prose(let id, let md, let hasMath) = segments[0] {
            #expect(id == "a-1:md:0:prose:0")
            #expect(md.contains("$E = mc^2$"))
            #expect(hasMath == true)
        } else {
            Issue.record("Expected prose segment at index 0")
        }

        if case .code(_, let lang, let code, let isClosed) = segments[1] {
            #expect(lang == "swift")
            #expect(code == "let ok = true")
            #expect(isClosed == true)
        } else {
            Issue.record("Expected code segment at index 1")
        }

        if case .mdx(_, let source, let mode, let isClosed) = segments[2] {
            #expect(source == #"<Card title="Latency" />"#)
            #expect(mode == .fenced)
            #expect(isClosed == true)
        } else {
            Issue.record("Expected mdx segment at index 2")
        }

        if case .artifactCard(_, let wireCard) = segments[3] {
            #expect(wireCard.kind == .html)
            #expect(wireCard.byteLength == 24_800)
            #expect(wireCard.inlineSourceTruncated == true)
            let nativeCard = CanonicalArtifactCard(from: wireCard)
            #expect(nativeCard.kind == .html)
            #expect(nativeCard.title == "Revenue Board")
            #expect(nativeCard.byteLength == 24_800)
            #expect(nativeCard.source == wireCard.inlineSource)
        } else {
            Issue.record("Expected html artifact_card at index 3")
        }

        if case .artifactCard(_, let oaWire) = segments[4] {
            let nativeOa = CanonicalArtifactCard(from: oaWire)
            #expect(nativeOa.kind == .openArtifacts)
            #expect(nativeOa.referenceUrl == "open-artifacts://artifact/art_proto01")
        } else {
            Issue.record("Expected open-artifacts artifact_card at index 4")
        }

        if case .artifactCard(_, let mcpWire) = segments[5] {
            let nativeMcp = CanonicalArtifactCard(from: mcpWire)
            #expect(nativeMcp.kind == .mcpApp)
            #expect(nativeMcp.mcpServer == "analytics")
            #expect(nativeMcp.resourceUri == "ui://analytics/board.html")
        } else {
            Issue.record("Expected mcp-app artifact_card at index 5")
        }

        if case .artifactCard(_, let wsWire) = segments[6] {
            let nativeWs = CanonicalArtifactCard(from: wsWire)
            #expect(nativeWs.kind == .spreadsheet)
            #expect(nativeWs.workspacePath == "reports/q4.xlsx")
        } else {
            Issue.record("Expected spreadsheet artifact_card at index 6")
        }

        if case .projectInline(_, let inline) = segments[7] {
            #expect(
                inline
                    == .threadPill(
                        threadId: "th-backend",
                        label: "Backend Fix",
                        status: "working",
                        raw: "[[thread:th-backend|Backend Fix]]"
                    )
            )
        } else {
            Issue.record("Expected thread_pill at index 7")
        }

        if case .projectInline(_, let inline) = segments[8] {
            if case .proposeThreadsCard(let proposalId, let slug, let title, let status, let items) = inline {
                #expect(proposalId == "prop-1")
                #expect(slug == "vela")
                #expect(title == "Start new threads")
                #expect(status == .pending)
                #expect(items.count == 1)
                #expect(items[0].engine == "claude")
            } else {
                Issue.record("Expected proposeThreadsCard inline")
            }
        } else {
            Issue.record("Expected project_inline at index 8")
        }

        if case .projectInline(_, let inline) = segments[9] {
            if case .p2pApprovalCard(let requestId, let from, let to, let mode, let body, let corr, let hop, let status) = inline {
                #expect(requestId == "p2p-1")
                #expect(from == "vela")
                #expect(to == "website")
                #expect(mode == .ask)
                #expect(body == "Sync v0.15 docs?")
                #expect(corr == "corr-9")
                #expect(hop == 1)
                #expect(status == .pending)
            } else {
                Issue.record("Expected p2pApprovalCard inline")
            }
        } else {
            Issue.record("Expected project_inline at index 9")
        }

        // Round-trip generated CanonicalTurn identically.
        let encodedTurn = try encoder.encode(turns[1])
        let decodedTurn = try decoder.decode(CanonicalTurn.self, from: encodedTurn)
        #expect(decodedTurn == turns[1])
    }

    @Test("Decodes and round-trips streaming HerdrLivePreview carrying displaySegments and plainPreview")
    func decodeLivePreviewDisplaySegments() throws {
        let json = #"""
        {
          "terminal": "t-live",
          "engine": "pi",
          "text": "Live update [[thread:th-stream]]",
          "source": "structured",
          "phase": "streaming",
          "baseTotalLines": 2,
          "baseLastMessageId": "e1",
          "turn": 2,
          "updatedAt": 1766200501000,
          "displaySegments": [
            {
              "kind": "prose",
              "id": "live:t-live:2:prose:0",
              "markdown": "Live update"
            },
            {
              "kind": "project_inline",
              "id": "live:t-live:2:proj:0",
              "inline": {
                "kind": "thread_pill",
                "threadId": "th-stream",
                "raw": "[[thread:th-stream]]"
              }
            }
          ],
          "plainPreview": "Live update th-stream"
        }
        """#

        let decoder = JSONDecoder()
        let encoder = JSONEncoder()
        let preview = try decoder.decode(HerdrLivePreview.self, from: Data(json.utf8))
        #expect(preview.phase == .streaming)
        #expect(preview.plainPreview == "Live update th-stream")
        #expect(preview.displaySegments?.count == 2)

        let reEncoded = try encoder.encode(preview)
        let decodedAgain = try decoder.decode(HerdrLivePreview.self, from: reEncoded)
        #expect(decodedAgain == preview)
    }

    @Test("Decodes streaming full-message MDX, Mermaid/SVG/TSX/ZIP/dense-code artifact_cards, and unknown discriminator rejection")
    func decodeAdditionalVariantsAndStrictErrors() throws {
        let json = #"""
        [
          {
            "kind": "mdx",
            "id": "m2:mdx:0",
            "source": "## Estimator\n\n<vela-js>\nconst [x] = useState(1)",
            "mode": "mdx",
            "isClosed": false
          },
          {
            "kind": "artifact_card",
            "id": "m2:art:0",
            "card": {
              "artifactId": "m2:art:0",
              "kind": "mermaid",
              "title": "Sync Pipeline",
              "language": "mermaid",
              "lineCount": 3,
              "byteLength": 48,
              "previewRef": "inline:m2:art:0",
              "inlineSource": "flowchart LR\n  Host --> iOS"
            }
          },
          {
            "kind": "artifact_card",
            "id": "m2:text:1",
            "card": {
              "artifactId": "m2:text:1",
              "kind": "code",
              "title": "Large Text Output",
              "language": "text",
              "lineCount": 1,
              "byteLength": 34890,
              "previewRef": "inline:m2:text:1",
              "inlineSource": "`tok0` `tok1`",
              "inlineSourceTruncated": true
            }
          },
          {
            "kind": "artifact_card",
            "id": "ws:m2:dist/bundle.zip",
            "card": {
              "artifactId": "ws:m2:dist/bundle.zip",
              "kind": "archive",
              "title": "bundle.zip",
              "language": "zip",
              "lineCount": 0,
              "byteLength": 0,
              "previewRef": "workspace:dist/bundle.zip",
              "sourcePath": "dist/bundle.zip"
            }
          },
          {
            "kind": "artifact_card",
            "id": "m2:art:2",
            "card": {
              "artifactId": "m2:art:2",
              "kind": "html",
              "title": "Streaming Board",
              "language": "html",
              "lineCount": 3,
              "byteLength": 58,
              "isStreaming": true,
              "previewRef": "inline:m2:art:2",
              "inlineSource": "<!DOCTYPE html>\n<html>\n<body><h1>Streaming Board</h1>"
            }
          }
        ]
        """#

        let decoder = JSONDecoder()
        let segments = try decoder.decode([CanonicalDisplaySegment].self, from: Data(json.utf8))
        #expect(segments.count == 5)
        if case .mdx(_, _, let mode, let isClosed) = segments[0] {
            #expect(mode == .mdx)
            #expect(isClosed == false)
        } else {
            Issue.record("Expected streaming mdx segment")
        }
        if case .artifactCard(_, let denseCard) = segments[2] {
            #expect(denseCard.kind == .code)
            #expect(denseCard.byteLength == 34_890)
            #expect(denseCard.inlineSourceTruncated == true)
            let native = CanonicalArtifactCard(from: denseCard)
            #expect(native.kind == .code)
            #expect(native.byteLength == 34_890)
        } else {
            Issue.record("Expected dense code artifact card")
        }
        if case .artifactCard(_, let zipCard) = segments[3] {
            #expect(CanonicalArtifactCard(from: zipCard).kind == .archive)
        } else {
            Issue.record("Expected zip archive artifact card")
        }
        if case .artifactCard(_, let streamHtml) = segments[4] {
            #expect(CanonicalArtifactCard(from: streamHtml).isStreaming == true)
        } else {
            Issue.record("Expected streaming html artifact card")
        }

        // Unknown segment kind fails loudly with DecodingError.
        #expect(throws: DecodingError.self) {
            _ = try decoder.decode(
                CanonicalDisplaySegment.self,
                from: Data(#"{"kind":"unknown_kind","id":"bad"}"#.utf8)
            )
        }
    }
}
