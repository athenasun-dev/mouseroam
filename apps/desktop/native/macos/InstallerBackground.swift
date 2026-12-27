// SPDX-License-Identifier: MPL-2.0
import AppKit

// Finder draws the actual localized icons and labels. The artwork never
// substitutes bitmaps for drag targets or depends on the build Mac's locale.
guard CommandLine.arguments.count == 3,
      let dawn = NSImage(contentsOfFile: CommandLine.arguments[1]) else {
    throw CocoaError(.fileReadCorruptFile)
}

func render(_ scale: Int) throws -> NSBitmapImageRep {
    guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 640 * scale,
              pixelsHigh: 380 * scale, bitsPerSample: 8, samplesPerPixel: 4,
              hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
              bytesPerRow: 0, bitsPerPixel: 0),
          let context = NSGraphicsContext(bitmapImageRep: rep) else {
        throw CocoaError(.fileReadCorruptFile)
    }

    func ink(_ rgb: Int, _ alpha: CGFloat = 1) -> NSColor {
        NSColor(srgbRed: CGFloat((rgb >> 16) & 255) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
                blue: CGFloat(rgb & 255) / 255, alpha: alpha)
    }

    let bounds = NSRect(x: 0, y: 0, width: 640, height: 380)
    rep.size = bounds.size
    NSGraphicsContext.current = context
    context.cgContext.scaleBy(x: CGFloat(scale), y: CGFloat(scale))
    context.imageInterpolation = .high
    dawn.draw(in: NSRect(x: 0, y: -20, width: 640, height: 640 * 2 / 3), from: .zero,
              operation: .copy, fraction: 1)
    NSGradient(starting: ink(0xffffff, 0.06), ending: ink(0xf4f5ff, 0.45))!.draw(in: bounds, angle: 90)

    let word = NSAttributedString(string: "MouseRoam", attributes: [
        .font: NSFont.systemFont(ofSize: 34, weight: .bold),
        .kern: -1.05, .foregroundColor: ink(0x242949)
    ])
    word.draw(at: NSPoint(x: bounds.midX - word.size().width / 2, y: 300))

    // The dotted path is a trail of paw prints crossing the sunrise.
    func paw(x: CGFloat, y: CGFloat, tilt: CGFloat, alpha: CGFloat) {
        context.saveGraphicsState()
        context.cgContext.translateBy(x: x, y: y)
        context.cgContext.rotate(by: tilt)
        ink(0x444dc0, alpha).setFill()
        for i in 0..<4 {
            let outer = i == 0 || i == 3
            NSBezierPath(ovalIn: NSRect(x: outer ? 1 : 4, y: CGFloat(i) * 4.8 - 9.2, width: 5, height: 4)).fill()
        }
        let pad = NSBezierPath()
        pad.move(to: NSPoint(x: -1, y: -5.8))
        pad.curve(to: NSPoint(x: -1, y: 5.8), controlPoint1: NSPoint(x: 4, y: -2),
                  controlPoint2: NSPoint(x: 4, y: 2))
        pad.curve(to: NSPoint(x: -8, y: 3.5), controlPoint1: NSPoint(x: -4, y: 9),
                  controlPoint2: NSPoint(x: -9, y: 7))
        pad.curve(to: NSPoint(x: -8, y: -3.5), controlPoint1: NSPoint(x: -7, y: 1),
                  controlPoint2: NSPoint(x: -7, y: -1))
        pad.curve(to: NSPoint(x: -1, y: -5.8), controlPoint1: NSPoint(x: -9, y: -7),
                  controlPoint2: NSPoint(x: -4, y: -9))
        pad.fill()
        context.restoreGraphicsState()
    }

    paw(x: 229, y: 188, tilt: 0.16, alpha: 0.28)
    paw(x: 259, y: 201, tilt: 0.12, alpha: 0.45)
    paw(x: 291, y: 191, tilt: -0.08, alpha: 0.75)
    let arrow = NSBezierPath()
    arrow.move(to: NSPoint(x: 319, y: 194))
    arrow.line(to: NSPoint(x: 407, y: 194))
    arrow.move(to: NSPoint(x: 389, y: 212))
    arrow.line(to: NSPoint(x: 407, y: 194))
    arrow.line(to: NSPoint(x: 389, y: 176))
    arrow.lineWidth = 6
    arrow.lineCapStyle = .round
    arrow.lineJoinStyle = .round
    ink(0x464fc8).setStroke()
    arrow.stroke()

    NSGraphicsContext.current = nil
    return rep
}

// Keep the high-resolution representation at 144 dpi so either image
// occupies precisely the same 640 × 380 points in Finder.
let options: [NSBitmapImageRep.PropertyKey: Any] = [
    .compressionMethod: NSBitmapImageRep.TIFFCompression.lzw.rawValue
]
let images = try [render(1), render(2)]
guard let data = NSBitmapImageRep.representationOfImageReps(in: images, using: .tiff, properties: options),
      let decoded = NSImage(data: data),
      decoded.representations.map({ $0.pixelsWide }) == [640, 1280],
      decoded.representations.allSatisfy({ $0.size == NSSize(width: 640, height: 380) }) else {
    throw CocoaError(.fileWriteUnknown)
}
try data.write(to: URL(fileURLWithPath: CommandLine.arguments[2]), options: .withoutOverwriting)
