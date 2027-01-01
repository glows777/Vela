import Carbon
import CoreGraphics
import Foundation

/// Translates characters to physical macOS key codes + shift/option modifiers
/// using the active Carbon keyboard layout (`UCKeyTranslate`).
public enum KeyboardLayoutTranslator {
    public struct KeyPress: Equatable, Sendable {
        public let keyCode: CGKeyCode
        public let flags: CGEventFlags

        public init(keyCode: CGKeyCode, flags: CGEventFlags) {
            self.keyCode = keyCode
            self.flags = flags
        }
    }

    private struct ModifierCandidate {
        let carbonState: UInt32
        let flags: CGEventFlags
    }

    private static let modifierCandidates: [ModifierCandidate] = [
        ModifierCandidate(carbonState: 0, flags: []),
        ModifierCandidate(carbonState: UInt32(shiftKey >> 8), flags: [.maskShift]),
        ModifierCandidate(carbonState: UInt32(optionKey >> 8), flags: [.maskAlternate]),
        ModifierCandidate(carbonState: UInt32((shiftKey | optionKey) >> 8), flags: [.maskShift, .maskAlternate]),
    ]

    /// Fetches the current keyboard layout bytes on the main thread (TIS requirement).
    private static func currentLayoutData() -> Data? {
        let fetch = { () -> Data? in
            guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
                  let raw = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData)
            else { return nil }
            let cfData = unsafeBitCast(raw, to: CFData.self)
            let length = CFDataGetLength(cfData)
            guard length > 0, let bytes = CFDataGetBytePtr(cfData) else { return nil }
            return Data(bytes: bytes, count: length)
        }
        return Thread.isMainThread ? fetch() : DispatchQueue.main.sync(execute: fetch)
    }

    /// True when the active input source is a composing input method (Pinyin, Kana, Rime, etc.).
    public static func inputMethodActive() -> Bool {
        let check = { () -> Bool in
            guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
                  let raw = TISGetInputSourceProperty(source, kTISPropertyInputSourceType)
            else { return false }
            let type = Unmanaged<CFString>.fromOpaque(raw).takeUnretainedValue()
            return CFEqual(type, kTISTypeKeyboardInputMode)
                || CFEqual(type, kTISTypeKeyboardInputMethodWithoutModes)
                || CFEqual(type, kTISTypeKeyboardInputMethodModeEnabled)
        }
        return Thread.isMainThread ? check() : DispatchQueue.main.sync(execute: check)
    }

    public static func keyPresses(for text: String) throws -> [KeyPress] {
        guard !text.isEmpty else { return [] }
        guard let layoutData = currentLayoutData() else {
            throw ScreenControlError.internalError("unable to load current keyboard layout")
        }
        return try layoutData.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else {
                throw ScreenControlError.internalError("unable to access keyboard layout bytes")
            }
            let layout = base.assumingMemoryBound(to: UCKeyboardLayout.self)
            var presses: [KeyPress] = []
            presses.reserveCapacity(text.count)
            for character in text {
                guard let press = keyPress(for: String(character), layout: layout) else {
                    throw ScreenControlError.unsupported("character requires unicode input")
                }
                presses.append(press)
            }
            return presses
        }
    }

    /// Best-effort per-character layout translation (`nil` when character needs unicode payload).
    public static func optionalKeyPresses(for text: String) -> [KeyPress?] {
        guard !text.isEmpty else { return [] }
        guard let layoutData = currentLayoutData() else {
            return Array(repeating: nil, count: text.count)
        }
        return layoutData.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else {
                return Array(repeating: nil, count: text.count)
            }
            let layout = base.assumingMemoryBound(to: UCKeyboardLayout.self)
            return text.map { keyPress(for: String($0), layout: layout) }
        }
    }

    /// Returns printable character produced by `(keyCode, flags)` on the current layout.
    public static func character(for keyCode: CGKeyCode, flags: CGEventFlags) -> String? {
        guard let layoutData = currentLayoutData() else { return nil }
        return layoutData.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return nil }
            let layout = base.assumingMemoryBound(to: UCKeyboardLayout.self)
            var state: UInt32 = 0
            if flags.contains(.maskShift) { state |= UInt32(shiftKey >> 8) }
            if flags.contains(.maskAlternate) { state |= UInt32(optionKey >> 8) }
            guard let ch = translatedCharacter(for: keyCode, modifier: state, layout: layout),
                  let scalar = ch.unicodeScalars.first,
                  scalar.value >= 0x20, scalar.value != 0x7F
            else { return nil }
            return ch
        }
    }

    private static func keyPress(for character: String, layout: UnsafePointer<UCKeyboardLayout>) -> KeyPress? {
        switch character {
        case "\n", "\r":
            return KeyPress(keyCode: 0x24, flags: [])
        case "\t":
            return KeyPress(keyCode: 0x30, flags: [])
        default:
            break
        }
        for keyCode in CGKeyCode(0)..<CGKeyCode(128) {
            for candidate in modifierCandidates {
                if translatedCharacter(for: keyCode, modifier: candidate.carbonState, layout: layout) == character {
                    return KeyPress(keyCode: keyCode, flags: candidate.flags)
                }
            }
        }
        return nil
    }

    private static func translatedCharacter(
        for keyCode: CGKeyCode,
        modifier: UInt32,
        layout: UnsafePointer<UCKeyboardLayout>
    ) -> String? {
        var deadKeyState: UInt32 = 0
        var actualLength = 0
        var chars = [UniChar](repeating: 0, count: 8)
        let status = chars.withUnsafeMutableBufferPointer { buffer in
            UCKeyTranslate(
                layout,
                UInt16(keyCode),
                UInt16(kUCKeyActionDisplay),
                modifier,
                UInt32(LMGetKbdType()),
                OptionBits(kUCKeyTranslateNoDeadKeysBit),
                &deadKeyState,
                buffer.count,
                &actualLength,
                buffer.baseAddress
            )
        }
        guard status == noErr, actualLength > 0 else { return nil }
        return String(utf16CodeUnits: chars, count: Int(actualLength))
    }
}
