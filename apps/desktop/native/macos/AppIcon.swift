// SPDX-License-Identifier: MPL-2.0
import AppKit

// Draw the public icon directly at the largest iconset resolution.
func fallbackIcon() throws -> Data {
    let rgb = CGColorSpace(name: CGColorSpace.sRGB)!
    guard let canvas = CGContext(data: nil, width: 1024, height: 1024, bitsPerComponent: 8,
                                 bytesPerRow: 0, space: rgb,
                                 bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
        throw CocoaError(.fileWriteUnknown)
    }
    canvas.translateBy(x: 0, y: 1024)
    canvas.scaleBy(x: 1, y: -1)
    func color(_ hex: Int, _ alpha: CGFloat = 1) -> CGColor {
        CGColor(srgbRed: CGFloat(hex >> 16) / 255, green: CGFloat((hex >> 8) & 255) / 255,
                blue: CGFloat(hex & 255) / 255, alpha: alpha)
    }
    func gradient(_ path: CGPath, _ colors: [CGColor], from: CGPoint, to: CGPoint) {
        canvas.saveGState()
        canvas.addPath(path)
        canvas.clip()
        let fill = CGGradient(colorsSpace: rgb, colors: colors as CFArray, locations: nil)!
        canvas.drawLinearGradient(fill, start: from, end: to, options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        canvas.restoreGState()
    }
    let tile = CGPath(roundedRect: CGRect(x: 100, y: 100, width: 824, height: 824),
                      cornerWidth: 186, cornerHeight: 186, transform: nil)
    gradient(tile, [color(0x23cbff), color(0x1268fa), color(0x2932c9)],
             from: CGPoint(x: 220, y: 100), to: CGPoint(x: 778, y: 924))

    // Adjacent displays with a single pointer crossing the seam.
    for x: CGFloat in [207, 543] {
        let display = CGPath(roundedRect: CGRect(x: x, y: 283, width: 274, height: 458),
                             cornerWidth: 58, cornerHeight: 58, transform: nil)
        gradient(display, [color(0xffffff, 0.35), color(0x72fdff, 0.08)],
                 from: CGPoint(x: x, y: 283), to: CGPoint(x: x, y: 741))
        canvas.addPath(display)
        canvas.setStrokeColor(color(0xdbfaff, 0.85))
        canvas.setLineWidth(32)
        canvas.strokePath()
    }
    let cursor = CGMutablePath()
    cursor.move(to: CGPoint(x: 420, y: 372))
    cursor.addLine(to: CGPoint(x: 461, y: 686))
    cursor.addLine(to: CGPoint(x: 538, y: 603))
    cursor.addLine(to: CGPoint(x: 621, y: 755))
    cursor.addLine(to: CGPoint(x: 699, y: 712))
    cursor.addLine(to: CGPoint(x: 615, y: 560))
    cursor.addLine(to: CGPoint(x: 729, y: 540))
    cursor.closeSubpath()
    canvas.setLineJoin(.round)
    canvas.setFillColor(color(0xffffff))
    canvas.setStrokeColor(color(0x103bb4))
    canvas.setLineWidth(62)
    canvas.addPath(cursor)
    canvas.drawPath(using: .fillStroke)
    canvas.setStrokeColor(color(0xffffff))
    canvas.setLineWidth(20)
    canvas.addPath(cursor)
    canvas.drawPath(using: .fillStroke)
    guard let image = canvas.makeImage(),
          let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
        throw CocoaError(.fileWriteUnknown)
    }
    return png
}

let args = CommandLine.arguments.dropFirst()
let resolve = args.first == "--source"
let mode = ProcessInfo.processInfo.environment["MOUSEROAM_ICON"] ?? "auto"
guard args.count == (resolve ? 2 : 1), let directory = args.last, ["auto", "fallback"].contains(mode) else {
    FileHandle.standardError.write(Data("Usage: MOUSEROAM_ICON=auto|fallback swift AppIcon.swift [--source] DIRECTORY\n".utf8))
    exit(2)
}
let destination = URL(fileURLWithPath: directory, isDirectory: true)
let brand = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../../brand/mouseroam-on-duty-v1.png").standardizedFileURL
let useBrand = mode == "auto" && FileManager.default.fileExists(atPath: brand.path)
if resolve && useBrand {
    // Feed sips directly without copying private artwork into the build directory.
    print(brand.path)
} else {
    let output = destination.appendingPathComponent("MouseRoam.png")
    try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
    let png = try useBrand ? Data(contentsOf: brand) : fallbackIcon()
    try png.write(to: output, options: .atomic)
    if resolve { print(output.path) }
}
