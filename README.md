# Aura Official Modules

First-party Code Modules maintained by **Progressus HK Limited** and published to the Aura App Store under the verified `aura` publisher namespace.

## Packages

| Package ID | Name | Version | Targets | Description |
|---|---|---|---|---|
| `aura.aura-sourcetrace` | Aura SourceTrace | `1.0.4` | `universal` | Multi-tab Git commit graph, blame & heatmap inspector, diff/compare explorer, and pure-Git history editor. |
| `aura.git-worktree` | Git Worktree | `1.0.0` | `universal` | Inspect, create, and remove Git worktrees in the current Space. |
| `aura.meeting-transcribe` | Meeting Transcribe | `1.2.0` | `universal` | Live meeting transcription with mic/system audio capture, AI translation, summaries, and Markdown/AgHub export. |
| `aura.mobile-preview` | Mobile Preview | `1.3.4` | `universal`, `darwin-arm64` | Preview local servers, Android emulators, and (on macOS Apple Silicon) iOS Simulators via `aura-sim-bridge`. |

## Local Development

### Validate all packages

```bash
pnpm install
pnpm validate
```

### Pack locally (`.aurapkg`)

```bash
# Universal build
node scripts/release-package.mjs --pack aura.git-worktree

# macOS Apple Silicon native build (requires macOS with Xcode Command Line Tools)
node scripts/release-package.mjs --pack aura.mobile-preview --target darwin-arm64
```

### Publish locally via `aura-pkg`

```bash
# Authenticate once via browser loopback flow (mints a scoped apub_ token):
npx aura-pkg login --registry https://staging-registry.progressushk.com

# Publish a package:
node scripts/release-package.mjs --publish aura.git-worktree --visibility public
```

## Releasing via GitHub Actions

1. Bump `"version"` in both `packages/<pkg>/plugin.json` and `packages/<pkg>/modules/<id>/aura-app.json`.
2. Merge your PR to `main`.
3. Either:
   - **Tag release (production):** push a tag matching `<package-id>@<version>`, e.g.:
     ```bash
     git tag aura.git-worktree@1.0.1
     git push origin aura.git-worktree@1.0.1
     ```
   - **Manual dispatch (staging or production):** run **Actions → Release Package → Run workflow**, choose the package (or `all`) and target environment (`staging` or `production`).

### Required GitHub Environment Configuration

Configure `UAT` (used by `staging`) and `PROD` (used by `production`, once ready) environments in **Settings → Environments**:

| Kind | Name | Value |
|---|---|---|
| Variable | `AURA_REGISTRY_URL` | `https://staging-registry.progressushk.com` (`UAT`) / `https://registry.progressushk.com` (`PROD`) |
| Secret | `AURA_REGISTRY_TOKEN` | Scoped `apub_...` publish token minted for the `aura` publisher in Neurogate Admin |

> Native-binary builds (`aura.mobile-preview` `darwin-arm64`) compile `aura-sim-bridge.swift` fresh on `macos-15` runners, stamp the binary's SHA-256 into `permissions.nativeBinaries`, and always enter the Neurogate Admin Review Queue for manual approval and Ed25519 signing.
