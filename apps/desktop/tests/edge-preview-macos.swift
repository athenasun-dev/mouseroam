// SPDX-License-Identifier: MPL-2.0
import AppKit

// Stand-in for the panel type in main.swift. No windows or system event taps.
final class PetPanel: NSPanel {}

@main struct PreviewCheck {
    @MainActor static func main() async {
        let port = UInt16(CommandLine.arguments[1])!
        let view = SourceEdgeView(commands: LocalFileCommands(port: port))
        var held = true
        view.stillHeld = { held }
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        func file(_ name: String) {
            board.clearContents()
            precondition(board.writeObjects([NSURL(fileURLWithPath: "/synthetic/" + name)]))
        }
        file("old.txt")
        view.beginPress(finderChange: board.changeCount)
        view.sampleFinder(board)
        board.clearContents()
        board.setString("text only", forType: .string)
        precondition(!view.preview(board))
        file("first.txt")
        view.sampleFinder(board)
        precondition(view.preview(board))
        try? await Task.sleep(for: .milliseconds(470))
        view.clear()
        file("second.txt")
        view.sampleFinder(board)
        try? await Task.sleep(for: .milliseconds(45))
        held = false
        view.endPress()
        try? await Task.sleep(for: .milliseconds(300))
        held = true
        file("after-release.txt")
        view.sampleFinder(board)
        view.beginPress(finderChange: nil)
        view.sampleFinder(board)
        file("cancel.txt")
        precondition(view.preview(board))
        try? await Task.sleep(for: .milliseconds(40))
        view.endPress()
        try? await Task.sleep(for: .milliseconds(400))
    }
}
