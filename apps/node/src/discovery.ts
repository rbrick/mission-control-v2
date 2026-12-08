import * as NodeDgram from "node:dgram";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  ObservatoryDiscoveredRig,
  ObservatoryDiscoveryReport,
} from "@mission-control/protocol/observatory";
import {
  NINA_DEFAULT_API_PORT,
  type AscomRigConfig,
  type IndiRigConfig,
  type NinaRigConfig,
  type ObservatorySettings,
  type RigConfig,
} from "@mission-control/protocol/settings";

const DEFAULT_NINA_PORTS: ReadonlyArray<number> = [1888, 1889, 1890, 1891];
const DEFAULT_ASCOM_PORTS: ReadonlyArray<number> = [11111, 32323];
const DEFAULT_INDI_PORTS: ReadonlyArray<number> = [7624];
const DEFAULT_PROBE_TIMEOUT_MS = 600;
const ALPACA_DISCOVERY_PORT = 32227;
const ALPACA_DISCOVERY_WAIT_MS = 350;

export const NINA_PLUGIN_MISSING_WARNING =
  "NINA was found, but the 'Advanced API' plugin was not detected in %LOCALAPPDATA%\\NINA\\Plugins. Install and enable 'Advanced API' in NINA's Plugins tab so Mission Control can connect.";

function parseNinaRootTag(xml: string, targetTag: string): string | undefined {
  let depth = 0;
  for (const tag of xml.matchAll(/<(\/?)([\w:.]+)[^>]*?(\/?)>/g)) {
    const [whole, closing, name, selfClosing] = tag;
    if (whole.startsWith("<?") || whole.startsWith("<!")) continue;
    if (closing === "/") {
      depth--;
      continue;
    }
    if (depth === 1 && name === targetTag && selfClosing !== "/") {
      const start = (tag.index ?? 0) + whole.length;
      const end = xml.indexOf("</", start);
      return end === -1 ? undefined : xml.slice(start, end).trim() || undefined;
    }
    if (selfClosing !== "/") depth++;
  }
  return undefined;
}

/** Reads the profile's own `<Name>`: directly under the root element, not nested equipment names. */
export const parseNinaProfileName = (xml: string): string | undefined =>
  parseNinaRootTag(xml, "Name");

/** Reads `<LastUsed>` at depth 1 of a NINA `.profile` file as epoch ms. */
export const parseNinaProfileLastUsed = (xml: string): number | undefined => {
  const raw = parseNinaRootTag(xml, "LastUsed");
  if (!raw) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
};

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await NodeFSP.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function detectNinaExecutables(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  const roots = [
    ...new Set(
      [
        env["ProgramW6432"],
        env["ProgramFiles"],
        env["ProgramFiles(x86)"],
        env["LOCALAPPDATA"] ? NodePath.join(env["LOCALAPPDATA"], "Programs") : undefined,
      ].filter((root): root is string => typeof root === "string" && root !== ""),
    ),
  ];
  const found: string[] = [];
  for (const root of roots) {
    let entries: string[];
    try {
      entries = await NodeFSP.readdir(root);
    } catch {
      continue;
    }
    for (const entry of entries.filter((name) => /^(N\.I\.N\.A|NINA)/i.test(name))) {
      const candidate = NodePath.join(root, entry, "NINA.exe");
      if (await fileExists(candidate)) found.push(candidate);
    }
  }
  return found;
}

