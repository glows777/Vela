import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Slice 4 (G13 2A): Unified Follow-Up & Native TUI Waiting Queue RPCs, Warning & Draft Restoration")
struct HerdrNativeQueueTests {
    @Test("Encodes follow-up & native TUI queue RPCs and decodes native/editable/canSendNow summaries + taken warning")
    func queueRpcAndHelpers() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        func encodeDict(_ req: HerdrScopeRequest) throws -> [String: Any] {
            let data = try encoder.encode(req)
            return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }

        let enqueue = try encodeDict(
            .enqueueMessage(input: HerdrEnqueueMessageInput(terminal: "t-1", text: "Run lint"))
        )
        #expect(enqueue["method"] as? String == "enqueueMessage")
        #expect((enqueue["input"] as? [String: Any])?["text"] as? String == "Run lint")

        let steer = try encodeDict(
            .steerMessage(input: HerdrSteerMessageInput(terminal: "t-1", text: "Stop and check"))
        )
        #expect(steer["method"] as? String == "steerMessage")

        let sendNow = try encodeDict(
            .sendQueuedNow(input: HerdrSendQueuedNowInput(terminal: "t-1", id: "native:0"))
        )
        #expect(sendNow["method"] as? String == "sendQueuedNow")
        #expect((sendNow["input"] as? [String: Any])?["id"] as? String == "native:0")

        let take = try encodeDict(
            .takeQueuedMessage(input: HerdrQueueItemInput(terminal: "t-1", id: "native:0"))
        )
        #expect(take["method"] as? String == "takeQueuedMessage")
        #expect((take["input"] as? [String: Any])?["id"] as? String == "native:0")

        let remove = try encodeDict(
            .removeQueuedMessage(input: HerdrQueueItemInput(terminal: "t-1", id: "hq-1"))
        )
        #expect(remove["method"] as? String == "removeQueuedMessage")

        let clear = try encodeDict(.clearQueue(terminal: "t-1"))
        #expect(clear["method"] as? String == "clearQueue")
        #expect(clear["terminal"] as? String == "t-1")

        let wireJson = """
        {
          "items": [
            {
              "id": "native:0",
              "text": "Fix flaky test",
              "createdAt": 1766300000000,
              "attachments": [{ "name": "screen.png", "isImage": true, "size": 512 }],
              "native": true,
              "editable": false,
              "canSendNow": false
            },
            {
              "id": "hq-1",
              "text": "App queued follow-up",
              "createdAt": 1766300001000,
              "attachments": []
            }
          ],
          "paused": false
        }
        """.data(using: .utf8)!
        let decoded = try decoder.decode(HerdrTerminalQueueState.self, from: wireJson)
        #expect(decoded.items.count == 2)
        #expect(decoded.items[0].native == true)
        #expect(decoded.items[0].editable == false)
        #expect(decoded.items[0].canSendNow == false)
        #expect(!HerdrQueueHelpers.canSendItemNow(decoded.items[0], isBlocked: false, isWorking: true, isBusy: false))
        #expect(!HerdrQueueHelpers.canEditItem(decoded.items[0], isBlocked: false, isBusy: false))
        #expect(HerdrQueueHelpers.canSendItemNow(decoded.items[1], isBlocked: false, isWorking: true, isBusy: false))
        #expect(HerdrQueueHelpers.canEditItem(decoded.items[1], isBlocked: true, isBusy: false))
        #expect(HerdrQueueHelpers.appItemCount(in: decoded) == 1)
        #expect(!HerdrQueueHelpers.shouldShowClear(in: decoded))

        // Draft + attachment prepend restoration keeps current composer draft below recalled item.
        #expect(HerdrQueueHelpers.restoreDraft(taken: "First prompt", current: "") == "First prompt")
        #expect(
            HerdrQueueHelpers.restoreDraft(taken: "First prompt", current: "Unfinished draft")
                == "First prompt\nUnfinished draft"
        )
        let sampleBytes = Data([0x89, 0x50, 0x4E, 0x47])
        let restoredAtts = HerdrQueueHelpers.decodeRestoredAttachments([
            HerdrQueueAttachmentInput(
                name: "../shot.png",
                mimeType: "image/png",
                isImage: true,
                size: sampleBytes.count,
                dataBase64: sampleBytes.base64EncodedString()
            )
        ])
        #expect(restoredAtts.count == 1)
        #expect(restoredAtts[0].name == "shot.png")
        #expect(restoredAtts[0].data == sampleBytes)

        let takenJson = """
        {
          "id": "claude-queued-1",
          "text": "Recalled prompt",
          "createdAt": 1766300002000,
          "attachments": [],
          "warning": "A background note withdrawn with your message could not be re-sent yet; Vela will retry it automatically."
        }
        """.data(using: .utf8)!
        let decodedTaken = try decoder.decode(HerdrTakenQueuedItem.self, from: takenJson)
        #expect(decodedTaken.text == "Recalled prompt")
        #expect(decodedTaken.warning?.contains("retry") == true)
    }
}
