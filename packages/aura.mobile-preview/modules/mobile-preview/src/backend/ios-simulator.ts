import { spawn } from "node:child_process";
import { accessSync, chmodSync, constants } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  decodeVideoFrame,
  FrameCodec,
  type MobileAccessibilityTree,
  type MobileDeviceEntry,
  type MobileInputEvent,
} from "../shared/frame-protocol";
import {
  type CapturedFrame,
  readPngDimensions,
  runBinaryCommand,
} from "./android-grpc";
import {
  getIosSimulatorUnsupportedReason,
  isIosSimulatorSupported,
} from "./platform";

export class IosSimulatorUnsupportedPlatformError extends Error {
  public readonly status = 501;
  public readonly code = "ios_simulator_unsupported_platform";

  constructor(platform: string = process.platform) {
    super(getIosSimulatorUnsupportedReason(platform));
    this.name = "IosSimulatorUnsupportedPlatformError";
  }
}

export function assertIosSimulatorSupported(
  platform: string = process.platform,
): void {
  if (!isIosSimulatorSupported(platform)) {
    throw new IosSimulatorUnsupportedPlatformError(platform);
  }
}

export function resolveIosBridgeBinaryPath(
  platform: string = process.platform,
): string | null {
  if (!isIosSimulatorSupported(platform)) {
    return null;
  }
  const candidates = [
    process.env.AURA_SIM_BRIDGE_PATH,
    // From compiled dist/backend.js -> ../native/aura-sim-bridge
    typeof __dirname === "string"
      ? path.resolve(__dirname, "../native/aura-sim-bridge")
      : undefined,
    // From src/backend/ios-simulator.ts -> ../../native/aura-sim-bridge
    typeof __dirname === "string"
      ? path.resolve(__dirname, "../../native/aura-sim-bridge")
      : undefined,
  ].filter((c): c is string => typeof c === "string" && c.length > 0);

  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // If extracted from an ASAR/archive without +x, restore executable bit once.
      try {
        accessSync(candidate, constants.F_OK);
        chmodSync(candidate, 0o755);
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // try next candidate
      }
    }
  }
  return null;
}

type SimctlDeviceRaw = {
  udid?: string;
  name?: string;
  state?: string;
  isAvailable?: boolean;
};

type SimctlListOutput = {
  devices?: Record<string, SimctlDeviceRaw[]>;
};

export function parseSimctlDevicesJson(
  rawJson: string,
  options?: { bridgeAvailable?: boolean },
): MobileDeviceEntry[] {
  const parsed = JSON.parse(rawJson) as SimctlListOutput;
  const entries: MobileDeviceEntry[] = [];
  const groups = parsed.devices ?? {};
  const bridgeAvailable = options?.bridgeAvailable ?? false;

  for (const [runtimeKey, list] of Object.entries(groups)) {
    if (!runtimeKey.includes("iOS")) continue;
    const runtimeLabel = runtimeKey
      .replace(/^com\.apple\.CoreSimulator\.SimRuntime\./, "")
      .replace(/-/g, " ");
    for (const dev of list) {
      if (!dev.udid || !dev.name || dev.isAvailable === false) continue;
      const state =
        dev.state === "Booted"
          ? "booted"
          : dev.state === "Booting"
            ? "booting"
            : "shutdown";
      entries.push({
        id: `ios:${dev.udid}`,
        platform: "ios",
        name: dev.name,
        state,
        runtime: runtimeLabel,
        udid: dev.udid,
        transport:
          state === "booted"
            ? bridgeAvailable
              ? "ios-bridge"
              : "ios-simctl"
            : "none",
        supportsDirectTouch: bridgeAvailable,
      });
    }
  }

  // Sort booted simulators first, then alphabetically.
  entries.sort((a, b) => {
    if (a.state === "booted" && b.state !== "booted") return -1;
    if (b.state === "booted" && a.state !== "booted") return 1;
    return a.name.localeCompare(b.name);
  });

  return entries;
}

