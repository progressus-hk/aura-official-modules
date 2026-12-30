import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  MobileAccessibilityElement,
  MobileAccessibilityTree,
  MobileDeviceEntry,
  MobileHardwareButton,
  MobileInputEvent,
  PlatformSupportInfo,
} from "../shared/frame-protocol";
import {
  AndroidEmulatorGrpcClient,
  captureAdbScreenshotPng,
  discoverRunningAndroidEmulators,
  dumpAndroidAccessibilityTree,
  installAndroidApk,
  isCommandAvailable,
  launchAndroidAvd,
  listAndroidDevices,
  openAndroidUrl,
  resolveAndroidBinaryPath,
  rotateAndroidEmulator,
  sendAndroidInput,
  setAndroidClipboard,
  shutdownAndroidEmulator,
} from "./android-grpc";
import {
  assertIosSimulatorSupported,
  bootIosSimulator,
  captureIosSimulatorScreenshotPng,
  dumpIosAccessibilityTree,
  type IosBridgeSessionHandle,
  IosSimulatorUnsupportedPlatformError,
  installIosApp,
  listIosSimulators,
  openIosUrl,
  resolveIosBridgeBinaryPath,
  sendIosSimulatorInput,
  setIosClipboard,
  shutdownIosSimulator,
  startIosBridgeSession,
} from "./ios-simulator";
import { buildPlatformSupportInfo, isIosSimulatorSupported } from "./platform";
import {
  MobileStreamSession,
  type StreamWebSocketLike,
} from "./stream-session";

type PreviewEntry = {
  previewId: string;
  url: string;
  origin: string;
  host: string;
  port: number;
  label?: string;
};

type PreviewCapability = {
  open(input: {
    host?: "127.0.0.1" | "localhost" | "::1";
    port: number;
    label?: string;
  }): Promise<PreviewEntry>;
  revoke(previewId: string): Promise<boolean>;
  list(): Promise<PreviewEntry[]>;
};

type PreviewCapabilities = {
  preview?: PreviewCapability;
};

type HttpHandler = (request: Request) => Response | Promise<Response>;
type WebSocketHandler = (
  ws: StreamWebSocketLike,
  info: {
    path: string;
    headers: Record<string, string | string[] | undefined>;
  },
) => void | Promise<void>;

type ModuleHostContext = PreviewCapabilities & {
  host?: PreviewCapabilities;
  capabilities?: PreviewCapabilities;
  onFetch?: (handler: HttpHandler) => void;
  registerHttpHandler?: (handler: HttpHandler) => void;
  onWebSocket?: (handler: WebSocketHandler) => void;
  registerTool?: (name: string, handler: (input: unknown) => unknown) => void;
  /** Optional platform override used in unit tests. */
  platformOverride?: string;
};

class MobilePreviewBackendError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "MobilePreviewBackendError";
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function resolvePreviewCapability(
  ctx: ModuleHostContext,
): PreviewCapability | null {
  const preview = ctx.preview ?? ctx.host?.preview ?? ctx.capabilities?.preview;
  if (!preview || typeof preview.open !== "function") {
    return null;
  }
  return preview;
}

function normalizeRoutePath(pathname: string): string {
  if (pathname === "/api") return "/";
  if (pathname.startsWith("/api/")) return pathname.slice(4);
  return pathname;
}

function parsePort(rawPort: unknown): number {
  const numeric =
    typeof rawPort === "number"
      ? rawPort
      : typeof rawPort === "string" && /^\d+$/.test(rawPort.trim())
        ? Number(rawPort.trim())
        : Number.NaN;
  if (!Number.isInteger(numeric) || numeric < 1 || numeric > 65535) {
    throw new MobilePreviewBackendError(
      400,
      "validation_error",
      "port must be an integer between 1 and 65535.",
    );
  }
  return numeric;
}

function parseHost(rawHost: unknown): "127.0.0.1" | "localhost" | "::1" {
  if (rawHost === undefined || rawHost === null || rawHost === "") {
    return "127.0.0.1";
  }
  if (typeof rawHost !== "string") {
    throw new MobilePreviewBackendError(
      400,
      "validation_error",
      "host must be 127.0.0.1, localhost, or ::1.",
    );
  }
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed === "127.0.0.1" || trimmed === "localhost" || trimmed === "::1") {
    return trimmed;
  }
  throw new MobilePreviewBackendError(
    403,
    "preview_host_forbidden",
    `Preview host "${rawHost}" is not a loopback address.`,
  );
}

const VALID_BUTTONS = new Set<MobileHardwareButton>([
  "home",
  "back",
  "recents",
  "power",
  "volume-up",
  "volume-down",
]);

const MAX_UPLOAD_INSTALL_BYTES = 512 * 1024 * 1024;

function validateOpenUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== "string") {
    throw new MobilePreviewBackendError(
      400,
      "validation_error",
      "url must be a non-empty string.",
    );
  }
  const trimmed = rawUrl.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 2048 ||
    /[\s\r\n\0]/.test(trimmed) ||
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    throw new MobilePreviewBackendError(
      400,
      "validation_error",
      `Invalid URL "${trimmed}". Include a scheme such as https:// or myapp://.`,
    );
  }
  return trimmed;
}

