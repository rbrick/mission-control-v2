<div align="center">

<img src="apps/app/assets/telescope.png" alt="Discovery" width="72" height="72" />

# Discovery

### Your entire observatory, from anywhere.

**Control every telescope, monitor live guiding and sub-frames, stream your pier camera, and plan tonight's targets with your favorite AI assistant — all from one fast, modern app on desktop, web, and mobile.**

[![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Web%20%7C%20Mobile-18181b?style=flat-square)](https://github.com/rcw-io/discovery/releases/latest)
[![Observatory Stack](https://img.shields.io/badge/Works%20With-NINA%20%7C%20ASCOM%20Alpaca%20%7C%20INDI-10b981?style=flat-square)](#supported-observatory-software)
[![AI Harnesses](https://img.shields.io/badge/AI%20Assistant-Claude%20%7C%20Codex%20%7C%20Antigravity-8b5cf6?style=flat-square)](#ai-observatory-assistant)

<br />

<img src="docs/screenshot-fleet-chat.png" alt="Discovery fleet overview with live telescopes and AI observatory assistant" width="100%" />

*Monitor your entire telescope array across NINA, ASCOM Alpaca, and INDI — with a built-in AI assistant ready to check status, inspect guiding, and plan your next target.*

</div>

---

## Why Astrophotographers Choose Discovery

Remote desktop was never meant for 2:00 AM under clear skies. **Discovery** replaces clunky VNC/RDP sessions with a purpose-built observatory cockpit designed for both backyard imagers and multi-pier remote setups.

- **One-Tap Rig Control** — Connect every device with **Connect All** or toggle your mount, cooled camera, filter wheel, focuser, rotator, and guider individually from your desk or your phone.
- **Multi-Telescope Fleet View** — Monitor all of your imaging rigs at a glance: active target, filter, exposure progress, sensor temperature, altitude, and safety status in one unified dashboard.
- **Built-In AI Observatory Assistant** — Press `⌘K` / `Ctrl+K` to ask about guiding RMS, check focus trends, browse tonight's best deep-sky targets as interactive sky-preview cards, or drag and rotate your exact camera field of view over DSS2 imagery.
- **Zero-Config Discovery** — Automatically detects running **NINA**, **ASCOM Alpaca**, and **INDI** setups on your rig PCs so you spend your clear nights imaging, not editing config files.
- **Live H.264 Pier Camera** — Watch your mount slew and verify cable clearance in real time over low-latency WebSocket video.
- **Private & Self-Hosted** — Runs entirely on your own hardware over LAN or Tailscale. No cloud lock-in, no monthly relay fees, and your rig credentials never leave your hub.

<div align="center">
  <img src="docs/screenshot-app.png" alt="Discovery live telescope equipment control and docked AI assistant" width="92%" />
  <br />
  <em>Drill into any telescope for one-tap equipment switches, live sub-frames, and a docked AI assistant alongside your controls.</em>
</div>

---

## Up and Running in Two Minutes

Discovery is built from two lightweight pieces: the **App & Hub** (on your computer) and a tiny **Telescope Node** (on each rig PC).

### Step 1 — Start Discovery on your computer

Download the latest release from **[GitHub Releases](https://github.com/rcw-io/discovery/releases/latest)**:

| Platform | Download |
| --- | --- |
| **Windows** | `discovery-desktop-windows-x64-setup.exe` |
| **macOS (Apple Silicon)** | `discovery-desktop-macos-arm64.dmg` |
| **Linux** | `discovery-desktop-linux-x64.AppImage` |
| **Android** | `discovery-android-arm64.apk` *(connects to your server link)* |
| **Headless Server** | `discovery-server-{windows,linux,macos}.{zip,tar.gz}` |

Open the desktop app and choose **Run it here** — it starts your local Discovery server automatically and gives you one-click links for your phone, tablet, LAN, or Tailscale.

> **First-run note:** Release builds are currently unsigned. On macOS, right-click → **Open** the first time; on Windows, click **More info → Run anyway**.

### Step 2 — Pair a Telescope

On each telescope PC:

- **Windows:** Download and double-click `discovery-node-windows-x64.exe` (or `.msi` for scripted installs). It installs quietly to your user folder, auto-detects your observatory software, adds a system tray icon, and opens a local pairing page with your link.
- **Linux / Raspberry Pi / macOS:** Run the one-line service installer below or extract `discovery-node-*.tar.gz` and run `discovery-node pair`.

Back in Discovery, click **+ Pair a Telescope**, paste the pairing link, and you're live. The Windows tray icon turns green as soon as your hub connects.

---

## Technical Architecture

Discovery separates your **user devices**, your **central control hub**, and each **telescope pier** so your observatory stays fast, secure, and resilient even over remote connections.

<div align="center">
  <a href="docs/architecture.excalidraw">
    <img src="docs/architecture.png" alt="Discovery Technical Architecture Diagram" width="100%" />
  </a>
  <br />
  <sub>
    Editable Excalidraw source: <a href="docs/architecture.excalidraw"><code>docs/architecture.excalidraw</code></a> (open in <a href="https://excalidraw.com">excalidraw.com</a> or the VS Code Excalidraw extension)
  </sub>
</div>

### How the pieces fit together

1. **Desktop, Web & Mobile App** — One fast interface across Windows, macOS, Linux, browsers, and phones. Your devices talk **only** to your Discovery hub — rig credentials are never exposed to browsers or phones.
2. **Discovery Hub (`crates/server`)** — Runs right on your computer (or any dedicated machine on your network). It manages authentication, relays commands and live H.264 video to every paired telescope, exposes a fleet-wide **MCP server (`/mcp`)**, and streams replies from your local AI assistant.
3. **Telescope Node (`crates/node`)** — A featherweight background service running next to each telescope. It auto-discovers NINA, ASCOM Alpaca, and INDI, powers the deep-sky catalog and night planner, remuxes your RTSP pier camera into low-latency H.264 video, and stays out of your imaging software's way.

---

## Supported Observatory Software

| Software | Connection | Capabilities |
| --- | --- | --- |
| **NINA** | Advanced API v2 | Auto-detect & launch, profiles, manual device control, sequences, PHD2 guiding, live frame history |
| **ASCOM Alpaca** | Alpaca REST API v1 | Auto-discovery, device mapping, telemetry, manual controls |
| **INDI** | INDI over TCP | Auto-discovery, streaming device discovery, telemetry, manual controls |
| **KStars/Ekos** | Session D-Bus + INDI | Generate Ekos capture queues and scheduler jobs, inspect the loaded queue, start and stop |

### Ekos sequence setup

Run the Linux Telescope Node as the same desktop user and in the same D-Bus session as KStars. The node uses systemd's `busctl` and the current KStars Capture and Scheduler D-Bus interfaces. Add an INDI rig for the equipment managed by that Ekos instance, then set these environment variables for the node and restart it.

| Variable | Value |
|---|---|
| `MC_EKOS_RIG` | Discovery rig ID for that INDI rig |
| `MC_EKOS_IMAGE_DIR` | Absolute directory where Ekos can write images |
| `MC_EKOS_MODE` | `scheduler` (default) for a target job or `capture` for exposures on the current pointing |

In **Targets & Sequences**, create a sequence and use **Save & load** or **Load**. Discovery writes a `capture.esq` under the node data directory's `ekos/` folder. Scheduler mode also writes a `schedule.esl` that references the capture queue and applies the rig's twilight, altitude, guiding, focus, and alignment settings. Loading replaces the selected Ekos queue. **Start** runs it separately.

To use an existing `.esq`, load it in Ekos Capture, or assign it to a job in Ekos Scheduler. Use **Read Ekos queue**, **Start**, and **Stop** from Discovery. Configure the imaging profile and startup, shutdown, and ongoing safety procedures in Ekos for unattended runs.


---

## AI Observatory Assistant

Discovery brings agentic control directly into your imaging workflow without locking you into a single vendor or asking for cloud API keys.

- **Bring Your Existing AI Harness** — Supports **Claude Code**, **Codex**, and **Antigravity** using the official local CLIs and OAuth logins already on your machine.
- **Direct Harness & Model Picker** — Switch harnesses or pick specific model versions right from the composer while keeping your conversation intact.
- **Fleet-Wide MCP Tools** — Every prompt connects to your server's `/mcp` endpoint with `mc_fleet_rigs` and per-rig `mc_observatory_*` tools so the assistant can inspect live telemetry, check guiding, slew, or load sequences.
- **Rich Visual Replies** — Target recommendations render as interactive **sky-preview cards** (*Frame*, *Slew*, *Image this*), and framing requests open a **draggable, rotatable FOV overlay** on real DSS2 sky imagery.

---

## Headless Installers, Updates & Development

<details>
<summary><strong>Headless Rig Node Service Installer (Windows, Linux, Raspberry Pi, macOS)</strong></summary>

For headless mini PCs or Raspberry Pi piers, the service installer sets up `discovery-node`, registers auto-start on boot, runs auto-detection, and prints your pairing link:

- **Windows (PowerShell):**
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\install-node.ps1
  # Uninstall later:
  powershell -ExecutionPolicy Bypass -File .\scripts\install-node.ps1 -Uninstall
  ```
- **Linux / Raspberry Pi / macOS:**
  ```bash
  ./scripts/install-node.sh
  # Uninstall later:
  ./scripts/install-node.sh --uninstall
  ```

</details>

<details>
<summary><strong>Self-Updating Binaries (SHA-256 Verified)</strong></summary>

Everything keeps itself up to date:

- **Rig node** checks GitHub Releases every 6 hours, verifies the download against `SHA256SUMS.txt`, swaps the executable and restarts. It never updates while a rig is running a sequence. On Windows, turn it off or check right away from the Discovery Node tray icon (*Update automatically*, *Check for updates*).
- **Standalone server** does the same.
- **Desktop app** downloads signed updates in the background and asks before restarting into them (Windows, macOS, Linux AppImage). Turn it off or check right away in Settings → *App updates*.

Set `DISCOVERY_AUTO_UPDATE=0` to turn automatic updates off for any of them. You can also update by hand:

```bash
discovery-node update --check     # Check for updates without installing
discovery-node update             # Download, verify, and restart the node
discovery-server update           # Same for the Discovery server
```

*While the repository is private, pass `--token` or set `GH_TOKEN` / `GITHUB_TOKEN`.*

</details>

<details>
<summary><strong>Building & Developing From Source</strong></summary>

```bash
pnpm install
```

| Command | Description |
| --- | --- |
| `pnpm run dev:node` | Build and run the Rust rig node from source |
| `pnpm run dev:server` | Build and run the Discovery server serving `apps/app/dist` |
| `pnpm run dev:web` | Start the web dev server |
| `pnpm run dev:app` | Start the mobile dev client (iOS & Android) |
| `pnpm run dev:desktop` | Launch the desktop app |
| `pnpm run build` | Build release binaries for both rig node and server (with embedded web UI) |
| `pnpm run package:node` / `package:server` | Package release archives in `dist-release/` |
| `pnpm run typecheck` | Type-check all TypeScript packages |
| `pnpm run test` / `pnpm run test:rust` | Run JS/TS and Rust unit + integration test suites |

On Windows hosts without a native MSVC linker, pass `--wsl` to package via WSL Ubuntu (`node scripts/package-node.mjs --package server --wsl`).

</details>

---

<div align="center">
  <sub>Licensed under <a href="LICENSE">LICENSE</a></sub>
</div>