export async function listIosSimulators(
  platform: string = process.platform,
): Promise<MobileDeviceEntry[]> {
  if (!isIosSimulatorSupported(platform)) {
    return [];
  }
  const bridgeAvailable = resolveIosBridgeBinaryPath(platform) !== null;
  try {
    const res = await runBinaryCommand(
      "xcrun",
      ["simctl", "list", "devices", "available", "-j"],
      8_000,
    );
    if (res.exitCode !== 0) {
      return [];
    }
    return parseSimctlDevicesJson(res.stdout.toString("utf8"), {
      bridgeAvailable,
    });
  } catch {
    return [];
  }
}

export async function bootIosSimulator(
  udid: string,
  platform: string = process.platform,
): Promise<void> {
  assertIosSimulatorSupported(platform);
  const res = await runBinaryCommand("xcrun", ["simctl", "boot", udid], 20_000);
  if (
    res.exitCode !== 0 &&
    !res.stderr.includes("Unable to boot device in current state: Booted")
  ) {
    throw new Error(
      res.stderr.trim() || `Failed to boot iOS Simulator ${udid}`,
    );
  }
}

export async function shutdownIosSimulator(
  udid: string,
  platform: string = process.platform,
): Promise<void> {
  assertIosSimulatorSupported(platform);
  const res = await runBinaryCommand(
    "xcrun",
    ["simctl", "shutdown", udid],
    15_000,
  );
  if (
    res.exitCode !== 0 &&
    !res.stderr.includes("Unable to shutdown device in current state: Shutdown")
  ) {
    throw new Error(
      res.stderr.trim() || `Failed to shut down iOS Simulator ${udid}`,
    );
  }
}

export async function captureIosSimulatorScreenshotPng(
  udid: string,
  platform: string = process.platform,
): Promise<CapturedFrame> {
  assertIosSimulatorSupported(platform);
  const res = await runBinaryCommand(
    "xcrun",
    ["simctl", "io", udid, "screenshot", "--type=png", "-"],
    8_000,
  );
  if (res.exitCode !== 0 || res.stdout.length === 0) {
    throw new Error(
      res.stderr.trim() ||
        `Failed to capture screenshot for iOS Simulator ${udid}`,
    );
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

export async function sendIosSimulatorInput(
  udid: string,
  event: MobileInputEvent,
  platform: string = process.platform,
): Promise<void> {
  assertIosSimulatorSupported(platform);
  const bridgePath = resolveIosBridgeBinaryPath(platform);
  if (!bridgePath) {
    throw new Error(
      "Native aura-sim-bridge helper is unavailable on this machine; rebuild bundled-modules/mobile-preview/native/aura-sim-bridge.",
    );
  }
  const res = await runBinaryCommand(
    bridgePath,
    ["input", udid, JSON.stringify(event)],
    5_000,
  );
  if (res.exitCode !== 0) {
    throw new Error(
      res.stderr.trim() ||
        `aura-sim-bridge input failed (exit ${res.exitCode})`,
    );
  }
}

export async function openIosUrl(
  udid: string,
  url: string,
  platform: string = process.platform,
): Promise<void> {
  assertIosSimulatorSupported(platform);
  const res = await runBinaryCommand(
    "xcrun",
    ["simctl", "openurl", udid, url],
    10_000,
  );
  if (res.exitCode !== 0) {
    throw new Error(
      res.stderr.trim() || `Failed to open URL on iOS Simulator ${udid}`,
    );
  }
}

export async function setIosClipboard(
  udid: string,
  text: string,
  paste = false,
  platform: string = process.platform,
): Promise<void> {
  assertIosSimulatorSupported(platform);
  await new Promise<void>((resolve, reject) => {
    const child = spawn("xcrun", ["simctl", "pbcopy", udid], {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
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
      reject(new Error(`xcrun simctl pbcopy timed out for ${udid}`));
    }, 8_000);
    child.stderr?.on("data", (c: Buffer) => stderrChunks.push(c));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else {
        reject(
          new Error(
            Buffer.concat(stderrChunks).toString("utf8").trim() ||
              `xcrun simctl pbcopy failed (exit ${code ?? "null"})`,
          ),
        );
      }
    });
    child.stdin?.end(text, "utf8");
  });

  if (paste) {
    const bridgePath = resolveIosBridgeBinaryPath(platform);
    if (bridgePath) {
      await runBinaryCommand(
        bridgePath,
        ["input", udid, JSON.stringify({ kind: "key", key: "Paste" })],
        5_000,
      ).catch(() => {});
    }
  }
}

