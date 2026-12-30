import AppKit
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Darwin
import Foundation
import IOSurface
import Metal
import ObjectiveC
import VideoToolbox

// Clean-room macOS iOS Simulator bridge using Apple's CoreSimulator,
// SimulatorKit, VideoToolbox, and AccessibilityPlatformTranslation frameworks
// (loaded dynamically via dlopen). Provides:
//   - `check`                     : verify framework availability
//   - `session <UDID>`            : 60 FPS event-driven SimScreen IOSurface ->
//                                   VideoToolbox H.264 Annex-B (or Metal JPEG fallback)
//                                   AURA binary stream on stdout + NDJSON IndigoHID
//                                   touch/swipe/scroll/button/key commands on stdin
//   - `input <UDID> <JSON_EVENT>` : one-shot IndigoHID input for agent tools
//   - `accessibility <UDID>`      : headless iOS Simulator accessibility hierarchy JSON

// MARK: - Objective-C Private Framework Protocols

@objc protocol SimServiceContextProto {
  static func sharedServiceContext(forDeveloperDir developerDir: String?, error: NSErrorPointer) -> AnyObject?
  func defaultDeviceSetWithError(_ error: NSErrorPointer) -> AnyObject?
}

@objc protocol SimDeviceSetProto {
  var devicesByUDID: NSDictionary { get }
}

// MARK: - IndigoHID C Function Signatures

typealias IndigoMouseFn = @convention(c) (
  UnsafePointer<CGPoint>,
  UnsafePointer<CGPoint>?,
  UInt32,
  Int32,
  Int32,
  CGSize
) -> UnsafeMutableRawPointer?

typealias IndigoButtonFn = @convention(c) (
  Int32,
  Int32,
  Int32
) -> UnsafeMutableRawPointer?

typealias IndigoKeyboardArbitraryFn = @convention(c) (
  UInt32,
  Int32
) -> UnsafeMutableRawPointer?

typealias IndigoHIDArbitraryFn = @convention(c) (
  UInt32,
  UInt32,
  Int32
) -> UnsafeMutableRawPointer?

typealias IndigoScrollFn = @convention(c) (
  UInt32,
  Double,
  Double,
  Double
) -> UnsafeMutableRawPointer?

typealias SendMessageIMP = @convention(c) (
  AnyObject,
  Selector,
  UnsafeMutableRawPointer,
  Bool,
  DispatchQueue?,
  AnyObject?
) -> Void

// MARK: - Dynamic Framework Loader

struct SimulatorFrameworks {
  let simKitHandle: UnsafeMutableRawPointer
  let mouseFn: IndigoMouseFn
  let buttonFn: IndigoButtonFn
  let keyArbitraryFn: IndigoKeyboardArbitraryFn
  let hidArbitraryFn: IndigoHIDArbitraryFn?
  let scrollFn: IndigoScrollFn?
  let hidClientClass: AnyClass
  let serviceContextClass: AnyClass
  let developerDir: String

  static func resolveDeveloperDir() -> String {
    if let envDir = ProcessInfo.processInfo.environment["DEVELOPER_DIR"], !envDir.isEmpty {
      return envDir
    }
    let candidates = [
      "/Applications/Xcode.app/Contents/Developer",
      "/Applications/Xcode-beta.app/Contents/Developer",
    ]
    for dir in candidates where FileManager.default.fileExists(atPath: dir) {
      return dir
    }
    return "/Applications/Xcode.app/Contents/Developer"
  }

  static func load() throws -> SimulatorFrameworks {
    let devDir = resolveDeveloperDir()
    let coreSimCandidates = [
      "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator",
      "\(devDir)/Library/PrivateFrameworks/CoreSimulator.framework/CoreSimulator",
    ]
    var coreLoaded = false
    for path in coreSimCandidates {
      if dlopen(path, RTLD_NOW | RTLD_GLOBAL) != nil {
        coreLoaded = true
        break
      }
    }
    guard coreLoaded else {
      throw BridgeError("Could not load CoreSimulator.framework")
    }

    let simKitCandidates = [
      "\(devDir)/Library/PrivateFrameworks/SimulatorKit.framework/SimulatorKit",
      "/Applications/Xcode.app/Contents/Developer/Library/PrivateFrameworks/SimulatorKit.framework/SimulatorKit",
      "/Library/Developer/PrivateFrameworks/SimulatorKit.framework/SimulatorKit",
    ]
    var simKitHandle: UnsafeMutableRawPointer? = nil
    for path in simKitCandidates {
      if let handle = dlopen(path, RTLD_NOW | RTLD_GLOBAL) {
        simKitHandle = handle
        break
      }
    }
    guard let handle = simKitHandle else {
      throw BridgeError("Could not load SimulatorKit.framework (checked under \(devDir))")
    }

    guard let mouseSym = dlsym(handle, "IndigoHIDMessageForMouseNSEvent"),
          let buttonSym = dlsym(handle, "IndigoHIDMessageForButton"),
          let keySym = dlsym(handle, "IndigoHIDMessageForKeyboardArbitrary") else {
      throw BridgeError("Required IndigoHID symbols not found in SimulatorKit.framework")
    }
    let hidArbSym = dlsym(handle, "IndigoHIDMessageForHIDArbitrary")
    let scrollSym = dlsym(handle, "IndigoHIDMessageForScrollEvent")

    guard let svcCls = NSClassFromString("SimServiceContext") else {
      throw BridgeError("SimServiceContext class not found")
    }
    guard let hidCls = NSClassFromString("_TtC12SimulatorKit24SimDeviceLegacyHIDClient")
            ?? NSClassFromString("SimDeviceLegacyHIDClient") else {
      throw BridgeError("SimDeviceLegacyHIDClient class not found")
    }

    return SimulatorFrameworks(
      simKitHandle: handle,
      mouseFn: unsafeBitCast(mouseSym, to: IndigoMouseFn.self),
      buttonFn: unsafeBitCast(buttonSym, to: IndigoButtonFn.self),
      keyArbitraryFn: unsafeBitCast(keySym, to: IndigoKeyboardArbitraryFn.self),
      hidArbitraryFn: hidArbSym.map { unsafeBitCast($0, to: IndigoHIDArbitraryFn.self) },
      scrollFn: scrollSym.map { unsafeBitCast($0, to: IndigoScrollFn.self) },
      hidClientClass: hidCls,
      serviceContextClass: svcCls,
      developerDir: devDir
    )
  }

  func findDevice(udidString: String) throws -> AnyObject {
    guard let uuid = UUID(uuidString: udidString) else {
      throw BridgeError("Invalid simulator UDID: \(udidString)")
    }
    var err: NSError? = nil
    let svcType = unsafeBitCast(serviceContextClass, to: SimServiceContextProto.Type.self)
    guard let ctx = svcType.sharedServiceContext(forDeveloperDir: developerDir, error: &err) else {
      throw BridgeError("sharedServiceContext failed: \(err?.localizedDescription ?? "unknown")")
    }
    let ctxObj = unsafeBitCast(ctx, to: SimServiceContextProto.self)
    guard let deviceSet = ctxObj.defaultDeviceSetWithError(&err) else {
      throw BridgeError("defaultDeviceSet failed: \(err?.localizedDescription ?? "unknown")")
    }
    let setObj = unsafeBitCast(deviceSet, to: SimDeviceSetProto.self)
    let byUDID = setObj.devicesByUDID
    if let dev = byUDID[uuid as NSUUID] as AnyObject? {
      return dev
    }
    for (k, v) in byUDID {
      if String(describing: k).caseInsensitiveCompare(udidString) == .orderedSame {
        return v as AnyObject
      }
    }
    throw BridgeError("Simulator device not found: \(udidString)")
  }
}

