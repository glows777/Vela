import Foundation

/// Parsed inbound text frame from the Host Bridge `/v1/ws` stream.
public enum BridgeInboundMessage: Sendable {
    case responseOK(id: String, data: Data)
    case responseError(id: String, error: BridgeErrorPayload)
    case event(BridgePushEvent)
    case ping
    case pong
}

/// Pure single-pass parser for Host Bridge JSON text envelopes (isolated for direct unit testing).
///
/// Decodes `ping`, `pong`, `event`, `res` error frames, and live `BridgeClient` typed RPC responses
/// in a single `JSONDecoder` pass (eliminating redundant `TypeProbe`/`EventProbe`/`ResponseProbe`
/// full-buffer passes and `JSONSerialization` re-encoding).
public enum BridgeWireParser {
    internal static let nullJSONData = Data("null".utf8)

    internal enum EnvelopeKey: String, CodingKey {
        case type, id, ok, error, event, streamId, data
    }

    internal enum ParsedInbound: Sendable {
        case message(BridgeInboundMessage)
        case handledResponse(id: String, result: Result<any Sendable, Error>?)
    }

    internal typealias ResponseDataDecoder =
        @Sendable (KeyedDecodingContainer<EnvelopeKey>) -> Result<any Sendable, Error>

    private struct ResponseDecoderBox: Sendable {
        let decoders: [String: ResponseDataDecoder]
    }

    private static let responseDecoderKey = CodingUserInfoKey(
        rawValue: "si.velab.Vela.BridgeWireParser.directResponseDecoder"
    )!

    private enum SinglePassEnvelope: Decodable {
        case ping
        case pong
        case responseOKNeedsSlice(id: String)
        case responseOKHandled(id: String, result: Result<any Sendable, Error>?)
        case responseError(id: String, error: BridgeErrorPayload)
        case event(BridgePushEvent)

        init(from decoder: Decoder) throws {
            let container: KeyedDecodingContainer<EnvelopeKey>
            do {
                container = try decoder.container(keyedBy: EnvelopeKey.self)
            } catch {
                throw BridgeClientError.invalidEnvelope("Wire frame must be a JSON object.")
            }

            let type: String
            do {
                type = try container.decode(String.self, forKey: .type)
            } catch {
                throw BridgeClientError.invalidEnvelope("Missing or invalid 'type' field: \(error.localizedDescription)")
            }

            switch type {
            case "ping":
                self = .ping
            case "pong":
                self = .pong
            case "res":
                let id: String
                do {
                    id = try container.decode(String.self, forKey: .id)
                } catch {
                    throw BridgeClientError.invalidEnvelope("Response frame is missing a valid 'id' field.")
                }
                let ok: Bool
                do {
                    ok = try container.decode(Bool.self, forKey: .ok)
                } catch {
                    throw BridgeClientError.invalidEnvelope("Response frame is missing a valid 'ok' field.")
                }
                if ok {
                    if let box = decoder.userInfo[BridgeWireParser.responseDecoderKey] as? ResponseDecoderBox {
                        let outcome = box.decoders[id]?(container)
                        self = .responseOKHandled(id: id, result: outcome)
                    } else {
                        self = .responseOKNeedsSlice(id: id)
                    }
                } else {
                    let errorPayload = try container.decodeIfPresent(BridgeErrorPayload.self, forKey: .error)
                        ?? BridgeErrorPayload(code: "unknown", message: "Request failed.")
                    self = .responseError(id: id, error: errorPayload)
                }
            case "event":
                let eventName: String
                do {
                    eventName = try container.decode(String.self, forKey: .event)
                } catch {
                    throw BridgeClientError.invalidEnvelope("Event frame is missing a valid 'event' field.")
                }
                guard container.contains(.data) else {
                    throw BridgeClientError.invalidEnvelope("Event '\(eventName)' is missing a 'data' payload.")
                }
                switch eventName {
                case "snapshot":
                    self = .event(.snapshot(try container.decode(HerdrSnapshot.self, forKey: .data)))
                case "transcript":
                    self = .event(.transcript(try container.decode(HerdrTranscriptState<ChatMessage>.self, forKey: .data)))
                case "livePreview":
                    self = .event(.livePreview(try container.decode(HerdrLivePreview.self, forKey: .data)))
                case "replySuggestions":
                    self = .event(.replySuggestions(try container.decode(HerdrReplySuggestionsState.self, forKey: .data)))
                case "stepSummary":
                    self = .event(.stepSummary(try container.decode(HerdrStepSummaryUpdate.self, forKey: .data)))
                case "skillSuggestion":
                    self = .event(.skillSuggestion(try container.decode(SkillSuggestionUpdate.self, forKey: .data)))
                case "interaction":
                    self = .event(.interaction(try container.decode(HerdrInteractionState.self, forKey: .data)))
                case "attach":
                    guard let streamId = try container.decodeIfPresent(String.self, forKey: .streamId),
                        !streamId.isEmpty
                    else {
                        throw BridgeClientError.invalidEnvelope("Attach event is missing streamId.")
                    }
                    self = .event(.attachEvent(streamId: streamId, event: try container.decode(HerdrAttachEvent.self, forKey: .data)))
                case "project":
                    self = .event(.project(try container.decode(ProjectBridgeEvent.self, forKey: .data)))
                default:
                    throw BridgeClientError.invalidEnvelope("Unknown server push event '\(eventName)'.")
                }
            default:
                throw BridgeClientError.invalidEnvelope("Unknown server frame type '\(type)'.")
            }
        }
    }

