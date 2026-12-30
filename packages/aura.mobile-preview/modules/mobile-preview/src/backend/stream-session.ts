import {
  encodeVideoFrame,
  FrameCodec,
  type MobileDevicePlatform,
  type MobileDeviceTransport,
  type MobileInputEvent,
  type StreamClientMessage,
  type StreamServerEvent,
} from "../shared/frame-protocol";
import type { CapturedFrame } from "./android-grpc";

export type StreamWebSocketLike = {
  send(data: string | Uint8Array | Buffer): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (data: Buffer | string) => void): unknown;
  on(
    event: "close",
    listener: (code?: number, reason?: string) => void,
  ): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  /** Optional outbound byte buffer size (available on standard ws WebSocket). */
  readonly bufferedAmount?: number;
};

export type StreamSessionOptions = {
  deviceId: string;
  platform: MobileDevicePlatform;
  transport: MobileDeviceTransport;
  /** Optional transport label to switch to if startPushStream fails and falls back to polling. */
  fallbackTransport?: MobileDeviceTransport;
  /**
   * When true, stops the push stream while hidden (`visibility: false`) and
   * opens a fresh push stream on resume (`visibility: true`), avoiding idle
   * HTTP/2 timeouts and unnecessary background encoding.
   */
  pausePushWhenHidden?: boolean;
  supportsDirectTouch: boolean;
  ws: StreamWebSocketLike;
  /** Optional push stream (e.g. Android Emulator gRPC streamScreenshot). */
  startPushStream?: (
    onFrame: (frame: CapturedFrame) => void,
    onError: (err: Error) => void,
  ) => () => void;
  /** Fallback pull capture (e.g. adb screencap or xcrun simctl io screenshot). */
  captureFrame?: () => Promise<CapturedFrame>;
  /** Input dispatcher for taps, drags, keys, buttons, text. */
  onInput?: (event: MobileInputEvent) => Promise<void>;
  /** Called when the client requests an H.264 IDR keyframe or resumes a push stream. */
  onRequestKeyframe?: () => void;
  /** Called once when the session stops (normal close, error, or idle timeout). */
  onStop?: () => void;
  /** Maximum consecutive push stream retries before falling back to polling (default 2). */
  maxPushRetries?: number;
  pollIntervalMs?: number;
  maxInFlightFrames?: number;
  /**
   * How long a hidden/backgrounded stream stays warm before automatically
   * stopping to reclaim native bridge / gRPC / memory resources.
   * Defaults to 5 minutes. Set to 0 to disable automatic idle stop.
   */
  idleTimeoutMs?: number;
};

const DEFAULT_POLL_INTERVAL_MS = 180;
const DEFAULT_MAX_IN_FLIGHT_FRAMES = 6;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 5 * 60 * 1_000;
const MAX_WS_BUFFERED_BYTES = 8 * 1024 * 1024;
const MAX_PUSH_RETRIES = 2;
const PUSH_RETRY_DELAY_MS = 400;
const STALE_INFLIGHT_RECOVERY_MS = 1_500;
const RESUME_INFLIGHT_RESET_MS = 1_000;

export class MobileStreamSession {
  private closed = false;
  private visible = true;
  private activeTransport: MobileDeviceTransport;
  private seq = 0;
  private lastAckedSeq = 0;
  private lastAckOrDispatchAt = Date.now();
  private droppedFrames = 0;
  private deliveredFramesInWindow = 0;
  private pendingFrame: CapturedFrame | null = null;
  private stopPush: (() => void) | null = null;
  private pushRestartTimer: ReturnType<typeof setTimeout> | null = null;
  private pushRetryCount = 0;
  private pushNeedsRestart = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private pollInFlight = false;
  private pendingMove: MobileInputEvent | null = null;
  private moveInFlight = false;
  private readonly maxInFlight: number;
  private readonly maxPushRetries: number;
  private readonly pollIntervalMs: number;
  private readonly idleTimeoutMs: number;