struct BridgeError: Error, CustomStringConvertible {
  let message: String
  init(_ message: String) { self.message = message }
  var description: String { message }
}

// MARK: - Heap-Copied Objective-C Block Helper

/// Copies a Swift `@convention(block)` closure onto the heap using `_Block_copy`
/// so Objective-C frameworks can safely retain and invoke it asynchronously
/// without triggering Swift's `@noescape` block escape trap.
final class RetainedObjCBlock {
  private var ptr: UnsafeMutableRawPointer?

  init<T>(_ block: T) {
    let raw = unsafeBitCast(block, to: UnsafeRawPointer.self)
    self.ptr = _Block_copy(raw)
  }

  var asAnyObject: AnyObject? {
    guard let p = ptr else { return nil }
    return unsafeBitCast(p, to: AnyObject.self)
  }

  func release() {
    if let p = ptr {
      _Block_release(p)
      ptr = nil
    }
  }

  deinit {
    release()
  }
}

// MARK: - HID Input Controller

final class IndigoInputController {
  private let fw: SimulatorFrameworks
  private let clientObj: AnyObject
  private let sendSel: Selector
  private let sendImp: SendMessageIMP
  private let completionQueue = DispatchQueue(label: "aura.sim.hid")
  private let completionBlock: RetainedObjCBlock
  private let target: UInt32 = 0x32 // Primary iPhone touch target

  // NSEventType raw values expected by IndigoHIDMessageForMouseNSEvent
  private let nsLeftMouseDown: Int32 = 1
  private let nsLeftMouseUp: Int32 = 2
  private let nsLeftMouseDragged: Int32 = 6

  // IndigoHID button codes used by Apple Simulator.app
  private let homeButtonCode: Int32 = 0x191
  private let lockButtonCode: Int32 = 1
  private let volumeUpButtonCode: Int32 = 2
  private let volumeDownButtonCode: Int32 = 3

  init(fw: SimulatorFrameworks, device: AnyObject) throws {
    self.fw = fw
    var err: NSError? = nil
    let allocSel = NSSelectorFromString("alloc")
    let initSel = NSSelectorFromString("initWithDevice:error:")
    let clsObj = fw.hidClientClass as AnyObject
    guard let allocated = clsObj.perform(allocSel)?.takeUnretainedValue() else {
      throw BridgeError("Failed to allocate SimDeviceLegacyHIDClient")
    }
    typealias InitIMP = @convention(c) (AnyObject, Selector, AnyObject, AutoreleasingUnsafeMutablePointer<NSError?>?) -> AnyObject?
    let imp = allocated.method(for: initSel)
    let fn = unsafeBitCast(imp, to: InitIMP.self)
    let initialized = withUnsafeMutablePointer(to: &err) { errPtr -> AnyObject? in
      let autorelPtr = AutoreleasingUnsafeMutablePointer<NSError?>(errPtr)
      return fn(allocated, initSel, device, autorelPtr)
    }
    guard let obj = initialized else {
      throw BridgeError("SimDeviceLegacyHIDClient init failed: \(err?.localizedDescription ?? "unknown")")
    }

    let sel = NSSelectorFromString("sendWithMessage:freeWhenDone:completionQueue:completion:")
    guard obj.responds(to: sel),
          let cls: AnyClass = object_getClass(obj),
          let rawImp = class_getMethodImplementation(cls, sel) else {
      throw BridgeError("SimDeviceLegacyHIDClient does not implement sendWithMessage:freeWhenDone:completionQueue:completion:")
    }

    self.clientObj = obj
    self.sendSel = sel
    self.sendImp = unsafeBitCast(rawImp, to: SendMessageIMP.self)

    let cb: @convention(block) (NSError?) -> Void = { error in
      if let err = error {
        let escaped = err.localizedDescription.replacingOccurrences(of: "\"", with: "\\\"")
        logStderr("{\"hidError\":\"\(escaped)\"}")
      }
    }
    self.completionBlock = RetainedObjCBlock(cb)
  }

  private func sendRaw(_ msg: UnsafeMutableRawPointer?) {
    guard let ptr = msg else { return }
    sendImp(clientObj, sendSel, ptr, true, completionQueue, completionBlock.asAnyObject)
  }

  func sendTouch(phase: String, normX: Double, normY: Double) {
    let clampedX = max(0.0, min(1.0, normX))
    let clampedY = max(0.0, min(1.0, normY))
    var pt = CGPoint(x: clampedX, y: clampedY)
    let eventType: Int32
    switch phase {
    case "down":
      eventType = nsLeftMouseDown
    case "move":
      eventType = nsLeftMouseDragged
    default:
      eventType = nsLeftMouseUp
    }
    let msg = fw.mouseFn(&pt, nil, target, eventType, 0, CGSize(width: 1.0, height: 1.0))
    sendRaw(msg)
  }

  func sendTap(normX: Double, normY: Double) {
    sendTouch(phase: "down", normX: normX, normY: normY)
    usleep(35_000)
    sendTouch(phase: "up", normX: normX, normY: normY)
  }

  func sendSwipe(x1: Double, y1: Double, x2: Double, y2: Double, durationMs: Int) {
    // IndigoHIDMessageForMouseNSEvent drops drag events arriving <16 ms apart.
    let steps = max(4, min(40, durationMs / 18))
    let stepUs = UInt32(max(18_000, (durationMs * 1000) / steps))
    sendTouch(phase: "down", normX: x1, normY: y1)
    for i in 1..<steps {
      let t = Double(i) / Double(steps)
      let x = x1 + (x2 - x1) * t
      let y = y1 + (y2 - y1) * t
      usleep(stepUs)
      sendTouch(phase: "move", normX: x, normY: y)
    }
    usleep(stepUs)
    sendTouch(phase: "up", normX: x2, normY: y2)
  }

  func sendScroll(normX: Double, normY: Double, deltaX: Double, deltaY: Double) {
    // Prefer native IndigoHID scroll event when available; also map large wheel
    // impulses cleanly so both UIKit scroll views and SpringBoard respond.
    if let scrollFn = fw.scrollFn {
      // Browser wheel deltaY > 0 means scroll down (content moves up -> negative Indigo dy).
      let scale = 0.25
      let msg = scrollFn(1, -deltaX * scale, -deltaY * scale, 0.0)
      if msg != nil {
        sendRaw(msg)
        return
      }
    }
    // Fallback: short touch drag centered at pointer location.
    let dx = max(-0.22, min(0.22, -deltaX / 600.0))
    let dy = max(-0.22, min(0.22, -deltaY / 600.0))
    if abs(dx) < 0.005 && abs(dy) < 0.005 { return }
    let x1 = max(0.05, min(0.95, normX))
    let y1 = max(0.05, min(0.95, normY))
    let x2 = max(0.02, min(0.98, x1 + dx))
    let y2 = max(0.02, min(0.98, y1 + dy))
    sendSwipe(x1: x1, y1: y1, x2: x2, y2: y2, durationMs: 90)
  }

