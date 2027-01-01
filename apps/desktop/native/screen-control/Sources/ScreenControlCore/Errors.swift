import Foundation

/// Safe, structured errors for `vela-screen-control`.
/// Error descriptions MUST NEVER embed unlock passwords or other secrets.
public enum ScreenControlError: Error, Equatable, CustomStringConvertible, Sendable {
    case invalidArgument(String)
    case permissionDenied(String)
    case unsupported(String)
    case notFound(String)
    case internalError(String)

    public var description: String {
        switch self {
        case .invalidArgument(let msg): return "invalid_argument: \(msg)"
        case .permissionDenied(let msg): return "permission_denied: \(msg)"
        case .unsupported(let msg): return "unsupported: \(msg)"
        case .notFound(let msg): return "not_found: \(msg)"
        case .internalError(let msg): return "internal_error: \(msg)"
        }
    }
}
