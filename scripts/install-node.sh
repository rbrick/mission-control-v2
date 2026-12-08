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
DIST_DIR="$INSTALL_DIR/dist"
WEB_DIR="$INSTALL_DIR/web"
SOURCE_DIR="$INSTALL_DIR/src"
SERVER_ENTRY="$DIST_DIR/bin.mjs"
BIN_DIR="$HOME/.local/bin"
SHIM_PATH="$BIN_DIR/mission-control-node"
OS_NAME="$(uname -s)"

step() {
  printf "\n==> %s\n" "$1"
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
  rm -f "$SHIM_PATH"
  rm -rf "$INSTALL_DIR"
  if [ "$PURGE_DATA" -eq 1 ]; then
    rm -rf "$BASE_DIR"
  fi
  echo "Mission Control Node uninstalled."
  exit 0
fi

step "Preparing installation directory $INSTALL_DIR"
mkdir -p "$DIST_DIR" "$WEB_DIR" "$BASE_DIR" "$BIN_DIR"
stop_service

if ! command -v node >/dev/null 2>&1 && ! command -v vp >/dev/null 2>&1; then
  step "Installing Vite+ (provides Node 22+)"
  curl -fsSL https://vite.plus | sh
  export PATH="$HOME/.vite-plus/bin:$PATH"
fi

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ] && [ -x "$HOME/.vite-plus/bin/node" ]; then
  NODE_BIN="$HOME/.vite-plus/bin/node"
fi
if [ -z "$NODE_BIN" ]; then
  echo "Node.js 22+ is required. Install Node.js and re-run." >&2
  exit 1
fi

INSTALLED_PAYLOAD=0

# 1. Local prebuilt bundle or local built repo
if [ "$FROM_SOURCE" -eq 0 ] && [ -z "$RELEASE_URL" ]; then
  REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
  if [ -f "$SCRIPT_DIR/dist/bin.mjs" ] && [ -f "$SCRIPT_DIR/web/index.html" ]; then
    step "Installing from local portable bundle ($SCRIPT_DIR)"
    cp -f "$SCRIPT_DIR/dist/bin.mjs" "$SERVER_ENTRY"
    rm -rf "$WEB_DIR" && mkdir -p "$WEB_DIR"
    cp -R "$SCRIPT_DIR/web/." "$WEB_DIR/"
    INSTALLED_PAYLOAD=1
  elif [ -f "$REPO_ROOT/apps/node/dist/bin.mjs" ] && [ -f "$REPO_ROOT/apps/app/dist/index.html" ]; then
    step "Installing from local built workspace ($REPO_ROOT)"
    cp -f "$REPO_ROOT/apps/node/dist/bin.mjs" "$SERVER_ENTRY"
    rm -rf "$WEB_DIR" && mkdir -p "$WEB_DIR"
    cp -R "$REPO_ROOT/apps/app/dist/." "$WEB_DIR/"
    INSTALLED_PAYLOAD=1
  fi
fi

