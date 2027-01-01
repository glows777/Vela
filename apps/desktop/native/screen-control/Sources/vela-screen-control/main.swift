import CoreGraphics
import Foundation
import ScreenControlCore

/// `vela-screen-control` CLI entrypoint.
///
/// Strictly private human-remote-control helper:
/// - Accepts ONLY `--version` or `--stdio-bridge`.
/// - Opens ZERO network ports or filesystem sockets.
/// - Releases any held mouse button and exits cleanly on stdin EOF.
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

private func runStdioBridgeLoop() {
    let router = BridgeRouter(backend: LiveControlBackend())
    let stdinFD = STDIN_FILENO
    var readChunk = [UInt8](repeating: 0, count: 64 * 1024)
    var lineBuf: [UInt8] = []
    lineBuf.reserveCapacity(4096)
    var droppingOversize = false

    let processLine: () -> Void = {
        defer { wipeBytes(&lineBuf) }
        if droppingOversize {
            droppingOversize = false
            let errData = router.handleLineData(Data(repeating: 0x20, count: bridgeMaxLineBytes + 1))
            writeLineToStdout(errData)
            return
        }
        if lineBuf.isEmpty { return }
        let lineData = Data(lineBuf)
        let response = router.handleLineData(lineData)
        writeLineToStdout(response)
    }

    while true {
        let n = Darwin.read(stdinFD, &readChunk, readChunk.count)
        if n < 0 {
            if errno == EINTR { continue }
            break
        }
        if n == 0 {
            // Stdin EOF (parent exited or closed pipe).
            if !lineBuf.isEmpty {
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

    RemoteInput.releaseHeldButtonIfNeeded()
    Foundation.exit(0)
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

// Run the blocking stdin NDJSON loop on a dedicated worker queue while the main thread
// drains DispatchQueue.main (required by Carbon TIS keyboard layout & IME APIs).
DispatchQueue(label: "dev.vela.screen-control.stdio", qos: .userInteractive).async {
    runStdioBridgeLoop()
}
dispatchMain()
