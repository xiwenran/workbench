import Foundation
import CoreFoundation
import ImageIO
import Vision

if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "--pinyin" {
    let value = NSMutableString(string: CommandLine.arguments[2])
    CFStringTransform(value, nil, kCFStringTransformMandarinLatin, false)
    CFStringTransform(value, nil, kCFStringTransformStripDiacritics, false)
    print(value.replacingOccurrences(of: " ", with: "").lowercased())
    exit(0)
}

guard CommandLine.arguments.count == 3, ["--ocr", "--preview-count"].contains(CommandLine.arguments[1]),
      let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: CommandLine.arguments[2]) as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
    fputs("无法读取截图\n", stderr)
    exit(2)
}

if CommandLine.arguments[1] == "--preview-count" {
    guard image.width == 1200, image.height == 2670,
          let row = image.cropping(to: CGRect(x: 0, y: 2400, width: 1200, height: 1)) else {
        fputs("预览图片尺寸不符\n", stderr)
        exit(2)
    }
    var pixels = [UInt8](repeating: 0, count: 1200 * 4)
    let count: Int = pixels.withUnsafeMutableBytes { bytes in
        guard let context = CGContext(data: bytes.baseAddress, width: 1200, height: 1,
            bitsPerComponent: 8, bytesPerRow: 4800, space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return -1 }
        context.draw(row, in: CGRect(x: 0, y: 0, width: 1200, height: 1))
        var runs = 0
        var length = 0
        let data = bytes.bindMemory(to: UInt8.self)
        for x in 20..<1170 {
            let rgb = [Int(data[x * 4]), Int(data[x * 4 + 1]), Int(data[x * 4 + 2])]
            if rgb.min()! > 40 && rgb.max()! - rgb.min()! < 15 { length += 1 }
            else { if length > 15 { runs += 1 }; length = 0 }
        }
        if length > 15 { runs += 1 }
        return runs
    }
    guard count > 0 else { fputs("未识别到预览进度条\n", stderr); exit(2) }
    print(count)
    exit(0)
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["zh-Hans", "en-US"]
request.usesLanguageCorrection = false
do {
    try VNImageRequestHandler(url: URL(fileURLWithPath: CommandLine.arguments[2])).perform([request])
    let lines: [[String: Any]] = (request.results ?? []).compactMap { result in
        guard let candidate = result.topCandidates(1).first else { return nil }
        let box = result.boundingBox
        return [
            "text": candidate.string,
            "x": Int((box.midX * Double(image.width)).rounded()),
            "y": Int(((1 - box.midY) * Double(image.height)).rounded())
        ]
    }
    let data = try JSONSerialization.data(withJSONObject: lines, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
} catch {
    fputs("文字识别失败：\(error)\n", stderr)
    exit(2)
}
