# Mission Control v2

Rust observatory control (a thin rig node per rig PC plus a Mission Control server that serves the web UI, runs agents and reaches every rig) and a universal React Native frontend (Web, iOS, and Android) supporting **NINA**, **ASCOM Alpaca**, and **INDI**, live H.264 pier camera streaming, deep-sky target planning, and local-machine AI agent login + MCP tool access.

## Architecture

Mission Control has two servers and one app:

- **Rig node** (`crates/node`, `mission-control-node`, port `3790`) — runs on each rig PC. It's a thin layer between that PC's observatory software (**NINA Advanced API v2**, **ASCOM Alpaca REST v1**, **INDI XML-over-TCP**) and the network: zero-config discovery, rig status and control, deep-sky catalog & night planner, the RTSP/RTP H.264 pier camera stream, and per-rig MCP tools. It has no web UI.
- **Mission Control server** (`crates/server`, `mission-control-server`, port `3780`) — runs on your desktop or homelab. It owns auth, pairs with your rig nodes and relays the app's requests to them, runs agent CLIs (Claude, Codex, OpenCode, Gemini) with fleet-wide MCP tools, and serves the embedded web UI.
- **App** (`apps/app`, `@mission-control/app`) — Expo / React Native for **Web, iOS, and Android** (Tailwind CSS v4 via Uniwind, shadcn/ui components). Every client connects to the Mission Control server only. It opens on the fleet (every rig on every paired rig PC); each rig has its own page, and the assistant opens beside whatever you're looking at.
- **Desktop app** (`apps/desktop`, Tauri) — Windows, macOS and Linux. It either runs the Mission Control server in-process ("Run it here") and shows its web UI, or opens a server running elsewhere. The Connection menu switches between the two and shows the links other devices use.
- **`packages/protocol`** (`@mission-control/protocol`) — shared TypeScript/Effect Schemas, fMP4 muxer, camera WebSocket helper, and the typed server and rig clients.

Setup is two steps: open the desktop app and choose **Run it here** (or run `mission-control-server` and open the link it prints), then choose **Pair a rig PC** and paste the link from `mission-control-node pair` on each rig PC (or run `mission-control-server add-node <link>`).

## Install

### GitHub Releases (recommended, no build tools)

GitHub Actions builds and publishes every push to `main` and `v*` tag to [GitHub Releases](https://github.com/rbrick/mission-control-v2/releases/latest):

- **Desktop app:** `mission-control-desktop-windows-x64-setup.exe`, `mission-control-desktop-macos-arm64.dmg`, `mission-control-desktop-linux-x64.{AppImage,deb}`. Builds are unsigned: on macOS right-click → **Open** the first time; on Windows choose **More info → Run anyway**.
- **Mission Control server:** `mission-control-server-{windows-x64.zip,linux-x64.tar.gz,linux-arm64.tar.gz,macos-arm64.tar.gz}` (or the bare executables). Extract and run `start-server.cmd` / `./start-server.sh`; it prints a one-click `#token=` link for this computer, your LAN and Tailscale.
- **Rig node on Windows:** download `mission-control-node-windows-x64.exe` and double-click it. It installs itself to `%LOCALAPPDATA%\Programs\Mission Control Node`, finds your rigs, starts at sign-in with a tray icon and opens the pairing page. The tray icon turns green once your Mission Control server is in touch; its menu copies the pairing link, rescans for rigs and toggles start at sign-in. Remove it from **Settings → Apps**. `mission-control-node-windows-x64.msi` does the same install for scripted deployment.
- **Rig node, archives:** `mission-control-node-{windows-x64.zip,linux-x64.tar.gz,linux-arm64.tar.gz,macos-arm64.tar.gz}` — extract and run `start-node.cmd` / `./start-node.sh`.
- **Android app:** `mission-control-android-arm64.apk` — sideload it, then paste your server's link into the connect screen. (iOS builds aren't published yet.)

### Updating

Both binaries update themselves from the latest release, verifying the download against `SHA256SUMS.txt` before swapping the executable:

```bash
mission-control-node update --check     # report only
mission-control-node update             # install, then restart the node
mission-control-server update           # same for the server
```

While this repository is private, set `GH_TOKEN` (or `GITHUB_TOKEN`, or pass `--token`) to a token that can read it.

### Rig node background service installer

For headless rig PCs (Linux, Raspberry Pi, or Windows without the tray). Installs `mission-control-node` to your user bin directory (`%LOCALAPPDATA%\mission-control-node\bin` on Windows or `~/.local/bin` on Linux/macOS), registers a hidden auto-start service on port `3790`, runs auto-detection (`setup`), and prints the links that pair it with your Mission Control server:

