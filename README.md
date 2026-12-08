# Mission Control v2

Standalone Rust observatory control node (single self-contained executable with embedded web UI) and universal React Native frontend (Web, iOS, and Android) supporting **NINA**, **ASCOM Alpaca**, and **INDI**, live H.264 pier camera streaming, deep-sky target planning, and local-machine AI agent login + MCP tool access.

## Architecture

Run one **node** on each rig PC. The node is the go-between for that PC's rig software (NINA, ASCOM Alpaca, INDI) and reports its rigs over the network. The **app** pairs with as many nodes as you have; its header lists every rig on every paired rig PC, and picking one drives that rig wherever it runs.

- **`crates/node`** (`mission-control-node`) — Self-contained Rust binary (Axum HTTP/WebSocket + MCP server) embedding the built Expo web UI (`MISSION_CONTROL_EMBED_WEB=1`). Exposes multi-provider rig drivers (**NINA Advanced API v2**, **ASCOM Alpaca REST v1**, **INDI XML-over-TCP**), zero-config local discovery, deep-sky catalog & night planner, RTSP/RTP H.264 pier camera streamer, and local agent CLI login/prompt bridge. Requires **zero Node.js runtime** to run.
- **`apps/app`** (`@mission-control/app`) — Single consolidated Expo / React Native universal app targeting **Web, iOS, and Android**, styled with **Tailwind CSS v4 (Uniwind)** and **shadcn/ui** components (`@rn-primitives/*`, `class-variance-authority`, `lucide-react-native`).
- **`packages/protocol`** (`@mission-control/protocol`) — Shared TypeScript/Effect Schemas, fMP4 muxer, camera WebSocket helper, and typed Fetch API client used by `@mission-control/app`.

## Easy Node Setup & Install

### Option 1: GitHub Releases & Windows Installers (Recommended — Zero Build Tools)

GitHub Actions automatically builds and publishes every push to `main` and `v*` tag to [GitHub Releases](https://github.com/rbrick/mission-control-v2/releases/latest):

- **Windows Installer Wizard:** run **`mission-control-node-windows-x64-setup.exe`** (interactive setup with auto-detection, background auto-start, `PATH` integration, Start Menu shortcuts, and one-click web launch).
- **Windows MSI:** run **`mission-control-node-windows-x64.msi`** (per-user silent/enterprise-friendly MSI installing `mission-control-node.exe` to `%LOCALAPPDATA%\Programs\Mission Control Node`, adding `PATH`, and registering sign-in background startup).
- **Android app:** `mission-control-android-arm64.apk` — sideload it, then paste your node's pairing link (from `mission-control-node pair`) into the connect screen. (iOS builds need an Apple developer account and aren't published yet.)
- **Standalone Binaries / Archives:** grab `mission-control-node-windows-x64.zip`, `mission-control-node-linux-x64.tar.gz`, `mission-control-node-linux-arm64.tar.gz`, or `mission-control-node-macos-arm64.tar.gz` — extract and run `start-node.cmd` / `./start-node.sh`, or run the single executable directly with zero Node.js runtime.

### Updating

An installed node updates itself from the latest release, verifying the download against `SHA256SUMS.txt` before swapping the executable:

```bash
mission-control-node update --check   # report only
mission-control-node update           # install, then restart the node
```

While this repository is private, set `GH_TOKEN` (or `GITHUB_TOKEN`, or pass `--token`) to a token that can read it.

### Option 2: Background Service Installer

Installs `mission-control-node` to your user bin directory (`%LOCALAPPDATA%\mission-control-node\bin` on Windows or `~/.local/bin` on Linux/macOS), registers a hidden auto-start service on port `3790`, runs auto-detection (`setup`), and prints your one-click local & LAN/Tailscale connect URLs:

