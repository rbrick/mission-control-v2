import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const rootDir = NodePath.resolve(here, "..");

function toWslPath(winPath) {
  const normalized = NodePath.resolve(winPath).replace(/\\/g, "/");
  const match = normalized.match(/^([A-Za-z]):\/(.*)$/);
  if (match) {
    return `/mnt/${match[1].toLowerCase()}/${match[2]}`;
  }
  return normalized;
}

function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

function hasNativeCargo() {
  try {
    const res = NodeChildProcess.spawnSync("cargo", ["--version"], {
      stdio: "ignore",
      shell: false,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

const rawArgs = process.argv.slice(2);
const dashDashIdx = rawArgs.indexOf("--");
const flagArgs = dashDashIdx === -1 ? rawArgs : rawArgs.slice(0, dashDashIdx);
const passThroughArgs = dashDashIdx === -1 ? [] : rawArgs.slice(dashDashIdx + 1);

let pkg = "node";
let release = false;
let embedWeb = false;
let runTests = false;
let checkWindows = false;
let runBinary = false;
let forceWsl = false;
let target = "";
let outPath = "";
let webDist = NodePath.join(rootDir, "apps", "app", "dist");

for (let i = 0; i < flagArgs.length; i += 1) {
  const flag = flagArgs[i];
  if (flag === "--package" && flagArgs[i + 1]) {
    pkg = flagArgs[i + 1];
    i += 1;
  } else if (flag.startsWith("--package=")) {
    pkg = flag.slice("--package=".length);
  } else if (flag === "--release") {
    release = true;
  } else if (flag === "--embed-web") {
    embedWeb = true;
  } else if (flag === "--test") {
    runTests = true;
  } else if (flag === "--check-windows") {
    checkWindows = true;
  } else if (flag === "--run") {
    runBinary = true;
  } else if (flag === "--wsl") {
    forceWsl = true;
  } else if (flag === "--target" && flagArgs[i + 1]) {
    target = flagArgs[i + 1];
    i += 1;
  } else if (flag.startsWith("--target=")) {
    target = flag.slice("--target=".length);
  } else if (flag === "--out" && flagArgs[i + 1]) {
    outPath = flagArgs[i + 1];
    i += 1;
  } else if (flag.startsWith("--out=")) {
    outPath = flag.slice("--out=".length);
  } else if (flag === "--web-dist" && flagArgs[i + 1]) {
    webDist = NodePath.resolve(rootDir, flagArgs[i + 1]);
    i += 1;
  } else if (flag.startsWith("--web-dist=")) {
    webDist = NodePath.resolve(rootDir, flag.slice("--web-dist=".length));
  } else {
    throw new Error(`Unknown flag: ${flag}`);
  }
}

if (pkg !== "node" && pkg !== "server") {
  throw new Error(`--package must be node or server, got: ${pkg}`);
}
if (embedWeb && pkg !== "server") {
  throw new Error("--embed-web only applies to --package server (the node has no web UI).");
}
const crate = `mission-control-${pkg}`;

if (embedWeb && !NodeFS.existsSync(NodePath.join(webDist, "index.html"))) {
  throw new Error(
    `--embed-web requires built web UI at ${webDist} (run 'pnpm run build:web' first).`,
  );
}

const useWsl = forceWsl || (process.platform === "win32" && !hasNativeCargo());
const isWindowsArtifact = target
  ? target.includes("windows")
  : !useWsl && process.platform === "win32";
const binName = isWindowsArtifact ? `${crate}.exe` : crate;
const profileDir = release ? "release" : "debug";

if (useWsl) {
  const wslRepo = toWslPath(rootDir);
  const wslWebDist = toWslPath(webDist);
  const lines = [
    "set -euo pipefail",
    'export PATH="$HOME/.cargo/bin:$PATH"',
    'export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/mission-control-target}"',
    `cd ${shellQuote(wslRepo)}`,
  ];

  if (embedWeb) {
    lines.push("export MISSION_CONTROL_EMBED_WEB=1");
    lines.push(`export MISSION_CONTROL_WEB_DIST=${shellQuote(wslWebDist)}`);
  }

  if (checkWindows) {
    lines.push("cargo check --workspace --all-targets --target x86_64-pc-windows-msvc");
  } else if (runTests) {
    const extra = passThroughArgs.map(shellQuote).join(" ");
    lines.push(`cargo test --workspace${extra ? ` ${extra}` : ""}`);
  } else if (runBinary) {
    const relFlag = release ? " --release" : "";
    const extra = passThroughArgs.map(shellQuote).join(" ");
    lines.push(`cargo run -p ${crate}${relFlag} -- ${extra}`);
  } else {
    const relFlag = release ? " --release" : "";
    const targetFlag = target ? ` --target ${shellQuote(target)}` : "";
    lines.push(`cargo build -p ${crate}${relFlag}${targetFlag}`);
    if (outPath) {
      const resolvedOut = toWslPath(NodePath.resolve(rootDir, outPath));
      const relBin = target ? `${target}/${profileDir}/${binName}` : `${profileDir}/${binName}`;
      lines.push(`SRC_BIN="$CARGO_TARGET_DIR/${relBin}"`);
      lines.push(`OUT_BIN=${shellQuote(resolvedOut)}`);
      lines.push('mkdir -p "$(dirname "$OUT_BIN")"');
      lines.push('cp -f "$SRC_BIN" "$OUT_BIN"');
      if (!isWindowsArtifact) {
        lines.push('chmod +x "$OUT_BIN" || true');
      }
    }
  }

  const script = `${lines.join("\n")}\n`;
  const res = NodeChildProcess.spawnSync("wsl", ["-d", "Ubuntu-24.04", "--", "bash", "-s"], {
    cwd: rootDir,
    input: script,
    stdio: ["pipe", "inherit", "inherit"],
    shell: false,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
} else {
  const env = { ...process.env };
  if (embedWeb) {
    env.MISSION_CONTROL_EMBED_WEB = "1";
    env.MISSION_CONTROL_WEB_DIST = webDist;
  }

  const runCargo = (cargoArgs) => {
    const res = NodeChildProcess.spawnSync("cargo", cargoArgs, {
      cwd: rootDir,
      env,
      stdio: "inherit",
      shell: false,
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      process.exit(res.status ?? 1);
    }
  };

  if (checkWindows) {
    runCargo(["check", "--workspace", "--all-targets", "--target", "x86_64-pc-windows-msvc"]);
  } else if (runTests) {
    runCargo(["test", "--workspace", ...passThroughArgs]);
  } else if (runBinary) {
    const args = ["run", "-p", crate];
    if (release) args.push("--release");
    args.push("--", ...passThroughArgs);
    runCargo(args);
  } else {
    const args = ["build", "-p", crate];
    if (release) args.push("--release");
    if (target) args.push("--target", target);
    runCargo(args);

    if (outPath) {
      const targetRoot = env.CARGO_TARGET_DIR
        ? NodePath.resolve(env.CARGO_TARGET_DIR)
        : NodePath.join(rootDir, "target");
      const srcBin = target
        ? NodePath.join(targetRoot, target, profileDir, binName)
        : NodePath.join(targetRoot, profileDir, binName);
      const destBin = NodePath.resolve(rootDir, outPath);
      NodeFS.mkdirSync(NodePath.dirname(destBin), { recursive: true });
      NodeFS.copyFileSync(srcBin, destBin);
      if (!isWindowsArtifact && process.platform !== "win32") {
        NodeFS.chmodSync(destBin, 0o755);
      }
    }
  }
}
