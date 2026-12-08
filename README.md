# Mission Control v2

Standalone observatory control node and universal React Native frontend (Web, iOS, and Android) supporting **NINA**, **ASCOM Alpaca**, and **INDI**, live H.264 pier camera streaming, deep-sky target planning, and local-machine AI agent login + MCP tool access.

## Architecture

- **`apps/node`** (`@mission-control/node`) — Lightweight Node HTTP + WebSocket + MCP server exposing the observatory protocol, multi-provider rig drivers, zero-config local discovery, deep-sky target planner, RTSP-to-WebSocket H.264 pier camera streamer, local agent CLI authentication/prompt bridge, and static web asset hosting.
- **`apps/app`** (`@mission-control/app`) — Single consolidated Expo / React Native universal app targeting **Web, iOS, and Android**, styled with **Tailwind CSS v4 (Uniwind)** and **shadcn/ui** components (`@rn-primitives/*`, `class-variance-authority`, `lucide-react-native`).
- **`packages/protocol`** (`@mission-control/protocol`) — Shared Effect Schemas, fMP4 muxer, camera WebSocket helper, and typed Fetch API client.
- **`packages/core`** (`@mission-control/core`) — Pure `ObservatoryDriver` service contract, bundled deep-sky catalog, night planner, framing geometry, and Sesame target resolver.
- **`packages/provider-nina`** (`@mission-control/provider-nina`) — NINA Advanced API v2 driver, sequence builder, and sequential frame preview queue.
- **`packages/provider-ascom`** (`@mission-control/provider-ascom`) — ASCOM Alpaca REST API v1 driver with device auto-discovery.
- **`packages/provider-indi`** (`@mission-control/provider-indi`) — Streaming INDI XML-over-TCP driver (`port 7624`).
- **`packages/camera`** (`@mission-control/camera`) — Interleaved RTSP/RTP H.264 depacketizer.

## Easy Node Setup & Install

### Option 1: Portable Bundle (double-click / zero build tools)

Build or download `mission-control-node.zip` (`pnpm run package:node` creates `dist-release/mission-control-node/`), extract it on your observatory PC (only Node.js 22+ is required):

- **Windows:** double-click `start-node.cmd` (starts the node, auto-detects NINA/Alpaca/INDI, and opens your browser with a one-click `#token=` connect link).
- **Linux / Raspberry Pi / macOS:** run `./start-node.sh`.

### Option 2: Background Service Installer

Installs the bundled node + web app as a background service on port `3790`, puts `mission-control-node` on your `PATH`, runs auto-detection (`setup`), and prints your one-click local & LAN/Tailscale connect URLs:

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

Both installers automatically prefer an adjacent portable bundle (`dist/bin.mjs` + `web/`) or GitHub release archive before falling back to a source build (`-FromSource` / `--from-source`).

## Auto-Detection & One-Click Connect

- **Zero-config discovery:** On first start (`serve` with no configured rigs unless `--no-auto-detect` is passed) or via `mission-control-node setup`, Mission Control automatically scans for:
  - Running NINA Advanced API v2 instances (`1888–1891` + configured ports in `%LOCALAPPDATA%\NINA\NINA.exe_Url_*\user.config`),
  - Installed `NINA.exe`, `.profile` files (ordered most-recently-used), and whether the **Advanced API** plugin is installed in `%LOCALAPPDATA%\NINA\Plugins`,
  - ASCOM Alpaca servers (UDP broadcast on port `32227` + localhost `11111`/`32323`),
  - Local INDI TCP servers (`7624`).
- **One-click Web App links:** `mission-control-node serve` and `mission-control-node pair --open` print `#token=` fragment URLs for localhost, LAN, and Tailscale. Opening or pasting a link automatically connects and strips `#token=` from the browser URL bar.

## Development Quickstart

```bash
pnpm install
```

### Build & Run Locally

```bash
pnpm run dev:node     # Start node server from TypeScript source
pnpm run dev:web      # Expo Web dev server
pnpm run dev:app      # Expo Go / Dev Client (iOS & Android)
pnpm run package:node # Build node + web and assemble dist-release/mission-control-node.zip
```

### Verify & Test

```bash
pnpm run typecheck
vp test run
pnpm run build
```

## Supported Observatory Providers

| Provider | Transport | Capabilities |
| --- | --- | --- |
| **NINA** | Advanced API v2 HTTP (`host:1888`) | Auto-detect + launch, profiles, manual control, sequences, guiding, frame history |
| **ASCOM Alpaca** | Alpaca REST API v1 (`http://host:port`) | UDP/port auto-discovery, device mapping, telemetry, manual controls |
| **INDI** | INDI XML over TCP (`host:7624`) | Local port discovery, streaming device discovery, telemetry, manual controls |

## Local Agent Login & MCP

`apps/node` inspects locally installed agent CLIs (`claude`, `codex`, `opencode`, `gemini`) passively on the host machine without storing external cloud credentials:

- **Sign in** triggers the provider's official local login CLI (e.g. `claude auth login`, `codex login`, `opencode auth login`) and streams any browser OAuth URL to the UI.
- **Observatory Assistant** prompts use `--mcp-config` pointing back at `http://127.0.0.1:<port>/mcp` with the node's Bearer token so the agent can call `mc_observatory_*` tools directly (including `mc_observatory_discover`).