- **Windows (PowerShell):**
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\install-node.ps1 -Open
  # Remove later:
  powershell -ExecutionPolicy Bypass -File .\scripts\install-node.ps1 -Uninstall
  ```
- **Linux / Raspberry Pi / macOS:**
  ```bash
  ./scripts/install-node.sh --open
  # Remove later:
  ./scripts/install-node.sh --uninstall
  ```

Both installers automatically prefer an adjacent binary or GitHub release asset before falling back to a source build (`-FromSource` / `--from-source`).

## Auto-Detection & One-Click Connect

- **Zero-config discovery:** On first start (`serve` with no configured rigs unless `--no-auto-detect` is passed) or via `mission-control-node setup`, Mission Control automatically scans for:
  - Running NINA Advanced API v2 instances (`1888–1891` + configured ports in `%LOCALAPPDATA%\NINA\NINA.exe_Url_*\user.config`),
  - Installed `NINA.exe`, `.profile` files (ordered most-recently-used), and whether the **Advanced API** plugin is installed in `%LOCALAPPDATA%\NINA\Plugins`,
  - ASCOM Alpaca servers (UDP broadcast on port `32227` + localhost `11111`/`32323`),
  - Local INDI TCP servers (`7624`).
- **One-click Web App links:** `mission-control-node serve` and `mission-control-node pair --open` print `#token=` fragment URLs for localhost, LAN, and Tailscale. Opening or pasting a link automatically connects and strips `#token=` from the browser URL bar. To add another rig PC, open the rig switcher in the header and choose **Pair rig PC**.

## Development Quickstart

```bash
pnpm install
```

### Build & Run Locally

```bash
pnpm run test:node    # Run Rust unit + integration tests (cargo test)
pnpm run dev:node     # Build and run Rust node from source
pnpm run dev:web      # Expo Web dev server
pnpm run dev:app      # Expo Go / Dev Client (iOS & Android)
pnpm run build        # Export Expo web UI + compile embedded Rust node binary
pnpm run package:node # Package standalone single-binary bundle in dist-release/
```

On Windows hosts without a native MSVC linker, pass `--wsl` to package via WSL Ubuntu (`node scripts/package-node.mjs --wsl`).

### Verify & Test

```bash
pnpm run typecheck
pnpm run test
pnpm run test:node
```

## Supported Observatory Providers

| Provider | Transport | Capabilities |
| --- | --- | --- |
| **NINA** | Advanced API v2 HTTP (`host:1888`) | Auto-detect + launch, profiles, manual control, sequences, guiding, frame history |
| **ASCOM Alpaca** | Alpaca REST API v1 (`http://host:port`) | UDP/port auto-discovery, device mapping, telemetry, manual controls |
| **INDI** | INDI XML over TCP (`host:7624`) | Local port discovery, streaming device discovery, telemetry, manual controls |

## Local Agent Login & MCP

`crates/node` inspects locally installed agent CLIs (`claude`, `codex`, `opencode`, `gemini`) passively on the host machine without storing external cloud credentials:

- **Sign in** triggers the provider's official local login CLI (e.g. `claude auth login`, `codex login`, `opencode auth login`) and streams any browser OAuth URL to the UI.
- **Observatory Assistant** prompts use `--mcp-config` pointing back at `http://127.0.0.1:<port>/mcp` with the node's Bearer token so the agent can call `mc_observatory_*` tools directly (including `mc_observatory_discover`).
- **Replies stream** as the agent writes them, with a note when it is using an observatory tool; **Stop** ends the turn and the CLI.
- **Target cards in chat:** `mc_observatory_targets` returns an `mc-targets` block that the app shows as sky-preview cards with Frame, Slew, and Image this.
- **Conversations** continue across turns: Claude resumes its own session by id, and the other CLIs receive the earlier turns as a transcript.
- **Framing in chat:** `mc_observatory_frame` returns an `mc-frame` block that the app renders as the rig's field of view over DSS2 imagery; dragging and rotating it, then **Use this framing**, sends the chosen center and angle back as the next message.