export function findAccessibilityElement(
  elements: readonly MobileAccessibilityElement[],
  query: {
    index?: number;
    identifier?: string;
    label?: string;
    text?: string;
    role?: string;
  },
): MobileAccessibilityElement | null {
  if (
    typeof query.index === "number" &&
    Number.isInteger(query.index) &&
    query.index >= 0
  ) {
    return elements.find((el) => el.index === query.index) ?? null;
  }

  const roleNeedle = query.role?.trim().toLowerCase() || "";
  const candidates = roleNeedle
    ? elements.filter((el) => el.role.toLowerCase().includes(roleNeedle))
    : elements;

  const preferClickable = (
    list: readonly MobileAccessibilityElement[],
  ): MobileAccessibilityElement | null => {
    if (list.length === 0) return null;
    return list.find((el) => el.clickable) ?? list[0] ?? null;
  };

  const idNeedle = query.identifier?.trim().toLowerCase() || "";
  if (idNeedle) {
    const exact = candidates.filter(
      (el) => el.identifier.toLowerCase() === idNeedle,
    );
    if (exact.length > 0) return preferClickable(exact);
    const partial = candidates.filter((el) =>
      el.identifier.toLowerCase().includes(idNeedle),
    );
    if (partial.length > 0) return preferClickable(partial);
  }

  const labelNeedle = (query.label ?? query.text ?? "").trim().toLowerCase();
  if (labelNeedle) {
    const exact = candidates.filter(
      (el) =>
        el.label.toLowerCase() === labelNeedle ||
        el.text.toLowerCase() === labelNeedle,
    );
    if (exact.length > 0) return preferClickable(exact);
    const partial = candidates.filter(
      (el) =>
        el.label.toLowerCase().includes(labelNeedle) ||
        el.text.toLowerCase().includes(labelNeedle),
    );
    if (partial.length > 0) return preferClickable(partial);
  }

  return null;
}

function parseDeviceId(raw: unknown): {
  platform: "android" | "ios";
  kind: "serial" | "avd" | "udid";
  target: string;
  id: string;
} {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new MobilePreviewBackendError(
      400,
      "validation_error",
      "deviceId must be a non-empty string.",
    );
  }
  const id = raw.trim();
  if (id.startsWith("android:avd:")) {
    const avd = id.slice("android:avd:".length);
    if (!avd || /[\s/\\]/.test(avd)) {
      throw new MobilePreviewBackendError(
        400,
        "validation_error",
        `Invalid Android AVD deviceId "${id}".`,
      );
    }
    return { platform: "android", kind: "avd", target: avd, id };
  }
  if (id.startsWith("android:")) {
    const serial = id.slice("android:".length);
    if (!serial || /[\s/\\]/.test(serial)) {
      throw new MobilePreviewBackendError(
        400,
        "validation_error",
        `Invalid Android deviceId "${id}".`,
      );
    }
    return { platform: "android", kind: "serial", target: serial, id };
  }
  if (id.startsWith("ios:")) {
    const udid = id.slice("ios:".length);
    if (!udid || /[\s/\\]/.test(udid)) {
      throw new MobilePreviewBackendError(
        400,
        "validation_error",
        `Invalid iOS Simulator deviceId "${id}".`,
      );
    }
    return { platform: "ios", kind: "udid", target: udid, id };
  }
  throw new MobilePreviewBackendError(
    400,
    "validation_error",
    `Unsupported deviceId "${id}". Expected android:<serial>, android:avd:<name>, or ios:<udid>.`,
  );
}

function classifyError(error: unknown): {
  status: number;
  code: string;
  message: string;
} {
  if (
    error instanceof MobilePreviewBackendError ||
    error instanceof IosSimulatorUnsupportedPlatformError
  ) {
    return {
      status: error.status,
      code: error.code,
      message: error.message,
    };
  }
  if (error && typeof error === "object") {
    const record = error as {
      code?: unknown;
      status?: unknown;
      message?: unknown;
    };
    const code =
      typeof record.code === "string" && record.code.length > 0
        ? record.code
        : "preview_error";
    const message =
      typeof record.message === "string" && record.message.length > 0
        ? record.message
        : String(error);
    const status =
      typeof record.status === "number" &&
      record.status >= 400 &&
      record.status < 600
        ? record.status
        : 500;
    return { status, code, message };
  }
  return {
    status: 500,
    code: "preview_error",
    message: String(error),
  };
}

