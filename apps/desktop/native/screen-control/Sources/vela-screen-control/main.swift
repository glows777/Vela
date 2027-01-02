import AppKit
import CoreGraphics
import Foundation
import ScreenControlCore

/// `vela-screen-control` CLI entrypoint.
///
/// Strictly private human-remote-control helper:
/// - Accepts ONLY `--version` or `--stdio-bridge`.
/// - Opens ZERO network ports or filesystem sockets.
/// - Runs a headless `.prohibited` AppKit main run loop (no Dock icon, no focus steal)
///   so `CFRunLoopGetMain()` pumps Carbon TSM input-source notifications and `NSWorkspace`.
/// - Releases any held mouse button and exits cleanly on stdin EOF, SIGTERM, or SIGINT.
private func writeUsageAndExit() -> Never {
    let msg = "Usage: vela-screen-control (--version | --stdio-bridge)\n"
    FileHandle.standardError.write(Data(msg.utf8))
    Foundation.exit(2)
}

private func printVersionAndExit() -> Never {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    guard let data = try? encoder.encode(VersionMetadata()) else {
        Foundation.exit(1)
    }
    var out = data
    out.append(0x0A)
    FileHandle.standardOutput.write(out)
    Foundation.exit(0)
}

private func writeLineToStdout(_ line: Data) {
    var payload = line
    payload.append(0x0A)
    payload.withUnsafeBytes { rawBuf in
        guard let base = rawBuf.baseAddress else { return }
        var written = 0
        while written < payload.count {
            let n = Darwin.write(STDOUT_FILENO, base.advanced(by: written), payload.count - written)
            if n <= 0 {
                if errno == EINTR { continue }
                return
            }
            written += n
        }
    }
}

private func wipeBytes(_ buffer: inout [UInt8]) {
    for i in buffer.indices {
        buffer[i] = 0
    }
    buffer.removeAll(keepingCapacity: true)
}

private func shutdownCleanly() -> Never {
    RemoteInput.releaseHeldButtonIfNeeded()
    Foundation.exit(0)
}

private func runStdioBridgeLoop() {
    let router = BridgeRouter(backend: LiveControlBackend())
    let stdinFD = STDIN_FILENO
    var readChunk = [UInt8](repeating: 0, count: 64 * 1024)
    var lineBuf: [UInt8] = []
    lineBuf.reserveCapacity(4096)
    var droppingOversize = false

    let processLine: () -> Void = {
        autoreleasepool {
            defer { wipeBytes(&lineBuf) }
            if droppingOversize {
                droppingOversize = false
                writeLineToStdout(BridgeRouter.oversizeErrorResponseData)
                return
            }
            if lineBuf.isEmpty { return }
            let lineData = Data(lineBuf)
            let response = router.handleLineData(lineData)
            writeLineToStdout(response)
        }
    }

    while true {
        let n = Darwin.read(stdinFD, &readChunk, readChunk.count)
        if n < 0 {
            if errno == EINTR { continue }
            break
        }
        if n == 0 {
            // Stdin EOF (parent exited or closed pipe).
            if !lineBuf.isEmpty || droppingOversize {
                processLine()
            }
            break
        }

        for i in 0..<n {
            let byte = readChunk[i]
            readChunk[i] = 0 // Scrub raw read chunk immediately.
            if byte == 0x0A { // '\n'
                processLine()
            } else if byte == 0x0D { // '\r'
                continue
            } else if !droppingOversize {
                if lineBuf.count < bridgeMaxLineBytes {
                    lineBuf.append(byte)
                } else {
                    wipeBytes(&lineBuf)
                    droppingOversize = true
                }
            }
        }
    }

    shutdownCleanly()
}

let args = Array(CommandLine.arguments.dropFirst())
if args == ["--version"] {
    printVersionAndExit()
}
guard args == ["--stdio-bridge"] else {
    writeUsageAndExit()
}

// Initialize SkyLight/WindowServer connection before any CoreGraphics calls (Slice 0 guardrail #1).
_ = CGMainDisplayID()

// Ignore SIGPIPE so a closed parent pipe exits cleanly via stdin EOF instead of crashing.
signal(SIGPIPE, SIG_IGN)

// Catch SIGTERM and SIGINT so any held mouse button is released before terminating.
signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)
let signalQueue = DispatchQueue(label: "dev.vela.screen-control.signals")
let termSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: signalQueue)
termSource.setEventHandler { shutdownCleanly() }
termSource.resume()
let intSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: signalQueue)
intSource.setEventHandler { shutdownCleanly() }
intSource.resume()

// Headless AppKit main loop (zero Dock icon, zero focus steal) pumps CFRunLoopGetMain()
// so Carbon TSM input-method updates and NSWorkspace state stay fresh on macOS 26+.
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

DispatchQueue(label: "dev.vela.screen-control.stdio", qos: .userInteractive).async {
    runStdioBridgeLoop()
}

app.run()
