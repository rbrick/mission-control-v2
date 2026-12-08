import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { ObservatoryDiscoveryReport } from "@mission-control/protocol/observatory";
import type { RigConfig } from "@mission-control/protocol/settings";

import { createAgentService } from "./agents.ts";
import {
  configFilePath,
  defaultNodeDir,
  loadNodeConfig,
  rotateNodeToken,
} from "./config.ts";
import { buildConnectUrls, discoverLocalObservatories } from "./discovery.ts";
import { createRigService } from "./rigService.ts";
import { startNodeHttpServer } from "./server.ts";

function parseArgs(argv: ReadonlyArray<string>): {
  readonly command: string;
  readonly flags: ReadonlyMap<string, string | boolean>;
} {
  const [command = "serve", ...rest] = argv;
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (!token.startsWith("--")) continue;
    const eq = token.indexOf("=");
    if (eq !== -1) {
      flags.set(token.slice(2, eq), token.slice(eq + 1));
      continue;
    }
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }
  return { command, flags };
}

function stringFlag(flags: ReadonlyMap<string, string | boolean>, key: string): string | undefined {
  const val = flags.get(key);
  return typeof val === "string" && val.trim() !== "" ? val.trim() : undefined;
}

function openUrlInBrowser(url: string): void {
  try {
    if (process.platform === "win32") {
      const child = NodeChildProcess.spawn("cmd.exe", ["/c", "start", "", url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        shell: false,
      });
      child.once("error", () => {});
      child.unref();
      return;
    }
    const cmd = process.platform === "darwin" ? "open" : "xdg-open";
    const child = NodeChildProcess.spawn(cmd, [url], {
      detached: true,
      stdio: "ignore",
      shell: false,
    });
    child.once("error", () => {});
    child.unref();
  } catch {
    // Ignore errors when headless or no desktop browser is registered.
  }
}

async function readExistingRigsReadOnly(baseDir: string): Promise<ReadonlyArray<RigConfig>> {
  try {
    const raw = await NodeFSP.readFile(configFilePath(baseDir), "utf8");
    const parsed = JSON.parse(raw) as { observatory?: { rigs?: unknown } };
    return Array.isArray(parsed.observatory?.rigs)
      ? (parsed.observatory.rigs as RigConfig[])
      : [];
  } catch {
    return [];
  }
}

function formatRigSummary(rig: RigConfig): string {
  switch (rig.provider) {
    case "nina":
      return `${rig.name} [NINA ${rig.host}:${rig.port}${rig.profileId ? `, profile ${rig.profileId}` : ""}]`;
    case "ascom":
      return `${rig.name} [ASCOM ${rig.baseUrl}]`;
    case "indi":
      return `${rig.name} [INDI ${rig.host}:${rig.port}]`;
  }
}

function printDiscoveryHuman(report: ObservatoryDiscoveryReport): void {
  console.log("Local observatory discovery:");
  if (report.nina.executables.length > 0) {
    console.log(`  NINA executable(s): ${report.nina.executables.join(", ")}`);
    console.log(
      `  NINA Advanced API plugin: ${report.nina.pluginInstalled ? "detected" : "not detected"}`,
    );
    if (report.nina.profiles.length > 0) {
      console.log(
        `  NINA profiles: ${report.nina.profiles.map((p) => `${p.name} (${p.id})`).join(", ")}`,
      );
    }
  }
  if (report.rigs.length === 0) {
    console.log("  Discovered rigs: none");
  } else {
    console.log("  Discovered rigs:");
    for (const item of report.rigs) {
      const configuredTag = item.alreadyConfigured ? " [already configured]" : "";
      console.log(
        `    - ${item.rig.name} (${item.rig.provider.toUpperCase()}, ${item.status})${configuredTag}: ${item.detail}`,
      );
    }
  }
  for (const warning of report.warnings) {
    console.log(`  Warning: ${warning}`);
  }
}

