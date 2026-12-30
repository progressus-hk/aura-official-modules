import {
  ArrowLeft,
  Camera,
  ClipboardPaste,
  Home,
  Link2,
  Power,
  RotateCw,
  Square,
  Upload,
  Wifi,
} from "lucide-react";
import {
  type DragEvent,
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type DecodedVideoFramePacket,
  decodeVideoFrame,
  FrameCodec,
  type MobileDeviceEntry,
  type MobileDeviceTransport,
  type MobileHardwareButton,
  type MobileInputEvent,
  type StreamClientMessage,
  type StreamServerEvent,
} from "../shared/frame-protocol";

export const DEFAULT_UI_STREAM_IDLE_TIMEOUT_MS = 5 * 60 * 1_000;

/**
 * Parse the H.264 SPS NAL unit (type 7) from an Annex-B keyframe payload and
 * return a WebCodecs-compatible codec string (e.g. `avc1.42001F`).
 */
export function extractH264CodecFromAnnexB(payload: Uint8Array): string | null {
  const len = payload.byteLength;
  for (let i = 0; i + 7 < len; i += 1) {
    let nalStart = -1;
    if (
      payload[i] === 0 &&
      payload[i + 1] === 0 &&
      payload[i + 2] === 0 &&
      payload[i + 3] === 1
    ) {
      nalStart = i + 4;
    } else if (
      payload[i] === 0 &&
      payload[i + 1] === 0 &&
      payload[i + 2] === 1
    ) {
      nalStart = i + 3;
    }
    if (nalStart >= 0 && nalStart + 3 < len) {
      const nalType = (payload[nalStart] ?? 0) & 0x1f;
      if (nalType === 7) {
        const profile = (payload[nalStart + 1] ?? 0x42)
          .toString(16)
          .padStart(2, "0")
          .toUpperCase();
        const constraints = (payload[nalStart + 2] ?? 0x00)
          .toString(16)
          .padStart(2, "0")
          .toUpperCase();
        const level = (payload[nalStart + 3] ?? 0x1f)
          .toString(16)
          .padStart(2, "0")
          .toUpperCase();
        return `avc1.${profile}${constraints}${level}`;
      }
      i = nalStart;
    }
  }
  return null;
}

type StreamCanvasProps = {
  device: MobileDeviceEntry;
  /** Whether this stream is currently foregrounded on screen. */
  active?: boolean;
  zoom: number;
  reloadNonce: number;
  sessionNonce?: string | null;
  idleTimeoutMs?: number;
  backendFetch?: (path: string, init?: RequestInit) => Promise<Response>;
  onError?: (message: string | null) => void;
  onIdleTimeout?: (deviceId: string) => void;
};

type StreamConnectionState = "connecting" | "connected" | "disconnected";