async function findAppBundleRecursive(
  dir: string,
  depth = 0,
): Promise<string | null> {
  if (depth > 4) return null;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name.startsWith("__MACOSX")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name.toLowerCase().endsWith(".app")) {
      return full;
    }
  }
  for (const entry of entries) {
    if (entry.name.startsWith("__MACOSX") || !entry.isDirectory()) continue;
    const nested = await findAppBundleRecursive(
      path.join(dir, entry.name),
      depth + 1,
    );
    if (nested) return nested;
  }
  return null;
}

export async function installIosApp(
  udid: string,
  appOrZipPath: string,
  platform: string = process.platform,
): Promise<{ output: string }> {
  assertIosSimulatorSupported(platform);
  const lower = appOrZipPath.toLowerCase();
  let tempExtractDir: string | null = null;
  let installTarget = appOrZipPath;

  try {
    if (lower.endsWith(".zip")) {
      tempExtractDir = await mkdtemp(path.join(os.tmpdir(), "aura-ios-app-"));
      const extractRes = await runBinaryCommand(
        "ditto",
        ["-xk", appOrZipPath, tempExtractDir],
        30_000,
      );
      if (extractRes.exitCode !== 0) {
        throw new Error(
          extractRes.stderr.trim() ||
            `Failed to extract iOS app archive "${path.basename(appOrZipPath)}"`,
        );
      }
      const foundApp = await findAppBundleRecursive(tempExtractDir);
      if (!foundApp) {
        throw new Error(
          `Archive "${path.basename(appOrZipPath)}" does not contain a .app bundle.`,
        );
      }
      installTarget = foundApp;
    }

    const res = await runBinaryCommand(
      "xcrun",
      ["simctl", "install", udid, installTarget],
      60_000,
    );
    const combined = `${res.stdout.toString("utf8")}\n${res.stderr}`.trim();
    if (res.exitCode !== 0) {
      throw new Error(
        combined || `Failed to install app onto iOS Simulator ${udid}`,
      );
    }
    return { output: combined || "Installed" };
  } finally {
    if (tempExtractDir) {
      await rm(tempExtractDir, { recursive: true, force: true }).catch(
        () => {},
      );
    }
  }
}

export async function dumpIosAccessibilityTree(
  udid: string,
  platform: string = process.platform,
): Promise<MobileAccessibilityTree> {
  assertIosSimulatorSupported(platform);
  const bridgePath = resolveIosBridgeBinaryPath(platform);
  if (!bridgePath) {
    throw new Error(
      "Native aura-sim-bridge helper is unavailable on this machine; rebuild bundled-modules/mobile-preview/native/aura-sim-bridge.",
    );
  }
  const res = await runBinaryCommand(
    bridgePath,
    ["accessibility", udid],
    10_000,
  );
  if (res.exitCode !== 0) {
    throw new Error(
      res.stderr.trim() ||
        `aura-sim-bridge accessibility failed (exit ${res.exitCode})`,
    );
  }
  const parsed = JSON.parse(
    res.stdout.toString("utf8"),
  ) as MobileAccessibilityTree;
  return parsed;
}

export type IosBridgeSessionHandle = {
  sendInput: (event: MobileInputEvent) => Promise<void>;
  requestKeyframe: () => void;
  stop: () => void;
};

const MAX_BRIDGE_RX_BUFFER_BYTES = 32 * 1024 * 1024;

