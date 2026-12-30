import { type AuraClient, createAuraClient } from "@aura/app-sdk";
import {
  AlertTriangle,
  Globe,
  Laptop,
  Play,
  Power,
  RefreshCw,
  RotateCw,
  Smartphone,
  Square,
  Tablet,
  ZoomIn,
} from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import type {
  MobileDeviceEntry,
  PlatformSupportInfo,
} from "../shared/frame-protocol";
import { StreamCanvas } from "./StreamCanvas";

type PreviewMode = "web" | "android" | "ios";

type DevicePresetId =
  | "iphone-16-pro"
  | "iphone-se"
  | "pixel-9"
  | "ipad-mini"
  | "responsive";

type DevicePreset = {
  id: DevicePresetId;
  label: string;
  width: number;
  height: number;
};

type ViewportConfig = {
  mode: PreviewMode;
  preset: DevicePresetId;
  orientation: "portrait" | "landscape";
  zoom: number;
  host: "127.0.0.1" | "localhost";
  port: number;
};

type PreviewEntry = {
  previewId: string;
  url: string;
  origin: string;
  host: string;
  port: number;
  label?: string;
};

const DEVICE_PRESETS: readonly DevicePreset[] = [
  { id: "iphone-16-pro", label: "iPhone 16 Pro", width: 393, height: 852 },
  { id: "iphone-se", label: "iPhone SE", width: 375, height: 667 },
  { id: "pixel-9", label: "Pixel 9", width: 412, height: 915 },
  { id: "ipad-mini", label: "iPad Mini", width: 744, height: 1133 },
  { id: "responsive", label: "Responsive", width: 420, height: 760 },
];

const DEFAULT_VIEWPORT: ViewportConfig = {
  mode: "web",
  preset: "iphone-16-pro",
  orientation: "portrait",
  zoom: 0.75,
  host: "127.0.0.1",
  port: 8081,
};

const ZOOM_OPTIONS = [0.5, 0.75, 1] as const;
const MAX_CONCURRENT_STREAMS = 4;

function normalizeViewportConfig(raw: unknown): ViewportConfig {
  if (typeof raw !== "object" || raw === null) {
    return DEFAULT_VIEWPORT;
  }
  const record = raw as Record<string, unknown>;
  const mode: PreviewMode =
    record.mode === "android" || record.mode === "ios" ? record.mode : "web";
  const rawPreset = record.preset ?? record.device;
  const preset: DevicePresetId = DEVICE_PRESETS.some((p) => p.id === rawPreset)
    ? (rawPreset as DevicePresetId)
    : DEFAULT_VIEWPORT.preset;
  const orientation =
    record.orientation === "landscape" ? "landscape" : "portrait";
  const zoom =
    typeof record.zoom === "number" &&
    Number.isFinite(record.zoom) &&
    record.zoom >= 0.25 &&
    record.zoom <= 1.5
      ? record.zoom
      : DEFAULT_VIEWPORT.zoom;
  const host = record.host === "localhost" ? "localhost" : "127.0.0.1";
  const port =
    typeof record.port === "number" &&
    Number.isInteger(record.port) &&
    record.port >= 1 &&
    record.port <= 65535
      ? record.port
      : DEFAULT_VIEWPORT.port;

  return { mode, preset, orientation, zoom, host, port };
}

function PresetIcon({ preset }: { preset: DevicePresetId }) {
  if (preset === "ipad-mini") return <Tablet size={13} strokeWidth={1.65} />;
  if (preset === "responsive") return <Laptop size={13} strokeWidth={1.65} />;
  return <Smartphone size={13} strokeWidth={1.65} />;
}

