import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { createAgentService } from "./agents.ts";
import { defaultNodeDir, loadNodeConfig, rotateNodeToken } from "./config.ts";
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

async function resolveDefaultWebDir(): Promise<string | undefined> {
  const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  const candidates = [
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
        "  mission-control-node serve [--port 3790] [--host 0.0.0.0] [--base-dir <dir>] [--web-dir <dir>]",
        "  mission-control-node token [--rotate] [--base-dir <dir>]",
        "  mission-control-node status [--url http://127.0.0.1:3790] [--base-dir <dir>]",
        "  mission-control-node agents [--base-dir <dir>]",
      ].join("\n"),
    );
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

  const config = await loadNodeConfig(baseDir);
  const rig = await createRigService({ baseDir });
  let serverUrl = `http://127.0.0.1:${port === 0 ? 3790 : port}`;
  const agents = createAgentService({
    baseDir,
    getServerUrl: () => serverUrl,
    getToken: async () => (await rig.getConfig()).token,
  });
  const started = await startNodeHttpServer({ rig, agents, port, host, webDir });
  serverUrl = started.url;

  console.log(`Mission Control Node listening on ${started.url} (dir: ${baseDir})`);
  if (webDir) {
    console.log(`Serving web app from: ${webDir}`);
  }
  console.log(`Bearer token: ${config.token}`);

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