  func sendButton(_ button: String) {
    switch button {
    case "home":
      sendRaw(fw.buttonFn(homeButtonCode, 1, Int32(target)))
      usleep(40_000)
      sendRaw(fw.buttonFn(homeButtonCode, 2, Int32(target)))
    case "recents":
      // Swipe up from bottom edge slightly for Face ID app switcher gesture
      sendSwipe(x1: 0.5, y1: 0.99, x2: 0.5, y2: 0.68, durationMs: 280)
    case "back":
      // iOS left-edge swipe back gesture
      sendSwipe(x1: 0.02, y1: 0.5, x2: 0.72, y2: 0.5, durationMs: 220)
    case "power":
      sendRaw(fw.buttonFn(lockButtonCode, 1, Int32(target)))
      usleep(40_000)
      sendRaw(fw.buttonFn(lockButtonCode, 2, Int32(target)))
    case "volume-up":
      sendRaw(fw.buttonFn(volumeUpButtonCode, 1, Int32(target)))
      usleep(40_000)
      sendRaw(fw.buttonFn(volumeUpButtonCode, 2, Int32(target)))
    case "volume-down":
      sendRaw(fw.buttonFn(volumeDownButtonCode, 1, Int32(target)))
      usleep(40_000)
      sendRaw(fw.buttonFn(volumeDownButtonCode, 2, Int32(target)))
    default:
      break
    }
  }

  private func sendKeyUsage(_ usage: UInt32, shift: Bool = false, command: Bool = false) {
    if command {
      sendRaw(fw.keyArbitraryFn(0xE3, 1)) // Left GUI / Command down
    }
    if shift {
      sendRaw(fw.keyArbitraryFn(0xE1, 1)) // Left Shift down
    }
    sendRaw(fw.keyArbitraryFn(usage, 1))
    usleep(12_000)
    sendRaw(fw.keyArbitraryFn(usage, 2))
    if shift {
      sendRaw(fw.keyArbitraryFn(0xE1, 2))
    }
    if command {
      sendRaw(fw.keyArbitraryFn(0xE3, 2))
    }
  }

  func sendPasteShortcut() {
    sendKeyUsage(0x19 /* 'v' */, shift: false, command: true)
  }

  func sendKey(_ key: String) {
    switch key {
    case "Enter": sendKeyUsage(0x28)
    case "Escape": sendKeyUsage(0x29)
    case "Backspace": sendKeyUsage(0x2A)
    case "Tab": sendKeyUsage(0x2B)
    case "ArrowRight": sendKeyUsage(0x4F)
    case "ArrowLeft": sendKeyUsage(0x50)
    case "ArrowDown": sendKeyUsage(0x51)
    case "ArrowUp": sendKeyUsage(0x52)
    case "Paste": sendPasteShortcut()
    default:
      if key.count == 1 {
        sendText(key)
      }
    }
  }

  func sendText(_ text: String) {
    for ch in text {
      if let (usage, shift) = hidUsageForAscii(ch) {
        sendKeyUsage(usage, shift: shift)
        usleep(8_000)
      }
    }
  }

  private func hidUsageForAscii(_ ch: Character) -> (UInt32, Bool)? {
    guard let ascii = ch.asciiValue else { return nil }
    if ascii >= 97 && ascii <= 122 { // a-z
      return (UInt32(ascii - 97) + 0x04, false)
    }
    if ascii >= 65 && ascii <= 90 { // A-Z
      return (UInt32(ascii - 65) + 0x04, true)
    }
    switch ch {
    case "1": return (0x1E, false)
    case "2": return (0x1F, false)
    case "3": return (0x20, false)
    case "4": return (0x21, false)
    case "5": return (0x22, false)
    case "6": return (0x23, false)
    case "7": return (0x24, false)
    case "8": return (0x25, false)
    case "9": return (0x26, false)
    case "0": return (0x27, false)
    case "\n": return (0x28, false)
    case "\t": return (0x2B, false)
    case " ": return (0x2C, false)
    case "-": return (0x2D, false)
    case "_": return (0x2D, true)
    case "=": return (0x2E, false)
    case "+": return (0x2E, true)
    case "[": return (0x2F, false)
    case "{": return (0x2F, true)
    case "]": return (0x30, false)
    case "}": return (0x30, true)
    case "\\": return (0x31, false)
    case "|": return (0x31, true)
    case ";": return (0x33, false)
    case ":": return (0x33, true)
    case "'": return (0x34, false)
    case "\"": return (0x34, true)
    case "`": return (0x35, false)
    case "~": return (0x35, true)
    case ",": return (0x36, false)
    case "<": return (0x36, true)
    case ".": return (0x37, false)
    case ">": return (0x37, true)
    case "/": return (0x38, false)
    case "?": return (0x38, true)
    case "!": return (0x1E, true)
    case "@": return (0x1F, true)
    case "#": return (0x20, true)
    case "$": return (0x21, true)
    case "%": return (0x22, true)
    case "^": return (0x23, true)
    case "&": return (0x24, true)
    case "*": return (0x25, true)
    case "(": return (0x26, true)
    case ")": return (0x27, true)
    default: return nil
    }
  }
}

// MARK: - VideoToolbox Hardware H.264 Annex-B Encoder

final class H264HardwareEncoder {
  private var session: VTCompressionSession?
  private var configuredWidth: Int = 0
  private var configuredHeight: Int = 0
  private var frameIndex: Int64 = 0
  private let fps: Int
  private var forceNextKeyframe = true
  private let onEncoded: (Data, Int, Int, Bool) -> Void

  init(fps: Int, onEncoded: @escaping (Data, Int, Int, Bool) -> Void) {
    self.fps = max(1, min(60, fps))
    self.onEncoded = onEncoded
  }

  deinit {
    teardown()
  }

  func requestKeyframe() {
    forceNextKeyframe = true
  }

  func teardown() {
    if let s = session {
      VTCompressionSessionInvalidate(s)
      session = nil
    }
    configuredWidth = 0
    configuredHeight = 0
  }