  constructor(private readonly options: StreamSessionOptions) {
    this.activeTransport = options.transport;
    this.maxInFlight =
      options.maxInFlightFrames ?? DEFAULT_MAX_IN_FLIGHT_FRAMES;
    this.maxPushRetries = options.maxPushRetries ?? MAX_PUSH_RETRIES;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.idleTimeoutMs =
      options.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  }

  start(): void {
    if (this.closed) return;
    const { ws } = this.options;
    ws.on("message", (raw) => this.handleClientMessage(raw));
    ws.on("close", () => this.stop());
    ws.on("error", () => this.stop());

    this.sendControl({
      type: "ready",
      deviceId: this.options.deviceId,
      platform: this.options.platform,
      transport: this.activeTransport,
      supportsDirectTouch: this.options.supportsDirectTouch,
    });

    this.statsTimer = setInterval(() => {
      if (this.closed) return;
      const fps = this.deliveredFramesInWindow;
      this.deliveredFramesInWindow = 0;
      if (!this.visible) return;
      this.sendControl({
        type: "stats",
        fps,
        droppedFrames: this.droppedFrames,
        transport: this.activeTransport,
      });
    }, 1_000);

    if (this.options.startPushStream) {
      this.startPush();
    } else if (this.options.captureFrame) {
      this.schedulePoll(0);
    }
  }

  private clearPushRestartTimer(): void {
    if (this.pushRestartTimer) {
      clearTimeout(this.pushRestartTimer);
      this.pushRestartTimer = null;
    }
  }

  private stopPushStream(): void {
    this.clearPushRestartTimer();
    if (this.stopPush) {
      try {
        this.stopPush();
      } catch {
        // ignore
      }
      this.stopPush = null;
    }
  }

  private startPush(): void {
    if (this.closed || !this.options.startPushStream || this.stopPush) return;
    this.clearPushRestartTimer();
    this.pushNeedsRestart = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.activeTransport = this.options.transport;
    this.stopPush = this.options.startPushStream(
      (frame) => {
        this.pushRetryCount = 0;
        this.enqueueFrame(frame);
      },
      () => this.handlePushError(),
    );
  }