    private struct ResponseIDProbe: Decodable {
        let type: String
        let id: String
    }

    public static func parseServerText(_ text: String) throws -> BridgeInboundMessage {
        try parseServerData(Data(text.utf8))
    }

    public static func parseServerData(_ rawData: Data) throws -> BridgeInboundMessage {
        switch try parseServerData(rawData, decoder: JSONDecoder(), responseDecoders: nil) {
        case .message(let message):
            return message
        case .handledResponse(let id, _):
            return .responseOK(id: id, data: extractResponseDataSlice(from: rawData))
        }
    }

    internal static func parseServerData(
        _ rawData: Data,
        decoder: JSONDecoder,
        responseDecoders: [String: ResponseDataDecoder]?
    ) throws -> ParsedInbound {
        if let responseDecoders {
            decoder.userInfo[responseDecoderKey] = ResponseDecoderBox(decoders: responseDecoders)
        }
        defer {
            if responseDecoders != nil {
                decoder.userInfo.removeValue(forKey: responseDecoderKey)
            }
        }

        let envelope: SinglePassEnvelope
        do {
            envelope = try decoder.decode(SinglePassEnvelope.self, from: rawData)
        } catch let error as BridgeClientError {
            throw error
        } catch let error as DecodingError {
            if isRootSyntaxOrContainerError(error) {
                throw BridgeClientError.invalidEnvelope(error.localizedDescription)
            }
            throw error
        }

        switch envelope {
        case .ping:
            return .message(.ping)
        case .pong:
            return .message(.pong)
        case .responseOKHandled(let id, let result):
            return .handledResponse(id: id, result: result)
        case .responseOKNeedsSlice(let id):
            return .message(.responseOK(id: id, data: extractResponseDataSlice(from: rawData)))
        case .responseError(let id, let error):
            return .message(.responseError(id: id, error: error))
        case .event(let event):
            return .message(.event(event))
        }
    }

    /// Best-effort extraction of `"id"` from a malformed `"res"` frame so pending RPCs fail immediately.
    public static func extractResponseID(from rawData: Data) -> String? {
        guard let probe = try? JSONDecoder().decode(ResponseIDProbe.self, from: rawData),
            probe.type == "res",
            !probe.id.isEmpty
        else {
            return nil
        }
        return probe.id
    }

    private struct RequestEnvelope<P: Encodable>: Encodable {
        let type = "req"
        let id: String
        let scope: BridgeRequestScope
        let payload: P
    }

    private struct AttachControlEnvelope: Encodable {
        let type = "attachControl"
        let payload: HerdrAttachControl
    }

    public static func encodeRequest<Payload: Encodable>(
        id: String,
        scope: BridgeRequestScope,
        payload: Payload
    ) throws -> String {
        let encoded = try JSONEncoder().encode(RequestEnvelope(id: id, scope: scope, payload: payload))
        guard let text = String(data: encoded, encoding: .utf8) else {
            throw BridgeClientError.invalidEnvelope("Failed to encode request as UTF-8.")
        }
        return text
    }

