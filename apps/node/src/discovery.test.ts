import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { DEFAULT_OBSERVATORY_SETTINGS } from "@mission-control/protocol/settings";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  buildConnectUrls,
  discoverLocalObservatories,
  mergeDiscoveredRigs,
  NINA_PLUGIN_MISSING_WARNING,
} from "./discovery.ts";

describe("local observatory auto-discovery", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("detects multiple live NINA instances with active profile names", async () => {
    const startFakeNina = async (version: string, profileName: string, profileId: string) => {
      const server = NodeHttp.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        res.writeHead(200, { "content-type": "application/json" });
        if (url.pathname === "/v2/api/version") {
          res.end(JSON.stringify({ Success: true, Response: version }));
          return;
        }
        if (url.pathname === "/v2/api/profile/show") {
          res.end(
            JSON.stringify({
              Success: true,
              Response: { Name: profileName, Id: profileId },
            }),
          );
          return;
        }
        res.end(JSON.stringify({ Success: false, Response: null }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address() as NodeNet.AddressInfo;
      cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
      return addr.port;
    };

    const portA = await startFakeNina("3.1.2.0", "Widefield Pier", "prof-a");
    const portB = await startFakeNina("3.2.0.0", "DeepSky C8", "prof-b");

    const report = await discoverLocalObservatories({
      env: {},
      ninaPorts: [portA, portB],
      ascomPorts: [],
      indiPorts: [],
      skipUdpDiscovery: true,
      probeTimeoutMs: 1000,
    });

    expect(report.nina.runningPorts).toEqual([portA, portB]);
    expect(report.rigs).toHaveLength(2);
    expect(report.rigs[0]).toMatchObject({
      status: "online",
      alreadyConfigured: false,
      rig: {
        provider: "nina",
        name: "Widefield Pier",
        port: portA,
        profileId: "prof-a",
        autoStart: true,
      },
    });
    expect(report.rigs[1]).toMatchObject({
      status: "online",
      rig: {
        provider: "nina",
        name: "DeepSky C8",
        port: portB,
        profileId: "prof-b",
      },
    });
    expect(report.warnings).toEqual([]);
  });

  it("detects installed NINA, orders profiles by LastUsed, reads custom port, and checks Advanced API plugin", async () => {
    const tempRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mc-nina-fs-"));
    cleanups.push(() => NodeFSP.rm(tempRoot, { recursive: true, force: true }));

    const programFiles = NodePath.join(tempRoot, "ProgramFiles");
    const ninaAppDir = NodePath.join(programFiles, "N.I.N.A. - Nighttime Imaging 'N' Astronomy");
    const ninaExe = NodePath.join(ninaAppDir, "NINA.exe");
    const localAppData = NodePath.join(tempRoot, "LocalAppData");
    const profilesDir = NodePath.join(localAppData, "NINA", "Profiles");
    const userConfigDir = NodePath.join(localAppData, "NINA", "NINA.exe_Url_abc123", "3.1.0.0");

    await NodeFSP.mkdir(ninaAppDir, { recursive: true });
    await NodeFSP.writeFile(ninaExe, "");
    await NodeFSP.mkdir(profilesDir, { recursive: true });
    await NodeFSP.mkdir(userConfigDir, { recursive: true });

    await NodeFSP.writeFile(
      NodePath.join(profilesDir, "old-id.profile"),
      `<?xml version="1.0"?><Profile><Name>Older Scope</Name><LastUsed>2026-01-01T00:00:00Z</LastUsed></Profile>`,
    );
    await NodeFSP.writeFile(
      NodePath.join(profilesDir, "new-id.profile"),
      `<?xml version="1.0"?><Profile><Name>Active Scope</Name><LastUsed>2026-12-01T00:00:00Z</LastUsed></Profile>`,
    );
    await NodeFSP.writeFile(
      NodePath.join(userConfigDir, "user.config"),
      `<configuration><userSettings><setting name="Port" serializeAs="String"><value>1999</value></setting></userSettings></configuration>`,
    );

    const fakeFetch: typeof globalThis.fetch = async () => {
      throw new Error("not running");
    };

    // Without Advanced API plugin installed -> emits warning
    const withoutPlugin = await discoverLocalObservatories({
      env: { ProgramFiles: programFiles, LOCALAPPDATA: localAppData },
      fetch: fakeFetch,
      ninaPorts: [1888],
      ascomPorts: [],
      indiPorts: [],
      skipUdpDiscovery: true,
    });

    expect(withoutPlugin.nina.executables).toEqual([ninaExe]);
    expect(withoutPlugin.nina.pluginInstalled).toBe(false);
    expect(withoutPlugin.nina.configuredPorts).toEqual([1999]);
    expect(withoutPlugin.nina.profiles).toEqual([
      { id: "new-id", name: "Active Scope" },
      { id: "old-id", name: "Older Scope" },
    ]);
    expect(withoutPlugin.warnings).toEqual([NINA_PLUGIN_MISSING_WARNING]);
    expect(withoutPlugin.rigs).toHaveLength(1);
    expect(withoutPlugin.rigs[0]).toMatchObject({
      status: "installed",
      rig: {
        id: "nina",
        provider: "nina",
        name: "Active Scope",
        port: 1999,
        executablePath: ninaExe,
        profileId: "new-id",
        autoStart: true,
      },
    });

    // With Advanced API plugin installed -> warning disappears
    const pluginsDir = NodePath.join(localAppData, "NINA", "Plugins", "AdvancedAPI");
    await NodeFSP.mkdir(pluginsDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(pluginsDir, "ninaAPI.dll"), "");

    const withPlugin = await discoverLocalObservatories({
      env: { ProgramFiles: programFiles, LOCALAPPDATA: localAppData },
      fetch: fakeFetch,
      ninaPorts: [1888],
      ascomPorts: [],
      indiPorts: [],
      skipUdpDiscovery: true,
    });
    expect(withPlugin.nina.pluginInstalled).toBe(true);
    expect(withPlugin.warnings).toEqual([]);
  });

  it("detects live ASCOM Alpaca and INDI servers and merges idempotently", async () => {
    const ascomServer = NodeHttp.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/management/apiversions") {
        res.end(JSON.stringify({ Value: [1], ErrorNumber: 0 }));
        return;
      }
      if (req.url === "/management/v1/description") {
        res.end(JSON.stringify({ Value: { ServerName: "Alpaca Sim" }, ErrorNumber: 0 }));
        return;
      }
      if (req.url === "/management/v1/configureddevices") {
        res.end(JSON.stringify({ Value: [{ DeviceType: "Telescope", DeviceNumber: 0 }], ErrorNumber: 0 }));
        return;
      }
      res.end(JSON.stringify({ Value: null }));
    });
    await new Promise<void>((resolve) => ascomServer.listen(0, "127.0.0.1", () => resolve()));
    const ascomPort = (ascomServer.address() as NodeNet.AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => ascomServer.close(() => resolve())));

    const indiServer = NodeNet.createServer((socket) => {
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => indiServer.listen(0, "127.0.0.1", () => resolve()));
    const indiPort = (indiServer.address() as NodeNet.AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => indiServer.close(() => resolve())));

    const report = await discoverLocalObservatories({
      env: {},
      ninaPorts: [],
      ascomPorts: [ascomPort],
      indiPorts: [indiPort],
      skipUdpDiscovery: true,
      probeTimeoutMs: 1000,
    });

    expect(report.rigs).toHaveLength(2);
    expect(report.rigs[0]).toMatchObject({
      status: "online",
      rig: {
        provider: "ascom",
        name: "Alpaca Sim",
        baseUrl: `http://127.0.0.1:${ascomPort}`,
      },
    });
    expect(report.rigs[1]).toMatchObject({
      status: "online",
      rig: {
        provider: "indi",
        host: "127.0.0.1",
        port: indiPort,
      },
    });

    const firstMerge = mergeDiscoveredRigs(DEFAULT_OBSERVATORY_SETTINGS, report);
    expect(firstMerge.added).toHaveLength(2);
    expect(firstMerge.observatory.defaultRigId).toBe(firstMerge.added[0]!.id);

    const secondMerge = mergeDiscoveredRigs(firstMerge.observatory, report);
    expect(secondMerge.added).toHaveLength(0);
    expect(secondMerge.observatory.rigs).toHaveLength(2);

    const replacedMerge = mergeDiscoveredRigs(
      {
        ...firstMerge.observatory,
        rigs: [
          {
            id: "manual",
            name: "Manual Rig",
            provider: "indi",
            host: "192.168.1.99",
            port: 7624,
          },
        ],
      },
      report,
      { replace: true },
    );
    expect(replacedMerge.observatory.rigs).toHaveLength(2);
    expect(replacedMerge.added).toHaveLength(2);
  });

  it("builds connect URLs using hash #token= fragment instead of query string", () => {
    const urls = buildConnectUrls({ port: 3790, host: "0.0.0.0", token: "abc+/=123" });
    expect(urls.localUrl).toBe("http://127.0.0.1:3790/#token=abc%2B%2F%3D123");
    expect(urls.localUrl).not.toContain("?token=");
    for (const remote of urls.remoteUrls) {
      expect(remote.url).toContain("#token=abc%2B%2F%3D123");
      expect(remote.url).not.toContain("?token=");
    }

    const loopbackOnly = buildConnectUrls({ port: 3790, host: "127.0.0.1", token: "secret" });
    expect(loopbackOnly.localUrl).toBe("http://127.0.0.1:3790/#token=secret");
    expect(loopbackOnly.remoteUrls).toEqual([]);
  });
});