  private func ensureSession(width: Int, height: Int) -> Bool {
    // H.264 requires even dimensions.
    let evenW = max(2, width & ~1)
    let evenH = max(2, height & ~1)
    if session != nil && configuredWidth == evenW && configuredHeight == evenH {
      return true
    }
    teardown()

    var newSession: VTCompressionSession?
    let encoderSpec: [CFString: Any] = [
      kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: true,
    ]
    let status = VTCompressionSessionCreate(
      allocator: kCFAllocatorDefault,
      width: Int32(evenW),
      height: Int32(evenH),
      codecType: kCMVideoCodecType_H264,
      encoderSpecification: encoderSpec as CFDictionary,
      imageBufferAttributes: nil,
      compressedDataAllocator: nil,
      outputCallback: nil,
      refcon: nil,
      compressionSessionOut: &newSession
    )
    guard status == noErr, let s = newSession else {
      return false
    }

    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_High_AutoLevel)
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: fps * 2))
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: NSNumber(value: 2.0))
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: fps))
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: 8_000_000))
    VTCompressionSessionPrepareToEncodeFrames(s)

    self.session = s
    self.configuredWidth = evenW
    self.configuredHeight = evenH
    self.forceNextKeyframe = true
    return true
  }

  func encode(surface: IOSurface, targetWidth: Int, targetHeight: Int) -> Bool {
    guard ensureSession(width: targetWidth, height: targetHeight), let s = session else {
      return false
    }
    var unmanagedBuf: Unmanaged<CVPixelBuffer>?
    let cvStatus = CVPixelBufferCreateWithIOSurface(
      kCFAllocatorDefault,
      surface,
      nil,
      &unmanagedBuf
    )
    guard cvStatus == kCVReturnSuccess, let pixelBuffer = unmanagedBuf?.takeRetainedValue() else {
      return false
    }

    let pts = CMTime(value: frameIndex, timescale: CMTimeScale(fps))
    let dur = CMTime(value: 1, timescale: CMTimeScale(fps))
    frameIndex += 1

    var frameProps: CFDictionary? = nil
    if forceNextKeyframe {
      frameProps = [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue] as CFDictionary
      forceNextKeyframe = false
    }

    let w = configuredWidth
    let h = configuredHeight
    let encStatus = VTCompressionSessionEncodeFrame(
      s,
      imageBuffer: pixelBuffer,
      presentationTimeStamp: pts,
      duration: dur,
      frameProperties: frameProps,
      infoFlagsOut: nil
    ) { [weak self] status, _, sampleBuffer in
      guard status == noErr, let sample = sampleBuffer, let self = self else { return }
      self.emitSampleBuffer(sample, width: w, height: h)
    }
    if encStatus != noErr {
      return false
    }
    VTCompressionSessionCompleteFrames(s, untilPresentationTimeStamp: pts)
    return true
  }

  private func emitSampleBuffer(_ sample: CMSampleBuffer, width: Int, height: Int) {
    guard let dataBuffer = CMSampleBufferGetDataBuffer(sample) else { return }

    var isKeyframe = true
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]],
       let first = attachments.first,
       let notSync = first[kCMSampleAttachmentKey_NotSync] as? Bool {
      isKeyframe = !notSync
    }

    let startCode: [UInt8] = [0x00, 0x00, 0x00, 0x01]
    var annexB = Data()

    // Prepend SPS + PPS parameter sets before every IDR keyframe so WebCodecs
    // VideoDecoder can configure and recover on any keyframe.
    if isKeyframe, let fmtDesc = CMSampleBufferGetFormatDescription(sample) {
      var paramCount = 0
      CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
        fmtDesc,
        parameterSetIndex: 0,
        parameterSetPointerOut: nil,
        parameterSetSizeOut: nil,
        parameterSetCountOut: &paramCount,
        nalUnitHeaderLengthOut: nil
      )
      for i in 0..<paramCount {
        var ptr: UnsafePointer<UInt8>?
        var size = 0
        let s = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
          fmtDesc,
          parameterSetIndex: i,
          parameterSetPointerOut: &ptr,
          parameterSetSizeOut: &size,
          parameterSetCountOut: nil,
          nalUnitHeaderLengthOut: nil
        )
        if s == noErr, let p = ptr, size > 0 {
          annexB.append(contentsOf: startCode)
          annexB.append(p, count: size)
        }
      }
    }

    var totalLen = 0
    var dataPtr: UnsafeMutablePointer<Int8>?
    guard CMBlockBufferGetDataPointer(
      dataBuffer,
      atOffset: 0,
      lengthAtOffsetOut: nil,
      totalLengthOut: &totalLen,
      dataPointerOut: &dataPtr
    ) == kCMBlockBufferNoErr, let base = dataPtr else {
      return
    }

    var offset = 0
    while offset + 4 <= totalLen {
      var naluLenBE: UInt32 = 0
      memcpy(&naluLenBE, base.advanced(by: offset), 4)
      let naluLen = Int(UInt32(bigEndian: naluLenBE))
      offset += 4
      if naluLen <= 0 || offset + naluLen > totalLen {
        break
      }
      annexB.append(contentsOf: startCode)
      annexB.append(UnsafeRawPointer(base.advanced(by: offset)).assumingMemoryBound(to: UInt8.self), count: naluLen)
      offset += naluLen
    }

    if !annexB.isEmpty {
      onEncoded(annexB, width, height, isKeyframe)
    }
  }
}

// MARK: - SimScreen / IOSurface Framebuffer Streamer

final class SurfaceStreamer {
  private let descriptor: AnyObject
  private let ciContext: CIContext
  private let colorSpace = CGColorSpaceCreateDeviceRGB()
  private let callbackQueue = DispatchQueue(label: "aura.sim.screen.cb", qos: .userInteractive)
  private let encodeQueue = DispatchQueue(label: "aura.sim.encode", qos: .userInteractive)
  private let writeLock = NSLock()
  private let screenCallbackUUID = NSUUID()
  private let damageCallbackUUID = NSUUID()
  private let surfaceCallbackUUID = NSUUID()
  private let minFrameIntervalNs: UInt64
  private let jpegQuality: CGFloat
  private let maxDim: CGFloat
  private var preferH264: Bool
  private var h264Encoder: H264HardwareEncoder?

  private var seq: UInt32 = 0
  private var lastEncodedNs: UInt64 = 0
  private var cachedSurface: IOSurface?
  private var lastSurfaceID: IOSurfaceID = 0
  private var lastSeed: UInt32 = 0
  private var encoding = false
  private var dirty = false
  private var trailingScheduled = false
  private var stopped = false
  private var registeredModernScreen = false
  private var registeredLegacyDamage = false
  private var registeredLegacySurface = false

  private(set) var currentWidth: Int = 393
  private(set) var currentHeight: Int = 852
  private var keepaliveTimer: DispatchSourceTimer?
  private var retainedBlocks: [RetainedObjCBlock] = []

  static func findDisplayDescriptor(device: AnyObject) -> AnyObject? {
    let ioSel = NSSelectorFromString("io")
    guard device.responds(to: ioSel),
          let io = device.perform(ioSel)?.takeUnretainedValue() else {
      return nil
    }
    let updateSel = NSSelectorFromString("updateIOPorts")
    if io.responds(to: updateSel) {
      _ = io.perform(updateSel)
    }
    let portsSel = NSSelectorFromString("ioPorts")
    guard io.responds(to: portsSel),
          let ports = io.perform(portsSel)?.takeUnretainedValue() as? NSArray else {
      return nil
    }
    let fbSel = NSSelectorFromString("framebufferSurface")
    let descSel = NSSelectorFromString("descriptor")
    let idSel = NSSelectorFromString("portIdentifier")

    var fallbackWithSurface: AnyObject? = nil
    var fallbackAny: AnyObject? = nil

    for item in ports {
      let portObj = item as AnyObject
      guard portObj.responds(to: descSel),
            let desc = portObj.perform(descSel)?.takeUnretainedValue(),
            desc.responds(to: fbSel) else {
        continue
      }
      let portId: String = portObj.responds(to: idSel)
        ? (portObj.perform(idSel)?.takeUnretainedValue() as? String ?? "")
        : ""
      if portId.localizedCaseInsensitiveContains("carplay") {
        continue
      }

      let surf = desc.perform(fbSel)?.takeUnretainedValue() as? IOSurface
      let hasActiveSurface = surf.map { IOSurfaceGetWidth($0) > 0 && IOSurfaceGetHeight($0) > 0 } ?? false

      if portId == "com.apple.framebuffer.display" {
        if hasActiveSurface {
          return desc
        }
        if fallbackAny == nil {
          fallbackAny = desc
        }
        continue
      }

      if portId.localizedCaseInsensitiveContains("framebuffer") || portId.localizedCaseInsensitiveContains("display") {
        if hasActiveSurface && fallbackWithSurface == nil {
          fallbackWithSurface = desc
        } else if fallbackAny == nil {
          fallbackAny = desc
        }
      } else if hasActiveSurface && fallbackWithSurface == nil {
        fallbackWithSurface = desc
      } else if fallbackAny == nil {
        fallbackAny = desc
      }
    }
    return fallbackWithSurface ?? fallbackAny
  }