export async function listNinaProfiles(
  env: NodeJS.ProcessEnv = process.env,
): Promise<Array<{ id: string; name: string }>> {
  const local = env["LOCALAPPDATA"];
  if (!local) return [];
  const directory = NodePath.join(local, "NINA", "Profiles");
  let files: string[];
  try {
    files = await NodeFSP.readdir(directory);
  } catch {
    return [];
  }
  const found: Array<{ id: string; name: string; lastUsed?: number | undefined; mtimeMs: number }> =
    [];
  for (const file of files.filter((name) => name.toLowerCase().endsWith(".profile"))) {
    const fullPath = NodePath.join(directory, file);
    try {
      const [xml, stat] = await Promise.all([
        NodeFSP.readFile(fullPath, "utf8"),
        NodeFSP.stat(fullPath),
      ]);
      const id = file.slice(0, -".profile".length);
      found.push({
        id,
        name: parseNinaProfileName(xml) ?? id,
        lastUsed: parseNinaProfileLastUsed(xml),
        mtimeMs: stat.mtimeMs,
      });
    } catch {
      // Skip unreadable profile files.
    }
  }
  return found
    .sort((left, right) => {
      const leftHasLastUsed = left.lastUsed !== undefined;
      const rightHasLastUsed = right.lastUsed !== undefined;
      if (leftHasLastUsed !== rightHasLastUsed) return rightHasLastUsed ? 1 : -1;
      if (left.lastUsed !== undefined && right.lastUsed !== undefined && left.lastUsed !== right.lastUsed) {
        return right.lastUsed - left.lastUsed;
      }
      if (left.mtimeMs !== right.mtimeMs) return right.mtimeMs - left.mtimeMs;
      return left.name.localeCompare(right.name);
    })
    .map(({ id, name }) => ({ id, name }));
}

export async function detectNinaAdvancedApiPlugin(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const local = env["LOCALAPPDATA"];
  if (!local) return false;
  const pluginsDir = NodePath.join(local, "NINA", "Plugins");
  const queue: Array<{ dir: string; depth: number }> = [{ dir: pluginsDir, depth: 0 }];
  let visited = 0;

  while (queue.length > 0 && visited < 500) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = await NodeFSP.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++visited > 500) return false;
      if (/ninaapi|advanced.?api/i.test(entry.name)) return true;
      if (current.depth < 4 && entry.isDirectory()) {
        queue.push({ dir: NodePath.join(current.dir, entry.name), depth: current.depth + 1 });
      }
    }
  }
  return false;
}

