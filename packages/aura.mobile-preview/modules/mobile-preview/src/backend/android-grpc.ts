import { spawn } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  openSync,
  readFileSync,
} from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import http2 from "node:http2";
import os from "node:os";
import path from "node:path";
import type {
  MobileAccessibilityElement,
  MobileAccessibilityTree,
  MobileDeviceEntry,
  MobileHardwareButton,
  MobileInputEvent,
} from "../shared/frame-protocol";
import {
  normalizeHostPlatform,
  resolveAndroidAvdRunningDirs,
} from "./platform";

export type RunningAndroidEmulatorIni = {
  pid: number;
  serial: string;
  grpcPort: number;
  grpcToken: string;
  avdName: string;
  avdId: string;
  iniPath: string;
};

export type CapturedFrame = {
  bytes: Uint8Array;
  width: number;
  height: number;
  format: "png" | "jpeg" | "rgba" | "h264";
  isKeyframe?: boolean;
};

// Minimal protobuf wire helpers (zero external dependencies) for
// android.emulation.control.EmulatorController.

export function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

export function encodeSignedInt32Varint(value: number): Buffer {
  if (value >= 0) {
    return encodeVarint(value);
  }
  // Standard protobuf int32 negative encoding is 10-byte two's complement 64-bit varint.
  let big = BigInt.asUintN(64, BigInt(Math.trunc(value)));
  const bytes: number[] = [];
  while (big >= 0x80n) {
    bytes.push(Number((big & 0x7fn) | 0x80n));
    big >>= 7n;
  }
  bytes.push(Number(big));
  return Buffer.from(bytes);
}

function encodeTag(fieldNumber: number, wireType: number): Buffer {
  return encodeVarint((fieldNumber << 3) | wireType);
}

function encodeVarintField(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([
    encodeTag(fieldNumber, 0),
    encodeSignedInt32Varint(value),
  ]);
}

function encodeBytesField(fieldNumber: number, payload: Buffer): Buffer {
  return Buffer.concat([
    encodeTag(fieldNumber, 2),
    encodeVarint(payload.length),
    payload,
  ]);
}

function encodeStringField(fieldNumber: number, value: string): Buffer {
  return encodeBytesField(fieldNumber, Buffer.from(value, "utf8"));
}

type DecodedProtoField =
  | { fieldNumber: number; wireType: 0; value: bigint }
  | { fieldNumber: number; wireType: 2; value: Buffer };

export function decodeProtobufFields(buf: Buffer): DecodedProtoField[] {
  const fields: DecodedProtoField[] = [];
  let offset = 0;

  const readVarint = (): bigint => {
    let result = 0n;
    let shift = 0n;
    while (offset < buf.length) {
      const byte = buf[offset++]!;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result;
      }
      shift += 7n;
      if (shift > 70n) {
        throw new Error("Malformed protobuf varint");
      }
    }
    throw new Error("Truncated protobuf varint");
  };

  while (offset < buf.length) {
    const tag = Number(readVarint());
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 0) {
      fields.push({ fieldNumber, wireType: 0, value: readVarint() });
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 2) {
      const len = Number(readVarint());
      if (len < 0 || offset + len > buf.length) {
        throw new Error("Truncated protobuf length-delimited field");
      }
      const slice = buf.subarray(offset, offset + len);
      offset += len;
      fields.push({ fieldNumber, wireType: 2, value: slice });
    } else if (wireType === 5) {
      offset += 4;
    } else {
      throw new Error(`Unsupported protobuf wireType ${wireType}`);
    }
  }
  return fields;
}

export function encodeGrpcMessage(protobufBytes: Buffer): Buffer {
  const frame = Buffer.allocUnsafe(5 + protobufBytes.length);
  frame[0] = 0; // uncompressed
  frame.writeUInt32BE(protobufBytes.length, 1);
  protobufBytes.copy(frame, 5);
  return frame;
}

export function parseGrpcFrames(buffer: Buffer): {
  messages: Buffer[];
  remainder: Buffer;
} {
  const messages: Buffer[] = [];
  let offset = 0;
  while (offset + 5 <= buffer.length) {
    const compressed = buffer[offset]!;
    const length = buffer.readUInt32BE(offset + 1);
    if (offset + 5 + length > buffer.length) {
      break;
    }
    const body = buffer.subarray(offset + 5, offset + 5 + length);
    offset += 5 + length;
    if (compressed === 0) {
      messages.push(Buffer.from(body));
    }
  }
  return {
    messages,
    remainder:
      offset === 0
        ? buffer
        : offset >= buffer.length
          ? Buffer.alloc(0)
          : Buffer.from(buffer.subarray(offset)),
  };
}

export function encodeImageFormatRequest(input?: {
  format?: 0 | 1 | 2;
  width?: number;
  height?: number;
  display?: number;
}): Buffer {
  const parts: Buffer[] = [];
  // emulator_controller.proto ImageFormat:
  //   ImgFormat format = 1; (0 = PNG, 1 = RGB888, 2 = RGBA8888)
  //   Rotation rotation = 2;
  //   uint32 width = 3;
  //   uint32 height = 4;
  //   uint32 display = 5;
  const format = input?.format ?? 0;
  if (format !== 0) {
    parts.push(encodeVarintField(1, format));
  }
  if (input?.width && input.width > 0) {
    parts.push(encodeVarintField(3, Math.round(input.width)));
  }
  if (input?.height && input.height > 0) {
    parts.push(encodeVarintField(4, Math.round(input.height)));
  }
  if (input?.display && input.display > 0) {
    parts.push(encodeVarintField(5, Math.round(input.display)));
  }
  return Buffer.concat(parts);
}