  init(descriptor: AnyObject, fps: Int, jpegQuality: CGFloat, maxDim: CGFloat, preferH264: Bool) {
    self.descriptor = descriptor
    self.preferH264 = preferH264
    if let mtl = MTLCreateSystemDefaultDevice() {
      self.ciContext = CIContext(mtlDevice: mtl, options: [
        .useSoftwareRenderer: false,
        .cacheIntermediates: false,
      ])
    } else {
      self.ciContext = CIContext(options: [.cacheIntermediates: false])
    }
    self.minFrameIntervalNs = UInt64(1_000_000_000 / max(1, min(60, fps)))
    self.jpegQuality = jpegQuality
    self.maxDim = maxDim

    if preferH264 {
      self.h264Encoder = H264HardwareEncoder(fps: fps) { [weak self] annexB, w, h, isKey in
        guard let self = self, !self.stopped else { return }
        self.seq &+= 1
        self.writeLengthPrefixedAuraFrame(
          codec: 3 /* H264_ANNEXB */,
          isKeyframe: isKey,
          seq: self.seq,
          width: w,
          height: h,
          payload: annexB
        )
      }
    }
  }

  func requestKeyframe() {
    encodeQueue.async { [weak self] in
      guard let self = self, !self.stopped else { return }
      self.h264Encoder?.requestKeyframe()
      self.scheduleEncodeLocked(force: true)
    }
  }

  func start() {
    let regScreenSel = NSSelectorFromString(
      "registerScreenCallbacksWithUUID:callbackQueue:frameCallback:surfacesChangedCallback:propertiesChangedCallback:"
    )

    if descriptor.responds(to: regScreenSel) {
      typealias RegScreenIMP = @convention(c) (
        AnyObject, Selector, NSUUID, DispatchQueue, AnyObject?, AnyObject?, AnyObject?
      ) -> Void

      let frameCb: @convention(block) () -> Void = { [weak self] in
        self?.requestFrame(force: true)
      }
      let surfacesCb: @convention(block) (IOSurface?, IOSurface?) -> Void = { [weak self] primary, _ in
        guard let self = self else { return }
        self.encodeQueue.async {
          if let surf = primary {
            self.cachedSurface = surf
          }
          self.h264Encoder?.requestKeyframe()
          self.scheduleEncodeLocked(force: true)
        }
      }
      let propsCb: @convention(block) (AnyObject?) -> Void = { [weak self] _ in
        self?.requestFrame(force: true)
      }

      let retainedFrame = RetainedObjCBlock(frameCb)
      let retainedSurfaces = RetainedObjCBlock(surfacesCb)
      let retainedProps = RetainedObjCBlock(propsCb)
      retainedBlocks.append(contentsOf: [retainedFrame, retainedSurfaces, retainedProps])

      let imp = descriptor.method(for: regScreenSel)
      let fn = unsafeBitCast(imp, to: RegScreenIMP.self)
      fn(
        descriptor,
        regScreenSel,
        screenCallbackUUID,
        callbackQueue,
        retainedFrame.asAnyObject,
        retainedSurfaces.asAnyObject,
        retainedProps.asAnyObject
      )
      registeredModernScreen = true
    } else {
      typealias RegBlockIMP = @convention(c) (AnyObject, Selector, NSUUID, AnyObject) -> Void

      let damageSel = NSSelectorFromString("registerCallbackWithUUID:damageRectanglesCallback:")
      if descriptor.responds(to: damageSel) {
        let block: @convention(block) (AnyObject?) -> Void = { [weak self] _ in
          self?.requestFrame(force: true)
        }
        let retained = RetainedObjCBlock(block)
        retainedBlocks.append(retained)
        if let obj = retained.asAnyObject {
          let imp = descriptor.method(for: damageSel)
          let fn = unsafeBitCast(imp, to: RegBlockIMP.self)
          fn(descriptor, damageSel, damageCallbackUUID, obj)
          registeredLegacyDamage = true
        }
      }

      let surfaceSel = NSSelectorFromString("registerCallbackWithUUID:ioSurfacesChangeCallback:")
      if descriptor.responds(to: surfaceSel) {
        let block: @convention(block) (AnyObject?) -> Void = { [weak self] _ in
          self?.requestFrame(force: true)
        }
        let retained = RetainedObjCBlock(block)
        retainedBlocks.append(retained)
        if let obj = retained.asAnyObject {
          let imp = descriptor.method(for: surfaceSel)
          let fn = unsafeBitCast(imp, to: RegBlockIMP.self)
          fn(descriptor, surfaceSel, surfaceCallbackUUID, obj)
          registeredLegacySurface = true
        }
      }
    }

    requestFrame(force: true)

    let t = DispatchSource.makeTimerSource(queue: encodeQueue)
    t.schedule(deadline: .now() + .milliseconds(500), repeating: .milliseconds(1_000))
    t.setEventHandler { [weak self] in
      self?.checkSeedLocked()
    }
    t.resume()
    self.keepaliveTimer = t
  }

  func stop() {
    stopped = true
    keepaliveTimer?.cancel()
    keepaliveTimer = nil
    h264Encoder?.teardown()
    h264Encoder = nil

    typealias UnregIMP = @convention(c) (AnyObject, Selector, NSUUID) -> Void

    if registeredModernScreen {
      let unregSel = NSSelectorFromString("unregisterScreenCallbacksWithUUID:")
      if descriptor.responds(to: unregSel) {
        let imp = descriptor.method(for: unregSel)
        let fn = unsafeBitCast(imp, to: UnregIMP.self)
        fn(descriptor, unregSel, screenCallbackUUID)
      }
      registeredModernScreen = false
    }

    if registeredLegacyDamage {
      let unregDamageSel = NSSelectorFromString("unregisterDamageRectanglesCallbackWithUUID:")
      if descriptor.responds(to: unregDamageSel) {
        let imp = descriptor.method(for: unregDamageSel)
        let fn = unsafeBitCast(imp, to: UnregIMP.self)
        fn(descriptor, unregDamageSel, damageCallbackUUID)
      }
      registeredLegacyDamage = false
    }

    if registeredLegacySurface {
      let unregSurfaceSel = NSSelectorFromString("unregisterCallbackWithUUID:")
      if descriptor.responds(to: unregSurfaceSel) {
        let imp = descriptor.method(for: unregSurfaceSel)
        let fn = unsafeBitCast(imp, to: UnregIMP.self)
        fn(descriptor, unregSurfaceSel, surfaceCallbackUUID)
      }
      registeredLegacySurface = false
    }

    for block in retainedBlocks {
      block.release()
    }
    retainedBlocks.removeAll()
  }

  func readCurrentSurface() -> IOSurface? {
    let fbSel = NSSelectorFromString("framebufferSurface")
    if descriptor.responds(to: fbSel),
       let unmanaged = descriptor.perform(fbSel),
       let surf = unmanaged.takeUnretainedValue() as? IOSurface,
       IOSurfaceGetWidth(surf) > 0 && IOSurfaceGetHeight(surf) > 0 {
      return surf
    }
    return cachedSurface
  }

  private func checkSeedLocked() {
    guard !stopped, !encoding else { return }
    guard let surface = readCurrentSurface() else { return }
    let surfID = IOSurfaceGetID(surface)
    let seed = IOSurfaceGetSeed(surface)
    if surfID != lastSurfaceID || seed != lastSeed || dirty {
      scheduleEncodeLocked(force: false)
    }
  }