export async function detectNinaConfiguredPorts(
  env: NodeJS.ProcessEnv = process.env,
): Promise<number[]> {
  const local = env["LOCALAPPDATA"];
  if (!local) return [];
  const ninaDataDir = NodePath.join(local, "NINA");
  let topEntries;
  try {
    topEntries = await NodeFSP.readdir(ninaDataDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const ports = new Set<number>();
  let visited = 0;
  for (const appDir of topEntries) {
    if (!appDir.isDirectory() || !appDir.name.startsWith("NINA.exe_Url_")) continue;
    const versionRoot = NodePath.join(ninaDataDir, appDir.name);
    let versionEntries;
    try {
      versionEntries = await NodeFSP.readdir(versionRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const versionDir of versionEntries) {
      if (++visited > 200) return [...ports];
      if (!versionDir.isDirectory()) continue;
      const configPath = NodePath.join(versionRoot, versionDir.name, "user.config");
      try {
        const xml = await NodeFSP.readFile(configPath, "utf8");
        for (const match of xml.matchAll(
          /<setting\s+name="Port"[^>]*>[\s\S]*?<value>(\d+)<\/value>/gi,
        )) {
          const parsed = Number(match[1]);
          if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535) {
            ports.add(parsed);
          }
        }
      } catch {
        // Ignore missing/unreadable user.config files.
      }
    }
  }
  return [...ports];
}

export interface DiscoverLocalOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof globalThis.fetch;
  readonly ninaPorts?: ReadonlyArray<number>;
  readonly ascomPorts?: ReadonlyArray<number>;
  readonly indiPorts?: ReadonlyArray<number>;
  readonly skipUdpDiscovery?: boolean;
  readonly probeTimeoutMs?: number;
  readonly existingRigs?: ReadonlyArray<RigConfig>;
}

const isLoopbackHost = (host: string): boolean => {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
};

const normalizeHost = (host: string): string => {
  const trimmed = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return trimmed === "localhost" || trimmed === "::1" ? "127.0.0.1" : trimmed;
};

const normalizeBaseUrl = (baseUrl: string): string => {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  try {
    const parsed = new URL(trimmed);
    const host = normalizeHost(parsed.hostname);
    const portPart = parsed.port ? `:${parsed.port}` : "";
    const pathPart = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol}//${host}${portPart}${pathPart}`.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
};

export function rigEndpointSignature(rig: RigConfig): string {
  switch (rig.provider) {
    case "nina":
      return `nina:${normalizeHost(rig.host)}:${rig.port}`;
    case "ascom":
      return `ascom:${normalizeBaseUrl(rig.baseUrl)}`;
    case "indi":
      return `indi:${normalizeHost(rig.host)}:${rig.port}`;
  }
}

function isCandidateConfigured(
  candidate: { readonly rig: RigConfig; readonly status: "online" | "installed" },
  existingRigs: ReadonlyArray<RigConfig>,
): boolean {
  const sig = rigEndpointSignature(candidate.rig);
  if (existingRigs.some((existing) => rigEndpointSignature(existing) === sig)) {
    return true;
  }
  if (candidate.rig.provider === "nina" && candidate.status === "installed") {
    return existingRigs.some((existing) => existing.provider === "nina" && isLoopbackHost(existing.host));
  }
  return false;
}

async function fetchJsonWithTimeout(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  timeoutMs: number,
): Promise<unknown> {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return response.json();
}

async function probeNinaPort(
  fetchImpl: typeof globalThis.fetch,
  port: number,
  timeoutMs: number,
): Promise<{
  readonly port: number;
  readonly version: string;
  readonly profileName?: string | undefined;
  readonly profileId?: string | undefined;
} | null> {
  const baseUrl = `http://127.0.0.1:${port}/v2/api`;
  let envelope: unknown;
  try {
    envelope = await fetchJsonWithTimeout(fetchImpl, `${baseUrl}/version`, timeoutMs);
  } catch {
    return null;
  }
  if (typeof envelope !== "object" || envelope === null) return null;
  const record = envelope as { Success?: unknown; Response?: unknown };
  if (record.Success !== true || record.Response === undefined || record.Response === null) {
    return null;
  }
  const version = String(record.Response).trim() || "unknown";

  let profileName: string | undefined;
  let profileId: string | undefined;
  try {
    const profileEnvelope = await fetchJsonWithTimeout(
      fetchImpl,
      `${baseUrl}/profile/show?active=true`,
      Math.max(timeoutMs, 1000),
    );
    if (typeof profileEnvelope === "object" && profileEnvelope !== null) {
      const profileRecord = profileEnvelope as { Success?: unknown; Response?: unknown };
      if (
        profileRecord.Success === true &&
        typeof profileRecord.Response === "object" &&
        profileRecord.Response !== null
      ) {
        const inner = profileRecord.Response as { Name?: unknown; Id?: unknown };
        if (typeof inner.Name === "string" && inner.Name.trim() !== "") {
          profileName = inner.Name.trim();
        }
        if (typeof inner.Id === "string" && inner.Id.trim() !== "") {
          profileId = inner.Id.trim();
        }
      }
    }
  } catch {
    // Active profile query is optional; /version already confirmed live NINA.
  }

  return { port, version, profileName, profileId };
}

async function discoverAlpacaUdpUrls(): Promise<string[]> {
  const discovered = new Set<string>();
  const socket = NodeDgram.createSocket("udp4");
  let closed = false;
  const closeSocket = () => {
    if (closed) return;
    closed = true;
    try {
      socket.close();
    } catch {
      // Socket may already be closed.
    }
  };

  try {
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };

      const timer = setTimeout(finish, ALPACA_DISCOVERY_WAIT_MS);

      socket.on("message", (msg, rinfo) => {
        try {
          const parsed = JSON.parse(msg.toString("utf8")) as { AlpacaPort?: unknown };
          const port = parsed.AlpacaPort;
          if (typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65_535) {
            const host = rinfo.address.includes(":") ? `[${rinfo.address}]` : rinfo.address;
            discovered.add(`http://${host}:${port}`);
          }
        } catch {
          // Ignore malformed UDP responses.
        }
      });

      socket.once("error", () => {
        clearTimeout(timer);
        finish();
      });

      socket.bind(0, () => {
        try {
          socket.setBroadcast(true);
        } catch {
          // Broadcast flag best effort.
        }
        const payload = Buffer.from("alpacadiscovery1", "ascii");
        for (const target of ["127.0.0.1", "255.255.255.255"]) {
          try {
            socket.send(payload, ALPACA_DISCOVERY_PORT, target, () => {});
          } catch {
            // Ignore send errors on restricted interfaces.
          }
        }
      });
    });
  } catch {
    // Ignore UDP failures when firewall or sandbox restricts broadcast.
  } finally {
    closeSocket();
  }
  return [...discovered];
}

