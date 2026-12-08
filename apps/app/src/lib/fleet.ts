/** A paired node: one rig PC's server, reached by its URL and pairing token. */
export interface SavedNodeConnection {
  readonly baseUrl: string;
  readonly token: string;
}

/** Every paired node plus the one being driven right now. */
export interface SavedFleet {
  readonly nodes: ReadonlyArray<SavedNodeConnection>;
  readonly activeBaseUrl: string | null;
  /** The rig last picked on the active node; absent means the node's default rig. */
  readonly activeRigId?: string | undefined;
}

export const EMPTY_FLEET: SavedFleet = { nodes: [], activeBaseUrl: null };

export function normalizeNode(node: SavedNodeConnection): SavedNodeConnection {
  return { baseUrl: node.baseUrl.trim().replace(/\/+$/, ""), token: node.token.trim() };
}

function isNode(value: unknown): value is SavedNodeConnection {
  if (typeof value !== "object" || value === null) return false;
  const { baseUrl, token } = value as Partial<SavedNodeConnection>;
  return (
    typeof baseUrl === "string" &&
    baseUrl.trim() !== "" &&
    typeof token === "string" &&
    token.trim() !== ""
  );
}

/** Reads the stored fleet, upgrading the single connection older builds saved. */
export function parseFleet(raw: string | null, legacyRaw: string | null): SavedFleet {
  try {
    if (raw) {
      const parsed = JSON.parse(raw) as {
        nodes?: unknown;
        activeBaseUrl?: unknown;
        activeRigId?: unknown;
      };
      const nodes = Array.isArray(parsed.nodes) ? parsed.nodes.filter(isNode).map(normalizeNode) : [];
      const active =
        typeof parsed.activeBaseUrl === "string" &&
        nodes.some((node) => node.baseUrl === parsed.activeBaseUrl)
          ? parsed.activeBaseUrl
          : (nodes[0]?.baseUrl ?? null);
      const keepRig = active === parsed.activeBaseUrl && typeof parsed.activeRigId === "string";
      return keepRig
        ? { nodes, activeBaseUrl: active, activeRigId: parsed.activeRigId as string }
        : { nodes, activeBaseUrl: active };
    }
    if (legacyRaw) {
      const legacy: unknown = JSON.parse(legacyRaw);
      if (isNode(legacy)) {
        const node = normalizeNode(legacy);
        return { nodes: [node], activeBaseUrl: node.baseUrl };
      }
    }
  } catch {
    // Corrupt storage starts an empty fleet rather than crashing the app.
  }
  return EMPTY_FLEET;
}

/** Adds a node (or refreshes its token when re-paired) and makes it active. */
export function addNode(fleet: SavedFleet, node: SavedNodeConnection): SavedFleet {
  const clean = normalizeNode(node);
  const exists = fleet.nodes.some((entry) => entry.baseUrl === clean.baseUrl);
  return {
    nodes: exists
      ? fleet.nodes.map((entry) => (entry.baseUrl === clean.baseUrl ? clean : entry))
      : [...fleet.nodes, clean],
    activeBaseUrl: clean.baseUrl,
  };
}

/** Forgets a node; removing the active one falls back to the first that remains. */
export function removeNode(fleet: SavedFleet, baseUrl: string): SavedFleet {
  const nodes = fleet.nodes.filter((node) => node.baseUrl !== baseUrl);
  if (fleet.activeBaseUrl !== baseUrl) return { ...fleet, nodes };
  return { nodes, activeBaseUrl: nodes[0]?.baseUrl ?? null };
}

/** A short label for a node: its host, without the default port. */
export function nodeLabel(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    return url.port && url.port !== "3790" ? `${url.hostname}:${url.port}` : url.hostname;
  } catch {
    return baseUrl;
  }
}
