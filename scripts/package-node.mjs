import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const rootDir = NodePath.resolve(here, "..");
const releaseDir = NodePath.join(rootDir, "dist-release");
const bundleDir = NodePath.join(releaseDir, "mission-control-node");

function runStep(command, args, extraEnv = {}) {
  console.log(`\n==> ${command} ${args.join(" ")}`);
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: rootDir,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: { ...process.env, ...extraEnv },
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
  }
}

function tryRun(command, args, cwd = rootDir) {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    shell: false,
  });
  return result.status === 0;
}

runStep("pnpm", ["--filter", "@mission-control/node", "build"]);
runStep("pnpm", ["--filter", "@mission-control/app", "build:web"], {
  EXPO_NO_TYPESCRIPT_SETUP: "1",
});

const nodeEntry = NodePath.join(rootDir, "apps", "node", "dist", "bin.mjs");
const webDistDir = NodePath.join(rootDir, "apps", "app", "dist");
if (!NodeFS.existsSync(nodeEntry)) {
  throw new Error(`Missing built node entrypoint at ${nodeEntry}`);
}
if (!NodeFS.existsSync(NodePath.join(webDistDir, "index.html"))) {
  throw new Error(`Missing exported web app at ${webDistDir}`);
}

console.log(`\n==> Assembling portable bundle at ${bundleDir}`);
NodeFS.rmSync(releaseDir, { recursive: true, force: true });
NodeFS.mkdirSync(NodePath.join(bundleDir, "dist"), { recursive: true });
NodeFS.mkdirSync(NodePath.join(bundleDir, "web"), { recursive: true });

NodeFS.copyFileSync(nodeEntry, NodePath.join(bundleDir, "dist", "bin.mjs"));
NodeFS.cpSync(webDistDir, NodePath.join(bundleDir, "web"), { recursive: true });
NodeFS.copyFileSync(
  NodePath.join(rootDir, "scripts", "install-node.ps1"),
  NodePath.join(bundleDir, "install-node.ps1"),
);
NodeFS.copyFileSync(
  NodePath.join(rootDir, "scripts", "install-node.sh"),
  NodePath.join(bundleDir, "install-node.sh"),
);
NodeFS.chmodSync(NodePath.join(bundleDir, "install-node.sh"), 0o755);

NodeFS.writeFileSync(
  NodePath.join(bundleDir, "start-node.cmd"),
  [
    "@echo off",
    "setlocal",
    "where node >nul 2>nul",
    "if errorlevel 1 (",
    "  echo Node.js 22+ is required. Run install-node.ps1 or install Node.js from https://nodejs.org/",
    "  pause",
    "  exit /b 1",
    ")",
    'node "%~dp0dist\\bin.mjs" serve --open %*',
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
    "if ! command -v node >/dev/null 2>&1; then",
    '  echo "Node.js 22+ is required. Run ./install-node.sh or install Node.js." >&2',
    "  exit 1",
    "fi",
    'exec node "$HERE/dist/bin.mjs" serve "$@"',
    "",
  ].join("\n"),
  "utf8",
);
NodeFS.chmodSync(startShPath, 0o755);

const zipPath = NodePath.join(releaseDir, "mission-control-node.zip");
console.log(`\n==> Creating archive ${zipPath}`);
if (process.platform === "win32") {
  const psCommand = `Compress-Archive -Path '${bundleDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`;
  if (!tryRun("powershell", ["-NoProfile", "-Command", psCommand])) {
    throw new Error("Failed to create mission-control-node.zip with Compress-Archive");
  }
} else {
  if (!tryRun("zip", ["-r", "-q", zipPath, "mission-control-node"], releaseDir)) {
    throw new Error("Failed to create mission-control-node.zip with zip");
  }
}

const tarPath = NodePath.join(releaseDir, "mission-control-node.tar.gz");
const tarCreated = tryRun("tar", ["-czf", tarPath, "-C", releaseDir, "mission-control-node"]);

const formatSize = (bytes) => `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
console.log("\nPackaged portable Mission Control Node:");
console.log(`  - Folder:  ${bundleDir}`);
console.log(`  - Zip:     ${zipPath} (${formatSize(NodeFS.statSync(zipPath).size)})`);
if (tarCreated && NodeFS.existsSync(tarPath)) {
  console.log(`  - Tarball: ${tarPath} (${formatSize(NodeFS.statSync(tarPath).size)})`);
}