function buildStreamWebSocketUrl(deviceId: string): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/api/stream?deviceId=${encodeURIComponent(deviceId)}`;
}

export function StreamCanvas({
  device,
  active = true,
  zoom,
  reloadNonce,
  sessionNonce,
  idleTimeoutMs = DEFAULT_UI_STREAM_IDLE_TIMEOUT_MS,
  backendFetch,
  onError,
  onIdleTimeout,
}: StreamCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const decoderRef = useRef<VideoDecoder | null>(null);
  const reusableImageDataRef = useRef<ImageData | null>(null);
  const activeRef = useRef<boolean>(active);
  const deviceNameRef = useRef<string>(device.name);
  const onErrorRef = useRef<typeof onError>(onError);
  const onIdleTimeoutRef = useRef<typeof onIdleTimeout>(onIdleTimeout);
  const wheelAccumRef = useRef<{
    dx: number;
    dy: number;
    x: number;
    y: number;
    timer: number | null;
  }>({ dx: 0, dy: 0, x: 0, y: 0, timer: null });

  activeRef.current = active;
  deviceNameRef.current = device.name;
  onErrorRef.current = onError;
  onIdleTimeoutRef.current = onIdleTimeout;

  const [urlInput, setUrlInput] = useState<string>("");
  const [openingUrl, setOpeningUrl] = useState<boolean>(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState<boolean>(false);
  const [installingApp, setInstallingApp] = useState<boolean>(false);
  const statusTimerRef = useRef<number | null>(null);

  const showNotice = useCallback((message: string) => {
    setStatusNotice(message);
    if (statusTimerRef.current !== null) {
      window.clearTimeout(statusTimerRef.current);
    }
    statusTimerRef.current = window.setTimeout(() => {
      statusTimerRef.current = null;
      setStatusNotice(null);
    }, 3_500);
  }, []);

  useEffect(() => {
    return () => {
      if (statusTimerRef.current !== null) {
        window.clearTimeout(statusTimerRef.current);
      }
      if (wheelAccumRef.current.timer !== null) {
        window.clearTimeout(wheelAccumRef.current.timer);
      }
    };
  }, []);

  const draggingRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    lastMoveAt: number;
    moved: boolean;
  }>({ active: false, startX: 0, startY: 0, lastMoveAt: 0, moved: false });
  const deviceDimsRef = useRef<{ width: number; height: number }>({
    width: 393,
    height: 852,
  });

  const [connState, setConnState] =
    useState<StreamConnectionState>("connecting");
  const [transport, setTransport] = useState<MobileDeviceTransport>(
    device.transport,
  );
  const [supportsDirectTouch, setSupportsDirectTouch] = useState<boolean>(
    device.supportsDirectTouch,
  );
  const [fps, setFps] = useState<number>(0);
  const [droppedFrames, setDroppedFrames] = useState<number>(0);
  const [dimensions, setDimensions] = useState<{
    width: number;
    height: number;
  }>({ width: 393, height: 852 });
  const [hasFrame, setHasFrame] = useState<boolean>(false);

  const sendMessage = useCallback((msg: StreamClientMessage) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(msg));
  }, []);

  const sendInput = useCallback(
    (event: MobileInputEvent) => {
      sendMessage({ type: "input", event });
    },
    [sendMessage],
  );

  const paintCanvas = useCallback(
    (source: CanvasImageSource, width: number, height: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      if (width > 0 && height > 0) {
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
          deviceDimsRef.current = { width, height };
          setDimensions({ width, height });
        }
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
      setHasFrame(true);
    },
    [],
  );

  // Sync visibility to backend when foregrounded/backgrounded or document visibility changes.
  useEffect(() => {
    const pushVisibility = () => {
      const visible =
        active &&
        (typeof document === "undefined" ||
          document.visibilityState === "visible");
      sendMessage({ type: "visibility", visible });
    };
    pushVisibility();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", pushVisibility);
      return () =>
        document.removeEventListener("visibilitychange", pushVisibility);
    }
    return undefined;
  }, [active, sendMessage]);

  // Stop backgrounded simulator stream once it stays idle for too long.
  useEffect(() => {
    if (active || idleTimeoutMs <= 0) return;
    const timer = window.setTimeout(() => {
      onIdleTimeoutRef.current?.(device.id);
    }, idleTimeoutMs);
    return () => window.clearTimeout(timer);
  }, [active, device.id, idleTimeoutMs]);

  useEffect(() => {
    void reloadNonce;
    const mountedCanvas = canvasRef.current;
    let disposed = false;
    let decodingBitmap = false;
    let pendingDecode: {
      packet: DecodedVideoFramePacket;
      mime: string;
    } | null = null;
    let h264NeedsKeyframe = true;
    let h264ConfiguredCodec: string | null = null;
    let lastKeyframeReqAt = 0;

    setConnState("connecting");
    setHasFrame(false);
    setFps(0);
    setDroppedFrames(0);
    if (activeRef.current) {
      onErrorRef.current?.(null);
    }

    const wsProtocols =
      sessionNonce && sessionNonce.length > 0
        ? ["aura-ws", `aura-nonce.${sessionNonce}`]
        : ["aura-ws"];
    const ws = new WebSocket(buildStreamWebSocketUrl(device.id), wsProtocols);
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;

    const sendOnThisWs = (msg: StreamClientMessage) => {
      if (disposed || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify(msg));
    };

    const pumpBitmapDecode = () => {
      if (disposed || decodingBitmap || !pendingDecode) return;
      const next = pendingDecode;
      pendingDecode = null;
      decodingBitmap = true;

      const copy = new Uint8Array(next.packet.payload.byteLength);
      copy.set(next.packet.payload);
      const blob = new Blob([copy], { type: next.mime });
      void createImageBitmap(blob)
        .then((bitmap) => {
          try {
            if (!disposed) {
              paintCanvas(
                bitmap,
                next.packet.width || bitmap.width,
                next.packet.height || bitmap.height,
              );
            }
          } finally {
            bitmap.close();
          }
          sendOnThisWs({ type: "ack", seq: next.packet.seq });
        })
        .catch(() => {
          sendOnThisWs({ type: "ack", seq: next.packet.seq });
        })
        .finally(() => {
          decodingBitmap = false;
          if (!disposed && pendingDecode) {
            pumpBitmapDecode();
          }
        });
    };

    ws.onopen = () => {
      if (disposed) return;
      setConnState("connected");
      const visible =
        activeRef.current &&
        (typeof document === "undefined" ||
          document.visibilityState === "visible");
      sendOnThisWs({ type: "visibility", visible });
    };

    ws.onclose = (event) => {
      if (disposed) return;
      setConnState("disconnected");
      if (event?.reason === "idle_timeout") {
        onIdleTimeoutRef.current?.(device.id);
      }
    };

    ws.onerror = () => {
      if (disposed) return;
      setConnState("disconnected");
      if (activeRef.current) {
        onErrorRef.current?.(
          `Lost live stream connection to ${deviceNameRef.current}.`,
        );
      }
    };

    ws.onmessage = (event) => {
      if (disposed) return;
      if (typeof event.data === "string") {
        let parsed: StreamServerEvent;
        try {
          parsed = JSON.parse(event.data) as StreamServerEvent;
        } catch {
          return;
        }
        if (parsed.type === "ready") {
          setTransport(parsed.transport);
          setSupportsDirectTouch(parsed.supportsDirectTouch);
        } else if (parsed.type === "stats") {
          setFps(parsed.fps);
          setDroppedFrames(parsed.droppedFrames);
          setTransport(parsed.transport);
        } else if (parsed.type === "idle_timeout") {
          onIdleTimeoutRef.current?.(device.id);
        } else if (parsed.type === "error") {
          if (activeRef.current) {
            onErrorRef.current?.(parsed.message);
          }
        }
        return;
      }

      if (!(event.data instanceof ArrayBuffer)) {
        return;
      }
      const packet = decodeVideoFrame(event.data);
      if (!packet) return;

      if (packet.codec === FrameCodec.PNG || packet.codec === FrameCodec.JPEG) {
        const mime =
          packet.codec === FrameCodec.PNG ? "image/png" : "image/jpeg";
        // Coalesce undecoded frames so at most one ImageBitmap is in flight at
        // a time, preventing unbounded Blob/ImageBitmap memory buildup.
        if (pendingDecode) {
          sendOnThisWs({ type: "ack", seq: pendingDecode.packet.seq });
        }
        pendingDecode = { packet, mime };
        pumpBitmapDecode();
        return;
      }

      if (
        packet.codec === FrameCodec.RGBA &&
        packet.width > 0 &&
        packet.height > 0
      ) {
        const canvas = canvasRef.current;
        if (canvas) {
          if (
            canvas.width !== packet.width ||
            canvas.height !== packet.height
          ) {
            canvas.width = packet.width;
            canvas.height = packet.height;
            deviceDimsRef.current = {
              width: packet.width,
              height: packet.height,
            };
            setDimensions({ width: packet.width, height: packet.height });
          }
          const ctx = canvas.getContext("2d");
          if (ctx) {
            let imageData = reusableImageDataRef.current;
            if (
              !imageData ||
              imageData.width !== packet.width ||
              imageData.height !== packet.height
            ) {
              imageData = ctx.createImageData(packet.width, packet.height);
              reusableImageDataRef.current = imageData;
            }
            if (packet.payload.byteLength === imageData.data.byteLength) {
              imageData.data.set(packet.payload);
              ctx.putImageData(imageData, 0, 0);
              setHasFrame(true);
            }
          }
        }
        sendOnThisWs({ type: "ack", seq: packet.seq });
        return;
      }

      // Hardware-accelerated WebCodecs H.264 Annex-B decoding (iOS VideoToolbox).
      if (
        packet.codec === FrameCodec.H264_ANNEXB &&
        typeof VideoDecoder !== "undefined" &&
        typeof EncodedVideoChunk !== "undefined"
      ) {
        const requestKeyframeThrottled = () => {
          const now = performance.now();
          if (now - lastKeyframeReqAt >= 500) {
            lastKeyframeReqAt = now;
            sendOnThisWs({ type: "request_keyframe" });
          }
        };

        if (h264NeedsKeyframe && !packet.isKeyframe) {
          requestKeyframeThrottled();
          sendOnThisWs({ type: "ack", seq: packet.seq });
          return;
        }

        const nextCodec = packet.isKeyframe
          ? (extractH264CodecFromAnnexB(packet.payload) ??
            h264ConfiguredCodec ??
            "avc1.42001F")
          : (h264ConfiguredCodec ?? "avc1.42001F");

        let decoder = decoderRef.current;
        if (
          !decoder ||
          decoder.state === "closed" ||
          (packet.isKeyframe &&
            h264ConfiguredCodec !== null &&
            h264ConfiguredCodec !== nextCodec)
        ) {
          if (decoder && decoder.state !== "closed") {
            try {
              decoder.close();
            } catch {
              // ignore
            }
          }
          decoder = new VideoDecoder({
            output: (frame) => {
              try {
                if (!disposed) {
                  paintCanvas(frame, frame.displayWidth, frame.displayHeight);
                }
              } finally {
                frame.close();
              }
            },
            error: () => {
              if (decoderRef.current === decoder) {
                decoderRef.current = null;
              }
              h264ConfiguredCodec = null;
              h264NeedsKeyframe = true;
              requestKeyframeThrottled();
            },
          });
          decoder.configure({
            codec: nextCodec,
            optimizeForLatency: true,
          });
          h264ConfiguredCodec = nextCodec;
          decoderRef.current = decoder;
        }

        // Avoid native decode queue buildup under heavy load.
        if (decoder.decodeQueueSize > 3 && !packet.isKeyframe) {
          h264NeedsKeyframe = true;
          requestKeyframeThrottled();
          sendOnThisWs({ type: "ack", seq: packet.seq });
          return;
        }
        try {
          decoder.decode(
            new EncodedVideoChunk({
              type: packet.isKeyframe ? "key" : "delta",
              timestamp: packet.seq * 16_666,
              data: packet.payload,
            }),
          );
          if (packet.isKeyframe) {
            h264NeedsKeyframe = false;
          }
        } catch {
          h264NeedsKeyframe = true;
          requestKeyframeThrottled();
        }
        sendOnThisWs({ type: "ack", seq: packet.seq });
      }
    };

    return () => {
      disposed = true;
      pendingDecode = null;
      wsRef.current = null;
      ws.onopen = null;
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
      try {
        ws.close();
      } catch {
        // ignore
      }
      if (decoderRef.current && decoderRef.current.state !== "closed") {
        try {
          decoderRef.current.close();
        } catch {
          // ignore
        }
      }
      decoderRef.current = null;
      reusableImageDataRef.current = null;
      const canvas = canvasRef.current ?? mountedCanvas;
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    };
  }, [device.id, reloadNonce, sessionNonce, paintCanvas]);

  const toDeviceCoords = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const { width, height } = deviceDimsRef.current;
      const x = Math.max(
        0,
        Math.min(width, ((clientX - rect.left) / rect.width) * width),
      );
      const y = Math.max(
        0,
        Math.min(height, ((clientY - rect.top) / rect.height) * height),
      );
      return { x: Math.round(x), y: Math.round(y) };
    },
    [],
  );

  // Non-passive wheel listener so trackpad/mouse-wheel scrolling translates
  // cleanly into simulator scroll events without scrolling the host page.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !supportsDirectTouch) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return; // Allow browser pinch-zoom shortcuts.
      e.preventDefault();
      const pt = toDeviceCoords(e.clientX, e.clientY);
      if (!pt) return;
      const accum = wheelAccumRef.current;
      accum.x = pt.x;
      accum.y = pt.y;
      const scale = e.deltaMode === 1 ? 24 : e.deltaMode === 2 ? 240 : 1;
      accum.dx += e.deltaX * scale;
      accum.dy += e.deltaY * scale;
      if (accum.timer === null) {
        accum.timer = window.setTimeout(() => {
          accum.timer = null;
          const dx = Math.round(accum.dx);
          const dy = Math.round(accum.dy);
          accum.dx = 0;
          accum.dy = 0;
          if (dx !== 0 || dy !== 0) {
            sendInput({
              kind: "scroll",
              x: accum.x,
              y: accum.y,
              deltaX: dx,
              deltaY: dy,
            });
          }
        }, 45);
      }
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      canvas.removeEventListener("wheel", onWheel);
    };
  }, [supportsDirectTouch, toDeviceCoords, sendInput]);

  const usesContinuousTouch =
    transport === "android-grpc" || transport === "ios-bridge";

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!supportsDirectTouch || e.button !== 0) return;
    const pt = toDeviceCoords(e.clientX, e.clientY);
    if (!pt) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus();
    draggingRef.current = {
      active: true,
      startX: pt.x,
      startY: pt.y,
      lastMoveAt: performance.now(),
      moved: false,
    };
    if (usesContinuousTouch) {
      sendInput({ kind: "touch", phase: "down", x: pt.x, y: pt.y });
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!supportsDirectTouch || !draggingRef.current.active) return;
    const pt = toDeviceCoords(e.clientX, e.clientY);
    if (!pt) return;
    const dx = pt.x - draggingRef.current.startX;
    const dy = pt.y - draggingRef.current.startY;
    if (Math.hypot(dx, dy) > 8) {
      draggingRef.current.moved = true;
    }
    const now = performance.now();
    // Stay safely above SimulatorKit's 16ms drag throttle so moves aren't dropped.
    if (usesContinuousTouch && now - draggingRef.current.lastMoveAt >= 18) {
      draggingRef.current.lastMoveAt = now;
      sendInput({ kind: "touch", phase: "move", x: pt.x, y: pt.y });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!supportsDirectTouch || !draggingRef.current.active) return;
    const drag = draggingRef.current;
    draggingRef.current.active = false;
    const pt = toDeviceCoords(e.clientX, e.clientY);
    if (!pt) return;
    if (usesContinuousTouch) {
      sendInput({ kind: "touch", phase: "up", x: pt.x, y: pt.y });
      return;
    }
    if (drag.moved) {
      sendInput({
        kind: "swipe",
        x1: drag.startX,
        y1: drag.startY,
        x2: pt.x,
        y2: pt.y,
        durationMs: 240,
      });
    } else {
      sendInput({ kind: "tap", x: pt.x, y: pt.y });
    }
  };

  const handlePasteClipboard = useCallback(async () => {
    if (!backendFetch) return;
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        showNotice("Clipboard is empty.");
        return;
      }
      const res = await backendFetch(
        `/api/devices/${encodeURIComponent(device.id)}/clipboard`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text, paste: true }),
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          message?: string;
        };
        onErrorRef.current?.(body.message ?? "Failed to paste clipboard.");
        return;
      }
      showNotice("Pasted clipboard to device.");
    } catch (err) {
      onErrorRef.current?.(
        err instanceof Error ? err.message : "Unable to read host clipboard.",
      );
    }
  }, [backendFetch, device.id, showNotice]);

  const handleRotateDevice = useCallback(async () => {
    if (!backendFetch) return;
    try {
      const res = await backendFetch(
        `/api/devices/${encodeURIComponent(device.id)}/rotate`,
        { method: "POST" },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          message?: string;
        };
        onErrorRef.current?.(body.message ?? "Failed to rotate device.");
        return;
      }
      showNotice("Rotated device.");
    } catch (err) {
      onErrorRef.current?.(err instanceof Error ? err.message : String(err));
    }
  }, [backendFetch, device.id, showNotice]);

  const handleOpenUrl = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      const targetUrl = urlInput.trim();
      if (!targetUrl || !backendFetch) return;
      setOpeningUrl(true);
      onErrorRef.current?.(null);
      try {
        const res = await backendFetch(
          `/api/devices/${encodeURIComponent(device.id)}/open-url`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: targetUrl }),
          },
        );
        const body = (await res.json().catch(() => ({}))) as {
          message?: string;
        };
        if (!res.ok) {
          onErrorRef.current?.(body.message ?? "Failed to open URL.");
          return;
        }
        showNotice(`Opened ${targetUrl}`);
        setUrlInput("");
      } catch (err) {
        onErrorRef.current?.(err instanceof Error ? err.message : String(err));
      } finally {
        setOpeningUrl(false);
      }
    },
    [backendFetch, device.id, showNotice, urlInput],
  );

  const handleDragOver = (e: DragEvent<HTMLElement>) => {
    if (!backendFetch) return;
    if (Array.from(e.dataTransfer.types).includes("Files")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      if (!dragOver) setDragOver(true);
    }
  };

  const handleDragLeave = (e: DragEvent<HTMLElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDragOver(false);
  };

  const handleDropFile = async (e: DragEvent<HTMLElement>) => {
    e.preventDefault();
    setDragOver(false);
    if (!backendFetch || installingApp) return;
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    const lower = file.name.toLowerCase();
    if (device.platform === "android" && !lower.endsWith(".apk")) {
      onErrorRef.current?.("Drop a .apk file to install onto Android.");
      return;
    }
    if (
      device.platform === "ios" &&
      !lower.endsWith(".zip") &&
      !lower.endsWith(".app")
    ) {
      onErrorRef.current?.(
        "Drop a .app.zip archive to install onto iOS Simulator.",
      );
      return;
    }
    if (file.size === 0) {
      onErrorRef.current?.(
        device.platform === "ios"
          ? "macOS .app bundles are folders — zip the .app first and drop the .zip archive."
          : "Dropped file is empty.",
      );
      return;
    }

    setInstallingApp(true);
    onErrorRef.current?.(null);
    showNotice(`Installing ${file.name}...`);
    try {
      const buf = await file.arrayBuffer();
      const res = await backendFetch(
        `/api/devices/${encodeURIComponent(device.id)}/install`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "x-filename": file.name,
          },
          body: buf,
        },
      );
      const body = (await res.json().catch(() => ({}))) as {
        message?: string;
        output?: string;
      };
      if (!res.ok) {
        onErrorRef.current?.(body.message ?? `Failed to install ${file.name}.`);
        return;
      }
      showNotice(`Installed ${file.name}`);
    } catch (err) {
      onErrorRef.current?.(err instanceof Error ? err.message : String(err));
    } finally {
      setInstallingApp(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (!supportsDirectTouch) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "v") {
      e.preventDefault();
      void handlePasteClipboard();
      return;
    }
    if (e.metaKey || e.ctrlKey) return;
    if (e.key === "Enter" || e.key === "Backspace" || e.key === "Escape") {
      e.preventDefault();
      sendInput({ kind: "key", key: e.key });
      return;
    }
    if (e.key.length === 1) {
      e.preventDefault();
      sendInput({ kind: "text", text: e.key });
    }
  };

  const handleSaveSnapshot = () => {
    const canvas = canvasRef.current;
    if (!canvas || !hasFrame) return;
    const link = document.createElement("a");
    link.download = `${device.name.replace(/\s+/g, "-").toLowerCase()}-snapshot.png`;
    link.href = canvas.toDataURL("image/png");
    link.click();
  };

  const handleButtonPress = (button: MobileHardwareButton) => {
    if (!supportsDirectTouch) return;
    sendInput({ kind: "button", button });
  };

  // Fit canvas proportionally inside the viewport in both portrait and landscape:
  // bound the longest side by baseCssLongest * zoom and clamp width to 100%.
  const baseCssLongest = 760;
  const aspect =
    dimensions.width > 0 && dimensions.height > 0
      ? dimensions.width / dimensions.height
      : 393 / 852;
  const isLandscape = aspect > 1;
  const displayWidth = isLandscape
    ? Math.round(baseCssLongest * zoom)
    : Math.round(baseCssLongest * zoom * aspect);
  const displayHeight = isLandscape
    ? Math.round(displayWidth / aspect)
    : Math.round(baseCssLongest * zoom);

  const transportLabel =
    transport === "android-grpc"
      ? "Android gRPC"
      : transport === "android-adb"
        ? "Android ADB"
        : transport === "ios-bridge"
          ? "iOS SimulatorKit"
          : transport === "ios-simctl"
            ? "iOS simctl"
            : "Offline";

  return (
    <div
      data-testid={`stream-canvas-${device.id}`}
      data-active={active ? "true" : "false"}
      style={{
        display: active ? "flex" : "none",
        flexDirection: "column",
        alignItems: "center",
        gap: "10px",
        width: "100%",
        maxWidth: "100%",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "6px",
          fontSize: "11.5px",
          fontFamily: "var(--aura-font-ui)",
          fontVariantNumeric: "tabular-nums",
          color: "var(--aura-text-tertiary)",
        }}
      >
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "4px",
            color:
              connState === "connected"
                ? "var(--aura-text-secondary)"
                : "var(--aura-text-tertiary)",
          }}
        >
          <Wifi size={12} strokeWidth={1.65} />
          {transportLabel}
        </span>
        <span aria-hidden>·</span>
        <span>
          {dimensions.width}×{dimensions.height}
        </span>
        <span aria-hidden>·</span>
        <span>{fps > 0 ? `${fps} fps` : hasFrame ? "idle" : "0 fps"}</span>
        {droppedFrames > 0 ? (
          <>
            <span aria-hidden>·</span>
            <span>{droppedFrames} dropped</span>
          </>
        ) : null}
        {!supportsDirectTouch ? (
          <>
            <span aria-hidden>·</span>
            <span>View only</span>
          </>
        ) : null}
      </div>

      <section
        aria-label={`${device.name} preview frame`}
        onDragEnter={handleDragOver}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={(e) => void handleDropFile(e)}
        style={{
          position: "relative",
          width: `min(${displayWidth}px, 100%)`,
          aspectRatio: `${dimensions.width || 393} / ${dimensions.height || 852}`,
          maxHeight: `${displayHeight}px`,
          overflow: "hidden",
          borderRadius: "24px",
          border: dragOver
            ? "6px solid var(--aura-accent-select-fg)"
            : "6px solid var(--aura-control-dark)",
          background: "#0b0c10",
          boxShadow: "var(--aura-shadow-elevated)",
        }}
      >
        <canvas
          ref={canvasRef}
          tabIndex={0}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onKeyDown={handleKeyDown}
          style={{
            width: "100%",
            height: "100%",
            display: "block",
            cursor: supportsDirectTouch ? "pointer" : "default",
            outline: "none",
            touchAction: "none",
          }}
        />
        {!hasFrame ? (
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "#cbd5e1",
              fontFamily: "var(--aura-font-ui)",
              fontSize: "12px",
              pointerEvents: "none",
            }}
          >
            {connState === "connecting"
              ? `Connecting to ${device.name}…`
              : `Waiting for ${device.name}…`}
          </div>
        ) : null}
        {dragOver || installingApp ? (
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: "8px",
              background: "rgba(15, 23, 42, 0.78)",
              color: "#f8fafc",
              fontFamily: "var(--aura-font-ui)",
              fontSize: "12px",
              fontWeight: 500,
              padding: "16px",
              textAlign: "center",
              pointerEvents: "none",
            }}
          >
            <Upload size={18} strokeWidth={1.65} />
            <span>
              {installingApp
                ? `Installing on ${device.name}…`
                : device.platform === "android"
                  ? "Drop .apk to install"
                  : "Drop .app.zip to install"}
            </span>
          </div>
        ) : null}
      </section>

      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "center",
          gap: "5px",
        }}
      >
        {supportsDirectTouch ? (
          <>
            <button
              type="button"
              onClick={() => handleButtonPress("back")}
              title="Back"
              style={hardwareBtnStyle}
            >
              <ArrowLeft size={12} strokeWidth={1.65} />
              Back
            </button>
            <button
              type="button"
              onClick={() => handleButtonPress("home")}
              title="Home"
              style={hardwareBtnStyle}
            >
              <Home size={12} strokeWidth={1.65} />
              Home
            </button>
            <button
              type="button"
              onClick={() => handleButtonPress("recents")}
              title="App Switcher"
              style={hardwareBtnStyle}
            >
              <Square size={11} strokeWidth={1.65} />
              Recents
            </button>
            <button
              type="button"
              onClick={() => handleButtonPress("power")}
              title="Power"
              style={hardwareBtnStyle}
            >
              <Power size={12} strokeWidth={1.65} />
            </button>
          </>
        ) : null}
        {backendFetch && device.platform === "android" ? (
          <button
            type="button"
            onClick={() => void handleRotateDevice()}
            title="Rotate"
            style={hardwareBtnStyle}
          >
            <RotateCw size={12} strokeWidth={1.65} />
            Rotate
          </button>
        ) : null}
        {backendFetch ? (
          <button
            type="button"
            onClick={() => void handlePasteClipboard()}
            title="Paste clipboard (⌘V)"
            style={hardwareBtnStyle}
          >
            <ClipboardPaste size={12} strokeWidth={1.65} />
            Paste
          </button>
        ) : null}
        <button
          type="button"
          onClick={handleSaveSnapshot}
          disabled={!hasFrame}
          title="Save snapshot"
          style={{
            ...hardwareBtnStyle,
            opacity: hasFrame ? 1 : 0.45,
            cursor: hasFrame ? "pointer" : "not-allowed",
          }}
        >
          <Camera size={12} strokeWidth={1.65} />
          Snapshot
        </button>
      </div>

      {backendFetch ? (
        <form
          onSubmit={(e) => void handleOpenUrl(e)}
          style={{
            display: "flex",
            alignItems: "center",
            gap: "6px",
            width: "100%",
            maxWidth: "380px",
          }}
        >
          <Link2
            size={12}
            strokeWidth={1.65}
            style={{ color: "var(--aura-text-tertiary)", flexShrink: 0 }}
          />
          <input
            type="text"
            aria-label="Open URL or deep link"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="Open URL or deep link"
            style={{
              flex: 1,
              minWidth: 0,
              height: "26px",
              padding: "0 8px",
              borderRadius: "6px",
              border: "1px solid var(--aura-border-default)",
              background: "var(--aura-surface-base)",
              color: "var(--aura-text-primary)",
              fontFamily: "var(--aura-font-ui)",
              fontSize: "12px",
            }}
          />
          <button
            type="submit"
            disabled={openingUrl || !urlInput.trim()}
            style={{
              ...hardwareBtnStyle,
              opacity: openingUrl || !urlInput.trim() ? 0.5 : 1,
              cursor:
                openingUrl || !urlInput.trim() ? "not-allowed" : "pointer",
            }}
          >
            {openingUrl ? "Opening…" : "Open"}
          </button>
        </form>
      ) : null}

      {statusNotice ? (
        <div
          role="status"
          style={{
            fontSize: "11.5px",
            color: "var(--aura-text-tertiary)",
            fontFamily: "var(--aura-font-ui)",
          }}
        >
          {statusNotice}
        </div>
      ) : null}
    </div>
  );
}

const hardwareBtnStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "4px",
  height: "26px",
  padding: "0 8px",
  borderRadius: "6px",
  border: "1px solid var(--aura-border-default)",
  background: "var(--aura-surface-base)",
  color: "var(--aura-text-secondary)",
  fontFamily: "var(--aura-font-ui)",
  fontSize: "11.5px",
  cursor: "pointer",
};
