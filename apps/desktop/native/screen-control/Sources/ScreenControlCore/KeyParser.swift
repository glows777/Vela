import CoreGraphics
import Foundation

/// Pure key-combo and modifier parser aligned with Vela `ScreenKeyModifier`
/// (`cmd`, `ctrl`, `alt`, `shift`, `fn`) and common xdotool/Web key names.
public enum KeyParser {
    public struct Parsed: Equatable, Sendable {
        public let keyCode: CGKeyCode
        public let flags: CGEventFlags

        public init(keyCode: CGKeyCode, flags: CGEventFlags) {
            self.keyCode = keyCode
            self.flags = flags
        }
    }

    /// Top-row hardware media keys dispatched as NX_SYSDEFINED events (ev_keymap.h NX_KEYTYPE_*).
    public static let mediaKeys: [String: Int] = [
        "soundup": 0, "volumeup": 0,
        "sounddown": 1, "volumedown": 1,
        "brightnessup": 2,
        "brightnessdown": 3,
        "mute": 7, "volumemute": 7,
        "play": 16, "playpause": 16, "mediaplaypause": 16,
        "next": 17, "medianext": 17,
        "previous": 18, "mediaprevious": 18,
    ]

    /// Top-row macOS system apps launched via NSWorkspace.
    public static let systemApps: [String: [String]] = [
        "missioncontrol": ["/System/Applications/Mission Control.app"],
        "launchpad": ["/System/Applications/Apps.app", "/System/Applications/Launchpad.app"],
    ]

    public static func mediaKeyCode(for rawKey: String) -> Int? {
        mediaKeys[rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()]
    }

    public static func systemAppPaths(for rawKey: String) -> [String]? {
        systemApps[rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()]
    }

    /// Parses either a combined `"cmd+shift+a"` string or a separate `key` + `modifiers` array.
    public static func parse(key rawKey: String, modifiers: [String] = []) throws -> Parsed {
        let trimmed = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw ScreenControlError.invalidArgument("empty key")
        }

        var flags: CGEventFlags = []
        for mod in modifiers {
            try applyModifier(mod, to: &flags, context: rawKey)
        }

        let targetKey: String
        if trimmed == "+" {
            targetKey = "+"
        } else if trimmed.hasSuffix("++") {
            // Handle combos whose final key is literal "+" (e.g. "cmd++", "cmd+shift++").
            let prefix = String(trimmed.dropLast(2))
            if !prefix.isEmpty {
                let mods = prefix.split(separator: "+", omittingEmptySubsequences: false).map {
                    $0.trimmingCharacters(in: .whitespaces)
                }
                for mod in mods {
                    try applyModifier(mod, to: &flags, context: trimmed)
                }
            }
            targetKey = "+"
        } else if trimmed.contains("+") {
            let parts = trimmed.split(separator: "+", omittingEmptySubsequences: false).map {
                $0.trimmingCharacters(in: .whitespaces)
            }
            guard let last = parts.last, !last.isEmpty else {
                throw ScreenControlError.invalidArgument("invalid key combo")
            }
            for mod in parts.dropLast() {
                try applyModifier(mod, to: &flags, context: trimmed)
            }
            targetKey = last
        } else {
            targetKey = trimmed
        }