async function probeAscomUrl(
  fetchImpl: typeof globalThis.fetch,
  baseUrl: string,
  timeoutMs: number,
): Promise<{
  readonly baseUrl: string;
  readonly serverName: string;
  readonly deviceCount?: number | undefined;
} | null> {
  const cleanUrl = baseUrl.replace(/\/+$/, "");
  let versionsBody: unknown;
  try {
    versionsBody = await fetchJsonWithTimeout(fetchImpl, `${cleanUrl}/management/apiversions`, timeoutMs);
  } catch {
    return null;
  }
  if (typeof versionsBody !== "object" || versionsBody === null) return null;
  const value = (versionsBody as { Value?: unknown }).Value;
  if (!Array.isArray(value) || !value.some((entry) => typeof entry === "number")) {
    return null;
  }

  let serverName = "ASCOM Alpaca";
  let deviceCount: number | undefined;
  const [descResult, devicesResult] = await Promise.allSettled([
    fetchJsonWithTimeout(fetchImpl, `${cleanUrl}/management/v1/description`, timeoutMs),
    fetchJsonWithTimeout(fetchImpl, `${cleanUrl}/management/v1/configureddevices`, timeoutMs),
  ]);
  if (descResult.status === "fulfilled" && typeof descResult.value === "object" && descResult.value !== null) {
    const descVal = (descResult.value as { Value?: unknown }).Value;
    if (typeof descVal === "object" && descVal !== null) {
      const name = (descVal as { ServerName?: unknown }).ServerName;
      if (typeof name === "string" && name.trim() !== "") serverName = name.trim();
    }
  }
  if (
    devicesResult.status === "fulfilled" &&
    typeof devicesResult.value === "object" &&
    devicesResult.value !== null
  ) {
    const devicesVal = (devicesResult.value as { Value?: unknown }).Value;
    if (Array.isArray(devicesVal)) deviceCount = devicesVal.length;
  }

  return { baseUrl: cleanUrl, serverName, deviceCount };
}

async function probeIndiPort(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = NodeNet.createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
    socket.once("close", () => finish(false));
  });
}

