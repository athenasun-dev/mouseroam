// SPDX-License-Identifier: MPL-2.0
import Foundation

enum NativeLanguage {
    // Menu updates and permission prompts run on the main thread. The same
    // lightweight lookup is also used by the background transfer summaries.
    private static let lock = NSLock()
    private nonisolated(unsafe) static var column = selected()

    static func normalized(_ raw: String) -> String {
        let locale = raw.lowercased().replacingOccurrences(of: "_", with: "-").split(separator: "-")
        guard let first = locale.first else { return "en" }
        if first == "zh" {
            if locale.contains("hans") { return "zh-Hans" }
            return locale.contains(where: { ["hant","hk","mo","tw"].contains($0) }) ? "zh-Hant" : "zh-Hans"
        }
        if first == "pt" { return "pt-BR" }
        return NativeTranslations.codes.contains(String(first)) ? String(first) : "en"
    }

    private static func selected() -> Int {
        let base = ProcessInfo.processInfo.environment["CROSSSCREEN_SETTINGS_FILE"]
            ?? NSHomeDirectory() + "/Library/Application Support/CrossScreen/settings.json"
        let saved = (try? String(contentsOfFile: base + ".language", encoding: .ascii))?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? "system"
        let language = NativeTranslations.codes.contains(saved) ? saved : normalized(Locale.preferredLanguages.first ?? "en")
        return NativeTranslations.codes.firstIndex(of: language) ?? 0
    }

    static func reload() -> Bool {
        let next = selected()
        return lock.withLock {
            if next == column { return false }
            column = next
            return true
        }
    }

    static func translate(_ key: String) -> String {
        let index = lock.withLock { column }
        return NativeTranslations.table[key]?[index] ?? key
    }
}

func mrText(_ key: String, _ arguments: CustomStringConvertible...) -> String {
    let template = NativeLanguage.translate(key)
    guard !arguments.isEmpty else { return template }
    // Only substitute slots in the template. A device or file name is opaque.
    var text = ""
    var remaining = template[...]
    while let range = remaining.range(of: #"\{[0-9]+\}"#, options: .regularExpression) {
        text += remaining[..<range.lowerBound]
        guard let index = Int(remaining[range].dropFirst().dropLast()), arguments.indices.contains(index) else { return template }
        text += arguments[index].description
        remaining = remaining[range.upperBound...]
    }
    return text + remaining
}