export function decodeEmulatorImageMessage(
  payload: Buffer,
): CapturedFrame | null {
  const fields = decodeProtobufFields(payload);
  let width = 0;
  let height = 0;
  let formatEnum = 0;
  let imageBytes: Buffer | null = null;

  // emulator_controller.proto Image:
  //   ImageFormat format = 1; (submessage: format=1, rotation=2, width=3, height=4)
  //   uint32 width = 2; (deprecated)
  //   uint32 height = 3; (deprecated)
  //   bytes image = 4;
  //   uint32 seq = 5;
  //   uint64 timestampUs = 6;
  for (const field of fields) {
    if (field.fieldNumber === 1 && field.wireType === 2) {
      for (const sub of decodeProtobufFields(field.value)) {
        if (sub.fieldNumber === 1 && sub.wireType === 0) {
          formatEnum = Number(sub.value);
        } else if (sub.fieldNumber === 3 && sub.wireType === 0) {
          width = Number(sub.value);
        } else if (sub.fieldNumber === 4 && sub.wireType === 0) {
          height = Number(sub.value);
        }
      }
    } else if (field.fieldNumber === 2 && field.wireType === 0 && width === 0) {
      width = Number(field.value);
    } else if (
      field.fieldNumber === 3 &&
      field.wireType === 0 &&
      height === 0
    ) {
      height = Number(field.value);
    } else if (field.fieldNumber === 4 && field.wireType === 2) {
      imageBytes = field.value;
    }
  }

  if (!imageBytes || imageBytes.length === 0) {
    return null;
  }

  if (formatEnum === 0) {
    const dims = readPngDimensions(imageBytes);
    if (dims) {
      width = dims.width;
      height = dims.height;
    }
  }

  return {
    bytes: new Uint8Array(
      imageBytes.buffer,
      imageBytes.byteOffset,
      imageBytes.byteLength,
    ),
    width,
    height,
    format: formatEnum === 2 ? "rgba" : "png",
  };
}

export const ANDROID_TOUCH_EXPIRATION_NEVER_EXPIRE = 1;

export function encodeTouchEventRequest(
  touches: Array<{
    x: number;
    y: number;
    identifier?: number;
    pressure?: number;
    touchMajor?: number;
    touchMinor?: number;
    expiration?: number;
  }>,
  display = 0,
): Buffer {
  const parts: Buffer[] = [];
  for (const touch of touches) {
    const touchParts: Buffer[] = [
      encodeVarintField(1, Math.round(touch.x)),
      encodeVarintField(2, Math.round(touch.y)),
      encodeVarintField(3, touch.identifier ?? 0),
      encodeVarintField(4, touch.pressure ?? 1),
      encodeVarintField(5, touch.touchMajor ?? 1),
      encodeVarintField(6, touch.touchMinor ?? 1),
      encodeVarintField(
        7,
        touch.expiration ?? ANDROID_TOUCH_EXPIRATION_NEVER_EXPIRE,
      ),
    ];
    parts.push(encodeBytesField(1, Buffer.concat(touchParts)));
  }
  if (display > 0) {
    parts.push(encodeVarintField(2, display));
  }
  return Buffer.concat(parts);
}

export function encodeClipDataRequest(text: string): Buffer {
  return text.length > 0 ? encodeStringField(1, text) : Buffer.alloc(0);
}

export function encodeKeyboardEventRequest(input: {
  key?: string;
  text?: string;
  eventType?: 0 | 1 | 2;
}): Buffer {
  const parts: Buffer[] = [];
  // eventType: 0 = keydown, 1 = keyup, 2 = keypress
  if (input.eventType !== undefined && input.eventType !== 0) {
    parts.push(encodeVarintField(2, input.eventType));
  }
  if (input.key) {
    parts.push(encodeStringField(4, input.key));
  }
  if (input.text) {
    parts.push(encodeStringField(5, input.text));
  }
  return Buffer.concat(parts);
}

export function readPngDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  if (bytes.byteLength < 24) return null;
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

export function parseAndroidEmulatorIni(
  content: string,
  iniPath: string,
): RunningAndroidEmulatorIni | null {
  const kv = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    kv.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }

  const portStr = kv.get("grpc.port");
  const grpcPort = portStr ? Number(portStr) : Number.NaN;
  if (!Number.isInteger(grpcPort) || grpcPort <= 0 || grpcPort > 65535) {
    return null;
  }

  const base = path.basename(iniPath);
  const pidMatch = /^pid_(\d+)\.ini$/i.exec(base);
  const pid = pidMatch ? Number(pidMatch[1]) : 0;
  const serialPort = kv.get("port.serial");
  const serial = serialPort
    ? `emulator-${serialPort}`
    : `emulator-grpc-${grpcPort}`;
  const avdId = kv.get("avd.id") ?? kv.get("avd.name") ?? serial;
  const avdName = (kv.get("avd.name") ?? avdId).replace(/_/g, " ");

  return {
    pid,
    serial,
    grpcPort,
    grpcToken: kv.get("grpc.token") ?? "",
    avdName,
    avdId,
    iniPath,
  };
}

export async function discoverRunningAndroidEmulators(options?: {
  platform?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  tmpDir?: string;
}): Promise<RunningAndroidEmulatorIni[]> {
  const dirs = resolveAndroidAvdRunningDirs(options);
  const found: RunningAndroidEmulatorIni[] = [];
  const seenPorts = new Set<number>();

  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!/^pid_\d+\.ini$/i.test(name)) continue;
      const iniPath = path.join(dir, name);
      try {
        const content = await readFile(iniPath, "utf8");
        const parsed = parseAndroidEmulatorIni(content, iniPath);
        if (!parsed || seenPorts.has(parsed.grpcPort)) continue;
        // Verify process is alive if PID is known.
        if (parsed.pid > 0) {
          try {
            process.kill(parsed.pid, 0);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === "ESRCH") {
              continue;
            }
          }
        }
        seenPorts.add(parsed.grpcPort);
        found.push(parsed);
      } catch {
        // Ignore unreadable/stale ini entries.
      }
    }
  }
  return found;
}