export async function discoverLocalObservatories(
  options?: DiscoverLocalOptions,
): Promise<ObservatoryDiscoveryReport> {
  const env = options?.env ?? process.env;
  const fetchImpl = options?.fetch ?? globalThis.fetch;
  const timeoutMs = options?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const existingRigs = options?.existingRigs ?? [];

  const [executables, profiles, pluginInstalled, configuredPorts] = await Promise.all([
    detectNinaExecutables(env),
    listNinaProfiles(env),
    detectNinaAdvancedApiPlugin(env),
    detectNinaConfiguredPorts(env),
  ]);

  const ninaCandidatePorts = [
    ...new Set([...(options?.ninaPorts ?? DEFAULT_NINA_PORTS), ...configuredPorts]),
  ];
  const ascomCandidatePorts = [...new Set(options?.ascomPorts ?? DEFAULT_ASCOM_PORTS)];
  const indiCandidatePorts = [...new Set(options?.indiPorts ?? DEFAULT_INDI_PORTS)];

  const [ninaProbeResults, udpAscomUrls, indiProbeResults] = await Promise.all([
    Promise.all(ninaCandidatePorts.map((port) => probeNinaPort(fetchImpl, port, timeoutMs))),
    options?.skipUdpDiscovery === true ? Promise.resolve([]) : discoverAlpacaUdpUrls(),
    Promise.all(
      indiCandidatePorts.map(async (port) => ({
        port,
        online: await probeIndiPort(port, Math.min(timeoutMs, 400)),
      })),
    ),
  ]);

  const ascomCandidateUrls = [
    ...new Set([
      ...udpAscomUrls.map((u) => u.replace(/\/+$/, "")),
      ...ascomCandidatePorts.map((port) => `http://127.0.0.1:${port}`),
    ]),
  ];
  const seenAscomNormalized = new Set<string>();
  const uniqueAscomUrls = ascomCandidateUrls.filter((url) => {
    const key = normalizeBaseUrl(url);
    if (seenAscomNormalized.has(key)) return false;
    seenAscomNormalized.add(key);
    return true;
  });
  const ascomProbeResults = await Promise.all(
    uniqueAscomUrls.map((url) => probeAscomUrl(fetchImpl, url, timeoutMs)),
  );

  const discovered: ObservatoryDiscoveredRig[] = [];
  const warnings: string[] = [];
  const runningPorts: number[] = [];

  for (const liveNina of ninaProbeResults) {
    if (liveNina === null) continue;
    runningPorts.push(liveNina.port);
    const id = liveNina.port === NINA_DEFAULT_API_PORT ? "nina" : `nina-${liveNina.port}`;
    const name =
      liveNina.profileName ??
      (liveNina.port === NINA_DEFAULT_API_PORT ? "NINA" : `NINA (${liveNina.port})`);
    const rig: NinaRigConfig = {
      id,
      name,
      provider: "nina",
      host: "127.0.0.1",
      port: liveNina.port,
      executablePath: executables[0] ?? "",
      profileId: liveNina.profileId ?? profiles[0]?.id ?? "",
      autoStart: true,
    };
    discovered.push({
      rig,
      status: "online",
      detail: `NINA ${liveNina.version} responding on port ${liveNina.port}${
        liveNina.profileName ? ` (${liveNina.profileName})` : ""
      }`,
      alreadyConfigured: isCandidateConfigured({ rig, status: "online" }, existingRigs),
    });
  }

  if (runningPorts.length === 0 && executables.length > 0) {
    const rig: NinaRigConfig = {
      id: "nina",
      name: profiles[0]?.name ?? "NINA",
      provider: "nina",
      host: "127.0.0.1",
      port: configuredPorts[0] ?? NINA_DEFAULT_API_PORT,
      executablePath: executables[0]!,
      profileId: profiles[0]?.id ?? "",
      autoStart: true,
    };
    discovered.push({
      rig,
      status: "installed",
      detail: `Installed at ${executables[0]} (not currently running)`,
      alreadyConfigured: isCandidateConfigured({ rig, status: "installed" }, existingRigs),
    });
    if (!pluginInstalled) {
      warnings.push(NINA_PLUGIN_MISSING_WARNING);
    }
  }

  for (const liveAscom of ascomProbeResults) {
    if (liveAscom === null) continue;
    let parsedPort = "";
    try {
      parsedPort = new URL(liveAscom.baseUrl).port;
    } catch {
      parsedPort = "";
    }
    const rig: AscomRigConfig = {
      id: parsedPort ? `ascom-${parsedPort}` : "ascom",
      name: liveAscom.serverName,
      provider: "ascom",
      baseUrl: liveAscom.baseUrl,
    };
    discovered.push({
      rig,
      status: "online",
      detail: `${liveAscom.serverName} at ${liveAscom.baseUrl}${
        liveAscom.deviceCount !== undefined
          ? ` (${liveAscom.deviceCount} device${liveAscom.deviceCount === 1 ? "" : "s"})`
          : ""
      }`,
      alreadyConfigured: isCandidateConfigured({ rig, status: "online" }, existingRigs),
    });
  }

  for (const indi of indiProbeResults) {
    if (!indi.online) continue;
    const rig: IndiRigConfig = {
      id: indi.port === 7624 ? "indi" : `indi-${indi.port}`,
      name: indi.port === 7624 ? "INDI Server" : `INDI Server (${indi.port})`,
      provider: "indi",
      host: "127.0.0.1",
      port: indi.port,
    };
    discovered.push({
      rig,
      status: "online",
      detail: `INDI TCP server listening on 127.0.0.1:${indi.port}`,
      alreadyConfigured: isCandidateConfigured({ rig, status: "online" }, existingRigs),
    });
  }

  return {
    rigs: discovered,
    nina: {
      executables,
      profiles,
      pluginInstalled,
      runningPorts,
      configuredPorts,
    },
    warnings,
  };
}

