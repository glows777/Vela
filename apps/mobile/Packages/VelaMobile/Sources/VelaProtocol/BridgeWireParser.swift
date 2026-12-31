import Foundation

/// Parsed inbound text frame from the Host Bridge `/v1/ws` stream.
public enum BridgeInboundMessage: Sendable {
    case responseOK(id: String, data: Data)
    case responseError(id: String, error: BridgeErrorPayload)
    case event(BridgePushEvent)
    case ping
    case pong
}

/// Pure parser for Host Bridge JSON text envelopes (isolated for direct unit testing).
public enum BridgeWireParser {
    private struct TypeProbe: Decodable {
        let type: String
    }

    private struct ResponseProbe: Decodable {
        let id: String
        let ok: Bool
        let error: BridgeErrorPayload?
    }

    private struct EventProbe: Decodable {
        let event: String
        let streamId: String?
    }

    private struct SnapshotEnvelope: Decodable {
        let data: HerdrSnapshot
    }

    private struct TranscriptEnvelope: Decodable {
        let data: HerdrTranscriptState<ChatMessage>
    }

    private struct LivePreviewEnvelope: Decodable {
        let data: HerdrLivePreview
    }

    private struct ReplySuggestionsEnvelope: Decodable {
        let data: HerdrReplySuggestionsState
    }

    private struct StepSummaryEnvelope: Decodable {
        let data: HerdrStepSummaryUpdate
    }

    private struct AttachEnvelope: Decodable {
        let data: HerdrAttachEvent
    }

    private struct ProjectEventEnvelope: Decodable {
        let data: ProjectBridgeEvent
    }

    public static func parseServerText(_ text: String) throws -> BridgeInboundMessage {
        guard let rawData = text.data(using: .utf8) else {
            throw BridgeClientError.invalidEnvelope("Server text frame is not valid UTF-8.")
        }
        return try parseServerData(rawData)
    }

    public static func parseServerData(_ rawData: Data) throws -> BridgeInboundMessage {
        let decoder = JSONDecoder()
        let probe: TypeProbe
        do {
            probe = try decoder.decode(TypeProbe.self, from: rawData)
        } catch {
            throw BridgeClientError.invalidEnvelope("Missing or invalid 'type' field: \(error.localizedDescription)")
        }

        switch probe.type {
        case "ping":
            return .ping
        case "pong":
            return .pong
        case "res":
            let res = try decoder.decode(ResponseProbe.self, from: rawData)
            if res.ok {
                let dataBytes = try extractResponseDataField(from: rawData)
                return .responseOK(id: res.id, data: dataBytes)
            } else {
                let errorPayload = res.error ?? BridgeErrorPayload(code: "unknown", message: "Request failed.")
                return .responseError(id: res.id, error: errorPayload)
            }
        case "event":
            let eventProbe = try decoder.decode(EventProbe.self, from: rawData)
            switch eventProbe.event {
            case "snapshot":
                let env = try decoder.decode(SnapshotEnvelope.self, from: rawData)
                return .event(.snapshot(env.data))
            case "transcript":
                let env = try decoder.decode(TranscriptEnvelope.self, from: rawData)
                return .event(.transcript(env.data))
            case "livePreview":
                let env = try decoder.decode(LivePreviewEnvelope.self, from: rawData)
                return .event(.livePreview(env.data))
            case "replySuggestions":
                let env = try decoder.decode(ReplySuggestionsEnvelope.self, from: rawData)
                return .event(.replySuggestions(env.data))
            case "stepSummary":
                let env = try decoder.decode(StepSummaryEnvelope.self, from: rawData)
                return .event(.stepSummary(env.data))
            case "attach":
                guard let streamId = eventProbe.streamId, !streamId.isEmpty else {
                    throw BridgeClientError.invalidEnvelope("Attach event is missing streamId.")
                }
                let env = try decoder.decode(AttachEnvelope.self, from: rawData)
                return .event(.attachEvent(streamId: streamId, event: env.data))
            case "project":
                let env = try decoder.decode(ProjectEventEnvelope.self, from: rawData)
                return .event(.project(env.data))
            default:
                throw BridgeClientError.invalidEnvelope("Unknown server push event '\(eventProbe.event)'.")
            }
        default:
            throw BridgeClientError.invalidEnvelope("Unknown server frame type '\(probe.type)'.")
        }
    }

    private static func extractResponseDataField(from rawData: Data) throws -> Data {
        let object = try JSONSerialization.jsonObject(with: rawData, options: [.fragmentsAllowed])
        guard let dict = object as? [String: Any] else {
            throw BridgeClientError.invalidEnvelope("Response envelope must be a JSON object.")
        }
        guard let value = dict["data"], !(value is NSNull) else {
            return Data("null".utf8)
        }
        return try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed])
    }

    /// Best-effort extraction of `"id"` from a malformed `"res"` frame so pending RPCs fail immediately.
    public static func extractResponseID(from rawData: Data) -> String? {
        guard let object = try? JSONSerialization.jsonObject(with: rawData, options: [.fragmentsAllowed]),
            let dict = object as? [String: Any],
            (dict["type"] as? String) == "res",
            let id = dict["id"] as? String,
            !id.isEmpty
        else {
            return nil
        }
        return id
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
}