export function App() {
  const clientRef = useRef<AuraClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = createAuraClient();
  }
  const client = clientRef.current;

  const [viewport, setViewport] = useState<ViewportConfig>(DEFAULT_VIEWPORT);
  const [portInput, setPortInput] = useState<string>(
    String(DEFAULT_VIEWPORT.port),
  );
  const [activePreview, setActivePreview] = useState<PreviewEntry | null>(null);
  const [connecting, setConnecting] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  const [sessionNonce, setSessionNonce] = useState<string | null>(
    () => client.getInit()?.sessionNonce ?? null,
  );
  const [capabilities, setCapabilities] = useState<PlatformSupportInfo | null>(
    null,
  );
  const [devices, setDevices] = useState<MobileDeviceEntry[]>([]);
  const [loadingDevices, setLoadingDevices] = useState<boolean>(false);
  const [selectedDeviceByMode, setSelectedDeviceByMode] = useState<
    Record<"android" | "ios", string | null>
  >({ android: null, ios: null });
  const [streamingDeviceIds, setStreamingDeviceIds] = useState<string[]>([]);
  const [streamReloadNonces, setStreamReloadNonces] = useState<
    Record<string, number>
  >({});
  const [bootingDeviceId, setBootingDeviceId] = useState<string | null>(null);
  const [shuttingDownDeviceId, setShuttingDownDeviceId] = useState<
    string | null
  >(null);
  const unmountedRef = useRef(false);
  const bootingTargetRef = useRef<{
    avdName?: string;
    name: string;
    platform: "android" | "ios";
  } | null>(null);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const selectedDeviceId =
    viewport.mode === "web" ? null : selectedDeviceByMode[viewport.mode];

  const setSelectedDeviceId = useCallback(
    (id: string | null, modeOverride?: "android" | "ios") => {
      const targetMode =
        modeOverride ?? (viewport.mode === "web" ? null : viewport.mode);
      if (!targetMode) return;
      setSelectedDeviceByMode((prev) =>
        prev[targetMode] === id ? prev : { ...prev, [targetMode]: id },
      );
    },
    [viewport.mode],
  );

  const startDeviceStream = useCallback((deviceId: string) => {
    setErrorMessage(null);
    setStreamingDeviceIds((prev) => {
      const next = [...prev.filter((id) => id !== deviceId), deviceId];
      // Cap concurrent live/background streams with LRU eviction to bound memory.
      return next.length > MAX_CONCURRENT_STREAMS
        ? next.slice(next.length - MAX_CONCURRENT_STREAMS)
        : next;
    });
    setStreamReloadNonces((prev) => ({
      ...prev,
      [deviceId]: (prev[deviceId] ?? 0) + 1,
    }));
  }, []);

  const stopDeviceStream = useCallback((deviceId: string) => {
    setStreamingDeviceIds((prev) => prev.filter((id) => id !== deviceId));
  }, []);

  const persistViewport = useCallback(
    async (next: ViewportConfig) => {
      setViewport(next);
      try {
        await client.state.set("viewport", next);
      } catch {
        // Ignore state persistence failure in isolated standalone mode.
      }
    },
    [client],
  );

  const refreshDevices = useCallback(async () => {
    setLoadingDevices(true);
    try {
      const res = await client.backend.fetch("/api/devices");
      if (!res.ok) return;
      const body = (await res.json().catch(() => ({}))) as {
        capabilities?: PlatformSupportInfo;
        devices?: MobileDeviceEntry[];
      };
      if (body.capabilities) {
        setCapabilities(body.capabilities);
      }
      if (Array.isArray(body.devices)) {
        setDevices(body.devices);
      }
    } catch {
      // Ignore transient discovery errors.
    } finally {
      setLoadingDevices(false);
    }
  }, [client]);

  useEffect(() => {
    let cancelled = false;

    const unsubscribeCommand = client.ui.onCommand((event) => {
      if (event.commandId === "preview.refresh") {
        setReloadNonce((n) => n + 1);
      }
    });

    void client
      .ready()
      .then(async (init) => {
        if (cancelled) return;
        if (init?.sessionNonce) {
          setSessionNonce(init.sessionNonce);
        }
        const saved = await client.state
          .get<unknown>("viewport")
          .catch(() => null);
        if (!cancelled && saved) {
          const normalized = normalizeViewportConfig(saved);
          setViewport(normalized);
          setPortInput(String(normalized.port));
        }

        const [previewsRes, devicesRes] = await Promise.all([
          client.backend.fetch("/api/previews").catch(() => null),
          client.backend.fetch("/api/devices").catch(() => null),
        ]);

        if (!cancelled && previewsRes?.ok) {
          const body = (await previewsRes.json().catch(() => ({}))) as {
            previews?: PreviewEntry[];
          };
          if (Array.isArray(body.previews) && body.previews.length > 0) {
            const latest = body.previews[body.previews.length - 1];
            if (latest) {
              setActivePreview(latest);
            }
          }
        }

        if (!cancelled && devicesRes?.ok) {
          const body = (await devicesRes.json().catch(() => ({}))) as {
            capabilities?: PlatformSupportInfo;
            devices?: MobileDeviceEntry[];
          };
          if (body.capabilities) {
            setCapabilities(body.capabilities);
          }
          if (Array.isArray(body.devices)) {
            setDevices(body.devices);
          }
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setErrorMessage(
            error instanceof Error ? error.message : String(error),
          );
        }
      });

    return () => {
      cancelled = true;
      unsubscribeCommand();
    };
  }, [client]);

  const filteredDevices = useMemo(() => {
    if (viewport.mode === "android") {
      return devices.filter((d) => d.platform === "android");
    }
    if (viewport.mode === "ios") {
      return devices.filter((d) => d.platform === "ios");
    }
    return [];
  }, [devices, viewport.mode]);

  useEffect(() => {
    if (viewport.mode === "web") return;
    // If an AVD we just booted transitioned from `android:avd:<name>` to
    // `android:emulator-<port>`, keep the dropdown following that device.
    const bootingTarget = bootingTargetRef.current;
    if (bootingTarget && bootingTarget.platform === viewport.mode) {
      const targetMatch = filteredDevices.find(
        (d) =>
          (bootingTarget.avdName && d.avdName === bootingTarget.avdName) ||
          d.name.toLowerCase() === bootingTarget.name.toLowerCase(),
      );
      if (targetMatch) {
        if (selectedDeviceId !== targetMatch.id) {
          setSelectedDeviceId(targetMatch.id);
        }
        if (targetMatch.state === "booted") {
          bootingTargetRef.current = null;
        }
        return;
      }
    }
    if (
      selectedDeviceId &&
      filteredDevices.some((d) => d.id === selectedDeviceId)
    ) {
      return;
    }
    const booted = filteredDevices.find((d) => d.state === "booted");
    setSelectedDeviceId(booted?.id ?? filteredDevices[0]?.id ?? null);
  }, [filteredDevices, selectedDeviceId, setSelectedDeviceId, viewport.mode]);

  // Prune any streaming device that has disappeared or shut down.
  useEffect(() => {
    if (devices.length === 0) return;
    setStreamingDeviceIds((prev) => {
      const filtered = prev.filter((id) => {
        const dev = devices.find((d) => d.id === id);
        return Boolean(
          dev && (dev.state === "booted" || dev.state === "booting"),
        );
      });
      return filtered.length === prev.length ? prev : filtered;
    });
  }, [devices]);

  // Continuously poll while any device in the active tab is still booting so
  // the status transitions automatically without requiring a manual Refresh.
  const hasBootingDevice = useMemo(
    () => filteredDevices.some((d) => d.state === "booting"),
    [filteredDevices],
  );
  useEffect(() => {
    if (viewport.mode === "web" || !hasBootingDevice) return;
    const timer = setInterval(() => {
      void refreshDevices();
    }, 2_500);
    return () => clearInterval(timer);
  }, [hasBootingDevice, refreshDevices, viewport.mode]);

  const streamingDevices = useMemo(
    () =>
      streamingDeviceIds
        .map((id) => devices.find((d) => d.id === id) ?? null)
        .filter((d): d is MobileDeviceEntry => d !== null),
    [devices, streamingDeviceIds],
  );

  const selectedDevice = useMemo(
    () =>
      selectedDeviceId
        ? (filteredDevices.find((d) => d.id === selectedDeviceId) ?? null)
        : null,
    [filteredDevices, selectedDeviceId],
  );

  const isSelectedDeviceStreaming = Boolean(
    selectedDevice && streamingDeviceIds.includes(selectedDevice.id),
  );

  const handleModeChange = (nextMode: PreviewMode) => {
    setErrorMessage(null);
    void persistViewport({ ...viewport, mode: nextMode });
    if (nextMode !== "web") {
      void refreshDevices();
    }
  };

  const handleConnectWeb = async (event: FormEvent) => {
    event.preventDefault();
    const parsedPort = Number(portInput.trim());
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setErrorMessage("Enter a valid port between 1 and 65535.");
      return;
    }

    setConnecting(true);
    setErrorMessage(null);
    try {
      const nextViewport: ViewportConfig = {
        ...viewport,
        port: parsedPort,
      };
      await persistViewport(nextViewport);

      const response = await client.backend.fetch("/api/previews", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          host: viewport.host,
          port: parsedPort,
          label: `Mobile Preview (${viewport.host}:${parsedPort})`,
        }),
      });
      const body = (await response
        .json()
        .catch(() => ({}))) as Partial<PreviewEntry> & {
        error?: string;
        message?: string;
      };
      if (!response.ok || !body.previewId || !body.url) {
        setErrorMessage(
          body.message ?? `Failed to connect preview (${response.status}).`,
        );
        return;
      }
      setActivePreview(body as PreviewEntry);
      setReloadNonce((n) => n + 1);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setConnecting(false);
    }
  };

  const handleDisconnectWeb = async () => {
    if (!activePreview) return;
    const previewId = activePreview.previewId;
    setActivePreview(null);
    try {
      await client.backend.fetch(
        `/api/previews/${encodeURIComponent(previewId)}`,
        {
          method: "DELETE",
        },
      );
    } catch {
      // Ignore revoke cleanup errors.
    }
  };

  const handleBootDevice = async (device: MobileDeviceEntry) => {
    setBootingDeviceId(device.id);
    bootingTargetRef.current = {
      avdName: device.avdName,
      name: device.name,
      platform: device.platform,
    };
    setErrorMessage(null);
    try {
      const res = await client.backend.fetch(
        `/api/devices/${encodeURIComponent(device.id)}/boot`,
        { method: "POST" },
      );
      const body = (await res.json().catch(() => ({}))) as {
        message?: string;
      };
      if (!res.ok) {
        bootingTargetRef.current = null;
        setErrorMessage(body.message ?? `Failed to boot ${device.name}.`);
        return;
      }
      await refreshDevices();
      // Android AVDs can take 10–45s after spawning to transition from
      // `booting` (adb offline) to `booted` (adb device). Poll until ready
      // and auto-stream as soon as gRPC or adb is ready.
      if (device.platform === "android") {
        let autoStarted = false;
        for (let attempt = 0; attempt < 30; attempt += 1) {
          await new Promise((r) => setTimeout(r, 2_000));
          if (unmountedRef.current) return;
          const pollRes = await client.backend
            .fetch("/api/devices")
            .catch(() => null);
          if (unmountedRef.current) return;
          if (!pollRes?.ok) continue;
          const pollBody = (await pollRes.json().catch(() => ({}))) as {
            capabilities?: PlatformSupportInfo;
            devices?: MobileDeviceEntry[];
          };
          if (unmountedRef.current) return;
          if (pollBody.capabilities) setCapabilities(pollBody.capabilities);
          if (Array.isArray(pollBody.devices)) {
            setDevices(pollBody.devices);
            const matching = pollBody.devices.find(
              (d) =>
                d.platform === "android" &&
                (d.avdName === device.avdName ||
                  d.name.toLowerCase() === device.name.toLowerCase()),
            );
            if (matching) {
              setSelectedDeviceId(matching.id, "android");
              const canStream =
                matching.state === "booted" ||
                (matching.state === "booting" &&
                  matching.transport === "android-grpc");
              if (canStream && !autoStarted) {
                autoStarted = true;
                startDeviceStream(matching.id);
              }
              if (matching.state === "booted") {
                bootingTargetRef.current = null;
                break;
              }
            }
          }
        }
      } else {
        bootingTargetRef.current = null;
        startDeviceStream(device.id);
      }
    } catch (error) {
      bootingTargetRef.current = null;
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBootingDeviceId(null);
    }
  };

  const handleShutdownDevice = async (device: MobileDeviceEntry) => {
    setShuttingDownDeviceId(device.id);
    setErrorMessage(null);
    try {
      stopDeviceStream(device.id);
      const res = await client.backend.fetch(
        `/api/devices/${encodeURIComponent(device.id)}/shutdown`,
        { method: "POST" },
      );
      const body = (await res.json().catch(() => ({}))) as {
        message?: string;
      };
      if (!res.ok) {
        setErrorMessage(body.message ?? `Failed to shut down ${device.name}.`);
        return;
      }
      await refreshDevices();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setShuttingDownDeviceId(null);
    }
  };

  const selectedPreset =
    DEVICE_PRESETS.find((p) => p.id === viewport.preset) ?? DEVICE_PRESETS[0];
  const frameWidth =
    viewport.orientation === "portrait"
      ? selectedPreset.width
      : selectedPreset.height;
  const frameHeight =
    viewport.orientation === "portrait"
      ? selectedPreset.height
      : selectedPreset.width;

  const previewUrl = activePreview
    ? `${activePreview.url}${activePreview.url.includes("?") ? "&" : "?"}_aura_reload=${reloadNonce}`
    : null;

  const iosUnsupportedOnHost =
    capabilities !== null && !capabilities.iosSimulator.supported;

  return (
    <main
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        background: "var(--aura-surface-base)",
        color: "var(--aura-text-primary)",
        fontFamily: "var(--aura-font-ui)",
      }}
    >
      <header
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          padding: "8px 12px",
          borderBottom: "1px solid var(--aura-border-hairline)",
          background: "var(--aura-surface-base)",
        }}
      >
        <div
          role="tablist"
          aria-label="Preview mode"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "2px",
            padding: "2px",
            borderRadius: "8px",
            background: "var(--aura-surface-tile)",
          }}
        >
          {(
            [
              { id: "web", label: "Web" },
              { id: "android", label: "Android" },
              { id: "ios", label: "iOS" },
            ] as const
          ).map((tab) => {
            const active = viewport.mode === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                title={
                  tab.id === "ios" && iosUnsupportedOnHost
                    ? "iOS Simulator (macOS only)"
                    : tab.label
                }
                onClick={() => handleModeChange(tab.id)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  height: "24px",
                  padding: "0 9px",
                  borderRadius: "6px",
                  border: active
                    ? "1px solid var(--aura-border-default)"
                    : "1px solid transparent",
                  background: active
                    ? "var(--aura-surface-base)"
                    : "transparent",
                  color: active
                    ? "var(--aura-text-strong)"
                    : "var(--aura-text-muted)",
                  fontFamily: "var(--aura-font-ui)",
                  fontSize: "12px",
                  fontWeight: active ? 500 : 400,
                  letterSpacing: "-0.04px",
                  cursor: "pointer",
                }}
              >
                {tab.id === "web" ? (
                  <Globe size={12} strokeWidth={1.65} />
                ) : (
                  <Smartphone size={12} strokeWidth={1.65} />
                )}
                {tab.label}
              </button>
            );
          })}
        </div>

        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "6px",
          }}
        >
          {viewport.mode === "web" ? (
            <>
              <form
                onSubmit={(e) => void handleConnectWeb(e)}
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                <select
                  id="preview-host"
                  aria-label="Local host"
                  value={viewport.host}
                  onChange={(e) => {
                    const nextHost =
                      e.target.value === "localhost"
                        ? "localhost"
                        : "127.0.0.1";
                    void persistViewport({ ...viewport, host: nextHost });
                  }}
                  style={numericControlStyle}
                >
                  <option value="127.0.0.1">127.0.0.1</option>
                  <option value="localhost">localhost</option>
                </select>

                <input
                  aria-label="Port"
                  type="number"
                  min={1}
                  max={65535}
                  value={portInput}
                  onChange={(e) => setPortInput(e.target.value)}
                  placeholder="8081"
                  style={{ ...numericControlStyle, width: "74px" }}
                />

                <button
                  type="submit"
                  disabled={connecting}
                  style={{
                    ...primaryBtnStyle,
                    cursor: connecting ? "not-allowed" : "pointer",
                  }}
                >
                  <Play size={11.5} strokeWidth={1.65} />
                  {connecting ? "Connecting…" : "Connect"}
                </button>

                {activePreview ? (
                  <>
                    <button
                      type="button"
                      onClick={() => setReloadNonce((n) => n + 1)}
                      title="Refresh preview"
                      style={secondaryBtnStyle}
                    >
                      <RefreshCw size={12} strokeWidth={1.65} />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDisconnectWeb()}
                      title="Disconnect preview"
                      style={secondaryBtnStyle}
                    >
                      <Square size={11} strokeWidth={1.65} />
                      Stop
                    </button>
                  </>
                ) : null}
              </form>

              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  color: "var(--aura-text-muted)",
                }}
              >
                <PresetIcon preset={viewport.preset} />
                <select
                  aria-label="Device preset"
                  value={viewport.preset}
                  onChange={(e) => {
                    const nextPreset = e.target.value as DevicePresetId;
                    void persistViewport({ ...viewport, preset: nextPreset });
                  }}
                  style={selectStyle}
                >
                  {DEVICE_PRESETS.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.label} · {preset.width}×{preset.height}
                    </option>
                  ))}
                </select>
              </div>

              <button
                type="button"
                onClick={() => {
                  const nextOrientation =
                    viewport.orientation === "portrait"
                      ? "landscape"
                      : "portrait";
                  void persistViewport({
                    ...viewport,
                    orientation: nextOrientation,
                  });
                }}
                title="Toggle orientation"
                style={secondaryBtnStyle}
              >
                <RotateCw size={12} strokeWidth={1.65} />
                {viewport.orientation === "portrait" ? "Portrait" : "Landscape"}
              </button>
            </>
          ) : !(viewport.mode === "ios" && iosUnsupportedOnHost) ? (
            <>
              <select
                aria-label="Mobile device"
                value={selectedDeviceId ?? ""}
                onChange={(e) => {
                  const id = e.target.value || null;
                  setErrorMessage(null);
                  setSelectedDeviceId(id);
                  if (id) {
                    setStreamingDeviceIds((prev) =>
                      prev.includes(id)
                        ? [...prev.filter((item) => item !== id), id]
                        : prev,
                    );
                  }
                }}
                disabled={filteredDevices.length === 0}
                style={{ ...selectStyle, minWidth: "168px" }}
              >
                {filteredDevices.length === 0 ? (
                  <option value="">No devices</option>
                ) : (
                  filteredDevices.map((dev) => {
                    const isStreaming = streamingDeviceIds.includes(dev.id);
                    return (
                      <option key={dev.id} value={dev.id}>
                        {dev.name} · {isStreaming ? "Live" : dev.state}
                      </option>
                    );
                  })
                )}
              </select>

              {selectedDevice &&
              (selectedDevice.state === "booted" ||
                (selectedDevice.state === "booting" &&
                  selectedDevice.transport === "android-grpc")) ? (
                <>
                  {isSelectedDeviceStreaming ? (
                    <button
                      type="button"
                      onClick={() => stopDeviceStream(selectedDevice.id)}
                      style={secondaryBtnStyle}
                    >
                      <Square size={11} strokeWidth={1.65} />
                      Stop
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => startDeviceStream(selectedDevice.id)}
                      style={primaryBtnStyle}
                    >
                      <Play size={11.5} strokeWidth={1.65} />
                      {selectedDevice.state === "booting"
                        ? "Stream (Booting)"
                        : "Stream"}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={shuttingDownDeviceId === selectedDevice.id}
                    onClick={() => void handleShutdownDevice(selectedDevice)}
                    title={`Shut down ${selectedDevice.name}`}
                    style={{
                      ...secondaryBtnStyle,
                      opacity:
                        shuttingDownDeviceId === selectedDevice.id ? 0.55 : 1,
                      cursor:
                        shuttingDownDeviceId === selectedDevice.id
                          ? "wait"
                          : "pointer",
                    }}
                  >
                    <Power size={12} strokeWidth={1.65} />
                    {shuttingDownDeviceId === selectedDevice.id
                      ? "Stopping…"
                      : "Shut down"}
                  </button>
                </>
              ) : selectedDevice ? (
                <button
                  type="button"
                  disabled={
                    bootingDeviceId === selectedDevice.id ||
                    selectedDevice.state === "booting"
                  }
                  onClick={() => void handleBootDevice(selectedDevice)}
                  style={{
                    ...primaryBtnStyle,
                    opacity:
                      bootingDeviceId === selectedDevice.id ||
                      selectedDevice.state === "booting"
                        ? 0.65
                        : 1,
                    cursor:
                      bootingDeviceId === selectedDevice.id ||
                      selectedDevice.state === "booting"
                        ? "wait"
                        : "pointer",
                  }}
                >
                  <Play size={11.5} strokeWidth={1.65} />
                  {bootingDeviceId === selectedDevice.id ||
                  selectedDevice.state === "booting"
                    ? "Booting…"
                    : "Boot"}
                </button>
              ) : null}

              <button
                type="button"
                disabled={loadingDevices}
                onClick={() => void refreshDevices()}
                title="Refresh devices"
                style={secondaryBtnStyle}
              >
                <RefreshCw size={12} strokeWidth={1.65} />
                {loadingDevices ? "Scanning…" : "Refresh"}
              </button>
            </>
          ) : null}

          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
              color: "var(--aura-text-muted)",
            }}
          >
            <ZoomIn size={12.5} strokeWidth={1.65} />
            <select
              aria-label="Zoom"
              value={String(viewport.zoom)}
              onChange={(e) => {
                const nextZoom = Number(e.target.value);
                void persistViewport({ ...viewport, zoom: nextZoom });
              }}
              style={numericControlStyle}
            >
              {ZOOM_OPTIONS.map((z) => (
                <option key={z} value={String(z)}>
                  {Math.round(z * 100)}%
                </option>
              ))}
            </select>
          </div>
        </div>
      </header>

      {errorMessage ? (
        <div
          role="alert"
          style={{
            margin: "10px 12px 0",
            padding: "8px 10px",
            borderRadius: "6px",
            border: "1px solid var(--aura-warn-border)",
            background: "var(--aura-warn-surface)",
            color: "var(--aura-warn-text)",
            fontSize: "12px",
            lineHeight: 1.45,
          }}
        >
          {errorMessage}
        </div>
      ) : null}

      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflow: "auto",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          padding: "20px",
          background: "var(--aura-surface-base)",
        }}
      >
        {viewport.mode === "ios" && iosUnsupportedOnHost ? (
          <div
            role="status"
            data-testid="ios-unsupported-banner"
            style={emptyStateStyle}
          >
            <AlertTriangle
              size={18}
              strokeWidth={1.65}
              style={{ color: "var(--aura-warn-text)", marginBottom: "8px" }}
            />
            <h2 style={emptyTitleStyle}>iOS Simulator requires macOS</h2>
            <p style={emptyHintStyle}>
              Unavailable on {capabilities.hostPlatformLabel}.
            </p>
            <div
              style={{
                marginTop: "14px",
                display: "flex",
                justifyContent: "center",
                gap: "6px",
                flexWrap: "wrap",
              }}
            >
              <button
                type="button"
                onClick={() => handleModeChange("android")}
                style={primaryBtnStyle}
              >
                <Smartphone size={12} strokeWidth={1.65} />
                Android
              </button>
              <button
                type="button"
                onClick={() => handleModeChange("web")}
                style={secondaryBtnStyle}
              >
                <Globe size={12} strokeWidth={1.65} />
                Web
              </button>
            </div>
          </div>
        ) : viewport.mode === "web" ? (
          activePreview && previewUrl ? (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: "10px",
              }}
            >
              <div
                style={{
                  fontSize: "11.5px",
                  fontVariantNumeric: "tabular-nums",
                  color: "var(--aura-text-tertiary)",
                }}
              >
                {activePreview.host}:{activePreview.port} · {frameWidth}×
                {frameHeight}
              </div>
              <div
                style={{
                  width: `${Math.round(frameWidth * viewport.zoom)}px`,
                  height: `${Math.round(frameHeight * viewport.zoom)}px`,
                  overflow: "hidden",
                  borderRadius: "24px",
                  border: "6px solid var(--aura-control-dark)",
                  background: "#ffffff",
                  boxShadow: "var(--aura-shadow-elevated)",
                }}
              >
                <iframe
                  key={`${activePreview.previewId}:${reloadNonce}`}
                  src={previewUrl}
                  title={`Mobile Preview ${activePreview.host}:${activePreview.port}`}
                  referrerPolicy="no-referrer"
                  style={{
                    width: `${frameWidth}px`,
                    height: `${frameHeight}px`,
                    border: 0,
                    transform: `scale(${viewport.zoom})`,
                    transformOrigin: "top left",
                    display: "block",
                    background: "#ffffff",
                  }}
                />
              </div>
            </div>
          ) : (
            <div style={emptyStateStyle}>
              <Smartphone
                size={18}
                strokeWidth={1.65}
                style={{
                  color: "var(--aura-text-tertiary)",
                  marginBottom: "8px",
                }}
              />
              <h2 style={emptyTitleStyle}>No server connected</h2>
              <p style={emptyHintStyle}>Enter a local port above to preview.</p>
            </div>
          )
        ) : !isSelectedDeviceStreaming ? (
          <div style={emptyStateStyle}>
            <Smartphone
              size={18}
              strokeWidth={1.65}
              style={{
                color: "var(--aura-text-tertiary)",
                marginBottom: "8px",
              }}
            />
            <h2 style={emptyTitleStyle}>
              {filteredDevices.length > 0
                ? viewport.mode === "android"
                  ? "Android ready"
                  : "iOS Simulator ready"
                : viewport.mode === "android"
                  ? "No Android devices"
                  : "No iOS simulators"}
            </h2>
            <p style={emptyHintStyle}>
              {filteredDevices.length > 0
                ? "Click Stream or Boot above to start."
                : viewport.mode === "android"
                  ? "Start an emulator or connect a device."
                  : "Install Xcode or start a simulator."}
            </p>
          </div>
        ) : null}

        {/* Keep active simulator streams mounted across simulator/tab switches
            until stopped explicitly or reclaimed after idle timeout. */}
        {streamingDevices.map((dev) => {
          const isForeground =
            viewport.mode !== "web" &&
            !(viewport.mode === "ios" && iosUnsupportedOnHost) &&
            selectedDevice?.id === dev.id;
          return (
            <StreamCanvas
              key={dev.id}
              device={dev}
              active={isForeground}
              zoom={viewport.zoom}
              reloadNonce={streamReloadNonces[dev.id] ?? 0}
              sessionNonce={sessionNonce}
              backendFetch={client.backend.fetch}
              onError={setErrorMessage}
              onIdleTimeout={stopDeviceStream}
            />
          );
        })}
      </div>
    </main>
  );
}

