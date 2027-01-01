import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("ConversationChrome Policy & Primitives")
struct ConversationChromeTests {

    @Test("ConversationChromePolicy formats elapsed milliseconds cleanly")
    func formatElapsed() {
        #expect(ConversationChromePolicy.formatElapsed(-500) == "0s")
        #expect(ConversationChromePolicy.formatElapsed(0) == "0s")
        #expect(ConversationChromePolicy.formatElapsed(999) == "0s")
        #expect(ConversationChromePolicy.formatElapsed(45_000) == "45s")
        #expect(ConversationChromePolicy.formatElapsed(60_000) == "1m")
        #expect(ConversationChromePolicy.formatElapsed(125_000) == "2m 5s")
    }

    @Test("ConversationChromePolicy classifies image filenames and builds queue attachment payloads")
    func queueAttachmentPayloads() {
        #expect(ConversationChromePolicy.makeQueueAttachmentInputs(from: []) == nil)
        #expect(ConversationChromePolicy.isImageFilename("photo.JPG") == true)
        #expect(ConversationChromePolicy.isImageFilename("shot.heic") == true)
        #expect(ConversationChromePolicy.isImageFilename("report.pdf") == false)

        let jpgBytes = Data([0xFF, 0xD8, 0xFF])
        let txtBytes = Data("hello".utf8)
        let inputs = ConversationChromePolicy.makeQueueAttachmentInputs(from: [
            PendingAttachmentDescriptor(name: "photo.jpg", data: jpgBytes),
            PendingAttachmentDescriptor(name: "notes.txt", data: txtBytes),
        ])

        #expect(inputs?.count == 2)
        #expect(inputs?[0].name == "photo.jpg")
        #expect(inputs?[0].isImage == true)
        #expect(inputs?[0].mimeType == "image/jpeg")
        #expect(inputs?[0].size == 3)
        #expect(inputs?[0].dataBase64 == jpgBytes.base64EncodedString())

        #expect(inputs?[1].name == "notes.txt")
        #expect(inputs?[1].isImage == false)
        #expect(inputs?[1].mimeType == nil)
        #expect(inputs?[1].size == 5)
        #expect(inputs?[1].dataBase64 == txtBytes.base64EncodedString())
    }

    @Test("ConversationChromePolicy resolves composer Interrupt, Steer+Send, and Send modes")
    func composerActionMode() {
        #expect(
            ConversationChromePolicy.resolveComposerActionMode(
                isWorking: true,
                draft: "   \n",
                attachmentCount: 0,
                supportsSteer: true
            ) == .interrupt
        )
        #expect(
            ConversationChromePolicy.resolveComposerActionMode(
                isWorking: true,
                draft: "follow up",
                attachmentCount: 0,
                supportsSteer: true
            ) == .steerAndSend
        )
        #expect(
            ConversationChromePolicy.resolveComposerActionMode(
                isWorking: true,
                draft: "",
                attachmentCount: 1,
                supportsSteer: true
            ) == .steerAndSend
        )
        #expect(
            ConversationChromePolicy.resolveComposerActionMode(
                isWorking: true,
                draft: "queue only",
                attachmentCount: 0,
                supportsSteer: false
            ) == .send
        )
        #expect(
            ConversationChromePolicy.resolveComposerActionMode(
                isWorking: false,
                draft: "hello",
                attachmentCount: 0,
                supportsSteer: true
            ) == .send
        )
    }

    @Test("ConversationChromePolicy prioritizes active status, turn error, snooze, and disconnected over terminal errors")
    func bannerPriorityFlags() {
        let activeFlags = ConversationChromePolicy.resolveBannerFlags(
            hasActivePhase: true,
            hasTurnError: true,
            hasTerminalError: true,
            isSnoozed: false,
            isDisconnected: false
        )
        #expect(activeFlags.showActiveStatus == true)
        #expect(activeFlags.showTurnError == false)
        #expect(activeFlags.showTerminalError == false)

        let turnErrFlags = ConversationChromePolicy.resolveBannerFlags(
            hasActivePhase: false,
            hasTurnError: true,
            hasTerminalError: true,
            isSnoozed: false,
            isDisconnected: false
        )
        #expect(turnErrFlags.showTurnError == true)
        #expect(turnErrFlags.showTerminalError == false)

        let snoozedFlags = ConversationChromePolicy.resolveBannerFlags(
            hasActivePhase: false,
            hasTurnError: false,
            hasTerminalError: true,
            isSnoozed: true,
            isDisconnected: false
        )
        #expect(snoozedFlags.showTerminalError == false)
        #expect(snoozedFlags.showSnooze == true)

        let disconnectedFlags = ConversationChromePolicy.resolveBannerFlags(
            hasActivePhase: false,
            hasTurnError: false,
            hasTerminalError: true,
            isSnoozed: false,
            isDisconnected: true
        )
        #expect(disconnectedFlags.showTerminalError == false)
        #expect(disconnectedFlags.showDisconnected == true)

        let termErrFlags = ConversationChromePolicy.resolveBannerFlags(
            hasActivePhase: false,
            hasTurnError: false,
            hasTerminalError: true,
            isSnoozed: false,
            isDisconnected: false
        )
        #expect(termErrFlags.showTerminalError == true)
    }
}
