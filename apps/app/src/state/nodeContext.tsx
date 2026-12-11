import {
  createServerClient,
  type DiscoveryClient,
  type PairedNode,
  type ServerClient,
} from "@discovery/protocol/client";
import type { ObservatoryStatus } from "@discovery/protocol/observatory";
import type { ObservatorySettings } from "@discovery/protocol/settings";
import { fetch as expoFetch } from "expo/fetch";
import * as React from "react";
import { Platform } from "react-native";

import { parseConnectHash } from "../lib/connectLink";
import { EMPTY_SESSION, fleetRigKey, normalizeServer } from "../lib/fleet";
import { isSimulatorConnection, simulatedServerClient, SIMULATOR_TOKEN, SIMULATOR_URL } from "../lib/simulator/simServer";
import {
  loadSession,
  saveSession,
  type SavedServerConnection,
  type SavedSession,
} from "../lib/storage";

export interface NodeContextValue {
  readonly hydrated: boolean;
  /** The Discovery server this app is paired with. */
  readonly connection: SavedServerConnection | null;
  readonly server: ServerClient | null;
  /** Every rig PC the server has paired, or null until the server has answered. */
  readonly nodes: ReadonlyArray<PairedNode> | null;
  readonly nodesError: string | null;
  /** The rig PC running the rig being driven. */
  readonly activeNodeId: string | undefined;
  /** The active rig PC's API, relayed through the server. */
  readonly client: DiscoveryClient | null;
  readonly activeRigId: string | undefined;
  /** The active rig as agents name it: `nodeId/rigId`. */
  readonly activeRigKey: string | undefined;
  readonly setActiveRigId: (rigId: string | undefined) => void;
  readonly suggestedOriginUrl: string | null;
  readonly status: ObservatoryStatus | null;
  readonly config: ObservatorySettings | null;
  readonly statusLoading: boolean;
  readonly statusError: string | null;
  readonly autoConnectError: string | null;
  /** True in simulate mode: a pretend server and rig inside the app, no hardware. */
  readonly simulating: boolean;
  /** Switches to simulate mode. Leave it with `disconnect`. */
  readonly startSimulator: () => Promise<void>;
  /** Pairs this app with a Discovery server. */
  readonly connect: (connection: SavedServerConnection) => Promise<void>;
  readonly disconnect: () => void;
  /** Switches to a rig, on whichever rig PC runs it. */
  readonly selectRig: (nodeId: string, rigId?: string, cachedStatus?: ObservatoryStatus | null) => void;
  /** Pairs a rig PC with the server from its node link, and switches to it. */
  readonly pairNode: (link: string, token?: string) => Promise<void>;
  readonly removeNode: (nodeId: string) => Promise<void>;
  readonly refreshNodes: () => Promise<void>;
  readonly refreshStatus: () => Promise<void>;
  readonly refreshConfig: () => Promise<void>;
}

const NodeContext = React.createContext<NodeContextValue | null>(null);

const STATUS_POLL_MS = 5_000;
const NODES_POLL_MS = 15_000;

/** React Native's built-in fetch buffers whole responses; Expo's streams them, so agent replies appear as they're written. */
const streamingFetch =
  Platform.OS === "web" ? undefined : (expoFetch as unknown as typeof globalThis.fetch);

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function serverClientFor(connection: SavedServerConnection): ServerClient {
  if (isSimulatorConnection(connection)) return simulatedServerClient();
  return createServerClient({ ...connection, fetch: streamingFetch });
}

/** Checks a link points at a Discovery server that accepts this token. */
async function verifyServer(connection: SavedServerConnection) {
  if (isSimulatorConnection(connection)) return (await simulatedServerClient().listNodes()).nodes;
  const server = serverClientFor(connection);
  const health = await server.health();
  if (health.role !== "server") {
    throw new Error(
      "That is a telescope pairing link. Open your Discovery server’s link here, then choose Pair a Telescope in the fleet.",
    );
  }
  return (await server.listNodes()).nodes;
}