const selectStyle: React.CSSProperties = {
  height: "26px",
  padding: "0 8px",
  borderRadius: "6px",
  border: "1px solid var(--aura-border-default)",
  background: "var(--aura-surface-base)",
  color: "var(--aura-text-primary)",
  fontFamily: "var(--aura-font-ui)",
  fontSize: "12px",
  letterSpacing: "-0.04px",
};

const numericControlStyle: React.CSSProperties = {
  ...selectStyle,
  fontVariantNumeric: "tabular-nums",
};

const primaryBtnStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "5px",
  height: "26px",
  padding: "0 10px",
  borderRadius: "6px",
  border: "1px solid transparent",
  background: "var(--aura-control-dark)",
  color: "var(--aura-text-on-dark)",
  fontFamily: "var(--aura-font-ui)",
  fontSize: "12px",
  fontWeight: 500,
  letterSpacing: "-0.04px",
  cursor: "pointer",
};

const secondaryBtnStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "5px",
  height: "26px",
  padding: "0 8px",
  borderRadius: "6px",
  border: "1px solid var(--aura-border-default)",
  background: "var(--aura-surface-base)",
  color: "var(--aura-text-secondary)",
  fontFamily: "var(--aura-font-ui)",
  fontSize: "12px",
  letterSpacing: "-0.04px",
  cursor: "pointer",
};

const emptyStateStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  maxWidth: "300px",
  textAlign: "center",
};

const emptyTitleStyle: React.CSSProperties = {
  margin: "0 0 3px",
  fontSize: "13px",
  fontWeight: 500,
  letterSpacing: "-0.08px",
  color: "var(--aura-text-strong)",
};

const emptyHintStyle: React.CSSProperties = {
  margin: 0,
  fontSize: "12px",
  lineHeight: 1.45,
  color: "var(--aura-text-tertiary)",
};

const rootEl =
  typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
