import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const rootDir = NodePath.resolve(here, "..");
const releaseDir = NodePath.join(rootDir, "dist-release");
const bundleDir = NodePath.join(releaseDir, "mission-control-node");

const args = process.argv.slice(2);
let useWsl = false;
let skipWeb = false;
let target = "";
let nameSuffix = "";

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--wsl") {
    useWsl = true;
  } else if (arg === "--skip-web") {
    skipWeb = true;
  } else if (arg === "--target" && args[i + 1]) {
    target = args[i + 1];
    i += 1;
  } else if (arg.startsWith("--target=")) {
    target = arg.slice("--target=".length);
  } else if (arg === "--name-suffix" && args[i + 1]) {
    nameSuffix = args[i + 1];
    i += 1;
  } else if (arg.startsWith("--name-suffix=")) {
    nameSuffix = arg.slice("--name-suffix=".length);
  } else {
    throw new Error(`Unknown option: ${arg}`);
  }
}

function runStep(command, stepArgs, extraEnv = {}) {
  console.log(`\n==> ${command} ${stepArgs.join(" ")}`);
  const result = NodeChildProcess.spawnSync(command, stepArgs, {
    cwd: rootDir,
    stdio: "inherit",
    shell: process.platform === "win32" && command === "pnpm",
    env: { ...process.env, ...extraEnv },
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${command} ${stepArgs.join(" ")} failed with exit code ${result.status}`);
  }
}

function tryRun(command, cmdArgs, cwd = rootDir) {
  const result = NodeChildProcess.spawnSync(command, cmdArgs, {
    cwd,
    stdio: "inherit",
    shell: false,
  });
  return result.status === 0;
}

if (!skipWeb) {
  runStep("pnpm", ["--filter", "@mission-control/app", "build:web"], {
    EXPO_NO_TYPESCRIPT_SETUP: "1",
  });
}

const webDistDir = NodePath.join(rootDir, "apps", "app", "dist");
if (!NodeFS.existsSync(NodePath.join(webDistDir, "index.html"))) {
  throw new Error(`Missing exported web app at ${webDistDir}`);
}

const isWindowsTarget = target
  ? target.includes("windows")
  : !useWsl && process.platform === "win32";
const binName = isWindowsTarget ? "mission-control-node.exe" : "mission-control-node";
const bundledBinPath = NodePath.join(bundleDir, binName);

console.log(`\n==> Preparing portable bundle at ${bundleDir}`);
NodeFS.rmSync(releaseDir, { recursive: true, force: true });
NodeFS.mkdirSync(bundleDir, { recursive: true });

const buildArgs = [
  NodePath.join(here, "build-rust-node.mjs"),
  "--release",
  "--embed-web",
  "--out",
  bundledBinPath,
];
if (useWsl) buildArgs.push("--wsl");
if (target) buildArgs.push("--target", target);

runStep(process.execPath, buildArgs);

if (!NodeFS.existsSync(bundledBinPath)) {
  throw new Error(`Expected built binary at ${bundledBinPath}`);
}

NodeFS.copyFileSync(
  NodePath.join(rootDir, "scripts", "install-node.ps1"),
  NodePath.join(bundleDir, "install-node.ps1"),
);
NodeFS.copyFileSync(
  NodePath.join(rootDir, "scripts", "install-node.sh"),
  NodePath.join(bundleDir, "install-node.sh"),
);
if (process.platform !== "win32") {
  NodeFS.chmodSync(NodePath.join(bundleDir, "install-node.sh"), 0o755);
  NodeFS.chmodSync(bundledBinPath, 0o755);
}

NodeFS.writeFileSync(
  NodePath.join(bundleDir, "start-node.cmd"),
  [
    "@echo off",
    "setlocal",
    '"%~dp0mission-control-node.exe" serve --open %*',
    "if errorlevel 1 (",
    "  pause",
    "  exit /b %errorlevel%",
    ")",
    "",
  ].join("\r\n"),
  "utf8",
);

const startShPath = NodePath.join(bundleDir, "start-node.sh");
NodeFS.writeFileSync(
  startShPath,
  [
    "#!/usr/bin/env sh",
    "set -eu",
    'HERE="$(cd "$(dirname "$0")" && pwd)"',
    'exec "$HERE/mission-control-node" serve "$@"',
    "",
  ].join("\n"),
  "utf8",
);
if (process.platform !== "win32") {
  NodeFS.chmodSync(startShPath, 0o755);
}

const zipPath = NodePath.join(releaseDir, "mission-control-node.zip");
console.log(`\n==> Creating archive ${zipPath}`);
let zipCreated = false;
if (process.platform === "win32") {
  const psCommand = `Compress-Archive -Path '${bundleDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`;
  zipCreated = tryRun("powershell", ["-NoProfile", "-Command", psCommand]);
  if (!zipCreated) {
    throw new Error("Failed to create mission-control-node.zip with Compress-Archive");
  }
} else {
  zipCreated = tryRun("zip", ["-r", "-q", zipPath, "mission-control-node"], releaseDir);
}

const tarPath = NodePath.join(releaseDir, "mission-control-node.tar.gz");
const tarCreated = tryRun("tar", ["-czf", tarPath, "-C", releaseDir, "mission-control-node"]);

if (!zipCreated && !tarCreated) {
  throw new Error("Failed to create both zip and tar.gz release archives.");
}

if (nameSuffix) {
  const suffixedBinName = isWindowsTarget
    ? `mission-control-node-${nameSuffix}.exe`
    : `mission-control-node-${nameSuffix}`;
  const suffixedBinPath = NodePath.join(releaseDir, suffixedBinName);
  NodeFS.copyFileSync(bundledBinPath, suffixedBinPath);
  if (!isWindowsTarget && process.platform !== "win32") {
    NodeFS.chmodSync(suffixedBinPath, 0o755);
  }
  if (zipCreated && NodeFS.existsSync(zipPath)) {
    NodeFS.copyFileSync(
      zipPath,
      NodePath.join(releaseDir, `mission-control-node-${nameSuffix}.zip`),
    );
  }
  if (tarCreated && NodeFS.existsSync(tarPath)) {
    NodeFS.copyFileSync(
      tarPath,
      NodePath.join(releaseDir, `mission-control-node-${nameSuffix}.tar.gz`),
    );
  }
}

const formatSize = (bytes) => `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
console.log("\nPackaged standalone Mission Control Node:");
console.log(`  - Folder:  ${bundleDir}`);
console.log(`  - Binary:  ${bundledBinPath} (${formatSize(NodeFS.statSync(bundledBinPath).size)})`);
if (zipCreated && NodeFS.existsSync(zipPath)) {
  console.log(`  - Zip:     ${zipPath} (${formatSize(NodeFS.statSync(zipPath).size)})`);
}
if (tarCreated && NodeFS.existsSync(tarPath)) {
  console.log(`  - Tarball: ${tarPath} (${formatSize(NodeFS.statSync(tarPath).size)})`);
}
