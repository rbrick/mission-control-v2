#!/usr/bin/env bash
set -euo pipefail

PORT="${MISSION_CONTROL_PORT:-3790}"
BASE_DIR="${MISSION_CONTROL_DIR:-$HOME/.mission-control}"
INSTALL_DIR="${MISSION_CONTROL_INSTALL_DIR:-$HOME/.local/share/mission-control-node}"
REPO_URL="https://github.com/rbrick/mission-control-v2.git"
BRANCH="main"
RELEASE_URL=""
FROM_SOURCE=0
NO_AUTO_START=0
OPEN_BROWSER=0
UNINSTALL=0
PURGE_DATA=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --base-dir) BASE_DIR="$2"; shift 2 ;;
    --install-dir) INSTALL_DIR="$2"; shift 2 ;;
    --repo-url) REPO_URL="$2"; shift 2 ;;
    --branch) BRANCH="$2"; shift 2 ;;
    --release-url) RELEASE_URL="$2"; shift 2 ;;
    --from-source) FROM_SOURCE=1; shift ;;
    --no-auto-start) NO_AUTO_START=1; shift ;;
    --open) OPEN_BROWSER=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --purge-data) PURGE_DATA=1; shift ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_DIR="$INSTALL_DIR/src"
BIN_DIR="$HOME/.local/bin"
SERVER_EXE="$BIN_DIR/mission-control-node"
OS_NAME="$(uname -s)"
ARCH_NAME="$(uname -m)"

step() {
  printf "\n==> %s\n" "$1"
}

platform_suffix() {
  case "${OS_NAME}:${ARCH_NAME}" in
    Darwin:arm64|Darwin:aarch64) printf 'macos-arm64' ;;
    Linux:x86_64|Linux:amd64) printf 'linux-x64' ;;
    Linux:aarch64|Linux:arm64) printf 'linux-arm64' ;;
    *) printf '' ;;
  esac
}

pick_release_url() {
  local json="$1"
  local name="$2"
  if command -v python3 >/dev/null 2>&1; then
    printf '%s' "$json" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(next((a["browser_download_url"] for a in d.get("assets",[]) if a.get("name")==sys.argv[1]), ""))' "$name"
  else
    printf '%s' "$json" | tr ',' '\n' | grep -F "browser_download_url" | grep -F "/$name\"" | head -n1 | sed -E 's/.*"browser_download_url"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/' || true
  fi
}

stop_service() {
  if [ "$OS_NAME" = "Darwin" ]; then
    local plist="$HOME/Library/LaunchAgents/com.missioncontrol.node.plist"
    if [ -f "$plist" ]; then
      launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || launchctl unload "$plist" >/dev/null 2>&1 || true
    fi
  else
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user stop mission-control-node.service >/dev/null 2>&1 || true
    fi
  fi
}

if [ "$UNINSTALL" -eq 1 ]; then
  step "Stopping Mission Control Node service"
  stop_service
  if [ "$OS_NAME" = "Darwin" ]; then
    rm -f "$HOME/Library/LaunchAgents/com.missioncontrol.node.plist"
  else
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user disable mission-control-node.service >/dev/null 2>&1 || true
      rm -f "$HOME/.config/systemd/user/mission-control-node.service"
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    fi
  fi
  rm -f "$SERVER_EXE"
  rm -rf "$INSTALL_DIR"
  if [ "$PURGE_DATA" -eq 1 ]; then
    rm -rf "$BASE_DIR"
  fi
  echo "Mission Control Node uninstalled."
  exit 0
fi

step "Preparing installation directory $INSTALL_DIR"
mkdir -p "$INSTALL_DIR" "$BASE_DIR" "$BIN_DIR"
stop_service
rm -rf "$INSTALL_DIR/dist" "$INSTALL_DIR/web"

INSTALLED_PAYLOAD=0