function printConnectUrls(urls: ReturnType<typeof buildConnectUrls>, token: string): void {
  console.log(`One-click Web App URL: ${urls.localUrl}`);
  for (const remote of urls.remoteUrls) {
    console.log(`${remote.label} Connect URL:   ${remote.url}`);
  }
  console.log(`Bearer token:          ${token}`);
}

async function resolveDefaultWebDir(): Promise<string | undefined> {
  const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  const candidates = [
    NodePath.resolve(here, "../web"),
    NodePath.resolve(here, "../../app/dist"),
    NodePath.resolve(here, "../app/dist"),
  ];
  for (const candidate of candidates) {
    try {
      const stat = await NodeFSP.stat(NodePath.join(candidate, "index.html"));
      if (stat.isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const baseDir = stringFlag(flags, "base-dir") ?? defaultNodeDir();

  if (flags.get("help") === true || command === "--help" || command === "-h") {
    console.log(
      [
        "Usage:",
        "  mission-control-node serve [--port 3790] [--host 0.0.0.0] [--base-dir <dir>] [--web-dir <dir>] [--no-auto-detect] [--open]",
        "  mission-control-node setup [--force] [--json] [--port 3790] [--base-dir <dir>]",
        "  mission-control-node discover [--json] [--base-dir <dir>]",
        "  mission-control-node pair [--port 3790] [--host 0.0.0.0] [--open] [--base-dir <dir>]",
        "  mission-control-node token [--rotate] [--base-dir <dir>]",
        "  mission-control-node status [--url http://127.0.0.1:3790] [--base-dir <dir>]",
        "  mission-control-node agents [--base-dir <dir>]",
      ].join("\n"),
    );
    return;
  }

  if (command === "discover") {
    const existingRigs = await readExistingRigsReadOnly(baseDir);
    const report = await discoverLocalObservatories({ existingRigs });
    if (flags.get("json") === true) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printDiscoveryHuman(report);
    }
    return;
  }

  if (command === "setup") {
    const force = flags.get("force") === true;
    const rawPort = stringFlag(flags, "port") ?? process.env["MISSION_CONTROL_PORT"] ?? "3790";
    const port = Number(rawPort) || 3790;
    const host = stringFlag(flags, "host") ?? process.env["MISSION_CONTROL_HOST"] ?? "0.0.0.0";
    const rig = await createRigService({ baseDir });
    try {
      const result = await rig.autoSetup({ replace: force });
      const config = await rig.getConfig();
      const urls = buildConnectUrls({ port, host, token: config.token });
      if (flags.get("json") === true) {
        console.log(JSON.stringify({ ...result, urls }, null, 2));
        return;
      }
      printDiscoveryHuman(result.discovery);
      console.log("");
      if (result.added.length > 0) {
        console.log(`Added ${result.added.length} rig(s):`);
        for (const addedRig of result.added) {
          console.log(`  + ${formatRigSummary(addedRig)}`);
        }
      } else {
        console.log(
          `Configured rigs (${result.observatory.rigs.length}): ${
            result.observatory.rigs.map(formatRigSummary).join("; ") || "none"
          }`,
        );
      }
      console.log("");
      printConnectUrls(urls, config.token);
    } finally {
      await rig.dispose();
    }
    return;
  }

  if (command === "pair") {
    const rawPort = stringFlag(flags, "port") ?? process.env["MISSION_CONTROL_PORT"] ?? "3790";
    const port = Number(rawPort) || 3790;
    const host = stringFlag(flags, "host") ?? process.env["MISSION_CONTROL_HOST"] ?? "0.0.0.0";
    const config = await loadNodeConfig(baseDir);
    const urls = buildConnectUrls({ port, host, token: config.token });
    printConnectUrls(urls, config.token);
    if (flags.get("open") === true) {
      openUrlInBrowser(urls.localUrl);
    }
    return;
  }

  if (command === "token") {
    const rotate = flags.get("rotate") === true;
    const config = rotate ? await rotateNodeToken(baseDir) : await loadNodeConfig(baseDir);
    console.log(config.token);
    return;
  }

  if (command === "agents") {
    const agents = createAgentService({
      baseDir,
      getServerUrl: () => "http://127.0.0.1:3790",
      getToken: async () => (await loadNodeConfig(baseDir)).token,
    });
    const providers = await agents.listProviders();
    console.log(JSON.stringify(providers, null, 2));
    agents.dispose();
    return;
  }

  if (command === "status") {
    const config = await loadNodeConfig(baseDir);
    const port =
      Number(stringFlag(flags, "port") ?? process.env["MISSION_CONTROL_PORT"] ?? "3790") || 3790;
    const url = (stringFlag(flags, "url") ?? `http://127.0.0.1:${port}`).replace(/\/+$/, "");
    const response = await fetch(`${url}/api/observatory/status`, {
      headers: { authorization: `Bearer ${config.token}` },
    });
    const text = await response.text();
    if (!response.ok) {
      console.error(`HTTP ${response.status}: ${text}`);
      process.exitCode = 1;
      return;
    }
    console.log(text);
    return;
  }

  if (command !== "serve") {
    console.error(`Unknown command: ${command}`);
    process.exitCode = 1;
    return;
  }

  const rawPort = stringFlag(flags, "port") ?? process.env["MISSION_CONTROL_PORT"] ?? "3790";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Invalid port: ${rawPort}`);
    process.exitCode = 1;
    return;
  }
  const host = stringFlag(flags, "host") ?? process.env["MISSION_CONTROL_HOST"] ?? "0.0.0.0";
  const explicitWebDir = stringFlag(flags, "web-dir") ?? process.env["MISSION_CONTROL_WEB_DIR"];
  const webDir = explicitWebDir ? NodePath.resolve(explicitWebDir) : await resolveDefaultWebDir();

  let config = await loadNodeConfig(baseDir);
  const rig = await createRigService({ baseDir });
  let firstBootWarnings: string[] = [];
  let firstBootAdded: RigConfig[] = [];
  if (config.observatory.rigs.length === 0 && flags.get("no-auto-detect") !== true) {
    try {
      const auto = await rig.autoSetup();
      firstBootAdded = [...auto.added];
      firstBootWarnings = [...auto.discovery.warnings];
      config = await rig.getConfig();
    } catch {
      // Never block server startup if local discovery throws unexpectedly.
    }
  }

  let serverUrl = `http://127.0.0.1:${port === 0 ? 3790 : port}`;
  const agents = createAgentService({
    baseDir,
    getServerUrl: () => serverUrl,
    getToken: async () => (await rig.getConfig()).token,
  });
  const started = await startNodeHttpServer({ rig, agents, port, host, webDir });
  serverUrl = started.url;
  const urls = buildConnectUrls({ port: started.port, host, token: config.token });

  console.log(`Mission Control Node listening on ${started.url} (dir: ${baseDir})`);
  if (webDir) {
    console.log(`Serving web app from:  ${webDir}`);
  }
  printConnectUrls(urls, config.token);
  if (firstBootAdded.length > 0) {
    console.log(
      `Auto-configured rigs:  ${firstBootAdded.map(formatRigSummary).join("; ")}`,
    );
  } else if (config.observatory.rigs.length > 0) {
    console.log(
      `Configured rigs:       ${config.observatory.rigs.map(formatRigSummary).join("; ")}`,
    );
  } else {
    console.log(
      "Configured rigs:       none (open Web UI -> Providers or run 'mission-control-node setup')",
    );
  }
  for (const warning of firstBootWarnings) {
    console.log(`Warning: ${warning}`);
  }
  if (flags.get("open") === true) {
    openUrlInBrowser(urls.localUrl);
  }

  const shutdown = () => {
    void (async () => {
      agents.dispose();
      await started.close();
      await rig.dispose();
      process.exit(0);
    })();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