const MAX_GRPC_RX_BUFFER_BYTES = 32 * 1024 * 1024;

export class AndroidEmulatorGrpcClient {
  private readonly baseUrl: string;
  private readonly authHeader: string | undefined;
  private unarySession: http2.ClientHttp2Session | null = null;
  private disposed = false;

  constructor(
    public readonly port: number,
    token: string,
  ) {
    this.baseUrl = `http://127.0.0.1:${port}`;
    this.authHeader = token.length > 0 ? `Bearer ${token}` : undefined;
  }

  close(): void {
    this.disposed = true;
    const session = this.unarySession;
    this.unarySession = null;
    if (session) {
      try {
        session.close();
      } catch {
        // ignore
      }
      try {
        session.destroy();
      } catch {
        // ignore
      }
    }
  }

  private getOrCreateUnarySession(): http2.ClientHttp2Session {
    if (
      this.unarySession &&
      !this.unarySession.closed &&
      !this.unarySession.destroyed
    ) {
      return this.unarySession;
    }
    const session = http2.connect(this.baseUrl);
    const clear = () => {
      if (this.unarySession === session) {
        this.unarySession = null;
      }
    };
    session.on("close", clear);
    session.on("error", clear);
    session.on("goaway", clear);
    this.unarySession = session;
    return session;
  }

  private buildHeaders(methodPath: string): http2.OutgoingHttpHeaders {
    const headers: http2.OutgoingHttpHeaders = {
      ":method": "POST",
      ":path": methodPath,
      "content-type": "application/grpc",
      te: "trailers",
    };
    if (this.authHeader) {
      headers.authorization = this.authHeader;
    }
    return headers;
  }