export function NodeProvider({ children }: { readonly children: React.ReactNode }) {
  const [hydrated, setHydrated] = React.useState(false);
  const [session, setSession] = React.useState<SavedSession>(EMPTY_SESSION);
  const [nodes, setNodes] = React.useState<ReadonlyArray<PairedNode> | null>(null);
  const [nodesError, setNodesError] = React.useState<string | null>(null);
  const [suggestedOriginUrl, setSuggestedOriginUrl] = React.useState<string | null>(null);
  const [status, setStatus] = React.useState<ObservatoryStatus | null>(null);
  const [config, setConfig] = React.useState<ObservatorySettings | null>(null);
  const [statusLoading, setStatusLoading] = React.useState(false);
  const [statusError, setStatusError] = React.useState<string | null>(null);
  const [autoConnectError, setAutoConnectError] = React.useState<string | null>(null);

  const commitSession = React.useCallback((next: SavedSession) => {
    setSession(next);
    void saveSession(next);
  }, []);

  const connection = session.server;
  const server = React.useMemo(
    () => (connection ? serverClientFor(connection) : null),
    [connection],
  );
  // Until a rig is picked, the first rig PC is the one shown.
  const activeNodeId = session.nodeId ?? nodes?.[0]?.id;
  const activeRigId = session.nodeId ? session.rigId : undefined;
  const client = React.useMemo(
    () => (server && activeNodeId ? server.rig(activeNodeId) : null),
    [server, activeNodeId],
  );

  // Replies from a rig the user has switched away from must not land on the new one.
  const clientRef = React.useRef(client);
  clientRef.current = client;
  const rigKey = `${activeNodeId ?? ""}|${activeRigId ?? ""}`;
  const rigKeyRef = React.useRef(rigKey);
  rigKeyRef.current = rigKey;
  // A slow rig can take longer to answer than the poll interval; polls wait their turn.
  const statusInFlight = React.useRef<string | null>(null);
  const lastStatusJson = React.useRef<string | null>(null);
  const lastConfigJson = React.useRef<string | null>(null);
  const lastLoadedSequence = React.useRef<string | undefined>(undefined);
  const lastNodesJson = React.useRef<string | null>(null);

  const resetRigState = () => {
    lastStatusJson.current = null;
    lastConfigJson.current = null;
    lastLoadedSequence.current = undefined;
    setStatus(null);
    setConfig(null);
    setStatusError(null);
  };

  const connect = React.useCallback(
    async (next: SavedServerConnection) => {
      const clean = normalizeServer(next);
      const paired = await verifyServer(clean);
      resetRigState();
      setNodes(paired);
      setNodesError(null);
      setAutoConnectError(null);
      commitSession({ server: clean });
    },
    [commitSession],
  );

  React.useEffect(() => {
    let active = true;
    void (async () => {
      const saved = await loadSession();
      if (!active) return;
      setSession(saved);

      if (Platform.OS === "web" && typeof globalThis.location !== "undefined") {
        const hashConnect = parseConnectHash(globalThis.location.hash, globalThis.location.origin);
        if (hashConnect) {
          globalThis.history?.replaceState(
            null,
            "",
            globalThis.location.pathname + globalThis.location.search,
          );
          setSuggestedOriginUrl(hashConnect.baseUrl);
          try {
            await connect(hashConnect);
          } catch (cause) {
            if (active) setAutoConnectError(errorText(cause));
          }
        } else if (!saved.server) {
          const origin = globalThis.location.origin;
          try {
            const res = await fetch(`${origin}/health`);
            const health = res.ok ? ((await res.json()) as { role?: string }) : null;
            if (health?.role === "server" && active) setSuggestedOriginUrl(origin);
          } catch {
            // Dev server or another origin: nothing to suggest.
          }
        }
      }
      if (active) setHydrated(true);
    })();
    return () => {
      active = false;
    };
  }, [connect]);

  const refreshNodes = React.useCallback(async () => {
    if (!server) return;
    try {
      const res = await server.listNodes();
      const serialized = JSON.stringify(res.nodes);
      if (serialized !== lastNodesJson.current) {
        lastNodesJson.current = serialized;
        setNodes(res.nodes);
      }
      setNodesError((prev) => (prev === null ? prev : null));
    } catch (cause) {
      setNodesError(errorText(cause));
    }
  }, [server]);

  React.useEffect(() => {
    if (!server) {
      setNodes(null);
      setNodesError(null);
      return;
    }
    void refreshNodes();
    const timer = setInterval(() => void refreshNodes(), NODES_POLL_MS);
    return () => clearInterval(timer);
  }, [server, refreshNodes]);

  const refreshConfig = React.useCallback(async () => {
    if (!client) return;
    try {
      const res = await client.getConfig();
      if (clientRef.current !== client) return;
      const serialized = JSON.stringify(res.observatory);
      if (serialized !== lastConfigJson.current) {
        lastConfigJson.current = serialized;
        setConfig(res.observatory);
      }
    } catch {
      // Errors surfaced via status polling.
    }
  }, [client]);

  const refreshStatus = React.useCallback(async () => {
    if (!client || statusInFlight.current === rigKey) return;
    statusInFlight.current = rigKey;
    const initialLoad = lastStatusJson.current === null;
    if (initialLoad) setStatusLoading(true);
    try {
      const next = await client.status(activeRigId);
      if (rigKeyRef.current !== rigKey) return;
      const serialized = JSON.stringify(next);
      if (serialized !== lastStatusJson.current) {
        lastStatusJson.current = serialized;
        setStatus(next);
      }
      const nextLoaded = next.sequence?.loadedName;
      if (nextLoaded !== lastLoadedSequence.current) {
        const hadPrev = lastLoadedSequence.current !== undefined;
        lastLoadedSequence.current = nextLoaded;
        if (hadPrev || nextLoaded) void refreshConfig();
      }
      setStatusError((prev) => (prev === null ? prev : null));
    } catch (error) {
      if (rigKeyRef.current === rigKey) setStatusError(errorText(error));
    } finally {
      if (statusInFlight.current === rigKey) statusInFlight.current = null;
      if (rigKeyRef.current === rigKey && initialLoad) setStatusLoading(false);
    }
  }, [client, activeRigId, rigKey, refreshConfig]);

  React.useEffect(() => {
    if (!client) {
      resetRigState();
      return;
    }
    void refreshConfig();
    void refreshStatus();
    const timer = setInterval(() => void refreshStatus(), STATUS_POLL_MS);
    return () => clearInterval(timer);
  }, [client, refreshConfig, refreshStatus]);

  const selectRig = React.useCallback(
    (nodeId: string, rigId?: string, cachedStatus?: ObservatoryStatus | null) => {
      if (!session.server) return;
      if (nodeId !== activeNodeId) resetRigState();
      lastStatusJson.current = cachedStatus ? JSON.stringify(cachedStatus) : null;
      setStatus(cachedStatus ?? null);
      setStatusError(null);
      commitSession({ server: session.server, nodeId, rigId });
    },
    [session.server, activeNodeId, commitSession],
  );

  const setActiveRigId = React.useCallback(
    (rigId: string | undefined) => {
      if (activeNodeId) selectRig(activeNodeId, rigId);
    },
    [activeNodeId, selectRig],
  );

  const pairNode = React.useCallback(
    async (link: string, token?: string) => {
      if (!server) return;
      const { node } = await server.pairNode(link.trim(), token?.trim() || undefined);
      await refreshNodes();
      selectRig(node.id, node.rigs[0]?.id);
    },
    [server, refreshNodes, selectRig],
  );

  const removeNode = React.useCallback(
    async (nodeId: string) => {
      if (!server || !session.server) return;
      await server.forgetNode(nodeId);
      if (nodeId === activeNodeId) {
        resetRigState();
        commitSession({ server: session.server });
      }
      await refreshNodes();
    },
    [server, session.server, activeNodeId, commitSession, refreshNodes],
  );

  const startSimulator = React.useCallback(
    () => connect({ baseUrl: SIMULATOR_URL, token: SIMULATOR_TOKEN }),
    [connect],
  );

  const disconnect = React.useCallback(() => {
    resetRigState();
    setNodes(null);
    commitSession(EMPTY_SESSION);
  }, [commitSession]);

  const value: NodeContextValue = {
    hydrated,
    connection,
    server,
    nodes,
    nodesError,
    activeNodeId,
    client,
    activeRigId,
    activeRigKey: fleetRigKey(activeNodeId, activeRigId ?? status?.rigId),
    setActiveRigId,
    suggestedOriginUrl,
    status,
    config,
    statusLoading,
    statusError,
    autoConnectError,
    simulating: isSimulatorConnection(connection),
    startSimulator,
    connect,
    disconnect,
    selectRig,
    pairNode,
    removeNode,
    refreshNodes,
    refreshStatus,
    refreshConfig,
  };

  return <NodeContext.Provider value={value}>{children}</NodeContext.Provider>;
}

export function useNode(): NodeContextValue {
  const ctx = React.useContext(NodeContext);
  if (ctx === null) {
    throw new Error("useNode must be used inside NodeProvider");
  }
  return ctx;
}
