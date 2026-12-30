import os from "node:os";
import path from "node:path";
import type {
  HostPlatform,
  PlatformSupportInfo,
} from "../shared/frame-protocol";

export function normalizeHostPlatform(
  rawPlatform: string = process.platform,
): HostPlatform {
  if (rawPlatform === "darwin") return "darwin";
  if (rawPlatform === "win32") return "win32";
  if (rawPlatform === "linux") return "linux";
  return "other";
}

export function formatHostPlatformLabel(platform: HostPlatform): string {
  switch (platform) {
    case "darwin":
      return "macOS";
    case "win32":
      return "Windows";
    case "linux":
      return "Linux";
    default:
      return "This operating system";
  }
}

export function isIosSimulatorSupported(
  rawPlatform: string = process.platform,
): boolean {
  return normalizeHostPlatform(rawPlatform) === "darwin";
}

export function getIosSimulatorUnsupportedReason(
  rawPlatform: string = process.platform,
): string {
  const platform = normalizeHostPlatform(rawPlatform);
  if (platform === "win32") {
    return "iOS Simulators are not supported on Windows. Apple's iOS Simulator requires macOS with Xcode. Use Android Emulator or Local Dev Server preview on Windows.";
  }
  if (platform === "linux") {
    return "iOS Simulators are not supported on Linux. Apple's iOS Simulator requires macOS with Xcode. Use Android Emulator or Local Dev Server preview instead.";
  }
  return "iOS Simulators require macOS with Xcode.";
}

export function resolveAndroidAvdRunningDirs(options?: {
  platform?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  tmpDir?: string;
}): string[] {
  const platform = normalizeHostPlatform(options?.platform ?? process.platform);
  const env = options?.env ?? process.env;
  const home = options?.homeDir ?? os.homedir();
  const tmp = options?.tmpDir ?? os.tmpdir();
  const dirs = new Set<string>();

  if (platform === "win32") {
    if (env.LOCALAPPDATA) {
      dirs.add(path.join(env.LOCALAPPDATA, "Temp", "avd", "running"));
    }
    if (env.TEMP) {
      dirs.add(path.join(env.TEMP, "avd", "running"));
    }
    dirs.add(path.join(tmp, "avd", "running"));
  } else if (platform === "darwin") {
    dirs.add(
      path.join(home, "Library", "Caches", "TemporaryItems", "avd", "running"),
    );
    dirs.add(path.join(tmp, "avd", "running"));
  } else {
    if (env.XDG_RUNTIME_DIR) {
      dirs.add(path.join(env.XDG_RUNTIME_DIR, "avd", "running"));
    }
    dirs.add(path.join(tmp, "avd", "running"));
  }

  return [...dirs];
}

export function buildPlatformSupportInfo(input: {
  platform?: string;
  xcrunAvailable: boolean;
  adbAvailable: boolean;
  emulatorAvailable: boolean;
  runningGrpcCount: number;
}): PlatformSupportInfo {
  const hostPlatform = normalizeHostPlatform(input.platform);
  const iosSupported = hostPlatform === "darwin";

  return {
    hostPlatform,
    hostPlatformLabel: formatHostPlatformLabel(hostPlatform),
    iosSimulator: iosSupported
      ? {
          supported: true,
          available: input.xcrunAvailable,
          ...(input.xcrunAvailable
            ? {}
            : {
                reason:
                  "Xcode Command Line Tools (xcrun simctl) were not found. Install Xcode to use iOS Simulators.",
              }),
        }
      : {
          supported: false,
          available: false,
          reason: getIosSimulatorUnsupportedReason(hostPlatform),
        },
    androidEmulator: {
      supported: true,
      adbAvailable: input.adbAvailable,
      emulatorAvailable: input.emulatorAvailable,
      runningGrpcCount: input.runningGrpcCount,
      ...(!input.adbAvailable && input.runningGrpcCount === 0
        ? {
            reason:
              "Android platform-tools (adb) were not found on PATH. Install Android Studio or Android SDK platform-tools to preview Android Emulators.",
          }
        : {}),
    },
    webPreview: {
      supported: true,
    },
  };
}
