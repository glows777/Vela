import Foundation

/// Normalized HTTP(S) and WebSocket endpoints for a Vela Host Bridge.
public struct BridgeEndpoint: Sendable, Equatable, Codable {
    public var baseURL: URL
    public var healthURL: URL
    public var webSocketURL: URL

    public init(baseURL: URL, healthURL: URL, webSocketURL: URL) {
        self.baseURL = baseURL
        self.healthURL = healthURL
        self.webSocketURL = webSocketURL
    }

    /// Normalizes a user-provided or paired `http://` or `https://` bridge URL into
    /// canonical `baseURL`, `/v1/health`, and `ws://` or `wss://` `/v1/ws` endpoints.
    public static func normalize(urlString: String) throws -> BridgeEndpoint {
        let trimmed = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw VelaDeepLinkError.missingBridgeURL
        }
        guard var components = URLComponents(string: trimmed, encodingInvalidCharacters: false) else {
            throw VelaDeepLinkError.invalidBridgeURL(trimmed)
        }

        guard let scheme = components.scheme?.lowercased(),
            scheme == "https" || scheme == "http"
        else {
            throw VelaDeepLinkError.unsupportedBridgeScheme(components.scheme ?? "")
        }

        guard let host = components.host, !host.isEmpty else {
            throw VelaDeepLinkError.invalidBridgeURL(trimmed)
        }

        guard components.user == nil && components.password == nil else {
            throw VelaDeepLinkError.embeddedCredentialsNotAllowed
        }

        // Normalize path: trim trailing slashes and strip `/v1/ws`, `/v1/screen/ws`, or `/v1/health` if provided.
        var path = components.path
        while path.hasSuffix("/") {
            path.removeLast()
        }
        for suffix in ["/v1/screen/ws", "/v1/ws", "/v1/health"] where path.hasSuffix(suffix) {
            path.removeLast(suffix.count)
            break
        }
        while path.hasSuffix("/") {
            path.removeLast()
        }

        components.scheme = scheme
        components.host = host
        components.path = path
        components.query = nil
        components.fragment = nil

        guard let baseURL = components.url else {
            throw VelaDeepLinkError.invalidBridgeURL(trimmed)
        }

        var healthComponents = components
        healthComponents.path = path + "/v1/health"
        guard let healthURL = healthComponents.url else {
            throw VelaDeepLinkError.invalidBridgeURL(trimmed)
        }

        var wsComponents = components
        wsComponents.scheme = scheme == "https" ? "wss" : "ws"
        wsComponents.path = path + "/v1/ws"
        guard let webSocketURL = wsComponents.url else {
            throw VelaDeepLinkError.invalidBridgeURL(trimmed)
        }

        return BridgeEndpoint(baseURL: baseURL, healthURL: healthURL, webSocketURL: webSocketURL)
    }

    public static func normalize(url: URL) throws -> BridgeEndpoint {
        try normalize(urlString: url.absoluteString)
    }

    /// Builds the `/v1/screen/ws` WebSocket URL without ever embedding credentials in query parameters.
    public func screenWebSocketURL(
        displayId: UInt32? = nil,
        windowId: UInt32? = nil,
        fit: ScreenViewSize? = nil,
        binary: Bool = true,
        ack: Bool = true
    ) -> URL {
        guard var components = URLComponents(url: webSocketURL, resolvingAgainstBaseURL: false) else {
            return webSocketURL
        }
        var basePath = components.path
        if basePath.hasSuffix("/v1/ws") {
            basePath.removeLast("/v1/ws".count)
        }
        components.path = basePath + "/v1/screen/ws"

        var items: [URLQueryItem] = [
            URLQueryItem(name: "bin", value: binary ? "1" : "0"),
            URLQueryItem(name: "ack", value: ack ? "1" : "0"),
        ]
        if let displayId {
            items.append(URLQueryItem(name: "display", value: String(displayId)))
        }
        if let windowId {
            items.append(URLQueryItem(name: "window", value: String(windowId)))
        }
        if let fit, fit.w > 0, fit.h > 0 {
            items.append(URLQueryItem(name: "fit", value: "\(fit.w)x\(fit.h)"))
        }
        components.queryItems = items
        return components.url ?? webSocketURL
    }
}