  private handlePushError(): void {
    this.stopPush = null;
    if (this.closed) return;
    if (!this.visible) {
      // Do not permanently downgrade to slow polling while hidden; restart a
      // fresh push stream when the user foregrounds the preview again.
      this.pushNeedsRestart = true;
      return;
    }
    if (this.pushRetryCount < this.maxPushRetries) {
      this.pushRetryCount += 1;
      this.clearPushRestartTimer();
      this.pushRestartTimer = setTimeout(() => {
        this.pushRestartTimer = null;
        if (!this.closed && this.visible) {
          this.startPush();
        }
      }, PUSH_RETRY_DELAY_MS);
      return;
    }
    if (this.options.captureFrame) {
      if (this.options.fallbackTransport) {
        this.activeTransport = this.options.fallbackTransport;
      }
      this.pushNeedsRestart = true;
      this.schedulePoll(0);
    }
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    this.stopPushStream();
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.pendingFrame = null;
    this.pendingMove = null;
    try {
      this.options.onStop?.();
    } catch {
      // ignore
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  getStats(): {
    seq: number;
    lastAckedSeq: number;
    droppedFrames: number;
    visible: boolean;
  } {
    return {
      seq: this.seq,
      lastAckedSeq: this.lastAckedSeq,
      droppedFrames: this.droppedFrames,
      visible: this.visible,
    };
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.closed || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.closed || this.visible) return;
      this.sendControl({
        type: "idle_timeout",
        deviceId: this.options.deviceId,
        idleMs: this.idleTimeoutMs,
      });
      try {
        this.options.ws.close(1000, "idle_timeout");
      } catch {
        // ignore
      }
      this.stop();
    }, this.idleTimeoutMs);
  }

  private sendControl(event: StreamServerEvent): void {
    if (this.closed) return;
    try {
      this.options.ws.send(JSON.stringify(event));
    } catch {
      this.stop();
    }
  }

  enqueueFrame(frame: CapturedFrame): void {
    if (this.closed) return;
    if (!this.visible) {
      this.droppedFrames += 1;
      // Keep only the single latest frame (O(1) memory, cleared on idle stop)
      // so switching back to a static simulator immediately shows fresh content.
      // For H.264, never overwrite a cached keyframe with a delta frame.
      if (
        frame.format !== "h264" ||
        frame.isKeyframe ||
        !this.pendingFrame ||
        !this.pendingFrame.isKeyframe
      ) {
        this.pendingFrame = frame;
      }
      return;
    }
    const buffered = this.options.ws.bufferedAmount;
    const wsBackpressured =
      typeof buffered === "number" && buffered > MAX_WS_BUFFERED_BYTES;
    const now = Date.now();
    if (
      this.seq - this.lastAckedSeq >= this.maxInFlight &&
      now - this.lastAckOrDispatchAt >= STALE_INFLIGHT_RECOVERY_MS
    ) {
      // Recover if a frame was dropped on the transport and its ack never arrived.
      this.lastAckedSeq = Math.max(this.lastAckedSeq, this.seq - 1);
      this.lastAckOrDispatchAt = now;
    }
    const inFlight = this.seq - this.lastAckedSeq;
    if (inFlight >= this.maxInFlight || wsBackpressured) {
      if (this.pendingFrame) {
        this.droppedFrames += 1;
      }
      if (frame.format === "h264") {
        // Dropping an H.264 delta frame breaks P-frame prediction until the next
        // IDR keyframe, so keep any queued keyframe and ask the encoder for a
        // fresh IDR frame to recover cleanly.
        if (
          frame.isKeyframe ||
          !this.pendingFrame ||
          !this.pendingFrame.isKeyframe
        ) {
          this.pendingFrame = frame;
        }
        if (!frame.isKeyframe) {
          this.options.onRequestKeyframe?.();
        }
      } else {
        this.pendingFrame = frame;
      }
      return;
    }
    this.dispatchFrame(frame);
  }

  private dispatchFrame(frame: CapturedFrame): void {
    if (this.closed) return;
    this.seq += 1;
    this.lastAckOrDispatchAt = Date.now();
    const packet = encodeVideoFrame({
      codec:
        frame.format === "h264"
          ? FrameCodec.H264_ANNEXB
          : frame.format === "jpeg"
            ? FrameCodec.JPEG
            : frame.format === "rgba"
              ? FrameCodec.RGBA
              : FrameCodec.PNG,
      seq: this.seq,
      width: frame.width,
      height: frame.height,
      payload: frame.bytes,
      isKeyframe: frame.isKeyframe ?? true,
    });
    try {
      this.options.ws.send(packet);
      this.deliveredFramesInWindow += 1;
    } catch {
      this.stop();
    }
  }

  private flushPendingIfReady(): void {
    if (this.closed || !this.visible || !this.pendingFrame) return;
    const buffered = this.options.ws.bufferedAmount;
    if (typeof buffered === "number" && buffered > MAX_WS_BUFFERED_BYTES) {
      return;
    }
    const inFlight = this.seq - this.lastAckedSeq;
    if (inFlight >= this.maxInFlight) return;
    const next = this.pendingFrame;
    this.pendingFrame = null;
    this.dispatchFrame(next);
  }

  private schedulePoll(delayMs: number): void {
    if (this.closed || !this.visible || this.pollTimer) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.runPollTick();
    }, delayMs);
  }

  private async runPollTick(): Promise<void> {
    if (this.closed || !this.visible || !this.options.captureFrame) return;
    if (this.seq - this.lastAckedSeq >= this.maxInFlight) {
      this.schedulePoll(this.pollIntervalMs);
      return;
    }
    if (this.pollInFlight) return;
    this.pollInFlight = true;
    const started = Date.now();
    try {
      const frame = await this.options.captureFrame();
      this.enqueueFrame(frame);
    } catch (err) {
      if (!this.closed) {
        this.sendControl({
          type: "error",
          code: "capture_failed",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      this.pollInFlight = false;
      if (!this.closed && this.visible) {
        const elapsed = Date.now() - started;
        const nextDelay = Math.max(20, this.pollIntervalMs - elapsed);
        this.schedulePoll(nextDelay);
      }
    }
  }

  private handleClientMessage(raw: Buffer | string): void {
    if (this.closed) return;
    const text = typeof raw === "string" ? raw : raw.toString("utf8");
    let msg: StreamClientMessage;
    try {
      msg = JSON.parse(text) as StreamClientMessage;
    } catch {
      return;
    }

    if (msg.type === "ack" && typeof msg.seq === "number") {
      if (msg.seq > this.lastAckedSeq) {
        this.lastAckedSeq = Math.min(msg.seq, this.seq);
      }
      this.lastAckOrDispatchAt = Date.now();
      this.flushPendingIfReady();
      return;
    }

    if (msg.type === "request_keyframe") {
      this.options.onRequestKeyframe?.();
      return;
    }

    if (msg.type === "visibility" && typeof msg.visible === "boolean") {
      const wasVisible = this.visible;
      this.visible = msg.visible;
      if (this.visible) {
        this.clearIdleTimer();
        const now = Date.now();
        if (
          !wasVisible &&
          this.seq > this.lastAckedSeq &&
          now - this.lastAckOrDispatchAt >= RESUME_INFLIGHT_RESET_MS
        ) {
          this.lastAckedSeq = this.seq;
          this.lastAckOrDispatchAt = now;
        }
        if (
          this.options.startPushStream &&
          !this.stopPush &&
          (this.pushNeedsRestart || this.options.pausePushWhenHidden)
        ) {
          this.pushRetryCount = 0;
          this.startPush();
        } else if (!wasVisible && this.stopPush) {
          this.options.onRequestKeyframe?.();
        }
        this.flushPendingIfReady();
        if (
          !this.stopPush &&
          !this.pushRestartTimer &&
          this.options.captureFrame &&
          !this.pollInFlight
        ) {
          if (this.pollTimer) {
            clearTimeout(this.pollTimer);
            this.pollTimer = null;
          }
          this.schedulePoll(0);
        }
      } else {
        // Release any queued frame buffer while backgrounded and stop polling
        // until the simulator becomes active again or the idle timeout fires.
        this.pendingFrame = null;
        if (this.pollTimer) {
          clearTimeout(this.pollTimer);
          this.pollTimer = null;
        }
        if (this.options.pausePushWhenHidden && this.stopPush) {
          this.stopPushStream();
          this.pushNeedsRestart = true;
        }
        this.armIdleTimer();
      }
      return;
    }

    if (msg.type === "input" && msg.event && this.options.onInput) {
      this.clearIdleTimer();
      if (!this.visible) {
        this.armIdleTimer();
      }
      const event = msg.event;
      // Coalesce high-frequency pointer moves (AirBuild lossy-move pattern)
      // while sending taps, ups, downs, keys, and buttons reliably in order.
      if (event.kind === "touch" && event.phase === "move") {
        this.pendingMove = event;
        void this.drainCoalescedMoves();
      } else {
        this.pendingMove = null;
        void this.options.onInput(event).catch((err) => {
          this.sendControl({
            type: "error",
            code: "input_failed",
            message: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }
  }

  private async drainCoalescedMoves(): Promise<void> {
    if (this.moveInFlight || !this.options.onInput) return;
    this.moveInFlight = true;
    try {
      while (this.pendingMove && !this.closed) {
        const next = this.pendingMove;
        this.pendingMove = null;
        await this.options.onInput(next).catch(() => {});
      }
    } finally {
      this.moveInFlight = false;
    }
  }
}
