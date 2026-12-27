// SPDX-License-Identifier: MPL-2.0
import AppKit

final class PetPanel: NSPanel {}

@main
struct ClipboardFixture {
    @MainActor
    static func main() async {
        guard CommandLine.arguments.count == 4, let port = UInt16(CommandLine.arguments[1]) else { exit(2) }
        let board = NSPasteboard.withUniqueName()
        var ready = false
        let clipboard = FileClipboard(port: port, board: board) { _, _, textEnabled, imageEnabled in ready = textEnabled && imageEnabled }
        clipboard.update(DesktopStatus(connection: .online, focus: .local, switching: false, edge: "right",
                                       typing: false, transfer: nil))
        await until { ready }
        board.clearContents()
        let formatted = NSPasteboardItem()
        formatted.setString("实体剪贴板\nMac 🙂", forType: .string)
        formatted.setString("<b>Mac 🙂</b>", forType: .html)
        guard board.writeObjects([formatted]) else { exit(2) }
        await until { board.string(forType: .string) == "对侧文本\n第二行 🙂" }
        try? await Task.sleep(for: .milliseconds(350))

        guard board.string(forType: .html) == "<i>第二行 🙂</i>",
              board.data(forType: .rtf) == Data("{\\rtf1\\b Hi}".utf8) else { exit(3) }

        let privateItem = NSPasteboardItem()
        privateItem.setString("不应发送的测试项", forType: .string)
        privateItem.setData(Data(), forType: .init("org.nspasteboard.ConcealedType"))
        board.clearContents()
        guard board.writeObjects([privateItem]) else { exit(2) }
        try? await Task.sleep(for: .milliseconds(350))

        board.clearContents()
        guard board.setString("本地复制结束", forType: .string) else { exit(2) }
        try? await Task.sleep(for: .milliseconds(350))

        guard let png = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC"),
              let tiff = NSImage(data: png)?.tiffRepresentation else { exit(2) }
        board.clearContents()
        guard board.setData(tiff, forType: .tiff) else { exit(2) }
        await until { board.data(forType: .png) == png && board.data(forType: .tiff) != nil }
        try? await Task.sleep(for: .milliseconds(350))
        let files = CommandLine.arguments.dropFirst(2).map { NSURL(fileURLWithPath: $0) }
        board.clearContents()
        guard board.writeObjects(files) else { exit(2) }
        try? await Task.sleep(for: .milliseconds(450))
        clipboard.stop()
    }

    @MainActor
    static func until(_ check: () -> Bool) async {
        for _ in 0..<100 {
            if check() { return }
            try? await Task.sleep(for: .milliseconds(40))
        }
        FileHandle.standardError.write(Data("Clipboard fixture timed out\n".utf8))
        exit(1)
    }
}
