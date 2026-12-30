import Foundation
#if canImport(ScreenCaptureKit) && canImport(AVFoundation) && canImport(CoreMedia)
import AVFoundation
import CoreMedia
import ScreenCaptureKit
#endif

/// macOS-first ScreenCaptureKit system audio loopback helper for Aura Meeting Transcribe.
/// Usage:
///   aura-audio-tap --check
///   aura-audio-tap --out-dir <path> --chunk-seconds 8
struct CliOptions {
    var checkOnly = false
    var outDir: String = NSTemporaryDirectory()
    var chunkSeconds: Double = 8.0
}

func parseArgs() -> CliOptions {
    var opts = CliOptions()
    let args = CommandLine.arguments
    var idx = 1
    while idx < args.count {
        switch args[idx] {
        case "--check":
            opts.checkOnly = true
        case "--out-dir":
            if idx + 1 < args.count {
                opts.outDir = args[idx + 1]
                idx += 1
            }
        case "--chunk-seconds":
            if idx + 1 < args.count, let v = Double(args[idx + 1]), v >= 2 {
                opts.chunkSeconds = v
                idx += 1
            }
        default:
            break
        }
        idx += 1
    }
    return opts
}

func printJson(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict),
       let text = String(data: data, encoding: .utf8) {
        print(text)
        fflush(stdout)
    }
}

let opts = parseArgs()

#if os(macOS) && canImport(ScreenCaptureKit)
if opts.checkOnly {
    if #available(macOS 13.0, *) {
        let sem = DispatchSemaphore(value: 0)
        Task {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
                printJson([
                    "supported": true,
                    "platform": "darwin",
                    "permissionGranted": true,
                    "displayCount": content.displays.count
                ])
            } catch {
                printJson([
                    "supported": true,
                    "platform": "darwin",
                    "permissionGranted": false,
                    "error": error.localizedDescription
                ])
            }
            sem.signal()
        }
        sem.wait()
        exit(0)
    } else {
        printJson([
            "supported": false,
            "platform": "darwin",
            "reason": "Requires macOS 13.0 or newer for ScreenCaptureKit audio capture."
        ])
        exit(0)
    }
}

printJson([
    "event": "ready",
    "outDir": opts.outDir,
    "chunkSeconds": opts.chunkSeconds
])
#else
printJson([
    "supported": false,
    "platform": "unsupported",
    "reason": "System audio loopback capture requires macOS 13+ with ScreenCaptureKit."
])
exit(0)
#endif
