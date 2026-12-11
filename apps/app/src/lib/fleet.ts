import { SIMULATOR_URL } from "./simulator/simServer";
/** The Discovery server this app is paired with. */
export interface SavedServerConnection {
  readonly baseUrl: string;
  readonly token: string;
}

/** The paired server, and the rig last picked on it (`nodeId` is the rig PC that runs it). */
export interface SavedSession {
  readonly server: SavedServerConnection | null;
  readonly nodeId?: string | undefined;
  readonly rigId?: string | undefined;
}

export const EMPTY_SESSION: SavedSession = { server: null };

export function normalizeServer(server: SavedServerConnection): SavedServerConnection {
  return { baseUrl: server.baseUrl.trim().replace(/\/+$/, ""), token: server.token.trim() };
}

function isServer(value: unknown): value is SavedServerConnection {
  if (typeof value !== "object" || value === null) return false;
  const { baseUrl, token } = value as Partial<SavedServerConnection>;
  return (
    typeof baseUrl === "string" &&
    baseUrl.trim() !== "" &&
    typeof token === "string" &&
    token.trim() !== ""
  );
}

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);

/** Reads the stored session; anything unreadable starts over at the connect screen. */
export function parseSession(raw: string | null): SavedSession {
  if (!raw) return EMPTY_SESSION;
  try {
    const parsed = JSON.parse(raw) as { server?: unknown; nodeId?: unknown; rigId?: unknown };
    if (!isServer(parsed.server)) return EMPTY_SESSION;
    const nodeId = text(parsed.nodeId);
    const rigId = nodeId ? text(parsed.rigId) : undefined;
    return { server: normalizeServer(parsed.server), nodeId, rigId };
  } catch {
    return EMPTY_SESSION;
  }
}

/** The fleet-wide name agents use for a rig: `nodeId/rigId`, or just the node while it has none. */
export function fleetRigKey(nodeId: string | undefined, rigId: string | undefined): string | undefined {
  if (!nodeId) return undefined;
  return rigId ? `${nodeId}/${rigId}` : nodeId;
}

/** A short label for a rig PC: its host, without the default node port. */
export function nodeLabel(baseUrl: string): string {
  if (baseUrl === SIMULATOR_URL) return "Simulate mode";
  try {
    const url = new URL(baseUrl);
    return url.port && url.port !== "3790" ? `${url.hostname}:${url.port}` : url.hostname;
  } catch {
    return baseUrl;
  }
}
