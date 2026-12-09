import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// Packages one of the two binaries: the thin rig node (`--package node`, default) or the
// Discovery server (`--package server`), which embeds the exported web UI.
const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const rootDir = NodePath.resolve(here, "..");
const releaseDir = NodePath.join(rootDir, "dist-release");

const args = process.argv.slice(2);
let pkg = "node";
let useWsl = false;
let skipWeb = false;
let skipBuild = false;
let target = "";
let nameSuffix = "";

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--package" && args[i + 1]) {
    pkg = args[i + 1];
    i += 1;
  } else if (arg.startsWith("--package=")) {
    pkg = arg.slice("--package=".length);
  } else if (arg === "--wsl") {
    useWsl = true;
  } else if (arg === "--skip-web") {
    skipWeb = true;
  } else if (arg === "--skip-build") {
    skipBuild = true;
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

if (pkg !== "node" && pkg !== "server") {
  throw new Error(`--package must be node or server, got: ${pkg}`);
}
const isServer = pkg === "server";
const crate = `discovery-${pkg}`;
const bundleDir = NodePath.join(releaseDir, crate);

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

if (isServer) {
  if (!skipWeb) {
    runStep("pnpm", ["--filter", "@discovery/app", "build:web"], {
      EXPO_NO_TYPESCRIPT_SETUP: "1",
    });
  }
  const webDistDir = NodePath.join(rootDir, "apps", "app", "dist");
  if (!NodeFS.existsSync(NodePath.join(webDistDir, "index.html"))) {
    throw new Error(`Missing exported web app at ${webDistDir}`);
  }
}

const isWindowsTarget = target
  ? target.includes("windows")
  : !useWsl && process.platform === "win32";
const binName = isWindowsTarget ? `${crate}.exe` : crate;
const bundledBinPath = NodePath.join(bundleDir, binName);

console.log(`\n==> Preparing portable bundle at ${bundleDir}`);
NodeFS.rmSync(bundleDir, { recursive: true, force: true });
for (const stale of [`${crate}.zip`, `${crate}.tar.gz`]) {
  NodeFS.rmSync(NodePath.join(releaseDir, stale), { force: true });
}
NodeFS.mkdirSync(bundleDir, { recursive: true });

if (skipBuild) {
  const targetRoot = process.env.CARGO_TARGET_DIR
    ? NodePath.resolve(process.env.CARGO_TARGET_DIR)
    : NodePath.join(rootDir, "target");
  const srcBin = target
    ? NodePath.join(targetRoot, target, "release", binName)
    : NodePath.join(targetRoot, "release", binName);
  if (!NodeFS.existsSync(srcBin)) {
    throw new Error(`--skip-build requested, but prebuilt binary not found at ${srcBin}`);
  }
  NodeFS.copyFileSync(srcBin, bundledBinPath);
} else {
  const buildArgs = [
    NodePath.join(here, "build-rust-node.mjs"),
    "--package",
    pkg,
    "--release",
    "--out",
    bundledBinPath,
  ];
  if (isServer) buildArgs.push("--embed-web");
  if (useWsl) buildArgs.push("--wsl");
  if (target) buildArgs.push("--target", target);

  runStep(process.execPath, buildArgs);
}

if (!NodeFS.existsSync(bundledBinPath)) {
  throw new Error(`Expected built binary at ${bundledBinPath}`);
}
if (process.platform !== "win32") {
  NodeFS.chmodSync(bundledBinPath, 0o755);
}

if (!isServer) {
  for (const script of ["install-node.ps1", "install-node.sh"]) {
    NodeFS.copyFileSync(
      NodePath.join(rootDir, "scripts", script),
      NodePath.join(bundleDir, script),
    );
  }
  if (process.platform !== "win32") {
    NodeFS.chmodSync(NodePath.join(bundleDir, "install-node.sh"), 0o755);
  }
}

const serveArgs = isServer ? "serve --open" : "serve";
NodeFS.writeFileSync(
  NodePath.join(bundleDir, `start-${pkg}.cmd`),
  [
    "@echo off",
    "setlocal",
    `"%~dp0${crate}.exe" ${serveArgs} %*`,
    "if errorlevel 1 (",
    "  pause",
    "  exit /b %errorlevel%",
    ")",
    "",
  ].join("\r\n"),
  "utf8",
);

const startShPath = NodePath.join(bundleDir, `start-${pkg}.sh`);
NodeFS.writeFileSync(
  startShPath,
  [
    "#!/usr/bin/env sh",
    "set -eu",
    'HERE="$(cd "$(dirname "$0")" && pwd)"',
    `exec "$HERE/${crate}" serve "$@"`,
    "",
  ].join("\n"),
  "utf8",
);
if (process.platform !== "win32") {
  NodeFS.chmodSync(startShPath, 0o755);
}

const zipPath = NodePath.join(releaseDir, `${crate}.zip`);
const tarPath = NodePath.join(releaseDir, `${crate}.tar.gz`);
let zipCreated = false;
let tarCreated = false;

if (isWindowsTarget) {
  console.log(`\n==> Creating archive ${zipPath}`);
  if (process.platform === "win32") {
    const psCommand = `Compress-Archive -Path '${bundleDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`;
    zipCreated = tryRun("powershell", ["-NoProfile", "-Command", psCommand]);
  } else {
    zipCreated = tryRun("zip", ["-r", "-q", zipPath, crate], releaseDir);
  }
  if (!zipCreated) {
    throw new Error(`Failed to create ${crate}.zip`);
  }
} else {
  console.log(`\n==> Creating archive ${tarPath}`);
  tarCreated = tryRun("tar", ["-czf", tarPath, "-C", releaseDir, crate]);
  if (!tarCreated) {
    throw new Error(`Failed to create ${crate}.tar.gz`);
  }
}

if (nameSuffix) {
  const suffixedBinName = isWindowsTarget
    ? `${crate}-${nameSuffix}.exe`
    : `${crate}-${nameSuffix}`;
  const suffixedBinPath = NodePath.join(releaseDir, suffixedBinName);
  NodeFS.copyFileSync(bundledBinPath, suffixedBinPath);
  if (!isWindowsTarget && process.platform !== "win32") {
    NodeFS.chmodSync(suffixedBinPath, 0o755);
  }
  if (zipCreated && NodeFS.existsSync(zipPath)) {
    NodeFS.copyFileSync(zipPath, NodePath.join(releaseDir, `${crate}-${nameSuffix}.zip`));
  }
  if (tarCreated && NodeFS.existsSync(tarPath)) {
    NodeFS.copyFileSync(tarPath, NodePath.join(releaseDir, `${crate}-${nameSuffix}.tar.gz`));
  }
}

const formatSize = (bytes) => `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
console.log(`\nPackaged standalone ${crate}:`);
console.log(`  - Folder:  ${bundleDir}`);
console.log(`  - Binary:  ${bundledBinPath} (${formatSize(NodeFS.statSync(bundledBinPath).size)})`);
if (zipCreated && NodeFS.existsSync(zipPath)) {
  console.log(`  - Zip:     ${zipPath} (${formatSize(NodeFS.statSync(zipPath).size)})`);
}
if (tarCreated && NodeFS.existsSync(tarPath)) {
  console.log(`  - Tarball: ${tarPath} (${formatSize(NodeFS.statSync(tarPath).size)})`);
}