  private unaryCall(
    methodPath: string,
    payload: Buffer,
    timeoutMs = 5_000,
  ): Promise<Buffer> {
    if (this.disposed) {
      return Promise.reject(
        new Error(`Android Emulator gRPC client closed before ${methodPath}`),
      );
    }
    return new Promise((resolve, reject) => {
      const client = this.getOrCreateUnarySession();
      let settled = false;
      let req: http2.ClientHttp2Stream | null = null;

      const onSessionError = (err: Error) => finish(err);
      const onSessionClose = () => {
        if (!settled) {
          finish(
            new Error(`Android Emulator gRPC session closed on ${methodPath}`),
          );
        }
      };

      const finish = (err?: Error, data?: Buffer) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.off("error", onSessionError);
        client.off("close", onSessionClose);
        if (err && req && !req.destroyed) {
          try {
            req.close();
          } catch {
            // ignore
          }
          try {
            req.destroy();
          } catch {
            // ignore
          }
        }
        if (err) reject(err);
        else resolve(data ?? Buffer.alloc(0));
      };

      const timer = setTimeout(() => {
        finish(new Error(`Android Emulator gRPC timeout on ${methodPath}`));
      }, timeoutMs);

      client.on("error", onSessionError);
      client.on("close", onSessionClose);

      try {
        req = client.request(this.buildHeaders(methodPath));
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const chunks: Buffer[] = [];
      let grpcStatus: string | undefined;
      let grpcMessage: string | undefined;

      req.on("response", (headers) => {
        if (headers["grpc-status"] !== undefined) {
          grpcStatus = String(headers["grpc-status"]);
        }
        if (headers["grpc-message"] !== undefined) {
          grpcMessage = String(headers["grpc-message"]);
        }
      });
      req.on("trailers", (trailers) => {
        if (trailers["grpc-status"] !== undefined) {
          grpcStatus = String(trailers["grpc-status"]);
        }
        if (trailers["grpc-message"] !== undefined) {
          grpcMessage = String(trailers["grpc-message"]);
        }
      });
      req.on("data", (chunk: Buffer) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      req.on("end", () => {
        if (grpcStatus && grpcStatus !== "0") {
          finish(
            new Error(
              `Android Emulator gRPC error (${grpcStatus}): ${grpcMessage ?? methodPath}`,
            ),
          );
          return;
        }
        const combined = Buffer.concat(chunks);
        const { messages } = parseGrpcFrames(combined);
        finish(undefined, messages[0] ?? Buffer.alloc(0));
      });
      req.on("error", (err) => finish(err));

      req.end(encodeGrpcMessage(payload));
    });
  }

  async getScreenshotPng(): Promise<CapturedFrame> {
    const raw = await this.unaryCall(
      "/android.emulation.control.EmulatorController/getScreenshot",
      encodeImageFormatRequest({ format: 0 }),
      8_000,
    );
    const decoded = decodeEmulatorImageMessage(raw);
    if (!decoded) {
      throw new Error("Android Emulator gRPC returned an empty screenshot");
    }
    return decoded;
  }

  streamScreenshotPng(
    onFrame: (frame: CapturedFrame) => void,
    onError: (err: Error) => void,
    options?: { width?: number; height?: number },
  ): () => void {
    const client = http2.connect(this.baseUrl);
    let closed = false;
    let rxChunks: Buffer[] = [];
    let rxBytes = 0;
    let pingTimer: ReturnType<typeof setInterval> | null = null;

    const resetRx = () => {
      rxChunks = [];
      rxBytes = 0;
    };

    const stop = () => {
      if (closed) return;
      closed = true;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      resetRx();
      req.removeAllListeners("data");
      try {
        req.close();
      } catch {
        // ignore
      }
      try {
        req.destroy();
      } catch {
        // ignore
      }
      try {
        client.close();
      } catch {
        // ignore
      }
      try {
        client.destroy();
      } catch {
        // ignore
      }
    };

    const failStream = (err: Error) => {
      if (!closed) {
        stop();
        onError(err);
      }
    };

    client.on("error", (err) => failStream(err));
    client.on("goaway", () =>
      failStream(new Error("Android Emulator gRPC HTTP/2 GOAWAY")),
    );
    client.on("close", () =>
      failStream(new Error("Android Emulator gRPC HTTP/2 session closed")),
    );

    // Keep idle HTTP/2 gRPC connections alive and detect half-closed sockets
    // promptly instead of hanging or degrading on resume.
    pingTimer = setInterval(() => {
      if (closed || client.closed || client.destroyed) return;
      try {
        client.ping((err) => {
          if (err) {
            failStream(err);
          }
        });
      } catch (err) {
        failStream(err instanceof Error ? err : new Error(String(err)));
      }
    }, 20_000);
    pingTimer.unref?.();

    const req = client.request(
      this.buildHeaders(
        "/android.emulation.control.EmulatorController/streamScreenshot",
      ),
    );

    req.on("data", (chunk: Buffer) => {
      if (closed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) return;
      rxChunks.push(buf);
      rxBytes += buf.length;

      if (rxBytes > MAX_GRPC_RX_BUFFER_BYTES) {
        stop();
        onError(
          new Error(
            `Android Emulator gRPC stream buffer exceeded ${MAX_GRPC_RX_BUFFER_BYTES} bytes`,
          ),
        );
        return;
      }

      // Only flatten when we have at least the 5-byte gRPC prefix and enough
      // bytes for the first message, avoiding quadratic Buffer.concat per chunk.
      if (rxBytes < 5) return;
      let expectedLen: number;
      if (rxChunks[0] && rxChunks[0].length >= 5) {
        expectedLen = rxChunks[0].readUInt32BE(1);
      } else {
        const hdr = Buffer.allocUnsafe(5);
        let copied = 0;
        for (const c of rxChunks) {
          const take = Math.min(5 - copied, c.length);
          c.copy(hdr, copied, 0, take);
          copied += take;
          if (copied >= 5) break;
        }
        expectedLen = hdr.readUInt32BE(1);
      }
      if (rxBytes < 5 + expectedLen) return;

      const combined =
        rxChunks.length === 1 && rxChunks[0]
          ? rxChunks[0]
          : Buffer.concat(rxChunks, rxBytes);
      const parsed = parseGrpcFrames(combined);
      if (parsed.remainder.length > 0) {
        rxChunks = [parsed.remainder];
        rxBytes = parsed.remainder.length;
      } else {
        resetRx();
      }
      for (const message of parsed.messages) {
        try {
          const frame = decodeEmulatorImageMessage(message);
          if (frame) {
            onFrame(frame);
          }
        } catch {
          // Ignore single malformed frame.
        }
      }
    });

    req.on("end", () => {
      if (!closed) {
        stop();
        onError(new Error("Android Emulator gRPC streamScreenshot ended"));
      }
    });

    req.on("error", (err) => {
      if (!closed) {
        stop();
        onError(err);
      }
    });

    req.end(
      encodeGrpcMessage(
        encodeImageFormatRequest({
          format: 0,
          width: options?.width,
          height: options?.height,
        }),
      ),
    );

    return stop;
  }

  async sendTouch(
    touches: Array<{
      x: number;
      y: number;
      identifier?: number;
      pressure?: number;
      touchMajor?: number;
      touchMinor?: number;
      expiration?: number;
    }>,
  ): Promise<void> {
    await this.unaryCall(
      "/android.emulation.control.EmulatorController/sendTouch",
      encodeTouchEventRequest(touches),
      3_000,
    );
  }

  async sendKey(key: string): Promise<void> {
    await this.unaryCall(
      "/android.emulation.control.EmulatorController/sendKey",
      encodeKeyboardEventRequest({ key, eventType: 2 }),
      3_000,
    );
  }

  async sendText(text: string): Promise<void> {
    await this.unaryCall(
      "/android.emulation.control.EmulatorController/sendKey",
      encodeKeyboardEventRequest({ text, eventType: 2 }),
      3_000,
    );
  }

  async setClipboard(text: string): Promise<void> {
    await this.unaryCall(
      "/android.emulation.control.EmulatorController/setClipboard",
      encodeClipDataRequest(text),
      3_000,
    );
  }
}

// ADB fallback helpers

export type ParsedAdbDevice = {
  serial: string;
  state: "booted" | "booting" | "offline";
  model?: string;
};

export function parseAdbDevicesOutput(stdout: string): ParsedAdbDevice[] {
  const devices: ParsedAdbDevice[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) {
      continue;
    }
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const rawState = parts[1];
    if (!serial || !rawState) continue;
    const modelPart = parts.find((p) => p.startsWith("model:"));
    devices.push({
      serial,
      state: rawState === "device" ? "booted" : "offline",
      ...(modelPart
        ? { model: modelPart.slice("model:".length).replace(/_/g, " ") }
        : {}),
    });
  }
  return devices;
}