export function activate(ctx: ModuleHostContext) {
  const hostPlatform = ctx.platformOverride ?? process.platform;
  const preview = resolvePreviewCapability(ctx);
  const activeSessions = new Set<MobileStreamSession>();
  const activeSessionsByDevice = new Map<string, MobileStreamSession>();

  const registerSession = (deviceId: string, session: MobileStreamSession) => {
    const previous = activeSessionsByDevice.get(deviceId);
    if (previous && previous !== session) {
      previous.stop();
    }
    activeSessions.add(session);
    activeSessionsByDevice.set(deviceId, session);
  };

  const unregisterSession = (
    deviceId: string,
    session: MobileStreamSession,
  ) => {
    activeSessions.delete(session);
    if (activeSessionsByDevice.get(deviceId) === session) {
      activeSessionsByDevice.delete(deviceId);
    }
  };

  const requirePreview = (): PreviewCapability => {
    if (!preview) {
      throw new MobilePreviewBackendError(
        503,
        "capability_unavailable",
        "preview capability is unavailable.",
      );
    }
    return preview;
  };

  const getCapabilities = async (): Promise<PlatformSupportInfo> => {
    const iosSupported = isIosSimulatorSupported(hostPlatform);
    const adbBin = resolveAndroidBinaryPath("adb", { platform: hostPlatform });
    const emulatorBin = resolveAndroidBinaryPath("emulator", {
      platform: hostPlatform,
    });
    const [xcrunAvailable, adbAvailable, emulatorAvailable, grpcInstances] =
      await Promise.all([
        iosSupported
          ? isCommandAvailable("xcrun", ["simctl", "help"])
          : Promise.resolve(false),
        isCommandAvailable(adbBin, ["version"]),
        isCommandAvailable(emulatorBin, ["-version"]),
        discoverRunningAndroidEmulators({ platform: hostPlatform }),
      ]);

    return buildPlatformSupportInfo({
      platform: hostPlatform,
      xcrunAvailable,
      adbAvailable,
      emulatorAvailable,
      runningGrpcCount: grpcInstances.length,
    });
  };

  const listAllDevices = async (
    platformFilter: "all" | "android" | "ios" = "all",
  ): Promise<{
    capabilities: PlatformSupportInfo;
    devices: MobileDeviceEntry[];
  }> => {
    const capabilities = await getCapabilities();
    const devices: MobileDeviceEntry[] = [];

    if (platformFilter === "all" || platformFilter === "android") {
      const android = await listAndroidDevices({ platform: hostPlatform });
      devices.push(...android.devices);
    }

    if (platformFilter === "all" || platformFilter === "ios") {
      if (capabilities.iosSimulator.supported) {
        const iosDevices = await listIosSimulators(hostPlatform);
        devices.push(...iosDevices);
      }
    }

    return { capabilities, devices };
  };

  const resolveAndroidGrpcClient = async (
    serial: string,
  ): Promise<AndroidEmulatorGrpcClient | undefined> => {
    const running = await discoverRunningAndroidEmulators({
      platform: hostPlatform,
    });
    const match = running.find((item) => item.serial === serial);
    if (!match) return undefined;
    return new AndroidEmulatorGrpcClient(match.grpcPort, match.grpcToken);
  };

  const bootDevice = async (rawDeviceId: unknown) => {
    const parsed = parseDeviceId(rawDeviceId);
    if (parsed.platform === "ios") {
      assertIosSimulatorSupported(hostPlatform);
      await bootIosSimulator(parsed.target, hostPlatform);
      return { ok: true, deviceId: parsed.id, state: "booted" as const };
    }
    if (parsed.kind === "avd") {
      const launched = await launchAndroidAvd(parsed.target, {
        platform: hostPlatform,
      });
      return {
        ok: true,
        deviceId: parsed.id,
        state: "booting" as const,
        pid: launched.pid,
      };
    }
    return { ok: true, deviceId: parsed.id, state: "booted" as const };
  };

  const shutdownDevice = async (rawDeviceId: unknown) => {
    const parsed = parseDeviceId(rawDeviceId);
    if (parsed.platform === "ios") {
      assertIosSimulatorSupported(hostPlatform);
      activeSessionsByDevice.get(parsed.id)?.stop();
      await shutdownIosSimulator(parsed.target, hostPlatform);
      return { ok: true, deviceId: parsed.id, state: "shutdown" as const };
    }
    if (parsed.kind === "avd") {
      throw new MobilePreviewBackendError(
        409,
        "device_not_booted",
        `Android AVD "${parsed.target}" is not running.`,
      );
    }
    activeSessionsByDevice.get(parsed.id)?.stop();
    await shutdownAndroidEmulator(parsed.target);
    return { ok: true, deviceId: parsed.id, state: "shutdown" as const };
  };

  const rotateDevice = async (rawDeviceId: unknown) => {
    const parsed = parseDeviceId(rawDeviceId);
    if (parsed.platform === "ios") {
      assertIosSimulatorSupported(hostPlatform);
      throw new MobilePreviewBackendError(
        400,
        "unsupported_operation",
        "Programmatic rotation is currently supported for Android Emulators; rotate iOS Simulators via Simulator.app (Cmd+Left/Right).",
      );
    }
    if (parsed.kind === "avd") {
      throw new MobilePreviewBackendError(
        409,
        "device_not_booted",
        `Android AVD "${parsed.target}" is not running.`,
      );
    }
    await rotateAndroidEmulator(parsed.target);
    return { ok: true, deviceId: parsed.id };
  };

  const setDeviceClipboard = async (
    rawDeviceId: unknown,
    rawText: unknown,
    paste = false,
  ) => {
    const parsed = parseDeviceId(rawDeviceId);
    if (typeof rawText !== "string") {
      throw new MobilePreviewBackendError(
        400,
        "validation_error",
        "text must be a string.",
      );
    }
    if (parsed.platform === "ios") {
      assertIosSimulatorSupported(hostPlatform);
      await setIosClipboard(parsed.target, rawText, paste, hostPlatform);
      return { ok: true, deviceId: parsed.id };
    }
    if (parsed.kind === "avd") {
      throw new MobilePreviewBackendError(
        409,
        "device_not_booted",
        `Android AVD "${parsed.target}" is not running.`,
      );
    }
    const grpcClient = await resolveAndroidGrpcClient(parsed.target);
    try {
      await setAndroidClipboard({
        serial: parsed.target,
        text: rawText,
        paste,
        grpcClient,
      });
    } finally {
      grpcClient?.close();
    }
    return { ok: true, deviceId: parsed.id };
  };

  const openDeviceUrl = async (rawDeviceId: unknown, rawUrl: unknown) => {
    const parsed = parseDeviceId(rawDeviceId);
    if (parsed.platform === "ios") {
      assertIosSimulatorSupported(hostPlatform);
    }
    const validatedUrl = validateOpenUrl(rawUrl);
    if (parsed.platform === "ios") {
      await openIosUrl(parsed.target, validatedUrl, hostPlatform);
      return { ok: true, deviceId: parsed.id, url: validatedUrl };
    }
    if (parsed.kind === "avd") {
      throw new MobilePreviewBackendError(
        409,
        "device_not_booted",
        `Android AVD "${parsed.target}" is not running.`,
      );
    }
    await openAndroidUrl(parsed.target, validatedUrl);
    return { ok: true, deviceId: parsed.id, url: validatedUrl };
  };

  const installDeviceApp = async (rawDeviceId: unknown, rawPath: unknown) => {
    const parsed = parseDeviceId(rawDeviceId);
    if (parsed.platform === "ios") {
      assertIosSimulatorSupported(hostPlatform);
    }
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
      throw new MobilePreviewBackendError(
        400,
        "validation_error",
        "path must be a non-empty file path.",
      );
    }
    const appPath = rawPath.trim();
    const lower = appPath.toLowerCase();
    if (parsed.platform === "ios") {
      if (!lower.endsWith(".app") && !lower.endsWith(".zip")) {
        throw new MobilePreviewBackendError(
          400,
          "validation_error",
          "iOS Simulator installs require a .app bundle or a .zip archive containing a .app bundle.",
        );
      }
      const res = await installIosApp(parsed.target, appPath, hostPlatform);
      return { ok: true, deviceId: parsed.id, output: res.output };
    }
    if (parsed.kind === "avd") {
      throw new MobilePreviewBackendError(
        409,
        "device_not_booted",
        `Android AVD "${parsed.target}" is not running.`,
      );
    }
    if (!lower.endsWith(".apk")) {
      throw new MobilePreviewBackendError(
        400,
        "validation_error",
        "Android installs require a .apk file.",
      );
    }
    const res = await installAndroidApk(parsed.target, appPath);
    return { ok: true, deviceId: parsed.id, output: res.output };
  };

  const getDeviceAccessibilityTree = async (
    rawDeviceId: unknown,
  ): Promise<MobileAccessibilityTree> => {
    const parsed = parseDeviceId(rawDeviceId);
    if (parsed.platform === "ios") {
      assertIosSimulatorSupported(hostPlatform);
      return dumpIosAccessibilityTree(parsed.target, hostPlatform);
    }
    if (parsed.kind === "avd") {
      throw new MobilePreviewBackendError(
        409,
        "device_not_booted",
        `Android AVD "${parsed.target}" is not running.`,
      );
    }
    return dumpAndroidAccessibilityTree(parsed.target);
  };

  const captureDeviceScreenshot = async (rawDeviceId: unknown) => {
    const parsed = parseDeviceId(rawDeviceId);
    if (parsed.platform === "ios") {
      assertIosSimulatorSupported(hostPlatform);
      return captureIosSimulatorScreenshotPng(parsed.target, hostPlatform);
    }
    if (parsed.kind === "avd") {
      throw new MobilePreviewBackendError(
        409,
        "device_not_booted",
        `Android AVD "${parsed.target}" is not running. Boot it first.`,
      );
    }
    const grpc = await resolveAndroidGrpcClient(parsed.target);
    if (grpc) {
      try {
        return await grpc.getScreenshotPng();
      } catch {
        // Fall through to adb screencap.
      } finally {
        grpc.close();
      }
    }
    return captureAdbScreenshotPng(parsed.target);
  };

  const dispatchDeviceInput = async (
    rawDeviceId: unknown,
    event: MobileInputEvent,
  ) => {
    const parsed = parseDeviceId(rawDeviceId);
    if (parsed.platform === "ios") {
      assertIosSimulatorSupported(hostPlatform);
      await sendIosSimulatorInput(parsed.target, event, hostPlatform);
      return { ok: true };
    }
    if (parsed.kind === "avd") {
      throw new MobilePreviewBackendError(
        409,
        "device_not_booted",
        `Android AVD "${parsed.target}" is not running.`,
      );
    }
    const grpcClient = await resolveAndroidGrpcClient(parsed.target);
    try {
      await sendAndroidInput({
        serial: parsed.target,
        event,
        grpcClient,
      });
    } finally {
      grpcClient?.close();
    }
    return { ok: true };
  };

  const handleHttp: HttpHandler = async (request) => {
    const url = new URL(request.url, "http://localhost");
    const routePath = normalizeRoutePath(url.pathname);
    const method = request.method.toUpperCase();

    try {
      // --- Existing Local Dev Server Preview Origin routes (preserved) ---
      if (routePath === "/previews" && method === "GET") {
        const previews = await requirePreview().list();
        return Response.json({ previews });
      }

      if (routePath === "/previews" && method === "POST") {
        let rawBody: unknown;
        try {
          rawBody = await request.json();
        } catch {
          throw new MobilePreviewBackendError(
            400,
            "invalid_json",
            "Request body must be valid JSON.",
          );
        }
        const body = asRecord(rawBody);
        const host = parseHost(body.host);
        const port = parsePort(body.port);
        const label =
          typeof body.label === "string" && body.label.trim().length > 0
            ? body.label.trim()
            : undefined;

        const created = await requirePreview().open({
          host,
          port,
          ...(label !== undefined ? { label } : {}),
        });
        return Response.json(created, { status: 201 });
      }

      if (routePath.startsWith("/previews/") && method === "DELETE") {
        const previewId = decodeURIComponent(
          routePath.slice("/previews/".length),
        ).trim();
        if (!previewId || previewId.includes("/")) {
          throw new MobilePreviewBackendError(
            400,
            "validation_error",
            "previewId must be a valid identifier.",
          );
        }
        const revoked = await requirePreview().revoke(previewId);
        return Response.json({
          ok: true,
          revoked,
          previewId,
        });
      }

      // --- Mobile Simulator / Emulator routes ---
      if (routePath === "/capabilities" && method === "GET") {
        const capabilities = await getCapabilities();
        return Response.json(capabilities);
      }

      if (routePath === "/devices" && method === "GET") {
        const rawPlatform = url.searchParams.get("platform");
        const filter =
          rawPlatform === "android" || rawPlatform === "ios"
            ? rawPlatform
            : "all";
        const result = await listAllDevices(filter);
        return Response.json(result);
      }

      const deviceActionMatch =
        /^\/devices\/([^/]+)\/(boot|shutdown|screenshot|input|rotate|clipboard|open-url|install|accessibility)$/.exec(
          routePath,
        );
      if (deviceActionMatch) {
        const deviceId = decodeURIComponent(deviceActionMatch[1] ?? "");
        const action = deviceActionMatch[2];

        if (action === "boot" && method === "POST") {
          return Response.json(await bootDevice(deviceId));
        }

        if (action === "shutdown" && method === "POST") {
          return Response.json(await shutdownDevice(deviceId));
        }

        if (action === "rotate" && method === "POST") {
          return Response.json(await rotateDevice(deviceId));
        }

        if (action === "clipboard" && method === "POST") {
          const body = asRecord(await request.json().catch(() => ({})));
          return Response.json(
            await setDeviceClipboard(deviceId, body.text, body.paste === true),
          );
        }

        if (action === "open-url" && method === "POST") {
          const body = asRecord(await request.json().catch(() => ({})));
          return Response.json(await openDeviceUrl(deviceId, body.url));
        }

        if (action === "accessibility" && method === "GET") {
          return Response.json(await getDeviceAccessibilityTree(deviceId));
        }

        if (action === "install" && method === "POST") {
          const parsedTarget = parseDeviceId(deviceId);
          if (parsedTarget.platform === "ios") {
            assertIosSimulatorSupported(hostPlatform);
          }
          const contentType = (
            request.headers.get("content-type") ?? ""
          ).toLowerCase();
          if (contentType.includes("application/json")) {
            const body = asRecord(await request.json().catch(() => ({})));
            return Response.json(await installDeviceApp(deviceId, body.path));
          }
          const rawFilename =
            request.headers.get("x-filename") ??
            url.searchParams.get("filename") ??
            "";
          const safeName = path
            .basename(rawFilename.trim())
            .replace(/[^a-zA-Z0-9._-]/g, "_");
          if (!safeName) {
            throw new MobilePreviewBackendError(
              400,
              "validation_error",
              "Missing x-filename header for binary app upload.",
            );
          }
          const arrayBuf = await request.arrayBuffer();
          if (
            arrayBuf.byteLength === 0 ||
            arrayBuf.byteLength > MAX_UPLOAD_INSTALL_BYTES
          ) {
            throw new MobilePreviewBackendError(
              400,
              "validation_error",
              "Uploaded app bundle is empty or exceeds size limit.",
            );
          }
          const tmpDir = await mkdtemp(
            path.join(os.tmpdir(), "aura-mobile-install-"),
          );
          const tmpFile = path.join(tmpDir, safeName);
          try {
            await writeFile(tmpFile, Buffer.from(arrayBuf));
            return Response.json(await installDeviceApp(deviceId, tmpFile));
          } finally {
            await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
          }
        }

        if (action === "screenshot" && method === "GET") {
          const frame = await captureDeviceScreenshot(deviceId);
          return new Response(Buffer.from(frame.bytes), {
            status: 200,
            headers: {
              "content-type": "image/png",
              "cache-control": "no-store",
              "x-frame-width": String(frame.width),
              "x-frame-height": String(frame.height),
            },
          });
        }

        if (action === "input" && method === "POST") {
          const body = asRecord(await request.json().catch(() => ({})));
          const event = body.event as MobileInputEvent | undefined;
          if (!event || typeof event !== "object") {
            throw new MobilePreviewBackendError(
              400,
              "validation_error",
              "Body must include an input event object.",
            );
          }
          return Response.json(await dispatchDeviceInput(deviceId, event));
        }
      }

      return Response.json(
        { error: "not_found", message: `Unknown route: ${routePath}` },
        { status: 404 },
      );
    } catch (error) {
      const classified = classifyError(error);
      return Response.json(
        {
          error: classified.code,
          message: classified.message,
        },
        { status: classified.status },
      );
    }
  };

  // --- Binary WebSocket live streaming endpoint (/api/stream?deviceId=...) ---
  const handleWebSocket: WebSocketHandler = async (ws, info) => {
    let wsClosedEarly = false;
    ws.on("close", () => {
      wsClosedEarly = true;
    });
    ws.on("error", () => {
      wsClosedEarly = true;
    });

    const parsedUrl = new URL(info.path, "http://localhost");
    const routePath = normalizeRoutePath(parsedUrl.pathname);
    if (routePath !== "/stream") {
      ws.close(1008, `Unknown WebSocket path: ${routePath}`);
      return;
    }

    const rawDeviceId = parsedUrl.searchParams.get("deviceId");
    let parsed: ReturnType<typeof parseDeviceId>;
    try {
      parsed = parseDeviceId(rawDeviceId);
    } catch (err) {
      const classified = classifyError(err);
      ws.send(
        JSON.stringify({
          type: "error",
          code: classified.code,
          message: classified.message,
        }),
      );
      ws.close(1008, classified.message.slice(0, 120));
      return;
    }

    if (parsed.platform === "ios") {
      try {
        assertIosSimulatorSupported(hostPlatform);
      } catch (err) {
        const classified = classifyError(err);
        ws.send(
          JSON.stringify({
            type: "error",
            code: classified.code,
            message: classified.message,
          }),
        );
        ws.close(1008, classified.code);
        return;
      }

      if (wsClosedEarly) return;

      const bridgePath = resolveIosBridgeBinaryPath(hostPlatform);
      if (bridgePath) {
        let bridgeHandle: IosBridgeSessionHandle | null = null;
        const session = new MobileStreamSession({
          deviceId: parsed.id,
          platform: "ios",
          transport: "ios-bridge",
          fallbackTransport: "ios-simctl",
          supportsDirectTouch: true,
          ws,
          startPushStream: (onFrame, onError) => {
            bridgeHandle = startIosBridgeSession({
              udid: parsed.target,
              bridgePath,
              fps: 60,
              codec: "jpeg",
              maxDim: 1280,
              quality: 0.82,
              onFrame,
              onError: (err) => {
                bridgeHandle = null;
                onError(err);
              },
            });
            return () => {
              bridgeHandle?.stop();
              bridgeHandle = null;
            };
          },
          captureFrame: () =>
            captureIosSimulatorScreenshotPng(parsed.target, hostPlatform),
          onInput: async (event) => {
            if (bridgeHandle) {
              await bridgeHandle.sendInput(event);
            } else {
              await sendIosSimulatorInput(parsed.target, event, hostPlatform);
            }
          },
          onRequestKeyframe: () => {
            bridgeHandle?.requestKeyframe();
          },
          onStop: () => unregisterSession(parsed.id, session),
          pollIntervalMs: 220,
        });
        registerSession(parsed.id, session);
        session.start();
        return;
      }

      const session = new MobileStreamSession({
        deviceId: parsed.id,
        platform: "ios",
        transport: "ios-simctl",
        supportsDirectTouch: false,
        ws,
        captureFrame: () =>
          captureIosSimulatorScreenshotPng(parsed.target, hostPlatform),
        onStop: () => unregisterSession(parsed.id, session),
        pollIntervalMs: 220,
      });
      registerSession(parsed.id, session);
      session.start();
      return;
    }

    if (parsed.kind === "avd") {
      ws.send(
        JSON.stringify({
          type: "error",
          code: "device_not_booted",
          message: `Android AVD "${parsed.target}" is not running. Boot it before streaming.`,
        }),
      );
      ws.close(1008, "device_not_booted");
      return;
    }

    const grpcClient = await resolveAndroidGrpcClient(parsed.target);
    if (wsClosedEarly) {
      grpcClient?.close();
      return;
    }
    // Track native screen size vs scaled stream size so touch/swipe coords map
    // accurately into Android Emulator's native pixel space.
    const MAX_ANDROID_STREAM_DIM = 960;
    const computeScaledDims = (w: number, h: number) => {
      const longest = Math.max(w, h);
      const scale =
        longest > MAX_ANDROID_STREAM_DIM ? MAX_ANDROID_STREAM_DIM / longest : 1;
      return {
        width: Math.max(1, Math.round(w * scale)),
        height: Math.max(1, Math.round(h * scale)),
      };
    };

    let nativeWidth = 0;
    let nativeHeight = 0;
    let streamWidth = 0;
    let streamHeight = 0;
    if (grpcClient) {
      for (let attempt = 0; attempt < 2 && !wsClosedEarly; attempt += 1) {
        try {
          const probe = await grpcClient.getScreenshotPng();
          if (probe.width > 0 && probe.height > 0) {
            nativeWidth = probe.width;
            nativeHeight = probe.height;
            const scaled = computeScaledDims(nativeWidth, nativeHeight);
            streamWidth = scaled.width;
            streamHeight = scaled.height;
            break;
          }
        } catch {
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 250));
          }
        }
      }
    }

    if (wsClosedEarly) {
      grpcClient?.close();
      return;
    }

    const scaleInputEvent = (event: MobileInputEvent): MobileInputEvent => {
      if (
        nativeWidth <= 0 ||
        nativeHeight <= 0 ||
        streamWidth <= 0 ||
        streamHeight <= 0 ||
        (nativeWidth === streamWidth && nativeHeight === streamHeight)
      ) {
        return event;
      }
      const sx = nativeWidth / streamWidth;
      const sy = nativeHeight / streamHeight;
      if (event.kind === "tap") {
        return {
          ...event,
          x: Math.round(event.x * sx),
          y: Math.round(event.y * sy),
        };
      }
      if (event.kind === "touch") {
        return {
          ...event,
          x: Math.round(event.x * sx),
          y: Math.round(event.y * sy),
        };
      }
      if (event.kind === "swipe") {
        return {
          ...event,
          x1: Math.round(event.x1 * sx),
          y1: Math.round(event.y1 * sy),
          x2: Math.round(event.x2 * sx),
          y2: Math.round(event.y2 * sy),
        };
      }
      if (event.kind === "scroll") {
        return {
          ...event,
          x: Math.round(event.x * sx),
          y: Math.round(event.y * sy),
          deltaX: Math.round(event.deltaX * sx),
          deltaY: Math.round(event.deltaY * sy),
        };
      }
      return event;
    };

    const session = new MobileStreamSession({
      deviceId: parsed.id,
      platform: "android",
      transport: grpcClient ? "android-grpc" : "android-adb",
      fallbackTransport: "android-adb",
      pausePushWhenHidden: Boolean(grpcClient),
      maxPushRetries: 5,
      supportsDirectTouch: true,
      ws,
      ...(grpcClient
        ? {
            startPushStream: (onFrame, onError) => {
              let stopped = false;
              let stopInner: (() => void) | null = null;

              const openScaled = () => {
                if (stopped) return;
                stopInner = grpcClient.streamScreenshotPng(
                  (frame) => {
                    if (stopped) return;
                    // Reopen gRPC stream scaled to the right bounding box when:
                    // (a) initial probe failed and QEMU sent an unscaled >960px frame, or
                    // (b) device orientation flipped (e.g. portrait 431x960 -> landscape
                    //     430x193 because QEMU fit landscape into the old portrait box).
                    const frameValid = frame.width > 0 && frame.height > 0;
                    const needsInitialScale =
                      streamWidth === 0 &&
                      frameValid &&
                      Math.max(frame.width, frame.height) >
                        MAX_ANDROID_STREAM_DIM;
                    const orientationFlipped =
                      frameValid &&
                      streamWidth > 0 &&
                      streamHeight > 0 &&
                      frame.width !== frame.height &&
                      streamWidth !== streamHeight &&
                      frame.width > frame.height !== streamWidth > streamHeight;

                    if (needsInitialScale || orientationFlipped) {
                      if (needsInitialScale) {
                        nativeWidth = frame.width;
                        nativeHeight = frame.height;
                      } else if (nativeWidth > 0 && nativeHeight > 0) {
                        const tmp = nativeWidth;
                        nativeWidth = nativeHeight;
                        nativeHeight = tmp;
                      } else {
                        nativeWidth = frame.width;
                        nativeHeight = frame.height;
                      }
                      const scaled = computeScaledDims(
                        nativeWidth,
                        nativeHeight,
                      );
                      streamWidth = scaled.width;
                      streamHeight = scaled.height;
                      onFrame(frame);
                      const prev = stopInner;
                      stopInner = null;
                      prev?.();
                      openScaled();
                      return;
                    }
                    if (frameValid) {
                      streamWidth = frame.width;
                      streamHeight = frame.height;
                    }
                    onFrame(frame);
                  },
                  (err) => {
                    if (!stopped) {
                      stopInner = null;
                      onError(err);
                    }
                  },
                  streamWidth > 0 && streamHeight > 0
                    ? { width: streamWidth, height: streamHeight }
                    : undefined,
                );
              };

              openScaled();
              return () => {
                stopped = true;
                stopInner?.();
                stopInner = null;
              };
            },
          }
        : {}),
      captureFrame: () => captureAdbScreenshotPng(parsed.target),
      onInput: (event) =>
        sendAndroidInput({
          serial: parsed.target,
          event: scaleInputEvent(event),
          grpcClient,
        }),
      onStop: () => {
        unregisterSession(parsed.id, session);
        grpcClient?.close();
      },
      pollIntervalMs: 160,
    });
    registerSession(parsed.id, session);
    session.start();
  };

  if (typeof ctx.registerHttpHandler === "function") {
    ctx.registerHttpHandler(handleHttp);
  } else {
    ctx.onFetch?.(handleHttp);
  }
  ctx.onWebSocket?.(handleWebSocket);

  // --- Agent tools (shared gateway for Main Chat Agent / Page Agent) ---
  const registerTool = ctx.registerTool?.bind(ctx);
  registerTool?.("mobile_platform_status", async () => getCapabilities());

  registerTool?.("mobile_list_devices", async (rawInput) => {
    const input = asRecord(rawInput);
    const filter =
      input.platform === "android" || input.platform === "ios"
        ? input.platform
        : "all";
    return listAllDevices(filter);
  });

  registerTool?.("mobile_boot_device", async (rawInput) => {
    const input = asRecord(rawInput);
    return bootDevice(input.deviceId);
  });

  registerTool?.("mobile_shutdown_device", async (rawInput) => {
    const input = asRecord(rawInput);
    return shutdownDevice(input.deviceId);
  });

  registerTool?.("mobile_open_url", async (rawInput) => {
    const input = asRecord(rawInput);
    return openDeviceUrl(input.deviceId, input.url);
  });

  registerTool?.("mobile_install_app", async (rawInput) => {
    const input = asRecord(rawInput);
    return installDeviceApp(input.deviceId, input.path);
  });

  registerTool?.("mobile_accessibility_tree", async (rawInput) => {
    const input = asRecord(rawInput);
    return getDeviceAccessibilityTree(input.deviceId);
  });

  registerTool?.("mobile_tap_element", async (rawInput) => {
    const input = asRecord(rawInput);
    const index =
      typeof input.index === "number" && Number.isInteger(input.index)
        ? input.index
        : undefined;
    const identifier =
      typeof input.identifier === "string" ? input.identifier : undefined;
    const label = typeof input.label === "string" ? input.label : undefined;
    const text = typeof input.text === "string" ? input.text : undefined;
    const role = typeof input.role === "string" ? input.role : undefined;

    if (
      index === undefined &&
      !identifier?.trim() &&
      !label?.trim() &&
      !text?.trim()
    ) {
      throw new MobilePreviewBackendError(
        400,
        "validation_error",
        "Provide at least one of index, identifier, label, or text to match an accessibility element.",
      );
    }

    const tree = await getDeviceAccessibilityTree(input.deviceId);
    const match = findAccessibilityElement(tree.elements, {
      index,
      identifier,
      label,
      text,
      role,
    });
    if (!match) {
      throw new MobilePreviewBackendError(
        404,
        "element_not_found",
        `No matching UI element found (${tree.elementCount} elements inspected).`,
      );
    }
    await dispatchDeviceInput(input.deviceId, {
      kind: "tap",
      x: match.center.x,
      y: match.center.y,
    });
    return {
      ok: true,
      deviceId: String(input.deviceId),
      tapped: match,
    };
  });

  registerTool?.("mobile_screenshot", async (rawInput) => {
    const input = asRecord(rawInput);
    const frame = await captureDeviceScreenshot(input.deviceId);
    return {
      deviceId: String(input.deviceId),
      width: frame.width,
      height: frame.height,
      mimeType: "image/png",
      base64: Buffer.from(frame.bytes).toString("base64"),
    };
  });

  registerTool?.("mobile_tap", async (rawInput) => {
    const input = asRecord(rawInput);
    const x = Number(input.x);
    const y = Number(input.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new MobilePreviewBackendError(
        400,
        "validation_error",
        "x and y must be finite numbers.",
      );
    }
    return dispatchDeviceInput(input.deviceId, { kind: "tap", x, y });
  });

  registerTool?.("mobile_swipe", async (rawInput) => {
    const input = asRecord(rawInput);
    const x1 = Number(input.x1);
    const y1 = Number(input.y1);
    const x2 = Number(input.x2);
    const y2 = Number(input.y2);
    if (
      !Number.isFinite(x1) ||
      !Number.isFinite(y1) ||
      !Number.isFinite(x2) ||
      !Number.isFinite(y2)
    ) {
      throw new MobilePreviewBackendError(
        400,
        "validation_error",
        "x1, y1, x2, y2 must be finite numbers.",
      );
    }
    const durationMs =
      typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
        ? input.durationMs
        : undefined;
    return dispatchDeviceInput(input.deviceId, {
      kind: "swipe",
      x1,
      y1,
      x2,
      y2,
      ...(durationMs !== undefined ? { durationMs } : {}),
    });
  });

  registerTool?.("mobile_type_text", async (rawInput) => {
    const input = asRecord(rawInput);
    if (typeof input.text !== "string" || input.text.length === 0) {
      throw new MobilePreviewBackendError(
        400,
        "validation_error",
        "text must be a non-empty string.",
      );
    }
    return dispatchDeviceInput(input.deviceId, {
      kind: "text",
      text: input.text,
    });
  });

  registerTool?.("mobile_button", async (rawInput) => {
    const input = asRecord(rawInput);
    const button = input.button as MobileHardwareButton;
    if (!VALID_BUTTONS.has(button)) {
      throw new MobilePreviewBackendError(
        400,
        "validation_error",
        `Unsupported button "${String(input.button)}".`,
      );
    }
    return dispatchDeviceInput(input.deviceId, { kind: "button", button });
  });

  const dispose = () => {
    for (const session of [...activeSessions]) {
      session.stop();
    }
    activeSessions.clear();
    activeSessionsByDevice.clear();
  };

  return {
    fetch: handleHttp,
    websocket: handleWebSocket,
    deactivate: dispose,
    dispose,
  };
}