  private func requestFrame(force: Bool) {
    encodeQueue.async { [weak self] in
      self?.scheduleEncodeLocked(force: force)
    }
  }

  private func scheduleEncodeLocked(force: Bool) {
    guard !stopped else { return }
    if encoding {
      dirty = true
      return
    }
    let now = DispatchTime.now().uptimeNanoseconds
    if lastEncodedNs > 0 {
      let elapsed = now &- lastEncodedNs
      if elapsed < minFrameIntervalNs {
        dirty = true
        if !trailingScheduled {
          trailingScheduled = true
          let waitNs = minFrameIntervalNs &- elapsed
          encodeQueue.asyncAfter(deadline: .now() + .nanoseconds(Int(waitNs))) { [weak self] in
            guard let self = self else { return }
            self.trailingScheduled = false
            if !self.stopped && self.dirty {
              self.scheduleEncodeLocked(force: true)
            }
          }
        }
        return
      }
    }
    encodeCurrentSurfaceLocked(force: force)
  }

  private func encodeCurrentSurfaceLocked(force: Bool) {
    guard !stopped else { return }
    guard let surface = readCurrentSurface() else { return }
    let surfW = IOSurfaceGetWidth(surface)
    let surfH = IOSurfaceGetHeight(surface)
    guard surfW > 0, surfH > 0 else { return }

    let surfID = IOSurfaceGetID(surface)
    let seed = IOSurfaceGetSeed(surface)
    if !force && surfID == lastSurfaceID && seed == lastSeed {
      return
    }

    encoding = true
    dirty = false
    lastEncodedNs = DispatchTime.now().uptimeNanoseconds
    lastSurfaceID = surfID
    lastSeed = seed

    let longest = CGFloat(max(surfW, surfH))
    var outW = surfW
    var outH = surfH
    if longest > maxDim {
      let scale = maxDim / longest
      outW = max(2, Int(round(CGFloat(surfW) * scale)) & ~1)
      outH = max(2, Int(round(CGFloat(surfH) * scale)) & ~1)
    } else {
      outW = max(2, outW & ~1)
      outH = max(2, outH & ~1)
    }
    currentWidth = outW
    currentHeight = outH

    var encodedWithH264 = false
    if preferH264, let enc = h264Encoder {
      encodedWithH264 = enc.encode(surface: surface, targetWidth: outW, targetHeight: outH)
      if !encodedWithH264 {
        // Fall back permanently to GPU JPEG if VideoToolbox fails on this host.
        preferH264 = false
        h264Encoder?.teardown()
        h264Encoder = nil
      }
    }

    if !encodedWithH264 {
      autoreleasepool {
        var image = CIImage(ioSurface: surface)
        if outW != surfW || outH != surfH {
          let sx = CGFloat(outW) / CGFloat(surfW)
          let sy = CGFloat(outH) / CGFloat(surfH)
          if let lanczos = CIFilter(name: "CILanczosScaleTransform") {
            lanczos.setValue(image, forKey: kCIInputImageKey)
            lanczos.setValue(sy, forKey: kCIInputScaleKey)
            lanczos.setValue(sx / sy, forKey: kCIInputAspectRatioKey)
            if let scaled = lanczos.outputImage {
              image = scaled
            } else {
              image = image.transformed(by: CGAffineTransform(scaleX: sx, y: sy))
            }
          } else {
            image = image.transformed(by: CGAffineTransform(scaleX: sx, y: sy))
          }
        }
        let options: [CIImageRepresentationOption: Any] = [
          kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: jpegQuality,
        ]
        if let jpegData = ciContext.jpegRepresentation(of: image, colorSpace: colorSpace, options: options) {
          seq &+= 1
          writeLengthPrefixedAuraFrame(codec: 2 /* JPEG */, isKeyframe: true, seq: seq, width: outW, height: outH, payload: jpegData)
        }
      }
    }

    encoding = false
    if dirty && !stopped {
      scheduleEncodeLocked(force: true)
    }
  }

  private func writeLengthPrefixedAuraFrame(
    codec: UInt8,
    isKeyframe: Bool,
    seq: UInt32,
    width: Int,
    height: Int,
    payload: Data
  ) {
    let auraLen = 16 + payload.count
    var header = Data(count: 4 + 16)
    header.withUnsafeMutableBytes { raw in
      let p = raw.bindMemory(to: UInt8.self)
      let totalBE = UInt32(auraLen).bigEndian
      withUnsafeBytes(of: totalBE) { src in
        for i in 0..<4 { p[i] = src[i] }
      }
      p[4] = 0x41 // A
      p[5] = 0x55 // U
      p[6] = 0x52 // R
      p[7] = 0x41 // A
      p[8] = 1    // version
      p[9] = codec
      p[10] = isKeyframe ? 1 : 0
      p[11] = 0
      let seqBE = seq.bigEndian
      withUnsafeBytes(of: seqBE) { src in
        for i in 0..<4 { p[12 + i] = src[i] }
      }
      let wBE = UInt16(clamping: width).bigEndian
      withUnsafeBytes(of: wBE) { src in
        p[16] = src[0]; p[17] = src[1]
      }
      let hBE = UInt16(clamping: height).bigEndian
      withUnsafeBytes(of: hBE) { src in
        p[18] = src[0]; p[19] = src[1]
      }
    }

    writeLock.lock()
    defer { writeLock.unlock() }
    FileHandle.standardOutput.write(header)
    FileHandle.standardOutput.write(payload)
  }
}

// MARK: - Headless iOS Simulator Accessibility Tree Walker

final class AXPBridgeDelegate: NSObject {
  private let device: AnyObject
  private let queue = DispatchQueue(label: "aura.sim.axp")
  private var retainedOuterBlocks: [RetainedObjCBlock] = []

  init(device: AnyObject) {
    self.device = device
  }

  private func makeCallbackObject() -> AnyObject {
    let dev = self.device
    let q = self.queue
    let block: @convention(block) (AnyObject) -> AnyObject? = { request in
      let sem = DispatchSemaphore(value: 0)
      var outResp: AnyObject? = nil
      let sel = NSSelectorFromString("sendAccessibilityRequestAsync:completionQueue:completionHandler:")
      typealias SendAxIMP = @convention(c) (AnyObject, Selector, AnyObject, DispatchQueue, AnyObject) -> Void
      let cb: @convention(block) (AnyObject?) -> Void = { resp in
        outResp = resp
        sem.signal()
      }
      let retained = RetainedObjCBlock(cb)
      if let cbObj = retained.asAnyObject {
        unsafeBitCast(dev.method(for: sel), to: SendAxIMP.self)(dev, sel, request, q, cbObj)
        _ = sem.wait(timeout: .now() + 2.5)
      }
      retained.release()
      return outResp
    }
    let retainedOuter = RetainedObjCBlock(block)
    retainedOuterBlocks.append(retainedOuter)
    return retainedOuter.asAnyObject!
  }

  @objc(accessibilityTranslationDelegateBridgeCallbackWithToken:)
  func accessibilityTranslationDelegateBridgeCallback(withToken token: String) -> AnyObject {
    makeCallbackObject()
  }

  @objc(accessibilityTranslationDelegateBridgeCallback)
  func accessibilityTranslationDelegateBridgeCallback() -> AnyObject {
    makeCallbackObject()
  }