# 1. Local prebuilt standalone binary beside script or inside workspace
if [ "$FROM_SOURCE" -eq 0 ] && [ -z "$RELEASE_URL" ]; then
  REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
  for cand in \
    "$SCRIPT_DIR/mission-control-node" \
    "$SCRIPT_DIR/dist-release/mission-control-node/mission-control-node" \
    "$REPO_ROOT/dist-release/mission-control-node/mission-control-node" \
    "$REPO_ROOT/target/release/mission-control-node"; do
    if [ -f "$cand" ]; then
      step "Installing from local binary ($cand)"
      cp -f "$cand" "$SERVER_EXE"
      chmod +x "$SERVER_EXE"
      INSTALLED_PAYLOAD=1
      break
    fi
  done
fi

# 2. Release binary or archive download (--release-url, gh release download, or GitHub Releases API)
if [ "$INSTALLED_PAYLOAD" -eq 0 ] && [ "$FROM_SOURCE" -eq 0 ]; then
  STAGE_DIR="$(mktemp -d)"
  cleanup_stage() { rm -rf "$STAGE_DIR"; }
  trap cleanup_stage EXIT

  SUFFIX="$(platform_suffix)"
  CANDIDATE_ASSETS=()
  if [ -n "$SUFFIX" ]; then
    CANDIDATE_ASSETS+=("mission-control-node-${SUFFIX}" "mission-control-node-${SUFFIX}.tar.gz")
  fi
  CANDIDATE_ASSETS+=("mission-control-node.tar.gz")

  DOWNLOADED=""
  if [ -n "$RELEASE_URL" ]; then
    step "Downloading release artifact from $RELEASE_URL"
    case "$RELEASE_URL" in
      *.tar.gz|*.tgz)
        DOWNLOADED="$STAGE_DIR/release.tar.gz"
        curl -fsSL "$RELEASE_URL" -o "$DOWNLOADED"
        tar -xzf "$DOWNLOADED" -C "$STAGE_DIR"
        ;;
      *.zip)
        DOWNLOADED="$STAGE_DIR/release.zip"
        curl -fsSL "$RELEASE_URL" -o "$DOWNLOADED"
        unzip -q "$DOWNLOADED" -d "$STAGE_DIR"
        ;;
      *)
        DOWNLOADED="$STAGE_DIR/mission-control-node"
        curl -fsSL "$RELEASE_URL" -o "$DOWNLOADED"
        chmod +x "$DOWNLOADED"
        ;;
    esac
  else
    REPO_SLUG="$(printf '%s' "$REPO_URL" | sed -nE 's#.*github\.com[:/]([^/]+/[^/.]+)(\.git)?$#\1#p')"
    if [ -n "$REPO_SLUG" ] && command -v gh >/dev/null 2>&1; then
      step "Checking latest GitHub release via gh CLI ($REPO_SLUG)"
      for asset_name in "${CANDIDATE_ASSETS[@]}"; do
        if gh release download -R "$REPO_SLUG" -p "$asset_name" -D "$STAGE_DIR" >/dev/null 2>&1; then
          case "$asset_name" in
            *.tar.gz) tar -xzf "$STAGE_DIR/$asset_name" -C "$STAGE_DIR" ;;
          esac
          DOWNLOADED="$STAGE_DIR/$asset_name"
          break
        fi
      done
    fi
    if [ -z "$DOWNLOADED" ] && [ -n "$REPO_SLUG" ]; then
      RELEASE_JSON="$(curl -fsSL "https://api.github.com/repos/$REPO_SLUG/releases/latest" 2>/dev/null || true)"
      if [ -n "$RELEASE_JSON" ]; then
        for asset_name in "${CANDIDATE_ASSETS[@]}"; do
          ASSET_URL="$(pick_release_url "$RELEASE_JSON" "$asset_name")"
          if [ -n "$ASSET_URL" ]; then
            step "Downloading $asset_name from GitHub release"
            curl -fsSL "$ASSET_URL" -o "$STAGE_DIR/$asset_name"
            case "$asset_name" in
              *.tar.gz) tar -xzf "$STAGE_DIR/$asset_name" -C "$STAGE_DIR" ;;
            esac
            DOWNLOADED="$STAGE_DIR/$asset_name"
            break
          fi
        done
      fi
    fi
  fi

  FOUND_BIN="$(find "$STAGE_DIR" -maxdepth 3 -type f -name 'mission-control-node*' ! -name '*.tar.gz' ! -name '*.zip' -print -quit 2>/dev/null || true)"
  if [ -n "$FOUND_BIN" ] && [ -f "$FOUND_BIN" ]; then
    cp -f "$FOUND_BIN" "$SERVER_EXE"
    chmod +x "$SERVER_EXE"
    INSTALLED_PAYLOAD=1
  fi