# 2. Release tarball download (--release-url, gh release download, or GitHub Releases API)
if [ "$INSTALLED_PAYLOAD" -eq 0 ] && [ "$FROM_SOURCE" -eq 0 ]; then
  STAGE_DIR="$(mktemp -d)"
  cleanup_stage() { rm -rf "$STAGE_DIR"; }
  trap cleanup_stage EXIT

  ARCHIVE_PATH=""
  if [ -n "$RELEASE_URL" ]; then
    step "Downloading release archive from $RELEASE_URL"
    case "$RELEASE_URL" in
      *.zip)
        ARCHIVE_PATH="$STAGE_DIR/release.zip"
        curl -fsSL "$RELEASE_URL" -o "$ARCHIVE_PATH"
        unzip -q "$ARCHIVE_PATH" -d "$STAGE_DIR"
        ;;
      *)
        ARCHIVE_PATH="$STAGE_DIR/release.tar.gz"
        curl -fsSL "$RELEASE_URL" -o "$ARCHIVE_PATH"
        tar -xzf "$ARCHIVE_PATH" -C "$STAGE_DIR"
        ;;
    esac
  else
    REPO_SLUG="$(printf '%s' "$REPO_URL" | sed -nE 's#.*github\.com[:/]([^/]+/[^/.]+)(\.git)?$#\1#p')"
    if [ -n "$REPO_SLUG" ] && command -v gh >/dev/null 2>&1; then
      step "Checking latest GitHub release via gh CLI ($REPO_SLUG)"
      if gh release download -R "$REPO_SLUG" -p "mission-control-node.tar.gz" -D "$STAGE_DIR" >/dev/null 2>&1; then
        tar -xzf "$STAGE_DIR/mission-control-node.tar.gz" -C "$STAGE_DIR"
      fi
    fi
    if [ ! -f "$(find "$STAGE_DIR" -name 'bin.mjs' -print -quit 2>/dev/null || true)" ] && [ -n "$REPO_SLUG" ]; then
      TAR_URL="$(curl -fsSL "https://api.github.com/repos/$REPO_SLUG/releases/latest" 2>/dev/null \
        | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{const r=JSON.parse(s);const a=(r.assets||[]).find(x=>x.name==="mission-control-node.tar.gz");if(a)console.log(a.browser_download_url);}catch{}})' || true)"
      if [ -n "$TAR_URL" ]; then
        step "Downloading mission-control-node.tar.gz from GitHub release"
        curl -fsSL "$TAR_URL" -o "$STAGE_DIR/release.tar.gz"
        tar -xzf "$STAGE_DIR/release.tar.gz" -C "$STAGE_DIR"
      fi
    fi
  fi

  FOUND_ENTRY="$(find "$STAGE_DIR" -name 'bin.mjs' -print -quit 2>/dev/null || true)"
  if [ -n "$FOUND_ENTRY" ]; then
    FOUND_DIST="$(dirname "$FOUND_ENTRY")"
    FOUND_PARENT="$(dirname "$FOUND_DIST")"
    if [ -f "$FOUND_PARENT/web/index.html" ]; then
      cp -f "$FOUND_ENTRY" "$SERVER_ENTRY"
      rm -rf "$WEB_DIR" && mkdir -p "$WEB_DIR"
      cp -R "$FOUND_PARENT/web/." "$WEB_DIR/"
      INSTALLED_PAYLOAD=1
    fi
  fi
fi

# 3. Source build fallback
if [ "$INSTALLED_PAYLOAD" -eq 0 ]; then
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
  step "Installing dependencies and building Mission Control Node + Web"
  (
    cd "$SOURCE_DIR"
    export EXPO_NO_TYPESCRIPT_SETUP=1
    pnpm install
    pnpm run build:node
    pnpm run build:web
  )
  cp -f "$SOURCE_DIR/apps/node/dist/bin.mjs" "$SERVER_ENTRY"
  rm -rf "$WEB_DIR" && mkdir -p "$WEB_DIR"
  cp -R "$SOURCE_DIR/apps/app/dist/." "$WEB_DIR/"
fi

step "Installing CLI shim at $SHIM_PATH"
cat > "$SHIM_PATH" <<EOF
#!/usr/bin/env sh
exec "$NODE_BIN" "$SERVER_ENTRY" "\$@"
EOF
chmod +x "$SHIM_PATH"

step "Scanning for local observatory servers (NINA, ASCOM Alpaca, INDI)"
"$NODE_BIN" "$SERVER_ENTRY" setup --port "$PORT" --base-dir "$BASE_DIR"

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
    <string>$NODE_BIN</string>
    <string>$SERVER_ENTRY</string>
    <string>serve</string>
    <string>--port</string><string>$PORT</string>
    <string>--host</string><string>0.0.0.0</string>
    <string>--base-dir</string><string>$BASE_DIR</string>
    <string>--web-dir</string><string>$WEB_DIR</string>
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
ExecStart="$NODE_BIN" "$SERVER_ENTRY" serve --port $PORT --host 0.0.0.0 --base-dir "$BASE_DIR" --web-dir "$WEB_DIR"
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
    echo "  $SHIM_PATH serve --port $PORT --base-dir \"$BASE_DIR\" --web-dir \"$WEB_DIR\"" >&2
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
"$NODE_BIN" "$SERVER_ENTRY" "${PAIR_ARGS[@]}"