  @objc(accessibilityTranslationRootParentWithToken:)
  func accessibilityTranslationRootParent(withToken token: String) -> AnyObject? { nil }

  @objc(accessibilityTranslationRootParent)
  func accessibilityTranslationRootParent() -> AnyObject? { nil }

  @objc(accessibilityTranslationConvertPlatformFrameToSystem:withToken:)
  func accessibilityTranslationConvertPlatformFrameToSystem(_ frame: CGRect, withToken token: String) -> CGRect {
    frame
  }

  @objc(accessibilityTranslationConvertPlatformFrameToSystem:)
  func accessibilityTranslationConvertPlatformFrameToSystem(_ frame: CGRect) -> CGRect {
    frame
  }

  @objc(accessibilityTranslationConvertPlatformFrame:toContextId:withToken:)
  func accessibilityTranslationConvertPlatformFrame(_ frame: CGRect, toContextId contextId: UInt32, withToken token: String) -> CGRect {
    frame
  }

  @objc(accessibilityTranslationConvertPlatformFrame:toContextId:)
  func accessibilityTranslationConvertPlatformFrame(_ frame: CGRect, toContextId contextId: UInt32) -> CGRect {
    frame
  }
}

func dumpIosAccessibilityTree(device: AnyObject) throws -> [String: Any] {
  _ = dlopen("/System/Library/PrivateFrameworks/AccessibilityPlatformTranslation.framework/AccessibilityPlatformTranslation", RTLD_NOW | RTLD_GLOBAL)
  guard let translatorCls = NSClassFromString("AXPTranslator") as AnyObject? else {
    throw BridgeError("AccessibilityPlatformTranslation AXPTranslator unavailable")
  }
  let tokenSel = NSSelectorFromString("accessibilityPlatformTranslationToken")
  guard device.responds(to: tokenSel),
        let token = device.perform(tokenSel)?.takeUnretainedValue() as? String,
        !token.isEmpty else {
    throw BridgeError("Simulator device does not expose accessibilityPlatformTranslationToken")
  }

  var screenPixelW = 1179
  var screenPixelH = 2556
  if let desc = SurfaceStreamer.findDisplayDescriptor(device: device) {
    let s = SurfaceStreamer(descriptor: desc, fps: 1, jpegQuality: 0.5, maxDim: 960, preferH264: false)
    if let surf = s.readCurrentSurface() {
      screenPixelW = IOSurfaceGetWidth(surf)
      screenPixelH = IOSurfaceGetHeight(surf)
    }
  }

  let delegate = AXPBridgeDelegate(device: device)
  typealias SetBoolIMP = @convention(c) (AnyObject, Selector, Bool) -> Void
  let supSel = NSSelectorFromString("setSupportsDelegateTokens:")
  for selName in ["sharedInstance", "sharedmacOSInstance"] {
    let s = NSSelectorFromString(selName)
    if translatorCls.responds(to: s),
       let tr = translatorCls.perform(s)?.takeUnretainedValue() {
      if tr.responds(to: supSel) {
        unsafeBitCast(tr.method(for: supSel), to: SetBoolIMP.self)(tr, supSel, true)
      }
      let btdSel = NSSelectorFromString("setBridgeTokenDelegate:")
      if tr.responds(to: btdSel) { _ = tr.perform(btdSel, with: delegate) }
      let bdSel = NSSelectorFromString("setBridgeDelegate:")
      if tr.responds(to: bdSel) { _ = tr.perform(bdSel, with: delegate) }
    }
  }

  guard let translator = translatorCls.perform(NSSelectorFromString("sharedmacOSInstance"))?.takeUnretainedValue() else {
    throw BridgeError("AXPTranslator.sharedmacOSInstance unavailable")
  }

  let fmSel = NSSelectorFromString("frontmostApplicationWithDisplayId:bridgeDelegateToken:")
  typealias FrontmostIMP = @convention(c) (AnyObject, Selector, UInt32, NSString) -> AnyObject?
  guard translator.responds(to: fmSel),
        let appTrans = unsafeBitCast(translator.method(for: fmSel), to: FrontmostIMP.self)(translator, fmSel, 0, token as NSString) else {
    throw BridgeError("Could not query frontmost iOS Simulator application for accessibility")
  }
  appTrans.setValue(token, forKey: "bridgeDelegateToken")
  guard let rootEl = translator.perform(NSSelectorFromString("macPlatformElementFromTranslation:"), with: appTrans)?.takeUnretainedValue() else {
    throw BridgeError("Could not create macPlatformElementFromTranslation")
  }

  let valSel = NSSelectorFromString("accessibilityAttributeValue:")
  // Determine coordinate scale (AX frames are in iOS logical points; convert to
  // native pixel space so mobile_tap coordinates match mobile_screenshot).
  let rootSize = (rootEl.perform(valSel, with: "AXSize")?.takeUnretainedValue() as? NSValue)?.sizeValue ?? .zero
  let scaleX: Double = rootSize.width > 10 ? Double(screenPixelW) / Double(rootSize.width) : 3.0
  let scaleY: Double = rootSize.height > 10 ? Double(screenPixelH) / Double(rootSize.height) : 3.0

  var elements: [[String: Any]] = []
  let maxElements = 200
  let maxDepth = 12

  func walk(_ el: AnyObject, depth: Int) {
    if depth > maxDepth || elements.count >= maxElements { return }
    let role = el.perform(valSel, with: "AXRole")?.takeUnretainedValue() as? String ?? ""
    let subrole = el.perform(valSel, with: "AXSubrole")?.takeUnretainedValue() as? String ?? ""
    let title = el.perform(valSel, with: "AXTitle")?.takeUnretainedValue() as? String ?? ""
    let desc = el.perform(valSel, with: "AXDescription")?.takeUnretainedValue() as? String ?? ""
    let ident = el.perform(valSel, with: "AXIdentifier")?.takeUnretainedValue() as? String ?? ""
    let rawVal = el.perform(valSel, with: "AXValue")?.takeUnretainedValue()
    let valStr: String = {
      if let s = rawVal as? String { return s }
      if let n = rawVal as? NSNumber { return n.stringValue }
      return ""
    }()
    let enabled = (el.perform(valSel, with: "AXEnabled")?.takeUnretainedValue() as? NSNumber)?.boolValue ?? true
    let focused = (el.perform(valSel, with: "AXFocused")?.takeUnretainedValue() as? NSNumber)?.boolValue ?? false

    let pos = (el.perform(valSel, with: "AXPosition")?.takeUnretainedValue() as? NSValue)?.pointValue ?? .zero
    let size = (el.perform(valSel, with: "AXSize")?.takeUnretainedValue() as? NSValue)?.sizeValue ?? .zero

    let label = !desc.isEmpty ? desc : title
    let hasText = !label.isEmpty || !ident.isEmpty || !valStr.isEmpty
    let hasRect = size.width > 0 && size.height > 0

    if hasText && hasRect && role != "AXApplication" {
      let px = Int(round(Double(pos.x) * scaleX))
      let py = Int(round(Double(pos.y) * scaleY))
      let pw = Int(round(Double(size.width) * scaleX))
      let ph = Int(round(Double(size.height) * scaleY))
      let cx = max(0, min(screenPixelW, px + pw / 2))
      let cy = max(0, min(screenPixelH, py + ph / 2))
      let clickable = role == "AXButton" || role == "AXLink" || role == "AXCheckBox"
        || role == "AXTextField" || role == "AXTextArea" || role == "AXRadioButton"
        || role == "AXCell" || role == "AXSwitch" || subrole == "AXSwitch"

      elements.append([
        "index": elements.count,
        "role": subrole.isEmpty ? role : "\(role):\(subrole)",
        "label": label,
        "text": title.isEmpty ? valStr : title,
        "identifier": ident,
        "clickable": clickable,
        "enabled": enabled,
        "focused": focused,
        "bounds": ["x": px, "y": py, "width": pw, "height": ph],
        "center": ["x": cx, "y": cy],
      ])
    }

    if let kids = el.perform(valSel, with: "AXChildren")?.takeUnretainedValue() as? [AnyObject] {
      for k in kids {
        walk(k, depth: depth + 1)
        if elements.count >= maxElements { break }
      }
    }
  }

  walk(rootEl, depth: 0)
  return [
    "platform": "ios",
    "width": screenPixelW,
    "height": screenPixelH,
    "elementCount": elements.count,
    "elements": elements,
  ]
}

