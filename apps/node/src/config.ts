import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { DEFAULT_OBSERVATORY_SETTINGS, ObservatorySettings } from "@mission-control/protocol/settings";
import * as Schema from "effect/Schema";

export interface NodeServerConfig {
  readonly version: 1;
  readonly token: string;
  readonly observatory: ObservatorySettings;
}

const decodeObservatorySettings = Schema.decodeUnknownSync(ObservatorySettings);
const encodeObservatorySettings = Schema.encodeSync(ObservatorySettings);

const RawNodeServerConfig = Schema.Struct({
  version: Schema.optionalKey(Schema.Literal(1)),
  token: Schema.optionalKey(Schema.String),
  observatory: Schema.optionalKey(Schema.Unknown),
});
const decodeRawConfig = Schema.decodeUnknownSync(RawNodeServerConfig);

export function defaultNodeDir(): string {
  const fromEnv = process.env["MISSION_CONTROL_DIR"]?.trim();
  return fromEnv ? NodePath.resolve(fromEnv) : NodePath.join(NodeOS.homedir(), ".mission-control");
}

export function configFilePath(baseDir: string): string {
  return NodePath.join(baseDir, "config.json");
}

export function generateNodeToken(): string {
  return NodeCrypto.randomBytes(32).toString("base64url");
}

export function isValidBearerToken(
  expected: string,
  authorizationOrToken: string | undefined,
): boolean {
  if (!expected || !authorizationOrToken) return false;
  const trimmed = authorizationOrToken.trim();
  const bearerMatch = /^Bearer\s+(.+)$/i.exec(trimmed);
  const candidate = (bearerMatch?.[1] ?? trimmed).trim();
  if (!candidate) return false;
  const expectedBuf = Buffer.from(expected, "utf8");
  const candidateBuf = Buffer.from(candidate, "utf8");
  if (expectedBuf.byteLength !== candidateBuf.byteLength) return false;
  return NodeCrypto.timingSafeEqual(expectedBuf, candidateBuf);
}

async function atomicWriteJson(targetPath: string, value: unknown): Promise<void> {
  const dir = NodePath.dirname(targetPath);
  await NodeFSP.mkdir(dir, { recursive: true });
  const tempPath = NodePath.join(
    dir,
    `.config.${process.pid}.${Date.now()}.${NodeCrypto.randomBytes(4).toString("hex")}.tmp`,
  );
  await NodeFSP.writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await NodeFSP.rename(tempPath, targetPath);
}

function serializeConfig(config: NodeServerConfig) {
  return {
    version: 1 as const,
    token: config.token,
    observatory: encodeObservatorySettings(config.observatory),
  };
}

export async function loadNodeConfig(baseDir = defaultNodeDir()): Promise<NodeServerConfig> {
  const file = configFilePath(baseDir);
  try {
    const rawText = await NodeFSP.readFile(file, "utf8");
    const parsed = decodeRawConfig(JSON.parse(rawText));
    const token = parsed.token?.trim() || generateNodeToken();
    const observatory = decodeObservatorySettings(
      parsed.observatory ?? DEFAULT_OBSERVATORY_SETTINGS,
    );
    const config: NodeServerConfig = { version: 1, token, observatory };
    if (!parsed.token?.trim() || parsed.version !== 1) {
      await atomicWriteJson(file, serializeConfig(config));
    }
    return config;
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code !== "ENOENT") {
      throw error;
    }
    const initial: NodeServerConfig = {
      version: 1,
      token: generateNodeToken(),
      observatory: decodeObservatorySettings(DEFAULT_OBSERVATORY_SETTINGS),
    };
    await atomicWriteJson(file, serializeConfig(initial));
    return initial;
  }
}

export async function saveNodeConfig(
  baseDir: string,
  config: NodeServerConfig,
): Promise<NodeServerConfig> {
  const normalized: NodeServerConfig = {
    version: 1,
    token: config.token.trim() || generateNodeToken(),
    observatory: decodeObservatorySettings(config.observatory),
  };
  await atomicWriteJson(configFilePath(baseDir), serializeConfig(normalized));
  return normalized;
}

export async function updateNodeObservatorySettings(
  baseDir: string,
  patch: unknown,
): Promise<NodeServerConfig> {
  const current = await loadNodeConfig(baseDir);
  const nextRaw =
    typeof patch === "object" && patch !== null && !Array.isArray(patch)
      ? { ...encodeObservatorySettings(current.observatory), ...patch }
      : patch;
  const next: NodeServerConfig = {
    version: 1,
    token: current.token,
    observatory: decodeObservatorySettings(nextRaw),
  };
  await atomicWriteJson(configFilePath(baseDir), serializeConfig(next));
  return next;
}

export async function rotateNodeToken(baseDir = defaultNodeDir()): Promise<NodeServerConfig> {
  const current = await loadNodeConfig(baseDir);
  return saveNodeConfig(baseDir, {
    ...current,
    token: generateNodeToken(),
  });
}