export function startIosBridgeSession(input: {
  udid: string;
  bridgePath: string;
  fps?: number;
  codec?: "h264" | "jpeg";
  maxDim?: number;
  quality?: number;
  onFrame: (frame: CapturedFrame) => void;
  onError: (err: Error) => void;
}): IosBridgeSessionHandle {
  const child = spawn(
    input.bridgePath,
    [
      "session",
      input.udid,
      "--fps",
      String(input.fps ?? 60),
      "--codec",
      input.codec ?? "jpeg",
      "--max-dim",
      String(input.maxDim ?? 1280),
      "--quality",
      String(input.quality ?? 0.82),
    ],
    {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  let stopped = false;
  let rxChunks: Buffer[] = [];
  let rxBytes = 0;
  let lastStderr = "";
  let killTimer: ReturnType<typeof setTimeout> | null = null;

  const clearKillTimer = () => {
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
  };

  const resetRx = () => {
    rxChunks = [];
    rxBytes = 0;
  };

  const peekHeaderLen = (): number => {
    if (rxChunks.length === 1 && rxChunks[0] && rxChunks[0].length >= 4) {
      return rxChunks[0].readUInt32BE(0);
    }
    const header = Buffer.allocUnsafe(4);
    let copied = 0;
    for (const chunk of rxChunks) {
      const take = Math.min(4 - copied, chunk.length);
      chunk.copy(header, copied, 0, take);
      copied += take;
      if (copied >= 4) break;
    }
    return header.readUInt32BE(0);
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    resetRx();
    child.stdout?.removeAllListeners("data");
    child.stderr?.removeAllListeners("data");
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    if (child.exitCode === null && child.signalCode === null) {
      clearKillTimer();
      killTimer = setTimeout(() => {
        killTimer = null;
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }, 2_000);
      killTimer.unref?.();
    }
  };

  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8").trim();
    if (!text) return;
    lastStderr = (lastStderr ? `${lastStderr}\n${text}` : text).slice(-1024);
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    if (stopped) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length === 0) return;

    rxChunks.push(buf);
    rxBytes += buf.length;

    if (rxBytes > MAX_BRIDGE_RX_BUFFER_BYTES) {
      stop();
      input.onError(
        new Error(
          `aura-sim-bridge buffer exceeded ${MAX_BRIDGE_RX_BUFFER_BYTES} bytes`,
        ),
      );
      return;
    }

    while (rxBytes >= 4 && !stopped) {
      const frameLen = peekHeaderLen();
      if (frameLen < 16 || frameLen > 16 * 1024 * 1024) {
        stop();
        input.onError(
          new Error(`Invalid aura-sim-bridge frame length: ${frameLen}`),
        );
        return;
      }
      if (rxBytes < 4 + frameLen) {
        break;
      }

      // Flatten once when a full frame is ready, copying out the frame and any
      // small remainder so old multi-MB buffer slabs are never retained.
      const combined =
        rxChunks.length === 1 && rxChunks[0]
          ? rxChunks[0]
          : Buffer.concat(rxChunks, rxBytes);
      const auraBytes = Buffer.from(combined.subarray(4, 4 + frameLen));
      const remainingLen = combined.length - (4 + frameLen);
      if (remainingLen > 0) {
        const remainder = Buffer.from(combined.subarray(4 + frameLen));
        rxChunks = [remainder];
        rxBytes = remainder.length;
      } else {
        resetRx();
      }

      const decoded = decodeVideoFrame(auraBytes);
      if (!decoded) continue;
      input.onFrame({
        bytes: decoded.payload,
        width: decoded.width,
        height: decoded.height,
        format:
          decoded.codec === FrameCodec.H264_ANNEXB
            ? "h264"
            : decoded.codec === FrameCodec.JPEG
              ? "jpeg"
              : decoded.codec === FrameCodec.RGBA
                ? "rgba"
                : "png",
        isKeyframe: decoded.isKeyframe,
      });
    }
  });

  child.on("error", (err) => {
    clearKillTimer();
    if (!stopped) {
      stop();
      input.onError(err);
    }
  });

  child.on("close", (code, signal) => {
    clearKillTimer();
    resetRx();
    if (!stopped) {
      stopped = true;
      const detail = lastStderr ? ` (${lastStderr})` : "";
      input.onError(
        new Error(
          `aura-sim-bridge session exited unexpectedly (code ${code ?? "null"}, signal ${signal ?? "none"})${detail}`,
        ),
      );
    }
  });

  return {
    sendInput: async (event) => {
      if (stopped || !child.stdin || child.stdin.destroyed) return;
      child.stdin.write(`${JSON.stringify(event)}\n`);
    },
    requestKeyframe: () => {
      if (stopped || !child.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(`${JSON.stringify({ type: "request_keyframe" })}\n`);
      } catch {
        // ignore
      }
    },
    stop,
  };
}