// MARK: - Input JSON Dispatcher

func handleInputCommand(
  jsonLine: String,
  hid: IndigoInputController,
  streamer: SurfaceStreamer?,
  width: Int,
  height: Int
) {
  guard let data = jsonLine.data(using: .utf8),
        let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
    return
  }

  if (obj["type"] as? String) == "request_keyframe" || (obj["kind"] as? String) == "request_keyframe" {
    streamer?.requestKeyframe()
    return
  }

  guard let kind = obj["kind"] as? String else {
    return
  }

  let explicitNormalized = (obj["normalized"] as? Bool) ?? false
  let hasExplicitDims = (obj["width"] as? NSNumber) != nil || (obj["height"] as? NSNumber) != nil
  let w = Double(max(1, (obj["width"] as? Int) ?? width))
  let h = Double(max(1, (obj["height"] as? Int) ?? height))

  func normCoord(_ raw: Any?, maxExtent: Double) -> Double {
    guard let v = (raw as? NSNumber)?.doubleValue else { return 0.5 }
    if explicitNormalized {
      return v
    }
    if !hasExplicitDims && v > 0.0 && v < 1.0 {
      return v
    }
    return v / maxExtent
  }

  switch kind {
  case "tap":
    hid.sendTap(normX: normCoord(obj["x"], maxExtent: w), normY: normCoord(obj["y"], maxExtent: h))
  case "touch":
    let phase = (obj["phase"] as? String) ?? "up"
    hid.sendTouch(phase: phase, normX: normCoord(obj["x"], maxExtent: w), normY: normCoord(obj["y"], maxExtent: h))
  case "swipe":
    let dur = (obj["durationMs"] as? Int) ?? 250
    hid.sendSwipe(
      x1: normCoord(obj["x1"], maxExtent: w),
      y1: normCoord(obj["y1"], maxExtent: h),
      x2: normCoord(obj["x2"], maxExtent: w),
      y2: normCoord(obj["y2"], maxExtent: h),
      durationMs: dur
    )
  case "scroll":
    let dx = (obj["deltaX"] as? NSNumber)?.doubleValue ?? 0.0
    let dy = (obj["deltaY"] as? NSNumber)?.doubleValue ?? 0.0
    hid.sendScroll(
      normX: normCoord(obj["x"], maxExtent: w),
      normY: normCoord(obj["y"], maxExtent: h),
      deltaX: dx,
      deltaY: dy
    )
  case "button":
    if let btn = obj["button"] as? String {
      hid.sendButton(btn)
    }
  case "key":
    if let k = obj["key"] as? String {
      hid.sendKey(k)
    }
  case "text":
    if let t = obj["text"] as? String {
      hid.sendText(t)
    }
  default:
    break
  }
}

// MARK: - CLI Entrypoint

func logStderr(_ msg: String) {
  if let data = (msg + "\n").data(using: .utf8) {
    FileHandle.standardError.write(data)
  }
}

do {
  let args = CommandLine.arguments
  guard args.count >= 2 else {
    logStderr("Usage: aura-sim-bridge <check|session <UDID>|input <UDID> <JSON>|accessibility <UDID>>")
    exit(2)
  }

  let cmd = args[1]
  let fw = try SimulatorFrameworks.load()

  if cmd == "check" {
    print("{\"ok\":true,\"coreSimulator\":true,\"simulatorKit\":true,\"videoToolbox\":true}")
    exit(0)
  }

  guard args.count >= 3 else {
    throw BridgeError("Missing simulator UDID")
  }
  let udid = args[2]
  let device = try fw.findDevice(udidString: udid)

  if cmd == "accessibility" {
    let result = try dumpIosAccessibilityTree(device: device)
    let jsonData = try JSONSerialization.data(withJSONObject: result, options: [])
    FileHandle.standardOutput.write(jsonData)
    FileHandle.standardOutput.write(Data([0x0A]))
    exit(0)
  }

  let hid = try IndigoInputController(fw: fw, device: device)

  if cmd == "input" {
    guard args.count >= 4 else {
      throw BridgeError("Missing JSON input payload")
    }
    var w = 393
    var h = 852
    if let desc = SurfaceStreamer.findDisplayDescriptor(device: device) {
      let s = SurfaceStreamer(descriptor: desc, fps: 1, jpegQuality: 0.7, maxDim: 960, preferH264: false)
      if let surf = s.readCurrentSurface() {
        w = IOSurfaceGetWidth(surf)
        h = IOSurfaceGetHeight(surf)
      }
    }
    handleInputCommand(jsonLine: args[3], hid: hid, streamer: nil, width: w, height: h)
    usleep(50_000)
    exit(0)
  }

  if cmd == "session" {
    var fps = 60
    var quality: CGFloat = 0.82
    var maxDim: CGFloat = 1280
    var preferH264 = false
    var idx = 3
    while idx + 1 < args.count {
      if args[idx] == "--fps", let v = Int(args[idx + 1]) { fps = v }
      else if args[idx] == "--quality", let v = Double(args[idx + 1]) { quality = CGFloat(v) }
      else if args[idx] == "--max-dim", let v = Double(args[idx + 1]) { maxDim = CGFloat(v) }
      else if args[idx] == "--codec" { preferH264 = args[idx + 1].lowercased() == "h264" }
      idx += 2
    }

    var streamer: SurfaceStreamer? = nil
    if let desc = SurfaceStreamer.findDisplayDescriptor(device: device) {
      let s = SurfaceStreamer(descriptor: desc, fps: fps, jpegQuality: quality, maxDim: maxDim, preferH264: preferH264)
      s.start()
      streamer = s
    }

    logStderr("{\"ready\":true,\"hid\":true,\"surface\":\(streamer != nil),\"codec\":\"\(preferH264 ? "h264" : "jpeg")\"}")

    DispatchQueue.global(qos: .userInteractive).async {
      while let line = readLine(strippingNewline: true) {
        if line.isEmpty { continue }
        handleInputCommand(
          jsonLine: line,
          hid: hid,
          streamer: streamer,
          width: streamer?.currentWidth ?? 393,
          height: streamer?.currentHeight ?? 852
        )
      }
      streamer?.stop()
      exit(0)
    }

    signal(SIGPIPE, SIG_IGN)
    RunLoop.main.run()
  }

  throw BridgeError("Unknown subcommand: \(cmd)")
} catch {
  logStderr("{\"error\":\"\(String(describing: error).replacingOccurrences(of: "\"", with: "\\\""))\"}")
  exit(1)
}
