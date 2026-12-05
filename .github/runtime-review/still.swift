import AppKit
import AVFoundation
import Foundation

let movie = URL(fileURLWithPath: CommandLine.arguments[1])
let destination = URL(fileURLWithPath: CommandLine.arguments[2])
let asset = AVURLAsset(url: movie)
let duration = try await asset.load(.duration)
let end = max(0, duration.seconds - 0.25)
let time = CMTime(seconds: end, preferredTimescale: 600)
let generator = AVAssetImageGenerator(asset: asset)
generator.appliesPreferredTrackTransform = true
generator.requestedTimeToleranceAfter = .zero
let frame = try await generator.image(at: time)
let bitmap = NSBitmapImageRep(cgImage: frame.image)
guard let png = bitmap.representation(using: .png, properties: [:]) else {
  throw CocoaError(.fileWriteUnknown)
}
try png.write(to: destination)