function allocateUniqueId(baseId: string, usedIds: Set<string>): string {
  const sanitized = baseId.toLowerCase().replace(/[^a-z0-9-_]/g, "-") || "rig";
  if (!usedIds.has(sanitized)) {
    usedIds.add(sanitized);
    return sanitized;
  }
  let suffix = 2;
  while (usedIds.has(`${sanitized}-${suffix}`)) {
    suffix++;
  }
  const unique = `${sanitized}-${suffix}`;
  usedIds.add(unique);
  return unique;
}

export function mergeDiscoveredRigs(
  current: ObservatorySettings,
  report: ObservatoryDiscoveryReport,
  options?: { readonly replace?: boolean },
): { readonly observatory: ObservatorySettings; readonly added: RigConfig[] } {
  const replace = options?.replace === true;
  const merged: RigConfig[] = replace ? [] : [...current.rigs];
  const usedIds = new Set(merged.map((rig) => rig.id));
  const added: RigConfig[] = [];

  for (const candidate of report.rigs) {
    if (isCandidateConfigured(candidate, merged)) continue;
    const id = allocateUniqueId(candidate.rig.id, usedIds);
    const rig = { ...candidate.rig, id };
    merged.push(rig);
    added.push(rig);
  }

  const nextDefault =
    replace || !current.defaultRigId
      ? merged[0]?.id
      : merged.some((rig) => rig.id === current.defaultRigId)
        ? current.defaultRigId
        : merged[0]?.id;

  const { defaultRigId: _previousDefault, ...restCurrent } = current;
  const observatory: ObservatorySettings = {
    ...restCurrent,
    rigs: merged,
    ...(nextDefault !== undefined ? { defaultRigId: nextDefault } : {}),
  };

  return { observatory, added };
}

function isTailscaleCgnat(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  return parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
}

const VIRTUAL_ADAPTER_RE = /loopback|vethernet|wsl|hyper-v|docker|virtualbox|vmware/i;

export function buildConnectUrls(input: {
  readonly port: number;
  readonly host: string;
  readonly token: string;
}): {
  readonly localUrl: string;
  readonly remoteUrls: ReadonlyArray<{ readonly label: string; readonly url: string }>;
} {
  const hash = `#token=${encodeURIComponent(input.token)}`;
  const normalizedHost = input.host.trim();
  const isWildcard = normalizedHost === "" || normalizedHost === "0.0.0.0" || normalizedHost === "::";
  const localHost = isWildcard || isLoopbackHost(normalizedHost) ? "127.0.0.1" : normalizedHost;
  const localUrl = `http://${localHost}:${input.port}/${hash}`;

  if (!isWildcard && isLoopbackHost(normalizedHost)) {
    return { localUrl, remoteUrls: [] };
  }

  const remoteUrls: Array<{ label: string; url: string }> = [];
  if (!isWildcard) {
    remoteUrls.push({
      label: isTailscaleCgnat(normalizedHost) ? "Tailscale" : "LAN",
      url: `http://${normalizedHost}:${input.port}/${hash}`,
    });
    return { localUrl, remoteUrls };
  }

  const interfaces = NodeOS.networkInterfaces();
  const tailscaleIps: string[] = [];
  const physicalLanIps: string[] = [];
  const virtualLanIps: string[] = [];

  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      if (addr.address.startsWith("169.254.") || addr.address.startsWith("127.")) continue;
      if (isTailscaleCgnat(addr.address)) {
        tailscaleIps.push(addr.address);
      } else if (VIRTUAL_ADAPTER_RE.test(name)) {
        virtualLanIps.push(addr.address);
      } else {
        physicalLanIps.push(addr.address);
      }
    }
  }

  for (const ip of new Set(tailscaleIps)) {
    remoteUrls.push({ label: "Tailscale", url: `http://${ip}:${input.port}/${hash}` });
  }
  const lanCandidates = physicalLanIps.length > 0 ? physicalLanIps : virtualLanIps;
  for (const ip of new Set(lanCandidates)) {
    remoteUrls.push({ label: "LAN", url: `http://${ip}:${input.port}/${hash}` });
  }

  return { localUrl, remoteUrls };
}
