export const FRAME_MAGIC_0 = 0x41; // 'A'
export const FRAME_MAGIC_1 = 0x55; // 'U'
export const FRAME_MAGIC_2 = 0x52; // 'R'
export const FRAME_MAGIC_3 = 0x41; // 'A'
export const FRAME_HEADER_BYTES = 16;
export const FRAME_PROTOCOL_VERSION = 1;

export const FrameCodec = {
  PNG: 1,
  JPEG: 2,
  H264_ANNEXB: 3,
  RGBA: 4,
} as const;

export type FrameCodecValue = (typeof FrameCodec)[keyof typeof FrameCodec];

export const FRAME_FLAG_KEYFRAME = 0x01;

export type DecodedVideoFramePacket = {
  version: number;
  codec: FrameCodecValue;
  flags: number;
  isKeyframe: boolean;
  seq: number;
  width: number;
  height: number;
  payload: Uint8Array;
};

export function encodeVideoFrame(input: {
  codec: FrameCodecValue;
  seq: number;
  width: number;
  height: number;
  payload: Uint8Array;
  isKeyframe?: boolean;
}): Uint8Array {
  const out = new Uint8Array(FRAME_HEADER_BYTES + input.payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = FRAME_MAGIC_0;
  out[1] = FRAME_MAGIC_1;
  out[2] = FRAME_MAGIC_2;
  out[3] = FRAME_MAGIC_3;
  out[4] = FRAME_PROTOCOL_VERSION;
  out[5] = input.codec;
  out[6] = input.isKeyframe ? FRAME_FLAG_KEYFRAME : 0;
  out[7] = 0; // reserved
  view.setUint32(8, input.seq >>> 0, false);
  view.setUint16(
    12,
    Math.max(0, Math.min(0xffff, Math.round(input.width))),
    false,
  );
  view.setUint16(
    14,
    Math.max(0, Math.min(0xffff, Math.round(input.height))),
    false,
  );
  out.set(input.payload, FRAME_HEADER_BYTES);
  return out;
}

export function decodeVideoFrame(
  raw: ArrayBuffer | Uint8Array,
): DecodedVideoFramePacket | null {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength < FRAME_HEADER_BYTES) {
    return null;
  }
  if (
    bytes[0] !== FRAME_MAGIC_0 ||
    bytes[1] !== FRAME_MAGIC_1 ||
    bytes[2] !== FRAME_MAGIC_2 ||
    bytes[3] !== FRAME_MAGIC_3
  ) {
    return null;
  }
  const version = bytes[4] ?? 0;
  if (version !== FRAME_PROTOCOL_VERSION) {
    return null;
  }
  const codec = bytes[5] as FrameCodecValue;
  if (
    codec !== FrameCodec.PNG &&
    codec !== FrameCodec.JPEG &&
    codec !== FrameCodec.H264_ANNEXB &&
    codec !== FrameCodec.RGBA
  ) {
    return null;
  }
  const flags = bytes[6] ?? 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const seq = view.getUint32(8, false);
  const width = view.getUint16(12, false);
  const height = view.getUint16(14, false);
  const payload = bytes.subarray(FRAME_HEADER_BYTES);
  return {
    version,
    codec,
    flags,
    isKeyframe: (flags & FRAME_FLAG_KEYFRAME) !== 0,
    seq,
    width,
    height,
    payload,
  };
}

export type HostPlatform = "darwin" | "win32" | "linux" | "other";

export type PlatformSupportInfo = {
  hostPlatform: HostPlatform;
  hostPlatformLabel: string;
  iosSimulator: {
    supported: boolean;
    available: boolean;
    reason?: string;
  };
  androidEmulator: {
    supported: boolean;
    adbAvailable: boolean;
    emulatorAvailable: boolean;
    runningGrpcCount: number;
    reason?: string;
  };
  webPreview: {
    supported: boolean;
  };
};

export type MobileDevicePlatform = "android" | "ios";

export type MobileDeviceState = "booted" | "shutdown" | "booting" | "offline";

export type MobileDeviceTransport =
  | "android-grpc"
  | "android-adb"
  | "ios-bridge"
  | "ios-simctl"
  | "none";

export type MobileDeviceEntry = {
  id: string;
  platform: MobileDevicePlatform;
  name: string;
  state: MobileDeviceState;
  runtime?: string;
  serial?: string;
  avdName?: string;
  udid?: string;
  transport: MobileDeviceTransport;
  grpcPort?: number;
  supportsDirectTouch: boolean;
};

export type MobileHardwareButton =
  | "home"
  | "back"
  | "recents"
  | "power"
  | "volume-up"
  | "volume-down";

export type MobileInputEvent =
  | { kind: "tap"; x: number; y: number }
  | {
      kind: "touch";
      phase: "down" | "move" | "up";
      x: number;
      y: number;
      pointerId?: number;
    }
  | {
      kind: "swipe";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      durationMs?: number;
    }
  | {
      kind: "scroll";
      x: number;
      y: number;
      deltaX: number;
      deltaY: number;
    }
  | { kind: "button"; button: MobileHardwareButton }
  | { kind: "text"; text: string }
  | { kind: "key"; key: string };

export type MobileAccessibilityBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type MobileAccessibilityElement = {
  index: number;
  role: string;
  label: string;
  text: string;
  identifier: string;
  clickable: boolean;
  enabled: boolean;
  focused: boolean;
  bounds: MobileAccessibilityBounds;
  center: { x: number; y: number };
};

export type MobileAccessibilityTree = {
  platform: MobileDevicePlatform;
  width: number;
  height: number;
  elementCount: number;
  elements: MobileAccessibilityElement[];
};

export type StreamClientMessage =
  | { type: "ack"; seq: number }
  | { type: "visibility"; visible: boolean }
  | { type: "input"; event: MobileInputEvent }
  | { type: "request_keyframe" };

export type StreamServerEvent =
  | {
      type: "ready";
      deviceId: string;
      platform: MobileDevicePlatform;
      transport: MobileDeviceTransport;
      supportsDirectTouch: boolean;
      width?: number;
      height?: number;
    }
  | {
      type: "stats";
      fps: number;
      droppedFrames: number;
      transport: MobileDeviceTransport;
    }
  | {
      type: "error";
      code: string;
      message: string;
    }
  | {
      type: "idle_timeout";
      deviceId: string;
      idleMs: number;
    };