        // Shifted punctuation aliases (e.g. "+", "!", "@", etc.) when passed directly.
        if let shifted = shiftedAnsi[targetKey] {
            flags.insert(.maskShift)
            return Parsed(keyCode: shifted, flags: flags)
        }
        guard let code = keyCode(for: targetKey) else {
            throw ScreenControlError.invalidArgument("unknown key \"\(targetKey)\"")
        }
        return Parsed(keyCode: code, flags: flags)
    }

    private static func applyModifier(_ raw: String, to flags: inout CGEventFlags, context: String) throws {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "cmd", "command", "meta", "super":
            flags.insert(.maskCommand)
        case "ctrl", "control":
            flags.insert(.maskControl)
        case "shift":
            flags.insert(.maskShift)
        case "opt", "option", "alt":
            flags.insert(.maskAlternate)
        case "fn", "function":
            flags.insert(.maskSecondaryFn)
        default:
            throw ScreenControlError.invalidArgument("unknown modifier \"\(raw)\" in \"\(context)\"")
        }
    }

    public static func keyCode(for raw: String) -> CGKeyCode? {
        if raw.count == 1, let ch = raw.lowercased().first, let code = ansi[ch] {
            return code
        }
        return named[raw.lowercased()]
    }

    private static let ansi: [Character: CGKeyCode] = [
        "a": 0x00, "s": 0x01, "d": 0x02, "f": 0x03, "h": 0x04, "g": 0x05, "z": 0x06, "x": 0x07,
        "c": 0x08, "v": 0x09, "b": 0x0B, "q": 0x0C, "w": 0x0D, "e": 0x0E, "r": 0x0F, "y": 0x10,
        "t": 0x11, "1": 0x12, "2": 0x13, "3": 0x14, "4": 0x15, "6": 0x16, "5": 0x17, "=": 0x18,
        "9": 0x19, "7": 0x1A, "-": 0x1B, "8": 0x1C, "0": 0x1D, "]": 0x1E, "o": 0x1F, "u": 0x20,
        "[": 0x21, "i": 0x22, "p": 0x23, "l": 0x25, "j": 0x26, "'": 0x27, "k": 0x28, ";": 0x29,
        "\\": 0x2A, ",": 0x2B, "/": 0x2C, "n": 0x2D, "m": 0x2E, ".": 0x2F, "`": 0x32, " ": 0x31,
    ]

    private static let shiftedAnsi: [String: CGKeyCode] = [
        "+": 0x18, "_": 0x1B, "!": 0x12, "@": 0x13, "#": 0x14, "$": 0x15, "%": 0x17,
        "^": 0x16, "&": 0x1A, "*": 0x1C, "(": 0x19, ")": 0x1D, "{": 0x21, "}": 0x1E,
        "|": 0x2A, ":": 0x29, "\"": 0x27, "<": 0x2B, ">": 0x2F, "?": 0x2C, "~": 0x32,
    ]

    private static let named: [String: CGKeyCode] = [
        "return": 0x24, "enter": 0x24,
        "tab": 0x30,
        "space": 0x31, "spacebar": 0x31,
        "delete": 0x33, "backspace": 0x33,
        "forwarddelete": 0x75, "forward_delete": 0x75, "del": 0x75,
        "escape": 0x35, "esc": 0x35,
        "capslock": 0x39,
        "left": 0x7B, "arrowleft": 0x7B,
        "right": 0x7C, "arrowright": 0x7C,
        "down": 0x7D, "arrowdown": 0x7D,
        "up": 0x7E, "arrowup": 0x7E,
        "home": 0x73, "end": 0x77,
        "pageup": 0x74, "page_up": 0x74,
        "pagedown": 0x79, "page_down": 0x79,
        "help": 0x72,
        "clear": 0x47,
        "f1": 0x7A, "f2": 0x78, "f3": 0x63, "f4": 0x76,
        "f5": 0x60, "f6": 0x61, "f7": 0x62, "f8": 0x64,
        "f9": 0x65, "f10": 0x6D, "f11": 0x67, "f12": 0x6F,
        "f13": 0x69, "f14": 0x6B, "f15": 0x71,
        "kp_0": 0x52, "kp_1": 0x53, "kp_2": 0x54, "kp_3": 0x55, "kp_4": 0x56,
        "kp_5": 0x57, "kp_6": 0x58, "kp_7": 0x59, "kp_8": 0x5B, "kp_9": 0x5C,
        "kp_enter": 0x4C, "kp_plus": 0x45, "kp_minus": 0x4E, "kp_multiply": 0x43,
        "kp_divide": 0x4B, "kp_decimal": 0x41, "kp_equals": 0x51,
        "plus": 0x18, "minus": 0x1B, "equal": 0x18, "equals": 0x18,
    ]
}