public struct VelaPairingPayload: Sendable, Equatable {
    public var endpoint: BridgeEndpoint
    public var token: String
    public var name: String

    public init(endpoint: BridgeEndpoint, token: String, name: String) {
        self.endpoint = endpoint
        self.token = token
        self.name = name
    }
}

public enum VelaDeepLink: Sendable, Equatable {
    case pair(VelaPairingPayload)
    case terminal(address: String)

    /// Parses `vela://pair?url=<encodedBaseUrl>&token=<token>&name=<encodedHostName>`
    /// or `vela://terminal/<encodedAddress>`.
    public static func parse(_ url: URL) throws -> VelaDeepLink {
        try parse(url.absoluteString)
    }

    public static func parse(_ raw: String) throws -> VelaDeepLink {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let components = URLComponents(string: trimmed, encodingInvalidCharacters: false) else {
            throw VelaDeepLinkError.malformedURI(raw)
        }

        guard let scheme = components.scheme?.lowercased(), scheme == "vela" else {
            throw VelaDeepLinkError.unsupportedScheme(components.scheme ?? "")
        }

        guard let route = components.host?.lowercased(), !route.isEmpty else {
            throw VelaDeepLinkError.unknownRoute("")
        }

        switch route {
        case "pair":
            let items = components.queryItems ?? []
            let urlValue = items.first(where: { $0.name == "url" })?.value ?? ""
            let endpoint = try BridgeEndpoint.normalize(urlString: urlValue)

            let rawToken = items.first(where: { $0.name == "token" })?.value ?? ""
            let token = rawToken.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !token.isEmpty else {
                throw VelaDeepLinkError.emptyToken
            }

            let rawName = items.first(where: { $0.name == "name" })?.value?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let name = rawName.isEmpty ? (endpoint.baseURL.host ?? "Host Bridge") : rawName

            return .pair(VelaPairingPayload(endpoint: endpoint, token: token, name: name))

        case "terminal":
            // Use `percentEncodedPath` so percent-encoded slashes (`remote-mac%2Ft9x`)
            // decode accurately after stripping the leading route separator.
            let rawPath = components.percentEncodedPath
            let stripped = rawPath.hasPrefix("/") ? String(rawPath.dropFirst()) : rawPath
            guard !stripped.isEmpty else {
                throw VelaDeepLinkError.missingTerminalAddress
            }
            guard let decoded = stripped.removingPercentEncoding else {
                throw VelaDeepLinkError.invalidTerminalAddress(stripped)
            }
            let address = decoded.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !address.isEmpty else {
                throw VelaDeepLinkError.missingTerminalAddress
            }
            return .terminal(address: address)

        default:
            throw VelaDeepLinkError.unknownRoute(route)
        }
    }
}

public enum VelaDeepLinkError: Error, LocalizedError, Sendable, Equatable {
    case malformedURI(String)
    case unsupportedScheme(String)
    case unknownRoute(String)
    case missingBridgeURL
    case invalidBridgeURL(String)
    case unsupportedBridgeScheme(String)
    case embeddedCredentialsNotAllowed
    case emptyToken
    case missingTerminalAddress
    case invalidTerminalAddress(String)

    public var errorDescription: String? {
        switch self {
        case .malformedURI(let value):
            return "Malformed Vela link: '\(value)'."
        case .unsupportedScheme(let scheme):
            return "Expected a vela:// link, got scheme '\(scheme)'."
        case .unknownRoute(let route):
            return "Unsupported Vela link route '\(route)'. Expected 'pair' or 'terminal'."
        case .missingBridgeURL:
            return "Bridge URL is required."
        case .invalidBridgeURL(let value):
            return "Invalid Host Bridge URL '\(value)'. Enter a full https:// or http:// URL."
        case .unsupportedBridgeScheme(let scheme):
            return "Bridge URL must use https:// or http://, got '\(scheme)'."
        case .embeddedCredentialsNotAllowed:
            return "Bridge URL must not include embedded username or password credentials."
        case .emptyToken:
            return "Bridge bearer token is required and must not be empty."
        case .missingTerminalAddress:
            return "Terminal deep link is missing a terminal address."
        case .invalidTerminalAddress(let raw):
            return "Terminal address '\(raw)' has invalid percent encoding."
        }
    }
}