- **Windows (PowerShell):**
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\install-node.ps1
  # Remove later:
  powershell -ExecutionPolicy Bypass -File .\scripts\install-node.ps1 -Uninstall
  ```
- **Linux / Raspberry Pi / macOS:**
  ```bash
  ./scripts/install-node.sh
  # Remove later:
  ./scripts/install-node.sh --uninstall
  ```

Both installers automatically prefer an adjacent binary or GitHub release asset before falling back to a source build (`-FromSource` / `--from-source`).

## Auto-Detection & Pairing

- **Zero-config discovery:** On first start (`serve` with no configured rigs unless `--no-auto-detect` is passed) or via `mission-control-node setup`, the node scans for:
  - Running NINA Advanced API v2 instances (`1888–1891` + configured ports in `%LOCALAPPDATA%\NINA\NINA.exe_Url_*\user.config`),
  - Installed `NINA.exe`, `.profile` files (ordered most-recently-used), and whether the **Advanced API** plugin is installed in `%LOCALAPPDATA%\NINA\Plugins`,
  - ASCOM Alpaca servers (UDP broadcast on port `32227` + localhost `11111`/`32323`),
  - Local INDI TCP servers (`7624`).
- **Connecting:** `mission-control-server serve` and `mission-control-server pair` print `#token=` links for localhost, LAN, and Tailscale (`serve --open` opens one). Opening or pasting a link connects and strips the token from the URL bar.
- **Pairing rig PCs:** on Windows the tray's **Pair with Mission Control…** opens a pairing page on the rig PC (`http://127.0.0.1:3790/pair`, reachable only from that PC) with the link to copy; anywhere, `mission-control-node pair` prints it. Paste it under **Pair rig PC** in the app, or run `mission-control-server add-node <link>`. The server keeps each node's token; clients never see it.

## Development Quickstart

```bash
pnpm install
```

### Build & Run Locally

```bash
pnpm run test:rust      # Rust unit + integration tests for both crates
pnpm run dev:node       # Build and run the rig node from source
pnpm run dev:server     # Build and run the server, serving apps/app/dist
pnpm run dev:web        # Expo Web dev server
pnpm run dev:app        # Expo Go / Dev Client (iOS & Android)
pnpm run dev:desktop    # Tauri desktop app (Linux needs the WebKitGTK 4.1 dev packages)
pnpm run build          # Rig node + server with the embedded web UI
pnpm run package:node   # Package the rig node bundle in dist-release/
pnpm run package:server # Package the server bundle (exports the web UI first)
```

On Windows hosts without a native MSVC linker, pass `--wsl` to package via WSL Ubuntu (`node scripts/package-node.mjs --package server --wsl`).

### Verify & Test

```bash
pnpm run typecheck
pnpm run test
pnpm run test:rust
```

## Supported Observatory Providers

| Provider | Transport | Capabilities |
| --- | --- | --- |
| **NINA** | Advanced API v2 HTTP (`host:1888`) | Auto-detect + launch, profiles, manual control, sequences, guiding, frame history |
| **ASCOM Alpaca** | Alpaca REST API v1 (`http://host:port`) | UDP/port auto-discovery, device mapping, telemetry, manual controls |
| **INDI** | INDI XML over TCP (`host:7624`) | Local port discovery, streaming device discovery, telemetry, manual controls |

## Local Agent Login & MCP

The Mission Control server inspects locally installed agent CLIs (`claude`, `codex`, `opencode`, `gemini`) passively on its host without storing external cloud credentials:

- **Sign in** triggers the provider's official local login CLI (e.g. `claude auth login`, `codex login`, `opencode auth login`) and streams any browser OAuth URL to the UI.
- **Observatory Assistant** prompts use `--mcp-config` pointing back at the server's `/mcp` with its Bearer token. The agent gets every node's `mc_observatory_*` tools plus `mc_fleet_rigs`; tools act on the rig open in the app unless the agent passes another `nodeId/rigId`.
- **Replies stream** as the agent writes them, with a note when it is using an observatory tool; **Stop** ends the turn and the CLI.
- **Target cards in chat:** `mc_observatory_targets` returns an `mc-targets` block that the app shows as sky-preview cards with Frame, Slew, and Image this.
- **Conversations** continue across turns: Claude resumes its own session by id, and the other CLIs receive the earlier turns as a transcript.
- **Framing in chat:** `mc_observatory_frame` returns an `mc-frame` block that the app renders as the rig's field of view over DSS2 imagery; dragging and rotating it, then **Use this framing**, sends the chosen center and angle back as the next message.
