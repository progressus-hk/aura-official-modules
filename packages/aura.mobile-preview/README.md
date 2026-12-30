# Mobile Preview

Preview local servers, Android emulators, and iOS simulators.

> On macOS Apple Silicon (`darwin-arm64`), the release build compiles `native/aura-sim-bridge.swift` into a verified native helper for 60 FPS iOS Simulator streaming and Accessibility tree inspection. The `universal` build supports Android emulators and local server previews on all platforms.

## Views

- **Mobile Preview** (`artifact-tab`)
- **Mobile Preview** (`space-module`)

## Agent Tools

- `mobile_platform_status` — Inspect host OS support and local tooling availability for Android Emulators (ADB/gRPC) and iOS Simulators (macOS only; explicitly reports unsupported on Windows).
- `mobile_list_devices` — List available Android Emulators/devices and (on macOS) iOS Simulators, including running state and transport capabilities.
- `mobile_boot_device` — Boot a local Android AVD or (on macOS) an iOS Simulator. Rejects iOS Simulator boot requests on Windows and Linux.
- `mobile_shutdown_device` — Shut down a running Android Emulator (adb emu kill) or macOS iOS Simulator (xcrun simctl shutdown).
- `mobile_open_url` — Open a URL or custom deep link (https://, myapp://, exp://) on a booted Android Emulator or macOS iOS Simulator.
- `mobile_install_app` — Install an Android .apk or macOS iOS Simulator .app / .zip bundle onto a booted mobile device.
- `mobile_accessibility_tree` — Inspect the live UI accessibility hierarchy (labels, text, resource/accessibility IDs, roles, bounds, and tap centers) of a booted Android device (uiautomator) or macOS iOS Simulator (AXPTranslator).
- `mobile_tap_element` — Find an element in the live accessibility tree by index, identifier, label, or text and tap its center — avoids guessing pixel coordinates from screenshots.
- `mobile_screenshot` — Capture the current screen of a booted Android device/emulator or macOS iOS Simulator as a base64 PNG with dimensions.
- `mobile_tap` — Tap coordinates (x, y) in device pixel space on a booted mobile device.
- `mobile_swipe` — Swipe from (x1, y1) to (x2, y2) on a booted mobile device.
- `mobile_type_text` — Type text into the currently focused field on a booted mobile device.
- `mobile_button` — Press a hardware/navigation button on a booted mobile device (home, back, recents, power, volume-up, volume-down).
