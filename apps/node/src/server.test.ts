import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";
import WebSocket from "ws";

import { createAgentService, type AgentProcessHandle } from "./agents.ts";
import { loadNodeConfig } from "./config.ts";
import { createRigService } from "./rigService.ts";
import { startNodeHttpServer } from "./server.ts";

interface MockNinaRig {
  readonly port: number;
  readonly commands: string[];
  readonly close: () => Promise<void>;
  setSafe: (safe: boolean) => void;
}

async function startMockNina(name: string, filters: string[] = ["L", "Ha"]): Promise<MockNinaRig> {
  const commands: string[] = [];
  let safe = true;

  const server = NodeHttp.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const route = url.pathname.replace(/^\/v2\/api/, "");
    const send = (response: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ Response: response, Success: true }));
    };

    if (route === "/version") return send("3.1.2.0");
    if (route === "/equipment/mount/info") {
      return send({
        Connected: true,
        Name: `${name} Mount`,
        RightAscension: 5.5,
        Declination: -5.4,
        Altitude: 48,
        Azimuth: 185,
        SiteLatitude: 33.4,
        SiteLongitude: -112.1,
        SiteElevation: 350,
        SideOfPier: "pierEast",
        AtPark: false,
        TrackingEnabled: true,
        Slewing: false,
      });
    }
    if (route === "/equipment/camera/info") {
      return send({
        Connected: true,
        Name: `${name} Cam`,
        XSize: 4000,
        YSize: 3000,
        PixelSize: 3.76,
        Temperature: -10,
        TargetTemp: -10,
        CoolerOn: true,
        CanSetTemperature: true,
        IsExposing: false,
      });
    }
    if (route === "/equipment/filterwheel/info") {
      return send({
        Connected: true,
        Name: "FilterWheel",
        SelectedFilter: { Name: filters[0], Id: 0 },
        AvailableFilters: filters.map((filter, id) => ({ Name: filter, Id: id })),
      });
    }
    if (route === "/equipment/safetymonitor/info") {
      return send({ Connected: true, Name: "Safety", IsSafe: safe });
    }
    if (route === "/profile/show") {
      return send({ TelescopeSettings: { FocalLength: 400 } });
    }
    if (route === "/image-history") return send([]);
    if (route === "/sequence/json") {
      return send([{ Name: "Targets", Status: "CREATED", Items: [{ Name: "M42", Items: [] }] }]);
    }
    if (route === "/sequence/state") return send({ state: "CREATED" });
    if (route === "/equipment/mount/park") {
      commands.push(`${name}:park`);
      return send("Parked");
    }
    if (route === "/sequence/start") {
      commands.push(`${name}:start`);
      return send(true);
    }
    if (route === "/sequence/load") {
      commands.push(`${name}:load`);
      return send(true);
    }
    if (route.startsWith("/equipment/")) {
      return send({ Connected: false });
    }
    return send(true);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as NodeNet.AddressInfo;
  return {
    port: addr.port,
    commands,
    setSafe: (value) => {
      safe = value;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startMockAscom(): Promise<{
  readonly url: string;
  readonly commands: string[];
  readonly close: () => Promise<void>;
}> {
  const commands: string[] = [];
  const server = NodeHttp.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const ok = (Value: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ Value, ErrorNumber: 0, ErrorMessage: "" }));
    };
    if (url.pathname === "/management/apiversions") return ok([1]);
    if (url.pathname === "/management/v1/configureddevices") {
      return ok([
        { DeviceName: "Alpaca Mount", DeviceType: "Telescope", DeviceNumber: 0 },
        { DeviceName: "Alpaca Cam", DeviceType: "Camera", DeviceNumber: 0 },
      ]);
    }
    if (url.pathname === "/api/v1/telescope/0/connected") return ok(true);
    if (url.pathname === "/api/v1/telescope/0/rightascension") return ok(6.0);
    if (url.pathname === "/api/v1/telescope/0/declination") return ok(22.5);
    if (url.pathname === "/api/v1/telescope/0/altitude") return ok(55);
    if (url.pathname === "/api/v1/telescope/0/azimuth") return ok(150);
    if (url.pathname === "/api/v1/telescope/0/sitelatitude") return ok(31.5);
    if (url.pathname === "/api/v1/telescope/0/sitelongitude") return ok(-97.1);
    if (url.pathname === "/api/v1/telescope/0/siteelevation") return ok(200);
    if (url.pathname === "/api/v1/telescope/0/focallength") return ok(0.5);
    if (url.pathname === "/api/v1/telescope/0/park") {
      commands.push("ascom:park");
      return ok(null);
    }
    if (url.pathname === "/api/v1/camera/0/connected") return ok(true);
    if (url.pathname === "/api/v1/camera/0/cameraxsize") return ok(3000);
    if (url.pathname === "/api/v1/camera/0/cameraysize") return ok(2000);
    if (url.pathname === "/api/v1/camera/0/pixelsizex") return ok(3.76);
    return ok(false);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as NodeNet.AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    commands,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startMockIndi(): Promise<{
  readonly port: number;
  readonly received: string[];
  readonly waitForReceived: (substring: string) => Promise<void>;
  readonly close: () => Promise<void>;
}> {
  const received: string[] = [];
  const waiters = new Set<() => void>();
  const sockets = new Set<NodeNet.Socket>();
  const xml = [
    '<defSwitchVector device="Sim Mount" name="CONNECTION" state="Ok"><defSwitch name="CONNECT">On</defSwitch></defSwitchVector>',
    '<defNumberVector device="Sim Mount" name="EQUATORIAL_EOD_COORD" state="Ok"><defNumber name="RA">4.0</defNumber><defNumber name="DEC">12.0</defNumber></defNumberVector>',
    '<defSwitchVector device="Sim Mount" name="TELESCOPE_PARK" state="Ok"><defSwitch name="PARK">Off</defSwitch><defSwitch name="UNPARK">On</defSwitch></defSwitchVector>',
  ].join("\n");

  const server = NodeNet.createServer((sock) => {
    sockets.add(sock);
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      received.push(chunk);
      for (const notify of waiters) notify();
      if (chunk.includes("<getProperties")) {
        sock.write(`${xml}\n`);
      }
    });
    sock.on("close", () => sockets.delete(sock));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as NodeNet.AddressInfo;
  return {
    port: addr.port,
    received,
    waitForReceived: (substring: string) => {
      if (received.join("").includes(substring)) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`Timed out waiting for INDI payload containing: ${substring}`));
        }, 2_000);
        const check = () => {
          if (received.join("").includes(substring)) {
            clearTimeout(timer);
            waiters.delete(check);
            resolve();
          }
        };
        waiters.add(check);
      });
    },
    close: async () => {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("mission-control node HTTP, WS, MCP, multi-provider, agent, and static web endpoints", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("serves NINA, ASCOM Alpaca, INDI, targets, agents, MCP, and static web assets", async () => {
    const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mc-node-test-"));
    const webDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mc-web-test-"));
    cleanups.push(() => NodeFSP.rm(tempDir, { recursive: true, force: true }));
    cleanups.push(() => NodeFSP.rm(webDir, { recursive: true, force: true }));
    await NodeFSP.writeFile(
      NodePath.join(webDir, "index.html"),
      "<!doctype html><html><body>Mission Control</body></html>",
    );

    const nina = await startMockNina("Wide", ["L", "Ha"]);
    const ascom = await startMockAscom();
    const indi = await startMockIndi();
    cleanups.push(
      () => indi.close(),
      () => ascom.close(),
      () => nina.close(),
    );

    const rig = await createRigService({
      baseDir: tempDir,
      discoverOptions: {
        env: {},
        ninaPorts: [nina.port],
        ascomPorts: [new URL(ascom.url).port ? Number(new URL(ascom.url).port) : 11111],
        indiPorts: [indi.port],
        skipUdpDiscovery: true,
        probeTimeoutMs: 1000,
      },
    });
    cleanups.push(() => rig.dispose());

    let outputCb: ((chunk: string) => void) | undefined;
    let exitCb: ((code: number | null) => void) | undefined;
    let baseServerUrl = "";
    const agents = createAgentService({
      baseDir: tempDir,
      getServerUrl: () => baseServerUrl,
      getToken: async () => (await loadNodeConfig(tempDir)).token,
      resolveExecutable: async (candidates) =>
        candidates.includes("claude") ? "/usr/local/bin/claude" : undefined,
      runCommand: async (_exe, args) => {
        if (args[0] === "--version") return { stdout: "2.1.0", stderr: "", exitCode: 0 };
        if (args[0] === "auth" && args[1] === "status") {
          return {
            stdout: JSON.stringify({
              loggedIn: true,
              email: "astro@example.com",
              authMethod: "claude.ai",
              subscriptionType: "pro",
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "-p") {
          return {
            stdout: JSON.stringify({ result: "M42 is currently at 48 deg altitude." }),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
      spawnCommand: (): AgentProcessHandle => ({
        onOutput: (cb) => {
          outputCb = cb;
        },
        onExit: (cb) => {
          exitCb = cb;
        },
        kill: () => {},
      }),
    });
    cleanups.push(async () => agents.dispose());

    const started = await startNodeHttpServer({ rig, agents, port: 0, host: "127.0.0.1", webDir });
    baseServerUrl = started.url;
    cleanups.push(() => started.close());

    const config = await loadNodeConfig(tempDir);
    const authHeaders = {
      authorization: `Bearer ${config.token}`,
      "content-type": "application/json",
    };

    // CORS preflight & static web index
    const preflight = await fetch(`${started.url}/api/observatory/status`, { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");

    const indexRes = await fetch(`${started.url}/`);
    expect(indexRes.status).toBe(200);
    expect(await indexRes.text()).toContain("Mission Control");

    const healthRes = await fetch(`${started.url}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({ ok: true, webServed: true });

    expect((await fetch(`${started.url}/api/observatory/status`)).status).toBe(401);

    // Auto-discovery and auto-setup via HTTP + MCP
    const discoverRes = (await (
      await fetch(`${started.url}/api/observatory/discover`, { headers: authHeaders })
    ).json()) as { rigs: Array<{ rig: { provider: string }; status: string }> };
    expect(discoverRes.rigs.map((r) => r.rig.provider)).toEqual(["nina", "ascom", "indi"]);

    const mcpDiscover = (await (
      await fetch(`${started.url}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: { name: "mc_observatory_discover", arguments: {} },
        }),
      })
    ).json()) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(mcpDiscover.result.content[0]!.text).rigs).toHaveLength(3);

    const autoSetupRes = (await (
      await fetch(`${started.url}/api/observatory/auto-setup`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
      })
    ).json()) as { added: unknown[]; observatory: { rigs: unknown[] } };
    expect(autoSetupRes.added).toHaveLength(3);
    expect(autoSetupRes.observatory.rigs).toHaveLength(3);

    const secondAutoSetup = (await (
      await fetch(`${started.url}/api/observatory/auto-setup`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
      })
    ).json()) as { added: unknown[] };
    expect(secondAutoSetup.added).toHaveLength(0);

    // Configure NINA + ASCOM + INDI rigs together with explicit test ids
    const patchRes = await fetch(`${started.url}/api/observatory/config`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        observatory: {
          defaultRigId: "nina-1",
          rigs: [
            { id: "nina-1", name: "RedCat NINA", provider: "nina", port: nina.port, autoStart: false },
            { id: "ascom-1", name: "Alpaca Rig", provider: "ascom", baseUrl: ascom.url },
            { id: "indi-1", name: "INDI Rig", provider: "indi", host: "127.0.0.1", port: indi.port },
          ],
        },
      }),
    });
    expect(patchRes.status).toBe(200);

    // Query each provider via ?rig=
    const ninaStatus = (await (
      await fetch(`${started.url}/api/observatory/status?rig=nina-1`, { headers: authHeaders })
    ).json()) as { rigId: string; provider: string; rigs: unknown[] };
    expect(ninaStatus).toMatchObject({ rigId: "nina-1", provider: "nina" });
    expect(ninaStatus.rigs).toHaveLength(3);

    const ascomStatus = (await (
      await fetch(`${started.url}/api/observatory/status?rig=ascom-1`, { headers: authHeaders })
    ).json()) as { provider: string; control: { driver?: string }; optics?: { focalLengthMm: number } };
    expect(ascomStatus).toMatchObject({
      provider: "ascom",
      control: { state: "online", driver: "ASCOM Alpaca" },
      optics: { focalLengthMm: 500 },
    });

    const indiStatus = (await (
      await fetch(`${started.url}/api/observatory/status?rig=indi-1`, { headers: authHeaders })
    ).json()) as { provider: string; control: { driver?: string } };
    expect(indiStatus).toMatchObject({
      provider: "indi",
      control: { state: "online", driver: "INDI" },
    });

    // Execute commands against ASCOM and INDI
    await fetch(`${started.url}/api/observatory/mount?rig=ascom-1`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "park" }),
    });
    expect(ascom.commands).toEqual(["ascom:park"]);

    await fetch(`${started.url}/api/observatory/mount?rig=indi-1`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "park" }),
    });
    await indi.waitForReceived('name="TELESCOPE_PARK"');
    expect(indi.received.join("")).toContain('name="TELESCOPE_PARK"');

    // Query targets endpoint on ASCOM rig (has site + optics)
    const targetsRes = (await (
      await fetch(`${started.url}/api/observatory/targets?rig=ascom-1&minAltitudeDeg=-90&limit=5`, {
        headers: authHeaders,
      })
    ).json()) as { targets: unknown[]; fov?: { widthDeg: number } };
    expect(targetsRes.targets.length).toBeGreaterThan(0);
    expect(targetsRes.fov?.widthDeg).toBeGreaterThan(0);

    // Safety monitor refusal on sequence start via MCP
    nina.setSafe(false);
    const unsafeStart = (await (
      await fetch(`${started.url}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "mc_observatory_sequence_run",
            arguments: { action: "start", rig: "nina-1" },
          },
        }),
      })
    ).json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(unsafeStart.result.isError).toBe(true);
    expect(unsafeStart.result.content[0]?.text).toContain("safety monitor");

    // Agent providers, login URL streaming, and MCP prompt
    const providersRes = (await (
      await fetch(`${started.url}/api/agents/providers`, { headers: authHeaders })
    ).json()) as { providers: Array<{ id: string; authenticated: boolean; accountLabel?: string }> };
    const claude = providersRes.providers.find((p) => p.id === "claude");
    expect(claude).toMatchObject({
      id: "claude",
      authenticated: true,
      accountLabel: "astro@example.com",
    });

    const loginStart = (await (
      await fetch(`${started.url}/api/agents/login`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ provider: "claude" }),
      })
    ).json()) as { id: string; state: string };
    expect(loginStart.state).toBe("pending");
    outputCb?.("Open https://claude.ai/oauth/authorize?code=123 to continue\n");
    exitCb?.(0);
    const loginPoll = (await (
      await fetch(`${started.url}/api/agents/login/${loginStart.id}`, { headers: authHeaders })
    ).json()) as { state: string; loginUrl?: string };
    expect(loginPoll.state).toBe("succeeded");
    expect(loginPoll.loginUrl).toBe("https://claude.ai/oauth/authorize?code=123");

    const promptRes = (await (
      await fetch(`${started.url}/api/agents/prompt`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ provider: "claude", prompt: "How high is M42?", rigId: "nina-1" }),
      })
    ).json()) as { reply: string };
    expect(promptRes.reply).toContain("48 deg");

    // WebSocket camera rejects unauthenticated connections with 401
    const wsStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${started.port}/ws/observatory/camera`);
      ws.on("unexpected-response", (_req, response) => {
        ws.close();
        resolve(response.statusCode ?? 0);
      });
      ws.on("error", () => {});
    });
    expect(wsStatus).toBe(401);
  });
});