fi

# 3. Source build fallback
if [ "$INSTALLED_PAYLOAD" -eq 0 ]; then
  if ! command -v cargo >/dev/null 2>&1; then
    echo "Rust toolchain (cargo) is required for --from-source builds. Install from https://rustup.rs/." >&2
    exit 1
  fi
  if ! command -v pnpm >/dev/null 2>&1; then
    corepack enable >/dev/null 2>&1 || npm install -g pnpm
  fi
  step "Fetching $BRANCH into $SOURCE_DIR"
  if [ -d "$SOURCE_DIR/.git" ]; then
    git -C "$SOURCE_DIR" fetch origin "$BRANCH"
    git -C "$SOURCE_DIR" checkout "$BRANCH"
    git -C "$SOURCE_DIR" merge --ff-only "origin/$BRANCH"
  else
    git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$SOURCE_DIR"
  fi
  step "Building embedded Mission Control Node binary from source"
  (
    cd "$SOURCE_DIR"
    export EXPO_NO_TYPESCRIPT_SETUP=1
    export MISSION_CONTROL_EMBED_WEB=1
    pnpm install
    pnpm run build:web
    cargo build --release -p mission-control-node
  )
  cp -f "$SOURCE_DIR/target/release/mission-control-node" "$SERVER_EXE"
  chmod +x "$SERVER_EXE"
fi

step "Scanning for local observatory servers (NINA, ASCOM Alpaca, INDI)"
"$SERVER_EXE" setup --port "$PORT" --base-dir "$BASE_DIR"

if [ "$NO_AUTO_START" -eq 0 ]; then
  if [ "$OS_NAME" = "Darwin" ]; then
    step "Registering LaunchAgent com.missioncontrol.node"
    PLIST="$HOME/Library/LaunchAgents/com.missioncontrol.node.plist"
    mkdir -p "$HOME/Library/LaunchAgents"
    cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.missioncontrol.node</string>
  <key>ProgramArguments</key>
  <array>
    <string>$SERVER_EXE</string>
    <string>serve</string>
    <string>--port</string><string>$PORT</string>
    <string>--host</string><string>0.0.0.0</string>
    <string>--base-dir</string><string>$BASE_DIR</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$BASE_DIR/node.log</string>
  <key>StandardErrorPath</key><string>$BASE_DIR/node.log</string>
</dict>
</plist>
EOF
    launchctl bootstrap "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || launchctl load "$PLIST"
  elif command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
    step "Registering systemd user unit mission-control-node.service"
    UNIT_DIR="$HOME/.config/systemd/user"
    mkdir -p "$UNIT_DIR"
    cat > "$UNIT_DIR/mission-control-node.service" <<EOF
[Unit]
Description=Mission Control Observatory Node
After=network.target

[Service]
ExecStart="$SERVER_EXE" serve --port $PORT --host 0.0.0.0 --base-dir "$BASE_DIR"
Restart=on-failure
RestartSec=5
StandardOutput=append:$BASE_DIR/node.log
StandardError=append:$BASE_DIR/node.log

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable --now mission-control-node.service
  else
    echo "No systemd --user or LaunchAgent session detected; start manually with:" >&2
    echo "  $SERVER_EXE serve --port $PORT --base-dir \"$BASE_DIR\"" >&2
  fi

  step "Checking http://127.0.0.1:$PORT/health"
  for _ in $(seq 1 20); do
    if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
      break
    fi
    sleep 0.5
  done
fi

echo ""
echo "Done! Connect links:"
PAIR_ARGS=(pair --port "$PORT" --host 0.0.0.0 --base-dir "$BASE_DIR")
if [ "$OPEN_BROWSER" -eq 1 ]; then
  PAIR_ARGS+=(--open)
fi
"$SERVER_EXE" "${PAIR_ARGS[@]}"