export function runBinaryCommand(
  command: string,
  args: string[],
  timeoutMs = 10_000,
): Promise<{ stdout: Buffer; stderr: string; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`Command "${command}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode,
      });
    });
  });
}

export function resolveAndroidSdkRoots(options?: {
  platform?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): string[] {
  const platform = normalizeHostPlatform(options?.platform ?? process.platform);
  const env = options?.env ?? process.env;
  const home = options?.homeDir ?? os.homedir();
  const roots = new Set<string>();

  for (const envKey of ["ANDROID_HOME", "ANDROID_SDK_ROOT"] as const) {
    const val = env[envKey]?.trim();
    if (val) roots.add(val);
  }

  if (platform === "darwin") {
    roots.add(path.join(home, "Library", "Android", "sdk"));
  } else if (platform === "win32") {
    if (env.LOCALAPPDATA) {
      roots.add(path.join(env.LOCALAPPDATA, "Android", "Sdk"));
    }
    roots.add(path.join(home, "AppData", "Local", "Android", "Sdk"));
  } else {
    roots.add(path.join(home, "Android", "Sdk"));
  }

  return [...roots];
}

/**
 * Resolve `adb` or `emulator` preferring the modern Android SDK location
 * (`$ANDROID_HOME/emulator/emulator`, `$ANDROID_HOME/platform-tools/adb`) over
 * PATH so legacy `sdk/tools/emulator` (x86_64 stub on Apple Silicon) is never
 * picked ahead of the real `sdk/emulator/emulator` binary.
 */
export function resolveAndroidBinaryPath(
  tool: "adb" | "emulator",
  options?: {
    platform?: string;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    existsFn?: (filePath: string) => boolean;
  },
): string {
  const platform = normalizeHostPlatform(options?.platform ?? process.platform);
  const ext = platform === "win32" ? ".exe" : "";
  const exists =
    options?.existsFn ??
    ((filePath: string) => {
      try {
        accessSync(
          filePath,
          platform === "win32" ? constants.F_OK : constants.X_OK,
        );
        return true;
      } catch {
        return false;
      }
    });

  const relSubpath =
    tool === "emulator"
      ? path.join("emulator", `emulator${ext}`)
      : path.join("platform-tools", `adb${ext}`);

  for (const sdkRoot of resolveAndroidSdkRoots(options)) {
    const candidate = path.join(sdkRoot, relSubpath);
    if (exists(candidate)) {
      return candidate;
    }
  }
  return tool;
}

export async function isCommandAvailable(
  command: string,
  probeArgs: string[],
): Promise<boolean> {
  try {
    const res = await runBinaryCommand(command, probeArgs, 3_000);
    return res.exitCode === 0;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code !== "ENOENT" && false;
  }
}

export async function listAndroidDevices(options?: {
  platform?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  devices: MobileDeviceEntry[];
  grpcBySerial: Map<string, RunningAndroidEmulatorIni>;
}> {
  const adbBin = resolveAndroidBinaryPath("adb", options);
  const emulatorBin = resolveAndroidBinaryPath("emulator", options);
  const grpcInstances = await discoverRunningAndroidEmulators(options);
  const grpcBySerial = new Map<string, RunningAndroidEmulatorIni>();
  for (const inst of grpcInstances) {
    grpcBySerial.set(inst.serial, inst);
  }

  const devices: MobileDeviceEntry[] = [];
  const seenSerials = new Set<string>();
  const seenAvds = new Set<string>();

  // 1. Live adb devices (emulators + USB Android devices)
  try {
    const res = await runBinaryCommand(adbBin, ["devices", "-l"], 4_000);
    if (res.exitCode === 0) {
      for (const dev of parseAdbDevicesOutput(res.stdout.toString("utf8"))) {
        seenSerials.add(dev.serial);
        const grpc = grpcBySerial.get(dev.serial);
        if (grpc) {
          seenAvds.add(grpc.avdId);
        }
        const effectiveState: MobileDeviceEntry["state"] =
          dev.state === "booted" ? "booted" : grpc ? "booting" : dev.state;
        devices.push({
          id: `android:${dev.serial}`,
          platform: "android",
          name: grpc?.avdName ?? dev.model ?? dev.serial,
          state: effectiveState,
          serial: dev.serial,
          ...(grpc ? { avdName: grpc.avdId, grpcPort: grpc.grpcPort } : {}),
          transport: grpc ? "android-grpc" : "android-adb",
          supportsDirectTouch: true,
        });
      }
    }
  } catch {
    // adb may not be installed; fall back to gRPC discovery alone.
  }

  // 2. Running gRPC emulators not reported by adb
  for (const grpc of grpcInstances) {
    if (seenSerials.has(grpc.serial)) continue;
    seenSerials.add(grpc.serial);
    seenAvds.add(grpc.avdId);
    devices.push({
      id: `android:${grpc.serial}`,
      platform: "android",
      name: grpc.avdName,
      state: "booted",
      serial: grpc.serial,
      avdName: grpc.avdId,
      grpcPort: grpc.grpcPort,
      transport: "android-grpc",
      supportsDirectTouch: true,
    });
  }

  // 3. Installed shutdown AVDs via `emulator -list-avds`
  try {
    const res = await runBinaryCommand(emulatorBin, ["-list-avds"], 4_000);
    if (res.exitCode === 0) {
      for (const raw of res.stdout.toString("utf8").split(/\r?\n/)) {
        const avd = raw.trim();
        if (!avd || seenAvds.has(avd)) continue;
        seenAvds.add(avd);
        devices.push({
          id: `android:avd:${avd}`,
          platform: "android",
          name: avd.replace(/_/g, " "),
          state: "shutdown",
          avdName: avd,
          transport: "none",
          supportsDirectTouch: true,
        });
      }
    }
  } catch {
    // emulator CLI may not be on PATH.
  }

  return { devices, grpcBySerial };
}

export async function captureAdbScreenshotPng(
  serial: string,
): Promise<CapturedFrame> {
  const adbBin = resolveAndroidBinaryPath("adb");
  const res = await runBinaryCommand(
    adbBin,
    ["-s", serial, "exec-out", "screencap", "-p"],
    8_000,
  );
  if (res.exitCode !== 0 || res.stdout.length === 0) {
    throw new Error(res.stderr.trim() || `adb screencap failed for ${serial}`);
  }
  const dims = readPngDimensions(res.stdout);
  return {
    bytes: new Uint8Array(
      res.stdout.buffer,
      res.stdout.byteOffset,
      res.stdout.byteLength,
    ),
    width: dims?.width ?? 0,
    height: dims?.height ?? 0,
    format: "png",
  };
}

const ANDROID_BUTTON_KEYCODES: Record<MobileHardwareButton, string> = {
  home: "KEYCODE_HOME",
  back: "KEYCODE_BACK",
  recents: "KEYCODE_APP_SWITCH",
  power: "KEYCODE_POWER",
  "volume-up": "KEYCODE_VOLUME_UP",
  "volume-down": "KEYCODE_VOLUME_DOWN",
};

const ANDROID_GRPC_BUTTON_KEYS: Record<MobileHardwareButton, string> = {
  home: "GoHome",
  back: "GoBack",
  recents: "AppSwitch",
  power: "Power",
  "volume-up": "AudioVolumeUp",
  "volume-down": "AudioVolumeDown",
};

export async function sendAndroidInput(input: {
  serial: string;
  event: MobileInputEvent;
  grpcClient?: AndroidEmulatorGrpcClient;
}): Promise<void> {
  const { serial, event, grpcClient } = input;

  if (grpcClient) {
    try {
      if (event.kind === "tap") {
        await grpcClient.sendTouch([
          { x: event.x, y: event.y, identifier: 0, pressure: 1 },
        ]);
        await grpcClient.sendTouch([
          { x: event.x, y: event.y, identifier: 0, pressure: 0 },
        ]);
        return;
      }
      if (event.kind === "touch") {
        await grpcClient.sendTouch([
          {
            x: event.x,
            y: event.y,
            identifier: event.pointerId ?? 0,
            pressure: event.phase === "up" ? 0 : 1,
          },
        ]);
        return;
      }
      if (event.kind === "button") {
        await grpcClient.sendKey(ANDROID_GRPC_BUTTON_KEYS[event.button]);
        return;
      }
      if (event.kind === "key") {
        await grpcClient.sendKey(event.key);
        return;
      }
      if (event.kind === "text") {
        await grpcClient.sendText(event.text);
        return;
      }
      if (event.kind === "scroll") {
        const dx = Math.max(-420, Math.min(420, Math.round(event.deltaX)));
        const dy = Math.max(-420, Math.min(420, Math.round(event.deltaY)));
        if (dx === 0 && dy === 0) return;
        const startX = Math.round(event.x);
        const startY = Math.round(event.y);
        // Wheel down (positive deltaY) drags content up on a touchscreen.
        const endX = Math.max(0, startX - dx);
        const endY = Math.max(0, startY - dy);
        const steps = 4;
        await grpcClient.sendTouch([
          { x: startX, y: startY, identifier: 0, pressure: 1 },
        ]);
        for (let step = 1; step <= steps; step += 1) {
          const t = step / steps;
          await new Promise((r) => setTimeout(r, 12));
          await grpcClient.sendTouch([
            {
              x: Math.round(startX + (endX - startX) * t),
              y: Math.round(startY + (endY - startY) * t),
              identifier: 0,
              pressure: 1,
            },
          ]);
        }
        await grpcClient.sendTouch([
          { x: endX, y: endY, identifier: 0, pressure: 0 },
        ]);
        return;
      }
    } catch {
      // Fall through to adb fallback if gRPC fails on this emulator build.
    }
  }

  // ADB fallback
  const adbBin = resolveAndroidBinaryPath("adb");
  if (event.kind === "tap") {
    await runBinaryCommand(adbBin, [
      "-s",
      serial,
      "shell",
      "input",
      "tap",
      String(Math.round(event.x)),
      String(Math.round(event.y)),
    ]);
    return;
  }
  if (event.kind === "swipe") {
    await runBinaryCommand(adbBin, [
      "-s",
      serial,
      "shell",
      "input",
      "swipe",
      String(Math.round(event.x1)),
      String(Math.round(event.y1)),
      String(Math.round(event.x2)),
      String(Math.round(event.y2)),
      String(Math.max(50, Math.round(event.durationMs ?? 250))),
    ]);
    return;
  }
  if (event.kind === "scroll") {
    const dx = Math.max(-420, Math.min(420, Math.round(event.deltaX)));
    const dy = Math.max(-420, Math.min(420, Math.round(event.deltaY)));
    if (dx === 0 && dy === 0) return;
    const x1 = Math.round(event.x);
    const y1 = Math.round(event.y);
    const x2 = Math.max(0, x1 - dx);
    const y2 = Math.max(0, y1 - dy);
    await runBinaryCommand(adbBin, [
      "-s",
      serial,
      "shell",
      "input",
      "swipe",
      String(x1),
      String(y1),
      String(x2),
      String(y2),
      "120",
    ]);
    return;
  }
  if (event.kind === "button") {
    await runBinaryCommand(adbBin, [
      "-s",
      serial,
      "shell",
      "input",
      "keyevent",
      ANDROID_BUTTON_KEYCODES[event.button],
    ]);
    return;
  }
  if (event.kind === "text") {
    // Escape spaces for `adb shell input text`.
    const safe = event.text.replace(/ /g, "%s");
    await runBinaryCommand(adbBin, [
      "-s",
      serial,
      "shell",
      "input",
      "text",
      safe,
    ]);
    return;
  }
  if (event.kind === "key") {
    const keycode =
      event.key === "Enter"
        ? "KEYCODE_ENTER"
        : event.key === "Backspace"
          ? "KEYCODE_DEL"
          : event.key === "Escape"
            ? "KEYCODE_ESCAPE"
            : event.key;
    await runBinaryCommand(adbBin, [
      "-s",
      serial,
      "shell",
      "input",
      "keyevent",
      keycode,
    ]);
  }
}

export function launchAndroidAvd(
  avdName: string,
  options?: {
    platform?: string;
    env?: NodeJS.ProcessEnv;
    startupCheckMs?: number;
  },
): Promise<{ pid?: number; emulatorPath: string }> {
  const emulatorBin = resolveAndroidBinaryPath("emulator", options);
  const startupCheckMs = options?.startupCheckMs ?? 1_500;

  // Derive ANDROID_HOME / ANDROID_SDK_ROOT when running inside a scrubbed host env
  // so qemu / adb helper calls inside the emulator locate platform-tools reliably.
  const childEnv: NodeJS.ProcessEnv = { ...(options?.env ?? process.env) };
  if (path.isAbsolute(emulatorBin)) {
    const sdkRoot = path.resolve(path.dirname(emulatorBin), "..");
    if (!childEnv.ANDROID_HOME) childEnv.ANDROID_HOME = sdkRoot;
    if (!childEnv.ANDROID_SDK_ROOT) childEnv.ANDROID_SDK_ROOT = sdkRoot;
    const platformTools = path.join(sdkRoot, "platform-tools");
    const currentPath = childEnv.PATH ?? "";
    if (!currentPath.includes(platformTools)) {
      childEnv.PATH = currentPath
        ? `${platformTools}${path.delimiter}${currentPath}`
        : platformTools;
    }
  }

  // Redirect emulator stdout/stderr to a log file instead of pipes so detaching
  // never closes a pipe read-end and delivers SIGPIPE to qemu-system-*.
  const safeAvd = avdName.replace(/[^a-zA-Z0-9._-]/g, "_");
  const logPath = path.join(
    os.tmpdir(),
    `aura-android-emulator-${safeAvd}-${Date.now()}.log`,
  );
  let logFd: number | null = null;
  try {
    logFd = openSync(logPath, "w");
  } catch {
    logFd = null;
  }

  return new Promise((resolve, reject) => {
    // Launch headless (-no-window) with hardware GPU selection (-gpu auto-no-window)
    // so macOS WindowServer occlusion / App Nap never throttles QEMU behind Aura
    // AND Android doesn't fall back to CPU SwiftShader software rendering.
    const child = spawn(
      emulatorBin,
      [
        "-avd",
        avdName,
        "-no-window",
        "-gpu",
        "auto-no-window",
        "-no-boot-anim",
      ],
      {
        shell: false,
        detached: true,
        env: childEnv,
        stdio: logFd !== null ? ["ignore", logFd, logFd] : "ignore",
      },
    );

    if (logFd !== null) {
      try {
        closeSync(logFd);
      } catch {
        // ignore
      }
      logFd = null;
    }

    let settled = false;

    const readStartupLog = (): string => {
      try {
        return readFileSync(logPath, "utf8").trim().slice(-500);
      } catch {
        return "";
      }
    };

    const detachAndResolve = () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve({ pid: child.pid, emulatorPath: emulatorBin });
    };

    const timer = setTimeout(detachAndResolve, startupCheckMs);

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new Error(
          `Failed to start Android Emulator (${emulatorBin}): ${err.message}`,
        ),
      );
    });

    child.on("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const detail = readStartupLog();
      reject(
        new Error(
          detail ||
            `Android Emulator (${emulatorBin}) exited immediately (code=${code ?? "null"}, signal=${signal ?? "none"}).`,
        ),
      );
    });
  });
}

export async function shutdownAndroidEmulator(serial: string): Promise<void> {
  const adbBin = resolveAndroidBinaryPath("adb");
  const res = await runBinaryCommand(
    adbBin,
    ["-s", serial, "emu", "kill"],
    10_000,
  );
  if (res.exitCode !== 0) {
    const detail = res.stderr.trim() || res.stdout.toString("utf8").trim();
    if (!detail.includes("not found") && !detail.includes("offline")) {
      throw new Error(
        detail || `Failed to shut down Android emulator ${serial}`,
      );
    }
  }
}

export async function rotateAndroidEmulator(serial: string): Promise<void> {
  const adbBin = resolveAndroidBinaryPath("adb");
  const res = await runBinaryCommand(
    adbBin,
    ["-s", serial, "emu", "rotate"],
    5_000,
  );
  if (res.exitCode !== 0) {
    throw new Error(
      res.stderr.trim() ||
        res.stdout.toString("utf8").trim() ||
        `Failed to rotate Android emulator ${serial}`,
    );
  }
}

export async function setAndroidClipboard(input: {
  serial: string;
  text: string;
  paste?: boolean;
  grpcClient?: AndroidEmulatorGrpcClient;
}): Promise<void> {
  const { serial, text, paste, grpcClient } = input;
  let setViaGrpc = false;
  if (grpcClient) {
    try {
      await grpcClient.setClipboard(text);
      setViaGrpc = true;
    } catch {
      // Fall back below.
    }
  }
  const adbBin = resolveAndroidBinaryPath("adb");
  if (!setViaGrpc) {
    // Fallback for non-gRPC physical devices: `cmd clipboard set` if available,
    // otherwise inject directly when paste is requested.
    const res = await runBinaryCommand(
      adbBin,
      ["-s", serial, "shell", "cmd", "clipboard", "set", text],
      5_000,
    ).catch(() => ({ stdout: Buffer.alloc(0), stderr: "", exitCode: 1 }));
    if (res.exitCode !== 0 && paste) {
      await sendAndroidInput({ serial, event: { kind: "text", text } });
      return;
    }
  }
  if (paste) {
    await runBinaryCommand(
      adbBin,
      ["-s", serial, "shell", "input", "keyevent", "KEYCODE_PASTE"],
      4_000,
    );
  }
}

export async function openAndroidUrl(
  serial: string,
  url: string,
): Promise<void> {
  const adbBin = resolveAndroidBinaryPath("adb");
  const res = await runBinaryCommand(
    adbBin,
    [
      "-s",
      serial,
      "shell",
      "am",
      "start",
      "-a",
      "android.intent.action.VIEW",
      "-d",
      url,
    ],
    10_000,
  );
  if (res.exitCode !== 0) {
    throw new Error(
      res.stderr.trim() ||
        res.stdout.toString("utf8").trim() ||
        `Failed to open URL on Android device ${serial}`,
    );
  }
}

export async function installAndroidApk(
  serial: string,
  apkPath: string,
): Promise<{ output: string }> {
  const adbBin = resolveAndroidBinaryPath("adb");
  const res = await runBinaryCommand(
    adbBin,
    ["-s", serial, "install", "-r", apkPath],
    90_000,
  );
  const combined = `${res.stdout.toString("utf8")}\n${res.stderr}`.trim();
  if (res.exitCode !== 0 || combined.includes("Failure [")) {
    throw new Error(
      combined || `Failed to install APK onto Android device ${serial}`,
    );
  }
  return { output: combined || "Success" };
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, num: string) =>
      String.fromCodePoint(Number.parseInt(num, 10)),
    )
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    );
}

export function parseAndroidUiAutomatorXml(
  xml: string,
  fallbackWidth = 0,
  fallbackHeight = 0,
): MobileAccessibilityTree {
  const elements: MobileAccessibilityElement[] = [];
  let maxX = fallbackWidth;
  let maxY = fallbackHeight;

  const nodeRegex = /<node\s+([^>]+?)\/?\s*>/g;
  const attrRegex = /([a-zA-Z0-9_:-]+)="([^"]*)"/g;
  const boundsRegex = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/;

  for (const nodeMatch of xml.matchAll(nodeRegex)) {
    const attrBlob = nodeMatch[1];
    if (!attrBlob) continue;
    const attrs: Record<string, string> = {};
    for (const attrMatch of attrBlob.matchAll(attrRegex)) {
      const key = attrMatch[1];
      const val = attrMatch[2];
      if (key !== undefined && val !== undefined) {
        attrs[key] = decodeXmlEntities(val);
      }
    }

    const boundsMatch = boundsRegex.exec(attrs.bounds ?? "");
    if (!boundsMatch) continue;
    const x1 = Number(boundsMatch[1]);
    const y1 = Number(boundsMatch[2]);
    const x2 = Number(boundsMatch[3]);
    const y2 = Number(boundsMatch[4]);
    const width = Math.max(0, x2 - x1);
    const height = Math.max(0, y2 - y1);
    if (x2 > maxX) maxX = x2;
    if (y2 > maxY) maxY = y2;
    if (width <= 0 || height <= 0) continue;

    const text = (attrs.text ?? "").trim();
    const contentDesc = (attrs["content-desc"] ?? "").trim();
    const resourceId = (attrs["resource-id"] ?? "").trim();
    const className = (attrs.class ?? "").trim();
    const clickable = attrs.clickable === "true";
    const enabled = attrs.enabled !== "false";
    const focused = attrs.focused === "true";
    const label = contentDesc || text;

    // Skip empty structural layout wrappers to keep the tree compact for agents.
    if (!label && !text && !resourceId && !clickable) {
      continue;
    }

    elements.push({
      index: elements.length,
      role: className.split(".").pop() || className || "View",
      label,
      text,
      identifier: resourceId,
      clickable,
      enabled,
      focused,
      bounds: { x: x1, y: y1, width, height },
      center: {
        x: Math.round(x1 + width / 2),
        y: Math.round(y1 + height / 2),
      },
    });

    if (elements.length >= 300) {
      break;
    }
  }

  return {
    platform: "android",
    width: maxX,
    height: maxY,
    elementCount: elements.length,
    elements,
  };
}

export async function dumpAndroidAccessibilityTree(
  serial: string,
): Promise<MobileAccessibilityTree> {
  const adbBin = resolveAndroidBinaryPath("adb");
  let xml = "";

  const fast = await runBinaryCommand(
    adbBin,
    ["-s", serial, "exec-out", "uiautomator", "dump", "/dev/tty"],
    12_000,
  ).catch(() => ({ stdout: Buffer.alloc(0), stderr: "", exitCode: 1 }));
  const fastOut = fast.stdout.toString("utf8");
  const startIdx = fastOut.indexOf("<?xml");
  const hierIdx = fastOut.indexOf("<hierarchy");
  if (fast.exitCode === 0 && (startIdx >= 0 || hierIdx >= 0)) {
    const cut = startIdx >= 0 ? startIdx : hierIdx;
    const endTag = fastOut.lastIndexOf("</hierarchy>");
    xml =
      endTag >= 0
        ? fastOut.slice(cut, endTag + "</hierarchy>".length)
        : fastOut.slice(cut);
  }

  if (!xml.includes("<hierarchy")) {
    const remotePath = "/sdcard/aura_window_dump.xml";
    const dumpRes = await runBinaryCommand(
      adbBin,
      ["-s", serial, "shell", "uiautomator", "dump", remotePath],
      12_000,
    );
    if (dumpRes.exitCode !== 0) {
      throw new Error(
        dumpRes.stderr.trim() ||
          dumpRes.stdout.toString("utf8").trim() ||
          `uiautomator dump failed for Android device ${serial}`,
      );
    }
    const catRes = await runBinaryCommand(
      adbBin,
      ["-s", serial, "exec-out", "cat", remotePath],
      8_000,
    );
    xml = catRes.stdout.toString("utf8");
  }

  if (!xml.includes("<hierarchy")) {
    throw new Error(
      `Failed to read UI hierarchy XML from Android device ${serial}`,
    );
  }
  return parseAndroidUiAutomatorXml(xml);
}