    public static func encodeAttachControl(_ control: HerdrAttachControl) throws -> String {
        let encoded = try JSONEncoder().encode(AttachControlEnvelope(payload: control))
        guard let text = String(data: encoded, encoding: .utf8) else {
            throw BridgeClientError.invalidEnvelope("Failed to encode attachControl as UTF-8.")
        }
        return text
    }

    /// Computes exponential backoff delay (1s, 2s, 4s, 8s, 15s, 30s max).
    public static func reconnectDelay(attempt: Int) -> Double {
        let schedule: [Double] = [1, 2, 4, 8, 15, 30]
        let clampedIndex = max(0, min(attempt - 1, schedule.count - 1))
        return schedule[clampedIndex]
    }

    private static func isRootSyntaxOrContainerError(_ error: DecodingError) -> Bool {
        switch error {
        case .dataCorrupted(let ctx), .typeMismatch(_, let ctx),
             .valueNotFound(_, let ctx), .keyNotFound(_, let ctx):
            return ctx.codingPath.isEmpty
        @unknown default:
            return false
        }
    }

    /// Zero-serialization UTF-8 byte slicer extracting the top-level `"data"` value from an
    /// already-validated JSON object frame (returns `"null"` when `"data"` is omitted or `null`).
    private static func extractResponseDataSlice(from rawData: Data) -> Data {
        rawData.withUnsafeBytes { rawBuffer in
            let bytes = rawBuffer.bindMemory(to: UInt8.self)
            let count = bytes.count
            var i = 0
            @inline(__always) func skipWS() {
                while i < count && (bytes[i] == 0x20 || bytes[i] == 0x09 || bytes[i] == 0x0A || bytes[i] == 0x0D) {
                    i += 1
                }
            }
            @inline(__always) func skipStr() {
                i += 1
                while i < count {
                    let b = bytes[i]
                    if b == 0x22 { i += 1; return }
                    i += (b == 0x5C) ? 2 : 1
                }
            }
            func skipVal() {
                guard i < count else { return }
                let first = bytes[i]
                if first == 0x22 { skipStr(); return }
                if first == 0x7B || first == 0x5B {
                    var depth = 1
                    i += 1
                    while i < count && depth > 0 {
                        let b = bytes[i]
                        if b == 0x22 { skipStr() }
                        else if b == 0x7B || b == 0x5B { depth += 1; i += 1 }
                        else if b == 0x7D || b == 0x5D { depth -= 1; i += 1 }
                        else { i += 1 }
                    }
                    return
                }
                while i < count {
                    let b = bytes[i]
                    if b == 0x2C || b == 0x7D || b == 0x5D || b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D {
                        return
                    }
                    i += 1
                }
            }

            skipWS()
            guard i < count, bytes[i] == 0x7B else { return nullJSONData }
            i += 1
            var foundRange: Range<Int>?
            while i < count {
                skipWS()
                guard i < count, bytes[i] == 0x22 else { break }
                let keyStart = i
                skipStr()
                let keyEnd = i
                skipWS()
                guard i < count, bytes[i] == 0x3A else { break }
                i += 1
                skipWS()
                let valStart = i
                skipVal()
                let valEnd = i

                let isDataKey: Bool = {
                    let len = (keyEnd - 1) - (keyStart + 1)
                    if len == 4,
                        bytes[keyStart + 1] == 0x64, bytes[keyStart + 2] == 0x61,
                        bytes[keyStart + 3] == 0x74, bytes[keyStart + 4] == 0x61
                    {
                        return true
                    }
                    if bytes[(keyStart + 1)..<(keyEnd - 1)].contains(0x5C),
                        let decoded = try? JSONDecoder().decode(
                            String.self,
                            from: Data(rawData[(rawData.startIndex + keyStart)..<(rawData.startIndex + keyEnd)])
                        )
                    {
                        return decoded == "data"
                    }
                    return false
                }()

                if isDataKey {
                    let isNull = (valEnd - valStart == 4)
                        && bytes[valStart] == 0x6E && bytes[valStart + 1] == 0x75
                        && bytes[valStart + 2] == 0x6C && bytes[valStart + 3] == 0x6C
                    foundRange = isNull ? nil : (valStart..<valEnd)
                }

                skipWS()
                if i < count, bytes[i] == 0x2C { i += 1 } else { break }
            }

            guard let range = foundRange else { return nullJSONData }
            let base = rawData.startIndex
            return Data(rawData[(base + range.lowerBound)..<(base + range.upperBound)])
        }
    }
}
