# Mission Control v2

Standalone observatory control node and universal React Native frontend (Web, iOS, and Android) supporting **NINA**, **ASCOM Alpaca**, and **INDI**, live H.264 pier camera streaming, deep-sky target planning, and local-machine AI agent login + MCP tool access.

## Architecture

- **`apps/node`** (`@mission-control/node`) — Lightweight Node HTTP + WebSocket + MCP server exposing the observatory protocol, multi-provider rig drivers, deep-sky target planner, RTSP-to-WebSocket H.264 pier camera streamer, local agent CLI authentication/prompt bridge, and optional static web asset hosting (`--web-dir`).
- **`apps/app`** (`@mission-control/app`) — Single consolidated Expo / React Native universal app targeting **Web, iOS, and Android**, styled with **Tailwind CSS v4 (Uniwind)** and **shadcn/ui** components (`@rn-primitives/*`, `class-variance-authority`, `lucide-react-native`).
- **`packages/protocol`** (`@mission-control/protocol`) — Shared Effect Schemas, fMP4 muxer, camera WebSocket helper, and typed Fetch API client.
- **`packages/core`** (`@mission-control/core`) — Pure `ObservatoryDriver` service contract, bundled deep-sky catalog, night planner, framing geometry, and Sesame target resolver.
- **`packages/provider-nina`** (`@mission-control/provider-nina`) — NINA Advanced API v2 driver, sequence builder, and sequential frame preview queue.
- **`packages/provider-ascom`** (`@mission-control/provider-ascom`) — ASCOM Alpaca REST API v1 driver with device auto-discovery.
- **`packages/provider-indi`** (`@mission-control/provider-indi`) — Streaming INDI XML-over-TCP driver (`port 7624`).
- **`packages/camera`** (`@mission-control/camera`) — Interleaved RTSP/RTP H.264 depacketizer.

## Quickstart

```bash
pnpm install
```

### Run the Node server

```bash
pnpm run dev:node
# or build and run the bundled CLI:
pnpm run build
node apps/node/dist/bin.mjs serve --port 3790
```

When `apps/app/dist` has been built via `pnpm run build:web`, `mission-control-node serve` automatically detects and serves the consolidated web app on the same port (`http://127.0.0.1:3790`), or you can pass `--web-dir <path>` explicitly.

### Run the Universal Frontend (Web / iOS / Android)

```bash
pnpm run dev:web      # Expo Web dev server
pnpm run dev:app      # Expo Go / Dev Client (iOS & Android)
```

### Verify & Test

```bash
pnpm run typecheck
vp test run
pnpm run build
```

## Supported Observatory Providers

Configure rigs in the **Providers** tab or via `PATCH /api/observatory/config`:

| Provider | Transport | Capabilities |
| --- | --- | --- |
| **NINA** | Advanced API v2 HTTP (`host:1888`) | Manual control, sequences, guiding, frame history, profiles, local launch |
| **ASCOM Alpaca** | Alpaca REST API v1 (`http://host:port`) | Device auto-discovery, telemetry, manual mount/camera/wheel/focuser/cover/dome/safety |
| **INDI** | INDI XML over TCP (`host:7624`) | Streaming device discovery, telemetry, manual mount/camera/wheel/focuser/flat/dome/safety |

## Local Agent Login & MCP

`apps/node` inspects locally installed agent CLIs (`claude`, `codex`, `opencode`, `gemini`) passively on the host machine without storing external cloud credentials:

- **Sign in** triggers the provider's official local login CLI (e.g. `claude auth login`, `codex login`, `opencode auth login`) and streams any browser OAuth URL to the UI.
- **Observatory Assistant** prompts use `--mcp-config` pointing back at `http://127.0.0.1:<port>/mcp` with the node's Bearer token so the agent can call `mc_observatory_*` tools directly.
