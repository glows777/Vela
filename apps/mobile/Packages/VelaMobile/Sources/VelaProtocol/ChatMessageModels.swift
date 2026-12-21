import Foundation

// MARK: - Structured ChatMessage Models (Generated Wire Types + Extensions)

public typealias OutputImageRef = GeneratedProtocol.OutputImageRef
public typealias OutputImage = GeneratedProtocol.OutputImage
public typealias ToolOutputBlock = GeneratedProtocol.ToolOutputBlock
public typealias MessageToolCall = GeneratedProtocol.MessageToolCall
public typealias ReplyBlock = GeneratedProtocol.ReplyBlock
public typealias UserImage = GeneratedProtocol.UserImage
public typealias ChatMessage = GeneratedProtocol.ChatMessage

extension MessageToolCall: Identifiable {
    public typealias Status = GeneratedProtocol.MessageToolCallStatus
}

extension ChatMessage: Identifiable {
    public typealias Role = GeneratedProtocol.ChatMessageRole
    public typealias NativePart = GeneratedProtocol.ChatMessageNativePart
}
